#!/usr/bin/env python3
"""build_base.py — 단원별정리 docx 를 base md 로 바꾼다.

base 는 사용자가 기록(note)과 별개로 유지하는 '기본 교재'다. 덧붙이기 전용이라
이미 base 에 있는 소제목은 다시 쓰지 않는다(사용자·LLM 이 덧붙인 줄 보존).
처리한 소제목은 base/_seen.json 에 남겨 다음 실행에서 중복을 막는다.

docx 는 **서식으로** 읽는다. 글자 모양만 보고 추측하지 않는다.
  [분과] / [분과 - 파트]            → 대단원 / 중단원
  굵게 + 글자크기 24 이상(2글자 반) → `##` 소단원
  `<w:tbl>`                        → HTML 표 (<table>)
  `<w:drawing>`                    → base/assets/<대단원>/ 그림 + `![](…)`
  `<w:br/>`                        → 줄바꿈(문단 안의 불릿을 살린다)

  python3 scripts/build_base.py                    # base/*.md 증분 갱신 + base/categories.json
  python3 scripts/build_base.py --force            # docx 내용으로 전부 다시 씀 (손댄 base 는 사라짐)
  python3 scripts/build_base.py --only 호흡기 --force  # 대단원 하나만 다시 씀
"""

from __future__ import annotations

import html
import json
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCX_DIR = ROOT / "fm 보드시험 단원별정리"
BASE_DIR = ROOT / "base"
ASSET_DIR = BASE_DIR / "assets"
CATEGORIES = BASE_DIR / "categories.json"
SEEN = BASE_DIR / "_seen.json"

BLOCK = re.compile(r"<w:tbl>.*?</w:tbl>|<w:p[ >].*?</w:p>", re.S)
TEXT = re.compile(r"<w:t[^>]*>([^<]*)</w:t>")
TOKEN = re.compile(r"<w:t[^>]*>([^<]*)</w:t>|<w:br[^>]*/>|<w:cr[^>]*/>|<w:tab/>", re.S)
ROW = re.compile(r"<w:tr[ >].*?</w:tr>", re.S)
CELL = re.compile(r"<w:tc>.*?</w:tc>", re.S)
SECT = re.compile(r"^\[(.+?)\]$")
# 본문 줄머리: 이 글자로 시작하면 소제목이 아니라 내용이다
CONTENT_PREFIX = re.compile(r"^(●|○|-|:|→|⇒|※|▶|·|\*|\[|[0-9]+[).]|[①-⑳]|\(?[0-9]+\)?\)|>|›|»)")
HEADING_MAX = 90


def text_of(paragraph: str) -> str:
    """문단 하나 → 글자. <w:br/> 는 줄바꿈으로 살린다(문단 안에 불릿이 여러 줄로 눌러 있다)."""
    out: list[str] = []
    for token in TOKEN.finditer(paragraph):
        char, tag = token.group(1), token.group(0)
        if char is not None:
            out.append(html.unescape(char))
        elif tag.startswith(("<w:br", "<w:cr")):
            out.append("\n")
        else:  # <w:tab/>
            out.append("    ")
    return "".join(out)


def plain(paragraph: str) -> str:
    return html.unescape("".join(TEXT.findall(paragraph)))


def is_bold(run_xml: str) -> bool:
    return bool(re.search(r"<w:b(?: w:val=\"(?:1|true)\")?/>", run_xml))


def sizes(xml: str) -> list[int]:
    return [int(v) for v in re.findall(r"<w:sz w:val=\"(\d+)\"", xml)]


def run_texts(paragraph: str) -> list[tuple[str, str]]:
    """(글자, 그 글자의 run XML) 목록. 서식은 글자마다 따로 붙어 있다."""
    pairs: list[tuple[str, str]] = []
    for run in re.finditer(r"<w:r[ >].*?</w:r>", paragraph, re.S):
        chunk = run.group(0)
        body = "".join(TEXT.findall(chunk))
        if body:
            pairs.append((body, chunk))
    return pairs


def heading_of(paragraph: str) -> str | None:
    """소제목 판정 — 굵은 글씨 + 큰 글자(2글자 반)로 시작하는 짧은 줄."""
    text = plain(paragraph).strip()
    if not text or len(text) > HEADING_MAX:
        return None
    if SECT.match(text) or CONTENT_PREFIX.match(text) or "￥" in text or "→" in text or "⇒" in text:
        return None
    if text.endswith((".", "。", "?", ":")):
        return None

    # 문단 전체 서식
    ppr = re.search(r"<w:pPr>.*?</w:pPr>", paragraph, re.S)
    if ppr:
        rpr = re.search(r"<w:rPr>.*?</w:rPr>", ppr.group(0), re.S)
        if rpr:
            p_sizes = sizes(rpr.group(0))
            if is_bold(rpr.group(0)) and p_sizes and min(p_sizes) >= 24:
                return text

    # 첫 글자를 담은 run 의 서식
    pairs = run_texts(paragraph)
    if not pairs:
        return None
    first = next((chunk for body, chunk in pairs if body.strip()), "")
    run_sizes = sizes(first)
    if run_sizes and is_bold(first) and min(run_sizes) >= 24:
        return text
    return None


def table_html(table_xml: str) -> str:
    """docx 표 → HTML 표. gridSpan(가로 병합)과 vMerge(세로 병합)를 살린다."""
    cells_by_pos: dict[tuple[int, int], dict] = {}
    rendered: list[list[dict]] = []

    for r, row_xml in enumerate(ROW.findall(table_xml)):
        row_cells: list[dict] = []
        col = 0
        for cell_xml in CELL.findall(row_xml):
            props = re.search(r"<w:tcPr>.*?</w:tcPr>", cell_xml, re.S)
            props = props.group(0) if props else ""
            span = re.search(r"<w:gridSpan w:val=\"(\d+)\"", props)
            span = int(span.group(1)) if span else 1
            merge = re.search(r"<w:vMerge(?: w:val=\"(\w+)\")?/>", props)
            lines = [
                line.strip()
                for para in BLOCK.findall(cell_xml)
                for line in text_of(para).split("\n")
                if line.strip()
            ]
            text = "<br>".join(html.escape(line) for line in lines)

            while (r, col) in cells_by_pos:
                col += 1

            if merge and (merge.group(1) or "continue") == "continue":
                above = cells_by_pos.get((r - 1, col))
                if above is not None:
                    above["rowspan"] += 1
                    for k in range(span):
                        cells_by_pos[(r, col + k)] = above
                    col += span
                    continue

            cell = {"text": text, "colspan": span, "rowspan": 1}
            for k in range(span):
                cells_by_pos[(r, col + k)] = cell
            row_cells.append(cell)
            col += span

        rendered.append(row_cells)

    if not rendered:
        return ""
    lines = ["<table>"]
    for index, row_cells in enumerate(rendered):
        tag = "th" if index == 0 else "td"
        cells = []
        for cell in row_cells:
            attrs = ""
            if cell["colspan"] > 1:
                attrs += f' colspan="{cell["colspan"]}"'
            if cell["rowspan"] > 1:
                attrs += f' rowspan="{cell["rowspan"]}"'
            cells.append(f"<{tag}{attrs}>{cell['text']}</{tag}>")
        lines.append("<tr>" + "".join(cells) + "</tr>")
    lines.append("</table>")
    return "\n".join(lines)


def drawable_images(paragraph: str) -> list[tuple[str, dict, float]]:
    """그림 (관계 id, 자르기 정보) 목록. 같은 문단에 여러 장이 붙어 있으면 순서대로.

    docx 는 한 장을 잘라 두 번 쓰기도 한다(`<a:srcRect t="15149" b="38140"/>`).
    자르기를 무시하면 같은 그림이 두 번 나오므로, 그림을 실제로 잘라 따로 저장한다.
    """
    found: list[tuple[str, dict, float]] = []
    containers = re.findall(r"<wp:(?:anchor|inline)[ >].*?</wp:(?:anchor|inline)>", paragraph, re.S)
    pieces = containers or [paragraph]
    for piece in pieces:
        rid = re.search(r"r:embed=\"([^\"]+)\"", piece)
        if not rid:
            continue
        crop = {}
        rect = re.search(r"<a:srcRect\b([^/>]*)/>", piece)
        if rect:
            for key, value in re.findall(r"(\w+)=\"(-?\d+)\"", rect.group(1)):
                crop[key] = int(value) / 100000
        # 원본이 보여 주던 폭(EMU → 인치). 작은 사진은 작게 둔다.
        extent = re.search(r"<wp:extent cx=\"(\d+)\"", piece)
        width = round(int(extent.group(1)) / 914400, 2) if extent else 0.0
        found.append((rid.group(1), crop, width))
    return found


def save_media(zf: zipfile.ZipFile, rels: dict[str, str], rid: str, crop: dict, division: str) -> str | None:
    target = rels.get(rid)
    if not target:
        return None
    name = target.split("/")[-1]
    folder = ASSET_DIR / re.sub(r"[\\/:*?\"<>|]", "_", division)
    folder.mkdir(parents=True, exist_ok=True)

    # 잘라 쓴 그림은 자른 결과를 따로 남긴다(image28-b.png 식)
    if any(crop.values()):
        stem, ext = Path(name).stem, Path(name).suffix
        crop_key = "-".join(f"{k}{int(v * 100)}" for k, v in sorted(crop.items()) if v)
        name = f"{stem}-{crop_key}{ext}"

    path = folder / name
    if path.exists():
        return f"assets/{folder.name}/{name}"

    raw = zf.read(f"word/{target}")
    path.write_bytes(raw)
    if not crop:
        return f"assets/{folder.name}/{name}"

    try:
        from PIL import Image

        with Image.open(path) as image:
            width, height = image.size
            left = round(crop.get("l", 0) * width)
            right = width - round(crop.get("r", 0) * width)
            top = round(crop.get("t", 0) * height)
            bottom = height - round(crop.get("b", 0) * height)
            image.crop((left, top, right, bottom)).save(path)
    except Exception as err:  # PIL 이 없거나 그림이 깨졌으면 원본 그대로 둔다
        print(f"  ! 그림 자르기 실패 {name}: {err}", file=sys.stderr)
    return f"assets/{folder.name}/{name}"


MARKERS = {"☞": "→", "➡": "→", "⇒": "→", "★": "·", "☆": "·", "✔": "·", "✓": "·"}


def render_lines(raw_lines: list[str]) -> list[str]:
    """본문 줄들 → 불릿·소제목. 선행 공백 수로 깊이를 정한다.

    원본은 `● 항목` 으로 주제를 세우고 그 아래 `- 세부` 를 늘어놓는다.
    `●` 줄이 짧은 이름표면 `####` 로 세우고, 뒤따르는 `-` 줄을 그 아래로 들인다.
    `1) …` 처럼 번호가 붙은 줄도 `####` 소제목이다.
    """
    out: list[str] = []
    parent_depth: int | None = None  # 바로 위 `●` 이름표의 깊이

    for raw in raw_lines:
        line = "".join(MARKERS.get(ch, ch) for ch in raw.replace("\u00a0", " ").rstrip())
        if not line.strip():
            continue
        lead = len(line) - len(line.lstrip(" "))
        depth = 0 if lead <= 1 else 1 if lead <= 4 else 2
        text = line.strip()

        # 원본 docx 가 '###' 을 소제목 구분자로 써 둔 경우
        pieces = [piece.strip() for piece in re.split(r"\s*###\s*", text) if piece.strip()]
        if len(pieces) > 1:
            out.append("- " + pieces[0].lstrip("● ").strip())
            out.extend("  " * (depth + 1) + "- " + re.sub(r"^[>›»]\s*", "", piece) for piece in pieces[1:])
            parent_depth = None
            continue
        text = pieces[0] if pieces else text

        numbered = re.match(r"^([0-9]+)\)\s*(\S.*)$", text)
        label = re.match(r"^[●○]\s*(\S.*)$", text)
        if numbered and depth == 0:
            out.extend(["", f"#### {numbered.group(1)}) {numbered.group(2)}", ""])
            parent_depth = None
            continue
        if label and depth == 0:
            name = label.group(1).strip()
            # 이름표(짧고 콜론 없음)는 소제목, 문장·수치 기준은 불릿
            plain_label = (
                len(name) <= 40
                and ": " not in name
                and not name.endswith(":")
                and not re.search(r"[<>≤≥%]", name)
                and re.match(r"^[가-힣A-Za-z0-9(]", name)
            )
            if plain_label:
                out.extend(["", f"#### {name}", ""])
                parent_depth = None
            else:
                out.append("- " + name)
                parent_depth = None
            continue

        if re.match(r"^[-*:]\s*|^￥", text):
            body = re.sub(r"^[-*:]\s*", "", text)
            child = parent_depth is not None and depth <= parent_depth
            indent = "  " * (parent_depth + 1 if child else depth)
            out.append(indent + "- " + body)
            continue

        parent_depth = None
        out.append("  " * depth + text)
    return out


def slug(name: str) -> str:
    return re.sub(r"[\\/:*?\"<>|]", "_", name).strip()


def parse_docx(path: Path):
    """docx 하나 → (대단원별 목록, sources). 목록 원소는 ('heading'|'body'|'table'|'image', 값)."""
    sections: dict[str, dict[str, list[tuple[str, list]]]] = {}
    sources: dict[str, list[str]] = {}

    with zipfile.ZipFile(path) as zf:
        xml = zf.read("word/document.xml").decode("utf-8")
        rels_xml = zf.read("word/_rels/document.xml.rels").decode("utf-8")
        rels = dict(re.findall(r"Id=\"([^\"]+)\"[^>]*Target=\"(media/[^\"]+)\"", rels_xml))

        division = part = ""
        heading = ""
        body: list[str] = []

        def flush() -> None:
            nonlocal heading, body
            if division and (heading or body):
                key = heading or "(서두)"
                sections.setdefault(division, {}).setdefault(part, []).append((key, body))
            heading, body = "", []

        for block in BLOCK.findall(xml):
            if block.startswith("<w:tbl"):
                if division:
                    body.append(("table", table_html(block)))
                continue

            text = text_of(block)
            stripped = text.strip()
            if SECT.match(stripped):
                flush()
                division, _, part = (s.strip() for s in SECT.match(stripped).group(1).partition("-"))
                sources.setdefault(division, []).append(path.name)
                continue
            if not division:
                continue

            title = heading_of(block)
            if title:
                flush()
                heading = title
            elif stripped:
                body.extend(("body", line) for line in text.split("\n") if line.strip())

            for rid, crop, width in drawable_images(block):
                saved = save_media(zf, rels, rid, crop, division)
                if saved:
                    body.append(("image", (saved, width)))

        flush()

    return sections, sources


def render_body(items: list, fallback: str = "") -> list[str]:
    """('body'|'table'|'image', 값) 목록 → md 줄."""
    out: list[str] = []
    pending: list[str] = []
    caption = fallback

    def flush_lines() -> None:
        nonlocal pending
        if pending:
            out.extend(render_lines(pending))
            pending = []

    for kind, value in items:
        if kind == "body":
            pending.append(value)
            # 대체텍스트에는 문장이 아니라 '항목 이름'을 쓴다(● 항목 / 1) 항목)
            label = re.match(r"^\s*[●○]\s*(\S.*)$", value) or re.match(r"^\s*[0-9]+\)\s*(\S.*)$", value)
            if label:
                caption = re.sub(r"[:：].*$", "", label.group(1)).strip()
            continue
        flush_lines()
        if kind == "table":
            out.extend(["", value, ""])
        elif kind == "image":
            # 대체텍스트: 바로 앞 항목 이름. 없으면 파일명이 빌드에서 채워진다.
            path, width = value
            alt = caption[:60].replace("[", "").replace("]", "")
            # 원본 docx 가 보여 주던 폭을 쓰되, 두 장을 나란히 놓느라 작아진 사진은 읽히게 키운다
            shown = min(max(width, 3.2), 6.2) if width else 0
            size = f"{{width={shown}in}}" if shown else ""
            out.extend(["", f"![{alt}]({path}){size}", ""])
    flush_lines()
    return out


def append_section(lines: list[str], title: str, block: list[str]) -> None:
    """같은 제목의 섹션이 있으면 그 끝에, 없으면 파일 끝에 붙인다."""
    if not block:
        return
    index = None
    for i, line in enumerate(lines):
        if line.strip() == f"{title}":
            index = i
    if index is None:
        lines.extend(["", title, ""] + block)
        return

    end = index + 1
    while end < len(lines) and not re.match(r"^#{2,4} ", lines[end]):
        end += 1
    while end > index + 1 and not lines[end - 1].strip():
        end -= 1
    lines[end:end] = block


def build(force: bool, only: str | None) -> None:
    BASE_DIR.mkdir(exist_ok=True)
    if not DOCX_DIR.exists():
        raise SystemExit(f"docx 폴더가 없다: {DOCX_DIR}")

    sections, sources = {}, {}
    for path in sorted(DOCX_DIR.glob("*.docx")):
        try:
            found, src = parse_docx(path)
        except (zipfile.BadZipFile, KeyError) as err:
            print(f"  ! {path.name}: 읽지 못함 ({err})", file=sys.stderr)
            continue
        for division, parts in found.items():
            # 권이 겹치는 docx(6권 피부과 등)에서 같은 소제목이 두 번 들어오지 않게 한다
            bucket = sections.setdefault(division, {})
            for part, entries in parts.items():
                existing = {key for key, _ in bucket.setdefault(part, [])}
                bucket[part].extend((key, body) for key, body in entries if key not in existing)
        for division, names in src.items():
            sources.setdefault(division, []).extend(names)

    seen_all: dict[str, list[str]] = {}
    seen = {} if force or only else (json.loads(SEEN.read_text(encoding="utf-8")) if SEEN.exists() else {})

    for division, parts in sections.items():
        if only and division != only:
            continue
        path = BASE_DIR / f"{slug(division)}.md"
        done = set() if (force or only) else set(seen.get(division, []))

        if not path.exists() or force or only:
            lines = [
                "---",
                f"division: {division}",
                f"sources: {', '.join(dict.fromkeys(sources.get(division, [])))}",
                "---",
                "",
            ]
        else:
            lines = path.read_text(encoding="utf-8").rstrip("\n").split("\n")

        added = 0
        for part, entries in parts.items():
            fresh = [(h, b) for h, b in entries if h not in done]
            if not fresh:
                continue

            if part and not any(line.strip() == f"## {part}" for line in lines):
                lines.extend(["", f"## {part}", ""])

            for heading, body in fresh:
                # 이미 같은 제목이 파일에 있으면 다시 넣지 않는다(과거 실행에서 이름이 바뀐 경우)
                title_line = "### 총론" if heading == "(서두)" else f"### {heading}"
                if any(line.strip() == title_line for line in lines):
                    if heading != "(서두)":
                        seen.setdefault(division, []).append(heading)
                    done.add(heading)
                    continue
                # 제목만 바뀌고 내용이 이미 파일에 있으면(과거 변환 결과) 중복으로 넣지 않는다
                existing = {line.strip() for line in lines if line.strip()}
                fresh_lines = [line.strip() for line in render_body(body) if line.strip() and not line.strip().startswith(("#", "<", "!"))]
                if fresh_lines and sum(1 for line in fresh_lines if line in existing) >= len(fresh_lines) * 0.6:
                    if heading != "(서두)":
                        seen.setdefault(division, []).append(heading)
                    done.add(heading)
                    continue
                rendered = render_body(body, "" if heading == "(서두)" else heading)
                title = "총론" if heading == "(서두)" else heading
                block = [f"### {title}", ""] + rendered
                if not rendered and heading != "(서두)":
                    continue
                append_section(lines, block[0], block[2:])
                seen.setdefault(division, []).append(heading)
                done.add(heading)
                added += 1

        # 새로 넣은 소제목이 없으면 파일을 건드리지 않는다(공백 정규화로 diff 가 생기지 않게)
        if added:
            text = "\n".join(lines).rstrip("\n") + "\n"
            text = re.sub(r"\n{3,}", "\n\n", text)
            path.write_text(text, encoding="utf-8")
        seen_all[division] = sorted(set(seen.get(division, [])))
        print(f"  갱신 base/{path.name} (소단원 +{added})")

    if only:
        for division, names in seen.items():
            seen_all.setdefault(division, sorted(set(names)))
        if not any(division == only for division in sections):
            raise SystemExit(f"docx 에서 '{only}' 대단원을 찾지 못했다")

    categories: dict[str, dict[str, list[str]]] = {}
    for division, parts in sections.items():
        bucket = categories.setdefault(division, {})
        for part, entries in parts.items():
            bucket.setdefault(part, []).extend(h for h, _ in entries if h != "(서두)")

    CATEGORIES.write_text(json.dumps(categories, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    SEEN.write_text(json.dumps(seen_all, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    total = sum(len(v) for d in categories.values() for v in d.values())
    print(f"{len(categories)}개 대단원 · 소단원 {total}개 → base/")


if __name__ == "__main__":
    args = sys.argv[1:]
    only = None
    if "--only" in args:
        only = args[args.index("--only") + 1]
    build(force="--force" in args, only=only)
