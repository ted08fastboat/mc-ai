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

    // 模组 / 插件管理的 JSON API（上传走原始 body，避免手写 multipart）
    if (url.pathname === '/api/addons' || url.pathname.startsWith('/api/addons/')) {
      handleAddons(req, res, url);
      return;
    }
    if (url.pathname === '/api/worlds' || url.pathname.startsWith('/api/worlds/')) {
      handleWorlds(req, res, url);
      return;
    }
    if (url.pathname === '/api/update' || url.pathname.startsWith('/api/update/')) {
      handleUpdate(req, res, url);
      return;
    }
    if (url.pathname === '/api/models') {
      handleModels(req, res, url);
      return;
    }
    if (url.pathname === '/api/players' || url.pathname.startsWith('/api/players/')) {
      handlePlayers(req, res, url);
      return;
    }
    if (url.pathname === '/api/server/view') {
      handleServerView(req, res, url);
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

  /* ------------------------------ 模组 / 插件 API ------------------------------ */

  function json(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Content-Length': Buffer.byteLength(body)
    });
    res.end(body);
  }

  function readJson(req, limit = 64 * 1024) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(new Error('请求体过大'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('请求体不是合法 JSON'));
        }
      });
      req.on('error', reject);
    });
  }

  /**
   * /api/addons/*
   *   GET  /api/addons            状态 + 已安装列表
   *   POST /api/addons/upload?name=x.jar   （body = 文件原始字节）
   *   POST /api/addons/toggle     { file, enabled }
   *   POST /api/addons/delete     { file }
   *   POST /api/addons/search     { query }
   *   POST /api/addons/install    { id, version? }
   *   POST /api/addons/switch     { type }
   */
  async function handleAddons(req, res, url) {
    const addons = actions.addons;
    if (!addons) return json(res, 501, { ok: false, error: '模组功能未启用' });

    const route = url.pathname.replace(/^\/api\/addons\/?/, '');
    try {
      if (req.method === 'GET' && (route === '' || route === 'list')) {
        return json(res, 200, { ok: true, ...(await addons.list()) });
      }
      if (req.method === 'POST' && route === 'upload') {
        const name = url.searchParams.get('name') || '';
        const r = await addons.upload(req, name);
        return json(res, 200, { ok: true, message: `已安装 ${r.name}（${r.sizeText}）到 ${r.dir}`, ...r });
      }

      const body = await readJson(req);
      switch (route) {
        case 'toggle': {
          const r = await addons.toggle(body.file, !!body.enabled);
          return json(res, 200, {
            ok: true,
            message: `${r.enabled ? '已启用' : '已禁用'} ${r.file}（重启服务器后生效）`,
            ...r
          });
        }
        case 'delete': {
          const r = await addons.remove(body.file);
          return json(res, 200, { ok: true, message: `已删除 ${r.file}（重启服务器后生效）`, ...r });
        }
        case 'search':
          return json(res, 200, { ok: true, ...(await addons.search(body.query)) });
        case 'install': {
          const r = await addons.install(body.id, { version: body.version });
          return json(res, 200, { ok: true, message: `已安装 ${r.name} ${r.version || ''}`, ...r });
        }
        case 'switch': {
          const r = await addons.switchType(body.type);
          return json(res, 200, { ok: true, ...r });
        }
        default:
          return json(res, 404, { ok: false, error: `未知接口 ${route}` });
      }
    } catch (err) {
      log(`❌ 模组操作失败: ${err.message}`);
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  /* ------------------------------ 存档 API ------------------------------ */

  /**
   * /api/worlds/*
   *   GET  /api/worlds                      世界列表 + 当前存档 + 备份列表
   *   POST /api/worlds/create     { name }
   *   POST /api/worlds/switch     { name }
   *   POST /api/worlds/rename     { name, newName }
   *   POST /api/worlds/delete     { name }
   *   POST /api/worlds/backup     { name }
   *   POST /api/worlds/restore    { file }
   *   POST /api/worlds/backup-delete { file }
   */
  async function handleWorlds(req, res, url) {
    const worlds = actions.worlds;
    if (!worlds) return json(res, 501, { ok: false, error: '存档功能未启用' });
    const route = url.pathname.replace(/^\/api\/worlds\/?/, '');
    try {
      if (req.method === 'GET' && (route === '' || route === 'list')) {
        return json(res, 200, { ok: true, ...(await worlds.list()) });
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' });
      const body = await readJson(req);
      let r;
      switch (route) {
        case 'create':
          r = await worlds.create(body.name);
          break;
        case 'switch':
          r = await worlds.switch(body.name);
          break;
        case 'rename':
          r = await worlds.rename(body.name, body.newName);
          break;
        case 'delete':
          r = await worlds.delete(body.name);
          break;
        case 'backup':
          r = await worlds.backup(body.name);
          break;
        case 'restore':
          r = await worlds.restore(body.file);
          break;
        case 'backup-delete':
          r = await worlds.deleteBackup(body.file);
          break;
        case 'bot':
          r = await worlds.setBot(body.name, !!body.enabled);
          break;
        default:
          return json(res, 404, { ok: false, error: `未知接口 ${route}` });
      }
      return json(res, 200, { ok: true, ...(r || {}) });
    } catch (err) {
      log(`❌ 存档操作失败: ${err.message}`);
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  /* ------------------------------ 更新 API ------------------------------ */

  /**
   * /api/update/*
   *   GET  /api/update[?force=1]   更新状态（含当前版本、最新版、bot 兼容性、任务进度）
   *   POST /api/update/check       强制刷新版本清单并检查
   *   POST /api/update/run { version, force? }   后台开始更新，立即返回
   */
  async function handleUpdate(req, res, url) {
    const updater = actions.updater;
    if (!updater) return json(res, 501, { ok: false, error: '更新功能未启用' });
    const route = url.pathname.replace(/^\/api\/update\/?/, '');
    try {
      if (req.method === 'GET' && (route === '' || route === 'status')) {
        const force = url.searchParams.get('force') === '1' || url.searchParams.get('check') === '1';
        return json(res, 200, { ok: true, ...(await updater.check({ force })) });
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' });
      if (route === 'check') {
        return json(res, 200, { ok: true, ...(await updater.check({ force: true })) });
      }
      const body = await readJson(req);
      if (route === 'run') {
        const msg = updater.start(body.version, { force: !!body.force, reinstall: !!body.reinstall });
        return json(res, 200, { ok: true, started: true, message: msg });
      }
      return json(res, 404, { ok: false, error: `未知接口 ${route}` });
    } catch (err) {
      log(`❌ 更新操作失败: ${err.message}`);
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  /* ------------------------------ 模型检测 API ------------------------------ */

  /**
   * /api/models
   *   GET  /api/models[?force=1]          用已保存的接口地址 + key 检测可用模型
   *   POST /api/models { baseUrl?, apiKey?, force? }   可用表单里尚未保存的值试探
   */
  async function handleModels(req, res, url) {
    const fn = actions.models;
    if (!fn) return json(res, 501, { ok: false, error: '模型检测功能未启用' });
    try {
      let opts = { force: url.searchParams.get('force') === '1' };
      if (req.method === 'POST') {
        const body = await readJson(req);
        opts = { ...opts, baseUrl: body.baseUrl, apiKey: body.apiKey, force: opts.force || !!body.force };
      } else if (req.method !== 'GET') {
        return json(res, 405, { ok: false, error: '只支持 GET / POST' });
      }
      const r = await fn(opts);
      return json(res, 200, { ok: true, ...r });
    } catch (err) {
      log(`❌ 检测模型失败: ${err.message}`);
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  /* ------------------------------ 玩家权限 API ------------------------------ */

  /**
   * /api/players/*
   *   GET  /api/players            管理员列表 + 在线玩家
   *   POST /api/players/op    { name }   赋予管理员权限
   *   POST /api/players/deop  { name }   取消管理员权限
   */
  async function handlePlayers(req, res, url) {
    const players = actions.players;
    if (!players) return json(res, 501, { ok: false, error: '玩家权限功能未启用' });
    const route = url.pathname.replace(/^\/api\/players\/?/, '');
    try {
      if (req.method === 'GET' && (route === '' || route === 'list')) {
        return json(res, 200, { ok: true, ...(await players.list()) });
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' });
      const body = await readJson(req);
      if (route === 'op') {
        return json(res, 200, { ok: true, ...(await players.op(body.name)) });
      }
      if (route === 'deop') {
        return json(res, 200, { ok: true, ...(await players.deop(body.name)) });
      }
      return json(res, 404, { ok: false, error: `未知接口 ${route}` });
    } catch (err) {
      log(`❌ 玩家权限操作失败: ${err.message}`);
      return json(res, 400, { ok: false, error: err.message });
    }
  }

  /* ------------------------------ 视距设置 API ------------------------------ */

  /** GET /api/server/view 读取；POST /api/server/view { viewDistance, simulationDistance } 保存并重启 */
  async function handleServerView(req, res, url) {
    const view = actions.serverView;
    if (!view) return json(res, 501, { ok: false, error: '视距设置功能未启用' });
    try {
      if (req.method === 'GET') {
        return json(res, 200, { ok: true, ...(await view.get()) });
      }
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: '只支持 GET / POST' });
      const body = await readJson(req);
      if (body.viewDistance === undefined || body.simulationDistance === undefined) {
        return json(res, 400, { ok: false, error: '缺少 viewDistance / simulationDistance' });
      }
      const r = await view.set({ viewDistance: body.viewDistance, simulationDistance: body.simulationDistance });
      return json(res, 200, { ok: true, ...r });
    } catch (err) {
      log(`❌ 视距设置失败: ${err.message}`);
      return json(res, 400, { ok: false, error: err.message });
    }
  }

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
