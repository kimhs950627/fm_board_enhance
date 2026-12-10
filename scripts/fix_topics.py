#!/usr/bin/env python3
"""fix_topics.py — exam/classified 의 소단원(topic) 이름을 tree.json 의 정본에 맞춘다.

증상: 분류 모델이 소단원 이름을 문항 내용까지 붙여 길게 쓰거나, 번호·괄호를 덧붙여
      같은 소단원이 '고혈압', '고혈압(1) 진단', '고혈압(1) 진단)' 처럼 갈라진다.
      → 과목별 필터에 중복 소단원이 보인다.

원칙
  - 정본은 exam/tree.json 의 대단원별 topic 목록이다.
  - 이름이 정확히 같으면 그대로 둔다.
  - 공백·괄호·번호를 지운 뒤 접두/포함 관계로 유일하게 정본 하나에 붙으면 그 이름으로 바꾼다.
  - 그래도 애매하면 바꾸지 않고 보고한다(추측으로 덮지 않는다).

  python3 scripts/fix_topics.py --dry-run   # 무엇이 바뀔지 보기
  python3 scripts/fix_topics.py             # 적용
"""
import glob
import json
import re
import sys
from collections import Counter, defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TREE = ROOT / "exam" / "tree.json"
CLASSIFIED = ROOT / "exam" / "classified"

# 정규화로도 붙지 않는 것만 명시적으로 적는다.
ALIAS = {
    "가정의학": {
        "가정의학 연구": "근거중심의학 / 가정의학 연구",
        "근거중심의학": "근거중심의학 / 가정의학 연구",
        "비만": "건강 증진의 주요 영역 / 영양 / 비만",
        "영양": "건강 증진의 주요 영역 / 영양 / 비만",
        "건강 증진의 주요 영역 / 비만": "건강 증진의 주요 영역 / 영양 / 비만",
    },
    "혈액종양": {
        "골수증식성 질환": "적혈구 증가증 / 골수증식성 질환",
    },
    "정형외과": {
        "섬유근통증후군": "섬유근통 (Fibromyalgia, FM)",
        "섬유근통 증후군": "섬유근통 (Fibromyalgia, FM)",
    },
    "호흡기": {
        "호산구 폐침윤": "과민성 폐렴 / 호산구 폐침윤",
    },
}


def norm(value):
    return re.sub(r"[\s\-_·/,.()\[\]{}<>0-9]+", "", str(value or "")).lower()


def load_canon():
    tree = json.loads(TREE.read_text(encoding="utf-8"))
    return {d["division"]: [t["topic"] for t in d["topics"]] for d in tree["divisions"]}


def pick(division, topic, canon, aliases):
    names = canon.get(division, [])
    if topic in names:
        return topic
    if topic in aliases.get(division, {}):
        return aliases[division][topic]

    key = norm(topic)
    if not key:
        return None
    # 정규화 후 같은 이름
    same = [c for c in names if norm(c) == key]
    if len(same) == 1:
        return same[0]

    # 접두 관계 — 가장 긴 정본
    prefix = [c for c in names if norm(c) and (key.startswith(norm(c)) or norm(c).startswith(key))]
    if prefix:
        return max(prefix, key=lambda c: len(norm(c)))

    # 포함 관계 — 유일할 때만
    inside = [c for c in names if norm(c) and key in norm(c)]
    if len(inside) == 1:
        return inside[0]
    return None


def main():
    dry = "--dry-run" in sys.argv
    canon = load_canon()
    moves = Counter()
    changed = []
    unresolved = []

    for file in sorted(glob.glob(str(CLASSIFIED / "*.json"))):
        data = json.loads(Path(file).read_text(encoding="utf-8"))
        division = data.get("division") or "기타"
        topic = data.get("topic") or ""
        new = pick(division, topic, canon, ALIAS)
        if new == topic or not new:
            if new is None and topic:
                unresolved.append((data.get("id"), division, topic))
            continue
        moves[(division, topic, new)] += 1
        data["topic"] = new
        changed.append((file, data))
        if not dry:
            Path(file).write_text(json.dumps(data, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")

    for (division, old, new), count in sorted(moves.items()):
        print(f"{division}: {old!r} → {new!r}  ({count}건)")
    print(f"\n{'[dry-run] ' if dry else ''}변경 {sum(moves.values())}건 · 파일 {len(changed)}개")
    if unresolved:
        print(f"\n애매해서 남긴 topic {len(unresolved)}건:")
        for item in unresolved[:40]:
            print("  ", item)


if __name__ == "__main__":
    main()
