#!/usr/bin/env node
/**
 * restructure_sections.mjs — 소단원 본문을 '꼭지 + 3~4문장 불릿' 형태로 재배치한다.
 *
 * 내용은 그대로 두고 배치만 바꾼다. 문장은 다듬을 수 있지만 항목·수치·약물명·이미지는
 * 남아야 한다. 실패하면 파일을 되돌린다.
 *
 *   node scripts/restructure_sections.mjs                 # section_audit 위반 전부
 *   node scripts/restructure_sections.mjs --division 소화기
 *   node scripts/restructure_sections.mjs --file 소화기.md --section 간염
 *   node scripts/restructure_sections.mjs --dry-run --limit 5 --parallel 4
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const BASE = path.join(ROOT, "base");
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const dry = argv.includes("--dry-run");
const onlyFile = arg("file", "");
const onlySection = arg("section", "");
const onlyDivision = arg("division", "");
const limit = Number(arg("limit", "0")) || 0;
const parallel = Number(arg("parallel", "3")) || 3;
const hierarchyMode = argv.includes("--hierarchy");

function files() {
  return fs.readdirSync(BASE).filter((name) => name.endsWith(".md")).sort();
}

function sectionRange(text, title) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => {
    const m = /^(#{2,6})\s+(.+)$/.exec(line.trim());
    return m && m[2].trim() === title;
  });
  if (start === -1) return null;
  const level = /^(#{2,6})/.exec(lines[start].trim())[1].length;
  let end = start + 1;
  while (end < lines.length) {
    const m = /^(#{1,6})\s+/.exec(lines[end].trim());
    if (m && m[1].length <= level) break;
    end += 1;
  }
  return { lines, start, end, level };
}

function auditRows() {
  const run = spawnSync("python3", ["scripts/section_audit.py", "--json"], { cwd: ROOT, encoding: "utf8" });
  if (run.status !== 1 && run.status !== 0) throw new Error(run.stderr || "section_audit 실패");
  return JSON.parse(run.stdout || "[]");
}

const norm = (line) =>
  line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/^#{1,6}\s*/, "")
    .replace(/^[-*]\s*/, "")
    .replace(/[^0-9A-Za-z가-힣]/g, "")
    .toLowerCase();

const SUFFIX = /(에서|에게|으로|부터|까지|이라|이며|하고|한다|된다|되며|하는|되는|에는|에도|은|는|이|가|을|를|의|에|로|와|과|도|만|며|함|음|됨|임|다)$/;
const stem = (value) => {
  let out = value.toLowerCase();
  out = out.replace(/^산소$/, "o2").replace(/^고농도$/, "100");
  if (!/[가-힣]/.test(out)) return out.replace(/s$/, "");
  for (let i = 0; i < 2; i += 1) out = out.replace(SUFFIX, "");
  return out;
};
const words = (line) =>
  line
    .split(/[^0-9A-Za-z가-힣]+/)
    .map(stem)
    .filter((word) => word.length >= 2);

function images(text) {
  return new Set([...text.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)].map((m) => m[1]));
}
function nums(text) {
  return new Set(text.match(/\d+(?:[.,]\d+)?/g) || []);
}
function latin(text) {
  return new Set(
    (text.match(/[A-Za-z][A-Za-z0-9-]{1,}/g) || [])
      .filter((w) => /^[A-Z0-9]+$/.test(w) || /[A-Z]/.test(w.slice(1)))
      .map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/s$/, ""))
      .filter((w) => w.length >= 3),
  );
}
function heads(text) {
  return [...text.matchAll(/^(#{2,6})\s+(.+)$/gm)].map((m) => ({ level: m[1].length, title: m[2].trim() }));
}
function orphanHeadings(text) {
  const lines = text.split("\n");
  const bad = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+(.+)$/.exec(lines[i].trim());
    if (!m) continue;
    let hasBody = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      const hm = /^(#{1,6})\s+/.exec(lines[j].trim());
      if (hm) {
        if (hm[1].length <= m[1].length) break;
        hasBody = true;
        break;
      }
      if (lines[j].trim()) {
        hasBody = true;
        break;
      }
    }
    if (!hasBody) bad.push(m[2].trim());
  }
  return bad;
}

function hierarchyIssues(body) {
  const lines = body.split("\n");
  const issues = [];
  let prev = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    const m = /^(#{2,6})\s+(.+)$/.exec(line);
    if (m) {
      const level = m[1].length;
      if (level >= 5) issues.push(`h${level} ${m[2]}`);
      if (prev && level - prev > 1) issues.push(`레벨 건너뜀 h${prev}→h${level}`);
      prev = level;
      continue;
    }
    if (/^\*\*[^*]+:?\*\*\s*$/.test(line) && /^#{3,6}\s+/.test((lines[i + 1] || "").trim())) {
      issues.push(`라벨 뒤 소제목: ${line.slice(0, 30)}`);
    }
    if (line.startsWith("-") && /^#{3,6}\s+/.test((lines[i + 1] || "").trim())) {
      issues.push("불릿 뒤 소제목");
    }
  }
  return issues;
}

function hierarchyPromptFor(title, body, level) {
  return [
    "너는 한국어 의학 교재의 편집자다. 아래 소단원의 계층만 바로잡는다.",
    "내용·수치·약물명·검사명·약어는 그대로 둔다. 문장은 다듬어도 되지만 항목은 빼지 않는다.",
    "",
    "계층 규칙(최대 3단):",
    `1) 첫 줄은 '${"#".repeat(level)} ${title}' 로 시작한다.`,
    "2) 그 아래는 '**꼭지:**' → 불릿의 2단만 쓴다. 병태생리·원인·증상·진단·감별·치료·예후가 꼭지다.",
    "3) 기존 '####'·'#####' 소제목은 계층을 깨면 굵은 항목('**이름:**')이나 불릿 머리로 바꿔도 된다.",
    "   · 소제목 글자와 그 아래 내용은 하나도 빼지 않는다.",
    "   · '**꼭지:**' 바로 다음 줄에 '#' 소제목을 두지 않는다.",
    "4) 불릿 하나 = 하위 주제 하나, 3~4문장. 한 문장짜리 불릿을 남발하지 않는다.",
    "5) 서로 다른 질환·대상은 한 문단에 뭉치지 말고 각각 불릿으로 쓴다.",
    "6) 이미지(![](…))는 원래 위치 근처에 둔다. 표(| … |)는 표로 유지한다.",
    "7) 같은 사실을 두 번 쓰지 않는다.",
    "",
    "출력은 고친 마크다운만. 설명·코드펜스 금지.",
    "",
    "```markdown",
    body,
    "```",
  ].join("\n");
}

function promptFor(title, body, level = 3) {
  return [
    "너는 한국어 의학 교재의 편집자다. 아래 소단원 하나를 시험장에서 읽기 좋게 재배치한다.",
    "내용은 그대로 두고 배치만 바꾼다. 문장은 더 짧고 부드럽게 다듬어도 된다.",
    "",
    "규칙:",
    "1) 항목·수치·단위·약물명·검사명·약어·족보 표시(￥)는 빼지 않는다. 영문 약어는 그대로 둔다.",
    "2) 소단원을 3~5개 꼭지로 나눈다. 꼭지는 병태생리·원인/위험인자·증상·진단·감별·치료·예후다.",
    "   · 꼭지는 '**라벨:**' 한 줄로 열고, 그 아래에 하위 주제 불릿을 둔다.",
    "   · 같은 라벨을 두 번 쓰지 않는다.",
    "3) 불릿 하나 = 하위 주제 하나. 불릿 하나를 3~4문장으로 쓴다.",
    "   · 한 문장짜리 불릿을 연달아 늘어놓지 않는다. 짧은 항목은 한 불릿으로 합친다.",
    "   · 서로 다른 대상(IBS-D/C/통증, 감별 질환 등)은 한 문단에 뭉치지 말고 각각 별도 불릿으로 쓴다.",
    "   · 약물 목록·수치 같은 단순 열거는 한 불릿 안에서 쉼표·세미콜론으로 잇는다.",
    "4) 중복 문장은 하나로 합친다. 같은 사실을 두 번 쓰지 않는다.",
    "5) 이미지(![](…))는 원래 있던 위치 근처에 둔다. 새로 만들지 않는다.",
    "6) 기존 '#' 제목은 레벨까지 그대로 둔다. 새 제목을 만들지 않는다.",
    "7) 표(| … |)는 표로 유지한다.",
    "",
    "출력은 재배치한 마크다운만. 설명·코드펜스 금지.",
    `첫 줄은 '${"#".repeat(level)} ${title}' 로 시작한다.`,
    "",
    "```markdown",
    body,
    "```",
  ].join("\n");
}

const stripFence = (text) => text.replace(/^```(?:markdown)?\n/, "").replace(/\n```$/, "").trim();

function survives(source, answer) {
  const after = norm(answer);
  const sourceWords = words(source);
  if (!sourceWords.length) return true;
  const hits = sourceWords.filter((word) => after.includes(word)).length;
  return hits / sourceWords.length >= 0.7;
}

function validate(title, before, after) {
  if (!after.trim()) return "빈 응답";
  const range = sectionRange(before, title);
  if (!range) return "원본 섹션 없음";
  if (!new RegExp(`^#{${range.level}}\\s+`).test(after)) return "형식 위반";

  const contentLines = (text) =>
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length >= 8 &&
          !line.startsWith("#") &&
          !line.startsWith("![") &&
          !line.startsWith("|") &&
          !line.startsWith("<"),
      );

  // 짧은 줄은 어절이 6개 이하이므로 50%만 남아도 같은 내용으로 본다.
  const survivesLine = (line, answer) => {
    const parts = [...new Set(words(line))];
    if (!parts.length) return true;
    const after = norm(answer);
    const hits = parts.filter((word) => after.includes(word)).length;
    const threshold = parts.length <= 6 ? 0.5 : 0.7;
    return hits / parts.length >= threshold;
  };
  const lost = contentLines(before).filter((line) => !survivesLine(line, after));
  if (lost.length) return `내용 사라짐: ${lost[0].slice(0, 60)}`;

  const lostImages = [...images(before)].filter((src) => !images(after).has(src));
  if (lostImages.length) return `이미지 사라짐: ${lostImages[0]}`;

  const afterNums = nums(after);
  // 제목 번호("3) …")는 재배치하며 빠질 수 있으므로 수치 검사에서 제외한다.
  const beforeForNums = before
    .split("\n")
    .filter((line) => !/^#{1,6}\s/.test(line.trim()))
    .join("\n");
  const lostNums = [...nums(beforeForNums)].filter((value) => !afterNums.has(value));
  if (lostNums.length) return `수치 사라짐: ${lostNums.slice(0, 4).join(",")}`;

  const afterSquashed = after.toLowerCase().replace(/[^a-z0-9]/g, "");
  const lostLatin = [...latin(before)].filter((word) => !afterSquashed.includes(word));
  if (lostLatin.length) return `고유명 사라짐: ${lostLatin.slice(0, 4).join(",")}`;

  const afterTitles = new Map(heads(after).map((h) => [h.title.replace(/\s+/g, ""), h.level]));
  const flatAfter = norm(after);
  for (const h of heads(before)) {
    const key = h.title.replace(/\s+/g, "");
    const level = afterTitles.get(key);
    if (level === undefined) {
      // '1) 진단' 같은 번호 제목은 번호가 빠져도 글자가 남으면 통과.
      const stripped = h.title.replace(/^\d+[).]\s*/, "").replace(/\s+/g, "");
      if (flatAfter.includes(norm(h.title)) || (stripped && flatAfter.includes(norm(stripped)))) continue;
      return `소제목 사라짐: ${h.title}`;
    }
    if (level !== h.level) return `레벨 변경: ${h.title}`;
  }
  const beforeOrphans = new Set(orphanHeadings(before));
  const newOrphans = orphanHeadings(after).filter((t) => !beforeOrphans.has(t));
  if (newOrphans.length) return `빈 제목: ${newOrphans[0]}`;
  return "";
}

async function fixOne(file, title) {
  const filePath = path.join(BASE, file);
  const text = fs.readFileSync(filePath, "utf8");
  const range = sectionRange(text, title);
  if (!range) return { ok: false, file, title, reason: "섹션 없음" };
  const body = range.lines.slice(range.start, range.end).join("\n").trim();

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let answer;
    try {
      const prompt = hierarchyMode ? hierarchyPromptFor(title, body, range.level) : promptFor(title, body, range.level);
      answer = stripFence(await complete(prompt, { maxTokens: 24000 }));
    } catch (error) {
      if (attempt === 2) return { ok: false, file, title, reason: error.message.slice(0, 80) };
      continue;
    }
    const hierarchy = hierarchyMode ? hierarchyIssues(answer) : [];
    const reason = hierarchy.length ? `계층 남음: ${hierarchy[0]}` : validate(title, body, answer);
    if (reason) {
      if (attempt === 2) return { ok: false, file, title, reason };
      continue;
    }
    if (!dry) {
      const updated = [...range.lines.slice(0, range.start), `${answer.trim()}\n`, ...range.lines.slice(range.end)].join("\n");
      fs.writeFileSync(filePath, updated, "utf8");
    }
    return { ok: true, file, title };
  }
  return { ok: false, file, title, reason: "실패" };
}

async function main() {
  let targets;
  if (onlyFile && onlySection) {
    targets = [{ file: onlyFile, section: onlySection }];
  } else if (hierarchyMode) {
    targets = [];
    for (const file of files()) {
      if (onlyFile && file !== onlyFile) continue;
      if (onlyDivision && !file.startsWith(onlyDivision)) continue;
      const text = fs.readFileSync(path.join(BASE, file), "utf8");
      for (const part of text.split(/^### /m).slice(1)) {
        const title = part.split("\n", 1)[0].trim();
        const body = part.slice(title.length);
        if (hierarchyIssues(body).length) targets.push({ file, section: title });
      }
    }
  } else {
    targets = auditRows().filter((row) => !onlyFile || row.file === onlyFile).filter((row) => !onlyDivision || row.file.startsWith(onlyDivision))
      // 소단원 안 `####` 소제목 단위로 점검된 행은 그 제목으로 찾는다.
      .map((row) => ({ file: row.file, section: row.section.includes(" / ") ? row.section.split(" / ").pop() : row.section }));
  }
  if (limit) targets = targets.slice(0, limit);
  if (!targets.length) {
    console.log("재배치할 소단원 없음");
    return;
  }
  console.log(`대상 ${targets.length}개 소단원 · 파일 ${new Set(targets.map((t) => t.file)).size}개`);
  const results = [];
  // 같은 파일은 한 워커가 순서대로 처리한다(동시 쓰기로 덮어쓰지 않게).
  const byFile = new Map();
  for (const target of targets) {
    if (!byFile.has(target.file)) byFile.set(target.file, []);
    byFile.get(target.file).push(target);
  }
  const groups = [...byFile.values()];
  let cursor = 0;
  const worker = async () => {
    while (cursor < groups.length) {
      const group = groups[cursor++];
      for (const target of group) {
        const result = await fixOne(target.file, target.section);
        console.log(`  ${result.ok ? "✓" : "✗"} ${result.file} — ${result.title}${result.reason ? ` (${result.reason})` : ""}`);
        results.push(result);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, groups.length) }, worker));
  const failed = results.filter((result) => !result.ok);
  console.log(`완료: 성공 ${results.length - failed.length} · 실패 ${failed.length}`);
}

main();
