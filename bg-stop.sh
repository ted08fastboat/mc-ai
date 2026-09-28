#!/usr/bin/env bash
# 停止后台的控制面板（bot 子进程会一起被优雅停掉）。
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f logs/ai.pid ]; then
  echo "没有找到 logs/ai.pid，面板可能没在跑"
  exit 0
fi

PID=$(cat logs/ai.pid)
if kill -0 "$PID" 2>/dev/null; then
  # SIGTERM 让面板有时间优雅停掉 bot 子进程
  kill "$PID"
  for _ in $(seq 1 40); do
    kill -0 "$PID" 2>/dev/null || break
    sleep 0.3
  done
  if kill -0 "$PID" 2>/dev/null; then
    kill -9 "$PID" 2>/dev/null || true
  fi
  # 兜底：清掉可能残留的 bot 子进程
  for p in $(ps -eo pid,cmd | grep "src/inde[x].js" | awk '{print $1}'); do
    kill -9 "$p" 2>/dev/null || true
  done
  echo "🛑 已停止控制面板 (PID $PID)"
else
  echo "进程 $PID 已经不在了"
fi
rm -f logs/ai.pid
