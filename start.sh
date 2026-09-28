#!/usr/bin/env bash
# 前台启动控制面板（会一并拉起 bot 子进程，Ctrl-C 退出时 bot 也会被停掉）。
# 用法: ./start.sh
set -euo pipefail

export PATH="/vol1/@appcenter/deepseek-harness/bin:$PATH"
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "找不到 node，请确认 /vol1/@appcenter/deepseek-harness/bin 在 PATH 中" >&2
  exit 1
fi

exec node src/panel.js "$@"
