import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { Brain } from '../src/brain.js'
import { SKILLS } from '../src/skills.js'
import { LLM } from '../src/llm.js'
import { Vec3 } from 'vec3'

function fake(){
  const inventory = []
  return {username:'test',inventory:{items:()=>inventory},entity:{position:new Vec3(1,64,1)},
    entities:{},game:{dimension:'overworld'},players:{},registry:{itemsByName:{stick:{id:1,name:'stick'}}},
    blockAt:()=>null,pathfinder:{stop(){}},stopDigging(){},chat(){},inventoryData:inventory}
}
const makeBrain=(bot,chat,log=()=>{})=>new Brain({bot,cfg:{agent:{maxTaskSeconds:120,maxSteps:5},bot:{username:'test'}},
  events:{text:()=>''},llm:{chat},log})
const task={speaker:'demo',text:'test'}

test('按产出数量合成并核对实际入包',async()=>{
  const bot=fake()
  bot.recipesFor=(_id,_meta,count)=>{assert.equal(count,8);return [{result:{count:4}}]}
  bot.craft=async (_,n)=>{assert.equal(n,2);bot.inventoryData.push({name:'stick',type:1,count:8})}
  const skill=()=>SKILLS.craft.run({bot},{item:'stick',count:8})
  assert.match(await skill(),/×8.*2 批/)
  bot.craft=async()=>{}
  assert.match(await skill(),/未确认/)
})
test('同一掉落物不会重复计数，经验球不作物品',async()=>{
  const bot=fake()
  bot.entities[9]={id:9,name:'item',position:new Vec3(1,64,2)}
  bot.entities[10]={id:10,type:'orb',position:new Vec3(1,64,2)}
  let calls=0
  bot.pathfinder.goto=async()=>{if(++calls>1)throw Error('最多寻路一次')}
  assert.match(await SKILLS.pick_up_items.run({bot},{}),/未捡到/)
  assert.equal(calls,1)
  bot.pathfinder.goto=async()=>{bot.inventoryData.push({name:'stick',type:1,count:3})}
  assert.match(await SKILLS.pick_up_items.run({bot},{}),/stick ×3/)
})
test('中止跟随后旧动作不再发起寻路，手动动作互斥',async()=>{
  const bot=fake()
  bot.nearestEntity=()=>({username:'alex',type:'player',position:new Vec3(1,64,1)})
  let targets=0
  bot.pathfinder.setGoal=()=>{targets++}
  const b=makeBrain(bot)
  const p=b.runManual('follow_player',{player:'alex',duration_ms:1000})
  await wait(25)
  await assert.rejects(b.runManual('status'),/正在执行/)
  b.interrupt()
  await assert.rejects(p,/取消/)
  await wait(580)
  assert.equal(targets,1)
  for(let i=0;i<20;i++) await b.runManual('status')
  assert.equal(b.action,null)
  assert.equal(b._cancelWaiters?.size || 0,0)
})
test('超过任务时限的模型回复不会执行',async t=>{
  const bot=fake(), said=[]
  const real=Date.now
  let extra=0
  t.mock.method(Date,'now',()=>real()+extra)
  bot.chat=s=>said.push(s)
  const b=makeBrain(bot, async()=>{extra+=121000;return '{"skill":"chat","args":{"message":"late"}}'})
  await b.runTask(task)
  assert.equal(said.includes('late'),false)
  assert.equal(b.taskController,null)
})
test('两次失败后不再重复执行相同动作',async()=>{
  const bot=fake()
  let attempted=0
  bot.nearestEntity=()=>{attempted++;return null}
  const b=makeBrain(bot,async()=>'{"skill":"goto_player","args":{"player":"alex"}}')
  await b.runTask(task)
  assert.equal(attempted,2)
})
test('中断正在等待的模型响应，网络读取也会取消',async t=>{
  const bot=fake()
  const llm=new LLM({apiKey:'dummy',baseUrl:'http://localhost',timeoutMs:5000})
  let calls=0,aborted=false
  t.mock.method(globalThis,'fetch', async (_,opts)=>{
    calls++
    return {ok:true,text:()=>new Promise((resolve,reject)=>{
      opts.signal.addEventListener('abort',()=>{aborted=true;reject(opts.signal.reason)},{once:true})
    })}
  })
  const b=makeBrain(bot,llm.chat.bind(llm))
  const p=b.runTask(task)
  await wait(20)
  b.interrupt()
  await p
  assert.equal(calls,1)
  assert.equal(aborted,true)
})
test('永久性模型错误不重复扣请求次数',async t=>{
  const llm=new LLM({apiKey:'dummy',baseUrl:'http://localhost'})
  const stub=t.mock.method(globalThis,'fetch',async()=>({ok:false,status:401,text:async()=>''}))
  await assert.rejects(llm.chat([]),/401/)
  assert.equal(stub.mock.callCount(),1)
})

test('按背包规划原木到木棍的多步合成，不重复计算原料',async()=>{
  const bot=fake()
  const items=[null,{id:1,name:'stick'},{id:2,name:'oak_planks'},{id:3,name:'oak_log'}]
  bot.registry.items=items
  bot.inventoryData.push({type:3,name:'oak_log',count:1})
  const recipes=[
    null,{result:{id:1,count:4},delta:[{id:2,count:-2}]},
    {result:{id:2,count:4},delta:[{id:3,count:-1}]}
  ]
  bot.recipesAll=id=>recipes[id]?[recipes[id]]:[]
  bot.recipesFor=(id,meta,min)=>bot.inventoryData.find(x=>x.type===2)?.count>=min/2 ? [recipes[id]]:[]
  bot.craft=async(recipe,n)=>{
    const src=recipe.delta[0]
    bot.inventoryData.find(x=>x.type===src.id).count+=src.count*n
    bot.inventoryData.push({type:recipe.result.id,name:items[recipe.result.id].name,count:n*recipe.result.count})
  }
  const args={item:'stick',count:8}
  assert.match(await SKILLS.plan_craft.run({bot},args),/oak_planks ×4.*stick ×8.*材料齐全/)
  assert.equal(bot.inventoryData[0].count,1)
  assert.match(await SKILLS.craft.run({bot},args),/stick ×8/)
  assert.equal(bot.inventoryData[0].count,0)
  assert.equal(bot.inventoryData[1].count,0)
  assert.ok((await SKILLS.plan_craft.run({bot},args)).includes('还缺'))
})

test('Mineflayer 26.1 真配方，两个橡木原木足够在工作台制作一把木镐',async()=>{
  const {createRequire}=await import('node:module')
  const load=createRequire(import.meta.resolve('mineflayer'))
  const registry=load('prismarine-registry')('26.1')
  const Recipe=load('prismarine-recipe')(registry).Recipe
  const bot={registry,recipesAll:(id,m)=>Recipe.find(id,m),inventory:{items:()=>[{type:registry.itemsByName.oak_log.id,count:2}]}}
  const result=await SKILLS.plan_craft.run({bot},{item:'wooden_pickaxe',count:1})
  assert.match(result,/oak_planks.*stick.*wooden_pickaxe.*需要工作台.*材料齐全/)
})
