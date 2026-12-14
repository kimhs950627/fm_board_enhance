#!/usr/bin/env node
/**
 * answer_ground.mjs — 기출 예시답안을 **근거 문서에 묶어서** 생성한다.
 *
 * answer_fill.mjs 는 모델 지식만으로 썼다. 이 스크립트는 소단원(div|topic)마다
 * OpenEvidence(`oe`)로 근거 브리프를 먼저 받아 exam/evidence/<slug>.md 에 쌓고,
 * 그 브리프 범위 안에서만 해설을 쓴다. 브리프에 없는 수치·용량은 쓰지 못하게 한다.
 *
 *   node scripts/answer_ground.mjs --dry
 *   node scripts/answer_ground.mjs --topic "폐결핵" --limit 3   # 시험
 *   node scripts/answer_ground.mjs                               # 전체
 *
 * 근거 브리프는 캐시한다(다시 받지 않음). 결과 explanation_source = "ai+oe".
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";
import { collect as collectKorean } from "./guideline_kr.mjs";
import { fillMissingAnswer } from "./answer_lookup.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const CLASSIFIED = path.join(ROOT, "exam", "classified");
const EVIDENCE = path.join(ROOT, "exam", "evidence");
const LOG = path.join(ROOT, "logs", "answer-ground.log");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const DRY = args.includes("--dry");
const ONLY_TOPIC = flag("topic", "");
const LIMIT = Number(flag("limit", "0")) || 0;
const PER_TOPIC = Number(flag("per", "6")) || 6;
const WITH_B = args.includes("--with-b");

const t = (v) => String(v == null ? "" : v).trim();
const log = (line) => {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, text + "\n");
  } catch { /* 무시 */ }
};

function slugify(text) {
  return text.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 80);
}

function allItems() {
  const out = [];
  for (const slug of fs.readdirSync(ITEMS_DIR)) {
    const dir = path.join(ITEMS_DIR, slug);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      out.push({ file, data: JSON.parse(fs.readFileSync(file, "utf8")) });
    }
  }
  return out;
}

function classify(id) {
  const file = path.join(CLASSIFIED, `${id}.json`);
  if (!fs.existsSync(file)) return { div: "", topic: "" };
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  return { div: t(data.division || data.div), topic: t(data.topic) };
}

function category(it) {
  const expl = t(it.explanation);
  const src = t(it.explanation_source);
  // 근거 없는 "ai", 한국 지침이 빠진 "ai+oe" 해설은 다시 만든다
  const stale = src === "ai" || src === "ai+oe";
  if (expl.length >= 80 && !stale) return "";
  const stem = t(it.stem_clean || it.stem);
  const options = (it.options_clean || it.options || []).map(t).filter(Boolean);
  if (!stem || options.length < 3) return "";
  if (/복원\s*(안|불가|되지|안됨)|미복원|복원되지|기억\s*안|알 수 없/i.test(stem)) return "";
  if ((it.images_hint || []).length || it.images) return "";
  return stem.length >= 40 ? "A" : "B";
}

/* ---------- 근거 브리프 (OpenEvidence) ---------- */

function evidencePath(div, topic) {
  return path.join(EVIDENCE, `${slugify(div ? div + "-" + topic : topic)}.md`);
}

function oeQuery(div, topic) {
  // '전문의시험 대비 정리' 같은 시험용 요약 요청은 쓰지 않는다 — 임상 질문으로 묻는다.
  return (
    `${topic}${div ? ` (${div})` : ""}: 진단 기준/검사, 1차 치료와 대안, 금기·주의, ` +
    "한국 지침과의 차이를 근거와 함께 알려 달라. 각 항목에 인용 번호를 붙여라."
  );
}

function ensureEvidence(div, topic) {
  const file = evidencePath(div, topic);
  if (fs.existsSync(file)) {
    const cached = fs.readFileSync(file, "utf8").trim();
    if (cached.length > 300) return { file, text: cached, cached: true };
  }
  const result = spawnSync("oe", [oeQuery(div, topic)], { encoding: "utf8", timeout: 240000 });
  const out = `${result.stdout || ""}\n${result.stderr || ""}`;
  const match = out.match(/^file:\s*(.+)$/m);
  if (result.status !== 0 || !match) {
    throw new Error(`oe 실패: ${out.trim().split("\n").slice(-2).join(" ").slice(0, 200)}`);
  }
  const text = fs.readFileSync(match[1].trim(), "utf8").trim();
  if (text.length < 300) throw new Error("oe 근거가 너무 짧다");
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(file, text + "\n", "utf8");
  return { file, text, cached: false };
}

/* OE 가 막히면 Perplexity 로 같은 임상 질문을 던져 브리프를 대신한다. */
async function pplxBrief(div, topic) {
  const question = oeQuery(div, topic);
  const result = spawnSync("pplx", [question, "gpt6_2_sol_thinking", "copilot"], { encoding: "utf8", timeout: 240000 });
  if (result.status !== 0) throw new Error(`pplx 실패: ${(result.stderr || "").slice(-100)}`);
  const data = JSON.parse(result.stdout);
  const text = String(data.text || "").trim();
  if (text.length < 300) throw new Error("pplx 브리프가 짧다");
  return text;
}

/* 진행률은 Discord 웹훅으로 남긴다(discord-noti). */
function notifyProgress(message) {
  try {
    spawnSync("discord-noti", [message], { encoding: "utf8", timeout: 60000 });
  } catch { /* 알림 실패는 무시 */ }
}

/* ---------- 해설 생성 ---------- */

function promptFor(brief, krBrief, rows) {
  const body = rows
    .map((it, i) => {
      const options = (it.options_clean || it.options || []).map(t).filter(Boolean);
      return [
        `[${i + 1}] id=${it.id} | ${it.year} ${it.kind} | ${it.div} · ${it.topic}`,
        `문제: ${t(it.stem_clean || it.stem)}`,
        ...options.map((o, n) => `  ${n + 1}) ${o}`),
        it.answer ? `기록된 정답: ${t(it.answer)}` : "",
      ].filter(Boolean).join("\n");
    })
    .join("\n\n");

  const briefTrim = brief ? (brief.length > 6000 ? brief.slice(0, 6000) + "\n…(이하 생략)" : brief) : "";
  const krTrim = krBrief ? (krBrief.length > 5000 ? krBrief.slice(0, 5000) + "\n…(이하 생략)" : krBrief) : "";

  return [
    "너는 가정의학과 전문의시험 해설을 쓰는 한국어 강사다.",
    "아래 [근거] 문서는 OpenEvidence 가 인용과 함께 정리한 것이다. **이 문서 범위 안에서만** 해설을 쓴다.",
    "",
    "규칙:",
    "1) 정답 선지를 먼저 밝힌다(번호와 문구). 복수 정답이면 모두 밝힌다.",
    "2) 왜 정답인지 2~3문장, 헷갈리는 오답 1~2개를 1문장으로 짚는다.",
    "3) 근거 문서에 없는 수치·용량·역치는 쓰지 않는다. 문서에 없으면 일반 원칙만 서술한다.",
    "4) 각 주장 문장 끝에 근거 번호를 [1] 처럼 붙인다(문서에 있는 번호만).",
    "5) 한국어 3~5문장, 200~500자. 마크다운·영문 문장 금지(약물·검사명은 허용).",
    "6) 정답을 확정할 수 없으면 answer 는 null, 개념 설명만.",
    "",
    "7) [국내 지침] 이 있으면 한국 기준을 우선한다. 미국 근거와 다르면 \"한국에서는 …\" 으로 차이를 밝힌다.",
    "",
    "출력은 JSON 만.",
    '형식: {"answers":[{"id":"2020-exam-1","answer":"3","explanation":"..."}]}',
    "",
    briefTrim ? "[근거 — OpenEvidence]" : "",
    briefTrim,
    krTrim ? "\n[국내·아시아 지침]" : "",
    krTrim,
    "",
    "[문항]",
    body,
  ].join("\n");
}

function parseAnswer(text) {
  const clean = text.replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "").trim();
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("JSON 없음");
  return JSON.parse(clean.slice(start, end + 1));
}

async function answerRows(brief, krBrief, rows) {
  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let data;
    try {
      data = parseAnswer(await complete(promptFor(brief, krBrief, rows) + (attempt > 1 ? `\n\n이전 출력 오류: ${lastError}` : ""), { maxTokens: 4000 }));
    } catch (error) {
      lastError = error.message;
      continue;
    }
    const byId = new Map((data.answers || []).map((a) => [t(a.id), a]));
    const written = [];
    for (const row of rows) {
      const answer = byId.get(row.id);
      if (!answer) continue;
      const explanation = t(answer.explanation);
      if (explanation.length < 60) continue;
      row.explanation = explanation;
      row.aiAnswer = t(answer.answer);
      written.push(row);
    }
    if (!written.length) {
      lastError = "유효한 답변 0건";
      continue;
    }
    return written;
  }
  throw new Error(lastError || "배치 실패");
}

function save(row, source, evidenceLabel) {
  const data = JSON.parse(fs.readFileSync(row.file, "utf8"));
  // 어떤 모델·근거로 썼는지 말미에 남긴다
  const footer = `\n\n※ 이 해설은 deepseek-v4.1-flash 가 ${evidenceLabel} 를 참고해 정리했습니다.`;
  data.explanation = row.explanation.replace(/\s+$/, "") + footer;
  data.explanation_source = source;
  if (row.aiAnswer && !data.answer) data.answer = row.aiAnswer;
  fs.writeFileSync(row.file, JSON.stringify(data, null, 1) + "\n", "utf8");
}

async function main() {
  const groups = new Map();
  for (const entry of allItems()) {
    const it = entry.data;
    const cat = category(it);
    if (!cat) continue;
    if (cat === "B" && !WITH_B) continue;
    const { div, topic } = classify(it.id);
    const key = `${div}|${topic || "기타"}`;
    if (!groups.has(key)) groups.set(key, { div, topic: topic || "기타", rows: [] });
    groups.get(key).rows.push({ ...it, file: entry.file, div, topic: topic || "기타" });
  }

  const keys = [...groups.keys()].filter((key) => {
    const g = groups.get(key);
    return !ONLY_TOPIC || g.topic.includes(ONLY_TOPIC) || g.div.includes(ONLY_TOPIC);
  });
  const targets = keys
    .map((key) => groups.get(key))
    .filter((g) => g.rows.length)
    .sort((a, b) => b.rows.length - a.rows.length);

  const total = targets.reduce((sum, g) => sum + g.rows.length, 0);
  log(`주제 ${targets.length} · 문항 ${total}`);
  if (DRY) {
    fs.mkdirSync(EVIDENCE, { recursive: true });
    fs.writeFileSync(
      path.join(EVIDENCE, "topics.json"),
      JSON.stringify(targets.map((g) => ({ div: g.div, topic: g.topic, count: g.rows.length })), null, 1) + "\n",
      "utf8",
    );
    return;
  }

  let done = 0;
  let failed = 0;
  let index = 0;
  for (const group of targets) {
    index += 1;
    // 근거: OE → pplx → (아래) 국내 지침 발췌. 하나도 없으면 모델 지식으로 쓴다.
    let brief = null;
    try {
      brief = ensureEvidence(group.div, group.topic);
      log(`근거 ${group.div || "-"} · ${group.topic} — ${brief.cached ? "캐시" : "새로 받음"} ${brief.text.length}자, 문항 ${group.rows.length}`);
    } catch (error) {
      log(`  OE 근거 불가(${error.message.slice(0, 70)}) → pplx 시도`);
      try {
        const text = await pplxBrief(group.div, group.topic);
        brief = { text, cached: false, via: "pplx" };
        log(`  pplx 근거 ${text.length}자`);
      } catch (second) {
        log(`  pplx도 불가(${second.message.slice(0, 70)}) → 국내 지침 발췌만 사용`);
      }
    }
    // 국내·아시아 지침 본문 (검색 → HTML, 안 되면 PDF) — 실패해도 oe 근거로 계속한다
    let kr = null;
    try {
      kr = await collectKorean(group.div, group.topic);
      log(`  국내 지침 ${kr.cached ? "캐시" : "새로 받음"} ${kr.text.length}자`);
    } catch (error) {
      log(`  국내 지침 없음: ${error.message}`);
    }
    if (!brief && !kr) {
      log(`  근거 없음 — ${group.topic} 건너뜀(모델 지식으로만 쓰지 않는다)`);
      failed += group.rows.length;
      continue;
    }
    notifyProgress(`fm_board_enhance 해설 ${index}/${targets.length} 주제 — 누적 ${done}문항 저장`);
    // 해설을 쓰기 전에 정답이 비어 있으면 OE→pplx 로 가장 적절한 보기 하나를 찾는다
    for (const row of group.rows) {
      if (t(row.answer)) continue;
      try {
        const hit = await fillMissingAnswer(row.file, row);
        if (hit) {
          row.answer = hit.answer;
          log(`  정답 보강 ${row.id} → ${hit.answer} (${hit.source})`);
        }
      } catch (error) {
        log(`  정답 보강 실패 ${row.id}: ${error.message.slice(0, 70)}`);
      }
    }

    const rows = LIMIT ? group.rows.slice(0, LIMIT) : group.rows;
    for (let i = 0; i < rows.length; i += PER_TOPIC) {
      const batch = rows.slice(i, i + PER_TOPIC);
      try {
        const written = await answerRows(brief ? brief.text : "", kr ? kr.text : "", batch);
        const evidenceLabel = [brief ? (brief.via === "pplx" ? "Perplexity" : "OpenEvidence") : "", kr ? "국내·아시아 진료지침" : ""]
          .filter(Boolean)
          .join("·") || "모델 지식";
        for (const row of written) save(row, [brief ? "oe" : "", kr ? "kr" : ""].filter(Boolean).join("+") || "ai", evidenceLabel);
        done += written.length;
        log(`  해설 ${written.length}/${batch.length} (누적 ${done})`);
      } catch (error) {
        failed += batch.length;
        log(`  해설 실패: ${error.message}`);
      }
    }
  }
  log(`끝 — 저장 ${done} · 실패 ${failed}`);
  notifyProgress(`fm_board_enhance 해설 생성 완료 — 저장 ${done}건 · 실패 ${failed}건`);
}

main().catch((error) => {
  log(`치명적 오류: ${error.stack || error.message}`);
  process.exit(1);
});
