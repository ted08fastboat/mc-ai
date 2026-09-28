/**
 * Web 控制台：一个 HTTP + WebSocket 服务，内嵌在 bot 进程里。
 * 前端是无构建的单页（public/index.html），浏览器直连。
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

export function createWebUI({ cfg, log, getState, actions }) {
  const webCfg = cfg.web || {};
  const host = webCfg.host || '0.0.0.0';
  const port = Number(webCfg.port) || 3082;
  const token = webCfg.token || '';

  const clients = new Set();
  let stateTimer = null;

  /* ------------------------------ HTTP ------------------------------ */

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (token && url.searchParams.get('token') !== token) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('需要 token：请在网址后面加上 ?token=你的口令');
      return;
    }

    let rel = url.pathname === '/' ? '/index.html' : url.pathname;

    // 飞牛应用包下载：让用户能在浏览器里直接拿到 fpk，再去应用中心「从电脑上传」
    // 用白名单映射，避免任意路径读取
    const FPK_ROUTES = {
      '/mc-ai.fpk': ['fnos-app', 'mc-ai.fpk'],
      '/gpt-sovits.fpk': ['fnos-app-sovits', 'gpt-sovits.fpk'],
      '/jizhangben.fpk': ['fnos-app-jizhangben', 'jizhangben.fpk']
    };
    if (FPK_ROUTES[url.pathname]) {
      const fpkPath = path.resolve(PUBLIC_DIR, '..', ...FPK_ROUTES[url.pathname]);
      fs.readFile(fpkPath, (err, data) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`还没打包。先在服务器上执行： cd ${FPK_ROUTES[url.pathname][0]} && ./build.sh`);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="${path.basename(fpkPath)}"`,
          'Content-Length': data.length
        });
        res.end(data);
      });
      return;
    }

    const filePath = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));

    if (!filePath.startsWith(PUBLIC_DIR)) {
      res.writeHead(403).end('forbidden');
      return;
    }

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
        'Cache-Control': 'no-cache'
      });
      res.end(data);
    });
  });

  /* ------------------------------ WebSocket ------------------------------ */

  const wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://localhost');
    if (token && url.searchParams.get('token') !== token) {
      ws.close(4001, 'unauthorized');
      return;
    }
    clients.add(ws);
    log(`🖥  Web 控制台已连接（当前 ${clients.size} 个窗口）`);

    send(ws, {
      type: 'hello',
      skills: actions.skillList(),
      config: actions.getSafeConfig(),
      state: getState()
    });

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send(ws, { type: 'toast', level: 'error', text: '消息不是合法 JSON' });
      }
      try {
        await handle(ws, msg);
      } catch (err) {
        send(ws, { type: 'toast', level: 'error', text: err.message });
      }
    });

    ws.on('close', () => {
      clients.delete(ws);
      log(`🖥  Web 控制台断开（剩余 ${clients.size} 个窗口）`);
    });
    ws.on('error', () => clients.delete(ws));
  });

  async function handle(ws, msg) {
    switch (msg.type) {
      case 'cmd': {
        const text = String(msg.text || '').trim();
        if (!text) return;
        actions.submit(text);
        break;
      }
      case 'say': {
        actions.say(String(msg.text || ''));
        break;
      }
      case 'interrupt': {
        actions.interrupt();
        broadcast({ type: 'toast', level: 'info', text: '已中断当前任务' });
        break;
      }
      case 'clearQueue': {
        actions.clearQueue();
        broadcast({ type: 'toast', level: 'info', text: '已清空任务队列' });
        break;
      }
      case 'skill': {
        const result = await actions.runSkill(msg.name, msg.args || {});
        send(ws, { type: 'toast', level: 'ok', text: `[${msg.name}] ${result}` });
        break;
      }
      case 'reconnect': {
        actions.reconnect();
        broadcast({ type: 'toast', level: 'info', text: '正在重连服务器…' });
        break;
      }
      case 'getConfig': {
        send(ws, { type: 'config', config: actions.getSafeConfig() });
        break;
      }
      // 进程 / 容器管理：botStart botStop botRestart serverStart serverStop serverRestart
      case 'botStart':
      case 'botStop':
      case 'botRestart':
      case 'serverStart':
      case 'serverStop':
      case 'serverRestart': {
        const fn = actions[msg.type];
        if (typeof fn !== 'function') throw new Error(`不支持的操作: ${msg.type}`);
        const text = await fn();
        if (text) broadcast({ type: 'toast', level: 'info', text });
        break;
      }
      case 'setConfig': {
        const res = actions.setConfig(msg.config || {});
        broadcast({ type: 'config', config: actions.getSafeConfig() });
        broadcast({
          type: 'toast',
          level: res.needReconnect?.length ? 'warn' : 'ok',
          text: res.needReconnect?.length
            ? `已保存。以下改动需要重启 bot 才生效：${res.needReconnect.join('、')}`
            : '设置已保存并立即生效'
        });
        break;
      }
      case 'ping':
        send(ws, { type: 'pong' });
        break;
      default:
        send(ws, { type: 'toast', level: 'error', text: `未知消息类型 ${msg.type}` });
    }
  }

  function send(ws, obj) {
    if (ws.readyState === 1) ws.send(JSON.stringify(obj));
  }

  function broadcast(obj) {
    const data = JSON.stringify(obj);
    for (const ws of clients) {
      if (ws.readyState === 1) ws.send(data);
    }
  }

  /* ------------------------------ 启动 ------------------------------ */

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      log(`⚠️  Web 控制台端口 ${port} 已被占用，UI 未启动（bot 本身不受影响）`);
    } else {
      log(`⚠️  Web 控制台启动失败: ${err.message}`);
    }
    clearInterval(stateTimer);
    stateTimer = null;
  });

  server.listen(port, host, () => {
    const shown = host === '0.0.0.0' ? '本机IP' : host;
    log(`🖥  Web 控制台: http://${shown}:${port}${token ? '/?token=***' : ''}`);
    stateTimer = setInterval(() => {
      if (clients.size) broadcast({ type: 'state', state: getState() });
    }, 1000);
  });

  return {
    broadcast,
    close() {
      clearInterval(stateTimer);
      for (const ws of clients) ws.close();
      wss.close();
      server.close();
    }
  };
}
