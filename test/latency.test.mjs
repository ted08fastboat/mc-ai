import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createPlayers, parsePlayerDetail } from '../src/players.js'
import { watchLatency, parseTickQuery, parseTcp, createLinkWindow, createMonitor } from '../src/latency.js'

test('玩家不在机器人视野内时仍收集 TAB 延迟，区别尚未测量、零毫秒与过期读数', () => {
  let time = 1000
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  const p = {uuid:'a',username:'River',gamemode:0}
  bot.players = {River:p}
  const list = watchLatency(bot, () => time)
  function update(ms, add = false) {
    bot._client.emit('player_info', {action:{add_player:add,update_latency:true},data:[{uuid:'a',latency:ms}]})
  }
  update(0,true)
  assert.equal(list()[0].ping,null)
  update(0)
  assert.equal(list()[0].ping,0)
  time += 30000
  update(84)
  update(-1)
  assert.deepEqual(list()[0].history,[{at:1000,ms:0},{at:31000,ms:84}])
  assert.equal(list()[0].ping,84)
  time += 96000
  assert.equal(list()[0].ping,null)
  assert.equal(list()[0].sampledAt,31000)
  bot.emit('playerLeft',p)
  assert.equal(list()[0].history.length,0)
  update(118,true)
  assert.equal(list()[0].ping,118)
  time += 601000
  assert.equal(list()[0].history.length,0)
})

test('旧版 TAB 事件和其他玩家互不干扰，不将快照刷新当成新测量', () => {
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.players = {A:{username:'A',uuid:'a'},B:{username:'B',uuid:'b'}}
  const list = watchLatency(bot)
  bot._client.emit('player_info',{action:'update_latency',data:[{uuid:'b',ping:33}]})
  bot._client.emit('player_info',{action:'update_gamemode',data:[{uuid:'a',ping:2}]})
  assert.deepEqual(list().map(x=>x.ping),[null,33])
  assert.equal(list()[1].history.length,1)
})

const tick = 'The game is running normallyTarget tick rate: 20.0 per second.\n\x1b[0mAverage time per tick: 21.1ms (Target: 50.0ms)Percentiles: P50: 22.1ms P95: 30.6ms P99: 38.8ms. Sample: 100'
test('解析原版 tick query，不把目标速率当成实测 TPS', () => {
  assert.deepEqual(parseTickQuery(tick),{average:21.1,budget:50,rate:20,p95:30.6,p99:38.8,count:100,frozen:false})
  assert.equal(parseTickQuery('Unknown command'),null)
  assert.equal(parseTickQuery('Average time per tick: 7ms').p95,null)
})

const socket = '0 0 [2001:db8::1]:25565 [2001:db8::2]:2222 ino:722 sk:a14 cgroup:/docker rtt:76.5/9.42 bytes_sent:142000 bytes_retrans:22500 bbr:(bw:690000bps,mrtt:21.1) minrtt:59.5'
test('按连接增量计算滚动重传字节占比，排除回环，不输出网络地址或内核标识', () => {
  const input = [socket,socket.replace('2001:db8::2','::1'),socket.replace('[2001:db8::2]','127.0.0.1')].join('\n')
  const parsed = parseTcp(input)
  assert.equal(parsed.length,1)
  assert.equal(parsed[0].rtt,76.5)
  const read = createLinkWindow()
  const [first] = read(parsed,0)
  assert.equal(first.retransPct,null)
  const [second] = read([{...parsed[0],sent:242000,retrans:37500}],5000)
  assert.equal(second.retransPct,15)
  assert.equal(second.family,6)
  assert.equal(second.repeated,15000)
  assert.doesNotMatch(JSON.stringify(second),/a14|2001:db8|2222|722|docker/)
  assert.equal(read(parsed,10000)[0].retransPct,null)
  assert.equal(read(parsed,32000)[0].retransPct,null)
  read([],33000)
  assert.notEqual(read(parsed,34000)[0].slot,first.slot)
})

test('不把断开的连接、旧窗口或计数器缺失当成零重传', () => {
  const next = createLinkWindow()
  const conn = parseTcp(socket)[0]
  let result
  for (let i=0;i<=16;i++) {
    result = next([{...conn,sent:10000*i,retrans:i<=2?i*1000:2000}],5000*i)[0]
  }
  assert.equal(result.span,60000)
  assert.equal(result.retransPct,0)
  assert.equal(next([{...conn,sent:null}],85000)[0].retransPct,null)
  assert.equal(next(null,90000),null)
})

test('主机没有 ss 或不支持 tick query 时独立降级，端口过滤由配置决定',async () => {
  const execute = async (file,args) => {
    if (file==='ss') {
      assert.equal(args.at(-1),'( sport = :25566 )')
      return {ok:true,stdout:socket}
    }
    return {ok:false}
  }
  const measure = createMonitor({container:'demo',port:25566,execute})
  const m = await measure('start')
  assert.equal(m.tick,null)
  assert.equal(m.links.length,1)
  const other = await createMonitor({container:'demo',port:25565,execute:async file=>{
    if (file==='ss') throw Error('ENOENT')
    return {ok:true,stdout:tick}
  }})('start')
  assert.equal(other.links,null)
  assert.equal(other.tick.average,21.1)
})

const fields = ['Health 18.125f','foodLevel 16','XpLevel 9','Dimension "minecraft:the_end"','Pos [-25.72d, 59.0d, 0.002d]','playerGameType 1']
const detail = fields.map(k=>k.replace(' ',' River has the following entity data: ')).join('\n')
test('角色快照只读取白名单字段，查询合并且校验玩家名',async () => {
  let count=0
  const players = createPlayers({container:'demo',execute:async (file,args) => {
    assert.equal(file,'docker')
    assert.equal(args.at(-1),'River')
    assert.doesNotMatch(args[4],/River/)
    ++count
    return {ok:true,stdout:detail}
  }})
  await assert.rejects(players.detail('bad name'))
  await assert.rejects(players.detail('@a'))
  assert.equal(count,0)
  const [a,b] = await Promise.all([players.detail('River'),players.detail('River')])
  assert.equal(count,1)
  assert.deepEqual(a,b)
  assert.deepEqual(a.position,[-25.7,59,0])
  assert.equal(a.health,18.125)
  assert.equal(a.dimension,'the_end')
  assert.equal(a.level,9)
  assert.equal(a.food,16)
  assert.equal(a.mode,1)
  assert.throws(()=>parsePlayerDetail(detail,'Other'),/玩家/)
  assert.throws(()=>parsePlayerDetail('No entity was found','River'),/玩家/)
})
