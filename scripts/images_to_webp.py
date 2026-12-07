#!/usr/bin/env python3
"""images_to_webp.py — exam/images 를 WebP 로 바꿔 Pages 업로드 크기를 줄인다.

  python3 scripts/images_to_webp.py            # 변환 + png 삭제
  python3 scripts/images_to_webp.py --keep     # png 유지(디버깅)

문항 JSON 의 images[] 경로도 .webp 로 함께 고친다.
"""
import argparse
import json
import pathlib

from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent
IMAGES = ROOT / "exam" / "images"
ITEMS = ROOT / "exam" / "items"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--keep", action="store_true")
    ap.add_argument("--quality", type=int, default=72)
    args = ap.parse_args()

    n = 0
    for png in IMAGES.rglob("*.png"):
        webp = png.with_suffix(".webp")
        try:
            im = Image.open(png).convert("RGB")
            im.save(webp, "WEBP", quality=args.quality, method=4)
            if not args.keep:
                png.unlink()
            n += 1
        except Exception as e:  # noqa: BLE001
            print("!!", png.name, e)

    fixed = 0
    for jf in ITEMS.glob("*/*.json"):
        it = json.loads(jf.read_text(encoding="utf-8"))
        imgs = it.get("images") or []
        if not imgs:
            continue
        new = [i[:-4] + ".webp" if i.endswith(".png") else i for i in imgs]
        if new != imgs:
            it["images"] = new
            jf.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
            fixed += 1
    print(f"webp {n}장 · 문항 {fixed}건 경로 갱신")


if __name__ == "__main__":
    main()
