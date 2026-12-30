#!/usr/bin/env node
/**
 * build_mobile.mjs — 폰용 단일 HTML 교재.
 *
 *   node scripts/build_mobile.mjs
 *
 * 입력: exam/items/<slug>/<id>.json (문항), exam/classified/<id>.json (분류),
 *       exam/tree.json (대단원→소단원), base/*.md + base/assets (개념)
 * 출력: dist/mobile/index.html  (오프라인, GitHub Pages)
 *
 * 규칙:
 *  - 정답·해설은 접힌 상태로 렌더. 문제만 먼저 보인다.
 *  - 문항 말미에 "2025 / 전문의시험" 형식 표기.
 *  - 해설은 원문에 있던 것만, 문항과 분리해 표시.
 *  - 개념 탭은 base md 를 그대로 렌더(서식·그림 유지).
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { compareDivisions, DIVISION_ORDER } from "./division-order.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const EXAM = path.join(ROOT, "exam");
const ITEMS = path.join(EXAM, "items");
const CLASSIFIED = path.join(EXAM, "classified");
const BASE = path.join(ROOT, "base");
const TEMPLATES = path.join(ROOT, "templates");
const DIST = path.join(ROOT, "dist", "mobile");

function rd(file) { return fs.readFileSync(file, "utf8"); }
function rdj(file) { return JSON.parse(rd(file)); }
function esc(v = "") {
  return String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/* ---------- 개념 탭 ----------
 * 개념 설명은 dist/base/<대단원>.html 을 그대로 참조한다.
 * 그 파일은 매일 밤 base/*.md 에서 다시 빌드되므로 항상 최신이다.
 * 중복 삽입하지 않으려고 iframe 으로 띄우고, 소단원 제목의 앵커로 바로 이동시킨다.
 */
function loadAnchors(division) {
  // dist/base/<대단원>.html 의 h2·h3 id 를 제목→id 로 모은다.
  // 트리의 소단원(topic)은 base md 의 `###` 이므로 h3 가 정본이고, h2 는 중분류다.
  const map = {};
  const f = path.join(ROOT, "dist", "base", `${division}.html`);
  if (!fs.existsSync(f)) return map;
  const html = fs.readFileSync(f, "utf8");
  const re = /<h([23])[^>]*id="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/g;
  let m;
  while ((m = re.exec(html))) {
    const title = m[3].replace(/<[^>]+>/g, "").trim();
    if (title && !(title in map)) map[title] = m[2];
  }
  return map;
}

/* ---------- 문항 탭 ---------- */
function loadItems() {
  const out = [];
  if (!fs.existsSync(ITEMS)) return out;
  for (const slug of fs.readdirSync(ITEMS)) {
    const dir = path.join(ITEMS, slug);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const it = rdj(path.join(dir, f));
      const clsFile = path.join(CLASSIFIED, `${it.id}.json`);
      if (fs.existsSync(clsFile)) it.cls = rdj(clsFile);
      out.push(it);
    }
  }
  return out;
}

const KIND_LABEL = (it) => `${it.year} / ${it.kind}`;

/* ---------- 정답 번호 복원 ----------
 * answer 는 원문 복원 상태에 따라
 *   - "2"      : 번호
 *   - "가/나/다…", "㉠/㉮…", "a/b/c…" : 보기 기호
 *   - "risperidone", "림프부종" : 보기 내용
 *   - null     : 답란 없음(해설에만 단서)
 * 로 섞여 있다. 보기와 대조해 실제 정답 번호를 되살린다.
 * 우선순위: 번호가 있을 때 해설이 명시한 최종 답 > 번호.
 *           번호가 없을 때 보기 내용 일치 > 해설 단서.
 */
const KOR_ORD = { 가: 1, 나: 2, 다: 3, 라: 4, 마: 5, 사: 6, 아: 7, 자: 8, 차: 9, 카: 10 };
const CIRC_ORD = {
  "㉠": 1, "㉡": 2, "㉢": 3, "㉣": 4, "㉤": 5, "㉥": 6, "㉦": 7, "㉧": 8, "㉨": 9, "㉩": 10,
  "㉮": 1, "㉯": 2, "㉰": 3, "㉱": 4, "㉲": 5, "㉳": 6, "㉴": 7, "㉵": 8, "㉶": 9, "㉷": 10,
};
const ASCII_ORD = { a: 1, b: 2, c: 3, d: 4, e: 5 };

function normTxt(v = "") {
  return String(v).toLowerCase().replace(/[\s.,()[\]{}_/·:;"'`~!?\-]/g, "");
}

// 해설에서 "정답 2)" "답. 3)" "-> 4)" 처럼 명시된 최종 답
function explanationIndex(it, n) {
  const e = it.explanation || "";
  if (!e || n <= 0) return -1;
  const arrow = [...e.matchAll(/(?:->|=>|→|➔)[ \t]*([1-9])[ \t]*[).]/g)];
  if (arrow.length) {
    const i = Number(arrow[arrow.length - 1][1]) - 1;
    if (i >= 0 && i < n) return i;
  }
  const cue = [...e.matchAll(/(?:정답|답)[ \t]*[.:：)]?[ \t]*([1-9])[ \t]*\)/g)];
  if (cue.length) {
    const i = Number(cue[cue.length - 1][1]) - 1;
    if (i >= 0 && i < n) return i;
  }
  return -1;
}

function isSubseq(a, b) {
  let j = 0;
  for (const ch of b) if (ch === a[j]) j++;
  return j === a.length;
}

// 보기 내용으로 정답 번호 찾기
function textIndex(answer, opts) {
  const a = String(answer || "").trim();
  if (!a || !opts.length) return -1;
  const om = a.match(/^([가-힣]|[㉠-㉯]|[A-Ea-e])$/);
  if (om) {
    const no = KOR_ORD[om[1]] || CIRC_ORD[om[1]] || ASCII_ORD[om[1].toLowerCase()];
    if (no && no <= opts.length) return no - 1;
  }
  const na = normTxt(a);
  if (!na) return -1;
  const norms = opts.map(normTxt);
  const exact = norms.findIndex((x) => x === na);
  if (exact >= 0) return exact;
  const inOpt = norms.map((x, i) => (x && na.includes(x) ? i : -1)).filter((i) => i >= 0);
  const hasAns = norms.map((x, i) => (x && x.includes(na) ? i : -1)).filter((i) => i >= 0);
  if (inOpt.length === 1) return inOpt[0];
  if (hasAns.length === 1) return hasAns[0];
  if (/^[A-Za-z]{2,6}$/.test(a)) {
    const A = a.toUpperCase();
    const ac = opts
      .map((o, i) => ({ i, ini: (String(o).match(/[A-Za-z]+/g) || []).map((w) => w[0]).join("").toUpperCase() }))
      .filter((x) => x.ini === A);
    if (ac.length === 1) return ac[0].i;
  }
  const sub = norms.map((x, i) => (x.length > na.length && isSubseq(na, x) ? i : -1)).filter((i) => i >= 0);
  if (sub.length === 1) return sub[0];
  return -1;
}

// 0-based 정답 보기 index. 모르면 null.
function resolveAnswerIndex(it, opts) {
  const n = opts.length;
  if (!n) return null;
  const ans = String(it.answer || "").trim();
  const numeric = /^[1-9]$/.test(ans) ? Number(ans) - 1 : -1;
  const expl = explanationIndex(it, n);
  if (numeric >= 0 && numeric < n) return expl >= 0 ? expl : numeric;
  const text = textIndex(ans, opts);
  if (text >= 0) return text;
  return expl >= 0 ? expl : null;
}

function optionList(it) {
  const opts = it.options_clean || it.options_raw || it.options || [];
  const ansRaw = (it.answer || "").trim();
  let ansIdx = -1;
  const m = ansRaw.match(/(\d)/);
  if (m) ansIdx = Number(m[1]) - 1;
  return opts.map((o, i) => {
    const correct = i === ansIdx ? " data-correct" : "";
    const picked = ` data-opt="${i + 1}"`;
    return `<button class="opt"${picked}${correct} data-q="${esc(it.id)}"><span class="on">${i + 1}</span><span class="ot">${esc(o)}</span></button>`;
  }).join("");
}

function renderItem(it) {
  const cls = it.cls || {};
  const division = cls.division || "기타";
  const topic = cls.topic || "기타";
  const sub = cls.subtopic || "";
  const stem = it.stem_clean || it.stem || "";
  const hasAns = Boolean((it.answer || "").trim());
  const expl = it.explanation || "";
  const explSrc = it.explanation_source || "없음";
  const flags = (it.flags || []).join(",");
  const imgs = (it.images || []).map((src) => {
    const rel = src.replace(/^exam\//, "assets/");
    return `<img class="qimg" src="${esc(rel)}" alt="문제 그림" loading="lazy">`;
  }).join("");
  const explImgs = (it.explanation_images || []).map((src) => {
    const rel = src.replace(/^exam\//, "assets/");
    return `<img class="qimg" src="${esc(rel)}" alt="해설 그림" loading="lazy">`;
  }).join("");
  return `<article class="q" id="${esc(it.id)}"
    data-id="${esc(it.id)}" data-div="${esc(division)}" data-topic="${esc(topic)}"
    data-kind="${esc(it.kind)}" data-year="${esc(it.year)}"
    data-has-answer="${hasAns ? 1 : 0}">
  <div class="qhead">
    <span class="qbadge">${esc(division)}${sub ? " · " + esc(sub) : topic && topic !== "기타" ? " · " + esc(topic) : ""}</span>
    <span class="qno">${esc(it.qnum || "")}</span>
  </div>
  <p class="stem">${esc(stem)}</p>
  ${imgs ? `<div class="qimgs">${imgs}</div>` : ""}
  <div class="opts">${optionList(it)}</div>
  <div class="qfoot">
    <span class="src">${esc(KIND_LABEL(it))}</span>
    ${flags ? `<span class="flag">${esc(flags)}</span>` : ""}
  </div>
  <details class="reveal">
    <summary>정답${expl ? " · 해설" : ""}</summary>
    <div class="ansbox">
      <p class="ans">정답 <b>${hasAns ? esc(it.answer) : "원문에 없음"}</b></p>
      ${expl ? `<div class="expl"><div class="explhead">해설 <span class="exsrc">${esc(explSrc)}</span></div><p>${esc(expl).replace(/\n/g, "<br>")}</p></div>` : `<p class="noexpl">해설 없음</p>`}
    </div>
  </details>
</article>`;
}

/* ---------- CSS ---------- */
function mobileCss() {
  const base = rd(path.join(TEMPLATES, "style.css"));
  return base + `

/* ===== 모바일 레이어 (phone-first) ===== */
:root { --tab-h: 56px; --mob-head-h: 54px; }
/* 본문 스크롤 영역을 하단 탭 높이만큼 줄여 탭 바가 글자를 가리지 않게 한다 */
html { height: 100%; overflow: hidden; }
html, body { overscroll-behavior-y: contain; }
body {
  height: calc(100vh - var(--tab-h) - env(safe-area-inset-bottom));
  height: calc(100dvh - var(--tab-h) - env(safe-area-inset-bottom));
  overflow-y: auto;
  overflow-x: hidden;
  padding-bottom: 0;
  -webkit-overflow-scrolling: touch;
}

.mob-head {
  position: sticky; top: 0; z-index: 40;
  min-height: var(--mob-head-h);
  background: var(--color-paper);
  border-bottom: var(--hairline);
  padding: calc(10px + env(safe-area-inset-top)) 22px 10px;
  display: flex; align-items: center; gap: 10px;
}
.mob-title { font-family: var(--font-display); font-weight: 700; font-size: 17px; flex: 1; letter-spacing: -0.015em; }
.mob-progress { font-size: 12px; color: var(--color-text-3); font-variant-numeric: tabular-nums; }
.mob-pc {
  flex: none; font-size: 11.5px; font-weight: 700; line-height: 1.2;
  color: var(--color-accent-strong); text-decoration: none;
  background: var(--color-surface-0); border: 1px solid var(--color-border);
  border-radius: 999px; padding: 5px 10px; white-space: nowrap;
}
.mob-pc:active { background: var(--color-surface-2); }

.tabs {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 50;
  display: grid; grid-template-columns: repeat(5, 1fr);
  background: var(--color-paper);
  border-top: 1px solid var(--color-border-strong);
  padding: 0 28px env(safe-area-inset-bottom);
  box-shadow: 0 -8px 24px -20px rgba(26, 26, 26, 0.4);
}
.tab {
  height: var(--tab-h); border: 0; background: none; cursor: pointer;
  font-size: 11.5px; color: var(--color-text-3);
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;
}
.tab .ico { font-size: 17px; line-height: 1; }
.tab[aria-selected="true"] { color: var(--color-accent-strong); font-weight: 700; }

.panel { display: none; padding: 18px clamp(28px, 7vw, 34px) 32px; max-width: 76ch; margin: 0 auto; }
.panel.on { display: block; }

/* 문항 카드 */
.q {
  background: var(--color-paper);
  border: var(--hairline); border-radius: 12px;
  padding: 18px 16px 16px; margin: 0 0 16px;
  box-shadow: 0 1px 2px rgba(26, 26, 26, 0.03), 0 10px 24px -22px rgba(26, 26, 26, 0.28);
  scroll-margin-top: calc(var(--mob-head-h) + 14px); /* sticky 헤더에 제목이 가리지 않게 */
  /* 1,900문항을 한 번에 그린다 — 화면 밖 카드는 레이아웃·페인트를 건너뛴다 */
  content-visibility: auto;
  contain-intrinsic-size: auto 300px;
}
/* 측정된 높이를 스크롤바에 반영한다(전부 재면 스크롤이 튄다) */
.q-hit { animation: qhit 1.8s ease-out; }
@keyframes qhit {
  0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--color-accent) 55%, transparent); }
  30% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--color-accent) 35%, transparent); }
  100% { box-shadow: 0 0 0 0 transparent; }
}
.qhead { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 10px; }
.qbadge { font-size: 11.5px; color: var(--color-accent-strong); background: var(--color-accent-quiet);
  padding: 2px 8px; border-radius: 999px; }
.qno { font-size: 12px; color: var(--color-text-3); font-variant-numeric: tabular-nums; }
.stem { font-size: 17px; line-height: 1.74; margin: 0 0 14px; word-break: keep-all; }

.opts { display: grid; gap: 8px; }
.opt {
  display: flex; gap: 10px; align-items: flex-start; text-align: left;
  width: 100%; padding: 12px 13px; min-height: 46px;
  border: 1.5px solid var(--color-border); border-radius: 10px;
  background: var(--color-paper); color: var(--color-text-1);
  font: inherit; font-size: 15.5px; line-height: 1.58; cursor: pointer;
  word-break: keep-all;
  transition: background 150ms ease, border-color 150ms ease;
}
.opt .on { flex: 0 0 18px; font-weight: 700; color: var(--color-text-3); font-size: 13px; padding-top: 2px; }
.opt .ot { flex: 1; }
.opt.picked { border-color: var(--color-accent); background: var(--color-accent-quiet); }
.opt.wrong { border-color: var(--color-negative); background: color-mix(in srgb, var(--color-negative) 10%, transparent); }
.opt.is-correct { border-color: var(--color-positive); background: color-mix(in srgb, var(--color-positive) 12%, transparent); }

.qfoot { display: flex; justify-content: space-between; align-items: center; margin-top: 12px;
  font-size: 11.5px; color: var(--color-text-3); }
.flag { color: var(--color-warning); }

.reveal { margin-top: 12px; border-top: 1px solid var(--color-border); padding-top: 10px; }
.reveal summary {
  display: inline-flex; align-items: center; gap: 6px; cursor: pointer;
  font-size: 13.5px; color: var(--color-accent-strong); padding: 7px 13px;
  border: var(--hairline); border-radius: 999px; background: var(--color-surface-0);
  list-style: none; user-select: none;
}
.reveal summary::-webkit-details-marker { display: none; }
.reveal summary::before { content: "▸"; font-size: 11px; line-height: 1; }
.reveal[open] summary::before { content: "▾"; }
.ansbox { padding-top: 12px; }
.ans { font-size: 14.5px; margin: 0 0 10px; }
.expl {
  background: var(--color-expl); border-left: 3px solid var(--color-accent);
  border-radius: 0 10px 10px 0; padding: 15px 16px 16px;
}
.explhead { display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--color-accent-strong); font-weight: 700; letter-spacing: .04em; margin-bottom: 8px; }
.exsrc { font-weight: 400; color: var(--color-text-2); background: var(--color-surface-1);
  padding: 2px 8px; border-radius: 999px; margin-left: 0; letter-spacing: 0; }
.expl p { font-size: 15.5px; line-height: 1.78; margin: 0.5em 0; word-break: keep-all; }
.expl p:first-child { margin-top: 0; }
.expl p:last-child { margin-bottom: 0; }
.expl .explbody { font-size: 15.5px; line-height: 1.78; word-break: keep-all; }
.noexpl { font-size: 13.5px; color: var(--color-text-3); }

/* 문제·해설에 붙은 마크다운 표 */
.mdtable { overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 10px 0 12px; }
.mdtable table { border-collapse: collapse; font-size: 14px; line-height: 1.55; }
.mdtable th, .mdtable td { border: 1px solid var(--color-border); padding: 7px 10px; text-align: left;
  white-space: normal; vertical-align: top; font-variant-numeric: tabular-nums; }
.mdtable th { background: var(--color-surface-1); font-weight: 700; }

/* 편집기 아래 메모 — 16px 미만이면 iOS 가 입력할 때 화면을 확대한다 */
.memoinput { font-size: 16px; }

/* 필터 */
.modes { display: grid; grid-template-columns: repeat(5, 1fr); gap: 6px; margin-bottom: 10px; }
.mode { min-height: 40px; border: 1.5px solid var(--color-border); border-radius: 8px;
  background: var(--color-paper); font-size: 13px; color: var(--color-text-2); cursor: pointer; font-family: inherit; }
.mode.on { background: var(--color-accent); border-color: var(--color-accent); color: #fff; font-weight: 700; }
.filterhead { display: flex; align-items: center; flex-wrap: wrap; gap: 12px; margin-bottom: 10px; }
.randtoggle { display: flex; align-items: center; gap: 6px; font-size: 14px; color: var(--color-text-2); }
.randtoggle input { width: 18px; height: 18px; accent-color: var(--color-accent); }
.randrow { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.randrow input { width: 84px; min-height: 42px; padding: 8px 12px; font-size: 16px; text-align: center;
  border: 1.5px solid var(--color-border); border-radius: 8px; background: var(--color-paper);
  color: var(--color-text-1); font-family: inherit; }
.randrow span { font-size: 13px; color: var(--color-text-3); }
.qcount { font-size: 12px; color: var(--color-text-3); margin: 2px 0 10px; font-variant-numeric: tabular-nums; }
.qimgs { display: grid; gap: 10px; margin: 0 0 14px; }
.qimgs img { max-width: 100%; height: auto; border-radius: 10px; border: var(--hairline);
  background: var(--color-paper); }
.filters { display: flex; flex-wrap: wrap; gap: 8px; overflow-x: auto; padding-bottom: 10px; margin-bottom: 6px;
  scrollbar-width: none; }
.filters::-webkit-scrollbar { display: none; }
.chip { flex: 0 0 auto; padding: 7px 13px; border-radius: 999px; border: 1px solid var(--color-border);
  background: var(--color-paper); font-size: 13px; color: var(--color-text-2); cursor: pointer; }
.chip.on { background: var(--color-accent); border-color: var(--color-accent); color: #fff; font-weight: 700; }

/* 검색 */
.searchbox { display: flex; gap: 8px; margin-bottom: 14px; }
.searchbox input { flex: 1; min-height: 44px; padding: 10px 14px; font-size: 16px;
  border: 1.5px solid var(--color-border); border-radius: 10px; background: var(--color-paper);
  color: var(--color-text-1); font-family: inherit; }
.searchbox input:focus { outline: 2px solid var(--color-focus); outline-offset: 1px; }

/* 개념 탭 — pandoc HTML 을 모바일에 맞춤 */
.concept h1 { font-size: 22px; margin: 0 0 14px; }
.concept h2 { font-size: 18px; margin: 26px 0 10px; padding-top: 10px; border-top: var(--hairline); }
.concept h3 { font-size: 16px; margin: 18px 0 8px; }
.concept h4, .concept h5 { font-size: 15px; margin: 14px 0 6px; }
.concept p, .concept li { font-size: 15.5px; line-height: 1.7; word-break: keep-all; }
.concept img { max-width: 100%; height: auto; border-radius: 6px; }
.concept table { display: block; overflow-x: auto; -webkit-overflow-scrolling: touch;
  border-collapse: collapse; font-size: 13.5px; max-width: 100%; }
.concept th, .concept td { border: 1px solid var(--color-border); padding: 7px 9px; white-space: nowrap; }
.concept blockquote { border-left: 3px solid var(--color-accent-quiet); margin: 12px 0; padding: 4px 12px;
  color: var(--color-text-2); }

.empty-state { text-align: center; color: var(--color-text-3); padding: 60px 20px; font-size: 14px; }
.card-grid { display: grid; gap: 10px; }

/* ===== 홈 진도 체크리스트 ===== */
.prog { margin: 0 0 22px; }
.progid { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.progid input { flex: 1 1 130px; min-width: 0; min-height: 40px; padding: 8px 12px;
  font: inherit; font-size: 15px; border: 1.5px solid var(--color-border); border-radius: 8px;
  background: var(--color-paper); color: var(--color-text-1); }
.progid input:focus { outline: 2px solid var(--color-focus); outline-offset: 1px; }
.progh { font-size: 13px; margin: 20px 0 8px; display: flex; align-items: baseline; gap: 8px; }
.proghint { font-size: 11px; font-weight: 400; color: var(--color-text-3); }
.prognote { font-size: 11.5px; color: var(--color-text-3); margin: 0 0 8px; display: flex; flex-wrap: wrap; gap: 8px; }
.psum { font-size: 12.5px; color: var(--color-text-3); margin-bottom: 8px;
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ptables { display: grid; gap: 10px; align-items: start; }
@media (min-width: 640px) { .ptables { grid-template-columns: 1fr 1fr; } }
.tablewrap { overflow-x: auto; border: var(--hairline); border-radius: 10px; background: var(--color-paper); }
.ptable { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.ptable th, .ptable td { padding: 6px 10px; border-bottom: 1px solid var(--color-border);
  text-align: left; white-space: nowrap; }
.ptable th { font-size: 11px; color: var(--color-text-3); font-weight: 600; background: var(--color-surface-1); }
.ptable tbody tr:last-child td { border-bottom: 0; }
.ptable .num { text-align: right; color: var(--color-text-3); font-variant-numeric: tabular-nums; }
.ptable .chkcol { width: 58px; text-align: center; white-space: nowrap; }
.ptable input[type="checkbox"] { width: 20px; height: 20px; accent-color: var(--color-accent); }
.ptable tr.done td { background: var(--color-accent-quiet); }

.clist { border: var(--hairline); border-radius: 10px; overflow: hidden; background: var(--color-paper); }
.crow { border-bottom: 1px solid var(--color-border); }
.crow:last-child { border-bottom: 0; }
.crowhead { display: flex; align-items: center; gap: 10px; padding: 8px 12px; }
.crowhead input.cdiv { width: 20px; height: 20px; accent-color: var(--color-accent); flex: none; }
.cname { flex: 1; text-align: left; border: 0; background: none; font: inherit; font-size: 15px;
  color: var(--color-text-1); padding: 2px 0; cursor: pointer; display: flex; align-items: center; gap: 6px; }
.caret { color: var(--color-text-3); font-size: 11px; width: 10px; }
.cnum { font-size: 11.5px; color: var(--color-text-3); font-variant-numeric: tabular-nums; }
.crow.all .cnum { color: var(--color-positive); }
.ctopics { padding: 2px 12px 10px 42px; display: grid; gap: 2px; }
.ctopics[hidden] { display: none; }
.trow { display: flex; align-items: flex-start; gap: 8px; font-size: 13.5px;
  color: var(--color-text-2); padding: 4px 0; word-break: keep-all; }
.trow input { width: 18px; height: 18px; accent-color: var(--color-accent); flex: none; margin-top: 2px; }
.uidmsg.warn { color: var(--color-warning); }
.divcard { border: var(--hairline); border-radius: 10px; background: var(--color-paper); padding: 14px 16px; }
.divcard h3 { margin: 0 0 4px; font-size: 16px; }
.divcard p { margin: 0; font-size: 12.5px; color: var(--color-text-3); }

@media (max-width: 640px) {
  .stem { font-size: 17px; }
  .opt { font-size: 15.5px; }
}
@media (prefers-color-scheme: dark) {
  :root {
    --color-surface-0: #15130F; --color-surface-1: #211D17; --color-surface-2: #2E2921;
    --color-paper: #1B1813; --color-expl: #201C16;
    --color-text-1: #F2ECE1; --color-text-2: #C4BBAE; --color-text-3: #A1988A;
    --color-border: rgba(242,236,225,.16); --color-border-strong: rgba(242,236,225,.32);
    --color-accent: #D9A05B; --color-accent-quiet: #3A2F21; --color-accent-strong: #F0C58B;
  }
  .opt.picked { background: color-mix(in srgb, var(--color-accent) 22%, var(--color-paper)); }
}
`;
}

/* ---------- 조립 ---------- */
function build() {
  const items = loadItems();
  const tree = fs.existsSync(path.join(EXAM, "tree.json")) ? rdj(path.join(EXAM, "tree.json")) : { divisions: [] };
  const divFiles = fs.readdirSync(BASE).filter((f) => f.endsWith(".md") && !f.startsWith("_"));

  const divisions = tree.divisions.map((d) => {
    const file = divFiles.find((f) => path.basename(f, ".md") === d.division);
    return { division: d.division, file, topics: d.topics.map((t) => t.topic) };
  }).sort((a, b) => compareDivisions(a.division, b.division));

  // 소단원 제목 → dist/base/*.html 의 앵커 id
  const anchors = {};
  for (const d of divisions) anchors[d.division] = loadAnchors(d.division);

  // 문항은 JSON 으로 빼고 브라우저가 렌더한다(파일 크기·메모리 한계 회피)
  const itemsMain = items.filter((it) => (it.cls && it.cls.division) !== "기타");
  const itemsOther = items.filter((it) => (it.cls && it.cls.division) === "기타");
  const catsOf = (it) => {
    const cls = it.cls || {};
    const raw = [];
    if (cls.division) raw.push({ div: cls.division, topic: cls.topic || "기타", sub: cls.subtopic || null });
    for (const a of cls.also || []) {
      if (a && a.division) raw.push({ div: a.division, topic: a.topic || "기타", sub: a.subtopic || null });
    }
    if (!raw.length) raw.push({ div: "기타", topic: "기타", sub: null });
    // 같은 (대단원, 소단원) 은 한 번만
    const seen = new Set();
    return raw.filter((c) => {
      const k = c.div + "\u0000" + c.topic;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  };
  const itemsData = [...itemsMain, ...itemsOther].map((it) => {
    const options = it.options_clean || it.options || [];
    const cats = catsOf(it);
    return {
      id: it.id, qnum: it.qnum, stem: it.stem_clean || it.stem,
      options,
      answer: it.answer, answerInferred: it.answer_inferred || null, explanation: it.explanation, exsrc: it.explanation_source,
      answerIndex: resolveAnswerIndex(it, options),
      year: it.year, kind: it.kind, images: (it.images || []).map((s2) => s2.replace(/^exam\//, "assets/")),
      explanationImages: (it.explanation_images || []).map((s2) => s2.replace(/^exam\//, "assets/")),
      imageNote: it.image_note || null,
      div: (it.cls && it.cls.division) || "기타",
      topic: (it.cls && it.cls.topic) || "기타",
      sub: (it.cls && it.cls.subtopic) || null,
      cats,
      divs: [...new Set(cats.map((c) => c.div))],
      topics: [...new Set(cats.map((c) => c.topic))],
      flags: it.flags || [],
    };
  });
  const itemsHtml = "";
  const divCounts = {};
  for (const it of items) {
    for (const div of new Set(catsOf(it).map((c) => c.div))) {
      divCounts[div] = (divCounts[div] || 0) + 1;
    }
  }

  // 대단원별 소단원(### 제목) 위치를 본문에서 찾아 앵커를 심는다.
  const topicCounts = {};
  for (const it of itemsData) {
    for (const c of it.cats) {
      const k = c.div + "\u0000" + c.topic;
      topicCounts[k] = (topicCounts[k] || 0) + 1;
    }
  }

  // 소단원 이름은 base md 트리(tree.json)에서 온다. 문항 수는 분류 결과에서 센다.
  const conceptHtml = divisions.map((d) => {
    const nav = d.topics.map((t) => {
      const count = topicCounts[d.division + "\u0000" + t] || 0;
      const anchorId = anchors[d.division][t] || "";
      return `<button class="topiclink" data-div="${esc(d.division)}" data-topic="${esc(t)}" data-anchor="${esc(anchorId)}">` +
        `<span class="tl-title">${esc(t)}</span>` +
        `<span class="tl-count">${count ? count + "문항" : ""}</span></button>`;
    }).join("");
    return `<section class="concept-block" data-div="${esc(d.division)}" hidden>` +
      `<div class="topic-list" data-div="${esc(d.division)}">${nav}</div></section>`;
  }).join("\n");

  const divCards = divisions.map((d) => `<button class="divcard" data-goto="${esc(d.division)}">
    <h3>${esc(d.division)}</h3><p>소단원 ${d.topics.length} · 문항 ${divCounts[d.division] || 0}</p></button>`).join("\n");

  // 홈 진도 체크리스트가 쓰는 데이터 — 대단원→소단원, 연도·과목별 문항 수
  const treeData = divisions.map((d) => ({ division: d.division, topics: d.topics }));
  const yearGroups = {};
  for (const it of itemsData) {
    const k = `${it.year}|${it.kind}`;
    if (!yearGroups[k]) yearGroups[k] = { key: k, year: it.year, kind: it.kind, count: 0 };
    yearGroups[k].count += 1;
  }
  const examData = {
    years: Object.values(yearGroups),
    divs: divisions.map((d) => ({ division: d.division, count: divCounts[d.division] || 0 })),
  };

  const css = mobileCss();
  const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="theme-color" content="#FAF7F1">
<title>FM 보드 — 폰 교재</title>
<style>${css}</style>
</head>
<body>
<header class="mob-head">
  <span class="mob-title" id="mobTitle">개념</span>
  <span class="mob-progress" id="mobProgress"></span>
  <a class="mob-pc" href="../index.html">PC 버전으로 보기</a>
</header>

<div class="panel on" id="panel-concept">
  <section class="prog" id="homeProgress">
    <div class="progid">
      <label class="uidlabel" for="hmUid">내 ID</label>
      <input id="hmUid" class="uidinput" list="hmUidList" type="text" maxlength="40" placeholder="예: metformin95" autocomplete="off">
      <datalist id="hmUidList"></datalist>
      <button class="chip" id="hmUidSave">사용</button>
      <button class="chip" id="hmUidUsers">다른 사용자</button>
      <span class="uidmsg" id="hmUidMsg"></span>
    </div>
    <div id="hmUsers" class="rvusers"></div>

    <h2 class="progh">기출 풀이 진도 <span class="proghint">사람별 · 내 ID 기준</span></h2>
    <div class="psum" id="progSummary"></div>
    <div class="ptables">
      <div class="tablewrap"><table class="ptable" id="examYearTable"></table></div>
      <div class="tablewrap"><table class="ptable" id="examDivTable"></table></div>
    </div>

    <h2 class="progh">내용 정리 보강 <span class="proghint">공용 · 누구나 열람</span></h2>
    <p class="prognote">대단원 체크를 누르면 소속 소단원이 한꺼번에 켜지고 꺼진다. 소단원 목록은 ▸ 를 눌러 펼친다.
      <span class="uidmsg" id="contentState"></span></p>
    <div id="contentList" class="clist"></div>
  </section>

  <div class="searchbox"><input id="divSearch" type="search" placeholder="대단원 검색" aria-label="대단원 검색"></div>
  <div class="card-grid" id="divList">${divCards}</div>
  <div id="conceptBody"></div>
  <div class="topicbar" id="topicBar" hidden>
    <div class="ttabs" id="topicTabs" role="tablist">
      <button class="ttab" role="tab" data-ttab="concept" aria-selected="true">개념</button>
      <button class="ttab" role="tab" data-ttab="quiz" aria-selected="false">문제</button>
    </div>
  </div>
  <div id="topicQuiz" hidden></div>
  <div id="conceptFrame" hidden>
    <iframe id="conceptIframe" title="개념 교재" loading="lazy"></iframe>
  </div>
  <div id="conceptDocs">
${conceptHtml}
  </div>
</div>

<div class="panel" id="panel-quiz">
  <div id="quizUserBar" class="quizuserbar"></div>
  <div class="filterhead" id="quizModes">
    <button class="chip" id="quizReset">전체 초기화</button>
    <label class="randtoggle"><input type="checkbox" id="randOn"> 랜덤 N개</label>
  </div>
  <div id="randomBar" hidden>
    <div class="randrow">
      <input id="randN" type="number" min="1" value="20" inputmode="numeric">
      <span>문항</span>
      <button class="chip" id="randGo">섞기</button>
    </div>
  </div>
  <div class="filters" id="yearFilters"></div>
  <div class="filters" id="divFilters"></div>
  <div class="filters" id="kindFilters">
    <button class="chip" data-kind="*">전체</button>
    <button class="chip" data-kind="전문의시험">기출</button>
    <button class="chip" data-kind="인트레이닝">인트레이닝</button>
  </div>
  <div class="memosync">
    <button class="chip" data-memo-sync>메모 동기화</button>
    <span class="memostate" id="memoSyncState">이 기기에만</span>
  </div>
  <div class="memosync memosync-user">
    <span class="uidlabel">현재</span>
    <code id="memoUid">…</code>
    <span class="uidmsg" id="memoUidMsg"></span>
    <button class="chip" id="memoImportLegacy">공용 파일에서 가져오기</button>
  </div>
  <div id="quizCount" class="qcount"></div>
  <div id="quizList">${itemsHtml}</div>
</div>

<div class="panel" id="panel-review">
  <div id="reviewBody"></div>
</div>

<div class="panel" id="panel-wrong">
  <div id="wrongList"></div>
</div>

<div class="panel" id="panel-search">
  <div class="searchbox"><input id="qSearch" type="search" placeholder="문제·해설 검색"></div>
  <div id="searchList"></div>
</div>

<nav class="tabs" role="tablist">
  <button class="tab" role="tab" aria-selected="true" data-panel="concept"><span class="ico">📖</span>개념</button>
  <button class="tab" role="tab" aria-selected="false" data-panel="quiz"><span class="ico">✏️</span>문제</button>
  <button class="tab" role="tab" aria-selected="false" data-panel="review"><span class="ico">★</span>리뷰</button>
  <button class="tab" role="tab" aria-selected="false" data-panel="wrong"><span class="ico">🔁</span>오답</button>
  <button class="tab" role="tab" aria-selected="false" data-panel="search"><span class="ico">🔎</span>검색</button>
</nav>

<meta name="fm-build" content="__BUILD__">
<meta name="fm-sha" content="__SHA__">
<script>window.FM_BUILD="__BUILD__";</script>
<script src="memo-sync.js?v=__BUILD__"></script>
<script>window.FM_DIV_ORDER=${JSON.stringify(DIVISION_ORDER)};</script>
<script>window.FM_TREE=${JSON.stringify(treeData)};window.FM_EXAM=${JSON.stringify(examData)};</script>
<script src="checklist.js?v=__BUILD__"></script>
<script src="mobile-client.js?v=__BUILD__"></script>
</body>
</html>
`;

  fs.mkdirSync(DIST, { recursive: true });
  // 배포 직후 옛 스크립트/목록이 캐시로 남지 않도록 빌드마다 버전을 붙인다
  const assetVersion = Date.now().toString(36);
  const buildSha = process.env.GITHUB_SHA || "";
  // 빌드 판은 meta/version.json으로만 남기고 화면 하단에는 글을 덧대지 않는다
  const stampedHtml = html
    .replace(/__BUILD__/g, assetVersion)
    .replace(/__SHA__/g, buildSha);
  fs.writeFileSync(path.join(DIST, "index.html"), stampedHtml, "utf8");
  fs.writeFileSync(path.join(DIST, "items.json"), JSON.stringify(itemsData), "utf8");
  // 브라우저가 옛 index.html 을 캐시에 들고 있어도 스스로 새 판을 받아오게 하는 표식
  fs.writeFileSync(
    path.join(DIST, "version.json"),
    JSON.stringify({ build: assetVersion, sha: buildSha, builtAt: new Date().toISOString() }),
    "utf8",
  );
  fs.copyFileSync(path.join(TEMPLATES, "mobile-client.js"), path.join(DIST, "mobile-client.js"));
  fs.copyFileSync(path.join(TEMPLATES, "memo-sync.js"), path.join(DIST, "memo-sync.js"));
  fs.copyFileSync(path.join(TEMPLATES, "checklist.js"), path.join(DIST, "checklist.js"));
  fs.cpSync(path.join(EXAM, "images"), path.join(DIST, "assets", "images"), { recursive: true });
  if (fs.existsSync(path.join(BASE, "assets"))) {
    // 개념 그림은 모바일 해상도로 줄여서 복사한다(원본 52MB → 수 MB)
    const srcRoot = path.join(BASE, "assets");
    const dstRoot = path.join(DIST, "assets", "base");
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const src = path.join(dir, e.name);
        const dst = path.join(dstRoot, path.relative(srcRoot, src));
        if (e.isDirectory()) { fs.mkdirSync(dst, { recursive: true }); walk(src); continue; }
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        const r = spawnSync("python3", ["-c",
          "from PIL import Image;import sys;im=Image.open(sys.argv[1]);im.thumbnail((900,900),Image.LANCZOS);im.convert('P',palette=Image.ADAPTIVE,colors=128).save(sys.argv[2],'PNG',optimize=True)",
          src, dst], { encoding: "utf8" });
        if (r.status !== 0) fs.copyFileSync(src, dst);
      }
    };
    walk(srcRoot);
  }
  const size = (Buffer.byteLength(html) / 1024 / 1024).toFixed(1);
  console.log(`build_mobile: 문항 ${items.length} · 대단원 ${divisions.length} · ${size}MB → dist/mobile/index.html`);
}

build();
