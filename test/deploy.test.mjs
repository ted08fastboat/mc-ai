import test from 'node:test'
import assert from 'node:assert/strict'
import { deployRelease } from '../src/deploy.js'
import { buildRunArgs,verifyRebuild } from '../src/container.js'
import { policy,inWindow,onlyBotOrEmpty,newerRelease,waitForBot } from '../src/update-policy.js'

const raw = {
  Config:{Image:'demo-image',Env:['VERSION=old','TYPE=FABRIC']},
  Id:'original',
  HostConfig:{ Binds:null, Memory:8*1024**3, Mounts:[{Type:'volume',Source:'demo-data',Target:'/data'}] },
  Mounts:[{Type:'volume',Name:'demo-data',Destination:'/data',Source:'/volumes/demo-data/_data',RW:true}]
}
test('重建保留卷、内存与端口，数据卷变化时中止',()=>{
  const opts = buildRunArgs(raw,{name:'test',env:{VERSION:'new'},createOnly:true})
  assert.equal(opts[0],'create')
  assert.ok(opts.includes('type=volume,src=demo-data,dst=/data'))
  assert.ok(opts.includes(String(8*1024**3)))
  assert.ok(opts.includes('VERSION=new'))
  assert.ok(!opts.includes('VERSION=old'))
  assert.throws(()=>verifyRebuild(raw,{...raw,Mounts:[]}))
  assert.throws(()=>verifyRebuild(raw,{...raw,HostConfig:{Memory:0}}))
  assert.throws(()=>buildRunArgs({...raw,Mounts:[],HostConfig:{}}))
  const direct=structuredClone(raw)
  direct.HostConfig.Binds=['demo-data:/data']
  direct.HostConfig.PortBindings={'25565/tcp':[{HostIp:'::1',HostPort:'25565'}]}
  const args=buildRunArgs(direct)
  assert.equal(args.filter(x=>x.includes('/data')).length,1)
  assert.ok(args.includes('[::1]:25565:25565/tcp'))
})
test('检查与安装分离、跨夜维护、未知玩家、缓存和降级保护',()=>{
  assert.equal(policy({enabled:true}).install,true)
  assert.equal(policy({enabled:true,install:false}).install,false)
  assert.equal(policy({}).install,false)
  assert.equal(inWindow(policy(),3),true)
  assert.equal(inWindow(policy(),5),false)
  assert.equal(inWindow({startHour:23,endHour:2},0),true)
  assert.equal(onlyBotOrEmpty(null,'a'),false)
  assert.equal(onlyBotOrEmpty({online:1,names:[]},'a'),false)
  assert.equal(onlyBotOrEmpty({online:1,names:['b']},'a'),false)
  assert.equal(onlyBotOrEmpty({online:1,names:['a']},'a'),true)
  const m={latest:'2',versions:[{id:'2'},{id:'1'}]}
  assert.ok(newerRelease(m,'1','2'))
  assert.ok(!newerRelease(m,'2','1'))
  assert.ok(!newerRelease({...m,stale:true},'1','2'))
  assert.ok(!newerRelease(m,'LATEST','2'))
})
test('稳定时间在断线后重新计时，过期状态不能通过',async()=>{
  let clock=0
  const opts={stableMs:3000,timeoutMs:10000,now:()=>clock,wait:async ms=>{clock+=ms}}
  await waitForBot(()=>({at:clock,online:clock!==2000,generation:1}),opts)
  assert.equal(clock,6000)
  await assert.rejects(waitForBot(()=>({online:true,at:0}),opts),/稳定在线/)
})
function fixture() {
  const steps=[]
  let cfg={server:{version:'oldBot'},panel:{worldBots:{}}}
  const ci={exists:true,running:true,raw,container:'test',version:'old'}
  let instance={...ci}
  const events = n => {steps.push(n)}
  const context={
    ci,version:'new',auto:false,botVersion:'newBot',inspect:async()=>instance,
    getConfig:()=>cfg,saveConfig:next=>{events('cfg '+next.server.version);cfg=next},
    botState:()=>({running:true,online:true,username:'demo'}),
    stopBot:async()=>events('park'),startBot:()=>events('resume'),checkBot:async()=>events('verify'),
    progress:()=>events('record'),log:()=>{},phase:()=>{},
    sysctl:{
      players:async()=>({online:0,names:[]}),
      stopServer:async()=>{events('stop');instance.running=false},
      waitReady:async()=>true,startServer:async()=>{events('restart');instance.running=true}
    },
    worlds:{getLevelName:async()=>'demo',backupWorld:async()=>{events('backup');return {file:'demo.tar.gz',size:300}},
      inspectBackup:async()=>({top:'demo'}),snapshotUpdateFiles:async()=>{events('snapshot');return 'snapshot'},
      restoreBackup:async()=>events('restore-world'),restoreUpdateFiles:async()=>events('restore-mods')},
    stage:async()=>({apply:async()=>events('apply'),cleanup:async()=>events('cleanup'),names:[]}),
    run:async (_,a)=>{
      events(a[0])
      if(a[0]==='create')instance={...ci,running:false,raw:{...raw,Id:'new-id'},version:'new'}
      if(a[0]==='start')instance.running=true
      if(a[0]==='rename' && a[2]==='test')instance={...ci,running:false}
      return {ok:true}
    }
  }
  return {context,steps}
}
test('先备份、再校验、启动、验证进服',async()=>{
  const {context,steps}=fixture()
  const r=await deployRelease(context)
  assert.ok(r.verifiedBot)
  assert.deepEqual(steps,['park','stop','backup','snapshot','record','apply','rename','create','start','cfg newBot','resume','verify','cleanup'])
})
test('停服失败不改文件，备份不完整不进入安装',async()=>{
  for (const mode of ['stop','backup']) {
    const {context,steps}=fixture()
    if(mode==='stop')context.sysctl.stopServer=async()=>{throw Error('stop')}
    else context.worlds.inspectBackup=async()=>({top:'wrong-world'})
    await assert.rejects(deployRelease(context))
    if(mode==='stop') assert.ok(!steps.includes('backup'))
    assert.ok(!steps.includes('apply'))
    assert.ok(!steps.includes('create'))
  }
})
test('进服验证失败恢复原容器、世界、模组和协议版本',async()=>{
  const {context,steps}=fixture()
  let attempts=0
  context.checkBot=async()=>{if(++attempts===1)throw Error('连接失败')}
  await assert.rejects(deployRelease(context),e=>e.recovered===true)
  assert.deepEqual(steps.slice(-8),['rm','rename','restore-world','restore-mods','cfg oldBot','restart','resume','cleanup'])
  assert.equal(context.getConfig().server.version,'oldBot')
  assert.equal(attempts,2)
})
test('未绑定机器人的世界更新后保持停用',async()=>{
  const {context,steps}=fixture()
  context.getConfig().panel.worldBots.demo=false
  await deployRelease(context)
  assert.ok(!steps.includes('resume') && !steps.includes('verify'))
})
test('回滚失败时阻止将失败标为已恢复',async()=>{
  const {context}=fixture()
  context.checkBot=async()=>{throw Error('进服失败')}
  context.worlds.restoreUpdateFiles=async()=>{throw Error('恢复失败')}
  await assert.rejects(deployRelease(context),e=>e.recoveryRequired===true && /人工检查/.test(e.message))
})
