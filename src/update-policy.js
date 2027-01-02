// 已有安装保留原来的定时开关，新装配置默认仅检查。
export function policy(config = {}) {
  const hour = (n, fallback) => Number.isInteger(n) && n >= 0 && n <= 23 ? n : fallback
  return {
    enabled: config.enabled !== false,
    install: config.install === undefined ? config.enabled === true : config.install === true,
    intervalHours: Math.min(720, Math.max(1, Number(config.intervalHours) || 24)),
    startHour: hour(config.startHour, 3), endHour: hour(config.endHour, 5)
  }
}
export function inWindow({startHour, endHour}, hour = new Date().getHours()) {
  if (startHour === endHour) return false
  return startHour < endHour ? hour >= startHour && hour < endHour : hour >= startHour || hour < endHour
}
export function onlyBotOrEmpty(players, onlineBot) {
  return !!players && Array.isArray(players.names) && players.names.length === players.online &&
    (players.online === 0 || (players.online === 1 && !!onlineBot && players.names[0] === onlineBot))
}
export function newerRelease(manifest, current, target) {
  const from = manifest.versions.findIndex(v => v.id === current)
  const to = manifest.versions.findIndex(v => v.id === target)
  return !manifest.stale && target === manifest.latest && from >= 0 && to >= 0 && to < from
}

// 必须是本轮生成的在线状态，进程存活、RCON 就绪都不能代替进服验证。
export async function waitForBot(read, {
  stableMs = 60000, timeoutMs = 150000, now = Date.now,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms))
} = {}) {
  const until = now() + timeoutMs
  let since = null, generation = null
  while (now() < until) {
    const state = read()
    if (state?.online && now() - state.at <= 4000) {
      if (generation !== state.generation || since === null) {
        generation = state.generation
        since = now()
      }
      if (now() - since >= stableMs) return true
    } else since = null
    await wait(1000)
  }
  throw Error('机器人未能稳定在线 60 秒')
}
