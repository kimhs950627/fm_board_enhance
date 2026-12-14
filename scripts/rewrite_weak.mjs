#!/usr/bin/env node
/**
 * rewrite_weak.mjs — "근거 문서에 없어 확정할 수 없다"식 해설을 제대로 된 해설로 다시 쓴다.
 *
 * 이런 해설은 문항에 대한 설명이 아니라 **자료 부족 변명**이다. 대상은
 *   1) 정답은 있는데 해설이 변명형인 문항
 *   2) 정답이 비어 있고 보기가 2개 이상인 문항(정답도 함께 확정)
 *
 * 방법: 문제 발문+보기를 그대로 OE(쿨다운이면 pplx gpt 6.2 sol)에 물어 근거 원문을 받고,
 *       "근거에 없다는 말 금지" 규칙으로 해설을 새로 쓴다.
 *
 *   node scripts/rewrite_weak.mjs --dry
 *   node scripts/rewrite_weak.mjs --limit 5
 *   node scripts/rewrite_weak.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";
import { evidenceFor, optionsOf } from "./answer_lookup.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const LOG = path.join(ROOT, "logs", "rewrite-weak.log");
const WEAK = /확정할 수 없|확인(?:할 수 없|되지 않)|근거 문서(?:만으로는|에는|가 없)|추가 해설은|제공된 근거 문서|문서 범위/;

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const DRY = args.includes("--dry");
const LIMIT = Number(flag("limit", "0")) || 0;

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

function needsWork(it) {
  const options = optionsOf(it);
  if (WEAK.test(t(it.explanation))) return options.length >= 1;
  return !t(it.answer) && options.length >= 2;
}

function promptFor(it, evidence) {
  const options = optionsOf(it);
  return [
    "너는 가정의학과 전문의시험 해설을 쓰는 한국어 강사다.",
    "아래 문항의 해설을 수험생이 읽고 이해할 수 있게 쓴다.",
    "",
    "절대 금지:",
    "- '근거 문서에 없다', '확정할 수 없다', '확인되지 않는다' 같은 자료 부족 변명을 쓰지 않는다.",
    "- 문제에 기록된 정답을 인용하는 방식('기록된 정답이 2번으로 제시되어 있습니다')으로 시작하지 않는다.",
    "",
    "규칙:",
    "1) 정답 번호와 문구를 첫 문장에 쓴다.",
    "2) 왜 그 답인지 병태생리·진단기준·감별 기준으로 2~3문장 설명한다.",
    "3) 헷갈리는 오답 1~2개를 1문장으로 짚는다.",
    "4) 3~5문장, 250~500자, 한국어. 마크다운 금지(약물·검사명 영어 허용).",
    "5) [근거] 가 부족하면 교과서 수준 일반 원칙으로 답을 만든다. 근거가 없다는 말로 답을 비우면 실패다.",
    "6) 정답란은 반드시 채운다. '정답란을 비우고' 같은 문장 금지.",
    "",
    '출력은 JSON 만: {"answer":"2","explanation":"..."}',
    "",
    "[문항]",
    `문제: ${t(it.stem_clean || it.stem)}`,
    ...options.map((o, i) => `${i + 1}) ${o}`),
    "",
    "[근거]",
    evidence.slice(0, 6000),
  ].join("\n");
}

function parseJson(text) {
  const clean = text.replace(/```(?:json)?/g, "");
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start === -1 || end === -1) return null;
  try { return JSON.parse(clean.slice(start, end + 1)); } catch { return null; }
}

async function main() {
  const rows = allItems().filter((entry) => needsWork(entry.data));
  log(`대상 ${rows.length}문항 (변명형 해설 또는 정답 없음·보기 2개 이상)`);
  if (DRY) return;

  const target = LIMIT ? rows.slice(0, LIMIT) : rows;
  let fixed = 0;
  let still = 0;
  let failed = 0;

  for (const row of target) {
    const it = row.data;
    let evidence = null;
    try {
      evidence = evidenceFor(it);
    } catch (error) {
      failed += 1;
      log(`✗ ${it.id} 근거 실패 — ${error.message.slice(0, 80)}`);
      continue;
    }
    if (!evidence) {
      still += 1;
      log(`? ${it.id} — 근거 없음`);
      continue;
    }
    try {
      const raw = await complete(promptFor(it, evidence.text), { maxTokens: 1500 });
      const data = parseJson(raw);
      const explanation = t(data?.explanation);
      const answer = t(data?.answer).replace(/[^0-9,]/g, "");
      if (!explanation || explanation.length < 80 || WEAK.test(explanation)) {
        still += 1;
        log(`? ${it.id} — 다시 써도 변명형`);
        continue;
      }
      const fresh = JSON.parse(fs.readFileSync(row.file, "utf8"));
      const optionCount = optionsOf(fresh).length;
      const first = Number(answer.split(",")[0]);
      if ((!t(fresh.answer) || WEAK.test(t(fresh.explanation))) && answer && first >= 1 && first <= optionCount) {
        fresh.answer = answer;
        fresh.answer_source = evidence.source;
      }
      fresh.explanation = explanation.replace(/\s+$/, "") +
        `\n\n※ 이 해설은 deepseek-v4.1-flash 가 ${evidence.source === "pplx" ? "Perplexity(gpt 6.2 sol)" : "OpenEvidence"} 에 문항을 질의해 정리했습니다.`;
      fresh.explanation_source = `rewrite-${evidence.source}`;
      fs.writeFileSync(row.file, JSON.stringify(fresh, null, 1) + "\n", "utf8");
      fixed += 1;
      log(`✓ ${it.id} (${evidence.source})`);
    } catch (error) {
      failed += 1;
      log(`✗ ${it.id} — ${error.message.slice(0, 80)}`);
    }
    if (fixed && fixed % 10 === 0) notify(`fm_board_enhance 변명형 해설 재작성 ${fixed}/${target.length}`);
  }

  log(`끝 — 재작성 ${fixed} · 남음 ${still} · 실패 ${failed}`);
  notify(`fm_board_enhance 변명형 해설 재작성 완료 — ${fixed}건 · 남음 ${still}건`);
}

main().catch((error) => {
  log(`치명적 오류: ${error.stack || error.message}`);
  process.exit(1);
});
