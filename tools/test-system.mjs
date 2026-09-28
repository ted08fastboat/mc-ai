/**
 * 系统控制自测：bot 的重启/停止/启动 + 服务器的停止/启动。
 * 会真的关掉再启动 Minecraft 服务器，请在没人的时候跑。
 *
 * 用法: node tools/test-system.mjs
 */
import WebSocket from 'ws';

const BASE = process.env.UI_BASE || 'http://127.0.0.1:3082';
const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (c, m) => { console.log(`${c ? '✅' : '❌'} ${m}`); if (!c) failures++; };
let failures = 0;

let st = null;
let connected = true;
ws.on('close', () => { connected = false; });
ws.on('error', (e) => { console.log('❌ WS 错误:', e.message); process.exit(1); });
ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.type === 'hello') st = m.state;
  else if (m.type === 'state') st = m.state;
  else if (m.type === 'toast') console.log(`   ℹ️  [${m.level}] ${m.text}`);
});

const send = (type) => ws.send(JSON.stringify({ type }));

/** 轮询等待条件成立 */
async function waitFor(label, pred, timeoutMs) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred(st)) { console.log(`   ⏱  ${label} 用时 ${Math.round((Date.now() - t0) / 1000)}s`); return true; }
    await sleep(1000);
  }
  console.log(`   ⏱  ${label} 超时（${timeoutMs / 1000}s）`);
  return false;
}

ws.on('open', async () => {
  await sleep(1500);

  console.log('\n===== 0) 初始状态 =====');
  ok(!!st?.botProcess, `状态里带 botProcess: ${JSON.stringify(st?.botProcess)}`);
  ok(!!st?.server, `状态里带 server: status=${st?.server?.status} running=${st?.server?.running}`);
  ok(st?.server?.players != null || st?.server?.running === false,
     `服务器玩家数: ${JSON.stringify(st?.server?.players)}`);
  const pid0 = st.botProcess.pid;
  ok(typeof pid0 === 'number', `bot PID = ${pid0}`);

  console.log('\n===== 1) 重启 bot =====');
  send('botRestart');
  await sleep(2000);
  const stopped = await waitFor('等旧进程退出', (s) => s.botProcess.status !== 'running' || s.botProcess.pid !== pid0, 20000);
  const back = await waitFor('等新进程接管', (s) => s.botProcess.status === 'running' && s.botProcess.pid !== pid0, 40000);
  ok(back, `bot 已重启，PID ${pid0} → ${st.botProcess.pid}`);
  ok(st.botProcess.pid !== pid0, 'PID 确实变了');
  ok(connected, '⭐ 重启 bot 期间网页连接没断（面板独立进程生效）');
  await waitFor('等 bot 进游戏', (s) => s.bot?.online === true, 40000);
  ok(st.bot?.online === true, `bot 重新进游戏: ${st.bot?.username} @ ${JSON.stringify(st.bot?.position)}`);

  console.log('\n===== 2) 停止 bot =====');
  send('botStop');
  const off = await waitFor('等 bot 停止', (s) => s.botProcess.status === 'stopped', 25000);
  ok(off, `bot 进程状态 = ${st.botProcess.status}`);
  ok(st.bot?.online === false, 'bot 已不在游戏中');
  ok(connected, '⭐ 停止 bot 后网页依然连着');

  console.log('\n===== 3) 重新启动 bot =====');
  send('botStart');
  const on = await waitFor('等 bot 起来', (s) => s.botProcess.status === 'running' && s.bot?.online === true, 60000);
  ok(on, `bot 已恢复: PID ${st.botProcess.pid}, 在线=${st.bot?.online}`);

  console.log('\n===== 4) 关闭 Minecraft 服务器 =====');
  send('serverStop');
  const botOff = await waitFor('等 bot 因关服下线', (s) => s.bot?.online === false, 40000);
  ok(botOff, '⭐ bot 状态已变离线（没有残留的假在线状态）');
  ok(st.botProcess.status === 'running', 'bot 进程本身没被杀掉，只是断线待命');
  const srvDown = await waitFor('等服务器关闭', (s) => s.server.running === false, 90000);
  ok(srvDown, `服务器状态 = ${st.server.status}（exitCode=${st.server.exitCode}）`);
  ok(connected, '⭐ 关服期间网页依然连着');

  console.log('\n===== 5) 启动 Minecraft 服务器 =====');
  send('serverStart');
  const srvUp = await waitFor('等服务器就绪(RCON 应答)', (s) => s.server.running === true && s.server.players != null, 240000);
  ok(srvUp, `服务器状态 = ${st.server.status} health=${st.server.health} 玩家数=${st.server.players?.online}`);
  const botBack = await waitFor('等 bot 自动重连', (s) => s.bot?.online === true, 90000);
  ok(botBack, `bot 已自动重新进游戏: ${st.bot?.username} @ ${JSON.stringify(st.bot?.position)}`);

  console.log('\n===== 汇总 =====');
  ok(connected, '整个流程中网页连接始终未断');
  console.log(failures === 0 ? '\n🎉 全部通过' : `\n⚠️  ${failures} 项未通过`);
  ws.close();
  process.exit(failures === 0 ? 0 : 1);
});

setTimeout(() => { console.log('TIMEOUT'); process.exit(1); }, 600000);
