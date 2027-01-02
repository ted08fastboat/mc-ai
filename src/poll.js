// 服务状态查询只允许一轮在途。无人查看时不查询玩家列表。
export function createPoller({ read, activeMs = 5000, idleMs = 60000, timers = globalThis, onError = () => {} }) {
  let visible = false, current = null, timer = null, stopped = true, refresh = false
  function schedule() {
    timers.clearTimeout(timer)
    if (!stopped) timer = timers.setTimeout(() => poll(false), visible ? activeMs : idleMs)
  }
  function poll(force = true) {
    if (stopped) return Promise.resolve()
    timers.clearTimeout(timer)
    if (current) {
      if (force) refresh = true
      return current
    }
    current = (async () => {
      do {
        refresh = false
        try { await read(visible || force) } catch (e) { onError(e) }
        force = refresh
      } while (refresh && !stopped)
    })().finally(() => { current = null; schedule() })
    return current
  }
  return {
    start() { stopped = false; return poll(false) },
    stop() { stopped = true; timers.clearTimeout(timer) },
    presence(next) {
      if (visible === next) return
      visible = next
      if (visible) return poll()
      if (!current) schedule()
    },
    poll
  }
}
