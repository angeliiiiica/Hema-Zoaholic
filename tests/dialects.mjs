// Black-box wire compatibility. Exercise each client against each provider
// with JSON, SSE, forced provider streaming and forced provider buffering.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { withRecovery } from './support/setup.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const binary = resolve(process.env.ZOAHOLIC_BIN || join(root, 'target/zoaholic'))
const dir = await realpath(await mkdtemp(join(tmpdir(), 'zoaholic-dialects-')))
const clientKey = randomBytes(24).toString('hex')
const providerKey = randomBytes(24).toString('hex')
const engines = { chat: 'openai', claude: 'claude', gemini: 'gemini', responses: 'openai-responses' }
const names = Object.keys(engines)
const modes = ['auto', 'force_stream', 'force_non_stream']
const prompt = '网关问候🚲', thought = '简述🍃', result = '成功🚀'
const fixtures = {
  chat: {
    id: 'c1', model: 'hidden', object: 'chat.completion',
    choices: [{ index: 0, message: { role: 'assistant', content: result, reasoning_content: thought }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  },
  claude: {
    id: 'c2', model: 'hidden', type: 'message', role: 'assistant', stop_reason: 'end_turn',
    content: [{ type: 'thinking', thinking: thought }, { type: 'text', text: result }],
    usage: { input_tokens: 3, output_tokens: 2 },
  },
  gemini: {
    responseId: 'c3', modelVersion: 'hidden',
    candidates: [{ index: 0, content: { role: 'model', parts: [{ text: thought, thought: true }, { text: result }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
  },
  responses: {
    id: 'c4', model: 'hidden', object: 'response', status: 'completed',
    output: [
      { type: 'reasoning', summary: [{ type: 'summary_text', text: thought }] },
      { type: 'message', content: [{ type: 'output_text', text: result }], role: 'assistant' },
    ],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
  },
}

function frame(event) {
  const prefix = event.type ? 'event: ' + event.type + '\r\n' : ''
  return prefix + 'data: ' + JSON.stringify(event) + '\r\n\r\n'
}

function stream(dialect) {
  const f = fixtures[dialect]
  if (dialect === 'gemini') return frame(f)
  if (dialect === 'chat') {
    const chunk = (delta, finish_reason = null) => frame({ id: f.id, model: f.model, choices: [{ index: 0, delta, finish_reason }] })
    return chunk({ role: 'assistant' }) + chunk({ reasoning_content: thought }) + chunk({ content: result }) +
      chunk({}, 'stop') + frame({ id: f.id, model: f.model, choices: [], usage: f.usage }) + 'data: [DONE]\r\n\r\n'
  }
  if (dialect === 'claude') return [
    { type: 'message_start', message: { id: f.id, model: f.model, content: [], usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thought } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: result } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ].map(frame).join('')
  return [
    { type: 'response.created', response: { id: f.id, model: f.model, status: 'in_progress' } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: thought },
    { type: 'response.output_text.delta', output_index: 1, delta: result },
    { type: 'response.completed', response: f },
  ].map(frame).join('')
}

const failures = []
let calls = 0
const upstream = createServer(async (req, res) => {
  try {
    const [, dialect, mode] = req.url.split('/')
    assert(names.includes(dialect))
    assert(modes.includes(mode))
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = JSON.parse(raw)
    const streaming = dialect === 'gemini' ? req.url.includes(':streamGenerateContent') : body.stream
    calls++
    assert(raw.includes(prompt) && raw.includes('instruction'))
    assert(!raw.includes(clientKey) && !JSON.stringify(req.headers).includes(clientKey))
    if (mode !== 'auto') assert.equal(streaming, mode === 'force_stream')
    if (dialect === 'gemini') {
      assert(req.url.includes('/models/hidden:'))
      assert(body.contents?.length && !body.model && !('stream' in body))
      assert(req.headers['x-goog-api-key'] === providerKey)
    } else {
      assert.equal(body.model, 'hidden')
      assert(dialect === 'responses' ? body.input : body.messages?.length)
      if (dialect === 'claude') assert(req.headers['x-api-key'] === providerKey)
      else assert(req.headers.authorization === 'Bearer ' + providerKey)
    }
    if (!streaming) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(JSON.stringify(fixtures[dialect]))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
    // Deliberately split a CJK code point between three writes.
    const bytes = Buffer.from(stream(dialect))
    const pos = bytes.indexOf(Buffer.from(thought)) + 1
    res.write(bytes.subarray(0, pos))
    await delay(3)
    res.write(bytes.subarray(pos, pos + 1))
    await delay(3)
    res.end(bytes.subarray(pos + 1))
  } catch (error) {
    failures.push(error)
    if (!res.headersSent) res.writeHead(400)
    res.end('{}')
  }
})

function generation(source, model, stream) {
  const message = { role: 'user', content: prompt }
  if (source === 'chat') return ['/v1/chat/completions', { model, stream, messages: [{ role: 'system', content: 'instruction' }, message] }]
  if (source === 'claude') return ['/v1/messages', { model, stream, system: 'instruction', messages: [message], max_tokens: 20 }]
  if (source === 'responses') return ['/v1/responses', { model, stream, instructions: 'instruction', input: prompt }]
  return ['/v1beta/models/' + model + (stream ? ':streamGenerateContent' : ':generateContent'), {
    contents: [{ role: 'user', parts: [{ text: prompt }] }], systemInstruction: { parts: [{ text: 'instruction' }] },
  }]
}

function checkStream(source, text) {
  const events = text.split('\n').filter(line => line.startsWith('data: '))
    .map(line => line.slice(6).trim()).filter(line => line !== '[DONE]').map(JSON.parse)
  assert(events.length > 0)
  if (source === 'chat') {
    assert(text.includes('[DONE]'))
    assert.equal(events.at(-1).usage.total_tokens, 5)
  } else if (source === 'claude') {
    assert.equal(events.at(-1).type, 'message_stop')
    assert.equal(events.at(-2).usage.output_tokens, 2)
  } else if (source === 'responses') {
    assert.equal(events.at(-1).type, 'response.completed')
    assert.equal(events.at(-1).response.usage.total_tokens, 5)
  } else assert.equal(events.at(-1).usageMetadata.totalTokenCount, 5)
}

function checkJson(source, obj) {
  if (source === 'chat') {
    assert.equal(obj.choices[0].message.content, result)
    assert.equal(obj.usage.prompt_tokens, 3)
    assert.equal(obj.usage.completion_tokens, 2)
  } else if (source === 'claude') {
    assert.equal(obj.content.at(-1).text, result)
    assert.equal(obj.usage.input_tokens, 3)
    assert.equal(obj.usage.output_tokens, 2)
  } else if (source === 'gemini') {
    assert.equal(obj.candidates[0].content.parts.at(-1).text, result)
    assert.equal(obj.usageMetadata.totalTokenCount, 5)
  } else {
    assert.equal(obj.output.at(-1).content[0].text, result)
    assert.equal(obj.usage.total_tokens, 5)
  }
}

async function run(host, source, target, mode, streaming) {
  const alias = target + '-' + mode
  const [path, body] = generation(source, alias, streaming)
  const res = await fetch(host + path, {
    method: 'POST', signal: AbortSignal.timeout(10000), body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + clientKey },
  })
  const text = await res.text()
  assert.equal(res.status, 200)
  assert(text.includes(result) && text.includes(thought))
  assert(!text.includes('hidden') && text.includes(alias))
  assert(!text.includes(providerKey) && !text.includes(clientKey))
  if (streaming) {
    assert(res.headers.get('content-type').startsWith('text/event-stream'))
    checkStream(source, text)
  } else checkJson(source, JSON.parse(text))
}

let gateway
try {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const providers = names.flatMap(name => modes.map(mode => ({
    provider: name + '-' + mode, engine: engines[name], api: [providerKey],
    base_url: 'http://127.0.0.1:' + upstream.address().port + '/' + name + '/' + mode + '/v1',
    model: [{ hidden: name + '-' + mode }], preferences: { stream_mode: mode },
  })))
  const config = { api_keys: [{ api: clientKey, model: ['all'] }], providers }
  const recover = withRecovery(config)
  gateway = spawn(binary, [], {
    cwd: dir, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PORT: '0', HOST: '127.0.0.1', DATA_DIR: dir, ALLOW_PRIVATE_UPSTREAMS: 'true', CONFIG_YAML: JSON.stringify(config) },
  })
  const host = await new Promise((ok, fail) => {
    let diagnostics = ''
    const timer = setTimeout(() => fail(new Error('Startup timed out')), 15000)
    gateway.once('error', error => { clearTimeout(timer); fail(error) })
    gateway.once('exit', code => { clearTimeout(timer); fail(new Error('Startup exited with ' + code + ' ' + diagnostics.trim())) })
    gateway.stderr.on('data', data => {
      diagnostics += String(data).replaceAll(providerKey, '[redacted]').replaceAll(clientKey, '[redacted]')
      const match = diagnostics.match(/listening on 127\.0\.0\.1:(\d+)/)
      if (match) { clearTimeout(timer); ok('http://127.0.0.1:' + match[1]) }
    })
  })
  await recover(host)
  for (const [mode, streaming] of [['auto', false], ['auto', true], ['force_stream', false], ['force_non_stream', true]]) {
    for (const source of names) {
      await Promise.all(names.map(async target => {
        try { await run(host, source, target, mode, streaming) } catch (error) {
          failures.push(new Error([source, target, mode, streaming].join('/') + ' ' + error.message, { cause: error }))
        }
      }))
    }
  }
  if (failures.length) throw new AggregateError(failures, 'Dialect compatibility failures')
  assert.equal(calls, 64)
  console.log('ok  64 gateway protocol combinations across JSON, SSE and forced stream modes')
} finally {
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
