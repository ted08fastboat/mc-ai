import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const derive = promisify(scrypt)
const lifetime = 12 * 60 * 60 * 1000
const cookieName = 'mcai_sid'
export const adminFile = fileURLToPath(new URL('../.mcai-private/admin.json', import.meta.url))
const digest = (password, salt) => derive(password, salt, 32, {
  N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024
})

export async function createRecord(password) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 128 || !password.trim())
    throw Error('密码长度应为 12 到 128 个字符')
  const salt = randomBytes(24).toString('hex')
  return { version: 1, salt, hash: (await digest(password, salt)).toString('hex') }
}

export function writeRecord(record, file = adminFile) {
  fs.mkdirSync(path.dirname(file), { mode: 0o700, recursive: true })
  const tmp = file + '.' + randomBytes(8).toString('hex')
  try {
    fs.writeFileSync(tmp, JSON.stringify(record) + '\n', { mode: 0o600, flag: 'wx', flush: true })
    fs.renameSync(tmp, file)
  } finally { fs.rmSync(tmp, { force: true }) }
}

export function sameOrigin(req) {
  const { origin, host } = req.headers
  if (!origin || !host) return false
  try {
    const url = new URL(origin)
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.host === host.toLowerCase() && url.origin === origin
  } catch { return false }
}

export function createAuth({ file = adminFile, now = Date.now } = {}) {
  let record
  try { record = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
  if (record?.version !== 1 || !/^[0-9a-f]{48}$/.test(record.salt) || !/^[0-9a-f]{64}$/.test(record.hash))
    throw Error('请先使用 tools/set-admin.mjs 配置控制台管理员密码')
  const sessions = new Map()
  const attempts = new Map()
  let pending = 0
  const prune = () => {
    for (const [sid, exp] of sessions) if (exp <= now()) sessions.delete(sid)
    for (const [ip, state] of attempts) if (state.until <= now()) attempts.delete(ip)
  }
  const session = req => {
    const sid = (req.headers.cookie || '').split(';').map(s => s.trim())
      .find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1)
    return sid && sessions.get(sid) > now() ? sid : null
  }
  function cookie(req, res, sid) {
    const secure = req.socket.encrypted || req.headers.origin?.startsWith('https://')
    res.setHeader('Set-Cookie', cookieName + '=' + sid + '; HttpOnly; SameSite=Strict; Path=/; Max-Age=' +
      (sid ? lifetime / 1000 : 0) + (secure ? '; Secure' : ''))
  }
  async function handle(req, res, route, readJson, json, revoke) {
    const reply = (status, error) => json(res, status, error ? { ok: false, error } : { ok: true })
    const sid = session(req)
    if (route === '/auth/session' && req.method === 'GET')
      return sid ? reply(200) : reply(401, '请登录')
    if (req.method !== 'POST' || !sameOrigin(req)) return reply(403, '请求来源不匹配')
    if (route === '/auth/logout') {
      if (sid) { sessions.delete(sid); revoke(sid) }
      cookie(req, res, '')
      return reply(200)
    }
    const changing = route === '/auth/password'
    if (!changing && route !== '/auth/login') return reply(404, '未找到操作')
    if (changing && !sid) return reply(401, '请登录')
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return reply(415, '请使用 JSON')
    let data
    try { data = await readJson(req, 4096) } catch { return reply(400, '请求格式错误') }
    prune()
    const ip = req.socket.remoteAddress || '-'
    const attempt = attempts.get(ip) || { n: 0, until: now() + 5 * 60000 }
    if (attempt.n >= 6 || pending >= 3 || (attempts.size >= 2048 && !attempts.has(ip))) {
      res.setHeader('Retry-After', Math.max(1, Math.ceil((attempt.until - now()) / 1000)))
      return reply(429, '尝试过于频繁，请稍后再试')
    }
    attempt.n++
    attempts.set(ip, attempt)
    const current = record
    pending++
    try {
      const pwd = typeof data?.password === 'string' && data.password.length <= 128 ? data.password : ''
      const check = await digest(pwd, current.salt)
      if (!timingSafeEqual(check, Buffer.from(current.hash, 'hex')) ||
          (!changing && data.username !== 'admin') || current !== record) return reply(401, '账号或密码错误')
      attempts.delete(ip)
      if (changing) {
        if (data.newPassword === pwd) return reply(400, '请使用不同的新密码')
        let next
        try { next = await createRecord(data.newPassword) } catch (e) { return reply(400, e.message) }
        if (record !== current || session(req) !== sid) return reply(401, '请重新登录')
        writeRecord(next, file)
        record = next
        sessions.clear()
        revoke(null)
        cookie(req, res, '')
        return reply(200)
      }
      if (sid) { sessions.delete(sid); revoke(sid) }
      while (sessions.size >= 32) {
        const oldest = sessions.keys().next().value
        sessions.delete(oldest)
        revoke(oldest)
      }
      const fresh = randomBytes(32).toString('hex')
      sessions.set(fresh, now() + lifetime)
      cookie(req, res, fresh)
      return reply(200)
    } finally { pending-- }
  }
  return { handle, session, valid: sid => sessions.get(sid) > now() }
}
