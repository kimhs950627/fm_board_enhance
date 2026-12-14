#!/usr/bin/env node
/**
 * answer_lookup.mjs — 정답이 비어 있는 문항의 답 하나를 근거(OE→pplx)로 새로 찾는다.
 *
 * 해설을 쓰기 전에 호출한다: 정답이 null/빈 값이면 문제 원문+보기를 oe 에 그대로 보내
 * "가장 적절한 보기 하나"를 받는다. OE 가 쿨다운이면 pplx gpt 6.2 sol 로 대체한다.
 * 근거 문서에 정답이 명시돼 있지 않으면 deepseek 로 번호만 추출한다(문서 범위 안).
 */

import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";

const t = (v) => String(v == null ? "" : v).trim();

export function optionsOf(it) {
  return (it.options_clean || it.options || []).map(t).filter(Boolean);
}

export function questionText(it) {
  const options = optionsOf(it);
  return [
    "다음 가정의학과 전문의시험 객관식 문항에서 가장 적절한 보기 하나를 고르시오.",
    `문제: ${t(it.stem_clean || it.stem)}`,
    ...options.map((o, i) => `${i + 1}) ${o}`),
    "",
    "답은 번호만. 확실하지 않으면 '불명'. 설명은 쓰지 말 것.",
  ].join("\n");
}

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
  for (const pattern of [
    /정답\s*(?:은|:)?\s*([0-9]+(?:\s*[,·]\s*[0-9]+)*)/,
    /답\s*(?:은|:)?\s*([0-9]+(?:\s*[,·]\s*[0-9]+)*)/,
  ]) {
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

/* 근거 문서 → 보기 번호 하나 (모델은 추출만 한다) */
async function extractAnswer(text, it) {
  const options = optionsOf(it);
  const raw = await complete(
    [
      "아래 [근거] 를 보고 [문항] 에 가장 적절한 보기 번호 하나를 고른다.",
      "근거가 정답을 직접 뒷받침할 때만 번호를 쓴다. 애매하면 null.",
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
  const clean = raw.replace(/```(?:json)?/g, "");
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start === -1 || end === -1) return "";
  try {
    const data = JSON.parse(clean.slice(start, end + 1));
    return parseInts(data.answer, options.length);
  } catch {
    return "";
  }
}

/* 문항 하나를 OE → pplx 순서로 물어 근거 원문을 돌려준다. */
export function evidenceFor(it) {
  const options = optionsOf(it);
  if (!t(it.stem_clean || it.stem) || options.length < 2) return null;
  const question = questionText(it);

  /* oe 는 짧은 답을 stdout 에 바로 쓰고, 긴 답만 `file: <경로>` 로 넘긴다. 둘 다 받는다. */
  const oeText = (() => {
    const oe = spawnSync("oe", ["--plain", question], { encoding: "utf8", timeout: 240000 });
    if (oe.status !== 0) return "";
    const out = `${oe.stdout || ""}\n${oe.stderr || ""}`;
    const match = out.match(/^file:\s*(.+)$/m);
    if (match) {
      try { return fs.readFileSync(match[1].trim(), "utf8"); } catch { return ""; }
    }
    return out.trim().length > 200 ? out : "";
  })();
  if (oeText) return { text: oeText, source: "oe" };

  const pplx = spawnSync("pplx", [question, "gpt6_2_sol_thinking", "copilot"], { encoding: "utf8", timeout: 240000 });
  if (pplx.status === 0) {
    try {
      const text = String(JSON.parse(pplx.stdout).text || "");
      if (text.trim()) return { text, source: "pplx" };
    } catch { /* 다음 */ }
  }
  return null;
}

/* OE → pplx 순서로 근거를 구하고, 없으면 null 을 돌려준다(지어내지 않는다). */
export async function lookupAnswer(it) {
  const options = optionsOf(it);
  if (!t(it.stem_clean || it.stem) || options.length < 2) return null;
  const question = questionText(it);

  let text = "";
  let source = "";

  const oe = spawnSync("oe", ["--plain", question], { encoding: "utf8", timeout: 240000 });
  if (oe.status === 0) {
    const match = `${oe.stdout || ""}\n${oe.stderr || ""}`.match(/^file:\s*(.+)$/m);
    if (match) {
      try {
        text = fs.readFileSync(match[1].trim(), "utf8");
        source = "oe";
      } catch { /* 다음 */ }
    }
  }

  if (!text.trim()) {
    const pplx = spawnSync("pplx", [question, "gpt6_2_sol_thinking", "copilot"], { encoding: "utf8", timeout: 240000 });
    if (pplx.status === 0) {
      try {
        text = String(JSON.parse(pplx.stdout).text || "");
        source = "pplx";
      } catch { text = ""; }
    }
  }

  if (!text.trim()) return null;

  const direct = directAnswer(text, options.length);
  const answer = direct || (await extractAnswer(text, it));
  if (!answer) return null;
  return { answer, source };
}

/* 파일에 반영 — 정답이 비어 있을 때만 */
export async function fillMissingAnswer(file, it) {
  if (t(it.answer)) return null;
  const hit = await lookupAnswer(it);
  if (!hit) return null;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!t(data.answer)) {
    data.answer = hit.answer;
    data.answer_source = hit.source;
    fs.writeFileSync(file, JSON.stringify(data, null, 1) + "\n", "utf8");
  }
  return hit;
}
