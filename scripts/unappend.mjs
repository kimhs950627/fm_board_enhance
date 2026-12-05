#!/usr/bin/env node
/**
 * unappend.mjs — merge_api 가 섹션 끝에 '이어붙인' 기록 블록을 base 에서 걷어낸다.
 *
 * 지금 base 는  [원래 docx 본문] + [노트 A 이어붙임] + [노트 B 이어붙임] …  형태다.
 * 그대로 의미 병합하면 '이미 붙은 내 글'을 또 병합해 중복만 는다. 먼저 걷어낸다.
 *
 * 지우는 기준 (두 조건을 모두 만족해야 지운다)
 *   1) 그 줄이 노트 polished.md 에 있다
 *   2) 그 줄이 docx 원본(66a88c5)에 없다
 * 즉 '내가 새로 쓴 줄'만 지운다. docx 에도 있는 줄은 다듬여도 남긴다.
 *
 *   node scripts/unappend.mjs --division 소화기 [--dry-run]
 *   node scripts/unappend.mjs --id notes/<id> [--dry-run]
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const NOTES = path.join(ROOT, "notes");
const BASE = path.join(ROOT, "base");
const ORIGIN = "66a88c5"; // docx 최초 추출본
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const dry = argv.includes("--dry-run");
const onlyDivision = arg("division", "");
const onlyId = arg("id", "");

function frontMatter(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { data: {}, body: "" };
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const data = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
      if (kv) data[kv[1].toLowerCase()] = kv[2].trim();
    }
  }
  return { data, body: text.slice(match ? match[0].length : 0).trim() };
}

function baseFile(division) {
  const files = fs.readdirSync(BASE).filter((name) => name.endsWith(".md"));
  return files.find((name) => name.startsWith(division)) || files.find((name) => name === `${division}.md`);
}

function originText(file) {
  const result = spawnSync("git", ["show", `${ORIGIN}:base/${file}`], { cwd: ROOT, encoding: "utf8" });
  return result.status === 0 ? result.stdout : "";
}

/** 비교용 정규화 — 문자·숫자만 남긴다(불릿·서식·문장부호는 무시). */
function norm(line) {
  return line
    .replace(/\{width[^}]*\}/g, "")
    .replace(/^#{1,6}\s*/, "")
    .replace(/^[-*]\s*/, "")
    .replace(/[^0-9A-Za-z가-힣]/g, "")
    .toLowerCase();
}

/** 부분 일치 판정: 짧은 쪽이 긴 쪽 안에 들어 있으면 같은 내용으로 본다. */
function contains(haystacks, needle) {
  for (const hay of haystacks) {
    if (!hay) continue;
    if (hay.includes(needle) || needle.includes(hay)) return true;
  }
  return false;
}

function noteFor(id) {
  const data = { ...frontMatter(path.join(NOTES, id, "entry.md")).data };
  const polished = frontMatter(path.join(NOTES, id, "polished.md"));
  for (const [k, v] of Object.entries(polished.data)) if (v) data[k] = v;
  return { data, body: polished.body };
}

function main() {
  const ids = fs
    .readdirSync(NOTES)
    .filter((id) => !onlyId || `notes/${id}` === onlyId)
    .filter((id) => fs.existsSync(path.join(NOTES, id, "polished.md")));

  const byFile = new Map();
  for (const id of ids) {
    const { data, body } = noteFor(id);
    const division = data.division || "";
    if (!division) continue;
    if (onlyDivision && division !== onlyDivision) continue;
    const file = baseFile(division);
    if (!file) continue;
    if (!byFile.has(file)) byFile.set(file, []);
    byFile.get(file).push({
      id,
      lines: body
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length >= 12 && !l.startsWith("!["))
        .map(norm)
        .filter(Boolean),
    });
  }

  for (const [file, notes] of byFile) {
    const filePath = path.join(BASE, file);
    const text = fs.readFileSync(filePath, "utf8");
    const originLines = originText(file)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length >= 12 && !l.startsWith("!["))
      .map(norm)
      .filter(Boolean);

    const keep = [];
    let removed = 0;
    for (const line of text.split("\n")) {
      const raw = line.trim();
      const k = norm(raw);
      // 이미지 줄·짧은 줄·빈 줄은 그대로 둔다
      if (!raw || raw.startsWith("![") || raw.startsWith("#") || k.length < 12) {
        keep.push(line);
        continue;
      }
      const inNote = notes.some((n) => contains(n.lines, k));
      const inOrigin = contains(originLines, k);
      if (inNote && !inOrigin) {
        removed += 1;
        continue;
      }
      keep.push(line);
    }

    const cleaned = keep.join("\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]+$/gm, "").replace(/\s+$/, "\n");
    console.log(`${file}: 이어붙인 줄 ${removed}개 제거 (노트 ${notes.length}건)`);
    if (!dry) fs.writeFileSync(filePath, cleaned, "utf8");
  }
}

main();
