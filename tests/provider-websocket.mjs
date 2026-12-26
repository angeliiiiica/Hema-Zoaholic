// The mock accepts both HTTP and WebSocket on the very same local path.
// Counters verify exactly when a replay is allowed and when it is forbidden.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withRecovery } from './support/setup.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const binary = resolve(process.env.ZOAHOLIC_BIN || join(root, 'target/zoaholic'))
const dir = await realpath(await mkdtemp(join(tmpdir(), 'zoaholic-provider-ws-')))
const secret = () => randomBytes(24).toString('hex')
const caller = secret(), second = secret(), upstreamKey = secret()
const sockets = new Set()
const upgrades = [], httpCalls = [], wsCalls = [], failures = []
const model = 'origin', text = '流式回复🌊'
const terminal = {
  type: 'response.completed',
  response: { id: 'fixture', object: 'response', model, status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
    usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 } },
}
const created = { type: 'response.created', response: { id: 'fixture', model, status: 'in_progress' } }
const delta = { type: 'response.output_text.delta', delta: text }
const sse = event => 'data: ' + JSON.stringify(event) + '\n\n'
const count = (events, name) => events.filter(item => item === name).length
let release
const hold = new Promise(done => { release = done })

function frame(payload, opcode = 1, fin = true) {
  const data = Buffer.from(payload)
  const header = Buffer.alloc(data.length < 126 ? 2 : 4)
  header[0] = (fin ? 128 : 0) | opcode
  header[1] = header.length === 2 ? data.length : 126
  if (header.length === 4) header.writeUInt16BE(data.length, 2)
  return Buffer.concat([header, data])
}
const event = data => frame(JSON.stringify(data))

// Decode exactly one masked client frame and retain trailing bytes.
function decode(buf) {
  if (buf.length < 2) return
  assert(buf[0] & 128)
  assert(buf[1] & 128)
  let size = buf[1] & 127, offset = 2
  if (size === 126) {
    if (buf.length < 4) return
    size = buf.readUInt16BE(2)
    offset = 4
  } else if (size === 127) {
    if (buf.length < 10) return
    size = Number(buf.readBigUInt64BE(2))
    offset = 10
  }
  assert(size <= 1024 * 1024)
  const end = offset + 4 + size
  if (buf.length < end) return
  const data = Buffer.from(buf.subarray(offset + 4, end))
  for (let i = 0; i < size; i++) data[i] ^= buf[offset + i % 4]
  return { opcode: buf[0] & 15, text: data.toString(), rest: buf.subarray(end) }
}

const server = createServer(async (req, res) => {
  const name = req.url.split('/')[1]
  httpCalls.push(name)
  try {
    assert.equal(req.method, 'POST')
    assert(req.headers.authorization === 'Bearer ' + upstreamKey)
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    assert.equal(body.model, model)
    assert(!body.type)
    if (!body.stream) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(terminal.response))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse(created) + sse(delta) + sse(terminal))
  } catch (error) { failures.push(error); res.destroy() }
})

server.on('upgrade', (req, socket, head) => {
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  socket.on('error', () => socket.destroy())
  const name = req.url.split('/')[1]
  upgrades.push(name)
  try {
    assert(req.headers.authorization === 'Bearer ' + upstreamKey)
    assert.equal(req.headers['sec-websocket-version'], '13')
    assert.equal(req.url, '/' + name + '/v1/responses?test=1')
    if (name === 'decline') return socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n')
    if (name === 'denied') return socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n')
    if (name === 'timeout') return
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
  } catch (error) { failures.push(error); socket.destroy(); return }
  let pending = head
  socket.on('data', async chunk => {
    try {
      pending = Buffer.concat([pending, chunk])
      while (true) {
        const msg = decode(pending)
        if (!msg) return
        pending = msg.rest
        if (msg.opcode === 8) return socket.end(frame(Buffer.from([3, 232]), 8))
        if (msg.opcode === 10) {
          assert.equal(msg.text, 'ping')
          socket.write(event(terminal))
          continue
        }
        assert.equal(msg.opcode, 1)
        const body = JSON.parse(msg.text)
        assert.equal(body.type, 'response.create')
        assert.equal(body.model, model)
        assert(!('stream' in body || 'stream_options' in body || 'background' in body))
        wsCalls.push(name)
        if (name === 'disconnect') return socket.destroy()
        if (name === 'ack') return socket.end(event(created))
        if (name === 'error') return socket.end(event({ type: 'error', status: 429, error: { message: upstreamKey } }))
        socket.write(event(created))
        const bytes = Buffer.from(JSON.stringify(delta, null, 2))
        const split = bytes.indexOf(Buffer.from(text)) + 1
        socket.write(frame(bytes.subarray(0, split), 1, false))
        socket.write(frame(bytes.subarray(split), 0))
        if (name === 'late') return socket.end()
        if (name === 'hold') await hold
        if (name === 'ping') socket.write(frame('ping', 9))
        else socket.write(event(terminal))
      }
    } catch (error) { failures.push(error); socket.destroy() }
  })
})

let gateway
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  const names = ['public', 'ordinary', 'decline', 'disconnect', 'ack', 'late', 'denied', 'error', 'hold', 'ping', 'timeout']
  const providers = names.map(name => ({
    provider: name, engine: 'openai-responses', base_url: base + '/' + name + '/v1?test=1',
    api: [upstreamKey], model: [{ origin: name }],
    preferences: { websocket: name !== 'ordinary', model_timeout: 3, stream_header_timeout: name === 'timeout' ? 0.25 : 2 },
  }))
  const config = { api_keys: [caller, second].map(api => ({ api, model: ['all'] })), providers }
  const recover = withRecovery(config)
  gateway = spawn(binary, [], {
    cwd: dir, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, ALLOW_PRIVATE_UPSTREAMS: 'true', CONFIG_YAML: JSON.stringify(config) },
  })
  const host = await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('Startup timed out')), 15000)
    gateway.once('error', error => { clearTimeout(timer); fail(error) })
    gateway.once('exit', code => { clearTimeout(timer); fail(new Error('Startup exited with ' + code)) })
    gateway.stderr.on('data', data => {
      const match = String(data).match(/listening on 127\.0\.0\.1:(\d+)/)
      if (match) { clearTimeout(timer); ok('http://127.0.0.1:' + match[1]) }
      else process.stderr.write(data)
    })
  })
  await recover(host)
  const send = (name, key = caller, stream = true) => fetch(host + '/v1/responses', {
    method: 'POST', signal: AbortSignal.timeout(7000),
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: name, stream, input: 'hello', background: false, stream_options: { include_usage: true } }),
  })
  const check = async (name, status = 200, key = caller, streaming = true) => {
    const res = await send(name, key, streaming)
    const wire = await res.text()
    assert.equal(res.status, status, name)
    assert(!wire.includes(upstreamKey) && !wire.includes(caller) && !wire.includes(second))
    if (status === 200) {
      assert(wire.includes(name) && wire.includes(text) && !wire.includes('origin'), name)
      if (streaming) assert(wire.includes('response.completed'), name)
    }
  }

  await check('ordinary')
  await check('public', 200, caller, false)
  assert.equal(upgrades.length, 0, 'An unselected WebSocket transport was attempted')
  await check('public')
  await check('public')
  assert.equal(count(upgrades, 'public'), 1)
  assert.equal(count(wsCalls, 'public'), 2)
  await check('public', 200, second)
  assert.equal(count(upgrades, 'public'), 2, 'Connection reused across callers')
  await check('ping')
  await check('decline')
  await check('disconnect')
  assert.equal(count(httpCalls, 'decline'), 1)
  assert.equal(count(httpCalls, 'disconnect'), 1)
  await check('denied', 401)
  await check('error', 429)
  await check('ack', 502)
  const late = await send('late')
  const partial = await late.text()
  assert.equal(late.status, 200)
  assert(partial.includes(text) && partial.includes('"type":"error"') && !partial.includes('response.completed'))
  const active = await send('hold')
  await check('hold')
  assert.equal(count(httpCalls, 'hold'), 1)
  assert.equal(count(wsCalls, 'hold'), 1)
  release()
  assert((await active.text()).includes('response.completed'))
  await check('timeout', 504)
  for (const name of ['ack', 'late', 'error', 'denied', 'timeout']) assert.equal(count(httpCalls, name), 0, name)
  if (failures.length) throw new AggregateError(failures, 'Provider wire assertions failed')
  console.log('ok  Provider WebSocket framing, scoped reuse, busy/unsupported fallback, timeout and no replay after acknowledgment')
} finally {
  release()
  for (const socket of sockets) socket.destroy()
  if (gateway?.pid && gateway.exitCode === null && !gateway.signalCode) {
    const exit = once(gateway, 'exit')
    gateway.kill('SIGTERM')
    const timer = setTimeout(() => gateway.kill('SIGKILL'), 5000)
    await exit
    clearTimeout(timer)
  }
  server.closeAllConnections()
  server.close()
  await rm(dir, { recursive: true, force: true })
}
