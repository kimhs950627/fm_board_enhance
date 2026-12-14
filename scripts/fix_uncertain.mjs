#!/usr/bin/env node
/**
 * fix_uncertain.mjs — "근거 문서로는 정답을 확정할 수 없다"고 쓴 해설을 다시 만든다.
 *
 * 원인: 주제 단위 근거 브리프에 그 문항의 답이 없는데, 모델이 그대로 포기하고
 *       "확정할 수 없다"는 해설을 저장했다.
 *
 * 해결: 문항 원문+보기를 OE 로 다시 물어(실패하면 pplx gpt 6.2 sol) 그 근거로
 *       정답을 확정하고 해설을 새로 쓴다. 그래도 근거가 없으면 그대로 둔다.
 *
 *   node scripts/fix_uncertain.mjs --dry
 *   node scripts/fix_uncertain.mjs --limit 5
 *   node scripts/fix_uncertain.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";
import { evidenceFor, optionsOf } from "./answer_lookup.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const LOG = path.join(ROOT, "logs", "fix-uncertain.log");
const GIVE_UP = /확정할 수 없|확인할 수 없|근거(?:가|에는| 문서에는).{0,12}없|문서 범위/;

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

function promptFor(it, evidence) {
  const options = optionsOf(it);
  return [
    "너는 가정의학과 전문의시험 해설을 쓰는 한국어 강사다.",
    "아래 [근거] 는 이 문항을 OpenEvidence/Perplexity 로 다시 물어 받은 원문이다.",
    "이 문항에는 반드시 하나의 정답이 있다. '확정할 수 없다'로 끝내지 말고, 근거에서 가장 적절한 보기 하나를 골라라.",
    "",
    "규칙:",
    "1) 정답 번호와 문구를 첫 문장에 쓴다.",
    "2) 왜 그 보기인지 2~3문장. 헷갈리는 오답 1개를 1문장으로 짚는다.",
    "3) 근거에 없는 수치·용량은 쓰지 않는다.",
    "4) 3~5문장, 200~500자, 한국어. 마크다운 금지(약물·검사명 영어 허용).",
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
  // 그림문항은 answer_vision 이 처리 중이므로 여기서는 텍스트 문항만 손댄다
  const rows = allItems().filter(
    (entry) => !(entry.data.images || []).length && GIVE_UP.test(t(entry.data.explanation)),
  );
  log(`대상 ${rows.length}문항 — 포기형 해설`);
  if (DRY) return;

  const target = LIMIT ? rows.slice(0, LIMIT) : rows;
  let fixed = 0;
  let still = 0;
  let failed = 0;

  for (let i = 0; i < target.length; i += 1) {
    const row = target[i];
    const it = row.data;
    let evidence = null;
    try {
      evidence = evidenceFor(it);
    } catch (error) {
      failed += 1;
      log(`✗ ${it.id} 근거 실패 — ${error.message.slice(0, 90)}`);
      continue;
    }
    if (!evidence) {
      still += 1;
      log(`? ${it.id} — OE/pplx 근거 없음, 그대로 둠`);
      continue;
    }
    try {
      const raw = await complete(promptFor(it, evidence.text), { maxTokens: 1200 });
      const data = parseJson(raw);
      const answer = t(data?.answer).replace(/[^0-9,]/g, "");
      const explanation = t(data?.explanation);
      if (!explanation || explanation.length < 80 || GIVE_UP.test(explanation)) {
        still += 1;
        log(`? ${it.id} — 다시 써도 확정 못 함`);
        continue;
      }
      const fresh = JSON.parse(fs.readFileSync(row.file, "utf8"));
      if (answer && Number(answer.split(",")[0]) <= optionsOf(fresh).length && Number(answer.split(",")[0]) >= 1) {
        fresh.answer = answer;
        fresh.answer_source = evidence.source;
      }
      fresh.explanation = explanation.replace(/\s+$/, "") +
        `\n\n※ 이 해설은 deepseek-v4.1-flash 가 ${evidence.source === "pplx" ? "Perplexity(gpt 6.2 sol)" : "OpenEvidence"} 근거로 다시 확정해 정리했습니다.`;
      fresh.explanation_source = `fix-${evidence.source}`;
      fs.writeFileSync(row.file, JSON.stringify(fresh, null, 1) + "\n", "utf8");
      fixed += 1;
      log(`✓ ${it.id} → ${answer || "정답 유지"} (${evidence.source})`);
    } catch (error) {
      failed += 1;
      log(`✗ ${it.id} 재작성 실패 — ${error.message.slice(0, 90)}`);
    }
    if ((i + 1) % 10 === 0) notify(`fm_board_enhance 포기형 해설 재작성 ${fixed}/${target.length}`);
  }

  log(`끝 — 확정 ${fixed} · 미확정 ${still} · 실패 ${failed}`);
  notify(`fm_board_enhance 포기형 해설 재작성 완료 — 확정 ${fixed}건 · 미확정 ${still}건`);
}

main().catch((error) => {
  log(`치명적 오류: ${error.stack || error.message}`);
  process.exit(1);
});
