#!/usr/bin/env bash
# 前台启动控制面板（会一并拉起 bot 子进程，Ctrl-C 退出时 bot 也会被停掉）。
# 用法: ./start.sh
set -euo pipefail

# node 位置可能随 harness 应用升级而变，逐个探测后加入 PATH
for _d in /vol1/@appcenter/deepseek-harness/bin /vol1/@appcenter/nodejs_v22/bin /vol1/@appcenter/nodejs_v24/bin; do
  [ -d "$_d" ] && PATH="$_d:$PATH"
done
export PATH
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "找不到 node，请确认 /vol1/@appcenter/nodejs_v22 已安装" >&2
  exit 1
fi

exec node src/panel.js "$@"
