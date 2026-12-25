#!/usr/bin/env python3
"""exam_rewrite.py — 문항 발문만 다듬어 stem_clean 을 만든다. 원문 stem 은 보존.

  python3 scripts/exam_rewrite.py --all --workers 3

허용: OCR 오류·띄어쓰기·오탈자·구어체·머리말 제거, 보기 형식 통일.
금지: 임상 사실·수치·용량·진단명 변경, 조건 추가, 보기 개수 변경.

검증: stem/options 에서 뽑은 숫자·단위·약물명 토큰 집합이 원문과 같아야 채택.
      다르면 stem_clean 을 버리고 raw 를 쓴다(환각 차단).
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
END = os.environ.get("CM_API_URL", "https://api.commandcode.ai/provider/v1/chat/completions")
MODEL = os.environ.get("FM_MODEL", "deepseek/deepseek-v4.1-flash")
EFFORT = os.environ.get("FM_EFFORT", "high")
KEY = os.environ.get("COMMANDCODE_API_KEY", "")

SYSTEM = """너는 한국 의학 시험문제 원고 교정자다. 발문과 보기의 **표현만** 다듬는다.

허용: 띄어쓰기·오탈자·OCR 오류 교정, 생략된 주어/서술어 복원, 구어체→문장,
     "복기기반 제작문제", "가배정" 같은 머리말 제거, 보기 번호 통일.
금지: 임상 사실·수치·용량·약물명·진단명 변경, 조건 추가/삭제, 보기 개수 변경, 정답 언급.

출력(설명 없이 JSON):
{"stem":"...","options":["...","..."],"changed":true}"""


def call(prompt, retries=3):
    body = {"model": MODEL,
            "messages": [{"role": "system", "content": SYSTEM},
                         {"role": "user", "content": prompt}],
            "max_tokens": 2000, "temperature": 0, "reasoning_effort": EFFORT}
    data = json.dumps(body).encode()
    last = ""
    for a in range(retries):
        req = urllib.request.Request(END, data=data,
            headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json",
                     "User-Agent": "curl/8.5.0"})
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                return json.loads(r.read())["choices"][0]["message"].get("content") or ""
        except Exception as e:  # noqa: BLE001
            last = f"{type(e).__name__}: {e}"
        time.sleep(2 * (a + 1))
    raise RuntimeError(last)


TOKEN = re.compile(r"\d[\d,.]*|\b[A-Za-z][A-Za-z0-9\-]{2,}\b")


def tokens(text):
    return {t.lower().replace(",", "") for t in TOKEN.findall(text or "")}


def rewrite(it):
    prompt = ("발문:\n" + (it.get("stem") or "") +
              "\n\n보기:\n" + "\n".join(f"{i+1}) {o}" for i, o in enumerate(it.get("options") or [])))
    raw = call(prompt).strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z]*\n?", "", raw)
        raw = re.sub(r"\n?```$", "", raw).strip()
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", raw, re.S)
        if not m:
            return None, "json"
        data = json.loads(m.group(0))
    new_stem = (data.get("stem") or "").strip()
    new_opts = [str(x).strip() for x in (data.get("options") or [])]
    if not new_stem:
        return None, "empty"
    old_opts = it.get("options") or []
    if new_opts and len(new_opts) != len(old_opts):
        return None, "option_count"
    src = (it.get("stem") or "") + " " + " ".join(old_opts)
    dst = new_stem + " " + " ".join(new_opts or old_opts)
    if tokens(src) != tokens(dst):
        missing = tokens(src) - tokens(dst)
        extra = tokens(dst) - tokens(src)
        return None, f"token_mismatch missing={sorted(missing)[:5]} extra={sorted(extra)[:5]}"
    return {"stem_raw": it.get("stem"), "stem_clean": new_stem,
            "options_raw": old_opts, "options_clean": new_opts or old_opts}, "ok"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--workers", type=int, default=3)
    args = ap.parse_args()
    if not KEY:
        sys.exit("COMMANDCODE_API_KEY 가 없다")

    files = sorted(ITEMS.glob("*/*.json"))
    todo = []
    for p in files:
        it = json.loads(p.read_text(encoding="utf-8"))
        if it.get("stem_clean") is None:
            todo.append((p, it))
    print(f"대상 {len(todo)} / 전체 {len(files)}", flush=True)

    stats = {"ok": 0, "reject": 0}
    reports = []
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(rewrite, it): (p, it) for p, it in todo}
        for fut in as_completed(futs):
            p, it = futs[fut]
            try:
                res, why = fut.result()
            except Exception as e:  # noqa: BLE001
                res, why = None, str(e)
            if res:
                it.update(res)
                it["rewrite"] = "ok"
                stats["ok"] += 1
            else:
                it["stem_clean"] = it.get("stem")
                it["options_clean"] = it.get("options")
                it["rewrite"] = "raw"
                it["rewrite_reject"] = why
                stats["reject"] += 1
                reports.append({"id": it["id"], "why": why})
            p.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
            n = stats["ok"] + stats["reject"]
            if n % 25 == 0:
                print(f"  {n}/{len(todo)}", flush=True)

    (ROOT / "exam" / "reports").mkdir(parents=True, exist_ok=True)
    (ROOT / "exam" / "reports" / "rewrite.json").write_text(
        json.dumps({"stats": stats, "rejected": reports}, ensure_ascii=False, indent=1),
        encoding="utf-8")
    print(f"완료: 채택 {stats['ok']} · 원문유지 {stats['reject']}", flush=True)


if __name__ == "__main__":
    main()
