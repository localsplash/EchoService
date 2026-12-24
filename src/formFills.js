'use strict';

/**
 * EchoBeat: the form-fill pipeline, shared by Duda (dudaForms.js) and VibeSite
 * (vibesiteForms.js). A provider receives and stores its own submissions, in
 * its own table; from there both go through the same steps, in order:
 *
 *   1. the site's number: how it is found is the provider's business, never
 *      the phone the visitor typed into the form;
 *   2. the client list (clients.json, read through the forwarder): that number
 *      must be a client's tracking number, else `unmatched`. The number a lead
 *      is texted to comes from this list and nowhere else;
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
 * not texted. Each provider has its own mode, in echobeat_tbl_Setting
 * (`<settings>.mode`): off (default), dry-run or on.
 *
 * Every createFormFills() has its own state: nothing is shared between
 * providers but this code.
 */

const { definitelyNotSent } = require('./forwarder');

const SWEEP_INTERVAL_MS = 15_000;
const WINDOW_HOURS = 24;
const BATCH = 25;
/** Sends the carrier refused outright are retried up to this many attempts. */
const MAX_ATTEMPTS = 5;
/** Spam-check errors before a submission is kept as not spam ("unjudged"). */
const MAX_SPAM_ATTEMPTS = 5;
const SPAM_RETRY_SECONDS = 30;
const SEND_TIMEOUT_MS = 60_000;
const MAX_MESSAGE_CHARS = 500;
const MAX_FIELD_CHARS = 120;
const MODES = ['off', 'dry-run', 'on'];
const RETRY_REQUESTED = 'retry requested in /admin';
const PREFIX = 'Local Splash: You have a new lead from your website:';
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

// ── The lead ────────────────────────────────────────────────────────────────

/**
 * Name, phone, email and message from a payload's fieldsData. Matched by field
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

// ── Sending ─────────────────────────────────────────────────────────────────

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

function parsePayload(row) {
  try {
    return JSON.parse(row.sPayload);
  } catch {
    return null;
  }
}

/**
 * One provider's pipeline.
 *
 * @param {object} provider
 * @param {string} provider.tag           the name in log lines
 * @param {string} provider.table         its table; the columns named below are common to every provider's
 * @param {string} provider.procedures    prefix of its _SET, _CLAIM and _RETRY procedures
 * @param {string} provider.settings      prefix of its keys in echobeat_tbl_Setting
 * @param {string} provider.columns       its own columns the steps need, after the common ones
 * @param {string} provider.viewColumns   the columns describe() lists
 * @param {(values: object) => any[]} provider.setArgs   the _SET arguments after the row id
 * @param {(row: object) => Promise<string>} provider.siteNumber   the site's number; a throw means "try again later"
 * @param {(number: string) => string} provider.unmatchedDetail
 * @param {(number: number|string) => string} provider.showNumber   how a client's number appears in logs and details
 * @param {(text: string, client: object) => string} provider.cleanError   a carrier's error text, fit to keep
 * @param {() => object} provider.configured   what /admin says is set up
 * @param {(row: object, payload: object, client: object|null) => object} provider.view   describe()'s own fields for a row
 */
function createFormFills(provider) {
  let db = null;
  let sendSms = null;
  let spamActive = async () => false;
  let classify = null;
  let readClients = () => ({ byNumber: new Map(), fault: 'No client list has been read yet' });
  let sweeping = false;
  let kickTimer = null;
  let tablesMissing = false;
  const status = {
    lastCallAt: null,
    lastStoredAt: null,
    lastRunAt: null,
    lastSentAt: null,
    lastError: null,
    lastErrorAt: null,
    sinceStart: { calls: 0, stored: 0, duplicate: 0, refused: 0, ignored: 0, failed: 0 },
  };

  function noteError(message) {
    status.lastError = String(message).slice(0, 255);
    status.lastErrorAt = new Date().toISOString();
  }

  async function readSettings() {
    const [rows] = await db().query(`SELECT sKey, sValue FROM echobeat_tbl_Setting WHERE sKey LIKE '${provider.settings}.%'`);
    const saved = Object.fromEntries(rows.map((row) => [row.sKey, String(row.sValue ?? '').trim()]));
    return {
      mode: MODES.includes(saved[`${provider.settings}.mode`]) ? saved[`${provider.settings}.mode`] : 'off',
      since: saved[`${provider.settings}.since`] || null,
    };
  }

  /** Record a step. Only the keys given change; sDetail is always replaced. */
  async function set(iFormFillId, values) {
    const args = [iFormFillId, ...provider.setArgs(values)];
    await db().query(`CALL ${provider.procedures}_SET(${args.map(() => '?').join(', ')})`, args);
  }

  /** Claim, then send (or, in dry run, only record). The same rules as SMS forwarding. */
  async function forward(row, client, text, mode) {
    const [result] = await db().query(`CALL ${provider.procedures}_CLAIM(?, ?)`, [row.iFormFillId, mode === 'dry-run' ? 'dry-run' : 'sending']);
    if (!Number(result?.[0]?.[0]?.claimed)) return; // someone else has it, or it is done
    if (mode === 'dry-run') {
      await set(row.iFormFillId, { detail: `would text ${provider.showNumber(client.forwardTo)}` });
      return;
    }
    const attempts = Number(row.iAttempts || 0) + 1;
    const sending = sendSms({ business: Number(tenDigits(client.trackingNumber)), to: client.forwardTo, text });
    let sent;
    try {
      sent = await withTimeout(sending, SEND_TIMEOUT_MS);
    } catch (error) {
      const refused = definitelyNotSent(error);
      const next = refused && attempts < MAX_ATTEMPTS ? 'retry' : 'failed';
      const detail = provider.cleanError(describeError(error), client);
      noteError(detail);
      console.warn(`[${provider.tag}] ${row.iFormFillId}: ${detail} — ${next === 'retry' ? 'will retry' : 'left for Retry in /admin'}`);
      if (error?.timedOut) {
        // It may still go through; if it does, say so rather than invite a duplicate.
        sending.then(
          (late) => set(row.iFormFillId, { status: 'sent', providerId: late?.id ?? null, detail: 'the carrier answered late' }).catch(() => {}),
          () => {},
        );
      }
      await set(row.iFormFillId, { status: next, outcomeUnknown: !refused, detail: `attempt ${attempts}: ${detail}` });
      return;
    }
    status.lastSentAt = new Date().toISOString();
    console.log(`[${provider.tag}] ${row.iFormFillId} texted to ${provider.showNumber(client.forwardTo)} from ${provider.showNumber(client.trackingNumber)} (${sent?.id ?? 'no id'})`);
    await set(row.iFormFillId, { status: 'sent', providerId: sent?.id ?? null });
  }

  /**
   * Take one new submission as far as it can go now. Returns 'stop' when the
   * spam check failed, so the rest of this sweep does not spend its attempts
   * on the same fault.
   */
  async function handle(row, clients, mode, spamCheckActive) {
    let phone;
    try {
      phone = await provider.siteNumber(row);
    } catch (error) {
      await set(row.iFormFillId, { detail: `waiting for the site's contact number: ${error.message}` });
      return null;
    }
    const client = clients.byNumber.get(Number(tenDigits(phone)));
    if (!client) {
      return set(row.iFormFillId, {
        status: 'unmatched', sitePhone: phone,
        detail: provider.unmatchedDetail(phone),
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

  const COLUMNS = `iFormFillId, sPayload, iBusinessNumber, iSpamAttempts, iAttempts, ${provider.columns},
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
        `SELECT ${COLUMNS} FROM ${provider.table}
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
        `SELECT iFormFillId, (dtReceived < ?) AS beforeWindow FROM ${provider.table}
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
          `SELECT ${COLUMNS} FROM ${provider.table}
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
        if (!tablesMissing) console.error(`[${provider.tag}] the form-fill table is missing — run the echobeat-migrate job. Nothing is handled until then.`);
        tablesMissing = true;
      } else {
        noteError(error.message);
        console.error(`[${provider.tag}] sweep stopped: ${error.message}`);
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
   */
  function start({ echoDb, send, spamCheckActive, classify: judge, clients }) {
    db = echoDb;
    sendSms = send;
    spamActive = spamCheckActive;
    classify = judge;
    readClients = clients;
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
      configured: provider.configured(),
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
        `SELECT sStatus, COUNT(*) AS n FROM ${provider.table}
          WHERE dtReceived >= UTC_TIMESTAMP(3) - INTERVAL 1 DAY GROUP BY sStatus`
      );
      out.counts = Object.fromEntries(counts.map((row) => [row.sStatus, Number(row.n)]));
      const [recent] = await db().query(
        `SELECT iFormFillId, dtSubmitted, dtReceived, iBusinessNumber, sPayload, sSpam, sStatus, sDetail, iAttempts, dtUpdated,
                ${provider.viewColumns}
           FROM ${provider.table}
          ORDER BY iFormFillId DESC
          LIMIT ${Math.min(Math.max(Number(limit) || 100, 1), 500)}`
      );
      out.recent = recent.map((row) => {
        const payload = parsePayload(row);
        const client = row.iBusinessNumber ? clients.byNumber.get(Number(row.iBusinessNumber)) ?? null : null;
        return {
          id: Number(row.iFormFillId),
          submittedAt: row.dtSubmitted,
          receivedAt: row.dtReceived,
          businessName: client?.businessName ?? null,
          spam: row.sSpam,
          status: row.sStatus,
          detail: row.sDetail,
          attempts: Number(row.iAttempts),
          updatedAt: row.dtUpdated,
          lead: leadFields(payload),
          payload,
          ...provider.view(row, payload, client),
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
    if (current.mode === 'off' && mode !== 'off') await save(`${provider.settings}.since`, mysqlUtc(new Date()));
    await save(`${provider.settings}.mode`, mode);
    console.log(`[${provider.tag}] mode ${current.mode} → ${mode} (from /admin)`);
    kick();
  }

  /** From /admin: send a failed (or stuck) text again. */
  async function retry(iFormFillId) {
    const [rows] = await db().query(`CALL ${provider.procedures}_RETRY(?)`, [iFormFillId]);
    const updated = Number(rows?.[0]?.[0]?.updated) > 0;
    if (updated) kick();
    return updated;
  }

  return {
    start, sweep, kick, describe, saveSettings, retry, handle, handleRetry, noteError, status,
    /** The pool, for the provider's own insert. */
    query: (sql, args) => db().query(sql, args),
    // for tests
    _setForTest: ({ echoDb, send, spamCheckActive, classify: judge, clients }) => {
      db = echoDb; sendSms = send; spamActive = spamCheckActive || (async () => false); classify = judge;
      readClients = clients || readClients;
    },
  };
}

module.exports = { createFormFills, leadFields, smsText, isMissingTable, mysqlUtc, tenDigits, elevenDigits, PREFIX };
