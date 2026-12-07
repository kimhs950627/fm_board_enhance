#!/usr/bin/env python3
"""exam_unify.py — 같은 (연도, 시험종류, 문항번호) 로 흩어진 조각을 한 문항으로 합친다.

문제집이 '문제 PDF'와 '답·해설 PDF'로 나뉘어 있어 같은 문항이 두 번 들어온다
(예: 2022 인트레이닝 / 2022 인트레이닝 답안, 2023 기출 / 2023 기출 해설).
이 스크립트가 그것을 병합하고, 그림·해설·정답을 한쪽으로 모은 뒤
exam/items.json 을 현재 폴더 기준으로 다시 만든다.

  python3 scripts/exam_unify.py
"""
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parent.parent
ITEMS = ROOT / "exam" / "items"
MANIFEST = ROOT / "exam" / "items.json"

# 답/해설 성격의 소스(문항 본문은 문제 PDF 쪽을 우선)
SOL_SLUGS = {"2023-exam-sol", "2022-training-ans", "2025-training-1-ans"}


def norm_qnum(v):
    if v is None:
        return ""
    m = re.search(r"(\d{1,3})", str(v))
    return m.group(1) if m else ""


def richness(it):
    n = len(it.get("stem") or "") + len(it.get("explanation") or "")
    n += 30 * len(it.get("options") or [])
    n += 40 * len(it.get("images") or [])
    if it.get("answer"):
        n += 40
    return n


def main():
    groups = {}
    files = []
    for p in sorted(ITEMS.glob("*/*.json")):
        it = json.loads(p.read_text(encoding="utf-8"))
        files.append((p, it))
        q = norm_qnum(it.get("qnum"))
        key = (it.get("year"), it.get("kind"), q) if q else None
        if key:
            groups.setdefault(key, []).append((p, it))

    merged = 0
    removed = []
    for key, members in groups.items():
        if len(members) < 2:
            continue
        # 본문은 문제 PDF, 해설·정답은 해설 PDF 우선
        body = sorted(
            members,
            key=lambda m: (0 if m[1].get("slug") not in SOL_SLUGS else 1, -richness(m[1])),
        )[0]
        target = body[1]
        for p, it in members:
            if it is target:
                continue
            if not target.get("answer") and it.get("answer"):
                target["answer"] = it["answer"]
                target["answer_raw"] = it.get("answer_raw")
                target["answer_source"] = it.get("answer_source")
            if not target.get("explanation") and it.get("explanation"):
                target["explanation"] = it["explanation"]
                target["explanation_source"] = it.get("explanation_source")
            if it.get("images"):
                cur = list(target.get("images") or [])
                for im in it["images"]:
                    if im not in cur:
                        cur.append(im)
                target["images"] = cur
            if len(it.get("options") or []) > len(target.get("options") or []):
                target["options"] = it["options"]
                target["options_clean"] = it.get("options_clean")
            if not target.get("images_hint") and it.get("images_hint"):
                target["images_hint"] = it["images_hint"]
            removed.append((str(p), it["id"], target["id"]))
            p.unlink()
            merged += 1
        body[0].write_text(json.dumps(target, ensure_ascii=False, indent=1), encoding="utf-8")

    # 매니페스트 재생성(현재 폴더 기준)
    manifest = []
    for p in sorted(ITEMS.glob("*/*.json")):
        it = json.loads(p.read_text(encoding="utf-8"))
        manifest.append({
            "id": it["id"], "slug": it.get("slug"), "year": it.get("year"),
            "kind": it.get("kind"), "part": it.get("part"), "qnum": it.get("qnum"),
            "src_page": it.get("src_page"),
            "has_answer": bool(it.get("answer")),
            "has_explanation": bool(it.get("explanation")),
            "images": len(it.get("images") or []),
            "flags": it.get("flags", []),
        })
    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")

    (ROOT / "exam" / "reports").mkdir(parents=True, exist_ok=True)
    (ROOT / "exam" / "reports" / "unify.json").write_text(
        json.dumps({"merged": merged, "removed": removed}, ensure_ascii=False, indent=1),
        encoding="utf-8")
    print(f"병합 {merged} · 남은 문항 {len(manifest)}")


if __name__ == "__main__":
    main()
