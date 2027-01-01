#!/usr/bin/env bash
# 生成图标并打包成 jizhangben.fpk
set -euo pipefail
cd "$(dirname "$0")"
# node 位置可能随 harness 应用升级而变，逐个探测后加入 PATH
for _d in /vol1/@appcenter/deepseek-harness/bin /vol1/@appcenter/nodejs_v22/bin /vol1/@appcenter/nodejs_v24/bin; do
  [ -d "$_d" ] && PATH="$_d:$PATH"
done
export PATH

echo "==> 生成图标"
node ../tools/make-icons.mjs

echo "==> 打包"
/usr/local/bin/fnpack build -d .

echo
echo "✅ 打包完成： $(pwd)/jizhangben.fpk"
ls -la jizhangben.fpk
