#!/usr/bin/env node
/**
 * build_exam_pdf.mjs — 기출문제 PDF 두 권(단원별·연도별)을 만든다.
 *
 *   dist/mobile/items.json  (build_mobile.mjs 가 만든 분류·정답번호 포함 데이터)
 *   memos/u/*.json          (사용자 메모 — 마지막으로 고친 파일을 기본으로 싣는다)
 *
 *   node scripts/build_exam_pdf.mjs
 *
 * 산출물
 *   dist/pdf/exam_by_division.pdf
 *   dist/pdf/exam_by_year.pdf
 *
 * 메모는 textarea 높이에 잘리지 않도록 PDF 문서에 div+pre-wrap 으로 넣는다.
 * 메모 주인은 FM_MEMO_USER=<id> 로 고정할 수 있고, 없으면 가장 최근에 갱신된 파일을 쓴다.
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { compareDivisions } from "./division-order.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");
const PDF_DIR = path.join(DIST, "pdf");
const ITEMS_FILE = path.join(DIST, "mobile", "items.json");
const MEMO_DIR = path.join(ROOT, "memos", "u");
const LEGACY_MEMO = path.join(ROOT, "memos", "exam.json");

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);

/* Playwright 가 내려받은 Chromium — 버전 폴더 이름이 바뀌므로 찾아서 쓴다. */
function playwrightChrome() {
  const base = path.join(process.env.HOME || "", ".cache", "ms-playwright");
  if (!fs.existsSync(base)) return null;
  const names = fs.readdirSync(base).sort().reverse();
  for (const name of names) {
    if (!/^(chromium|chromium_headless_shell)-/.test(name)) continue;
    const dir = path.join(base, name);
    for (const sub of fs.readdirSync(dir)) {
      for (const exe of ["chrome", "chrome-headless-shell"]) {
        const candidate = path.join(dir, sub, exe);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function findChrome() {
  return CHROME_CANDIDATES.find((p) => fs.existsSync(p)) ?? playwrightChrome();
}

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* 문제·해설의 마크다운 표를 진짜 표로 그린다(mobile-client.js·exam-index.js 와 같은 규칙).
 * `|` 가 둘 이상인 줄이 둘 이상 이어지면 표, 첫 줄은 머리행, `---` 줄은 버린다. */
function isTableRow(line) {
  return (String(line).match(/\|/g) || []).length >= 2;
}
function tableCells(line) {
  return String(line).trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}
function tableHtml(rows) {
  const shaped = rows.filter((cells) => !cells.every((c) => /^:?-{2,}:?$/.test(c)));
  if (!shaped.length) return "";
  const head = shaped[0];
  const body = shaped.slice(1);
  const cell = (tag, text) => `<${tag}>${text}</${tag}>`;
  return (
    '<div class="mdtable"><table>' +
    `<thead><tr>${head.map((t) => cell("th", t)).join("")}</tr></thead>` +
    (body.length ? `<tbody>${body.map((r) => `<tr>${r.map((t) => cell("td", t)).join("")}</tr>`).join("")}</tbody>` : "") +
    "</table></div>"
  );
}
function mdHtml(text) {
  const lines = esc(text).replace(/\r/g, "").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!isTableRow(lines[i])) { out.push(lines[i]); continue; }
    const rows = [];
    while (i < lines.length && isTableRow(lines[i])) { rows.push(tableCells(lines[i])); i += 1; }
    i -= 1;
    if (rows.length >= 2) out.push(tableHtml(rows));
    else out.push(rows[0] ? rows[0].join(" | ") : "");
  }
  return out.join("\n").replace(/\n/g, "<br>");
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

/* 메모: 공용 파일 → 사용자 파일 순으로 덮어쓴다(사용자 파일이 이긴다). */
function loadMemos() {
  const merged = {};
  let source = "없음";
  let updated = "";
  const take = (file) => {
    if (!file || !fs.existsSync(file)) return;
    try {
      const data = readJson(file);
      const memos = data.memos || {};
      for (const id of Object.keys(memos)) {
        const text = memos[id] && memos[id].text ? String(memos[id].text) : "";
        if (text.trim()) merged[id] = text;
      }
      if (data.updated && data.updated > updated) updated = data.updated;
    } catch { /* 깨진 파일은 건너뛴다 */ }
  };

  take(LEGACY_MEMO);

  let user = process.env.FM_MEMO_USER ? path.join(MEMO_DIR, `${process.env.FM_MEMO_USER}.json`) : "";
  if (!user && fs.existsSync(MEMO_DIR)) {
    const files = fs
      .readdirSync(MEMO_DIR)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const file = path.join(MEMO_DIR, name);
        let stamp = "";
        try { stamp = readJson(file).updated || ""; } catch { stamp = ""; }
        return { file, stamp };
      })
      .sort((a, b) => String(b.stamp).localeCompare(String(a.stamp)));
    if (files.length) {
      user = files[0].file;
      source = path.basename(files[0].file, ".json");
    }
  } else if (user) {
    source = process.env.FM_MEMO_USER;
  }
  take(user);
  return { memos: merged, source, updated };
}

function answerIndex(item) {
  if (Number.isInteger(item.answerIndex) && item.answerIndex >= 0) return item.answerIndex;
  const answer = String(item.answer || "").trim();
  if (/^[1-9]$/.test(answer)) return Number(answer) - 1;
  return -1;
}

function questionHtml(item, memos, imgMap = {}) {
  const ai = answerIndex(item);
  const options = (item.options || [])
    .map((option, index) => {
      const n = index + 1;
      const correct = index === ai ? " is-correct" : "";
      return `<li class="opt${correct}"><span class="n">${n}</span><span class="t">${esc(option)}</span></li>`;
    })
    .join("");
  // 그림은 dist/mobile/assets/... 에 있다. 이 HTML 은 dist/pdf/ 에 임시로 쓰므로
  // ../assets 로 두면 dist/assets 를 찾아 전부 깨진다.
  // pdf_exam_images.py 가 만든 인쇄용 JPEG 가 있으면 그쪽(_img/)을 쓴다.
  const images = (item.images || [])
    .map((raw) => {
      const src = String(raw).replace(/^(\.\/)+/, "");
      const target = imgMap[src] ? `_img/${esc(imgMap[src])}` : `../mobile/${esc(src)}`;
      return `<figure class="qimg"><img src="${target}" alt="문제 그림"></figure>`;
    })
    .join("");
  const explImgs = (item.explanation_images || [])
    .map((raw) => {
      const src = String(raw).replace(/^(\.\/)+/, "");
      const target = imgMap[src] ? `_img/${esc(imgMap[src])}` : `../mobile/${esc(src)}`;
      return `<figure class="qimg"><img src="${target}" alt="해설 그림"></figure>`;
    })
    .join("");
  const memo = memos[item.id];
  const answerText = ai >= 0 ? `${ai + 1}` : String(item.answer || "").trim() || "원문에 없음";
  const explanation = String(item.explanation || "").trim();

  return `<article class="q">
  <div class="qhead"><span class="qbadge">${esc(item.div)}${item.topic && item.topic !== "기타" ? " · " + esc(item.topic) : ""}</span>
  <span class="qsrc">${esc(item.year)} / ${esc(item.kind)} · ${esc(item.qnum || "")}</span></div>
  <div class="stem">${mdHtml(item.stem)}</div>
  ${images}
  ${item.imageNote ? `<p class="imgnote">${esc(item.imageNote)}</p>` : ""}
  <ol class="opts">${options}</ol>
  <p class="answer">정답 <b>${esc(answerText)}</b>${ai >= 0 && item.options && item.options[ai] ? ` · ${esc(item.options[ai])}` : ""}</p>
  ${(() => {
    const inferred = String(item.answerInferred || item.answer_inferred || "").trim();
    if (!inferred) return "";
    const idx = /^[1-9]$/.test(inferred) ? Number(inferred) - 1 : -1;
    const label = idx >= 0 && item.options && item.options[idx] ? `${idx + 1} · ${item.options[idx]}` : inferred;
    return `<p class="answer inferred">추론 정답 <b>${esc(label)}</b></p>`;
  })()}
  ${explanation ? `<div class="expl"><div class="explbody">${mdHtml(explanation)}</div>${explImgs ? `<div class="explimgs">${explImgs}</div>` : ""}</div>` : ""}
  ${memo ? `<div class="memo"><span class="memo-head">내 메모</span><div class="memo-body">${esc(memo)}</div></div>` : ""}
</article>`;
}

const PRINT_CSS = `
  :root { --accent: #0e7490; --ink: #0f171c; --soft: #4f585c; --muted: #5d6468; --line: rgba(15,23,28,.16); }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0;
    color: var(--ink);
    font-family: "Noto Sans CJK KR", "Noto Sans KR", "NanumGothic", "Malgun Gothic", sans-serif;
    font-size: 9.6pt;
    line-height: 1.62;
    word-break: keep-all;
    overflow-wrap: break-word;
  }
  @page { size: A4; margin: 16mm 15mm 15mm; }

  .cover {
    height: 250mm;
    display: flex;
    flex-direction: column;
    justify-content: center;
    gap: 6mm;
    break-after: page;
  }
  .cover-kicker { font-size: 10pt; font-weight: 700; letter-spacing: .14em; color: var(--accent); }
  .cover h1 { margin: 0; font-size: 30pt; line-height: 1.15; letter-spacing: -.03em; }
  .cover-lede { max-width: 120mm; margin: 0; font-size: 11pt; color: var(--soft); }
  .cover-meta { margin-top: 6mm; padding-top: 4mm; border-top: 1px solid var(--line); font-size: 9pt; color: var(--muted); }

  .group { break-before: page; position: relative; }
  .group-title {
    display: flex; align-items: baseline; justify-content: space-between; gap: 6mm;
    margin: 0 0 5mm; padding-bottom: 2.5mm; border-bottom: 2px solid var(--ink);
    font-size: 15pt; letter-spacing: -.02em;
  }
  /* PDF 북마크용 투명 표식 — 화면·인쇄에서는 안 보이고 텍스트층에만 남는다 */
  .pdfmark { position: absolute; top: 0; left: 0; font-size: 1px; color: #fff; pointer-events: none; }
  .group-count { font-size: 9pt; font-weight: 400; color: var(--muted); }

  .q { padding: 0 0 4.5mm; margin: 0 0 4.5mm; border-bottom: 1px solid var(--line); }
  .q:last-child { border-bottom: 0; margin-bottom: 0; }
  .qhead { display: flex; justify-content: space-between; align-items: baseline; gap: 4mm; font-size: 8.4pt; color: var(--muted); }
  .qbadge { font-weight: 700; color: var(--accent); }
  .stem { margin: 1.6mm 0 2.4mm; font-weight: 600; font-size: 9.8pt; }
  .qimg { margin: 0 0 2.5mm; break-inside: avoid; }
  .qimg img { max-width: 100%; max-height: 70mm; height: auto; border: 1px solid var(--line); }
  .imgnote { margin: 0 0 2mm; font-size: 8.4pt; color: var(--muted); }
  .opts { list-style: none; margin: 0; padding: 0; display: grid; gap: 1mm; }
  .opt { display: flex; gap: 2.5mm; }
  .opt .n { flex: none; width: 4mm; color: var(--muted); }
  .opt.is-correct { font-weight: 700; }
  .opt.is-correct .n { color: var(--accent); }
  .answer { margin: 2.2mm 0 0; font-size: 9pt; }
  .answer b { color: var(--accent); }
  .expl { margin-top: 1.8mm; padding: 2.2mm 3mm; background: #f1f5f6; border-radius: 1.5mm; font-size: 8.8pt; color: #2b3337; }
  .expl p { margin: 0; }
  .mdtable { margin: 1.4mm 0; }
  .mdtable table { border-collapse: collapse; font-size: 8.4pt; }
  .mdtable th, .mdtable td { border: 0.25mm solid rgba(15,23,28,.22); padding: 0.8mm 1.6mm; text-align: left; }
  .memo {
    margin-top: 2.4mm; padding: 2.4mm 3mm;
    border-left: 2.5pt solid var(--accent); background: #f2fafc;
    font-size: 8.8pt; color: #17333b;
  }
  .memo-head { display: block; margin-bottom: 1mm; font-size: 7.8pt; font-weight: 700; letter-spacing: .08em; color: var(--accent); }
  .memo-body { white-space: pre-wrap; }
  h2 { break-after: avoid; }
  p, li { orphans: 2; widows: 2; }
`;

function documentHtml({ title, kicker, lede, groups, total, memoInfo, imgMap = {} }) {
  const built = new Date();
  const heads = groups
    .map((group) => `<section class="group">${group.marker ? `<span class="pdfmark" aria-hidden="true">${esc(group.marker)}</span>` : ""}<h2 class="group-title"><span>${esc(group.title)}</span><span class="group-count">${group.items.length}문항</span></h2>${group.items.map((item) => questionHtml(item, memoInfo.memos, imgMap)).join("")}</section>`)
    .join("\n");
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${PRINT_CSS}</style></head>
<body>
<section class="cover">
  <p class="cover-kicker">${esc(kicker)}</p>
  <h1>${esc(title)}</h1>
  <p class="cover-lede">${esc(lede)}</p>
  <p class="cover-meta">${total.toLocaleString("en-US")}문항 · ${groups.length}개 묶음 · 메모 ${Object.keys(memoInfo.memos).length}건(${esc(memoInfo.source)}) · ${built.getFullYear()}년 ${built.getMonth() + 1}월 ${built.getDate()}일 인쇄</p>
</section>
${heads}
</body></html>`;
}

function printPdf(chrome, htmlPath, pdfPath) {
  const args = [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--no-pdf-header-footer",
    "--virtual-time-budget=180000",
    `--print-to-pdf=${pdfPath}`,
    pathToFileURL(htmlPath).href,
  ];
  const result = spawnSync(chrome, args, { encoding: "utf8", timeout: 300000 });
  if (!fs.existsSync(pdfPath) || fs.statSync(pdfPath).size === 0) {
    throw new Error(`PDF 생성 실패: ${(result.stderr || result.stdout || "").trim().slice(-300)}`);
  }
}

/* Chrome 은 북마크(아웃라인)를 만들지 않는다 — pdf_outline.py 가 PDF 를 열어 심는다.
 * 제목이 아니라 투명 표식(⟦D01⟧)으로 쪽을 찾으므로 제목 글자가 겹쳐도 안전하다. */
function addOutline(pdfPath, items) {
  if (!items.length) return;
  const specPath = `${pdfPath}.outline.json`;
  fs.writeFileSync(specPath, JSON.stringify({ items }), "utf8");
  try {
    const result = spawnSync("python3", [path.join(ROOT, "scripts", "pdf_outline.py"), pdfPath, specPath], {
      cwd: ROOT,
      encoding: "utf8",
    });
    if (result.status !== 0) {
      const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(-3).join(" ");
      throw new Error(`PDF 북마크 생성 실패: ${detail}`);
    }
    if (result.stdout.trim()) console.log(result.stdout.trim());
  } finally {
    fs.rmSync(specPath, { force: true });
  }
}

/* 기출 그림을 인쇄용 JPEG 로 줄여 dist/pdf/_img 에 만든다.
 * 실패해도 빌드는 계속한다(그때는 원본 webp 를 ../mobile 에서 바로 쓴다). */
function prepareImages() {
  const outDir = path.join(PDF_DIR, "_img");
  const mapPath = path.join(PDF_DIR, "_img.map.json");
  const result = spawnSync(
    "python3",
    [path.join(ROOT, "scripts", "pdf_exam_images.py"), ITEMS_FILE, outDir, mapPath],
    { cwd: ROOT, encoding: "utf8" },
  );
  if (result.stdout && result.stdout.trim()) console.log(result.stdout.trim());
  if (result.status !== 0) {
    console.warn(`! 그림 축소 실패 — 원본 그림으로 인쇄한다: ${(result.stderr || "").trim().slice(-200)}`);
    fs.rmSync(mapPath, { force: true });
    return {};
  }
  try {
    return readJson(mapPath);
  } catch {
    return {};
  } finally {
    fs.rmSync(mapPath, { force: true });
  }
}

function qnumValue(item) {
  const n = Number(String(item.qnum || "").replace(/[^0-9]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function main() {
  if (!fs.existsSync(ITEMS_FILE)) {
    console.log("items.json 없음 — build_mobile.mjs 를 먼저 실행해야 한다. 건너뜀");
    return;
  }
  const chrome = findChrome();
  if (!chrome) {
    console.log("Chrome/Chromium 을 찾지 못했습니다 — 기출 PDF 생성을 건너뜀");
    return;
  }

  const items = readJson(ITEMS_FILE);
  const memoInfo = loadMemos();
  fs.mkdirSync(PDF_DIR, { recursive: true });
  const imgMap = prepareImages();

  const divisionGroups = new Map();
  for (const item of items) {
    // 분류가 겹치는 문항(also)은 해당 대단원 각각의 단원별 책에 싣는다.
    // 같은 대단원 안에서 소단원만 둘인 경우 그 대단원 책에는 한 번만.
    const rawCats = (item.cats && item.cats.length) ? item.cats : [{ div: item.div, topic: item.topic, sub: item.sub }];
    const cats = [];
    const seenDiv = new Set();
    for (const c of rawCats) {
      const div = c.div || "기타";
      if (seenDiv.has(div)) continue;
      seenDiv.add(div);
      cats.push(c);
    }
    for (const cat of cats) {
      const key = cat.div || "기타";
      if (!divisionGroups.has(key)) divisionGroups.set(key, []);
      divisionGroups.get(key).push({ ...item, div: cat.div || "기타", topic: cat.topic || "기타", sub: cat.sub || null });
    }
  }
  const byDivision = [...divisionGroups.entries()]
    .sort((a, b) => compareDivisions(a[0], b[0]))
    .map(([name, list]) => ({
      title: name,
      items: list.slice().sort((a, b) => a.year - b.year || qnumValue(a) - qnumValue(b) || String(a.id).localeCompare(String(b.id))),
    }))
    .map((group, index) => ({ ...group, marker: `⟦D${String(index + 1).padStart(2, "0")}⟧` }));

  const yearGroups = new Map();
  for (const item of items) {
    const key = `${item.year}|${item.kind}`;
    if (!yearGroups.has(key)) yearGroups.set(key, []);
    yearGroups.get(key).push(item);
  }
  const byYear = [...yearGroups.entries()]
    .sort((a, b) => String(b[0]).localeCompare(String(a[0])))
    .map(([key, list]) => {
      const [year, kind] = key.split("|");
      const label = `${year} ${kind === "전문의시험" ? "전문의시험" : "인트레이닝"}`;
      return {
        year: String(year),
        kind: kind === "전문의시험" ? "전문의시험" : "인트레이닝",
        title: label,
        items: list.slice().sort((a, b) => qnumValue(a) - qnumValue(b) || String(a.id).localeCompare(String(b.id))),
      };
    })
    .map((group, index) => ({ ...group, marker: `⟦Y${String(index + 1).padStart(2, "0")}⟧` }));

  /* 연도별 책갈피는 2단계 — 1단계 연도, 2단계 인트레이닝/전문의시험. */
  const yearOutline = [];
  let currentYear = "";
  for (const group of byYear) {
    if (group.year !== currentYear) {
      currentYear = group.year;
      yearOutline.push({ level: 1, title: `${group.year}년`, marker: group.marker });
    }
    yearOutline.push({ level: 2, title: group.kind, marker: group.marker });
  }

  const jobs = [
    {
      file: "exam_by_division.pdf",
      html: "_exam_by_division.html",
      outline: byDivision.map((group) => ({ level: 1, title: group.title, marker: group.marker })),
      doc: documentHtml({
        title: "단원별 기출문제",
        kicker: "가정의학과 기출 · 단원별",
        lede: "대단원 순서로 묶은 기출·인트레이닝 문항. 정답과 해설, 내 메모를 함께 인쇄한다.",
        groups: byDivision,
        total: items.length,
        memoInfo,
        imgMap,
      }),
    },
    {
      file: "exam_by_year.pdf",
      html: "_exam_by_year.html",
      outline: yearOutline,
      doc: documentHtml({
        title: "연도별 기출문제",
        kicker: "가정의학과 기출 · 연도별",
        lede: "최근 연도부터 묶은 기출·인트레이닝 문항. 정답과 해설, 내 메모를 함께 인쇄한다.",
        groups: byYear,
        total: items.length,
        memoInfo,
        imgMap,
      }),
    },
  ];

  for (const job of jobs) {
    const htmlPath = path.join(PDF_DIR, job.html);
    const pdfPath = path.join(PDF_DIR, job.file);
    fs.writeFileSync(htmlPath, job.doc, "utf8");
    try {
      printPdf(chrome, htmlPath, pdfPath);
      addOutline(pdfPath, job.outline);
      console.log(`${job.file}: ${Math.round(fs.statSync(pdfPath).size / 1024)}KB`);
    } finally {
      fs.rmSync(htmlPath, { force: true });
    }
  }
  fs.rmSync(path.join(PDF_DIR, "_img"), { recursive: true, force: true });
  console.log(`기출 PDF 완료 — 단원별 ${byDivision.length}묶음 · 연도별 ${byYear.length}묶음 · 메모 ${Object.keys(memoInfo.memos).length}건(${memoInfo.source})`);
}

main();
