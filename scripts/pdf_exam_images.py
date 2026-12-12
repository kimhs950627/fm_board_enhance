#!/usr/bin/env python3
"""pdf_exam_images.py — 기출 PDF 에 넣을 그림을 인쇄용 JPEG 로 줄인다.

Chrome 의 --print-to-pdf 는 webp 를 무손실 PNG 로 풀어 넣는다. 그래서 원본이
19MB 인 그림이 PDF 안에서 140MB 가 된다(전체 PDF 165MB).

  python3 scripts/pdf_exam_images.py dist/mobile/items.json dist/pdf/_img dist/pdf/_img.map.json

원본 webp 를 긴 변 MAX_SIDE 픽셀·JPEG quality 82 로 다시 저장하고,
items.json 의 그림 경로 → 새 파일 이름 매핑을 JSON 으로 남긴다.
Pillow 가 없으면 아무것도 하지 않고 빈 매핑을 남긴다(빌드는 원본으로 계속).
"""

from __future__ import annotations

import json
import os
import sys

MAX_SIDE = 1200
QUALITY = 82


def main() -> int:
    if len(sys.argv) < 4:
        print("usage: pdf_exam_images.py <items.json> <outdir> <map.json>", file=sys.stderr)
        return 2
    items_path, out_dir, map_path = sys.argv[1], sys.argv[2], sys.argv[3]
    os.makedirs(out_dir, exist_ok=True)

    try:
        from PIL import Image
    except Exception as exc:  # noqa: BLE001
        print(f"! Pillow 없음 — 그림 축소를 건너뛴다 ({exc})", file=sys.stderr)
        json.dump({}, open(map_path, "w", encoding="utf-8"))
        return 0

    items = json.load(open(items_path, encoding="utf-8"))
    srcs: list[str] = []
    for item in items:
        for src in item.get("images") or []:
            src = str(src)
            if src not in srcs:
                srcs.append(src)

    mapping: dict[str, str] = {}
    total_in = total_out = 0
    for src in srcs:
        path = os.path.join("dist", "mobile", src)
        if not os.path.exists(path):
            continue
        name = src.replace("/", "_").rsplit(".", 1)[0] + ".jpg"
        dest = os.path.join(out_dir, name)
        try:
            with Image.open(path) as img:
                img = img.convert("RGB")
                img.thumbnail((MAX_SIDE, MAX_SIDE), Image.LANCZOS)
                img.save(dest, "JPEG", quality=QUALITY, optimize=True, progressive=True)
            mapping[src] = name
            total_in += os.path.getsize(path)
            total_out += os.path.getsize(dest)
        except Exception as exc:  # noqa: BLE001
            print(f"! 그림 변환 실패 {src}: {exc}", file=sys.stderr)

    json.dump(mapping, open(map_path, "w", encoding="utf-8"), ensure_ascii=False)
    print(
        f"그림 {len(mapping)}장 JPEG 로 축소 — "
        f"{total_in / 1048576:.1f}MB → {total_out / 1048576:.1f}MB"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
