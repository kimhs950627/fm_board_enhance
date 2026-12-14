#!/usr/bin/env node
/**
 * clean_meta.mjs — "확인할 수 없다/확정할 수 없다" 같은 변명 문장이 남은 해설을 정리한다.
 *
 * 대상: 해설에 변명 패턴이 있는 문항. 기록된 정답(번호 또는 텍스트)이 있으면 그것을 전제로,
 *       없으면 문항만으로 개념 해설을 다시 쓴다. 근거 부족 언급은 금지한다.
 */

import fs from "node:fs";
import path from "node:path";
import { complete } from "./llm.mjs";
import { optionsOf } from "./answer_lookup.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const WEAK = /확정할 수 없|확인(?:할 수 없|되지 않)|근거 문서(?:만으로는|에는|가 없)|추가 해설은|제공된 근거 문서|문서 범위/;
const LIMIT = Number(process.argv[process.argv.indexOf("--limit") + 1]) || 0;

const t = (v) => String(v == null ? "" : v).trim();

function items() {
  const out = [];
  for (const slug of fs.readdirSync(ITEMS_DIR)) {
    const dir = path.join(ITEMS_DIR, slug);
    if (!fs.statSync(dir).isDirectory()) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(dir, name);
      out.push({ file, data: JSON.parse(fs.readFileSync(file, "utf8")) });
    }
  }
  return out;
}

async function main() {
  const rows = items().filter((e) => WEAK.test(t(e.data.explanation)) && t(e.data.stem || e.data.stem_clean));
  const target = LIMIT ? rows.slice(0, LIMIT) : rows;
  console.log(`대상 ${rows.length}`);
  let done = 0;
  for (const row of target) {
    const it = row.data;
    const opts = optionsOf(it);
    const answer = t(it.answer);
    const prompt = [
      "한국어 의학 해설을 다시 쓴다. 아래 금지 문장은 절대 쓰지 않는다:",
      "'확인할 수 없다', '확정할 수 없다', '근거 문서에 없다', '문서 범위', '정답란을 비운다'.",
      "문항의 개념·감별·치료를 3~5문장(200~450자)으로 설명한다.",
      answer ? `기록된 정답은 "${answer}" 이다. 첫 문장에서 이것이 정답임을 밝힌다.` : "정답 번호가 없으면 개념만 설명한다.",
      "",
      `문제: ${t(it.stem_clean || it.stem)}`,
      ...opts.map((o, i) => `${i + 1}) ${o}`),
      "",
      "출력은 해설 본문만(머리말·JSON 없이).",
    ].join("\n");
    try {
      const text = t(await complete(prompt, { maxTokens: 1200 }));
      if (text.length < 80 || WEAK.test(text)) { console.log(`? ${it.id}`); continue; }
      const fresh = JSON.parse(fs.readFileSync(row.file, "utf8"));
      fresh.explanation = text + "\n\n※ 이 해설은 deepseek-v4.1-flash 가 문항 내용을 바탕으로 정리했습니다.";
      fresh.explanation_source = "clean-meta";
      fs.writeFileSync(row.file, JSON.stringify(fresh, null, 1) + "\n", "utf8");
      done += 1;
      console.log(`✓ ${it.id}`);
    } catch (error) {
      console.log(`✗ ${it.id} — ${error.message.slice(0, 80)}`);
    }
  }
  console.log(`끝 — ${done}건`);
}

main();
