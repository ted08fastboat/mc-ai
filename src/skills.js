/**
 * 技能库：把 mineflayer 的能力封装成 LLM 可以调用的原子动作。
 * 每个技能返回一段字符串作为 "Observation" 反馈给模型。
 */
import pathfinderPkg from 'mineflayer-pathfinder';
import collectBlockPkg from 'mineflayer-collectblock';
import { resolveBlockIds, resolveItem } from './state.js';

const { goals } = pathfinderPkg;
const collectblock = collectBlockPkg.plugin || collectBlockPkg;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const r1 = (n) => Math.round(n * 10) / 10;
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

/** 用 bot 自己的 Vec3 类，避免版本不一致导致 instanceof 失败 */
const vec = (bot, x, y, z) => new (bot.entity.position.constructor)(x, y, z);

/** 给 promise 加超时，超时后执行清理回调 */
function withTimeout(promise, ms, onTimeout) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        if (onTimeout) onTimeout();
      } catch {
        /* ignore */
      }
      reject(new Error(`操作超时（${Math.round(ms / 1000)}秒）`));
    }, ms);
  });
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function stopMovement(bot) {
  try { bot.clearControlStates?.(); } catch {}
  try {
    bot.pathfinder.stop();
  } catch {
    /* ignore */
  }
  try {
    bot.stopDigging();
  } catch {
    /* ignore */
  }
}

/** 走到目标点附近 */
async function moveNear(bot, pos, range = 2, timeoutMs = 25000) {
  const goal = new goals.GoalNear(pos.x, pos.y, pos.z, range);
  await withTimeout(bot.pathfinder.goto(goal), timeoutMs, () => stopMovement(bot));
}

/** 按名称模糊找最近的实体 */
function findEntity(bot, name) {
  const clean = String(name).toLowerCase().replace(/^minecraft:/, '').trim();
  return bot.nearestEntity((e) => {
    if (e === bot.entity) return false;
    if (!e.position) return false;
    const n = (e.username || e.name || '').toLowerCase();
    const d = (e.displayName || '').toLowerCase();
    return n === clean || d === clean || (clean.length > 2 && (n.includes(clean) || d.includes(clean)));
  });
}

/** 在背包中找到名称匹配的物品（模糊） */
function findInvItem(bot, name) {
  const clean = String(name).toLowerCase().replace(/^minecraft:/, '').trim();
  const items = bot.inventory.items();
  return (
    items.find((i) => i.name === clean) ||
    items.find((i) => i.name.includes(clean)) ||
    items.find((i) => (bot.registry.items[i.type]?.displayName || '').includes(name))
  );
}

function isFood(bot, item) {
  try {
    if (bot.registry.foodsByName && bot.registry.foodsByName[item.name]) return true;
    if (bot.registry.foodsArray) return bot.registry.foodsArray.some((f) => f.name === item.name);
  } catch {
    /* ignore */
  }
  return false;
}

function foodPoints(bot, item) {
  const f = bot.registry.foodsByName?.[item.name];
  return f?.foodPoints ?? 0;
}

/** 装备背包里最适合挖这个方块的工具 */
async function equipToolFor(bot, block) {
  try {
    if (bot.tool) await bot.tool.equipForBlock(block, {});
  } catch {
    /* 没有合适的工具就空手挖 */
  }
}

/** 装备最好的武器 */
async function equipWeapon(bot) {
  const items = bot.inventory.items();
  const rank = (n) => {
    if (n.endsWith('_sword')) return 100;
    if (n.endsWith('_axe')) return 80;
    if (n.endsWith('_pickaxe')) return 40;
    if (n.endsWith('_shovel')) return 30;
    return 0;
  };
  const best = items
    .map((i) => ({ i, r: rank(i.name) }))
    .filter((x) => x.r > 0)
    .sort((a, b) => b.r - a.r)[0];
  if (best) {
    try {
      await bot.equip(best.i, 'hand');
    } catch {
      /* ignore */
    }
  }
}

/** 挖掉一个方块（先走近、再看、换工具、挖） */
async function digBlock(bot, block, signal, timeoutMs = 30000) {
  signal?.throwIfAborted();
  if (!block || block.name === 'air' || block.boundingBox === 'empty') {
    throw new Error('目标不是可挖的方块');
  }
  if (bot.entity.position.distanceTo(block.position) > 4) {
    try {
      await withTimeout(
        bot.pathfinder.goto(
          new goals.GoalNear(block.position.x, block.position.y, block.position.z, 2)
        ),
        15000,
        () => stopMovement(bot)
      );
    } catch {
      /* 可能已经够得着 */
    }
  }
  const dist = bot.entity.position.distanceTo(block.position);
  if (dist > 4.6) throw new Error(`走不到方块旁边（还有 ${r1(dist)}m）`);

  signal?.throwIfAborted();
  await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true);
  signal?.throwIfAborted();
  await equipToolFor(bot, block);
  signal?.throwIfAborted();
  await withTimeout(bot.dig(block, true), timeoutMs, () => bot.stopDigging());

  // 掉落物落在方块原位，玩家必须走到附近才会自动拾取
  await sleep(250);
  signal?.throwIfAborted();
  try {
    await withTimeout(
      bot.pathfinder.goto(
        new goals.GoalNear(block.position.x, block.position.y, block.position.z, 1)
      ),
      4000,
      () => stopMovement(bot)
    );
  } catch {
    /* 捡不到不影响挖掘本身 */
  }
}

/** 用容器（箱子）执行操作 */
async function withContainer({bot,signal}, fn) {
  const names = ['chest', 'trapped_chest', 'barrel'];
  const ids = names.flatMap((n) => resolveBlockIds(bot, n));
  const positions = bot.findBlocks({ matching: ids, maxDistance: 32, count: 8 });
  if (!positions.length) throw new Error('附近 32 格内没有箱子/木桶');
  positions.sort(
    (a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position)
  );
  const block = bot.blockAt(positions[0]);
  await moveNear(bot, block.position, 3);
  signal?.throwIfAborted();
  const container = await bot.openContainer(block);
  try {
    signal?.throwIfAborted();
    return await fn(container);
  } finally {
    try {
      container.close();
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------------ */
/*                            技能定义                                 */
/* ------------------------------------------------------------------ */

export const SKILLS = {
  goto: {
    desc: '走到指定坐标附近',
    args: { x: '数字', y: '数字', z: '数字', range: '可选，距离目标多少格内算到达，默认1' },
    timeoutMs: 45000,
    async run(ctx, a) {
      const { bot } = ctx;
      const x = Number(a.x),
        y = Number(a.y),
        z = Number(a.z);
      if (![x, y, z].every(Number.isFinite)) throw new Error('需要有效的 x/y/z 数字');
      const range = clamp(Number(a.range) || 1, 0, 8);
      await moveNear(bot, vec(bot, x, y, z), range, 40000);
      const p = bot.entity.position;
      return `已到达 (${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)})`;
    }
  },

  goto_player: {
    desc: '走到某个玩家身边',
    args: { player: '玩家名', distance: '可选，保持多少格，默认2' },
    timeoutMs: 45000,
    async run(ctx, a) {
      const { bot } = ctx;
      const target = findEntity(bot, a.player);
      if (!target || target.type !== 'player') throw new Error(`看不到玩家 "${a.player}"`);
      const dist = clamp(Number(a.distance) || 2, 1, 8);
      await moveNear(bot, target.position, dist, 40000);
      return `已到 ${a.player} 身边（距离 ${r1(bot.entity.position.distanceTo(target.position))}m）`;
    }
  },

  follow_player: {
    desc: '跟随某个玩家一段时间',
    args: { player: '玩家名', distance: '可选，保持距离，默认3', duration_ms: '可选，持续毫秒，默认20000' },
    timeoutMs: 60000,
    async run(ctx, a) {
      const { bot } = ctx;
      const target = findEntity(bot, a.player);
      if (!target) throw new Error(`看不到玩家 "${a.player}"`);
      const dist = clamp(Number(a.distance) || 3, 2, 8);
      const dur = clamp(Number(a.duration_ms) || 20000, 1000, 55000);
      const deadline = Date.now() + dur;
      let last = null;
      while (Date.now() < deadline) {
        ctx.signal?.throwIfAborted();
        const t = findEntity(bot, a.player);
        if (!t) return `跟丢了 ${a.player}`;
        last = t;
        bot.pathfinder.setGoal(new goals.GoalFollow(t, dist), true);
        await sleep(500);
      }
      ctx.signal?.throwIfAborted();
      stopMovement(bot);
      return `已跟随 ${a.player} ${Math.round(dur / 1000)} 秒，当前距离 ${r1(
        bot.entity.position.distanceTo(last.position)
      )}m`;
    }
  },

  mine_block: {
    desc: '寻找并挖掉指定方块，直到挖够数量（掉落物会自动拾取）',
    args: { block: '方块名，如 oak_log / stone / iron_ore', count: '可选，挖几个，默认1', max_distance: '可选，搜索半径，默认48' },
    timeoutMs: 150000,
    async run(ctx, a) {
      const { bot } = ctx;
      const target = a.block ?? a.name;
      const count = clamp(Number(a.count) || 1, 1, 64);
      const maxDist = clamp(Number(a.max_distance) || 48, 4, 96);
      const ids = resolveBlockIds(bot, target);
      if (!ids.length) throw new Error(`不认识方块 "${target}"`);

      const before = countDrops(bot,ids);
      let mined = 0;
      const deadline = Date.now() + 140000;
      let lastErr = '';

      while (mined < count && Date.now() < deadline) {
        ctx.signal?.throwIfAborted();
        const positions = bot
          .findBlocks({ matching: ids, maxDistance: maxDist, count: 64 })
          .sort((p, q) => p.distanceTo(bot.entity.position) - q.distanceTo(bot.entity.position));
        if (!positions.length) {
          lastErr = `附近 ${maxDist} 格内找不到 ${target}`;
          break;
        }
        let progressed = false;
        for (const p of positions.slice(0, 10)) {
          ctx.signal?.throwIfAborted();
          const b = bot.blockAt(p);
          if (!b || !ids.includes(b.type)) continue;
          try {
            await digBlock(bot, b, ctx.signal);
            mined++;
            progressed = true;
            break;
          } catch (e) {
            lastErr = e.message;
          }
        }
        if (!progressed) break;
      }

      const gained = countDrops(bot,ids) - before;
      if (mined === 0) throw new Error(`没能挖到 ${target}：${lastErr || '未知原因'}`);
      if (gained <= 0) {
        return `挖了 ${mined} 个 ${target} 方块，但背包没有增加目标掉落物。可能是掉落物没捡到（试试 pick_up_items），或这个方块本身不掉落东西。`;
      }
      return `成功获得 ${gained} 个物品（挖掉 ${mined} 个 ${target} 方块，目标 ${count} 个）。当前背包: ${inventoryBrief(ctx)}`;
    }
  },

  gather: {
    desc: '让机器自动采集指定方块（内部使用寻路+挖掘，适合大量采集）',
    args: { block: '方块名', count: '采集数量，默认1' },
    timeoutMs: 150000,
    async run(ctx, a) {
      const { bot } = ctx;
      const ids = resolveBlockIds(bot, a.block);
      if (!ids.length) throw new Error(`不认识方块 "${a.block}"`);
      const count = clamp(Number(a.count) || 1, 1, 64);
      const before = countDrops(bot,ids);
      let collected = 0;
      const deadline = Date.now() + 140000;
      while (collected < count && Date.now() < deadline) {
        ctx.signal?.throwIfAborted();
        const positions = bot
          .findBlocks({ matching: ids, maxDistance: 48, count: 32 })
          .sort((p, q) => p.distanceTo(bot.entity.position) - q.distanceTo(bot.entity.position));
        if (!positions.length) break;
        const b = bot.blockAt(positions[0]);
        if (!b) break;
        try {
          await bot.collectBlock.collect(b, { ignoreNoPath: true });
          collected++;
        } catch {
          try {
            await digBlock(bot, b, ctx.signal);
            collected++;
          } catch {
            break;
          }
        }
      }
      const gained = countDrops(bot,ids) - before;
      if (collected === 0) throw new Error(`没能采集到 ${a.block}`);
      if (gained <= 0) return '未确认采集结果，目标掉落物没有增加';
      return `采集 ${collected} 个 ${a.block}，背包净增 ${gained}`;
    }
  },

  scan_blocks: {
    desc: '搜索附近指定方块的位置，只查看不挖',
    args: { block: '方块名', radius: '可选，搜索半径，默认32', limit: '可选，最多返回几个，默认5' },
    async run(ctx, a) {
      const { bot } = ctx;
      const ids = resolveBlockIds(bot, a.block);
      if (!ids.length) throw new Error(`不认识方块 "${a.block}"`);
      const radius = clamp(Number(a.radius) || 32, 4, 96);
      const limit = clamp(Number(a.limit) || 5, 1, 20);
      const positions = bot
        .findBlocks({ matching: ids, maxDistance: radius, count: 64 })
        .sort((p, q) => p.distanceTo(bot.entity.position) - q.distanceTo(bot.entity.position))
        .slice(0, limit);
      if (!positions.length) return `附近 ${radius} 格内没有 ${a.block}`;
      return (
        `找到 ${positions.length} 处 ${a.block}: ` +
        positions
          .map(
            (p) =>
              `(${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}) ${r1(
                p.distanceTo(bot.entity.position)
              )}m`
          )
          .join(', ')
      );
    }
  },

  plan_craft: {
    desc: '根据背包和真实配方计算合成批次、缺料和工作台需求，只规划不消耗物品',
    args: {item:'成品英文 ID',count:'成品数量，默认 1'},
    async run({bot},a) {
      const item = resolveItem(bot,a.item);
      if (!item) throw Error('不认识要合成的物品');
      const plan = planCraft(bot,item,clamp(Math.ceil(Number(a.count)||1),1,64));
      if (!plan) return '没有找到合成配方，可能需要挖掘、熔炼或交易';
      const steps = plan.steps.map(x=>x.name+' ×'+x.produced+'（'+x.batches+' 批）').join(' → ');
      const missing = [...plan.missing].map(([name,n])=>name+' ×'+n).join('，');
      return steps + (plan.table ? '，需要工作台' : '，背包可合成') + (missing ? '，还缺 '+missing : '，材料齐全');
    }
  },

  craft: {
    desc: '按成品数量合成，材料够时自动制作所需木板和木棍，并核对背包净增',
    args: { item: '物品名，如 oak_planks / crafting_table / wooden_pickaxe', count: '可选，合成几个，默认1' },
    timeoutMs: 60000,
    async run(ctx, a) {
      const { bot } = ctx;
      const item = resolveItem(bot, a.item);
      if (!item) throw new Error(`不认识物品 "${a.item}"`);
      const count = clamp(Math.ceil(Number(a.count) || 1),1,64);
      let table = null;
      let recipes = bot.recipesFor(item.id,null,count,null);
      if (!recipes.length) {
        const plan = planCraft(bot,item,count);
        if (plan?.missing.size) {
          throw Error('材料不足，缺少 ' + [...plan.missing].map(([k,n])=>k+' ×'+n).join('，'));
        }
        if (!plan || plan.table) {
          const tableId = bot.registry.blocksByName['crafting_table']?.id;
          const tables = tableId === undefined ? [] : bot.findBlocks({matching:tableId,maxDistance:32,count:4});
          if (!tables.length) throw Error('缺少工作台或材料，无法制作 ' + item.name + ' ×' + count);
          table = bot.blockAt(tables[0]);
          await moveNear(bot,table.position,3);
          ctx.signal?.throwIfAborted();
        }
        for (const step of plan?.steps.slice(0,-1) || []) {
          ctx.signal?.throwIfAborted();
          const start = countItem(bot,step.id);
          await bot.craft(step.recipe,step.batches,null);
          ctx.signal?.throwIfAborted();
          if (countItem(bot,step.id) - start < step.produced) throw Error('未确认中间材料 ' + step.name + ' 已入包');
        }
        recipes = bot.recipesFor(item.id,null,count,table);
      }
      if (!recipes.length) throw Error('缺少材料或配方，无法制作 ' + item.name + ' ×' + count);
      const recipe = recipes[0];
      const batches = Math.ceil(count / Math.max(1,Number(recipe.result?.count) || 1));
      const before = countItem(bot,item.id);
      ctx.signal?.throwIfAborted();
      await bot.craft(recipe,batches,table);
      ctx.signal?.throwIfAborted();
      const gained = countItem(bot,item.id) - before;
      if (gained < count) return '未确认合成完成，' + item.name + ' 实际净增 ' + gained + '，目标 ' + count;
      return '已合成 ' + item.name + ' ×' + gained + '，共 ' + batches + ' 批';
    }
  },

  equip: {
    desc: '装备物品到手上或身上',
    args: { item: '物品名', destination: '可选：hand（默认）/ head / torso / legs / feet / off-hand' },
    async run(ctx, a) {
      const { bot } = ctx;
      const it = findInvItem(bot, a.item);
      if (!it) throw new Error(`背包里没有 "${a.item}"`);
      const dest = a.destination || 'hand';
      await bot.equip(it, dest);
      return `已把 ${it.name} 装备到 ${dest}`;
    }
  },

  attack: {
    desc: '攻击并击杀附近的生物或玩家',
    args: { target: '生物名（如 zombie / cow）或玩家名', count: '可选，击杀几个，默认1' },
    timeoutMs: 90000,
    async run(ctx, a) {
      const { bot } = ctx;
      let killed = 0;
      const want = clamp(Number(a.count) || 1, 1, 20);
      const deadline = Date.now() + 80000;
      let lastErr = '';

      while (killed < want && Date.now() < deadline) {
        ctx.signal?.throwIfAborted();
        const target = findEntity(bot, a.target);
        if (!target) break;
        const t0 = Date.now();
        let entityGone = false;
        while (Date.now() - t0 < 25000) {
          ctx.signal?.throwIfAborted();
          const t = findEntity(bot, a.target);
          if (!t || !t.isValid) {
            entityGone = true;
            break;
          }
          const d = bot.entity.position.distanceTo(t.position);
          if (d > 3.2) {
            try {
              bot.pathfinder.setGoal(new goals.GoalFollow(t, 2), true);
              await sleep(400);
            } catch (e) {
              lastErr = e.message;
            }
            continue;
          }
          stopMovement(bot);
          try {
            await bot.lookAt(t.position.offset(0, (t.height || 1.6) * 0.85, 0), true);
            ctx.signal?.throwIfAborted();
            await equipWeapon(bot);
            ctx.signal?.throwIfAborted();
            bot.attack(t);
          } catch (e) {
            lastErr = e.message;
          }
          await sleep(550);
        }
        if (entityGone) killed++;
        else {
          lastErr = lastErr || '攻击超时';
          break;
        }
      }

      if (killed === 0) throw new Error(`没能击杀 ${a.target}${lastErr ? '：' + lastErr : ''}`);
      return `击杀 ${killed} 个 ${a.target}（需要 ${want} 个）`;
    }
  },

  flee: {
    desc: '逃离最近的敌对生物',
    args: { distance: '可选，跑多远，默认16' },
    timeoutMs: 30000,
    async run(ctx, a) {
      const { bot } = ctx;
      const threat = bot.nearestEntity((e) => e.kind === 'Hostile mobs' && e.position);
      if (!threat) return '附近没有敌对生物，无需逃跑';
      const dist = clamp(Number(a.distance) || 16, 4, 40);
      const dir = bot.entity.position.minus(threat.position).normalize();
      const dest = bot.entity.position.plus(dir.scaled(dist));
      try {
        await moveNear(bot, dest, 2, 20000);
      } catch {
        /* 尽力而为 */
      }
      const now = bot.nearestEntity((e) => e.kind === 'Hostile mobs' && e.position);
      return now
        ? `逃离后最近的敌人仍有 ${r1(bot.entity.position.distanceTo(now.position))}m`
        : '已甩掉所有敌对生物';
    }
  },

  eat: {
    desc: '吃背包里的食物恢复饥饿值',
    timeoutMs: 20000,
    async run(ctx) {
      const { bot } = ctx;
      const foods = bot.inventory
        .items()
        .filter((i) => isFood(bot, i) && !['pufferfish','poisonous_potato','spider_eye','rotten_flesh','suspicious_stew','chorus_fruit'].includes(i.name))
        .sort((a, b) => foodPoints(bot, b) - foodPoints(bot, a));
      if (!foods.length) throw new Error('背包里没有食物');
      const food = foods[0];
      await bot.equip(food, 'hand');
      if ((bot.food ?? 20) >= 20) return `饥饿值是满的（20/20），暂时不用吃`;
      ctx.signal?.throwIfAborted();
      await bot.consume();
      return `吃了 ${food.name}，饥饿值 ${Math.round(bot.food)}/20`;
    }
  },

  pick_up_items: {
    desc: '走过去捡起附近地上的掉落物',
    args: { radius: '可选，搜索半径，默认16' },
    timeoutMs: 40000,
    async run(ctx, a) {
      const { bot } = ctx;
      const radius = clamp(Number(a.radius) || 16, 2, 32);
      const seen = new Set();
      const before = inventoryCounts(bot);
      const deadline = Date.now() + 33000;
      let blocked = 0;
      while (Date.now() < deadline && seen.size < 20) {
        ctx.signal?.throwIfAborted();
        const drop = Object.values(bot.entities)
          .filter(e => e.name === 'item' && e.isValid !== false && e.position &&
            !seen.has(e.id ?? e) && e.position.distanceTo(bot.entity.position) <= radius)
          .sort((p,q) => p.position.distanceTo(bot.entity.position) - q.position.distanceTo(bot.entity.position))[0];
        if (!drop) break;
        seen.add(drop.id ?? drop);
        try {
          await moveNear(bot,drop.position,1,Math.min(6000,deadline-Date.now()));
          ctx.signal?.throwIfAborted();
          await sleep(350); // 等背包同步，不能用抵达次数计数
        } catch {
          ctx.signal?.throwIfAborted();
          blocked++;
        }
      }
      const gained = [...inventoryCounts(bot)].map(([item,n])=>[item,n-(before.get(item)||0)]).filter(([,n])=>n>0);
      if (gained.length) return '背包新增 ' + gained.map(([item,n])=>item+' ×'+n).join(', ');
      if (!seen.size) return '附近没有掉落物';
      if (blocked === seen.size) return '无法到达附近的掉落物';
      return bot.inventory.emptySlotCount?.() === 0 ? '未捡到物品，背包已满' : '未捡到物品，背包没有增加';
    }
  },

  drop_item: {
    desc: '丢弃背包里的物品',
    args: { item: '物品名', count: '可选，丢几个，默认1' },
    async run(ctx, a) {
      const { bot } = ctx;
      const it = findInvItem(bot, a.item);
      if (!it) throw new Error(`背包里没有 "${a.item}"`);
      const n = clamp(Number(a.count) || 1, 1, it.count);
      await bot.toss(it.type, null, n);
      return `丢掉了 ${it.name} x${n}`;
    }
  },

  give_player: {
    desc: '把物品丢给某个玩家（朝对方方向扔出）',
    args: { player: '玩家名', item: '物品名', count: '可选，默认1' },
    timeoutMs: 30000,
    async run(ctx, a) {
      const { bot } = ctx;
      const target = findEntity(bot, a.player);
      if (!target || target.type !== 'player') throw new Error(`看不到玩家 "${a.player}"`);
      const it = findInvItem(bot, a.item);
      if (!it) throw new Error(`背包里没有 "${a.item}"`);
      const n = clamp(Number(a.count) || 1, 1, it.count);
      if (bot.entity.position.distanceTo(target.position) > 4) {
        await moveNear(bot, target.position, 2, 20000);
      }
      ctx.signal?.throwIfAborted();
      await bot.lookAt(target.position.offset(0, 1.4, 0), true);
      ctx.signal?.throwIfAborted();
      await bot.equip(it, 'hand');
      ctx.signal?.throwIfAborted();
      await bot.toss(it.type, null, n);
      return `已朝 ${a.player} 扔出 ${it.name} x${n}`;
    }
  },

  place_block: {
    desc: '在指定坐标放置一个方块（需要背包里有该方块，且紧邻其它方块）',
    args: { block: '方块名', x: '数字', y: '数字', z: '数字' },
    timeoutMs: 30000,
    async run(ctx, a) {
      const { bot } = ctx;
      const it = findInvItem(bot, a.block);
      if (!it) throw new Error(`背包里没有 "${a.block}"`);
      const pos = vec(bot, Number(a.x), Number(a.y), Number(a.z));
      if (bot.entity.position.distanceTo(pos) > 4) await moveNear(bot, pos, 3, 15000);
      ctx.signal?.throwIfAborted();
      await bot.equip(it, 'hand');
      ctx.signal?.throwIfAborted();
      const offsets = [
        [0, -1, 0],
        [0, 0, -1],
        [0, 0, 1],
        [-1, 0, 0],
        [1, 0, 0],
        [0, 1, 0]
      ];
      for (const [dx, dy, dz] of offsets) {
        const ref = bot.blockAt(pos.offset(dx, dy, dz));
        if (!ref || ref.name === 'air' || ref.boundingBox === 'empty') continue;
        await bot.lookAt(pos.offset(0.5, 0.5, 0.5), true);
        ctx.signal?.throwIfAborted();
        await bot.placeBlock(ref, vec(bot, -dx, -dy, -dz));
        return `已在 (${a.x},${a.y},${a.z}) 放置 ${it.name}`;
      }
      throw new Error('这个位置没有可以依附的方块面，放不下去');
    }
  },

  store_item: {
    desc: '把物品存进附近的箱子',
    args: { item: '物品名', count: '可选，默认全部' },
    timeoutMs: 40000,
    async run(ctx, a) {
      const { bot } = ctx;
      const it = findInvItem(bot, a.item);
      if (!it) throw new Error(`背包里没有 "${a.item}"`);
      const n = a.count ? clamp(Number(a.count), 1, it.count) : it.count;
      return withContainer(ctx, async (c) => {
        await c.deposit(it.type, null, n);
        return `存入 ${it.name} x${n}`;
      });
    }
  },

  take_item: {
    desc: '从附近的箱子里取出物品',
    args: { item: '物品名', count: '可选，默认1' },
    timeoutMs: 40000,
    async run(ctx, a) {
      const { bot } = ctx;
      const item = resolveItem(bot, a.item);
      if (!item) throw new Error(`不认识物品 "${a.item}"`);
      const n = clamp(Number(a.count) || 1, 1, 64);
      return withContainer(ctx, async (c) => {
        const inChest = c.containerItems().filter((i) => i.type === item.id);
        const total = inChest.reduce((s, i) => s + i.count, 0);
        if (!total) throw new Error(`箱子里没有 ${item.name}`);
        await c.withdraw(item.id, null, Math.min(n, total));
        return `取出 ${item.name} x${Math.min(n, total)}`;
      });
    }
  },

  sleep: {
    desc: '找床睡觉（只在夜晚有效）',
    timeoutMs: 40000,
    async run(ctx) {
      const { bot } = ctx;
      const bedIds = Object.keys(bot.registry.blocksByName)
        .filter((n) => n.endsWith('_bed'))
        .map((n) => bot.registry.blocksByName[n].id);
      const positions = bot.findBlocks({ matching: bedIds, maxDistance: 48, count: 4 });
      if (!positions.length) throw new Error('附近 48 格内没有床');
      const bed = bot.blockAt(positions[0]);
      await moveNear(bot, bed.position, 2, 25000);
      ctx.signal?.throwIfAborted();
      await bot.sleep(bed);
      return '开始睡觉了';
    }
  },

  look_at: {
    desc: '转头看向某个坐标或某个玩家',
    args: { x: '可选数字', y: '可选数字', z: '可选数字', player: '可选，玩家名' },
    async run(ctx, a) {
      const { bot } = ctx;
      if (a.player) {
        const t = findEntity(bot, a.player);
        if (!t) throw new Error(`看不到 "${a.player}"`);
        await bot.lookAt(t.position.offset(0, 1.4, 0), true);
        return `正在看向 ${a.player}`;
      }
      const x = Number(a.x),
        y = Number(a.y),
        z = Number(a.z);
      if (![x, y, z].every(Number.isFinite)) throw new Error('需要 player 或 x/y/z');
      await bot.lookAt(vec(bot, x, y, z), true);
      return `正在看向 (${x},${y},${z})`;
    }
  },

  chat: {
    desc: '在游戏聊天栏里说一句话',
    args: { message: '要说的话' },
    async run(ctx, a) {
      const { bot, cfg } = ctx;
      let msg = String(a.message ?? '').slice(0, 200);
      if (!msg) throw new Error('消息为空');
      if (/(^|[\r\n])\s*\//.test(msg) && !cfg.bot.allowServerCommands) {
        throw new Error('不允许执行服务器指令（如需开启，请在 config.json 设置 bot.allowServerCommands=true）');
      }
      bot.chat(msg);
      return `已发送聊天消息: ${msg}`;
    }
  },

  wait: {
    desc: '原地等待一段时间',
    args: { ms: '毫秒数，最大10000' },
    async run(ctx, a) {
      const ms = clamp(Number(a.ms) || 1000, 100, 10000);
      stopMovement(ctx.bot);
      await sleep(ms);
      return `等待了 ${ms} 毫秒`;
    }
  },

  stop: {
    desc: '立即停止当前所有移动和挖掘',
    args: {},
    async run(ctx) {
      stopMovement(ctx.bot);
      return '已停止移动和挖掘';
    }
  },

  inventory: {
    desc: '查看背包内容',
    args: {},
    async run(ctx) {
      const items = ctx.bot.inventory.items();
      if (!items.length) return '背包是空的';
      const g = new Map();
      for (const i of items) g.set(i.name, (g.get(i.name) || 0) + i.count);
      return '背包: ' + [...g.entries()].map(([n, c]) => `${n} x${c}`).join(', ');
    }
  },

  status: {
    desc: '汇报自己的当前状态',
    args: {},
    async run(ctx) {
      const { bot } = ctx;
      const p = bot.entity.position;
      return `坐标 (${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)})，生命 ${r1(
        bot.health ?? 20
      )}/20，饥饿 ${Math.round(bot.food ?? 20)}/20，手持 ${bot.heldItem?.name || '空手'}`;
    }
  }
};

// 只在配方明确的基础材料上展开。每条候选路径独立模拟库存，避免重复使用同一份材料。
export function planCraft(bot,item,count) {
  if (!bot.recipesAll || !item) return null;
  const initial = new Map();
  for (const i of bot.inventory.items()) initial.set(i.type,(initial.get(i.type)||0)+i.count);
  let budget = 320;
  const score = p => [...p.missing.values()].reduce((a,b)=>a+b,0)*1000 + p.steps.length*2 + Number(p.table);
  function expand(id, qty, state, depth) {
    const name = bot.registry.items[id]?.name;
    if (!name || depth > 2 || (depth && name !== 'stick' && !name.endsWith('_planks'))) return null;
    if (--budget < 0) return null;
    let best;
    for (const recipe of (bot.recipesAll(id,null,true) || []).slice(0,24)) {
      if (depth && recipe.requiresTable) continue;
      const output = Number(recipe.result?.count);
      const inputs = recipe.delta?.filter(d=>d.count<0);
      if (!(output > 0) || !inputs?.length || inputs.some(d=>!bot.registry.items[d.id])) continue;
      const batches = Math.ceil(qty/output);
      const p = {stock:new Map(state.stock),missing:new Map(state.missing),steps:state.steps.slice(),table:state.table || !!recipe.requiresTable};
      const inputList = inputs.slice().sort((a,b)=>Number(bot.registry.items[a.id].name==='stick')-Number(bot.registry.items[b.id].name==='stick'));
      for (const d of inputList) {
        const need = -d.count*batches, have = p.stock.get(d.id)||0;
        if (have < need) {
          const sub = expand(d.id,need-have,p,depth+1);
          if (sub && [...sub.missing].every(([k,v])=>p.missing.get(k)===v)) Object.assign(p,sub);
          else {
            const label = bot.registry.items[d.id].name;
            p.missing.set(label,(p.missing.get(label)||0)+need-have);
          }
        }
        p.stock.set(d.id,Math.max(0,(p.stock.get(d.id)||0)-need));
      }
      const produced = batches*output;
      p.stock.set(id,(p.stock.get(id)||0)+produced);
      p.steps.push({recipe,id,name,batches,produced});
      if (!best || score(p)<score(best)) best=p;
    }
    return best;
  }
  return expand(item.id,count,{stock:initial,steps:[],missing:new Map(),table:false},0);
}

function countItem(bot,id) {
  return bot.inventory.items().reduce((n,i) => n + (i.type === id ? i.count : 0),0);
}

function inventoryCounts(bot) {
  const counts = new Map();
  for (const i of bot.inventory.items()) counts.set(i.name,(counts.get(i.name) || 0)+i.count);
  return counts;
}

function countDrops(bot,ids) {
  const drops = new Set();
  for (const id of ids) {
    const block = bot.registry.blocks?.[id];
    for (const d of block?.drops || []) drops.add(typeof d === 'number' ? d : d.drop ?? d.id);
    const item = bot.registry.itemsByName?.[block?.name];
    if (item) drops.add(item.id);
  }
  return bot.inventory.items().reduce((n,i) => n + (drops.has(i.type) ? i.count : 0),0);
}

/** 背包简要描述 */
function inventoryBrief(ctx) {
  const g = new Map();
  for (const i of ctx.bot.inventory.items()) g.set(i.name, (g.get(i.name) || 0) + i.count);
  if (!g.size) return '（空）';
  return [...g.entries()].map(([n, c]) => `${n} x${c}`).join(', ');
}

/** 渲染技能清单，供 system prompt 使用 */
export function skillCatalog() {
  return Object.entries(SKILLS)
    .map(([name, s]) => {
      const args = Object.entries(s.args || {})
        .map(([k, v]) => `${k}(${v})`)
        .join(', ');
      return `- ${name}: ${s.desc}${args ? ` | 参数: ${args}` : ' | 无参数'}`;
    })
    .join('\n');
}

/** 结构化技能清单，供 Web UI 的技能面板用 */
export function skillList() {
  return Object.entries(SKILLS).map(([name, s]) => ({
    name,
    desc: s.desc,
    args: Object.entries(s.args || {}).map(([key, hint]) => ({ key, hint })),
    timeoutMs: s.timeoutMs || 30000
  }));
}

/** 直接执行一个技能（Web UI 手动调用） */
export async function runSkill(ctx, name, args) {
  const skill = SKILLS[name];
  if (!skill) throw new Error(`没有 "${name}" 这个动作`);
  return skill.run(ctx, args || {});
}

export { sleep, stopMovement, withTimeout, findEntity };
