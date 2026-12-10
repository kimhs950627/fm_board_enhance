#!/usr/bin/env node
/**
 * build_changelog.mjs — 기본 교재 업데이트 기록(base/CHANGELOG.json)을 만든다.
 *
 * 기록의 출처는 git 이력이다. 그래서 **과거 기록도 소급해서 들어간다** — 이 스크립트를
 * 처음 돌린 날 이전의 base/*.md 변경도 날짜별로 복원된다.
 * 야간 작업(nightly_api)은 병합을 끝낸 뒤 이 스크립트를 부르고, 아직 커밋되지 않은
 * 작업 트리 변경(오늘 새벽 병합분)까지 오늘 날짜로 합쳐서 커밋한다.
 *
 *   node scripts/build_changelog.mjs
 *
 * 출력: base/CHANGELOG.json
 *   { "generatedAt", "days": [ { date, commits[], divisions[{name,added,removed}], notes[{title,division}] } ] }
 * 날짜는 KST(Asia/Seoul) 기준 — 새벽 04:00 병합이 전날로 보이지 않게 한다.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

process.env.TZ = "Asia/Seoul";

const ROOT = path.resolve(import.meta.dirname, "..");
const BASE = path.join(ROOT, "base");
const NOTES = path.join(ROOT, "notes");
const OUT = path.join(BASE, "CHANGELOG.json");
// KST 오늘 날짜 — toISOString() 은 UTC 라 새벽 병합이 전날로 밀린다.
const TODAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Seoul",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());

function git(args) {
  const result = spawnSync("git", ["-c", "core.quotepath=false", ...args], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : "";
}

function parseFrontMatter(file) {
  const text = fs.readFileSync(file, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  const data = {};
  if (match) {
    for (const line of match[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
      if (kv) data[kv[1].toLowerCase()] = kv[2].trim();
    }
  }
  return data;
}

/** 날짜별로 base/*.md 줄 변화량과 커밋 제목을 모은다. */
function collectBaseHistory() {
  const days = new Map();
  const at = (date) => {
    if (!days.has(date)) days.set(date, { date, commits: [], divisions: new Map() });
    return days.get(date);
  };

  const log = git([
    "log",
    "--format=@@%h|%ad|%s",
    "--date=format:%Y-%m-%d",
    "--numstat",
    "--",
    "base",
  ]);

  let current = null;
  for (const raw of log.split("\n")) {
    if (raw.startsWith("@@")) {
      const [hash, date, ...subject] = raw.slice(2).split("|");
      current = at(date);
      const message = subject.join("|").trim();
      if (message) current.commits.push(message);
      current.hash = current.hash || hash;
      continue;
    }
    if (!raw.trim() || !current) continue;
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(raw);
    if (!match) continue;
    const file = match[3];
    if (!file.endsWith(".md")) continue;
    const name = path.basename(file, ".md");
    const added = match[1] === "-" ? 0 : Number(match[1]);
    const removed = match[2] === "-" ? 0 : Number(match[2]);
    const entry = current.divisions.get(name) || { name, added: 0, removed: 0 };
    entry.added += added;
    entry.removed += removed;
    current.divisions.set(name, entry);
  }

  // 아직 커밋되지 않은 오늘 새벽 병합분 — HEAD 대비 작업 트리
  const pending = git(["diff", "HEAD", "--numstat", "--", "base"]);
  const pendingDivisions = new Map();
  for (const raw of pending.split("\n")) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(raw);
    if (!match || !match[3].endsWith(".md")) continue;
    const name = path.basename(match[3], ".md");
    const entry = pendingDivisions.get(name) || { name, added: 0, removed: 0 };
    entry.added += match[1] === "-" ? 0 : Number(match[1]);
    entry.removed += match[2] === "-" ? 0 : Number(match[2]);
    pendingDivisions.set(name, entry);
  }
  if (pendingDivisions.size) {
    const today = at(TODAY);
    if (!today.commits.length) today.commits.push("새벽 병합");
    for (const entry of pendingDivisions.values()) {
      const base = today.divisions.get(entry.name) || { name: entry.name, added: 0, removed: 0 };
      base.added += entry.added;
      base.removed += entry.removed;
      today.divisions.set(entry.name, base);
    }
  }

  return days;
}

/** 병합된 기록(notes/*\/entry.md 의 merged: true)을 마지막 커밋 날짜에 붙인다. */
function attachNotes(days) {
  if (!fs.existsSync(NOTES)) return;
  const ids = fs
    .readdirSync(NOTES)
    .filter((id) => fs.existsSync(path.join(NOTES, id, "entry.md")))
    .filter((id) => String(parseFrontMatter(path.join(NOTES, id, "entry.md")).merged).toLowerCase() === "true");
  if (!ids.length) return;

  const last = new Map();
  const log = git(["log", "--format=@@%ad", "--date=format:%Y-%m-%d", "--name-only", "--", "notes"]);
  let date = "";
  for (const raw of log.split("\n")) {
    if (raw.startsWith("@@")) {
      date = raw.slice(2).trim();
      continue;
    }
    const match = /^notes\/([^/]+)\/entry\.md$/.exec(raw.trim());
    if (match && !last.has(match[1])) last.set(match[1], date);
  }

  // 커밋 전(작업 트리)에 merged 로 바뀐 기록은 오늘 병합으로 본다
  const dirty = new Set(
    git(["status", "--porcelain", "--", "notes"])
      .split("\n")
      .map((line) => /notes\/([^/]+)\/entry\.md$/.exec(line.trim()))
      .filter(Boolean)
      .map((match) => match[1]),
  );

  for (const id of ids) {
    const data = parseFrontMatter(path.join(NOTES, id, "entry.md"));
    const when = dirty.has(id) ? TODAY : last.get(id);
    if (!when) continue;
    if (!days.has(when)) days.set(when, { date: when, commits: [], divisions: new Map() });
    const day = days.get(when);
    (day.notes ||= []).push({
      title: data.title || id,
      division: data.division || "",
      topics: data.topics || "",
    });
  }
}

function main() {
  const days = collectBaseHistory();
  attachNotes(days);

  const output = {
    note: "기본 교재 업데이트 기록 — git 이력에서 자동 생성. 야간 병합 뒤 갱신된다.",
    days: [...days.values()]
      .filter((day) => day.divisions.size || (day.notes || []).length)
      .sort((a, b) => b.date.localeCompare(a.date))
      .map((day) => ({
        date: day.date,
        commits: [...new Set(day.commits)],
        divisions: [...day.divisions.values()]
          .filter((entry) => entry.added || entry.removed)
          .sort((a, b) => b.added + b.removed - (a.added + a.removed)),
        notes: (day.notes || []).sort((a, b) => String(a.division).localeCompare(String(b.division))),
      })),
  };

  // 내용이 같으면 파일을 건드리지 않는다 — 야간 작업의 "변경 없음" 판정을 지키기 위해서다.
  const next = `${JSON.stringify(output, null, 1)}\n`;
  const previous = fs.existsSync(OUT) ? fs.readFileSync(OUT, "utf8") : "";
  if (next === previous) {
    console.log(`changelog: 변경 없음 (${output.days.length}일 유지)`);
    return;
  }
  fs.writeFileSync(OUT, next, "utf8");
  const total = output.days.reduce((sum, day) => sum + day.divisions.length, 0);
  console.log(`changelog: ${output.days.length}일 · 단원 변경 ${total}건 → base/CHANGELOG.json`);
}

main();
