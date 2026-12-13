#!/usr/bin/env node
/**
 * answer_fill.mjs — 해설이 비어 있거나 너무 짧은 기출문항에 예시답안(해설)을 생성한다.
 *
 * 대상
 *   A: 줄기 40자 이상 · 보기 3개 이상   (본문이 충분해 답을 추론할 수 있음)
 *   B: A 중 줄기 40자 미만인 것         (--with-b 로 포함)
 *   제외: 보기 3개 미만, '복원 불가' 표시, 그림 문제(눈으로 봐야 하는 것)
 *
 *   node scripts/answer_fill.mjs --dry                 # 대상 개수만
 *   node scripts/answer_fill.mjs --limit 20 --batch 20  # 20개만 시험
 *   node scripts/answer_fill.mjs                        # 전체(A+B)
 *
 * 결과는 exam/items/<slug>/<id>.json 의 explanation 에 바로 쓴다.
 * 중간에 끊겨도 이미 쓴 문항은 다시 만들지 않는다(멱등).
 */

import fs from "node:fs";
import path from "node:path";
import { complete } from "./llm.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const LOG = path.join(ROOT, "logs", "answer-fill.log");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const DRY = args.includes("--dry");
const WITH_B = args.includes("--with-b");
const LIMIT = Number(flag("limit", "0")) || 0;
const BATCH = Number(flag("batch", "20")) || 20;
const FORCE = args.includes("--force");

const t = (v) => String(v == null ? "" : v).trim();
const log = (line) => {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, text + "\n");
  } catch { /* 로그 실패는 무시 */ }
};

function allItems() {
  const out = [];
  for (const slug of fs.readdirSync(ITEMS_DIR)) {
    const dir = path.join(ITEMS_DIR, slug);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      out.push({ file: path.join(dir, name), data: JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) });
    }
  }
  return out;
}

function category(it) {
  const expl = t(it.explanation);
  if (expl.length >= 80 && !FORCE) return "";
  const stem = t(it.stem_clean || it.stem);
  const options = (it.options_clean || it.options || []).map(t).filter(Boolean);
  if (!stem || options.length < 3) return "";
  if (/복원\s*(안|불가|되지|안됨)|미복원|복원되지|기억\s*안|알 수 없/i.test(stem)) return "";
  if ((it.images_hint || []).length || it.images) return "";
  return stem.length >= 40 ? "A" : "B";
}

function promptFor(rows) {
  const body = rows
    .map((it, i) => {
      const options = (it.options_clean || it.options || []).map(t).filter(Boolean);
      const lines = [
        `[${i + 1}] id=${it.id} | ${it.div || ""} · ${it.topic || ""} · ${it.year} ${it.kind}`,
        `문제: ${t(it.stem_clean || it.stem)}`,
        ...options.map((o, n) => `  ${n + 1}) ${o}`),
        it.answer ? `기록된 정답: ${t(it.answer)}` : "",
        t(it.explanation) ? `기존 메모(복원 일부): ${t(it.explanation)}` : "",
      ].filter(Boolean);
      return lines.join("\n");
    })
    .join("\n\n");

  return [
    "너는 가정의학과 전문의시험 기출을 해설하는 한국어 강사다.",
    "아래 문항마다 '예시답안'을 쓴다. 수험생이 이 해설만 읽고 답을 고를 수 있어야 한다.",
    "",
    "규칙:",
    "1) 정답 선지를 먼저 밝힌다(번호와 문구). 보기가 여러 개 고르는 문항이면 모두 밝힌다.",
    "2) 왜 그것이 정답인지 2~3문장, 틀린 선지 중 헷갈리는 1~2개를 1문장으로 짚는다.",
    "3) 원문에 없는 수치·용량·역치를 지어내지 않는다. 일반 원칙으로 설명한다.",
    "4) 한국어 3~5문장, 200~500자. 불릿·마크다운·영어 문장 금지(약물·검사 이름은 영어 허용).",
    "5) 문제가 불완전해 정답을 확정할 수 없으면 answer 를 null 로 두고, 아는 범위의 개념 설명만 쓴다.",
    "",
    "출력은 JSON 만. 설명·코드펜스 금지.",
    '형식: {"answers":[{"id":"2020-exam-1","answer":"3","explanation":"..."}]}',
    "",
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

async function runBatch(rows) {
  let lastError = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let data;
    try {
      data = parseAnswer(await complete(promptFor(rows) + (attempt > 1 ? `\n\n이전 출력 오류: ${lastError}` : ""), { maxTokens: 6000 }));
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

async function main() {
  const items = allItems();
  const rows = items
    .map((entry) => ({ ...entry.data, file: entry.file }))
    .map((it) => ({ ...it, cat: category(it) }))
    .filter((it) => it.cat === "A" || (WITH_B && it.cat === "B"));

  log(`대상 ${rows.length}문항 (A ${rows.filter((r) => r.cat === "A").length} · B ${rows.filter((r) => r.cat === "B").length})`);
  if (DRY) return;

  const target = LIMIT ? rows.slice(0, LIMIT) : rows;
  let done = 0;
  let failed = 0;

  for (let i = 0; i < target.length; i += BATCH) {
    const batch = target.slice(i, i + BATCH);
    try {
      const written = await runBatch(batch);
      for (const row of written) {
        const data = JSON.parse(fs.readFileSync(row.file, "utf8"));
        data.explanation = row.explanation;
        data.explanation_source = "ai";
        if (row.aiAnswer && !data.answer) data.answer = row.aiAnswer;
        fs.writeFileSync(row.file, JSON.stringify(data, null, 1) + "\n", "utf8");
      }
      done += written.length;
      log(`배치 ${Math.floor(i / BATCH) + 1} — ${written.length}/${batch.length} 저장 (누적 ${done}/${target.length})`);
    } catch (error) {
      failed += batch.length;
      log(`배치 ${Math.floor(i / BATCH) + 1} 실패 — ${error.message}`);
    }
  }
  log(`끝 — 저장 ${done} · 실패 ${failed} · 남은 대상 ${rows.length - done}`);
}

main().catch((error) => {
  log(`치명적 오류: ${error.stack || error.message}`);
  process.exit(1);
});
