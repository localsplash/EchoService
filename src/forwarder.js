'use strict';

/**
 * EchoBeat: forwarding. Each inbound message to a client number is announced
 * once, by SMS from that tracking number to the client's forward_to_number:
 *
 *   Local Splash lead: View or reply at https://Echobeat.localsplash.com/8022036436
 *
 * The message itself is never sent on: the client opens the link to read it.
 *
 * A message is forwarded when all of these hold:
 *   - it is inbound, arrived while forwarding was on (or in dry run), and is
 *     less than WINDOW_HOURS old;
 *   - its number is on the client list (EchoWeb's clients.json);
 *   - the sender is not the client's own forward_to phone;
 *   - its sender is not flagged as spam for that number;
 *   - while the spam check is active, the message has a verdict that is not
 *     spam (or could not be judged), or a person cleared the sender.
 * A message waiting for its spam verdict is simply left for the next sweep:
 * nothing is sent until the verdict is in.
 *
 * Every forward is a row in echobeat_tbl_Forward, written before the SMS is
 * sent, so a message is never announced twice — not on a Tychron redelivery,
 * a journal replay, a restart or two sweeps at once. A send that Tychron
 * plainly refused is retried a few times; one whose outcome is unknown (no
 * answer, a server error) waits for Retry in /admin rather than risk a
 * duplicate.
 *
 * Mode, in echobeat_tbl_Setting (`forward.mode`): off, dry-run (record what
 * would be sent, send nothing) or on. Switching away from off records
 * `forward.since`, so messages that arrived while it was off are not
 * announced all at once.
 */

const fs = require('fs');

const SWEEP_INTERVAL_MS = 15_000;
const WINDOW_HOURS = 24;
const BATCH = 50;
/** Sends Tychron refused outright are retried up to this many attempts. */
const MAX_ATTEMPTS = 5;
const SEND_TIMEOUT_MS = 60_000;
const MODES = ['off', 'dry-run', 'on'];
/** sDetail of a retry asked for in /admin (set by echobeat_usp_Forward_RETRY). */
const RETRY_REQUESTED = 'retry requested in /admin';
const US_NUMBER = /^1\d{10}$/;

let db = null;
let sendSms = null;
let spamActive = async () => false;
let tablesMissing = false;
let sweeping = false;
let kickTimer = null;
const status = {
  lastRunAt: null,
  lastSentAt: null,
  lastError: null,
  lastErrorAt: null,
  waitingForSpamCheck: 0,
  sinceStart: { sent: 0, 'dry-run': 0, retry: 0, failed: 0, spam: 0, unlisted: 0, 'own-number': 0 },
};

function clientsFile() {
  return (process.env.ECHOBEAT_CLIENTS_JSON || '/clients/clients.json').trim();
}

function linkBase() {
  return (process.env.ECHOBEAT_LINK_BASE || 'https://Echobeat.localsplash.com').trim().replace(/\/+$/, '');
}

function isMissingTable(error) {
  return error && (error.code === 'ER_NO_SUCH_TABLE' || error.errno === 1146 ||
    error.code === 'ER_SP_DOES_NOT_EXIST' || error.errno === 1305);
}

/** UTC 'YYYY-MM-DD HH:MM:SS.mmm', the form sms_tbl_Message.dtCreated holds. */
function mysqlUtc(date) {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

function tenDigits(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

/** The 11-digit form the client list and /admin use. */
function elevenDigits(value) {
  const digits = tenDigits(value);
  return digits.length === 10 ? `1${digits}` : digits;
}

// ── Client list ─────────────────────────────────────────────────────────────

let clientList = { mtimeMs: null, byNumber: new Map(), savedAt: null, fault: 'No client list has been read yet' };

/**
 * Parse EchoWeb's clients.json: {"savedAt", "clients": [{businessName,
 * trackingNumber, forwardToNumber}]}, numbers as 11 digits. Keyed by the
 * 10-digit number sms_tbl_Message stores.
 */
function parseClients(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.clients)) throw new Error('no "clients" list');
  const byNumber = new Map();
  for (const client of data.clients) {
    const tracking = String(client?.trackingNumber ?? '');
    const forwardTo = String(client?.forwardToNumber ?? '');
    if (!US_NUMBER.test(tracking) || !US_NUMBER.test(forwardTo)) continue;
    byNumber.set(Number(tracking.slice(1)), {
      businessName: String(client.businessName ?? ''),
      trackingNumber: tracking,
      forwardTo: Number(forwardTo.slice(1)),
    });
  }
  return { byNumber, savedAt: data.savedAt ?? null };
}

/** Re-read the list when the file changes. A bad read keeps the last good list. */
function loadClients() {
  const file = clientsFile();
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    clientList = { ...clientList, mtimeMs: null, fault: `No client list at ${file}: upload one at /admin` };
    return clientList;
  }
  if (stat.mtimeMs === clientList.mtimeMs) return clientList;
  try {
    const { byNumber, savedAt } = parseClients(fs.readFileSync(file, 'utf8'));
    clientList = { mtimeMs: stat.mtimeMs, byNumber, savedAt, fault: null };
    console.log(`[forward] client list read: ${byNumber.size} number(s)`);
  } catch (error) {
    clientList = { ...clientList, mtimeMs: stat.mtimeMs, fault: `The client list at ${file} could not be read: ${error.message}` };
    console.error(`[forward] ${clientList.fault}`);
  }
  return clientList;
}

// ── Decisions ───────────────────────────────────────────────────────────────

/**
 * What to do with one message. `message` carries the spam columns of the
 * sweep query: judged (has a SpamCheck row), verdict (tiVerdict) and
 * senderSpam (SpamNumber.bSpam, null when the sender is undecided).
 *
 * @returns {{action: 'forward'} | {action: 'skip' | 'wait', reason: string}}
 */
function decide(message, client, spamCheckActive) {
  if (!client) return { action: 'skip', reason: 'unlisted' };
  if (Number(message.iCustomerNumber) === client.forwardTo) return { action: 'skip', reason: 'own-number' };
  const senderSpam = message.senderSpam === null || message.senderSpam === undefined ? null : Number(message.senderSpam);
  if (senderSpam === 1) return { action: 'skip', reason: 'spam' };
  if (senderSpam === 0) return { action: 'forward' }; // a person said "not spam"
  if (!spamCheckActive) return { action: 'forward' };
  if (!Number(message.judged)) return { action: 'wait', reason: 'spam check' };
  if (Number(message.verdict) === 1) return { action: 'skip', reason: 'spam' };
  return { action: 'forward' }; // 0, or NULL: could not be judged, kept as not spam
}

const ALERT_PREFIX = 'Local Splash lead: View or reply at ';

function alertText(iBusinessNumber, base = linkBase()) {
  return `${ALERT_PREFIX}${base}/${tenDigits(iBusinessNumber)}`;
}

/** Tychron answered and refused, or the send never left: safe to try again. */
function definitelyNotSent(error) {
  if (error?.notSent) return true;
  const httpStatus = Number(error?.response?.status);
  return httpStatus >= 400 && httpStatus < 500;
}

function describeError(error) {
  const httpStatus = error?.response?.status;
  const data = error?.response?.data;
  const reason = data?.error?.message || data?.message || data?.error || '';
  return [error?.message || String(error), httpStatus ? `HTTP ${httpStatus}` : '', typeof reason === 'string' ? reason : JSON.stringify(reason)]
    .filter(Boolean).join(' — ').slice(0, 255);
}

// ── Settings ────────────────────────────────────────────────────────────────

async function readSettings() {
  const [rows] = await db().query("SELECT sKey, sValue FROM echobeat_tbl_Setting WHERE sKey LIKE 'forward.%'");
  const saved = Object.fromEntries(rows.map((row) => [row.sKey, String(row.sValue ?? '').trim()]));
  const mode = MODES.includes(saved['forward.mode']) ? saved['forward.mode'] : 'off';
  return { mode, since: saved['forward.since'] || null };
}

// ── Sweep ───────────────────────────────────────────────────────────────────

const SPAM_COLUMNS = `(c.iMessageId IS NOT NULL) AS judged, c.tiVerdict AS verdict, n.bSpam AS senderSpam`;
const SPAM_JOINS = `
  LEFT JOIN echobeat_tbl_SpamCheck c ON c.iMessageId = m.iMessageId
  LEFT JOIN echobeat_tbl_SpamNumber n
    ON n.iBusinessNumber = m.iBusinessNumber AND n.iCustomerNumber = m.iCustomerNumber`;

async function record(iMessageId, sStatus, sTychronId, sDetail) {
  await db().query('CALL echobeat_usp_Forward_SET(?, ?, ?, ?)', [iMessageId, sStatus, sTychronId ?? null, sDetail ?? null]);
}

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`Tychron did not answer in ${ms / 1000}s`), { timedOut: true })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Claim the message, then send (or, in dry run, only record) its alert. */
async function forwardOne(message, client, mode) {
  const [result] = await db().query('CALL echobeat_usp_Forward_CLAIM(?, ?, ?, ?)', [
    message.iMessageId, message.iBusinessNumber, client.forwardTo, mode === 'dry-run' ? 'dry-run' : 'sending',
  ]);
  if (!Number(result?.[0]?.[0]?.claimed)) return; // someone else has it, or it is done
  const text = alertText(message.iBusinessNumber);

  if (mode === 'dry-run') {
    await record(message.iMessageId, 'dry-run', null, `would send to ${client.forwardTo}: ${text}`);
    status.sinceStart['dry-run'] += 1;
    console.log(`[forward] dry run: message ${message.iMessageId} for ${message.iBusinessNumber} would go to ${client.forwardTo}`);
    return;
  }

  const attempts = Number(message.iAttempts || 0) + 1;
  const sending = sendSms({ business: message.iBusinessNumber, to: client.forwardTo, text });
  let sent;
  try {
    sent = await withTimeout(sending, SEND_TIMEOUT_MS);
  } catch (error) {
    const next = definitelyNotSent(error) && attempts < MAX_ATTEMPTS ? 'retry' : 'failed';
    const detail = describeError(error);
    status.sinceStart[next] += 1;
    status.lastError = detail;
    status.lastErrorAt = new Date().toISOString();
    console.warn(`[forward] message ${message.iMessageId}: ${detail} — ${next === 'retry' ? 'will retry' : 'left for Retry in /admin'}`);
    if (error?.timedOut) {
      // The request may still complete; if it does, say so rather than leave
      // a sent alert marked failed (and invite a duplicate retry).
      sending.then(
        (late) => record(message.iMessageId, 'sent', late?.id ?? null, 'Tychron answered late').catch(() => {}),
        () => {},
      );
    }
    await record(message.iMessageId, next, null, `attempt ${attempts}: ${detail}`);
    return;
  }
  // Sent. If this record fails the row stays `sending`, which is never
  // resent on its own.
  status.sinceStart.sent += 1;
  status.lastSentAt = new Date().toISOString();
  console.log(`[forward] message ${message.iMessageId} announced to ${client.forwardTo} (tychron ${sent?.id ?? 'no id'})`);
  await record(message.iMessageId, 'sent', sent?.id ?? null, null);
}

/** Skips are not recorded, so each skipped message is counted once per process. */
const counted = new Set();

async function handle(message, mode, spamCheckActive, tally) {
  const client = clientList.byNumber.get(Number(message.iBusinessNumber));
  const decision = decide(message, client, spamCheckActive);
  if (decision.action === 'forward') return forwardOne(message, client, mode);
  if (decision.action === 'wait') {
    tally.waiting += 1;
  } else if (!counted.has(message.iMessageId)) {
    counted.add(message.iMessageId);
    status.sinceStart[decision.reason] += 1;
  }
  return null;
}

async function sweep() {
  if (sweeping || !db) return;
  sweeping = true;
  status.lastRunAt = new Date().toISOString();
  try {
    const settings = await readSettings();
    tablesMissing = false;
    if (settings.mode === 'off') {
      status.waitingForSpamCheck = 0;
      return;
    }
    loadClients();
    // With no list at all there is no telling a client number from any other:
    // hold everything rather than drop it.
    if (!clientList.byNumber.size) return;
    const spamCheckActive = await spamActive();
    const tally = { waiting: 0 };

    // Retries first, whatever their age. One a person asked for goes now; one
    // after a refused send waits a minute per attempt so far.
    const [retries] = await db().query(
      `SELECT m.iMessageId, m.iBusinessNumber, m.iCustomerNumber, f.iAttempts, ${SPAM_COLUMNS}
         FROM echobeat_tbl_Forward f
         JOIN sms_tbl_Message m ON m.iMessageId = f.iMessageId
         ${SPAM_JOINS}
        WHERE f.sStatus = 'retry'
          AND (f.sDetail = '${RETRY_REQUESTED}' OR f.dtUpdated <= UTC_TIMESTAMP(3) - INTERVAL f.iAttempts MINUTE)
        ORDER BY f.iMessageId
        LIMIT ${BATCH}`
    );
    for (const message of retries) await handle(message, settings.mode, spamCheckActive, tally);

    const windowStart = new Date(Date.now() - WINDOW_HOURS * 3_600_000);
    const since = settings.since && new Date(`${settings.since.replace(' ', 'T')}Z`) > windowStart
      ? settings.since
      : mysqlUtc(windowStart);
    let afterId = 0;
    for (;;) {
      const [rows] = await db().query(
        `SELECT m.iMessageId, m.iBusinessNumber, m.iCustomerNumber, 0 AS iAttempts, ${SPAM_COLUMNS}
           FROM sms_tbl_Message m
           LEFT JOIN echobeat_tbl_Forward f ON f.iMessageId = m.iMessageId
           ${SPAM_JOINS}
          WHERE m.bInbound = 1 AND f.iMessageId IS NULL AND m.iMessageId > ? AND m.dtCreated >= ?
          ORDER BY m.iMessageId
          LIMIT ${BATCH}`,
        [afterId, since]
      );
      for (const message of rows) {
        afterId = message.iMessageId;
        await handle(message, settings.mode, spamCheckActive, tally);
      }
      if (rows.length < BATCH) break;
    }
    status.waitingForSpamCheck = tally.waiting;
    if (counted.size > 50_000) counted.clear();
  } catch (error) {
    if (isMissingTable(error)) {
      if (!tablesMissing) console.error('[forward] EchoBeat forwarding tables are missing — run the echobeat-migrate job. Forwarding is off until then.');
      tablesMissing = true;
    } else {
      status.lastError = error.message;
      status.lastErrorAt = new Date().toISOString();
      console.error(`[forward] sweep stopped: ${error.message}`);
    }
  } finally {
    sweeping = false;
  }
}

/** Something changed (a verdict, a setting): sweep soon rather than at the next tick. */
function kick() {
  if (!db || kickTimer) return;
  kickTimer = setTimeout(() => { kickTimer = null; sweep(); }, 500);
  kickTimer.unref?.();
}

/**
 * @param {object} options
 * @param {() => object} options.echoDb      the mysql2 pool
 * @param {(args: {business: number, to: number, text: string}) => Promise<{id: string}>} options.send
 * @param {() => Promise<boolean>} options.spamCheckActive
 */
function start({ echoDb, send, spamCheckActive }) {
  db = echoDb;
  sendSms = send;
  if (spamCheckActive) spamActive = spamCheckActive;
  setInterval(sweep, SWEEP_INTERVAL_MS).unref();
  setTimeout(sweep, 5_000).unref();
}

// ── Delivery reports ────────────────────────────────────────────────────────

/**
 * A delivery report that matched no message may be for a forward. Returns
 * true when it was. eMessageEventTypeID 4 is delivered, 8 failed.
 */
async function report(sTychronId, eMessageEventTypeID, description) {
  if (!db || !sTychronId) return false;
  const sStatus = Number(eMessageEventTypeID) === 4 ? 'delivered' : Number(eMessageEventTypeID) === 8 ? 'undelivered' : null;
  if (!sStatus) return false;
  try {
    const [rows] = await db().query('CALL echobeat_usp_ForwardReport_SET(?, ?, ?)', [sTychronId, sStatus, description ?? null]);
    return Number(rows?.[0]?.[0]?.updated) > 0;
  } catch (error) {
    if (isMissingTable(error)) return false;
    throw error;
  }
}

// ── Reads and writes for the API ────────────────────────────────────────────

async function describe({ limit = 100 } = {}) {
  loadClients();
  const out = {
    ready: true,
    mode: 'off',
    since: null,
    text: `${ALERT_PREFIX}${linkBase()}/<tracking number>`,
    windowHours: WINDOW_HOURS,
    clientList: { count: clientList.byNumber.size, savedAt: clientList.savedAt, fault: clientList.fault },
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
      `SELECT sStatus, COUNT(*) AS n FROM echobeat_tbl_Forward
        WHERE dtUpdated >= UTC_TIMESTAMP(3) - INTERVAL 1 DAY GROUP BY sStatus`
    );
    out.counts = Object.fromEntries(counts.map((row) => [row.sStatus, Number(row.n)]));
    const [recent] = await db().query(
      `SELECT f.iMessageId, f.iBusinessNumber, m.iCustomerNumber, f.iForwardToNumber, f.sStatus, f.sDetail,
              f.iAttempts, m.dtCreated AS dtReceived, f.dtCreated, f.dtUpdated
         FROM echobeat_tbl_Forward f
         JOIN sms_tbl_Message m ON m.iMessageId = f.iMessageId
        ORDER BY f.dtUpdated DESC, f.iMessageId DESC
        LIMIT ${Math.min(Math.max(Number(limit) || 100, 1), 500)}`
    );
    out.recent = recent.map((row) => ({
      iMessageId: Number(row.iMessageId),
      number: elevenDigits(row.iBusinessNumber),
      businessName: clientList.byNumber.get(Number(row.iBusinessNumber))?.businessName ?? null,
      from: elevenDigits(row.iCustomerNumber),
      forwardTo: elevenDigits(row.iForwardToNumber),
      status: row.sStatus,
      detail: row.sDetail,
      attempts: Number(row.iAttempts),
      receivedAt: row.dtReceived,
      updatedAt: row.dtUpdated,
    }));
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
  const set = (key, value) => db().query('CALL echobeat_usp_Setting_SET(?, ?)', [key, value]);
  if (current.mode === 'off' && mode !== 'off') await set('forward.since', mysqlUtc(new Date()));
  await set('forward.mode', mode);
  console.log(`[forward] mode ${current.mode} → ${mode} (from /admin)`);
  kick();
}

/** From /admin: send a failed (or stuck) forward again. */
async function retry(iMessageId) {
  const [rows] = await db().query('CALL echobeat_usp_Forward_RETRY(?)', [iMessageId]);
  const updated = Number(rows?.[0]?.[0]?.updated) > 0;
  if (updated) kick();
  return updated;
}

module.exports = {
  start, kick, sweep, report, describe, saveSettings, retry,
  // for tests
  decide, alertText, parseClients, definitelyNotSent, loadClients, isMissingTable,
  _setForTest: ({ echoDb, send, spamCheckActive }) => { db = echoDb; sendSms = send; if (spamCheckActive) spamActive = spamCheckActive; },
};
