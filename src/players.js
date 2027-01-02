/**
 * 玩家管理员权限（OP）管理。
 *   - 读取 ops.json（容器内 /data/ops.json，服务器停着也能读）
 *   - 列出在线玩家（rcon-cli list）
 *   - 赋予 / 取消管理员权限（docker exec container rcon-cli op|deop <name>，需要服务器运行）
 *
 * 玩家名严格限制为 1~16 位字母/数字/下划线，既匹配 Minecraft 用户名规则，
 * 也避免把任意字符串拼进 rcon 参数 / shell。
 */
import { run } from './sysctl.js';

const NAME_RE = /^[A-Za-z0-9_]{1,16}$/;

// 只读取管理页上使用的六个标量/坐标字段，不获取玩家完整 NBT 或背包。
const READ_DETAIL = [
  'for f in Health foodLevel XpLevel Dimension Pos playerGameType; do',
  '  printf "%s " "$f"',
  '  rcon-cli "data get entity $1 $f" || exit 1',
  '  echo',
  'done'
].join('\n');

export function parsePlayerDetail(text, name) {
  const data = new Map();
  for (const line of text.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const m = line.match(/^(\w+)\s+(\w+) has the following entity data:\s*(.+)$/);
    if (m && m[2] === name) data.set(m[1], m[3].trim());
  }
  const scalar = raw => {
    if (!/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[dfbsL]?$/i.test(raw ?? '')) return null;
    const n = Number(raw.replace(/[dfbsL]$/i, ''));
    return Number.isFinite(n) ? n : null;
  };
  const pos = data.get('Pos')?.match(/^\[(.+)\]$/)?.[1].split(',').map(n => scalar(n.trim()));
  const result = {
    health:scalar(data.get('Health')), food:scalar(data.get('foodLevel')),
    level:scalar(data.get('XpLevel')), mode:scalar(data.get('playerGameType')),
    dimension:data.get('Dimension')?.match(/^"([a-z0-9_./:-]+)"$/i)?.[1].replace(/^minecraft:/,'') ?? null,
    position:pos?.length === 3 && pos.every(Number.isFinite) ? pos.map(n => +n.toFixed(1)) : null
  };
  if (Object.values(result).every(x => x === null)) throw Error('无法读取状态，请确认玩家仍在线');
  return result;
}

export function createPlayers({ container, log = () => {}, execute = run }) {
  const details = new Map();
  async function detail(raw) {
    const name = cleanName(raw);
    const at = Date.now();
    for (const [key, entry] of details) {
      if (at > entry.until) details.delete(key);
    }
    if (details.has(name)) return details.get(name).promise;
    if (details.size >= 6) throw Error('查询过于频繁，请稍后重试');
    const entry = { until:Infinity };
    entry.promise = execute('docker', ['exec', container, 'sh', '-c', READ_DETAIL, 'player-detail', name],
      { timeout:6000, maxBuffer:16384 }).then(r => {
        if (!r.ok) throw Error('服务器无法读取玩家状态');
        return { name, ...parsePlayerDetail(r.stdout, name), at:Date.now() };
      }).finally(() => { entry.until = Date.now() + 3000; });
    details.set(name, entry);
    return entry.promise;
  }

  async function inspectRaw() {
    const r = await run('docker', ['inspect', container]);
    if (!r.ok) {
      if (/No such (object|container)/i.test(r.stderr)) return null;
      throw new Error(`docker inspect 失败: ${r.stderr.trim().slice(0, 200) || r.error}`);
    }
    return JSON.parse(r.stdout || '[]')[0] || null;
  }

  async function info() {
    const j = await inspectRaw();
    if (!j) return { exists: false, running: false, image: '', uid: 1000, gid: 1000, dataHost: '' };
    const env = {};
    for (const e of j.Config?.Env || []) {
      const i = e.indexOf('=');
      if (i > 0) env[e.slice(0, i)] = e.slice(i + 1);
    }
    return {
      exists: true,
      running: !!j.State?.Running,
      image: j.Config?.Image || '',
      uid: Number(env.UID) || 1000,
      gid: Number(env.GID) || 1000,
      dataHost: (j.Mounts || []).find((m) => m.Destination === '/data')?.Source || ''
    };
  }

  async function shIn(script, { timeout = 30000 } = {}) {
    const ci = await info();
    if (!ci.exists) throw new Error(`找不到容器 ${container}`);
    if (ci.running) {
      return run('docker', ['exec', '-u', '0:0', container, 'sh', '-c', script], { timeout });
    }
    if (!ci.dataHost) throw new Error('容器没有 /data 挂载');
    return run(
      'docker',
      ['run', '--rm', '--network', 'none', '--entrypoint', '/bin/sh', '-v', `${ci.dataHost}:/data`, ci.image, '-c', script],
      { timeout }
    );
  }

  async function readOps() {
    const r = await shIn(`cat /data/ops.json 2>/dev/null || echo '[]'`);
    if (!r.ok) throw new Error(`读取 ops.json 失败: ${(r.stderr || r.error || '').trim().slice(0, 200)}`);
    let arr;
    try {
      arr = JSON.parse(r.stdout || '[]');
    } catch {
      throw new Error('ops.json 不是合法 JSON，无法解析');
    }
    return Array.isArray(arr) ? arr : [];
  }

  async function onlinePlayers() {
    const ci = await info();
    if (!ci.exists || !ci.running) return { online: 0, max: 0, names: [] };
    const r = await run('docker', ['exec', container, 'rcon-cli', 'list'], { timeout: 15000 });
    if (!r.ok) return null;
    const m = r.stdout.match(/There are (\d+) of a max of (\d+) players online:\s*(.*)/i);
    if (!m) return null;
    return {
      online: Number(m[1]),
      max: Number(m[2]),
      names: m[3].split(',').map((s) => s.trim()).filter(Boolean)
    };
  }

  function cleanName(raw) {
    const name = String(raw ?? '').trim();
    if (!NAME_RE.test(name)) throw new Error('玩家名只能由 1~16 位字母、数字、下划线组成（区分大小写）');
    return name;
  }

  async function list() {
    const ci = await info();
    if (!ci.exists) return { exists: false, running: false, ops: [], players: null };
    const opsRaw = await readOps();
    const players = ci.running ? await onlinePlayers().catch(() => null) : null;
    const onlineSet = new Set(players?.names || []);
    const ops = opsRaw
      .map((o) => ({
        name: o.name || '',
        uuid: o.uuid || '',
        level: o.level ?? 4,
        bypassesPlayerLimit: !!o.bypassesPlayerLimit,
        online: onlineSet.has(o.name)
      }))
      .filter((o) => o.name)
      .sort((a, b) => a.name.localeCompare(b.name));
    return { exists: true, running: ci.running, ops, players };
  }

  async function op(raw) {
    const name = cleanName(raw);
    const ci = await info();
    if (!ci.exists) throw new Error(`找不到容器 ${container}`);
    if (!ci.running) throw new Error('服务器没有运行，请先启动服务器再赋予管理员权限');
    const r = await run('docker', ['exec', container, 'rcon-cli', 'op', name], { timeout: 15000 });
    if (!r.ok) throw new Error(`执行 op 失败: ${(r.stderr || r.error || '').trim().slice(0, 200)}`);
    const output = (r.stdout || '').trim();
    const ops = await readOps();
    const entry = ops.find((o) => o.name === name);
    if (!entry) {
      throw new Error(`op 命令已执行，但 ops.json 里没有出现 ${name}（返回：${output || '无输出'}，请检查玩家名是否正确）`);
    }
    log(`🛡 已赋予 ${name} 管理员权限（等级 ${entry.level ?? 4}）`);
    return {
      name,
      level: entry.level ?? 4,
      op: true,
      output,
      ops: (await list()).ops,
      message: `已赋予 ${name} 管理员权限（等级 ${entry.level ?? 4}）`
    };
  }

  async function deop(raw) {
    const name = cleanName(raw);
    const ci = await info();
    if (!ci.exists) throw new Error(`找不到容器 ${container}`);
    if (!ci.running) throw new Error('服务器没有运行，请先启动服务器再取消管理员权限');
    const opsBefore = await readOps();
    if (!opsBefore.some((o) => o.name === name)) {
      return { name, op: false, output: '', ops: (await list()).ops, message: `${name} 本来就不是管理员` };
    }
    const r = await run('docker', ['exec', container, 'rcon-cli', 'deop', name], { timeout: 15000 });
    if (!r.ok) throw new Error(`执行 deop 失败: ${(r.stderr || r.error || '').trim().slice(0, 200)}`);
    const output = (r.stdout || '').trim();
    const ops = await readOps();
    if (ops.some((o) => o.name === name)) {
      throw new Error(`deop 命令已执行，但 ops.json 里仍然有 ${name}（返回：${output || '无输出'}）`);
    }
    log(`🛡 已取消 ${name} 的管理员权限`);
    return {
      name,
      op: false,
      output,
      ops: (await list()).ops,
      message: `已取消 ${name} 的管理员权限`
    };
  }

  return { list, detail, op, deop, cleanName };
}
