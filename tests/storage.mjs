// Exercise disk-level recovery and backwards compatibility against synthetic data.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { pbkdf2Sync, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const bin = resolve(process.env.ZOAHOLIC_BIN ?? join(root, 'target/zoaholic'))
const dir = await mkdtemp(join(tmpdir(), 'zoaholic-migration-'))
const state = join(dir, 'db')
const env = { PATH: process.env.PATH, PORT: '0', HOST: '127.0.0.1', DATA_DIR: state }
const legacy = join(dir, 'old.db')
const filename = join(dir, 'seed.yaml')
const current = join(dir, 'current.json')
const previous = join(dir, 'previous.json')
const username = 'operator'
const key = randomBytes(28).toString('hex')
const password = randomBytes(16).toString('hex')
const salt = randomBytes(16)
const digest = pbkdf2Sync(password, salt, 120000, 32, 'sha256')
const hash = ['pbkdf2_sha256', 120000, salt.toString('base64'), digest.toString('base64')].join('$')
const config = { providers: [], api_keys: [{ api: key, role: 'admin', model: ['all'] }] }
let server
function run(args, expected, opts = {}) {
  const child = spawnSync(bin, args, { cwd: dir, env: { ...env, ...opts }, timeout: 10000, encoding: 'utf8' })
  assert.equal(child.status, expected, 'unexpected command result for ' + args[0])
  for (const value of [password, key, hash]) assert(!(child.stdout + child.stderr).includes(value))
}
try {
  const db = new DatabaseSync(legacy)
  db.exec('CREATE TABLE admin_user(id INT PRIMARY KEY,username TEXT,password_hash TEXT,jwt_secret TEXT)')
  db.exec('CREATE TABLE app_config(id INT PRIMARY KEY,config_yaml TEXT,config_json TEXT)')
  db.prepare('INSERT INTO admin_user VALUES (1, ?, ?, NULL)').run(username, hash)
  db.prepare('INSERT INTO app_config VALUES (1, NULL, ?)').run(JSON.stringify(config))
  db.close()
  const before = await readFile(legacy)
  await writeFile(join(dir, 'api.yaml'), '{"api_keys":[]}', { mode: 0o600 })
  run(['--import-legacy', legacy], 0, { CONFIG_YAML: '{"api_keys":[]}' })
  run(['--import-legacy', legacy], 1)
  assert((await readFile(legacy)).equals(before), 'legacy file was modified')
  const yaml = 'providers:\n  - provider: sample\n    engine: openai\n    model: [alpha]\napi_keys:\n  - api: ' + JSON.stringify(key) + '\n    role: admin\n    model: [all]\n'
  await writeFile(filename, yaml, { mode: 0o600 })
  run(['--check-config', filename], 0)
  run(['--import-config', filename], 0)
  await writeFile(filename, 'api_keys: [\n', { mode: 0o600 })
  run(['--check-config', filename], 1)
  run(['--import-config', filename], 1)
  run(['--export-config', current], 0)
  run(['--export-config', current], 1)
  run(['--export-previous', previous], 0)
  assert.equal((await stat(current)).mode & 0o077, 0)
  const saved = JSON.parse(await readFile(current, 'utf8'))
  const old = JSON.parse(await readFile(previous, 'utf8'))
  assert.equal(saved.providers[0].model[0], 'alpha')
  assert.deepEqual(old.providers, [])
  assert(old.api_keys[0].api === key, 'legacy credentials superseded by a bootstrap seed')
  assert(saved.api_keys[0].id && old.api_keys[0].id === saved.api_keys[0].id)
  for (const p of [current, previous]) {
    const bytes = await readFile(p, 'utf8')
    assert(!bytes.includes('password_hash') && !bytes.includes('jwt_secret'))
  }
  const alias = join(dir, 'alias')
  await symlink(state, alias, 'dir')
  server = spawn(bin, [], { cwd: dir, env: { ...env, DATA_DIR: alias }, stdio: ['ignore', 'ignore', 'pipe'] })
  const host = await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error('listen timeout')), 8000)
    server.once('exit', () => { clearTimeout(timer); fail(new Error('could not open data directory through parent symlink')) })
    server.stderr.on('data', data => {
      const match = String(data).match(/127\.0\.0\.1:(\d+)/)
      if (match) { clearTimeout(timer); ok('http://127.0.0.1:' + match[1]) }
    })
  })
  run(['--import-config', previous], 1)
  const res = await fetch(host + '/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
  })
  assert.equal(res.status, 200)
  assert((await res.json()).access_token)
  const catalog = await fetch(host + '/v1/models', { headers: { Authorization: 'Bearer ' + key } })
  assert.equal(catalog.status, 200)
  assert.equal((await catalog.json()).data[0].id, 'alpha')
  const ended = once(server, 'exit')
  server.kill('SIGTERM')
  assert.equal((await ended)[0], 0)
  server = null
  run(['--import-config', previous], 0)
  const link = join(dir, 'linked.db')
  await symlink(legacy, link)
  run(['--import-legacy', link], 1, { DATA_DIR: join(dir, 'fresh') })
  assert((await readFile(legacy)).equals(before))
  console.log('ok  read-only legacy import, last good config, private export, single writer, login, symlinks')
} finally {
  if (server?.exitCode === null) server.kill('SIGTERM')
  await rm(dir, { recursive: true, force: true })
}
