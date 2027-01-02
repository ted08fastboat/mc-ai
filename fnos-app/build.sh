#!/usr/bin/env bash
# 重新生成图标并打包成 mc-ai.fpk
#
# 装到飞牛上：飞牛桌面 → 应用中心 → 手动安装 → 选这个 mc-ai.fpk
set -euo pipefail
cd "$(dirname "$0")"

# node 位置可能随 harness 应用升级而变，逐个探测后加入 PATH
for _d in /vol1/@appcenter/deepseek-harness/bin /vol1/@appcenter/nodejs_v22/bin /vol1/@appcenter/nodejs_v24/bin; do
  [ -d "$_d" ] && PATH="$_d:$PATH"
done
export PATH

if ! command -v fnpack >/dev/null 2>&1 && [ ! -x /usr/local/bin/fnpack ]; then
  echo "找不到 fnpack（飞牛的应用打包工具）" >&2
  exit 1
fi

echo "==> 生成图标"
node ../tools/make-icons.mjs

# 身份验证由控制台完成，桌面链接只指向入口页。
echo "==> 写入桌面入口 URL"
python3 - <<'PY'
import json, re, pathlib
root = pathlib.Path.cwd()
url = '/'
cfg_ui = root / 'app' / 'ui' / 'config'
src = cfg_ui.read_text()
src2 = re.sub(r'"url"\s*:\s*"[^"]*"', '"url": ' + json.dumps(url), src, count=1)
if src2 != src:
    cfg_ui.write_text(src2)
print('桌面入口', url)
PY

echo "==> 打包"
rm -f mc-ai.fpk
# 本地自用包不需要开发者证书；用 --nosign 打包（飞牛安装时会提示「未经验证的应用」，同意即可）
/usr/local/bin/fnpack build -d . --nosign

if [ ! -s mc-ai.fpk ]; then
  echo "❌ 打包失败：没有生成 mc-ai.fpk" >&2
  exit 1
fi

echo
echo "✅ 打包完成： $(pwd)/mc-ai.fpk"
ls -la mc-ai.fpk
