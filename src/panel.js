/**
 * 控制面板进程（常驻）：
 *   - 托管 Web 控制台（HTTP + WebSocket）
 *   - 以子进程方式启动 / 停止 / 重启 bot
 *   - 通过 docker CLI 启动 / 停止 / 重启 Minecraft 服务器
 *
 * 关键点：面板和被它管理的 bot 是两个进程，所以"停止 bot"之后
 * 网页依然活着，还能再把 bot 启动回来。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork } from 'node:child_process';

import { policy, waitForBot } from './update-policy.js';
import { createMonitor } from './latency.js';
import { createPoller } from './poll.js';
import { createWebUI } from './webui.js';
import { createSysctl, run } from './sysctl.js';
import { createAddons } from './addons.js';
import { createWorlds } from './worlds.js';
import { createUpdater } from './updater.js';
import { listModels } from './models.js';
import { createPlayers } from './players.js';
import { skillList } from './skills.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');
const BOT_ENTRY = path.join(__dirname, 'index.js');
const SECRET_MASK = '••••••••';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------ 日志 ------------------------------ */

const LOG_DIR = path.join(ROOT, 'logs');
fs.mkdirSync(LOG_DIR, { recursive: true });

/** 本地日期 yyyy-mm-dd（日志按天切分，跨天自动换新文件） */
function localDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const panelLogFile = () => path.join(LOG_DIR, `panel-${localDate()}.log`);

let webui = null;
let broadcast = () => {};

function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  const stamped = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${line}`;
  console.log(stamped);
  try {
    fs.appendFileSync(panelLogFile(), stamped + '\n');
  } catch {
    /* ignore */
  }
  broadcast({ type: 'log', line: stamped });
}

/* ------------------------------ 单实例锁 ------------------------------ */

const LOCK_FILE = path.join(LOG_DIR, 'panel.lock');

/**
 * 保证同一时间只有一个面板在跑。
 * 否则两个面板会各起一个 bot，两个同名账号互相顶掉（duplicate_login），无限打架。
 */
function acquireLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
      if (info.pid && info.pid !== process.pid) {
        let alive = false;
        try {
          process.kill(info.pid, 0);
          alive = true;
        } catch {
          alive = false;
        }
        if (alive) return { ok: false, pid: info.pid, since: info.startedAt };
      }
    }
  } catch {
    /* 锁文件坏了就当没有 */
  }
  try {
    fs.writeFileSync(
      LOCK_FILE,
      JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
      { mode: 0o666 }
    );
  } catch {
    /* 写不了锁也不阻塞启动 */
  }
  return { ok: true };
}

function releaseLock() {
  try {
    const info = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (info.pid === process.pid) fs.unlinkSync(LOCK_FILE);
  } catch {
    /* ignore */
  }
}

/* ------------------------------ 配置 ------------------------------ */

function readConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

let cfg = readConfig();

const RESTART_KEYS = [
  'server.host', 'server.port', 'server.version',
  'bot.username', 'web.port', 'web.host'
];

function flatten(obj, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(obj || {})) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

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

function getSafeConfig() {
  const copy = JSON.parse(JSON.stringify(cfg));
  if (copy.llm?.apiKey) copy.llm.apiKey = SECRET_MASK;
  if (copy.web) delete copy.web.token;
  copy.panel ||= {};
  copy.panel.autoUpdate = policy(copy.panel.autoUpdate);
  return copy;
}

function writeConfig() {
  const tmp = CONFIG_FILE + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode:0o600, flag:'wx', flush:true });
    fs.renameSync(tmp, CONFIG_FILE);
  } finally { fs.rmSync(tmp, { force:true }); }
}

function setConfig(patch) {
  if (serverBusy) throw Error('服务端操作期间请稍后再保存设置');
  const old = cfg;
  const update = patch?.panel?.autoUpdate;
  if (update) {
    const { startHour = 3, endHour = 5, intervalHours = 24 } = { ...cfg.panel?.autoUpdate, ...update };
    if (![startHour,endHour].every(n => Number.isInteger(n) && n >= 0 && n <= 23) || startHour === endHour)
      throw Error('维护时段必须是 0 到 23 的两个不同整点');
    if (!Number.isInteger(intervalHours) || intervalHours < 1 || intervalHours > 720) throw Error('检查间隔应为 1 到 720 个整小时');
  }
  const needReconnect = [];
  const accepted = {};
  const next = structuredClone(cfg);
  for (const [key, value] of Object.entries(flatten(patch))) {
    if (value === SECRET_MASK || key === 'web.token') continue;
    if (!/^(llm|server|web|state|bot|agent|behavior|panel\.autoUpdate)\.[a-zA-Z][a-zA-Z0-9_]*$/.test(key)
        || key.endsWith('.constructor')) throw Error('不支持的设置项');
    deepSet(next, key, value);
    deepSet(accepted, key, value);
    if (RESTART_KEYS.includes(key)) needReconnect.push(key);
  }
  if (next.llm && !next.llm.apiKey) delete next.llm.apiKey;
  cfg = next;
  try { writeConfig(); } catch (err) { cfg = old; throw err; }
  // 让运行中的 bot 立刻用上新配置（它自己不再写文件）
  sendToBot({ t: 'applyConfig', patch:accepted });

  const uniq = [...new Set(needReconnect)];
  log(`⚙️  设置已更新${uniq.length ? `（重启后生效: ${uniq.join(', ')}）` : ''}`);
  return { needReconnect: uniq };
}

/* ------------------------------ bot 子进程 ------------------------------ */

let child = null;
let botStatus = 'stopped'; // stopped | starting | running | stopping | crashed
let botStartedAt = 0;
let botRestarts = 0;
let stopRequested = false;
let crashCount = 0;
let restartTimer = null;
let lastBotState = null;
let botStateAt = 0;
let botGeneration = 0;
function botState() {
  const s = lastBotState;
  return { running:!!child, online:!!s?.bot?.online && Date.now()-botStateAt < 4000, at:botStateAt,
    generation:botGeneration, username:s?.bot?.username, busy:s?.busy, queue:s?.queue };
}

function sendToBot(msg) {
  if (child && child.connected) {
    try {
      child.send(msg);
      return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

function startBot() {
  if (child) return 'bot 已经在运行';
  clearTimeout(restartTimer);
  stopRequested = false;
  botStatus = 'starting';
  botStartedAt = Date.now();

  log('▶️  启动 bot 进程…');
  child = fork(BOT_ENTRY, [], {
    cwd: ROOT,
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: process.env
  });

  child.on('message', onBotMessage);
  child.on('exit', onBotExit);
  child.on('error', (err) => log(`⚠️ bot 子进程错误: ${err.message}`));
  return '正在启动 bot…';
}

function onBotMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  switch (msg.t) {
    case 'log':
      // 子进程的 stdout 已经被继承到本进程，这里只转发给网页，别再打印一次
      broadcast({ type: 'log', line: msg.line });
      break;
    case 'chat':
      broadcast({ type: 'chat', username: msg.username, message: msg.message, self: msg.self });
      break;
    case 'state':
      if (msg.state?.bot?.online && !lastBotState?.bot?.online) botGeneration++;
      botStateAt = Date.now();
      lastBotState = msg.state;
      if (botStatus === 'starting') botStatus = 'running';
      break;
    case 'toast':
      broadcast({ type: 'toast', level: msg.level || 'info', text: msg.text });
      break;
    case 'ready':
      botStatus = 'running';
      botStartedAt = Date.now();
      log('✅ bot 进程就绪');
      break;
    default:
      break;
  }
}

function onBotExit(code, signal) {
  const uptime = Date.now() - botStartedAt;
  child = null;
  lastBotState = null;

  if (stopRequested) {
    botStatus = 'stopped';
    log('⏹  bot 已停止');
    return;
  }

  log(`⚠️ bot 进程退出了（code=${code} signal=${signal || '-'}）`);
  botStatus = 'crashed';

  if (uptime > 20000) crashCount = 0; // 稳定运行过，重置计数
  crashCount++;
  if (crashCount <= 5) {
    const delay = Math.min(3000 * crashCount, 20000);
    log(`♻️  ${Math.round(delay / 1000)} 秒后自动重启 bot（第 ${crashCount} 次）`);
    restartTimer = setTimeout(() => {
      botRestarts++;
      startBot();
    }, delay);
  } else {
    log('❌ bot 连续崩溃超过 5 次，已停止自动重启，请查看日志排查');
  }
}

async function stopBot({ timeoutMs = 12000 } = {}) {
  clearTimeout(restartTimer);
  if (!child) {
    botStatus = 'stopped';
    return 'bot 本来就没在运行';
  }
  stopRequested = true;
  botStatus = 'stopping';
  log('⏹  正在停止 bot…');

  const exited = new Promise((resolve) => child.once('exit', () => resolve(true)));
  try {
    child.kill('SIGTERM');
  } catch {
    /* ignore */
  }

  const won = await Promise.race([exited, sleep(timeoutMs).then(() => false)]);
  if (!won && child) {
    log('   优雅退出超时，强制结束进程');
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    await sleep(500);
  }
  botStatus = 'stopped';
  return 'bot 已停止';
}

async function restartBot() {
  await stopBot();
  await sleep(800);
  botRestarts++;
  startBot();
  return 'bot 正在重启…';
}

/* ------------------------------ 服务器操作 ------------------------------ */

const sysctl = createSysctl({
  container: cfg.server?.container || 'minecraft-server',
  mcPort: cfg.server?.port || 25565,
  host: cfg.server?.host || '127.0.0.1',
  log
});

// 模组 / 插件管理（走 docker 读写 /data/plugins|mods）
const addons = createAddons({ container: sysctl.container, log });
// 存档管理（同样走 docker 读写 /data）
const worlds = createWorlds({ container: sysctl.container, log });
// 玩家管理员权限（OP）
const players = createPlayers({ container: sysctl.container, log });

let serverInfo = {
  exists: true, running: false, status: 'unknown', health: null,
  uptimeMs: 0, players: null, container: sysctl.container
};

/** 后台跑一个耗时操作，不阻塞 WebSocket */
function runInBackground(label, fn) {
  log(`⏳ ${label}…`);
  broadcast({ type: 'toast', level: 'info', text: `${label}，请稍候…` });
  return fn()
    .then((msg) => {
      log(`✅ ${label}完成：${msg}`);
      if (msg) broadcast({ type: 'toast', level: 'ok', text: String(msg) });
      return pollServer();
    })
    .catch((err) => {
      log(`❌ ${label}失败：${err.message}`);
      broadcast({ type: 'toast', level: 'error', text: `${label}失败：${err.message}` });
      return pollServer();
    });
}

let serverBusy = false;

/** 互斥执行服务器/存档相关操作；正在忙时直接抛错（给 HTTP API 用） */
async function exclusive(fn) {
  if (serverBusy) throw new Error('上一个服务器操作还在进行，请稍候');
  serverBusy = true;
  try {
    return await fn();
  } finally {
    serverBusy = false;
  }
}

/** 后台互斥执行（给 WebSocket 一键按钮用），失败只提示不抛 */
function guardServer(label, task) {
  if (serverBusy) {
    broadcast({ type: 'toast', level: 'warn', text: '上一个服务器操作还在进行，请稍候' });
    return;
  }
  serverBusy = true;
  runInBackground(label, async () => {
    try {
      return await task();
    } finally {
      serverBusy = false;
    }
  });
}

/** 关服/重启前先让 bot 断开并暂停重连，免得它疯狂重试 */
async function parkBot(reason) {
  sendToBot({ t: 'disconnectAndPause', reason });
  await sleep(1500);
}

/* ------------------------------ 存档-机器人绑定 ------------------------------ */

/** 存档是否绑定了机器人（未在 panel.worldBots 里显式关闭时默认绑定） */
function worldBotBound(name) {
  if (!name) return false;
  const map = cfg.panel?.worldBots || {};
  return map[name] !== false;
}

function writeWorldBotBinding(name, enabled) {
  if (!cfg.panel) cfg.panel = {};
  if (!cfg.panel.worldBots || typeof cfg.panel.worldBots !== 'object') cfg.panel.worldBots = {};
  cfg.panel.worldBots[name] = !!enabled;
  writeConfig();
  broadcast({ type: 'config', config: getSafeConfig() });
}

function moveWorldBotBinding(from, to) {
  if (!from || !to || from === to) return;
  const map = cfg.panel?.worldBots;
  if (!map || typeof map !== 'object' || !Object.prototype.hasOwnProperty.call(map, from)) return;
  map[to] = map[from];
  delete map[from];
  writeConfig();
  broadcast({ type: 'config', config: getSafeConfig() });
}

function clearWorldBotBinding(name) {
  const map = cfg.panel?.worldBots;
  if (!map || typeof map !== 'object' || !Object.prototype.hasOwnProperty.call(map, name)) return;
  delete map[name];
  writeConfig();
  broadcast({ type: 'config', config: getSafeConfig() });
}

/**
 * 按当前存档的绑定设置决定是否自动拉起 bot：
 *   - 已绑定：bot 没在运行就 startBot()，在运行就恢复连接；
 *   - 未绑定：跳过启动（被 parkBot 暂停的 bot 保持离线待命）。
 */
async function ensureBotForCurrentWorld(reason = '') {
  let level = '';
  try {
    level = await worlds.getLevelName();
  } catch (err) {
    log(`⚠️ 读取当前存档名失败: ${err.message}`);
  }
  if (level && !worldBotBound(level)) {
    log(`🤖 存档 ${level} 未绑定机器人，跳过自动启动${reason ? `（${reason}）` : ''}`);
    return false;
  }
  if (!child) {
    log(`🤖 当前存档 ${level || '未知'} 已绑定机器人，自动拉起${reason ? `（${reason}）` : ''}`);
    startBot();
  } else {
    sendToBot({ t: 'resumeReconnect' });
  }
  return true;
}

function serverStart() {
  guardServer('启动服务器', async () => {
    await applyWorldResourcePack(await worlds.getLevelName().catch(() => ''));
    const msg = await sysctl.startServer();
    const ready = await sysctl.waitReady();
    await pollServer();
    const botStarted = await ensureBotForCurrentWorld('启动服务器');
    if (!ready) return `${msg}（等待就绪超时，bot 会继续自行重试）`;
    return botStarted ? '服务器已就绪，bot 正在重连' : '服务器已就绪（当前存档未绑定机器人）';
  });
}

function serverStop() {
  guardServer('关闭服务器', async () => {
    await parkBot('服务器正在关闭');
    const msg = await sysctl.stopServer();
    await pollServer();
    return msg;
  });
}

function serverRestart() {
  guardServer('重启服务器', async () => {
    await parkBot('服务器正在重启');
    await sysctl.stopServer();
    await applyWorldResourcePack(await worlds.getLevelName().catch(() => ''));
    await sysctl.startServer();
    const ready = await sysctl.waitReady();
    await pollServer();
    const botStarted = await ensureBotForCurrentWorld('重启服务器');
    if (!ready) return '服务器已重启，但等待就绪超时';
    return botStarted ? '服务器已重启，bot 正在重连' : '服务器已重启（当前存档未绑定机器人）';
  });
}

/** 存档变更后：停服 → 执行 → 启服并等待就绪（失败也会尽量把服务器拉回来） */
async function worldRestartOp(label, fn) {
  return exclusive(async () => {
    log(`⏳ ${label}…`);
    broadcast({ type: 'toast', level: 'info', text: `${label}，服务器会重启，请稍候…` });
    await parkBot(label);
    try {
      await sysctl.stopServer();
    } catch (err) {
      sendToBot({ t: 'resumeReconnect' });
      throw new Error('无法确认已停服，已取消存档操作。' + err.message);
    }
    try {
      const res = await fn();
      await applyWorldResourcePack(await worlds.getLevelName().catch(() => ''));
      await sysctl.startServer();
      const ready = await sysctl.waitReady({ timeoutMs: 240000 });
      const botStarted = await ensureBotForCurrentWorld(label);
      await pollServer();
      log(`✅ ${label}完成${ready ? '' : '（等待服务器就绪超时）'}${botStarted ? '（已自动拉起机器人）' : '（当前存档未绑定机器人）'}`);
      return { ...res, ready, botStarted };
    } catch (err) {
      // 玩家数据操作失败时也尽量把服务器拉回来
      try {
        await sysctl.startServer();
        await sysctl.waitReady({ timeoutMs: 120000 });
        await ensureBotForCurrentWorld('操作失败后恢复服务器');
      } catch (e2) {
        log(`⚠️ 操作失败后重启服务器也失败: ${e2.message}`);
      }
      await pollServer().catch(() => {});
      throw err;
    }
  });
}

/* ------------------------------ 按存档切换资源包 ------------------------------ */

/**
 * 根据存档切换 server.properties 里的资源包配置：
 *   panel.worldResourcePacks[存档名] = { url, sha1, prompt, require }
 * 没有配置的存档会清空资源包属性，避免把 Sprint Racer 的资源包推给普通生存世界。
 */
async function applyWorldResourcePack(level) {
  const packs = cfg.panel?.worldResourcePacks || {};
  const rp = level ? packs[level] : null;
  try {
    await worlds.updateServerProperties({
      'resource-pack': rp?.url || '',
      'resource-pack-sha1': rp?.sha1 || '',
      'resource-pack-prompt': rp?.prompt || '',
      'require-resource-pack': rp?.require ? 'true' : 'false'
    });
    log(rp ? `🧩 已配置资源包：存档 ${level} 使用 ${rp.url}` : `🧩 已清空资源包配置（存档 ${level || '未知'} 无专属资源包）`);
  } catch (err) {
    log(`⚠️ 更新资源包配置失败: ${err.message}`);
  }
}

/* ------------------------------ 存档 API 动作 ------------------------------ */

const worldActions = {
  list: async () => {
    const d = await worlds.list();
    return {
      ...d,
      worlds: (d.worlds || []).map((w) => ({ ...w, botBound: worldBotBound(w.name) })),
      currentBotBound: worldBotBound(d.current),
      botProcess: { status: botStatus, pid: child?.pid || null }
    };
  },

  create: (name) =>
    worldRestartOp(`新建存档 ${name}`, async () => {
      const { name: n } = await worlds.createWorldDir(name);
      await worlds.setLevelName(n);
      return { world: n, message: `已新建并切换到存档 ${n}（正在生成世界）` };
    }),

  switch: (name) =>
    worldRestartOp(`切换到存档 ${name}`, async () => {
      const n = await worlds.assertWorld(name);
      await worlds.setLevelName(n);
      return { world: n, message: `已切换到存档 ${n}` };
    }),

  setBot: async (name, enabled) => {
    const n = await worlds.assertWorld(name);
    const want = !!enabled;
    return exclusive(async () => {
      writeWorldBotBinding(n, want);
      let botAction = 'none';
      const current = await worlds.getLevelName().catch(() => '');
      if (n === current) {
        if (want) {
          if (!child) {
            startBot();
            botAction = 'started';
          } else {
            sendToBot({ t: 'resumeReconnect' });
            botAction = 'resumed';
          }
        } else if (child) {
          await stopBot();
          botAction = 'stopped';
        }
      }
      const msg = want
        ? `已绑定机器人：切换到存档 ${n} 或启动服务器时会自动拉起${botAction === 'started' ? '（正在启动 bot）' : botAction === 'resumed' ? '（已恢复连接）' : ''}`
        : `已解除绑定：存档 ${n} 不再自动拉起机器人${botAction === 'stopped' ? '（当前 bot 已停止）' : ''}`;
      log(`🤖 ${msg}`);
      return { name: n, enabled: want, botAction, message: msg };
    });
  },

  rename: async (name, newName) => {
    const current = await worlds.getLevelName().catch(() => '');
    if (String(name ?? '').trim() === current) {
      return worldRestartOp(`重命名存档 ${name}`, async () => {
        const r = await worlds.renameWorld(name, newName);
        moveWorldBotBinding(r.from, r.to);
        return { ...r, message: `已重命名 ${r.from} → ${r.to}` };
      });
    }
    return exclusive(async () => {
      const r = await worlds.renameWorld(name, newName);
      moveWorldBotBinding(r.from, r.to);
      log(`🗂 存档重命名 ${r.from} → ${r.to}`);
      return { ...r, message: `已重命名 ${r.from} → ${r.to}` };
    });
  },

  delete: (name) =>
    exclusive(async () => {
      const r = await worlds.deleteWorld(name);
      clearWorldBotBinding(r.name);
      return { ...r, message: `已删除存档 ${r.name}` };
    }),

  backup: (name) =>
    exclusive(async () => {
      const r = await worlds.backupWorld(name);
      return { ...r, message: `已备份到 ${r.file}` };
    }),

  restore: (file) =>
    worldRestartOp(`恢复备份 ${file}`, async () => {
      const r = await worlds.restoreBackup(file);
      return { ...r, message: `已恢复备份到存档 ${r.world}` };
    }),

  deleteBackup: (file) =>
    exclusive(async () => {
      const r = await worlds.deleteBackup(file);
      return { ...r, message: `已删除备份 ${r.file}` };
    })
};

/* ------------------------------ 玩家权限（OP） ------------------------------ */

const playerActions = {
  list: () => players.list(),
  detail: name => players.detail(name),
  op: (name) =>
    exclusive(async () => {
      const r = await players.op(name);
      return r;
    }),
  deop: (name) =>
    exclusive(async () => {
      const r = await players.deop(name);
      return r;
    })
};

/* ------------------------------ 服务器视距设置 ------------------------------ */

const viewActions = {
  get: async () => {
    const props = await worlds.readServerProperties();
    const v = Number(props['view-distance'] ?? props['view_distance'] ?? 10);
    const sim = Number(props['simulation-distance'] ?? 10);
    let containerMemory = '';
    try {
      const r = await run('docker', ['inspect', sysctl.container, '--format', '{{range .Config.Env}}{{println .}}{{end}}']);
      if (r.ok) containerMemory = (String(r.stdout).match(/^MEMORY=(.+)$/m) || [])[1] || '';
    } catch {
      /* ignore */
    }
    return {
      viewDistance: Number.isFinite(v) ? v : 10,
      simulationDistance: Number.isFinite(sim) ? sim : 10,
      containerMemory
    };
  },
  set: async ({ viewDistance, simulationDistance }) => {
    const v = Number(viewDistance);
    const sim = Number(simulationDistance);
    if (!Number.isInteger(v) || v < 3 || v > 32) throw new Error('view-distance 必须是 3~32 的整数');
    if (!Number.isInteger(sim) || sim < 3 || sim > 32) throw new Error('simulation-distance 必须是 3~32 的整数');
    return exclusive(async () => {
      await worlds.updateServerProperties({
        'view-distance': String(v),
        'simulation-distance': String(sim)
      });
      log(`🔭 视距设置已写入：view-distance=${v}, simulation-distance=${sim}，正在重启服务器…`);
      broadcast({ type: 'toast', level: 'info', text: `正在应用视距 ${v}/${sim} 并重启服务器…` });
      await parkBot('调整视距');
      await sysctl.stopServer();
      await applyWorldResourcePack(await worlds.getLevelName().catch(() => ''));
      await sysctl.startServer();
      const ready = await sysctl.waitReady({ timeoutMs: 240000 });
      const botStarted = await ensureBotForCurrentWorld('调整视距');
      await pollServer();
      const msg = `视距已保存并重启：view-distance=${v}，simulation-distance=${sim}${ready ? '' : '（等待就绪超时）'}`;
      log(`✅ ${msg}`);
      return { viewDistance: v, simulationDistance: sim, ready, botStarted, message: msg };
    });
  }
};

/* ------------------------------ 服务端更新 ------------------------------ */

const updater = createUpdater({
  container: sysctl.container,
  worlds,
  sysctl,
  log,
  broadcast: (obj) => broadcast(obj),
  botState, stopBot, startBot, checkBot: () => waitForBot(botState),
  getConfig: () => cfg,
  saveConfig: (next) => {
    const prev = cfg;
    cfg = next;
    try { writeConfig(); } catch (err) { cfg = prev; throw err; }
    broadcast({ type: 'config', config: getSafeConfig() });
  },
  exclusive,
  pollServer
});

const updaterActions = {
  currentJob: updater.currentJob,
  check: (opts = {}) => updater.check(opts),
  start: (version, opts = {}) => {
    if (serverBusy) throw new Error('服务器操作进行中，请稍候');
    if (updater.checkPending()) throw Error('上次更新尚未完成恢复，请核对旧容器和备份');
    if (updater.currentJob().running) throw new Error('更新正在进行中，请稍候');
    if (!version) throw new Error('缺少目标版本');
    updater
      .runUpdate(String(version), { force: !!opts.force, reinstall: !!opts.reinstall, reason: opts.reinstall ? '重新部署' : '手动更新' })
      .then((res) => {
        log(`✅ 手动更新完成: ${res.message || res.to || version}`);
      })
      .catch((err) => {
        log(`❌ 手动更新失败: ${err.message}`);
      });
    return `已开始更新到 ${version}，请看日志或等待页面提示…`;
  }
};

const measure = createMonitor({container:sysctl.container, port:cfg.server?.port || 25565});
let monitorVisible = false;
const poller = createPoller({ read: readServer });
function onPresence(visible, monitor) {
  const opened = monitor && !monitorVisible;
  monitorVisible = monitor;
  // 首个前台窗口由 presence 负责立即刷新。其余窗口共享同一份数据。
  const pending = poller.presence(visible);
  if (opened && !pending && Date.now() - (serverInfo.monitor?.at || 0) > 1500) poller.poll();
}
function pollServer() { return poller.poll(); }
async function readServer(withPlayers) {
  try {
    const st = await sysctl.status();
    const active = st.running && withPlayers;
    const [players, monitor] = await Promise.all([
      active ? sysctl.players() : null,
      active && monitorVisible ? measure(st.startedAt).catch(() => null) : null
    ]);
    serverInfo = { ...st, players, monitor, checkedAt:Date.now(), container:sysctl.container };
  } catch (err) {
    serverInfo = { ...serverInfo, players:null, monitor:null, error: err.message };
  }
}

/* ------------------------------ 状态 ------------------------------ */

function getState() {
  const tab = botState().online ? (lastBotState?.tab || []) : [];
  return {
    now: Date.now(),
    tab: monitorVisible ? tab : tab.map(({history, ...entry}) => entry),
    bot: lastBotState?.bot || { online: false },
    busy: !!lastBotState?.busy,
    queue: lastBotState?.queue || 0,
    task: lastBotState?.task || null,
    llm: lastBotState?.llm || {},
    botProcess: {
      status: botStatus,
      pid: child?.pid || null,
      uptimeMs: botStatus === 'running' || botStatus === 'starting' ? Date.now() - botStartedAt : 0,
      restarts: botRestarts
    },
    server: serverInfo
  };
}

/* ------------------------------ 启动 ------------------------------ */

const lock = acquireLock();
if (!lock.ok) {
  console.error(
    `\n❌ 已经有一个控制面板在运行了（PID ${lock.pid}，启动于 ${lock.since}）。\n` +
      `   同时跑两个面板会让两个同名 bot 互相顶号，所以这里直接退出。\n` +
      `   要接管请先停掉它： ./bg-stop.sh   或   kill ${lock.pid}\n`
  );
  process.exit(1);
}

log('=== MC-AI 控制面板启动 ===');

webui = createWebUI({
  onPresence,
  cfg,
  log,
  getState,
  actions: {
    skillList,
    getSafeConfig,
    setConfig,
    addons: { ...addons, ...Object.fromEntries(['upload','toggle','remove','install','switchType'].map(key => [key, (...args) => exclusive(() => addons[key](...args))])) },
    worlds: worldActions,
    updater: updaterActions,
    models: (opts = {}) => listModels(cfg.llm, opts),
    players: playerActions,
    serverView: viewActions,

    submit: (text) => {
      if (updater.currentJob().running) throw Error('服务器更新中，请稍后再试');
      if (!sendToBot({ t: 'cmd', text })) {
        broadcast({ type: 'toast', level: 'warn', text: 'bot 没在运行，先在"系统"页启动它' });
      }
    },
    say: (text) => sendToBot({ t: 'say', text }),
    interrupt: () => sendToBot({ t: 'interrupt' }),
    clearQueue: () => sendToBot({ t: 'clearQueue' }),
    runSkill: async (name, args) => {
      if (updater.currentJob().running) throw Error('服务器更新中，请稍后再试');
      if (!sendToBot({ t: 'skill', name, args })) {
        throw new Error('bot 没在运行，先在"系统"页启动它');
      }
      return '已下发给 bot 执行，结果看日志';
    },
    reconnect: () => sendToBot({ t: 'reconnect' }),

    // 进程与容器管理
    botStart: () => {
      if (serverBusy) throw Error('服务器操作中，稍后再启动机器人');
      const r = startBot();
      return r;
    },
    botStop: () => {
      if (serverBusy) throw Error('服务器操作中，稍后再停止机器人');
      stopBot().then((m) => broadcast({ type: 'toast', level: 'ok', text: m }));
      return '正在停止 bot…';
    },
    botRestart: () => {
      if (serverBusy) throw Error('服务器操作中，稍后再重启机器人');
      restartBot().then((m) => broadcast({ type: 'toast', level: 'ok', text: m }));
      return '正在重启 bot…';
    },
    serverStart,
    serverStop,
    serverRestart
  }
});

broadcast = webui.broadcast;

poller.start();

// 自动更新：启动后先检查一次，之后每 10 分钟看一眼是否到间隔
const autoTick = () =>
  updater.autoTick().catch((err) => log(`⚠️ 自动更新任务出错: ${err.message}`));
setTimeout(autoTick, 60000);
setInterval(autoTick, 10 * 60 * 1000);

// 等 webui 起来就按「当前存档是否绑定机器人」决定是否自动拉起 bot
setTimeout(async () => {
  if (cfg.panel?.autoStartBot === false) {
    log('（配置里关闭了自动启动 bot）');
    botStatus = 'stopped';
    return;
  }
  try {
    const level = await worlds.getLevelName();
    if (worldBotBound(level)) {
      log(`🤖 当前存档 ${level} 已绑定机器人，自动启动 bot`);
      startBot();
    } else {
      log(`🤖 当前存档 ${level} 未绑定机器人，跳过自动启动`);
      botStatus = 'stopped';
    }
  } catch (err) {
    log(`⚠️ 检查存档绑定失败: ${err.message}`);
    startBot();
  }
}, 800);

/* ------------------------------ 退出 ------------------------------ */

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
  poller.stop();
  log(`👋 面板收到 ${sig}，正在退出…`);
  try {
    await stopBot({ timeoutMs: 6000 });
  } catch {
    /* ignore */
  }
  try {
    webui.close();
  } catch {
    /* ignore */
  }
  releaseLock();
  setTimeout(() => process.exit(0), 300);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
