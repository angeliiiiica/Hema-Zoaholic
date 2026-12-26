// Run the D1 REST adapter against a transactional in-memory SQLite emulator.
// No vendor credentials or network are used.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const binary = resolve(process.env.ZOAHOLIC_BIN ?? join(root, 'target/zoaholic'))
const dir = await mkdtemp(join(tmpdir(), 'zoaholic-d1-'))
const secret = () => randomBytes(32).toString('hex')
const token = secret(), password = secret()
const db = new DatabaseSync(':memory:')
let conflict = false
const d1 = createServer(async (req, res) => {
  if (req.url === '/v1/chat/completions') {
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    return res.end('{"choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}]}')
  }
  assert.equal(req.url, '/accounts/test/d1/database/fixture/query')
  assert(req.headers.authorization === 'Bearer ' + token)
  let data = ''
  req.setEncoding('utf8')
  for await (const chunk of req) data += chunk
  const { batch } = JSON.parse(data)
  const result = []
  res.writeHead(200, { 'Content-Type': 'application/json' })
  db.exec('BEGIN')
  try {
    for (const { sql, params } of batch) {
      assert(!sql.includes(token) && !sql.includes(password), 'credentials must use bound parameters')
      const rows = db.prepare(sql).all(...params)
      result.push({ results: rows, success: true })
    }
    db.exec('COMMIT')
    res.end(JSON.stringify({ success: true, result }))
  } catch (error) {
    db.exec('ROLLBACK')
    if (!conflict) throw error
    res.end('{"success":false,"errors":[{"code":"conflict"}]}')
  }
})
let child, origin
async function start() {
  child = spawn(binary, [], { cwd: dir, env: {
    PATH: process.env.PATH, HOST: '127.0.0.1', PORT: '0', DB_TYPE: 'd1',
    D1_API_TOKEN: token, D1_ACCOUNT_ID: 'test', D1_DATABASE_ID: 'fixture',
    D1_API_BASE_URL: 'http://127.0.0.1:' + d1.address().port,
  }, stdio: ['ignore', 'ignore', 'pipe'] })
  await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('D1 startup timeout')), 9000)
    child.once('exit', () => { clearTimeout(timer); fail(new Error('early D1 startup failure')) })
    child.stderr.on('data', data => {
      assert(!String(data).includes(token))
      const addr = String(data).match(/127\.0\.0\.1:(\d+)/)
      if (addr) { origin = 'http://' + addr[0]; clearTimeout(timer); ok() }
    })
  })
}
async function stop() {
  if (child?.exitCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  await exited
}
async function api(path, body, key, status = 200) {
  const res = await fetch(origin + path, { method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) })
  assert.equal(res.status, status, path)
  return res.json()
}
try {
  d1.listen(0, '127.0.0.1')
  await once(d1, 'listening')
  await start()
  const { admin_api_key: key } = await api('/setup/init', { username: 'operator', password, confirm_password: password })
  const providers = [{ provider: 'native', api: [secret()], engine: 'openai',
    base_url: 'http://127.0.0.1:' + d1.address().port + '/v1', model: ['test-model'] }]
  const time = new Date().toISOString().slice(11, 16)
  db.prepare('INSERT INTO zh_requests(id,value) VALUES (?,?)').run(991, '{"id":991,"timestamp":1}')
  await api('/v1/api_config/update', { providers, preferences: {
    log_retention_mode: 'auto_delete', log_retention_days: 1, log_retention_run_at: time,
  } }, key)
  await api('/v1/chat/completions', { messages: [{ role: 'user', content: 'test' }], model: 'test-model' }, key)
  assert.equal((await api('/v1/logs', undefined, key)).total, 1)
  await stop()
  await start()
  const { access_token: jwt } = await api('/auth/login', { username: 'operator', password })
  assert.equal((await api('/v1/models', undefined, jwt)).data[0].id, 'test-model')
  assert.equal((await api('/v1/logs', undefined, jwt)).total, 1)
  conflict = true
  db.exec('UPDATE zh_revision SET rev = rev + 1')
  await api('/v1/api_config/update', { preferences: { sentinel: true } }, jwt, 503)
  assert(!db.prepare("SELECT value FROM zh_state WHERE name='config'").get().value.includes('sentinel'))
  console.log('ok  D1 batch API emulator, scheduled cleanup, session, logs, optimistic concurrency and rollback')
} finally {
  await stop()
  d1.closeAllConnections()
  d1.close()
  db.close()
  await rm(dir, { recursive: true, force: true })
}
