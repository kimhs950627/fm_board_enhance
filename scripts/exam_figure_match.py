#!/usr/bin/env python3
"""exam_figure_match.py — 후보 이미지를 모아 '이 문항의 사진이 맞는지' 검증한 뒤 붙인다.

  python3 scripts/exam_figure_match.py --all --workers 5
  python3 scripts/exam_figure_match.py --only 2020-exam --limit 10

후보 수집
  A) 페이지에 삽입된 래스터 이미지(스크린샷·사진). bbox 로 자른다.
  B) 비전 모델이 알려준 문항별 사진 좌표.
  C) 페이지 전체(마지막 수단).

검증
  발문 + 보기 + 후보 이미지를 함께 주고 "이 사진이 이 문항의 사진인가"를 묻는다.
  예) 본문이 CXR 인데 후보가 관절 X선이면 불일치로 버린다.
  통과한 것만 images[] 에 넣고 image_note 를 지운다.
"""
import argparse
import base64
import io
import json
import os
import pathlib
import re
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

import pymupdf
from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCES = ROOT / "exam" / "sources.json"
ITEMS = ROOT / "exam" / "items"
IMAGES = ROOT / "exam" / "images"
REPORTS = ROOT / "exam" / "reports"
END = os.environ.get("CM_API_URL", "https://api.commandcode.ai/provider/v1/chat/completions")
MODEL = os.environ.get("FM_MODEL", "deepseek/deepseek-v4.1-flash")
EFFORT = os.environ.get("FM_EFFORT", "high")
KEY = os.environ.get("COMMANDCODE_API_KEY", "")
DPI = 150
MIN_SIDE = 90

VERIFY_PROMPT = """[문항]
{stem}

[보기]
{opts}

[그림]
위 문항에 딸린 사진 한 장을 보여준다.

이 사진이 이 문항의 사진이 맞는지 판정하라.
- 본문이 'CXR'이라는데 사진이 관절 X선이면 불일치다.
- 본문이 '피부 병변'이라는데 사진이 내시경이면 불일치다.
- 화면 UI·앱 버튼·글자만 있는 스크린샷이면 불일치다.
- 문항이 요구하는 검사·부위·병변이 사진에 있으면 일치다.
- 판단이 어려우면 match=false 로 둔다. 억지로 맞추지 마라.

그리고 **그림 자체의 사진 영역**을 이 이미지 안에서 0~1000 정규화 [ymin,xmin,ymax,xmax] 로 알려라.
스크린샷에 브라우저·앱 UI 가 있으면 그 안의 실제 사진만 잡아라.
사진이 화면 일부면 그 부분만, 화면 전체가 사진이면 [0,0,1000,1000].

JSON 만 출력: {{"match":true,"why":"CXR 소견","fig":[0,0,1000,1000]}}"""


def call_vision(png_bytes, prompt, retries=3, max_tokens=300):
    b64 = base64.b64encode(png_bytes).decode()
    last = ""
    for a in range(retries):
        body = {"model": MODEL,
                "messages": [{"role": "user", "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64," + b64}},
                ]}],
                "max_tokens": max_tokens, "temperature": 0, "reasoning_effort": EFFORT}
        req = urllib.request.Request(END, data=json.dumps(body).encode(),
            headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json",
                     "User-Agent": "curl/8.5.0"})
        try:
            with urllib.request.urlopen(req, timeout=200) as r:
                txt = json.loads(r.read())["choices"][0]["message"].get("content") or ""
            if txt.strip():
                return txt
            last = "empty"
        except Exception as e:  # noqa: BLE001
            last = f"{type(e).__name__}: {e}"
        time.sleep(3 * (a + 1))
    raise RuntimeError(last)


def parse_verify(raw):
    """(match, why, fig 정규화좌표 또는 None)"""
    raw = raw.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z]*\n?", "", raw)
        raw = re.sub(r"\n?```$", "", raw)
    m = re.search(r"\{[\s\S]*\}", raw)
    if not m:
        return False, "parse", None
    try:
        d = json.loads(m.group(0))
    except json.JSONDecodeError:
        return False, "parse", None
    fig = d.get("fig")
    box = None
    if isinstance(fig, (list, tuple)) and len(fig) == 4:
        try:
            y0, x0, y1, x1 = [float(v) for v in fig]
            box = (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
        except (TypeError, ValueError):
            box = None
    return bool(d.get("match")), str(d.get("why") or "")[:80], box


FIND_PROMPT = """이미지는 한국 의학시험 문제집 페이지다.
의학 사진(X선·CT·MRI·내시경·초음파·피부병변·안저·심전도·조직)의 위치를 알려라.
좌표는 0~1000 정규화 [ymin,xmin,ymax,xmax].
- 폭이 화면의 40% 미만인 조각은 넣지 마라.
- 문제·보기·해설 글자 박스, 상태바·앱 버튼은 제외.
- 사진이 없으면 {"figures":[]}.
JSON 만: {"figures":[[120,80,420,900]]}"""


def norm_boxes(raw):
    raw = raw.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z]*\n?", "", raw)
        raw = re.sub(r"\n?```$", "", raw)
    m = re.search(r"\{[\s\S]*\}", raw)
    if not m:
        return []
    try:
        d = json.loads(m.group(0))
    except json.JSONDecodeError:
        return []
    out = []
    for b in d.get("figures") or []:
        if isinstance(b, (list, tuple)) and len(b) == 4:
            try:
                y0, x0, y1, x1 = [float(v) for v in b]
            except (TypeError, ValueError):
                continue
            if (max(x0, x1) - min(x0, x1)) < 350:
                continue
            out.append((min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)))
    return out


def trim(crop):
    """활자 줄·폰 UI 를 걷어낸다."""
    import numpy as np
    rgb = np.asarray(crop.convert("RGB")).astype(np.float32) / 255.0
    if rgb.size == 0:
        return None
    h, w, _ = rgb.shape
    lum = rgb.mean(axis=2)
    bright = lum > 0.60
    br = bright.mean(axis=1)
    dr = (lum < 0.15).mean(axis=1)

    def spread(i):
        cols = np.where(bright[i])[0]
        return (cols[-1] - cols[0]) / max(w, 1) if cols.size >= 2 else 0.0

    y0 = 0
    lim = int(h * 0.40)
    while y0 < lim and dr[y0] > 0.45 and br[y0] > 0.015 and spread(y0) > 0.55:
        y0 += 1
    y1 = h
    while y1 > int(h * 0.5) and dr[y1 - 1] > 0.85:
        y1 -= 1
    if y1 - y0 < 80:
        return None
    return crop.crop((0, y0, w, y1))


def candidates(doc, page_no, png_cache):
    """페이지 + 다음 페이지의 후보 영역 (페이지번호, PIL crop)."""
    out = []
    for pno in (page_no, page_no + 1):
        if not (1 <= pno <= len(doc)):
            continue
        page = doc[pno - 1]
        if pno not in png_cache:
            pix = page.get_pixmap(dpi=DPI)
            png_cache[pno] = (Image.open(io.BytesIO(pix.tobytes("png"))).convert("RGB"),
                              pix.tobytes("png"))
        img, png = png_cache[pno]
        W, H = img.size
        area = W * H

        # A) 임베디드 래스터 (페이지 전체 스캔은 제외)
        for info in page.get_image_info():
            b = pymupdf.Rect(info["bbox"])
            if b.is_empty:
                continue
            fx0, fy0 = b.x0 / page.rect.width, b.y0 / page.rect.height
            fx1, fy1 = b.x1 / page.rect.width, b.y1 / page.rect.height
            frac = max(0, (fx1 - fx0)) * max(0, (fy1 - fy0))
            if frac > 0.92:
                continue                      # 페이지 전체 = 스캔 본문
            x0, y0 = int(fx0 * W), int(fy0 * H)
            x1, y1 = int(fx1 * W), int(fy1 * H)
            if x1 - x0 < MIN_SIDE or y1 - y0 < MIN_SIDE:
                continue
            out.append((pno, img.crop((x0, y0, x1, y1))))

        # B) 비전 모델 좌표
        try:
            boxes = norm_boxes(call_vision(png, FIND_PROMPT, max_tokens=400))
        except Exception:  # noqa: BLE001
            boxes = []
        for (nx0, ny0, nx1, ny1) in boxes:
            x0 = max(0, int(nx0 / 1000 * W) - 6)
            y0 = max(0, int(ny0 / 1000 * H) - 6)
            x1 = min(W, int(nx1 / 1000 * W) + 6)
            y1 = min(H, int(ny1 / 1000 * H) + 6)
            if x1 - x0 < MIN_SIDE or y1 - y0 < MIN_SIDE:
                continue
            out.append((pno, img.crop((x0, y0, x1, y1))))
    return out


def process(it, path, doc, src):
    """후보를 검증해 통과한 것만 images[] 에 넣는다."""
    page_no = int(it.get("src_page") or 0)
    png_cache = {}
    cands = candidates(doc, page_no, png_cache)
    if not cands:
        return "nocand", None

    stem = (it.get("stem_clean") or it.get("stem") or "")[:900]
    opts = " / ".join((it.get("options") or [])[:5])[:400]
    prompt = VERIFY_PROMPT.format(stem=stem, opts=opts)

    passed = []
    for pno, crop in cands:
        c = trim(crop)
        if c is None:
            continue
        if max(c.size) > 900:
            c.thumbnail((900, 900), Image.LANCZOS)
        buf = io.BytesIO()
        c.save(buf, "PNG")
        try:
            ok, why, box = parse_verify(call_vision(buf.getvalue(), prompt, max_tokens=400))
        except Exception:  # noqa: BLE001
            continue
        if ok:
            if box and not (box[0] <= 3 and box[1] <= 3 and box[2] >= 997 and box[3] >= 997):
                W2, H2 = c.size
                x0 = max(0, int(box[0] / 1000 * W2))
                y0 = max(0, int(box[1] / 1000 * H2))
                x1 = min(W2, int(box[2] / 1000 * W2))
                y1 = min(H2, int(box[3] / 1000 * H2))
                # 작은 이미지도 있으므로 절대 픽셀 대신 비율로 본다
                if (x1 - x0) >= W2 * 0.20 and (y1 - y0) >= H2 * 0.20:
                    c = c.crop((x0, y0, x1, y1))
            passed.append((pno, c, why))
        if len(passed) >= 3:
            break

    if not passed:
        return "nomatch", None

    slug = it["slug"]
    out_dir = IMAGES / slug
    out_dir.mkdir(parents=True, exist_ok=True)
    paths = []
    for i, (pno, c, why) in enumerate(passed):
        dest = out_dir / f"p{pno:04d}-m{i+1}.webp"
        c.save(dest, "WEBP", quality=76, method=4)
        paths.append(str(dest.relative_to(ROOT)))

    it["images"] = paths
    it.pop("image_note", None)
    path.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
    return "ok", paths


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--only", nargs="*", default=[])
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--workers", type=int, default=5)
    ap.add_argument("--redo", action="store_true", help="이미 images 가 있는 문항도 다시 검증")
    args = ap.parse_args()

    cfg = json.loads(SOURCES.read_text(encoding="utf-8"))
    srcmap = {s["slug"]: s for s in cfg["sources"]}

    targets = []
    for f in sorted(ITEMS.glob("*/*.json")):
        it = json.loads(f.read_text(encoding="utf-8"))
        has = bool(it.get("images"))
        if not args.redo and has:
            continue
        if not has and not it.get("image_note"):
            continue
        if args.only and it["slug"] not in args.only:
            continue
        targets.append((f, it))
    if args.limit:
        targets = targets[:args.limit]
    if not targets:
        print("대상 없음")
        return
    print(f"대상 {len(targets)}문항 · workers={args.workers}", flush=True)

    by_slug = {}
    for f, it in targets:
        by_slug.setdefault(it["slug"], []).append((f, it))

    stats = {"ok": 0, "nocand": 0, "nomatch": 0, "error": 0}
    details = []

    for slug, pairs in by_slug.items():
        src = srcmap[slug]
        pdf = pathlib.Path(cfg["dir"]) / src["file"]
        with ThreadPoolExecutor(max_workers=args.workers) as ex:
            futs = {}
            for f, it in pairs:
                futs[ex.submit(process, it, f, pymupdf.open(pdf), src)] = (f, it)
            for i, fut in enumerate(as_completed(futs), 1):
                try:
                    kind, paths = fut.result()
                except Exception as e:  # noqa: BLE001
                    kind, paths = "error", [str(e)]
                stats[kind] = stats.get(kind, 0) + 1
                details.append({"slug": slug, "kind": kind, "paths": paths})
                if i % 10 == 0:
                    print(f"  {slug} {i}/{len(pairs)} (ok {stats['ok']})", flush=True)

    REPORTS.mkdir(parents=True, exist_ok=True)
    (REPORTS / "figure_match.json").write_text(
        json.dumps({"stats": stats, "details": details}, ensure_ascii=False, indent=1),
        encoding="utf-8")
    print(json.dumps(stats, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
