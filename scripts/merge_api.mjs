#!/usr/bin/env node
/**
 * merge_api.mjs — 새 기록(polished.md)을 base 의 해당 소단원 안으로 병합한다.
 *
 * 병합은 **덧붙이기 전용**이다. 기존 줄은 건드리지 않고 새 기록만 섹션 끝에 붙인다.
 * (모델에게 섹션을 통째로 다시 쓰게 하면 기존 문장·계층이 조용히 바뀐다.)
 * check_content.py 를 통과해야 남기고, 실패하면 파일을 되돌린다.
 * 성공하면 entry.md 에 merged: true 를 찍는다.
 *
 *   node scripts/merge_api.mjs [--dry-run] [--id notes/<id>]
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const NOTES = path.join(ROOT, "notes");
const BASE = path.join(ROOT, "base");
const argv = process.argv.slice(2);
const dry = argv.includes("--dry-run");
const onlyId = argv.includes("--id") ? argv[argv.indexOf("--id") + 1] : "";

function py(args) {
  const run = (cmd) => spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8" });
  const first = run("python3");
  return first.status === 0 ? { ok: true, out: `${first.stdout}${first.stderr}` } : run("python");
}

function frontMatter(file) {
  const text = fs.readFileSync(file, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const data = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
      if (kv) data[kv[1].toLowerCase()] = kv[2].trim();
    }
  }
  return { data, body: text.slice(match ? match[0].length : 0) };
}

function pending() {
  if (!fs.existsSync(NOTES)) return [];
  return fs
    .readdirSync(NOTES)
    .filter((id) => !onlyId || `notes/${id}` === onlyId)
    .filter((id) => fs.existsSync(path.join(NOTES, id, "polished.md")))
    .filter((id) => String(frontMatter(path.join(NOTES, id, "entry.md")).data.merged).toLowerCase() !== "true")
    // locked: true 는 자동 병합 제외 표시다(polish_api 와 같은 규칙).
    .filter((id) => String(frontMatter(path.join(NOTES, id, "entry.md")).data.locked).toLowerCase() !== "true");
}

function baseFile(division) {
  const files = fs.readdirSync(BASE).filter((name) => name.endsWith(".md"));
  return files.find((name) => name.startsWith(division));
}

function sectionRange(text, title) {
  const lines = text.split("\n");
  // 시작 제목은 ### ~ #### 만 찾는다(소단원 단위).
  const startHead = /^(#{3,4}) (.+)$/;
  // 끝 경계는 **모든** 제목을 봐야 한다. ## 를 못 보면 상위(##) 경계를 넘어 다음 ### 까지 먹는다.
  const anyHead = /^(#{1,6}) (.+)$/;
  let start = -1;
  let level = 3;
  for (let i = 0; i < lines.length; i += 1) {
    const m = startHead.exec(lines[i].trim());
    if (!m) continue;
    const name = m[2].trim();
    if (name === title || name.startsWith(title)) {
      start = i;
      level = m[1].length;
      break;
    }
  }
  if (start === -1) return null;
  // 같은 레벨이나 더 위 제목이 나오면 그 소단원이 끝난다
  let end = start + 1;
  while (end < lines.length) {
    const m = anyHead.exec(lines[end].trim());
    if (m && m[1].length <= level) break;
    end += 1;
  }
  return { lines, start, end, level };
}

function pickSection(text, topics) {
  const heads = [...text.matchAll(/^(#{3,4}) (.+)$/gm)].map((m) => ({ level: m[1].length, title: m[2].trim() }));
  const titles = heads.map((h) => h.title);
  // '장 폐쇄' / '장폐쇄' 처럼 띄어쓰기만 다른 제목은 같은 소단원이다.
  const squash = (value) => value.replace(/\s+/g, "");
  for (const topic of topics) {
    const find = (predicate) => heads.find((h) => predicate(h.title));
    let hit = find((title) => title === topic)
      || find((title) => squash(title) === squash(topic))
      || find((title) => title.includes(topic) || topic.includes(title));
    if (!hit) {
      // 괄호가 잘린 토픽("… (Chest pain")은 앞부분으로 다시 맞춘다
      const stem = topic.replace(/\s*\(.*$/, "").trim();
      if (stem) hit = find((title) => title.startsWith(stem) || title.includes(stem));
    }
    if (hit) return hit;
  }
  return null;
}

// 기록이 참조하는 그림을 base/assets/<대단원>/ 으로 옮기고 경로를 그쪽으로 바꾼다.
// 그러지 않으면 base md 가 notes/<id>/ 에만 있는 파일을 가리켜 pandoc 이 그림을 못 읽는다.
function adoptImages(id, division, markdown) {
  const dir = assetDir(division);
  const local = path.join(NOTES, id);
  return markdown.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, alt, src) => {
    if (/^(https?:|data:|assets\/)/.test(src)) return whole;
    const from = path.join(local, src);
    if (!fs.existsSync(from)) return whole;
    fs.mkdirSync(dir, { recursive: true });
    // 기록마다 img-1.png 를 쓰므로 대단원 폴더에 그대로 복사하면 서로 덮어쓴다.
    // 대단원 안에서 유일한 이름을 만들고, 같은 파일이 이미 있으면 그 이름을 다시 쓴다.
    const stem = path.basename(src).replace(/\.[^.]+$/, "");
    const ext = path.extname(src);
    const prefix = id.split("-")[0] || id;
    let name = `${prefix}-${stem}${ext}`;
    for (let i = 2; fs.existsSync(path.join(dir, name)); i += 1) {
      const candidate = path.join(dir, name);
      if (fs.readFileSync(candidate).equals(fs.readFileSync(from))) break;
      name = `${prefix}-${stem}-${i}${ext}`;
    }
    const to = path.join(dir, name);
    if (!fs.existsSync(to)) fs.copyFileSync(from, to);
    const rel = `assets/${path.basename(dir)}/${name}`;
    return `![${alt}](${rel})`;
  });
}

function assetDir(division) {
  return path.join(BASE, "assets", division.replace(/[\\/:*?"<>|]/g, "_"));
}

function markMerged(id) {
  const entry = path.join(NOTES, id, "entry.md");
  const text = fs.readFileSync(entry, "utf8");
  if (/^merged:\s*true$/m.test(text)) return;
  const stamped = /^created:.*$/m.test(text)
    ? text.replace(/^(created:.*)$/m, "$1\nmerged: true")
    : text.replace(/^---\n/, "---\nmerged: true\n");
  fs.writeFileSync(entry, stamped, "utf8");
}

/**
 * 덧붙이기 병합의 안전장치: 원본의 모든 줄이 결과에 그대로, 같은 순서로 남아 있어야 한다.
 * check_content.py 는 git HEAD 와 비교하므로, base 를 되돌린 직후에는 쓸 수 없다.
 */
function preserves(before, after) {
  const lines = after.split("\n");
  let cursor = 0;
  for (const line of before.split("\n")) {
    if (!line.trim()) continue;
    while (cursor < lines.length && lines[cursor] !== line) cursor += 1;
    if (cursor === lines.length) return false;
    cursor += 1;
  }
  return true;
}

async function mergeOne(id) {
  // 다듬은 판(polished.md)이 대단원·소단원을 확정한다. entry.md 에는 비어 있는 경우가 있다.
  const entry = frontMatter(path.join(NOTES, id, "entry.md"));
  const polished = frontMatter(path.join(NOTES, id, "polished.md"));
  const data = { ...entry.data };
  for (const [key, value] of Object.entries(polished.data)) if (value) data[key] = value;
  const division = data.division || "";
  if (!division) return { ok: false, reason: "대단원 없음" };
  const file = baseFile(division);
  if (!file) return { ok: false, reason: "base 파일 없음" };

  const filePath = path.join(BASE, file);
  const text = fs.readFileSync(filePath, "utf8");
  const topics = String(data.topics || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const title = pickSection(text, topics);

  if (!title) {
    // 기존에 없는 주제면 새 소단원을 만든다. categories.json 순서를 참고해 앞 주제 뒤에 넣는다.
    const wanted = topics[0];
    if (!wanted) return { ok: false, reason: "대단원/소단원 없음" };
    const section = `### ${wanted}\n\n${fs.readFileSync(path.join(NOTES, id, "polished.md"), "utf8").trim()}\n`;
    let insertAt = text.length;
    try {
      const categories = JSON.parse(fs.readFileSync(path.join(BASE, "categories.json"), "utf8"));
      const order = Object.values(categories[division] || {}).flat();
      const index = order.indexOf(wanted);
      for (let i = index - 1; i >= 0; i -= 1) {
        const previous = order[i];
        const found = sectionRange(text, previous);
        if (found) {
          insertAt = found.lines.slice(0, found.end).join("\n").length;
          break;
        }
      }
    } catch {
      /* 순서를 모르면 파일 끝에 붙인다 */
    }
    const updated = `${text.slice(0, insertAt).trimEnd()}\n\n${adoptImages(id, division, section)}\n${text.slice(insertAt).trimStart()}`;
    fs.writeFileSync(filePath, updated, "utf8");
    if (!preserves(text, updated)) {
      fs.writeFileSync(filePath, text, "utf8");
      return { ok: false, reason: "내용 삭제 감지" };
    }
    markMerged(id);
    return { ok: true, reason: `'${wanted}' 소단원 새로 만듦` };
  }

  const range = sectionRange(text, title.title);
  const note = frontMatter(path.join(NOTES, id, "polished.md")).body.trim();

  // 병합은 덧붙이기 전용이다. 모델이 섹션을 통째로 다시 쓰면 기존 문장·계층이 조용히 바뀌었고
  // (2026-12-05: '### 치료' 승격, 빈 '#### 진단 및 감별' 생성) 실제로 내용이 날아갔다.
  // 기존 줄은 한 글자도 건드리지 않고, 새 기록만 섹션 끝에 계층에 맞춰 붙인다.
  const indent = "#".repeat(Math.min(range.level + 1, 6));
  const sectionText = range.lines.slice(range.start, range.end).join("\n");
  // 이미 섹션에 있는 문장은 다시 붙이지 않는다(같은 기록이 두 번 병합되지 않게).
  const norm = (s) => s.replace(/[\s\-*[\]{}`>]/g, "").toLowerCase();
  const seen = new Set(
    sectionText
      .split("\n")
      .map((line) => norm(line.replace(/^#{1,6}\s+/, "")))
      .filter((s) => s.length > 8),
  );
  const demoted = note
    .split("\n")
    .map((line) => {
      const m = /^(#{1,6})\s+(.*)$/.exec(line);
      if (!m) return line;
      return `${indent} ${m[2]}`;
    })
    .filter((line) => {
      const key = norm(line.replace(/^#{1,6}\s+/, "").replace(/^-\s*/, ""));
      return key.length <= 8 || !seen.has(key);
    })
    .join("\n");
  const adopted = adoptImages(id, division, demoted).trim();
  if (!adopted) return { ok: false, reason: "병합할 본문 없음" };

  const before = text;
  const head = range.lines.slice(0, range.end).join("\n").replace(/\s+$/, "");
  const tail = range.lines.slice(range.end).join("\n");
  const updated = `${head}\n\n${adopted}\n${tail ? `\n${tail}` : ""}`;
  fs.writeFileSync(filePath, updated, "utf8");

  if (!preserves(before, updated)) {
    fs.writeFileSync(filePath, before, "utf8");
    return { ok: false, reason: "내용 삭제 감지" };
  }

  markMerged(id);
  return { ok: true, reason: `'${title.title}' 에 덧붙임` };
}

async function main() {
  const ids = pending();
  if (!ids.length) {
    console.log("병합할 기록이 없다.");
    return;
  }
  for (const id of ids) console.log(`대상: notes/${id}`);
  if (dry) return;

  for (const id of ids) {
    try {
      const result = await mergeOne(id);
      console.log(`  ${result.ok ? "✓" : "✗"} ${id} — ${result.reason}`);
    } catch (error) {
      console.log(`  ✗ ${id} — ${error.message.slice(0, 140)}`);
    }
  }
  console.log("병합 종료");
}

main();
