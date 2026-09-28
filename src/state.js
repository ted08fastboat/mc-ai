/**
 * 世界状态摘要：把 bot 看到的游戏世界压缩成一段文字给 LLM。
 */

const r1 = (n) => Math.round(n * 10) / 10;

/** 最近游戏事件环形缓冲（被攻击、收到消息、掉血等） */
export class EventLog {
  constructor(limit = 12) {
    this.limit = limit;
    this.items = [];
  }
  push(text) {
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    this.items.push(`[${stamp}] ${text}`);
    if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit);
  }
  clear() {
    this.items = [];
  }
  text() {
    return this.items.length ? this.items.join('\n') : '（无）';
  }
}

export function setupEventLog(bot, events) {
  bot.on('health', () => {
    if (bot.health !== undefined && bot.health <= 6) events.push(`⚠️ 生命值很低：${r1(bot.health)}/20`);
  });
  bot.on('death', () => events.push('💀 我死了，正在重生'));
  bot.on('entityHurt', (entity) => {
    if (entity === bot.entity) return;
    if (entity.type === 'mob' || entity.type === 'player') {
      const d = entity.position.distanceTo(bot.entity.position);
      if (d < 12) events.push(`附近 ${entity.name || entity.username} 受伤（${r1(d)}m）`);
    }
  });
  bot.on('playerJoined', (p) => events.push(`玩家 ${p.username} 加入游戏`));
  bot.on('playerLeft', (p) => events.push(`玩家 ${p.username} 离开游戏`));
  bot.on('itemDrop', (entity) => {
    const d = entity.position.distanceTo(bot.entity.position);
    if (d < 8) events.push(`附近掉落物 ${entity.name}（${r1(d)}m）`);
  });
}

function blockName(e) {
  return e.displayName || e.name || '未知';
}

function entityLabel(e) {
  if (e.type === 'player') return e.username || '玩家';
  return e.name || e.displayName || e.type;
}

/** 找一个方块类型的 id（支持模糊名称） */
export function resolveBlockIds(bot, name) {
  const reg = bot.registry;
  const clean = String(name).toLowerCase().replace(/^minecraft:/, '').trim();
  if (reg.blocksByName[clean]) return [reg.blocksByName[clean].id];
  // 模糊匹配
  const hits = Object.keys(reg.blocksByName).filter((n) => n.includes(clean));
  return hits.map((n) => reg.blocksByName[n].id);
}

/** 找一个物品（支持模糊名称） */
export function resolveItem(bot, name) {
  const reg = bot.registry;
  const clean = String(name).toLowerCase().replace(/^minecraft:/, '').trim();
  if (reg.itemsByName[clean]) return reg.itemsByName[clean];
  const hits = Object.keys(reg.itemsByName).filter((n) => n.includes(clean));
  if (hits.length) return reg.itemsByName[hits[0]];
  return null;
}

/** 扫描附近指定方块，返回 "名称 x数量 最近距离" */
function scanBlocks(bot, names, radius) {
  if (!names || !names.length) return [];
  const out = [];
  for (const n of names) {
    const ids = resolveBlockIds(bot, n);
    if (!ids.length) continue;
    let positions = [];
    try {
      positions = bot.findBlocks({ matching: ids, maxDistance: radius, count: 8 });
    } catch {
      continue;
    }
    if (!positions.length) continue;
    let nearest = Infinity;
    for (const p of positions) {
      const d = p.distanceTo(bot.entity.position);
      if (d < nearest) nearest = d;
    }
    out.push(`${n} x${positions.length}（最近 ${r1(nearest)}m）`);
  }
  return out;
}

/**
 * 生成给 LLM 的世界状态文本。
 */
export function describeState(bot, cfg, taskInfo = null) {
  const lines = [];
  const pos = bot.entity.position;
  const dim = (bot.game.dimension || 'overworld').replace('minecraft:', '');

  lines.push('=== 我的状态 ===');
  lines.push(
    `坐标: x=${Math.round(pos.x)} y=${Math.round(pos.y)} z=${Math.round(pos.z)} | 维度: ${dim}`
  );
  if (bot.health !== undefined) {
    lines.push(
      `生命: ${r1(bot.health)}/20 | 饥饿: ${Math.round(bot.food ?? 20)}/20 | 氧气: ${bot.oxygenLevel ?? 20}/20`
    );
  } else {
    lines.push('生命: 数据尚未同步');
  }

  const tod = bot.time?.timeOfDay ?? 0;
  const isNight = tod > 13000 && tod < 23000;
  lines.push(
    `时间: ${isNight ? '夜晚' : '白天'}（${tod}） | 天气: ${
      bot.thunderState > 0 ? '雷雨' : bot.rainState > 0 ? '下雨' : '晴'
    }`
  );

  const held = bot.heldItem;
  lines.push(`手持: ${held ? `${held.name} x${held.count}` : '空手'}`);

  if (taskInfo) {
    lines.push(`当前任务: ${taskInfo.command}（第 ${taskInfo.step}/${taskInfo.maxSteps} 步）`);
    if (taskInfo.lastAction) lines.push(`上一步: ${taskInfo.lastAction}`);
  }

  lines.push('');
  lines.push('=== 背包 ===');
  const inv = bot.inventory.items();
  const max = cfg.state?.maxInventoryLines ?? 24;
  if (!inv.length) lines.push('（空）');
  else {
    const groups = new Map();
    for (const it of inv) groups.set(it.name, (groups.get(it.name) || 0) + it.count);
    const list = [...groups.entries()].map(([n, c]) => `${n} x${c}`);
    lines.push(list.slice(0, max).join(', ') + (list.length > max ? ` …共${list.length}种` : ''));
  }

  lines.push('');
  lines.push('=== 周围环境 ===');

  const head = bot.blockAt(pos.offset(0, 1, 0));
  const below = bot.blockAt(pos.offset(0, -1, 0));
  const lights = [];
  if (head && head.name !== 'air') lights.push(`头部位置被 ${head.name} 占据`);
  if (below) lights.push(`脚下是 ${below.name}`);
  if (lights.length) lines.push(lights.join(' | '));

  const players = Object.values(bot.players).filter(
    (p) => p.username !== bot.username && p.entity
  );
  lines.push(
    '附近玩家: ' +
      (players.length
        ? players
            .map((p) => `${p.username}（${r1(p.entity.position.distanceTo(pos))}m）`)
            .join(', ')
        : '无')
  );

  const ents = Object.values(bot.entities).filter((e) => e !== bot.entity);
  const hostile = [];
  const passive = [];
  const drops = [];
  for (const e of ents) {
    const d = e.position.distanceTo(pos);
    if (d > 32) continue;
    if (e.kind === 'Hostile mobs') hostile.push(`${entityLabel(e)}（${r1(d)}m）`);
    else if (e.kind === 'Passive mobs') passive.push(`${entityLabel(e)}（${r1(d)}m）`);
    else if (e.name === 'item' || e.type === 'orb') drops.push(`${entityLabel(e)}（${r1(d)}m）`);
  }
  lines.push('敌对生物: ' + (hostile.length ? hostile.slice(0, 8).join(', ') : '无'));
  lines.push('被动生物: ' + (passive.length ? passive.slice(0, 6).join(', ') : '无'));
  if (drops.length) lines.push('地面掉落物: ' + drops.slice(0, 6).join(', '));

  const scanned = scanBlocks(bot, cfg.state?.scanBlocks, cfg.state?.scanRadius ?? 32);
  if (scanned.length) lines.push('附近资源方块: ' + scanned.join(', '));

  return lines.join('\n');
}

/** 简短状态（用于日志/自检） */
export function shortStatus(bot) {
  const p = bot.entity?.position;
  if (!p) return '未生成';
  return `(${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.z)}) 生命${bot.health ?? '?'} 饥饿${
    bot.food ?? '?'
  }`;
}

/**
 * 结构化状态快照，给 Web UI 用（JSON 而不是文字）。
 */
export function snapshot(bot) {
  if (!bot?.entity?.position) {
    return { online: false, username: bot?.username || null };
  }
  const pos = bot.entity.position;
  const dim = (bot.game.dimension || 'overworld').replace('minecraft:', '');
  const tod = bot.time?.timeOfDay ?? 0;

  const inv = new Map();
  for (const it of bot.inventory.items()) inv.set(it.name, (inv.get(it.name) || 0) + it.count);

  const players = [];
  const hostile = [];
  const passive = [];
  const drops = [];
  for (const p of Object.values(bot.players)) {
    if (p.username !== bot.username && p.entity) {
      players.push({ name: p.username, distance: round1(p.entity.position.distanceTo(pos)) });
    }
  }
  for (const e of Object.values(bot.entities)) {
    if (e === bot.entity || !e.position) continue;
    const d = e.position.distanceTo(pos);
    if (d > 40) continue;
    const label = e.type === 'player' ? e.username : e.displayName || e.name || e.type;
    const item = { name: label, distance: round1(d) };
    if (e.kind === 'Hostile mobs') hostile.push(item);
    else if (e.kind === 'Passive mobs') passive.push(item);
    else if (e.name === 'item' || e.type === 'orb') drops.push(item);
  }
  const byDist = (a, b) => a.distance - b.distance;
  hostile.sort(byDist);
  passive.sort(byDist);
  drops.sort(byDist);
  players.sort(byDist);

  const blockBelow = bot.blockAt(pos.offset(0, -1, 0));

  return {
    online: true,
    username: bot.username,
    gameMode: bot.game.gameMode,
    position: { x: round1(pos.x), y: round1(pos.y), z: round1(pos.z) },
    dimension: dim,
    health: bot.health ?? null,
    food: bot.food ?? null,
    oxygen: bot.oxygenLevel ?? null,
    timeOfDay: tod,
    isNight: tod > 13000 && tod < 23000,
    weather: bot.thunderState > 0 ? '雷雨' : bot.rainState > 0 ? '下雨' : '晴',
    standingOn: blockBelow?.name || null,
    held: bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null,
    inventory: [...inv.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
    inventorySlots: bot.inventory.items().length,
    players,
    hostile,
    passive,
    drops,
    entityCount: Object.keys(bot.entities).length
  };
}

function round1(n) {
  return Math.round(n * 10) / 10;
}
