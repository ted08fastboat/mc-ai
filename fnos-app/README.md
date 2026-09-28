# 飞牛（fnOS）桌面应用包

把控制台做成飞牛桌面上的一个图标：**应用中心 → 手动安装 → 选 `mc-ai.fpk`**。

装完之后飞牛桌面上会出现 **「MC-AI 控制台」**，点开就是在飞牛界面内嵌的控制台页面。

---

## 安装

### 方式一：命令行（推荐，以后升级也走这个）

飞牛自带官方 CLI `/usr/local/bin/appcenter-cli`，有 `install-fpk` 子命令。
但它要访问 `/run/trim_app_cgi/rpcbroker`，那个 socket 是 ACL 限定的
（只有 root / www-data / `OfficialAppUsers` 组能连），普通用户直接跑会 panic。

以 root 执行：

```bash
cd /vol1/@appshare/DeepSeekHarness/workspace/mc-ai/fnos-app && ./build.sh

appcenter-cli install-fpk "$PWD/mc-ai.fpk"
appcenter-cli list | grep mc-ai      # 确认安装
appcenter-cli start mc-ai            # 安装时通常已自动拉起
```

常用子命令：`install-fpk` / `uninstall` / `start` / `stop` / `check` / `status` / `list` /
`manual-install`（查看或开关应用中心的「手动安装」入口）。

### 方式二：应用中心图形界面

1. 打开控制台 → **系统** 页 → 点 **「⬇️ 下载飞牛应用包」**，把 fpk 存到电脑上。
   （也可以直接取 `fnos-app/mc-ai.fpk`）

2. 飞牛桌面 → **应用中心** → 左下角 **手动安装** → **从电脑上传** → 选 `mc-ai.fpk`
   → 弹「未经验证的应用」安全提示时 **直接同意** → 安装检查设置那步直接确定。

   「手动安装」入口需处于开启状态，`appcenter-cli manual-install` 返回 `enable` 即为开启。

> **不需要签名。** 飞牛对本地安装的包只弹一个「未经验证的应用」提示，同意即可。

> 卸载：应用中心卸载，或 `appcenter-cli uninstall mc-ai`。
> 卸载**不会**动项目目录（`config.json`、`logs`、存档都在那里）。

### fnOS 传进来的环境变量（排查问题用）

| 变量 | 实际值 | 含义 |
| --- | --- | --- |
| `TRIM_APPDEST` | `/vol1/@appcenter/mc-ai` | 应用安装目录（`app/ui/config` 就在这） |
| `TRIM_PKGVAR` | `/vol1/@appdata/mc-ai` | 运行时目录（`info.log` / `app.pid` / `project_dir`） |
| `TRIM_PKGHOME` | `/vol1/@apphome/mc-ai` | 应用 home |
| `TRIM_PKGETC` | `/vol1/@appconf/mc-ai` | 配置目录 |
| `TRIM_RUN_USERNAME` | `root` | 说明 `run-as: root` 生效了 |

先看 `$TRIM_PKGVAR/info.log`，再看项目里的 `logs/`。

---

## 它是怎么挂到桌面上的

飞牛的桌面图标由 `app/ui/config` 描述。这里用的是和 **DeepSeek Harness 本体完全一样**的做法：

```json
{
  ".url": {
    "mc-ai.Application": {
      "title": "MC-AI 控制台",
      "icon": "images/icon_{0}.png",
      "type": "iframe",
      "protocol": "http",
      "port": "3082",
      "url": "/",
      "allUsers": true
    }
  }
}
```

`type: iframe` + `port` 的意思就是：**在飞牛页面里内嵌一个 iframe，指向 `http://<NAS>:3082/`**。
本机的 DeepSeek Harness 用的就是同一个套路（它指向 3080），所以这条路是验证过的。

没有用 `gatewaySocket`（走 unix socket 网关）那套，因为那样要额外适配网关的路径前缀和鉴权，
而 iframe + 端口的方式更简单、也一样是原生体验。

### 图标

图标是用 `tools/make-icons.mjs` 生成的（系统里没有 PIL / ImageMagick，所以是手写的 PNG 编码器）：
深色圆角底 + 草方块 + 中间一个青色光点，64px 下也能认出来。

要换图标就改那个脚本里的画法，然后跑 `./build.sh`。

---

## 权限与运行方式

`config/privilege` 用的是 `run-as: root`：

```json
{
  "defaults": { "run-as": "root" },
  "username": "mc-ai",
  "groupname": "mc-ai"
}
```

**为什么要 root**：面板需要 (a) 调 `docker` 控制 Minecraft 容器，(b) 读写项目目录
（`config.json` 是 `600`，`logs/` 也要写）。

`cmd/main` 里做了处理：拿到 root 之后**降权到项目目录的所有者**再启动。

```
当前用户: root / 目标用户: deepseek-harness
→ su -s /bin/bash deepseek-harness -c "cd <项目目录> && exec node src/panel.js"
```

这样面板就是以 `deepseek-harness` 身份在跑 —— 和平时用 `./bg-start.sh` 起的一模一样，
docker socket 的 ACL、文件权限全都对得上，不需要额外配任何东西。

**如果飞牛不允许第三方包用 root**（把 `run-as` 改成 `package` 的情况）：
`cmd/install_callback` 会在安装时以 root 执行，尽力给应用用户补上 docker 组和目录 ACL，
让 `package` 模式也能用。装完看 `$TRIM_PKGVAR/install.log` 有没有做成功。

---

## 生命周期

`cmd/main` 实现飞牛要求的接口：

| 调用 | 行为 |
| --- | --- |
| `main start` | 起面板（已经在跑就直接返回 0） |
| `main stop` | 给整个进程组发 SIGTERM，面板会先优雅停掉 bot 子进程 |
| `main status` | 在跑 → `exit 0`；没跑 → `exit 3` |

本地可以不开飞牛直接测：

```bash
TRIM_PKGVAR=/tmp/mc-ai-test ./cmd/main start
TRIM_PKGVAR=/tmp/mc-ai-test ./cmd/main status   # exit 0
TRIM_PKGVAR=/tmp/mc-ai-test ./cmd/main stop
```

日志在 `$TRIM_PKGVAR/info.log`（飞牛上一般是 `/vol1/@apphome/mc-ai/...`）。

### ⚠️ 不要和应用同时手启

面板带**单实例锁**（`logs/panel.lock`）。如果应用已经在跑面板，再执行 `./bg-start.sh`
会被拒绝并提示正在运行的 PID —— 这是故意的，因为两个面板会各起一个同名的 bot，
在服务器上互相顶号（`duplicate_login`）无限打架。

想手启就先用应用中心把应用停掉，或者先 `./bg-stop.sh`。

---

## 目录说明

```
fnos-app/
├── manifest                 # 应用元信息（名称、版本、桌面入口指向 mc-ai.Application）
├── ICON.PNG / ICON_256.PNG  # 应用中心里显示的图标
├── app/ui/
│   ├── config               # ★ 桌面图标 + URL 配置
│   └── images/              # 桌面图标（64 / 256）
├── cmd/
│   ├── main                 # ★ start / stop / status
│   ├── install_callback     # 安装后：记录项目目录 + 兜底授权
│   ├── uninstall_callback   # 卸载后：只清 pid，不动项目目录
│   └── install_init / upgrade_init / upgrade_callback / config_init / config_callback
├── config/
│   ├── privilege            # run-as: root
│   └── resource             # 不用数据共享，留空
├── build.sh                 # 生成图标 + fnpack build
└── mc-ai.fpk                # 产物
```
