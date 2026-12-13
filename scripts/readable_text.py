#!/usr/bin/env python3
"""readable_text.py — 웹페이지 HTML 에서 본문만 뽑는다(표준입력 → 표준출력).

정부·학회 사이트는 본문이 <p> 로 오지 않고 div/span 덩어리인 경우가 많고, 메뉴 링크가
본문보다 길게 잡힌다. 그래서 **링크 비율이 낮고 텍스트가 긴 블록**을 본문으로 고른다.

  python3 scripts/readable_text.py < page.html
"""

from __future__ import annotations

import re
import sys

import lxml.html

DROP_TAGS = ("script", "style", "noscript", "nav", "header", "footer", "aside", "iframe")


def info(node):
    text = " ".join(node.text_content().split())
    link = " ".join(" ".join(a.text_content().split()) for a in node.iter("a"))
    return text, len(link)


def main() -> int:
    html = sys.stdin.buffer.read()
    if not html.strip():
        print("")
        return 0
    # lxml 은 바이트를 받으면 헤더의 charset 을 무시하고 라틴으로 읽을 때가 있다.
    # 먼저 UTF-8 로 풀고, 실패하면 EUC-KR(국내 정부 사이트)로 푼다.
    for encoding in ("utf-8", "euc-kr", "cp949"):
        try:
            text_html = html.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    else:
        text_html = html.decode("utf-8", "ignore")
    try:
        doc = lxml.html.fromstring(text_html)
    except Exception:  # noqa: BLE001
        print("")
        return 0

    for tag in DROP_TAGS:
        for node in doc.iter(tag):
            node.drop_tree()

    best = ""
    best_score = 0
    fallback = ""
    fallback_score = 0
    for node in doc.iter():
        if not isinstance(node.tag, str):
            continue
        text, link_len = info(node)
        if len(text) < 300:
            continue
        ratio = link_len / max(len(text), 1)
        # 링크가 적고 긴 블록일수록 본문. 너무 큰 래퍼(body)는 감점한다
        score = len(text) * (1 - ratio)
        if node.tag in ("body", "html"):
            score *= 0.5
        if score > fallback_score:
            fallback_score = score
            fallback = text
        if ratio > 0.45:
            continue
        if score > best_score:
            best_score = score
            best = text

    if not best:
        best = fallback or " ".join(doc.text_content().split())

    seen = set()
    out = []
    for sentence in re.split(r"(?<=[.!?。])\s+", best):
        key = sentence.strip()
        if not key or key in seen:
            continue
        seen.add(key)
        out.append(key)
    print(" ".join(out)[:20000])
    return 0


if __name__ == "__main__":
    sys.exit(main())
