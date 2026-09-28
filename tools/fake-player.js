/**
 * 测试用"假玩家"：以真实玩家身份进服，按顺序在聊天栏说话。
 * 用来在没有 MC 客户端的情况下验证 AI 角色。
 *
 * 用法:
 *   node tools/fake-player.js <名字> <存活秒数> "<消息1>" "<消息2>" ...
 * 例:
 *   node tools/fake-player.js Tester 60 "你好" "帮我挖3个木头"
 */
import mineflayer from 'mineflayer';

const args = process.argv.slice(2);
const name = args[0] || 'Tester';
const lifetimeSec = Number(args[1]) || 45;
const messages = args.slice(2);

const HOST = process.env.MC_HOST || '127.0.0.1';
const PORT = Number(process.env.MC_PORT) || 25565;
const VERSION = process.env.MC_VERSION || '1.21.8';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const log = (...a) => console.log(`[${ts()}]`, ...a);

const bot = mineflayer.createBot({
  host: HOST,
  port: PORT,
  username: name,
  version: VERSION,
  auth: 'offline'
});

let spawned = false;

bot.once('spawn', async () => {
  spawned = true;
  log(`✅ 假玩家 ${name} 已进服`);
  for (const m of messages) {
    await sleep(2500);
    try {
      bot.chat(m);
      log(`➡️  我说: ${m}`);
    } catch (e) {
      log(`发送失败: ${e.message}`);
    }
  }
});

bot.on('chat', (username, message) => {
  if (username === bot.username) return;
  log(`⬅️  <${username}> ${message}`);
});

bot.on('error', (e) => log(`错误: ${e.message}`));
bot.on('kicked', (r) => log(`被踢: ${JSON.stringify(r)}`));

setTimeout(() => {
  log('假玩家退出');
  try {
    bot.quit();
  } catch {
    /* ignore */
  }
  process.exit(0);
}, (lifetimeSec + (spawned ? 0 : 15)) * 1000);
