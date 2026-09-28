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

import { createWebUI } from './webui.js';
import { createSysctl } from './sysctl.js';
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
const LOG_FILE = path.join(LOG_DIR, `panel-${new Date().toISOString().slice(0, 10)}.log`);

let webui = null;
let broadcast = () => {};

function log(...args) {
  const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  const stamped = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${line}`;
  console.log(stamped);
  try {
    fs.appendFileSync(LOG_FILE, stamped + '\n');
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
  'bot.username', 'web.port', 'web.token'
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
  if (copy.web?.token) copy.web.token = SECRET_MASK;
  return copy;
}

function setConfig(patch) {
  const needReconnect = [];
  for (const [key, value] of Object.entries(flatten(patch))) {
    if (value === SECRET_MASK) continue;
    deepSet(cfg, key, value);
    if (RESTART_KEYS.includes(key)) needReconnect.push(key);
  }
  if (cfg.llm && !cfg.llm.apiKey) delete cfg.llm.apiKey;

  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n');
  } catch (err) {
    log(`⚠️ 写入 config.json 失败: ${err.message}`);
  }
  // 让运行中的 bot 立刻用上新配置（它自己不再写文件）
  sendToBot({ t: 'applyConfig', patch });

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

let serverInfo = {
  exists: true, running: false, status: 'unknown', health: null,
  uptimeMs: 0, players: null, container: sysctl.container
};

/** 后台跑一个耗时操作，不阻塞 WebSocket */
function runInBackground(label, fn) {
  log(`⏳ ${label}…`);
  broadcast({ type: 'toast', level: 'info', text: `${label}，请稍候…` });
  fn()
    .then((msg) => {
      log(`✅ ${label}完成：${msg}`);
      broadcast({ type: 'toast', level: 'ok', text: msg });
      return pollServer();
    })
    .catch((err) => {
      log(`❌ ${label}失败：${err.message}`);
      broadcast({ type: 'toast', level: 'error', text: `${label}失败：${err.message}` });
      return pollServer();
    });
}

let serverBusy = false;

function guardServer(task) {
  if (serverBusy) {
    broadcast({ type: 'toast', level: 'warn', text: '上一个服务器操作还在进行，请稍候' });
    return;
  }
  serverBusy = true;
  Promise.resolve(task).finally(() => {
    serverBusy = false;
  });
}

/** 关服/重启前先让 bot 断开并暂停重连，免得它疯狂重试 */
async function parkBot(reason) {
  sendToBot({ t: 'disconnectAndPause', reason });
  await sleep(1500);
}

function serverStart() {
  guardServer(
    runInBackground('启动服务器', async () => {
      const msg = await sysctl.startServer();
      const ready = await sysctl.waitReady();
      sendToBot({ t: 'resumeReconnect' });
      return ready ? '服务器已就绪，bot 正在重连' : `${msg}（等待就绪超时，bot 会继续自行重试）`;
    })
  );
}

function serverStop() {
  guardServer(
    runInBackground('关闭服务器', async () => {
      await parkBot('服务器正在关闭');
      return sysctl.stopServer();
    })
  );
}

function serverRestart() {
  guardServer(
    runInBackground('重启服务器', async () => {
      await parkBot('服务器正在重启');
      await sysctl.stopServer();
      await sysctl.startServer();
      const ready = await sysctl.waitReady();
      sendToBot({ t: 'resumeReconnect' });
      return ready ? '服务器已重启，bot 正在重连' : '服务器已重启，但等待就绪超时';
    })
  );
}

async function pollServer() {
  try {
    const st = await sysctl.status();
    const players = st.running ? await sysctl.players() : null;
    serverInfo = { ...st, players, container: sysctl.container };
  } catch (err) {
    serverInfo = { ...serverInfo, error: err.message };
  }
}

/* ------------------------------ 状态 ------------------------------ */

function getState() {
  return {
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
  cfg,
  log,
  getState,
  actions: {
    skillList,
    getSafeConfig,
    setConfig,

    submit: (text) => {
      if (!sendToBot({ t: 'cmd', text })) {
        broadcast({ type: 'toast', level: 'warn', text: 'bot 没在运行，先在"系统"页启动它' });
      }
    },
    say: (text) => sendToBot({ t: 'say', text }),
    interrupt: () => sendToBot({ t: 'interrupt' }),
    clearQueue: () => sendToBot({ t: 'clearQueue' }),
    runSkill: async (name, args) => {
      if (!sendToBot({ t: 'skill', name, args })) {
        throw new Error('bot 没在运行，先在"系统"页启动它');
      }
      return '已下发给 bot 执行，结果看日志';
    },
    reconnect: () => sendToBot({ t: 'reconnect' }),

    // 进程与容器管理
    botStart: () => {
      const r = startBot();
      return r;
    },
    botStop: () => {
      stopBot().then((m) => broadcast({ type: 'toast', level: 'ok', text: m }));
      return '正在停止 bot…';
    },
    botRestart: () => {
      restartBot().then((m) => broadcast({ type: 'toast', level: 'ok', text: m }));
      return '正在重启 bot…';
    },
    serverStart,
    serverStop,
    serverRestart
  }
});

broadcast = webui.broadcast;

pollServer();
setInterval(pollServer, 3000);

// 等 webui 起来就自动拉起 bot
setTimeout(() => {
  if (cfg.panel?.autoStartBot === false) {
    log('（配置里关闭了自动启动 bot）');
    botStatus = 'stopped';
  } else {
    startBot();
  }
}, 600);

/* ------------------------------ 退出 ------------------------------ */

let closing = false;
async function shutdown(sig) {
  if (closing) return;
  closing = true;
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
