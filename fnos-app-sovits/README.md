# 飞牛（fnOS）桌面应用包 —— 声音工坊

把 `gptsovits-voiceui` 这个 Docker 容器的 Web 界面，做成飞牛桌面上一个图标。

- 桌面名称：**声音工坊**
- 打开方式：`type: iframe` + 端口 **8001**（容器 `8000` 映射到宿主 `8001`）
- 容器：`gptsovits-voiceui`（镜像 `gptsovits-voiceui:latest`）

---

## 这个包做了什么

它是个**外壳应用**，本身不跑服务，只干两件事：

1. 在桌面上放一个图标，点开 iframe 直接嵌入容器的页面（容器页面没有
   `X-Frame-Options` 也没有 CSP，所以能嵌）。
2. 把应用中心的 **启动 / 停止** 按钮接到容器的 **start / stop** 上。

```
飞牛桌面图标「声音工坊」
        │ iframe
        ▼
   http://<NAS>:8001  ──▶  gptsovits-voiceui 容器
        ▲
        │ docker start / stop
   cmd/main（应用中心按钮调用）
```

---

## 安装

```bash
cd /vol1/@appshare/DeepSeekHarness/workspace/mc-ai/fnos-app-sovits
./build.sh

# 需要 root（CLI 要连 /run/trim_app_cgi/rpcbroker）
appcenter-cli install-fpk "$PWD/gpt-sovits.fpk"
appcenter-cli list | grep gpt-sovits
```

或者在控制台 **系统** 页点 **「⬇️ gpt-sovits.fpk」** 下载，然后
飞牛 **应用中心 → 左下角手动安装 → 从电脑上传** → 选文件 → 弹「未经验证的应用」时同意。

---

## cmd/main 的行为

| 调用 | 行为 |
| --- | --- |
| `start` | 容器没跑就 `docker start`，然后**等 HTTP 端口真的能应答**（最多 120 秒，模型加载慢） |
| `stop` | `docker stop -t 30` |
| `status` | 容器 running **且** 端口有响应 → `exit 0`；否则 `exit 3` |

**为什么 readiness 要等端口而不是只等容器 running**：容器一起来进程就在了，
但 GPT-SoVITS 还要加载模型，这期间页面打不开。只判断 `running` 会让应用中心
显示「已启动」而用户点进去是白屏。

**为什么用 `docker stop` 而不是 RCON 之类**：容器带 `--restart unless-stopped`，
`docker stop` 会给它打上「手动停止」标记，restart 策略就不会把它又拉起来。

本地自测（不用装到飞牛上）：

```bash
TRIM_PKGVAR=/tmp/sovits-test ./cmd/main status   # exit 0
TRIM_PKGVAR=/tmp/sovits-test ./cmd/main stop
TRIM_PKGVAR=/tmp/sovits-test ./cmd/main start
```

日志在 `$TRIM_PKGVAR/info.log`（实际是 `/vol1/@appdata/gpt-sovits/info.log`）。

---

## 换成别的容器 / 端口

安装时会写好 `/vol1/@appdata/gpt-sovits/config`，两行：

```
gptsovits-voiceui
8001
```

第一行容器名、第二行端口。改完重启应用即可。**桌面图标指向的端口是写死在
`app/ui/config` 里的**，所以如果改了端口，还要改那里并重新打包安装：

```json
"port": "8001",
"url": "/"
```

---

## 卸载

```bash
appcenter-cli uninstall gpt-sovits
```

**卸载不会停掉容器** —— 容器是独立于这个桌面图标的东西，卸图标不该把正在用的
语音服务一起干掉（`cmd/uninstall_callback` 里特意什么都不做）。

想彻底清理就自己 `docker rm -f gptsovits-voiceui`。

---

## 图标

`tools/make-icons.mjs` 里 `drawVoiceIcon()` 生成：深色圆角底 + 白色麦克风 +
紫色支架 + 两侧青色声波。改画法后跑 `./build.sh` 重新打包。
