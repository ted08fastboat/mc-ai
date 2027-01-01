/**
 * 模组 / 插件管理。
 *
 * 目标：在网页上把 .jar 丢进服务器的 plugins/（Paper 系）或 mods/（Fabric/Forge 系），
 * 并且能启用、禁用、删除、以及从 Modrinth 一键搜索安装。
 *
 * 两个设计上的关键点：
 *
 * 1) 文件操作一律走 docker（docker exec / docker cp / 一次性容器），
 *    不直接读宿主机目录。因为 /data 挂在 /vol1/docker/volumes/<id>/_data，
 *    属主是宿主机的另一个用户，而面板是以 deepseek-harness 运行的，没有写权限；
 *    走 docker 既不依赖宿主权限，服务器停着的时候也照样能操作。
 *
 * 2) 原版服务端（TYPE=VANILLA）根本不能加载 jar。所以这里还要负责「换服务端类型」：
 *    docker 改不了已建容器的环境变量，只能按原配置重建一个同名容器（旧的先改名留作回滚）。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { run } from './sysctl.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TMP_DIR = path.join(ROOT, 'tmp', 'uploads');

const MODRINTH = 'https://api.modrinth.com/v2';
const UA = 'mc-ai-console/1.0 (self-hosted fnOS panel)';

/** 能加载 plugins/ 的服务端类型 */
const PLUGIN_TYPES = ['PAPER', 'SPIGOT', 'BUKKIT', 'PURPUR', 'FOLIA', 'LEAF', 'CRAFTBUKKIT', 'PUFFERFISH'];
/** 能加载 mods/ 的服务端类型 */
const MOD_TYPES = ['FABRIC', 'QUILT', 'FORGE', 'NEOFORGE', 'MOHIST'];

/** 各类型在 Modrinth 上对应的 loader 名称（按优先级） */
const LOADERS = {
  PAPER: ['paper', 'spigot', 'bukkit'],
  SPIGOT: ['spigot', 'bukkit'],
  BUKKIT: ['bukkit'],
  PURPUR: ['purpur', 'paper', 'spigot', 'bukkit'],
  FOLIA: ['folia', 'paper', 'bukkit'],
  LEAF: ['paper', 'bukkit'],
  FABRIC: ['fabric'],
  QUILT: ['quilt', 'fabric'],
  FORGE: ['forge'],
  NEOFORGE: ['neoforge'],
  MOHIST: ['forge', 'neoforge']
};

const TYPE_LABEL = {
  VANILLA: '原版 Vanilla',
  PAPER: 'Paper（插件）',
  SPIGOT: 'Spigot（插件）',
  BUKKIT: 'Bukkit（插件）',
  PURPUR: 'Purpur（插件）',
  FOLIA: 'Folia（插件）',
  FABRIC: 'Fabric（模组）',
  QUILT: 'Quilt（模组）',
  FORGE: 'Forge（模组）',
  NEOFORGE: 'NeoForge（模组）'
};

export const fmtSize = (n) => {
  if (!n && n !== 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
};

function kindOf(type) {
  const t = String(type || '').toUpperCase();
  if (PLUGIN_TYPES.includes(t)) return 'plugins';
  if (MOD_TYPES.includes(t)) return 'mods';
  return null;
}

/**
 * 校验并规范化文件名。
 * 只放行「一个普通 jar 文件名」，这样后面拼 shell 命令时才敢直接用单引号包起来。
 */
function safeName(raw) {
  const base = path.basename(String(raw || '').replace(/\\/g, '/')).trim();
  if (!base || base === '.' || base === '..') throw new Error('文件名非法');
  if (/['"`$\\/\x00-\x1f]/.test(base)) throw new Error('文件名含不允许的字符（引号、$、/ 等）');
  if (base.startsWith('-')) throw new Error('文件名不能以 - 开头');
  if (base.length > 160) throw new Error('文件名过长');
  if (!/\.jar$/i.test(base)) throw new Error('只支持 .jar 文件');
  return base;
}

/** 把 jar 名还原成「去掉 .disabled 后缀」的名字 */
const stripDisabled = (f) => (/\.disabled$/i.test(f) ? f.replace(/\.disabled$/i, '') : f);

/* ------------------------------------------------------------------ */

export function createAddons({ container, log = () => {} }) {
  let cachedInfo = null;

  /* ------------------------------ 容器信息 ------------------------------ */

  async function inspectRaw() {
    const r = await run('docker', ['inspect', container]);
    if (!r.ok) {
      if (/No such (object|container)/i.test(r.stderr)) return null;
      throw new Error(`docker inspect 失败: ${r.stderr.trim().slice(0, 200) || r.error}`);
    }
    const arr = JSON.parse(r.stdout || '[]');
    return arr[0] || null;
  }

  function envOf(j, key) {
    const hit = (j?.Config?.Env || []).find((e) => e.startsWith(`${key}=`));
    return hit ? hit.slice(key.length + 1) : '';
  }

  function dataHostOf(j) {
    const m = (j?.Mounts || []).find((x) => x.Destination === '/data');
    return m?.Source || '';
  }

  async function info() {
    const j = await inspectRaw();
    if (!j) {
      cachedInfo = {
        exists: false,
        container,
        running: false,
        type: null,
        typeLabel: '容器不存在',
        version: '',
        kind: null,
        dir: null,
        dirLabel: '',
        canInstall: false,
        switchable: false
      };
      return cachedInfo;
    }
    const type = (envOf(j, 'TYPE') || 'VANILLA').toUpperCase();
    const version = envOf(j, 'VERSION') || envOf(j, 'VANILLA_VERSION') || '';
    const kind = kindOf(type);
    cachedInfo = {
      exists: true,
      container,
      running: !!j.State?.Running,
      health: j.State?.Health?.Status || null,
      image: j.Config?.Image || '',
      type,
      typeLabel: TYPE_LABEL[type] || type,
      version,
      kind,
      dir: kind ? `/data/${kind}` : null,
      dirLabel: kind ? `${kind}/` : '',
      // 原版不能装任何 jar，必须先换服务端类型
      canInstall: !!kind,
      switchable: true,
      alternates: kind === 'plugins' ? ['FABRIC', 'NEOFORGE'] : ['PAPER']
    };
    return cachedInfo;
  }

  /* ------------------------------ 容器内执行 ------------------------------ */

  /**
   * 在容器的 /data 里执行一段 sh。
   * 服务器在跑 → docker exec（快）；停着 → 用同一镜像起个一次性容器挂同一个目录。
   * 这样「关服状态整理插件」也能用。
   */
  async function shIn(script, { timeout = 120000 } = {}) {
    const j = await inspectRaw();
    if (!j) throw new Error(`找不到容器 ${container}`);
    if (j.State?.Running) {
      return run('docker', ['exec', container, 'sh', '-c', script], { timeout });
    }
    const host = dataHostOf(j);
    if (!host) throw new Error('容器没有 /data 挂载，无法操作文件');
    return run(
      'docker',
      ['run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh', '-v', `${host}:/data`, j.Config.Image, '-c', script],
      { timeout }
    );
  }

  /** 目录不存在就建一个 */
  async function ensureDir(kind) {
    await shIn(`mkdir -p /data/${kind}`);
  }

  /* ------------------------------ 列表 ------------------------------ */

  async function list() {
    const infoData = await info();
    if (!infoData.exists || !infoData.kind) {
      return { info: infoData, entries: [], counts: { total: 0, enabled: 0 } };
    }
    const dir = `/data/${infoData.kind}`;
    // 用 for 循环 + stat，而不是 ls/find -printf —— 尽量少依赖镜像里的 find 实现
    const script =
      `cd ${dir} 2>/dev/null || exit 0; ` +
      `for f in *.jar *.jar.disabled; do [ -e "$f" ] || continue; ` +
      `printf '%s\\t%s\\t%s\\n' "$f" "$(stat -c %s "$f" 2>/dev/null || echo 0)" "$(stat -c %Y "$f" 2>/dev/null || echo 0)"; done`;

    const r = await shIn(script, { timeout: 30000 });
    if (!r.ok) throw new Error(`读取 ${dir} 失败: ${r.stderr.trim().slice(0, 200) || r.error}`);

    const entries = r.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [file, size, mtime] = line.split('\t');
        const enabled = !/\.disabled$/i.test(file);
        return {
          file,
          name: stripDisabled(file),
          size: Number(size) || 0,
          sizeText: fmtSize(Number(size) || 0),
          mtime: Number(mtime) ? Number(mtime) * 1000 : null,
          enabled
        };
      })
      .sort((a, b) => (b.mtime || 0) - (a.mtime || 0));

    return {
      info: infoData,
      entries,
      counts: { total: entries.length, enabled: entries.filter((e) => e.enabled).length }
    };
  }

  /* ------------------------------ 上传 / 启停 / 删除 ------------------------------ */

  async function requireKind() {
    const i = await info();
    if (!i.exists) throw new Error(`找不到容器 ${container}`);
    if (!i.kind) {
      throw new Error('当前是原版（Vanilla）服务端，不能加载插件或模组。请先在上方切换到 Paper 或 Fabric');
    }
    return i;
  }

  /** 把本地临时文件塞进容器的目标目录 */
  async function copyIn(tmpFile, name, kind) {
    await ensureDir(kind);
    const r = await run('docker', ['cp', tmpFile, `${container}:/data/${kind}/${name}`], { timeout: 300000 });
    if (!r.ok) throw new Error(`写入容器失败: ${r.stderr.trim().slice(0, 200) || r.error}`);
    // docker cp 会把宿主机那套奇怪权限位一起带进去，统一成 644，
    // 保证容器里的 java（uid 1000）一定读得到
    await shIn(`chmod 644 '/data/${kind}/${name}'`, { timeout: 30000 });
  }

  /** 浏览器上传：直接把请求体流式落盘，再 docker cp 进容器 */
  async function upload(stream, rawName) {
    const name = safeName(rawName);
    const i = await requireKind();

    await fsp.mkdir(TMP_DIR, { recursive: true });
    const tmp = path.join(TMP_DIR, `${Date.now()}-${process.pid}-${name}`);
    try {
      await pipeline(stream, fs.createWriteStream(tmp));
      const st = await fsp.stat(tmp);
      if (!st.size) throw new Error('上传内容为空');
      if (st.size > 200 * 1024 * 1024) throw new Error('文件超过 200 MB，请确认是不是放错了');

      // 粗验 jar：ZIP 魔数 PK\x03\x04
      const head = Buffer.alloc(4);
      const fd = await fsp.open(tmp, 'r');
      try {
        await fd.read(head, 0, 4, 0);
      } finally {
        await fd.close();
      }
      if (head[0] !== 0x50 || head[1] !== 0x4b) throw new Error('不是有效的 jar（ZIP）文件，检查一下是不是客户端整合包里的文件');

      await copyIn(tmp, name, i.kind);
      log(`🧩 已上传 ${name}（${fmtSize(st.size)}）→ ${i.dirLabel}`);
      return { name, size: st.size, sizeText: fmtSize(st.size), dir: i.dirLabel };
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async function toggle(rawFile, enabled) {
    const i = await requireKind();
    const file = safeName(stripDisabled(rawFile)).slice(0, -4) + '.jar';
    const base = safeName(file);
    const from = enabled ? `${base}.disabled` : base;
    const to = enabled ? base : `${base}.disabled`;
    if (from === to) return { file: to, enabled };

    const r = await shIn(`cd /data/${i.kind} && [ -e '${from}' ] && mv -f '${from}' '${to}' && echo ok`);
    if (!r.ok || !r.stdout.includes('ok')) {
      throw new Error(`操作失败: ${r.stderr.trim().slice(0, 160) || `找不到 ${from}`}`);
    }
    log(`🧩 ${enabled ? '启用' : '禁用'} ${base}`);
    return { file: to, enabled: !!enabled };
  }

  async function remove(rawFile) {
    const i = await requireKind();
    const base = safeName(stripDisabled(rawFile));
    const r = await shIn(`cd /data/${i.kind} && rm -f '${base}' '${base}.disabled' && echo ok`);
    if (!r.ok) throw new Error(`删除失败: ${r.stderr.trim().slice(0, 160)}`);
    log(`🧩 已删除 ${base}`);
    return { file: base };
  }

  /* ------------------------------ Modrinth ------------------------------ */

  async function mfetch(url, timeout = 20000) {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(timeout)
    });
    if (!res.ok) throw new Error(`Modrinth 返回 HTTP ${res.status}`);
    return res.json();
  }

  async function search(query) {
    const i = await requireKind();
    const q = String(query || '').trim();
    if (!q) throw new Error('请输入搜索关键词');

    const facets = [[`project_type:${i.kind === 'plugins' ? 'plugin' : 'mod'}`]];
    if (i.version) facets.push([`versions:${i.version}`]);

    const url =
      `${MODRINTH}/search?query=${encodeURIComponent(q)}&limit=12&index=relevance` +
      `&facets=${encodeURIComponent(JSON.stringify(facets))}`;
    const data = await mfetch(url);

    return {
      query: q,
      total: data.total_hits || 0,
      hits: (data.hits || []).map((h) => ({
        id: h.project_id,
        slug: h.slug,
        title: h.title,
        description: h.description,
        author: h.author,
        downloads: h.downloads,
        icon: h.icon_url || '',
        categories: (h.display_categories || h.categories || []).slice(0, 5)
      }))
    };
  }

  async function install(projectId, { version: wantVersion } = {}) {
    const i = await requireKind();
    const loaders = LOADERS[i.type] || (i.kind === 'plugins' ? ['paper', 'bukkit'] : ['fabric']);

    let ver = null;
    for (const ld of loaders) {
      const params = new URLSearchParams({ loaders: JSON.stringify([ld]) });
      if (wantVersion) params.set('game_versions', JSON.stringify([wantVersion]));
      else if (i.version) params.set('game_versions', JSON.stringify([i.version]));
      let list;
      try {
        list = await mfetch(`${MODRINTH}/project/${encodeURIComponent(projectId)}/version?${params}`);
      } catch {
        continue;
      }
      if (Array.isArray(list) && list.length) {
        ver = list[0];
        break;
      }
    }
    if (!ver) {
      throw new Error(`Modrinth 上没有适配 ${i.typeLabel} ${i.version} 的版本，换个项目或换服务端类型试试`);
    }

    const file = (ver.files || []).find((f) => f.primary) || (ver.files || [])[0];
    if (!file?.url) throw new Error('该版本没有可下载的文件');

    const name = safeName(file.filename);
    await fsp.mkdir(TMP_DIR, { recursive: true });
    const tmp = path.join(TMP_DIR, `${Date.now()}-${process.pid}-${name}`);
    const t0 = Date.now();
    try {
      const res = await fetch(file.url, {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(600000),
        redirect: 'follow'
      });
      if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
      const st = await fsp.stat(tmp);
      if (!st.size) throw new Error('下载到的文件是空的');

      await copyIn(tmp, name, i.kind);
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      log(`🧩 从 Modrinth 安装 ${name}（${fmtSize(st.size)}，耗时 ${secs}s）`);
      return {
        name,
        size: st.size,
        sizeText: fmtSize(st.size),
        version: ver.version_number,
        dir: i.dirLabel,
        secs
      };
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new Error('下载超时（CDN 太慢），改为手动下载 jar 再拖上来上传');
      }
      throw err;
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  /* ------------------------------ 切换服务端类型 ------------------------------ */

  /** 按原容器配置拼一条 docker run，只把 TYPE 换掉 */
  function buildRunArgs(j, type) {
    // 这些是镜像自带的环境变量，重建时不要重复传，交给镜像自己设
    const skip = /^(PATH|JAVA_HOME|JAVA_VERSION|LANG|LANGUAGE|LC_ALL|HOME|HOSTNAME|TERM)=/;
    const envMap = new Map();
    for (const e of j.Config?.Env || []) {
      if (skip.test(e)) continue;
      const idx = e.indexOf('=');
      if (idx <= 0) continue;
      envMap.set(e.slice(0, idx), e);
    }
    envMap.set('TYPE', `TYPE=${type}`);

    const args = [
      'run', '-d',
      '--name', container,
      '--restart', j.HostConfig?.RestartPolicy?.Name || 'unless-stopped'
    ];
    for (const b of j.HostConfig?.Binds || []) args.push('-v', b);
    for (const [cport, binds] of Object.entries(j.HostConfig?.PortBindings || {})) {
      for (const b of binds || []) {
        args.push('-p', `${b.HostIp ? `${b.HostIp}:` : ''}${b.HostPort}:${cport}`);
      }
    }
    const net = j.HostConfig?.NetworkMode;
    if (net && net !== 'bridge' && net !== 'default') args.push('--network', net);
    for (const e of envMap.values()) args.push('-e', e);
    args.push(j.Config.Image);
    return args;
  }

  async function rollback(bak, why) {
    log(`♻️  回滚：${why}`);
    await run('docker', ['rm', '-f', container]);
    const r = await run('docker', ['rename', bak, container]);
    if (!r.ok) {
      log(`❌ 回滚时改名失败（旧容器名：${bak}），请手工执行：docker rename ${bak} ${container}`);
      return;
    }
    await run('docker', ['start', container]);
    log('♻️  已回滚到原来的服务端，正在重新启动');
  }

  /**
   * 切换服务端类型（VANILLA → PAPER / FABRIC …）。
   *
   * docker 不能改已建容器的环境变量，只能：停服 → 旧容器改名备份 → 按原配置重建同名容器。
   * 数据在 /data 卷里，不受影响；新类型第一次启动时由 itzg 入口脚本自己下载服务端 jar。
   */
  async function switchType(target) {
    const type = String(target || '').toUpperCase();
    if (!kindOf(type)) throw new Error(`不支持的服务端类型: ${target}`);

    const j = await inspectRaw();
    if (!j) throw new Error(`找不到容器 ${container}`);
    const cur = (envOf(j, 'TYPE') || 'VANILLA').toUpperCase();
    if (cur === type) return { message: `已经是 ${type}，无需切换`, changed: false };

    log(`🧩 正在把服务端从 ${cur} 切换到 ${type}…`);

    // 1) 先优雅停机，避免存档写一半
    if (j.State?.Running) {
      await run('docker', ['exec', container, 'rcon-cli', 'save-all'], { timeout: 30000 });
      const stop = await run('docker', ['stop', '-t', '150', container], { timeout: 210000 });
      if (!stop.ok) throw new Error(`停止原容器失败: ${stop.stderr.trim().slice(0, 200)}`);
    }
    // 二次确认容器真的停了，否则端口会冲突
    const after = await inspectRaw();
    if (after?.State?.Running) throw new Error('容器没有停下来，已中止切换');

    // 2) 旧容器改名备份（不删，留着回滚）
    const bak = `${container}.bak-${Math.floor(Date.now() / 1000)}`;
    const ren = await run('docker', ['rename', container, bak]);
    if (!ren.ok) throw new Error(`重命名旧容器失败: ${ren.stderr.trim().slice(0, 200)}`);

    // 3) 建新容器
    const args = buildRunArgs(j, type);
    const created = await run('docker', args, { timeout: 180000 });
    if (!created.ok) {
      await rollback(bak, '创建新容器失败');
      throw new Error(`创建新容器失败: ${created.stderr.trim().slice(0, 300)}`);
    }

    // 4) 看它有没有立刻挂掉（jar 下载失败会马上退出）
    await new Promise((r) => setTimeout(r, 6000));
    const check = await inspectRaw();
    if (!check?.State?.Running) {
      const logs = await run('docker', ['logs', '--tail', '15', container], { timeout: 20000 });
      await rollback(bak, '新容器启动后立即退出');
      throw new Error(`切换到 ${type} 失败，已回滚。容器日志：\n${(logs.stdout + logs.stderr).slice(-800)}`);
    }

    cachedInfo = null;
    log(`✅ 服务端已切换为 ${type}，正在后台安装 ${type} 服务端（首次需要下载，约 1–3 分钟）`);
    return {
      message: `已切换为 ${type}。首次启动要下载服务端 jar，等 1–3 分钟，可在「日志」页或 docker logs ${container} 观察进度`,
      changed: true,
      backup: bak
    };
  }

  return { info, list, upload, toggle, remove, search, install, switchType, fmtSize };
}
