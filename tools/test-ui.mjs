/**
 * Web 控制台协议自测：不打开浏览器也能验证整条链路。
 * 用法: node tools/test-ui.mjs
 */
import WebSocket from 'ws';

const BASE = process.env.UI_BASE || 'http://127.0.0.1:3082';
const WS_URL = BASE.replace(/^http/, 'ws') + '/ws';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ws = new WebSocket(WS_URL);
let hello = null;
const got = { logs: 0, chats: [], stateFrames: 0, toasts: [] };

const ok = (c, m) => console.log(`${c ? '✅' : '❌'} ${m}`);

ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.type === 'hello') hello = m;
  else if (m.type === 'log') got.logs++;
  else if (m.type === 'chat') got.chats.push(`<${m.username}> ${m.message}${m.self ? ' [self]' : ''}`);
  else if (m.type === 'state') { got.stateFrames++; got.lastState = m.state; }
  else if (m.type === 'toast') { got.toasts.push(m); console.log(`   ℹ️  toast[${m.level}] ${m.text}`); }
  else if (m.type === 'config') hello.config = m.config;
});

ws.on('error', (e) => { console.log('❌ WS 错误:', e.message); process.exit(1); });

ws.on('open', async () => {
  await sleep(1200);

  ok(!!hello, 'WS 握手收到 hello');
  ok(hello?.skills?.length > 20, `技能清单下发 ${hello?.skills?.length} 个`);
  ok(!!hello?.config?.llm, '配置下发');
  // 关键安全检查：下发的配置里不能含任何 API Key 明文
  const rawCfg = JSON.stringify(hello?.config || {});
  ok(!/sk-[A-Za-z0-9]{10,}/.test(rawCfg), '下发的配置中没有 API Key 明文');
  ok(hello?.state?.bot?.online === true, `状态: ${hello?.state?.bot?.username} 在线，生命 ${hello?.state?.bot?.health}`);
  console.log('   背包:', (hello?.state?.bot?.inventory || []).map(i => `${i.name}x${i.count}`).join(', ') || '空');

  await sleep(2500);
  ok(got.stateFrames >= 2, `状态推送正常（收到 ${got.stateFrames} 帧）`);
  const s = got.lastState?.bot;
  ok(!!s?.position, `状态帧含坐标: ${JSON.stringify(s?.position)} 维度 ${s?.dimension}`);

  console.log('\n--- 测试手动技能: status ---');
  ws.send(JSON.stringify({ type: 'skill', name: 'status', args: {} }));
  await sleep(2500);

  console.log('\n--- 测试手动技能: scan_blocks ---');
  ws.send(JSON.stringify({ type: 'skill', name: 'scan_blocks', args: { block: 'spruce_log', radius: 32, limit: 3 } }));
  await sleep(3000);

  console.log('\n--- 测试下指令（走 LLM）: 报告状态 ---');
  ws.send(JSON.stringify({ type: 'cmd', text: '用一句话报告你现在的坐标和背包里有什么' }));
  await sleep(18000);

  console.log('\n--- 测试保存设置 ---');
  ws.send(JSON.stringify({ type: 'setConfig', config: { behavior: { autoDefend: true }, agent: { maxSteps: 30 } } }));
  await sleep(1500);

  console.log('\n--- 测试中断 ---');
  ws.send(JSON.stringify({ type: 'interrupt' }));
  await sleep(1200);

  console.log('\n================ 汇总 ================');
  ok(got.logs > 5, `收到日志推送 ${got.logs} 条`);
  ok(got.chats.length > 0, `收到聊天 ${got.chats.length} 条`);
  got.chats.slice(-6).forEach(c => console.log('   ' + c));
  const errs = got.toasts.filter(t => t.level === 'error');
  ok(errs.length === 0, `错误 toast: ${errs.length} 个`);

  ws.close();
  process.exit(0);
});

setTimeout(() => { console.log('TIMEOUT'); process.exit(1); }, 60000);
