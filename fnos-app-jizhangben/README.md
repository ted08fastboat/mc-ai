# 飞牛（fnOS）桌面应用包 —— 记账本

把 [ted08fastboat/jizhangben](https://github.com/ted08fastboat/jizhangben) 这个自托管记账本
做成飞牛桌面上的一个图标。

- 桌面名称：**记账本**
- 打开方式：`type: iframe` + 端口 **3000**
- 容器：`jizhangben`（镜像 `jizhangben:latest`，由仓库里的 Dockerfile 构建）

---

## ⚠️ 先看这条：这个应用没有登录鉴权

作者在 README 里明确写了：

> 本应用**没有身份认证**，任何能访问该地址的人都能记账和查看。
> - 请只在可信的局域网或 Tailscale 私有组网内使用；
> - **不要把 3000 端口直接映射或暴露到公网。**

桌面图标是 iframe 直连 `http://<NAS>:3000`，**绕过了飞牛的登录**——
也就是说局域网里任何人都能打开 `http://<NAS>:3000` 看到你的账目。
（`mc-ai`、`gpt-sovits` 以及飞牛上的 DeepSeek Harness 都是同样的直连端口方式。）

想收紧权限有两条路，需要的话告诉我：

1. **改成走飞牛网关**（`gatewaySocket`）：页面经由飞牛的鉴权网关转发，
   必须登录飞牛才能看。代价是要在 `cmd/main` 里加一个 socket→TCP 的小代理。
2. **防火墙只放行可信网段**，或者在路由器上确认 3000 没有对外映射。

---

## 这个包做了什么

和「声音工坊」一样，它是个**外壳**：本身不跑服务，只做两件事：

1. 桌面上放个图标，点开 iframe 直接嵌容器的页面（容器返回头里没有
   `X-Frame-Options` 也没有 CSP，所以能嵌）。
2. 把应用中心的 **启动 / 停止** 接到容器的 `docker start/stop`。

---

## 镜像与容器

镜像按仓库原 Dockerfile 构建，**未做任何修改**：

```bash
cd /vol1/@appshare/DeepSeekHarness/workspace/jizhangben-src
docker build -t jizhangben:latest .
```

> 构建时 Docker Hub 拉不动 `node:24-slim`，是从镜像站 `docker.1panel.live`
> 拉到后打回标准标签 `node:24-slim` 再构建的。仓库 Dockerfile 保持原样。

容器：

```bash
docker run -d --name jizhangben \
  --restart unless-stopped \
  -p 3000:3000 \
  -v /vol1/@appshare/DeepSeekHarness/workspace/jizhangben-data:/app/data \
  jizhangben:latest
```

**账本数据**在 `/vol1/@appshare/DeepSeekHarness/workspace/jizhangben-data/jizhangben.db`，
备份就是复制这个目录。

---

## 安装

```bash
cd /vol1/@appshare/DeepSeekHarness/workspace/mc-ai/fnos-app-jizhangben
./build.sh

# 需要 root（CLI 要连 /run/trim_app_cgi/rpcbroker）
appcenter-cli install-fpk "$PWD/jizhangben.fpk"
```

或者在 MC-AI 控制台 **系统** 页点 **「⬇️ jizhangben.fpk」** 下载，
再走 飞牛 **应用中心 → 手动安装 → 从电脑上传**（弹「未经验证的应用」时同意）。

---

## cmd/main 的行为

| 调用 | 行为 |
| --- | --- |
| `start` | 容器没跑就 `docker start`，然后**等 HTTP 端口真的能应答**（最多 60 秒） |
| `stop` | `docker stop -t 10` |
| `status` | 容器 running **且** 端口有响应 → `exit 0`；否则 `exit 3` |

容器名和端口写在 `/vol1/@appdata/jizhangben/config`（两行）。改了**端口**的话，
`app/ui/config` 里的 `port` 也要改并重新打包。

本地自测：

```bash
TRIM_PKGVAR=/tmp/jzb-test ./cmd/main status
TRIM_PKGVAR=/tmp/jzb-test ./cmd/main stop
TRIM_PKGVAR=/tmp/jzb-test ./cmd/main start
```

---

## 卸载

```bash
appcenter-cli uninstall jizhangben
```

**卸载不会删账本数据，也不会停容器** —— 记账数据是用户资产，
`cmd/uninstall_callback` 里特意什么都不做。

想彻底清理得自己来：

```bash
docker rm -f jizhangben
# 确认不需要了再删数据
# rm -rf /vol1/@appshare/DeepSeekHarness/workspace/jizhangben-data
```

---

## 前端依赖 CDN

页面里的图表（ECharts）和 OCR（tesseract.js）是从 jsDelivr 按需加载的，
**浏览器**需要能访问 `cdn.jsdelivr.net`（实测本机可达）。
如果你在外网/受限网络下打开，图表和截图识别会不可用，基础记账不受影响。
