#!/usr/bin/env python3
"""exam_figure_vlm.py — Vision 모델에게 '이 페이지의 의학 사진 위치'를 물어 crop한다.

  python3 scripts/exam_figure_vlm.py --all --workers 4
  python3 scripts/exam_figure_vlm.py --only 2020-training --limit 5 --debug

스캔 PDF 는 페이지 전체가 폰 스크린샷 1장이라 활자·UI·사진이 한 이미지에 섞여 있다.
규칙 기반으로는 UI 를 사진으로 오인하기 쉬워서, 비전 모델에게 정규화 좌표를 받는다.

출력: exam/images/<slug>/p####-figN.webp + 문항 images[] 갱신, image_note 제거
좌표는 0~1000 정규화([ymin,xmin,ymax,xmax]). 사진이 없으면 [].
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

PROMPT = """이 이미지는 한국 의학시험 문제집 페이지(휴대폰 스크린샷일 수 있다)다.

페이지에 보이는 **문항 번호별로**, 그 문항에 실제로 딸린 의학 사진의 위치를 알려라.
(피부 병변·X선·CT/MRI·내시경·초음파·조직·심전도·안저·병변 도해)

좌표는 이미지 전체를 0~1000 으로 정규화한 [ymin, xmin, ymax, xmax] 이다.

반드시 지켜라:
- 사진은 보통 화면 폭을 크게 차지한다. 폭이 40% 미만인 작은 조각은 넣지 마라.
- 문제 본문·보기·해설 글자 박스, 상태바·앱 버튼은 절대 넣지 마라.
- 그 문항에 사진이 없으면 빈 배열 [] 로 둔다. 억지로 채우지 마라.
- 페이지 전체를 하나의 사진으로 잡지 마라.

설명 없이 JSON 만:
{"items":[{"qnum":"09","figures":[[700,60,980,950]]},{"qnum":"10","figures":[]}]}

문항 번호를 못 읽으면 qnum 을 null 로 둔다."""

def call_vision(png_bytes, retries=3):
    b64 = base64.b64encode(png_bytes).decode()
    last = ""
    for a in range(retries):
        body = {"model": MODEL,
                "messages": [{"role": "user", "content": [
                    {"type": "text", "text": PROMPT},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64," + b64}},
                ]}],
                "max_tokens": 700, "temperature": 0, "reasoning_effort": EFFORT}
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


def parse_groups(raw):
    """{items:[{qnum, figures:[[y0,x0,y1,x1]]}]} → [(qnum, [(x0,y0,x1,y1)])]"""
    raw = raw.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z]*\n?", "", raw)
        raw = re.sub(r"\n?```$", "", raw)
    m = re.search(r"\{[\s\S]*\}", raw)
    if not m:
        return []
    try:
        data = json.loads(m.group(0))
    except json.JSONDecodeError:
        return []
    out = []
    for item in data.get("items") or []:
        q = item.get("qnum")
        q = str(q).strip() if q is not None else None
        boxes = []
        for b in item.get("figures") or []:
            if not isinstance(b, (list, tuple)) or len(b) != 4:
                continue
            try:
                y0, x0, y1, x1 = [float(v) for v in b]
            except (TypeError, ValueError):
                continue
            # 폭이 너무 좁은 조각은 사진이 아니다
            if (max(x0, x1) - min(x0, x1)) < 400:
                continue
            boxes.append((min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)))
        out.append((q, boxes))
    return out


def trim_edges(crop):
    """사진 영역만 남긴다.

    위에 붙은 활자 줄은 (a) 배경이 어둡고 (b) 밝은 글자가 가로로 흩어져 있다.
    사진은 배경과 피사체가 넓은 면으로 이어져 밝기 분포가 완만하다.
    """
    import numpy as np
    rgb = np.asarray(crop.convert("RGB")).astype(np.float32) / 255.0
    if rgb.size == 0:
        return None
    h, w, _ = rgb.shape
    lum = rgb.mean(axis=2)
    bright = (lum > 0.60)
    bright_ratio = bright.mean(axis=1)          # 행별 밝은 픽셀 비율
    dark_ratio = (lum < 0.15).mean(axis=1)      # 행별 어두운 배경 비율
    # 행 안에서 밝은 픽셀이 얼마나 넓게 흩어졌는지(활자는 여기저기 점점이 있다)
    def spread(i):
        cols = np.where(bright[i])[0]
        if cols.size < 2:
            return 0.0
        return (cols[-1] - cols[0]) / max(w, 1)
    text_row = []
    for i in range(h):
        text_row.append(dark_ratio[i] > 0.45 and bright_ratio[i] > 0.015 and spread(i) > 0.55)

    y0 = 0
    limit = int(h * 0.40)
    while y0 < limit and text_row[y0]:
        y0 += 1
    y1 = h
    while y1 > int(h * 0.5) and dark_ratio[y1 - 1] > 0.85:
        y1 -= 1
    if y1 - y0 < 80:
        return None
    return crop.crop((0, y0, w, y1))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--only", nargs="*", default=[])
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--debug", action="store_true")
    args = ap.parse_args()

    cfg = json.loads(SOURCES.read_text(encoding="utf-8"))
    srcmap = {s["slug"]: s for s in cfg["sources"]}

    targets = []
    for f in sorted(ITEMS.glob("*/*.json")):
        it = json.loads(f.read_text(encoding="utf-8"))
        if it.get("image_note") and not it.get("images"):
            if args.only and it["slug"] not in args.only:
                continue
            targets.append((f, it))
    if args.limit:
        targets = targets[:args.limit]
    if not targets:
        print("대상 없음")
        return

    # 페이지 단위로 묶는다(같은 페이지 문항이 여러 개면 한 번만 호출)
    pages = {}
    for f, it in targets:
        key = (it["slug"], int(it.get("src_page") or 0))
        pages.setdefault(key, []).append((f, it))
    print(f"대상 {len(targets)}문항 · 페이지 {len(pages)}장 · workers={args.workers}", flush=True)

    cache = {}
    def work(key):
        """해당 페이지와 바로 다음 페이지를 본다(사진이 다음 장에 있는 경우가 흔하다)."""
        slug, page_no = key
        if page_no <= 0:
            return key, []
        src = srcmap[slug]
        pdf = pathlib.Path(cfg["dir"]) / src["file"]
        doc = pymupdf.open(pdf)
        results = []
        try:
            for pno in (page_no, page_no + 1):
                if pno > len(doc):
                    continue
                pix = doc[pno - 1].get_pixmap(dpi=DPI)
                png = pix.tobytes("png")
                try:
                    groups = parse_groups(call_vision(png))
                except Exception as e:  # noqa: BLE001
                    print(f"!! {slug} p{pno}: {e}", flush=True)
                    groups = []
                results.append((pno, groups, png))
        finally:
            doc.close()
        return key, results

    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(work, k): k for k in pages}
        for i, fut in enumerate(as_completed(futs), 1):
            k, res = fut.result()
            cache[k] = res
            if i % 10 == 0:
                print(f"  {i}/{len(pages)}", flush=True)

    found = missed = 0
    for key, pairs in pages.items():
        res = cache.get(key)
        if not res:
            missed += len(pairs)
            continue
        slug, page_no = key
        out_dir = IMAGES / slug
        out_dir.mkdir(parents=True, exist_ok=True)
        import io

        # (페이지, 문항번호) → 좌표
        def collect(results):
            table = {}
            for pno, groups, png in results:
                for q, boxes in groups:
                    if not q:
                        continue
                    table.setdefault(re.sub(r"\D", "", q), []).append((pno, png, boxes))
            return table

        table = collect(res)

        for f, it in pairs:
            qn = re.sub(r"\D", "", str(it.get("qnum") or ""))
            cands = table.get(qn) or []
            if not cands:
                # 번호를 못 읽었거나 매칭 실패 → 이 페이지·다음 페이지에 사진이 하나뿐이면 그걸 쓴다
                flat = [t for lst in table.values() for t in lst]
                if len(flat) == 1 and len(pairs) == 1:
                    cands = flat
            paths = []
            for (pno, png, boxes) in cands:
                for bi, box in enumerate(boxes):
                    img = Image.open(io.BytesIO(png)).convert("RGB")
                    W, H = img.size
                    nx0, ny0, nx1, ny1 = box
                    x0 = max(0, int(nx0 / 1000 * W) - 6)
                    y0 = max(0, int(ny0 / 1000 * H) - 6)
                    x1 = min(W, int(nx1 / 1000 * W) + 6)
                    y1 = min(H, int(ny1 / 1000 * H) + 6)
                    if x1 - x0 < 120 or y1 - y0 < 120:
                        continue
                    crop = trim_edges(img.crop((x0, y0, x1, y1)))
                    if crop is None:
                        continue
                    if max(crop.size) > 900:
                        crop.thumbnail((900, 900), Image.LANCZOS)
                    dest = out_dir / f"p{pno:04d}-fig{bi+1}.webp"
                    crop.save(dest, "WEBP", quality=76, method=4)
                    paths.append(str(dest.relative_to(ROOT)))
                if paths:
                    break   # 같은 문항은 한 페이지에서만
            if not paths:
                missed += 1
                continue
            it["images"] = paths
            it.pop("image_note", None)
            f.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
            found += 1

    print(f"\n사진 붙임 {found} · 못 붙임 {missed}", flush=True)


if __name__ == "__main__":
    main()
