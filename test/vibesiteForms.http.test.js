'use strict';
/** The real service over HTTP, with settings from the environment and no database. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const SECRET = crypto.randomBytes(32).toString('hex');

test('only the exact address is open, and only to signed requests of a modest size', { timeout: 15_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'echo-vibesite-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), SETTINGS_SOURCE: 'env', DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'x', DB_USER: 'x', DB_PASSWORD: '',
      trustedCIDR: '10.0.0.0/8', TRUSTED_CIDR: '10.0.0.0/8', MEDIA_ROOT: path.join(dir, 'media'), LOG_DIR: path.join(dir, 'logs'), VIBESITE_WEBHOOK_SECRET: SECRET },
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += data; });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null) { child.kill(); await exited; } });
  while (!output.includes('listening on')) {
    assert.equal(child.exitCode, null, output);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  const post = (address, body, sign = true) => {
    const at = String(Math.floor(Date.now() / 1000));
    return fetch(`http://127.0.0.1:${port}${address}`, { method: 'POST', body, headers: { 'Content-Type': 'application/json',
      ...(sign && { 'X-VibeSite-Timestamp': at, 'X-VibeSite-Signature': `v1=${crypto.createHmac('sha256', SECRET).update(`${at}.${body}`).digest('hex')}` }) } }).then((r) => r.status);
  };
  const event = JSON.stringify({ ct_number: '+16575550144', form_fill_source: 'VibeSite', event_type: 'VIBESITE_FORM_SUBMITTED_V1', event_id: 'event-0001',
    event_timestamp: Date.now() - 1000, resource_data: { hostname: 'example.com', profile_id: 1 }, data: { fieldsData: [{ field_label: 'Name', field_value: 'Zoë' }] } }, null, 1);
  const address = '/v1/vibesite/form-submissions/';
  assert.equal(await post(address, event, false), 401);
  assert.equal(await post(address, '{}'), 422);
  assert.equal(await post(address, event), 503); // signed and valid, but there is no database: the sender retries
  assert.equal(await post(address, 'x'.repeat(129 * 1024)), 413);
  for (const other of [`${address}x`, '/v1/vibesite/other', '/v1/vibesite/', '/api/echobeat/vibesite-formfills', '/api/echobeat/vibesite-formfills/1/retry']) {
    assert.equal(await post(other, event), 403, other);
  }
  assert.doesNotMatch(output, new RegExp(SECRET));
});
