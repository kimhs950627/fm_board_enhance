#!/usr/bin/env python3
"""exam_images.py — 페이지에서 문제에 배정된 그림을 찾아 crop 저장한다.

  python3 scripts/exam_images.py --all
  python3 scripts/exam_images.py --only 2023-exam --debug

동작:
 1) 페이지의 임베디드 이미지를 pymupdf 로 뽑는다(get_image_info 로 bbox 포함).
 2) 너무 작은 조각(로고·번호·구분선)은 버린다(면적/가로세로 기준).
 3) 그림 영역을 페이지 render 로 잘라낸다 → exam/images/<slug>/p####-n.png
 4) 문항-그림 배정: 같은 페이지에 있는 문항 중
      ⓐ images_hint 가 있는 문항
      ⓑ 없으면 페이지 문항이 1개일 때 그 문항
      ⓒ 여러 개면 bbox 세로위치로 가장 가까운 문항(페이지 문항 순서 기준 구간 배분)
 5) 결과를 exam/items/<slug>/<id>.json 의 images[] 에 넣는다.

출력: exam/images/<slug>/p####-n.png, exam/reports/images.json
"""
import argparse
import json
import pathlib
import sys

import pymupdf

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCES = ROOT / "exam" / "sources.json"
ITEMS = ROOT / "exam" / "items"
IMAGES = ROOT / "exam" / "images"
REPORTS = ROOT / "exam" / "reports"
DPI = 150
MIN_AREA = 0.012      # 페이지 면적 대비 최소 비율
MIN_SIDE = 40         # px
MAX_ASPECT = 12.0     # 이보다 길쭉하면 장식선으로 본다


def page_boxes(doc, idx, page_area):
    """(xref, bbox Rect) 목록 — 쓸 만한 그림만."""
    out = []
    page = doc[idx]
    for info in page.get_image_info(xrefs=True):
        bbox = pymupdf.Rect(info["bbox"])
        if bbox.is_empty:
            continue
        w, h = bbox.width, bbox.height
        if w < MIN_SIDE or h < MIN_SIDE:
            continue
        if (w * h) / page_area < MIN_AREA:
            continue
        aspect = max(w / max(h, 1), h / max(w, 1))
        if aspect > MAX_ASPECT:
            continue
        out.append((info.get("xref", 0), bbox))
    # 페이지 전체가 한 장(스캔 PDF)이면 그 이미지는 '그림'이 아니라 본문이다 → 제외.
    pr = page.rect
    page_aspect = pr.width / pr.height
    kept = []
    for xref, bbox in out:
        a = bbox.width / max(bbox.height, 1)
        covers = (bbox.width * bbox.height) / page_area
        if covers > 0.55 and 0.85 < a / page_aspect < 1.15:
            continue
        kept.append((xref, bbox))
    return kept


def looks_like_text(path):
    """텍스트 본문 덩어리인지 판정. 사진·그래프·표는 False, 활자 문단은 True."""
    try:
        from PIL import Image
        import numpy as np
    except ImportError:
        return False
    im = Image.open(path).convert("L")
    a = np.array(im)
    if a.size == 0:
        return True
    white = (a > 240).mean()
    dark = (a < 90).mean()
    # 활자 문단: 흰 배경 압도적(>70%) + 어두운 픽셀 적음(<8%)
    if white > 0.70 and dark < 0.10:
        return True
    # 좌우 2단 조판 검사: 세로 중앙 여백이 다른 열보다 확연히 밝으면 문단
    h, w = a.shape
    if w > 200:
        col_dark = (a < 120).mean(axis=0)
        mid = slice(int(w * 0.46), int(w * 0.54))
        mid_dark = col_dark[mid].mean()
        side = np.concatenate([col_dark[: int(w * 0.40)], col_dark[int(w * 0.60):]]).mean()
        if side > 0.02 and mid_dark < side * 0.45 and white > 0.6:
            return True
    return False


def crop(doc, idx, bbox, dest, pad=3):
    rect = pymupdf.Rect(bbox)
    # 위·아래로 붙은 본문 활자를 물지 않도록 세로는 안쪽으로 조금 줄인다
    inset = min(rect.height * 0.02, 4)
    rect.x0 = max(0, rect.x0 - pad)
    rect.x1 = min(doc[idx].rect.x1, rect.x1 + pad)
    rect.y0 = max(0, rect.y0 + inset)
    rect.y1 = min(doc[idx].rect.y1, rect.y1 - inset)
    pix = doc[idx].get_pixmap(dpi=DPI, clip=rect)
    dest.parent.mkdir(parents=True, exist_ok=True)
    pix.save(str(dest))
    compress(dest)
    return dest


def compress(path, max_w=900):
    """긴 변 900px, 8비트 팔레트 PNG 로 줄인다(사진·스캔 대비 유지)."""
    try:
        from PIL import Image
    except ImportError:
        return
    im = Image.open(path)
    if max(im.size) > max_w:
        im.thumbnail((max_w, max_w), Image.LANCZOS)
    if im.mode in ("RGBA", "LA", "P"):
        im = im.convert("RGB")
    im = im.convert("P", palette=Image.ADAPTIVE, colors=128)
    im.save(path, "PNG", optimize=True)


def assign(items_on_page, boxes, page_h):
    """문항별 그림 배정. items_on_page 는 페이지 등장 순서."""
    if not items_on_page or not boxes:
        return {}
    hint_items = [it for it in items_on_page if it.get("images_hint")]
    if len(items_on_page) == 1:
        return {items_on_page[0]["id"]: list(range(len(boxes)))}
    boxes_sorted = sorted(boxes, key=lambda b: b[1].y0)
    n = len(items_on_page)
    res = {it["id"]: [] for it in items_on_page}
    for bi, (_, bbox) in enumerate(boxes_sorted):
        ratio = min(max(bbox.y0 / page_h, 0), 0.999)
        target = items_on_page[int(ratio * n)]
        res[target["id"]].append(bi)
    if hint_items:
        # 힌트가 있는 문항에 우선 배정(여러 개면 앞에서부터)
        for hi, it in enumerate(hint_items):
            if hi < len(boxes_sorted) and not res[it["id"]]:
                res[it["id"]].append(hi)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--only", nargs="*", default=[])
    ap.add_argument("--debug", action="store_true")
    args = ap.parse_args()

    cfg = json.loads(SOURCES.read_text(encoding="utf-8"))
    srcs = [s for s in cfg["sources"] if (args.all or s["slug"] in args.only)]
    if not srcs:
        sys.exit("대상 없음")

    REPORTS.mkdir(parents=True, exist_ok=True)
    summary = {}
    total_imgs = 0
    total_assigned = 0

    for s in srcs:
        slug = s["slug"]
        slug_dir = ITEMS / slug
        if not slug_dir.exists():
            print(f".. {slug}: 문항 없음(파싱 전)")
            continue
        by_page = {}
        for f in slug_dir.glob("*.json"):
            it = json.loads(f.read_text(encoding="utf-8"))
            sp = it.get("src_page")
            if sp is None:
                continue
            by_page.setdefault(int(sp) - 1, []).append((f, it))

        pdf = pathlib.Path(cfg["dir"]) / s["file"]
        doc = pymupdf.open(pdf)
        out_dir = IMAGES / slug
        n_imgs = n_assigned = 0
        for pidx, pairs in sorted(by_page.items()):
            if pidx >= len(doc):
                continue
            page = doc[pidx]
            page_area = page.rect.width * page.rect.height
            boxes = page_boxes(doc, pidx, page_area)
            if not boxes:
                # 스캔 PDF: 페이지 전체가 한 이미지라 잘라낼 그림이 없다.
                # 그림 힌트가 있는 문항이면 페이지를 저해상도로 붙여 준다.
                hinted = [it for _, it in pairs if it.get("images_hint")]
                # 문항이 많은 페이지는 통째로 붙이면 읽을 수 없다 → 2개 이하일 때만
                if hinted and len(pairs) <= 2:
                    out_dir.mkdir(parents=True, exist_ok=True)
                    pg_dest = out_dir / f"p{pidx+1:04d}-page.png"
                    doc[pidx].get_pixmap(dpi=100).save(str(pg_dest))
                    compress(pg_dest, max_w=760)
                    rel = str(pg_dest.relative_to(ROOT))
                    for f, it in pairs:
                        if it.get("images_hint"):
                            it["images"] = [rel]
                            f.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
                            n_assigned += 1
                    n_imgs += 1
                continue
            # crop 저장
            paths = []
            for bi, (_, bbox) in enumerate(sorted(boxes, key=lambda b: b[1].y0)):
                dest = crop(doc, pidx, bbox, out_dir / f"p{pidx+1:04d}-{bi+1}.png")
                if looks_like_text(dest):
                    dest.unlink()          # 텍스트 덩어리 crop 은 버린다
                    paths.append(None)
                    continue
                paths.append(str(dest.relative_to(ROOT)))
                n_imgs += 1
            # 스캔 PDF 처럼 페이지 전체가 한 이미지면 crop 대상이 없다.
            # 이때 그림 힌트가 있는 문항에는 원본 페이지를 저해상도로 붙여 준다.
            if not any(paths) and any(it.get("images_hint") for _, it in pairs):
                pg_dest = out_dir / f"p{pidx+1:04d}-page.png"
                pix = doc[pidx].get_pixmap(dpi=100)
                pix.save(str(pg_dest))
                compress(pg_dest, max_w=760)
                paths = [str(pg_dest.relative_to(ROOT))]
                n_imgs += 1
            ordered = [it for _, it in sorted(pairs, key=lambda p: p[0].name)]
            mapping = assign(ordered, boxes, page.rect.height)
            for f, it in pairs:
                idxs = mapping.get(it["id"], [])
                if not idxs:
                    continue
                it["images"] = [paths[i] for i in idxs if i < len(paths) and paths[i]]
                f.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
                n_assigned += len(it["images"])
        doc.close()
        summary[slug] = {"crops": n_imgs, "assigned": n_assigned}
        total_imgs += n_imgs
        total_assigned += n_assigned
        print(f"{slug:24s} crop={n_imgs:4d} assigned={n_assigned:4d}")

    (REPORTS / "images.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\n총 crop {total_imgs} · 배정 {total_assigned} → exam/images/")
    if args.debug:
        print("(debug) 상위 5개 경로는 reports/images.json 참고")


if __name__ == "__main__":
    main()
