import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'

// Use the actual first-run flow for tests which boot with a seeded catalog.
export function withRecovery(config) {
  const api = randomBytes(32).toString('hex')
  config.api_keys.push({ api, role: 'admin', model: ['all'] })
  return async url => {
    const headers = { authorization: 'Bearer ' + api, 'content-type': 'application/json' }
    const pending = await fetch(new URL('/v1/models', url), { headers, signal: AbortSignal.timeout(5000) })
    assert.equal(pending.status, 503, 'seeded key must not unlock a pending setup')
    await pending.arrayBuffer()
    const generate = await fetch(new URL('/v1/chat/completions', url), {
      method: 'POST', headers, signal: AbortSignal.timeout(5000), body: '{}',
    })
    assert.equal(generate.status, 503)
    await generate.arrayBuffer()
    const password = randomBytes(24).toString('hex')
    const result = await fetch(new URL('/setup/init', url), {
      method: 'POST', headers, signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ username: 'operator', password, confirm_password: password }),
    })
    assert.equal(result.status, 200, 'recover administrator with the explicit setup key')
    assert((await result.json()).admin_api_key === api)
  }
}
