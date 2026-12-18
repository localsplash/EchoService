'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const basic = (pair) => `Basic ${Buffer.from(pair).toString('base64')}`;

async function readLines(file) {
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('EchoBeat: starts from the environment and journals every Tychron webhook before anything can lose it', { timeout: 15_000 }, async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echobeat-test-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
  const reservation = http.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));

  const env = {
    ...process.env, PORT: String(port), SETTINGS_SOURCE: 'env',
    // No NocoDB and no MySQL exist here: the database write must fail.
    NOCODB_BASE_URL: '', NOCODB_API_TOKEN: '',
    DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'unused', DB_USER: 'unused', DB_PASSWORD: '',
    TRUSTED_CIDR: '10.0.0.0/8',
    TYCHRON_WEBHOOK_BASIC_USER: 'ty-user', TYCHRON_WEBHOOK_BASIC_PASS: 'ty-pass',
    MEDIA_ROOT: path.join(tempDir, 'media'), LOG_DIR: path.join(tempDir, 'logs'),
  };
  const child = spawn(process.execPath, ['src/server.js'], { cwd: path.resolve(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; } });
  while (!output.includes('listening on')) {
    assert.equal(child.exitCode, null, output);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.match(output, /process environment\/EchoBeat read/);

  const origin = `http://127.0.0.1:${port}`;
  const post = (route, body, headers = {}) => fetch(origin + route, { method: 'POST', body, headers });
  const sms = JSON.stringify({ type: 'sms', id: 'msg-1', from: '+12025550100', to: '+12025550199', body: 'a lead' });

  // The database is down: Tychron is asked to redeliver, and the message is on disk.
  assert.equal((await post('/v1/tychron/sms', sms, { Authorization: basic('ty-user:ty-pass'), 'Content-Type': 'application/json' })).status, 503);
  // Wrong credentials are refused, and still kept.
  assert.equal((await post('/v1/tychron/sms', sms, { Authorization: basic('ty-user:wrong') })).status, 401);
  // Not JSON, and JSON of no known type: acknowledged (a retry is the same bytes) and kept.
  assert.equal((await post('/v1/tychron/mms', 'not json at all', { Authorization: basic('ty-user:ty-pass'), 'Content-Type': 'text/plain' })).status, 204);
  assert.equal((await post('/v1/tychron/sms', '{"type":"mystery"}', { Authorization: basic('ty-user:ty-pass') })).status, 204);

  const dir = path.join(tempDir, 'logs', 'inbound');
  const journalFile = (await fs.readdir(dir)).find((name) => name.startsWith('journal-'));
  const entries = await readLines(path.join(dir, journalFile));
  assert.equal(entries.length, 4);
  assert.deepEqual(entries.map((entry) => entry.route), ['/v1/tychron/sms', '/v1/tychron/sms', '/v1/tychron/mms', '/v1/tychron/sms']);
  assert.equal(entries[0].body, sms);
  assert.equal(entries[2].body, 'not json at all');

  const outcomes = new Map((await readLines(path.join(dir, 'outcomes.ndjson'))).map((row) => [row.id, row.status]));
  assert.deepEqual(entries.map((entry) => outcomes.get(entry.id)), [
    'error: HTTP 503', 'rejected', 'ignored: body is not JSON', 'ignored: unknown sms payload type "mystery"',
  ]);

  // The legacy address Tychron already uses: one path for SMS and MMS, any
  // letter case, same journal and same credentials.
  const legacy = '/Messaging/WebhookHandlers/MobileMessages';
  assert.equal((await post(legacy, sms, { Authorization: basic('ty-user:ty-pass') })).status, 503);
  assert.equal((await post(legacy.toLowerCase(), JSON.stringify({ kind: 'mms_forward_req', id: 'mms-1', from: '+12025550100', to: ['+12025550199'], data: {} }), { Authorization: basic('ty-user:ty-pass') })).status, 503);
  assert.equal((await post(legacy, '{"neither":true}', { Authorization: basic('ty-user:ty-pass') })).status, 204);
  assert.equal((await post(legacy, sms)).status, 401);
  assert.equal((await post('/Messaging/WebhookHandlers/Other', sms)).status, 403);
  const later = await readLines(path.join(dir, journalFile));
  assert.equal(later.length, 8);
  const laterOutcomes = new Map((await readLines(path.join(dir, 'outcomes.ndjson'))).map((row) => [row.id, row.status]));
  assert.deepEqual(later.slice(4).map((entry) => laterOutcomes.get(entry.id)), [
    'error: HTTP 503', 'error: HTTP 503', 'ignored: payload has neither a type nor a kind', 'rejected',
  ]);

  // The private API, journal status included, stays closed to an untrusted caller.
  assert.equal((await fetch(`${origin}/api/echobeat/inbound`)).status, 403);
});

async function startEchoBeat(t, overrides, nodeArgs = []) {
  const reservation = http.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const env = {
    ...process.env, PORT: String(port), SETTINGS_SOURCE: 'env',
    NOCODB_BASE_URL: '', NOCODB_API_TOKEN: '',
    DB_HOST: '127.0.0.1', DB_PORT: '1', DB_NAME: 'unused', DB_USER: 'unused', DB_PASSWORD: '',
    TRUSTED_CIDR: '10.0.0.0/8',
    ...overrides,
  };
  const child = spawn(process.execPath, [...nodeArgs, 'src/server.js'], { cwd: path.resolve(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (data) => { output += data; });
  child.stderr.on('data', (data) => { output += data; });
  const exited = once(child, 'exit');
  const stop = async () => { if (child.exitCode === null && child.signalCode === null) { child.kill(); await exited; } };
  t.after(stop);
  while (!output.includes('listening on')) {
    assert.equal(child.exitCode, null, output);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return { origin: `http://127.0.0.1:${port}`, stop };
}

test('EchoBeat: Bandwidth at its legacy addresses, journalled, kept for retry, and apart from Tychron', { timeout: 20_000 }, async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echobeat-bw-test-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));
  const shared = {
    TYCHRON_WEBHOOK_BASIC_USER: 'ty-user', TYCHRON_WEBHOOK_BASIC_PASS: 'ty-pass',
    BANDWIDTH_WEBHOOK_BASIC_USER: 'bw-user', BANDWIDTH_WEBHOOK_BASIC_PASS: 'bw-pass',
    MEDIA_ROOT: path.join(tempDir, 'media'), LOG_DIR: path.join(tempDir, 'logs'),
  };
  const first = await startEchoBeat(t, shared);
  const post = (route, body, auth) => fetch(first.origin + route, {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: basic(auth) } : {}) },
  });

  const inboundPath = '/Messaging/WebhookHandlers/BandwidthMessages';
  const statusPath = '/Messaging/WebhookHandlers/BandwidthDeliveryReceipts';
  const received = JSON.stringify([{
    type: 'message-received', time: '2026-12-18T17:00:00.000Z', to: '+18776356225',
    message: { id: 'bw-in-1', from: '+12025550100', to: ['+18776356225'], text: 'a lead', time: '2026-12-18T17:00:00.000Z' },
  }]);
  const delivered = JSON.stringify([{
    type: 'message-delivered', time: '2026-12-18T17:01:00.000Z', to: '+12025550100',
    message: { id: 'bw-out-1', from: '+19512214111', to: ['+12025550100'] },
  }]);

  // The database is down: Bandwidth is asked to redeliver, not told 200.
  assert.equal((await post(inboundPath, received, 'bw-user:bw-pass')).status, 503);
  assert.equal((await post(statusPath.toLowerCase(), delivered, 'bw-user:bw-pass')).status, 503);
  // Each carrier's credentials open only its own addresses.
  assert.equal((await post(inboundPath, received, 'ty-user:ty-pass')).status, 401);
  assert.equal((await post('/Messaging/WebhookHandlers/MobileMessages', received, 'bw-user:bw-pass')).status, 401);
  assert.equal((await post(statusPath, delivered)).status, 401);
  // Events no retry can store are acknowledged, and kept.
  assert.equal((await post(inboundPath, '[{"type":"mystery"}]', 'bw-user:bw-pass')).status, 200);
  // The /v1 addresses take the same path.
  assert.equal((await post('/v1/bandwidth/inbound', received, 'bw-user:bw-pass')).status, 503);

  const dir = path.join(tempDir, 'logs', 'inbound');
  const journalFile = (await fs.readdir(dir)).find((name) => name.startsWith('journal-'));
  const entries = await readLines(path.join(dir, journalFile));
  assert.deepEqual(entries.map((entry) => entry.route), [
    inboundPath, statusPath.toLowerCase(), inboundPath, '/Messaging/WebhookHandlers/MobileMessages', statusPath, inboundPath, '/v1/bandwidth/inbound',
  ]);
  const outcomes = new Map((await readLines(path.join(dir, 'outcomes.ndjson'))).map((row) => [row.id, row.status]));
  assert.deepEqual(entries.map((entry) => outcomes.get(entry.id)), [
    'error: HTTP 503', 'error: HTTP 503', 'rejected', 'rejected', 'rejected',
    'ignored: no Bandwidth event with a message id and known type', 'error: HTTP 503',
  ]);
  await first.stop();

  // Replay hands Bandwidth entries to the Bandwidth handler: with the database
  // still down all three stay pending. Given to the Tychron parser they would
  // be marked "ignored" and never retried.
  const second = await startEchoBeat(t, { ...shared, TRUSTED_CIDR: '127.0.0.0/8' });
  const replay = await (await fetch(`${second.origin}/api/echobeat/replay`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).json();
  assert.deepEqual(replay, { tried: 3, stored: 0, ignored: 0, failed: 3 });
});

test('EchoBeat: the Bandwidth numbers reply through Bandwidth; every other number still through Tychron', { timeout: 20_000 }, async (t) => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'echobeat-send-test-'));
  t.after(() => fs.rm(tempDir, { recursive: true, force: true }));

  // Both carriers' send APIs, on one local server.
  const carrierCalls = [];
  const carriers = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      carrierCalls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body || '{}') });
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/bandwidth/')) return res.end(JSON.stringify({ id: 'bw-sent-1' }));
      const to = JSON.parse(body || '{}').to;
      return res.end(JSON.stringify({ [String(to).replace(/\D/g, '')]: { id: 'ty-sent-1' } }));
    });
  });
  carriers.listen(0, '127.0.0.1');
  await once(carriers, 'listening');
  t.after(() => new Promise((resolve) => carriers.close(resolve)));
  const carrierBase = `http://127.0.0.1:${carriers.address().port}`;

  const sqlLog = path.join(tempDir, 'sql.ndjson');
  const { origin } = await startEchoBeat(t, {
    TRUSTED_CIDR: '127.0.0.0/8',
    MEDIA_ROOT: path.join(tempDir, 'media'), LOG_DIR: path.join(tempDir, 'logs'),
    FAKE_MYSQL_LOG: sqlLog,
    ECHOBEAT_BANDWIDTH_NUMBERS: '18776356225, 9512214111',
    BANDWIDTH_ACCOUNT_ID: 'acct-1', BANDWIDTH_API_TOKEN: 'bw-token', BANDWIDTH_API_SECRET: 'bw-secret',
    BANDWIDTH_APPLICATION_ID: 'app-1', BANDWIDTH_MESSAGING_API_BASE_URL: `${carrierBase}/bandwidth`,
    TYCHRON_API_TOKEN: 'ty-token', TYCHRON_SMS_URL: `${carrierBase}/tychron/sms`,
  }, ['--require', path.join(__dirname, 'fixtures', 'fakeMysql.js')]);

  const send = (businessNumber, text) => fetch(`${origin}/api/conversations/2025550100/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ businessNumber, text }),
  }).then((response) => response.json());

  assert.equal((await send('8776356225', 'from the toll-free number')).ok, true);
  assert.equal((await send('19512214111', 'from the 951 number')).ok, true);
  assert.equal((await send('2025550199', 'from a Tychron client')).ok, true);

  assert.deepEqual(carrierCalls.map((call) => call.url), ['/bandwidth/users/acct-1/messages', '/bandwidth/users/acct-1/messages', '/tychron/sms']);
  assert.equal(carrierCalls[0].auth, basic('bw-token:bw-secret'));
  assert.deepEqual(carrierCalls[0].body, { applicationId: 'app-1', from: '+18776356225', to: ['+12025550100'], text: 'from the toll-free number' });
  assert.equal(carrierCalls[1].body.from, '+19512214111');
  assert.equal(carrierCalls[2].auth, 'Bearer ty-token');

  // Stored as outbound under Bandwidth's id, so its delivery receipts find it.
  const inserts = (await readLines(sqlLog)).filter((row) => /sms_usp_Message_INS/.test(row.sql));
  assert.equal(inserts[0].params[0], 'bw-sent-1');
  assert.equal(inserts[0].params[2], 8776356225);

  const status = await (await fetch(`${origin}/api/echobeat/bandwidth`)).json();
  assert.deepEqual(status.numbers, ['18776356225', '19512214111']);
  assert.deepEqual(status.account, { accountId: true, apiToken: true, apiSecret: true, applicationId: true });
  assert.equal(status.callbackAuth, false);
  assert.equal(status.callbacks.inbound, '/Messaging/WebhookHandlers/BandwidthMessages');
  assert.equal(JSON.stringify(status).includes('bw-secret'), false);
});
