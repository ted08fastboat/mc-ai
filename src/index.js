/**
 * AI 玩家主程序：连接 Minecraft 服务器，监听聊天，交给 LLM 决策。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import mineflayer from 'mineflayer';
import pathfinderPkg from 'mineflayer-pathfinder';
import collectBlockPkg from 'mineflayer-collectblock';
import toolPkg from 'mineflayer-tool';
import armorManager from 'mineflayer-armor-manager';

import { LLM } from './llm.js';
import { watchLatency } from './latency.js';
import { EventLog, setupEventLog, shortStatus, snapshot } from './state.js';
import { Brain } from './brain.js';
import { sleep } from './skills.js';

const { pathfinder, Movements } = pathfinderPkg;
const collectblock = collectBlockPkg.plugin || collectBlockPkg;
const toolPlugin = toolPkg.plugin || toolPkg;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/* ------------------------------ 配置与日志 ------------------------------ */

function loadConfig() {
  const raw = fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8');
  const cfg = JSON.parse(raw);
  if (process.env.MC_HOST) cfg.server.host = process.env.MC_HOST;
  if (process.env.MC_PORT) cfg.server.port = Number(process.env.MC_PORT);
  if (process.env.MC_VERSION) cfg.server.version = process.env.MC_VERSION;
  if (process.env.MC_USERNAME) cfg.bot.username = process.env.MC_USERNAME;
  if (process.env.LLM_MODEL) cfg.llm.model = process.env.LLM_MODEL;
  return cfg;
}

const LOG_DIR = path.join(ROOT, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });
/** 本地日期 yyyy-mm-dd（跨天自动换新日志文件） */
function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const botLogFile = () => path.join(LOG_DIR, `bot-${localDate()}.log`);

/** 是否被控制面板以子进程方式拉起（有 IPC 通道） */
const toParent = (msg) => {
  if (typeof process.send === 'function' && process.connected) {
    try {
      process.send(msg);
    } catch {
      /* ignore */
    }
  }
};

function log(...args) {
  const line = args
    .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
    .join(' ');
  const stamped = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${line}`;
  console.log(stamped);
  try {
    fs.appendFileSync(botLogFile(), stamped + '\n');
  } catch {
    /* ignore */
  }
  toParent({ t: 'log', line: stamped });
}

/* ------------------------------ 运行时配置 ------------------------------ */

/** 这些配置改了要重建连接才生效（由面板负责提示） */
const CONFIG_FILE = path.join(ROOT, 'config.json');

function deepSet(obj, dotted, value) {
  const keys = dotted.split('.');
  const last = keys.pop();
  let cur = obj;
  for (const k of keys) {
    if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {};
    cur = cur[k];
  }
  cur[last] = value;
}

/** 把嵌套对象拍平成 { 'a.b': v } */
function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

/**
 * 应用控制面板下发的配置补丁（只改内存，config.json 由面板负责写）。
 * 这些字段都是热生效的：llm / agent / behavior / state。
 */
function applyConfigLive(patch) {
  const changed = [];
  for (const [key, value] of Object.entries(flatten(patch))) {
    deepSet(cfg, key, value);
    changed.push(key);
  }

  llm.cfg = cfg.llm;
  if (!llm.cfg.apiKey) delete llm.cfg.apiKey;
  // API Key 是启动时解析并缓存的，改完必须重新解析，否则改了不生效
  try {
    llm.reloadKey();
    log(`🔑 已应用新配置（${changed.length} 项），模型凭证已重新加载`);
  } catch (err) {
    log(`⚠️ 重新加载 LLM Key 失败: ${err.message}`);
  }
  if (brain) brain.cfg = cfg;
  return changed;
}

/* -------------------------------- 主流程 -------------------------------- */

const cfg = loadConfig();
let events = new EventLog(14);
const llm = new LLM(cfg.llm, log);

let bot = null;
let brain = null;
/** bot 是否真的在游戏里。断开后 bot.entity 仍是旧值，不能拿它当判据 */
let botConnected = false;
/** 正在建立连接（还没 spawn，也还没 end） */
let tabList = () => [];
let botConnecting = false;
let reconnectDelay = cfg.bot.reconnectDelayMs;
let shuttingDown = false;

function createBot() {
  // 先彻底废弃旧的 bot / Brain：旧任务绝不能在新连接上继续跑，
  // 否则两个 Brain 会同时处理聊天、互相混入上下文，看起来就像精神分裂。
  const oldBot = bot;
  const oldBrain = brain;
  bot = null;
  brain = null;
  if (oldBrain) {
    try {
      oldBrain.dispose();
    } catch {
      /* ignore */
    }
  }
  if (oldBot) {
    try {
      oldBot.removeAllListeners();
      oldBot.quit();
    } catch {
      /* ignore */
    }
  }

  botConnecting = true;
  events = new EventLog(14);
  log(`🔌 连接服务器 ${cfg.server.host}:${cfg.server.port}（版本 ${cfg.server.version}），角色名 ${cfg.bot.username}`);

  const thisBot = mineflayer.createBot({
    host: cfg.server.host,
    port: cfg.server.port,
    username: cfg.bot.username,
    version: cfg.server.version,
    auth: cfg.bot.auth || 'offline',
    // 关掉 mineflayer 自带的报错打印：连不上服务器时它会把整个堆栈刷进日志。
    // 下面有自己的 error 处理，输出更干净。
    hideErrors: true,
    checkTimeoutInterval: 60000
  });
  bot = thisBot;
  const readTab = watchLatency(thisBot);
  let latencyReady = false;
  tabList = () => {
    const rows = readTab();
    if (!latencyReady && rows.some(r => r.ping !== null)) {
      latencyReady = true;
      log('已收到游戏内玩家延迟数据');
    }
    return rows;
  };

  thisBot.loadPlugin(pathfinder);
  thisBot.loadPlugin(collectblock);
  thisBot.loadPlugin(toolPlugin);
  thisBot.loadPlugin(armorManager);

  const thisEvents = events;
  const thisBrain = new Brain({ bot: thisBot, llm, cfg, events: thisEvents, log });
  brain = thisBrain;
  setupEventLog(thisBot, thisEvents);

  thisBot.once('spawn', () => {
    if (thisBot !== bot) return;
    reconnectDelay = cfg.bot.reconnectDelayMs;
    botConnected = true;
    botConnecting = false;
    log(`✅ 已进入游戏！${shortStatus(thisBot)}`);
    thisEvents.push('我进入了游戏');

    // 寻路参数
    const movements = new Movements(thisBot);
    movements.canDig = true;
    movements.allow1by1towers = true;
    movements.maxDropDown = 4;
    thisBot.pathfinder.setMovements(movements);

    setTimeout(() => {
      if (thisBot !== bot) return;
      log(`   状态: 生命 ${thisBot.health}/20, 饥饿 ${thisBot.food}/20, 维度 ${thisBot.game.dimension}`);
      thisBrain.say('我上线啦，有事在聊天栏跟我说～');
    }, 2500);

    startAutoBehaviors();
  });

  thisBot.on('chat', (username, message, translate) => {
    if (thisBot !== bot) return;
    // 先同步到控制面板（包括 bot 自己说的话），再决定要不要当成指令
    toParent({ t: 'chat', username, message, self: username === thisBot.username });
    if (username === thisBot.username) return;

    // 只把真正的玩家普通聊天当成指令：
    // 服务端公告（[Rcon] ...）、命令反馈（[xxx: ...]）、地图 tellraw（如 version: v1.6.15）
    // 的 translate 不是 <%s> %s，且发送者也不在在线玩家列表里。
    const formatOk = translate === '<%s> %s' || translate === 'chat.type.text';
    const knownPlayer = !!thisBot.players?.[username] && username !== 'Rcon' && username !== 'Server';
    if (!formatOk || !knownPlayer) {
      log(`   （忽略非玩家消息 ${username || '?'}: ${String(message).slice(0, 50)}）`);
      return;
    }
    log(`💬 <${username}> ${message}`);

    const owners = cfg.bot.owners || [];
    if (owners.length && !owners.includes(username)) {
      log(`   （${username} 不在 owners 白名单里，忽略）`);
      return;
    }

    const mentionRe = new RegExp(`^\\s*@?${escapeRe(cfg.bot.username)}[:：,，]?\\s*`, 'i');
    const mentioned = mentionRe.test(message);
    if (cfg.bot.requireMention && !mentioned) return;

    let text = message.replace(mentionRe, '').trim();
    if (cfg.bot.chatPrefix) {
      if (!text.startsWith(cfg.bot.chatPrefix)) return;
      text = text.slice(cfg.bot.chatPrefix.length).trim();
    }
    if (!text) return;
    thisBrain.submit(username, text);
  });

  thisBot.on('whisper', (username, message) => {
    if (thisBot !== bot) return;
    if (username === thisBot.username) return;
    if (cfg.bot.owners?.length && !cfg.bot.owners.includes(username)) return;
    const text = String(message || '').trim();
    if (cfg.bot.chatPrefix && !text.startsWith(cfg.bot.chatPrefix)) return;
    thisBrain.submit(username, text.slice((cfg.bot.chatPrefix || '').length).trim());
  });

  thisBot.on('death', () => {
    if (thisBot !== bot) return;
    thisBrain.interrupt();
    log('💀 我死了，准备重生');
    thisEvents.push('我死了');
    setTimeout(() => {
      try {
        if (thisBot === bot) thisBot.respawn();
      } catch {
        /* ignore */
      }
    }, 1200);
  });

  thisBot.on('kicked', (reason) => {
    if (thisBot !== bot) return;
    botConnected = false;
    botConnecting = false;
    const text = typeof reason === 'string' ? reason : JSON.stringify(reason);
    log(`👢 被服务器踢出: ${text}`);
    thisEvents.push('我被踢出服务器');
  });

  thisBot.on('error', (err) => {
    if (thisBot !== bot) return;
    const msg = err?.message || String(err);
    if (/ECONNREFUSED|EHOSTUNREACH|ETIMEDOUT|ENOTFOUND/.test(msg)) {
      log(`⚠️ 连接失败: ${msg}`);
    } else {
      log(`⚠️ 错误: ${msg}`);
    }
  });

  thisBot.on('end', (reason) => {
    if (thisBot !== bot) return;
    botConnected = false;
    botConnecting = false;
    // 断开时立刻取消当前任务和队列，避免旧任务在断线/重连期间继续跑
    try {
      thisBrain.dispose();
    } catch {
      /* ignore */
    }
    if (bot === thisBot) bot = null;
    if (brain === thisBrain) brain = null;
    log(`🔌 连接结束（${reason || '未知原因'}）`);
    if (shuttingDown) return;
    if (reconnectPaused) {
      log('   已暂停重连，等待服务器就绪后由控制面板恢复');
      return;
    }
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 1.6, cfg.bot.maxReconnectDelayMs);
    log(`   ${Math.round(delay / 1000)} 秒后重连…`);
    setTimeout(() => {
      if (!shuttingDown && !reconnectPaused) createBot();
    }, delay);
  });
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* ----------------------------- 自动行为 ----------------------------- */

let autoBehaviorTimer = null;

function startAutoBehaviors() {
  if (autoBehaviorTimer) clearInterval(autoBehaviorTimer);
  let lastPickup = 0, lastFlee = 0, acting = false;
  const current = bot, agent = brain;
  autoBehaviorTimer = setInterval(async () => {
    if (acting || current !== bot || !botConnected || !current?.entity || !agent || agent.disposed || current.health <= 0) return;
    acting = true;
    try {
      const behavior = cfg.behavior;
      const threat = behavior.autoDefend && current.nearestEntity(e =>
        e.kind === 'Hostile mobs' && e.position && e.position.distanceTo(current.entity.position) < 5);
      const critical = threat && (current.health <= 6 || threat.name === 'creeper');
      if (critical && Date.now() - lastFlee > 15000) {
        lastFlee = Date.now();
        if (agent.busy) {
          agent.interrupt({clearQueue:false});
          log('⚠️ 遭遇危险，已中止当前动作，优先撤退');
          await sleep(100);
        }
        if (!agent.busy && current === bot) await agent.runManual('flee', {distance:12});
        return;
      }
      if (agent.busy) return;
      if (behavior.autoEat && current.food < behavior.autoEatThreshold &&
          current.inventory.items().some(i => current.registry.foodsByName?.[i.name])) {
        const result = await agent.runManual('eat');
        log('🍖 自动进食 ' + result);
        return;
      }
      if (threat && current.health < 12) {
        await current.lookAt(threat.position.offset(0,(threat.height || 1.6)*0.85,0), true);
        if (current === bot && !agent.busy && !agent.disposed && threat.isValid) current.attack(threat);
        return;
      }
      if (!threat && behavior.autoPickupDrops && Date.now()-lastPickup > 20000 &&
          current.inventory.emptySlotCount() > 0 && current.nearestEntity(e =>
            e.name === 'item' && e.position?.distanceTo(current.entity.position) < 5)) {
        lastPickup = Date.now();
        const result = await agent.runManual('pick_up_items', {radius:5},true);
        log('🎒 自动拾取 ' + result);
      }
    } catch (err) {
      if (!agent.cancelled && !agent.disposed && !/没有食物/.test(err.message)) log('自动行为未完成 ' + err.message);
    } finally { acting = false; }
  }, 2000);
}

/* ----------------------------- 本地控制台 ----------------------------- */

function startConsole() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    if (text === '!quit' || text === '!exit') {
      shutdown();
      return;
    }
    if (text === '!status') {
      log(`状态: ${shortStatus(bot)} | LLM ${llm.stats()}`);
      return;
    }
    if (!brain) return;
    brain.submit('控制台', text);
  });
}

function shutdown() {
  shuttingDown = true;
  log('👋 正在退出…');
  try {
    if (brain) brain.interrupt();
    if (bot) {
      brain?.say('我先下线啦，拜拜～');
      setTimeout(() => {
        try {
          bot.quit();
        } catch {
          /* ignore */
        }
        process.exit(0);
      }, 600);
    } else {
      process.exit(0);
    }
  } catch {
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/* --------------------------- 与控制面板通信 --------------------------- */

/**
 * 暂停重连：面板在关服/重启服务器前会先调用，
 * 免得 bot 对着关掉的服务器疯狂重试、刷屏日志。
 */
let reconnectPaused = false;

function pauseReconnect(reason) {
  reconnectPaused = true;
  log(`⏸  暂停重连${reason ? `（${reason}）` : ''}`);
  try {
    if (brain) brain.dispose();
  } catch {
    /* ignore */
  }
  try {
    if (bot) bot.quit();
  } catch {
    /* ignore */
  }
}

function resumeReconnect() {
  reconnectPaused = false;
  reconnectDelay = cfg.bot.reconnectDelayMs;

  if (botConnected || botConnecting) {
    log('▶️  已恢复（bot 还在连接中，无需重建）');
    return;
  }
  log('▶️  恢复连接，正在重连服务器…');
  createBot();
}

function currentState() {
  return {
    bot: botConnected && bot ? snapshot(bot) : { online: false },
    tab: botConnected && bot ? tabList() : [],
    busy: !!brain?.busy,
    queue: brain?.queue?.length || 0,
    task: brain?.currentTask || null,
    llm: {
      model: llm.model,
      calls: llm.calls,
      promptTokens: llm.promptTokens,
      completionTokens: llm.completionTokens
    }
  };
}

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  try {
    switch (msg.t) {
      case 'cmd':
        brain?.submit('Web控制台', String(msg.text || ''));
        break;
      case 'say':
        if (msg.text && bot) bot.chat(String(msg.text).slice(0, 200));
        break;
      case 'interrupt':
        brain?.interrupt();
        break;
      case 'clearQueue':
        if (brain) brain.queue = [];
        break;
      case 'reconnect':
        if (bot) bot.quit();
        break;
      case 'disconnectAndPause':
        pauseReconnect(msg.reason);
        break;
      case 'resumeReconnect':
        resumeReconnect();
        break;
      case 'applyConfig':
        applyConfigLive(msg.patch || {});
        break;
      case 'skill': {
        if (!bot?.entity) throw new Error('bot 还没进入游戏');
        if (!brain || brain.disposed) throw Error('机器人未就绪');
        log(`🕹  [控制台] 手动执行 ${msg.name} ${JSON.stringify(msg.args || {})}`);
        const out = await brain.runManual(msg.name, msg.args);
        const text = typeof out === 'string' ? out : JSON.stringify(out);
        log(`  ↳ 结果: ${text.slice(0, 220)}`);
        toParent({ t: 'toast', level: 'ok', text: `[${msg.name}] ${text}` });
        break;
      }
      default:
        break;
    }
  } catch (err) {
    log(`⚠️ 处理面板指令 ${msg.t} 失败: ${err.message}`);
    toParent({ t: 'toast', level: 'error', text: `[${msg.t}] ${err.message}` });
  }
});

/* ------------------------------- 启动 ------------------------------- */

log('=== Minecraft AI 角色启动 ===');
log(`模型: ${llm.model} | 日志: ${botLogFile()}`);
toParent({ t: 'ready' });

createBot();

// 每秒把状态推给面板
setInterval(() => toParent({ t: 'state', state: currentState() }), 1000);

// 只有在终端里直接跑时才开本地控制台
if (process.stdin.isTTY) startConsole();
