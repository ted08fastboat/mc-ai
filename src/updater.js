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
import { createHash } from 'node:crypto';
import { policy, inWindow, onlyBotOrEmpty, newerRelease } from './update-policy.js';
import { deployRelease } from './deploy.js';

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
    const tmp = file + '.tmp-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', {mode:0o600,flush:true});
    fs.renameSync(tmp,file);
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

export function createUpdater({ container, worlds, sysctl, log, broadcast = () => {}, botState, stopBot, startBot, checkBot, getConfig, saveConfig, exclusive, pollServer = async () => {} }) {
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
  const getAutoConfig = () => policy(getConfig()?.panel?.autoUpdate);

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
          .filter((v) => v.type === 'release' && /^[0-9]+(\.[0-9]+){1,3}$/.test(v.id))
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
      manifestStale: !!manifest.stale,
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
        install:auto.install, startHour:auto.startHour, endHour:auto.endHour,
        notice:st.pendingRecovery ? '上次更新未完成，请先检查原容器与备份' : (st.notice || ''),
        lastCheckAt: manifest.fetchedAt || null,
        lastAutoCheckAt: st.lastAutoCheckAt || null,
        lastRun: st.lastRun || null,
        nextAutoCheckAt:
          auto.enabled && st.lastAutoCheckAt ? st.lastAutoCheckAt + auto.intervalHours * 3600 * 1000 : null
      },
      job: { ...job }
    };

    if (!manifest.stale && st.lastCheckAt !== manifest.fetchedAt) saveState({lastCheckAt:manifest.fetchedAt});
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
    const v = slug === 'fabric-api' ? (sorted.find(entry => entry.version_type === 'release') || sorted[0]) : sorted[0];
    const file = (v.files || []).find((f) => f.primary) || (v.files || [])[0];
    if (!file?.url || !file?.filename) return null;
    if (!/^[A-Za-z0-9._+-]+\.jar$/.test(file.filename)) throw new Error(`模组文件名不合法: ${file.filename}`);
    return { slug, version: v.version_number, filename: file.filename, url: file.url, size: file.size || 0, hash:file.hashes?.sha512 };
  }

  async function downloadToTmp({url,filename,hash,size}) {
    if (new URL(url).protocol !== 'https:' || !/^[a-f0-9]{128}$/i.test(hash)) throw Error('模组来源或校验值不完整');
    await fsp.mkdir(TMP_DIR,{recursive:true});
    const tmp = path.join(TMP_DIR, Date.now() + '-' + process.pid + '-' + filename);
    try {
      const res = await fetch(url,{headers:{'User-Agent':UA},signal:AbortSignal.timeout(180000)});
      if (!res.ok || !res.body) throw Error('模组下载失败 HTTP ' + res.status);
      const digest = createHash('sha512');
      let bytes = 0;
      await pipeline(Readable.fromWeb(res.body),async function* (chunks) {
        for await (const chunk of chunks) {
          bytes += chunk.length;
          if (bytes > size) throw Error(filename + ' 大小异常');
          digest.update(chunk);
          yield chunk;
        }
      }, fs.createWriteStream(tmp,{flags:'wx',mode:0o600}));
      if (bytes !== size || digest.digest('hex') !== hash.toLowerCase()) throw Error(filename + ' 校验不符');
      return tmp;
    } catch (e) { await fsp.rm(tmp,{force:true}); throw e; }
  }

  // 先下载整组文件并核验哈希，全部准备好以后才允许停服。
  async function stageMods(version, mods, auto) {
    const groups = {
      viafabric: /^ViaFabric.*\.jar$/i, viaversion: /^ViaVersion.*\.jar$/i,
      viabackwards: /^ViaBackwards.*\.jar$/i, 'fabric-api': /^fabric-api-.*\.jar$/i
    };
    const staged = [];
    const cleanup = async () => { for (const item of staged) await fsp.rm(item.tmp, {force:true}); };
    try {
      if (auto && mods.some(f => !Object.values(groups).some(re => re.test(f))))
        throw Error('存在未验证兼容性的第三方模组，仅提示更新');
      for (const [slug, re] of Object.entries(groups)) {
        const files = mods.filter(name => re.test(name));
        if (!files.length) continue;
        const v = await fetchViaVersion(slug, version);
        if (!v || !v.hash || !v.size) throw Error(slug + ' 暂无可校验的目标版本');
        const tmp = await downloadToTmp(v);
        staged.push({...v, files, tmp});
      }
      return {
        cleanup,
        names: staged.map(item => item.filename),
        async apply() {
          for (const item of staged) {
            await worlds.putFile('/data/mods/' + item.filename, item.tmp);
            await worlds.removeMods(item.files.filter(name => name !== item.filename));
          }
        }
      };
    } catch (error) { await cleanup(); throw error; }
  }

  async function doUpdate(version, opts = {}) {
    const auto = !!opts.auto;
    const reason = opts.reason || '手动更新';
    const manifest = await fetchManifest({force:true});
    if (manifest.stale || !manifest.versions.some(v => v.id === version)) throw Error('未能从在线清单确认目标版本');
    const ci = await containerInfo();
    if (!ci.exists) throw Error('未找到游戏容器');
    if (ci.version === version && !opts.reinstall) return {skipped:true, message:'已是目标版本'};
    if (auto && !newerRelease(manifest,ci.version,version)) throw Error('无法确认是更高的正式版');
    const mods = await worlds.listMods();
    const comp = compatibility(version,mods);
    if (!comp.supported && (auto || !opts.force)) throw Error('机器人不兼容该版本');
    const info = {from:ci.version,to:version,reason};
    const phase = (name,message) => {
      job.phase = name;
      job.message = message;
      log('🔄 ' + message);
    };
    const progress = details => {
      Object.assign(info, details);
      saveState({pendingRecovery:{...info, at:Date.now()}});
      if (readState().pendingRecovery?.priorName !== info.priorName) throw Error('无法保存回滚信息，已暂停更新');
    };
    try {
      phase('prepare','正在检查在线玩家、模组版本和文件校验值');
      const result = await deployRelease({
        ci, version, auto, botVersion:comp.botVersion, run, worlds, sysctl,
        getConfig, saveConfig, inspect:containerInfo, botState, stopBot, startBot, checkBot,
        stage:() => stageMods(version,mods,auto), phase, log, progress
      });
      const message = '已验证服务端 ' + version + (result.verifiedBot ? '，机器人已稳定在线' : '，机器人保持停用');
      saveState({lastRun:{...info,...result,ok:true,at:Date.now()},pendingRecovery:null,notice:message,pendingVersion:null});
      log('✅ ' + message);
      broadcast({type:'toast',level:'ok',text:message});
      return {updated:true,...info,...result,message};
    } catch (err) {
      const error = err.message + (err.recovered ? '（已回退）' : '');
      saveState({lastRun:{...info,ok:false,at:Date.now(),error},
        ...(err.recoveryRequired ? {pendingRecovery: {...info,error,at:Date.now()}} : {pendingRecovery:null})});
      broadcast({type:'toast',level:'err',text:error});
      throw err;
    } finally { await pollServer().catch(() => {}); }
  }

  async function runUpdate(version, opts = {}) {
    if (readState().pendingRecovery) throw Error('上次更新尚未完成恢复，请检查备份后再试');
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
      if (st.pendingRecovery) return;
      const now = Date.now();
      const due = !st.lastAutoCheckAt || now - st.lastAutoCheckAt >= auto.intervalHours * 3600_000;
      let target = st.pendingVersion;
      if (due) {
        const info = await check({force:true});
        if (info.manifestStale) throw Error('清单网络不可用，未执行自动安装');
        target = info.exists && info.updateAvailable && info.latestCheck.supported ? info.latestRelease : null;
        saveState({ lastAutoCheckAt:now, pendingVersion:target,
          notice:target ? ('发现 ' + target + (auto.install ? '，等待维护时段' : '，等待手动安装')) :
            !info.exists ? '容器不存在' : info.updateAvailable ? '机器人暂不兼容，已跳过' : '已是最新正式版' });
        if (target) broadcast({type:'toast',level:'info',text:'发现 Minecraft 正式版 ' + target});
      }
      if (!target || !auto.install || !inWindow(auto)) return;
      if (st.failedAt && now - st.failedAt < 12 * 3600_000 && st.failedVersion === target) return;
      const bot = botState();
      const status = await sysctl.status();
      const players = status.running && !bot.busy && !bot.queue ? await sysctl.players() : null;
      if (!onlyBotOrEmpty(players, bot.online ? bot.username : null)) {
        saveState({ notice: '等待服务器运行、机器人空闲且没有其他玩家' });
        return;
      }
      try {
        const r = await runUpdate(target, {auto:true, reason:'定时更新'});
        if (r.skipped) saveState({pendingVersion:null,notice:r.message});
      } catch (err) {
        if (/还在进行|玩家在线|机器人忙碌/.test(err.message)) return;
        saveState({notice:err.message,failedAt:Date.now(),failedVersion:target});
        log('⚠️ 自动更新已暂停 ' + err.message);
      }
    } catch (err) {
      saveState({notice:'检查暂时失败，稍后重试'});
      log('⚠️ 自动检查失败 ' + err.message);
    } finally { autoTicking = false; }
  }

  return { checkPending: () => !!readState().pendingRecovery, check, runUpdate, autoTick, compatibility, hasViaBridge, currentJob: () => ({ ...job }), fetchManifest };
}
