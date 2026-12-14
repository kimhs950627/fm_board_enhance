#!/usr/bin/env node
/**
 * answer_vision.mjs — 그림이 있는 기출문항을 **그림까지 보고** 푼다.
 *
 * Command Code provider 의 deepseek-v4.1-flash 를 그대로 쓴다. 이 모델은 비전이 되므로
 * 그림을 messages.content 배열로 함께 보낸다(형식: {type:"image_url", image_url:{url,detail}}).
 *
 * 근거 브리프는 exam/evidence 에 캐시된 OE/국내 지침을 쓴다(있으면).
 *
 *   node scripts/answer_vision.mjs --dry
 *   node scripts/answer_vision.mjs --batch 5 --limit 3
 *   node scripts/answer_vision.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";
import { fillMissingAnswer } from "./answer_lookup.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const CLASSIFIED = path.join(ROOT, "exam", "classified");
const EVIDENCE = path.join(ROOT, "exam", "evidence");
const LOG = path.join(ROOT, "logs", "answer-vision.log");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const DRY = args.includes("--dry");
const LIMIT = Number(flag("limit", "0")) || 0;
const BATCH = Number(flag("batch", "5")) || 5;

const t = (v) => String(v == null ? "" : v).trim();
const log = (line) => {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, text + "\n");
  } catch { /* 무시 */ }
};
const notify = (message) => {
  try { spawnSync("discord-noti", [message], { encoding: "utf8", timeout: 60000 }); } catch { /* 무시 */ }
};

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

function imagesOf(it) {
  return (it.images || []).filter((p) => fs.existsSync(path.join(ROOT, p)));
}

function eligible(it) {
  if (!imagesOf(it).length) return false;
  const needsAnswer = !t(it.answer);
  const needsExplanation = t(it.explanation).length < 80;
  return needsAnswer || needsExplanation;
}

/* 근거: 캐시(OE·국내지침) → 없으면 oe --plain 실시간 → 쿨다운이면 pplx gpt 6.2 sol */
function briefFor(it) {
  const { div, topic } = classify(it.id);
  if (!topic) return "";
  const slug = `${div ? div + "-" : ""}${topic}`.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 80);
  for (const name of [`${slug}.kr.md`, `${slug}.md`]) {
    const file = path.join(EVIDENCE, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    if (text.length > 200) return text.slice(0, 4000);
  }

  const question = `${topic}${div ? ` (${div})` : ""}: 진단 기준/검사, 1차 치료와 대안, 금기·주의, 한국 지침과의 차이를 근거와 함께 알려 달라.`;
  let text = "";
  const oe = spawnSync("oe", ["--plain", question], { encoding: "utf8", timeout: 240000 });
  if (oe.status === 0) {
    const match = `${oe.stdout || ""}\n${oe.stderr || ""}`.match(/^file:\s*(.+)$/m);
    if (match) text = fs.readFileSync(match[1].trim(), "utf8");
  }
  if (!text.trim()) {
    const pplx = spawnSync("pplx", [question, "gpt6_2_sol_thinking", "copilot"], { encoding: "utf8", timeout: 240000 });
    if (pplx.status === 0) {
      try { text = String(JSON.parse(pplx.stdout).text || ""); } catch { text = ""; }
    }
  }
  text = text.replace(/\s+/g, " ").trim();
  if (text.length < 200) return "";
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(path.join(EVIDENCE, `${slug}.md`), text + "\n", "utf8");
  return text.slice(0, 4000);
}

/* 1) 그림 소견 — deepseek (비전) */
async function describe(it) {
  const files = imagesOf(it).slice(0, 3);
  const content = [
    {
      type: "text",
      text: [
        "기출문제에 첨부된 그림이다. 임상 소견만 한국어 2~3문장으로 적는다.",
        "부위·병변 형태·색·분포·검사 소견(예: KOH, Gram, ECG, X-ray)을 구체적으로.",
        "진단명을 단정하지 말고 보이는 것만 쓴다. 화질이 낮으면 그렇다고 밝힌다.",
        "설명 없이 소견 문장만 출력한다.",
      ].join("\n"),
    },
  ];
  for (const p of files) {
    const base64 = fs.readFileSync(path.join(ROOT, p)).toString("base64");
    const mime = /\.png$/i.test(p) ? "image/png" : /\.webp$/i.test(p) ? "image/webp" : "image/jpeg";
    content.push({ type: "image_url", image_url: { url: `data:${mime};base64,${base64}`, detail: "high" } });
  }
  const text = await complete([{ role: "user", content }], { maxTokens: 3000 });
  return text.replace(/\s+/g, " ").trim();
}

/* 2) 정답·해설 — deepseek (Command Code) */
function promptFor(rows, findings) {
  const blocks = rows.map(({ data, index }) => {
    const options = (data.options_clean || data.options || []).map(t).filter(Boolean);
    return [
      `[${index + 1}] id=${data.id}`,
      `문제: ${t(data.stem_clean || data.stem)}`,
      ...options.map((o, i) => `${i + 1}) ${o}`),
      `그림 소견: ${findings.get(data.id) || "그림 없음"}`,
      data.answer ? `기록된 정답: ${t(data.answer)}` : "",
    ].filter(Boolean).join("\n");
  });

  return [
    "너는 가정의학과 전문의시험 해설을 쓰는 한국어 강사다. 각 문항에는 그림 소견이 함께 주어진다.",
    "규칙:",
    "1) 정답 선지 번호와 문구를 먼저 밝힌다. 복수면 모두.",
    "2) 그림 소견과 문항을 함께 보고 판단한다. 소견이 화질 때문에 불충분하면 그 사실을 쓰고 확정하지 않는다.",
    "3) 3~5문장, 200~500자, 한국어. 마크다운·영문 문장 금지(약물·검사명 허용).",
    "4) 원문에 없는 수치·용량은 지어내지 않는다.",
    "",
    "출력은 JSON 만.",
    '{"items":[{"id":"...","answer":"2","explanation":"..."}]}',
    "",
    ...blocks,
  ].join("\n");
}

function parseItems(text) {
  const clean = text.replace(/```json/g, "```");
  const blocks = [...clean.matchAll(/```([\s\S]*?)```/g)].map((m) => m[1]);
  for (const block of [...blocks, clean]) {
    const start = block.indexOf("{");
    const end = block.lastIndexOf("}");
    if (start === -1 || end <= start) continue;
    try {
      const data = JSON.parse(block.slice(start, end + 1));
      if (Array.isArray(data.items)) return data.items;
    } catch { /* 다음 */ }
  }
  return [];
}

function save(row, hit, hasBrief) {
  const data = JSON.parse(fs.readFileSync(row.file, "utf8"));
  const optionCount = (data.options_clean || data.options || []).length;
  const answer = t(hit.answer).replace(/[^0-9,]/g, "");
  const explanation = t(hit.explanation);
  if (!t(data.answer) && answer && Number(answer.split(",")[0]) <= optionCount) {
    data.answer = answer;
    data.answer_source = "vision";
  }
  if (t(data.explanation).length < 80 && explanation.length >= 80) {
    const label = hasBrief ? "OpenEvidence·국내 지침" : "그림 소견";
    data.explanation = explanation.replace(/\s+$/, "") +
      `\n\n※ 이 해설은 deepseek-v4.1-flash 가 그림 소견과 ${label} 를 참고해 정리했습니다.`;
    data.explanation_source = "vision";
  }
  fs.writeFileSync(row.file, JSON.stringify(data, null, 1) + "\n", "utf8");
}

async function main() {
  const rows = allItems().filter((entry) => eligible(entry.data));
  log(`대상 ${rows.length}문항 (그림 있음 · 정답/해설 부족) · 배치 ${BATCH}`);
  if (DRY) return;

  const target = LIMIT ? rows.slice(0, LIMIT) : rows;
  let done = 0;
  let failed = 0;

  for (let i = 0; i < target.length; i += BATCH) {
    const batch = target.slice(i, i + BATCH);
    const findings = new Map();
    for (const row of batch) {
      try {
        findings.set(row.data.id, await describe(row.data));
      } catch (error) {
        findings.set(row.data.id, "");
        log(`  그림 판독 실패 ${row.data.id}: ${error.message.slice(0, 80)}`);
      }
    }

    const brief = briefFor(batch[0].data);
    const prompt = (brief ? `[근거]\n${brief}\n\n` : "") + promptFor(batch, findings);

    try {
      const raw = await complete(prompt, { maxTokens: 4000 });
      const items = parseItems(raw);
      const byId = new Map(items.map((x) => [t(x.id), x]));
      for (const row of batch) {
        const hit = byId.get(row.data.id);
        // 정답이 비어 있으면 OE(실패 시 pplx)로 가장 적절한 보기 하나를 새로 찾는다
        const answered = await fillMissingAnswer(row.file, JSON.parse(fs.readFileSync(row.file, "utf8")));
        if (!hit && !answered) continue;
        save(row, hit || { explanation: "" }, Boolean(brief));
      }
      done += batch.filter((row) => byId.has(row.data.id)).length;
      log(`배치 ${Math.floor(i / BATCH) + 1} — ${batch.filter((row) => byId.has(row.data.id)).length}/${batch.length} 저장 (누적 ${done}/${target.length})`);
    } catch (error) {
      failed += batch.length;
      log(`배치 ${Math.floor(i / BATCH) + 1} 실패 — ${error.message.slice(0, 160)}`);
    }

    if ((i / BATCH + 1) % 10 === 0) {
      notify(`fm_board_enhance 그림문항 ${done}/${target.length} 저장 (배치 ${Math.floor(i / BATCH) + 1})`);
    }
  }

  log(`끝 — 저장 ${done} · 실패 ${failed}`);
  notify(`fm_board_enhance 그림문항 해결 완료 — 저장 ${done}건 · 실패 ${failed}건`);
}

main().catch((error) => {
  log(`치명적 오류: ${error.stack || error.message}`);
  process.exit(1);
});
