#!/usr/bin/env bash
set -euo pipefail
pnpm --filter @clase/api dev &
api_pid=$!
pnpm --filter web dev &
web_pid=$!
trap 'kill "$api_pid" "$web_pid" 2>/dev/null || true' INT TERM EXIT
wait -n "$api_pid" "$web_pid"
