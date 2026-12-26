import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'

const base = 'http://127.0.0.1:8000'
const password = process.env.TEST_SECRET
const account = { username: 'operator', password }
async function call(path, body, token) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers,
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(4000) })
  assert.equal(res.status, 200, path)
  return res.json()
}
for (let i = 0; i < 50; i++) {
  if (await call('/healthz').catch(() => null)) break
  await pause(100)
}
const first = process.env.PHASE === 'setup'
assert.equal((await call('/setup/status')).needs_setup, first)
if (first) await call('/setup/init', { ...account, confirm_password: password })
const { access_token: token } = await call('/auth/login', account)
const upstream = http.createServer((req, res) => {
  req.resume()
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end('{"choices":[{"index":0,"message":{"role":"assistant","content":"好"},"finish_reason":"stop"}]}')
})
upstream.listen(18453, '127.0.0.1')
await once(upstream, 'listening')
try {
  if (first) await call('/v1/api_config/update', { preferences: {
    log_retention_mode: 'auto_delete', log_retention_days: 1, log_retention_run_at: new Date().toISOString().slice(11, 16),
  }, providers: [{
    provider: "测试's", api: [password], engine: 'openai', model: ['demo'], base_url: 'http://127.0.0.1:18453/v1',
  }] }, token)
  const catalog = await call('/v1/models', undefined, token)
  assert(catalog.data.some(item => item.id === 'demo'))
  const reply = await call('/v1/chat/completions', { model: 'demo', messages: [{ role: 'user', content: 'hi' }] }, token)
  assert.equal(reply.choices[0].message.content, '好')
  const logs = await call('/v1/logs', undefined, token)
  assert.equal(logs.total, first ? 1 : 2)
  assert(JSON.stringify(logs).includes("测试's"))
  assert(!JSON.stringify(logs).includes(password))
} finally {
  upstream.closeAllConnections()
  upstream.close()
}
