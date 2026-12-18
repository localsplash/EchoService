'use strict';

/**
 * EchoBeat: Duda website form submissions ("form fills").
 *
 * Duda posts each submission (event CONTACT_FORM_SENT_V2) to
 *
 *   POST /v1/duda/form-submissions/<DUDA_WEBHOOK_SECRET>
 *
 * Duda cannot send credentials, so the secret in the path is what keeps
 * anyone else from posting. The payload is stored exactly as received and
 * answered 200; nothing else happens on the webhook path. If it cannot be
 * stored the answer is 503: Duda retries, then keeps the delivery as a dead
 * letter that can be retried from Duda's API.
 *
 * A sweep then takes each stored submission through, in order:
 *   1. the site's contact number: the phone in the site's Duda content
 *      library (location_data.phones), cached per site — NOT the phone the
 *      visitor typed into the form;
 *   2. the client list (clients.json, read through the forwarder): that
 *      number must be a client's tracking number, else `unmatched`;
 *   3. at least one of name, phone, email, message, else `empty`;
 *   4. the spam check: the same prompt, key and model as SMS, on the message
 *      text only. Spam is never texted. While the check is on, nothing is
 *      sent before its verdict; after repeated errors the submission is kept
 *      as not spam, as the SMS inbox does;
 *   5. one SMS from the tracking number to the client's forward_to_number,
 *      through the same send as SMS forwarding (Tychron, or Bandwidth).
 *
 * Sending keeps forwarding's rules: the row is claimed before the send, so a
 * submission is texted at most once; a send the carrier plainly refused is
 * retried a few times; one whose outcome is unknown waits for Retry in /admin.
 * Submissions older than 24 hours, or that arrived while this was Off, are
 * not texted. Mode, in echobeat_tbl_Setting (`formfill.mode`): off (default),
 * dry-run or on — separate from SMS forwarding's mode.
 *
 * Nothing here reads or writes the SMS tables, the inbound journal or the
 * carrier webhooks.
 */

const crypto = require('crypto');
const { definitelyNotSent } = require('./forwarder');

const EVENT_TYPE = 'CONTACT_FORM_SENT_V2';
const SWEEP_INTERVAL_MS = 15_000;
const WINDOW_HOURS = 24;
const BATCH = 25;
/** Sends the carrier refused outright are retried up to this many attempts. */
const MAX_ATTEMPTS = 5;
/** Spam-check errors before a submission is kept as not spam ("unjudged"). */
const MAX_SPAM_ATTEMPTS = 5;
const SPAM_RETRY_SECONDS = 30;
const SEND_TIMEOUT_MS = 60_000;
const PHONE_TTL_MS = 6 * 3_600_000;
const PHONE_FAILURE_TTL_MS = 60_000;
const MAX_MESSAGE_CHARS = 500;
const MAX_FIELD_CHARS = 120;
const MODES = ['off', 'dry-run', 'on'];
const RETRY_REQUESTED = 'retry requested in /admin';
const PREFIX = 'Local Splash: You have a new lead from your website:';

let db = null;
let sendSms = null;
let spamActive = async () => false;
let classify = null;
let readClients = () => ({ byNumber: new Map(), fault: 'No client list has been read yet' });
let lookupPhone = null;
let sweeping = false;
let kickTimer = null;
let tablesMissing = false;
const phoneCache = new Map();
const status = {
  lastCallAt: null,
  lastStoredAt: null,
  lastRunAt: null,
  lastSentAt: null,
  lastError: null,
  lastErrorAt: null,
  sinceStart: { calls: 0, stored: 0, duplicate: 0, refused: 0, ignored: 0, failed: 0 },
};

const env = (name) => String(process.env[name] ?? '').trim();

function isMissingTable(error) {
  return error && (error.code === 'ER_NO_SUCH_TABLE' || error.errno === 1146 ||
    error.code === 'ER_SP_DOES_NOT_EXIST' || error.errno === 1305);
}

function mysqlUtc(date) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

function tenDigits(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

function elevenDigits(value) {
  const digits = tenDigits(value);
  return digits.length === 10 ? `1${digits}` : digits;
}

function noteError(message) {
  status.lastError = String(message).slice(0, 255);
  status.lastErrorAt = new Date().toISOString();
}

// ── The webhook ─────────────────────────────────────────────────────────────

function sameSecret(given, expected) {
  const hash = (value) => crypto.createHash('sha256').update(String(value ?? '')).digest();
  return crypto.timingSafeEqual(hash(given), hash(expected));
}

/** Duda's redelivery of one submission carries the same site, form and timestamp. */
function dedupeKey(payload) {
  const site = payload?.resource_data?.site_name ?? '';
  const stamp = payload?.event_timestamp;
  const basis = stamp ? `${site}|${payload?.data?.formId ?? ''}|${stamp}` : JSON.stringify(payload);
  return crypto.createHash('sha256').update(basis).digest('hex');
}

function submittedAt(payload) {
  const when = new Date(Number(payload?.event_timestamp));
  return Number.isFinite(when.getTime()) && when.getTime() > 0 ? mysqlUtc(when) : null;
}

async function receive(req, res) {
  status.sinceStart.calls += 1;
  status.lastCallAt = new Date().toISOString();
  const secret = env('DUDA_WEBHOOK_SECRET');
  if (!secret) {
    status.sinceStart.refused += 1;
    return res.status(503).json({ error: 'Duda form submissions are not set up (DUDA_WEBHOOK_SECRET)' });
  }
  if (!sameSecret(req.params.secret, secret)) {
    status.sinceStart.refused += 1;
    return res.status(404).json({ error: 'Not found' });
  }
  const payload = req.body;
  const site = payload?.resource_data?.site_name;
  if (!payload || typeof payload !== 'object' || payload.event_type !== EVENT_TYPE || typeof site !== 'string' || !site) {
    status.sinceStart.ignored += 1;
    return res.status(200).json({ ok: true, ignored: `not a ${EVENT_TYPE} event with a site_name` });
  }
  try {
    const [result] = await db().query('CALL echobeat_usp_FormFill_INS(?, ?, ?, ?, ?)', [
      dedupeKey(payload), site.slice(0, 64), String(payload.resource_data.domain ?? '').slice(0, 255) || null,
      submittedAt(payload), JSON.stringify(payload),
    ]);
    if (Number(result?.[0]?.[0]?.inserted)) {
      status.sinceStart.stored += 1;
      status.lastStoredAt = new Date().toISOString();
      kick();
    } else {
      status.sinceStart.duplicate += 1;
    }
    return res.status(200).json({ ok: true });
  } catch (error) {
    status.sinceStart.failed += 1;
    noteError(`could not store a submission: ${error.message}`);
    console.error(`[formfill] could not store a submission for site ${site}: ${error.message}`);
    return res.status(503).json({ error: 'Not stored; please retry' });
  }
}

// ── The lead ────────────────────────────────────────────────────────────────

/**
 * Name, phone, email and message from Duda's fieldsData. Matched by field
 * type first (tel, email, message), then by label, so the older forms
 * ("Name", "Phone"), the newer lowercase ones and most custom ones all work.
 */
function leadFields(payload) {
  const fields = Array.isArray(payload?.data?.fieldsData) ? payload.data.fieldsData : [];
  const value = (field) => String(field?.field_value ?? '').trim();
  const label = (field) => String(field?.field_label ?? '').toLowerCase().replace(/[^a-z]/g, '');
  const byType = (type) => value(fields.find((field) => field?.field_type === type && value(field)));
  const byLabel = (...names) => value(fields.find((field) => names.includes(label(field)) && value(field)));
  const name = byLabel('name', 'fullname', 'yourname') ||
    [byLabel('firstname'), byLabel('lastname')].filter(Boolean).join(' ');
  return {
    name,
    phone: byType('tel') || byLabel('phone', 'phonenumber', 'telephone'),
    email: byType('email') || byLabel('email', 'emailaddress'),
    message: byType('message') || byLabel('message', 'comments', 'comment'),
  };
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** The text sent to the client. Lines with no value are left out; null when there is nothing to send. */
function smsText(lead) {
  const lines = [
    ['Name', clip(lead.name, MAX_FIELD_CHARS)],
    ['Phone', clip(lead.phone, MAX_FIELD_CHARS)],
    ['Email', clip(lead.email, MAX_FIELD_CHARS)],
    ['Message', clip(lead.message, MAX_MESSAGE_CHARS)],
  ].filter(([, value]) => value).map(([key, value]) => `${key}: ${value}`);
  return lines.length ? [PREFIX, ...lines].join('\n') : null;
}

// ── The site's contact number ───────────────────────────────────────────────

async function dudaContactPhone(site) {
  const user = env('DUDA_API_USER');
  const password = env('DUDA_API_PASSWORD');
  if (!user || !password) throw new Error('DUDA_API_USER and DUDA_API_PASSWORD are not set');
  const base = (env('DUDA_API_BASE_URL') || 'https://api.duda.co/api').replace(/\/+$/, '');
  const response = await fetch(`${base}/sites/multiscreen/${encodeURIComponent(site)}/content`, {
    headers: { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`Duda answered ${response.status} for site ${site}`);
  const data = await response.json();
  const phones = Array.isArray(data?.location_data?.phones) ? data.location_data.phones : [];
  return String(phones.find((phone) => phone?.phoneNumber)?.phoneNumber ?? '');
}

/** Cached per site; a failed lookup is not tried again for a minute. */
async function sitePhone(site) {
  const cached = phoneCache.get(site);
  if (cached && Date.now() - cached.at < (cached.error ? PHONE_FAILURE_TTL_MS : PHONE_TTL_MS)) {
    if (cached.error) throw new Error(cached.error);
    return cached.phone;
  }
  try {
    const phone = await lookupPhone(site);
    phoneCache.set(site, { phone, at: Date.now() });
    return phone;
  } catch (error) {
    phoneCache.set(site, { error: error.message, at: Date.now() });
    throw error;
  }
}

// ── Sweep ───────────────────────────────────────────────────────────────────

async function readSettings() {
  const [rows] = await db().query("SELECT sKey, sValue FROM echobeat_tbl_Setting WHERE sKey LIKE 'formfill.%'");
  const saved = Object.fromEntries(rows.map((row) => [row.sKey, String(row.sValue ?? '').trim()]));
  return {
    mode: MODES.includes(saved['formfill.mode']) ? saved['formfill.mode'] : 'off',
    since: saved['formfill.since'] || null,
  };
}

/** Record a step. Only the keys given change; sDetail is always replaced. */
async function set(iFormFillId, values) {
  await db().query('CALL echobeat_usp_FormFill_SET(?, ?, ?, ?, ?, ?, ?, ?, ?)', [
    iFormFillId, values.status ?? null, values.sitePhone ?? null, values.business ?? null,
    values.forwardTo ?? null, values.spam ?? null, values.spamAttempts ?? null, values.providerId ?? null,
    values.detail ?? null,
  ]);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`the carrier did not answer in ${ms / 1000}s`), { timedOut: true })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function describeError(error) {
  const httpStatus = error?.response?.status;
  const data = error?.response?.data;
  const reason = data?.error?.message || data?.message || data?.error || '';
  return [error?.message || String(error), httpStatus ? `HTTP ${httpStatus}` : '', typeof reason === 'string' ? reason : JSON.stringify(reason)]
    .filter(Boolean).join(' — ').slice(0, 255);
}

/** Claim, then send (or, in dry run, only record). The same rules as SMS forwarding. */
async function forward(row, client, text, mode) {
  const [result] = await db().query('CALL echobeat_usp_FormFill_CLAIM(?, ?)', [row.iFormFillId, mode === 'dry-run' ? 'dry-run' : 'sending']);
  if (!Number(result?.[0]?.[0]?.claimed)) return; // someone else has it, or it is done
  if (mode === 'dry-run') {
    await set(row.iFormFillId, { detail: `would text ${client.forwardTo}` });
    return;
  }
  const attempts = Number(row.iAttempts || 0) + 1;
  const sending = sendSms({ business: Number(tenDigits(client.trackingNumber)), to: client.forwardTo, text });
  let sent;
  try {
    sent = await withTimeout(sending, SEND_TIMEOUT_MS);
  } catch (error) {
    const next = definitelyNotSent(error) && attempts < MAX_ATTEMPTS ? 'retry' : 'failed';
    const detail = describeError(error);
    noteError(detail);
    console.warn(`[formfill] ${row.iFormFillId}: ${detail} — ${next === 'retry' ? 'will retry' : 'left for Retry in /admin'}`);
    if (error?.timedOut) {
      // It may still go through; if it does, say so rather than invite a duplicate.
      sending.then(
        (late) => set(row.iFormFillId, { status: 'sent', providerId: late?.id ?? null, detail: 'the carrier answered late' }).catch(() => {}),
        () => {},
      );
    }
    await set(row.iFormFillId, { status: next, detail: `attempt ${attempts}: ${detail}` });
    return;
  }
  status.lastSentAt = new Date().toISOString();
  console.log(`[formfill] ${row.iFormFillId} texted to ${client.forwardTo} from ${client.trackingNumber} (${sent?.id ?? 'no id'})`);
  await set(row.iFormFillId, { status: 'sent', providerId: sent?.id ?? null });
}

function parsePayload(row) {
  try {
    return JSON.parse(row.sPayload);
  } catch {
    return null;
  }
}

/**
 * Take one new submission as far as it can go now. Returns 'stop' when the
 * spam check failed, so the rest of this sweep does not spend its attempts
 * on the same fault.
 */
async function handle(row, clients, mode, spamCheckActive) {
  let phone = row.sSitePhone;
  if (phone === null || phone === undefined) {
    try {
      phone = await sitePhone(row.sSiteName);
    } catch (error) {
      await set(row.iFormFillId, { detail: `waiting for the site's contact number: ${error.message}` });
      return null;
    }
  }
  const client = clients.byNumber.get(Number(tenDigits(phone)));
  if (!client) {
    return set(row.iFormFillId, {
      status: 'unmatched', sitePhone: phone,
      detail: phone ? `the site's number ${phone} is not on the client list` : 'the site has no contact number',
    });
  }
  const found = { sitePhone: phone, business: Number(tenDigits(client.trackingNumber)), forwardTo: client.forwardTo };
  const lead = leadFields(parsePayload(row));
  const text = smsText(lead);
  if (!text) return set(row.iFormFillId, { ...found, status: 'empty', detail: 'no name, phone, email or message' });

  let spam = 'off';
  if (spamCheckActive) {
    if (!lead.message) {
      spam = 'no-text';
    } else {
      const tries = Number(row.iSpamAttempts || 0);
      if (tries && Number(row.idleSeconds) < tries * SPAM_RETRY_SECONDS) return null;
      try {
        spam = (await classify(lead.message)) === 1 ? 'spam' : 'clean';
      } catch (error) {
        if (tries + 1 < MAX_SPAM_ATTEMPTS) {
          noteError(`spam check: ${error.message}`);
          await set(row.iFormFillId, { ...found, spamAttempts: tries + 1, detail: `waiting for the spam check: ${String(error.message).slice(0, 180)}` });
          return 'stop';
        }
        spam = 'unjudged'; // when in doubt, do not hold a lead back — as the SMS inbox does
      }
    }
  }
  if (spam === 'spam') return set(row.iFormFillId, { ...found, spam, status: 'spam', detail: 'the spam check said spam' });
  await set(row.iFormFillId, { ...found, spam });
  return forward(row, client, text, mode);
}

/** A send to try again: the decisions are made, only the text goes out. */
async function handleRetry(row, clients, mode) {
  const client = clients.byNumber.get(Number(row.iBusinessNumber));
  if (!client) return set(row.iFormFillId, { status: 'unmatched', detail: 'no longer on the client list' });
  const text = smsText(leadFields(parsePayload(row)));
  if (!text) return set(row.iFormFillId, { status: 'empty', detail: 'no name, phone, email or message' });
  return forward(row, client, text, mode);
}

const COLUMNS = `iFormFillId, sSiteName, sPayload, sSitePhone, iBusinessNumber, iSpamAttempts, iAttempts,
  TIMESTAMPDIFF(SECOND, dtUpdated, UTC_TIMESTAMP(3)) AS idleSeconds`;

async function sweep() {
  if (sweeping || !db) return;
  sweeping = true;
  status.lastRunAt = new Date().toISOString();
  try {
    const settings = await readSettings();
    tablesMissing = false;
    if (settings.mode === 'off') return;
    const clients = readClients();
    // With no list there is no telling which client a site belongs to: hold everything.
    if (!clients.byNumber.size) return;
    const spamCheckActive = await spamActive();

    const [retries] = await db().query(
      `SELECT ${COLUMNS} FROM echobeat_tbl_FormFill
        WHERE sStatus = 'retry'
          AND (sDetail = ? OR dtUpdated <= UTC_TIMESTAMP(3) - INTERVAL iAttempts MINUTE)
        ORDER BY iFormFillId LIMIT ${BATCH}`,
      [RETRY_REQUESTED]
    );
    for (const row of retries) await handleRetry(row, clients, settings.mode);

    // Not texted: too old, or arrived while this was Off.
    const windowStart = mysqlUtc(new Date(Date.now() - WINDOW_HOURS * 3_600_000));
    const since = settings.since && settings.since > windowStart ? settings.since : windowStart;
    const [stale] = await db().query(
      `SELECT iFormFillId, (dtReceived < ?) AS beforeWindow FROM echobeat_tbl_FormFill
        WHERE sStatus = 'new' AND dtReceived < ? ORDER BY iFormFillId LIMIT 200`,
      [windowStart, since]
    );
    for (const row of stale) {
      await set(row.iFormFillId, {
        status: 'skipped',
        detail: Number(row.beforeWindow) ? `older than ${WINDOW_HOURS} hours` : 'arrived while form forwarding was off',
      });
    }

    let afterId = 0;
    for (;;) {
      const [rows] = await db().query(
        `SELECT ${COLUMNS} FROM echobeat_tbl_FormFill
          WHERE sStatus = 'new' AND dtReceived >= ? AND iFormFillId > ?
          ORDER BY iFormFillId LIMIT ${BATCH}`,
        [since, afterId]
      );
      let stop = false;
      for (const row of rows) {
        afterId = row.iFormFillId;
        if (await handle(row, clients, settings.mode, spamCheckActive) === 'stop') { stop = true; break; }
      }
      if (stop || rows.length < BATCH) break;
    }
  } catch (error) {
    if (isMissingTable(error)) {
      if (!tablesMissing) console.error('[formfill] the form-fill table is missing — run the echobeat-migrate job. Nothing is handled until then.');
      tablesMissing = true;
    } else {
      noteError(error.message);
      console.error(`[formfill] sweep stopped: ${error.message}`);
    }
  } finally {
    sweeping = false;
  }
}

function kick() {
  if (!db || kickTimer) return;
  kickTimer = setTimeout(() => { kickTimer = null; sweep(); }, 500);
  kickTimer.unref?.();
}

/**
 * @param {object} options
 * @param {() => object} options.echoDb                     the mysql2 pool
 * @param {(args: {business: number, to: number, text: string}) => Promise<{id: string}>} options.send
 * @param {() => Promise<boolean>} options.spamCheckActive
 * @param {(text: string) => Promise<0|1>} options.classify  the SMS spam check, unchanged
 * @param {() => {byNumber: Map}} options.clients            the client list, as forwarding reads it
 * @param {(site: string) => Promise<string>} [options.phone] the site's contact number (Duda by default)
 */
function start({ echoDb, send, spamCheckActive, classify: judge, clients, phone }) {
  db = echoDb;
  sendSms = send;
  spamActive = spamCheckActive;
  classify = judge;
  readClients = clients;
  lookupPhone = phone || dudaContactPhone;
  setInterval(sweep, SWEEP_INTERVAL_MS).unref();
  setTimeout(sweep, 5_000).unref();
}

// ── Reads and writes for the API ────────────────────────────────────────────

async function describe({ limit = 100 } = {}) {
  const clients = readClients();
  const out = {
    ready: true,
    mode: 'off',
    since: null,
    windowHours: WINDOW_HOURS,
    prefix: PREFIX,
    configured: {
      secret: Boolean(env('DUDA_WEBHOOK_SECRET')),
      dudaApi: Boolean(env('DUDA_API_USER') && env('DUDA_API_PASSWORD')),
    },
    clientList: { count: clients.byNumber.size, fault: clients.fault ?? null },
    spamCheckActive: await spamActive().catch(() => false),
    counts: {},
    recent: [],
    status,
  };
  try {
    const settings = await readSettings();
    out.mode = settings.mode;
    out.since = settings.since ? `${settings.since.replace(' ', 'T')}Z` : null;
    const [counts] = await db().query(
      `SELECT sStatus, COUNT(*) AS n FROM echobeat_tbl_FormFill
        WHERE dtReceived >= UTC_TIMESTAMP(3) - INTERVAL 1 DAY GROUP BY sStatus`
    );
    out.counts = Object.fromEntries(counts.map((row) => [row.sStatus, Number(row.n)]));
    const [recent] = await db().query(
      `SELECT iFormFillId, sSiteName, sDomain, dtSubmitted, dtReceived, sPayload, sSitePhone, iBusinessNumber,
              iForwardToNumber, sSpam, sStatus, sDetail, iAttempts, dtUpdated
         FROM echobeat_tbl_FormFill
        ORDER BY iFormFillId DESC
        LIMIT ${Math.min(Math.max(Number(limit) || 100, 1), 500)}`
    );
    out.recent = recent.map((row) => {
      const payload = parsePayload(row);
      return {
        id: Number(row.iFormFillId),
        site: row.sSiteName,
        domain: row.sDomain,
        submittedAt: row.dtSubmitted,
        receivedAt: row.dtReceived,
        sitePhone: row.sSitePhone,
        number: row.iBusinessNumber ? elevenDigits(row.iBusinessNumber) : null,
        businessName: row.iBusinessNumber ? clients.byNumber.get(Number(row.iBusinessNumber))?.businessName ?? null : null,
        forwardTo: row.iForwardToNumber ? elevenDigits(row.iForwardToNumber) : null,
        spam: row.sSpam,
        status: row.sStatus,
        detail: row.sDetail,
        attempts: Number(row.iAttempts),
        updatedAt: row.dtUpdated,
        lead: leadFields(payload),
        payload,
      };
    });
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    out.ready = false;
  }
  return out;
}

/** From /admin: {mode: 'off' | 'dry-run' | 'on'}. */
async function saveSettings({ mode }) {
  if (!MODES.includes(mode)) throw Object.assign(new Error(`mode must be one of ${MODES.join(', ')}`), { status: 400 });
  const current = await readSettings();
  const save = (key, value) => db().query('CALL echobeat_usp_Setting_SET(?, ?)', [key, value]);
  if (current.mode === 'off' && mode !== 'off') await save('formfill.since', mysqlUtc(new Date()));
  await save('formfill.mode', mode);
  console.log(`[formfill] mode ${current.mode} → ${mode} (from /admin)`);
  kick();
}

/** From /admin: send a failed (or stuck) text again. */
async function retry(iFormFillId) {
  const [rows] = await db().query('CALL echobeat_usp_FormFill_RETRY(?)', [iFormFillId]);
  const updated = Number(rows?.[0]?.[0]?.updated) > 0;
  if (updated) kick();
  return updated;
}

module.exports = {
  start, receive, sweep, kick, describe, saveSettings, retry, isMissingTable,
  // for tests
  leadFields, smsText, dedupeKey, handle, handleRetry, PREFIX,
  _setForTest: ({ echoDb, send, spamCheckActive, classify: judge, clients, phone }) => {
    db = echoDb; sendSms = send; spamActive = spamCheckActive || (async () => false); classify = judge;
    readClients = clients || readClients; lookupPhone = phone || lookupPhone; phoneCache.clear();
  },
};
