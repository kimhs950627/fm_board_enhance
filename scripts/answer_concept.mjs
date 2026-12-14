#!/usr/bin/env node
/**
 * answer_concept.mjs — 정답을 정할 수 없는(보기 1~2개 등) 문항에 **개념 설명만** 채운다.
 *
 * 참고자료 우선순위
 *   1) 이미 만들어 둔 기본 교재(base/*.md → dist/base/*.html) 의 해당 소단원 절
 *   2) 절을 못 찾으면 exam/evidence 의 OE·국내지침 캐시
 *   3) 둘 다 없으면 일반 원칙(모델 지식) — 이 경우 표기에 그 사실을 남긴다
 *
 *   node scripts/answer_concept.mjs --dry
 *   node scripts/answer_concept.mjs --batch 10 --limit 10
 *   node scripts/answer_concept.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const CLASSIFIED = path.join(ROOT, "exam", "classified");
const BASE = path.join(ROOT, "base");
const EVIDENCE = path.join(ROOT, "exam", "evidence");
const LOG = path.join(ROOT, "logs", "answer-concept.log");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const DRY = args.includes("--dry");
const LIMIT = Number(flag("limit", "0")) || 0;
const BATCH = Number(flag("batch", "10")) || 10;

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

/* ---------- 기본 교재 절 찾기 ---------- */

const baseSections = new Map(); // division → [{title, body}]

function loadBase() {
  for (const name of fs.readdirSync(BASE)) {
    if (!name.endsWith(".md")) continue;
    const div = name.replace(/\.md$/, "");
    const text = fs.readFileSync(path.join(BASE, name), "utf8");
    const sections = [];
    let current = null;
    for (const line of text.split("\n")) {
      const m = line.match(/^(#{2,4})\s+(.+?)\s*$/);
      if (m) {
        if (current) sections.push(current);
        current = { title: m[2].trim(), body: [] };
        continue;
      }
      if (current) current.body.push(line);
    }
    if (current) sections.push(current);
    baseSections.set(div, sections.map((s) => ({ title: s.title, body: s.body.join("\n").trim() })));
  }
}

function norm(text) {
  return String(text).toLowerCase().replace(/[\s()[\]{}·,\/.\-:;"'`~!?]/g, "");
}

/* 주제 문자열과 제목이 가장 잘 겹치는 절을 고른다 */
function baseReference(div, topic) {
  const sections = baseSections.get(div) || baseSections.get(div.replace(/\s/g, "")) || [];
  if (!sections.length) return "";
  const target = norm(topic);
  let best = null;
  let bestScore = 0;
  for (const section of sections) {
    const title = norm(section.title);
    if (!title) continue;
    let score = 0;
    if (title === target) score = 100;
    else if (title.includes(target) || target.includes(title)) score = 70;
    else {
      const tokens = String(topic).split(/[\s()\/,·]+/).map(norm).filter((x) => x.length >= 2);
      score = tokens.reduce((sum, token) => sum + (title.includes(token) ? 10 : 0), 0);
    }
    if (score > bestScore && section.body.length > 80) {
      bestScore = score;
      best = section;
    }
  }
  if (!best || bestScore < 10) return "";
  return `[${div} · ${best.title}]\n${best.body.slice(0, 3000)}`;
}

function evidenceReference(div, topic) {
  const slug = `${div ? div + "-" : ""}${topic}`.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 80);
  for (const name of [`${slug}.kr.md`, `${slug}.md`]) {
    const file = path.join(EVIDENCE, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    if (text.length > 200) return text.slice(0, 2500);
  }
  return "";
}

function classify(id) {
  const file = path.join(CLASSIFIED, `${id}.json`);
  if (!fs.existsSync(file)) return { div: "", topic: "" };
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  return { div: t(data.division || data.div), topic: t(data.topic) };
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

function eligible(it) {
  if (t(it.explanation).length >= 80) return false;
  const stem = t(it.stem_clean || it.stem);
  if (!stem) return false;
  if (/복원\s*(안|불가|되지|안됨)|미복원|알 수 없/i.test(stem)) return false;
  return true;
}

/* ---------- 프롬프트 ---------- */

function promptFor(rows) {
  const blocks = rows.map(({ data, ref, div, topic }, i) => {
    const options = (data.options_clean || data.options || []).map(t).filter(Boolean);
    return [
      `[${i + 1}] id=${data.id} | ${div} · ${topic}`,
      `문제: ${t(data.stem_clean || data.stem)}`,
      options.length ? options.map((o, n) => `  ${n + 1}) ${o}`).join("\n") : "(보기 복원 없음)",
      data.answer ? `기록된 정답: ${t(data.answer)}` : "",
      ref ? `[참고자료]\n${ref}` : "",
    ].filter(Boolean).join("\n");
  });

  return [
    "너는 가정의학과 기출 해설을 쓰는 한국어 강사다.",
    "보기가 복원되지 않은 문항이 많다. 이 경우 **정답을 고르지 말고 개념만** 정리한다.",
    "",
    "규칙:",
    "1) 정답 번호를 말하지 않는다. '정답은 n번' 형태 금지.",
    "2) 3~5문장, 200~450자. 문제가 묻는 개념의 정의·감별·치료 원칙을 정리한다.",
    "3) [참고자료] 가 있으면 그 내용을 우선하고, 없으면 일반 원칙으로 쓴다.",
    "4) 참고자료에 없는 수치·용량은 지어내지 않는다.",
    "5) 한국어. 마크다운 금지(약물·검사명 영어 허용).",
    "",
    '출력은 JSON 만: {"items":[{"id":"...","explanation":"..."}]}',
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

async function main() {
  loadBase();
  const rows = allItems()
    .filter((entry) => eligible(entry.data))
    .map((entry) => {
      const { div, topic } = classify(entry.data.id);
      const ref = baseReference(div, topic) || evidenceReference(div, topic);
      return { ...entry, div, topic, ref };
    });

  const fromBase = rows.filter((row) => row.ref.startsWith("[")).length;
  log(`대상 ${rows.length}문항 (참고자료: 교재 ${fromBase} · 기타 ${rows.length - fromBase}) · 배치 ${BATCH}`);
  if (DRY) return;

  const target = LIMIT ? rows.slice(0, LIMIT) : rows;
  let done = 0;
  let failed = 0;

  for (let i = 0; i < target.length; i += BATCH) {
    const batch = target.slice(i, i + BATCH);
    try {
      const raw = await complete(promptFor(batch), { maxTokens: 5000 });
      const items = parseItems(raw);
      const byId = new Map(items.map((x) => [t(x.id), x]));
      let written = 0;
      for (const row of batch) {
        const hit = byId.get(row.data.id);
        if (!hit) continue;
        const explanation = t(hit.explanation);
        if (explanation.length < 80) continue;
        const data = JSON.parse(fs.readFileSync(row.file, "utf8"));
        if (t(data.explanation).length >= 80) continue;
        const label = row.ref ? "기본 교재·근거 자료" : "일반 원칙";
        data.explanation = explanation.replace(/\s+$/, "") +
          `\n\n※ 이 해설은 deepseek-v4.1-flash 가 ${label} 를 참고해 개념만 정리했습니다(정답 미확정).`;
        data.explanation_source = row.ref ? "concept" : "concept-general";
        fs.writeFileSync(row.file, JSON.stringify(data, null, 1) + "\n", "utf8");
        written += 1;
      }
      done += written;
      log(`배치 ${Math.floor(i / BATCH) + 1} — ${written}/${batch.length} 저장 (누적 ${done}/${target.length})`);
      if ((i / BATCH + 1) % 10 === 0) notify(`fm_board_enhance 개념설명 ${done}/${target.length} 저장`);
    } catch (error) {
      failed += batch.length;
      log(`배치 ${Math.floor(i / BATCH) + 1} 실패 — ${error.message.slice(0, 140)}`);
    }
  }

  log(`끝 — 저장 ${done} · 실패 ${failed}`);
  notify(`fm_board_enhance 개념설명 완료 — 저장 ${done}건 · 실패 ${failed}건`);
}

main().catch((error) => {
  log(`치명적 오류: ${error.stack || error.message}`);
  process.exit(1);
});
