import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Script } from 'node:vm'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fs from 'node:fs'
import WebSocket from 'ws'
import { createAuth, createRecord, writeRecord } from '../src/auth.js'
import { createWebUI } from '../src/webui.js'
import { createPoller } from '../src/poll.js'

test('未登录、会话、来源检查、改密、失效、退出与登录限速', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(),'mcai-test-'))
  const file = join(dir,'admin.json')
  let clock = Date.now()
  const password = 'local-test-unavailable-in-production'
  const newPassword = password + 'changed'
  assert.throws(() => createAuth({file}))
  writeRecord(await createRecord(password),file)
  const auth = createAuth({ file, now: () => clock })
  const monitors = []
  const ui = createWebUI({ auth, onPresence:(v,m) => monitors.push([v,m]), cfg:{web:{host:'127.0.0.1', port:0}}, log(){}, getState:()=>({}),
    actions:{skillList:()=>[], getSafeConfig:()=>({}),players:{detail:async name=>({name,health:20})},updater:{currentJob:()=>({running:false})}} })
  t.after(() => { ui.close(); fs.rmSync(dir,{recursive:true,force:true}) })
  await once(ui.server, 'listening')
  const base = 'http://127.0.0.1:' + ui.server.address().port
  const get = (p,cookie='') => fetch(base + p,{headers:{cookie},redirect:'manual'})
  const post = (p,data,cookie='',origin=base) => fetch(base+p,{method:'POST',
    headers:{origin,cookie,'Content-Type':'application/json'}, body:JSON.stringify(data)})
  const login = async pwd => {
    const r = await post('/auth/login',{username:'admin',password:pwd})
    assert.equal(r.status,200)
    const cookie = r.headers.get('set-cookie')
    assert.match(cookie,/HttpOnly; SameSite=Strict/)
    return cookie.split(';')[0]
  }
  assert.equal((await get('/')).status,303)
  assert.equal((await get('/account')).status,303)
  const signIn = await get('/login')
  assert.equal(signIn.status,200)
  const loginPage = await signIn.text()
  assert.match(loginPage,/autocomplete="current-password"/)
  assert.doesNotMatch(loginPage,/id="chatlog"/)
  assert.equal((await get('/api/update/job')).status,401)
  assert.equal((await get('/api/players/detail?name=River')).status,401)
  assert.equal((await get('/mc-ai.fpk')).status,401)
  assert.equal((await post('/auth/login',{username:'admin',password},'','http://invalid.test')).status,403)
  const cookie = await login(password)
  assert.equal((await get('/api/update/job',cookie)).status,200)
  const status = await get('/api/players/detail?name=River',cookie)
  assert.deepEqual(await status.json(),{ok:true,detail:{name:'River',health:20}})
  const panel = await get('/?tab=system&view=update',cookie)
  assert.equal(panel.status,200)
  assert.equal(panel.headers.get('cache-control'),'no-store')
  const html = await panel.text()
  assert.match(html,/id="chatlog"/)
  assert.match(html,/id="btn-stop"/)
  assert.match(html,/id="up-auto"/)
  assert.equal(await (await get('/account',cookie)).text(),loginPage)
  for (const page of [loginPage,html]) {
    const ids = [...page.matchAll(/\sid="([^"]+)"/g)].map(m => m[1])
    assert.equal(ids.length,new Set(ids).size,'页面内的 id 必须唯一')
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    assert.ok(scripts.length)
    for (const [,source] of scripts) new Script(source)
  }
  const socket = (token,origin=base) => new WebSocket(base.replace('http','ws')+'/ws',{headers:{cookie:token,origin}})
  for (const ws of [socket(''),socket(cookie,'http://invalid.test')]) {
    const [e] = await once(ws,'error')
    assert.match(e.message,/403/)
  }
  const ws = socket(cookie)
  const [data] = await once(ws,'message')
  assert.equal(JSON.parse(data).type,'hello')
  assert.deepEqual(monitors.at(-1),[true,false])
  async function view(visible,monitor) {
    const message = once(ws,'message')
    ws.send(JSON.stringify({type:'visibility',visible,monitor}))
    ws.send(JSON.stringify({type:'ping'}))
    await message
    assert.deepEqual(monitors.at(-1),[visible,visible && monitor])
  }
  await view(true,true)
  await view(false,true)
  await view(true,false)
  const closed = once(ws,'close')
  assert.equal((await post('/auth/password',{password,newPassword},cookie)).status,200)
  assert.equal((await closed)[0],4001)
  assert.equal((await get('/auth/session',cookie)).status,401)
  const after = await login(newPassword)
  assert.equal((await post('/auth/logout',{},after)).status,200)
  assert.equal((await get('/auth/session',after)).status,401)
  const fresh = await login(newPassword)
  clock += 13*3600_000
  assert.equal((await get('/auth/session',fresh)).status,401)
  for (let i=0;i<7;i++) {
    const r = await post('/auth/login',{username:'admin',password})
    assert.equal(r.status,i===6?429:401)
  }
})

test('后台不查玩家，可见时刷新，不重叠，离开后恢复慢速',async () => {
  const seen = []
  let next, wait, release
  const p = createPoller({
    read: async visible => { seen.push(visible); if (wait) await wait },
    timers: { clearTimeout(){ next=null }, setTimeout(fn,ms){ next={fn,ms};return next } }
  })
  await p.start()
  assert.deepEqual(seen,[false])
  assert.equal(next.ms,60000)
  await p.presence(true)
  assert.equal(next.ms,5000)
  wait = new Promise(r=>{release=r})
  const round = next.fn()
  const repeat = p.poll()
  assert.deepEqual(seen,[false,true,true])
  release()
  await Promise.all([round,repeat])
  assert.deepEqual(seen,[false,true,true,true])
  p.presence(false)
  assert.equal(next.ms,60000)
  await next.fn()
  assert.equal(seen.at(-1),false)
  p.stop()
  assert.equal(next,null)
})
