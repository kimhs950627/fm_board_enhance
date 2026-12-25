#!/usr/bin/env python3
"""exam_reclass.py — '기타' 로 빠진 문항을 다시 분류한다.

  python3 scripts/exam_reclass.py --workers 6
  python3 scripts/exam_reclass.py --dry

1차 분류에서 confidence 가 낮아 기타가 된 문항만 대상.
소단원(subtopic)까지 지정하도록 요구하고, 그래도 모르면 기타로 남긴다.
그림·해설까지 프롬프트에 넣어 판단 근거를 늘린다.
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
CLS = ROOT / "exam" / "classified"
TREE = ROOT / "exam" / "tree.json"
END = os.environ.get("CM_API_URL", "https://api.commandcode.ai/provider/v1/chat/completions")
MODEL = os.environ.get("FM_MODEL", "deepseek/deepseek-v4.1-flash")
EFFORT = os.environ.get("FM_EFFORT", "high")
KEY = os.environ.get("COMMANDCODE_API_KEY", "")

SYSTEM = """너는 한국 가정의학과 전문의 교재의 분류 편집자다.
문항을 아래 트리의 (대단원, 소단원)에 배정한다. 소단원까지 반드시 고른다.

규칙:
- 트리에 있는 이름을 그대로 쓴다. 새 이름 금지.
- 증상·질환·검사·약물 이름에서 핵심 의학 분야를 먼저 정하고, 그 대단원의 소단원 중 가장 가까운 것을 고른다.
- 정말 어느 대단원에도 속하지 않으면 division="기타", topic="기타", confidence<=0.3.
- 출력은 JSON 하나. 설명 없이.

{"items":[{"id":"...","division":"피부과","topic":"습진성 질환","subtopic":"접촉피부염","confidence":0.85,"reason":"금속 접촉력 + 국소 습진"}]}"""


def tree_prompt():
    data = json.loads(TREE.read_text(encoding="utf-8"))
    lines = []
    for d in data["divisions"]:
        subs = []
        for t in d["topics"]:
            ss = t.get("subtopics") or []
            if ss:
                subs.append(t["topic"] + "(" + ", ".join(ss[:6]) + ")")
            else:
                subs.append(t["topic"])
        lines.append("[" + d["division"] + "] " + " / ".join(subs))
    return "\n".join(lines)


def call(prompt, retries=3):
    body = {"model": MODEL,
            "messages": [{"role": "system", "content": SYSTEM},
                         {"role": "user", "content": prompt}],
            "max_tokens": 3000, "temperature": 0, "reasoning_effort": EFFORT}
    data = json.dumps(body).encode()
    last = ""
    for a in range(retries):
        req = urllib.request.Request(END, data=data,
            headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json",
                     "User-Agent": "curl/8.5.0"})
        try:
            with urllib.request.urlopen(req, timeout=240) as r:
                return json.loads(r.read())["choices"][0]["message"].get("content") or ""
        except Exception as e:  # noqa: BLE001
            last = f"{type(e).__name__}: {e}"
        time.sleep(3 * (a + 1))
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
    hint = ""
    if it.get("images_hint"):
        hint = "\n  그림: " + "; ".join(it["images_hint"])
    ans = ""
    if it.get("answer"):
        ans = "\n  정답: " + str(it["answer"])
    expl = ""
    if it.get("explanation"):
        expl = "\n  해설: " + (it["explanation"] or "")[:200].replace("\n", " ")
    return "- id=" + it["id"] + "\n  stem: " + stem[:500] + "\n  options: " + opts[:300] + hint + ans + expl


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--group", type=int, default=10)
    ap.add_argument("--dry", action="store_true")
    args = ap.parse_args()
    if not KEY and not args.dry:
        sys.exit("COMMANDCODE_API_KEY 가 없다")

    tree_text = tree_prompt()
    targets = []
    for cp in sorted(CLS.glob("*.json")):
        c = json.loads(cp.read_text(encoding="utf-8"))
        if (c.get("division") or "기타") == "기타":
            ip = ITEMS / c["id"].rsplit("-", 1)[0] / (c["id"] + ".json")
            if ip.exists():
                targets.append((cp, json.loads(ip.read_text(encoding="utf-8"))))
    print(f"기타 {len(targets)}건 재분류 · group={args.group}", flush=True)
    if args.dry:
        return

    groups = [targets[i:i + args.group] for i in range(0, len(targets), args.group)]
    changed = still = errors = 0
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {}
        for g in groups:
            body = "\n".join(brief(it) for _, it in g)
            futs[ex.submit(call, "=== 분류 트리 ===\n" + tree_text + "\n\n=== 문항 ===\n" + body)] = g
        for i, fut in enumerate(as_completed(futs), 1):
            g = futs[fut]
            try:
                raw = strip_fence(fut.result())
                try:
                    data = json.loads(raw)
                except json.JSONDecodeError:
                    m = re.search(r"\{.*\}", raw, re.S)
                    data = json.loads(m.group(0)) if m else {"items": []}
                by_id = {r.get("id"): r for r in data.get("items", [])}
                for cp, it in g:
                    r = by_id.get(it["id"])
                    if not r:
                        still += 1
                        continue
                    conf = r.get("confidence") or 0
                    div = r.get("division") or "기타"
                    if div == "기타" or conf < 0.55:
                        still += 1
                        continue
                    r["id"] = it["id"]
                    r["reclassified"] = True
                    cp.write_text(json.dumps(r, ensure_ascii=False, indent=1), encoding="utf-8")
                    changed += 1
            except Exception as e:  # noqa: BLE001
                errors += 1
                print(f"!! group: {e}", flush=True)
            if i % 5 == 0:
                print(f"  {i}/{len(groups)} 그룹 (이동 {changed} 유지 {still})", flush=True)

    print(f"완료: 이동 {changed} · 기타 유지 {still} · 실패그룹 {errors}", flush=True)


if __name__ == "__main__":
    main()
