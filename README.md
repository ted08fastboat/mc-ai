# MC-AI —— AI 操控的 Minecraft 角色

在 Minecraft 服务器里放一个由大模型驱动的真实玩家角色（游戏名 `AIMI`）。
你在游戏聊天栏里用中文跟它说话，它自己寻路、挖矿、合成、战斗、捡东西，并会回你话。

基础玩法：在游戏聊天栏里用中文跟它说话，它自己寻路、挖矿、合成、战斗、捡东西，并会回你话。

底层用 [mineflayer](https://github.com/PrismarineJS/mineflayer) 让 bot 以真实玩家身份进服，
决策层是一个 **ReAct 循环**（观察 → 思考 → 行动 → 再观察），调用 DeepSeek API 输出 JSON 动作。
另外自带一个 **Web 控制台**，可以实时看状态、下指令、手动执行动作、改高级设置，
以及启动/停止/重启 bot 和 Minecraft 服务器。

```
┌──────────────────────────────┐        ┌─────────────────────────┐
│  panel.js  控制面板（常驻）   │ fork   │  index.js  bot（子进程） │
│  · 托管 Web 控制台 3082       │───────▶│  · mineflayer 连服务器   │
│  · 启停 bot / 启停 MC 容器    │◀───────│  · LLM ReAct 决策循环    │
└──────────────────────────────┘  IPC   └─────────────────────────┘
              │ docker CLI
              ▼
   ┌────────────────────────┐
   │ minecraft-server 容器   │
   └────────────────────────┘
```

---

## 快速开始

### 1. 启动 Minecraft 服务器（已配置好）

```bash
docker start minecraft-server          # 启动
docker logs -f minecraft-server        # 看日志
docker stop minecraft-server           # 停止
```

- 版本：**最新正式版 26.4.1**（Fabric，容器 `minecraft-server`，端口 `25565`，RCON `25575`）
- 世界数据：`/vol1/docker/volumes/b1118d3618344dac45bfe4c2409039f6d3e465dc4c709dec932bdfec099991e4/_data`
- 离线模式（`online-mode=false`），所以任何名字都能进，包括 bot
- 协议桥：`mods/` 里装了 `ViaFabric` + `ViaVersion` + `ViaBackwards`，bot 用 mineflayer 最高支持的 `26.1`
  通过协议桥连接 26.4.1 服务端（人类玩家直接用 26.4.1 客户端连）；**版本靠更新器自动同步**，不要手工混装
  release / snapshot，容易 `NoSuchMethodError`

### 2. 启动 AI 角色

**后台常驻**（推荐，关掉终端也不退出）：

```bash
cd /vol1/@appshare/DeepSeekHarness/workspace/mc-ai
./bg-start.sh          # 启动
tail -f logs/ai.out    # 看日志
./bg-stop.sh           # 停止
```

**前台运行**（能直接在终端打字下指令）：

```bash
./start.sh
```

看到 `✅ 已进入游戏！` 就成功了。断线会自动重连。

### 3. 在游戏里跟它说话

用你的 Minecraft 客户端连 `本机IP:25565`，进游戏后在聊天栏直接打字：

```
帮我砍3个原木
用木头做个工作台
跟着我
你现在在哪？周围有什么
去打那头牛
把木头存到箱子里
```

`AIMI` 会回话、动手干活，干完向你汇报。

> 不想开 MC 客户端也能测：`node tools/fake-player.js Tester 60 "帮我砍3个原木"`

---

## 🖥 Web 控制台

bot 进程自带一个网页控制台，不用另外起服务、不用构建：

```
http://<本机IP>:3082
```

（本机就是 `http://127.0.0.1:3082`；局域网里比如 `http://192.168.3.12:3082`）

界面分四块：

| 标签页 | 能干什么 |
| --- | --- |
| **💬 控制台** | 看游戏内双向对话，在网页里直接给它下指令，还有一排快捷按钮（报告状态 / 吃东西 / 砍原木 / 挖石头 / 睡觉 / 回出生点 / 整理背包） |
| **🕹 技能** | **绕过 LLM 手动执行任意一个动作**。选动作后表单会按参数自动生成输入框，用来精确调试或强制它做某件事 |
| **🗂 存档** | 管理多个世界存档：新建并切换、切换、重命名、删除、备份、恢复备份、删除备份。切换/新建/恢复/重命名当前存档会先存盘停服再重启，备份不会停服 |
| **🖥 系统** | 启动 / 重启 / 关闭 **Minecraft 服务器** 和 **AI 角色进程**，显示容器状态、健康检查、运行时长、在线玩家、bot 的 PID 与重启次数；还有 **🔄 服务端更新** 卡片（检查 Mojang 最新正式版、查看 bot 兼容性、手动更新/强制更新、自动更新状态） |
| **🧩 模组** | 一键把服务端换成 Paper（插件）或 Fabric（模组），然后拖 jar 上传 / 从 Modrinth 在线搜装 / 启用禁用 / 删除 |
| **⚙️ 高级设置** | 模型、温度、推理强度、最大步数、自动行为阈值、指令白名单、协议版本、感知半径…… 改完点保存，会写回 `config.json`；标记「需重启」的要重启 bot 才生效 |
| **📜 日志** | 实时日志流，按类型着色（对话 / 任务 / 每步动作 / 报错） |

左栏常驻显示：生命/饥饿条、坐标、维度、时间、天气、手持物、**完整背包**、周围玩家/敌对生物/被动生物/掉落物（带距离）。

顶栏还有「🛑 中断任务」和「🔄 重连服务器」。

### 为什么"停止 bot"之后网页还在？

因为**面板和 bot 是两个进程**：`panel.js` 常驻并托管网页，`index.js` 是它 fork 出来的子进程。
所以停掉 bot 只影响 bot，网页照常活着，可以随时再点「启动 bot」把它拉回来。

bot 崩溃时面板会自动重启它（连续最多 5 次，稳定运行超过 20 秒就重置计数）。

要停**面板本身**（网页会一起关掉）只能用命令行，这是故意的——
在网页上放一个"关掉网页自己"的按钮，点下去就再也回不来了：

```bash
./bg-stop.sh    # 停面板（会顺带优雅停掉 bot 子进程）
./bg-start.sh   # 再拉起来
```


几个实现上的点：
- 通信走 WebSocket，服务端每秒推一次状态，日志和聊天是实时推。
- **API Key 不会下发到浏览器**：回传的配置里密钥字段一律是 `••••••••`，只有你真的改了才会提交。改完会立即重新解析生效，不用重启。
- 页面和 WS 都支持可选口令：`config.json` 的 `web.token` 设上以后，访问要带 `?token=xxx`。
- 端口被占用时只打印一行警告，不影响 bot 本身运行。

> 自检脚本：`node tools/test-ui.mjs`（协议链路）、`node tools/test-apikey.mjs`（密钥存取与掩码）、
> `node tools/test-system.mjs`（启停/重启 bot 与服务器全流程，**会真的关掉再启动 MC 服务器，请在没人的时候跑**）

---

## 🧩 模组 / 插件

网页上的「🧩 模组」页，四件事：**换服务端类型 → 装 jar → 启用禁用 → 删**。

### 原版服务端装不了东西

原版（`TYPE=VANILLA`）没有任何加载 jar 的机制——插件要进 `plugins/`、模组要进 `mods/`，
而原版根本没有这两个目录。所以页面顶部会直接告诉你当前类型，并给一个「换成 Paper / Fabric」的按钮。

| 换到 | 能装什么 | 客户端要不要改 |
|---|---|---|
| **Paper / Spigot / Purpur** | 插件（权限、经济、保护、ViaVersion、小游戏…） | **不用改**，协议和原版一致 |
| **Fabric / NeoForge / Forge** | 模组（加方块、物品、改玩法） | **要装同一套 mod**，否则进不来 |

切换是在**保留存档**的前提下重建容器：先 `save-all` 再优雅停机 → 旧容器改名成
`minecraft-server.bak-<时间戳>` 备份 → 按原配置（镜像、环境变量、端口、挂载、重启策略）
用新 `TYPE` 重新 `docker run` 一个同名容器。新容器 6 秒内就退出的话会自动回滚并报出日志。
首次启动新类型时由 itzg 入口脚本下载对应服务端（1~3 分钟）。

### 装 jar 的三种方式

- **拖拽上传**：把 `.jar` 拖到虚线框里，支持多选。走的是 `POST /api/addons/upload?name=x.jar`，
  body 就是文件原始字节（没有 multipart，省掉一堆解析代码），前端用 XHR 显示上传进度。
- **Modrinth 在线装**：输关键词搜索，自动按当前 loader + 游戏版本挑版本，
  比如 Fabric 1.21.7 上搜 `fabric api` 会装 `fabric-api-0.129.0+1.21.7.jar`。
  注意国内访问 `cdn.modrinth.com` 可能很慢（实测 2 MB 要 2 分多钟），超时会提示你改用手动上传。
- **命令行**：`docker cp xxx.jar minecraft-server:/data/mods/`，效果一样。

### 启用 / 禁用 / 删除

禁用就是把 `xxx.jar` 改名成 `xxx.jar.disabled`（Fabric / Paper 都会跳过这种文件），
不用删了再传。所有这些操作都要**重启服务器**才生效——页面底部有「♻️ 重启服务器」按钮。

### 为什么不直接读写宿主机目录

`/data` 挂在 `/vol1/docker/volumes/<hash>/_data`，属主是宿主机的另一个用户，
而面板是以 `deepseek-harness` 运行的，对它没有写权限。所以文件操作一律走 docker：

- 服务器在跑 → `docker exec <容器> sh -c ...`
- 服务器停着 → `docker run --rm --entrypoint /bin/sh -v <data>:/data <同一个镜像> -c ...`

好处是既不依赖宿主机权限，**关服状态下也能整理模组**（这点在排查"某个 mod 装完起不来"时很有用）。

> 相关接口都在 `/api/addons` 下（GET 列表 / POST upload|toggle|delete|search|install|switch），
> 逻辑在 `src/addons.js`，前端在 `public/index.html` 的「🧩 模组」页。


---

## 📱 飞牛 NAS 桌面图标

已经打好两个飞牛应用包并装进系统：

| 桌面名称 | 指向 | 源码 |
| --- | --- | --- |
| **MC-AI 控制台** | `http://<NAS>:3082`（本项目控制台） | `fnos-app/` |
| **声音工坊** | `http://<NAS>:8001`（`gptsovits-voiceui` 容器） | `fnos-app-sovits/` |

两个都用 `type: iframe` + 端口挂载，和这台机器上 **DeepSeek Harness 本体**（指向 3080）
是同一套做法。声音工坊那个还把应用中心的启动/停止接到了容器的 `docker start/stop` 上。

安装走飞牛官方 CLI（需要 root，因为它要连 `/run/trim_app_cgi/rpcbroker`）：

```bash
cd fnos-app && ./build.sh && appcenter-cli install-fpk "$PWD/mc-ai.fpk"
```

也可以在控制台 **系统** 页点下载按钮拿到 fpk，再去 **应用中心 → 手动安装 → 从电脑上传**。
（`webui.js` 里用白名单映射提供 `/mc-ai.fpk` 和 `/gpt-sovits.fpk` 两个下载口。）

细节分别见 `fnos-app/README.md` 和 `fnos-app-sovits/README.md`。

## 架构

```
你在游戏里打字
      │
      ▼
 bot.on('chat')            src/index.js   过滤自己/白名单/昵称前缀
      │
      ▼
 Brain 任务队列             src/brain.js   一次只跑一个任务，可被打断
      │
      ▼
 ┌─────────── ReAct 循环 ───────────┐
 │ 1. describeState()  src/state.js  │  把世界压缩成文字：坐标/血量/背包/周围实体
 │ 2. 调 DeepSeek 要一个 JSON 动作    │  src/llm.js
 │ 3. executeSkill()   src/skills.js │  执行一个原子动作，拿回 Observation
 │ 4. 回到 1（最多 30 步）            │
 └───────────────────────────────────┘
      │
      ▼
 mineflayer 操作真实玩家实体（寻路 / 挖掘 / 合成 / 攻击 / 聊天）
```

模型每一步只输出**一个**动作，看到结果再决定下一步，所以挖不到、走不到、材料不够
这类失败它能自己换个办法重试，而不是一条道走到黑。

### 文件说明

| 文件 | 作用 |
| --- | --- |
| `src/panel.js` | **控制面板**：托管网页 + fork/监管 bot 子进程 + 调 docker 管服务器 |
| `src/index.js` | **bot 本体**：连服、断线重连、聊天监听、自动进食/反击 |
| `src/sysctl.js` | 用 docker CLI 查/启/停/重启 Minecraft 容器 |
| `src/container.js` | 按现有容器配置拼 `docker run` 参数（覆盖 VERSION/TYPE 等环境变量） |
| `src/worlds.js` | 多存档管理：列表、新建、重命名、删除、tar 备份/恢复、写入模组文件（走 docker，面板无需宿主机目录权限） |
| `src/updater.js` | 服务端更新器：Mojang 版本清单检查、mineflayer 兼容性判断、安全更新+失败回滚、定时自动更新、同步 Via 协议桥模组 |
| `src/brain.js` | ReAct 决策循环 + 系统提示词 |
| `src/skills.js` | 24 个原子动作的实现 |
| `src/state.js` | 世界状态摘要（文字版给模型，JSON 版给网页）、事件日志 |
| `src/llm.js` | DeepSeek / OpenAI 兼容 API 客户端 + 健壮的 JSON 提取 + API Key 解析（`loadApiKey`） |
| `src/models.js` | 模型自动检测：用当前 baseUrl + API Key 调 `GET /models`，返回可用模型 id（内存缓存 5 分钟） |
| `src/players.js` | 玩家管理员权限（OP）：读 ops.json、列在线玩家、`rcon-cli op/deop` 赋予/取消管理员 |
| `src/webui.js` | Web 控制台的 HTTP + WebSocket 服务（含 `/api/addons` 接口） |
| `src/addons.js` | **模组/插件管理**：列文件、上传、启停、删除、Modrinth 搜索安装、切换服务端类型 |
| `public/index.html` | 控制台前端（单文件，无构建步骤） |
| `config.json` | 全部配置 |
| `bg-start.sh` / `bg-stop.sh` | 后台常驻启动/停止面板 |
| `start.sh` | 前台启动（Ctrl-C 会连带停掉 bot） |
| `tools/fake-player.js` | 测试用假玩家 |
| `tools/test-ui.mjs` | Web 控制台协议自检 |
| `tools/test-apikey.mjs` | 密钥存取与掩码自检 |
| `tools/test-system.mjs` | 启停/重启全流程自检 |
| `tools/make-icons.mjs` | 生成应用图标（手写 PNG 编码，无外部依赖） |
| `fnos-app/` | 飞牛应用包源码：MC-AI 控制台图标 |
| `fnos-app-sovits/` | 飞牛应用包源码：声音工坊图标（docker 容器外壳） |
| `logs/panel.out` | 面板 + bot 的合并输出（后台模式） |
| `logs/bot-*.log` / `logs/panel-*.log` | 按天切分的运行日志 |

---

## 可用动作（AI 能做的事）

| 分类 | 动作 |
| --- | --- |
| 移动 | `goto` `goto_player` `follow_player` `flee` |
| 采集 | `mine_block` `gather` `pick_up_items` `scan_blocks` |
| 制造 | `craft` `equip` `place_block` |
| 战斗 | `attack` |
| 生存 | `eat` `sleep` |
| 物品 | `inventory` `drop_item` `give_player` `store_item` `take_item` |
| 其它 | `look_at` `chat` `wait` `stop` `status` `finish` |

`mine_block` 会自动寻路、自动换合适的工具、挖完走过去捡掉落物；
`craft` 会先看能不能徒手合成，不行就自动找附近的工作台。

---

## 模型自动检测（⚙️ 高级设置）

打开控制台 **⚙️ 高级设置 → 🤖 模型 (LLM)**，模型输入框会：

- 页面加载 / 保存设置后自动调用后端 `/api/models`（GET/POST），向后端接口的 `GET <baseUrl>/models`
  询问可用模型列表，填充输入框的下拉候选（datalist，可直接输入关键字过滤或手动填模型 id）；
- 旁边有「🔍 检测模型」按钮可强制刷新；换 API 地址或 API Key 后会自动/手动重新检测；
- 当前模型不在检测结果里时，下方会给出警告提示；检测失败（网络/401/接口不支持 /models）会直接显示错误原因。
- 接口地址为 OpenAI 兼容格式，如 `https://api.deepseek.com` 或
  `https://maas.qianwenaiapi.com/compatible-mode/v1`；选 `deepseek-v4.1-flash` 即使用该模型。

对应接口：`GET /api/models[?force=1]`、`POST /api/models { baseUrl?, apiKey?, force? }`（apiKey 省略或传掩码时用已保存的 key）。

## 配置（`config.json`）

```jsonc
{
  "bot": {
    "username": "AIMI",        // 角色名
    "owners": [],              // 白名单；留空 = 谁说话都听
    "requireMention": false,   // true = 必须 @AIMI 才响应
    "allowServerCommands": false  // 禁止 AI 执行 / 开头的服务器指令
  },
  "llm": {
    "model": "deepseek-v4.1-flash", // 可在控制台「高级设置」里自动检测并切换
    "apiKeyFile": "/vol1/@appshare/DeepSeekHarness/.dsh/.credentials.yaml"
  },
  "agent": {
    "maxSteps": 30             // 单个任务最多几步
  },
  "behavior": {
    "autoEat": true,           // 饿了自动吃
    "autoDefend": true         // 血少时自动反击
  }
}
```

也可用环境变量覆盖：`MC_HOST` `MC_PORT` `MC_VERSION` `MC_USERNAME` `LLM_MODEL`。

**建议**：服务器人多了以后把 `owners` 填上自己的游戏名，免得别人指挥你的 AI。

### 自动更新服务端（`config.json` → `panel.autoUpdate`）

```jsonc
"panel": {
  "autoUpdate": {
    "enabled": true,            // 定时检查并自动更新到 bot 能连的最新正式版
    "intervalHours": 24,        // 检查间隔（小时）
    "allowIncompatible": false  // true = 即使 bot 不支持也强制自动更新（不推荐）
  }
}
```

- **兼容性判断**：mineflayer 直接支持 → 协议号相同（如 1.21.7↔1.21.8）→
  服务端装了 `ViaFabric + ViaBackwards` 协议桥时用 mineflayer 最高支持版本连接。
- **更新流程**（页面手动更新和自动更新同一套）：暂停 bot → 存盘停服 → 备份当前存档 →
  如有 Via 模组则从 Modrinth 按目标版本同步（严格模式：找不到对应版本就中止）→
  旧容器改名备份 → 按原配置重建容器（覆盖 `VERSION`）→ 等 RCON 就绪；
  任一步失败自动回滚旧容器 + 更新前存档，并尝试恢复旧版 Via 模组。
- 成功后自动把 `server.version` 改成与新版协议一致的 mineflayer 版本并让 bot 重连；
  旧 `.bak-*` 容器只保留最近 2 个。
- 手动更新还可选“强制更新”（bot 不兼容时二次确认）；`?reinstall` 可在同版本下重新部署容器做演练。



### 服务器视距设置

「🖥 系统」页的 **🔭 服务器视距** 卡片可以读取/修改：

- `view-distance`：3~32，玩家能看到的区块范围（客户端实际渲染距离还要看客户端自己的渲染距离设置）；
- `simulation-distance`：3~32，刷怪/实体 tick 范围。

点「保存并重启」会写入 `/data/server.properties` 并自动优雅重启服务器（存盘→停服→启服→等就绪→按存档绑定自动拉起 bot）。
对应接口：`GET /api/server/view`、`POST /api/server/view { viewDistance, simulationDistance }`。

### 机器人调教（上下文与响应延迟）

- **只响应真正的玩家聊天**：忽略 RCON / 系统公告 / 命令反馈 / 地图 tellraw，避免把系统消息当成玩家指令。
- **默认只理会 @ 它的消息**（`bot.requireMention=true`）：`@AIMI 过来` 或 `AIMI 过来` 才会触发；想恢复普通聊天也响应，把高级设置里的「需要 @ 才响应」关掉即可。
- **断线/切档自动作废旧任务**：暂停重连或连接结束时立即 `dispose()` 旧 Brain（取消当前动作、清空队列），不会出现两个任务/两个上下文同时跑、互相把旧消息当成新指令的问题。
- **上下文只保留当前指令**：`【最近事件】` 只放环境/战斗/进出游戏事件，不放历史玩家聊天；系统提示明确告诉它 assistant 历史是它自己、Observation 是动作结果。
- **响应速度**：
  - 单任务最长 `agent.maxTaskSeconds`（默认 120 秒），避免一个挖矿任务卡十几分钟；
  - 排队旧消息超过 `agent.queueMaxAgeSeconds`（默认 60 秒）自动跳过，不回答过期指令；
  - 队列上限 `agent.maxQueue`（默认 6），满了丢最旧的；
  - 忙时先快速回一句"收到，我忙完就来"（`agent.ackWhenBusy`，8 秒内只回一次）。

### 玩家权限（OP）

「🖥 系统」页底部的 **玩家权限（OP）** 卡片可以查看当前管理员、在线玩家，输入玩家名赋予管理员
（OP 等级 4，立即生效并写入 `/data/ops.json`），也可以一键取消。玩家名区分大小写，离线模式下必须和进服时完全一致。

对应接口：`GET /api/players`、`POST /api/players/op { name }`、`POST /api/players/deop { name }`。
命令行也可以：`docker exec minecraft-server rcon-cli op 玩家名` / `deop 玩家名`。
AI 角色 `AIMI` 已赋予管理员权限。

### 多存档管理

- 存档即 `/data` 下含 `level.dat` 的目录，当前存档由 `server.properties` 的 `level-name` 决定。
- 备份存放在 `/data/world-backups/*.tar.gz`；恢复时会把同名旧世界移到 `world-backups/trash/`，
  解压前校验 tar 内路径（拒绝绝对路径、`..`、符号链接），解压后 `chown` 回容器 UID/GID 并切换 `level-name`。
- 备份前若服务器在运行会先 RCON `save-off` / `save-all flush`，备份完 `save-on`。
- 相关接口：`GET /api/worlds`、`POST /api/worlds/{create|switch|rename|delete|backup|restore|backup-delete}`；
  更新接口：`GET /api/update[?force=1]`、`POST /api/update/check`、`POST /api/update/run`。

### 本地控制台

`start.sh` 跑起来后，可以直接在终端里打字下指令（跟在游戏里说一样），另外：

- `!status` —— 看坐标/血量 + LLM token 消耗
- `!quit` —— 退出

---

## ⚠️ 踩过的坑（重要）

### 1. 出生点保护会让 bot 挖不动方块（已修复）

原版 `server.properties` 里 `spawn-protection=16`，**非 OP 玩家在世界出生点
16 格内不能破坏方块**，而 bot 进服时正好生成在出生点附近。

坑在于：**mineflayer 的 `bot.dig()` 是"乐观"的**——它按计算好的时间发完数据包就返回成功，
并在本地把方块直接改成空气（`digging.js` 里的 `_updateBlockState(pos, 0)`），
**根本不检查服务器是否真的认了这次挖掘**。所以表现是"挖矿成功、背包空空"，日志里
只有服务器的一句 `Mismatch in destroy block pos`。

已把 `spawn-protection` 改成 `0`。相关改动写进了 `skills.js`：
挖掘结果以**背包是否真的变多**为准，而不是以 `dig()` 是否返回成功为准。

> 想恢复出生点保护的话，改回 `spawn-protection=16` 并重启，同时把 bot 的账号 `op` 掉即可
> （OP 可以绕过出生点保护）：`docker exec minecraft-server rcon-cli op AIMI`

### 2. 协议版本：现在 `server.version` 用 `26.1`（经 Via 协议桥连 26.4.1）

服务器是 **26.4.1**（协议 779），mineflayer 最高只支持到 **26.1**（协议 775），
所以服务端通过 `ViaFabric + ViaVersion + ViaBackwards` 做协议翻译，`config.json` 里
`"version": "26.1"` 能正常连上。手动改成 26.4.1 会提示 mineflayer 不支持；
如果协议桥模组被删掉，bot 会被踢 `differentVersionError`。

### 3. mineflayer 必须 ≥ 4.39.1

26.3+ 服务端要求每个客户端 tick 末尾发送 `tick_end` 包。mineflayer 4.39.0 不发，
进服约 1 秒后会被踢 `multiplayer.disconnect.invalid_player_movement`（见 mineflayer#4189）。
本项目已升级到 **4.39.1**（`tick_end` 修复）；用协议桥连接新版本服务端也是同样要求。

### 4. 面板需要 docker 权限 + systemd 常驻

面板以 `deepseek-harness` 用户运行，要把该用户加入 `docker` 组（`usermod -aG docker deepseek-harness`），
否则「模组 / 存档 / 启停服务器」都会报 `dial unix /var/run/docker.sock: permission denied`。
已改为 systemd 常驻（`/etc/systemd/system/mc-ai.service`，开机自启、崩溃自动拉起）：

```bash
systemctl status mc-ai
systemctl restart mc-ai
journalctl -u mc-ai -f
```

### 5. 空服暂停（pause-when-empty-seconds）

26.4.1 的 `server.properties` 默认 `pause-when-empty-seconds=60`，空服 60 秒后会进入暂停状态，
外部状态探测/首次连接容易超时。本机已设为 `0`。

### 6. 用 RCON `/stop` 关服会"关不掉"（已修复）

容器当初是用 `--restart unless-stopped` 起的（为了崩了能自动拉回来）。
于是用 RCON `/stop` 让 java 退出后，**docker 会在 3 秒内把容器又拉起来**，
轮询根本抓不到 `running=false` 的那个瞬间，现象就是"发了 stop 命令但服务器还活着"，
日志里连一句 Stopping/Saving 都看不到（因为你看的那段日志已经是重启后的新进程了）。

正确做法是用 `docker stop`：

- 它给容器 PID 1 发 SIGTERM，itzg 的入口脚本（`mc-server-runner`）收到后会执行
  `/stop` 并把存档写完再退出 —— 日志里能看到完整的 `Saving worlds` / `All dimensions are saved`；
- 同时 docker 会把容器标记成「手动停止」，`restart` 策略不会再来复活它。

改完之后关服从 79 秒（超时后强杀）变成 **2 秒正常收尾**。

### 7. `pkill -f "xxx.js"` 会把自己也杀掉

`pkill -f` 匹配的是完整命令行，而当前这条 bash 命令里就含这个字符串，
所以它会先杀掉自己。用 `pkill -f "xxx[.]js"` 这种带字符类的写法来避免。

---

## 常见问题

**Q: 连不上服务器？**
先确认服务器起来了：`docker exec minecraft-server rcon-cli list`。
日志里 `⚠️ 连接失败: ECONNREFUSED` 就是服务器没开。

**Q: AI 说自己"做到了"但其实没做？**
看 `logs/bot-*.log`。每一步的 `[动作] 思考` 和 `结果` 都有记录。
真伪以服务器为准，比如：`docker exec minecraft-server rcon-cli data get entity AIMI Inventory`

**Q: 反应太慢？**
默认 `deepseek-flash`（约 1.3 秒/步）。`deepseek-v4-pro` 更聪明但约 3.3 秒/步。
调低 `agent.maxSteps`、或把 `llm.reasoningEffort` 设为 `"low"` 也能提速。

**Q: 想加新动作？**
在 `src/skills.js` 的 `SKILLS` 里加一个条目（`desc` + `args` + `run`），
它会自动出现在系统提示词的技能清单里，不用改别的地方。

**Q: 资源占用？**
服务器 `MEMORY=4G`（宿主机可用内存约 7G，原来配的 12G 会 OOM）；
AI 进程约 100–200MB。
