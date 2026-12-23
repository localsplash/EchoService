'use strict';

/**
 * EchoBeat: VibeSite website form submissions.
 *
 * vibesite-lead-submit (the shared lead service behind every VibeSite's
 * /v1/lead) posts each accepted lead, server to server, to
 *
 *   POST /v1/vibesite/form-submissions/
 *
 * signed with VIBESITE_WEBHOOK_SECRET, which only the two servers hold:
 *
 *   X-VibeSite-Timestamp: <Unix seconds, when this request was signed>
 *   X-VibeSite-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<raw body>">
 *
 * Answers: 200 stored (or already stored); 400/413/422 not a submission this
 * accepts, do not retry; 401 signature; 503 not set up or not stored, retry.
 *
 * The payload's `ct_number` is the site's call tracking number, which the lead
 * service reads from Deploy's site registry. It is looked up on the client
 * list, and the client's real number (forward_to_number) comes from that list
 * and nowhere else: a payload that tries to name one is refused, the answers
 * here never carry one, and logs and /admin show only its last four digits.
 *
 * From there the shared pipeline (formFills.js) takes over, with this
 * provider's own table (echobeat_tbl_VibeSiteFormFill), counts and mode
 * (`vibesiteformfill.mode`). Duda's API is never called.
 */

const crypto = require('crypto');
const express = require('express');
const { createFormFills, isMissingTable, mysqlUtc, tenDigits } = require('./formFills');

const PATH = '/v1/vibesite/form-submissions';
const SOURCE = 'VibeSite';
const EVENT_TYPE = 'VIBESITE_FORM_SUBMITTED_V1';
/** A shorter secret counts as none. `openssl rand -hex 32` gives 64. */
const MIN_SECRET_CHARS = 32;
const SIGNATURE_TOLERANCE_SECONDS = 300;
const MAX_BODY_BYTES = 128 * 1024;
const MAX_FIELDS = 100;
const MAX_LABEL_CHARS = 200;
const MAX_VALUE_CHARS = 20_000;
/** Event times before this are seconds, not milliseconds, or nonsense. */
const EARLIEST_EVENT_MS = Date.UTC(2020, 0, 1);
const CLOCK_SKEW_MS = 10 * 60_000;

const EVENT_ID = /^[A-Za-z0-9_-]{8,64}$/;
const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const US_NUMBER = /^[2-9]\d{2}[2-9]\d{6}$/;
const SECRET_KEY = /secret|token|password|passwd|authorization|signature|api_?key|credential/i;
const FORWARD_KEY = /forward/i;

function webhookSecret() {
  const secret = String(process.env.VIBESITE_WEBHOOK_SECRET ?? '').trim();
  return secret.length >= MIN_SECRET_CHARS ? secret : '';
}

/** "…0111": enough to tell two numbers apart, not enough to call one. */
function maskNumber(number) {
  const digits = tenDigits(number);
  return digits ? `…${digits.slice(-4)}` : '';
}

// ── The webhook ─────────────────────────────────────────────────────────────

const readRaw = express.raw({ type: () => true, limit: MAX_BODY_BYTES, inflate: false });

/** The body as sent: the signature covers these bytes. Mounted before the service's JSON parser. */
function readBody(req, res, next) {
  readRaw(req, res, (error) => {
    if (!error) return next();
    status.sinceStart.calls += 1;
    status.sinceStart.refused += 1;
    status.lastCallAt = new Date().toISOString();
    const code = error.status === 413 || error.status === 415 ? error.status : 400;
    return res.status(code).json({ error: code === 413 ? 'The submission is too large' : 'The body could not be read' });
  });
}

function sign(secret, timestamp, body) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
}

function signedCorrectly(req, secret) {
  const timestamp = String(req.headers['x-vibesite-timestamp'] ?? '');
  const signature = /^v1=([0-9a-f]{64})$/i.exec(String(req.headers['x-vibesite-signature'] ?? ''));
  if (!/^\d{10}$/.test(timestamp) || !signature || !Buffer.isBuffer(req.body)) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  return crypto.timingSafeEqual(Buffer.from(signature[1], 'hex'), sign(secret, timestamp, req.body));
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function bareHostname(value) {
  if (typeof value !== 'string') return null;
  const host = value.trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  return HOSTNAME.test(host) ? host : null;
}

/** A US number as EchoBeat keeps it (10 digits), or null. */
function trackingNumber(value) {
  if (typeof value !== 'string' || !/^(\+1|1)?[\s().-]*[2-9][\d\s().-]{9,20}$/.test(value.trim())) return null;
  const digits = tenDigits(value);
  return US_NUMBER.test(digits) ? digits : null;
}

/**
 * What a payload says, checked: {eventId, hostname, profileId, number,
 * submittedAt}. Throws with the reason it is refused.
 */
function validate(payload) {
  const refuse = (reason) => { throw Object.assign(new Error(reason), { refused: true }); };
  if (!isObject(payload)) refuse('the body must be a JSON object');
  if (payload.form_fill_source !== SOURCE || payload.event_type !== EVENT_TYPE) {
    refuse(`form_fill_source must be ${SOURCE} and event_type ${EVENT_TYPE}`);
  }
  const { resource_data: resource, data } = payload;
  if (!isObject(resource)) refuse('resource_data must be an object');
  if (!isObject(data)) refuse('data must be an object');
  if (resource.site_name !== undefined && resource.site_name !== null) refuse('resource_data.site_name belongs to Duda submissions');
  for (const part of [payload, resource, data]) {
    if (Object.keys(part).some((key) => FORWARD_KEY.test(key))) refuse('a forwarding number is not accepted: it comes from the client list');
  }
  if (typeof payload.event_id !== 'string' || !EVENT_ID.test(payload.event_id)) refuse('event_id must be 8 to 64 letters, digits, - or _');
  const stamp = payload.event_timestamp;
  if (!Number.isSafeInteger(stamp) || stamp < EARLIEST_EVENT_MS || stamp > Date.now() + CLOCK_SKEW_MS) {
    refuse('event_timestamp must be Unix milliseconds, not in the future');
  }
  const hostname = bareHostname(resource.hostname) ?? refuse('resource_data.hostname must be a hostname');
  const profileId = resource.profile_id;
  if (!Number.isInteger(profileId) || profileId < 1 || profileId > 2_147_483_647) refuse('resource_data.profile_id must be a positive number');
  const number = trackingNumber(payload.ct_number) ?? refuse('ct_number must be a US phone number, as text');
  if (data.formId !== undefined && data.formId !== null && (typeof data.formId !== 'string' || data.formId.length > MAX_LABEL_CHARS)) {
    refuse(`data.formId must be text of at most ${MAX_LABEL_CHARS} characters`);
  }
  const fields = data.fieldsData;
  if (!Array.isArray(fields)) refuse('data.fieldsData must be a list');
  if (fields.length > MAX_FIELDS) refuse(`data.fieldsData has more than ${MAX_FIELDS} fields`);
  for (const field of fields) {
    if (!isObject(field) || typeof field.field_label !== 'string' || field.field_label.length > MAX_LABEL_CHARS) {
      refuse(`each field needs a field_label of at most ${MAX_LABEL_CHARS} characters`);
    }
    const value = field.field_value;
    if (value !== null && value !== undefined && !['string', 'number', 'boolean'].includes(typeof value)) refuse('field_value must be text');
    if (String(value ?? '').length > MAX_VALUE_CHARS) refuse(`field_value is longer than ${MAX_VALUE_CHARS} characters`);
  }
  return { eventId: payload.event_id, hostname, profileId, number, submittedAt: mysqlUtc(new Date(stamp)) };
}

function dedupeKey(eventId) {
  return crypto.createHash('sha256').update(`vibesite|${eventId}`).digest('hex');
}

/** The payload to keep: as received, less anything that looks like a credential. */
function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  if (!isObject(value)) return value;
  const secretField = typeof value.field_label === 'string' && SECRET_KEY.test(value.field_label);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, SECRET_KEY.test(key) || (secretField && key === 'field_value') ? '[redacted]' : redact(item),
  ]));
}

async function receive(req, res) {
  status.sinceStart.calls += 1;
  status.lastCallAt = new Date().toISOString();
  const secret = webhookSecret();
  if (!secret) {
    status.sinceStart.refused += 1;
    return res.status(503).json({ error: 'VibeSite form submissions are not set up' });
  }
  if (!signedCorrectly(req, secret)) {
    status.sinceStart.refused += 1;
    return res.status(401).json({ error: 'Unauthorized' });
  }
  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch {
    status.sinceStart.ignored += 1;
    return res.status(400).json({ error: 'The body is not JSON' });
  }
  let event;
  try {
    event = validate(payload);
  } catch (error) {
    if (!error.refused) throw error;
    status.sinceStart.ignored += 1;
    noteError(`refused a submission: ${error.message}`);
    console.warn(`[vibesite-formfill] refused a submission: ${error.message}`);
    return res.status(422).json({ error: error.message });
  }
  try {
    const [result] = await pipeline.query('CALL echobeat_usp_VibeSiteFormFill_INS(?, ?, ?, ?, ?, ?, ?)', [
      dedupeKey(event.eventId), event.eventId, event.hostname, event.profileId, event.number, event.submittedAt,
      JSON.stringify(redact(payload)),
    ]);
    const inserted = Number(result?.[0]?.[0]?.inserted) > 0;
    if (inserted) {
      status.sinceStart.stored += 1;
      status.lastStoredAt = new Date().toISOString();
      pipeline.kick();
    } else {
      status.sinceStart.duplicate += 1;
    }
    return res.status(200).json(inserted ? { ok: true } : { ok: true, duplicate: true });
  } catch (error) {
    status.sinceStart.failed += 1;
    noteError(`could not store a submission: ${error.message}`);
    console.error(`[vibesite-formfill] could not store ${event.eventId} for ${event.hostname}: ${error.message}`);
    return res.status(503).json({ error: 'Not stored; please retry' });
  }
}

// ── The pipeline ────────────────────────────────────────────────────────────

/** A carrier may repeat the numbers in its error: keep only their last four digits. */
function cleanError(text, client) {
  return [client.forwardTo, client.trackingNumber].reduce((out, number) => {
    const d = tenDigits(number);
    const written = new RegExp(`(\\+?1[\\s.-]*)?\\(?${d.slice(0, 3)}\\)?[\\s.-]*${d.slice(3, 6)}[\\s.-]*${d.slice(6)}`, 'g');
    return out.replace(written, maskNumber(d));
  }, text);
}

const pipeline = createFormFills({
  tag: 'vibesite-formfill',
  table: 'echobeat_tbl_VibeSiteFormFill',
  procedures: 'echobeat_usp_VibeSiteFormFill',
  settings: 'vibesiteformfill',
  columns: 'iTrackingNumber',
  viewColumns: 'sEventId, sHostname, iProfileId, iTrackingNumber, iForwardToNumber, sProviderId, bOutcomeUnknown',
  setArgs: (values) => [
    values.status ?? null, values.business ?? null, values.forwardTo ?? null, values.spam ?? null,
    values.spamAttempts ?? null, values.providerId ?? null, values.detail ?? null,
    values.outcomeUnknown === undefined ? null : Number(values.outcomeUnknown),
  ],
  siteNumber: async (row) => String(row.iTrackingNumber),
  unmatchedDetail: (number) => `the tracking number ${maskNumber(number)} is not on the client list`,
  showNumber: maskNumber,
  cleanError,
  configured: () => ({ secret: Boolean(webhookSecret()) }),
  view: (row, payload) => ({
    eventId: row.sEventId,
    hostname: row.sHostname,
    profileId: Number(row.iProfileId),
    trackingNumber: maskNumber(row.iTrackingNumber),
    forwardTo: row.iForwardToNumber ? maskNumber(row.iForwardToNumber) : null,
    providerId: row.sProviderId,
    // As echobeat_usp_VibeSiteFormFill_RETRY decides it, which has the last word.
    canRetry: (row.sStatus === 'failed' && Number(row.bOutcomeUnknown) === 1) || row.sStatus === 'sending',
    fields: Array.isArray(payload?.data?.fieldsData)
      ? payload.data.fieldsData.map((field) => ({ label: field.field_label, value: String(field.field_value ?? '') }))
      : [],
    payload: payload && { ...payload, ct_number: maskNumber(payload.ct_number) },
  }),
});
const { status, noteError } = pipeline;

module.exports = {
  PATH, readBody, receive, isMissingTable,
  start: pipeline.start, sweep: pipeline.sweep, describe: pipeline.describe,
  saveSettings: pipeline.saveSettings, retry: pipeline.retry,
  // for tests
  sign, validate, dedupeKey, redact, cleanError, maskNumber,
  handle: pipeline.handle, handleRetry: pipeline.handleRetry, _setForTest: pipeline._setForTest,
};
