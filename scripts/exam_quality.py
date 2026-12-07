#!/usr/bin/env python3
"""exam_quality.py — 텍스트층 품질을 페이지 단위로 채점해 OCR 필요 페이지를 뽑는다.

  python3 scripts/exam_quality.py            # 리포트 + exam/quality.json
  python3 scripts/exam_quality.py --apply    # sources.json 의 text_ok/pages_ocr 갱신

점수 기준(한 페이지):
  - 짧은 파편줄 비율(fragment) 이 높다 → OCR 이 줄을 쪼개 놓았다
  - 긴 산문줄 비율(prose) 이 낮다      → 문장이 안 살아 있다
  - 공백/한글 비율이 0.15 미만        → 띄어쓰기가 사라졌다
  - 보기 번호와 보기 텍스트가 분리된 줄로 흩어져 있다

bad = fragment>0.35 or prose<0.25 or space_ratio<0.15
"""
import argparse
import json
import pathlib
import re

import pymupdf

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCES = ROOT / "exam" / "sources.json"
OUT = ROOT / "exam" / "quality.json"


def page_metrics(t):
    lines = [l.strip() for l in t.splitlines() if l.strip()]
    ko = len(re.findall(r"[\uac00-\ud7a3]", t))
    if len(lines) < 3 or ko < 20:
        return None
    frag = sum(1 for l in lines if len(l) <= 6 and not re.search(r"[.?!]$", l)) / len(lines)
    prose = sum(1 for l in lines if len(l) >= 25) / len(lines)
    space = t.count(" ") / max(ko, 1)
    return {"lines": len(lines), "frag": round(frag, 3), "prose": round(prose, 3),
            "space": round(space, 3)}


def judge(m):
    if m is None:
        return "scan"
    if m["space"] < 0.15:
        return "no_space"
    if m["frag"] > 0.35:
        return "fragmented"
    if m["prose"] < 0.25:
        return "no_prose"
    return "ok"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    cfg = json.loads(SOURCES.read_text(encoding="utf-8"))
    report = {}
    for s in cfg["sources"]:
        pdf = pathlib.Path(cfg["dir"]) / s["file"]
        doc = pymupdf.open(pdf)
        per = []
        ocr_pages = []
        for i in range(len(doc)):
            t = doc[i].get_text()
            m = page_metrics(t)
            verdict = judge(m)
            per.append({"page": i + 1, "verdict": verdict, **(m or {})})
            if verdict != "ok":
                ocr_pages.append(i + 1)
        doc.close()
        bad = len(ocr_pages)
        report[s["slug"]] = {"total": len(per), "need_ocr": bad,
                             "pct": round(bad / max(len(per), 1) * 100),
                             "pages": ocr_pages, "detail": per}
        print(f"{s['slug']:24s} {len(per):4d}p  ocr필요 {bad:4d} ({bad/max(len(per),1)*100:3.0f}%)")

    OUT.write_text(json.dumps(report, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"-> {OUT}")

    if args.apply:
        for s in cfg["sources"]:
            r = report[s["slug"]]
            if r["need_ocr"] == r["total"]:
                s["text_ok"] = False
                s["ocr"] = True
                s.pop("pages_ocr", None)
            elif r["need_ocr"] > 0:
                s["text_ok"] = True
                s["ocr"] = True
                s["pages_ocr"] = r["pages"]
            else:
                s["text_ok"] = True
                s["ocr"] = False
                s.pop("pages_ocr", None)
        SOURCES.write_text(json.dumps(cfg, ensure_ascii=False, indent=1), encoding="utf-8")
        print("sources.json 갱신")


if __name__ == "__main__":
    main()
