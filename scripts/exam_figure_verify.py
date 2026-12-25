#!/usr/bin/env python3
"""exam_figure_verify.py — 이미 붙은 그림을 본문과 대조해 검증·재크롭한다.

  python3 scripts/exam_figure_verify.py --all --workers 6
  python3 scripts/exam_figure_verify.py --only 2020-exam --limit 10

발문·보기 + 그림을 주고 "이 사진이 이 문항의 사진인가"를 묻는다.
본문은 CXR 인데 사진이 관절 X선이면 불일치로 버리고 image_note 로 되돌린다.
사진이 화면 일부(스크린샷 안)면 안쪽 사진 영역만 다시 잘라낸다.
"""
import argparse
import io
import json
import os
import pathlib
import re
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent
ITEMS = ROOT / "exam" / "items"
REPORTS = ROOT / "exam" / "reports"
END = os.environ.get("CM_API_URL", "https://api.commandcode.ai/provider/v1/chat/completions")
MODEL = os.environ.get("FM_MODEL", "deepseek/deepseek-v4.1-flash")
EFFORT = os.environ.get("FM_EFFORT", "high")
KEY = os.environ.get("COMMANDCODE_API_KEY", "")

PROMPT = """[문항]
{stem}

[보기]
{opts}

[그림]
위 문항에 딸린 그림 한 장을 보여준다.

1) 이 그림이 이 문항의 그림이 맞는가?
   - 본문이 'CXR'인데 관절 X선이면 불일치
   - 본문이 '피부 병변'인데 내시경이면 불일치
   - 화면 UI·앱 버튼·글자만 있으면 불일치
   - 판단이 어려우면 match=false (억지로 맞추지 마라)
2) 맞다면 그림 안에서 **실제 사진 영역**을 0~1000 정규화 [ymin,xmin,ymax,xmax] 로.
   브라우저·앱 UI 가 있으면 사진만. 전체가 사진이면 [0,0,1000,1000].

JSON 만: {{"match":true,"why":"CXR 소견","fig":[0,0,1000,1000]}}"""


def call(png, prompt, retries=3, max_tokens=400):
    import base64
    b64 = base64.b64encode(png).decode()
    last = ""
    for a in range(retries):
        body = {"model": MODEL,
                "messages": [{"role": "user", "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64," + b64}},
                ]}],
                "max_tokens": max_tokens, "temperature": 0, "reasoning_effort": EFFORT}
        req = urllib.request.Request(END, data=json.dumps(body).encode(),
            headers={"Authorization": "Bearer " + KEY, "Content-Type": "application/json",
                     "User-Agent": "curl/8.5.0"})
        try:
            with urllib.request.urlopen(req, timeout=200) as r:
                txt = json.loads(r.read())["choices"][0]["message"].get("content") or ""
            if txt.strip():
                return txt
            last = "empty"
        except Exception as e:  # noqa: BLE001
            last = f"{type(e).__name__}: {e}"
        time.sleep(3 * (a + 1))
    raise RuntimeError(last)


def parse(raw):
    raw = raw.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```[a-zA-Z]*\n?", "", raw)
        raw = re.sub(r"\n?```$", "", raw)
    m = re.search(r"\{[\s\S]*\}", raw)
    if not m:
        return None, "", None
    try:
        d = json.loads(m.group(0))
    except json.JSONDecodeError:
        return None, "", None
    fig = d.get("fig")
    box = None
    if isinstance(fig, (list, tuple)) and len(fig) == 4:
        try:
            y0, x0, y1, x1 = [float(v) for v in fig]
            box = (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1))
        except (TypeError, ValueError):
            box = None
    return d.get("match"), str(d.get("why") or "")[:80], box


def handle(item_path):
    it = json.loads(item_path.read_text(encoding="utf-8"))
    imgs = it.get("images") or []
    if not imgs:
        return "skip", None
    stem = (it.get("stem_clean") or it.get("stem") or "")[:900]
    opts = " / ".join((it.get("options") or [])[:5])[:400]
    prompt = PROMPT.format(stem=stem, opts=opts)

    keep = []
    for rel in imgs:
        f = ROOT / rel
        if not f.exists():
            continue
        try:
            img = Image.open(f).convert("RGB")
        except Exception:  # noqa: BLE001
            continue
        buf = io.BytesIO(); img.save(buf, "PNG")
        try:
            match, why, box = parse(call(buf.getvalue(), prompt))
        except Exception:  # noqa: BLE001
            keep.append(rel)      # 검증 실패하면 기존 판 유지
            continue
        if match is False:
            continue
        if box and not (box[0] <= 3 and box[1] <= 3 and box[2] >= 997 and box[3] >= 997):
            W, H = img.size
            x0 = max(0, int(box[0] / 1000 * W)); y0 = max(0, int(box[1] / 1000 * H))
            x1 = min(W, int(box[2] / 1000 * W)); y1 = min(H, int(box[3] / 1000 * H))
            if (x1 - x0) >= W * 0.20 and (y1 - y0) >= H * 0.20:
                img = img.crop((x0, y0, x1, y1))
                if max(img.size) > 900:
                    img.thumbnail((900, 900), Image.LANCZOS)
                dest = f.with_name(f.stem + "-c.webp")
                img.save(dest, "WEBP", quality=76, method=4)
                keep.append(str(dest.relative_to(ROOT)))
                continue
        keep.append(rel)

    if keep:
        it["images"] = keep
        item_path.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
        return "ok", len(keep)
    it.pop("images", None)
    if not it.get("image_note"):
        it["image_note"] = "그림(원문 참조)"
    item_path.write_text(json.dumps(it, ensure_ascii=False, indent=1), encoding="utf-8")
    return "reject", 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--all", action="store_true")
    ap.add_argument("--only", nargs="*", default=[])
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--workers", type=int, default=6)
    args = ap.parse_args()

    files = []
    for f in sorted(ITEMS.glob("*/*.json")):
        it = json.loads(f.read_text(encoding="utf-8"))
        if not it.get("images"):
            continue
        if args.only and it["slug"] not in args.only:
            continue
        files.append(f)
    if args.limit:
        files = files[:args.limit]
    print(f"검증 대상 {len(files)}문항 · workers={args.workers}", flush=True)

    stats = {"ok": 0, "reject": 0, "skip": 0, "error": 0}
    with ThreadPoolExecutor(max_workers=args.workers) as ex:
        futs = {ex.submit(handle, f): f for f in files}
        for i, fut in enumerate(as_completed(futs), 1):
            try:
                kind, _ = fut.result()
            except Exception:  # noqa: BLE001
                kind = "error"
            stats[kind] = stats.get(kind, 0) + 1
            if i % 25 == 0:
                print(f"  {i}/{len(files)} ok={stats['ok']} reject={stats['reject']}", flush=True)

    REPORTS.mkdir(parents=True, exist_ok=True)
    (REPORTS / "figure_verify.json").write_text(
        json.dumps(stats, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(stats, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
