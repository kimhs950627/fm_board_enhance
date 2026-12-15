#!/usr/bin/env bash
# dispatch-nightly.sh — 04:00 KST 에 nightly 워크플로를 즉시 깨운다.
# GitHub Actions schedule(cron)은 부하에 따라 수 시간~하루 가까이 지연될 수 있어
# 로컬 스케줄러가 workflow_dispatch 로 제때 실행시킨다.
set -euo pipefail

REPO="kimhs950627/fm_board_enhance"
WORKFLOW="nightly.yml"
GH="${GH_BIN:-/home/kimhs950627/.local/bin/gh}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG="$ROOT/logs/dispatch-nightly.log"

mkdir -p "$ROOT/logs"
{
  echo "[$(date -Is)] dispatch $WORKFLOW @ main"
  "$GH" workflow run "$WORKFLOW" --repo "$REPO" --ref main
} >> "$LOG" 2>&1
