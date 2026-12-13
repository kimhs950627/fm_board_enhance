#!/usr/bin/env node
/**
 * guideline_kr.mjs — 소단원별로 국내·아시아 진료지침 본문을 모아 둔다.
 *
 * OpenEvidence(oe)는 미국 임상의 자료라 한국 지침 차이를 놓친다. 이 스크립트는
 * 검색 → 본문 조회(HTML) → 안 되면 PDF 다운로드 후 텍스트 추출 순서로 근거를 모은다.
 *
 *   node scripts/guideline_kr.mjs --topic "폐결핵"     # 한 주제 시험
 *   node scripts/guideline_kr.mjs                       # 대상 전체
 *
 * 산출: exam/evidence/<slug>.kr.md   (출처 URL + 본문 발췌)
 * PDF 원본: exam/evidence/pdf/<slug>.pdf
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { complete } from "./llm.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const EVIDENCE = path.join(ROOT, "exam", "evidence");
const PDF_DIR = path.join(EVIDENCE, "pdf");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const ONLY = flag("topic", "");
const LIMIT = Number(flag("limit", "0")) || 0;

const GOOD_DOMAIN = [
  "kdca.go.kr", "health.kdca.go.kr", "nih.go.kr", "hira.or.kr", "mohw.go.kr",
  "or.kr", "ac.kr", "hospital", "snuh.org", "amc.seoul.kr", "who.int",
  "msdmanuals.com", "kopat.or.kr", "kams.or.kr", "kafm.or.kr",
];
const BAD_DOMAIN = [
  "blog.naver", "tistory", "velog", "brunch", "healthcast", "healthandmedi",
  "hyunmyoung", "youtube", "facebook", "instagram", "cafe.naver", "kin.naver",
  "namu.wiki", "google", "bing", "duckduckgo",
];

const slugify = (text) => text.replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 80);
const clean = (text) => text.replace(/\s+/g, " ").trim();

function domainOf(url) {
  try { return new URL(url).hostname; } catch { return ""; }
}

function acceptable(url) {
  const host = domainOf(url);
  if (!host) return false;
  if (BAD_DOMAIN.some((bad) => host.includes(bad))) return false;
  return true;
}

function scoreUrl(url) {
  const host = domainOf(url);
  let score = 0;
  if (/health\.kdca\.go\.kr/.test(host)) score += 5;
  if (/kdca\.go\.kr|nih\.go\.kr/.test(host)) score += 4;
  if (/hira\.or\.kr|mohw\.go\.kr/.test(host)) score += 3;
  if (/or\.kr$/.test(host)) score += 3; // 학회
  if (/\.ac\.kr$|snuh|amc\.seoul/.test(host)) score += 2;
  if (/\.pdf($|\?)/i.test(url)) score += 2;
  return score;
}

function searchLinks(query) {
  const result = spawnSync("search-links", [query], { encoding: "utf8", timeout: 120000 });
  const out = `${result.stdout || ""}\n${result.stderr || ""}`;
  const urls = [...out.matchAll(/https?:\/\/[^\s)>\]]+/g)].map((m) => m[0].replace(/[.,]$/, ""));
  return [...new Set(urls)].filter(acceptable);
}

async function fetchText(url) {
  const response = await fetch(url, {
    redirect: "follow",
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
      "Accept-Language": "ko-KR,ko;q=0.9",
    },
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const type = response.headers.get("content-type") || "";
  const buffer = Buffer.from(await response.arrayBuffer());
  const isPdf = /pdf/i.test(type) || /\.pdf($|\?)/i.test(url) || buffer.subarray(0, 4).toString() === "%PDF";
  if (isPdf) {
    fs.mkdirSync(PDF_DIR, { recursive: true });
    const file = path.join(PDF_DIR, `${slugify(domainOf(url) + "-" + path.basename(url))}.pdf`);
    fs.writeFileSync(file, buffer);
    const extracted = spawnSync("python3", [
      "-c",
      "import sys,pymupdf;d=pymupdf.open(sys.argv[1]);print('\\n'.join(p.get_text() for p in d))",
      file,
    ], { encoding: "utf8", timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
    if (extracted.status !== 0) throw new Error(`PDF 추출 실패: ${(extracted.stderr || "").slice(-120)}`);
    return { text: clean(extracted.stdout || ""), kind: "pdf", file };
  }
  // 본문만 뽑는다 — 메뉴·푸터가 섞이면 LLM 이 그 잡음을 근거로 읽는다
  const extracted = spawnSync("python3", [path.join(ROOT, "scripts", "readable_text.py")], {
    input: buffer,
    encoding: "utf8",
    timeout: 60000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const text = extracted.status === 0 ? extracted.stdout || "" : "";
  return { text: clean(text || buffer.toString("utf8").replace(/<[^>]+>/g, " ")), kind: "html" };
}

export async function collect(div, topic) {
  const slug = slugify(div ? `${div}-${topic}` : topic);
  const file = path.join(EVIDENCE, `${slug}.kr.md`);
  if (fs.existsSync(file)) {
    const cached = fs.readFileSync(file, "utf8");
    if (cached.length > 400) return { file, cached: true, text: cached };
  }

  const queries = [
    `${topic} 진료지침`,
    `${topic} 진료지침 pdf`,
    `${topic} 가이드라인 대한`,
  ];
  const candidates = [];
  for (const query of queries) {
    for (const url of searchLinks(query)) candidates.push(url);
    if (candidates.length >= 12) break;
  }
  const ranked = [...new Set(candidates)]
    .map((url) => ({ url, score: scoreUrl(url) }))
    .sort((a, b) => b.score - a.score);

  const parts = [];
  for (const { url } of ranked) {
    if (parts.length >= 2) break;
    try {
      const { text, kind, file: saved } = await fetchText(url);
      if (text.length < 600) continue;
      parts.push(
        `### 출처: ${url} (${kind}${saved ? ", 원본 저장" : ""})\n\n${text.slice(0, 6000)}`,
      );
    } catch { /* 다음 후보 */ }
  }

  if (!parts.length) throw new Error("국내 지침 본문을 얻지 못함");
  // 페이지에는 메뉴·푸터가 섞여 있다 — 주제와 무관한 잡음을 걷어내고 본문만 남긴다
  const raw = parts.join("\n\n---\n\n");
  let summary = "";
  try {
    summary = await complete(
      [
        `아래는 "${topic}" 관련 국내·아시아 진료지침 웹페이지에서 뽑은 텍스트다. 메뉴·광고가 섞여 있다.`,
        "규칙: 이 글에서 주제와 관련된 임상 내용만 골라 1500자 이내로 정리한다.",
        "정의·진단기준·치료(약물·용량)·예방접종·국가검진·한국 고유 기준을 우선한다.",
        "원문에 없는 내용은 쓰지 않는다. 출처 URL 은 그대로 남긴다.",
        "출력은 정리된 본문만(머리말·설명 금지).",
        "",
        raw.slice(0, 20000),
      ].join("\n"),
      { maxTokens: 3000 },
    );
  } catch { /* 요약 실패하면 원문 발췌를 그대로 쓴다 */ }
  const body = `# ${div ? div + " · " : ""}${topic} — 국내·아시아 지침 발췌\n\n${(summary || raw).trim()}\n\n---\n\n원문 출처: ${ranked.slice(0, 2).map((r) => r.url).join(" , ")}\n`;
  fs.mkdirSync(EVIDENCE, { recursive: true });
  fs.writeFileSync(file, body, "utf8");
  return { file, cached: false, text: body };
}

async function main() {
  const built = path.join(EVIDENCE, "topics.json");
  if (!fs.existsSync(built)) {
    console.error("exam/evidence/topics.json 이 없다 — answer_ground.mjs --dry 로 주제 목록을 먼저 만든다");
    process.exit(2);
  }
  const topics = JSON.parse(fs.readFileSync(built, "utf8"))
    .filter((row) => !ONLY || row.topic.includes(ONLY) || row.div.includes(ONLY));
  const target = LIMIT ? topics.slice(0, LIMIT) : topics;
  console.log(`주제 ${target.length}`);
  let ok = 0;
  let fail = 0;
  for (const row of target) {
    try {
      const result = await collect(row.div, row.topic);
      ok += 1;
      console.log(`✓ ${row.div || "-"} · ${row.topic} — ${result.cached ? "캐시" : "새로 받음"} ${result.text.length}자`);
    } catch (error) {
      fail += 1;
      console.log(`✗ ${row.div || "-"} · ${row.topic} — ${error.message}`);
    }
  }
  console.log(`끝 — 성공 ${ok} · 실패 ${fail}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exit(1);
  });
}
