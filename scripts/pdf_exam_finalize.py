#!/usr/bin/env python3
"""pdf_exam_finalize.py — 기출 PDF 한 번 인쇄본에
   · 북마크(아웃라인)
   · 목차 쪽의 쪽 번호
   · 쪽 번호·러닝헤드
를 한 번에 심는다. Chrome 재인쇄 없이 한 패스로 끝낸다.

usage: pdf_exam_finalize.py <pdf> <outline.json> "<book title>"
"""
from __future__ import annotations

import json
import os
import sys

import pymupdf

KOREAN_FONTS = [
    "/usr/share/fonts/truetype/nanum/NanumGothic.ttf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    os.path.expanduser("~/.fonts/NanumGothic.ttf"),
]
MUTED = (0.38, 0.37, 0.35)
RIGHT_MARGIN_PT = 15 * 72 / 25.4


def find_font() -> str | None:
    for path in KOREAN_FONTS:
        if os.path.exists(path):
            return path
    return None


def locate_pages(doc, items):
    toc = []
    resolved = []
    cursor = 0
    last_level = 1
    for item in items:
        title = " ".join(str(item.get("title", "")).split())
        marker = " ".join(str(item.get("marker", "")).split())
        page = None
        if marker:
            for pno in range(cursor, doc.page_count):
                if marker in doc[pno].get_text():
                    page = pno
                    break
        if page is None and title:
            for pno in range(cursor, doc.page_count):
                lines = [line.strip() for line in doc[pno].get_text().split("\n")]
                if title in lines:
                    page = pno
                    break
        if page is None:
            continue
        level = int(item.get("level") or 1)
        level = max(1, min(level, last_level + 1))
        last_level = level
        toc.append([level, title or marker, page + 1])
        resolved.append({"level": level, "title": title, "page": page + 1})
        cursor = page
    return toc, resolved


def stamp_toc_numbers(page, resolved):
    """목차 쪽(1-based 2)의 빈 쪽 번호 자리에 숫자를 찍는다."""
    if not resolved:
        return 0
    text = page.get_text()
    if "목차" not in text:
        return 0
    helv = pymupdf.Font("helv")
    right_x = page.rect.width - RIGHT_MARGIN_PT
    cursor_y = 0.0
    stamped = 0
    for entry in resolved:
        title = entry["title"]
        if not title:
            continue
        matches = page.search_for(title)
        candidates = [r for r in matches if r.y0 >= cursor_y - 1.0]
        if not candidates:
            candidates = matches
        if not candidates:
            continue
        rect = min(candidates, key=lambda r: (r.y0, r.x0))
        cursor_y = max(cursor_y, rect.y0)
        label = str(entry["page"])
        size = 8.8 if entry["level"] == 1 else 8.2
        width = helv.text_length(label, fontsize=size)
        x = right_x - width
        # title bounding box bottom minus descender; align with row baseline
        y = rect.y1 - 1.7
        page.insert_text((x, y), label, fontname="helv", fontsize=size, color=MUTED)
        stamped += 1
    return stamped


def decorate(doc, toc, book_title, font_path):
    chapters = [(title, page) for level, title, page in toc if level == 1]
    first_chapter = chapters[0][1] if chapters else 1
    font = None
    if font_path:
        try:
            font = pymupdf.Font(fontfile=font_path)
        except Exception:
            font = None

    def right_x(text, size, width):
        if not font:
            return 0.0
        return width - RIGHT_MARGIN_PT - font.text_length(text, fontsize=size)

    for index, page in enumerate(doc):
        number = index + 1
        if number == 1:
            continue
        width, height = page.rect.width, page.rect.height
        label = str(number)
        helv = pymupdf.Font("helv")
        lw = helv.text_length(label, fontsize=8)
        page.insert_text((width / 2 - lw / 2, height - 26), label, fontname="helv", fontsize=8, color=MUTED)
        if number < first_chapter or not font:
            continue
        current = ""
        for title, start in chapters:
            if start <= number:
                current = title
        try:
            page.insert_font(fontname="book", fontfile=font_path)
        except Exception:
            continue
        page.insert_text((42, 34), current, fontname="book", fontsize=7.5, color=MUTED)
        page.insert_text((right_x(book_title, 7.5, width), 34), book_title, fontname="book", fontsize=7.5, color=MUTED)


def main() -> int:
    if len(sys.argv) < 4:
        print("usage: pdf_exam_finalize.py <pdf> <outline.json> <book title>", file=sys.stderr)
        return 2
    pdf_path, spec_path, book_title = sys.argv[1], sys.argv[2], sys.argv[3]
    items = json.load(open(spec_path, encoding="utf-8")).get("items", [])
    doc = pymupdf.open(pdf_path)
    toc, resolved = locate_pages(doc, items)
    if not toc:
        print("! 북마크할 제목을 찾지 못했다", file=sys.stderr)
        return 0
    stamped = 0
    if doc.page_count > 1:
        stamped = stamp_toc_numbers(doc[1], resolved)
    doc.set_toc(toc)
    font_path = find_font()
    decorate(doc, toc, book_title, font_path)

    tmp = f"{pdf_path}.tmp"
    doc.save(tmp, garbage=3, deflate=True)
    doc.close()
    os.replace(tmp, pdf_path)
    print(f"북마크 {len(toc)}개 · 목차 쪽번호 {stamped}개 · 쪽번호/러닝헤드 {'적용' if font_path else '쪽번호만'} → {os.path.basename(pdf_path)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
