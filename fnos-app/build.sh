#!/usr/bin/env bash
# 重新生成图标并打包成 mc-ai.fpk
#
# 装到飞牛上：飞牛桌面 → 应用中心 → 手动安装 → 选这个 mc-ai.fpk
set -euo pipefail
cd "$(dirname "$0")"

export PATH="/vol1/@appcenter/deepseek-harness/bin:$PATH"

if ! command -v fnpack >/dev/null 2>&1 && [ ! -x /usr/local/bin/fnpack ]; then
  echo "找不到 fnpack（飞牛的应用打包工具）" >&2
  exit 1
fi

echo "==> 生成图标"
node ../tools/make-icons.mjs

echo "==> 打包"
/usr/local/bin/fnpack build -d .

echo
echo "✅ 打包完成： $(pwd)/mc-ai.fpk"
ls -la mc-ai.fpk
