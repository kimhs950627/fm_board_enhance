#!/usr/bin/env python3
"""exam_merge.py — raw 배치들을 문항 id 단위로 병합·중복제거한다.

  python3 scripts/exam_merge.py --all

중복 규칙: 같은 (slug, qnum) 이 여러 배치에 나오면
  ① 필드가 더 많이 찬 것 ② 그래도 같으면 stem 이 긴 것 을 남긴다(겹침 페이지 재판독분).
  qnum 이 없는 문항은 (slug, stem 앞 60자) 로 식별한다.

출력: exam/items/<item_id>.json  (item_id = <slug>-<qnum>)
"""
import argparse
import json
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
RAW = ROOT / "exam" / "raw"
ITEMS = ROOT / "exam" / "items"
MANIFEST = ROOT / "exam" / "items.json"


def norm_qnum(v):
    if v is None:
        return ""
    s = str(v).strip()
    m = re.search(r"(\d{1,3})", s)
    return m.group(1) if m else s


def filled(it):
    n = 0
    for k in ("stem", "answer", "explanation"):
        if it.get(k):
            n += 1
    n += len(it.get("options") or [])
    return n


def key_of(it):
    q = norm_qnum(it.get("qnum"))
    if q:
        return f"q{q}"
    stem = (it.get("stem") or "").strip()
    return "s" + re.sub(r"\s+", "", stem)[:60]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--only", nargs="*", default=[])
    args = ap.parse_args()

    ITEMS.mkdir(parents=True, exist_ok=True)
    manifest = []
    slugs = sorted(p.name for p in RAW.iterdir() if p.is_dir())
    if args.only:
        slugs = [s for s in slugs if s in args.only]

    for slug in slugs:
        merged = {}
        batches = sorted((RAW / slug).glob("batch*.json"))
        for b in batches:
            for it in json.loads(b.read_text(encoding="utf-8")).get("items", []):
                k = key_of(it)
                if k in merged:
                    if filled(it) > filled(merged[k]):
                        merged[k] = it
                else:
                    merged[k] = it
        # 번호순 정렬
        ordered = sorted(merged.values(),
                         key=lambda x: (int(norm_qnum(x.get("qnum")) or 10**6),
                                        (x.get("stem") or "")[:40]))
        out_dir = ITEMS / slug
        out_dir.mkdir(parents=True, exist_ok=True)
        for old in out_dir.glob("*.json"):
            old.unlink()
        for it in ordered:
            import hashlib
            q = norm_qnum(it.get("qnum")) or ("h" + hashlib.sha1(key_of(it).encode()).hexdigest()[:8])
            item_id = f"{slug}-{q}"
            it["id"] = item_id
            (out_dir / f"{item_id}.json").write_text(
                json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
            manifest.append({
                "id": item_id, "slug": slug, "year": it.get("year"),
                "kind": it.get("kind"), "part": it.get("part"),
                "qnum": it.get("qnum"),
                "has_answer": bool(it.get("answer")),
                "has_explanation": bool(it.get("explanation")),
                "src_page": it.get("src_page"),
                "flags": it.get("flags", []),
            })
        no_q = sum(1 for x in ordered if not norm_qnum(x.get("qnum")))
        with_ans = sum(1 for x in ordered if x.get("answer"))
        print(f"{slug:24s} items={len(ordered):4d} no_qnum={no_q:3d} with_answer={with_ans:4d}")

    MANIFEST.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\n총 {len(manifest)}문항 → {MANIFEST}")


if __name__ == "__main__":
    main()
