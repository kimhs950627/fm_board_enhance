#!/usr/bin/env python3
"""exam_clean.py — 병합된 문항 JSON 을 후처리한다(로컬, LLM 없음).

  python3 scripts/exam_clean.py

하는 일:
 1) 보기 앞에 붙은 번호("2. 감상선…")를 떼어낸다 (뷰어가 번호를 따로 그린다).
 2) 발문이 없거나(빈 문자열) 지나치게 짧은 파편 문항은 버린다(리포트에 남긴다).
     단, 다음 항목에 이어지는 split 조각을 살릴 수 있도록 "이전 항목 끝에 붙이기"를 먼저 시도.
 3) 보기가 3개 미만인 문항은 flags 에 options_incomplete 추가.
 4) 정답 표기를 "2" 처럼 숫자 하나로 정규화(원문 표기는 answer_raw 에 보존).
"""
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
ITEMS = ROOT / "exam" / "items"
REPORTS = ROOT / "exam" / "reports"

OPTNUM = re.compile(r"^\s*(?:[1-9１-９]|[①-⑩]|[가-마])\s*[.)、]\s*")


def strip_num(s):
    return OPTNUM.sub("", str(s or "")).strip()


def norm_answer(it):
    raw = (it.get("answer") or "").strip()
    if not raw:
        return None
    it["answer_raw"] = it.get("answer_raw") or raw
    m = re.search(r"[1-9]", raw)
    if m:
        return m.group(0)
    # 서술형 정답(밀착, 압박골절 등)은 그대로 둔다
    return raw


def is_fragment(it):
    stem = (it.get("stem") or "").strip()
    if not stem:
        return True
    # "5. ?" 같은 잔여 보기만 있는 조각
    if len(stem) < 12 and not it.get("options"):
        return True
    return False


def main():
    REPORTS.mkdir(parents=True, exist_ok=True)
    dropped = []
    merged = 0
    total_in = total_out = 0

    for slug_dir in sorted(p for p in ITEMS.iterdir() if p.is_dir()):
        files = sorted(slug_dir.glob("*.json"), key=lambda p: p.name)
        prev = None
        keep = []
        for p in files:
            it = json.loads(p.read_text(encoding="utf-8"))
            total_in += 1

            # split 조각을 직전 문항에 흡수
            if is_fragment(it) and prev is not None and "split" in (it.get("flags") or []):
                tail = " ".join(str(x) for x in (it.get("options") or []) if x)
                if tail:
                    prev["stem"] = (prev.get("stem") or "").rstrip() + " " + tail
                prev["flags"] = [f for f in (prev.get("flags") or []) if f != "split"]
                dropped.append({"id": it["id"], "why": "merged_into_prev", "into": prev["id"]})
                merged += 1
                p.unlink()
                continue

            if is_fragment(it):
                dropped.append({"id": it["id"], "why": "no_stem",
                                "stem": (it.get("stem") or "")[:60]})
                p.unlink()
                continue

            opts = [strip_num(o) for o in (it.get("options") or [])]
            opts = [o for o in opts if o]
            it["options"] = opts
            if len(opts) < 3:
                fl = set(it.get("flags") or [])
                fl.add("options_incomplete")
                it["flags"] = sorted(fl)
            a = norm_answer(it)
            if a:
                it["answer"] = a

            p.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
            keep.append(it)
            prev = it
            total_out += 1

    (REPORTS / "clean.json").write_text(json.dumps(
        {"in": total_in, "out": total_out, "merged": merged, "dropped": dropped},
        ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"정리: {total_in} → {total_out} (병합 {merged}, 버림 {len(dropped)} )")


if __name__ == "__main__":
    main()
