/**
 * 存档（世界）管理。
 *
 * 与 addons.js 一样，文件操作一律走 docker（docker exec / 一次性容器），
 * 不直接读写宿主机目录：面板以 deepseek-harness 运行，对 /data 卷没有写权限，
 * 而且这样服务器停着的时候也能整理存档。
 *
 * 这里只做「文件层面」的操作（列表、创建目录、重命名、删除、tar 备份/恢复），
 * 停服 / 启服 / 让 bot 暂停重连的编排在 panel.js 里做。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { run } from './sysctl.js';

const BACKUP_DIR = '/data/world-backups';
const TRASH_DIR = '/data/world-backups/trash';

export const fmtSize = (n) => {
  if (!n && n !== 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
};

/** 存档名：允许中文、空格等，但不能带路径/引号/shell 元字符 */
export function safeWorldName(raw) {
  const name = String(raw ?? '').trim();
  if (!name) throw new Error('存档名不能为空');
  if (name.length > 48) throw new Error('存档名太长（最多 48 个字符）');
  if (name === '.' || name === '..' || name.startsWith('.')) throw new Error('存档名不能以 . 开头');
  if (/[\x00-\x1f/\\'"$`;&|<>]/.test(name)) throw new Error('存档名不能包含 / \\ 引号 $ 等特殊字符');
  if (name === 'world-backups') throw new Error('这是保留名称，换一个吧');
  return name;
}

/** 备份文件名：必须是 world-backups 目录下的一个普通 .tar.gz */
export function safeBackupFile(raw) {
  const base = path.basename(String(raw ?? '').trim());
  if (!base || base === '.' || base === '..' || base.length > 160 || base.startsWith('-')) {
    throw new Error('备份文件名非法');
  }
  if (/[\x00-\x1f/\\'"$`;&|<>]/.test(base)) throw new Error('备份文件名含非法字符');
  if (!/\.tar\.gz$/i.test(base)) throw new Error('只支持 .tar.gz 备份文件');
  return base;
}

/** 备份标签只保留安全字符 */
const safeTag = (raw) =>
  String(raw || '')
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function createWorlds({ container, log = () => {} }) {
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

  async function info() {
    const j = await inspectRaw();
    if (!j) {
      return { exists: false, container, running: false, image: '', uid: 1000, gid: 1000, dataHost: '' };
    }
    const env = {};
    for (const e of j.Config?.Env || []) {
      const i = e.indexOf('=');
      if (i > 0) env[e.slice(0, i)] = e.slice(i + 1);
    }
    return {
      exists: true,
      container,
      running: !!j.State?.Running,
      image: j.Config?.Image || '',
      uid: Number(env.UID) || 1000,
      gid: Number(env.GID) || 1000,
      dataHost: (j.Mounts || []).find((m) => m.Destination === '/data')?.Source || ''
    };
  }

  /* ------------------------------ 容器内执行 ------------------------------ */

  /** 在容器 /data 里执行一段 sh：运行中走 docker exec，停着走一次性容器 */
  async function shIn(script, { timeout = 180000 } = {}) {
    const ci = await info();
    if (!ci.exists) throw new Error(`找不到容器 ${container}`);
    if (ci.running) {
      return run('docker', ['exec', '-u', '0:0', container, 'sh', '-c', script], { timeout });
    }
    if (!ci.dataHost) throw new Error('容器没有 /data 挂载，无法操作存档');
    return run(
      'docker',
      ['run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh', '-v', `${ci.dataHost}:/data`, ci.image, '-c', script],
      { timeout }
    );
  }

  async function shOk(script, opts) {
    const r = await shIn(script, opts);
    if (!r.ok) {
      const why = (r.stderr || r.stdout || r.error || '').trim().slice(-240);
      throw new Error(`操作失败: ${why || '未知错误'}`);
    }
    return r.stdout;
  }

  /* ------------------------------ server.properties ------------------------------ */

  async function getLevelName() {
    const r = await shIn(`sed -n 's/^level-name=//p' /data/server.properties 2>/dev/null | head -n 1`);
    if (!r.ok) throw Error('读取存档名称失败');
    const name = r.stdout.trim();
    return name || 'world';
  }

  async function setLevelName(raw) {
    const name = safeWorldName(raw);
    await shOk(
      `f=/data/server.properties; ` +
        `own=$(stat -c '%u:%g' "$f" 2>/dev/null || echo 1000:1000); ` +
        `if grep -q '^level-name=' "$f" 2>/dev/null; then ` +
        `sed -i 's|^level-name=.*|level-name=${name}|' "$f"; ` +
        `else printf 'level-name=${name}\\n' >> "$f"; fi; ` +
        `chown "$own" "$f"; echo ok`
    );
  }

  /* ------------------------------ 列表 ------------------------------ */

  async function list() {
    const ci = await info();
    if (!ci.exists) {
      return { info: ci, current: null, worlds: [], backups: [], backupDir: BACKUP_DIR };
    }
    const current = await getLevelName();

    const script = `
cd /data 2>/dev/null || exit 0
for d in */; do
  d=\${d%/}
  [ "$d" = "world-backups" ] && continue
  [ -f "$d/level.dat" ] || continue
  kb=$(du -sk "$d" 2>/dev/null | cut -f1)
  mt=$(stat -c %Y "$d/level.dat" 2>/dev/null || echo 0)
  printf 'W\\t%s\\t%s\\t%s\\n' "$d" "$kb" "$mt"
done
`;
    const rw = await shIn(script, { timeout: 60000 });
    const worlds = rw.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [tag, name, kb, mt] = line.split('\t');
        if (tag !== 'W') return null;
        const size = (Number(kb) || 0) * 1024;
        return {
          name,
          size,
          sizeText: fmtSize(size),
          mtime: Number(mt) ? Number(mt) * 1000 : null,
          current: name === current
        };
      })
      .filter(Boolean)
      .sort((a, b) => Number(b.current) - Number(a.current) || (b.mtime || 0) - (a.mtime || 0));

    const bscript = `
cd ${BACKUP_DIR} 2>/dev/null || exit 0
for f in *.tar.gz; do
  [ -e "$f" ] || continue
  printf 'B\\t%s\\t%s\\t%s\\n' "$f" "$(stat -c %s "$f" 2>/dev/null || echo 0)" "$(stat -c %Y "$f" 2>/dev/null || echo 0)"
done
`;
    const rb = await shIn(bscript, { timeout: 60000 });
    const backups = rb.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [tag, file, size, mt] = line.split('\t');
        if (tag !== 'B') return null;
        return {
          file,
          size: Number(size) || 0,
          sizeText: fmtSize(Number(size) || 0),
          mtime: Number(mt) ? Number(mt) * 1000 : null
        };
      })
      .filter(Boolean)
      .sort((a, b) => (b.mtime || 0) - (a.mtime || 0));

    return { info: ci, current, worlds, backups, backupDir: BACKUP_DIR };
  }

  /* ------------------------------ 基础检查 ------------------------------ */

  async function dirExists(name) {
    const n = safeWorldName(name);
    const r = await shIn(`[ -e "/data/${n}" ] && echo yes || echo no`);
    return r.stdout.trim() === 'yes';
  }

  async function assertWorld(name) {
    const n = safeWorldName(name);
    const r = await shIn(`[ -f "/data/${n}/level.dat" ] && echo yes || echo no`);
    if (r.stdout.trim() !== 'yes') throw new Error(`找不到存档 ${n}（没有 level.dat）`);
    return n;
  }

  async function ensureBackupDir() {
    const ci = await info();
    await shOk(
      `mkdir -p ${BACKUP_DIR} ${TRASH_DIR} && chown ${ci.uid}:${ci.gid} ${BACKUP_DIR} ${TRASH_DIR} 2>/dev/null; echo ok`,
      { timeout: 30000 }
    );
  }

  /* ------------------------------ 新建 / 重命名 / 删除 ------------------------------ */

  async function createWorldDir(raw) {
    const name = safeWorldName(raw);
    if (await dirExists(name)) throw new Error(`已经有同名目录 ${name} 了，换个名字吧`);
    const ci = await info();
    await shOk(`mkdir -p /data/${name} && chown ${ci.uid}:${ci.gid} /data/${name} && echo ok`, { timeout: 30000 });
    log(`🗂 新建空存档目录 ${name}（首次启动时自动生成世界）`);
    return { name };
  }

  async function renameWorld(rawOld, rawNew) {
    const oldName = await assertWorld(rawOld);
    const newName = safeWorldName(rawNew);
    if (oldName === newName) throw new Error('新旧名称相同');
    if (await dirExists(newName)) throw new Error(`目标名称 ${newName} 已存在`);
    const current = await getLevelName();
    await shOk(
      `set -e; mv "/data/${oldName}" "/data/${newName}"; echo ok`,
      { timeout: 60000 }
    );
    const wasCurrent = oldName === current;
    if (wasCurrent) await setLevelName(newName);
    log(`🗂 存档重命名 ${oldName} → ${newName}${wasCurrent ? '（当前存档，已更新 level-name）' : ''}`);
    return { from: oldName, to: newName, wasCurrent };
  }

  async function deleteWorld(raw) {
    const name = await assertWorld(raw);
    const current = await getLevelName();
    if (name === current) throw new Error('不能删除当前正在使用的存档，请先切换到别的存档');
    await shOk(`set -e; rm -rf -- "/data/${name}"; echo ok`, { timeout: 120000 });
    log(`🗂 已删除存档 ${name}`);
    return { name };
  }

  /* ------------------------------ 备份 ------------------------------ */

  async function backupWorld(raw, { tag = '' } = {}) {
    const name = await assertWorld(raw);
    const ci = await info();
    await ensureBackupDir();

    const t = safeTag(tag);
    const file = `${safeWorldName(name)}${t ? '-' + t : ''}-${stamp()}.tar.gz`;
    const target = `${BACKUP_DIR}/${file}`;

    let savesFreezed = false;
    try {
      if (ci.running) {
        const off = await run('docker', ['exec', container, 'rcon-cli', 'save-off'], { timeout: 15000 });
        if (!off.ok || /unknown command|already|failed|error/i.test(off.stdout)) throw Error('未能确认暂停自动保存，已中止备份');
        savesFreezed = true;
        const save = await run('docker', ['exec', container, 'rcon-cli', 'save-all', 'flush'], { timeout: 30000 });
        if (!save.ok || /unknown command|failed|error/i.test(save.stdout)) throw Error('存档刷盘失败，已中止备份');
      }
      const script =
        `set -e; cd /data; [ -f "${name}/level.dat" ] || { echo MISSING; exit 3; }; ` +
        `tar czf "${target}.part" -- "${name}"; tar tzf "${target}.part" >/dev/null; mv "${target}.part" "${target}"; ` +
        `chown ${ci.uid}:${ci.gid} "${target}"; stat -c '%s %Y' "${target}"`;
      const r = await shIn(script, { timeout: 600000 });
      if (!r.ok) {
        await shIn(`rm -f "${target}.part"`, { timeout: 30000 }).catch(() => {});
        const why = (r.stderr || r.stdout || r.error || '').trim().slice(-200);
        throw new Error(`备份失败: ${why || 'tar 出错'}`);
      }
      const [size, mtime] = r.stdout.trim().split(/\s+/);
      const bytes = Number(size) || 0;
      log(`💾 已备份存档 ${name} → ${file}（${fmtSize(bytes)}）`);
      return {
        file,
        world: name,
        size: bytes,
        sizeText: fmtSize(bytes),
        mtime: Number(mtime) ? Number(mtime) * 1000 : Date.now()
      };
    } finally {
      if (savesFreezed) {
        const on = await run('docker', ['exec', container, 'rcon-cli', 'save-on'], { timeout: 15000 });
        if (!on.ok || /unknown command|failed|error/i.test(on.stdout)) {
          log('❌ 未确认恢复自动保存，需要管理员检查服务器');
          throw Error('未能确认恢复自动保存，请立即检查服务器');
        }
      }
    }
  }

  async function deleteBackup(raw) {
    const file = safeBackupFile(raw);
    const r = await shIn(`[ -f "${BACKUP_DIR}/${file}" ] && rm -f -- "${BACKUP_DIR}/${file}" && echo ok || echo missing`);
    if (r.stdout.trim() !== 'ok') throw new Error('找不到这个备份文件');
    log(`🗑 已删除备份 ${file}`);
    return { file };
  }

  /* ------------------------------ mods 目录（供更新器同步 Via 模组） ------------------------------ */

  async function listMods() {
    const r = await shIn(`cd /data/mods 2>/dev/null || exit 0; for f in *.jar; do [ -e "$f" ] || continue; printf '%s\\n' "$f"; done`, { timeout: 30000 });
    if (!r.ok) throw Error('读取模组列表失败');
    return r.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  async function removeMods(list) {
    const files = (list || []).map((f) => String(f));
    for (const f of files) {
      if (!/^[A-Za-z0-9._+-]+\.jar$/.test(f)) throw new Error(`模组文件名非法: ${f}`);
    }
    if (!files.length) return;
    await shOk(`cd /data/mods && rm -f -- ${files.map((f) => `'${f}'`).join(' ')} && echo ok`, { timeout: 30000 });
  }

  /* ------------------------------ 写入文件 ------------------------------ */

  /**
   * 把宿主机上的一个文件流式写进容器 /data 里（服务器停着也能写）。
   * 用于更新服务端时同步 ViaVersion / ViaBackwards 模组。
   */
  async function putFile(containerPath, localFile) {
    if (!/^\/data\/[A-Za-z0-9_.+/-]+$/.test(containerPath)) throw new Error('容器内路径非法');
    const ci = await info();
    if (!ci.exists) throw new Error(`找不到容器 ${container}`);
    if (!ci.running && !ci.dataHost) throw new Error('容器没有 /data 挂载');
    const shCmd = `cat > '${containerPath}'`;
    const args = ci.running
      ? ['exec', '-i', '-u', '0:0', container, 'sh', '-c', shCmd]
      : ['run', '--rm', '-i', '--network', 'none', '--entrypoint', '/bin/sh', '-v', `${ci.dataHost}:/data`, ci.image, '-c', shCmd];

    await new Promise((resolve, reject) => {
      const p = spawn('docker', args, { stdio: ['pipe', 'ignore', 'pipe'] });
      let err = '';
      let done = false;
      const fail = (e) => {
        if (done) return;
        done = true;
        try { p.kill('SIGKILL'); } catch { /* ignore */ }
        reject(e);
      };
      p.stderr.on('data', (d) => { err += String(d); });
      p.on('error', fail);
      p.on('close', (code) => {
        if (done) return;
        done = true;
        if (code === 0) resolve();
        else reject(new Error(`写入容器失败: ${err.trim().slice(-200) || 'docker 退出码 ' + code}`));
      });
      const rs = fs.createReadStream(localFile);
      rs.on('error', (e) => fail(e));
      const stdin = p.stdin;
      stdin.on('error', () => { /* 下游关闭时的 EPIPE 由 close 事件兜底 */ });
      rs.pipe(stdin);
    });
    await shOk(`chown ${ci.uid}:${ci.gid} '${containerPath}' && chmod 644 '${containerPath}' && echo ok`, { timeout: 30000 });
  }

  /* ------------------------------ server.properties 键值更新 ------------------------------ */

  /** 读取 /data/server.properties 为键值对象（忽略注释与空行） */
  async function readServerProperties() {
    const r = await shIn(`cat /data/server.properties 2>/dev/null || true`, { timeout: 30000 });
    if (!r.ok) throw new Error(`读取 server.properties 失败: ${(r.stderr || r.error || '').trim().slice(0, 200)}`);
    const out = {};
    for (const line of String(r.stdout || '').split(/\r?\n/)) {
      if (!line || line.trim().startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1);
    }
    return out;
  }

  /** 读写 /data/server.properties 中的若干键（值传空字符串则设为空，传 null 则删除该键） */
  async function updateServerProperties(patch) {
    const cur = await shIn(`cat /data/server.properties 2>/dev/null || true`);
    if (!cur.ok) throw new Error(`读取 server.properties 失败: ${(cur.stderr || cur.error || '').trim().slice(0, 200)}`);
    let text = cur.stdout || '';
    const lines = text.split(/\r?\n/);
    for (const [key, value] of Object.entries(patch || {})) {
      const idx = lines.findIndex((l) => l.startsWith(key + '='));
      if (value === null || value === undefined) {
        if (idx >= 0) lines.splice(idx, 1);
        continue;
      }
      const line = `${key}=${value}`;
      if (idx >= 0) lines[idx] = line;
      else {
        // 去掉末尾空行再追加，保持文件整洁
        while (lines.length && lines[lines.length - 1] === '') lines.pop();
        lines.push(line);
      }
    }
    text = lines.join('\n').replace(/\n*$/, '') + '\n';
    const b64 = Buffer.from(text, 'utf8').toString('base64');
    await shOk(
      `f=/data/server.properties; own=$(stat -c '%u:%g' "$f" 2>/dev/null || echo 1000:1000); ` +
        `printf '%s' '${b64}' | base64 -d > "$f"; chown "$own" "$f"; echo ok`,
      { timeout: 30000 }
    );
  }

  /* ------------------------------ 恢复备份 ------------------------------ */

  /**
   * 校验备份压缩包并返回最顶层目录名（世界名）。
   * 拒绝绝对路径、`..`、符号链接/硬链接，避免恶意 tar。
   */
  async function inspectBackup(raw) {
    const file = safeBackupFile(raw);
    const script = `
cd ${BACKUP_DIR} || exit 0
f="${file}"
[ -f "$f" ] || { echo "ERR\\tNOFILE"; exit 0; }
if tar tzf "$f" 2>/dev/null | grep -qE '(^/|(^|/)\\.\\.(/|$))'; then echo "ERR\\tUNSAFE_PATH"; exit 0; fi
if tar tvzf "$f" 2>/dev/null | grep -qE '^[lh]'; then echo "ERR\\tUNSAFE_LINK"; exit 0; fi
top=$(tar tzf "$f" 2>/dev/null | head -n 1 | sed 's|^\\./||' | cut -d/ -f1)
[ -n "$top" ] || { echo "ERR\\tEMPTY"; exit 0; }
tar tzf "$f" 2>/dev/null | grep -qx "$top/level.dat" || { echo "ERR\\tNO_LEVEL_DAT"; exit 0; }
printf 'OK\\t%s\\n' "$top"
`;
    const r = await shIn(script, { timeout: 300000 });
    const line = r.stdout.split('\n').find((l) => l.startsWith('OK\t') || l.startsWith('ERR\t'));
    if (!line) throw new Error('读取备份失败: 容器内 tar 没有返回结果');
    const [tag, val] = line.split('\t');
    if (tag === 'ERR') {
      const map = {
        NOFILE: '找不到备份文件',
        UNSAFE_PATH: '备份包里有不安全的路径（绝对路径或 ..）',
        UNSAFE_LINK: '备份包里有符号链接，拒绝解压',
        EMPTY: '备份包是空的',
        NO_LEVEL_DAT: '备份包里没有找到 level.dat，不是有效的世界备份'
      };
      throw new Error(map[val] || `备份校验失败: ${val}`);
    }
    const top = safeWorldName(val);
    return { file, top };
  }

  /**
   * 把备份解压到 /data：先把同名当前世界移到 trash，再解压并 chown，
   * 最后把 level-name 指到恢复出来的世界。调用前需要确保服务器已停。
   */
  async function restoreBackup(raw) {
    const { file, top } = await inspectBackup(raw);
    const ci = await info();
    if (ci.running) throw Error('恢复备份需要停服');
    await ensureBackupDir();
    const current = await getLevelName();
    const ts = stamp();
    const script =
      `set -e; cd /data; ` +
      `tmp=$(mktemp -d /data/.restore.XXXXXX); ` +
      `tar --no-same-owner -xzf "${BACKUP_DIR}/${file}" -C "$tmp"; ` +
      `test -s "$tmp/${top}/level.dat"; chown -R ${ci.uid}:${ci.gid} "$tmp/${top}"; ` +
      `old="${TRASH_DIR}/${top}-pre-restore-${ts}"; test ! -e "$old"; ` +
      `if [ -e "${top}" ]; then mv -- "${top}" "$old"; fi; ` +
      `mv -- "$tmp/${top}" "${top}" || { if [ -e "$old" ]; then mv -- "$old" "${top}"; fi; exit 1; }; rmdir "$tmp" || true; echo ok`;
    const r = await shIn(script, { timeout: 600000 });
    if (!r.ok) {
      const why = (r.stderr || r.stdout || r.error || '').trim().slice(-200);
      throw new Error(`恢复备份失败: ${why || '解压出错'}`);
    }
    await setLevelName(top);
    log(`📦 已恢复备份 ${file} → 存档 ${top}（原存档已移入回收目录）`);
    return { file, world: top, previous: current, movedToTrash: `${TRASH_DIR}/${top}-pre-restore-${ts}` };
  }

  // 记录实际使用的文件。离线回滚不依赖第三方模组站仍保留原版本。
  async function snapshotUpdateFiles() {
    if ((await info()).running) throw Error('必须先停服再制作更新快照');
    const dir = BACKUP_DIR + '/update-sets/' + stamp() + '-' + process.pid;
    await shOk(`set -e; umask 077; cd /data; mkdir -p "${BACKUP_DIR}/update-sets"; mkdir "${dir}";
      test -s server.properties; cp -a server.properties "${dir}/";
      if [ -d mods ]; then cp -a mods "${dir}/"; fi
      if [ -d config ]; then cp -a config "${dir}/"; fi
      touch "${dir}/complete"`, {timeout:300000});
    return dir;
  }

  async function restoreUpdateFiles(dir) {
    if (!/^\/data\/world-backups\/update-sets\/[0-9-]+$/.test(dir) || (await info()).running)
      throw Error('快照位置或停服状态异常，已中止回滚');
    await shOk(`set -e; cd /data; test -f "${dir}/complete"; test -s "${dir}/server.properties";
      tmp=$(mktemp -d /data/.rollback.XXXXXX); cp -a "${dir}/." "$tmp/";
      mkdir "${dir}/failed";
      for item in mods config server.properties; do
        if [ -e "$item" ]; then mv "$item" "${dir}/failed/"; fi
        if [ -e "$tmp/$item" ]; then mv "$tmp/$item" "$item"; fi
      done
      rm -f "$tmp/complete"; rmdir "$tmp"`,{timeout:300000});
  }

  return {
    inspectBackup,
    snapshotUpdateFiles,
    restoreUpdateFiles,
    info,
    list,
    getLevelName,
    setLevelName,
    readServerProperties,
    updateServerProperties,
    dirExists,
    assertWorld,
    createWorldDir,
    renameWorld,
    deleteWorld,
    backupWorld,
    deleteBackup,
    inspectBackup,
    restoreBackup,
    listMods,
    removeMods,
    putFile,
    fmtSize
  };
}
