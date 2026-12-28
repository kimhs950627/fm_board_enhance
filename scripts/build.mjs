#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { compareDivisions } from "./division-order.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const NOTES = path.join(ROOT, "notes");
const BASE = path.join(ROOT, "base");
const TEMPLATES = path.join(ROOT, "templates");
const DIST = path.join(ROOT, "dist");
const HTML_DIR = path.join(DIST, "html");
const BASE_HTML_DIR = path.join(DIST, "base");
const PDF_DIR = path.join(DIST, "pdf");
const TAXONOMY_FILE = path.join(ROOT, "taxonomy.json");
const UNCATEGORIZED = "미분류";

const flags = new Set(process.argv.slice(2));

// 형광펜을 GitHub에 남길 저장소(app/config.json 과 같은 값)
const highlightRepo = (() => {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(ROOT, "app", "config.json"), "utf8"));
    return { owner: config.owner || "", repo: config.repo || "", branch: config.branch || "main" };
  } catch {
    return { owner: "", repo: "", branch: "main" };
  }
})();
const WATCH = flags.has("--watch");
const NO_PDF = flags.has("--no-pdf");

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);

/* Playwright 가 내려받은 Chromium — 버전 폴더 이름이 바뀌므로 찾아서 쓴다. */
function playwrightChrome() {
  const base = path.join(process.env.HOME || "", ".cache", "ms-playwright");
  if (!fs.existsSync(base)) return null;
  for (const name of fs.readdirSync(base).sort().reverse()) {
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

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function parseFrontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { data: {}, body: text };
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (kv) data[kv[1].toLowerCase()] = kv[2].replace(/^["']|["']$/g, "").trim();
  }
  return { data, body: text.slice(match[0].length) };
}

function splitList(value) {
  return [...new Set(String(value || "").split(",").map((v) => v.trim()).filter(Boolean))];
}

function loadTaxonomy() {
  if (!fs.existsSync(TAXONOMY_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(TAXONOMY_FILE, "utf8"));
  } catch {
    return null;
  }
}

function loadNotes() {
  if (!fs.existsSync(NOTES)) return [];
  const notes = [];
  for (const name of fs.readdirSync(NOTES)) {
    const dir = path.join(NOTES, name);
    const entryPath = path.join(dir, "entry.md");
    if (!fs.existsSync(entryPath)) continue;

    const entry = parseFrontMatter(fs.readFileSync(entryPath, "utf8"));
    const polishedPath = path.join(dir, "polished.md");
    const hasPolished = fs.existsSync(polishedPath);
    const polished = hasPolished ? parseFrontMatter(fs.readFileSync(polishedPath, "utf8")) : null;

    const data = { ...entry.data };
    for (const [key, value] of Object.entries(polished?.data ?? {})) {
      if (value) data[key] = value;
    }

    const divisions = splitList(data.divisions || data.division || data.categories || data.category);
    const topics = splitList(data.topics || data.topic);

    notes.push({
      id: data.id || name,
      dir,
      file: hasPolished ? "polished.md" : "entry.md",
      title: data.title || "(제목 없음)",
      division: divisions[0] || "",
      extraDivisions: divisions.slice(1),
      part: String(data.part || "").trim(),
      topics,
      created: data.created || "",
      polished: hasPolished,
      merged: String(data.merged || "").toLowerCase() === "true",
      locked: String(data.locked || "").toLowerCase() === "true",
      body: hasPolished ? polished.body : entry.body,
    });
  }
  return notes.sort((a, b) => a.created.localeCompare(b.created));
}

// base: docx 를 옮긴 '기본 교재'. 기록(note)과 별개로 매일 갱신된다.
function loadBase() {
  if (!fs.existsSync(BASE)) return [];
  return fs
    .readdirSync(BASE)
    .filter((name) => name.endsWith(".md"))
    .map((name) => {
      const { data, body: rawBody } = parseFrontMatter(fs.readFileSync(path.join(BASE, name), "utf8"));
      // 제목 앞에 빈 줄이 없으면 pandoc 이 목록의 일부로 삼켜 '###' 가 본문에 새어 나온다
      const body = rawBody.replace(/([^\n])\n(#{2,3} )/g, "$1\n\n$2");
      return {
        division: data.division || name.replace(/\.md$/, ""),
        sources: data.sources || "",
        file: name,
        slug: name.replace(/\.md$/, ""),
        headings: [...body.matchAll(/^### (.+)$/gm)].map((m) => m[1].trim()),
        body,
      };
    })
    .sort((a, b) => compareDivisions(a.division, b.division));
}

// 입력 앱에서 `<table> … </table>` 를 글자로 적었을 때 표로 바꾼다.
// 안쪽은 한 줄에 한 행, 칸은 `|` 또는 탭으로 나눈다. 첫 줄은 머리행.
// 마크다운 표를 그대로 붙여넣어도 되도록 앞뒤 `|` 와 `---|---` 구분선은 버린다.
// 이미 <tr>/<td> 가 들어 있으면 손대지 않는다(직접 쓴 HTML 표를 덮어쓰지 않게).
// 표가 아니라 자연어로 적힌 줄들에서 행·열 두 축을 찾아 격자로 만든다.
//   "- 증상(-), ABI low : PAD 확진" 이 반복되면  증상 = 행, ABI = 열, 판단·처치 = 칸.
// 앞에 적은 축을 행으로 세운다. 축이 둘이 아니거나 격자가 안 맞으면 null(폴백에 맡긴다).
function gridFromLines(lines) {
  const parts = lines.map((line) => line.split(/\s+:\s+/));
  if (parts.length < 4 || !parts.every((part) => part.length === 2)) return null;

  const lefts = parts.map((part) => part[0].split(/\s*,\s*/));
  const width = lefts[0].length;
  if (width < 2 || !lefts.every((cells) => cells.length === width)) return null;

  const values = Array.from({ length: width }, (_, i) => [...new Set(lefts.map((cells) => cells[i]))]);
  const varying = values.map((list, i) => ({ i, list })).filter((axis) => axis.list.length > 1);
  if (varying.length !== 2) return null;

  const [rowAxis, colAxis] = varying;
  if (rowAxis.list.length * colAxis.list.length !== lines.length) return null;

  const lookup = new Map();
  lefts.forEach((cells, n) => lookup.set(`${cells[rowAxis.i]}\u0000${cells[colAxis.i]}`, parts[n][1]));

  const head = [{ cells: ["", ...colAxis.list], head: true }];
  const body = rowAxis.list.map((rowValue) => ({
    cells: [
      rowValue,
      ...colAxis.list.map((colValue) => lookup.get(`${rowValue}\u0000${colValue}`) ?? ""),
    ],
    head: false,
  }));
  return [...head, ...body];
}

function expandTableText(markdown) {
  const expanded = markdown.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (whole, inner) => {
    if (/<t[rdh][\s>]/i.test(inner)) return whole;

    const rows = inner
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/\\+$/, "")) // 입력 앱이 줄바꿈을 `\` 로 남긴다
      .map((line) => line.replace(/^\||\|$/g, "").trim())
      .filter(Boolean)
      .map((line) => line.split(/\t|(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").replace(/\\+$/, "").trim()))
      // 사용자가 판독용 구분선(---|---)을 넣었으면 행이 아니라 장식이므로 버린다
      .filter((cells) => !cells.every((cell) => /^:?-{2,}:?$/.test(cell)));
    if (!rows.length) return whole;

    // 칸 구분자 없이 자연어 줄만 적힌 표(야간 병합 전 초안)는 두 축을 찾아 격자로 만든다.
    // 축을 못 찾으면 `A : B` 두 칸, 그것도 안 되면 불릿으로 둔다.
    let shaped = rows.map((cells, index) => ({ cells, head: index === 0 }));
    if (rows.every((cells) => cells.length === 1)) {
      const plain = rows.map(([text]) => text.replace(/^[-*]\s*/, ""));
      shaped = gridFromLines(plain);
      if (!shaped) {
        const halves = plain.map((text) => text.split(/\s+:\s+/));
        shaped = halves.every((cells) => cells.length === 2)
          ? halves.map((cells) => ({ cells, head: false }))
          : null;
      }
      if (!shaped) return plain.map((text) => `- ${text}`).join("\n");
    }

    // 칸 안의 `<`, `>` 는 글자로 남긴다(`<20°`, `>10mm`). 마크다운 강조는 pandoc 이 처리한다.
    const cell = (tag, text) => `<${tag}>${text.replace(/</g, "&lt;").replace(/>/g, "&gt;")}</${tag}>`;
    const row = (tag, cells) => `<tr>${cells.map((text) => cell(tag, text)).join("")}</tr>`;
    // 격자는 첫 칸이 행 이름이라 <th> 로 세운다
    const bodyRow = (cells) =>
      `<tr>${cells.map((text, index) => cell(index === 0 ? "th" : "td", text)).join("")}</tr>`;
    const heads = shaped.filter((r) => r.head);
    const body = shaped.filter((r) => !r.head);
    return [
      "<table>",
      heads.length ? `<thead>${heads.map((r) => row("th", r.cells)).join("")}</thead>` : "",
      body.length ? `<tbody>${body.map((r) => bodyRow(r.cells)).join("")}</tbody>` : "",
      "</table>",
    ]
      .filter(Boolean)
      .join("\n");
  });

  // 입력 앱은 줄바꿈을 `\` 로 남긴다. 표 앞뒤의 `\` 는 표를 문단에 붙이는 잔여물이라 지우고
  // 빈 줄로 떼어 블록으로 만든다.
  return expanded
    .replace(/[ \t]*\\+\r?\n(?=<table>)/g, "\n\n")
    .replace(/(<\/table>)[ \t]*\\+\r?\n?/g, "$1\n\n");
}

// base/*.md 는 소단원을 `###` 로 적는다(문서 h1 은 대단원). 한 페이지 HTML 에서는
// 대단원이 h1 이므로 소단원·소제목을 한 단계씩 올려 h1 → h2 → h3 계층을 지킨다.
function shiftHeadings(html) {
  // 중분류(`## 위장관`)가 있으면 h2·h3·h4 를 그대로 둔다(이미 h1 → h2 → h3).
  // 없으면 소단원이 h3 이므로 한 단계 올려 h1 → h2 → h3 로 맞춘다.
  if (/<h2[\s>]/.test(html)) return html;
  return html.replace(/<(\/?)h([3-6])(\s|>)/g, (whole, close, level, rest) => {
    return `<${close}h${Math.max(2, Number(level) - 1)}${rest}`;
  });
}

function markdownToHtml(note, { embed = true } = {}) {
  const raw = expandTableText(fs.readFileSync(path.join(note.dir, note.file), "utf8"))
    // 제목 앞에 빈 줄이 없으면 pandoc 이 앞 목록 항목에 삼켜 계층이 사라진다
    .replace(/([^\n])\n(#{2,3} )/g, "$1\n\n$2")
    // 라벨 줄("최초접촉, 접근성", "**원인/전파:**") 바로 뒤에 불릿이 오면 pandoc 이 한 문단으로
    // 합쳐 '-' 가 글자로 남는다. 목록 앞에 빈 줄을 넣어 목록으로 살린다.
    // 라벨은 `**…**` 로 시작할 수 있으므로 `*` 를 막지 않고, 목록 항목만 제외한다.
    .replace(/(^|\n)(?![ \t]*(?:[-*+] |\d+\. ))([^\n#|][^\n]*)\n(?=(?:[-*+] |\d+\. ))/g, "$1$2\n\n")
    // 들여쓴 하위 목록 앞에도 빈 줄이 없으면 부모 불릿에 붙는다
    .replace(/(^|\n)( *[-*+] [^\n]*)\n(?= +[-*+] )/g, "$1$2\n")
    // 목록 항목 다음에 들여쓰지 않은 라벨 줄("포괄성")이 오면 앞 항목에 흡수된다
    .replace(/(^|\n)( *[-*+] [^\n]*)\n(?=[^\n\s\-*+>#|])/g, "$1$2\n\n");
  const source = raw;
  const result = spawnSync(
    "pandoc",
    [
      "-",
      "--from",
      "markdown",
      "--to",
      "html5",
      ...(embed ? ["--embed-resources"] : []),
      "--resource-path",
      ".",
      "--wrap=none",
      "--mathml",
    ],
    { cwd: note.dir, encoding: "utf8", input: source, maxBuffer: 64 * 1024 * 1024 },
  );

  if (result.error) throw new Error(`pandoc 실행 실패: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`pandoc 변환 실패 (${note.id}):\n${result.stderr}`);
  }
  // 이미지 대체텍스트: 비어 있으면 파일명으로 채운다(접근성 검사 통과 + PDF 태그)
  return result.stdout
    .replace(/<colgroup>[\s\S]*?<\/colgroup>\s*/g, "")
    .replace(/￥/g, '<span class="yama" aria-label="야마: 자주 출제">야마</span>')
    .replace(/<img([^>]*)>/g, (tag, attrs) => {
      if (/alt="[^"]+"/.test(attrs)) return tag;
      const src = /src="([^"]*)"/.exec(attrs)?.[1] || "이미지";
      const name = decodeURIComponent(src.split("/").pop() || src);
      return `<img${attrs.replace(/alt="[^"]*"/, "").trimEnd()} alt="${name}">`;
    });
}

const ASSET_STAMP = Date.now().toString(36);

// 웹 HTML 은 그림을 data: URI 로 굽지 않고 파일로 내보낸다.
// 15MB HTML(base64 그림)은 Safari 콘텐츠 차단기가 URL 규칙을 거대한 data: URI 마다
// 검사하느라 로딩이 멈추고, 페이지 끝의 형광펜·목차 스크립트가 실행되지 못한다.
// PDF 용은 지금처럼 --embed-resources 로 만든 HTML 을 따로 쓴다.
function localizeSrc(html, prefix) {
  return html.replace(/<img\b([^>]*?)\bsrc="([^"]+)"/g, (whole, before, src) => {
    const attrs = (/loading=/.test(before) ? before : `${before} loading="lazy" decoding="async"`).replace(/\s*$/, " ");
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|\/|#)/i.test(src)) return `<img${attrs}src="${src}"`;
    const clean = src.replace(/^\.\//, "");
    return `<img${attrs}src="${prefix}${clean}"`;
  });
}

function copyWebAssets(srcRoot, dstRoot, maxPx, { skipExt = [] } = {}) {
  if (!fs.existsSync(srcRoot)) return;
  const skip = new Set(skipExt.map((ext) => ext.toLowerCase()));
  const raster = /\.(png|jpe?g|webp)$/i;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const src = path.join(dir, entry.name);
      const dst = path.join(dstRoot, path.relative(srcRoot, src));
      if (entry.isDirectory()) { fs.mkdirSync(dst, { recursive: true }); walk(src); continue; }
      const ext = path.extname(entry.name).toLowerCase();
      if (skip.has(ext)) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      if (raster.test(entry.name)) {
        const r = spawnSync("python3", ["-c",
          "from PIL import Image, ImageOps;import sys\n" +
          "src,dst,size=sys.argv[1],sys.argv[2],int(sys.argv[3])\n" +
          "im=ImageOps.exif_transpose(Image.open(src))\n" +
          "im.thumbnail((size,size),Image.LANCZOS)\n" +
          "fmt='JPEG' if dst.lower().endswith(('.jpg','.jpeg')) else 'PNG'\n" +
          "if fmt=='JPEG': im.convert('RGB').save(dst,'JPEG',quality=82,optimize=True)\n" +
          "elif im.mode in ('RGBA','LA','P'): im.save(dst,'PNG',optimize=True)\n" +
          "else: im.convert('P',palette=Image.ADAPTIVE,colors=256).save(dst,'PNG',optimize=True)",
          src, dst, String(maxPx)], { encoding: "utf8" });
        if (r.status !== 0) fs.copyFileSync(src, dst);
      } else {
        fs.copyFileSync(src, dst);
      }
    }
  };
  walk(srcRoot);
}

function buildPage({ title, body, css, nav = "", page = "", highlight = true }) {
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
${css}
</style>
</head>
<body${page ? ` data-page="${escapeHtml(page)}"` : ""}>
<main class="sheet">
${nav}${body}
</main>
${page && highlight ? highlightScript(page) : ""}
${page && page.indexOf("base/") === 0 ? quicknavScript() : ""}
</body>
</html>
`;
}

/* 기본 정리 페이지(길다)에만 붙는 플로팅 챕터 목차 — templates/quicknav.js 를 그대로 인라인한다. */
function quicknavScript() {
  const script = fs.readFileSync(path.join(TEMPLATES, "quicknav.js"), "utf8");
  return `<script>\n${script}\n</script>`;
}

// 형광펜·밑줄 — 페이지마다 같은 스크립트를 넣고, 저장 위치(highlights/<page>.json)를 알려 준다.
// 저장소에 커밋된 형광펜은 HTML 안에 구워 두어, 스크립트가 못 불러와도 그대로 보이게 한다.
function highlightScript(page) {
  const script = fs.readFileSync(path.join(TEMPLATES, "highlight.js"), "utf8");
  const config = { page, ...highlightRepo };
  const seedFile = path.join(ROOT, "highlights", `${page}.json`);
  let seed = [];
  if (fs.existsSync(seedFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(seedFile, "utf8"));
      seed = (data.items || []).filter((item) => !item.d);
    } catch {
      seed = [];
    }
  }
  return `<script>window.FMHL_CFG=${JSON.stringify(config).replace(/</g, "\\u003c")};</script>
<script>window.FMHL_SEED=${JSON.stringify({ items: seed }).replace(/</g, "\\u003c")};</script>
<script>
${script}
</script>`;
}

function printPdf(chrome, htmlPath, pdfPath) {
  const url = pathToFileURL(htmlPath).href;
  const flags = [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--no-pdf-header-footer",
    "--virtual-time-budget=15000",
    `--print-to-pdf=${pdfPath}`,
    url,
  ];
  if (process.env.CI) flags.splice(1, 0, "--no-sandbox");

  const result = spawnSync(chrome, flags, { encoding: "utf8", timeout: 180000 });

  if (!fs.existsSync(pdfPath) || fs.statSync(pdfPath).size === 0) {
    const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(-3).join(" ");
    throw new Error(`PDF 생성 실패: ${path.basename(pdfPath)} ${detail}`);
  }
}

// 대단원(h1)·소단원(h2)·소제목(h3)을 PDF 북마크로 심는다.
function plainText(html) {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function collectOutline(html) {
  const items = [];
  const re = /<h([123])([^>]*)>([\s\S]*?)<\/h\1>/g;
  let inBase = false;
  for (const match of html.matchAll(re)) {
    const level = Number(match[1]);
    const attrs = match[2];
    if (/class="cover-title"/.test(attrs)) continue;
    if (/class="front-title"/.test(attrs)) continue; // 앞부속 제목은 목차·북마크에서 뺀다
    const title = plainText(match[3]);
    if (!title) continue;
    // '기본 정리' 자체는 목차에 넣지 않고, 그 아래 h3 를 소단원(2단계)로 올린다
    if (title === "기본 정리") {
      inBase = true;
      continue;
    }
    if (level <= 2) inBase = false;
    items.push({ level: inBase ? 2 : level, title });
  }
  return items;
}

function addOutline(pdfPath, outlinePath, { returnToc = false } = {}) {
  const args = [path.join(ROOT, "scripts", "pdf_outline.py"), pdfPath, outlinePath];
  if (returnToc) args.push("--print-toc");
  const result = spawnSync("python3", args, { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(-3).join(" ");
    throw new Error(`PDF 북마크 생성 실패: ${detail}`);
  }
  if (returnToc) return result.stdout.trim();
  if (result.stdout.trim()) console.log(result.stdout.trim());
  return "";
}

// 쪽번호·러닝헤드: Chrome 인쇄로는 넣을 수 없어 PDF 에 직접 그린다.
function decoratePdf(pdfPath, outlinePath, title) {
  const result = spawnSync(
    "python3",
    [path.join(ROOT, "scripts", "pdf_decorate.py"), pdfPath, outlinePath, title],
    { cwd: ROOT, encoding: "utf8" },
  );
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim().split("\n").slice(-3).join(" ");
    throw new Error(`PDF 쪽번호 처리 실패: ${detail}`);
  }
  if (result.stdout.trim()) console.log(result.stdout.trim());
}

// 한글 글꼴이 PDF에 실제로 박혔는지 확인한다. CI에 한글 폰트가 없으면 Chrome이
// 라틴 폰트로만 찍어 한글이 전부 빈 네모가 되는데, 빌드는 성공한 것처럼 보인다.
function assertKoreanFont(pdfPath) {
  const raw = fs.readFileSync(pdfPath, "latin1");
  const names = [...raw.matchAll(/\/BaseFont\s*\/([#\w+.,\-]+)/g)].map((m) => m[1]);
  const hasKorean = names.some((name) => /noto|cjk|nanum|gothic|batang|malgun|pretendard/i.test(name));
  if (!hasKorean) {
    throw new Error(
      `PDF에 한글 글꼴이 없습니다 (삽입된 글꼴: ${names.join(", ") || "없음"}). ` +
        `빌드 환경에 한글 글꼴(예: fonts-noto-cjk)을 설치하세요.`,
    );
  }
}

function topicRank(taxonomy, division, part, topic) {  const list = taxonomy?.[division]?.[part] ?? [];
  const index = list.indexOf(topic);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

function buildTree(notes, taxonomy) {
  const divisions = new Map();
  const loose = [];

  for (const note of notes) {
    if (!note.division) {
      loose.push(note);
      continue;
    }
    const part = note.part;
    const topics = note.topics.length ? note.topics : [""];

    if (!divisions.has(note.division)) divisions.set(note.division, new Map());
    const parts = divisions.get(note.division);
    if (!parts.has(part)) parts.set(part, new Map());
    const topicMap = parts.get(part);

    for (const topic of topics) {
      if (!topicMap.has(topic)) topicMap.set(topic, []);
      if (!topicMap.get(topic).includes(note)) topicMap.get(topic).push(note);
    }
  }

  const order = taxonomy ? Object.keys(taxonomy) : [];
  const rank = (name) => {
    const index = order.indexOf(name);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };

  const names = [...divisions.keys()].sort((a, b) => {
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : a.localeCompare(b, "ko");
  });

  const chapters = names.map((division) => {
    const parts = divisions.get(division);
    const partNames = [...parts.keys()].sort((a, b) => {
      if (!a !== !b) return a ? -1 : 1;
      return a.localeCompare(b, "ko");
    });

    return {
      division,
      parts: partNames.map((part) => {
        const topicMap = parts.get(part);
        const topicNames = [...topicMap.keys()].sort((a, b) => {
          if (!a !== !b) return a ? -1 : 1;
          const diff = topicRank(taxonomy, division, part, a) - topicRank(taxonomy, division, part, b);
          return diff !== 0 ? diff : a.localeCompare(b, "ko");
        });
        return {
          part,
          topics: topicNames.map((topic) => ({ topic, notes: topicMap.get(topic) })),
        };
      }),
    };
  });

  return { chapters, loose };
}

function chapterTitle(division) {
  return division;
}

function bookToc(html) {
  // 인쇄 목차는 대단원(h1)과 그 아래 실제 h2 만 싣는다(북마크는 더 세밀하다).
  const entries = [];
  for (const match of html.matchAll(/<h([12])([^>]*)>([\s\S]*?)<\/h\1>/g)) {
    if (/class="(cover-title|front-title)"/.test(match[2])) continue;
    const title = plainText(match[3]);
    if (!title || title === "기본 정리") continue;
    entries.push({ level: Number(match[1]), title });
  }
  return entries;
}

// 목차 항목 순서대로 북마크(제목→쪽)에서 쪽 번호를 뽑는다. 제목이 겹쳐도 순서로 짝지어 안전하다.
function tocPages(outline, titles) {
  const pages = [];
  let cursor = 0;
  for (const title of titles) {
    while (cursor < outline.length && outline[cursor][1] !== title) cursor += 1;
    if (cursor < outline.length) {
      pages.push(outline[cursor][2]);
      cursor += 1;
    } else {
      pages.push("");
    }
  }
  return pages;
}

function buildBook(tree, base, css, pages = null) {
  const total = tree.chapters.reduce(
    (sum, chapter) => sum + chapter.parts.reduce((s, p) => s + p.topics.reduce((n, t) => n + t.notes.length, 0), 0),
    0,
  );
  const looseCount = tree.loose.length;
  const now = new Date();

  const cover = `<section class="cover">
  <div class="cover-kicker">가정의학과 전문의</div>
  <h1 class="cover-title">기출 개념<br>단권화</h1>
  <div class="cover-rule"></div>
  <p class="cover-lede">기본 정리 ${base.length}단원에 기록 ${total + looseCount}개를 얹은 시험장용 단권화.</p>
  <div class="cover-meta">${now.getFullYear()}년 ${now.getMonth() + 1}월 · fm_board_enhance</div>
</section>`;

  const preface = `<section class="frontmatter">
  <h2 class="front-title">이 책 쓰는 법</h2>
  <p>단원마다 두 층이 있다. <strong>기본 정리</strong>는 2020~2025 단원별정리에서 옮긴 뼈대이고,
  그 아래 <strong>기록</strong>은 시험을 보며 새로 적은 내용이다. 기록은 매일 아침 기본 정리에 흡수된다.</p>
  <p><span class="yama" aria-label="야마: 자주 출제">야마</span> 표시는 족보에 반복해서 나오는 항목이다. 먼저 훑고,
  남는 시간에 나머지를 훑는다.</p>
  <p>대단원과 소단원은 PDF 북마크에 그대로 들어 있다. 쪽 번호는 아래 목차와 각 쪽 아래에 있다.</p>
</section>`;

  const noteArticle = (note) => `<article class="note">
  <h3 class="note-title">${escapeHtml(note.title)}</h3>
${note.html}
</article>`;

  const notesFor = (chapter) =>
    chapter.parts
      .map((part) => {
        const partHeading = part.part ? `<h2 class="part-title">${escapeHtml(part.part)}</h2>` : "";
        const topics = part.topics
          .map((group) => {
            const heading = group.topic ? `<h2 class="topic-title">${escapeHtml(group.topic)}</h2>` : "";
            const live = group.notes.filter((note) => !note.merged && !note.locked);
            if (!live.length) return ""; // 병합된 기록만 있으면 제목도 남기지 않는다
            return `${heading}
${live.map(noteArticle).join("\n")}`;
          })
          .join("\n");
        return `${partHeading}
${topics}`;
      })
      .join("\n");

  const baseBlock = (entry) => `<section class="base-block">
  <h2 class="part-title">기본 정리</h2>
${shiftHeadings(entry.html)}
</section>`;

  const noteChapter = (division) => tree.chapters.find((c) => c.division === division);
  const baseChapter = (division) => base.find((b) => b.division === division);
  const divisions = [
    ...new Set([...base.map((b) => b.division), ...tree.chapters.map((c) => c.division)]),
  ];

  const chapters = divisions
    .map((division, index) => {
      const notes = noteChapter(division);
      const baseHtml = baseChapter(division);
      const counts = [
        baseHtml ? `기본 정리 ${baseHtml.headings.length}항목` : "",
        notes
          ? `기록 ${
              new Set(
                notes.parts.flatMap((p) => p.topics.flatMap((t) => t.notes.filter((note) => !note.merged && !note.locked))).map((note) => note.id),
              ).size
            }개`
          : "",
      ]
        .filter(Boolean)
        .join(" · ");
      return `<section class="chapter">
  <header class="chapter-head">
    <span class="pdfmark" aria-hidden="true">⟦${String(index + 1).padStart(2, "0")}⟧</span>
    <span class="chapter-num">${String(index + 1).padStart(2, "0")}</span>
    <h1 class="chapter-title">${escapeHtml(chapterTitle(division))}</h1>
    <p class="chapter-meta">${counts}</p>
  </header>
${baseHtml ? baseBlock(baseHtml) : ""}
${notes ? notesFor(notes) : ""}
</section>`;
    })
    .join("\n");

  const loose = tree.loose.length
    ? `<section class="chapter">
  <header class="chapter-head">
    <span class="pdfmark" aria-hidden="true">⟦${String(divisions.length + 1).padStart(2, "0")}⟧</span>
    <span class="chapter-num">${String(divisions.length + 1).padStart(2, "0")}</span>
    <h1 class="chapter-title">${UNCATEGORIZED}</h1>
  </header>
${tree.loose.map(noteArticle).join("\n")}
</section>`
    : "";

  const chaptersHtml = `${chapters}\n${loose}`;
  const tocEntries = bookToc(chaptersHtml);
  const tocRows = tocEntries
    .map((entry, index) => {
      const page = pages && pages[index] ? String(pages[index]) : "";
      return `<li class="toc-item is-level-${entry.level}">
      <span class="toc-title">${escapeHtml(entry.title)}</span>
      <span class="toc-dots" aria-hidden="true"></span>
      <span class="toc-page">${page}</span>
    </li>`;
    })
    .join("\n");

  const toc = `<section class="frontmatter toc">
  <h2 class="front-title">목차</h2>
  <ol class="toc-list">
${tocRows}
  </ol>
</section>`;

  return buildPage({
    title: "가정의학과 기출 개념 단권화",
    css,
    body: `${cover}\n${preface}\n${toc}\n${chaptersHtml}`,
  });
}

function buildIndex(tree, base, css, changelog) {
  // 기출 문항 수 + 필터 목록(폰 뷰어와 같은 데이터).
  // 문항 본체(items.json)는 Load 를 눌러야 받는다 — 첫 화면에는 이 작은 메타만 싣는다.
  let examCount = 0;
  let examMeta = { count: 0, divs: [], years: [], topics: {} };
  // 폰 교재 홈의 진도표(checklist.js)가 읽는 데이터 — FM_TREE · FM_EXAM
  let progressTree = [];
  let progressExam = { years: [], divs: [] };
  // 소단원은 가나다순이 아니라 개념/내용설명(base md `###`) 순서로 보여준다.
  const topicOrderByDiv = new Map(base.map((entry) => [entry.division, entry.headings || []]));
  try {
    const p = path.join(ROOT, "exam", "items.json");
    if (fs.existsSync(p)) {
      const items = JSON.parse(fs.readFileSync(p, "utf8"));
      examCount = items.length;
      // items.json 에는 분류가 없다 — 대단원·소단원은 exam/classified 에서 읽는다.
      const classifiedDir = path.join(ROOT, "exam", "classified");
      const topics = {};
      const divCounts = {};
      const yearGroups = {};
      for (const item of items) {
        const file = path.join(classifiedDir, `${item.id}.json`);
        let cls = null;
        try { cls = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null; } catch { cls = null; }
        const cats = [];
        const seenCat = new Set();
        const pushCat = (c) => {
          if (!c || !c.division) return;
          const key = `${c.division}\u0000${c.topic || ""}`;
          if (seenCat.has(key)) return;
          seenCat.add(key);
          cats.push({ division: c.division, topic: c.topic || "" });
        };
        if (cls) {
          pushCat(cls);
          for (const a of cls.also || []) pushCat(a);
        }
        if (!cats.length) pushCat({ division: "기타", topic: "기타" });
        const seenDiv = new Set();
        for (const c of cats) {
          const division = c.division || "기타";
          const topic = (c.topic && c.topic !== "기타") ? c.topic : "";
          (topics[division] ||= {});
          if (topic) topics[division][topic] = (topics[division][topic] || 0) + 1;
          if (!seenDiv.has(division)) {
            seenDiv.add(division);
            divCounts[division] = (divCounts[division] || 0) + 1;
          }
        }
        const yk = `${item.year}|${item.kind}`;
        if (!yearGroups[yk]) yearGroups[yk] = { key: yk, year: item.year, kind: item.kind, count: 0 };
        yearGroups[yk].count += 1;
      }
      examMeta = {
        count: items.length,
        divs: Object.keys(topics).sort(compareDivisions),
        years: [...new Set(items.map((item) => `${item.year}|${item.kind}`))].sort((a, b) => String(b).localeCompare(String(a))),
        topics: Object.fromEntries(
          Object.entries(topics).map(([division, counts]) => {
            const order = topicOrderByDiv.get(division) || [];
            const rank = new Map(order.map((title, index) => [title, index]));
            const ranked = (title) => (rank.has(title) ? rank.get(title) : order.length);
            return [
              division,
              Object.keys(counts).sort((a, b) => {
                const diff = ranked(a) - ranked(b);
                return diff !== 0 ? diff : String(a).localeCompare(String(b), "ko");
              }),
            ];
          }),
        ),
      };

      const treePath = path.join(ROOT, "exam", "tree.json");
      let examTree = { divisions: [] };
      try { if (fs.existsSync(treePath)) examTree = JSON.parse(fs.readFileSync(treePath, "utf8")); } catch { examTree = { divisions: [] }; }
      const divisions = examTree.divisions
        .map((d) => ({ division: d.division, topics: d.topics.map((t) => t.topic) }))
        .sort((a, b) => compareDivisions(a.division, b.division));
      progressTree = divisions;
      progressExam = {
        years: Object.values(yearGroups),
        divs: divisions.map((d) => ({ division: d.division, count: divCounts[d.division] || 0 })),
      };
    }
  } catch { examCount = 0; }

  const flatNotes = [
    ...tree.chapters.flatMap((c) => c.parts.flatMap((p) => p.topics.flatMap((t) => t.notes))),
    ...tree.loose,
  ];
  // 소단원이 둘 이상이면 같은 기록이 두 번 잡힌다 — id 로 합친다
  const allNotes = [...new Map(flatNotes.map((note) => [note.id, note])).values()];
  const live = allNotes
    .filter((note) => !note.merged && !note.locked)
    .sort((a, b) => String(b.created).localeCompare(String(a.created)));

  const excerptOf = (note) =>
    escapeHtml(
      String(note.body || "")
        .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
        .replace(/[#>*_`\[\]{}]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 110),
    );

  const itemTotal = base.reduce((sum, entry) => sum + entry.headings.length, 0);
  const maxHeadings = Math.max(1, ...base.map((entry) => entry.headings.length));

  const baseRows = base
    .map((entry, index) => {
      const share = Math.round((entry.headings.length / maxHeadings) * 100);
      return `<li class="division-card">
      <a href="base/${encodeURIComponent(entry.slug)}.html">
        <span class="division-index" aria-hidden="true">${String(index + 1).padStart(2, "0")}</span>
        <span class="division-name">${escapeHtml(entry.division)}</span>
        <span class="division-count">${entry.headings.length}<span class="unit">항목</span></span>
        <span class="division-bar" aria-hidden="true"><span style="width:${share}%"></span></span>
      </a>
    </li>`;
    })
    .join("\n");

  const extraRows = live
    .map((note) => {
      const meta = [
        note.division || "미분류",
        ...(note.topics || []),
        String(note.created || "").replace("T", " ").slice(0, 16),
      ]
        .filter(Boolean)
        .join(" · ");
      return `<li class="note-row">
      <div class="note-head">
        <a class="title" href="html/${encodeURIComponent(note.id)}.html">${escapeHtml(note.title)}</a>
        <span class="links"><a href="html/${encodeURIComponent(note.id)}.html">HTML</a></span>
      </div>
      <div class="note-meta">${escapeHtml(meta)}</div>
      <p class="note-excerpt">${excerptOf(note)}</p>
    </li>`;
    })
    .join("\n");

  const days = (changelog && Array.isArray(changelog.days) ? changelog.days : []).filter((day) => day.divisions?.length || day.notes?.length);
  const lastUpdate = days.length ? days[0].date : "";
  const weekdays = ["일", "월", "화", "수", "목", "금", "토"];
  const dateLabel = (date) => {
    const [y, m, d] = String(date).split("-").map(Number);
    if (!y || !m || !d) return escapeHtml(date);
    const weekday = weekdays[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    return `${y}.${String(m).padStart(2, "0")}.${String(d).padStart(2, "0")} <span class="log-weekday">${weekday}</span>`;
  };

  const logRows = days
    .map((day, index) => {
      const nightly = (day.commits || []).some((commit) => /nightly|새벽/i.test(commit));
      const divisions = (day.divisions || [])
        .map(
          (division) => `<li class="log-change">
          <span class="log-div">${escapeHtml(division.name)}</span>
          ${division.added ? `<span class="log-delta add">+${division.added}</span>` : ""}
          ${division.removed ? `<span class="log-delta del">−${division.removed}</span>` : ""}
        </li>`,
        )
        .join("");
      const notes = (day.notes || [])
        .map(
          (note) => `<li class="log-note">${note.division ? `<span class="log-note-div">${escapeHtml(note.division)}</span>` : ""}<span class="log-note-title">${escapeHtml(note.title)}</span></li>`,
        )
        .join("");
      const commits = (day.commits || [])
        .filter((commit) => !/^nightly/i.test(commit))
        .map((commit) => `<li>${escapeHtml(commit)}</li>`)
        .join("");
      return `<li class="log-day${index >= 6 ? " is-extra" : ""}">
      <div class="log-date">${dateLabel(day.date)}</div>
      <div class="log-body">
        <div class="log-tags">
          ${nightly ? `<span class="log-tag auto">새벽 자동 병합</span>` : ""}
          ${commits ? `<span class="log-tag manual">직접 수정</span>` : ""}
        </div>
        ${divisions ? `<ul class="log-changes">${divisions}</ul>` : ""}
        ${notes ? `<ul class="log-notes">${notes}</ul>` : ""}
        ${commits ? `<ul class="log-commits">${commits}</ul>` : ""}
      </div>
    </li>`;
    })
    .join("\n");

  const recentRows = days
    .slice(0, 3)
    .map((day) => {
      const nightly = (day.commits || []).some((commit) => /nightly|새벽/i.test(commit));
      const divisions = (day.divisions || [])
        .slice(0, 6)
        .map(
          (division) => `<span class="log-change"><span class="log-div">${escapeHtml(division.name)}</span>${division.added ? `<span class="log-delta add">+${division.added}</span>` : ""}${division.removed ? `<span class="log-delta del">−${division.removed}</span>` : ""}</span>`,
        )
        .join("");
      const noteTitles = (day.notes || [])
        .slice(0, 2)
        .map((note) => `<span class="recent-note">${escapeHtml(note.title)}</span>`)
        .join("");
      return `<li class="recent-row">
        <span class="recent-date">${dateLabel(day.date)}</span>
        <span class="recent-body">${nightly ? `<span class="log-tag auto">새벽 자동 병합</span>` : `<span class="log-tag manual">직접 수정</span>`}${divisions}${noteTitles}</span>
      </li>`;
    })
    .join("\n");

  const built = new Date();
  const builtLabel = `${built.getFullYear()}년 ${built.getMonth() + 1}월 ${built.getDate()}일 ${String(built.getHours()).padStart(2, "0")}:${String(built.getMinutes()).padStart(2, "0")} 빌드`;

  const body = `<header class="masthead">
  <a class="brand" href="index.html">
    <span class="brand-mark" aria-hidden="true">FM</span>
    <span class="brand-name">가정의학과 기출 개념 단권화</span>
  </a>
  <nav class="masthead-nav" aria-label="바로가기">
    <a href="new.html">새 기록</a>
    <a href="pdf/fm_board_all.pdf?v=${ASSET_STAMP}">단원정리 PDF</a>
    <a href="pdf/exam_by_division.pdf">기출 PDF</a>
    <a href="mobile/index.html">폰 뷰어</a>
  </nav>
</header>

<section class="hero">
  <div class="hero-copy">
    <p class="eyebrow"><span class="eyebrow-dot" aria-hidden="true"></span>전문의시험 · 인트레이닝 대비</p>
    <h1>매일 새벽,<br><em>한 권으로 합쳐지는</em><br>가정의학 기출</h1>
    <p class="hero-lede">기출에서 뽑은 개념을 단원별 기본 교재에 붙이고, 아직 합치지 않은 기록은 따로 모읍니다. 새 기록은 다음 새벽에 교재로 들어갑니다.</p>
    <div class="hero-actions" id="pdf">
      <a class="btn btn-primary" href="new.html">새 기록 쓰기</a>
      <a class="btn" href="pdf/fm_board_all.pdf?v=${ASSET_STAMP}">단원정리 PDF</a>
      <a class="btn" href="pdf/exam_by_division.pdf?v=${ASSET_STAMP}">단원별 기출 PDF</a>
      <a class="btn" href="pdf/exam_by_year.pdf?v=${ASSET_STAMP}">연도별 기출 PDF</a>
    </div>
  </div>
  <aside class="hero-card" aria-label="교재 현황">
    <div class="hero-card-head">
      <span>현재 교재</span>
      <span class="pulse"><span class="pulse-dot" aria-hidden="true"></span>새벽 자동 병합</span>
    </div>
    <dl class="stats">
      <div class="stat"><dt>기본 교재</dt><dd>${base.length}<span class="stat-unit">단원</span></dd></div>
      <div class="stat"><dt>정리 항목</dt><dd>${itemTotal.toLocaleString("en-US")}</dd></div>
      <div class="stat"><dt>기출 문항</dt><dd>${examCount.toLocaleString("en-US")}</dd></div>
      <div class="stat"><dt>미병합 기록</dt><dd>${live.length}</dd></div>
    </dl>
    <p class="hero-card-foot">${lastUpdate ? `기본 교재 마지막 갱신 ${lastUpdate.replace(/-/g, ".")} · ${builtLabel}` : `${builtLabel}`}</p>
  </aside>
</section>

${
  days.length
    ? `<section class="recent-updates" aria-labelledby="recent-title">
  <div class="recent-head">
    <h2 id="recent-title">최근 업데이트</h2>
    <a href="#log" class="recent-more">업데이트 로그 전체 보기 →</a>
  </div>
  <ol class="recent-list">
${recentRows}
  </ol>
</section>`
    : ""
}

<div class="tabs" role="tablist" aria-label="보기 선택">
  <button class="tab" role="tab" id="tab-base" aria-controls="panel-base" aria-selected="true">기본 교재<span class="tab-count">${base.length}</span></button>
  <button class="tab" role="tab" id="tab-exam" aria-controls="panel-exam" aria-selected="false">기출 문제<span class="tab-count">${examCount}</span></button>
  <button class="tab" role="tab" id="tab-progress" aria-controls="panel-progress" aria-selected="false">진도표</button>
  <button class="tab" role="tab" id="tab-extra" aria-controls="panel-extra" aria-selected="false">추가 내용<span class="tab-count">${live.length}</span></button>
  <button class="tab" role="tab" id="tab-log" aria-controls="panel-log" aria-selected="false">업데이트 로그<span class="tab-count">${days.length}</span></button>
</div>

<section class="tab-panel" id="panel-exam" role="tabpanel" aria-labelledby="tab-exam" tabindex="0" hidden>
  <p class="panel-lede">전문의시험·인트레이닝 ${examCount}문항. 문제를 고르면 정답과 해설이 열리고, 그림은 원문에서 잘라 붙였습니다.</p>
  <div class="exam-toolbar">
    <div class="exam-modes" id="examModes">
      <button class="chip" id="examReset" type="button">전체 초기화</button>
      <label class="exam-randtoggle"><input type="checkbox" id="examRandOn"> 랜덤 N개</label>
    </div>
    <div class="exam-randrow" id="examRandRow" hidden>
      <input id="examRandN" type="number" min="1" value="20" inputmode="numeric" aria-label="랜덤 문항 수">
      <button class="chip" id="examRandGo">섞기</button>
    </div>
    <div class="exam-filters" id="examYearFilters"></div>
    <div class="exam-filters" id="examDivFilters"></div>
    <div class="exam-filters exam-filters-sub" id="examTopicFilters" hidden></div>
    <button class="chip chip-load" id="examLoad" type="button">문제 Load</button>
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
    <p class="exam-count" id="examCount"></p>
  </div>
  <div id="examList" class="exam-list"></div>
</section>

<section class="tab-panel" id="panel-base" role="tabpanel" aria-labelledby="tab-base" tabindex="0">
  <div class="panel-head">
    <p class="panel-lede">단원별 기본 정리. 밤사이 새 기록이 여기에 합쳐지고, 바뀐 내역은 업데이트 로그에 남습니다.</p>
    ${
      base.length > 8
        ? `<label class="filter"><span class="filter-label">단원 찾기</span><input id="divFilter" type="search" placeholder="예: 소화기, 심혈관" autocomplete="off"></label>`
        : ""
    }
  </div>
  <ul class="division-grid">
${baseRows}
  </ul>
  <p class="filter-empty" id="divFilterEmpty" hidden>해당하는 단원이 없습니다.</p>
</section>

<section class="tab-panel" id="panel-progress" role="tabpanel" aria-labelledby="tab-progress" tabindex="0" hidden>
  <p class="panel-lede">폰 교재 홈의 진도표와 같은 기록입니다. 기출 풀이 진도는 내 ID별로, 내용 정리 보강은 공용으로 깃허브에 저장됩니다.</p>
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
</section>

<section class="tab-panel" id="panel-extra" role="tabpanel" aria-labelledby="tab-extra" tabindex="0" hidden>
${
  live.length
    ? `<p class="panel-lede">아직 기본 교재에 합쳐지지 않은 기록. 새벽 작업이 끝나면 이 탭은 비고, 내용은 기본 교재로 옮겨진다.</p>
  <ul class="doc-list notes">
${extraRows}
  </ul>`
    : `<p class="empty">지금은 새로 적은 내용이 없습니다. 적은 내용은 모두 기본 교재에 합쳐졌습니다.</p>`
}
</section>

<section class="tab-panel" id="panel-log" role="tabpanel" aria-labelledby="tab-log" tabindex="0" hidden>
  <p class="panel-lede">기본 교재가 언제 어떻게 바뀌었는지 남기는 기록. git 이력에서 소급해 채웠고, 이후로는 새벽 병합이 끝날 때마다 자동으로 갱신된다. <span class="log-legend"><span class="log-delta add">+</span> 추가 줄 <span class="log-delta del">−</span> 정리한 줄</span></p>
  ${
    days.length
      ? `<ol class="timeline">
${logRows}
  </ol>
  ${days.length > 6 ? `<button class="btn btn-quiet" id="logMore" type="button">이전 기록 더 보기 (${days.length - 6}일)</button>` : ""}`
      : `<p class="empty">아직 기록이 없습니다. 새벽 병합이 끝나면 여기에 쌓입니다.</p>`
  }
</section>

<script>
(function () {
  const tabs = [...document.querySelectorAll(".tab")];
  const panels = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls")));
  const names = tabs.map((tab) => tab.getAttribute("aria-controls").replace("panel-", ""));
  function select(index, focus) {
    tabs.forEach((tab, i) => {
      const on = i === index;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      panels[i].hidden = !on;
    });
    history.replaceState(null, "", "#" + names[index]);
    if (focus) tabs[index].focus();
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(i));
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      select((i + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length, true);
    });
  });
  const start = Math.max(0, names.indexOf(location.hash.slice(1)));
  select(start);
  window.addEventListener("hashchange", () => {
    const index = names.indexOf(location.hash.slice(1));
    if (index >= 0) select(index);
  });

  const filter = document.getElementById("divFilter");
  if (filter) {
    const cards = [...document.querySelectorAll(".division-card")];
    const empty = document.getElementById("divFilterEmpty");
    filter.addEventListener("input", () => {
      const query = filter.value.trim().toLowerCase();
      let shown = 0;
      cards.forEach((card) => {
        const hit = !query || card.textContent.toLowerCase().includes(query);
        card.hidden = !hit;
        if (hit) shown += 1;
      });
      if (empty) empty.hidden = shown > 0;
    });
  }

  const more = document.getElementById("logMore");
  if (more) {
    more.addEventListener("click", () => {
      document.querySelectorAll(".log-day.is-extra").forEach((day) => day.classList.remove("is-extra"));
      more.remove();
    });
  }
})();
</script>`;

  const memoScript = fs.readFileSync(path.join(TEMPLATES, "memo-sync.js"), "utf8");
  const checklistScript = fs.readFileSync(path.join(TEMPLATES, "checklist.js"), "utf8");
  const examScript = fs.readFileSync(path.join(TEMPLATES, "exam-index.js"), "utf8");
  return buildPage({
    title: "가정의학과 기출 개념 단권화",
    body: body +
      `<script>${memoScript}</script>` +
      `<script>window.FM_TREE=${JSON.stringify(progressTree).replace(/</g, "\\u003c")};window.FM_EXAM=${JSON.stringify(progressExam).replace(/</g, "\\u003c")};</script>` +
      `<script>${checklistScript}</script>` +
      `<script>window.FM_EXAM_META=${JSON.stringify(examMeta).replace(/</g, "\\u003c")};</script><script>${examScript}</script>`,
    css,
    page: "index",
    highlight: false,
  });
}

function build() {
  const started = Date.now();
  const css = fs.readFileSync(path.join(TEMPLATES, "style.css"), "utf8");
  const taxonomy = loadTaxonomy();
  const notes = loadNotes();
  const base = loadBase();
  const changelogPath = path.join(BASE, "CHANGELOG.json");
  let changelog = null;
  try {
    if (fs.existsSync(changelogPath)) changelog = JSON.parse(fs.readFileSync(changelogPath, "utf8"));
  } catch {
    changelog = null;
  }

  // dist/mobile 은 build_mobile.mjs 가 만든다 — 여기서 지우면 사라지므로 보존한다
  const mobileBackup = path.join(ROOT, ".mobile-backup");
  if (fs.existsSync(path.join(DIST, "mobile"))) {
    fs.rmSync(mobileBackup, { recursive: true, force: true });
    fs.cpSync(path.join(DIST, "mobile"), mobileBackup, { recursive: true });
  }
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });
  if (fs.existsSync(mobileBackup)) {
    fs.cpSync(mobileBackup, path.join(DIST, "mobile"), { recursive: true });
    fs.rmSync(mobileBackup, { recursive: true, force: true });
  }
  fs.mkdirSync(HTML_DIR, { recursive: true });
  fs.mkdirSync(BASE_HTML_DIR, { recursive: true });
  if (!NO_PDF) fs.mkdirSync(PDF_DIR, { recursive: true });

  const chrome = NO_PDF ? null : findChrome();
  if (!NO_PDF && !chrome) {
    console.warn("! Chrome/Edge를 찾지 못했습니다. HTML만 생성합니다 (CHROME_PATH 지정 가능).");
  }

  copyWebAssets(path.join(BASE, "assets"), path.join(BASE_HTML_DIR, "assets"), 1200);

  for (const entry of base) {
    const webHtml = markdownToHtml({ file: entry.file, dir: BASE }, { embed: false });
    entry.html = chrome ? markdownToHtml({ file: entry.file, dir: BASE }) : webHtml;
    fs.writeFileSync(
      path.join(BASE_HTML_DIR, `${entry.slug}.html`),
      buildPage({
        title: `${entry.division} — 기본 정리`,
        css,
        page: `base/${entry.slug}`,
        nav: `<nav class="topnav"><a href="../index.html">← 목록으로</a></nav>`,
        body: `<article class="note">
<div class="meta"><span>기본 정리 · ${escapeHtml(entry.sources)}</span></div>
<h1>${escapeHtml(entry.division)}</h1>
${shiftHeadings(localizeSrc(webHtml, ""))}
</article>`,
      }),
      "utf8",
    );
  }

  for (const note of notes) {
    const webHtml = markdownToHtml(note, { embed: false });
    note.html = chrome ? markdownToHtml(note) : webHtml;
    if (note.dir !== BASE) {
      copyWebAssets(note.dir, path.join(HTML_DIR, "assets", note.id), 1400, { skipExt: [".md"] });
    }

    const meta = [note.created.replace("T", " ").slice(0, 16), [note.division, note.part].filter(Boolean).join(" · "), note.topics.join(" · ")]
      .filter(Boolean)
      .join(" · ");

    fs.writeFileSync(
      path.join(HTML_DIR, `${note.id}.html`),
      buildPage({
        title: note.title,
        css,
        page: `html/${note.id}`,
        nav: `<nav class="topnav"><a href="../index.html">← 목록으로</a></nav>`,
        body: `<article class="note">
<div class="meta"><span>${escapeHtml(meta)}</span></div>
<h1>${escapeHtml(note.title)}</h1>
${localizeSrc(webHtml, `assets/${encodeURIComponent(note.id)}/`)}
</article>`,
      }),
      "utf8",
    );
  }

  const tree = buildTree(notes, taxonomy);

  const configPath = path.join(ROOT, "app", "config.json");
  if (fs.existsSync(configPath)) {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const categoriesPath = path.join(BASE, "categories.json");
    const editorConfig = {
      ...config,
      categories: fs.existsSync(categoriesPath)
        ? JSON.parse(fs.readFileSync(categoriesPath, "utf8"))
        : {},
      divisions: base.map((entry) => entry.division),
    };
    const editor = fs
      .readFileSync(path.join(ROOT, "app", "index.html"), "utf8")
      .replace("</head>", `<script>window.FM_CONFIG = ${JSON.stringify(editorConfig)};<\/script>\n</head>`);
    fs.writeFileSync(path.join(DIST, "new.html"), editor, "utf8");
  }

  fs.writeFileSync(path.join(DIST, "index.html"), buildIndex(tree, base, css, changelog), "utf8");

  if (chrome && (notes.length || base.length)) {
    const bookPath = path.join(HTML_DIR, "_book.html");
    const pdfPath = path.join(PDF_DIR, "fm_board_all.pdf");
    const outlinePath = path.join(PDF_DIR, "_outline.json");

    const tocTitles = (html) => bookToc(html).map((entry) => entry.title);

    // 1차 인쇄 → 북마크 심기 → 목차 쪽번호 읽기 → 쪽번호 넣어 2차 인쇄(쪽 구성이 같아야 함)
    const printOnce = (pages) => {
      const html = buildBook(tree, base, css, pages);
      fs.writeFileSync(bookPath, html, "utf8");
      fs.writeFileSync(outlinePath, JSON.stringify({ items: collectOutline(html) }), "utf8");
      printPdf(chrome, bookPath, pdfPath);
      return html;
    };

    let html = printOnce(null);
    let toc = JSON.parse(addOutline(pdfPath, outlinePath, { returnToc: true }) || "[]");
    const titles = tocTitles(html);

    for (let attempt = 0; attempt < 4; attempt += 1) {
      const pages = tocPages(toc, titles);
      if (!pages.filter(Boolean).length) break;
      const previous = JSON.stringify(pages);
      html = printOnce(pages);
      toc = JSON.parse(addOutline(pdfPath, outlinePath, { returnToc: true }) || "[]");
      if (JSON.stringify(tocPages(toc, titles)) === previous) break;
    }

    decoratePdf(pdfPath, outlinePath, "가정의학과 기출 개념 단권화");
    assertKoreanFont(pdfPath);
    fs.rmSync(outlinePath, { force: true });
    fs.rmSync(bookPath);
  }

  const uncategorized = notes.filter((n) => !n.division).length;
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(
    `완료: 기본 ${base.length}단원 · 기록 ${notes.length}개 · ${tree.chapters.length}개 대단원` +
      (uncategorized ? ` (미분류 ${uncategorized})` : "") +
      ` · ${seconds}s → dist/`,
  );
  return { notes, tree, base };
}

function main() {
  try {
    build();
  } catch (error) {
    console.error(`\n${error.message}\n`);
    if (!WATCH) process.exit(1);
  }

  if (!WATCH) return;

  let timer = null;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      console.log(`\n[${new Date().toLocaleTimeString("ko-KR")}] 변경 감지 → 다시 빌드`);
      try {
        build();
      } catch (error) {
        console.error(`\n${error.message}\n`);
      }
    }, 600);
  };

  for (const dir of [NOTES, TEMPLATES]) {
    if (fs.existsSync(dir)) fs.watch(dir, { recursive: true }, schedule);
  }
  console.log("감시 중… notes/ 또는 templates/ 수정 시 자동 빌드 (Ctrl+C 종료)");
}

main();
