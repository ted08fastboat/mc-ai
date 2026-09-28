#!/usr/bin/env bash
# 生成图标并打包成 jizhangben.fpk
set -euo pipefail
cd "$(dirname "$0")"
export PATH="/vol1/@appcenter/deepseek-harness/bin:$PATH"

echo "==> 生成图标"
node ../tools/make-icons.mjs

echo "==> 打包"
/usr/local/bin/fnpack build -d .

echo
echo "✅ 打包完成： $(pwd)/jizhangben.fpk"
ls -la jizhangben.fpk
