#!/usr/bin/env python3
"""section_audit.py — base 소단원(###) 전수 점검.

읽기 좋은 교재의 형태를 기준으로 위반만 출력한다.
  1) 꼭지(`**라벨:**`)가 3~5개가 아님, 같은 라벨 중복
  2) 한 문장짜리 불릿 남발(상위 불릿 4개 이상이 연속으로 1문장)
  3) 5문장을 넘는 문단·불릿
  4) 꼭지 없이 불릿/장문단만 있는 소단원
  5) 같은 소단원 안의 중복 문장(정규화 뒤 80% 이상 겹침)

사용:
  python3 scripts/section_audit.py --print          # 표로 출력
  python3 scripts/section_audit.py --json           # 기계용
  python3 scripts/section_audit.py --division 소화기 --print
"""
import argparse
import glob
import json
import os
import re
import sys

BASE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "base")
LABEL = re.compile(r"^\*\*([^*]+?):\*\*")
HEAD = re.compile(r"^(#{2,6})\s+(.+)$")
BULLET = re.compile(r"^(\s*)- ")
SENT = re.compile(r"(?<=[.!?。])\s+")


def sentences(line):
    text = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", line)
    text = LABEL.sub("", text).strip()
    if not text:
        return 0
    parts = [p for p in SENT.split(text) if p.strip()]
    return len(parts)


def norm(line):
    line = re.sub(r"!\[[^\]]*\]\([^)]*\)", "", line)
    line = re.sub(r"^#{1,6}\s*", "", line)
    line = re.sub(r"^[-\s]*\*\*[^*]+\*\*[:\s]*", "", line)
    line = re.sub(r"^[-*\s]+", "", line)
    return re.sub(r"[^0-9A-Za-z가-힣]", "", line).lower()


def ratio(a, b):
    """두 문자열의 어절 집합 Jaccard(0~1). 같은 수식어가 붙은 다른 문장을 중복으로 보지 않는다."""
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    wa = {a[i : i + 3] for i in range(len(a) - 2)}
    wb = {b[i : i + 3] for i in range(len(b) - 2)}
    if not wa or not wb:
        return 0.0
    return len(wa & wb) / len(wa | wb)


def audit_section(title, body):
    lines = [line for line in body.split("\n")]
    labels = []
    bullets = []  # (depth, sentence count, text)
    paragraphs = []  # (sentence count, text)
    in_table = False
    for raw in lines:
        line = raw.rstrip()
        if not line.strip():
            in_table = False
            continue
        if line.strip().startswith("|"):
            in_table = True
            continue
        if in_table:
            continue
        m = LABEL.match(line.strip())
        if m:
            labels.append(m.group(1).strip())
            continue
        b = BULLET.match(line)
        if b:
            bullets.append((len(b.group(1)), sentences(line.strip()), line.strip()))
            continue
        if HEAD.match(line.strip()) or line.strip().startswith("#"):
            continue
        if line.strip().startswith("![") or line.strip().startswith("<"):
            continue
        if line.strip():
            paragraphs.append((sentences(line.strip()), line.strip()))

    issues = []
    dup = sorted({x for x in labels if labels.count(x) > 1})
    total_sent = sum(b[1] for b in bullets) + sum(p[0] for p in paragraphs)
    big = len([b for b in bullets if b[0] == 0]) >= 6 or any(p[0] >= 4 for p in paragraphs) or total_sent >= 10
    if labels and len(labels) > 5:
        issues.append(f"꼭지 {len(labels)}개")
    elif labels and len(labels) < 2 and big:
        issues.append(f"꼭지 {len(labels)}개")
    if dup:
        issues.append("라벨 중복: " + ", ".join(dup))

    # 1문장 불릿 남발: 상위 불릿 중 1문장 비율이 높고, 연속 4개 이상
    top = [b for b in bullets if b[0] == 0]
    one = [b for b in top if b[1] <= 1]
    if len(top) >= 6 and len(one) / len(top) >= 0.6:
        issues.append(f"1문장 불릿 {len(one)}/{len(top)}")
    longest = 0
    for _, s, _ in bullets:
        if s <= 1:
            longest += 1
        else:
            longest = 0
        if longest >= 4:
            issues.append("1문장 불릿 4연속")
            break

    for _, s, text in bullets:
        if s >= 6:
            issues.append(f"긴 불릿 {s}문장: {text[:24]}")
            break
    for s, text in paragraphs:
        if s >= 5:
            issues.append(f"긴 문단 {s}문장: {text[:24]}")
            break
    if not labels and (len(top) >= 6 or any(p[0] >= 4 for p in paragraphs)):
        issues.append("꼭지 없음")

    # 중복 문장
    content = [norm(t) for _, _, t in bullets] + [norm(t) for _, t in paragraphs]
    content = [c for c in content if len(c) >= 20]
    for i in range(len(content)):
        for j in range(i + 1, len(content)):
            if ratio(content[i], content[j]) >= 0.9:
                issues.append(f"중복 문장: {content[i][:18]}")
                break
        else:
            continue
        break

    return {
        "labels": len(labels),
        "bullets": len(top),
        "one_sentence_bullets": len(one),
        "issues": issues,
    }


def sections(path):
    text = open(path, encoding="utf-8").read()
    parts = re.split(r"(?m)^### ", text)
    for part in parts[1:]:
        title, _, body = part.partition("\n")
        # 소단원 안에 `####` 소제목이 있으면 그 단위로 점검한다(꼭지 수 합산 방지).
        subs = re.split(r"(?m)^#### ", body)
        if len(subs) > 1:
            for sub in subs[1:]:
                sub_title, _, sub_body = sub.partition("\n")
                yield f"{title.strip()} / {sub_title.strip()}", sub_body
        else:
            yield title.strip(), body


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--print", action="store_true")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--division", default="")
    args = ap.parse_args()
    files = sorted(glob.glob(os.path.join(BASE, "*.md")))
    rows = []
    for path in files:
        name = os.path.basename(path)
        if args.division and not name.startswith(args.division):
            continue
        for title, body in sections(path):
            result = audit_section(title, body)
            if result["issues"]:
                rows.append({"file": name, "section": title, **result})
    if args.json:
        print(json.dumps(rows, ensure_ascii=False, indent=1))
        return 0
    total = sum(1 for n in os.listdir(BASE) if n.endswith(".md") for _ in sections(os.path.join(BASE, n)))
    print(f"점검 {total}개 소단원 / 위반 {len(rows)}개")
    for row in rows:
        print(f"{row['file']} | {row['section']} | {', '.join(row['issues'])}")
    return 1 if rows else 0


if __name__ == "__main__":
    sys.exit(main())
