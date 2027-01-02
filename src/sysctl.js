/**
 * 系统控制：通过 docker CLI 管理 Minecraft 服务器容器。
 * 只做三件事：查状态、启动/停止/重启容器。
 */
import { execFile } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 跑一条命令，永不 reject，统一返回结果对象 */
export function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err?.code ?? 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        error: err ? String(err.message) : null
      });
    });
  });
}

export function createSysctl({ container, mcPort, host = '127.0.0.1', log }) {
  /** 读容器状态 */
  async function status() {
    const r = await run('docker', ['inspect', '--format', '{{json .State}}', container]);
    if (!r.ok) {
      const missing = /No such (object|container)/i.test(r.stderr);
      return {
        exists: !missing,
        running: false,
        status: missing ? 'missing' : 'unknown',
        health: null,
        startedAt: null,
        exitCode: null,
        uptimeMs: 0,
        error: missing ? null : r.stderr.trim().slice(0, 200)
      };
    }
    let st;
    try {
      st = JSON.parse(r.stdout.trim());
    } catch {
      return { exists: true, running: false, status: 'unknown', health: null, error: 'docker inspect 输出无法解析' };
    }
    let uptimeMs = 0;
    if (st.Running && st.StartedAt) {
      const t = Date.parse(st.StartedAt);
      if (!Number.isNaN(t)) uptimeMs = Date.now() - t;
    }
    return {
      exists: true,
      running: !!st.Running,
      status: st.Status || (st.Running ? 'running' : 'exited'),
      health: st.Health?.Status || null,
      startedAt: st.StartedAt || null,
      exitCode: st.ExitCode ?? null,
      uptimeMs,
      error: null
    };
  }

  /** 依次尝试若干主机地址，找到一个能连上 MC 端口的 */
  async function portOpen() {
    const net = await import('node:net');
    const hosts = [...new Set([host, '127.0.0.1', 'localhost', '172.17.0.1'])];
    for (const h of hosts) {
      const ok = await new Promise((resolve) => {
        const sock = net.connect({ host: h, port: mcPort });
        const done = (v) => {
          sock.destroy();
          resolve(v);
        };
        sock.setTimeout(1500);
        sock.once('connect', () => done(true));
        sock.once('error', () => done(false));
        sock.once('timeout', () => done(false));
      });
      if (ok) return true;
    }
    return false;
  }

  async function players() {
    const r = await run('docker', ['exec', container, 'rcon-cli', 'list'], {timeout:10000});
    if (!r.ok) return null;
    const m = r.stdout.match(/There are (\d+) of a max of (\d+) players online:\s*(.*)/);
    if (!m) return null;
    return {
      online: Number(m[1]),
      max: Number(m[2]),
      names: m[3].split(',').map((s) => s.trim()).filter(Boolean)
    };
  }

  async function startServer() {
    const st = await status();
    if (!st.exists) throw new Error(`找不到容器 ${container}`);
    if (st.running) return '服务器已经在运行';
    log(`🐳 启动容器 ${container}…`);
    const r = await run('docker', ['start', container]);
    if (!r.ok) throw new Error(`docker start 失败: ${r.stderr.trim() || r.error}`);
    return '服务器启动命令已下发，正在等待就绪…';
  }

  /**
   * 关闭服务器。
   *
   * 这里有个坑：容器带了 `--restart unless-stopped`，所以用 RCON `/stop`
   * 让 java 退出之后，docker 会立刻把容器又拉起来（实测 3 秒内就重启完，
   * 轮询根本抓不到 "running=false"），看起来就像 /stop 没生效。
   *
   * 正确做法是用 `docker stop`：
   *   - 它给容器 PID 1 发 SIGTERM，itzg 的入口脚本收到后会优雅地执行
   *     /stop 并存档再退出；
   *   - 同时 docker 会把容器标记成"手动停止"，restart 策略不会再来复活它。
   */
  async function stopServer({ timeoutMs = 150000 } = {}) {
    const st = await status();
    if (!st.exists) throw new Error(`找不到容器 ${container}`);
    if (st.status === 'unknown') throw Error('无法确认容器状态');
    if (!st.running) return '服务器本来就没在运行';

    log(`🐳 正在优雅关闭服务器 ${container}（先存盘，再 SIGTERM）…`);

    // 先主动存一次盘，多一层保险
    const save = await run('docker', ['exec', container, 'rcon-cli', 'save-all']);
    if (!save.ok) log(`   （跳过 save-all: ${save.stderr.trim().slice(0, 120)}）`);

    const r = await run(
      'docker',
      ['stop', '-t', String(Math.ceil(timeoutMs / 1000)), container],
      { timeout: timeoutMs + 60000 }
    );
    if (!r.ok) throw new Error(`docker stop 失败: ${r.stderr.trim() || r.error}`);

    const after = await status();
    if (!after.exists || after.status === 'unknown') throw Error('无法确认停服结果');
    if (after.running) throw new Error('docker stop 已返回，但容器仍在运行');

    log('🐳 服务器已关闭');
    return `服务器已关闭，存档已保存（退出码 ${after.exitCode}）`;
  }

  /**
   * 等服务器真正可玩。
   * 注意：不能用"宿主机端口能连上"当判据——25565 是 docker-proxy 占的，
   * 容器一起来它就 accept 连接了，哪怕里面的 MC 还在加载世界。
   * 必须等 RCON 能应答，那才说明服务器真的起来了。
   */
  async function waitReady({ timeoutMs = 240000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const s = await status();
      if (s.running) {
        const p = await players();
        if (p) return true;
      }
      await sleep(2500);
    }
    return false;
  }

  async function restartServer(opts = {}) {
    await stopServer(opts);
    await startServer();
    const ready = await waitReady();
    return ready ? '服务器已重启并就绪' : '服务器已重启，但等待就绪超时，可能还在加载世界';
  }

  return { status, portOpen, players, startServer, stopServer, restartServer, waitReady, container };
}
