#!/usr/bin/env node
/**
 * answer_key.mjs — **정답이 없는 문항**의 정답만 추론한다. 해설은 쓰지 않는다.
 *
 * 근거 사다리
 *   1) oe  (문항 단위, 쿨다운이면 이 단계 전체를 건너뛴다)
 *   2) pplx (배치 N문항을 한 번에 질문)
 *   3) gemini HTTP API (pplx 가 막혔을 때, 배치)
 *   4) 보관된 국내·아시아 지침 발췌(exam/evidence) → 모델 판정
 *
 *   node scripts/answer_key.mjs --dry
 *   node scripts/answer_key.mjs --batch 5 --limit 10
 *   node scripts/answer_key.mjs
 *
 * 대상: 정답 없음 · 그림 없음 · 보기 3개 이상 · 줄기 40자 이상
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";
import { completeGemini } from "./gemini.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const CLASSIFIED = path.join(ROOT, "exam", "classified");
const EVIDENCE = path.join(ROOT, "exam", "evidence");
const LOG = path.join(ROOT, "logs", "answer-key.log");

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

function optionsOf(it) {
  return (it.options_clean || it.options || []).map(t).filter(Boolean);
}

function eligible(it) {
  if (t(it.answer)) return false;
  const stem = t(it.stem_clean || it.stem);
  const options = optionsOf(it);
  if (!stem || options.length < 3) return false;
  if ((it.images_hint || []).length || it.images) return false;
  if (/복원\s*(안|불가|되지|안됨)|미복원|복원되지|기억\s*안|알 수 없/i.test(stem)) return false;
  return stem.length >= 40;
}

/* ---------- 근거 모으기 ---------- */

function askOpenEvidence(it) {
  const options = optionsOf(it);
  const question = [
    "다음은 가정의학과 전문의시험 기출 객관식 문항이다. 정답 보기의 번호만 고르시오.",
    "",
    `문제: ${t(it.stem_clean || it.stem)}`,
    ...options.map((o, i) => `${i + 1}) ${o}`),
    "",
    "답은 번호만. 복수면 쉼표로(예: 2,5). 확실하지 않으면 '불명'. 설명은 쓰지 말 것.",
  ].join("\n");
  const result = spawnSync("oe", [question], { encoding: "utf8", timeout: 240000 });
  const out = `${result.stdout || ""}\n${result.stderr || ""}`;
  const match = out.match(/^file:\s*(.+)$/m);
  if (result.status !== 0 || !match) {
    const error = new Error(`oe 실패: ${out.trim().slice(-140)}`);
    error.cooldown = /cooling down|bot-challenge/i.test(out);
    throw error;
  }
  return fs.readFileSync(match[1].trim(), "utf8");
}

function askPerplexity(prompt) {
  const result = spawnSync("pplx", [prompt, "gpt6_2_sol_thinking", "copilot"], { encoding: "utf8", timeout: 300000 });
  if (result.status !== 0) {
    const error = new Error(`pplx 실패: ${(result.stderr || "").slice(-140)}`);
    error.cooldown = /challenge|cooling|blocked|403|429/i.test(result.stderr || "");
    throw error;
  }
  try {
    const data = JSON.parse(result.stdout);
    if (!data.text) throw new Error("pplx 응답 비어 있음");
    return data.text;
  } catch (error) {
    throw new Error(`pplx 파싱 실패: ${error.message}`);
  }
}

async function askGemini(prompt) {
  return completeGemini(prompt, { maxTokens: 3000 });
}

function localBrief(it) {
  const { div, topic } = classify(it.id);
  const slug = `${div ? div + "-" : ""}${topic}`.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 80);
  for (const name of [`${slug}.kr.md`, `${slug}.md`]) {
    const file = path.join(EVIDENCE, name);
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, "utf8");
      if (text.length > 300) return text;
    }
  }
  return "";
}

/* ---------- 응답에서 번호 뽑기 ---------- */

function parseInts(value, max) {
  return [
    ...new Set(
      String(value == null ? "" : value)
        .split(/[,·\s]+/)
        .map((n) => Number(String(n).replace(/[^0-9]/g, "")))
        .filter((n) => n >= 1 && n <= max),
    ),
  ].join(",");
}

function directAnswer(text, optionCount) {
  for (const pattern of [/정답\s*(?:은|:)?\s*([0-9]+(?:\s*[,·]\s*[0-9]+)*)/, /답\s*(?:은|:)?\s*([0-9]+(?:\s*[,·]\s*[0-9]+)*)/]) {
    const m = text.match(pattern);
    const nums = m ? parseInts(m[1], optionCount) : "";
    if (nums) return nums;
  }
  for (const line of text.split("\n")) {
    const bare = line.trim();
    if (/^[0-9](?:\s*[,·]\s*[0-9])*$/.test(bare)) {
      const nums = parseInts(bare, optionCount);
      if (nums) return nums;
    }
  }
  return "";
}

function parseJsonBlock(text) {
  const clean = text.replace(/```(?:json)?/g, "").trim();
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start === -1 || end === -1) return null;
  try {
    return JSON.parse(clean.slice(start, end + 1));
  } catch {
    return null;
  }
}

/* 근거 문서 → 보기 번호 (모델은 추출만 한다) */
async function extractFromEvidence(text, it) {
  const options = optionsOf(it);
  const raw = await complete(
    [
      "아래 [근거] 를 보고 [문항] 의 정답 보기 번호만 고른다.",
      "근거가 정답을 직접 뒷받침할 때만 번호를 쓴다. 애매하면 null. 복수면 쉼표.",
      'JSON 만: {"answer":"2"} 또는 {"answer":null}',
      "",
      "[문항]",
      `문제: ${t(it.stem_clean || it.stem)}`,
      ...options.map((o, i) => `${i + 1}) ${o}`),
      "",
      "[근거]",
      text.slice(0, 6000),
    ].join("\n"),
    { maxTokens: 200 },
  );
  const data = parseJsonBlock(raw);
  return data ? parseInts(data.answer, options.length) : "";
}

/* 배치에게 한 번에 묻고, id 별 번호를 받는다 */
function batchPrompt(rows) {
  return [
    "다음은 가정의학과 전문의시험 기출 객관식 문항들이다. 각 문항의 정답 보기 번호만 고른다.",
    "한국 진료지침을 우선하고, 확실하지 않으면 answer 를 null 로 둔다.",
    "",
    '출력은 JSON 만: {"answers":[{"id":"문항id","answer":"2"}]}',
    "복수 정답은 쉼표(예: \"2,5\"). 설명은 쓰지 말 것.",
    "",
    ...rows.map(({ data }) => {
      const options = optionsOf(data);
      return [
        `[id=${data.id}]`,
        `문제: ${t(data.stem_clean || data.stem)}`,
        ...options.map((o, i) => `${i + 1}) ${o}`),
      ].join("\n");
    }),
  ].join("\n");
}

function answersFromBatch(text, rows) {
  const map = new Map();
  const data = parseJsonBlock(text);
  if (data && Array.isArray(data.answers)) {
    for (const row of rows) {
      const found = data.answers.find((a) => t(a.id) === row.data.id);
      if (!found) continue;
      const answer = parseInts(found.answer, optionsOf(row.data).length);
      if (answer) map.set(row.data.id, answer);
    }
  }
  return map;
}

async function main() {
  const rows = allItems().filter((entry) => eligible(entry.data));
  log(`대상 ${rows.length}문항 · 배치 ${BATCH}`);
  if (DRY) return;

  const target = LIMIT ? rows.slice(0, LIMIT) : rows;
  let done = 0;
  let unknown = 0;
  let oeDown = false;
  let pplxDown = false;

  for (let i = 0; i < target.length; i += BATCH) {
    const batch = target.slice(i, i + BATCH);
    const resolved = new Map();
    let remaining = batch.slice();

    // 1) OE — 문항 단위. 쿨다운이면 이후 배치는 건너뛴다.
    if (!oeDown) {
      const still = [];
      for (const row of remaining) {
        try {
          const text = askOpenEvidence(row.data);
          const answer = directAnswer(text, optionsOf(row.data).length) || (await extractFromEvidence(text, row.data));
          if (answer) resolved.set(row.data.id, { answer, source: "oe" });
          else still.push(row);
        } catch (error) {
          if (error.cooldown) {
            oeDown = true;
            still.push(row);
            for (const rest of remaining.slice(remaining.indexOf(row) + 1)) still.push(rest);
            log(`  oe 쿨다운 — 이번 실행에서는 oe 건너뜀`);
            break;
          }
          still.push(row);
        }
      }
      if (oeDown) remaining = still.filter((row) => !resolved.has(row.data.id));
      else remaining = still;
    }

    // 2) pplx — 남은 문항을 한 번에
    if (remaining.length && !pplxDown) {
      try {
        const text = askPerplexity(batchPrompt(remaining));
        for (const [id, answer] of answersFromBatch(text, remaining)) resolved.set(id, { answer, source: "pplx" });
      } catch (error) {
        pplxDown = /challenge|cooling|blocked|403|429/i.test(error.message);
        log(`  pplx 불가: ${error.message.slice(0, 90)} → gemini 시도`);
      }
      remaining = remaining.filter((row) => !resolved.has(row.data.id));
    }

    // 3) gemini — 배치 하나로
    const afterPplx = remaining.length;
    void afterPplx;
    if (remaining.length) {
      try {
        const text = await askGemini(batchPrompt(remaining));
        for (const [id, answer] of answersFromBatch(text, remaining)) resolved.set(id, { answer, source: "gemini" });
      } catch (error) {
        log(`  gemini 불가: ${error.message.slice(0, 90)}`);
      }
      remaining = remaining.filter((row) => !resolved.has(row.data.id));
    }

    // 3.5) gemini 단문 재시도 — 배치가 안 먹힌 남은 문항만
    for (const row of remaining.slice()) {
      try {
        const stem = t(row.data.stem_clean || row.data.stem);
        const options = optionsOf(row.data);
        const text = await askGemini(
          [
            "다음 문항의 정답 보기 번호만 고른다. JSON 만.",
            '{"answer":"2"} 또는 {"answer":null}',
            `문제: ${stem}`,
            ...options.map((o, i) => `${i + 1}) ${o}`),
          ].join("\n"),
        );
        const data = parseJsonBlock(text);
        const answer = data ? parseInts(data.answer, options.length) : "";
        if (answer) resolved.set(row.data.id, { answer, source: "gemini" });
      } catch { /* 다음 */ }
    }
    remaining = remaining.filter((row) => !resolved.has(row.data.id));

    // 4) 보관된 국내 지침 → 모델 판정
    for (const row of remaining) {
      const brief = localBrief(row.data);
      if (!brief) continue;
      try {
        const answer = await extractFromEvidence(brief, row.data);
        if (answer) resolved.set(row.data.id, { answer, source: "kr" });
      } catch { /* 다음 */ }
    }

    // 5) 마지막 — 모델 판정(근거 없음). 그래도 멈추지 않는다.
    for (const row of remaining.slice()) {
      try {
        const options = optionsOf(row.data);
        const raw = await complete(
          [
            "다음 문항의 정답 보기 번호만 고른다. JSON 만.",
            '{"answer":"2"} 또는 {"answer":null}',
            `문제: ${t(row.data.stem_clean || row.data.stem)}`,
            ...options.map((o, i) => `${i + 1}) ${o}`),
          ].join("\n"),
          { maxTokens: 120 },
        );
        const data = parseJsonBlock(raw);
        const answer = data ? parseInts(data.answer, options.length) : "";
        if (answer) resolved.set(row.data.id, { answer, source: "ai" });
      } catch { /* 다음 */ }
    }

    // 저장
    for (const row of batch) {
      const hit = resolved.get(row.data.id);
      if (!hit) {
        unknown += 1;
        log(`? ${row.data.id} — 정답 표기를 못 찾음`);
        continue;
      }
      row.data.answer = hit.answer;
      row.data.answer_source = hit.source;
      fs.writeFileSync(row.file, JSON.stringify(row.data, null, 1) + "\n", "utf8");
      done += 1;
      log(`✓ ${row.data.id} → ${hit.answer} (${hit.source})`);
    }
  }
  log(`끝 — 정답 ${done} · 불명 ${unknown}`);
}

main().catch((error) => {
  log(`치명적 오류: ${error.stack || error.message}`);
  process.exit(1);
});
