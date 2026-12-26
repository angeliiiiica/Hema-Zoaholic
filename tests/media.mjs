// POST /v1/chat/completions through the compiled gateway to synthetic
// OpenAI Image, fal, Grok and Bedrock adapters. All network I/O uses loopback.
// The queue mock verifies one POST and GET-only polling. The Bedrock mock
// verifies SigV4 against the exact body that arrived, then fragments binary
// event records across multiple writes to exercise the streaming decoder.
// POST /v1/messages/* and /v1/responses/* also exercise same-protocol
// subpath routing, body filtering, aliasing and credential isolation.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import { withRecovery } from './support/setup.mjs'

const binary = resolve(process.env.ZOAHOLIC_BIN || fileURLToPath(new URL('../target/zoaholic', import.meta.url)))
const data = await mkdtemp(join(tmpdir(), 'zoaholic-media-'))
const fixture = () => randomBytes(20).toString('hex')
const caller = fixture(), key = fixture(), access = fixture(), secret = fixture(), session = fixture()
const imageUrl = 'https://cdn.invalid/example.png'
const paths = [], issues = []
const sha = value => createHash('sha256').update(value).digest('hex')
const mac = (key, data) => createHmac('sha256', key).update(data).digest()

function verifySignature(req, body) {
  const fields = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/bedrock\/aws4_request, SignedHeaders=([^,]+), Signature=([a-f0-9]{64})$/.exec(req.headers.authorization)
  assert(fields, 'Missing Bedrock SigV4 authorization')
  const [, identifier, day, region, signed, signature] = fields
  assert(identifier === access && region === 'us-west-2')
  assert(req.headers['x-amz-security-token'] === session)
  const date = req.headers['x-amz-date']
  assert.equal(date.slice(0, 8), day)
  const names = signed.split(';')
  assert(names.includes('host') && names.includes('x-amz-date'))
  const headers = names.map(name => name + ':' + req.headers[name].trim().replace(/\s+/g, ' ') + '\n').join('')
  const request = [req.method, req.url, '', headers, signed, sha(body)].join('\n')
  const scope = [day, region, 'bedrock', 'aws4_request'].join('/')
  const signingKey = scope.split('/').reduce(mac, 'AWS4' + secret)
  const expected = mac(signingKey, ['AWS4-HMAC-SHA256', date, scope, sha(request)].join('\n')).toString('hex')
  assert(signature === expected, 'Invalid signature for the final outbound request')
  assert(!body.includes(secret) && !body.includes(access) && !body.includes(session))
}

function frame(value) {
  const int = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b }
  const header = (name, text) => Buffer.concat([
    Buffer.from([name.length]), Buffer.from(name), Buffer.from([7, 0, text.length]), Buffer.from(text),
  ])
  const headers = Buffer.concat([header(':message-type', 'event'), header(':event-type', 'chunk'),
    header(':content-type', 'application/json')])
  const body = Buffer.from(JSON.stringify({ bytes: Buffer.from(JSON.stringify(value)).toString('base64') }))
  const prefix = Buffer.concat([int(headers.length + body.length + 16), int(headers.length)])
  const data = Buffer.concat([prefix, int(crc32(prefix)), headers, body])
  return Buffer.concat([data, int(crc32(data))])
}

let polls = 0
const mock = createServer(async (req, res) => {
  try {
    const chunks = []
    for await (const b of req) chunks.push(b)
    const raw = Buffer.concat(chunks).toString()
    const body = raw ? JSON.parse(raw) : {}
    paths.push(req.method + ' ' + req.url)
    assert(!raw.includes(caller))
    const json = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.url.startsWith('/native/')) {
      assert.equal(req.method, 'POST')
      assert(!req.url.includes('client='), 'Client query was sent upstream')
      assert.equal(body.model, 'private-model')
      assert.deepEqual(body.extension, { retained: true })
      if (req.url.startsWith('/native/v1/messages/')) {
        assert(req.headers['x-api-key'] === key && !req.headers.authorization)
        assert.equal(req.headers['anthropic-beta'], 'fixture-2026-01-01')
        if (req.url === '/native/v1/messages/count_tokens') {
          for (const field of ['stream', 'max_tokens', 'temperature', 'metadata']) assert(!(field in body))
          return json({ input_tokens: 4 })
        }
        if (req.url === '/native/v1/messages/extra') {
          assert.equal(body.stream, true)
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.write('event: item\r\ndata: {"model":"private-model","part":1}\r\n\r\n')
          await delay(25)
          return res.end('event: complete\ndata: {"part":2}\n\n')
        }
        assert.equal(req.url, '/native/v1/messages/batches/fixture/results')
        return json({ results: [], model: body.model })
      }
      assert(req.headers.authorization === 'Bearer ' + key && !req.headers['x-api-key'])
      assert.equal(req.url, '/native/responses/input_tokens?pin=1')
      assert(!('stream' in body))
      return json({ input_tokens: 5 })
    }
    if (req.url.startsWith('/image/')) {
      assert(req.headers.authorization === 'Bearer ' + key)
      assert.equal(body.model, 'image-upstream')
      assert.equal(body.prompt, 'generate')
      assert(!('messages' in body) && !('stream' in body))
      if (body.images) {
        assert.equal(req.url, '/image/v1/images/edits')
        assert.deepEqual(body.images, [{ image_url: imageUrl }])
      } else assert.equal(req.url, '/image/v1/images/generations')
      return json({ data: [{ b64_json: 'AA==' }], usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 } })
    }
    if (req.url.startsWith('/imagine/')) {
      assert(req.headers.authorization === 'Bearer ' + key)
      if (req.method === 'GET') {
        assert.equal(req.url, '/imagine/v1/videos/scene-1')
        assert.equal(raw, '')
        return json({ status: 'completed', video: { url: 'https://cdn.invalid/scene.mp4' } })
      }
      assert.equal(body.prompt, 'generate')
      assert(!('messages' in body) && !('stream' in body) && !('image_size' in body))
      if (body.model === 'grok-imagine-video') {
        assert.equal(req.url, '/imagine/v1/videos/generations')
        assert.equal(body.image_url, imageUrl)
        return json({ request_id: 'scene-1', status_url: 'https://unused.invalid/status' })
      }
      assert.equal(body.model, 'grok-imagine-image')
      assert.equal(req.url, '/imagine/v1/images/edits')
      assert.deepEqual(body.images, [{ image_url: imageUrl }])
      return json({ data: [{ url: imageUrl }] })
    }
    if (req.url.startsWith('/fal/')) {
      assert(req.headers.authorization === 'Key ' + key)
      if (req.method === 'POST') {
        assert.equal(body.prompt, 'generate')
        assert.equal(body.image_size, 'square')
        assert(!('model' in body) && !('stream' in body) && !('messages' in body))
        if (req.url.endsWith('/sync')) return json({ images: [{ url: imageUrl }], seed: 10 })
        if (req.url.endsWith('/broken')) return json({ request_id: '../other' }, 202)
        return json({ request_id: 'task-1', status_url: 'https://unused.invalid/status',
          response_url: 'https://unused.invalid/result' }, 202)
      }
      assert.equal(req.method, 'GET')
      assert.equal(raw, '')
      if (req.url.endsWith('/status?logs=1')) {
        polls++
        return json({ status: polls === 1 ? 'IN_PROGRESS' : 'COMPLETED' })
      }
      return json({ video: { url: 'https://cdn.invalid/result.mp4' } })
    }
    if (req.url.startsWith('/cloud/')) {
      verifySignature(req, raw)
      assert(!('model' in body) && !('stream' in body))
      assert.equal(body.anthropic_version, 'bedrock-2023-05-31')
      if (req.url.endsWith('/invoke')) {
        return json({ id: 'msg', type: 'message', role: 'assistant', model: 'hidden', stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'signed reply' }], usage: { input_tokens: 2, output_tokens: 2 } })
      }
      assert(req.url.endsWith('/invoke-with-response-stream'))
      const events = [
        { type: 'message_start', message: { id: 'msg', model: 'hidden', role: 'assistant',
          content: [], usage: { input_tokens: 2, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'signed stream' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ]
      const stream = Buffer.concat(events.map(frame))
      if (req.url.includes('corrupt')) stream[8] ^= 1
      res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' })
      res.write(stream.subarray(0, 5))
      await delay(10)
      return res.end(stream.subarray(5))
    }
    assert.fail('Unexpected adapter request')
  } catch (e) {
    issues.push(e)
    res.writeHead(500)
    res.end()
  }
})

let proc, diagnostics = ''
try {
  mock.listen(0, '127.0.0.1')
  await once(mock, 'listening')
  const origin = 'http://127.0.0.1:' + mock.address().port
  const config = { api_keys: [{ api: caller, model: ['all'] }], providers: [
    { provider: 'messages', engine: 'claude', base_url: origin + '/native/v1/messages', api: [key],
      model: [{ 'private-model': 'message-alias' }],
      preferences: { post_body_parameter_overrides: { all: { max_tokens: 42, metadata: { added: true } } } } },
    { provider: 'responses', engine: 'openai-responses', base_url: origin + '/native/responses?pin=1#', api: [key],
      model: [{ 'private-model': 'response-alias' }] },
    { provider: 'image', engine: 'openai-image', base_url: origin + '/image/v1', api: [key], model: [{ 'image-upstream': 'art' }] },
    { provider: 'imagine', engine: 'grok', base_url: origin + '/imagine/v1', api: ['static:' + key],
      model: [{ 'grok-imagine-image': 'still' }, { 'grok-imagine-video': 'motion' }] },
    { provider: 'sync', engine: 'fal', base_url: origin + '/fal', api: [key], model: [{ 'demo/sync': 'fast' }] },
    { provider: 'queue', engine: 'fal', base_url: origin + '/fal', api: [key], preferences: { fal_mode: 'queue', api_key_rate_limit: '1/min' },
      model: [{ 'demo/video': 'slow' }] },
    { provider: 'broken', engine: 'fal', base_url: origin + '/fal', api: [key, fixture()], preferences: { fal_mode: 'queue' },
      model: [{ 'demo/broken': 'invalid' }] },
    { provider: 'bedrock', engine: 'aws', base_url: origin + '/cloud', api: [access + ':' + secret],
      aws_region: 'us-west-2', aws_session_token: session, model: [{ 'claude-fixture': 'signed' }, { 'corrupt': 'bad-crc' }] },
  ] }
  const recover = withRecovery(config)
  proc = spawn(binary, [], {
    cwd: data, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PORT: '0', HOST: '127.0.0.1', DATA_DIR: data, CONFIG_YAML: JSON.stringify(config), ALLOW_PRIVATE_UPSTREAMS: 'true' },
  })
  const url = await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('Gateway start timed out')), 15000)
    proc.once('error', error => { clearTimeout(timer); fail(error) })
    proc.once('exit', () => { clearTimeout(timer); fail(new Error('Gateway stopped during startup')) })
    proc.stderr.on('data', chunk => {
      diagnostics += String(chunk)
      const m = diagnostics.match(/listening on 127\.0\.0\.1:(\d+)/)
      if (m) { clearTimeout(timer); ok('http://127.0.0.1:' + m[1] + '/v1/chat/completions') }
    })
  })
  await recover(url)
  async function chat(model, stream = false, edit = false, status = 200) {
    const content = edit ? [{ type: 'text', text: 'generate' }, { type: 'image_url', image_url: { url: imageUrl } }] : 'generate'
    const body = { model, stream, messages: [{ role: 'user', content }], image_size: 'square', output_format: 'webp' }
    const result = await fetch(url, { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + caller } })
    const text = await result.text()
    if (issues.length) throw issues[0]
    assert.equal(result.status, status, model + ' returned HTTP ' + result.status)
    for (const sensitive of [caller, key, access, secret, session]) assert(!text.includes(sensitive))
    return text
  }
  for (const edit of [false, true]) {
    const reply = JSON.parse(await chat('art', false, edit))
    assert.equal(reply.model, 'art')
    assert(JSON.stringify(reply.choices[0].message.content).includes('data:image/webp;base64,AA=='))
  }
  assert((await chat('fast')).includes(imageUrl))
  assert((await chat('still', false, true)).includes(imageUrl))
  const [queued, video] = await Promise.all([chat('slow', true), chat('motion', true, true)])
  assert(queued.includes('https://cdn.invalid/result.mp4') && queued.includes('[DONE]'))
  assert(video.includes('https://cdn.invalid/scene.mp4') && video.includes('[DONE]'))
  assert.deepEqual(paths.filter(p => p.includes('/imagine/')), [
    'POST /imagine/v1/images/edits', 'POST /imagine/v1/videos/generations', 'GET /imagine/v1/videos/scene-1',
  ])
  assert.deepEqual(paths.filter(p => p.includes('demo/video')), [
    'POST /fal/demo/video', 'GET /fal/demo/video/requests/task-1/status?logs=1',
    'GET /fal/demo/video/requests/task-1/status?logs=1', 'GET /fal/demo/video/requests/task-1',
  ])
  await chat('invalid', false, false, 502)
  assert.equal(paths.filter(p => p.includes('demo/broken')).length, 1)
  assert((await chat('signed')).includes('signed reply'))
  const stream = await chat('signed', true)
  assert(stream.includes('signed stream') && stream.includes('[DONE]'))
  await chat('bad-crc', true, false, 502)
  async function auxiliary(path, model, status = 200) {
    const payload = { model, stream: !path.includes('batches'), temperature: 0.3, extension: { retained: true } }
    const result = await fetch(new URL(path + '?client=unused', url), { method: 'POST', body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/json',
        authorization: 'Bearer ' + caller, 'anthropic-beta': 'fixture-2026-01-01' } })
    const text = await result.text()
    if (issues.length) throw issues[0]
    assert.equal(result.status, status, path + ' returned HTTP ' + result.status)
    for (const sensitive of [caller, key, access, secret, session, 'private-model']) assert(!text.includes(sensitive))
    if (path.endsWith('/extra')) {
      assert.match(result.headers.get('content-type'), /^text\/event-stream/)
      assert(text.includes('event: item\n') && text.includes('event: complete\n'))
      assert(!text.includes('error') && text.includes('"part":2'))
      return JSON.parse(text.split('data: ')[1].split('\n')[0])
    }
    return JSON.parse(text)
  }
  assert.deepEqual(await auxiliary('/v1/messages/count_tokens', 'message-alias'), { input_tokens: 4 })
  assert.deepEqual(await auxiliary('/v1/messages/extra', 'message-alias'), { model: 'message-alias', part: 1 })
  assert.deepEqual(await auxiliary('/v1/messages/batches/fixture/results', 'message-alias'), { results: [], model: 'message-alias' })
  assert.deepEqual(await auxiliary('/v1/responses/input_tokens', 'response-alias'), { input_tokens: 5 })
  await auxiliary('/v1/messages/count_tokens', 'response-alias', 404)
  await auxiliary('/v1/responses/input_tokens', 'message-alias', 404)
  assert.equal(paths.filter(p => p.includes('/native/')).length, 4)
  for (const sensitive of [caller, key, access, secret, session]) assert(!diagnostics.includes(sensitive))
  console.log('ok  image generation and edits, fal and Grok queues, Bedrock signing, event-stream decoding, CRC rejection and native subpaths')
} finally {
  if (proc && proc.exitCode === null && !proc.signalCode) {
    const end = once(proc, 'exit')
    proc.kill('SIGTERM')
    const timeout = setTimeout(() => proc.kill('SIGKILL'), 5000)
    await end
    clearTimeout(timeout)
  }
  mock.closeAllConnections()
  mock.close()
  await rm(data, { recursive: true, force: true })
}
