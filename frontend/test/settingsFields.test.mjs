import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { fileURLToPath, URL } from 'node:url';
import test from 'node:test';
import { build } from 'esbuild';

const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL('../src/pages/settings/fields.ts', import.meta.url))],
  bundle: true, write: false, platform: 'node', format: 'esm',
});
const { readPrices, serializePrices, initialCleanup, cleanupPayload, retentionNotice, validRetentionClock, validRetentionZone } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
);

test('native retention explicitly distinguishes a disabled journal from a row cap', () => {
  assert.match(retentionNotice(0), /关闭新增/);
  assert.match(retentionNotice(25), /25 条/);
  assert.match(retentionNotice(10000), /10,000/);
});

test('native cleanup time uses UTC and explicit fixed offsets through 14 hours', () => {
  for (const zone of [undefined, '', 'UTC', '+08:00', '-04:30', '+13:59', '-14:00', '+14:00']) {
    assert.equal(validRetentionZone(zone), true);
  }
  for (const zone of [null, 'Asia/Shanghai', 'UTC+8', ' +08:00 ', '08:00', '+8:00', '14', '-14:01', '+15:00', '+03:60', 8]) {
    assert.equal(validRetentionZone(zone), false);
  }
});

test('cleanup clock uses the backend HH:MM contract and the default only when absent', () => {
  for (const valid of [undefined, '00:00', '03:00', '23:59']) assert.equal(validRetentionClock(valid), true);
  for (const invalid of [null, '', '3am', '3:00', '10:60', '24:00', '12:30:00']) assert.equal(validRetentionClock(invalid), false);
});

test('price drafts preserve explicit zero and automatic cached prices and reject duplicates', () => {
  const prices = { 'model-v1': '1,2,0', default: '0.001,0.01' };
  const rows = readPrices(prices);
  assert.deepEqual(serializePrices(rows), prices);
  assert.equal(serializePrices([]), null);
  assert.throws(() => serializePrices([...rows, { ...rows[1], prefix: ' default ' }]), /重复/);
  assert.throws(() => serializePrices([{ ...rows[0], prefix: '' }]), /前缀/);
  assert.throws(() => serializePrices([{ ...rows[0], input: '1,2' }]), /数字/);
});

test('cleanup preview and execution use identical filters, including a false success flag', () => {
  const draft = { ...initialCleanup, result: 'failed', flagged: true, codes: '401，429,401', provider: ' east ', model: 'alpha' };
  const preview = cleanupPayload(draft, true);
  assert.deepEqual(preview, { dry_run: true, action: 'clear_fields', fields: initialCleanup.fields, older_than_hours: 168,
    flagged_only: true, success: false, status_codes: [401, 429], provider: 'east', model: 'alpha' });
  assert.ok(preview.fields.includes('upstream_response_headers'));
  assert.ok(!preview.fields.includes('text'));
  assert.deepEqual(cleanupPayload(draft, false), { ...preview, dry_run: false });
  const deletion = cleanupPayload({ ...initialCleanup, action: 'delete_rows', time: 'custom_range', start: '2026-03-02T12:00' }, true);
  assert.deepEqual(deletion, { dry_run: true, action: 'delete_rows', flagged_only: false, start_time: new Date('2026-03-02T12:00').toISOString() });
});

test('invalid filters never turn into an unbounded cleanup', () => {
  for (const patch of [{ fields: [] }, { codes: '404,abc' }, { codes: '600' }, { hours: '0' }, { hours: '1.5' },
    { time: 'custom_range' }, { time: 'custom_range', start: '2026-03-03', end: '2026-03-01' }]) {
    for (const preview of [true, false]) assert.throws(() => cleanupPayload({ ...initialCleanup, ...patch }, preview));
  }
});
