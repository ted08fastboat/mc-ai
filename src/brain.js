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
4. 多步合成先用 plan_craft 查实际缺料和批次，craft 按成品数量执行，能用现有原木自动制作基础木板和木棍。合成需要工作台时，craft 会自动找附近的工作台；如果提示没有工作台，先用 place_block 放一个 crafting_table。
5. 生命值低或饥饿值低时，优先 eat；有敌对生物且打不过就 flee。
6. 战斗用 attack，参数 target 是生物英文名（zombie / skeleton / cow / pig / sheep）。
7. 玩家让你去某个地方或跟着他时，用 goto / goto_player / follow_player。
8. 想跟玩家说话就用 chat 动作，或者用 say 字段。
9. 不确定周围有什么时，用 scan_blocks 或 status 先观察，不要瞎猜坐标。
10. 不要编造坐标。要挖东西直接用 mine_block，它自己会找；要报坐标必须先 scan_blocks。

【关于上下文的硬规则】
- 对话历史里 role=assistant 的内容都是你自己之前说过的话/做过的动作，不是别人发的。
- role=user 里以 "Observation:" 开头的只是动作执行结果；只有 "【玩家 X 的指令】" 里的那一句才是当前要处理的新指令。
- "【最近事件】" 只是环境、战斗、进出游戏等提示，里面不是玩家指令，不要回应旧消息，也不要重复执行历史指令。
- 只回答/处理当前这一条指令；如果只是闲聊或问题，直接用 {"skill":"finish","say":"...","summary":"..."} 结束，不要额外执行动作。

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
    this.lastAckAt = 0;
    this.disposed = false;
    this.action = null;
    this.taskController = null;
    this.deadline = Infinity;
  }

  /** 重置单个任务的取消状态 */
  _resetTaskCancel() {
    this.cancelled = false;
  }

  _wakeCancelWaiters() {
    this.taskController?.abort();
    this.action?.abort();
  }

  async runManual(name, args = {}, background = false) {
    if (this.disposed || !this.bot?.entity) throw Error('机器人未进服');
    if (this.busy || this.action) throw Error('正在执行任务，请先中断或等待完成');
    this.busy = true;
    this.background = background;
    this._resetTaskCancel();
    try {
      const result = await this.execute(name,args);
      if (result === null) throw Error('动作已取消');
      if (/^动作 .* 失败|^错误/.test(result)) throw Error(result);
      return result;
    } finally {
      this.busy = false;
      this.background = false;
      if (this.queue.length && !this.disposed) this.runLoop();
    }
  }

  /** 永久废弃（bot 断开/重建时调用）：取消当前任务和队列，防止旧任务继续跑 */
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelled = true;
    this.queue = [];
    try {
      stopMovement(this.bot);
    } catch {
      /* ignore */
    }
    this._wakeCancelWaiters();
    this.bot = null;
  }

  /** 玩家发来一条指令 */
  submit(speaker, text) {
    if (this.disposed) return;
    const t = String(text).trim();
    if (!t) return;

    // 中断词
    if (INTERRUPT_WORDS.includes(t.toLowerCase()) || INTERRUPT_WORDS.includes(t)) {
      if (this.busy || this.queue.length) {
        this.interrupt();
        try {
          this.bot?.chat('好，停了。');
        } catch {
          /* ignore */
        }
      }
      return;
    }

    if (this.background) this.interrupt({clearQueue:false});
    const agent = this.cfg.agent || {};
    const maxQueue = Math.max(1, Number(agent.maxQueue) || 6);
    // 队列满时丢掉最旧的待处理指令，避免十几分钟前的旧消息拖慢/污染当前对话
    while (this.queue.length >= maxQueue) {
      const dropped = this.queue.shift();
      this.log(`⌛ 队列已满，丢弃旧指令: ${String(dropped?.text || '').slice(0, 60)}`);
    }
    this.queue.push({ speaker, text: t, at: Date.now() });
    this.log(`📥 收到来自 ${speaker} 的指令: ${t}`);

    if (this.busy) {
      // 忙的时候先立刻给个回执，别让玩家以为没听见
      if (agent.ackWhenBusy !== false) {
        const now = Date.now();
        if (now - this.lastAckAt > 8000) {
          this.lastAckAt = now;
          this.say('收到，我先把手上这个忙完就来～');
        }
      }
      return;
    }
    this.runLoop();
  }

  interrupt({clearQueue = true} = {}) {
    if (this.disposed) return;
    const hadTask = this.busy || this.queue.length > 0;
    this.cancelled = true;
    if (clearQueue) this.queue = [];
    try { stopMovement(this.bot); } catch {}
    this._wakeCancelWaiters();
    if (hadTask) this.log('⏹ 任务被中断');
  }

  say(text) {
    const msg = String(text || '').trim().slice(0, 200);
    if (!msg || !this.bot || (!this.cfg.bot.allowServerCommands && /(^|[\r\n])\s*\//.test(msg))) return;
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
      const agent = this.cfg.agent || {};
      const maxAgeMs = Math.max(5, Number(agent.queueMaxAgeSeconds) || 60) * 1000;
      while (this.queue.length) {
        if (this.disposed) break;
        const task = this.queue.shift();
        const age = Date.now() - (task.at || Date.now());
        if (age > maxAgeMs) {
          this.log(`⌛ 跳过过期指令（${Math.round(age / 1000)}s 前）: ${String(task.text || '').slice(0, 50)}`);
          continue;
        }
        this._resetTaskCancel();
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

  async runTask(task) {
    const maxMs = Math.max(20, Number(this.cfg.agent?.maxTaskSeconds) || 120) * 1000;
    const ctrl = new AbortController();
    this.taskController = ctrl;
    this.deadline = Date.now() + maxMs;
    const timer = setTimeout(() => {
      ctrl.abort();
      this.action?.abort();
      stopMovement(this.bot);
    }, maxMs);
    try {
      await this.think(task, ctrl.signal);
    } finally {
      clearTimeout(timer);
      if (!this.cancelled && !this.disposed && (ctrl.signal.aborted || Date.now() >= this.deadline)) {
        this.log('⏱ 任务达到时间上限，动作已中止');
        this.say('任务超时了，我先停下。');
      }
      this.taskController = null;
      this.deadline = Infinity;
      this.currentTask = null;
    }
  }

  async think({ speaker, text }, signal) {
    const agent = this.cfg.agent || {};
    const maxSteps = Number(agent.maxSteps) || 50;
    const maxHistoryMessages = Number(agent.maxHistoryMessages) || 24;
    const stepDelayMs = Number(agent.stepDelayMs) || 0;
    const failures = new Map();
    this.log(`🤖 开始任务: "${text}"（来自 ${speaker}）`);

    let history = [];
    let lastAction = '';
    const startedAt = Date.now();

    for (let step = 1; step <= maxSteps; step++) {
      if (this.cancelled || this.disposed) {
        if (!this.disposed) this.log('⏹ 任务已取消');
        return;
      }
      if (!this.bot?.entity) {
        this.log('⚠️ bot 不在游戏中，任务中止');
        return;
      }
      if (signal.aborted || Date.now() >= this.deadline) return;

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
        raw = await this.llm.chat(messages, {signal});
        if (signal.aborted || Date.now() >= this.deadline) return;
      } catch (err) {
        if (this.cancelled || this.disposed || signal.aborted) return;
        this.log(`❌ LLM 调用失败: ${err.message}`);
        this.say('我脑子卡住了，稍后再试。');
        return;
      }
      if (this.cancelled || this.disposed) return;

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
      const args = action.args || {};
      const key = JSON.stringify([skillName,args.item,args.block,args.target,args.player,args.x,args.y,args.z]);
      if ((failures.get(key) || 0) >= 2) {
        this.log('两次尝试均无进展，已阻止重复动作 ' + skillName);
        this.say('试了两次都没有进展，我先停下。');
        return;
      }
      let observation = await this.execute(skillName, args);
      if (signal.aborted || Date.now() >= this.deadline) return;
      if (/^错误|失败|没有掉落物|未捡到|未确认|没有增加|没能|没找到|无法到达|^附近.*没有/.test(observation || '')) {
        const n = (failures.get(key) || 0) + 1;
        failures.set(key,n);
        if (n >= 2) observation += '。这个动作没有进展，请调整目标、补充材料或结束并说明原因。';
      } else if (['mine_block','gather','pick_up_items','craft','place_block','take_item','goto','goto_player'].includes(skillName)) {
        failures.clear();
      }
      if (observation == null || this.cancelled || this.disposed) {
        if (!this.disposed) this.log('⏹ 任务已取消');
        return;
      }
      lastAction = `${skillName} → ${observation}`;
      this.log(`  ↳ 结果: ${String(observation).slice(0, 220)}`);

      history.push({ role: 'assistant', content: JSON.stringify({ thought: action.thought, skill: skillName, args: action.args || {} }) });
      history.push({ role: 'user', content: `Observation: ${observation}` });

      // 控制上下文长度，保留最近的若干轮
      while (history.length > (maxHistoryMessages || 24)) history.splice(0, 2);

      if (stepDelayMs) {
        const until = Math.min(Date.now()+stepDelayMs,this.deadline);
        while (!signal.aborted && Date.now()<until) await sleep(Math.min(100,until-Date.now()));
      }
    }

    this.log('⏰ 达到最大步数，任务结束');
    this.say('步数用完了，我先停一下。');
  }

  async execute(skillName, args) {
    if (this.cancelled || this.disposed || !this.bot) return null;
    if (this.action || Date.now() >= this.deadline || this.taskController?.signal.aborted) return null;
    if (!Object.hasOwn(SKILLS,skillName)) return '错误：没有这个动作 ' + skillName;
    const skill = SKILLS[skillName];
    const ctrl = new AbortController();
    this.action = ctrl;
    const bot = this.bot;
    const timeoutMs = Math.min(skill.timeoutMs || 30000, this.deadline - Date.now());
    const ctx = { bot, cfg:this.cfg, events:this.events, log:this.log, signal:ctrl.signal };
    let timer, onAbort;
    try {
      const aborted = new Promise((_,reject) => {
        onAbort = () => {
          stopMovement(bot);
          if (skillName === 'gather') {
            try { Promise.resolve(bot.collectBlock?.cancelTask()).catch(() => {}); } catch {}
          }
          reject(ctrl.signal.reason);
        };
        ctrl.signal.addEventListener('abort',onAbort,{once:true});
        timer = setTimeout(() => ctrl.abort(Error('动作超时')), Math.max(1,timeoutMs));
      });
      const running = Promise.resolve().then(() => {
        ctrl.signal.throwIfAborted();
        return skill.run(ctx,args);
      });
      const result = await Promise.race([running,aborted]);
      return typeof result === 'string' ? result : JSON.stringify(result);
    } catch (err) {
      if (this.cancelled || this.disposed || this.taskController?.signal.aborted) return null;
      return '动作 ' + skillName + ' 失败：' + err.message;
    } finally {
      clearTimeout(timer);
      ctrl.signal.removeEventListener('abort',onAbort);
      if (this.action === ctrl) this.action = null;
    }
  }
}

export { buildSystemPrompt };
