import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/lib/serverCapabilities.ts', import.meta.url))],
  bundle: true, write: false, platform: 'node', format: 'esm',
  plugins: [{
    name: 'no-router',
    setup(builder) {
      builder.onResolve({ filter: /^react-router-dom$/ }, () => ({ path: 'router', namespace: 'test' }));
      builder.onLoad({ filter: /^router$/, namespace: 'test' }, () => ({
        contents: 'export const useOutletContext = () => null;',
      }));
    },
  }],
});
const { accountInput, accountStatus, browserHelp, canAuthorize, canImportRefresh, manualCallback, parseAccountJson, providerSettings, refreshHelp, useServerCapabilities } =
  await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const native = { oauth_json_import: true, oauth_refresh_engines: ['codex'] };

test('legacy servers retain raw refresh import when capabilities are absent', () => {
  assert.deepEqual(useServerCapabilities(), {});
  assert.deepEqual(accountInput(' fixture ', {}, 'legacy'), { refresh_token: 'fixture' });
  assert.equal(refreshHelp({}, 'legacy'), '');
});

test('native import removes unrelated fields and does not accept private keys', () => {
  const input = JSON.stringify({
    provider: 'different', type: 'ignored', key_id: 'local-account', notes: 'omit',
    credentials: { access_token: 'fixture', expires_at: 1800000000, account_id: 'sample' },
  });
  assert.deepEqual(accountInput(input, native, 'codex'), {
    access_token: 'fixture', key_id: 'local-account', account_id: 'sample', expires_at: 1800000000,
  });
  for (const rejected of ['{"private_key":"hidden"}', '{"nested":{"service_account_json":"hidden"}}',
    '{"access_token":"hidden"', '["hidden"]', 'hidden\nanother']) {
    assert.throws(() => accountInput(rejected, native, 'codex'), error => !error.message.includes('hidden'));
  }
  assert.throws(() => parseAccountJson('[{"credentials":{"private_key":"hidden"}}]'), /私钥/);
  assert.throws(() => accountInput('{"refresh_token":"fixture"}', native, 'vertex-gemini'), /access_token/);
});

test('OAuth guidance reflects configured engines, supported providers and expiry', () => {
  assert.equal(canImportRefresh(native, 'vertex-claude'), false);
  assert.equal(canImportRefresh(native, 'gemini-cli'), true);
  assert.match(refreshHelp(native, 'claude-code'), /OAUTH_CLAUDE_CODE_CLIENT_ID/);
  assert.match(refreshHelp(native, 'codex'), /已配置自动刷新/);
  assert.equal(accountStatus({ status: 'needs_refresh' }), '待刷新');
  assert.equal(accountStatus({ status: 'expired' }), '已过期');
  assert.match(accountStatus({ status: 'active', expires_at: 1800000000 }), /到期时间/);
});

test('browser login is limited to configured native issuers, preserving legacy controls', () => {
  const features = { oauth_browser: true, oauth_browser_engines: ['codex'] };
  assert.equal(canAuthorize({}, 'legacy'), true);
  assert.equal(canAuthorize(features, 'codex'), true);
  assert.equal(canAuthorize(features, 'claude-code'), false);
  assert.equal(canAuthorize({ ...features, oauth_browser: false }, 'codex'), false);
  assert.equal(browserHelp(features, 'codex'), '');
  assert.match(browserHelp(features, 'claude-code'), /OAUTH_CLAUDE_CODE_REDIRECT_URI/);
});

test('manual login validates redirect address, issuer and state without reflecting authorization codes', () => {
  const login = { state: 'sample', redirectUri: 'http://127.0.0.1:8800/callback', issuer: 'https://login.invalid' };
  const url = login.redirectUri + '?code=private%2Bitem&state=sample&iss=https%3A%2F%2Flogin.invalid';
  assert.deepEqual(manualCallback(url, login), {
    code: 'private+item', state: 'sample', iss: login.issuer, redirect_uri: login.redirectUri,
  });
  assert.deepEqual(manualCallback('private#sample', login), { code: 'private#sample', state: 'sample' });
  assert.deepEqual(manualCallback('https://old.invalid/?code=private', { state: 'sample' }), {
    code: 'private', state: 'sample',
  });
  for (const invalid of [url.replace('8800', '8801'), url.replace('callback', 'other'), url.replace('sample', 'wrong'),
    url.replace('login.invalid', 'other.invalid'), url + '&code=second', url + '&state=sample', url + '&error=private',
    url.replace('&state=sample', ''), url + '#private', 'private#wrong']) {
    assert.throws(() => manualCallback(invalid, login), error => !error.message.includes('private'));
  }
});

test('native channel text settings preserve legacy top-level configuration', () => {
  const provider = { project: 'project-id', aws_region: 'us-west-2', account_id: 'account',
    aws_secret_key: 'private', preferences: { weight: 5, aws_region: 'us-east-1' } };
  const fields = ['project_id', 'cf_account_id', 'aws_region', 'aws_secret_key'].map(key => ({ key, type: 'text' }));
  assert.deepEqual(providerSettings(provider, fields),
    { project_id: 'project-id', cf_account_id: 'account', aws_region: 'us-west-2', weight: 5 });
  assert.deepEqual(providerSettings(provider), provider.preferences);
});
