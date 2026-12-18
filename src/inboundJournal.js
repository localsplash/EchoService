'use strict';

/**
 * EchoBeat: a write-ahead journal for carrier webhooks, so an inbound message
 * is never lost to anything that happens after it reaches this process.
 *
 * Every request to a journalled route is appended to a file and fsynced
 * *before* authentication, JSON parsing or the database see it. What happens
 * next is appended to a second file as that entry's outcome:
 *
 *   stored    processed and in the database                        (final)
 *   ignored   acknowledged but not storable: not JSON, an unknown
 *             payload type, no message id. Kept here to be read.    (final)
 *   call      a Tychron call detail record (type "cdr"): a summary of a
 *             phone call, not a message. Kept here, counted apart.  (final)
 *   rejected  failed webhook authentication. Kept, never processed
 *             unless an operator replays it explicitly.             (final)
 *   error     processing failed (database down, disk fault). The
 *             carrier is asked to redeliver, and the replay timer
 *             in server.js retries it from the journal as well.     (retried)
 *
 * An entry with no outcome at all — the process died mid-request — is treated
 * as `error` at the next start. Processing is idempotent (messages are keyed
 * by the carrier's id), so a replay racing a carrier redelivery is harmless.
 *
 * Files, under LOG_DIR/inbound (the persistent log volume):
 *   journal-YYYY-MM-DD.ndjson   {"id","at","route","from","body"} per line
 *   outcomes.ndjson             {"id","at","status","via"} per line
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join((process.env.LOG_DIR || '/var/log/echo').trim(), 'inbound');
const OUTCOMES = path.join(DIR, 'outcomes.ndjson');
/** Above express.json's 10 MB, so an oversized MMS is still journalled whole. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const SCAN_DAYS = 14;
const RECENT = 50;

/** id -> { file, offset, length, at } for entries with no final outcome. */
const pending = new Map();
/** Same shape, for entries that failed authentication. */
const rejected = new Map();
const counts = { received: 0, stored: 0, ignored: 0, rejected: 0, error: 0, call: 0 };
const recentProblems = [];
let fault = null;

function kind(status) {
  return String(status || '').split(':')[0].trim();
}

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true });
}

function appendDurably(file, line) {
  const buffer = Buffer.from(line, 'utf8');
  const fd = fs.openSync(file, 'a');
  try {
    const offset = fs.fstatSync(fd).size;
    fs.writeSync(fd, buffer);
    fs.fsyncSync(fd);
    return { offset, length: buffer.length };
  } finally {
    fs.closeSync(fd);
  }
}

/** Append one request. Returns its id, or null when the journal cannot be written. */
function record({ route, from, raw }) {
  const id = crypto.randomUUID();
  const at = new Date();
  try {
    ensureDir();
    const file = path.join(DIR, `journal-${at.toISOString().slice(0, 10)}.ndjson`);
    // `id` first: the startup scan reads it from the head of the line without
    // parsing a multi-megabyte MMS body.
    const line = JSON.stringify({ id, at: at.toISOString(), route, from, body: raw.toString('utf8') }) + '\n';
    const where = appendDurably(file, line);
    pending.set(id, { file, ...where, at: at.getTime(), route });
    counts.received += 1;
    fault = null;
    return id;
  } catch (error) {
    fault = `${DIR}: ${error.message}`;
    console.error(`[journal] could not write inbound journal: ${error.message}`);
    return null;
  }
}

function setOutcome(id, status, via = 'webhook') {
  if (!id) return;
  const entry = pending.get(id) || rejected.get(id);
  const which = kind(status);
  if (counts[which] !== undefined) counts[which] += 1;
  if (which === 'ignored' || which === 'rejected') {
    recentProblems.push({ id, at: new Date().toISOString(), route: entry?.route || null, status });
    if (recentProblems.length > RECENT) recentProblems.splice(0, recentProblems.length - RECENT);
  }
  if (which === 'stored' || which === 'ignored' || which === 'call') {
    pending.delete(id);
    rejected.delete(id);
  } else if (which === 'rejected') {
    if (entry) rejected.set(id, entry);
    pending.delete(id);
  } else if (entry) {
    entry.failed = true; // stays pending; the replay timer picks it up
  }
  try {
    ensureDir();
    appendDurably(OUTCOMES, JSON.stringify({ id, at: new Date().toISOString(), status, via }) + '\n');
  } catch (error) {
    fault = `${DIR}: ${error.message}`;
    console.error(`[journal] could not write outcome for ${id}: ${error.message}`);
  }
}

function readEntry(where) {
  const fd = fs.openSync(where.file, 'r');
  try {
    const buffer = Buffer.alloc(where.length);
    fs.readSync(fd, buffer, 0, where.length, where.offset);
    return JSON.parse(buffer.toString('utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Entries that still need processing: failed ones, and ones old enough that
 * the request which wrote them cannot still be in flight.
 */
function listPending({ includeRejected = false, minAgeMs = 60_000 } = {}) {
  const cutoff = Date.now() - minAgeMs;
  const out = [];
  const sources = includeRejected ? [pending, rejected] : [pending];
  for (const source of sources) {
    for (const [id, where] of source) {
      if (source === pending && !where.failed && where.at > cutoff) continue;
      try {
        out.push({ ...readEntry(where), id });
      } catch (error) {
        console.error(`[journal] cannot read entry ${id}: ${error.message}`);
      }
    }
  }
  return out;
}

/** Rebuild the pending index from disk after a restart. */
function loadFromDisk() {
  try {
    ensureDir();
    const final = new Map();
    if (fs.existsSync(OUTCOMES)) {
      for (const line of fs.readFileSync(OUTCOMES, 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const row = JSON.parse(line);
          final.set(row.id, kind(row.status));
        } catch { /* a torn last line after a crash */ }
      }
    }
    const oldest = new Date(Date.now() - SCAN_DAYS * 86_400_000).toISOString().slice(0, 10);
    const files = fs.readdirSync(DIR)
      .filter((name) => /^journal-\d{4}-\d{2}-\d{2}\.ndjson$/.test(name) && name.slice(8, 18) >= oldest)
      .sort();
    for (const name of files) {
      const file = path.join(DIR, name);
      const data = fs.readFileSync(file);
      let offset = 0;
      while (offset < data.length) {
        let end = data.indexOf(0x0a, offset);
        if (end === -1) end = data.length;
        const length = end - offset;
        const head = data.toString('utf8', offset, Math.min(end, offset + 200));
        const match = /^\{"id":"([0-9a-f-]{36})","at":"([^"]+)","route":"([^"]*)"/.exec(head);
        if (match) {
          const [, id, at, route] = match;
          const where = { file, offset, length, at: Date.parse(at) || 0, route, failed: true };
          const status = final.get(id);
          if (status === 'rejected') rejected.set(id, where);
          else if (status !== 'stored' && status !== 'ignored' && status !== 'call') pending.set(id, where);
        }
        offset = end + 1;
      }
    }
    console.log(`[journal] ${DIR}: ${pending.size} unprocessed, ${rejected.size} rejected entr(ies) carried over`);
  } catch (error) {
    fault = `${DIR}: ${error.message}`;
    console.error(`[journal] could not read inbound journal: ${error.message}`);
  }
}

/**
 * Middleware for a carrier route, mounted ahead of express.json: reads the raw
 * body, journals it, then hands a parsed body on as express.json would have.
 */
function capture(clientAddress) {
  return function journalInbound(req, res, next) {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
      else tooLarge = true;
    });
    req.on('error', next);
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const id = record({ route: req.originalUrl || req.url, from: clientAddress(req), raw });
      req.journalId = id;
      res.on('finish', () => {
        let status = res.locals.journalStatus;
        if (res.statusCode === 401 || res.statusCode === 403) status = 'rejected';
        else if (res.statusCode >= 300) status = `error: HTTP ${res.statusCode}`;
        setOutcome(id, status || 'stored');
      });
      req._body = true; // express.json leaves an already-parsed body alone
      if (tooLarge) {
        res.locals.journalStatus = `ignored: body over ${MAX_BODY_BYTES} bytes, truncated`;
        return res.sendStatus(204);
      }
      try {
        req.body = raw.length ? JSON.parse(raw.toString('utf8')) : {};
      } catch {
        // Kept in the journal to be read; a redelivery would be the same bytes.
        res.locals.journalStatus = 'ignored: body is not JSON';
        return res.sendStatus(204);
      }
      // With no journal there is no second copy: only the database write can
      // acknowledge this message, which the route already guarantees.
      return next();
    });
  };
}

function stats() {
  return {
    dir: DIR,
    fault,
    sinceStart: { ...counts },
    pending: pending.size,
    rejectedKept: rejected.size,
    recentProblems: [...recentProblems].reverse(),
  };
}

module.exports = { capture, setOutcome, listPending, loadFromDisk, stats, DIR };
