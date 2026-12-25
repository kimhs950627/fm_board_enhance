#!/usr/bin/env python3
"""exam_parse.py — 원천 PDF 텍스트(또는 OCR 결과)를 3~4페이지 배치로 LLM 에 넘겨
문항 단위 JSON 으로 분해한다.

  python3 scripts/exam_parse.py --only 2020-exam
  python3 scripts/exam_parse.py --all --workers 2

출력: exam/raw/<slug>/batch####.json
      { "items": [ {src_page, qnum, stem, options[], answer, answer_source,
                    explanation, explanation_source, images_hint[], flags[]} ] }
"""
import argparse
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

import pymupdf

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCES = ROOT / "exam" / "sources.json"
TREE = ROOT / "exam" / "tree.json"
RAW = ROOT / "exam" / "raw"
OCR_DIR = ROOT / "ocr"
ENDPOINT = os.environ.get("CM_API_URL", "https://api.commandcode.ai/provider/v1/chat/completions")
MODEL = os.environ.get("FM_MODEL", "deepseek/deepseek-v4.1-flash")
EFFORT = os.environ.get("FM_EFFORT", "high")
KEY = os.environ.get("COMMANDCODE_API_KEY", "")
BATCH_PAGES = int(os.environ.get("FM_BATCH_PAGES", "3"))
OVERLAP = 1

SYSTEM = """너는 한국 가정의학과 전문의 시험 문제집을 구조화하는 편집자다.
주어진 페이지 텍스트에서 문항 단위로 잘라 JSON 으로만 답한다.

절대 규칙:
- 본문에 없는 내용을 창작하지 않는다. 없으면 null 이나 빈 배열.
- 숫자·용량·약물명·검사명·단위는 원문 표기를 그대로 보존한다.
- 문제(stem, options)와 정답·해설은 반드시 분리한다. 해설은 원문에 있는 것만 넣는다.
- 해설이 없으면 explanation=null, explanation_source="없음".
- 보기가 4개 또는 5개가 아니어도 원문 그대로 넣는다(억지로 맞추지 않는다).
- 페이지 경계에서 잘린 문항은 잘린 그대로 두고 flags 에 "split" 을 넣는다.
- OCR 잔여 오류(붙어버린 띄어쓰기, 깨진 기호)는 문맥으로 복원해도 되지만 숫자·약물명은 원문 유지.
- 보기 앞에 붙은 번호("2. 감상선…")는 options 배열에 넣지 말고 텍스트만 남긴다.
- 한 문항에 그림 설명([그림: …]) 이 있으면 images_hint 에 그 설명을 넣는다.
- qnum: 원문에 "2교시 33번", "33번", "Q33", "33." 처럼 번호가 보이면 그 번호를 쓴다.
  번호가 없으면 null. **절대 임의로 번호를 매기지 않는다**(연속번호를 지어내면 병합이 깨진다).
- stem 이 비었거나 "→", "1)" 같은 잔여만 있는 항목은 items 에 넣지 않는다.
- 해설·답·오답선지 해설로 시작하는 블록은 문항이 아니라 그 앞 문항의 explanation 이다.
- "복원하지 못했습니다" 같은 안내 문구를 지어내지 않는다. 모르면 그 필드를 null 로 둔다.

출력 형식(설명 없이 JSON 하나):
{"items":[{"src_page":1,"qnum":"14","stem":"...","options":["...","..."],
"answer":"2","answer_source":"가답안","explanation":"...","explanation_source":"KMC",
"images_hint":[],"flags":[]}]}"""


def load_sources():
    cfg = json.loads(SOURCES.read_text(encoding="utf-8"))
    return cfg["dir"], cfg["sources"]


def page_text(pdf_path, idx):
    doc = pymupdf.open(pdf_path)
    try:
        return doc[idx].get_text()
    finally:
        doc.close()


def ocr_text(slug, idx):
    p = OCR_DIR / slug / f"p{idx + 1:04d}.md"
    if p.exists():
        return p.read_text(encoding="utf-8")
    return ""


def collect_pages(dirpath, src):
    """(page_index, text) 목록. 텍스트층이 비면 OCR 결과로 대체."""
    pdf_path = pathlib.Path(dirpath) / src["file"]
    pages = []
    doc = pymupdf.open(pdf_path)
    n = len(doc)
    doc.close()
    for i in range(n):
        ot = ocr_text(src["slug"], i)
        if ot.strip():
            t = f"[[OCR p{i+1}]]\n{ot}"
        else:
            t = page_text(pdf_path, i) if src.get("text_ok") else ""
        pages.append((i, t))
    return pages


def call_llm(prompt, retries=3):
    body = {
        "model": MODEL,
        "messages": [
            {"role": "system", "content": SYSTEM},
            {"role": "user", "content": prompt},
        ],
        "max_tokens": 16000,
        "temperature": 0,
        "reasoning_effort": EFFORT,
    }
    data = json.dumps(body).encode()
    last = None
    for attempt in range(retries):
        req = urllib.request.Request(
            ENDPOINT, data=data,
            headers={"Authorization": "Bearer " + KEY,
                     "Content-Type": "application/json",
                     "User-Agent": "curl/8.5.0"},
        )
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                j = json.loads(r.read())
            return j["choices"][0]["message"].get("content") or ""
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code} {e.read()[:300]!r}"
        except Exception as e:  # noqa: BLE001
            last = f"{type(e).__name__}: {e}"
        time.sleep(3 * (attempt + 1))
    raise RuntimeError(last)


def strip_fence(s):
    s = s.strip()
    if s.startswith("```"):
        s = re.sub(r"^```[a-zA-Z]*\n?", "", s)
        s = re.sub(r"\n?```$", "", s)
    return s.strip()


def parse_batch(dirpath, src, start, end, depth=0):
    pages = collect_pages(dirpath, src)
    chunk = pages[start:end]
    body = "\n\n".join(f"<<<PAGE {i+1}>>>\n{t}" for i, t in chunk if t.strip())
    if not body.strip():
        return {"items": []}
    prompt = (f"파일: {src['year']} {src['kind']} ({src['part']})\n"
              f"페이지 범위: {start+1}~{end}\n\n{body}")
    raw = call_llm(prompt)
    try:
        data = json.loads(strip_fence(raw))
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", strip_fence(raw), re.S)
        if not m:
            data = None
        else:
            try:
                data = json.loads(m.group(0))
            except json.JSONDecodeError:
                data = None
    if data is None:
        # 출력이 잘렸거나 깨졌다 → 페이지를 반으로 쪼개 재시도
        if depth < 2 and end - start > 1:
            mid = (start + end) // 2
            a = parse_batch(dirpath, src, start, mid, depth + 1)
            b = parse_batch(dirpath, src, mid, end, depth + 1)
            return {"items": a["items"] + b["items"], "range": [start, end], "split": True}
        raise ValueError(f"JSON 파싱 실패 ({start+1}-{end})")
    items = data.get("items", [])
    for it in items:
        it.setdefault("flags", [])
        it["year"] = src["year"]
        it["kind"] = src["kind"]
        it["part"] = src["part"]
        it["slug"] = src["slug"]
    return {"items": items, "range": [start, end]}


def run_file(dirpath, src, workers):
    slug = src["slug"]
    out_dir = RAW / slug
    out_dir.mkdir(parents=True, exist_ok=True)
    n = src["pages"]
    jobs = []
    s = 0
    while s < n:
        e = min(s + BATCH_PAGES, n)
        jobs.append((s, e))
        s += BATCH_PAGES - (OVERLAP if e < n else 0)
    results = []
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(parse_batch, dirpath, src, a, b): (a, b) for a, b in jobs}
        for fut in as_completed(futs):
            a, b = futs[fut]
            dest = out_dir / f"batch{a+1:04d}-{b:04d}.json"
            if dest.exists():
                results.append(dest)
                continue
            try:
                data = fut.result()
                dest.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
                results.append(dest)
                print(f"  {slug} {a+1}-{b}: {len(data['items'])}문항", flush=True)
            except Exception as e:  # noqa: BLE001
                print(f"!! {slug} {a+1}-{b}: {e}", flush=True)
    return results


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--only", nargs="*", default=[])
    ap.add_argument("--workers", type=int, default=2)
    args = ap.parse_args()
    if not KEY:
        sys.exit("COMMANDCODE_API_KEY 가 없다")
    dirpath, sources = load_sources()
    targets = [s for s in sources if (args.all or s["slug"] in args.only)]
    if not targets:
        sys.exit("대상 없음")
    t0 = time.time()
    total = 0
    for s in targets:
        print(f"== {s['slug']} ({s['pages']}p)", flush=True)
        res = run_file(dirpath, s, args.workers)
        items = 0
        for p in res:
            items += len(json.loads(p.read_text(encoding="utf-8")).get("items", []))
        total += items
        print(f"   → {items}문항", flush=True)
    print(f"완료: {total}문항 · {(time.time()-t0)/60:.1f}분", flush=True)


if __name__ == "__main__":
    main()
