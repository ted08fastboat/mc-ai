// 游戏协议里的玩家延迟和主机 TCP 指标分别采集。代理转发时，两者未必一一对应。
import { isIP } from 'node:net'
import { run } from './sysctl.js'

const HISTORY_MS = 10 * 60_000
const STALE_MS = 95_000

// 只在收到实际的 TAB 延迟更新时记一个点。不能用快照的发送频率代替采样频率。
export function watchLatency(bot, now = Date.now) {
  const samples = new Map()
  bot.on('playerLeft', p => samples.delete(p.uuid))
  bot._client.on('player_info', packet => {
    const action = packet.action
    const add = action === 'add_player' || action?.add_player
    if (!add && action !== 'update_latency' && !action?.update_latency) return
    const at = now()
    for (const item of packet.data ?? []) {
      const id = item.uuid
      const ms = item.latency ?? item.ping
      if (!id) continue
      if (add) samples.delete(id)
      // 进服时服务器常以 0 初始化。稍后单独上报的 0 是合法读数。
      if (!Number.isSafeInteger(ms) || ms < 0 || (add && ms === 0)) continue
      const history = samples.get(id) ?? []
      history.push({ at, ms })
      samples.set(id, history.slice(-24))
    }
  })
  return function tabList() {
    const at = now()
    return Object.values(bot.players ?? {}).filter(p => p?.username).map(p => {
      const history = (samples.get(p.uuid) ?? []).filter(x => x.at >= at - HISTORY_MS)
      const latest = history.at(-1)
      return {
        name:p.username,
        mode:Number.isInteger(p.gamemode) ? p.gamemode : null,
        ping:latest && at - latest.at <= STALE_MS ? latest.ms : null,
        sampledAt:latest?.at ?? null, history
      }
    })
  }
}

export function parseTickQuery(text) {
  const clean = String(text).replace(/\x1b\[[0-9;]*m/g, '')
  const avg = clean.match(/(?:average time per tick|average tick time)\s*:\s*(\d+(?:\.\d+)?)\s*ms/i)
  if (!avg) return null
  const num = re => { const m = clean.match(re); return m ? Number(m[1]) : null }
  return {
    average:Number(avg[1]),
    budget:num(/target\s*:\s*([\d.]+)\s*ms/i),
    rate:num(/target tick rate\s*:\s*([\d.]+)/i),
    p95:num(/P95\s*:\s*([\d.]+)\s*ms/i),
    p99:num(/P99\s*:\s*([\d.]+)\s*ms/i),
    count:num(/sample\s*:\s*(\d+)/i),
    frozen:/\bfrozen\b/i.test(clean)
  }
}

// ss -HntieO state established 只查看游戏监听端口。跳过回环连接（例如本机机器人）。
// 只在内存里用内核 socket 标识关联计数器。返回值不包含地址、端口、进程或原始输出。
export function parseTcp(text) {
  const items = []
  for (const line of String(text).split('\n')) {
    const cols = line.trim().split(/\s+/)
    const peer = cols[0] === 'ESTAB' ? cols[4] : cols[3]
    if (!peer) continue
    const ip = peer.slice(0,peer.lastIndexOf(':')).replace(/^\[|\]$/g,'').split('%')[0].replace(/^::ffff:/i,'')
    const family = isIP(ip)
    if (!family || ip.startsWith('127.') || ip === '::1') continue
    const id = line.match(/\bsk:([0-9a-f]+)\b/i)?.[1] || line.match(/\bino:(\d+)/)?.[1]
    const rtt = line.match(/(?:^|\s)rtt:(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)/)
    if (!id || id === '0' || !rtt) continue
    const sent = line.match(/\bbytes_sent:(\d+)/)
    const retr = line.match(/\bbytes_retrans:(\d+)/)
    items.push({id,family,rtt:Number(rtt[1]),variation:Number(rtt[2]),
      sent:sent ? Number(sent[1]) : null, retrans:retr ? Number(retr[1]) : 0})
  }
  return items
}

export function createLinkWindow() {
  let previous = new Map(), sequence = 0
  return function sample(items, at) {
    const active = new Map()
    const links = []
    for (const item of items ?? []) {
      const { id, family, rtt, variation, sent, retrans } = item
      const old = previous.get(id)
      const last = old?.points.at(-1)
      const reset = !last || at <= last.at || at - last.at > 18_000 ||
        last.sent == null || sent == null || sent < last.sent || retrans < last.retrans
      const slot = old?.slot ?? ++sequence
      const points = reset ? [] : old.points.filter(x => x.at >= at - 60_000)
      points.push({ at, sent, retrans })
      active.set(id, {slot,points})
      const first = points[0]
      const bytes = sent == null ? 0 : sent - first.sent
      const repeated = retrans - first.retrans
      links.push({slot,family,rtt,variation,span:at-first.at,bytes,repeated,
        retransPct: bytes > 0 ? Math.round(1000*repeated/bytes)/10 : null})
    }
    previous = active
    return items == null ? null : links.sort((a,b) => a.slot-b.slot)
  }
}

// 同一轮询只有一份监测结果，与查看者数量无关。任一命令不可用不影响玩家列表。
export function createMonitor({container, port, execute = run, now = Date.now}) {
  const links = createLinkWindow()
  const gamePort = Number(port)
  const opts = { timeout:3500, maxBuffer:512 * 1024 }
  let started
  return async function measure(startedAt) {
    if (startedAt !== started) {
      links(null, now())
      started = startedAt
    }
    const [tick, tcp] = await Promise.allSettled([
      execute('docker',['exec', container, 'rcon-cli', 'tick query'], opts),
      Number.isInteger(gamePort) && gamePort > 0 && gamePort <= 65535
        ? execute('ss',['-HntieO','state','established','( sport = :' + gamePort + ' )'], opts)
        : null
    ])
    const at = now()
    return {
      at,
      tick:tick.value?.ok ? parseTickQuery(tick.value.stdout) : null,
      links:links(tcp.value?.ok ? parseTcp(tcp.value.stdout) : null, at)
    }
  }
}
