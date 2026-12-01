#!/usr/bin/env python3
"""merge_fresh_base.py — docx 로 새로 뽑은 뼈대 위에, 손으로 덧붙인 줄을 되돌려 넣는다.

`build_base.py --force` 는 docx 내용으로만 다시 쓰므로 야간 병합·손입력으로 붙은
줄이 사라진다. 이 스크립트는 **새 뼈대를 기준**으로 삼아, 기존 파일에만 있는 줄을
그 줄이 따라붙어 있던 줄 **바로 뒤에** 되돌려 넣는다.

  python3 scripts/merge_fresh_base.py --fresh /tmp/fresh base/*.md
  python3 scripts/merge_fresh_base.py --fresh /tmp/fresh --dry base/*.md

'기존에만 있는 줄' 판정
  기존 base 의 줄은 두 종류다. ⑴ docx 에서 옮긴 줄(변환 버그로 뭉개졌거나 레벨이
  틀린 것) ⑵ 사람·야간 LLM 이 덧붙인 줄. ⑴ 은 새 뼈대가 이미 제대로 담고 있으니
  버리고 ⑵ 만 되돌려 넣는다. 판정은 단어 겹침 — 기존 줄의 단어가 새 파일 어딘가에
  90% 이상 있으면 ⑴, 그보다 적으면 ⑵.
"""

from __future__ import annotations

import argparse
import re
from pathlib import Path

HEAD = re.compile(r"^(#{2,5})\s+(.+?)\s*$")
PREFIX = re.compile(r"^[\s\-*#>]+")
FRONT = re.compile(r"^[a-zA-Z_]+:\s")
WORD = re.compile(r"[A-Za-z][A-Za-z0-9+₂₃₄\-]{1,}|[가-힣]{2,}|\d+(?:[.,]\d+)?")

COVER = 0.9


def key(title: str) -> str:
    return re.sub(r"\s+", "", PREFIX.sub("", title))


def norm(line: str) -> str:
    return re.sub(r"\s+", " ", PREFIX.sub("", line)).strip()


def words(text: str) -> set[str]:
    return {m.group(0).lower() for m in WORD.finditer(text)}


def parse(lines: list[str]) -> tuple[list[str], list[tuple[str, int, list[str]]]]:
    front: list[str] = []
    out: list[tuple[str, int, list[str]]] = []
    title, level, body = "", 0, []
    seen = False
    for line in lines:
        match = HEAD.match(line)
        if match:
            seen = True
            if title:
                out.append((title, level, body))
            title, level, body = match.group(2).strip(), len(match.group(1)), []
            continue
        if not seen and (line.strip() == "---" or FRONT.match(line)):
            front.append(line)
            continue
        if title:
            body.append(line.rstrip())
    if title:
        out.append((title, level, body))
    return front, out


def merge(fresh_path: Path, current_path: Path) -> tuple[str, list[str], int]:
    fresh_lines = fresh_path.read_text(encoding="utf-8").split("\n")
    cur_lines = current_path.read_text(encoding="utf-8").split("\n")
    front, fresh_secs = parse(fresh_lines)
    _, cur_secs = parse(cur_lines)

    fresh_norms = {norm(line) for line in fresh_lines if norm(line)}
    fresh_words = words("\n".join(fresh_lines))

    # 기존 파일에서 '새 뼈대에 없는 줄' 만, (앵커, 줄) 로 모은다.
    # 앵커 = 그 줄 바로 앞에 있던 줄의 정규화 글자(새 파일에서 찾아 뒤에 붙인다).
    extras: dict[str, list[tuple[str, str]]] = {}
    order: list[str] = []
    prev_known = ""
    dropped = 0
    for title, level, body in cur_secs:
        k = key(title)
        if k not in {key(t) for t, _, _ in fresh_secs}:
            if level >= 4 and prev_known:
                k = prev_known
            else:
                order.append(k)
        else:
            prev_known = k

        anchor = ""
        for line in body:
            n = norm(line)
            if not n:
                continue
            own = words(line)
            keep = n not in fresh_norms and not (
                own and len(own & fresh_words) / len(own) >= COVER
            )
            if keep:
                extras.setdefault(k, []).append((anchor, line))
            else:
                dropped += 0
                anchor = n

    notes: list[str] = []
    moved = appended = 0
    out: list[str] = list(front)

    for title, level, body in fresh_secs:
        k = key(title)
        block = list(body)
        pending = extras.pop(k, [])
        if pending:
            # 앵커가 block 안에 있으면 그 뒤에, 없으면 블록 끝에 넣는다
            grouped: dict[str, list[str]] = {}
            for anchor, line in pending:
                grouped.setdefault(anchor, []).append(line)
            tail: list[str] = []
            for anchor, lines in grouped.items():
                index = None
                if anchor:
                    for i, line in enumerate(block):
                        if norm(line) == anchor:
                            index = i
                if index is None:
                    tail.extend(lines)
                else:
                    # 앵커 줄의 하위 항목 사이로 넣는다(들여쓰기 유지)
                    depth = len(block[index]) - len(block[index].lstrip())
                    indent = " " * (depth + 2)
                    block[index + 1 : index + 1] = [indent + line.lstrip() for line in lines]
                    moved += len(lines)
            if tail:
                block.extend(tail)
                moved += len(tail)
            notes.append(f"    · {title}: 기존 줄 {len(pending)}개")

        out.extend(["", f"{'#' * level} {title}", ""] + block)

    for k in order:
        pending = extras.pop(k, [])
        if not pending:
            continue
        orig = next((t for t, _, _ in cur_secs if key(t) == k), k)
        out.extend(["", f"### {orig}", ""] + [line for _, line in pending])
        appended += 1
        notes.append(f"    + {orig}: 새 뼈대에 없어 끝에 붙임 ({len(pending)}줄)")

    text = "\n".join(out).rstrip("\n") + "\n"
    text = re.sub(r"\n{3,}", "\n\n", text)
    notes.insert(0, f"기존 줄 {moved}개 되돌림 · 소제목 {appended}개 추가")
    return text, notes, moved


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--fresh", required=True)
    ap.add_argument("--dry", action="store_true")
    ap.add_argument("files", nargs="+")
    args = ap.parse_args()

    fresh_dir = Path(args.fresh)
    for name in args.files:
        path = Path(name)
        fresh_path = fresh_dir / path.name
        if not fresh_path.exists():
            print(f"  ! {path.name}: 새 파일 없음 — 건너뜀")
            continue
        text, notes, moved = merge(fresh_path, path)
        print(f"  {path.name}: " + notes[0])
        for line in notes[1:]:
            print(line)
        if not args.dry and moved >= 0:
            path.write_text(text, encoding="utf-8")


if __name__ == "__main__":
    main()
