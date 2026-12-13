#!/usr/bin/env node
/**
 * restructure_outline.mjs — base/*.md 의 소단원(h3)을 중단원(h2) 아래로 묶는다.
 *
 * 지금 base 문서는 대단원(h1, 파일) 아래에 소단원(h3)만 평평하게 늘어서 있고,
 * 중단원(h2)은 소화기·심혈관 두 파일에만 있다. 그래서 목차가 길고 질환 묶음이 안 보인다.
 *
 * 이 스크립트는 **제목만** LLM 에 보내 "총론 → 질환1 → 질환2" 순서의 2단 목차를 받는다.
 * 본문은 한 글자도 보내지 않고, 적용할 때도 블록을 통째로 옮기기만 한다(텍스트 보존).
 *
 *   node scripts/restructure_outline.mjs --dry-run        # 제안만 출력
 *   node scripts/restructure_outline.mjs                  # 전체 적용
 *   node scripts/restructure_outline.mjs --file 심혈관.md  # 한 파일만
 *
 * 안전장치
 *   - 제안에 없는 소단원·중복·누락이 있으면 그 파일은 건드리지 않는다(원문 유지).
 *   - 옮긴 뒤 본문 단어 수가 같아야 한다. 다르면 되돌린다.
 */

import fs from "node:fs";
import path from "node:path";
import { complete } from "./llm.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const BASE = path.join(ROOT, "base");
const HEADING = /^(#{2,5})\s+(.+?)\s*$/;

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const ONLY = args.includes("--file") ? args[args.indexOf("--file") + 1] : "";

function splitFile(text) {
  const lines = text.split("\n");
  let start = 0;
  if (lines[0] === "---") {
    const end = lines.indexOf("---", 1);
    if (end > 0) start = end + 1;
  }
  const head = lines.slice(0, start).join("\n");
  const body = lines.slice(start);

  const units = [];
  const stray = [];
  let current = null;
  for (const line of body) {
    const m = line.match(HEADING);
    const level = m ? m[1].length : 0;
    if (level === 3) {
      if (current) units.push(current);
      current = { title: m[2].trim(), lines: [line] };
      continue;
    }
    if (level === 2) {
      // 기존 중단원 제목 — 목차 힌트로만 쓰고 새로 만든다
      if (current) { units.push(current); current = null; }
      stray.push({ kind: "group", title: m[2].trim() });
      continue;
    }
    if (!current) {
      if (line.trim()) stray.push({ kind: "text", text: line });
      continue;
    }
    current.lines.push(line);
  }
  if (current) units.push(current);
  return { head, units, stray };
}

function words(text) {
  return text.replace(/[#>*_`~\-[\]{}]/g, "").split(/\s+/).filter(Boolean).length;
}

function promptFor(file, division, titles, groups) {
  return [
    "너는 한국어 의학 교재의 목차 편집자다. 아래 소단원 제목 목록을 중단원으로 묶어 2단 목차를 만든다.",
    `대단원: ${division} (base/${file})`,
    groups.length ? `지금 있는 중단원: ${groups.join(" / ")}` : "지금은 중단원이 없다(새로 만든다).",
    "",
    "규칙:",
    "1) 소단원 제목은 글자 하나도 바꾸지 않는다. 주어진 문자열을 그대로 복사한다.",
    "2) 모든 소단원을 정확히 한 번씩 넣는다. 빠뜨리거나 새로 만들지 않는다.",
    "3) 중단원은 2~6개가 적당하다. 중단원 이름은 2~12자 한국어 의학 용어(예: 위장관, 간, 심부전).",
    "4) 순서: 총론·개요·증상·접근 같은 일반 항목이 먼저, 그 뒤 질환별, 마지막에 공통 치료·예방.",
    "5) 같은 중단원 안에서도 총론 → 질환1 → 질환2 순서로 나열한다.",
    "6) 소단원 3개 이하면 중단원을 나누지 않고 하나로 둔다.",
    "",
    "출력은 JSON 만. 설명·코드펜스 금지.",
    '형식: {"groups":[{"group":"중단원 이름","units":["소단원 제목", ...]}]}',
    "",
    "소단원 제목:",
    ...titles.map((t) => `- ${t}`),
  ].join("\n");
}

function parseAnswer(text) {
  const clean = text.replace(/^```(?:json)?\n?/, "").replace(/\n?```$/, "").trim();
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start === -1 || end === -1) throw new Error("JSON 없음");
  return JSON.parse(clean.slice(start, end + 1));
}

function validate(proposal, titles) {
  if (!Array.isArray(proposal.groups) || !proposal.groups.length) return "groups 없음";
  const seen = [];
  for (const g of proposal.groups) {
    if (!g || typeof g.group !== "string" || !g.group.trim()) return "중단원 이름 없음";
    if (g.group.includes("#")) return "중단원 이름에 #";
    if (!Array.isArray(g.units) || !g.units.length) return `빈 중단원: ${g.group}`;
    for (const u of g.units) seen.push(String(u).trim());
  }
  if (seen.length !== titles.length) return `개수 불일치 ${seen.length} != ${titles.length}`;
  const want = new Set(titles);
  const got = new Set(seen);
  if (got.size !== seen.length) return "중복된 소단원";
  for (const u of seen) if (!want.has(u)) return `없는 소단원: ${u}`;
  for (const t of titles) if (!got.has(t)) return `빠진 소단원: ${t}`;
  return "";
}

function render(head, groups, unitMap) {
  const out = [head.trimEnd(), ""];
  for (const g of groups) {
    out.push(`## ${g.group.trim()}`, "");
    for (const title of g.units) {
      const unit = unitMap.get(String(title).trim());
      out.push(unit.lines.join("\n").replace(/\s+$/, ""), "");
    }
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n") + "\n";
}

async function main() {
  const files = fs
    .readdirSync(BASE)
    .filter((name) => name.endsWith(".md"))
    .filter((name) => !ONLY || name === ONLY)
    .sort();

  let changed = 0;
  let skipped = 0;

  for (const file of files) {
    const filePath = path.join(BASE, file);
    const text = fs.readFileSync(filePath, "utf8");
    const { head, units, stray } = splitFile(text);
    if (units.length < 3) {
      console.log(`- ${file}: 소단원 ${units.length}개 — 건너뜀`);
      continue;
    }
    const titles = units.map((u) => u.title);
    if (new Set(titles).size !== titles.length) {
      console.log(`- ${file}: 소단원 제목 중복 — 건너뜀(수동 확인 필요)`);
      skipped += 1;
      continue;
    }
    const division = (text.match(/^division:\s*(.+)$/m) || [])[1] || file.replace(/\.md$/, "");
    const groups = stray.filter((s) => s.kind === "group").map((s) => s.title);

    let proposal = null;
    let reason = "";
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const prompt = promptFor(file, division, titles, groups) + (attempt > 1 ? `\n\n이전 출력이 규칙에 어긋났다: ${reason}` : "");
      try {
        proposal = parseAnswer(await complete(prompt, { maxTokens: 4000 }));
      } catch (error) {
        reason = `JSON 파싱 실패: ${error.message}`;
        continue;
      }
      reason = validate(proposal, titles);
      if (!reason) break;
    }
    if (!proposal || reason) {
      console.log(`- ${file}: 제안 거부(${reason}) — 원문 유지`);
      skipped += 1;
      continue;
    }

    const unitMap = new Map(units.map((u) => [u.title, u]));
    const next = render(head, proposal.groups, unitMap);
    const before = words(units.map((u) => u.lines.join("\n")).join("\n"));
    const after = words(proposal.groups.flatMap((g) => g.units.map((t) => unitMap.get(String(t).trim()).lines.join("\n"))).join("\n"));
    if (before !== after) {
      console.log(`- ${file}: 단어 수 불일치 ${before} → ${after} — 원문 유지`);
      skipped += 1;
      continue;
    }

    const shape = proposal.groups.map((g) => `${g.group}(${g.units.length})`).join(" · ");
    if (DRY) {
      console.log(`- ${file}: ${units.length}소단원 → ${proposal.groups.length}중단원 | ${shape}`);
      continue;
    }
    fs.writeFileSync(filePath, next, "utf8");
    changed += 1;
    console.log(`- ${file}: ${units.length}소단원 → ${proposal.groups.length}중단원 | ${shape}`);
  }

  console.log(DRY ? `\n미리보기 끝 — 건너뜀 ${skipped}` : `\n적용 ${changed}개 · 건너뜀 ${skipped}`);
}

main();
