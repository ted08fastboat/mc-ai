/**
 * AI 决策核心：ReAct 循环（观察 → 思考 → 行动 → 再观察）。
 */
import { SKILLS, skillCatalog, sleep, stopMovement } from './skills.js';
import { describeState } from './state.js';
import { extractJson } from './llm.js';

const INTERRUPT_WORDS = ['停止', '停下', '停', '别动', '取消', '回来', 'stop', 'cancel', 'halt'];

function buildSystemPrompt(cfg) {
  return `你是一个在 Minecraft 服务器里真实活动的 AI 玩家，游戏名是 "${cfg.bot.username}"。
你不是聊天助手，你是一个在方块世界里生存和干活的角色。玩家会在游戏聊天栏里用自然语言给你下指令。

【核心工作方式】
一次只做一个动作。做完后系统会返回 Observation（结果或报错），你根据结果决定下一步。
如果某个动作失败了，读 Observation 里的原因，换个办法再试（比如换个位置、换工具、先合成工具）。
不要连续重复同一个失败动作超过 2 次；如果确实做不到，就 finish 并说明原因。

【输出格式 —— 必须严格遵守】
只输出一个 JSON 对象。不要 markdown 代码块，不要解释文字，不要输出多个 JSON。
正常动作：
{"thought": "为什么这么做", "say": "可选：想在游戏里说的话（简短、口语化，中文，20字内）", "skill": "动作名", "args": {"参数名": "值"}}

结束任务（做完或确认做不到时）：
{"thought": "结束原因", "say": "可选：向玩家汇报的一句话", "skill": "finish", "summary": "这次做了什么的简要总结"}

【可用动作一览】
${skillCatalog()}

【关键规则】
1. 名称一律使用 Minecraft 英文 ID：方块用 oak_log / stone / iron_ore / crafting_table / furnace；物品用 oak_planks / stick / wooden_pickaxe / stone_pickaxe / bread / cooked_beef。不要用中文名或中文拼音。
2. 挖方块用 mine_block，参数 block 和 count。它会自动寻路、换工具、拾取掉落物。
3. 要挖石头/矿石前，先确认自己有镐子。没有就 craft 一个 wooden_pickaxe（需要 3 个 oak_planks + 2 个 stick）。没有木板就先 mine_block oak_log。
4. 合成需要工作台时，craft 会自动找附近的工作台；如果提示没有工作台，先用 place_block 放一个 crafting_table。
5. 生命值低或饥饿值低时，优先 eat；有敌对生物且打不过就 flee。
6. 战斗用 attack，参数 target 是生物英文名（zombie / skeleton / cow / pig / sheep）。
7. 玩家让你去某个地方或跟着他时，用 goto / goto_player / follow_player。
8. 想跟玩家说话就用 chat 动作，或者用 say 字段。
9. 不确定周围有什么时，用 scan_blocks 或 status 先观察，不要瞎猜坐标。
10. 不要编造坐标。要挖东西直接用 mine_block，它自己会找；要报坐标必须先 scan_blocks。

【语气】
在游戏里说话时像一个真实的、有点活泼的玩家伙伴，简短、口语化。不要像机器人一样报流水账。`;
}

export class Brain {
  constructor({ bot, llm, cfg, events, log }) {
    this.bot = bot;
    this.llm = llm;
    this.cfg = cfg;
    this.events = events;
    this.log = log;

    this.queue = [];
    this.busy = false;
    this.cancelled = false;
    this.currentTask = null;
    this.systemPrompt = buildSystemPrompt(cfg);
    this.lastSayAt = 0;
  }

  /** 玩家发来一条指令 */
  submit(speaker, text) {
    const t = String(text).trim();
    if (!t) return;

    // 中断词
    if (INTERRUPT_WORDS.includes(t.toLowerCase()) || INTERRUPT_WORDS.includes(t)) {
      if (this.busy || this.queue.length) {
        this.interrupt();
        this.bot.chat('好，停了。');
      }
      return;
    }

    this.queue.push({ speaker, text: t });
    this.log(`📥 收到来自 ${speaker} 的指令: ${t}`);
    if (!this.busy) this.runLoop();
  }

  interrupt() {
    this.cancelled = true;
    this.queue = [];
    stopMovement(this.bot);
    this.log('⏹ 任务被中断');
  }

  say(text) {
    const msg = String(text || '').trim().slice(0, 200);
    if (!msg) return;
    const now = Date.now();
    if (now - this.lastSayAt < 1500) return; // 防刷屏
    this.lastSayAt = now;
    try {
      this.bot.chat(msg);
    } catch {
      /* ignore */
    }
  }

  async runLoop() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length) {
        const task = this.queue.shift();
        this.cancelled = false;
        try {
          await this.runTask(task);
        } catch (err) {
          this.log(`❌ 任务异常: ${err.message}`);
          this.say(`出了点问题：${err.message}`);
        }
      }
    } finally {
      this.busy = false;
      this.currentTask = null;
      stopMovement(this.bot);
    }
  }

  async runTask({ speaker, text }) {
    const { maxSteps, maxHistoryMessages, stepDelayMs } = this.cfg.agent;
    this.log(`🤖 开始任务: "${text}"（来自 ${speaker}）`);
    this.events.push(`玩家 ${speaker} 对我说：${text}`);

    let history = [];
    let lastAction = '';
    const startedAt = Date.now();

    for (let step = 1; step <= maxSteps; step++) {
      if (this.cancelled) {
        this.log('⏹ 任务已取消');
        return;
      }
      if (!this.bot.entity) {
        this.log('⚠️ bot 不在游戏中，任务中止');
        return;
      }

      this.currentTask = { command: text, step, maxSteps, lastAction };

      const stateText = describeState(this.bot, this.cfg, this.currentTask);
      const userMsg = [
        '【当前游戏状态】',
        stateText,
        '',
        '【最近事件】',
        this.events.text(),
        '',
        `【玩家 ${speaker} 的指令】${text}`,
        `【进度】第 ${step}/${maxSteps} 步`,
        lastAction ? `【上一步动作】${lastAction}` : '',
        '',
        '现在输出下一步的单个 JSON 动作：'
      ]
        .filter((x) => x !== '')
        .join('\n');

      const messages = [
        { role: 'system', content: this.systemPrompt },
        ...history,
        { role: 'user', content: userMsg }
      ];

      let raw;
      try {
        raw = await this.llm.chat(messages);
      } catch (err) {
        this.log(`❌ LLM 调用失败: ${err.message}`);
        this.say('我脑子卡住了，稍后再试。');
        return;
      }

      let action;
      try {
        action = extractJson(raw);
      } catch (err) {
        this.log(`⚠️ 输出不是合法 JSON: ${err.message} | 原文: ${raw.slice(0, 200)}`);
        history.push({ role: 'assistant', content: raw.slice(0, 2000) });
        history.push({
          role: 'user',
          content: `Observation: 你的输出不是合法 JSON（${err.message}）。请只输出一个 JSON 对象，不要任何其它文字。`
        });
        continue;
      }

      const skillName = action.skill || action.action;
      this.log(`  ↳ 第${step}步 [${skillName}] ${action.thought || ''}`);

      // chat 技能本身就会说话，避免重复刷屏
      if (action.say && skillName !== 'chat') this.say(action.say);

      // 结束
      if (skillName === 'finish' || skillName === 'done') {
        const summary = action.summary || action.thought || '完成了';
        this.log(`✅ 任务结束（用时 ${Math.round((Date.now() - startedAt) / 1000)}s）: ${summary}`);
        return;
      }

      // 执行
      const observation = await this.execute(skillName, action.args || {});
      lastAction = `${skillName} → ${observation}`;
      this.log(`  ↳ 结果: ${String(observation).slice(0, 220)}`);

      history.push({ role: 'assistant', content: JSON.stringify({ thought: action.thought, skill: skillName, args: action.args || {} }) });
      history.push({ role: 'user', content: `Observation: ${observation}` });

      // 控制上下文长度，保留最近的若干轮
      while (history.length > (maxHistoryMessages || 24)) history.splice(0, 2);

      if (stepDelayMs) await sleep(stepDelayMs);
    }

    this.log('⏰ 达到最大步数，任务结束');
    this.say('步数用完了，我先停一下。');
  }

  async execute(skillName, args) {
    const skill = SKILLS[skillName];
    if (!skill) {
      return `错误：没有 "${skillName}" 这个动作。可用动作：${Object.keys(SKILLS).join(', ')}`;
    }

    const ctx = { bot: this.bot, cfg: this.cfg, events: this.events, log: this.log };
    const timeoutMs = skill.timeoutMs || 30000;

    try {
      const result = await Promise.race([
        Promise.resolve(skill.run(ctx, args)),
        new Promise((_, rej) =>
          setTimeout(() => {
            stopMovement(this.bot);
            rej(new Error(`动作超时（${Math.round(timeoutMs / 1000)}秒）`));
          }, timeoutMs)
        )
      ]);
      return typeof result === 'string' ? result : JSON.stringify(result);
    } catch (err) {
      return `动作 ${skillName} 失败：${err.message}`;
    }
  }
}

export { buildSystemPrompt };
