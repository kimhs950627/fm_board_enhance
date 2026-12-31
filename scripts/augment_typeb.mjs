#!/usr/bin/env node
/**
 * augment_typeb.mjs — Type B 기출문항(기존 답·해설을 차용한 문항) 전수 OCR 재추론 보강.
 *
 * Type A(해설 말미에 OpenEvidence·Perplexity·Vera 사용을 밝힌 문항)는 건드리지 않는다.
 * Type B는 기존 정답·해설을 그대로 두고, 새로 추론한 정답 확인·보강 해설을 뒤에 append 한다.
 *
 * 엔진 자산(각각 독립): Vera Health + Perplexity 검색 모델 5개.
 *   - 사진(images)이 있는 문항은 단일 문항 + 이미지 첨부로 질의한다.
 *   - 사진이 없는 문항은 batch 단위로 질의한다.
 *
 *   node scripts/augment_typeb.mjs --year 2025 --dry
 *   node scripts/augment_typeb.mjs --year 2025 --limit 4 --batch 2
 *   node scripts/augment_typeb.mjs --year 2025
 *
 * 상태: logs/augment-typeb-<year>.log
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const HOME = process.env.HOME || "";
const BIN = path.join(HOME, ".local", "bin");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const has = (name) => args.includes(`--${name}`);
const YEAR = Number(flag("year", "0")) || 0;
const DRY = has("dry");
const LIMIT = Number(flag("limit", "0")) || 0;
const BATCH = Number(flag("batch", "4")) || 4;
const MAX_ATTEMPTS = Number(flag("attempts", "5")) || 5;
const ONLY = String(flag("only", "")).trim();
const WITH_OE = has("with-oe");

if (!YEAR) {
  console.error("usage: node scripts/augment_typeb.mjs --year 2025 [--dry] [--limit N] [--batch 4] [--only id] [--with-oe]");
  process.exit(64);
}

const LOG = path.join(ROOT, "logs", `augment-typeb-${YEAR}.log`);
const t = (v) => String(v == null ? "" : v).trim();

const log = (line) => {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, text + "\n");
  } catch { /* 무시 */ }
};

/* Type A 판별 — 해설 말미에 외부 임상엔진 사용을 밝힌 문항은 놔둔다. */
const TYPE_A_RE = /OpenEvidence|Perplexity|Vera|medical-qa|그림 소견|국내·아시아 진료지침|국내 지침/;

function allItems() {
  const out = [];
  for (const slug of fs.readdirSync(ITEMS_DIR)) {
    const dir = path.join(ITEMS_DIR, slug);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      out.push(path.join(dir, name));
    }
  }
  return out;
}

function readItem(file) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  return { file, data };
}

function yearOf(file, data) {
  if (data.year) return Number(data.year);
  const m = path.basename(file).match(/^(\d{4})/);
  return m ? Number(m[1]) : 0;
}

function isAugmented(data) {
  return Boolean(
    (Array.isArray(data.augmented) && data.augmented.length) ||
    /재추론 보강/.test(data.explanation || "")
  );
}

function isTypeA(data) {
  return TYPE_A_RE.test(data.explanation || "");
}

function imagesOf(file, data) {
  const dir = path.dirname(file);
  const out = [];
  for (const p of data.images || []) {
    const abs = path.isAbsolute(p) ? p : path.join(ROOT, p);
    if (fs.existsSync(abs)) out.push(abs);
  }
  return out;
}

function optionsOf(data) {
  return (data.options_clean || data.options || []).map(t).filter(Boolean);
}

/* ---------- 엔진 자산 ---------- */

const VERA_WORKERS = Math.max(1, Number(flag("vera-workers", "3")) || 3);
const ASSETS = [
  ...Array.from({ length: VERA_WORKERS }, () => ({ provider: "vera", model: "vera", label: "Vera Health" })),
  { provider: "pplx", model: "gpt6_2_sol_thinking", label: "Perplexity gpt6_2_sol_thinking" },
  { provider: "pplx", model: "geminineonthinking", label: "Perplexity geminineonthinking" },
  { provider: "pplx", model: "grok47thinking", label: "Perplexity grok47thinking" },
  { provider: "pplx", model: "claude55sonnetthinking", label: "Perplexity claude55sonnetthinking" },
  { provider: "pplx", model: "kimik3thinking", label: "Perplexity kimik3thinking" },
];
if (WITH_OE) ASSETS.push({ provider: "oe", model: "openevidence", label: "OpenEvidence" });

const PPLX_IMAGES = has("pplx-images"); // Perplexity 첨부 업로드 한도가 차면 Vera 로만 사진을 보낸다
function canAttach(asset) {
  return asset.provider === "vera" || asset.provider === "oe" || PPLX_IMAGES;
}

const onlyAsset = String(flag("asset", "")).trim();
const ACTIVE_ASSETS = onlyAsset
  ? ASSETS.filter((a) => a.provider === onlyAsset || a.model === onlyAsset)
  : ASSETS;

/* ---------- 프롬프트 ---------- */

function buildPrompt(items) {
  const hasImages = items.some((it) => it.images.length);
  const blocks = items.map((it, i) => {
    const opts = optionsOf(it.data);
    const stem = t(it.data.stem_clean || it.data.stem);
    const answer = t(it.data.answer) || "(기록 없음)";
    const old = t(it.data.explanation).replace(/\s+/g, " ");
    const oldTrim = old.length > 500 ? old.slice(0, 500) + "…" : old;
    return [
      `[문항 ${i + 1} | id=${it.data.id}]`,
      `문제: ${stem}`,
      `보기: ${opts.length ? opts.map((o, n) => `${n + 1}) ${o}`).join(" / ") : "(복원된 보기가 없음)"}`,
      `기존 가답안: ${answer}`,
      `기존 해설(참고용, 틀린 내용이 있을 수 있음): ${oldTrim || "(없음)"}`,
    ].join("\n");
  }).join("\n\n");

  return [
    "다음은 가정의학과 전문의시험 기출 객관식 문항과 기존 가답안이다. **기존 답은 틀린 답도 있고 맞는 답도 있으므로 그대로 신뢰하지 말 것.**",
    "각 문항마다 문제와 기존 가답안을 확인하고, 현재 임상 가이드라인(**한국 지침 우선**, 없으면 미국·유럽 등 국제 지침)에서는 어떤 답이 맞는지 독립적으로 추론하라.",
    hasImages ? "첨부한 이미지가 이 문항의 사진(그림)이다. 사진 소견도 함께 판단하라." : "",
    "출력 규칙:",
    "- 각 문항마다 아래 형식만 사용하라. 문항당 250~600자, 한국어. 인용 [n] 표시는 유지하되 별도 참고문헌 목록이나 URL 목록은 출력하지 말 것.",
    "- [정답확인]에는 기존 가답안이 맞는지 틀린지와 새 정답(보기 번호와 문구)을 적는다. 보기가 없으면 개념 수준에서 적는다.",
    "- [보강]에는 기존 해설에 덧붙일 근거·감별·최신 지침을 적고, 기존 해설이 틀렸으면 명확히 지적한다.",
    "- [참고지침]에는 참고한 한국/국제 가이드라인명과 연도를 적는다.",
    "",
    "### [ITEM: <id>]",
    "[정답확인] ...",
    "[보강] ...",
    "[참고지침] ...",
    "",
    blocks,
  ].filter(Boolean).join("\n");
}

/* ---------- 엔진 호출 ---------- */

function run(cmd, args, timeoutMs, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, PATH: `${BIN}:${process.env.PATH || ""}`, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill("SIGKILL"); } catch { /* 무시 */ }
      resolve({ status: -1, stdout, stderr: `${stderr}\ntimeout ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status: -2, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.on("close", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

async function callAsset(asset, prompt, attachments) {
  if (asset.provider === "vera") {
    const argv = ["--plain", prompt];
    for (const p of attachments) argv.push("--attach", p);
    const res = await run(path.join(BIN, "vera"), argv, 420000);
    if (res.status !== 0) throw new Error(`vera exit ${res.status}: ${res.stderr.trim().slice(-220)}`);
    const out = res.stdout.trim();
    if (out.length < 100) throw new Error(`vera 빈 응답: ${res.stderr.trim().slice(-160)}`);
    return out;
  }
  if (asset.provider === "pplx") {
    const argv = [prompt, asset.model, "copilot"];
    for (const p of attachments) argv.push("--attach", p);
    const res = await run(path.join(BIN, "pplx"), argv, 420000, {
      PPLX_MAXCHARS: "30000",
      PPLX_TIMEOUT: "360",
    });
    if (res.status !== 0) throw new Error(`pplx(${asset.model}) exit ${res.status}: ${(res.stderr || res.stdout).trim().slice(-220)}`);
    let data;
    try { data = JSON.parse(res.stdout); } catch { throw new Error(`pplx(${asset.model}) JSON 파싱 실패: ${res.stdout.slice(0, 160)}`); }
    if (!data.ok) throw new Error(`pplx(${asset.model}) not ok: ${String(data.error || data.state || "").slice(0, 200)}`);
    const out = String(data.text || "").trim();
    if (out.length < 100) throw new Error(`pplx(${asset.model}) 빈 응답`);
    return out;
  }
  if (asset.provider === "oe") {
    const argv = ["--plain", prompt];
    const res = await run(path.join(BIN, "oe"), argv, 420000, { OE_FORCE: process.env.OE_FORCE || "" });
    if (res.status !== 0) throw new Error(`oe exit ${res.status}: ${(res.stderr || res.stdout).trim().slice(-220)}`);
    const out = `${res.stdout || ""}\n${res.stderr || ""}`;
    const match = out.match(/^file:\s*(.+)$/m);
    let text = out.trim();
    if (match) {
      try { text = fs.readFileSync(match[1].trim(), "utf8"); } catch { /* 무시 */ }
    }
    if (text.length < 100) throw new Error("oe 빈 응답");
    return text;
  }
  throw new Error(`unknown provider ${asset.provider}`);
}

/* ---------- 응답 파싱 ---------- */

function cleanBlock(body) {
  let text = body.trim();
  // 일부 엔진(Vera)은 첫 문항을 먼저 짧게 보여주고 뒤에 전체를 다시 쓴다 → 마지막 블록을 쓴다.
  text = text.replace(/^#+\s*/gm, "").replace(/^\s*\n/, "");
  // 참고문헌/후속질문 목록은 붙이지 않는다.
  const cut = text.search(/\n(?:#{1,4}\s*)?(?:References|참고\s*문헌|Follow-up)\b/i);
  if (cut !== -1) text = text.slice(0, cut).trim();
  if (text.length > 3000) {
    const slice = text.slice(0, 3000);
    const lastBreak = Math.max(slice.lastIndexOf("\n"), slice.lastIndexOf(". "), slice.lastIndexOf("다. "));
    text = (lastBreak > 1200 ? slice.slice(0, lastBreak + 1) : slice).trim() + " …";
  }
  return text;
}

function parseBlocks(text, items) {
  const ids = items.map((it) => String(it.data.id));
  const re = /\[ITEM:\s*([^\]\n]+)\]/g;
  const matches = [...text.matchAll(re)];
  const out = new Map();
  for (let i = 0; i < matches.length; i += 1) {
    const id = matches[i][1].trim();
    if (!ids.includes(id)) continue;
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : text.length;
    const body = cleanBlock(text.slice(start, end));
    if (!body || body.length < 60) continue;
    const ok = /(정답\s*확인|정답확인)/.test(body) && /(보강)/.test(body);
    if (!ok) continue;
    out.set(id, body); // 같은 id가 두 번 나오면 나중(전체) 것을 쓴다
  }
  if (!out.size) {
    // 형식 표지가 없어도 정답확인·보강이 있으면 단일 문항은 그 본문을 쓴다.
    const whole = cleanBlock(text);
    if (whole.length >= 60 && /(정답\s*확인|정답확인)/.test(whole) && /(보강)/.test(whole)) {
      out.set(String(items[0].data.id), whole);
    }
  }
  return out;
}

/* ---------- 저장 ---------- */

function appendAugmentation(item, asset, body) {
  const { file, data } = readItem(item.file);
  if (isAugmented(data)) return false;
  const marker = `【${asset.label} 재추론 보강】`;
  const note = `※ 이 보강은 ${asset.label}로 다시 추론해 기존 해설에 덧붙였습니다.`;
  const base = t(data.explanation).replace(/\s+$/, "");
  data.explanation = `${base}\n\n${marker}\n${body}\n\n${note}`;
  const suffix = asset.provider === "oe" ? "oe" : asset.provider === "vera" ? "vera" : "pplx";
  data.explanation_source = data.explanation_source
    ? `${t(data.explanation_source).replace(/\+$/, "")}+${suffix}`
    : suffix;
  data.augmented = Array.isArray(data.augmented) ? data.augmented : [];
  data.augmented.push({
    provider: asset.provider,
    model: asset.model,
    label: asset.label,
    at: new Date().toISOString(),
    chars: body.length,
  });
  fs.writeFileSync(file, JSON.stringify(data, null, 1) + "\n", "utf8");
  return true;
}

/* ---------- 작업 큐 ---------- */

function tasksFor(items) {
  const tasks = [];
  let batch = [];
  const flush = () => {
    if (!batch.length) return;
    tasks.push({ items: batch, attempts: 0 });
    batch = [];
  };
  for (const it of items) {
    if (it.images.length) {
      flush();
      tasks.push({ items: [it], attempts: 0 }); // 사진 문항은 단독으로 첨부
    } else {
      batch.push(it);
      if (batch.length >= BATCH) flush();
    }
  }
  flush();
  return tasks;
}

async function main() {
  const files = allItems();
  const all = files.map(readItem);
  const yearItems = all.filter((it) => yearOf(it.file, it.data) === YEAR);
  const selected = [];
  for (const it of yearItems) {
    if (isAugmented(it.data)) continue;
    if (isTypeA(it.data)) continue;
    if (ONLY && it.data.id !== ONLY) continue;
    selected.push({ ...it, images: imagesOf(it.file, it.data) });
  }
  const imageCount = selected.filter((it) => it.images.length).length;
  const batchCount = tasksFor(selected).length;
  log(`대상 ${selected.length}문항 (사진 ${imageCount} · 텍스트 ${selected.length - imageCount}) · 작업 ${batchCount} · 자산 ${ACTIVE_ASSETS.length}`);

  if (DRY) {
    for (const it of selected.slice(0, LIMIT > 0 ? LIMIT : 50)) {
      log(`  ${it.data.id} ans=${t(it.data.answer) || "-"} src=${it.data.explanation_source || "-"} img=${it.images.length}`);
    }
    return;
  }

  const queue = tasksFor(LIMIT > 0 ? selected.slice(0, LIMIT) : selected);
  const total = queue.reduce((sum, task) => sum + task.items.length, 0);
  const doneIds = new Set();
  const failedIds = new Set();
  let saved = 0;
  let calls = 0;
  let inflight = 0;

  function pickTask(asset) {
    if (canAttach(asset)) return queue.shift();
    const idx = queue.findIndex((task) => !task.items.some((it) => it.images.length));
    if (idx === -1) return null;
    return queue.splice(idx, 1)[0];
  }

  async function worker(asset, workerIdx) {
    while (true) {
      if (!queue.length) {
        if (inflight === 0) break;
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      const task = pickTask(asset);
      if (!task) {
        if (inflight === 0) break; // 첨부 가능한 작업자가 처리 중이거나 남은 작업이 없음
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      const pending = task.items.filter((it) => !doneIds.has(it.data.id) && !isAugmented(it.data));
      if (!pending.length) continue;
      inflight += 1;
      calls += 1;
      try {
        const prompt = buildPrompt(pending);
        const attachments = pending.flatMap((it) => it.images);
        const text = await callAsset(asset, prompt, attachments);
        const blocks = parseBlocks(text, pending);
        const failed = [];
        for (const it of pending) {
          const body = blocks.get(String(it.data.id));
          if (body && appendAugmentation(it, asset, body)) {
            doneIds.add(it.data.id);
            saved += 1;
          } else {
            failed.push(it);
          }
        }
        log(`${asset.label} 완료 ${pending.length - failed.length}/${pending.length} · 누적 저장 ${saved}/${total}`);
        if (failed.length && task.attempts + 1 < MAX_ATTEMPTS) {
          // 한 배치에서 일부만 실패하면 실패분만 다시 대기열 끝에 넣는다(다른 자산이 집게 됨).
          const next = failed.length === 1 || task.attempts >= 1
            ? failed.map((it) => ({ items: [it], attempts: task.attempts + 1 }))
            : [{ items: failed, attempts: task.attempts + 1 }];
          queue.push(...next);
        } else if (failed.length) {
          for (const it of failed) failedIds.add(it.data.id);
          log(`${asset.label} 실패 확정 ${failed.map((it) => it.data.id).join(",")}`);
        }
      } catch (error) {
        if (task.attempts + 1 < MAX_ATTEMPTS) {
          queue.push({ items: pending, attempts: task.attempts + 1 });
          log(`${asset.label} 재시도(${task.attempts + 1}) ${pending.map((it) => it.data.id).join(",")} — ${error.message.slice(0, 180)}`);
        } else {
          for (const it of pending) failedIds.add(it.data.id);
          log(`${asset.label} 실패 ${pending.map((it) => it.data.id).join(",")} — ${error.message.slice(0, 180)}`);
        }
      } finally {
        inflight -= 1;
      }
    }
  }

  const workers = ACTIVE_ASSETS.map((asset, idx) => worker(asset, idx));
  await Promise.all(workers);

  // 혹시 남은 대기열(작업자 종료 후) 재확인 — 없음
  log(`끝 — 저장 ${saved} · 실패 ${failedIds.size}${failedIds.size ? " (" + [...failedIds].join(",") + ")" : ""} · 호출 ${calls}`);
}

main().catch((error) => {
  log(`치명 오류: ${error.stack || error.message}`);
  process.exit(1);
});
