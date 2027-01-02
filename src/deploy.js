import { buildRunArgs, verifyRebuild } from './container.js'
import { onlyBotOrEmpty, policy, inWindow } from './update-policy.js'

// 所有 Docker 调用通过注入的 run 执行，便于无容器测试停服、重建及回滚。
export async function deployRelease({
  ci, version, auto, botVersion, run, worlds, sysctl, getConfig, saveConfig, inspect,
  botState, stopBot, startBot, checkBot, stage, phase, log, progress
}) {
  const container = ci.container
  const originalVersion = getConfig().server.version
  const name = await worlds.getLevelName()
  const bound = getConfig().panel?.worldBots?.[name] !== false
  if (!ci.running) throw Error('请先启动服务器，确认当前存档可用后再更新')
  if (bound && !botVersion) throw Error('目标版本与当前机器人不兼容，请先解除这个世界的机器人绑定')
  const args = buildRunArgs(ci.raw, { name: container, env: { VERSION:version }, createOnly:true })
  const existing = botState()
  const resume = bound && (existing.running || getConfig().panel?.autoStartBot !== false)
  async function gate(parked) {
    if (!auto) return
    const settings = policy(getConfig().panel?.autoUpdate)
    if (!settings.enabled || !settings.install || !inWindow(settings)) throw Error('已离开自动安装时段')
    const bot = botState()
    if (!parked && (bot.busy || bot.queue || (bound && !bot.online))) throw Error('机器人忙碌或尚未进服')
    const players = await sysctl.players()
    if (!onlyBotOrEmpty(players, !parked && bot.online ? bot.username : null))
      throw Error('玩家在线或无法确认在线名单')
  }
  await gate(false)
  const priorName = container + '.bak-' + Date.now()
  let renamed = false, created = false, attemptedStart = false, stopped = false, parked = false
  let snapshot, backup, changedConfig = false, changedFiles = false
  const docker = async (argv, label, timeout = 120000) => {
    const reply = await run('docker',argv,{timeout})
    if (!reply.ok) throw Error(label + '失败，请检查 Docker 日志')
    return reply
  }
  const refreshBot = async check => {
    if (!resume) return
    startBot()
    if (check) await checkBot()
  }
  const prepared = await stage()
  try {
    await gate(false)
    if ((await inspect()).raw?.Id !== ci.raw.Id) throw Error('原容器已发生变化，已取消更新')
    phase('stop', '正在保存世界并关闭服务器')
    parked = true
    await stopBot()
    await gate(true)
    await sysctl.stopServer()
    stopped = true
    const down = await inspect()
    if (!down.exists || down.running || down.raw.Id !== ci.raw.Id) throw Error('无法确认原容器已停服')
    if (await worlds.getLevelName() !== name) throw Error('存档在准备期间发生变化')
    phase('backup','正在备份并校验世界、配置和模组')
    backup = await worlds.backupWorld(name, {tag:'pre-update-' + version})
    if (!backup?.size || (await worlds.inspectBackup(backup.file)).top !== name)
      throw Error('世界备份未通过校验')
    snapshot = await worlds.snapshotUpdateFiles()
    progress({ backupFile:backup.file, snapshot, priorName })
    phase('via','正在应用已校验的模组')
    changedFiles = true
    await prepared.apply()
    phase('recreate','正在重建并核对数据卷')
    await docker(['rename',container,priorName],'保留原容器')
    renamed = true
    await docker(args,'创建新容器',600000)
    created = true
    const candidate = await inspect()
    if (!candidate.exists || candidate.version !== version || candidate.running) throw Error('重建版本或状态不符')
    verifyRebuild(ci.raw,candidate.raw)
    phase('starting','等待新服务器和 RCON 就绪')
    attemptedStart = true
    await docker(['start',container],'启动新容器')
    if (!await sysctl.waitReady({ timeoutMs:360000 })) throw Error('新服务器未能就绪')
    if (await worlds.getLevelName() !== name) throw Error('新服务器的当前存档不符')
    if (botVersion && botVersion !== originalVersion) {
      const cfg = structuredClone(getConfig())
      cfg.server.version = botVersion
      saveConfig(cfg)
      changedConfig = true
    }
    if (resume) phase('verify','正在确认机器人连续在线 60 秒')
    await refreshBot(true)
    const live = await inspect()
    if (!live.running || live.raw.Id !== candidate.raw.Id || !await sysctl.players() || await worlds.getLevelName() !== name)
      throw Error('更新后复核容器、存档或 RCON 失败')
    return { backupFile:backup.file, snapshot, priorName, botVersion, verifiedBot:resume, mods:prepared.names }
  } catch (err) {
    if (!parked) throw err
    phase('rollback','更新未完成，正在恢复旧环境')
    try {
      if (created) {
        await stopBot()
        const failed = await inspect()
        if (failed.running) await sysctl.stopServer()
        await docker(['rm',container],'移除已停止的候选容器')
      }
      if (renamed) await docker(['rename',priorName,container],'恢复原容器名称')
      if (stopped) {
        const old = await inspect()
        if (!old.exists || old.raw.Id !== ci.raw.Id || old.running) throw Error('原容器状态不符，未覆盖数据')
        if (attemptedStart) await worlds.restoreBackup(backup.file)
        if (changedFiles) await worlds.restoreUpdateFiles(snapshot)
        if (changedConfig) {
          const cfg = structuredClone(getConfig())
          cfg.server.version = originalVersion
          saveConfig(cfg)
        }
        await sysctl.startServer()
        if (!await sysctl.waitReady({ timeoutMs:240000 }) || await worlds.getLevelName() !== name)
          throw Error('原服务或存档尚未就绪')
      }
      if (existing.running && bound) await refreshBot(stopped && existing.online)
      log(stopped ? '已恢复旧版本、存档并核验运行状态' : '已取消更新，未修改存档')
      err.recovered = true
    } catch (recovery) {
      const failure = Error(err.message + '。自动恢复未完成，请人工检查。' + recovery.message)
      failure.recoveryRequired = true
      throw failure
    }
    throw err
  } finally { await prepared.cleanup().catch(e => log('清理更新缓存失败 ' + e.message)) }
}
