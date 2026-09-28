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

- 版本：原版 **1.21.7**，端口 `25565`（RCON `25575`）
- 世界数据：`/vol1/docker/volumes/b1118d3618344dac45bfe4c2409039f6d3e465dc4c709dec932bdfec099991e4/_data`
- 离线模式（`online-mode=false`），所以任何名字都能进，包括 bot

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
| **🖥 系统** | 启动 / 重启 / 关闭 **Minecraft 服务器** 和 **AI 角色进程**，并显示容器状态、健康检查、运行时长、在线玩家、bot 的 PID 与重启次数。危险操作都有二次确认 |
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
| `src/brain.js` | ReAct 决策循环 + 系统提示词 |
| `src/skills.js` | 24 个原子动作的实现 |
| `src/state.js` | 世界状态摘要（文字版给模型，JSON 版给网页）、事件日志 |
| `src/llm.js` | DeepSeek API 客户端 + 健壮的 JSON 提取 |
| `src/webui.js` | Web 控制台的 HTTP + WebSocket 服务 |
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
    "model": "deepseek-flash", // 也可换 deepseek-v4-pro（更强但慢2.5倍）
    "apiKey": "",              // 直接填 Key，或改用下面的两种方式
    "apiKeyEnv": "DEEPSEEK_API_KEY",   // 从环境变量读
    "apiKeyFile": ""           // 从一个 yaml 文件里读（形如 DEEPSEEK_API_KEY: "sk-..."）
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

### 2. 协议版本：要给 mineflayer 传 `1.21.8`

服务器是 **1.21.7**，但 mineflayer 的 `testedVersions` 里没有 1.21.7
（minecraft-data 里 1.21.7 的协议号还写错成了 767）。
1.21.7 和 1.21.8 是**同一个协议号 772**，所以 `config.json` 里
`"version": "1.21.8"` 能正常连上 1.21.7 的服务器。**别改成 1.21.7**，会被服务器拒绝：

```
This server is version 1.21.7, you are using version 1.21
```

### 4. 用 RCON `/stop` 关服会"关不掉"（已修复）

容器当初是用 `--restart unless-stopped` 起的（为了崩了能自动拉回来）。
于是用 RCON `/stop` 让 java 退出后，**docker 会在 3 秒内把容器又拉起来**，
轮询根本抓不到 `running=false` 的那个瞬间，现象就是"发了 stop 命令但服务器还活着"，
日志里连一句 Stopping/Saving 都看不到（因为你看的那段日志已经是重启后的新进程了）。

正确做法是用 `docker stop`：

- 它给容器 PID 1 发 SIGTERM，itzg 的入口脚本（`mc-server-runner`）收到后会执行
  `/stop` 并把存档写完再退出 —— 日志里能看到完整的 `Saving worlds` / `All dimensions are saved`；
- 同时 docker 会把容器标记成「手动停止」，`restart` 策略不会再来复活它。

改完之后关服从 79 秒（超时后强杀）变成 **2 秒正常收尾**。

### 5. `pkill -f "xxx.js"` 会把自己也杀掉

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
