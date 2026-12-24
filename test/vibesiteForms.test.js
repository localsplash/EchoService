'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const forms = require('../src/vibesiteForms');
const duda = require('../src/dudaForms');

const SECRET = 'test-secret-test-secret-test-secret-0001';
const REAL_NUMBER = '8025550111'; // the client's own number: only the client list may supply it
const client = { businessName: 'Example Appliance', trackingNumber: '16575550144', forwardTo: Number(REAL_NUMBER) };
const clients = () => ({ byNumber: new Map([[6575550144, client]]), fault: null });

const lead = [['Name', 'Jane Doe', 'text'], ['Phone', '(555) 555-0100', 'tel'], ['Email', 'jane@example.com', 'email'], ['Message', 'My dryer is broken.', 'message']];
const event = (over = {}, { resource = {}, fields = lead, data = {} } = {}) => ({
  ct_number: '+16575550144',
  form_fill_source: 'VibeSite',
  event_type: 'VIBESITE_FORM_SUBMITTED_V1',
  event_id: '0b9f6f1e-3c52-4a55-9d1b-6b1f3c1c9a10',
  event_timestamp: 1794510048687,
  resource_data: { hostname: 'example-appliance.com', profile_id: 12345, ...resource },
  data: { formId: 'request-service', fieldsData: fields.map(([field_label, field_value, field_type]) => ({ field_label, field_value, field_type })), ...data },
  ...over,
});

/** The table's rules in memory: one row per dedupe key, claims move a row once. */
function fakeDb({ fail = false, mode = 'on' } = {}) {
  const rows = [];
  const calls = [];
  const copy = (list) => list.map((row) => ({ ...row }));
  const query = async (sql, args = []) => {
    calls.push([sql, args]);
    if (fail) throw new Error('database down');
    assert.doesNotMatch(sql, /echobeat_tbl_FormFill|echobeat_usp_FormFill/, 'VibeSite must not touch the Duda table');
    if (sql.includes('_INS(')) {
      const [sDedupeKey, sEventId, sHostname, iProfileId, number, , sPayload] = args;
      if (rows.some((row) => row.sDedupeKey === sDedupeKey)) return [[[{ inserted: 0 }]]];
      rows.push({ iFormFillId: rows.length + 1, sDedupeKey, sEventId, sHostname, iProfileId, iTrackingNumber: Number(number), sPayload,
        sStatus: 'new', iAttempts: 0, iSpamAttempts: 0, idleSeconds: 0, bOutcomeUnknown: 0 });
      return [[[{ inserted: 1 }]]];
    }
    if (sql.includes('_SET(') && sql.includes('VibeSite')) {
      const [id, status, business, forwardTo, spam, spamAttempts, providerId, detail, unknown] = args;
      const row = rows[id - 1];
      Object.assign(row, { sDetail: detail }, status && { sStatus: status }, business && { iBusinessNumber: business }, forwardTo && { iForwardToNumber: forwardTo },
        spam && { sSpam: spam }, spamAttempts && { iSpamAttempts: spamAttempts }, providerId && { sProviderId: providerId }, unknown !== null && { bOutcomeUnknown: unknown });
      return [[]];
    }
    if (sql.includes('_CLAIM(')) {
      const row = rows[args[0] - 1];
      if (!['new', 'retry'].includes(row.sStatus)) return [[[{ claimed: 0 }]]];
      Object.assign(row, { sStatus: args[1], iAttempts: row.iAttempts + 1, bOutcomeUnknown: 0 });
      return [[[{ claimed: 1 }]]];
    }
    if (sql.includes('FROM echobeat_tbl_Setting')) {
      assert.match(sql, /LIKE 'vibesiteformfill\.%'/);
      return [[{ sKey: 'vibesiteformfill.mode', sValue: mode }]];
    }
    if (sql.includes('COUNT(*)')) return [[]];
    if (sql.includes("sStatus = 'retry'")) return [copy(rows.filter((row) => row.sStatus === 'retry'))];
    if (sql.includes('beforeWindow')) return [[]];
    if (sql.includes("sStatus = 'new'")) return [copy(rows.filter((row) => row.sStatus === 'new' && row.iFormFillId > args[1]))];
    return [copy(rows).reverse()];
  };
  const db = () => ({ query });
  return Object.assign(db, { rows, calls });
}

function setup({ db = fakeDb(), send, spam = async () => 0, active = true } = {}) {
  const sent = [];
  forms._setForTest({
    echoDb: db,
    send: send || (async (args) => { sent.push(args); return { id: 'tx-1' }; }),
    spamCheckActive: async () => active, classify: spam, clients,
  });
  return { db, sent };
}

async function post(payload, { secret = SECRET, at = Math.floor(Date.now() / 1000), headers, raw } = {}) {
  const body = Buffer.from(raw ?? JSON.stringify(payload));
  const req = { body, headers: headers ?? { 'x-vibesite-timestamp': String(at), 'x-vibesite-signature': `v1=${forms.sign(secret, String(at), body).toString('hex')}` } };
  const res = { status(code) { this.code = code; return this; }, json(answer) { this.answer = answer; return this; } };
  await forms.receive(req, res);
  return res;
}

let savedFetch;
beforeEach(() => {
  process.env.VIBESITE_WEBHOOK_SECRET = SECRET;
  savedFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { throw new Error(`no outside call is allowed: ${url}`); }; // Duda's API is called with fetch
});
afterEach(() => { delete process.env.VIBESITE_WEBHOOK_SECRET; globalThis.fetch = savedFetch; });

// ── The webhook ─────────────────────────────────────────────────────────────

test('a signed submission is stored once, however often it is sent', async () => {
  const { db, sent } = setup();
  assert.deepEqual((await post(event())).answer, { ok: true });
  assert.deepEqual((await post(event())).answer, { ok: true, duplicate: true });
  assert.equal(db.rows.length, 1);
  assert.equal(db.rows[0].sDedupeKey, crypto.createHash('sha256').update('vibesite|0b9f6f1e-3c52-4a55-9d1b-6b1f3c1c9a10').digest('hex'));
  assert.deepEqual(JSON.parse(db.rows[0].sPayload), event());
  await forms.sweep();
  await post(event());
  await forms.sweep();
  assert.equal(sent.length, 1);
});

test('without a good signature nothing is read or stored', async () => {
  const { db } = setup();
  const now = Math.floor(Date.now() / 1000);
  const good = forms.sign(SECRET, String(now), Buffer.from(JSON.stringify(event()))).toString('hex');
  for (const options of [
    { headers: {} },
    { secret: 'another-secret-another-secret-another-1' },
    { at: now - 301 }, { at: now + 301 },
    { headers: { 'x-vibesite-timestamp': String(now), 'x-vibesite-signature': good } }, // no version
    { headers: { 'x-vibesite-timestamp': String(now + 1), 'x-vibesite-signature': `v1=${good}` } }, // time not the one signed
    { headers: { 'x-vibesite-timestamp': String(now), 'x-vibesite-signature': `v1=${good}` }, raw: JSON.stringify(event({ ct_number: '+18022036436' })) }, // body changed
  ]) assert.equal((await post(event(), options)).code, 401);
  assert.equal(db.calls.length, 0);
});

test('with no secret, or a short one, it answers 503 and stores nothing', async () => {
  const { db } = setup();
  for (const secret of [undefined, '', 'short']) {
    if (secret === undefined) delete process.env.VIBESITE_WEBHOOK_SECRET; else process.env.VIBESITE_WEBHOOK_SECRET = secret;
    assert.equal((await post(event(), { secret: secret || 'x' })).code, 503);
  }
  assert.equal(db.calls.length, 0);
});

test('a database fault answers 503, so the sender retries', async () => {
  setup({ db: fakeDb({ fail: true }) });
  assert.equal((await post(event())).code, 503);
});

test('unknown and conflicting sources are refused by both webhooks', async () => {
  const { db } = setup();
  for (const over of [
    { form_fill_source: undefined }, { form_fill_source: null }, { form_fill_source: 'vibesite' }, { form_fill_source: 'Duda' },
    { event_type: 'CONTACT_FORM_SENT_V2' }, { event_type: undefined },
    { form_fill_source: null, event_type: 'CONTACT_FORM_SENT_V2' },
  ]) assert.equal((await post(event(over))).code, 422, JSON.stringify(over));
  assert.equal((await post(event({}, { resource: { site_name: '0ad2fd0c' } }))).code, 422);
  assert.equal(db.calls.length, 0);

  const dudaCalls = [];
  duda._setForTest({ echoDb: () => ({ query: async (sql) => { dudaCalls.push(sql); return [[[{ inserted: 1 }]]]; } }) });
  process.env.DUDA_WEBHOOK_SECRET = 'Secret123';
  const toDuda = async (body) => {
    const res = { status(code) { this.code = code; return this; }, json(answer) { this.answer = answer; return this; } };
    await duda.receive({ params: { secret: 'Secret123' }, body }, res);
    return res;
  };
  const legacy = { event_type: 'CONTACT_FORM_SENT_V2', event_timestamp: 1794510048687, resource_data: { site_name: '0ad2fd0c' }, data: { fieldsData: [] } };
  for (const body of [event(), event({}, { resource: { site_name: 'x' } }), { ...legacy, form_fill_source: 'VibeSite' }, { ...legacy, form_fill_source: 'Other' }, { ...legacy, form_fill_source: '' }]) {
    const res = await toDuda(body);
    assert.equal(res.code, 200); // Duda's contract: acknowledged, so it is not redelivered
    assert.match(res.answer.ignored, /not a CONTACT_FORM_SENT_V2/);
  }
  assert.equal(dudaCalls.length, 0);
  assert.equal((await toDuda(legacy)).answer.ignored, undefined);
  assert.equal((await toDuda({ ...legacy, form_fill_source: null })).answer.ignored, undefined);
  assert.equal(dudaCalls.length, 2);
  delete process.env.DUDA_WEBHOOK_SECRET;
});

test('malformed values are refused', async () => {
  const { db } = setup();
  const bad = [
    ...[6575550144, '', '+446575550144', '657555014', '65755501441', '1575550144', '(657) 055-0144', '+1657555014x', 'call 6575550144', null].map((ct_number) => event({ ct_number })),
    ...['short', 'x'.repeat(65), 'has space here', 42, null].map((event_id) => event({ event_id })),
    ...['1794510048687', 1794510048, 1.5, Date.now() + 3_600_000, null].map((event_timestamp) => event({ event_timestamp })),
    ...['', 'localhost', 'https://a.com', 'a.com/x', 'a.com:80', 'a b.com', '-a.com', 7, null].map((hostname) => event({}, { resource: { hostname } })),
    ...[0, -1, 1.5, '12345', 2 ** 31, null].map((profile_id) => event({}, { resource: { profile_id } })),
    ...[{}, null, 'x', [null], [{ field_value: 'no label' }], [{ field_label: 'a', field_value: {} }], [{ field_label: 'a'.repeat(201), field_value: '' }],
      [{ field_label: 'a', field_value: 'x'.repeat(20_001) }], Array(101).fill({ field_label: 'a', field_value: 'b' })].map((fieldsData) => event({}, { data: { fieldsData } })),
    event({ data: null }), event({ resource_data: [] }), [], null, 'text',
  ];
  for (const payload of bad) assert.equal((await post(payload)).code, 422, JSON.stringify(payload)?.slice(0, 200));
  assert.equal((await post(null, { raw: '{"a":' })).code, 400);
  assert.equal(db.calls.length, 0);
});

test('hostname and tracking number are kept in one form', () => {
  const read = (ct_number, hostname) => { const v = forms.validate(event({ ct_number }, { resource: { hostname } })); return [v.number, v.hostname]; };
  for (const [number, host] of [['+16575550144', 'WWW.Example.COM.'], ['16575550144', 'example.com'], ['(657) 555-0144', ' example.com '], ['+1 657.555.0144', 'www.example.com']]) {
    assert.deepEqual(read(number, host), ['6575550144', 'example.com']);
  }
});

test('credentials in a payload are not kept', () => {
  const kept = forms.redact(event({ apiKey: 'abc' }, { fields: [...lead, ['Password', 'hunter2', 'text']], data: { auth_token: 'xyz' } }));
  assert.doesNotMatch(JSON.stringify(kept), /abc|hunter2|xyz/);
  assert.match(JSON.stringify(kept), /Jane Doe/);
});

// ── Whose number ────────────────────────────────────────────────────────────

test('a lead goes from the tracking number to the number on the client list, without calling Duda', async () => {
  const { db, sent } = setup();
  await post(event());
  await forms.sweep();
  assert.deepEqual(sent, [{ business: 6575550144, to: Number(REAL_NUMBER),
    text: 'Local Splash: You have a new lead from your website:\nName: Jane Doe\nPhone: (555) 555-0100\nEmail: jane@example.com\nMessage: My dryer is broken.' }]);
  assert.equal(db.rows[0].sStatus, 'sent');
  assert.equal(db.rows[0].sProviderId, 'tx-1');
});

test('a payload that names a forwarding number is refused', async () => {
  const { db } = setup();
  for (const payload of [event({ forward_to_number: '+15555550100' }), event({ forwardTo: '+15555550100' }),
    event({}, { resource: { forward_to_number: '+15555550100' } }), event({}, { data: { forward_to: '+15555550100' } })]) {
    assert.equal((await post(payload)).code, 422);
  }
  assert.equal(db.calls.length, 0);
});

test('nothing a visitor types into the form changes the tracking or forwarding number', async () => {
  const { sent } = setup();
  await post(event({}, { fields: [...lead, ['ct_number', '+18022036436', 'tel'], ['forward_to_number', '+15555550199', 'text'], ['hostname', 'evil.example', 'text']] }));
  await forms.sweep();
  assert.deepEqual(sent.map(({ business, to }) => [business, to]), [[6575550144, Number(REAL_NUMBER)]]);
});

test('a number that is not a tracking number on the list is stored and never texted, even a client\'s real one', async () => {
  const { db, sent } = setup();
  await post(event({ ct_number: '+18022036436' }));
  await post(event({ ct_number: `+1${REAL_NUMBER}`, event_id: 'another-event' }));
  await forms.sweep();
  assert.deepEqual(sent, []);
  assert.deepEqual(db.rows.map((row) => row.sStatus), ['unmatched', 'unmatched']);
});

test('the real number stays inside: not in answers, logs, details or /admin', async () => {
  const lines = [];
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = (...args) => lines.push(args.join(' '));
  try {
    const answers = [];
    for (const [i, send] of [undefined, async () => { throw Object.assign(new Error('To +18025550111 / (802) 555-0111 from 16575550144 is invalid'), { response: { status: 400 } }); }].entries()) {
      const { db } = setup({ send });
      answers.push((await post(event({ event_id: `event-number-${i}` }))).answer);
      await forms.sweep();
      const shown = await forms.describe();
      assert.equal(shown.recent[0].trackingNumber, '…0144');
      assert.equal(shown.recent[0].forwardTo, '…0111');
      lines.push(JSON.stringify(shown), String(db.rows[0].sDetail));
    }
    lines.push(JSON.stringify(answers));
  } finally { [console.log, console.warn, console.error] = saved; }
  const all = lines.join('\n');
  assert.match(all, /texted to …0111 from …0144/);
  assert.doesNotMatch(all.replace(/\D/g, ' ').replace(/ +/g, ''), /8025550111|6575550144/);
});

// ── Modes, spam and sending ─────────────────────────────────────────────────

test('off holds submissions; dry run records the match and sends nothing', async () => {
  let { db, sent } = setup({ db: fakeDb({ mode: 'off' }) });
  await post(event());
  await forms.sweep();
  assert.equal(db.rows[0].sStatus, 'new');
  ({ db, sent } = setup({ db: fakeDb({ mode: 'dry-run' }) }));
  await post(event());
  await forms.sweep();
  assert.deepEqual(sent, []);
  assert.equal(db.rows[0].sStatus, 'dry-run');
  assert.equal(db.rows[0].sDetail, 'would text …0111');
  assert.equal((await forms.describe()).recent[0].businessName, 'Example Appliance');
});

test('spam is never texted, and nothing goes out while the check is failing', async () => {
  let { db, sent } = setup({ spam: async () => 1 });
  await post(event());
  await forms.sweep();
  assert.deepEqual([db.rows[0].sStatus, sent.length], ['spam', 0]);
  ({ db, sent } = setup({ spam: async () => { throw new Error('Gemini 503'); } }));
  await post(event());
  await forms.sweep();
  assert.deepEqual([db.rows[0].sStatus, sent.length], ['new', 0]);
});

test('a refusal is retried and then final; an unknown outcome is the only one offered for Retry', async () => {
  const failing = (error) => async () => { throw error; };
  let { db } = setup({ send: failing(Object.assign(new Error('bad request'), { response: { status: 400 } })) });
  await post(event());
  for (const [attempts, status] of [[1, 'retry'], [2, 'retry'], [3, 'retry'], [4, 'retry'], [5, 'failed']]) {
    await forms.sweep();
    assert.deepEqual([db.rows[0].iAttempts, db.rows[0].sStatus, db.rows[0].bOutcomeUnknown], [attempts, status, 0]);
  }
  await forms.sweep();
  assert.equal(db.rows[0].iAttempts, 5);
  assert.equal((await forms.describe()).recent[0].canRetry, false);
  for (const error of [Object.assign(new Error('boom'), { response: { status: 502 } }), new Error('socket hang up')]) {
    ({ db } = setup({ send: failing(error) }));
    await post(event());
    await forms.sweep();
    await forms.sweep();
    assert.deepEqual([db.rows[0].iAttempts, db.rows[0].sStatus, db.rows[0].bOutcomeUnknown], [1, 'failed', 1]);
    assert.equal((await forms.describe()).recent[0].canRetry, true);
  }
});

test('Duda and VibeSite keep separate status', async () => {
  setup();
  await post(event());
  duda._setForTest({ echoDb: () => ({ query: async () => [[]] }), clients });
  const [a, b] = [await forms.describe(), await duda.describe()];
  assert.notEqual(a.status, b.status);
  assert.ok(a.status.sinceStart.stored > 0);
  assert.equal(a.recent.length, 1);
  assert.equal(b.recent.length, 0);
});
