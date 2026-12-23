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
 * From there the shared pipeline (formFills.js) takes over. What is Duda's own
 * is the site's number: the phone in the site's Duda content library
 * (location_data.phones), cached per site — NOT the phone the visitor typed
 * into the form. Mode: `formfill.mode`, separate from SMS forwarding's and from
 * VibeSite's (vibesiteForms.js).
 *
 * Nothing here reads or writes the SMS tables, the inbound journal or the
 * carrier webhooks.
 */

const crypto = require('crypto');
const {
  createFormFills, leadFields, smsText, isMissingTable, mysqlUtc, elevenDigits, PREFIX,
} = require('./formFills');

const EVENT_TYPE = 'CONTACT_FORM_SENT_V2';
const PHONE_TTL_MS = 6 * 3_600_000;
const PHONE_FAILURE_TTL_MS = 60_000;

let lookupPhone = null;
const phoneCache = new Map();

const env = (name) => String(process.env[name] ?? '').trim();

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
  // A payload that names a source is some other system's (vibesiteForms.js has its own address).
  const named = payload?.form_fill_source !== undefined && payload?.form_fill_source !== null;
  if (!payload || typeof payload !== 'object' || named || payload.event_type !== EVENT_TYPE || typeof site !== 'string' || !site) {
    status.sinceStart.ignored += 1;
    return res.status(200).json({ ok: true, ignored: `not a ${EVENT_TYPE} event with a site_name` });
  }
  try {
    const [result] = await pipeline.query('CALL echobeat_usp_FormFill_INS(?, ?, ?, ?, ?)', [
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

// ── The pipeline ────────────────────────────────────────────────────────────

const pipeline = createFormFills({
  tag: 'formfill',
  table: 'echobeat_tbl_FormFill',
  procedures: 'echobeat_usp_FormFill',
  settings: 'formfill',
  columns: 'sSiteName, sSitePhone',
  viewColumns: 'sSiteName, sDomain, sSitePhone, iForwardToNumber',
  setArgs: (values) => [
    values.status ?? null, values.sitePhone ?? null, values.business ?? null,
    values.forwardTo ?? null, values.spam ?? null, values.spamAttempts ?? null, values.providerId ?? null,
    values.detail ?? null,
  ],
  siteNumber: async (row) => row.sSitePhone ?? sitePhone(row.sSiteName),
  unmatchedDetail: (phone) => (phone ? `the site's number ${phone} is not on the client list` : 'the site has no contact number'),
  showNumber: String,
  cleanError: (text) => text,
  configured: () => ({
    secret: Boolean(env('DUDA_WEBHOOK_SECRET')),
    dudaApi: Boolean(env('DUDA_API_USER') && env('DUDA_API_PASSWORD')),
  }),
  view: (row) => ({
    site: row.sSiteName,
    domain: row.sDomain,
    sitePhone: row.sSitePhone,
    number: row.iBusinessNumber ? elevenDigits(row.iBusinessNumber) : null,
    forwardTo: row.iForwardToNumber ? elevenDigits(row.iForwardToNumber) : null,
  }),
});
const { status, noteError, kick } = pipeline;

/** As formFills.js's start, plus `phone`: the site's contact number (Duda's by default). */
function start({ phone, ...options }) {
  lookupPhone = phone || dudaContactPhone;
  pipeline.start(options);
}

module.exports = {
  start, receive, kick, isMissingTable,
  sweep: pipeline.sweep, describe: pipeline.describe, saveSettings: pipeline.saveSettings, retry: pipeline.retry,
  // for tests
  leadFields, smsText, dedupeKey, handle: pipeline.handle, handleRetry: pipeline.handleRetry, PREFIX,
  _setForTest: ({ phone, ...options }) => {
    pipeline._setForTest(options); lookupPhone = phone || lookupPhone; phoneCache.clear();
  },
};
