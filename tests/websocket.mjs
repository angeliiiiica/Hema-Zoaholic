// A raw loopback peer allows deterministic fragmentation, ping/close and
// invalid-frame tests without a WebSocket dependency or live provider.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const binary = resolve(process.env.ZOAHOLIC_BIN || join(root, 'target/zoaholic'))
const dir = await realpath(await mkdtemp(join(tmpdir(), 'zoaholic-ws-')))
const secret = () => randomBytes(24).toString('hex')
const client = secret(), provider = secret(), admin = secret(), password = secret()
const calls = []
const sockets = new Set()
const sse = body => 'data: ' + JSON.stringify(body) + '\r\n\r\n'
let release
const hold = new Promise(done => { release = done })
const upstream = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks))
  calls.push(body)
  if (req.headers.authorization !== 'Bearer ' + provider || !body.stream || body.model !== 'hidden' || body.type) {
    res.writeHead(400)
    return res.end('{}')
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  if (req.url.endsWith('/chat/completions')) {
    res.write(sse({ model: 'hidden', choices: [{ delta: { content: 'cross-dialect' }, finish_reason: 'stop' }] }))
    return res.end('data: [DONE]\n\n')
  }
  if (body.input === 'error') {
    return res.end(sse({ type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: provider } } }))
  }
  const id = 'test-' + calls.length
  const response = { id, object: 'response', model: 'hidden', status: 'in_progress' }
  res.write(sse({ type: 'response.created', response }))
  res.write(sse({ type: 'response.output_text.delta', delta: 'reply-猫' }))
  if (body.input === 'hold') await hold
  if (body.input === 'late-error') {
    return res.end(sse({ type: 'error', error: { code: 503, message: provider } }))
  }
  response.status = 'completed'
  response.output = [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'reply-猫' }] }]
  response.usage = { input_tokens: 7, output_tokens: 2, total_tokens: 9 }
  res.end(sse({ type: 'response.completed', response }))
})

function frame(opcode, payload, { fin = true, masked = true } = {}) {
  const bytes = Buffer.from(payload)
  const header = Buffer.alloc(bytes.length < 126 ? 2 : bytes.length <= 65535 ? 4 : 10)
  header[0] = (fin ? 128 : 0) | opcode
  header[1] = (masked ? 128 : 0) | (header.length === 2 ? bytes.length : header.length === 4 ? 126 : 127)
  if (header.length === 4) header.writeUInt16BE(bytes.length, 2)
  if (header.length === 10) header.writeBigUInt64BE(BigInt(bytes.length), 2)
  if (!masked) return Buffer.concat([header, bytes])
  const mask = randomBytes(4)
  for (let i = 0; i < bytes.length; i++) bytes[i] ^= mask[i % 4]
  return Buffer.concat([header, mask, bytes])
}

const create = (input, extra = {}) => JSON.stringify({ type: 'response.create', model: 'public', input, stream: false, ...extra })

class Peer {
  constructor(socket) {
    this.socket = socket
    this.reader = socket[Symbol.asyncIterator]()
    this.buffer = Buffer.alloc(0)
  }
  async more() {
    const { done, value } = await this.reader.next()
    assert(!done, 'Unexpected socket close')
    this.buffer = Buffer.concat([this.buffer, value])
  }
  async take(n) {
    while (this.buffer.length < n) await this.more()
    const part = this.buffer.subarray(0, n)
    this.buffer = this.buffer.subarray(n)
    return part
  }
  async head() {
    while (!this.buffer.includes('\r\n\r\n')) await this.more()
    return (await this.take(this.buffer.indexOf('\r\n\r\n') + 4)).toString()
  }
  async next(opcode = 1) {
    const header = await this.take(2)
    assert.equal(header[0], 128 | opcode, 'Unexpected server opcode or continuation')
    assert.equal(header[1] & 128, 0, 'Server frames must not be masked')
    let size = header[1]
    if (size === 126) size = (await this.take(2)).readUInt16BE()
    else if (size === 127) size = Number((await this.take(8)).readBigUInt64BE())
    assert(size <= 1024 * 1024)
    const bytes = await this.take(size)
    if (opcode !== 1) return bytes
    assert(!bytes.includes(provider) && !bytes.includes(client))
    return JSON.parse(bytes)
  }
  async completion(alias = 'public') {
    const events = []
    while (events.length < 32) {
      const event = await this.next()
      events.push(event)
      assert.notEqual(event.type, 'error')
      if (event.type === 'response.completed') {
        assert.equal(event.response.model, alias)
        return events
      }
    }
    assert.fail('Missing response.completed')
  }
  async closed(code) {
    const payload = await this.next(8)
    assert.equal(payload.readUInt16BE(), code)
    assert.equal((await this.reader.next()).done, true)
  }
}

let gateway, host, port
async function open({ status = 101, token = client, version = '13', key = randomBytes(16).toString('base64'),
  path = '/v1/responses', extra = '', first = Buffer.alloc(0) } = {}) {
  const socket = connect(port, '127.0.0.1')
  sockets.add(socket)
  socket.once('close', () => sockets.delete(socket))
  socket.setTimeout(10000, () => socket.destroy(new Error('Peer timeout')))
  await once(socket, 'connect')
  const peer = new Peer(socket)
  const head = 'GET ' + path + ' HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\n' +
    'Connection: keep-alive, Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: ' + version +
    '\r\nSec-WebSocket-Key: ' + key + '\r\nAuthorization: Bearer ' + token + '\r\n' + extra + '\r\n'
  socket.write(Buffer.concat([Buffer.from(head), first]))
  const headers = await peer.head()
  assert.equal(Number(headers.split(' ')[1]), status, 'Unexpected upgrade status')
  if (status !== 101) { socket.destroy(); return }
  const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  assert.equal(headers.match(/sec-websocket-accept:\s*([^\r\n]+)/i)?.[1], accept)
  assert.match(headers, /upgrade:\s*websocket/i)
  assert.doesNotMatch(headers, /transfer-encoding|content-length/i)
  return peer
}

async function api(path, payload, token = '') {
  const response = await fetch(host + path, {
    method: 'POST', body: JSON.stringify(payload), signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) },
  })
  assert.equal(response.status, 200, path)
  return response.json()
}

try {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  gateway = spawn(binary, [], {
    cwd: dir, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, ALLOW_PRIVATE_UPSTREAMS: 'true', WS_MAX_FRAME_BYTES: '70000' },
  })
  port = await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('Startup timed out')), 15000)
    gateway.once('error', error => { clearTimeout(timer); fail(error) })
    gateway.once('exit', code => { clearTimeout(timer); fail(new Error('Startup exited with ' + code)) })
    gateway.stderr.on('data', data => {
      const match = String(data).match(/listening on 127\.0\.0\.1:(\d+)/)
      if (match) { clearTimeout(timer); ok(Number(match[1])) }
      else process.stderr.write(data)
    })
  })
  host = 'http://127.0.0.1:' + port
  await open({ status: 503 })
  await api('/setup/init', { username: 'operator', password, confirm_password: password, admin_api_key: admin })
  const token = (await api('/auth/login', { username: 'operator', password })).access_token
  const base = 'http://127.0.0.1:' + upstream.address().port + '/v1'
  const keys = [{ api: admin, model: ['all'], role: 'admin' }, { api: client, model: ['all'] }]
  await api('/v1/api_config/update', {
    api_keys: keys, providers: [
      { provider: 'primary', engine: 'openai-responses', api: [provider], base_url: base, model: [{ hidden: 'public' }] },
      { provider: 'other', engine: 'openai', api: [provider], base_url: base, model: [{ hidden: 'chat' }] },
      { provider: 'failure', engine: 'openai-responses', api: [provider], base_url: base, model: [{ hidden: 'reject' }] },
    ],
  }, token)

  await open({ status: 403, token: secret() })
  await open({ status: 403, extra: 'Origin: https://forbidden.invalid\r\n' })
  await open({ status: 400, key: 'bad' })
  await open({ status: 426, version: '12' })
  await open({ status: 426, path: '/v1/messages' })
  await open({ status: 400, extra: 'Content-Length: 1\r\n' })
  assert.equal(calls.length, 0)

  const peer = await open({ first: frame(9, 'coalesced') })
  assert.equal((await peer.next(10)).toString(), 'coalesced')
  for (const raw of ['bad', '[]', '{}', '{"type":"response.create"}', '{"type":"ping"}']) {
    peer.socket.write(frame(1, raw))
    const event = await peer.next()
    assert.equal(event.type, 'error')
    assert.equal(event.status, 400)
  }
  peer.socket.write(frame(1, create('test', { model: 'unknown' })))
  assert.equal((await peer.next()).status, 404)
  peer.socket.write(frame(1, create('follow up', { model: 'chat', previous_response_id: 'previous' })))
  assert.equal((await peer.next()).status, 400)
  assert.equal(calls.length, 0)

  const message = Buffer.from(create('测试', { previous_response_id: 'previous' }))
  const split = message.indexOf(Buffer.from('测')) + 1
  peer.socket.write(frame(1, message.subarray(0, split), { fin: false }))
  peer.socket.write(frame(9, 'fragment'))
  assert.equal((await peer.next(10)).toString(), 'fragment')
  peer.socket.write(frame(0, message.subarray(split)))
  const events = await peer.completion()
  assert.equal(events[0].response.model, 'public')
  assert.equal(events[1].delta, 'reply-猫')
  assert.equal(events.at(-1).response.usage.total_tokens, 9)
  assert.equal(calls[0].previous_response_id, 'previous')
  assert.equal(calls[0].input, '测试')

  peer.socket.write(frame(1, create('x'.repeat(65536))))
  await peer.completion()
  assert.equal(calls[1].input.length, 65536)

  peer.socket.write(frame(1, create('hold')))
  assert.equal((await peer.next()).type, 'response.created')
  assert.equal((await peer.next()).type, 'response.output_text.delta')
  peer.socket.write(Buffer.concat([frame(1, create('queued', { model: 'chat' })), frame(9, 'active')]))
  assert.equal((await peer.next(10)).toString(), 'active')
  assert.equal(calls.length, 3, 'A second request started before the first completed')
  release()
  await peer.completion()
  const cross = await peer.completion('chat')
  assert(cross.some(event => event.delta === 'cross-dialect'))
  assert.equal(calls.length, 4)

  peer.socket.write(frame(1, create('error', { model: 'reject' })))
  const early = await peer.next()
  assert.equal(early.type, 'error')
  assert.equal(early.status, 429)
  peer.socket.write(frame(1, create('late-error')))
  assert.equal((await peer.next()).type, 'response.created')
  assert.equal((await peer.next()).type, 'response.output_text.delta')
  const late = await peer.next()
  assert.equal(late.type, 'error')
  assert.equal(late.status, 503)
  assert.equal(calls.length, 6)

  const normal = await open()
  normal.socket.write(frame(8, Buffer.from([3, 232])))
  await normal.closed(1000)
  for (const [bytes, code] of [
    [frame(1, 'unmasked', { masked: false }), 1002],
    [frame(0, 'unexpected'), 1002], [frame(9, 'ping', { fin: false }), 1002],
    [frame(2, 'binary'), 1003], [frame(1, Buffer.from([0xff])), 1007],
    // Oversize must be rejected from the length header, before the full payload arrives.
    [frame(1, 'x'.repeat(70001)).subarray(0, 14), 1009],
    [Buffer.concat([frame(1, 'x'.repeat(40000), { fin: false }), frame(0, 'y'.repeat(35000)).subarray(0, 8)]), 1009],
  ]) {
    const bad = await open()
    bad.socket.write(bytes)
    await bad.closed(code)
  }

  // A long-lived socket must not retain the old authorization after a key edit.
  await api('/v1/api_config/update', { api_keys: [keys[0]], replace_all: true }, token)
  peer.socket.write(frame(1, create('revoked')))
  await peer.closed(1008)
  assert.equal(calls.length, 6)
  console.log('ok  Responses WebSocket upgrade, frames, sequential streaming, limits and reauthorization')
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
  upstream.closeAllConnections()
  upstream.close()
  await rm(dir, { recursive: true, force: true })
}
