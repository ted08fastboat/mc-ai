// 将新密码通过标准输入提供。首次运行创建账号，重置需显式指定 --reset 并重启面板。
import fs from 'node:fs'
import { adminFile, createRecord, writeRecord } from '../src/auth.js'
if (fs.existsSync(adminFile) && !process.argv.includes('--reset')) throw Error('管理员已存在')
if (process.stdin.isTTY) throw Error('请通过标准输入提供密码，避免终端回显')
let data = ''
for await (const chunk of process.stdin) data += chunk
writeRecord(await createRecord(data.replace(/\r?\n$/, '')))
console.log('管理员 admin 已配置。请启动或重启面板。')
