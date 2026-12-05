#!/usr/bin/env python3
"""normalize_hierarchy.py — 평평하게 늘어선 base 불릿에서 숨은 소단원을 끌어올린다.

문서 안에서 '- 병명' 줄 바로 아래에 들여쓴 '- 설명' 줄이 여러 개 붙어 있으면
그 병명은 사실 소단원 제목이다. '1) …' 처럼 번호로만 구분한 묶음도 마찬가지다.
이 스크립트는 그런 줄을 **지금 들어 있는 제목보다 한 단계 깊은 제목**으로 승격한다.

원칙
  1) 글자는 그대로 둔다. '#' 만 추가되고 공백만 바뀐다.
  2) 승격 레벨은 고정이 아니다. 현재 소단원이 '###' 이면 '####', '####' 이면 '#####'.
     (예전에는 무조건 '###' 을 붙여서 부모와 같은 레벨이 되고, 자식이 부모 밖으로
      튀어나가 섹션 소속이 뒤바뀌었다.)
  3) 승격은 '###' 아래에서만 한다. '##' 대단원 머리말 바로 밑은 건드리지 않는다.
  4) 자식이 2개 이상일 때만 승격한다(내용 없는 빈 제목을 만들지 않는다).
  5) 결과에 '자식 없는 제목'(고아 제목)이 새로 생기면 그 파일은 건드리지 않는다.

  python3 scripts/normalize_hierarchy.py            # 전체 base
  python3 scripts/normalize_hierarchy.py --dry-run  # 미리보기만
"""

from __future__ import annotations

import glob
import re
import sys

BOLD = re.compile(r"^\*\*.*\*\*")
HEADING = re.compile(r"^(#{1,6})\s+(.+)$")
NUMBERED = re.compile(r"^(\d+[).]|[①②③④⑤⑥⑦⑧⑨⑩])\s*(\S.*)$")
MIN_LEVEL = 3   # 승격은 소단원(###) 아래에서만
PROMOTE_UNDER = 5  # 제목이 5단계(#####) 이상이면 더 올리지 않는다(멱등성)


def tokens(text: str) -> list[str]:
    """'#'·불릿 기호·공백을 지운 단어 목록. 승격 전후가 같아야 한다.

    '- 1) 박출률' 이 '##### 1) 박출률' 로 바뀌면 첫 글머리 기호가 하나 줄어드는데,
    두 토큰이 같아지도록 머리표를 **반복해서** 걷어낸다.
    """
    clean = re.sub(r"^#{1,6}\s*", "", text, flags=re.M)
    clean = re.sub(r"^[ \t]*(?:[-*+]|\d+[).])\s*", "", clean, flags=re.M)
    # '- 1) …' 처럼 머리표가 겹친 줄은 남은 머리표도 한 번 더 걷어낸다
    clean = re.sub(r"^[ \t]*(?:[-*+]|\d+[).])\s*", "", clean, flags=re.M)
    clean = clean.replace("**", "")
    return clean.split()


def heading_level(line: str) -> int:
    m = HEADING.match(line.strip())
    return len(m.group(1)) if m else 0


def is_label(line: str) -> tuple[bool, str]:
    """소단원 제목 후보인가? (짧은 병명 줄, 콜론 없음)

    증상 나열('체중 증가, 정서 불안')이나 문장은 제목이 아니다.
    쉼표가 있으면 목록으로 본다.
    """
    t = line.strip()
    bare = re.sub(r"^-\s*", "", t)
    bare = re.sub(r"^\d+\)\s*", "", bare)
    if not bare or len(bare) > 32:
        return False, ""
    if any(ch in bare for ch in ("：", ":", "→", "⇒", ">", "|", ",")):
        return False, ""
    if bare.endswith((".", ",", "?", "!")):
        return False, ""
    if BOLD.match(bare):
        return False, ""
    # 번호 라벨("1) …") 또는 불릿 라벨("- …")
    if re.match(r"^\d+\)\s*\S", t) or t.startswith("- "):
        return True, bare
    return False, ""


def orphan_headings(text: str) -> list[str]:
    """본문도 자식 제목도 없는 제목들 — 껍데기 제목."""
    lines = text.split("\n")
    bad: list[str] = []
    for i, line in enumerate(lines):
        m = HEADING.match(line.strip())
        if not m:
            continue
        level = len(m.group(1))
        j = i + 1
        has_body = False
        while j < len(lines):
            hm = HEADING.match(lines[j].strip())
            if hm:
                if len(hm.group(1)) <= level:
                    break
                has_body = True  # 자식 제목이 있으면 껍데기가 아니다
                break
            if lines[j].strip():
                has_body = True
                break
            j += 1
        if not has_body:
            bad.append(m.group(2).strip())
    return bad


def _children_of(lines: list[str], start: int) -> tuple[list[str], int]:
    """start 다음에 이어지는 들여쓴 자식 줄들을 모은다."""
    j = start + 1
    children: list[str] = []
    while j < len(lines) and (lines[j].startswith("  ") or not lines[j].strip()):
        if lines[j].strip():
            children.append(lines[j])
        j += 1
    return children, j


def _numbered_body(lines: list[str], start: int) -> tuple[int, int]:
    """번호 라벨(start) 뒤에 이어지는 본문 줄 수와 끝 위치.

    자식은 '들여쓴 줄'과 '같은 깊이의 이어지는 불릿' 둘 다该한다.
    '- 1) 진단' 다음에 들여쓰기 없는 '- …' 줄이 여러 개 오는 경우가 흔하다.
    """
    end = start + 1
    body = 0
    while end < len(lines):
        nxt = lines[end]
        if HEADING.match(nxt.strip()):
            break
        # 새 번호 라벨이 나오면 이 묶음은 끝난다
        if NUMBERED.match(nxt):
            break
        if nxt.strip():
            body += 1
        end += 1
    return body, end


def normalize(text: str) -> tuple[str, int]:
    lines = text.split("\n")
    out: list[str] = []
    promoted = 0
    stack: list[int] = []  # 지금 열려 있는 제목 레벨들
    i = 0
    while i < len(lines):
        line = lines[i]

        # 제목을 만나면 스택을 갱신하고 그대로 둔다
        level = heading_level(line)
        if level:
            while stack and stack[-1] >= level:
                stack.pop()
            stack.append(level)
            out.append(line)
            i += 1
            continue

        # 승격은 소단원(###) 또는 그 자식(####)에서만 한다.
        # ##### 아래는 더 올리지 않는다 — 두 번 돌려도 결과가 같아야 한다.
        if stack and MIN_LEVEL <= stack[-1] < PROMOTE_UNDER:
            child_level = stack[-1] + 1
            if not line.startswith(" "):
                # (a) 들여쓴 자식이 2개 이상인 불릿/번호 라벨
                ok, label = is_label(line)
                if ok:
                    children, j = _children_of(lines, i)
                    if len(children) >= 2:
                        out.append("")
                        out.append(f"{'#' * child_level} {label}")
                        out.append("")
                        for child in children:
                            out.append(child[2:] if child.startswith("  ") else child)
                        promoted += 1
                        i = j
                        continue

                # (b) 번호 라벨 + 뒤따르는 본문 2줄 이상
                if NUMBERED.match(line):
                    body, end = _numbered_body(lines, i)
                    if body >= 2:
                        out.append("")
                        # 번호는 내용의 일부이므로 제목에 그대로 둔다(글자 보존)
                        out.append(f"{'#' * child_level} {line.strip()}")
                        out.append("")
                        out.extend(lines[i + 1:end])
                        promoted += 1
                        i = end
                        continue

        out.append(line)
        i += 1

    return "\n".join(out), promoted


def main() -> int:
    # Windows 콘솔(cp949)에서도 한글·기호가 깨지지 않게
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        pass
    dry = "--dry-run" in sys.argv
    total = 0
    for path in sorted(glob.glob("base/*.md")):
        text = open(path, encoding="utf-8").read()
        updated, promoted = normalize(text)
        if not promoted:
            continue
        if tokens(text) != tokens(updated):
            print(f"  ! {path}: 글자가 달라져 건너뜀")
            continue
        # 승격이 고아 제목을 새로 만들면 그 파일은 건드리지 않는다
        before = set(orphan_headings(text))
        new_orphans = [t for t in orphan_headings(updated) if t not in before]
        if new_orphans:
            print(f"  ! {path}: 고아 제목이 생겨 건너뜀 → {', '.join(new_orphans[:3])}")
            continue
        total += promoted
        print(f"  {path}: 소단원 {promoted}개 승격")
        if not dry:
            open(path, "w", encoding="utf-8").write(updated)
    print(f"승격 {total}개{' (미리보기)' if dry else ''}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
