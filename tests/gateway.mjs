// Black-box tests. All network calls terminate on loopback. No live credentials.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const binary = resolve(process.env.ZOAHOLIC_BIN || join(root, 'target/zoaholic'))
const dir = await mkdtemp(join(tmpdir(), 'zoaholic-test-'))
const synthetic = () => randomBytes(24).toString('hex')
const localKey = synthetic(), upstreamKey = synthetic(), password = synthetic()
const sampleInput = 'test-input-' + synthetic()
const calls = []
const log = msg => process.stdout.write('  ok  ' + msg + '\n')
const json = (res, body, status = 200) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'X-Request-Id': 'upstream-fixture',
    'Set-Cookie': 'not-for-clients', 'X-API-Key': upstreamKey })
  res.end(JSON.stringify(body))
}
const answer = {
  id: 'chatcmpl-test', object: 'chat.completion', created: 1700000000, model: 'real',
  choices: [{ index: 0, message: { role: 'assistant', content: 'reply 猫' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
}
const msg = (text = sampleInput) => [{ role: 'user', content: text }]
function event(content, finish = null) {
  return 'data: ' + JSON.stringify({ id: 'chatcmpl-test', model: 'real', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { content }, finish_reason: finish }] }) + '\r\n\r\n'
}
const upstream = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const raw = Buffer.concat(chunks)
  const body = req.headers['content-type']?.startsWith('application/json') && raw.length ? JSON.parse(raw) : {}
  calls.push({ path: req.url, headers: req.headers, body, raw })
  if (req.url.endsWith('/models')) return json(res, { data: [{ id: 'remote-only' }] })
  if (req.url.endsWith('/api/usage/token')) return json(res, { data: { remainQuota: 50, usedQuota: 10 } })
  if (req.url.startsWith('/retry/')) return json(res, { error: { message: upstreamKey } }, 503)
  if (req.url.startsWith('/failure/')) return json(res, { error: { message: upstreamKey } }, 400)
  if (req.url.endsWith('/embeddings')) return json(res, { object: 'list', model: body.model, data: [{ embedding: [0.25, 0.75] }] })
  if (req.url.endsWith('/audio/speech')) {
    res.writeHead(200, { 'content-type': 'audio/mpeg' })
    return res.end(Buffer.from([0, 1, 0xfe, 0xff]))
  }
  if (req.url.endsWith('/audio/transcriptions')) return json(res, { text: 'ok' })
  if (req.url.endsWith('/messages')) return json(res, { id: 'msg-test', type: 'message', role: 'assistant',
    model: body.model, content: [{ type: 'text', text: 'from messages' }], stop_reason: 'end_turn',
    usage: { input_tokens: 5, output_tokens: 4 } })
  if (req.url.endsWith('/responses')) return json(res, { id: 'resp-test', object: 'response', status: 'completed',
    model: body.model, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'from responses' }] }],
    usage: { input_tokens: 3, output_tokens: 2 } })
  if (req.url.includes(':generateContent')) return json(res, {
    candidates: [{ content: { role: 'model', parts: [{ text: 'from gemini' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } })
  if (body.stream) {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (req.url.startsWith('/early/')) {
      return res.end('data: {"error":{"code":503,"message":"unavailable"}}\n\n')
    }
    const frame = Buffer.from(event('猫'))
    const n = frame.indexOf(Buffer.from('猫')) + 1
    res.write(frame.subarray(0, n))
    await delay(5)
    res.write(frame.subarray(n))
    if (req.url.startsWith('/late/')) {
      return res.end('data: {"error":{"code":500,"message":"' + upstreamKey + '"}}\n\n')
    }
    if (body.messages[0]?.content === 'hold') await hold
    res.write(event('!', 'stop'))
    res.write('data: {"id":"chatcmpl-test","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":5,"total_tokens":16}}\n\n')
    return res.end('data: [DONE]\n\n')
  }
  if (body.messages?.[0]?.content?.startsWith('concurrent-')) {
    return json(res, { ...answer, choices: [{ index: 0, message: { role: 'assistant', content: body.messages[0].content }, finish_reason: 'stop' }] })
  }
  json(res, answer)
})
let release
const hold = new Promise(done => { release = done })
let server, host, diagnostics = ''
async function start(settings = {}) {
  const env = { PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, STATIC_DIR: join(root, 'static'),
    ALLOW_PRIVATE_UPSTREAMS: '1', ...settings }
  server = spawn(binary, [], { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe'] })
  await new Promise((ok, fail) => {
    const timeout = setTimeout(() => fail(new Error('startup timeout')), 15000)
    server.once('error', fail)
    server.once('exit', () => { clearTimeout(timeout); fail(new Error('server exited before listening')) })
    server.stderr.on('data', data => {
      diagnostics += String(data)
      const match = String(data).match(/listening on 127\.0\.0\.1:(\d+)/)
      if (match) { host = 'http://127.0.0.1:' + match[1]; clearTimeout(timeout); ok() }
    })
  })
}
async function stop() {
  if (!server || server.exitCode !== null || server.signalCode) return
  const end = once(server, 'exit')
  server.kill('SIGTERM')
  const force = setTimeout(() => server.kill('SIGKILL'), 5000)
  const [code] = await end
  clearTimeout(force)
  assert.equal(code, 0)
}
async function request(path, { token, body, method, headers = {}, raw } = {}) {
  if (token) headers.authorization = 'Bearer ' + token
  if (body !== undefined) { headers['content-type'] = 'application/json'; raw = JSON.stringify(body) }
  return fetch(host + path, { method: method || (raw === undefined ? 'GET' : 'POST'), headers, body: raw, signal: AbortSignal.timeout(10000) })
}
async function api(path, opts = {}, expect = 200) {
  const res = await request(path, opts)
  const raw = await res.text()
  assert.equal(res.status, expect, path + ' returned ' + res.status + ' instead of ' + expect)
  assert(!raw.includes(upstreamKey) || path === '/v1/api_config', 'upstream credential disclosed')
  return JSON.parse(raw)
}
const generate = (model, extra = {}) => ({ token: localKey, body: { model, messages: msg(), ...extra } })
const chat = '/v1/chat/completions'
try {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const base = 'http://127.0.0.1:' + upstream.address().port
  const channel = (name, alias, engine = 'openai', preferences = {}) => ({
    provider: name, engine, api: [upstreamKey], base_url: base + '/' + name + '/v1',
    model: [{ real: alias }], preferences,
  })
  await start()
  assert.equal((await api('/healthz')).status, 'ok')
  assert((await api('/setup/status')).needs_setup)
  const init = { username: 'operator', password, confirm_password: password, admin_api_key: localKey }
  const setup = await api('/setup/init', { body: init })
  assert(setup.admin_api_key === localKey)
  await api('/setup/init', { body: init }, 409)
  await api('/auth/login', { body: { username: 'operator', password: synthetic() } }, 403)
  const token = (await api('/auth/login', { body: { username: 'operator', password } })).access_token
  assert(token && (await api('/auth/me', { token })).username === 'operator')
  assert.equal((await api('/readyz')).status, 'ok')
  assert(!(await api('/setup/status')).needs_setup)
  log('first run, repeat setup rejection, login, session and readiness')
  const providers = [
    channel('primary', 'public'), channel('anthropic', 'claude', 'claude'), channel('google', 'google', 'gemini'),
    channel('responses', 'responses', 'openai-responses'), channel('retry', 'recover'), channel('backup', 'recover'),
    channel('failure', 'rejected'), channel('early', 'early-error'), channel('next', 'early-error'),
    channel('late', 'late-error'), channel('never', 'late-error'),
  ]
  await api('/v1/api_config/update', { token, body: { providers, preferences: { AUTO_RETRY: true } } })
  const models = await api('/v1/models', { token: localKey })
  assert(models.data.some(m => m.id === 'public'))
  assert((await api('/v1beta/models?key=' + localKey)).models.some(m => m.name === 'models/public'))
  assert.equal((await api('/v1beta/models/public', { token: localKey })).displayName, 'public')
  assert([401, 403].includes((await request(chat, { ...generate('public'), token: synthetic() })).status))
  await api(chat, generate('unknown-model'), 404)
  assert.equal(calls.length, 0)
  log('catalog, Gemini API key, authorization and model filtering')
  const response = await request(chat, generate('public'))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-request-id'), 'upstream-fixture')
  assert.equal(response.headers.get('set-cookie'), null)
  assert.equal(response.headers.get('x-api-key'), null)
  const data = await response.json()
  assert.equal(data.model, 'public')
  assert.equal(data.choices[0].message.content, 'reply 猫')
  assert.equal(calls.at(-1).body.model, 'real')
  assert(calls.at(-1).headers.authorization === 'Bearer ' + upstreamKey)
  const fromA = await api(chat, generate('claude'))
  assert.equal(fromA.choices[0].message.content, 'from messages')
  assert(calls.at(-1).headers['x-api-key'] === upstreamKey)
  assert.equal((await api(chat, generate('responses'))).choices[0].message.content, 'from responses')
  assert.equal((await api(chat, generate('google'))).choices[0].message.content, 'from gemini')
  assert(calls.at(-1).headers['x-goog-api-key'] === upstreamKey)
  assert(!calls.at(-1).path.includes(upstreamKey))
  const claude = await api('/v1/messages', { headers: { 'x-api-key': localKey }, body: { model: 'public', max_tokens: 32, messages: msg() } })
  assert.equal(claude.content[0].text, 'reply 猫')
  const gemini = await api('/v1beta/models/public:generateContent', { headers: { 'x-goog-api-key': localKey }, body: { contents: [{ role: 'user', parts: [{ text: sampleInput }] }] } })
  assert.equal(gemini.candidates[0].content.parts[0].text, 'reply 猫')
  const responses = await api('/v1/responses', { token: localKey, body: { model: 'public', input: sampleInput } })
  assert.equal(responses.output[0].content[0].text, 'reply 猫')
  const beforeContinuation = calls.length
  for (const continuation of [{ previous_response_id: 'prior' }, { conversation: { id: 'prior' } }]) {
    await api('/v1/responses', { token: localKey, body: { model: 'public', input: sampleInput, ...continuation } }, 400)
  }
  assert.equal(calls.length, beforeContinuation, 'stateful turn forwarded without context')
  log('bidirectional Chat, Messages, Responses and Gemini conversion with upstream header isolation')
  const bytes = Buffer.from([0, 1, 0xfe, 0xff])
  const speech = await request('/v1/audio/speech', { token: localKey, body: { model: 'public', input: 'a' } })
  assert.deepEqual(Buffer.from(await speech.arrayBuffer()), bytes)
  const form = new FormData()
  form.append('file', new Blob([bytes]), 'sample.bin')
  form.append('model', 'public')
  const transcript = await api('/v1/audio/transcriptions', { token: localKey, raw: form })
  assert.equal(transcript.text, 'ok')
  assert(calls.at(-1).raw.includes(bytes) && calls.at(-1).raw.includes('\r\nreal\r\n'))
  assert.deepEqual((await api('/v1/embeddings', { token: localKey, body: { model: 'public', input: 'a' } })).data[0].embedding, [0.25, 0.75])
  log('binary audio, multipart upload and embeddings')
  const stream = await request(chat, generate('public', { stream: true, messages: msg('hold') }))
  assert.equal(stream.status, 200)
  const reader = stream.body.getReader()
  const first = await reader.read()
  assert(Buffer.from(first.value).toString().includes('猫'))
  await api('/healthz')
  const batch = Array.from({ length: 30 }, (_, i) => api(chat, generate('public', { messages: msg('concurrent-' + i) })))
  for (const [i, r] of (await Promise.all(batch)).entries()) assert.equal(r.choices[0].message.content, 'concurrent-' + i)
  release()
  let rest = ''
  for (;;) {
    const r = await reader.read()
    if (r.done) break
    rest += Buffer.from(r.value).toString()
  }
  assert(rest.includes('[DONE]'))
  log('live split UTF-8 SSE before EOF and 30 concurrent clients')
  const prior = calls.length
  await api(chat, generate('recover'))
  assert.equal(calls.length, prior + 2)
  await api(chat, generate('rejected'), 400)
  const early = await request(chat, generate('early-error', { stream: true }))
  assert.equal(early.status, 200)
  assert((await early.text()).includes('猫'))
  const late = await request(chat, generate('late-error', { stream: true }))
  const text = await late.text()
  assert(text.includes('猫') && text.includes('error') && !text.includes(upstreamKey))
  assert(!calls.some(x => x.path.startsWith('/never/')))
  log('pre-output failover, redacted errors and no retry after delivery')
  // Absolute HTTP request targets prove the explicit proxy was honored.
  // The destination itself is a closed loopback port.
  const probe = { base_url: 'http://127.0.0.1:1/v1', engine: 'openai', api_key: upstreamKey,
    preferences: { proxy: base, balance: { template: 'new-api' } } }
  const list = await api('/v1/channels/fetch_models', { token, body: probe })
  assert.deepEqual(list.models, ['remote-only'])
  assert.equal(calls.at(-1).path, 'http://127.0.0.1:1/v1/models')
  const credit = await api('/v1/channels/balance', { token, body: probe })
  assert.equal(credit.available, 50)
  assert.equal(calls.at(-1).path, 'http://127.0.0.1:1/api/usage/token')
  assert(calls.at(-1).headers.authorization === 'Bearer ' + upstreamKey)
  log('explicit channel proxy for discovery and balance')
  const logs = JSON.stringify(await api('/v1/logs', { token }))
  assert(logs.includes('public'))
  for (const secret of [token, localKey, sampleInput, upstreamKey, password]) {
    assert(!logs.includes(secret) && !diagnostics.includes(secret), 'sensitive log content')
  }
  await stop()
  assert.equal((await stat(join(dir, 'zoaholic.db'))).mode & 0o077, 0)
  await start()
  assert.equal((await api('/auth/me', { token })).username, 'operator')
  await api(chat, generate('public'))
  assert(JSON.stringify(await api('/v1/logs', { token })).includes('recover'))
  log('private SQLite file, logs, durable session and config after restart')
} catch (err) {
  const filtered = [localKey, upstreamKey, password, sampleInput].reduce((s,k) => s.replaceAll(k, '[redacted]'), diagnostics)
  console.error(filtered.slice(-1800))
  throw err
} finally {
  release()
  await stop()
  upstream.closeAllConnections()
  upstream.close()
  await rm(dir, { recursive: true, force: true })
}
