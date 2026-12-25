#!/usr/bin/env python3
"""exam_verify.py — 원문 페이지와 문항 JSON 을 대조해 오류율을 측정한다.

  python3 scripts/exam_verify.py --sample 120
  python3 scripts/exam_verify.py --only 2024-exam-kmc --sample 30

방법:
 1) 표본 문항을 고른다(층화: 소스별 균등).
 2) 문항의 src_page 원문(OCR 또는 텍스트층)을 다시 읽어 LLM 에게
    "이 문항이 원문에 있는가? 발문·보기·정답이 일치하는가?" 를 묻는다.
 3) 불일치 유형을 집계한다: 없음(환각), 발문 변형, 보기 누락, 정답 오류, 해설 오류.

출력: exam/reports/verify.json, 콘솔 요약
"""
import argparse
import json
import os
import pathlib
import random
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

import pymupdf

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCES = ROOT / "exam" / "sources.json"
ITEMS = ROOT / "exam" / "items"
OCR = ROOT / "ocr"
END = os.environ.get("CM_API_URL", "https://api.commandcode.ai/provider/v1/chat/completions")
MODEL = os.environ.get("FM_MODEL", "deepseek/deepseek-v4.1-flash")
EFFORT = os.environ.get("FM_EFFORT", "high")
KEY = os.environ.get("COMMANDCODE_API_KEY", "")

SYSTEM = """너는 한국 의학 시험문제 데이터 검수자다.
[원문] 페이지 텍스트와 [문항] JSON 을 받아 대조한다.

판정 규칙:
- exists: 원문에 이 문항이 실제로 있는가 (true/false)
- stem_ok: 발문이 원문과 사실상 같은가 (표현 다듬기는 허용, 임상 내용 변경은 불일치)
- options_ok: 보기가 원문과 같은가 (개수·내용). 원문에 보기가 안 보이면 null
- answer_ok: 정답이 원문 표기와 같은가. 원문에 없으면 null
- target_ok: 보기 2개를 고르라는 등 복수 정답 요구가 있으면 "multi"

출력은 JSON 하나:
{"exists":true,"stem_ok":true,"options_ok":true,"answer_ok":true,"note":"짧은 근거"}"""


def call(prompt, retries=3):
    body = {"model": MODEL,
            "messages": [{"role": "system", "content": SYSTEM},
                         {"role": "user", "content": prompt}],
            "max_tokens": 800, "temperature": 0, "reasoning_effort": EFFORT}
    data = json.dumps(body).encode()
    last = ""
    for a in range(retries):
        req = urllib.request.Request(END, data=data,
            headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json",
                     "User-Agent": "curl/8.5.0"})
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                return json.loads(r.read())["choices"][0]["message"].get("content") or ""
        except Exception as e:  # noqa: BLE001
            last = f"{type(e).__name__}: {e}"
        time.sleep(2 * (a + 1))
    raise RuntimeError(last)


def page_text(cfg, slug, page):
    p = OCR / slug / f"p{page:04d}.md"
    if p.exists():
        return p.read_text(encoding="utf-8")
    src = next(s for s in cfg["sources"] if s["slug"] == slug)
    doc = pymupdf.open(pathlib.Path(cfg["dir"]) / src["file"])
    try:
        return doc[page - 1].get_text()
    finally:
        doc.close()


def verify_one(cfg, it):
    page = it.get("src_page")
    if not page:
        return {"id": it["id"], "skip": "no_page"}
    src = page_text(cfg, it["slug"], int(page))
    if len(src.strip()) < 80:
        return {"id": it["id"], "skip": "empty_page"}
    body = {
        "stem": it.get("stem"),
        "options": it.get("options"),
        "answer": it.get("answer"),
    }
    prompt = ("[원문]\n" + src[:4000] +
              "\n\n[문항]\n" + json.dumps(body, ensure_ascii=False, indent=1))
    raw = call(prompt).strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z]*\n?", "", raw)
        raw = re.sub(r"\n?```$", "", raw).strip()
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", raw, re.S)
        data = json.loads(m.group(0)) if m else {}
    return {"id": it["id"], "slug": it["slug"], **data}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sample", type=int, default=120)
    ap.add_argument("--only", nargs="*", default=[])
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--seed", type=int, default=42)
    args = ap.parse_args()
    if not KEY:
        sys.exit("COMMANDCODE_API_KEY 가 없다")

    cfg = json.loads(SOURCES.read_text(encoding="utf-8"))
    random.seed(args.seed)
    buckets = {}
    for p in sorted(ITEMS.glob("*/*.json")):
        it = json.loads(p.read_text(encoding="utf-8"))
        if args.only and it["slug"] not in args.only:
            continue
        buckets.setdefault(it["slug"], []).append(it)

    sample = []
    per = max(1, args.sample // max(len(buckets), 1))
    for slug, arr in buckets.items():
        random.shuffle(arr)
        sample.extend(arr[:per])
    random.shuffle(sample)
    sample = sample[:args.sample]
    print(f"표본 {len(sample)}문항 / {len(buckets)}소스 · workers={args.workers}", flush=True)

    results = []
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(verify_one, cfg, it): it for it in sample}
        for i, fut in enumerate(as_completed(futs), 1):
            try:
                results.append(fut.result())
            except Exception as e:  # noqa: BLE001
                results.append({"id": futs[fut]["id"], "error": str(e)})
            if i % 20 == 0:
                print(f"  {i}/{len(sample)}", flush=True)

    ok = [r for r in results if not r.get("skip") and not r.get("error")]
    stats = {
        "sample": len(sample),
        "checked": len(ok),
        "skipped": sum(1 for r in results if r.get("skip")),
        "errors": sum(1 for r in results if r.get("error")),
        "exists_false": sum(1 for r in ok if r.get("exists") is False),
        "stem_bad": sum(1 for r in ok if r.get("stem_ok") is False),
        "options_bad": sum(1 for r in ok if r.get("options_ok") is False),
        "answer_bad": sum(1 for r in ok if r.get("answer_ok") is False),
        "multi_target": sum(1 for r in ok if r.get("target_ok") == "multi"),
    }
    (ROOT / "exam" / "reports").mkdir(parents=True, exist_ok=True)
    (ROOT / "exam" / "reports" / "verify.json").write_text(
        json.dumps({"stats": stats, "results": results}, ensure_ascii=False, indent=1),
        encoding="utf-8")
    print(json.dumps(stats, ensure_ascii=False, indent=1))


if __name__ == "__main__":
    main()
