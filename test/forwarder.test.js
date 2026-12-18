'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decide, alertText, parseClients, definitelyNotSent } = require('../src/forwarder');

const client = { businessName: 'Acme Roofing', trackingNumber: '18022036436', forwardTo: 8025550111 };
const message = (spam = {}) => ({ iMessageId: 1, iBusinessNumber: 8022036436, iCustomerNumber: 2025550100, judged: 0, verdict: null, senderSpam: null, ...spam });

test('the alert names only the 10-digit tracking number in the link', () => {
  assert.equal(alertText(8022036436), 'Local Splash lead: View or reply at https://echobeat.localsplash.com/8022036436');
  assert.equal(alertText('18022036436', 'https://example.test'), 'Local Splash lead: View or reply at https://example.test/8022036436');
});

test('spam is never forwarded', () => {
  // Flagged sender, whatever this message's own verdict and whether the check is on.
  for (const active of [true, false]) {
    assert.deepEqual(decide(message({ senderSpam: 1, judged: 1, verdict: 0 }), client, active), { action: 'skip', reason: 'spam' });
    assert.deepEqual(decide(message({ senderSpam: 1 }), client, active), { action: 'skip', reason: 'spam' });
  }
  // Judged spam (the sender flag normally follows, but the verdict alone is enough).
  assert.deepEqual(decide(message({ judged: 1, verdict: 1 }), client, true), { action: 'skip', reason: 'spam' });
});

test('while the spam check is active, a message waits for its verdict', () => {
  assert.deepEqual(decide(message(), client, true), { action: 'wait', reason: 'spam check' });
  assert.deepEqual(decide(message({ judged: 1, verdict: 0 }), client, true), { action: 'forward' });
  // Could not be judged after five tries: kept as not spam, like the inbox does.
  assert.deepEqual(decide(message({ judged: 1, verdict: null }), client, true), { action: 'forward' });
});

test('with the spam check off, only a flagged sender stops a forward', () => {
  assert.deepEqual(decide(message(), client, false), { action: 'forward' });
});

test('a person\'s "not spam" releases the sender', () => {
  assert.deepEqual(decide(message({ senderSpam: 0, judged: 1, verdict: 1 }), client, true), { action: 'forward' });
  assert.deepEqual(decide(message({ senderSpam: 0 }), client, true), { action: 'forward' });
});

test('unlisted numbers and the client\'s own phone are not forwarded', () => {
  assert.deepEqual(decide(message({ judged: 1, verdict: 0 }), undefined, true), { action: 'skip', reason: 'unlisted' });
  assert.deepEqual(decide(message({ iCustomerNumber: 8025550111, judged: 1, verdict: 0 }), client, true), { action: 'skip', reason: 'own-number' });
});

test('reads EchoWeb\'s clients.json, keyed by the stored 10-digit number', () => {
  const { byNumber, savedAt } = parseClients(JSON.stringify({
    savedAt: '2026-12-18T00:00:00.000Z',
    clients: [
      { businessName: 'Acme Roofing', trackingNumber: '18022036436', forwardToNumber: '18025550111' },
      { businessName: 'Bad row', trackingNumber: '8022036437', forwardToNumber: '18025550112' },
    ],
  }));
  assert.equal(savedAt, '2026-12-18T00:00:00.000Z');
  assert.equal(byNumber.size, 1);
  assert.deepEqual(byNumber.get(8022036436), client);
  assert.throws(() => parseClients('{"nope":1}'), /no "clients" list/);
});

test('only a send that plainly did not go is retried automatically', () => {
  assert.equal(definitelyNotSent({ notSent: true }), true);
  assert.equal(definitelyNotSent({ response: { status: 400 } }), true);
  assert.equal(definitelyNotSent({ response: { status: 429 } }), true);
  // A server error or no answer may have sent it: a person decides.
  assert.equal(definitelyNotSent({ response: { status: 502 } }), false);
  assert.equal(definitelyNotSent(new Error('fetch failed')), false);
  assert.equal(definitelyNotSent({ timedOut: true }), false);
});

test('a sweep claims before it sends, sends once, and records the result', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const forwarder = require('../src/forwarder');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forward-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  process.env.ECHOBEAT_CLIENTS_JSON = path.join(dir, 'clients.json');
  fs.writeFileSync(process.env.ECHOBEAT_CLIENTS_JSON, JSON.stringify({
    clients: [{ businessName: 'Acme Roofing', trackingNumber: '18022036436', forwardToNumber: '18025550111' }],
  }));

  // Just enough of MySQL: forward rows by message id, and the queries the sweep makes.
  const forwards = new Map();
  const inbound = [
    { iMessageId: 1, iBusinessNumber: 8022036436, iCustomerNumber: 2025550100, judged: 1, verdict: 0, senderSpam: null },
    { iMessageId: 2, iBusinessNumber: 8022036436, iCustomerNumber: 2025550101, judged: 1, verdict: 1, senderSpam: 1 },
    { iMessageId: 3, iBusinessNumber: 8022036436, iCustomerNumber: 2025550102, judged: 0, verdict: null, senderSpam: null },
  ];
  const log = [];
  const db = {
    async query(sql, params = []) {
      if (sql.startsWith('SELECT sKey')) return [[{ sKey: 'forward.mode', sValue: 'on' }]];
      if (sql.includes("f.sStatus = 'retry'")) return [[]];
      if (sql.includes('FROM sms_tbl_Message m')) return [inbound.filter((m) => m.iMessageId > params[0] && !forwards.has(m.iMessageId)).map((m) => ({ ...m, iAttempts: 0 }))];
      if (sql.startsWith('CALL echobeat_usp_Forward_CLAIM')) {
        log.push(['claim', params[0]]);
        if (forwards.has(params[0])) return [[[{ claimed: 0 }]]];
        forwards.set(params[0], { status: params[3] });
        return [[[{ claimed: 1 }]]];
      }
      if (sql.startsWith('CALL echobeat_usp_Forward_SET')) {
        log.push(['set', params[0], params[1], params[2]]);
        forwards.set(params[0], { status: params[1], id: params[2] });
        return [[]];
      }
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
  forwarder._setForTest({
    echoDb: () => db,
    send: async (args) => { log.push(['send', args.to, args.text]); return { id: 'ty-1' }; },
    spamCheckActive: async () => true,
  });
  await forwarder.sweep();
  await forwarder.sweep();
  assert.deepEqual(log, [
    ['claim', 1],
    ['send', 8025550111, 'Local Splash lead: View or reply at https://echobeat.localsplash.com/8022036436'],
    ['set', 1, 'sent', 'ty-1'],
  ]);
  assert.equal(forwards.size, 1, 'spam and unjudged messages get no row');
});
