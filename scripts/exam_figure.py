#!/usr/bin/env python3
"""exam_figure.py — 스캔 페이지에서 '사진'에 해당하는 영역을 찾아 crop한다.

  python3 scripts/exam_figure.py --all          # image_note 만 있는 문항 전부
  python3 scripts/exam_figure.py --only 2020-training --limit 5 --debug

원리
  스캔 페이지는 대부분 흰 배경 + 검은 활자다. 의학 사진·X선·CT·내시경 사진은
  채도가 있거나(컬러) 회색조가 넓게 퍼진 덩어리다. 페이지를 작은 블록으로 나눠
  '사진덩어리 점수'를 매기고, 임계값을 넘는 블록을 연결요소로 묶어 bbox 를 만든다.

  활자와 구분하는 신호
    - 채도(saturation) 평균: 활자는 무채색, 사진은 유채색인 경우가 많다
    - 어두운 픽셀 비율과 그 분포: 활자는 가는 선, 사진은 넓은 면
    - 지역 분산(texture energy): 활자는 고주파·저면적, 사진은 저주파·고면적
    - 테두리: 사진은 대개 검은 액자선/둥근 창 안에 있다

출력 exam/images/<slug>/p####-figN.webp, 문항 images[] 갱신, image_note 제거
"""
import argparse
import json
import pathlib
import sys

import numpy as np
import pymupdf
from PIL import Image, ImageFilter

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCES = ROOT / "exam" / "sources.json"
ITEMS = ROOT / "exam" / "items"
IMAGES = ROOT / "exam" / "images"
REPORTS = ROOT / "exam" / "reports"

RENDER_DPI = 200
BLOCK = 24          # 점수 계산 블록(px)
SCORE_TH = 0.55     # 사진 블록 임계값
MIN_AREA = 0.012    # 페이지 면적 대비 최소
MIN_SIDE = 70


def render(page, dpi=RENDER_DPI):
    pix = page.get_pixmap(dpi=dpi)
    img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
    return img


def block_scores(img):
    """블록별 사진 가능성 (0~1)."""
    small = img.convert("RGB")
    w, h = small.size
    arr = np.asarray(small).astype(np.float32) / 255.0
    r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
    mx = arr.max(axis=2)
    mn = arr.min(axis=2)
    sat = np.where(mx > 0, (mx - mn) / np.maximum(mx, 1e-6), 0)
    val = mx
    gray = arr.mean(axis=2)

    # 블록 단위 집계
    gh, gw = h // BLOCK, w // BLOCK
    cut = (gh * BLOCK, gw * BLOCK)
    sat_b = sat[:cut[0], :cut[1]].reshape(gh, BLOCK, gw, BLOCK).mean(axis=(1, 3))
    val_b = val[:cut[0], :cut[1]].reshape(gh, BLOCK, gw, BLOCK).mean(axis=(1, 3))
    # 지역 분산(엣지 밀도) — 활자는 높다
    edges = np.asarray(small.convert("L").filter(ImageFilter.FIND_EDGES)).astype(np.float32) / 255.0
    edge_b = edges[:cut[0], :cut[1]].reshape(gh, BLOCK, gw, BLOCK).mean(axis=(1, 3))
    # 어두운 면적
    dark_b = (gray[:cut[0], :cut[1]] < 0.45).astype(np.float32).reshape(gh, BLOCK, gw, BLOCK).mean(axis=(1, 3))

    # 점수: 유채색 + 어두운 면 + 낮은 엣지밀도
    score = (sat_b * 2.2 + dark_b * 1.4) - (edge_b * 2.0) - (val_b > 0.97) * 0.4
    return score, (gh, gw)


def find_figures(img):
    """연결요소로 사진 bbox 목록(px, 원본 좌표)."""
    score, (gh, gw) = block_scores(img)
    mask = score >= SCORE_TH
    if not mask.any():
        return []

    # 이진 팽창으로 사진 내부 구멍을 메운다(액자선·캡션 사이 간격)
    m = mask.copy()
    for _ in range(1):
        p = np.pad(m, 1, mode="constant", constant_values=False)
        m = (p[1:-1, 1:-1] | p[:-2, 1:-1] | p[2:, 1:-1] | p[1:-1, :-2] | p[1:-1, 2:]
             | p[:-2, :-2] | p[:-2, 2:] | p[2:, :-2] | p[2:, 2:])

    # 연결요소
    seen = np.zeros_like(m, dtype=bool)
    boxes = []
    H, W = m.shape
    for y in range(H):
        for x in range(W):
            if not m[y, x] or seen[y, x]:
                continue
            stack = [(y, x)]
            seen[y, x] = True
            y0 = y1 = y
            x0 = x1 = x
            n = 0
            while stack:
                cy, cx = stack.pop()
                n += 1
                if cy < y0: y0 = cy
                if cy > y1: y1 = cy
                if cx < x0: x0 = cx
                if cx > x1: x1 = cx
                for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < H and 0 <= nx < W and m[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True
                        stack.append((ny, nx))
            if n < 4:
                continue
            boxes.append((x0 * BLOCK, y0 * BLOCK, (x1 + 1) * BLOCK, (y1 + 1) * BLOCK))

    # 너무 작은 조각 병합
    W_px, H_px = img.size
    merged = []
    for bx in sorted(boxes, key=lambda b: -(b[2] - b[0]) * (b[3] - b[1])):
        x0, y0, x1, y1 = bx
        if (x1 - x0) < MIN_SIDE or (y1 - y0) < MIN_SIDE:
            continue
        if (x1 - x0) * (y1 - y0) / (W_px * H_px) < MIN_AREA:
            continue
        merged.append(bx)
    return merged


def looks_photo(img, box):
    """잘라낸 영역이 정말 사진인지 한 번 더 본다."""
    x0, y0, x1, y1 = box
    crop = img.crop((x0, y0, x1, y1)).convert("RGB")
    arr = np.asarray(crop).astype(np.float32) / 255.0
    mx = arr.max(axis=2); mn = arr.min(axis=2)
    sat = np.where(mx > 0, (mx - mn) / np.maximum(mx, 1e-6), 0)
    dark = (arr.mean(axis=2) < 0.45).mean()
    # 흰 여백이 대부분이면 활자 덩어리로 본다
    white = (arr.mean(axis=2) > 0.94).mean()
    if white > 0.55 and sat.mean() < 0.10:
        return False
    if sat.mean() > 0.06 or dark > 0.18:
        return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--only", nargs="*", default=[])
    ap.add_argument("--limit", type=int, default=0)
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
    print(f"대상 {len(targets)}문항", flush=True)

    REPORTS.mkdir(parents=True, exist_ok=True)
    found = missed = 0
    by_slug = {}
    for f, it in targets:
        by_slug.setdefault(it["slug"], []).append((f, it))

    for slug, pairs in by_slug.items():
        src = srcmap[slug]
        pdf = pathlib.Path(cfg["dir"]) / src["file"]
        doc = pymupdf.open(pdf)
        out_dir = IMAGES / slug
        for f, it in pairs:
            page_no = int(it.get("src_page") or 0)
            if not (1 <= page_no <= len(doc)):
                missed += 1
                continue
            page = doc[page_no - 1]
            img = render(page)
            boxes = find_figures(img)
            keep = []
            for bi, box in enumerate(boxes):
                if not looks_photo(img, box):
                    continue
                x0, y0, x1, y1 = box
                pad = 4
                crop = img.crop((max(0, x0 - pad), max(0, y0 - pad),
                                 min(img.width, x1 + pad), min(img.height, y1 + pad)))
                if max(crop.size) > 900:
                    crop.thumbnail((900, 900), Image.LANCZOS)
                out_dir.mkdir(parents=True, exist_ok=True)
                dest = out_dir / f"p{page_no:04d}-fig{bi+1}.webp"
                crop.save(dest, "WEBP", quality=74, method=4)
                keep.append(str(dest.relative_to(ROOT)))
            if keep:
                it["images"] = keep
                it.pop("image_note", None)
                found += 1
            else:
                missed += 1
            f.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
        doc.close()
        print(f"  {slug}: 처리 {len(pairs)}", flush=True)

    print(f"\n사진 찾음 {found} · 못 찾음 {missed}")


if __name__ == "__main__":
    main()
