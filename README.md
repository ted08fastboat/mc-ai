# MC-AI —— AI 操控的 Minecraft 角色 & 服务器管理控制台

在 Minecraft 服务器里放一个由大模型驱动的真实玩家角色（默认名 `AIMI`）。
你在游戏聊天里用中文跟它说话，它自己寻路、挖矿、合成、战斗、捡东西，并回你话。

同时自带一个 **Web 管理控制台**：实时查看角色状态和背包、直接下指令、手动执行任意技能、
启停/重启 Docker 里的 Minecraft 服务器、切换服务端版本、管理模组/插件、管理多个存档、
自动更新服务端、管理玩家 OP 权限、调整服务器视距……全部在一个网页里完成。

底层用 [mineflayer](https://github.com/PrismarineJS/mineflayer) 让 bot 以真实玩家身份进服，
决策层是 **ReAct 循环**（观察 → 思考 → 行动 → 再观察），调用 DeepSeek / OpenAI 兼容 API 输出 JSON 动作。

```
┌───────────────────────────────┐        ┌──────────────────────────────┐
│  panel.js  控制面板（常驻）    │  fork  │  index.js  bot（子进程）      │
│  · 托管 Web 控制台 3082        │───────▶│  · mineflayer 连接 Minecraft  │
│  · 启停 bot / 启停 MC 容器     │◀───────│  · LLM ReAct 决策循环         │
│  · 存档 / 更新 / 模组 / OP / 视距│  IPC  │  · 自动进食 / 反击 / 重连      │
└───────────────────────────────┘        └──────────────────────────────┘
              │ docker CLI
              ▼
   ┌────────────────────────┐
   │ minecraft-server 容器   │  ← 任意 itzg/minecraft-server 容器
   └────────────────────────┘
```

---

## 功能特性

- 🤖 **AI 角色**：mineflayer 真实玩家；ReAct 决策循环；24+ 个动作（寻路、挖掘、合成、战斗、放置、捡拾、存储等）
- 🖥 **Web 控制台**：实时状态/背包/周围实体、双向聊天、快捷指令、手动技能调试、实时日志
- 🗂 **多存档管理**：新建/切换/重命名/删除世界、tar 备份/恢复、备份管理；切换自动优雅停服重启
- 🤖🔗 **存档-机器人绑定**：每个存档单独开关是否自动拉起 bot；切换存档、启动/重启服务器、面板启动时按绑定自动启动
- 🔄 **服务端自动更新**：检查 Mojang 最新正式版 → 兼容性判断 → 备份存档 → 同步 Via 模组 → 重建容器 → 就绪检查；失败自动回滚
- 🧩 **模组/插件管理**：原版/Fabric/Paper 等类型切换；拖拽上传 jar；Modrinth 搜索安装；启用/禁用/删除
- 🎯 **模型自动检测**：从当前 API 的 `GET /models` 拉取可用模型列表，下拉选择/搜索，支持手动输入
- 🛡 **玩家权限（OP）**：查看/赋予/取消管理员，OP 等级 4，立即生效写入 `ops.json`
- 🔭 **服务器视距**：管理页直接读取/修改 `view-distance` 与 `simulation-distance`
- 💬 **机器人调教**：只响应真正玩家聊天、默认需要 `@AIMI`、上下文隔离、任务超时、过期队列丢弃、忙时回执
- 📱 **响应式界面**：小屏单列 + 横向滑动标签；桌面端整页可滚动，不再裁切挤压
- 🖥 **飞牛 fnOS 支持（可选）**：附带 fpk 应用包源码，桌面上以 iframe 打开控制台
- 🔁 **无人值守**：systemd 常驻、bot 崩溃自动重启、断线自动重连

---

## 目录

- [环境要求](#环境要求)
- [快速开始](#快速开始)
- [协议版本兼容（mineflayer / Via 桥）](#协议版本兼容mineflayer--via-桥)
- [Web 控制台](#web-控制台)
- [配置说明](#配置说明)
- [核心功能详解](#核心功能详解)
  - [多存档管理 & 机器人绑定](#多存档管理--机器人绑定)
  - [服务端更新](#服务端更新)
  - [模型自动检测](#模型自动检测)
  - [玩家权限（OP）](#玩家权限op)
  - [服务器视距设置](#服务器视距设置)
  - [机器人调教](#机器人调教)
  - [模组 / 插件](#模组--插件)
- [API 速查](#api-速查)
- [架构与源码说明](#架构与源码说明)
- [飞牛 fnOS 部署（可选）](#飞牛-fnos-部署可选)
- [踩坑与注意事项](#踩坑与注意事项)
- [常见问题](#常见问题)
- [已知限制与安全提醒](#已知限制与安全提醒)
- [致谢](#致谢)
- [许可证](#许可证)

---

## 环境要求

| 组件 | 要求 |
| --- | --- |
| 操作系统 | Linux（在飞牛 fnOS / Debian 12 上验证；其他发行版同理） |
| Node.js | **≥ 22**（验证版本 v22.24.0） |
| 包管理器 | npm 或 pnpm（仓库自带 `pnpm-lock.yaml`） |
| Docker | 可用 docker CLI + 当前用户有 docker 权限（面板需要管理 `minecraft-server` 容器） |
| Minecraft 服务端 | 推荐 [itzg/docker-minecraft-server](https://github.com/itzg/docker-minecraft-server)，容器名默认 `minecraft-server` |
| 网络 | 能访问 LLM API；自动更新/模组搜索需要访问 Mojang、Modrinth |
| Python 3 | 仅 `fnos-app/build.sh` 打包时用到，运行时不需要 |

> 面板和 bot 都以 Node 进程运行，不需要 Python/Java；Java 只在 Minecraft 容器内部使用。

---

## 快速开始

### 1. 准备 Minecraft 服务器（Docker）

如果还没有服务端，可以用下面的示例启动一个（按需修改版本、内存和密码）：

```bash
docker run -d --name minecraft-server \
  --restart unless-stopped \
  -p 25565:25565 -p 25575:25575 \
  -e EULA=TRUE \
  -e TYPE=FABRIC \
  -e VERSION=26.4.1 \
  -e MEMORY=6G \
  -e ONLINE_MODE=FALSE \
  -e ENABLE_RCON=TRUE \
  -e RCON_PASSWORD=your_rcon_password \
  -v mc-data:/data \
  dockerproxy.net/itzg/minecraft-server:latest
```

要点：

- 容器名要和 `config.json` 的 `server.container` 一致（默认 `minecraft-server`）
- 启用 RCON（`ENABLE_RCON=TRUE`）才能看在线玩家、执行 OP 等
- 离线模式（`ONLINE_MODE=FALSE`）方便测试；公开服请自行开启正版验证
- `MEMORY` 是 Java 堆大小（容器会启动 `-Xmx<值> -Xms<值>`）

> 已有容器无需重建：本项目通过 `docker inspect` 读取容器配置，不会修改镜像/端口/挂载。

### 2. 获取项目并安装依赖

```bash
git clone https://github.com/ted08fastboat/mc-ai.git
cd mc-ai

# 二选一
pnpm install
# npm install
```

### 3. 配置

```bash
cp config.example.json config.json
# 编辑 config.json，至少填写 llm.apiKey（或 apiKeyFile / apiKeyEnv）
```

最小必要配置：

```jsonc
{
  "server": {
    "host": "127.0.0.1",       // 面板/bot 访问 Minecraft 的地址
    "port": 25565,
    "version": "26.1",         // bot 的 mineflayer 协议版本（不是服务端版本！见下节）
    "container": "minecraft-server"
  },
  "llm": {
    "baseUrl": "https://api.deepseek.com",   // 任意 OpenAI 兼容接口
    "model": "deepseek-v4.1-flash",
    "apiKey": "sk-..."         // 或 apiKeyFile / apiKeyEnv
  }
}
```

> `config.json` 含密钥，已加入 `.gitignore`，**不要提交到仓库**。

### 4. 启动

前台运行（可同时用键盘下指令）：

```bash
./start.sh
```

后台常驻：

```bash
./bg-start.sh   # 启动面板 + bot
tail -f logs/ai.out
./bg-stop.sh    # 停止面板（会优雅停掉 bot）
```

看到日志里出现 `✅ 已进入游戏！` 就成功了；断线会自动重连。

### 5. 打开控制台

浏览器访问：

```
http://127.0.0.1:3082
```

局域网用 `http://<服务器IP>:3082`。如果 `config.json` 里设置了 `web.token`，访问时带上 `?token=你的口令`。

### 6. 在游戏里和它说话

用 Minecraft 客户端连接 `服务器IP:25565`，然后在聊天栏说话（默认需要 `@AIMI` 开头，见[机器人调教](#机器人调教)）：

```
@AIMI 帮我砍3个原木
@AIMI 用木头做个工作台
@AIMI 跟着我
@AIMI 你现在在哪？周围有什么
```

不想开客户端也可以测试：

```bash
node tools/fake-player.js Tester 60 "@AIMI 帮我砍3个原木"
```

---

## 协议版本兼容（mineflayer / Via 桥）

mineflayer 支持的协议版本通常落后于最新 Minecraft 服务端，
所以 **服务端版本** 和 **bot 协议版本（`server.version`）** 是两个概念：

| 服务端版本 | 需要的服务端模组 | bot `server.version` | 说明 |
| --- | --- | --- | --- |
| 1.21.7 / 1.21.8 | 无 | `1.21.8` | 两者都是协议 772 |
| 26.1 | Fabric API（可选） | `26.1` | mineflayer 直接支持 |
| 26.4.1（当前最新） | ViaFabric + ViaVersion + ViaBackwards | `26.1` | 用协议桥翻译 |

**协议桥（Fabric 服务端）** 示例（`/data/mods/` 下）：

- `fabric-api-<适配版本>.jar`
- `ViaFabric-<版本>.jar`（内嵌 ViaVersion）
- `ViaVersion-<版本>.jar`
- `ViaBackwards-<版本>.jar`

> ViaVersion / ViaBackwards / ViaFabric 的 release 与 snapshot 版本必须配套，
> 混装容易出现 `NoSuchMethodError`；自动更新器会从 Modrinth 按目标 MC 版本同步最新配套构建。
> 使用 Fabric 时 **ViaFabric 是必需的**（ViaVersion 的 Fabric 构建依赖它）。

**mineflayer 必须 ≥ 4.39.0**（推荐 4.39.1）：4.39.0 缺少 `tick_end` 包，在 26.3+ 服务端上
进服 1~2 秒会被踢 `multiplayer.disconnect.invalid_player_movement`。

---

## Web 控制台

面板进程（`panel.js`）托管网页；bot 是它 fork 的子进程，两者分离。
所以「停止 bot」后网页仍在，可以随时重新拉起 bot。

| 标签页 | 功能 |
| --- | --- |
| **💬 控制台** | 看游戏内双向对话、在网页直接下指令、快捷动作（状态/吃东西/砍原木/挖石头/睡觉/回出生点/整理背包） |
| **🕹 技能** | 绕过 LLM 手动执行任意动作；按技能参数自动生成表单 |
| **🧩 模组** | 切换服务端类型（Vanilla/Paper/Fabric…）；拖拽上传 jar；Modrinth 搜索安装；启用/禁用/删除；重启服务器 |
| **🗂 存档** | 世界列表、新建并切换、切换、重命名、删除；备份/恢复/删除备份；**每个世界单独绑定机器人** |
| **🖥 系统** | 启停 Minecraft 服务器与 bot；容器健康/运行时长/在线玩家；**服务端更新**；**服务器视距**；**玩家权限（OP）**；飞牛应用包下载 |
| **⚙️ 高级设置** | LLM 模型（自动检测）、API 地址/Key、温度、步数、自动行为、白名单、协议版本、感知半径等；保存写入 `config.json` |
| **📜 日志** | 实时日志流（对话/任务/每步动作/报错） |

左栏常驻显示：生命/饥饿/氧气条、坐标、维度、时间、天气、手持物、完整背包、周围玩家/敌对生物/被动生物/掉落物（带距离）。

顶栏：「🛑 中断任务」「🔄 重连服务器」。

> 界面已做响应式：桌面端整页滚动、不裁切；窗口较窄（≤1100px）自动单列；手机/内嵌页面标签栏可横向滑动；表单自动换行。

### 为什么"停止 bot"之后网页还在？

`panel.js` 常驻并托管网页，`index.js` 是它 fork 的子进程。
停 bot 只影响 bot 进程，网页照常；bot 崩溃面板会自动重启（连续最多 5 次，稳定运行 20 秒后计数重置）。

要停面板本身（网页也会关闭）用命令行：

```bash
./bg-stop.sh
```

---

## 配置说明

完整示例（`config.example.json` 为仓库模板，`config.json` 才是生效配置）：

```jsonc
{
  "server": {
    "host": "127.0.0.1",        // bot 连接 Minecraft 的地址
    "port": 25565,
    "version": "26.1",          // mineflayer 协议版本（经 Via 桥连 26.4.1）
    "container": "minecraft-server"
  },
  "bot": {
    "username": "AIMI",
    "auth": "offline",
    "owners": [],               // 白名单玩家名；空 = 所有玩家可用
    "requireMention": true,     // true = 必须 @AIMI / 以 AIMI 开头才响应
    "chatPrefix": "",           // 可选聊天前缀
    "respondToAll": true,
    "allowServerCommands": false, // 是否允许 AI 执行 / 开头的服务器指令
    "reconnectDelayMs": 8000,
    "maxReconnectDelayMs": 60000
  },
  "llm": {
    "baseUrl": "https://api.deepseek.com", // 任意 OpenAI 兼容地址
    "model": "deepseek-v4.1-flash",
    "apiKey": "",               // 优先级最高
    "apiKeyFile": "",           // 例：/path/to/.credentials.yaml
    "apiKeyEnv": "DEEPSEEK_API_KEY",
    "temperature": 0.3,
    "maxTokens": 2000,
    "timeoutMs": 90000,
    "reasoningEffort": ""       // 可选 low/medium/high（模型支持时）
  },
  "agent": {
    "maxSteps": 50,             // 单任务最大步数
    "maxHistoryMessages": 24,   // 单任务上下文保留条数
    "stepDelayMs": 250,
    "maxTaskSeconds": 120,      // 单任务最长运行时间，防止超长任务阻塞队列
    "queueMaxAgeSeconds": 60,   // 排队超过这个时间的旧消息直接跳过
    "maxQueue": 6,              // 队列上限（满了丢最旧的）
    "ackWhenBusy": true         // 忙时先回一句"收到"
  },
  "behavior": {
    "autoEat": true,
    "autoEatThreshold": 16,
    "autoDefend": true,
    "autoPickupDrops": false,
    "idleChatterMs": 0
  },
  "state": {
    "scanRadius": 32,
    "scanBlocks": ["crafting_table", "furnace", "chest", "water", "lava"],
    "maxInventoryLines": 24
  },
  "web": {
    "host": "0.0.0.0",          // 想同时监听 IPv4/IPv6 可设为 "::"
    "port": 3082,
    "token": ""                 // 非空则访问网页需 ?token=口令
  },
  "panel": {
    "autoStartBot": true,       // 面板启动时是否按存档绑定自动拉起 bot
    "autoUpdate": {
      "enabled": true,
      "intervalHours": 24,
      "allowIncompatible": false
    },
    "worldBots": {
      // "某个存档名": false     // 不写默认 true（绑定机器人）
      // "sprint-racer": true
    },
    "worldResourcePacks": {
      // "某个存档名": {
      //   "url": "http://<可访问地址>/pack.zip",
      //   "sha1": "<zip 的 sha1>",
      //   "prompt": "资源包提示文字",
      //   "require": false
      // }
    }
  }
}
```

### API Key 读取优先级

`llm.apiKey` → 环境变量（`llm.apiKeyEnv`）→ `llm.apiKeyFile` 中按行匹配 `KEY: value`。
下发到浏览器/日志的配置里，API Key 一律显示为 `••••••••`。

### 环境变量覆盖

`MC_HOST`、`MC_PORT`、`MC_VERSION`、`MC_USERNAME`、`LLM_MODEL`。

---

## 核心功能详解

### 多存档管理 & 机器人绑定

- 存档 = `/data` 下含 `level.dat` 的目录；当前存档由 `server.properties` 的 `level-name` 决定
- 备份存放在 `/data/world-backups/*.tar.gz`；恢复前校验 tar（拒绝绝对路径/`..`/符号链接），
  同名旧世界移到 `/data/world-backups/trash/`，解压后 `chown` 回容器 UID/GID 并切换 `level-name`
- 备份前若服务器运行中会先 RCON `save-off` → `save-all flush`，备份完 `save-on`
- 新建 / 切换 / 恢复 / 重命名当前存档会自动：暂停 bot → 存盘停服 → 操作 → 启服等 RCON 就绪 → 按存档绑定处理 bot

**存档-机器人绑定**（`panel.worldBots`）：

- 每个存档行有 `🤖 已绑定` / `🤖 未绑定` 按钮
- 已绑定：切换到此存档、启动/重启服务器、面板启动时自动拉起 bot（进程没跑就启动，跑着就恢复连接）
- 未绑定：不自动拉起；如果当前存档被解绑，会同时停止 bot
- 重命名存档会自动迁移绑定；删除存档会清理绑定
- 默认未配置的存档视为已绑定（`!== false`）

### 服务端更新

配置：`panel.autoUpdate`（页面 🖥 系统 → 更新卡片）。

- **兼容性判断**：mineflayer 直接支持 → 同协议号 → 服务端有 ViaFabric+ViaBackwards 桥接
- **更新流程**：
  1. 暂停 bot → 存盘停服
  2. 备份当前存档（`pre-update-<版本>-<时间>.tar.gz`）
  3. 如 mods 里有 Via 模组，从 Modrinth 按目标版本同步最新构建（严格模式，找不到则中止）
  4. 旧容器改名备份 → 按原配置重建容器（覆盖 `VERSION`）
  5. 等待 RCON 就绪，同步 `server.version` 到匹配的 mineflayer 版本，恢复 bot
  6. 失败自动回滚旧容器 + 更新前存档，并尝试恢复旧版 Via 模组
- 旧 `.bak-*` 容器只保留最近 2 个
- 手动支持「强制更新」（二次确认）和 `?reinstall` 方式重装当前版本
- 定时自动更新只升级 bot 能连上的版本；最新版 bot 不支持时只提示，不擅自升级

### 模型自动检测

`⚙️ 高级设置 → 🤖 模型`：输入框带 datalist 候选，旁有「🔍 检测模型」按钮。
后端调用当前 `baseUrl` 的 `GET /models`（使用已保存的 key，支持传入表单中未保存的新地址/key 试探）。
当前模型不在列表里会提示；检测失败显示原因。

### 玩家权限（OP）

系统页「玩家权限（OP）」：查看管理员列表（含是否在线、等级）、在线玩家一键填入、赋予/取消管理员。
玩家名严格校验（1~16 位字母/数字/下划线，区分大小写）；OP 等级 4，通过 RCON 立即生效并写入 `ops.json`。

### 服务器视距设置

系统页「🔭 服务器视距」可读取/修改 `view-distance` 与 `simulation-distance`（3~32），显示当前容器内存上限。
保存后会写 `server.properties` 并自动优雅重启服务器、等就绪、按绑定恢复 bot。

> 客户端实际渲染距离 = min(客户端渲染距离, 服务端 `view-distance`)。
> 视距 32 约需加载 4225 区块/玩家；估算 1~2 人需要 10~14G Java 堆（容器 12~16G），人数多或复杂地形需更多。
> 当前 10G 堆 + 视距 20 属于比较紧的配置，建议观察内存；更稳的是 16~18。

### 机器人调教

- 只响应真正玩家聊天：忽略 `[Rcon]`、命令反馈 `[...: ...]`、地图 tellraw 等系统消息
- 默认 `requireMention=true`：`@AIMI 过来` 或 `AIMI 过来` 才算指令
- 断线/切档立即 `dispose()` 旧 Brain：取消正在执行的动作（`Promise.race` + 取消信号）、清空队列、断开旧事件监听，彻底避免两个任务循环同时跑、上下文互相污染
- `【最近事件】` 只放环境/战斗/进出游戏事件，不放历史玩家聊天；系统提示明确 assistant 历史/ Observation/当前指令区别
- 响应速度：
  - `maxTaskSeconds`（默认 120 秒）限制单个长任务
  - `queueMaxAgeSeconds`（默认 60 秒）自动跳过过期排队消息
  - `maxQueue`（默认 6）队列满丢最旧
  - `ackWhenBusy` 忙时快速回执（8 秒节流一次）

### 模组 / 插件

- 服务端类型决定加载目录：Paper/Spigot/Purpur 等 → `plugins/`；Fabric/Quilt/Forge/NeoForge → `mods/`
- 原版（Vanilla）不能加载 jar，页面上可一键切换到 Paper/Fabric 等（保留存档重建容器，新容器 6 秒内退出会自动回滚）
- 装 jar：拖拽上传（`POST /api/addons/upload?name=x.jar` 原始字节）、Modrinth 搜索安装、启用/禁用（加 `.disabled`）、删除

---

## API 速查

所有 HTTP API 若设置了 `web.token` 都需要 `?token=xxx`；返回 JSON `{ ok, ... }`，失败 `{ ok:false, error }`。

### REST

| 方法 & 路径 | 说明 |
| --- | --- |
| `GET /api/addons` | 当前服务端类型 + 模组列表 |
| `POST /api/addons/upload?name=x.jar` | 上传 jar（body 为文件原始字节） |
| `POST /api/addons/toggle { file, enabled }` | 启用/禁用 |
| `POST /api/addons/delete { file }` | 删除 |
| `POST /api/addons/search { query }` | Modrinth 搜索 |
| `POST /api/addons/install { id, version? }` | Modrinth 安装 |
| `POST /api/addons/switch { type }` | 切换服务端类型 |
| `GET /api/worlds` | 世界列表 + 当前存档 + 备份列表 + `botBound` |
| `POST /api/worlds/create { name }` | 新建并切换（重启服务器） |
| `POST /api/worlds/switch { name }` | 切换存档（重启服务器 + 按绑定恢复 bot） |
| `POST /api/worlds/rename { name, newName }` | 重命名（当前存档会重启） |
| `POST /api/worlds/delete { name }` | 删除存档（非当前） |
| `POST /api/worlds/backup { name }` | 备份世界 |
| `POST /api/worlds/restore { file }` | 恢复备份（重启服务器） |
| `POST /api/worlds/backup-delete { file }` | 删除备份 |
| `POST /api/worlds/bot { name, enabled }` | 设置存档机器人绑定（当前存档会立即启动/停止 bot） |
| `GET /api/update[?force=1]` | 更新状态：当前/最新版本、兼容性、发布列表、自动更新配置、任务进度 |
| `POST /api/update/check` | 强制刷新版本清单并检查 |
| `POST /api/update/run { version, force?, reinstall? }` | 后台开始更新（立即返回，轮询 GET 看进度） |
| `GET /api/models[?force=1]` | 用已保存 baseUrl + key 检测模型列表 |
| `POST /api/models { baseUrl?, apiKey?, force? }` | 用表单值试探检测模型 |
| `GET /api/players` | OP 列表 + 在线玩家 |
| `POST /api/players/op { name }` | 赋予 OP |
| `POST /api/players/deop { name }` | 取消 OP |
| `GET /api/server/view` | 读取 view-distance / simulation-distance / 容器内存上限 |
| `POST /api/server/view { viewDistance, simulationDistance }` | 保存并重启服务器 |
| `GET /mc-ai.fpk` / `/gpt-sovits.fpk` / `/jizhangben.fpk` | 下载飞牛应用包（如已打包） |

### WebSocket `/ws`

客户端 → 服务端（`type`）：
`getConfig`、`setConfig`、`cmd`、`say`、`interrupt`、`clearQueue`、`skill`、`reconnect`、
`botStart`、`botStop`、`botRestart`、`serverStart`、`serverStop`、`serverRestart`、`ping`。

服务端 → 客户端：
`hello`、`config`、`state`（每秒）、`chat`、`log`、`toast`。

---

## 架构与源码说明

```
panel.js（主进程，常驻）
 ├─ HTTP + WebSocket 服务（public/index.html 单页前端）
 ├─ fork index.js（bot 子进程），通过 IPC 收发指令/状态/聊天/日志
 ├─ sysctl.js  → docker inspect/start/stop/exec rcon-cli
 ├─ addons.js  → 模组/插件管理（docker exec / 一次性容器操作 /data）
 ├─ worlds.js  → 多存档 + 备份/恢复 + server.properties 读写（docker exec / 一次性容器）
 ├─ updater.js → 版本清单、兼容性、重建容器、Via 同步、回滚
 ├─ models.js  → GET <baseUrl>/models 模型列表（缓存 5 分钟）
 ├─ players.js → ops.json 读写 + rcon op/deop
 └─ container.js → 按现有容器配置拼 docker run 参数
```

`index.js`（bot 子进程）：
`mineflayer` 连接 + `pathfinder/collectblock/tool/armorManager` 插件；
`Brain` 负责队列、ReAct 循环、取消/超时；`llm.js` 负责 API 调用与 JSON 提取；
`state.js` 生成世界状态摘要和事件日志。

### 文件说明

| 文件 | 作用 |
| --- | --- |
| `src/panel.js` | 面板主进程：配置、WebUI、bot 子进程管理、服务器操作、存档/更新/模型/OP/视距动作、存档绑定 |
| `src/index.js` | bot 子进程：mineflayer 连接、聊天过滤、IPC 指令、自动进食/反击、重连 |
| `src/brain.js` | ReAct 决策循环、队列/超时/取消、系统提示词、技能执行 |
| `src/llm.js` | OpenAI 兼容 API 客户端、JSON 提取、API Key 解析（`loadApiKey`） |
| `src/models.js` | 模型自动检测（`GET /models`） |
| `src/skills.js` | 24+ 个游戏动作定义 |
| `src/state.js` | 世界状态摘要、EventLog |
| `src/sysctl.js` | docker 容器启停/状态/玩家查询 |
| `src/container.js` | `buildRunArgs`：按现有容器配置重建容器（覆盖环境变量） |
| `src/addons.js` | 模组/插件：上传、启用/禁用、删除、Modrinth 搜索安装、服务端类型切换 |
| `src/worlds.js` | 存档列表/新建/重命名/删除/备份/恢复、`server.properties` 读写、文件写入、模组文件列表 |
| `src/updater.js` | 服务端自动更新：清单、兼容性、Via 模组同步、重建、回滚、定时检查 |
| `src/players.js` | OP 权限管理（ops.json + RCON op/deop） |
| `src/webui.js` | HTTP 路由、静态页、所有 `/api/*` 接口、WebSocket 转发 |
| `public/index.html` | 无构建单页前端（全部样式 + 脚本内联） |
| `tools/` | `fake-player.js`（模拟玩家）、`test-ui.mjs`、`test-apikey.mjs`、`test-system.mjs`、`make-icons.mjs` |
| `fnos-app*` | 飞牛应用包源码（打包成 fpk，桌面上以 iframe 打开控制台） |

---

## 飞牛 fnOS 部署（可选）

以下路径为示例（`/vol1/@appshare/DeepSeekHarness/workspace/mc-ai`），按自己环境调整。

### 1. 权限

面板以普通用户（如 `deepseek-harness`）运行，需要加入 docker 组：

```bash
usermod -aG docker deepseek-harness
```

否则所有 docker 操作（启停服务器/存档/模组/OP）都会报 `permission denied ... docker.sock`。

### 2. systemd 常驻

`/etc/systemd/system/mc-ai.service` 示例：

```ini
[Unit]
Description=MC-AI Control Panel
After=network-online.target docker.service
Wants=network-online.target
Requires=docker.service

[Service]
Type=simple
User=deepseek-harness
Group=deepseek-harness
SupplementaryGroups=docker
WorkingDirectory=/vol1/@appshare/DeepSeekHarness/workspace/mc-ai
ExecStart=/vol1/@appcenter/nodejs_v22/bin/node src/panel.js
Restart=always
RestartSec=5
KillMode=mixed
TimeoutStopSec=25
Environment=TZ=Asia/Shanghai

[Install]
WantedBy=multi-user.target
```

```bash
systemctl daemon-reload
systemctl enable --now mc-ai.service
```

### 3. fpk 桌面应用（可选）

`fnos-app/` 是飞牛应用包源码；`./build.sh` 用 `fnpack` 打包出 `mc-ai.fpk`，
在飞牛应用中心手动安装后桌面上会出现 **MC-AI 控制台**（iframe 指向 `http://<NAS>:3082/`）。

- `cmd/main` 在存在 `mc-ai.service` 时会把启动/停止/状态委托给 systemd，避免两套进程抢锁
- `app/ui/config` 的端口是 `3082`；如果设置 `web.token`，可用 `build.sh` 自动把口令拼进桌面入口 URL
- `fnpack build` 需要开发者证书；本地自用可用 `fnpack build --nosign`（`build.sh` 已处理）
- 桌面快捷方式记录存在 appcenter 数据库的 `app_shortcut` 表；若从飞牛桌面消失，可重新从应用中心「发送到桌面」

---

## 踩坑与注意事项

### 1. 出生点保护会让 bot 挖不动方块

`spawn-protection` 大于 0 时只有 OP 能操作出生点附近；建议设为 0 或给 bot `op`。

### 2. 协议版本别写服务端版本号

`config.json` 的 `server.version` 是 **mineflayer 的协议版本**（如 `26.1`），不是服务端版本（如 `26.4.1`）。
写错会报 `This server is version X, you are using version Y`。

### 3. mineflayer 必须 ≥ 4.39.0（建议 4.39.1）

26.3+ 服务端要求每个客户端 tick 末尾发送 `tick_end`；mineflayer 4.39.0 不发，
进服约 1 秒被踢 `multiplayer.disconnect.invalid_player_movement`（见 mineflayer#4189）。

### 4. 面板需要 docker 权限 + systemd 常驻

见上面 fnOS 部署章节。若日志出现 `dial unix /var/run/docker.sock: permission denied`，就是没加 docker 组或没重启服务。

### 5. 空服暂停

26.4.1 `server.properties` 默认 `pause-when-empty-seconds=60`，空服 60 秒后暂停，
外部状态探测/首次连接容易超时；本项目部署中设为 `0`。

### 6. RCON `/stop` 关服"关不掉"

容器带 `--restart unless-stopped` 时，直接 RCON `/stop` 后 docker 会立刻拉起容器；
必须用 `docker stop`（面板的关服逻辑已这样做：先 `save-all` 再 SIGTERM）。

### 7. `pkill -f "xxx.js"` 会杀掉自己

`pkill -f` 匹配完整命令行，而当前 shell 命令里也含该字符串；用 `pkill -f "xxx[.]js"` 规避。

### 8. 地图资源包（world/resourcepacks 不会自动推送）

服务端不会自动把 `world/resourcepacks/*.zip` 发给客户端；必须在 `server.properties` 设置
`resource-pack=http(s)://.../pack.zip`、`resource-pack-sha1=...`、可选 `resource-pack-prompt=...`。
本项目支持在 `panel.worldResourcePacks[存档名]` 按存档自动写入这些属性，
并在切到其他存档时清空，避免把地图资源包推给普通生存世界。

### 9. 视距与内存

- 视距 32 约 4225 区块/玩家，是视距 14（841）的 5 倍、10（441）的约 10 倍
- 经验估算：视距 32、1~2 人需要 **10~14G Java 堆**（容器 12~16G）；多人/复杂地形更多
- 同时注意宿主机总内存和其他服务占用；客户端渲染距离也要 ≥ 服务端视距

---

## 常见问题

**Q: 控制台打不开 / 返回 401？**
检查 `config.json` 的 `web.token`；访问时加 `?token=xxx`，或把 token 设为空。
检查面板是否在跑：`systemctl status mc-ai` 或 `./bg-start.sh`。

**Q: 模组/存档/OP 操作报 docker 权限错误？**
把运行用户加入 docker 组并重启面板：`usermod -aG docker <user> && systemctl restart mc-ai`。

**Q: 连不上服务器？**
`docker exec minecraft-server rcon-cli list` 确认服务端就绪；
bot 日志里 `连接失败: ECONNREFUSED` 表示端口/容器没开；`differentVersionError` 表示协议版本不匹配。

**Q: 为什么 bot 不回复我？**
默认 `bot.requireMention=true`，请用 `@AIMI 你好` 或 `AIMI 你好` 开头；或到高级设置关闭「需要 @ 才响应」。
也检查是否在 `bot.owners` 白名单外（留空则所有玩家都可以）。

**Q: 切存档/重启后 bot 没上线？**
看该存档的机器人绑定按钮是否为「🤖 已绑定」（默认绑定）；未绑定不会自动启动。
也可以到系统页手动点「启动 bot」。

**Q: 反应慢 / 回复旧消息？**
确认 `agent.maxTaskSeconds`、`queueMaxAgeSeconds`、`maxQueue`、`ackWhenBusy` 已生效（默认已开启）；
旧版本可能有两个 Brain 同时跑，本仓库版本已在断线时 `dispose()` 旧 Brain。

**Q: 模型检测不到 / 模型不存在？**
用「🔍 检测模型」查看该 API 可用模型；确认 `baseUrl` 是 OpenAI 兼容地址（通常以 `/v1` 结尾）且 API Key 有效。
不同供应商模型 ID 不同，不要照抄其他平台的名字。

**Q: AI 说自己做到了但其实没做？**
看 `logs/bot-*.log`，每一步思考与动作结果都有记录；以服务端为准，例如：
`docker exec minecraft-server rcon-cli data get entity AIMI Inventory`。

**Q: 想加新动作？**
在 `src/skills.js` 的 `SKILLS` 里加条目（`desc`/`args`/`run`），自动进入系统提示词技能清单。

**Q: 想看服务器内部状态 / 日志？**
`docker logs -f minecraft-server`；面板日志在 `logs/panel-YYYY-MM-DD.log`，bot 日志在 `logs/bot-YYYY-MM-DD.log`。

---

## 已知限制与安全提醒

- 服务器离线模式（`online-mode=false`）不会验证正版账号，公网暴露时请注意安全；建议开启正版验证或加白名单
- `config.json` 含 API Key；仓库 `.gitignore` 已排除 `config.json`、`logs/`、`node_modules/`、`*.fpk`、`public/*.zip`，提交前仍建议用 `git status` 确认
- Web 控制台默认无口令（`web.token` 为空）；公网暴露请设置 token 或用防火墙/VPN 保护
- mineflayer 支持的协议版本有限；最新服务端需要配合 ViaFabric+ViaVersion+ViaBackwards 协议桥
- 自动更新下载 Modrinth 时可能较慢；若模组/版本不兼容会中止更新并回滚
- 多存档的功能是**世界存档**，不是多 bot 实例；一个面板只运行一个 bot 进程，通过存档绑定决定是否自动拉起
- 资源占用：视距越高、玩家越多，Java 堆与带宽需求越大；不要超过宿主机可用内存
- 本仓库不包含 Minecraft 客户端/服务端本体；地图与资源包版权归原作者，请勿把第三方地图资源包提交到仓库

---

## 致谢

- [PrismarineJS/mineflayer](https://github.com/PrismarineJS/mineflayer)、[minecraft-protocol](https://github.com/PrismarineJS/node-minecraft-protocol)
- [itzg/docker-minecraft-server](https://github.com/itzg/docker-minecraft-server)
- [ViaVersion / ViaFabric](https://github.com/ViaVersion/ViaVersion) 协议桥
- [Modrinth](https://modrinth.com/) API
- 以及所有提供测试环境、反馈问题和帮忙找地图资源的玩家

---

## 许可证

仓库暂未附带 `LICENSE` 文件（默认保留所有权利）。如需开源分发/商用，请先联系仓库维护者确认许可证。
