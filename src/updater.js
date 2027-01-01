/**
 * Minecraft 服务端更新器：
 *   - 从 Mojang 版本清单检查最新正式版
 *   - 判断当前 mineflayer/minecraft-data 能否连接目标版本（协议相同即可，如 1.21.7 → 1.21.8）
 *   - 安全更新流程：存盘停服 → 备份存档 → 重建容器（VERSION 覆盖）→ 等待就绪
 *     失败自动回滚容器 + 存档；成功后同步 bot 的 server.version 并让 bot 重连
 *   - 更新时若 mods 里装了 ViaVersion / ViaBackwards，会按目标版本从 Modrinth 同步新 jar，
 *     让不支持最新协议的 bot（mineflayer）也能连进新版本服务器
 *   - 定时自动检查（panel.autoUpdate）：只自动更新 bot 能连的版本；
 *     最新版 bot 还连不了时只提示，不擅自更新（可在页面手动强制更新）
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { run } from './sysctl.js';
import { buildRunArgs } from './container.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const LOG_DIR = path.join(ROOT, 'logs');
const MANIFEST_FILE = path.join(LOG_DIR, 'version-manifest.json');
const STATE_FILE = path.join(LOG_DIR, 'update-state.json');
const TMP_DIR = path.join(ROOT, 'tmp', 'updates');

const UA = 'mc-ai-console/1.0 (self-hosted fnOS panel)';
const MANIFEST_URLS = [
  'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json',
  'https://launchermeta.mojang.com/mc/game/version_manifest_v2.json',
  'https://bmclapi2.bangbang93.com/mc/game/version_manifest_v2.json'
];
const MANIFEST_TTL = 6 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(file, obj) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  } catch {
    /* ignore */
  }
}

/** mineflayer 已测试的版本列表（从依赖文件里读，升级依赖后自动生效） */
let _tested = null;
function testedVersions() {
  if (_tested) return _tested;
  try {
    const src = fs.readFileSync(path.join(ROOT, 'node_modules', 'mineflayer', 'lib', 'version.js'), 'utf8');
    const m = src.match(/testedVersions\s*=\s*\[([^\]]*)\]/);
    _tested = [...(m?.[1] || '').matchAll(/'([^']+)'/g)].map((x) => x[1]);
  } catch {
    _tested = [];
  }
  return _tested;
}

let _pc = null;
/** minecraft-data 的 PC 版本表：[{minecraftVersion, version(协议号)}] */
function pcVersions() {
  if (_pc) return _pc;
  try {
    const md = require('minecraft-data');
    _pc = md?.versions?.pc || [];
  } catch {
    _pc = [];
  }
  return _pc;
}

function protocolOf(version) {
  const e = pcVersions().find((x) => x.minecraftVersion === version);
  if (!e) return null;
  return e.protocolVersion ?? e.version ?? null;
}

/** mods 里是否装了 Via 协议桥（ViaFabric 自带 ViaVersion，另需 ViaBackwards 支持旧客户端） */
function hasViaBridge(mods = []) {
  const list = Array.isArray(mods) ? mods : [];
  const hasViaFabric = list.some((f) => /^ViaFabric.*\.jar$/i.test(f));
  const hasViaBackwards = list.some((f) => /^ViaBackwards.*\.jar$/i.test(f));
  const hasViaVersion = hasViaFabric || list.some((f) => /^ViaVersion.*\.jar$/i.test(f));
  return hasViaFabric && hasViaBackwards && hasViaVersion;
}

/**
 * 目标版本 bot 能否连，按优先级：
 *   1) mineflayer 直接支持
 *   2) 与某个已测试版本协议号相同（如 1.21.7 ↔ 1.21.8）
 *   3) 服务端装了 Via 协议桥（ViaFabric + ViaBackwards）：bot 用 mineflayer 最高支持的版本连，
 *      ViaBackwards 把它翻译成服务端的新版本
 */
export function compatibility(version, mods = []) {
  const target = String(version || '');
  const tested = testedVersions();
  if (!tested.length) {
    return { supported: false, via: false, botVersion: null, protocol: null, reason: '读不到 mineflayer 版本表' };
  }
  const proto = protocolOf(target);
  if (proto != null) {
    if (tested.includes(target)) {
      return { supported: true, via: false, botVersion: target, protocol: proto, reason: `mineflayer 直接支持 ${target}` };
    }
    const match = tested.find((t) => protocolOf(t) === proto);
    if (match) {
      return { supported: true, via: false, botVersion: match, protocol: proto, reason: `${target} 与 ${match} 协议相同（${proto}）` };
    }
  }
  if (hasViaBridge(mods)) {
    const botVersion = tested.at(-1);
    return {
      supported: true,
      via: true,
      botVersion,
      protocol: protocolOf(botVersion),
      reason: `通过 ViaFabric+ViaBackwards 协议桥接（bot 以 ${botVersion} 连接）`
    };
  }
  return {
    supported: false,
    via: false,
    botVersion: null,
    protocol: proto,
    reason: proto == null ? `mineflayer 的 minecraft-data 里还没有 ${target}` : `协议 ${proto} 没有对应的 mineflayer 测试版本`
  };
}

export function createUpdater({ container, worlds, sysctl, log, broadcast = () => {}, sendToBot = () => {}, parkBot = async () => {}, getConfig, saveConfig, exclusive, pollServer = async () => {} }) {
  let job = {
    running: false,
    phase: 'idle',
    message: '',
    version: null,
    reason: null,
    startedAt: null,
    doneAt: null,
    error: null
  };
  let autoTicking = false;
  let lastAutoLogKey = '';

  const getAutoConfig = () => {
    const a = getConfig()?.panel?.autoUpdate || {};
    return {
      enabled: a.enabled !== false,
      intervalHours: Math.max(1, Number(a.intervalHours) || 24),
      allowIncompatible: !!a.allowIncompatible
    };
  };

  function readState() {
    return readJson(STATE_FILE, {}) || {};
  }
  function saveState(patch) {
    const st = { ...readState(), ...patch };
    writeJson(STATE_FILE, st);
    return st;
  }

  /* ------------------------------ 版本清单 ------------------------------ */

  async function fetchManifest({ force = false } = {}) {
    const now = Date.now();
    const cache = readJson(MANIFEST_FILE);
    if (!force && cache?.versions?.length && now - (cache.fetchedAt || 0) < MANIFEST_TTL) return cache;

    let lastErr = null;
    for (const url of MANIFEST_URLS) {
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': UA, Accept: 'application/json' },
          signal: AbortSignal.timeout(20000)
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const d = await res.json();
        const versions = (d.versions || [])
          .filter((v) => v.type === 'release')
          .map((v) => ({ id: v.id, releaseTime: v.releaseTime || null }));
        if (!versions.length) throw new Error('版本列表为空');
        const fresh = {
          fetchedAt: now,
          latest: d.latest?.release || versions[0].id,
          snapshot: d.latest?.snapshot || null,
          versions
        };
        writeJson(MANIFEST_FILE, fresh);
        return fresh;
      } catch (err) {
        lastErr = err;
      }
    }
    if (cache?.versions?.length) {
      log(`⚠️ 获取版本清单失败（${lastErr?.message || '网络错误'}），使用缓存`);
      return cache;
    }
    throw new Error(`获取 Minecraft 版本清单失败：${lastErr?.message || '网络错误'}`);
  }

  async function containerInfo() {
    const r = await run('docker', ['inspect', container]);
    if (!r.ok) {
      if (/No such (object|container)/i.test(r.stderr)) return { exists: false, container };
      throw new Error(`docker inspect 失败: ${r.stderr.trim().slice(0, 200) || r.error}`);
    }
    let j;
    try {
      j = JSON.parse(r.stdout)[0];
    } catch {
      throw new Error('docker inspect 输出无法解析');
    }
    const env = {};
    for (const e of j.Config?.Env || []) {
      const i = e.indexOf('=');
      if (i > 0) env[e.slice(0, i)] = e.slice(i + 1);
    }
    return {
      exists: true,
      container,
      raw: j,
      running: !!j.State?.Running,
      image: j.Config?.Image || '',
      type: (env.TYPE || 'VANILLA').toUpperCase(),
      version: env.VERSION || env.VANILLA_VERSION || ''
    };
  }

  /* ------------------------------ 检查更新 ------------------------------ */

  async function check({ force = false } = {}) {
    const manifest = await fetchManifest({ force });
    const ci = await containerInfo();
    const current = ci.exists ? ci.version : '';
    const latest = manifest.latest;
    const mods = await worlds.listMods().catch(() => []);
    const viaBridge = hasViaBridge(mods);

    let latestCompatible = null;
    for (const v of manifest.versions) {
      const c = compatibility(v.id, mods);
      if (c.supported) {
        latestCompatible = { version: v.id, ...c };
        break;
      }
    }

    const releases = [];
    for (const v of manifest.versions) {
      if (releases.length >= 15) break;
      if (ci.exists && v.id === current) continue;
      const c = compatibility(v.id, mods);
      releases.push({
        version: v.id,
        releaseTime: v.releaseTime,
        compatible: c.supported,
        via: !!c.via,
        botVersion: c.botVersion,
        protocol: c.protocol
      });
    }

    const st = readState();
    const auto = getAutoConfig();
    const latestComp = compatibility(latest, mods);

    const info = {
      container: ci.container,
      exists: ci.exists,
      running: ci.running,
      image: ci.image || '',
      type: ci.type || '',
      currentVersion: current,
      latestRelease: latest,
      snapshot: manifest.snapshot || null,
      manifestFetchedAt: manifest.fetchedAt || null,
      updateAvailable: !!latest && latest !== current,
      latestCompatible,
      latestCheck: {
        version: latest,
        ...latestComp
      },
      viaBridge,
      releases,
      bot: {
        tested: testedVersions().slice(-8),
        maxSupported: testedVersions().at(-1) || null
      },
      autoUpdate: {
        enabled: auto.enabled,
        intervalHours: auto.intervalHours,
        allowIncompatible: auto.allowIncompatible,
        lastCheckAt: st.lastCheckAt || null,
        lastAutoCheckAt: st.lastAutoCheckAt || null,
        lastRun: st.lastRun || null,
        nextAutoCheckAt:
          auto.enabled && st.lastAutoCheckAt ? st.lastAutoCheckAt + auto.intervalHours * 3600 * 1000 : null
      },
      job: { ...job }
    };

    if (!force) saveState({ lastCheckAt: Date.now() });
    return info;
  }

  /* ------------------------------ Via 模组同步 ------------------------------ */

  async function mfetch(url, timeout = 20000) {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeout)
    });
    if (!res.ok) throw new Error(`Modrinth 返回 HTTP ${res.status}`);
    return res.json();
  }

  async function fetchViaVersion(slug, gameVersion) {
    const params = new URLSearchParams({
      loaders: JSON.stringify(['fabric']),
      game_versions: JSON.stringify([gameVersion])
    });
    const list = await mfetch(`https://api.modrinth.com/v2/project/${slug}/version?${params}`);
    if (!Array.isArray(list) || !list.length) return null;
    // 取最新发布的版本（Modrinth 按时间倒序返回，这里再排一次保险）。
    // 注意不能优先挑 release：ViaVersion / ViaFabric 的最新构建经常只有快照，
    // 混用 release 的 ViaBackwards 与快照版 ViaVersion 会因为方法签名不一致在进服后崩溃。
    const sorted = [...list].sort((a, b) => String(b.date_published || '').localeCompare(String(a.date_published || '')));
    const v = sorted[0];
    const file = (v.files || []).find((f) => f.primary) || (v.files || [])[0];
    if (!file?.url || !file?.filename) return null;
    if (!/^[A-Za-z0-9._+-]+\.jar$/.test(file.filename)) throw new Error(`模组文件名不合法: ${file.filename}`);
    return { slug, version: v.version_number, filename: file.filename, url: file.url, size: file.size || 0 };
  }

  async function downloadToTmp(url, filename) {
    await fsp.mkdir(TMP_DIR, { recursive: true });
    const tmp = path.join(TMP_DIR, `${Date.now()}-${process.pid}-${filename}`);
    const res = await fetch(url, {
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(600000),
      redirect: 'follow'
    });
    if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
    const st = await fsp.stat(tmp);
    if (!st.size) throw new Error('下载到的文件是空的');
    return { tmp, size: st.size };
  }

  /** 如果 mods 里有 Via 系列模组，按目标版本从 Modrinth 替换成对应新 jar */
  async function syncViaMods(targetVersion, { strict = false } = {}) {
    const mods = await worlds.listMods().catch(() => []);
    const installed = {
      viafabric: mods.filter((f) => /^ViaFabric.*\.jar$/i.test(f)),
      viaversion: mods.filter((f) => /^ViaVersion.*\.jar$/i.test(f)),
      viabackwards: mods.filter((f) => /^ViaBackwards.*\.jar$/i.test(f))
    };
    if (!installed.viafabric.length && !installed.viaversion.length && !installed.viabackwards.length) return [];

    const updated = [];
    for (const [slug, files] of Object.entries(installed)) {
      if (!files.length) continue;
      try {
        const v = await fetchViaVersion(slug, targetVersion);
        if (!v) {
          if (strict) throw new Error(`Modrinth 上还没有适配 ${targetVersion} 的 ${slug}，已中止更新（避免协议桥接失效）`);
          log(`⚠️ Modrinth 上还没有适配 ${targetVersion} 的 ${slug}，保留旧模组`);
          continue;
        }
        // 已经是同一个文件名就不重复下载
        if (files.includes(v.filename)) {
          log(`🧩 ${v.filename} 已适配 ${targetVersion}`);
          continue;
        }
        const { tmp, size } = await downloadToTmp(v.url, v.filename);
        try {
          await worlds.removeMods(files);
          await worlds.putFile(`/data/mods/${v.filename}`, tmp);
          updated.push({ slug, version: v.version, filename: v.filename, size });
          log(`🧩 ${slug} 已同步到 ${v.version}（${v.filename}，${worlds.fmtSize(size)}）`);
        } finally {
          await fsp.rm(tmp, { force: true }).catch(() => {});
        }
      } catch (err) {
        if (strict) throw err;
        log(`⚠️ 同步 ${slug} 失败（不影响更新流程）: ${err.message}`);
      }
    }
    return updated;
  }

  /* ------------------------------ 更新流程 ------------------------------ */

  async function rollbackUpdate({ bakName, backupFile, startedNew, newContainerCreated, oldVersion, viaTouched = false }) {
    log('♻️  开始回滚更新…');
    if (bakName) {
      // 新容器已经创建才需要先删掉它；绝不能在旧容器还叫原名的时侯 rm -f container
      if (newContainerCreated) await run('docker', ['rm', '-f', container]);
      const ren = await run('docker', ['rename', bakName, container]);
      if (!ren.ok) log(`❌ 回滚改名失败，请手工执行：docker rename ${bakName} ${container}`);
      // 如果新版本已经启动过（可能升级了存档格式），恢复更新前备份
      if (backupFile && startedNew) {
        try {
          await worlds.restoreBackup(backupFile);
          log(`♻️  已恢复更新前存档备份 ${backupFile}`);
        } catch (err) {
          log(`⚠️ 回滚存档失败: ${err.message}`);
        }
      }
    }
    // 更新过程中可能换过 Via 模组，回滚时尽量同步回旧版本对应的模组
    if (viaTouched && oldVersion) {
      await syncViaMods(oldVersion).catch((e) => log(`⚠️ 回滚同步 Via 模组失败: ${e.message}`));
    }
    // 启动旧容器
    try {
      await sysctl.startServer();
      const ready = await sysctl.waitReady({ timeoutMs: 240000 });
      sendToBot({ t: 'resumeReconnect' });
      log(ready ? '♻️  已回滚，旧版本服务器恢复运行' : '⚠️ 已回滚，但旧版本服务器等待就绪超时');
      return ready;
    } catch (err) {
      log(`❌ 回滚后启动旧服务器失败: ${err.message}`);
      return false;
    }
  }

  async function doUpdate(version, opts = {}) {
    const reason = opts.reason || '手动更新';
    const force = !!opts.force;
    const manifest = await fetchManifest({ force: true });
    if (!manifest.versions.some((v) => v.id === version)) throw new Error(`未知的正式版本 ${version}`);
    const ci = await containerInfo();
    if (!ci.exists) throw new Error(`找不到容器 ${container}`);
    if (ci.version === version && !opts.reinstall) return { skipped: true, message: `已经是 ${version}，无需更新` };

    const modsNow = await worlds.listMods().catch(() => []);
    const comp = compatibility(version, modsNow);
    if (!comp.supported && !force) {
      throw new Error(`bot 还不能连接 ${version}（${comp.reason}），已跳过自动更新。如确认要升级，请在页面手动强制更新`);
    }

    const same = ci.version === version;
    log(`🔄 开始${reason}：Minecraft 服务端 ${same ? `重新部署 ${version}` : `${ci.version || '?'} → ${version}`}`);
    broadcast({ type: 'toast', level: 'info', text: same ? `开始重新部署服务端 ${version}…` : `开始更新服务端 ${ci.version || '?'} → ${version}…` });

    let bakName = null;
    let backupFile = null;
    let startedNew = false;
    let newContainerCreated = false;
    let oldStopped = false;
    let viaTouched = false;

    try {
      job.phase = 'stop';
      job.message = '正在暂停 bot 并保存、停止服务器…';
      await parkBot('服务端正在更新');
      await sysctl.stopServer();
      oldStopped = true;

      job.phase = 'backup';
      job.message = '正在备份当前存档…';
      const level = await worlds.getLevelName();
      const backup = await worlds.backupWorld(level, { tag: `pre-update-${version}` });
      backupFile = backup.file;

      job.phase = 'via';
      job.message = '正在同步 ViaFabric / ViaVersion / ViaBackwards 模组…';
      const modsBefore = await worlds.listMods().catch(() => []);
      viaTouched = modsBefore.some((f) => /^Via/i.test(f));
      const viaUpdated = await syncViaMods(version, { strict: viaTouched });

      job.phase = 'recreate';
      job.message = `正在重建容器（VERSION=${version}）…`;
      bakName = `${container}.bak-${Math.floor(Date.now() / 1000)}`;
      const ren = await run('docker', ['rename', container, bakName]);
      if (!ren.ok) throw new Error(`重命名旧容器失败: ${ren.stderr.trim().slice(0, 200)}`);

      const args = buildRunArgs(ci.raw, { name: container, env: { VERSION: version } });
      const created = await run('docker', args, { timeout: 600000 });
      if (!created.ok) throw new Error(`创建新容器失败: ${created.stderr.trim().slice(0, 300)}`);
      newContainerCreated = true;
      startedNew = true;

      job.phase = 'starting';
      job.message = `等待服务器 ${version} 启动（首次可能下载服务端 jar，约 1~3 分钟）…`;
      await sleep(8000);
      const st = await sysctl.status();
      if (!st.running) {
        const logs = await run('docker', ['logs', '--tail', '50', container], { timeout: 20000 });
        throw new Error(`新容器启动后立即退出：\n${(logs.stdout + logs.stderr).slice(-1200)}`);
      }
      const ready = await sysctl.waitReady({ timeoutMs: 360000 });
      if (!ready) {
        const logs = await run('docker', ['logs', '--tail', '60', container], { timeout: 20000 });
        throw new Error(`等待新版本服务器就绪超时：\n${(logs.stdout + logs.stderr).slice(-1200)}`);
      }

      // 成功：同步 bot 协议版本
      let botVersion = null;
      let warning = null;
      if (comp.supported) {
        const cfg = getConfig();
        if (cfg.server?.version !== comp.botVersion) {
          const old = cfg.server?.version;
          cfg.server = cfg.server || {};
          cfg.server.version = comp.botVersion;
          saveConfig(cfg);
          botVersion = comp.botVersion;
          log(`⚙️ 已把 bot 的 server.version ${old} → ${comp.botVersion}（${version} 提供同一协议 ${comp.protocol}）`);
        } else {
          botVersion = cfg.server.version;
        }
        sendToBot({ t: 'applyConfig', patch: { server: { version: comp.botVersion } } });
      } else {
        warning = `bot 暂时不支持 ${version}（${comp.reason}），AI 角色可能无法进入游戏`;
        log(`⚠️ ${warning}`);
      }
      sendToBot({ t: 'resumeReconnect' });

      // 清理旧备份容器，只保留最近 2 个
      await cleanupBakContainers().catch(() => {});

      const st2 = readState();
      saveState({
        lastRun: {
          at: Date.now(),
          from: ci.version || null,
          to: version,
          ok: true,
          reason,
          backupFile,
          botVersion,
          warning
        },
        lastAutoCheckAt: opts.auto ? Date.now() : st2.lastAutoCheckAt
      });
      await pollServer();

      const msg = same
        ? `服务端 ${version} 已重新部署${botVersion ? `，bot 协议版本 ${botVersion}` : ''}${warning ? `（${warning}）` : ''}`
        : `服务端已更新 ${ci.version || '?'} → ${version}${botVersion ? `，bot 协议版本 ${botVersion}` : ''}${warning ? `（${warning}）` : ''}`;
      log(`✅ ${msg}`);
      broadcast({ type: 'toast', level: 'ok', text: msg });
      return {
        updated: true,
        from: ci.version || null,
        to: version,
        backupFile,
        botVersion,
        viaUpdated,
        warning
      };
    } catch (err) {
      log(`❌ 更新服务端失败: ${err.message}`);
      job.phase = 'rollback';
      job.message = '更新失败，正在回滚…';
      try {
        if (oldStopped || bakName || newContainerCreated) {
          await rollbackUpdate({ bakName, backupFile, startedNew, newContainerCreated, oldVersion: ci.version, viaTouched });
        } else {
          sendToBot({ t: 'resumeReconnect' });
        }
      } catch (e2) {
        log(`❌ 回滚过程出错: ${e2.message}`);
      }
      saveState({
        lastRun: {
          at: Date.now(),
          from: ci.version || null,
          to: version,
          ok: false,
          reason,
          error: err.message,
          backupFile
        }
      });
      await pollServer().catch(() => {});
      broadcast({ type: 'toast', level: 'err', text: `更新失败，已尝试回滚：${err.message}` });
      throw err;
    }
  }

  async function cleanupBakContainers(keep = 2) {
    const r = await run('docker', ['ps', '-a', '--format', '{{.Names}}']);
    if (!r.ok) return;
    const prefix = `${container}.bak-`;
    const list = r.stdout
      .split('\n')
      .map((s) => s.trim())
      .filter((n) => n.startsWith(prefix))
      .sort()
      .reverse();
    for (const name of list.slice(keep)) {
      await run('docker', ['rm', '-f', name]);
      log(`🧹 已清理旧备份容器 ${name}`);
    }
  }

  async function runUpdate(version, opts = {}) {
    if (job.running) throw new Error('更新正在进行中，请稍候');
    return exclusive(async () => {
      job = {
        running: true,
        phase: 'prepare',
        message: '准备更新…',
        version,
        reason: opts.reason || '手动更新',
        startedAt: Date.now(),
        doneAt: null,
        error: null
      };
      try {
        const res = await doUpdate(version, opts);
        job = { ...job, running: false, phase: res.skipped ? 'skipped' : 'done', message: res.message || '完成', doneAt: Date.now() };
        return res;
      } catch (err) {
        job = { ...job, running: false, phase: 'failed', message: err.message, doneAt: Date.now(), error: err.message };
        throw err;
      }
    });
  }

  /* ------------------------------ 定时自动更新 ------------------------------ */

  async function autoTick() {
    if (autoTicking || job.running) return;
    autoTicking = true;
    try {
      const auto = getAutoConfig();
      if (!auto.enabled) return;
      const st = readState();
      const now = Date.now();
      if (st.lastAutoCheckAt && now - st.lastAutoCheckAt < auto.intervalHours * 3600 * 1000) return;

      let info;
      try {
        info = await check({ force: true });
      } catch (err) {
        log(`⚠️ 自动更新检查失败: ${err.message}`);
        return;
      }
      if (!info.exists) return;
      if (!info.updateAvailable) {
        saveState({ lastAutoCheckAt: now });
        return;
      }

      const target = info.latestRelease;
      const modsNow = await worlds.listMods().catch(() => []);
      const comp = compatibility(target, modsNow);
      if (!comp.supported && !auto.allowIncompatible) {
        const key = `${target}`;
        if (lastAutoLogKey !== key) {
          lastAutoLogKey = key;
          log(`ℹ️ 有新版 ${target}，但 bot 暂不支持（${comp.reason}），自动更新跳过；可在「系统」页手动强制更新`);
          broadcast({ type: 'toast', level: 'warn', text: `发现新版 ${target}，但 bot 暂不支持，自动更新已跳过` });
        }
        saveState({ lastAutoCheckAt: now, notifiedUpdateVersion: target });
        return;
      }

      log(`🔄 自动更新：发现新版 ${target}（当前 ${info.currentVersion}），开始更新…`);
      try {
        await runUpdate(target, { force: !!auto.allowIncompatible, reason: '自动更新', auto: true });
      } catch (err) {
        if (/还在进行/.test(err.message)) return; // 服务器正忙，下个周期再试
        log(`⚠️ 自动更新失败: ${err.message}`);
        saveState({ lastAutoCheckAt: Date.now(), notifiedUpdateVersion: target });
      }
    } finally {
      autoTicking = false;
    }
  }

  return { check, runUpdate, autoTick, compatibility, hasViaBridge, currentJob: () => ({ ...job }), fetchManifest };
}
