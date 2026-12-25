#!/usr/bin/env python3
"""exam_classify.py — 문항을 enhance 트리(base 534제목)의 대단원/소단원으로 배정한다.

  python3 scripts/exam_classify.py --all --workers 3

규칙:
- 트리 전체(압축)를 프롬프트에 넣고 문항 15개씩 묶어 분류한다.
- 원문에 이미 분류 표기가 있으면 LLM 은 트리 이름으로 정규화만 한다.
- confidence < 0.6 이거나 애매하면 **기타** (사용자 지시: 모르면 기타).

출력: exam/classified/<item_id>.json  {division, topic, subtopic, confidence, reason}
"""
import argparse
import json
import os
import pathlib
import re
import sys
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

ROOT = pathlib.Path(__file__).resolve().parent.parent
ITEMS = ROOT / "exam" / "items"
TREE = ROOT / "exam" / "tree.json"
OUT = ROOT / "exam" / "classified"
ENDPOINT = os.environ.get("CM_API_URL", "https://api.commandcode.ai/provider/v1/chat/completions")
MODEL = os.environ.get("FM_MODEL", "deepseek/deepseek-v4.1-flash")
EFFORT = os.environ.get("FM_EFFORT", "high")
KEY = os.environ.get("COMMANDCODE_API_KEY", "")
GROUP = int(os.environ.get("FM_CLASSIFY_GROUP", "15"))
DEFAULT_OTHER = "기타"

SYSTEM = """너는 한국 가정의학과 전문의 교재의 분류 편집자다.
주어진 문항들을 아래 분류 트리의 (대단원, 소단원)에 배정한다.

규칙:
- 반드시 트리에 있는 이름을 그대로 쓴다. 새 이름을 만들지 않는다.
- 확실하지 않으면 division="기타", topic="기타", subtopic=null, confidence<=0.4 로 둔다.
  억지로 끼워 넣지 않는다.
- 원문에 분류 표기(예: "분류 : 가정의학과 - 가정의학 윤리")가 있으면 그 뜻을 우선하고
  이름만 트리 표기로 정규화한다.
- 출력은 JSON 하나. 설명 없이.

{"items":[{"id":"2020-exam-14","division":"내분비","topic":"갑상선 질환",
"subtopic":"갑상선 기능항진증","confidence":0.9,"reason":"그레이브스병 치료 선택"}]}"""


def tree_prompt():
    data = json.loads(TREE.read_text(encoding="utf-8"))
    lines = []
    for d in data["divisions"]:
        topics = "; ".join(t["topic"] for t in d["topics"])
        lines.append(f"[{d['division']}] {topics}")
    return "\n".join(lines)


def call_llm(prompt, retries=3):
    body = {"model": MODEL,
            "messages": [{"role": "system", "content": SYSTEM},
                         {"role": "user", "content": prompt}],
            "max_tokens": 4000, "temperature": 0, "reasoning_effort": EFFORT}
    data = json.dumps(body).encode()
    last = None
    for attempt in range(retries):
        req = urllib.request.Request(ENDPOINT, data=data,
            headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json",
                     "User-Agent": "curl/8.5.0"})
        try:
            with urllib.request.urlopen(req, timeout=240) as r:
                j = json.loads(r.read())
            return j["choices"][0]["message"].get("content") or ""
        except urllib.error.HTTPError as e:
            last = f"HTTP {e.code} {e.read()[:200]!r}"
        except Exception as e:  # noqa: BLE001
            last = f"{type(e).__name__}: {e}"
        time.sleep(3 * (attempt + 1))
    raise RuntimeError(last)


def strip_fence(s):
    s = s.strip()
    if s.startswith("```"):
        s = re.sub(r"^```[a-zA-Z]*\n?", "", s)
        s = re.sub(r"\n?```$", "", s)
    return s.strip()


def brief(it):
    opts = " / ".join((it.get("options") or [])[:5])
    stem = (it.get("stem") or "").replace("\n", " ")
    return f"- id={it['id']}\n  stem: {stem[:400]}\n  options: {opts[:300]}"


def classify_group(group, tree_text):
    body = "\n".join(brief(it) for it in group)
    prompt = f"=== 분류 트리 ===\n{tree_text}\n\n=== 문항 ===\n{body}"
    raw = strip_fence(call_llm(prompt))
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", raw, re.S)
        data = json.loads(m.group(0)) if m else {"items": []}
    return data.get("items", [])


def load_items():
    items = []
    for p in sorted(ITEMS.glob("*/*.json")):
        items.append(json.loads(p.read_text(encoding="utf-8")))
    return items


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--workers", type=int, default=3)
    ap.add_argument("--limit", type=int, default=0)
    args = ap.parse_args()
    if not KEY:
        sys.exit("COMMANDCODE_API_KEY 가 없다")

    OUT.mkdir(parents=True, exist_ok=True)
    tree_text = tree_prompt()
    items = load_items()
    todo = [it for it in items if not (OUT / f"{it['id']}.json").exists()]
    if args.limit:
        todo = todo[:args.limit]
    print(f"대상 {len(todo)}문항 (전체 {len(items)}) · group={GROUP}", flush=True)

    groups = [todo[i:i + GROUP] for i in range(0, len(todo), GROUP)]
    done = 0
    errors = 0
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(classify_group, g, tree_text): g for g in groups}
        for fut in as_completed(futs):
            g = futs[fut]
            try:
                res = fut.result()
                by_id = {r.get("id"): r for r in res}
                for it in g:
                    r = by_id.get(it["id"])
                    if not r or (r.get("confidence") or 0) < 0.6 or not r.get("division"):
                        r = {"id": it["id"], "division": DEFAULT_OTHER, "topic": DEFAULT_OTHER,
                             "subtopic": None, "confidence": r.get("confidence") if r else 0,
                             "reason": (r or {}).get("reason", "분류 불확실")}
                    r.setdefault("subtopic", None)
                    (OUT / f"{it['id']}.json").write_text(
                        json.dumps(r, ensure_ascii=False, indent=1), encoding="utf-8")
                done += len(g)
                print(f"  {done}/{len(todo)}", flush=True)
            except Exception as e:  # noqa: BLE001
                errors += 1
                print(f"!! group {g[0]['id']}~: {e}", flush=True)
    print(f"완료 {done} · 실패그룹 {errors}", flush=True)


if __name__ == "__main__":
    main()
