#!/usr/bin/env bash
# 后台常驻启动控制面板 + AI 角色（关掉终端也不会退出）。
# 日志: logs/panel.out   PID: logs/ai.pid
set -euo pipefail
cd "$(dirname "$0")"

if [ -f logs/ai.pid ] && kill -0 "$(cat logs/ai.pid)" 2>/dev/null; then
  echo "控制面板已经在运行 (PID $(cat logs/ai.pid))，如需重启请先 ./bg-stop.sh"
  exit 0
fi

mkdir -p logs
# node 位置可能随 harness 应用升级而变，逐个探测后加入 PATH
for _d in /vol1/@appcenter/deepseek-harness/bin /vol1/@appcenter/nodejs_v22/bin /vol1/@appcenter/nodejs_v24/bin; do
  [ -d "$_d" ] && PATH="$_d:$PATH"
done
export PATH
nohup node src/panel.js >> logs/panel.out 2>&1 &
echo $! > logs/ai.pid
sleep 3

if kill -0 "$(cat logs/ai.pid)" 2>/dev/null; then
  PORT=$(python3 -c "import json;print(json.load(open('config.json')).get('web',{}).get('port',3082))" 2>/dev/null || echo 3082)
  echo "✅ 控制面板已在后台启动 (PID $(cat logs/ai.pid))"
  echo "   网页: http://<本机IP>:${PORT}"
  echo "   日志: tail -f logs/panel.out"
  echo "   停止: ./bg-stop.sh"
else
  echo "❌ 启动失败，看看 logs/panel.out" >&2
  tail -20 logs/panel.out >&2 || true
  exit 1
fi
