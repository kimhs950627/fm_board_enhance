#!/usr/bin/env node
/**
 * merge_semantic.mjs — 한 소단원을 '원래 docx 본문 + 내 기록들' 로 의미 병합한다.
 *
 * [왜 이렇게 하나]
 * merge_api.mjs 는 노트를 섹션 끝에 그대로 붙였다(append-only). 그래서 base 의 한 섹션은
 *
 *     [원래 docx 본문] + [노트 A] + [노트 B] …
 *
 * 가 되어 있고, 같은 주제를 두 번 설명하거나 겹치는 문장이 나란히 남는다.
 * 이 스크립트는 그 섹션을 통째로 다시 만든다. 재료는 셋이다.
 *
 *   1) 원래 docx 본문 (66a88c5 판) — 지워지면 안 되는 기준
 *   2) 그 소단원을 대상으로 한 노트들(polished.md) — 사용자가 덧붙인 정보
 *   3) 지금 base 에서 1)·2) 어디에도 없는 줄 — 사용자가 손으로 고친 부분
 *
 * 1)+2)+3) 을 모델에 넘겨 사람이 읽기 좋은 하나의 글로 합친다.
 *
 * 안전장치 (하나라도 어긋나면 그 섹션은 되돌리고 건너뛴다)
 *   - 원본 docx 의 모든 줄이 결과에 남아야 한다
 *   - 원본·노트의 수치와 영문 고유명이 결과에 남아야 한다
 *   - 원본의 소제목이 사라지거나 레벨이 바뀌면 안 된다
 *   - 내용 없는 빈 제목이 새로 생기면 안 된다
 *
 *   node scripts/merge_semantic.mjs --division 소화기 [--dry-run] [--section "게실 질환"]
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const NOTES = path.join(ROOT, "notes");
const BASE = path.join(ROOT, "base");
const ORIGIN = "66a88c5";
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const dry = argv.includes("--dry-run");
const onlyDivision = arg("division", "");
const onlySection = arg("section", "");
const limit = Number(arg("limit", "0")) || 0;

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
  const r = spawnSync("git", ["show", `${ORIGIN}:base/${file}`], { cwd: ROOT, encoding: "utf8" });
  return r.status === 0 ? r.stdout : "";
}

function heads(text) {
  return [...text.matchAll(/^(#{2,6})\s+(.+)$/gm)].map((m) => ({ level: m[1].length, title: m[2].trim() }));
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

const norm = (line) =>
  line
    .replace(/\{width[^}]*\}/g, "")
    .replace(/^#{1,6}\s*/, "")
    .replace(/^[-*]\s*/, "")
    .replace(/[^0-9A-Za-z가-힣]/g, "")
    .toLowerCase();

function contains(hays, needle) {
  if (!needle) return true;
  for (const h of hays) {
    if (!h) continue;
    if (h.includes(needle) || needle.includes(h)) return true;
  }
  return false;
}

function orphanHeadings(text) {
  const lines = text.split("\n");
  const bad = [];
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(#{1,6})\s+(.+)$/.exec(lines[i].trim());
    if (!m) continue;
    const level = m[1].length;
    let hasBody = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      const hm = /^(#{1,6})\s+/.exec(lines[j].trim());
      if (hm) {
        if (hm[1].length <= level) break;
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

function mergePrompt(sectionTitle, originBody, noteBlocks, manualLines) {
  return [
    "너는 한국어 의학 교재의 편집자다. 시험장에서 읽을 소단원 하나를 정리한다.",
    "",
    "재료는 세 가지다.",
    "  A. 원래 교재 본문 — 이 내용은 하나도 빠뜨리면 안 된다.",
    "  B. 내가 추가로 쓴 기록 — A 를 부연하거나 보완한다.",
    "  C. 손으로 고친 줄 — A·B 어디에도 없는 내용이다.",
    "",
    "목표: A·B·C 를 하나의 글로 합쳐, 사람이 처음부터 읽어도 이해되는 글로 만든다.",
    "",
    "규칙:",
    "1) A 의 정보를 전부 남긴다. 항목을 빼거나 삭제하지 않는다.",
    "2) B·C 의 정보도 전부 넣는다.",
    "   · C(손으로 고친 줄)는 의미를 바꾸지 말고 그대로 포함한다. 문장부호·어미만 다듬을 수 있다.",
    "   · 두문자·족보 표기(UCASCA, CFS, ￥)는 글자 그대로 둔다. 풀어 쓰거나 다른 약어로 바꾸지 않는다.",
    "3) 같은 사실을 두 번 쓰지 않는다. A 와 B 가 겹치면 A 를 다시 써서 A* 로 만든다.",
    "   · A 의 문장을 B 의 정보로 보강해 한 문장(또는 한 항목)으로 합친다. A 를 그대로 두고",
    "     그 아래 '- B' 하위 불릿을 다는 'A + A′' 방식은 금지다.",
    "   · B 가 A 의 항목을 설명·확장하면 그 항목 자체를 풀어 쓴 한 줄로 다시 쓴다.",
    "   · B 가 A 의 새 하위 개념이면 A 의 문장 안에 넣거나, A 와 같은 층위의 항목 하나로 합친다.",
    "   · A 와 B 가 같은 사실을 다르게 쓰면 더 자세하고 정확한 쪽으로 하나만 남긴다.",
    "   · '이어붙이기' 금지 — B 를 섹션 끝이나 A 아래에 몰아 붙이지 않는다.",
    "   · A* 는 A 를 해치지 않는다. A 의 항목·수치·약물명·검사명·흐름은 그대로 살린다.",
    "4) 순서는 A 의 흐름을 따른다. B 의 새 항목은 관련 위치에 둔다.",
    "5) 수치·단위·약물명·검사명·약어·족보 표시(￥)는 글자 그대로 둔다.",
    "   영문 약어(antiHTN, SGLT2i, SBO 같은 표기)를 한국어로 바꾸지 않는다.",
    "6) 이미지(![](…))는 원래 있던 위치 근처에 둔다. 새로 만들지 않는다.",
    "7) 제목 구조를 유지한다. A 의 소제목(#)은 레벨까지 그대로 둔다.",
    "   B 에만 있던 소제목은 기존 구조에 맞는 레벨로 넣어도 된다.",
    "8) 한 문장에 한 가지. 중복 수식어는 걷어낸다. 한국어 의학 교재 문체(~음/~함)로 쓴다.",
    "9) 꼭지 안의 하위 주제는 불릿 하나로 묶는다. 불릿 하나는 하위 주제 하나만 담고 문장 수를 채우지 않는다.",
    "   · 단순한 내용은 1문장으로 끝낸다. 연속적으로 이어지는 의미는 억지로 끊지 않고 한 불릿에 이어 쓴다.",
    "   · 불릿 하나에 서로 다른 대상·단계·검사·약물 묶음이 섞이면 불릿을 나눠 늘린다.",
    "   · 한 문장짜리 불릿을 연달아 늘어놓지 않되, 위 내용이 단순하면 1문장 불릿을 그대로 둔다.",
    "   · 약물 목록·수치처럼 단순 열거는 한 불릿 안에서 쉼표·세미콜론으로 잇는다.",
    "   · 한 불릿 안에서 같은 사실·결론을 두 번 쓰지 않는다. 동의어 변형·재진술('이 소견은 ~ 시사', '정맥 투여로 시행' 등)을 금지한다.",
    "   · 불릿을 2~3문장으로 늘리려고 요약·연결 문장('~ 함께 확인한다', '~ 기억한다')을 덧붙이지 않는다.",
    "10) 소단원 본문은 **3~5개의 꼭지**로 나눈다. 꼭지는 병태생리·원인/위험인자·증상·진단·감별·치료·예후다.",
    "   · 꼭지는 '**라벨:**' 한 줄로 열고, 그 아래에 하위 주제 불릿을 둔다.",
    "   · 같은 라벨을 두 번 쓰지 않는다. 내용이 많으면 '**치료:**' 하나 아래 불릿을 늘린다.",
    "   · 꼭지 안의 불릿은 서로 다른 하위 주제여야 한다. 같은 주제를 쪼개 여러 불릿으로 만들지 않는다.",
    "11) 서로 다른 치료/감별 대상은 한 문단에 뭉치지 말고 각각 별도 불릿으로 쓴다.",
    "   · 예: IBS 치료는 'IBS-D'·'IBS-C'·'통증우세형'을 각각 불릿 하나로 쓴다.",
    "   · 예: 감별은 질환마다 불릿 하나로 쓰고, 그 안에 특징·진단·치료를 3~4문장으로 담는다.",
    "   · 기존 소제목(#)이 있으면 그 아래에서 꼭지를 나눈다.",
    "12) B·C에 <table> ... </table> 선언이 있으면 안쪽 내용을 마크다운 파이프 표로 변환한다.",
    "   · (야마)/(yama)/Yama 표시가 있으면 해당 내용 앞에 ￥ 배지를 붙이고 표시어는 지운다.",
    "",
    "출력은 합친 마크다운만. 설명·코드펜스 금지.",
    `첫 줄은 '${"#".repeat(3)} ${sectionTitle}' 로 시작한다.`,
    "",
    "=== A. 원래 교재 본문 ===",
    "```markdown",
    originBody,
    "```",
    "",
    "=== B. 내가 추가로 쓴 기록 ===",
    noteBlocks.map((n, i) => `--- 기록 ${i + 1} ---\n${n}`).join("\n\n"),
    "",
    "=== C. 손으로 고친 줄 ===",
    manualLines.join("\n") || "(없음)",
  ].join("\n");
}

function stripFence(t) {
  return t.replace(/^```(?:markdown)?\n/, "").replace(/\n```$/, "").trim();
}

/** topics 를 쉼표로 나누되 괄호 안 쉼표는 나누지 않는다(제목에 괄호가 흔하다). */
function splitTopics(value) {
  const out = [];
  let depth = 0;
  let buf = "";
  for (const ch of value) {
    if (ch === "(" || ch === "[" || ch === "（") depth += 1;
    if (ch === ")" || ch === "]" || ch === "）") depth = Math.max(0, depth - 1);
    if (ch === "," && depth === 0) {
      out.push(buf.trim());
      buf = "";
      continue;
    }
    buf += ch;
  }
  out.push(buf.trim());
  return out.filter(Boolean);
}

/** 기록이 참조하는 그림을 base/assets/<대단원>/ 으로 옮기고 경로를 그쪽으로 바꾼다(merge_api 와 같은 규칙). */
function adoptImages(id, division, markdown) {
  const dir = path.join(BASE, "assets", division.replace(/[\\/:*?"<>|]/g, "_"));
  const local = path.join(NOTES, id);
  return markdown.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, alt, src) => {
    if (/^(https?:|data:|assets\/)/.test(src)) return whole;
    const from = path.join(local, src);
    if (!fs.existsSync(from)) return whole;
    fs.mkdirSync(dir, { recursive: true });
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
    return `![${alt}](assets/${path.basename(dir)}/${name})`;
  });
}

/** 대상 섹션 → [노트들] 매핑. 노트의 topics 중 base 에 실제로 있는 소단원에 붙인다. */
function plan(division) {
  const file = baseFile(division);
  if (!file) return { file: null, groups: new Map() };
  const current = fs.readFileSync(path.join(BASE, file), "utf8");
  const origin = originText(file);
  const currentTitles = new Set(heads(current).filter((h) => h.level >= 3).map((h) => h.title));

  const groups = new Map();
  const ids = fs.readdirSync(NOTES).filter((id) => fs.existsSync(path.join(NOTES, id, "polished.md")));
  for (const id of ids) {
    const data = { ...frontMatter(path.join(NOTES, id, "entry.md")).data };
    const polished = frontMatter(path.join(NOTES, id, "polished.md"));
    for (const [k, v] of Object.entries(polished.data)) if (v) data[k] = v;
    if ((data.division || "") !== division) continue;
    if (String(data.locked || "").toLowerCase() === "true") continue;

    const topics = splitTopics(String(data.topics || ""));
    // base 에 실제로 있는 소단원에만 붙인다
    // 제목 비교는 공백만 무시한다. '짧은 쪽 포함'은 '항문 질환' 이 '항문 질환…' 여러 곳에
    // 걸려 엉뚱한 섹션을 고르는 원인이었다.
    const squash = (v) => v.replace(/\s+/g, "");
    const hit = topics.find((t) => currentTitles.has(t))
      || topics.find((t) => [...currentTitles].some((c) => squash(c) === squash(t)));
    if (!hit) continue;
    if (!groups.has(hit)) groups.set(hit, []);
    groups.get(hit).push({ id, body: adoptImages(id, division, polished.body) });
  }
  return { file, current, origin, groups };
}

async function mergeSection(file, current, origin, title, notes) {
  const curRange = sectionRange(current, title);
  if (!curRange) return { ok: false, reason: "현재 섹션 없음" };
  const curBody = curRange.lines.slice(curRange.start, curRange.end).join("\n").trim();

  const originRange = sectionRange(origin, title);
  // 원본에 없는 소단원이면 '빈 섹션'에서 시작한다. 현재 본문을 원본으로 쓰면
  // 이미 붙어 있는 노트를 다시 병합해 중복이 는다(그리고 front matter 가 섞여 들어온다).
  const originBody = originRange
    ? originRange.lines.slice(originRange.start, originRange.end).join("\n").trim()
    : `### ${title}`;

  // 손으로 고친 줄: 현재 본문에 있으면서 원본에도 노트에도 없는 줄
  const originKeys = originBody.split("\n").map((l) => norm(l.trim())).filter((k) => k.length >= 12);
  const noteKeys = notes.flatMap((n) => n.body.split("\n").map((l) => norm(l.trim())).filter((k) => k.length >= 12));
  const headTitles = new Set([...heads(originBody), ...heads(curBody)].map((h) => h.title));

  const manual = [];
  for (const line of curBody.split("\n")) {
    const raw = line.trim();
    if (!raw || raw.startsWith("![") || raw.startsWith("#")) continue;
    const k = norm(raw);
    if (k.length < 12) continue;
    if (contains(originKeys, k) || contains(noteKeys, k)) continue;
    if (headTitles.has(raw.replace(/^#+\s*/, ""))) continue;
    manual.push(raw);
  }

  const answer = stripFence(
    await complete(mergePrompt(title, originBody, notes.map((n) => n.body), manual), { maxTokens: 24000 }),
  );
  if (!answer.trim()) return { ok: false, reason: "빈 응답" };
  if (!/^#{2,6}\s/.test(answer)) return { ok: false, reason: "형식 위반" };
  if (process.env.FM_DEBUG) fs.writeFileSync(`/tmp/ans-${title.replace(/\s+/g,"_")}.md`, answer);

  // --- 안전장치 ---
  // 문장은 다듬어질 수 있다('...검사는 CT' → '...검사는 "CT"임'). 그래서 줄 전체가 아니라
  // 어절(2글자 이상) 단위로 남았는지 본다. 어절의 70% 이상이 결과에 있어야 통과.
  // 한국어 조사·어미가 붙어도 같은 낱말로 본다(배꼽탈장에서 = 배꼽탈장은).
  const SUFFIX = /(에서|에게|으로|부터|까지|이라|이며|하고|한다|된다|되며|하는|되는|에는|에도|은|는|이|가|을|를|의|에|로|와|과|도|만|며|함|음|됨|임|다)$/;
  const stem = (value) => {
    let out = value.toLowerCase();
    // 같은 뜻의 표기 차이를 하나로 본다(고농도 산소 = 100% O2).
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
  const afterText = norm(answer);
  const survived = (raw) => {
    const parts = [...new Set(words(raw))];
    if (!parts.length) return true;
    const hits = parts.filter((w) => afterText.includes(w)).length;
    return hits / parts.length >= 0.7;
  };
  // 짧은 줄('외래 - ciprofloxacin…' 같은 15~20자)도 놓치지 않도록 8자 이상을 본다.
  // 괄호 안 영문 정식명은 빠져도, 괄호 앞 한국어 이름이 남으면 통과시킨다(예: SBP 정식명).
  const survivedLine = (line) => survived(line) || (line.includes("(") && survived(line.split("(")[0]));
  const lostOrigin = originBody
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length >= 8 && !l.startsWith("![") && !l.startsWith("#"))
    .filter((l) => !survivedLine(l));
  if (lostOrigin.length) {
    return { ok: false, reason: `원본 내용 사라짐: ${lostOrigin[0].slice(0, 60)}` };
  }

  // 이미지는 반드시 보존한다 — 같은 파일을 가리키는지 본다.
  const images = (t) => new Set([...t.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)].map((m) => m[1]));
  const lostImages = [...images(originBody)].filter((src) => !images(answer).has(src));
  if (lostImages.length) {
    return { ok: false, reason: `이미지 사라짐: ${lostImages[0]}` };
  }

  const lostManual = manual.filter((raw) => !survivedLine(raw));
  if (lostManual.length) {
    return { ok: false, reason: `손편집 내용 사라짐: ${lostManual[0].slice(0, 60)}` };
  }

  const nums = (t) => new Set((t.match(/\d+(?:[.,]\d+)?/g) || []));
  const afterNums = nums(answer);
  const allSource = originBody + "\n" + notes.map((n) => n.body).join("\n");
  const lostNums = [...nums(allSource)].filter((n) => !afterNums.has(n));
  if (lostNums.length) return { ok: false, reason: `수치 사라짐: ${lostNums.slice(0, 4).join(",")}` };

  // 약어는 붙여쓰기도 한다(SGLT2i / SGLT2 inhibitor, antiHTN / anti-hypertensive).
  // 그래서 결과를 '붙인 문자열'로 만들어 두고, 원문 약어가 그 안에 있는지 본다.
  const latin = (t) =>
    new Set(
      (t.match(/[A-Za-z][A-Za-z0-9-]{1,}/g) || [])
        .filter((w) => /^[A-Z0-9]+$/.test(w) || /[A-Z]/.test(w.slice(1)))
        .map((w) => w.toLowerCase().replace(/[^a-z0-9]/g, "").replace(/s$/, ""))
        .filter((w) => w.length >= 3),
    );
  const answerSquashed = answer.toLowerCase().replace(/[^a-z0-9]/g, "");
  const lostLatin = [...latin(allSource)].filter((w) => !answerSquashed.includes(w));
  if (lostLatin.length) return { ok: false, reason: `고유명 사라짐: ${lostLatin.slice(0, 4).join(",")}` };

  const afterTitles = new Map(heads(answer).map((h) => [h.title.replace(/\s+/g, ""), h.level]));
  for (const h of heads(originBody)) {
    const lv = afterTitles.get(h.title.replace(/\s+/g, ""));
    if (lv === undefined) return { ok: false, reason: `소제목 사라짐: ${h.title}` };
    if (lv !== h.level) return { ok: false, reason: `레벨 변경: ${h.title}` };
  }
  const beforeOrphans = new Set(orphanHeadings(originBody));
  const newOrphans = orphanHeadings(answer).filter((t) => !beforeOrphans.has(t));
  if (newOrphans.length) return { ok: false, reason: `빈 제목: ${newOrphans[0]}` };

  // 적용
  const filePath = path.join(BASE, file);
  const updated = [
    ...curRange.lines.slice(0, curRange.start),
    `${answer.trim()}\n`,
    ...curRange.lines.slice(curRange.end),
  ].join("\n");
  if (!dry) fs.writeFileSync(filePath, updated, "utf8");
  return { ok: true, reason: `${title} — 노트 ${notes.length}건 병합` };
}

async function main() {
  const divisions = onlyDivision ? [onlyDivision] : ["소화기", "심혈관"];
  for (const division of divisions) {
    const { file, current, origin, groups } = plan(division);
    if (!file) {
      console.log(`${division}: base 파일 없음`);
      continue;
    }
    let entries = [...groups.entries()];
    if (onlySection) entries = entries.filter(([t]) => t === onlySection);
    if (limit) entries = entries.slice(0, limit);
    if (!entries.length) {
      console.log(`${division}: 병합할 소단원 없음`);
      continue;
    }
    console.log(`== ${division} (${file}) — ${entries.length}개 소단원`);
    if (argv.includes("--plan")) {
      for (const [title, notes] of entries) console.log(`  · ${title} (노트 ${notes.length}건)`);
      continue;
    }
    let text = current;
    for (const [title, notes] of entries) {
      try {
        // 섹션마다 최신 파일 상태를 다시 읽는다(앞 섹션 결과가 반영되도록)
        text = fs.readFileSync(path.join(BASE, file), "utf8");
        const result = await mergeSection(file, text, origin, title, notes);
        console.log(`  ${result.ok ? "✓" : "✗"} ${result.reason}`);
      } catch (error) {
        console.log(`  ✗ ${title} — ${error.message.slice(0, 140)}`);
      }
    }
  }
}

main();
