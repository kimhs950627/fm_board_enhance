#!/usr/bin/env node
/**
 * answer_hint.mjs — 그림 파일은 없지만 `images_hint`(그림 설명 메모)가 있는 문항을 푼다.
 *
 * 예: images_hint = ["팔꿈치에 태선화된 둥글고 넓은 병변."]
 * 그림을 볼 수는 없지만 그 설명이 있으므로, 힌트를 "그림 소견"으로 넣고
 * OE(쿨다운이면 pplx gpt 6.2 sol) 근거와 함께 정답·해설을 만든다.
 *
 *   node scripts/answer_hint.mjs --dry
 *   node scripts/answer_hint.mjs --limit 5
 *   node scripts/answer_hint.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";
import { evidenceFor, optionsOf } from "./answer_lookup.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const CLASSIFIED = path.join(ROOT, "exam", "classified");
const EVIDENCE = path.join(ROOT, "exam", "evidence");
const LOG = path.join(ROOT, "logs", "answer-hint.log");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const DRY = args.includes("--dry");
const LIMIT = Number(flag("limit", "0")) || 0;
const BATCH = Number(flag("batch", "4")) || 4;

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

function eligible(it) {
  if ((it.images || []).length) return false; // 실제 그림 파일이 있으면 answer_vision 담당
  if (!(it.images_hint || []).length) return false;
  const needsAnswer = !t(it.answer);
  const needsExplanation = t(it.explanation).length < 80;
  return needsAnswer || needsExplanation;
}

function topicBrief(it) {
  const { div, topic } = classify(it.id);
  const slug = `${div ? div + "-" : ""}${topic}`.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 80);
  for (const name of [`${slug}.kr.md`, `${slug}.md`]) {
    const file = path.join(EVIDENCE, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    if (text.length > 200) return text.slice(0, 3500);
  }
  return "";
}

function promptFor(rows, evidenceMap) {
  const blocks = rows.map(({ data, index }) => {
    const options = optionsOf(data);
    return [
      `[${index + 1}] id=${data.id}`,
      `문제: ${t(data.stem_clean || data.stem)}`,
      ...options.map((o, i) => `${i + 1}) ${o}`),
      `그림 설명(원문 메모): ${(data.images_hint || []).join(" / ")}`,
      data.answer ? `기록된 정답: ${t(data.answer)}` : "",
      evidenceMap.get(data.id) ? `[개별 근거]\n${evidenceMap.get(data.id)}` : "",
    ].filter(Boolean).join("\n");
  });

  return [
    "너는 가정의학과 전문의시험 해설을 쓰는 한국어 강사다.",
    "그림 자체는 없고, 원문에서 옮긴 '그림 설명' 메모만 있다. 그 메모를 그림 소견으로 삼아 판단한다.",
    "규칙:",
    "1) 정답 보기 번호와 문구를 첫 문장에 쓴다. 보기가 1개뿐이면 answer 는 null로 두고 개념만 설명한다.",
    "2) 왜 그 보기인지 2~3문장, 헷갈리는 오답 1개를 1문장으로 짚는다.",
    "3) 그림 설명이 불충분하면 그 사실을 한 문장으로 밝히되, 그래도 가장 적절한 보기를 고른다.",
    "4) 근거에 없는 수치·용량은 지어내지 않는다.",
    "5) 3~5문장, 200~500자, 한국어. 마크다운 금지(약물·검사명 영어 허용).",
    "",
    '출력은 JSON 만: {"items":[{"id":"...","answer":"2","explanation":"..."}]}',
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

function save(row, hit, source) {
  const data = JSON.parse(fs.readFileSync(row.file, "utf8"));
  const optionCount = optionsOf(data).length;
  const answer = t(hit.answer).replace(/[^0-9,]/g, "");
  const explanation = t(hit.explanation);
  if (!t(data.answer) && answer && optionCount >= 3) {
    const first = Number(answer.split(",")[0]);
    if (first >= 1 && first <= optionCount) {
      data.answer = answer;
      data.answer_source = source;
    }
  }
  if (t(data.explanation).length < 80 && explanation.length >= 80) {
    data.explanation = explanation.replace(/\s+$/, "") +
      `\n\n※ 이 해설은 deepseek-v4.1-flash 가 원문 그림 설명과 ${source === "pplx" ? "Perplexity(gpt 6.2 sol)" : "OpenEvidence"} 근거를 참고해 정리했습니다.`;
    data.explanation_source = `hint-${source}`;
  }
  fs.writeFileSync(row.file, JSON.stringify(data, null, 1) + "\n", "utf8");
}

async function main() {
  const rows = allItems().filter((entry) => eligible(entry.data));
  log(`대상 ${rows.length}문항 (그림 설명 메모 있음 · 그림 파일 없음) · 배치 ${BATCH}`);
  if (DRY) return;

  const target = LIMIT ? rows.slice(0, LIMIT) : rows;
  let done = 0;
  let failed = 0;

  for (let i = 0; i < target.length; i += BATCH) {
    const batch = target.slice(i, i + BATCH);
    const evidenceMap = new Map();
    let source = "oe";

    // 주제 브리프가 없으면 문항 단위로 OE/pplx 근거를 받아 둔다
    for (const row of batch) {
      const shared = topicBrief(row.data);
      if (shared) {
        evidenceMap.set(row.data.id, shared);
        continue;
      }
      try {
        const hit = evidenceFor(row.data);
        if (hit) {
          evidenceMap.set(row.data.id, hit.text.slice(0, 3500));
          source = hit.source;
        }
      } catch { /* 다음 */ }
    }

    try {
      const raw = await complete(promptFor(batch, evidenceMap), { maxTokens: 4000 });
      const items = parseItems(raw);
      const byId = new Map(items.map((x) => [t(x.id), x]));
      let written = 0;
      for (const row of batch) {
        const hit = byId.get(row.data.id);
        if (!hit) continue;
        save(row, hit, source);
        written += 1;
      }
      done += written;
      log(`배치 ${Math.floor(i / BATCH) + 1} — ${written}/${batch.length} 저장 (누적 ${done}/${target.length})`);
      if ((i / BATCH + 1) % 10 === 0) notify(`fm_board_enhance 그림설명 문항 ${done}/${target.length} 저장`);
    } catch (error) {
      failed += batch.length;
      log(`배치 ${Math.floor(i / BATCH) + 1} 실패 — ${error.message.slice(0, 140)}`);
    }
  }

  log(`끝 — 저장 ${done} · 실패 ${failed}`);
  notify(`fm_board_enhance 그림설명 문항 완료 — 저장 ${done}건 · 실패 ${failed}건`);
}

main().catch((error) => {
  log(`치명적 오류: ${error.stack || error.message}`);
  process.exit(1);
});
