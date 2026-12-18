'use strict';
const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const forms = require('../src/dudaForms');

const client = { businessName: 'Acme Roofing', trackingNumber: '18022036436', forwardTo: 8025550111 };
const clients = () => ({ byNumber: new Map([[8022036436, client]]), fault: null });

/** Duda's payload, as it arrives. */
const payload = (fields, extra = {}) => ({
  data: {
    utm_campaign: null,
    fieldsData: fields.map(([field_label, field_value, field_type = 'text'], i) => ({
      hidden: false, field_label, field_value, field_type, field_key: '', field_id: `dmform-0${i}`,
    })).concat([{ hidden: false, field_label: 'Title', field_value: 'Contact Us', field_type: 'form_title', field_key: '', field_id: null }]),
    recipients: ['owner@example.com'], emailSubject: 'Form Message', emailSender: '', pageName: 'Contact page', formId: 'ContactUs', pageUuid: 'abc',
  },
  source: null,
  resource_data: { site_name: '0ad2fd0c', external_id: '1', site_display_name: 'www.example.com', default_domain: 'mylocalsplash.com', domain: 'www.example.com' },
  event_timestamp: 1794510048687,
  event_type: 'CONTACT_FORM_SENT_V2',
  ...extra,
});
const classic = payload([
  ['Name', 'Jane Doe'], ['Phone', '(555) 555-0100', 'tel'], ['Email', 'jane@example.com', 'email'],
  ['Address', '1 Main St'], ['Message', 'I need a new roof.', 'message'], ['DomainName', 'example.com', 'unknown_type'],
]);

/** A database that answers the procedures and records what was written. */
function fakeDb({ claimed = 1, inserted = 1, fail = false } = {}) {
  const calls = [];
  const query = async (sql, params) => {
    calls.push([sql.trim().split(/\s+/).slice(0, 2).join(' '), params]);
    if (fail) throw new Error('database down');
    if (sql.includes('FormFill_CLAIM')) return [[[{ claimed }]]];
    if (sql.includes('FormFill_INS')) return [[[{ inserted }]]];
    return [[]];
  };
  const db = () => ({ query });
  db.calls = calls;
  db.sets = () => calls.filter(([what]) => what === 'CALL echobeat_usp_FormFill_SET(?,').map(([, p]) => p);
  return db;
}

const row = (over = {}) => ({ iFormFillId: 7, sSiteName: '0ad2fd0c', sPayload: JSON.stringify(classic), sSitePhone: null, iSpamAttempts: 0, iAttempts: 0, idleSeconds: 0, ...over });

function setup({ db = fakeDb(), send, spam = async () => 0, active = true, phone = async () => '(802) 203-6436' } = {}) {
  const sent = [];
  forms._setForTest({
    echoDb: db,
    send: send || (async (args) => { sent.push(args); return { id: 'tx-1' }; }),
    spamCheckActive: async () => active,
    classify: spam,
    clients,
    phone,
  });
  return { db, sent };
}

const response = () => {
  const res = { statusCode: null, body: null };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

let savedSecret;
beforeEach(() => { savedSecret = process.env.DUDA_WEBHOOK_SECRET; process.env.DUDA_WEBHOOK_SECRET = 'Secret123'; });
afterEach(() => { if (savedSecret === undefined) delete process.env.DUDA_WEBHOOK_SECRET; else process.env.DUDA_WEBHOOK_SECRET = savedSecret; });

// ── The text ────────────────────────────────────────────────────────────────

test('the text lists name, phone, email and message under the Local Splash line', () => {
  assert.equal(forms.smsText(forms.leadFields(classic)),
    'Local Splash: You have a new lead from your website:\nName: Jane Doe\nPhone: (555) 555-0100\nEmail: jane@example.com\nMessage: I need a new roof.');
});

test('missing fields are left out, and with none there is nothing to send', () => {
  const noName = payload([['Email', 'a@b.co', 'email'], ['Message', 'Hello', 'message']]);
  assert.equal(forms.smsText(forms.leadFields(noName)), 'Local Splash: You have a new lead from your website:\nEmail: a@b.co\nMessage: Hello');
  assert.equal(forms.smsText(forms.leadFields(payload([['Name', ' '], ['DomainName', 'example.com', 'unknown_type']]))), null);
});

test('newer lowercase forms and First/Last Name forms are read too', () => {
  const lower = payload([['name', 'Ana'], ['phone', '2025550100', 'tel'], ['email', 'ana@x.co', 'email'], ['message', 'Hi', 'message'],
    ['OPT-IN (By checking this box, you agree…)', 'true', 'checkbox']]);
  assert.deepEqual(forms.leadFields(lower), { name: 'Ana', phone: '2025550100', email: 'ana@x.co', message: 'Hi' });
  const split = payload([['First Name', 'Ana'], ['Last Name', 'Ruiz'], ['PhoneNumber', '2025550100'], ['EmailAddress', 'ana@x.co']]);
  assert.deepEqual(forms.leadFields(split), { name: 'Ana Ruiz', phone: '2025550100', email: 'ana@x.co', message: '' });
});

test('a long message is cut short', () => {
  const text = forms.smsText({ name: '', phone: '', email: '', message: 'x'.repeat(2000) });
  assert.ok(text.length < 600);
  assert.ok(text.endsWith('…'));
});

// ── The webhook ─────────────────────────────────────────────────────────────

test('the webhook refuses a wrong secret, and answers 503 when none is set', async () => {
  const { db } = setup();
  let res = response();
  await forms.receive({ params: { secret: 'wrong' }, body: classic }, res);
  assert.equal(res.statusCode, 404);
  delete process.env.DUDA_WEBHOOK_SECRET;
  res = response();
  await forms.receive({ params: { secret: 'Secret123' }, body: classic }, res);
  assert.equal(res.statusCode, 503);
  assert.equal(db.calls.length, 0);
});

test('a submission is stored as received; a redelivery is the same row', async () => {
  const { db } = setup();
  const res = response();
  await forms.receive({ params: { secret: 'Secret123' }, body: classic }, res);
  assert.equal(res.statusCode, 200);
  const [what, params] = db.calls[0];
  assert.equal(what, 'CALL echobeat_usp_FormFill_INS(?,');
  assert.equal(params[1], '0ad2fd0c');
  assert.equal(params[2], 'www.example.com');
  assert.deepEqual(JSON.parse(params[4]), classic);
  assert.equal(forms.dedupeKey(classic), forms.dedupeKey(JSON.parse(JSON.stringify(classic))));
  assert.notEqual(forms.dedupeKey(classic), forms.dedupeKey({ ...classic, event_timestamp: 1 }));
});

test('other events are acknowledged and not stored; a database fault asks Duda to retry', async () => {
  let { db } = setup();
  let res = response();
  await forms.receive({ params: { secret: 'Secret123' }, body: { event_type: 'NEW_COMMENT' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(db.calls.length, 0);
  ({ db } = setup({ db: fakeDb({ fail: true }) }));
  res = response();
  await forms.receive({ params: { secret: 'Secret123' }, body: classic }, res);
  assert.equal(res.statusCode, 503);
});

// ── Handling ────────────────────────────────────────────────────────────────

test('a site whose contact number is a tracking number is texted to the forward-to number, from the tracking number', async () => {
  const { db, sent } = setup();
  await forms.handle(row(), clients(), 'on', true);
  assert.deepEqual(sent, [{ business: 8022036436, to: 8025550111, text: forms.smsText(forms.leadFields(classic)) }]);
  assert.equal(db.sets().at(-1)[1], 'sent');
});

test('the match is on the site\'s contact number, never the phone typed into the form', async () => {
  const { db, sent } = setup({ phone: async () => '(555) 555-0100' }); // the visitor's number, on no list
  await forms.handle(row(), clients(), 'on', true);
  assert.deepEqual(sent, []);
  assert.equal(db.sets()[0][1], 'unmatched');
});

test('spam is never texted, and while the check is on nothing goes out before its verdict', async () => {
  const { db, sent } = setup({ spam: async () => 1 });
  await forms.handle(row(), clients(), 'on', true);
  assert.deepEqual(sent, []);
  assert.equal(db.sets()[0][1], 'spam');
});

test('a spam-check error holds the submission and stops the sweep; after five it is kept as not spam', async () => {
  const failing = async () => { throw new Error('Gemini 503'); };
  let { db, sent } = setup({ spam: failing });
  assert.equal(await forms.handle(row(), clients(), 'on', true), 'stop');
  assert.deepEqual(sent, []);
  assert.equal(db.sets()[0][1], null); // status unchanged: still new
  assert.equal(db.sets()[0][6], 1);   // one spam attempt
  ({ db, sent } = setup({ spam: failing }));
  await forms.handle(row({ iSpamAttempts: 4, idleSeconds: 999 }), clients(), 'on', true);
  assert.equal(sent.length, 1);
  assert.equal(db.sets()[0][5], 'unjudged');
});

test('only the message text is sent to the spam check', async () => {
  const seen = [];
  setup({ spam: async (text) => { seen.push(text); return 0; } });
  await forms.handle(row(), clients(), 'on', true);
  assert.deepEqual(seen, ['I need a new roof.']);
});

test('with the spam check off, the lead is texted without it', async () => {
  let asked = false;
  const { sent } = setup({ spam: async () => { asked = true; return 1; } });
  await forms.handle(row(), clients(), 'on', false);
  assert.equal(asked, false);
  assert.equal(sent.length, 1);
});

test('a submission with nothing to send is not texted', async () => {
  const empty = payload([['DomainName', 'example.com', 'unknown_type']]);
  const { db, sent } = setup();
  await forms.handle(row({ sPayload: JSON.stringify(empty) }), clients(), 'on', true);
  assert.deepEqual(sent, []);
  assert.equal(db.sets()[0][1], 'empty');
});

test('dry run records and sends nothing', async () => {
  const { db, sent } = setup();
  await forms.handle(row(), clients(), 'dry-run', true);
  assert.deepEqual(sent, []);
  assert.ok(db.calls.some(([what, params]) => what === 'CALL echobeat_usp_FormFill_CLAIM(?,' && params[1] === 'dry-run'));
});

test('a submission someone else claimed is not sent again', async () => {
  const { sent } = setup({ db: fakeDb({ claimed: 0 }) });
  await forms.handle(row(), clients(), 'on', true);
  assert.deepEqual(sent, []);
});

test('a refused send is retried; an unknown outcome waits for Retry in /admin', async () => {
  const refused = Object.assign(new Error('bad request'), { response: { status: 400 } });
  let { db } = setup({ send: async () => { throw refused; } });
  await forms.handle(row(), clients(), 'on', true);
  assert.equal(db.sets().at(-1)[1], 'retry');
  ({ db } = setup({ send: async () => { throw Object.assign(new Error('boom'), { response: { status: 502 } }); } }));
  await forms.handle(row(), clients(), 'on', true);
  assert.equal(db.sets().at(-1)[1], 'failed');
  ({ db } = setup({ send: async () => { throw refused; } }));
  await forms.handleRetry(row({ iBusinessNumber: 8022036436, iAttempts: 4 }), clients(), 'on');
  assert.equal(db.sets().at(-1)[1], 'failed'); // five attempts: no more automatic tries
});

test('while the site number cannot be read, the submission waits', async () => {
  const { db, sent } = setup({ phone: async () => { throw new Error('Duda answered 500'); } });
  await forms.handle(row(), clients(), 'on', true);
  assert.deepEqual(sent, []);
  assert.equal(db.sets()[0][1], null);
  assert.match(db.sets()[0][8], /waiting for the site's contact number/);
});
