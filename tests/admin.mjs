// Exercise the compiled control plane over loopback with a private, disposable
// database. All account handles, passwords and tokens below are test fixtures.
import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const binary = resolve(process.env.ZOAHOLIC_BIN || fileURLToPath(new URL('../target/zoaholic', import.meta.url)))
const data = await mkdtemp(join(tmpdir(), 'zoaholic-admin-test-'))
const generate = () => randomBytes(24).toString('hex')
const password = generate(), service = generate(), child = generate(), upstream = generate()
const temporary = generate(), renewable = generate(), clientSecret = generate()
const redirectUri = 'http://127.0.0.1:8500/done'
let instance, host, token = '', diagnostics = ''

async function start() {
  instance = spawn(binary, [], {
    cwd: data, env: {
      PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', DATA_DIR: data,
      TIMEOUT: '420', STREAM_HEADER_TIMEOUT: '22', KEEPALIVE_INTERVAL: '0',
      OAUTH_CODEX_CLIENT_ID: 'sample', OAUTH_CODEX_CLIENT_SECRET: clientSecret, OAUTH_CODEX_REDIRECT_URI: redirectUri,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  await new Promise((done, reject) => {
    const timeout = setTimeout(() => reject(new Error('Admin test startup timed out')), 15000)
    instance.once('error', error => { clearTimeout(timeout); reject(error) })
    instance.once('exit', () => { clearTimeout(timeout); reject(new Error('Server stopped during startup')) })
    instance.stderr.on('data', chunk => {
      diagnostics += String(chunk)
      const match = String(chunk).match(/listening on 127\.0\.0\.1:(\d+)/)
      if (match) {
        host = 'http://127.0.0.1:' + match[1]
        clearTimeout(timeout)
        done()
      }
    })
  })
}

async function stop() {
  if (!instance || instance.exitCode !== null || instance.signalCode) return
  const exit = once(instance, 'exit')
  instance.kill('SIGTERM')
  const force = setTimeout(() => instance.kill('SIGKILL'), 5000)
  const [code] = await exit
  clearTimeout(force)
  assert.equal(code, 0)
}

async function request(method, path, body, expect = 200, key = token) {
  const headers = { 'content-type': 'application/json' }
  if (key) headers.authorization = 'Bearer ' + key
  const response = await fetch(host + path, {
    method, body: JSON.stringify(body), headers, signal: AbortSignal.timeout(15000), redirect: 'error',
  })
  const text = await response.text()
  assert.equal(response.status, expect, method + ' ' + path + ' returned ' + response.status)
  assert.match(response.headers.get('cache-control') || '', /no-store/)
  for (const secret of [password, temporary, renewable, clientSecret]) assert(!text.includes(secret), 'private account data in response')
  if (path === '/v1/oauth/batch_import' && expect === 200) {
    assert.match(response.headers.get('content-type') || '', /application\/x-ndjson/)
    return text.trim().split('\n').map(line => JSON.parse(line))
  }
  return JSON.parse(text)
}
const get = (path, status, key) => request('GET', path, undefined, status, key)
const post = (path, body, status, key) => request('POST', path, body, status, key)

try {
  await start()
  const credentials = { username: 'console', password }
  assert.equal((await get('/setup/status')).needs_setup, true)
  await post('/setup/init', { ...credentials, confirm_password: generate() }, 400)
  assert.equal((await get('/setup/status')).has_admin_user, false)
  const setup = { ...credentials, confirm_password: password, admin_api_key: service }
  assert((await post('/setup/init', setup)).admin_api_key === service)
  await post('/setup/init', setup, 409)
  token = (await post('/auth/login', credentials)).access_token
  assert.equal((await get('/auth/me')).role, 'admin')
  await get('/auth/me', 403, service)
  await get('/v1/api_config', 403, '')
  const config = (await get('/v1/api_config')).api_config
  const parent = config.api_keys[0]
  assert(parent.id && parent.api === service)
  const keys = [parent, { id: 'sub', api: child, parent_id: parent.id, preferences: { quota: { request: '2/min' } } }]
  await post('/v1/api_config/update', { api_keys: keys, preferences: { model_timeout: 120 } })
  const view = await get('/v1/api_config')
  assert.deepEqual(view.timeout_defaults, { model_timeout: 420, stream_header_timeout: 22, keepalive_interval: 0 })
  assert.deepEqual(view.effective_keys.sub.model, ['all'])
  assert(!('role' in view.effective_keys.sub))
  assert(!('api' in view.effective_keys.sub))
  assert(!('model' in view.api_config.api_keys[1]))
  await post('/v1/api_config/update', { api_keys: [{ ...parent, parent_id: 'sub' }, keys[1]] }, 400)
  await post('/v1/api_config/update', { preferences: { model_timeout: 0 } }, 400)
  assert.equal((await get('/v1/api_config')).api_config.preferences.model_timeout, 120)
  for (const path of ['/v1/api_config', '/v1/channels', '/v1/workspace/tree', '/v1/oauth/accounts',
    '/v1/plugins', '/v1/backend_logs', '/v1/logs', '/v1/playground/keys']) {
    await get(path, 403, child)
  }
  await post('/v1/channels/fetch_models', {}, 403, child)
  const rejected = await post('/v1/channels/fetch_models', {
    engine: 'openai', api_key: upstream, base_url: 'http://127.0.0.1:1/v1',
    preferences: { proxy: 'http://127.0.0.1:1' },
  }, 403)
  assert.match(rejected.detail, /ALLOW_PRIVATE_UPSTREAMS/)
  await get('/v1/token_usage', 200, child)
  assert((await get('/v1/generate-api-key')).api_key.startsWith('zk-'))
  assert((await get('/v1/playground/keys')).keys.some(entry => entry.api === child))
  const quotas = await get('/v1/api_keys_states')
  assert(quotas.quota_states[child]['key:request:default'])
  assert((await post('/v1/api_keys/quota/reset', { api_key: child, status_key: 'key:request:default' })).success)
  const provider = { provider: '示例 一', engine: 'openai', api: upstream, model: [{ original: 'alias' }] }
  const id = encodeURIComponent(provider.provider)
  await post('/v1/providers', provider, 201)
  await post('/v1/providers', provider, 409)
  await request('PUT', '/v1/providers/' + id, { provider: 'new', engine: 'openai' })
  await get('/v1/providers/' + id, 404)
  assert((await get('/v1/providers/new')).provider.api === upstream)
  const available = await post('/v1/channels/models_by_groups', { groups: ['default'] })
  assert(available.models.some(model => model.id === 'alias'))
  await post('/v1/plugins/image_filter/disable', {})
  assert.equal((await get('/v1/plugins/image_filter')).enabled, false)
  await post('/v1/plugins/image_filter/enable', {})
  assert.equal((await get('/v1/plugins/image_filter')).enabled, true)
  await post('/v1/plugins/upload', {}, 501)
  await get('/v1/workspace/read?path=private', 403)
  const files = await get('/v1/workspace/tree')
  assert.deepEqual(files.entries.map(entry => entry.name), ['api.json'])
  const workspace = JSON.parse((await get('/v1/workspace/read?path=api.json')).content)
  workspace.preferences.model_timeout = 150
  await post('/v1/workspace/write', { path: 'api.json', content: JSON.stringify(workspace) })
  assert.equal((await get('/v1/api_config')).api_config.preferences.model_timeout, 150)

  // This suite never contacts an OAuth issuer. A valid exchange is covered
  // with synthetic responses in the Blood tests.
  const features = (await get('/v1/system/version')).capabilities
  assert.deepEqual(features.oauth_browser_engines, ['codex'])
  const authorize = '/v1/oauth/authorize?provider=sample&type=codex'
  await get(authorize, 403, child)
  await get('/v1/oauth/authorize?provider=sample&type=claude-code', 501)
  const login = await get(authorize)
  assert.equal(login.mode, 'manual')
  const consent = new URL(login.auth_url)
  assert.equal(consent.origin, 'https://auth.openai.com')
  assert.equal(consent.searchParams.get('redirect_uri'), redirectUri)
  assert.equal(consent.searchParams.get('state'), login.state)
  assert.equal(consent.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(consent.searchParams.get('code_challenge')?.length, 43)
  assert(!consent.searchParams.has('code_verifier'))
  await post('/v1/oauth/exchange', { code: 'fixture', state: 'unknown', provider: 'sample' }, 400)
  const engine = 'claude-code'
  await post('/v1/providers', { provider: 'accounts', engine, api: [], model: ['sample'] }, 201)
  const account = { provider: 'accounts', key_id: 'first', type: engine, access_token: temporary, refresh_token: renewable }
  await post('/v1/oauth/import', account, 403, child)
  await post('/v1/oauth/import', account)
  const list = () => get('/v1/oauth/accounts?provider=accounts')
  assert.equal((await list()).first.status, 'active')
  await request('PUT', '/v1/oauth/accounts/first/rename', { provider: 'accounts', new_key_id: 'renamed' })
  const events = await post('/v1/oauth/batch_import', {
    provider: 'accounts', type: engine,
    data: [{ key_id: 'second', access_token: temporary }, { key_id: 'stale', access_token: temporary, expires_at: 1 }],
  })
  assert.equal(events.at(-1).success, 1)
  assert.equal(events.at(-1).skipped, 1)
  assert.deepEqual(Object.keys(await list()).sort(), ['renamed', 'second'])
  await get('/v1/oauth/export?provider=accounts', 403)
  await get('/v1/workspace/download?path=api.json')
  await get('/v1/api_config')
  const dashboard = await get('/v1/stats/dashboard?hours=24&tz_offset_minutes=330')
  assert.equal(dashboard.summary.requests, 0)
  assert.equal(dashboard.timeseries.length, 97)
  assert.deepEqual((await get('/v1/logs')).items, [])
  assert((await post('/v1/logs/cleanup', {})).dry_run)
  await stop()
  await start()
  assert.equal((await get('/auth/me')).username, 'console')
  assert.deepEqual(Object.keys(await list()).sort(), ['renamed', 'second'])
  await request('DELETE', '/v1/oauth/accounts/renamed?provider=accounts')
  assert.deepEqual(Object.keys(await list()), ['second'])
  const current = (await get('/v1/providers/accounts')).provider
  assert.deepEqual(current.api, ['second'])
  await request('DELETE', '/v1/providers/accounts')
  assert.deepEqual(await list(), {})
  await request('DELETE', '/v1/providers/new')
  for (const secret of [password, temporary, renewable, token, upstream, service, child, clientSecret, login.state]) {
    assert(!diagnostics.includes(secret), 'credential in server diagnostics')
  }
  console.log('Admin HTTP, persistence, account isolation and access controls passed')
} finally {
  await stop()
  await rm(data, { recursive: true, force: true })
}
