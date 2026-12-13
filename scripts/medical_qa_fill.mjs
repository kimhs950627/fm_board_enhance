#!/usr/bin/env node
/**
 * medical_qa_fill.mjs — 그림이 있는 기출문항의 정답·해설을 medical-qa 스레드에서 받는다.
 *
 * 그 프로젝트의 규칙(OE 필수, 한국 지침, 근거 표기)을 그대로 쓰되, 회신은 JSON 한 덩어리로
 * 받아 파일에 저장한다. oe 웹훅 알림을 끄기 위해 프롬프트에 `oe --plain` 을 명시한다.
 *
 *   node scripts/medical_qa_fill.mjs --dry
 *   node scripts/medical_qa_fill.mjs --batch 5 --limit 5
 *   node scripts/medical_qa_fill.mjs
 *
 * 상태: logs/medical-qa-thread.json (스레드 id), logs/medical-qa.log
 */

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = path.resolve(import.meta.dirname, "..");
const ITEMS_DIR = path.join(ROOT, "exam", "items");
const CHANNEL = "1577947327648501780";
const STATE = path.join(ROOT, "logs", "medical-qa-thread.json");
const LOG = path.join(ROOT, "logs", "medical-qa.log");

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};
const DRY = args.includes("--dry");
const LIMIT = Number(flag("limit", "0")) || 0;
const BATCH = Number(flag("batch", "5")) || 5;

const t = (v) => String(v == null ? "" : v).trim();
const log = (line) => {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try {
    fs.mkdirSync(path.dirname(LOG), { recursive: true });
    fs.appendFileSync(LOG, text + "\n");
  } catch { /* 무시 */ }
};

function allItems() {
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

function imagesOf(it) {
  return (it.images || []).filter((p) => fs.existsSync(path.join(ROOT, p)));
}

function eligible(it) {
  const images = imagesOf(it);
  if (!images.length) return false;
  const needsAnswer = !t(it.answer);
  const needsExplanation = t(it.explanation).length < 80;
  return needsAnswer || needsExplanation;
}

function threadId() {
  try {
    return JSON.parse(fs.readFileSync(STATE, "utf8")).thread || "";
  } catch {
    return "";
  }
}

function saveThread(id) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify({ thread: id }, null, 1) + "\n", "utf8");
}

function newestThread() {
  const result = spawnSync("kimaki", ["thread", "list", "--channel", CHANNEL, "--json"], { encoding: "utf8", timeout: 120000 });
  try {
    const list = JSON.parse(result.stdout);
    return list.map((x) => x.id).sort().reverse()[0] || "";
  } catch {
    return "";
  }
}

function promptFor(rows) {
  const blocks = rows.map(({ data, index }) => {
    const options = (data.options_clean || data.options || []).map(t).filter(Boolean);
    return [
      `### [id=${data.id}] (그림 ${index + 1})`,
      `문제: ${t(data.stem_clean || data.stem)}`,
      ...options.map((o, i) => `${i + 1}) ${o}`),
    ].join("\n");
  });

  return [
    "기출문항 일괄 풀이 요청. 첨부 그림은 위 문항 순서와 같다.",
    "각 문항마다 정답 번호와 해설을 만든다. 이 프로젝트 규칙(OE 필수, 국내 지침 우선)을 그대로 따르되,",
    "oe 호출에는 반드시 --plain 을 붙여 웹훅 알림을 끈다.",
    'OE 가 쿨다운·차단이면 pplx 로 대체한다: pplx "질문" gpt6_2_sol_thinking copilot',
    "",
    "출력은 아래 형식의 JSON 만(코드펜스 허용):",
    '{"items":[{"id":"문항id","answer":"1~5 중 번호(복수면 2,4)","explanation":"한국어 3~5문장, 200~500자"}]}',
    "보기가 3개 미만이면 answer 는 null. 확실하지 않으면 지어내지 말고 null.",
    "",
    ...blocks,
  ].join("\n");
}

function parseItems(text) {
  const results = [];
  const clean = text.replace(/```json/g, "```");
  // 코드펜스 안 JSON 우선
  const fences = [...clean.matchAll(/```([\s\S]*?)```/g)].map((m) => m[1]);
  const candidates = fences.length ? fences : [clean];
  for (const block of candidates) {
    const start = block.indexOf('"items"') === -1 ? block.indexOf("{") : block.indexOf("{");
    if (start === -1) continue;
    const end = block.lastIndexOf("}");
    if (end <= start) continue;
    try {
      const data = JSON.parse(block.slice(start, end + 1));
      if (Array.isArray(data.items)) results.push(...data.items);
    } catch { /* 다음 후보 */ }
  }
  if (results.length) return results;
  // 배열만 온 경우
  for (const block of candidates) {
    const start = block.indexOf("[");
    const end = block.lastIndexOf("]");
    if (start === -1 || end <= start) continue;
    try {
      const data = JSON.parse(block.slice(start, end + 1));
      if (Array.isArray(data)) results.push(...data);
    } catch { /* 무시 */ }
  }
  return results;
}

function send(prompt, files, thread) {
  const argv = thread
    ? ["send", "--thread", thread, "--prompt", prompt, "--agent", "build", "--wait"]
    : ["send", "--channel", CHANNEL, "--prompt", prompt, "--agent", "build", "--user", "1228312672215498855", "--wait"];
  for (const file of files) argv.push("--file", file);
  const result = spawnSync("kimaki", argv, { encoding: "utf8", timeout: 1500000, maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`kimaki send 실패: ${(result.stderr || result.stdout || "").slice(-200)}`);
  return result.stdout || "";
}

async function main() {
  const rows = allItems()
    .filter((entry) => eligible(entry.data))
    .map((entry) => ({ ...entry, images: imagesOf(entry.data) }))
    .map((entry) => ({ ...entry, missingAnswer: !t(entry.data.answer), missingExplanation: t(entry.data.explanation).length < 80 }));

  log(`대상 ${rows.length}문항 (그림 있음·정답/해설 부족) · 배치 ${BATCH}`);
  if (DRY) return;

  const target = LIMIT ? rows.slice(0, LIMIT) : rows;
  let done = 0;
  let failed = 0;
  let emptyStreak = 0;
  let batchesOnThread = 0;

  for (let i = 0; i < target.length; i += BATCH) {
    const batch = target.slice(i, i + BATCH);
    const files = batch.flatMap((row) => row.images).slice(0, 10);
    const prompt = promptFor(batch.map((row, index) => ({ data: row.data, index })));
    let thread = threadId();
    try {
      const out = send(prompt, files, thread);
      if (!thread) {
        const found = newestThread();
        if (found) {
          thread = found;
          saveThread(thread);
          log(`스레드 생성: ${thread}`);
        }
      }
      const answers = parseItems(out);
      const byId = new Map(answers.map((a) => [t(a.id), a]));
      let written = 0;
      for (const row of batch) {
        const hit = byId.get(row.data.id);
        if (!hit) continue;
        const optionCount = (row.data.options_clean || row.data.options || []).length;
        const answer = t(hit.answer).replace(/[^0-9,]/g, "");
        const explanation = t(hit.explanation);
        const data = JSON.parse(fs.readFileSync(row.file, "utf8"));
        if (row.missingAnswer && answer && Number(answer.split(",")[0]) <= optionCount) {
          data.answer = answer;
          data.answer_source = "medical-qa";
        }
        if (row.missingExplanation && explanation.length >= 80) {
          data.explanation = explanation + "\n\n※ 이 해설은 medical-qa 스레드(deepseek-v4.1-flash)가 OpenEvidence·국내 지침을 참고해 정리했습니다.";
          data.explanation_source = "medical-qa";
        }
        fs.writeFileSync(row.file, JSON.stringify(data, null, 1) + "\n", "utf8");
        written += 1;
      }
      done += written;
      batchesOnThread += 1;
      emptyStreak = written ? 0 : emptyStreak + 1;
      log(`배치 ${Math.floor(i / BATCH) + 1} — ${written}/${batch.length} 저장 (누적 ${done}/${target.length})`);

      // 세션이 커지면 제공자가 요청을 거부한다(400) → 새 스레드로 갈아탄다
      if (emptyStreak >= 2 || batchesOnThread >= 10) {
        log(`스레드 교체 (빈 배치 ${emptyStreak} · 이 스레드 ${batchesOnThread}배치)`);
        saveThread("");
        emptyStreak = 0;
        batchesOnThread = 0;
      }
    } catch (error) {
      failed += batch.length;
      log(`배치 ${Math.floor(i / BATCH) + 1} 실패 — ${error.message.slice(0, 200)}`);
    }
  }
  log(`끝 — 저장 ${done} · 실패 ${failed}`);
}

main().catch((error) => {
  log(`치명적 오류: ${error.stack || error.message}`);
  process.exit(1);
});
