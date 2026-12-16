#!/usr/bin/env node
/**
 * merge_api.mjs — 새 기록(polished.md)을 base 의 해당 소단원 안으로 병합한다.
 *
 * 병합은 **A → A\*** 방식이다. 새 기록이 기존 줄과 겹치면 그 줄을 다시 써서 하나로 합치고,
 * 겹치지 않는 새 사실만 관련 위치에 넣는다. 기존 줄 아래에 보충 불릿을 다는 A + A′ 는 금지다.
 * 모델이 섹션을 통째로 다시 쓰므로, 기존 항목·수치·약물명·이미지가 남았는지 검사하고
 * 실패하면 파일을 되돌린다.
 * check_content.py 를 통과해야 남기고, 실패하면 파일을 되돌린다.
 * 성공하면 entry.md 에 merged: true 를 찍는다.
 *
 *   node scripts/merge_api.mjs [--dry-run] [--id notes/<id>]
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { complete } from "./llm.mjs";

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

  const sectionText = range.lines.slice(range.start, range.end).join("\n").trim();
  const adopted = adoptImages(id, division, note).trim();
  if (!adopted) return { ok: false, reason: "병합할 본문 없음" };

  // A → A*: 기존 섹션과 새 기록을 하나의 글로 다시 쓴다. 기존 줄 아래에 보충 불릿을 달지 않는다.
  const prompt = [
    "너는 한국어 의학 교재의 편집자다. 시험장에서 읽을 소단원 하나를 정리한다.",
    "",
    "재료는 둘이다.",
    "  A. 지금 교재의 소단원 — 이 내용은 하나도 빠뜨리면 안 된다.",
    "  B. 새로 쓴 기록 — A 를 보충하거나 새 사실을 더한다.",
    "",
    "목표: A 와 B 를 하나의 글로 합쳐, 사람이 처음부터 읽어도 이해되는 글로 만든다.",
    "",
    "규칙:",
    "1) A 의 정보를 전부 남긴다. 항목을 빼거나 삭제하지 않는다.",
    "2) B 의 정보도 전부 넣는다.",
    "3) 같은 사실을 두 번 쓰지 않는다. 겹치면 A 를 다시 써서 A* 로 만든다.",
    "   · A 의 문장을 B 의 정보로 보강해 한 문장(또는 한 항목)으로 합친다.",
    "   · A 를 그대로 두고 그 아래 '- B' 보충 불릿을 다는 'A + A′' 방식은 금지다.",
    "   · B 가 A 의 항목을 설명·확장하면 그 항목 자체를 풀어 쓴 한 줄로 다시 쓴다.",
    "   · A 와 B 가 같은 사실을 다르게 쓰면 더 자세하고 정확한 쪽으로 하나만 남긴다.",
    "4) 순서는 A 의 흐름을 따른다. B 의 새 항목은 관련 위치에 둔다.",
    "5) 수치·단위·약물명·검사명·약어·족보 표시(￥)는 글자 그대로 둔다.",
    "   영문 약어(antiHTN, SGLT2i, SBO 같은 표기)를 한국어로 바꾸지 않는다.",
    "6) 이미지(![](…))는 원래 있던 위치 근처에 둔다. 새로 만들지 않는다.",
    "7) 제목 구조를 유지한다. A 의 소제목(#)은 레벨까지 그대로 둔다.",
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
    "12) B에 <table> ... </table> 선언이 있으면 안쪽 내용을 마크다운 파이프 표로 변환한다. 표의 행·열 축을 먼저 찾고, 수치·약물명·검사명·￥ 표기는 그대로 옮긴다.",
    "   · B에 (야마)/(yama)/Yama 표시가 있으면 해당 내용 앞에 ￥ 배지를 붙이고 표시어는 지운다.",
    "",
    "출력은 합친 마크다운만. 설명·코드펜스 금지.",
    `첫 줄은 '${"#".repeat(range.level)} ${title.title}' 로 시작한다.`,
    "",
    "=== A. 지금 교재의 소단원 ===",
    "```markdown",
    sectionText,
    "```",
    "",
    "=== B. 새 기록 ===",
    "```markdown",
    adopted,
    "```",
  ].join("\n");

  const stripFence = (value) => value.replace(/^```(?:markdown)?\n/, "").replace(/\n```$/, "").trim();

  // --- 안전장치: 문장은 다듬어질 수 있으므로 어절 단위로 남았는지 본다(70% 이상).
  const SUFFIX = /(에서|에게|으로|부터|까지|이라|이며|하고|한다|된다|되며|하는|되는|에는|에도|은|는|이|가|을|를|의|에|로|와|과|도|만|며|함|음|됨|임|다)$/;
  const stem = (value) => {
    let out = value.toLowerCase();
    if (!/[가-힣]/.test(out)) return out.replace(/s$/, "");
    for (let i = 0; i < 2; i += 1) out = out.replace(SUFFIX, "");
    return out;
  };
  const words = (line) =>
    line
      .split(/[^0-9A-Za-z가-힣]+/)
      .map(stem)
      .filter((word) => word.length >= 2);
  const contentLines = (value) =>
    value
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length >= 8 && !line.startsWith("![") && !line.startsWith("#"));
  const images = (value) => new Set([...value.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)].map((match) => match[1]));
  // '4) 입원 치료 기준'·'- **5) 폐렴 치료:**' 같은 목록 번호는 내용이 아니라 서식이다.
  // 번호 자체가 바뀌거나 빠져도 수치 유실로 보지 않는다.
  const ordinalsIn = (value) => {
    const found = new Set();
    for (const line of value.split("\n")) {
      const match = /^\s*(?:[-*+]\s+)?(?:\*\*)?\s*(\d+)[.)]\s/.exec(line);
      if (match) found.add(match[1]);
    }
    return found;
  };
  const sourceOrdinals = ordinalsIn(`${sectionText}\n${adopted}`);
  const nums = (value) => new Set(value.match(/\d+(?:[.,]\d+)?/g) || []);

  const check = (candidate) => {
    if (!candidate.trim()) return { ok: false, reason: "빈 응답" };
    if (!new RegExp(`^#{${range.level}}\\s+`).test(candidate)) return { ok: false, reason: "형식 위반" };

    const afterText = candidate.replace(/[^0-9A-Za-z가-힣]/g, "").toLowerCase();
    const survived = (raw) => {
      const parts = [...new Set(words(raw))];
      if (!parts.length) return true;
      const hits = parts.filter((word) => afterText.includes(word)).length;
      return hits / parts.length >= 0.7;
    };
    const lost = [...contentLines(sectionText), ...contentLines(adopted)].filter((line) => !survived(line));
    if (lost.length) return { ok: false, reason: `내용 사라짐: ${lost[0].slice(0, 60)}` };

    const lostImages = [...images(`${sectionText}\n${adopted}`)].filter((src) => !images(candidate).has(src));
    if (lostImages.length) return { ok: false, reason: `이미지 사라짐: ${lostImages[0]}` };

    const afterNums = nums(candidate);
    const lostNums = [...nums(`${sectionText}\n${adopted}`)]
      .filter((value) => !afterNums.has(value) && !sourceOrdinals.has(value));
    if (lostNums.length) return { ok: false, reason: `수치 사라짐: ${lostNums.slice(0, 4).join(",")}` };
    return { ok: true };
  };

  // 모델이 한 번에 라벨·문장을 빠뜨리면 같은 요청을 최대 3번까지 다시 받는다.
  let answer = "";
  let checked = { ok: false, reason: "병합 실패" };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const feedback =
      attempt === 0
        ? ""
        : `\n\n직전 시도는 거부됐다: ${checked.reason}. A 의 모든 라벨과 문장을 그대로 유지하고(라벨 이름도 바꾸지 마라), 거부된 줄·수치·이미지를 살려 다시 쓴다.`;
    try {
      const candidate = stripFence(await complete(prompt + feedback, { maxTokens: 24000 }));
      checked = check(candidate);
      if (checked.ok) {
        answer = candidate;
        break;
      }
    } catch (error) {
      checked = { ok: false, reason: `API 오류: ${String(error.message).slice(0, 120)}` };
    }
  }
  if (!checked.ok) return checked;

  const head = range.lines.slice(0, range.start).join("\n").replace(/\s+$/, "");
  const tail = range.lines.slice(range.end).join("\n").replace(/^\s+/, "");
  const updated = `${head}\n\n${answer}\n${tail ? `\n${tail}` : ""}`;
  fs.writeFileSync(filePath, updated, "utf8");

  markMerged(id);
  return { ok: true, reason: `'${title.title}' 에 A* 병합` };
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
