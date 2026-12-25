#!/usr/bin/env python3
"""exam_ocr.py — 스캔/깨진 PDF 페이지를 비전 모델로 재판독한다.

  python3 scripts/exam_ocr.py --all            # sources.json 의 ocr=true 전부
  python3 scripts/exam_ocr.py --only 2020-training 2024-exam-kmc
  python3 scripts/exam_ocr.py --all --workers 3

- 재개 가능: 이미 있는 ocr/<slug>/p####.md 는 건너뛴다.
- 실패 3회 → ocr/<slug>/FAILED.json 에 남기고 계속.
- 모델: deepseek/deepseek-v4.1-flash · reasoning_effort=high (AGENTS.md §모델 단일 핀)
- Cloudflare 1010 차단 때문에 User-Agent 헤더가 필수다.
"""
import argparse
import base64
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
OCR_DIR = pathlib.Path(os.environ.get("FM_OCR_DIR") or (ROOT / "ocr"))
ENDPOINT = os.environ.get("CM_API_URL", "https://api.commandcode.ai/provider/v1/chat/completions")
MODEL = os.environ.get("FM_MODEL", "deepseek/deepseek-v4.1-flash")
EFFORT = os.environ.get("FM_EFFORT", "high")
DPI = int(os.environ.get("FM_OCR_DPI", "130"))
KEY = os.environ.get("COMMANDCODE_API_KEY", "")

PROMPT = """이 이미지는 한국 가정의학과 전문의 시험 문제집의 한 페이지다.

규칙:
1. 보이는 한국어·영어·숫자를 **그대로** 옮겨 적는다. 요약·의역·보충 금지.
2. 읽을 수 없는 글자는 ⟨?⟩ 로 표시한다.
3. 줄바꿈은 원문 그대로 유지한다. 문항 번호와 보기 번호도 그대로 쓴다.
4. 표는 각 행을 한 줄로, 칸은 | 로 나눈다.
5. 그림·사진이 있으면 [그림: 무엇인지 한 줄] 로 표시한다.
6. 페이지에 아무 내용이 없으면 NONE 만 출력한다.

설명 없이 옮긴 텍스트만 출력하라."""


def load_sources():
    return json.loads(SOURCES.read_text(encoding="utf-8"))


def call_vision(png_bytes, retries=4):
    b64 = base64.b64encode(png_bytes).decode()
    last = None
    for attempt in range(retries):
        # 추론 토큰이 본문을 먹고 비는 경우가 있어 재시도마다 예산을 키운다
        budget = 3000 * (attempt + 1)
        body = {
            "model": MODEL,
            "messages": [{"role": "user", "content": [
                {"type": "text", "text": PROMPT},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64," + b64}},
            ]}],
            "max_tokens": budget,
            "temperature": 0,
            "reasoning_effort": EFFORT,
        }
        data = json.dumps(body).encode()
        req = urllib.request.Request(
            ENDPOINT, data=data,
            headers={
                "Authorization": "Bearer " + KEY,
                "Content-Type": "application/json",
                "User-Agent": "curl/8.5.0",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=300) as r:
                j = json.loads(r.read())
            content = j["choices"][0]["message"].get("content") or ""
            if content.strip():
                return content.strip()
            last = f"empty (finish={j['choices'][0].get('finish_reason')}, budget={budget})"
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code} {e.read()[:200]!r}"
        except Exception as e:  # noqa: BLE001
            last = f"{type(e).__name__}: {e}"
        time.sleep(4 * (attempt + 1))
    raise RuntimeError(last)


def page_png(doc, idx):
    pix = doc[idx].get_pixmap(dpi=DPI)
    return pix.tobytes("png")


def do_page(slug, pdf_path, idx):
    out_dir = OCR_DIR / slug
    out = out_dir / f"p{idx + 1:04d}.md"
    if out.exists() and out.read_text(encoding="utf-8").strip():
        return ("skip", slug, idx)
    doc = pymupdf.open(pdf_path)
    try:
        png = page_png(doc, idx)
    finally:
        doc.close()
    text = call_vision(png)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".tmp")
    tmp.write_text(text + "\n", encoding="utf-8")
    tmp.replace(out)
    return ("ok", slug, idx)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--only", nargs="*", default=[])
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--notify", action="store_true")
    args = ap.parse_args()
    if not KEY:
        sys.exit("COMMANDCODE_API_KEY 가 없다")

    cfg = load_sources()
    targets = []
    for s in cfg["sources"]:
        if args.all and s.get("ocr"):
            targets.append(s)
        elif s["slug"] in args.only:
            targets.append(s)
    if not targets:
        sys.exit("대상이 없다 (--all 또는 --only <slug>)")

    OCR_DIR.mkdir(parents=True, exist_ok=True)
    started = time.time()
    total = sum(s["pages"] for s in targets)
    print(f"대상 {len(targets)}개 파일 · {total}p · workers={args.workers}", flush=True)

    done = skip = 0
    errors = []
    for s in targets:
        pdf = pathlib.Path(cfg["dir"]) / s["file"]
        if not pdf.exists():
            print(f"!! 없음 {pdf}", flush=True)
            errors.append((s["slug"], -1, "file missing"))
            continue
        only = s.get("pages_ocr")
        idxs = [i - 1 for i in only] if only else list(range(s["pages"]))
        with ThreadPoolExecutor(max_workers=args.workers) as ex:
            futs = {ex.submit(do_page, s["slug"], str(pdf), i): i for i in idxs}
            for fut in as_completed(futs):
                i = futs[fut]
                try:
                    kind, slug, idx = fut.result()
                    if kind == "skip":
                        skip += 1
                    else:
                        done += 1
                except Exception as e:  # noqa: BLE001
                    errors.append((s["slug"], i + 1, str(e)))
                    print(f"!! {s['slug']} p{i+1}: {e}", flush=True)
                n = done + skip + len(errors)
                if n % 10 == 0:
                    el = time.time() - started
                    rate = n / el * 60 if el else 0
                    print(f"  {n}/{total} · {rate:.1f}p/min · err={len(errors)}", flush=True)
        # 파일 단위 실패 목록
        per = [e for e in errors if e[0] == s["slug"]]
        if per:
            (OCR_DIR / s["slug"] / "FAILED.json").write_text(
                json.dumps(per, ensure_ascii=False, indent=1), encoding="utf-8")

    elapsed = time.time() - started
    summary = f"OCR 완료: 신규 {done}p · 기존 {skip}p · 실패 {len(errors)}p · {elapsed/60:.1f}분"
    print(summary, flush=True)
    (OCR_DIR / "_progress.json").write_text(json.dumps({
        "done": done, "skip": skip, "errors": errors,
        "elapsed_sec": round(elapsed), "finished_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    if args.notify:
        try:
            os.system(f'discord-noti {json.dumps(summary)} >/dev/null 2>&1')
        except Exception:  # noqa: BLE001
            pass


if __name__ == "__main__":
    main()
