/**
 * 专门测 API Key 的存取：掩码、写盘、清空回退到凭证文件。
 * 用法: node tools/test-apikey.mjs
 */
import fs from 'node:fs';
import WebSocket from 'ws';

const BASE = process.env.UI_BASE || 'http://127.0.0.1:3082';
const CFG = new URL('../config.json', import.meta.url).pathname;
const BOGUS = 'sk-bogus-test-abcdef123456';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (c, m) => console.log(`${c ? '✅' : '❌'} ${m}`);
const cfgOnDisk = () => JSON.parse(fs.readFileSync(CFG, 'utf8'));

const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws');
let lastConfig = null;

ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.type === 'hello') lastConfig = m.config;
  if (m.type === 'config') lastConfig = m.config;
  if (m.type === 'toast') console.log(`   ℹ️  [${m.level}] ${m.text}`);
});

ws.on('open', async () => {
  await sleep(1000);
  ok(!cfgOnDisk().llm.apiKey, '初始状态: config.json 里没有 apiKey（用的是凭证文件）');
  ok(!lastConfig?.llm?.apiKey, '初始下发的配置里也没有 apiKey');

  console.log('\n--- 1) 写入一个假 Key ---');
  ws.send(JSON.stringify({ type: 'setConfig', config: { llm: { apiKey: BOGUS } } }));
  await sleep(2000);
  ok(cfgOnDisk().llm.apiKey === BOGUS, '假 Key 已写入 config.json');
  ok(lastConfig?.llm?.apiKey === '••••••••', '回传给前端的是掩码，不是明文');
  ok(!JSON.stringify(lastConfig).includes('bogus'), '整个下发配置里搜不到明文');

  console.log('\n--- 2) 清空 Key，回退到凭证文件 ---');
  ws.send(JSON.stringify({ type: 'setConfig', config: { llm: { apiKey: '' } } }));
  await sleep(2500);
  ok(!cfgOnDisk().llm.apiKey, 'config.json 里的 apiKey 已被移除（回退到凭证文件）');
  ok(!lastConfig?.llm?.apiKey, '下发的配置里 apiKey 为空');

  console.log('\n--- 3) 清空后 LLM 必须仍然可用（走凭证文件） ---');
  ws.send(JSON.stringify({ type: 'cmd', text: '只回复两个字：正常' }));
  await sleep(16000);

  ws.close();
  process.exit(0);
});

ws.on('error', (e) => { console.log('❌ WS 错误:', e.message); process.exit(1); });
setTimeout(() => { console.log('TIMEOUT'); process.exit(1); }, 60000);
