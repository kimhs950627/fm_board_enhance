#!/usr/bin/env python3
"""taxonomy_from_base.py — base/*.md 의 제목 트리를 분류 정본으로 뽑는다.

출력 exam/tree.json:
{
  "built_from": "base/*.md",
  "divisions": [
    { "division": "소화기",
      "topics": [
        { "topic": "식도 질환", "subtopics": ["GERD", ...] , "lines": 36 }
      ] }
  ],
  "flat": [ {"division":..., "topic":..., "subtopic":...}, ... ]
}

규칙: H3 = 소단원(topic), H4 = 소제목(subtopic), H5 = 그 아래.
"""
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parent.parent
BASE = ROOT / "base"
OUT = ROOT / "exam" / "tree.json"


def main():
    divisions = []
    flat = []
    for md in sorted(BASE.glob("*.md")):
        if md.name.startswith("_"):
            continue
        text = md.read_text(encoding="utf-8")
        div = md.stem
        topics = []
        cur_topic = None
        cur_sub = None
        in_code = False
        for line in text.splitlines():
            if line.startswith("```"):
                in_code = not in_code
                continue
            if in_code:
                continue
            m = re.match(r"^(#{3,5})\s+(.*\S)\s*$", line)
            if not m:
                continue
            level, title = len(m.group(1)), m.group(2).strip()
            if level == 3:
                cur_topic = {"topic": title, "subtopics": []}
                cur_sub = None
                topics.append(cur_topic)
                flat.append({"division": div, "topic": title, "subtopic": None})
            elif level == 4:
                if cur_topic is None:
                    cur_topic = {"topic": "기타", "subtopics": []}
                    topics.append(cur_topic)
                    flat.append({"division": div, "topic": "기타", "subtopic": None})
                sub = title.strip()
                if sub not in cur_topic["subtopics"]:
                    cur_topic["subtopics"].append(sub)
                cur_sub = sub
                flat.append({"division": div, "topic": cur_topic["topic"], "subtopic": sub})
            elif level == 5:
                # H5 는 소제목으로 평탄화하되 부모 표시를 남긴다
                label = title.strip()
                parent = cur_sub or (cur_topic and cur_topic["topic"]) or "기타"
                combo = f"{parent} / {label}" if cur_sub else label
                if cur_topic is None:
                    cur_topic = {"topic": "기타", "subtopics": []}
                    topics.append(cur_topic)
                if combo not in cur_topic["subtopics"]:
                    cur_topic["subtopics"].append(combo)
                flat.append({"division": div, "topic": cur_topic["topic"], "subtopic": combo})
        divisions.append({"division": div, "topics": topics})

    OUT.parent.mkdir(parents=True, exist_ok=True)
    data = {"built_from": "base/*.md", "divisions": divisions, "flat": flat}
    OUT.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    n_topics = sum(len(d["topics"]) for d in divisions)
    n_sub = sum(len(t["subtopics"]) for d in divisions for t in d["topics"])
    print(f"divisions={len(divisions)} topics={n_topics} subtopics={n_sub} flat={len(flat)}")
    print(f"-> {OUT}")


if __name__ == "__main__":
    main()
