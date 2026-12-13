#!/usr/bin/env node
/**
 * gemini.mjs — Gemini HTTP API 로 텍스트를 받아 온다 (pplx·oe 가 모두 막힐 때 폴백).
 *
 *   echo "질문" | node scripts/gemini.mjs
 *   node scripts/gemini.mjs --prompt "질문" [--model gemini-2.5-flash] [--max 2000]
 *
 * 키: GEMINI_API_KEY 또는 ~/.config/kimaki/secrets/gemini.env
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const KEY_FILE = path.join(os.homedir(), ".config", "kimaki", "secrets", "gemini.env");
const KEY = process.env.GEMINI_API_KEY || (fs.existsSync(KEY_FILE) ? fs.readFileSync(KEY_FILE, "utf8").trim() : "");
const MODEL = "gemini-2.5-flash";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? fallback : process.argv[i + 1];
}

export async function completeGemini(prompt, { model = MODEL, maxTokens = 4000, temperature = 0 } = {}) {
  if (!KEY) throw new Error("GEMINI_API_KEY 가 없다");
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(KEY)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature, maxOutputTokens: maxTokens },
      }),
      signal: AbortSignal.timeout(180000),
    },
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`gemini ${response.status}: ${text.slice(0, 200)}`);
  const data = JSON.parse(text);
  const parts = data?.candidates?.[0]?.content?.parts || [];
  const content = parts.map((p) => p.text || "").join("");
  if (!content.trim()) throw new Error("gemini 응답 비어 있음");
  return content.trim();
}

async function main() {
  const inline = arg("prompt", "");
  let prompt = inline;
  if (!prompt && !process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    prompt = Buffer.concat(chunks).toString("utf8");
  }
  if (!prompt.trim()) {
    console.error("usage: gemini.mjs --prompt \"질문\"");
    process.exit(2);
  }
  const text = await completeGemini(prompt, {
    model: arg("model", MODEL),
    maxTokens: Number(arg("max", "4000")) || 4000,
  });
  console.log(text);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
