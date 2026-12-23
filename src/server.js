require('./timezone');
const buildInfo = require('./buildInfo');

// First, before any other module can log a line: capture console output to the
// ring and the files behind /logs. Nothing is diverted — stdout is unchanged.
require('./logbook').install();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const mysql = require('mysql2/promise');
const multer = require('multer');
const { v4: uuidv4, v5: uuidv5 } = require('uuid');
const fs = require('fs');
const path = require('path');
const { uploadMedia } = require('./bandwidth-media');
const { obtainPendingMedia, detectMimeType, extensionForMime, mimeFromExtension, buildStoragePaths, buildDraftStoragePaths, relativeStoragePath, generateThumbnail, MEDIA_ROOT } = require('./mediaObtain');
const {
  settings,
  refreshSettings,
  ensureFreshSettings,
  envSource,
  SettingsUnavailableError
} = require('./settings');
const { sourceNames } = require('./nocoSettings');
const {
  sendTychronMessage,
  tychronEndpoints,
  extractMmsParts,
  mapSmsStatus,
  mapMmsStatus,
  parseTychronErrorCode,
  tychronStatusDescription
} = require('./tychron');
const { carrierWebhookUrls } = require('./carrierWebhooks');
const { clientInTrustedNetwork } = require('./trust');
const logbook = require('./logbook');
const webhookWatch = require('./webhookWatch');
const journal = require('./inboundJournal');
const { fitImageForMms, fitForBandwidth } = require('./mmsImage');
const spamCheck = require('./spamCheck');
const forwarder = require('./forwarder');
const dudaForms = require('./dudaForms');
const vibesiteForms = require('./vibesiteForms');
const {
  loadPolicy,
  policyState,
  requireTrustedNetwork,
  mountPolicy,
  trustedProxies,
  callerAddress
} = require('./networkPolicy');
const { mountLogs } = require('./logsPage');

// Multer: store uploads in temp dir, max 3.5 MB per file, max 10 files
const upload = multer({
  dest: path.join(MEDIA_ROOT, '_tmp'),
  limits: { fileSize: 3.5 * 1024 * 1024, files: 10 }
});

/**
 * EchoBeat: the address Tychron already posts to for these numbers, on the
 * legacy host (mobileapi.localsplash.com). One address for SMS and MMS alike;
 * the payload says which it is. Serving the same path here means Tychron's
 * configuration does not change — only where that hostname is routed.
 */
const LEGACY_TYCHRON_PATH = '/Messaging/WebhookHandlers/MobileMessages';

/**
 * EchoBeat: the addresses Bandwidth's application already posts to, on the
 * same legacy host. Inbound messages and delivery receipts arrive at one each,
 * in Bandwidth's own payload (an array of events), and are handled exactly as
 * /v1/bandwidth/{inbound,status}. Separate from the Tychron address on
 * purpose: their own credentials, their own handler, nothing shared.
 */
const LEGACY_BANDWIDTH_INBOUND_PATH = '/Messaging/WebhookHandlers/BandwidthMessages';
const LEGACY_BANDWIDTH_STATUS_PATH = '/Messaging/WebhookHandlers/BandwidthDeliveryReceipts';

const app = express();
const port = process.env.PORT || 8080;

const { poolCoordinates } = require('./database');
/** The application pool is validated at startup and reused for data requests. */
let pool = null;
function echoDb() {
  if (!pool) pool = mysql.createPool(poolCoordinates(settings()));
  return pool;
}

function isAllowedOrigin(origin) {
  if (!origin) return true;
  const config = settings();
  const origins = (config.CORS_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean);
  const parentDomain = (config.PARENT_DOMAIN || '').trim();
  if (parentDomain) origins.push(`https://echo.${parentDomain}`);
  return origins.includes(origin);
}

function requireWebhookBasicAuth(carrier) {
  return function authenticateCarrierWebhook(req, res, next) {
    // A caller from inside the platform's own network is already trusted —
    // that is what trustedCIDR names, one value shared by every application.
    // Bandwidth reaches us from outside it, so basic auth stays the path for
    // the provider's own webhooks.
    //
    // This has to resolve the client through the proxy rather than trusting the
    // socket peer, and the difference was not academic: behind Nginx Proxy
    // Manager every request arrives from the proxy's own address on the Docker
    // network, which falls inside the 172.16.0.0/12 entry of trustedCIDR. The
    // peer check therefore passed for *every* caller and this basic auth was not
    // enforced at all — `curl -X POST https://<host>/v1/tychron/sms` with
    // no credentials answered 204 and could write fabricated inbound messages
    // straight into the database. See trust.js `clientIp`.
    if (clientInTrustedNetwork(req, settings().trustedCIDR, trustedProxies())) return next();

    // EchoBeat: Tychron's pair can be corrected from /admin without a restart.
    const admin = carrier === 'TYCHRON' && envSource() ? tychronSetup() : null;
    const webhookUser = admin ? admin.webhookUser.value : settings()[`${carrier}_WEBHOOK_BASIC_USER`] || '';
    const webhookPass = admin ? admin.webhookPass.value : settings()[`${carrier}_WEBHOOK_BASIC_PASS`] || '';
    if (!webhookUser && !webhookPass) return next();
    const header = req.headers.authorization || '';
    if (!header.startsWith('Basic ')) {
      res.set('WWW-Authenticate', 'Basic realm="EchoService Webhook"');
      return res.status(401).json({ ok: false, error: 'Missing basic auth' });
    }
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    const user = idx >= 0 ? decoded.slice(0, idx) : decoded;
    const pass = idx >= 0 ? decoded.slice(idx + 1) : '';
    if (user !== webhookUser || pass !== webhookPass) {
      res.set('WWW-Authenticate', 'Basic realm="EchoService Webhook"');
      return res.status(401).json({ ok: false, error: 'Invalid basic auth' });
    }
    return next();
  };
}

function normalizeUs10(value) {
  if (!value) return 0;
  const digits = String(value).replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('1')) return Number(digits.slice(1));
  if (digits.length === 10) return Number(digits);
  return Number(digits.slice(-10) || 0);
}

function toE164Us10(value) {
  const digits = String(value).replace(/\D/g, '');
  const normalized = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (normalized.length !== 10) throw new Error('Phone number must be 10 digits');
  return `+1${normalized}`;
}

function toMysqlDateTime3(value) {
  const d = value ? new Date(value) : new Date();
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}`;
}

function resolveEventTypeId(eventType) {
  return ({
    'message-received': 1,
    'message-sending': 2,
    'message-delivered': 4,
    'message-failed': 8
  })[eventType] || null;
}

async function insertMessage(input) {
  const [rows] = await echoDb().query(
    'CALL sms_usp_Message_INS(?, ?, ?, ?, ?, ?, ?)',
    [input.sMessageId, input.bInbound ? 1 : 0, input.iBusinessNumber, input.iCustomerNumber, input.text, input.dtCreated, input.eMessageEventTypeID]
  );
  const resultRow = rows?.[0]?.[0];
  return resultRow?.iMessageId ?? null;
}

async function setMessageEventByExternalMessageId(params) {
  const [rows] = await echoDb().query(
    'CALL sms_usp_MessageEvent_SET(?, ?, ?, ?, ?)',
    [params.sMessageId, params.eMessageEventTypeID, params.dtEvent, params.iErrorCode ?? null, params.description ?? null]
  );
  const resultRow = rows?.[0]?.[0];
  return Boolean(resultRow?.updated);
}

/**
 * EchoBeat: each conversation carries `spam` (1 when its sender is flagged for
 * this client number). Without the EchoBeat tables the list is as on main.
 */
async function listConversations(iBusinessNumber) {
  try {
    const [rows] = await echoDb().query(
      `SELECT c.*, COALESCE(s.bSpam, 0) AS spam
         FROM (${CONVERSATIONS_SQL}) c
         LEFT JOIN echobeat_tbl_SpamNumber s
           ON s.iBusinessNumber = ? AND s.iCustomerNumber = c.iCustomerNumber
        ORDER BY c.lastAt DESC`,
      [iBusinessNumber, iBusinessNumber]
    );
    return rows || [];
  } catch (error) {
    if (!spamCheck.isMissingTable(error)) throw error;
  }
  const [rows] = await echoDb().query(`${CONVERSATIONS_SQL} ORDER BY lastAt DESC`, [iBusinessNumber]);
  return rows || [];
}

const CONVERSATIONS_SQL = `SELECT
        m.iCustomerNumber,
        MAX(m.dtCreated) AS lastAt,
        SUBSTRING_INDEX(GROUP_CONCAT(COALESCE(m.text, '') ORDER BY m.dtCreated DESC SEPARATOR '\n'), '\n', 1) AS lastText,
        CAST(SUBSTRING_INDEX(GROUP_CONCAT(COALESCE(m.eMessageEventTypeID, 0) ORDER BY m.dtCreated DESC SEPARATOR ','), ',', 1) AS UNSIGNED) AS lastEventType,
        SUM(CASE WHEN m.bInbound = 1 AND m.bIsRead = 0 THEN 1 ELSE 0 END) AS unreadCount
      FROM sms_tbl_Message m
      WHERE m.iBusinessNumber = ?
      GROUP BY m.iCustomerNumber`;

async function getConversationMessages(iBusinessNumber, iCustomerNumber) {
  // The carrier's reason for a failed send lives on the message-failed event
  // row; join it in so the UI can show why a message did not go out. The unique
  // (iMessageId, eMessageEventTypeID) index means this matches at most one row.
  const [rows] = await echoDb().query(
    `SELECT
        m.iMessageId,
        m.sMessageId,
        m.bInbound,
        m.iBusinessNumber,
        m.iCustomerNumber,
        m.text,
        m.dtCreated,
        m.eMessageEventTypeID,
        m.bIsRead,
        f.iErrorCode,
        f.description AS errorDescription
      FROM sms_tbl_Message m
      LEFT JOIN sms_tbl_MessageEvent f
        ON f.iMessageId = m.iMessageId
       AND f.eMessageEventTypeID = 8
      WHERE m.iBusinessNumber = ? AND m.iCustomerNumber = ?
      ORDER BY m.dtCreated ASC, m.iMessageId ASC`,
    [iBusinessNumber, iCustomerNumber]
  );
  return rows || [];
}

async function markConversationRead(iBusinessNumber, iCustomerNumber) {
  await echoDb().query(
    `UPDATE sms_tbl_Message
      SET bIsRead = 1
      WHERE iBusinessNumber = ?
        AND iCustomerNumber = ?
        AND bInbound = 1
        AND bIsRead = 0`,
    [iBusinessNumber, iCustomerNumber]
  );
}

async function markLatestConversationUnread(iBusinessNumber, iCustomerNumber) {
  await echoDb().query('CALL sms_usp_MessageReadLatest_SET(?, ?, 0)', [iBusinessNumber, iCustomerNumber]);
}

async function deleteMessage(iMessageId) {
  await echoDb().query('CALL sms_usp_Message_DEL(?)', [iMessageId]);
}

async function deleteCustomer(iBusinessNumber, iCustomerNumber) {
  await echoDb().query('CALL sms_usp_Customer_DEL(?, ?)', [iBusinessNumber, iCustomerNumber]);
}

async function insertMedia({ uidMediaId, iMessageId, providerId, iContentLength }) {
  const [rows] = await echoDb().query(
    'CALL sms_usp_Media_INS(?, ?, ?, ?)',
    [uidMediaId, iMessageId, providerId, iContentLength]
  );
  const resultRow = rows?.[0]?.[0];
  console.log(`[media] Inserted media ${uidMediaId} for message ${iMessageId}`);
  return resultRow;
}

async function getMediaForMessage(iMessageId) {
  const [rows] = await echoDb().query('CALL sms_usp_MediaByMessage_GET(?)', [iMessageId]);
  return rows?.[0] || [];
}

async function insertDraftMedia({ uidDraftMediaId, iBusinessNumber, iCustomerNumber, displayName, contentType, iContentLength, storagePath, thumbnailPath }) {
  await echoDb().query(
    'CALL sms_usp_DraftMedia_INS(?, ?, ?, ?, ?, ?, ?, ?)',
    [uidDraftMediaId, iBusinessNumber, iCustomerNumber, displayName, contentType, iContentLength, storagePath, thumbnailPath ?? null]
  );
}

async function getDraftMedia(uidDraftMediaId) {
  const [rows] = await echoDb().query('CALL sms_usp_DraftMedia_GET(?)', [uidDraftMediaId]);
  return rows?.[0]?.[0] ?? null;
}

async function getDraftMediaByCustomer(iBusinessNumber, iCustomerNumber) {
  const [rows] = await echoDb().query('CALL sms_usp_DraftMediaByCustomer_GET(?, ?)', [iBusinessNumber, iCustomerNumber]);
  return rows?.[0] || [];
}

async function deleteDraftMedia(uidDraftMediaId) {
  // Returns the pre-delete row (first result set) so callers can unlink files.
  const [rows] = await echoDb().query('CALL sms_usp_DraftMedia_DEL(?)', [uidDraftMediaId]);
  return rows?.[0]?.[0] ?? null;
}

function unlinkIfExists(absolutePath) {
  try {
    if (absolutePath && fs.existsSync(absolutePath)) fs.unlinkSync(absolutePath);
  } catch (err) {
    console.warn(`[drafts] Failed to unlink ${absolutePath}: ${err.message}`);
  }
}

function rmdirIfEmpty(absoluteDir) {
  try {
    if (absoluteDir && fs.existsSync(absoluteDir) && fs.readdirSync(absoluteDir).length === 0) {
      fs.rmdirSync(absoluteDir);
    }
  } catch (err) {
    console.warn(`[drafts] Failed to rmdir ${absoluteDir}: ${err.message}`);
  }
}

// ── Carrier / business-phone DB functions ────────────────────────────────────

/** sms_lkp_Carrier.eCarrierId for Tychron. */
const CARRIER_TYCHRON = 8;

// ── EchoBeat: the Bandwidth numbers ──────────────────────────────────────────
//
// A short, fixed list (ECHOBEAT_BANDWIDTH_NUMBERS) of client numbers that live
// on Bandwidth. With no carrier application row of their own they send
// through the existing Bandwidth flow with the BANDWIDTH_* account from the
// environment; every other number keeps the Tychron fallback below.

const ECHOBEAT_BANDWIDTH_APPLICATION = 'EchoBeat Bandwidth';
const BANDWIDTH_ACCOUNT = {
  accountId: 'BANDWIDTH_ACCOUNT_ID',
  apiToken: 'BANDWIDTH_API_TOKEN',
  apiSecret: 'BANDWIDTH_API_SECRET',
  applicationId: 'BANDWIDTH_APPLICATION_ID',
};

/** The Bandwidth numbers as 10-digit numbers. */
function bandwidthNumbers() {
  const listed = String(settings().ECHOBEAT_BANDWIDTH_NUMBERS || '').split(/[\s,;]+/).filter(Boolean);
  return new Set(listed.map(normalizeUs10).filter((number) => String(number).length === 10));
}

function bandwidthAccount() {
  const environment = settings();
  const out = {};
  for (const [key, envKey] of Object.entries(BANDWIDTH_ACCOUNT)) {
    const value = String(environment[envKey] ?? '').trim();
    if (value) out[key] = value;
  }
  return out;
}

async function getBusinessPhoneSettings(iBusinessNumber) {
  const [rows] = await echoDb().query('CALL sms_usp_BusinessPhone_GET(?)', [iBusinessNumber]);
  const row = rows?.[0]?.[0];
  if (!row) {
    if (!envSource()) return null;
    if (bandwidthNumbers().has(normalizeUs10(iBusinessNumber))) {
      // No eCarrierId: anything that is not Tychron takes the Bandwidth flow.
      return { iBusinessNumber, eCarrierId: null, carrier: 'Bandwidth', carrierApplicationName: ECHOBEAT_BANDWIDTH_APPLICATION, jsonSettings: bandwidthAccount() };
    }
    // EchoBeat: every other number sends through the one Tychron account, so
    // a number needs no carrier application row of its own.
    await loadTychronAdmin();
    const setup = tychronSetup();
    if (!setup.apiToken.value) return null;
    const jsonSettings = { apiToken: setup.apiToken.value };
    // Endpoint overrides from /admin only; .env ones are platform settings
    // that tychronEndpoints already reads.
    for (const key of ['smsUrl', 'mmsUrl']) if (setup[key].source === 'admin') jsonSettings[key] = setup[key].value;
    return { iBusinessNumber, eCarrierId: CARRIER_TYCHRON, carrier: 'Tychron', carrierApplicationName: ECHOBEAT_APPLICATION, jsonSettings };
  }
  return {
    ...row,
    jsonSettings: typeof row.jsonSettings === 'string' ? JSON.parse(row.jsonSettings) : row.jsonSettings
  };
}

async function getBusinessPhone(iBusinessNumber) {
  const [rows] = await echoDb().query('CALL sms_usp_BusinessPhone_GET(?)', [iBusinessNumber ?? null]);
  return rows?.[0] || [];
}

async function setBusinessPhone(iBusinessNumber, displayName, iCarrierApplicationId) {
  await echoDb().query('CALL sms_usp_BusinessPhone_SET(?, ?, ?)', [iBusinessNumber, displayName ?? null, iCarrierApplicationId]);
}

async function getCarrierApplications(iCarrierApplicationId) {
  const [rows] = await echoDb().query('CALL sms_usp_CarrierApplication_GET(?)', [iCarrierApplicationId ?? null]);
  return rows?.[0] || [];
}

async function setCarrierApplication(iCarrierApplicationId, name, eCarrierId, jsonSettings) {
  const settingsJson = typeof jsonSettings === 'string' ? jsonSettings : JSON.stringify(jsonSettings);
  const [rows] = await echoDb().query(
    'CALL sms_usp_CarrierApplication_SET(?, ?, ?, ?)',
    [iCarrierApplicationId ?? null, name, eCarrierId, settingsJson]
  );
  return rows?.[0]?.[0]?.iCarrierApplicationId ?? null;
}

// ── EchoBeat: Tychron setup, editable from /admin ────────────────────────────
//
// The values live in one carrier application row named "EchoBeat", in the same
// table Echo's own Carrier Applications page writes, so nothing new is stored
// anywhere. A value set there wins; a blank one falls back to the container
// environment, which is what the stack starts with.

const ECHOBEAT_APPLICATION = 'EchoBeat';
const TYCHRON_SETUP = {
  apiToken: 'TYCHRON_API_TOKEN',
  webhookUser: 'TYCHRON_WEBHOOK_BASIC_USER',
  webhookPass: 'TYCHRON_WEBHOOK_BASIC_PASS',
  smsUrl: 'TYCHRON_SMS_URL',
  mmsUrl: 'TYCHRON_MMS_URL',
};
let tychronAdmin = { id: null, values: {}, loadedAt: null, error: null };

/**
 * Read the row. A failure keeps the last values read: webhook authentication
 * must not change its answer because the database blinked.
 */
async function loadTychronAdmin() {
  try {
    const row = (await getCarrierApplications(null)).find((item) => item.name === ECHOBEAT_APPLICATION);
    const values = row ? (typeof row.jsonSettings === 'string' ? JSON.parse(row.jsonSettings) : row.jsonSettings) : {};
    tychronAdmin = { id: row?.iCarrierApplicationId ?? null, values: values || {}, loadedAt: new Date().toISOString(), error: null };
  } catch (error) {
    tychronAdmin.error = error.message;
  }
  return tychronAdmin;
}

/** Each setting as it is in force, and where that value came from. */
function tychronSetup() {
  const environment = settings();
  const out = {};
  for (const [key, envKey] of Object.entries(TYCHRON_SETUP)) {
    const fromAdmin = String(tychronAdmin.values[key] ?? '').trim();
    const fromEnv = String(environment[envKey] ?? '').trim();
    out[key] = fromAdmin
      ? { value: fromAdmin, source: 'admin' }
      : { value: fromEnv, source: fromEnv ? 'env' : 'unset' };
  }
  return out;
}

async function getCarriers() {
  const [rows] = await echoDb().query('SELECT eCarrierId, carrier, description FROM sms_lkp_Carrier ORDER BY eCarrierId');
  return rows || [];
}

// ── Tychron multipart SMS parts ──────────────────────────────────────────────
//
// Tychron's send response returns the multipart id, but each segment's
// delivery report references that segment's own part id. We store one
// sMessageId per message, so without this mapping every report for a message
// longer than a single segment — most of them — would find nothing to update.
//
// Both tolerate the procedures being absent so this service can ship before
// EchoDatabase 010_tychron.sql is applied; the cost is only that multipart
// reports keep being missed until it is.

async function insertTychronMessagePart(iMessageId, sMultipartId, sPartId) {
  try {
    await echoDb().query('CALL sms_usp_TychronMessagePart_INS(?, ?, ?)', [iMessageId, sMultipartId, sPartId]);
  } catch (error) {
    console.warn(`[tychron] Could not record part ${sPartId} (is EchoDatabase 010_tychron.sql applied?): ${error.message}`);
  }
}

async function resolveTychronPartMessageId(sPartId) {
  try {
    const [rows] = await echoDb().query('CALL sms_usp_TychronMessagePart_GET(?)', [sPartId]);
    return rows?.[0]?.[0]?.sMessageId ?? null;
  } catch (error) {
    console.warn(`[tychron] Part lookup failed for ${sPartId} (is EchoDatabase 010_tychron.sql applied?): ${error.message}`);
    return null;
  }
}

// ── Bandwidth message send ───────────────────────────────────────────────────

function mask(val) {
  if (!val) return '(empty)';
  if (val.length <= 6) return '***';
  return val.slice(0, 4) + '***' + val.slice(-2);
}

async function sendBandwidthMessage({ from, to, text, media, settings: bwSettings }) {
  const base =
    settings().BANDWIDTH_MESSAGING_API_BASE_URL || 'https://messaging.bandwidth.com/api/v2';
  const accountId     = bwSettings?.accountId     ?? settings().BANDWIDTH_ACCOUNT_ID;
  const apiToken      = bwSettings?.apiToken      ?? settings().BANDWIDTH_API_TOKEN;
  const apiSecret     = bwSettings?.apiSecret     ?? settings().BANDWIDTH_API_SECRET;
  const applicationId = bwSettings?.applicationId ?? settings().BANDWIDTH_APPLICATION_ID;

  const source = bwSettings ? 'DB' : 'env';
  console.log(`[send] Bandwidth credentials source: ${source}`);
  console.log(`[send]   accountId:     ${mask(accountId)}`);
  console.log(`[send]   apiToken:      ${mask(apiToken)}`);
  console.log(`[send]   apiSecret:     ${mask(apiSecret)}`);
  console.log(`[send]   applicationId: ${mask(applicationId)}`);
  console.log(`[send]   from: ${from}  →  to: ${to}`);

  if (!accountId || !apiToken || !apiSecret || !applicationId) {
    const missing = [
      !accountId && 'accountId', !apiToken && 'apiToken',
      !apiSecret && 'apiSecret', !applicationId && 'applicationId'
    ].filter(Boolean).join(', ');
    console.error(`[send] MISSING CREDENTIALS (${missing}). Ensure this business phone is assigned to a CarrierApplication in Settings.`);
  }

  const url  = `${base}/users/${accountId}/messages`;
  const auth = Buffer.from(`${apiToken || ''}:${apiSecret || ''}`).toString('base64');
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      applicationId,
      from,
      to: [to],
      text,
      ...(media?.length ? { media } : {})
    })
  });

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error(`[send] Bandwidth ${response.status}: ${JSON.stringify(data)}`);
    const err = new Error('Provider send failed');
    err.response = { data, status: response.status };
    throw err;
  }
  console.log(`[send] Bandwidth accepted: messageId=${data?.id}`);
  return data;
}

// ── Tychron message send ─────────────────────────────────────────────────────

/**
 * A fixed namespace so an inbound Tychron media id is a pure function of the
 * message and the part index. Tychron treats any non-2xx as a temporary
 * failure and redelivers, so the same MMS arrives more than once as a matter
 * of course; a v4 id would write a second copy of every attachment, where a
 * v5 id collides on the primary key and is skipped.
 */
const TYCHRON_MEDIA_NAMESPACE = '4b8f2c1e-6d3a-5f47-9c2b-1e7a8d4f0b93';

/**
 * Tychron has no media store to upload to and hand back a URL, so there is
 * nothing to put in sms_tbl_Media.providerId. This keeps the column
 * meaningful — and, because sms_usp_Media_INS derives displayName from the
 * tail of the provider id, it also produces the right filename without
 * touching a procedure the Bandwidth path shares.
 */
function tychronProviderId(sMessageId, index, displayName) {
  return `tychron:${sMessageId}/${index}/${displayName}`;
}

/**
 * The Tychron send path.
 *
 * Kept separate from the Bandwidth flow in the route below rather than shared
 * with it: Bandwidth uploads each attachment and sends URLs, Tychron sends
 * the bytes inline, and the only step the two have in common is reading the
 * draft file off disk.
 */
async function sendViaTychron({ res, business, customer, text, draftMediaIds, settings: tychronSettings }) {
  // Read the drafts as buffers. No provider upload step — the bytes go in
  // the send request itself.
  const attachments = [];

  for (const draftId of draftMediaIds) {
    const draft = await getDraftMedia(String(draftId));
    if (!draft) {
      console.warn(`[send:tychron] Draft media ${draftId} not found — skipping`);
      continue;
    }
    if (Number(draft.iBusinessNumber) !== business || Number(draft.iCustomerNumber) !== customer) {
      console.warn(`[send:tychron] Draft media ${draftId} does not belong to ${business}/${customer} — skipping`);
      continue;
    }
    const draftFilePath = path.join(MEDIA_ROOT, draft.storagePath);
    if (!fs.existsSync(draftFilePath)) {
      console.warn(`[send:tychron] Draft file missing on disk: ${draftFilePath} — skipping`);
      continue;
    }
    // Phone photos are routinely larger than Tychron carries; shrink them the
    // way a handset would. What is stored below is what was sent.
    const fitted = await fitImageForMms({
      buffer: fs.readFileSync(draftFilePath),
      contentType: draft.contentType,
      displayName: draft.displayName,
    });
    if (fitted.note) console.log(`[send:tychron] ${draft.displayName}: ${fitted.note}`);
    attachments.push({
      uidMediaId: draft.uidDraftMediaId,
      buffer: fitted.buffer,
      contentType: fitted.contentType,
      displayName: fitted.displayName,
      iContentLength: fitted.resized ? fitted.buffer.length : Number(draft.iContentLength) || 0,
      resized: fitted.resized,
      draftFilePath
    });
  }

  const sent = await sendTychronMessage({
    from: toE164Us10(business),
    to: toE164Us10(customer),
    text: text || '',
    attachments,
    settings: tychronSettings
  });

  const sMessageId = sent?.id;
  if (!sMessageId) return res.json({ ok: true, provider: sent.raw });

  const iMessageId = await insertMessage({
    sMessageId,
    bInbound: false,
    iBusinessNumber: business,
    iCustomerNumber: customer,
    text: text || '',
    dtCreated: toMysqlDateTime3(),
    eMessageEventTypeID: 2
  });

  for (const sPartId of sent.parts || []) {
    await insertTychronMessagePart(iMessageId, sMessageId, sPartId);
  }

  if (iMessageId) {
    for (let index = 0; index < attachments.length; index++) {
      const attachment = attachments[index];
      try {
        // Move the draft file into the permanent per-message layout.
        const { dir, filePath, thumbPath } = buildStoragePaths(business, customer, iMessageId, attachment.uidMediaId, attachment.displayName);
        fs.mkdirSync(dir, { recursive: true });
        if (attachment.resized) {
          fs.writeFileSync(filePath, attachment.buffer);
          unlinkIfExists(attachment.draftFilePath);
        } else {
          fs.renameSync(attachment.draftFilePath, filePath);
        }

        let thumbnailPath = null;
        const thumbGenerated = await generateThumbnail(filePath, thumbPath, attachment.contentType);
        if (thumbGenerated) thumbnailPath = relativeStoragePath(thumbPath);

        await insertMedia({
          uidMediaId: attachment.uidMediaId,
          iMessageId,
          providerId: tychronProviderId(sMessageId, index, attachment.displayName),
          iContentLength: attachment.iContentLength || attachment.buffer.length
        });
        await echoDb().query('CALL sms_usp_Media_SET(?, ?, ?, ?, ?)', [
          attachment.uidMediaId, true, relativeStoragePath(filePath), attachment.contentType, thumbnailPath
        ]);

        await deleteDraftMedia(attachment.uidMediaId);
        rmdirIfEmpty(path.dirname(attachment.draftFilePath));
      } catch (mediaErr) {
        console.error(`[send:tychron] Failed to finalize media record ${attachment.uidMediaId}:`, mediaErr.message);
      }
    }
  }

  return res.json({ ok: true, provider: sent.raw });
}

app.use(helmet());
// 1 MB was enough while every inbound attachment was a Bandwidth URL to
// fetch later. Tychron delivers MMS media inline as base64 in the webhook
// body, so the limit now has to cover the message itself.
// EchoBeat: Tychron's and Bandwidth's webhooks are journalled to disk from the
// raw body before anything else can refuse or lose them — see inboundJournal.js.
app.use(
  ['/v1/tychron', LEGACY_TYCHRON_PATH, '/v1/bandwidth', LEGACY_BANDWIDTH_INBOUND_PATH, LEGACY_BANDWIDTH_STATUS_PATH],
  journal.capture((req) => callerAddress(req))
);
// VibeSite submissions are signed over their raw bytes, and have a small limit of their own.
app.post(vibesiteForms.PATH, vibesiteForms.readBody);
app.use(express.json({ limit: '10mb' }));
// Access lines go to the log viewer as a level of their own, and to stdout
// exactly as before.
app.use(morgan('combined', { stream: logbook.morganStream }));

// Settings-free, so it answers while the store is down: "the process is up"
// stays distinguishable from "the process cannot read its settings".
app.get(['/ping', '/healthz'], (_req, res) => {
  res.json({ message: 'pong', service: 'EchoService', ...buildInfo });
});

// Reading and reloading the network policy, mounted above the gate that policy
// drives: when it has failed to load, this is the only way back, and it does
// its own access check for exactly that reason.
mountPolicy(app);

/**
 * Routes that answer from outside the trusted network, and why each one must.
 *
 *   - `/v1/` — Tychron and Bandwidth call from their own networks. Behind
 *     the gate the inbound message path would close permanently. They keep
 *     basic auth, and webhookWatch records every call including the refused
 *     ones, so a carrier going quiet stays visible.
 *   - `/v1/duda/form-submissions/<secret>` — Duda's form-submission webhook
 *     (dudaForms.js). The secret in the path is its authentication.
 *   - `/v1/vibesite/form-submissions/` — the VibeSite lead service
 *     (vibesiteForms.js). Each request is signed.
 *   - `/ping` — the container HEALTHCHECK, and the one thing that should still
 *     answer when nothing else can. It reveals nothing.
 *   - `/api/policy` — the way out of a failed load, gated in the same way.
 *
 * Everything else — the whole `/api` surface and the log viewer — is now
 * refused unless the caller is inside trustedCIDR. Before this, all of it was
 * readable by anyone who knew the hostname.
 */
const OPEN_TO_ANY_NETWORK = [
  /^\/v1\/(bandwidth|tychron)\//,
  /^\/v1\/duda\/form-submissions\/[^/]+\/?$/,
  /^\/v1\/vibesite\/form-submissions\/?$/,
  /^\/Messaging\/WebhookHandlers\/(MobileMessages|BandwidthMessages|BandwidthDeliveryReceipts)\/?$/i,
  /^\/ping$/,
  /^\/api\/policy/
];

app.use((req, res, next) => {
  if (OPEN_TO_ANY_NETWORK.some((pattern) => pattern.test(req.path))) return next();
  return requireTrustedNetwork(req, res, next);
});

// Above the settings gate on purpose: the log viewer is most wanted when the
// settings store is the thing that is broken, so it must not depend on it.
mountLogs(app, { echoDb, policyState, callerAddress });

/**
 * Keep the settings fresh before anything reads them.
 *
 * The store caches for 30 seconds, so this is a comparison on the hot path
 * and a NocoDB read at most twice a minute — and a change made in NocoDB
 * reaches this service within that window, with no restart. A failure is not
 * swallowed: it travels to the error handler, which answers 503 naming which
 * of unreachable / missing / ambiguous it was.
 */
app.use((_req, _res, next) => {
  ensureFreshSettings().then(() => next(), next);
});

app.use(cors({
  origin: (origin, cb) => {
    if (isAllowedOrigin(origin)) return cb(null, true);
    return cb(new Error('CORS blocked'));
  }
}));

app.get('/health', async (_req, res) => {
  try {
    await echoDb().query('SELECT 1');
    res.json({ ok: true, service: 'EchoService', ...buildInfo, db: true, timestamp: new Date().toISOString() });
  } catch (error) {
    res.status(500).json({ ok: false, service: 'EchoService', ...buildInfo, db: false, error: error.message });
  }
});

app.get('/api/conversations', async (req, res, next) => {
  try {
    const business = normalizeUs10(req.query.businessNumber);
    if (!business) return res.status(400).json({ error: 'businessNumber required' });
    const items = await listConversations(business);
    res.json({ items });
  } catch (error) {
    next(error);
  }
});

app.get('/api/conversations/:customer/messages', async (req, res, next) => {
  try {
    const business = normalizeUs10(req.query.businessNumber);
    if (!business) return res.status(400).json({ error: 'businessNumber required' });
    const customer = normalizeUs10(req.params.customer);
    const messages = await getConversationMessages(business, customer);

    // Attach media to each message
    const items = await Promise.all(messages.map(async (msg) => {
      const media = await getMediaForMessage(msg.iMessageId);
      return { ...msg, media };
    }));

    res.json({ items });
  } catch (error) {
    next(error);
  }
});

app.post('/api/conversations/:customer/read', async (req, res, next) => {
  try {
    const business = normalizeUs10(req.body?.businessNumber ?? req.query.businessNumber);
    if (!business) return res.status(400).json({ error: 'businessNumber required' });
    const customer = normalizeUs10(req.params.customer);
    await markConversationRead(business, customer);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/conversations/:customer/mark-unread', async (req, res, next) => {
  try {
    const business = normalizeUs10(req.body?.businessNumber ?? req.query.businessNumber);
    if (!business) return res.status(400).json({ error: 'businessNumber required' });
    const customer = normalizeUs10(req.params.customer);
    await markLatestConversationUnread(business, customer);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/messages/:messageId', async (req, res, next) => {
  try {
    const messageId = Number(req.params.messageId);
    if (!messageId) return res.status(400).json({ error: 'messageId required' });
    await deleteMessage(messageId);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/conversations/:customer', async (req, res, next) => {
  try {
    const business = normalizeUs10(req.body?.businessNumber ?? req.query.businessNumber);
    if (!business) return res.status(400).json({ error: 'businessNumber required' });
    const customer = normalizeUs10(req.params.customer);
    await deleteCustomer(business, customer);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ── Draft media (pre-upload of attachments before send) ─────────────────────

app.post('/api/drafts/:customer/media', upload.single('file'), async (req, res) => {
  let tempPath = null;
  let dir = null;
  let filePath = null;
  try {
    const business = normalizeUs10(req.body?.businessNumber ?? req.query.businessNumber);
    if (!business) return res.status(400).json({ error: 'businessNumber required' });
    const customer = normalizeUs10(req.params.customer);
    if (!customer) return res.status(400).json({ error: 'customer required' });
    if (!req.file) return res.status(400).json({ error: 'file required' });

    tempPath = req.file.path;
    const uidDraftMediaId = uuidv4();
    const originalName = req.file.originalname || 'attachment';
    const origExt = path.extname(originalName).toLowerCase();
    const base = path.basename(originalName, path.extname(originalName));

    const buffer = fs.readFileSync(tempPath);
    let contentType = await detectMimeType(buffer);
    // Text-like formats (txt, csv, json, ics, vcf…) have no reliable magic
    // bytes — fall back to the extension the user uploaded.
    if (contentType === 'application/octet-stream') {
      const byExt = mimeFromExtension(origExt);
      if (byExt) contentType = byExt;
    }
    // Canonicalize the stored extension to match the detected MIME so
    // Bandwidth's ext/content-type consistency check doesn't 415 us.
    const canonicalExt = extensionForMime(contentType) || origExt || '.bin';
    const displayName = `${base}-${uidDraftMediaId.slice(-4)}${canonicalExt}`;
    if (canonicalExt !== origExt) {
      console.log(`[drafts] Canonicalized extension ${origExt || '(none)'} -> ${canonicalExt} for detected type ${contentType}`);
    }

    const paths = buildDraftStoragePaths(business, customer, uidDraftMediaId, displayName);
    dir = paths.dir;
    filePath = paths.filePath;

    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, buffer);
    console.log(`[drafts] Saved draft file: ${filePath} (${buffer.length} bytes, ${contentType})`);

    // Thumbnails aren't used for drafts — the composer renders the local file.
    const thumbnailPath = null;

    await insertDraftMedia({
      uidDraftMediaId,
      iBusinessNumber: business,
      iCustomerNumber: customer,
      displayName,
      contentType,
      iContentLength: buffer.length,
      storagePath: relativeStoragePath(filePath),
      thumbnailPath
    });

    fs.unlinkSync(tempPath);
    tempPath = null;

    return res.json({
      draftMediaId: uidDraftMediaId,
      displayName,
      contentType,
      contentLength: buffer.length,
      storagePath: relativeStoragePath(filePath),
      thumbnailPath
    });
  } catch (error) {
    console.error('[drafts] Upload failed:', error.message);
    if (tempPath) unlinkIfExists(tempPath);
    if (filePath) unlinkIfExists(filePath);
    if (dir) rmdirIfEmpty(dir);
    return res.status(500).json({ error: 'Draft upload failed', details: error.message });
  }
});

app.get('/api/drafts/:customer/media', async (req, res, next) => {
  try {
    const business = normalizeUs10(req.body?.businessNumber ?? req.query.businessNumber);
    if (!business) return res.status(400).json({ error: 'businessNumber required' });
    const customer = normalizeUs10(req.params.customer);
    if (!customer) return res.status(400).json({ error: 'customer required' });
    const rows = await getDraftMediaByCustomer(business, customer);
    const items = rows.map(r => ({
      draftMediaId: r.uidDraftMediaId,
      displayName: r.displayName,
      contentType: r.contentType,
      contentLength: r.iContentLength,
      storagePath: r.storagePath,
      thumbnailPath: r.thumbnailPath
    }));
    res.json({ items });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/drafts/:customer/media/:draftMediaId', async (req, res, next) => {
  try {
    const business = normalizeUs10(req.body?.businessNumber ?? req.query.businessNumber);
    if (!business) return res.status(400).json({ error: 'businessNumber required' });
    const customer = normalizeUs10(req.params.customer);
    const uidDraftMediaId = String(req.params.draftMediaId || '');

    const row = await getDraftMedia(uidDraftMediaId);
    if (!row) return res.json({ ok: true, deleted: false });
    if (Number(row.iBusinessNumber) !== business || Number(row.iCustomerNumber) !== customer) {
      return res.status(403).json({ error: 'Not yours' });
    }

    await deleteDraftMedia(uidDraftMediaId);

    const filePath = path.join(MEDIA_ROOT, row.storagePath);
    const thumbPath = row.thumbnailPath ? path.join(MEDIA_ROOT, row.thumbnailPath) : null;
    unlinkIfExists(filePath);
    if (thumbPath) unlinkIfExists(thumbPath);
    rmdirIfEmpty(path.dirname(filePath));

    return res.json({ ok: true, deleted: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/conversations/:customer/send', async (req, res) => {
  try {
    const business = normalizeUs10(req.body?.businessNumber ?? req.query.businessNumber);
    if (!business) return res.status(400).json({ error: 'businessNumber required' });
    const customer = normalizeUs10(req.params.customer);
    const text = String(req.body?.text ?? '').trim();
    const draftMediaIds = Array.isArray(req.body?.draftMediaIds) ? req.body.draftMediaIds : [];

    if (!customer || (!text && draftMediaIds.length === 0)) {
      return res.status(400).json({ error: 'customer and text or draftMediaIds required' });
    }

    // ── Resolve carrier settings for this business phone ──────────────────
    const phoneRecord = await getBusinessPhoneSettings(business);
    const carrierSettings = phoneRecord?.jsonSettings ?? null;
    if (carrierSettings) {
      console.log(`[send] Resolved DB carrier settings for ${business}: app="${phoneRecord.carrierApplicationName}" carrier="${phoneRecord.carrier}"`);
    } else {
      console.warn(`[send] No DB carrier settings for ${business} — business phone not yet assigned to a CarrierApplication. Falling back to env vars.`);
    }

    // ── Tychron takes a different path from here ──────────────────────────
    // Everything below this block is the Bandwidth flow, unchanged. A
    // provider that needs its attachments uploaded first and one that needs
    // them inline do not share a useful middle.
    if (Number(phoneRecord?.eCarrierId) === CARRIER_TYCHRON) {
      return await sendViaTychron({
        res, business, customer, text, draftMediaIds, settings: { ...carrierSettings, applicationName: phoneRecord.carrierApplicationName }
      });
    }

    // ── Load draft media and upload each to Bandwidth ─────────────────────
    const bandwidthMediaUrls = [];
    const mediaRecords = []; // to insert after message is created
    const drafts = [];

    for (const draftId of draftMediaIds) {
      const draft = await getDraftMedia(String(draftId));
      if (!draft) {
        console.warn(`[send] Draft media ${draftId} not found — skipping`);
        continue;
      }
      if (Number(draft.iBusinessNumber) !== business || Number(draft.iCustomerNumber) !== customer) {
        console.warn(`[send] Draft media ${draftId} does not belong to ${business}/${customer} — skipping`);
        continue;
      }

      const draftFilePath = path.join(MEDIA_ROOT, draft.storagePath);
      if (!fs.existsSync(draftFilePath)) {
        console.warn(`[send] Draft file missing on disk: ${draftFilePath} — skipping`);
        continue;
      }
      drafts.push({ draft, draftFilePath, buffer: fs.readFileSync(draftFilePath) });
    }

    // Shrink images so the whole message fits what carriers accept (about
    // 1 MB; over it Bandwidth reports 4411). The stored copy is the one sent.
    const fitted = await fitForBandwidth(drafts.map(({ draft, buffer }) => ({
      buffer, contentType: draft.contentType, displayName: draft.displayName,
    })));

    for (let index = 0; index < drafts.length; index++) {
      const { draft, draftFilePath } = drafts[index];
      const fit = fitted[index];
      if (fit.note) console.log(`[send:bandwidth] ${draft.displayName}: ${fit.note}`);

      const bandwidthMediaName = `echo-${draft.uidDraftMediaId}-${fit.displayName}`;
      const bandwidthUrl = await uploadMedia(bandwidthMediaName, fit.buffer, fit.contentType, carrierSettings);
      bandwidthMediaUrls.push(bandwidthUrl);

      mediaRecords.push({
        uidMediaId: draft.uidDraftMediaId, // reuse the UUID; draft rows are deleted after send
        providerId: bandwidthUrl,
        iContentLength: fit.resized ? fit.buffer.length : Number(draft.iContentLength) || fit.buffer.length,
        displayName: fit.displayName,
        contentType: fit.contentType,
        resized: fit.resized,
        buffer: fit.buffer,
        draftStoragePath: draft.storagePath,
        draftThumbnailPath: draft.thumbnailPath,
        draftFilePath
      });
    }

    // ── Send via Bandwidth ────────────────────────────────────────────────
    const data = await sendBandwidthMessage({
      from: toE164Us10(business),
      to: toE164Us10(customer),
      text: text || '',
      media: bandwidthMediaUrls.length > 0 ? bandwidthMediaUrls : undefined,
      settings: carrierSettings
    });

    // ── Insert message + media records in DB ──────────────────────────────
    const sMessageId = data?.id;
    let iMessageId = null;
    if (sMessageId) {
      iMessageId = await insertMessage({
        sMessageId,
        bInbound: false,
        iBusinessNumber: business,
        iCustomerNumber: customer,
        text: text || '',
        dtCreated: toMysqlDateTime3(),
        eMessageEventTypeID: 2
      });

      for (const rec of mediaRecords) {
        try {
          // Move the draft file into the permanent per-message layout.
          const { dir, filePath, thumbPath } = buildStoragePaths(business, customer, iMessageId, rec.uidMediaId, rec.displayName);
          fs.mkdirSync(dir, { recursive: true });
          if (rec.resized) {
            fs.writeFileSync(filePath, rec.buffer);
            unlinkIfExists(rec.draftFilePath);
          } else {
            fs.renameSync(rec.draftFilePath, filePath);
          }

          // Generate a thumbnail for images (not drafts — only once the
          // attachment is promoted to a sent message, for thread rendering).
          let thumbnailPath = null;
          const thumbGenerated = await generateThumbnail(filePath, thumbPath, rec.contentType);
          if (thumbGenerated) thumbnailPath = relativeStoragePath(thumbPath);

          await insertMedia({
            uidMediaId: rec.uidMediaId,
            iMessageId,
            providerId: rec.providerId,
            iContentLength: rec.iContentLength
          });
          await echoDb().query('CALL sms_usp_Media_SET(?, ?, ?, ?, ?)', [
            rec.uidMediaId, true, relativeStoragePath(filePath), rec.contentType, thumbnailPath
          ]);

          await deleteDraftMedia(rec.uidMediaId);
          rmdirIfEmpty(path.dirname(rec.draftFilePath));
        } catch (mediaErr) {
          console.error(`[send] Failed to finalize media record ${rec.uidMediaId}:`, mediaErr.message);
        }
      }
    }

    return res.json({ ok: true, provider: data });
  } catch (error) {
    const details = error?.response?.data ?? error?.message;
    return res.status(200).json({ ok: false, error: 'Provider send failed', details });
  }
});

// ── Carrier & business-phone management API ──────────────────────────────────

app.get('/api/carriers', async (_req, res, next) => {
  try {
    const items = await getCarriers();
    res.json({ items });
  } catch (error) {
    next(error);
  }
});

app.get('/api/carrier-applications', async (_req, res, next) => {
  try {
    const items = await getCarrierApplications(null);
    res.json({ items, tychronEndpoints: tychronEndpoints(), webhookUrls: carrierWebhookUrls() });
  } catch (error) {
    next(error);
  }
});

app.get('/api/carrier-applications/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'id required' });
    const items = await getCarrierApplications(id);
    const item = items[0] ?? null;
    if (!item) return res.status(404).json({ error: 'Not found' });
    res.json({ item });
  } catch (error) {
    next(error);
  }
});

app.post('/api/carrier-applications', async (req, res, next) => {
  try {
    const { name, eCarrierId, jsonSettings } = req.body || {};
    if (!name || !eCarrierId || !jsonSettings) {
      return res.status(400).json({ error: 'name, eCarrierId, jsonSettings required' });
    }
    const id = await setCarrierApplication(null, name, Number(eCarrierId), jsonSettings);
    res.json({ ok: true, iCarrierApplicationId: id });
  } catch (error) {
    next(error);
  }
});

app.put('/api/carrier-applications/:id', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'id required' });
    const { name, eCarrierId, jsonSettings } = req.body || {};
    if (!name || !eCarrierId || !jsonSettings) {
      return res.status(400).json({ error: 'name, eCarrierId, jsonSettings required' });
    }
    await setCarrierApplication(id, name, Number(eCarrierId), jsonSettings);
    res.json({ ok: true, iCarrierApplicationId: id });
  } catch (error) {
    next(error);
  }
});

app.get('/api/business-phones/:number', async (req, res, next) => {
  try {
    const number = normalizeUs10(req.params.number);
    if (!number) return res.status(400).json({ error: 'number required' });
    const items = await getBusinessPhone(number);
    res.json({ item: items[0] ?? null });
  } catch (error) {
    next(error);
  }
});

app.post('/api/business-phones', async (req, res, next) => {
  try {
    const { iBusinessNumber, displayName, iCarrierApplicationId } = req.body || {};
    const number = normalizeUs10(iBusinessNumber);
    if (!number) return res.status(400).json({ error: 'iBusinessNumber required' });
    if (!iCarrierApplicationId) return res.status(400).json({ error: 'iCarrierApplicationId required' });
    await setBusinessPhone(number, displayName ?? null, Number(iCarrierApplicationId));
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

async function processBandwidthEvents(events) {
  let stored = 0;
  let duplicates = 0;
  let invalid = 0;
  let lostEvents = 0;
  let errors = 0;
  // Faults that a redelivery could fix (the database, mostly), as opposed to
  // events no retry will make storable. The route answers 503 when any occur.
  let failed = 0;

  for (const raw of events) {
    try {
      const sMessageId = raw?.message?.id;
      const eventType = raw?.type;
      if (!sMessageId || !eventType) {
        invalid += 1;
        errors += 1;
        continue;
      }

      const eventTypeId = resolveEventTypeId(eventType);
      if (!eventTypeId) {
        invalid += 1;
        errors += 1;
        continue;
      }

      if (eventType === 'message-received') {
        const iMessageId = await insertMessage({
          sMessageId,
          bInbound: true,
          // The root `to` is the number this event was delivered to; message.to
          // lists every recipient, so in a group MMS it is not this number.
          iBusinessNumber: normalizeUs10(raw.to ?? raw.message?.to),
          iCustomerNumber: normalizeUs10(raw.message?.from),
          text: raw.message?.text ?? null,
          dtCreated: toMysqlDateTime3(raw.message?.time ?? raw.time),
          eMessageEventTypeID: eventTypeId
        });

        const inboundMedia = Array.isArray(raw.message?.media)
          ? raw.message.media
          : Array.isArray(raw.media)
            ? raw.media
            : Array.isArray(raw.message?.mediaUrls)
              ? raw.message.mediaUrls
              : Array.isArray(raw.mediaUrls)
                ? raw.mediaUrls
                : [];

        if (iMessageId) {
          console.log(`[webhook] inbound payload for ${sMessageId}: ${JSON.stringify({
            type: raw.type,
            hasMessageMedia: Array.isArray(raw.message?.media),
            hasRootMedia: Array.isArray(raw.media),
            hasMessageMediaUrls: Array.isArray(raw.message?.mediaUrls),
            hasRootMediaUrls: Array.isArray(raw.mediaUrls),
            inboundMediaCount: inboundMedia.length,
            sampleKeys: Object.keys(raw || {}),
            messageKeys: Object.keys(raw.message || {})
          })}`);
        }

        // Handle inbound media attachments
        if (iMessageId && inboundMedia.length > 0) {
          console.log(`[webhook] Inbound message ${sMessageId} has ${inboundMedia.length} media item(s)`);
          for (const mediaUrl of inboundMedia) {
            try {
              const uidMediaId = uuidv4();
              await insertMedia({
                uidMediaId,
                iMessageId,
                providerId: mediaUrl,
                iContentLength: 0
              });
            } catch (mediaErr) {
              console.error(`[webhook] Failed to insert media for ${sMessageId}:`, mediaErr.message);
            }
          }
          // Fire-and-forget: download & process media asynchronously
          obtainPendingMedia(echoDb(), iMessageId).catch(err =>
            console.error(`[webhook] Async media obtain failed for message ${iMessageId}:`, err.message)
          );
        }

        stored += 1;
        if (iMessageId) {
          spamCheck.kick();
          forwarder.kick();
        }
        continue;
      }

      const updated = await setMessageEventByExternalMessageId({
        sMessageId,
        eMessageEventTypeID: eventTypeId,
        dtEvent: toMysqlDateTime3(raw.time ?? raw.message?.time),
        iErrorCode: raw.errorCode ?? null,
        description: raw.description ?? null
      });

      // EchoBeat: the report may be for a forward, which is not a message.
      if (!updated && await forwarder.report(sMessageId, eventTypeId, raw.description ?? null)) {
        console.log(`[webhook:bandwidth] report for forward ${sMessageId}: ${eventType}`);
        continue;
      }
      if (!updated) lostEvents += 1;
    } catch (error) {
      console.error('webhook processing failed', error, raw);
      if (String(error?.message || '').toLowerCase().includes('duplicate')) duplicates += 1;
      else {
        errors += 1;
        failed += 1;
      }
    }
  }

  return { ok: true, stored, duplicates, invalid, lostEvents, errors, failed };
}

// ── Tychron webhook processing ──────────────────────────────────────────────
//
// Separate from processBandwidthEvents rather than folded into it. Tychron
// posts one object where Bandwidth posts an array, splits inbound messages
// and delivery reports across two payload families told apart by a
// discriminator field, and carries inbound media as bytes rather than as a
// URL to fetch later. Only the handful of values that have to reach the
// existing tables are normalized.

function isDuplicateKeyError(error) {
  return Boolean(
    error &&
      (error.code === 'ER_DUP_ENTRY' || String(error.message || '').toLowerCase().includes('duplicate'))
  );
}

/** Inbound SMS and SMS delivery reports, told apart by `type`. */
async function processTychronSmsWebhook(payload) {
  const type = payload?.type;

  if (type === 'sms') {
    if (!payload.id) return { ok: false, error: 'inbound sms has no id' };
    await insertMessage({
      sMessageId: payload.id,
      bInbound: true,
      iBusinessNumber: normalizeUs10(payload.to),
      iCustomerNumber: normalizeUs10(payload.from),
      text: payload.body ?? null,
      dtCreated: toMysqlDateTime3(payload.inserted_at ?? payload.processed_at),
      eMessageEventTypeID: 1
    });
    console.log(`[webhook:tychron:sms] stored inbound ${payload.id}`);
    spamCheck.kick();
    forwarder.kick();
    return { ok: true, stored: 1 };
  }

  if (type === 'sms_dlr') {
    const eMessageEventTypeID = mapSmsStatus(payload.delivery_status);
    if (!eMessageEventTypeID) {
      console.log(`[webhook:tychron:sms] ignoring in-flight status "${payload.delivery_status}"`);
      return { ok: true, ignored: 1 };
    }

    const referencedId = payload.sms?.id;
    if (!referencedId) return { ok: false, error: 'sms_dlr references no sms id' };

    const event = {
      eMessageEventTypeID,
      dtEvent: toMysqlDateTime3(payload.done_at ?? payload.updated_at ?? payload.inserted_at),
      iErrorCode: parseTychronErrorCode(payload.delivery_error_code),
      description: tychronStatusDescription(payload.delivery_status, payload.delivery_error_code)
    };

    // The report references a *segment*. For a single-segment message that is
    // the id we stored; for a longer one it is a part id, and the mapping
    // recorded at send time is what leads back to the message.
    let updated = await setMessageEventByExternalMessageId({ sMessageId: referencedId, ...event });
    if (!updated) {
      const parentMessageId = await resolveTychronPartMessageId(referencedId);
      if (parentMessageId) {
        updated = await setMessageEventByExternalMessageId({ sMessageId: parentMessageId, ...event });
      }
    }

    // EchoBeat: the report may be for a forward, which is not a message.
    if (!updated && await forwarder.report(referencedId, eMessageEventTypeID, event.description)) {
      console.log(`[webhook:tychron:sms] report for forward ${referencedId}: ${event.description}`);
      return { ok: true, updated: 1, lostEvents: 0 };
    }
    if (!updated) console.warn(`[webhook:tychron:sms] no message matches ${referencedId}`);
    return { ok: true, updated: updated ? 1 : 0, lostEvents: updated ? 0 : 1 };
  }

  // A call detail record: Tychron's summary of a phone call on the number,
  // posted to the same address as texts. EchoBeat does not handle calls; it
  // acknowledges the record, keeps it in the journal, and counts it as a call.
  if (type === 'cdr') return { ok: true, call: 1 };

  return { ok: false, error: `unknown sms payload type "${type}"` };
}

/** Inbound MMS and MMS delivery reports, told apart by `kind`. */
async function processTychronMmsWebhook(payload) {
  const kind = payload?.kind;

  if (kind === 'mms_forward_req') {
    if (!payload.id) return { ok: false, error: 'inbound mms has no id' };

    const iBusinessNumber = normalizeUs10(Array.isArray(payload.to) ? payload.to[0] : payload.to);
    const iCustomerNumber = normalizeUs10(payload.from);
    const { text, attachments } = extractMmsParts(payload.data);

    const iMessageId = await insertMessage({
      sMessageId: payload.id,
      bInbound: true,
      iBusinessNumber,
      iCustomerNumber,
      text: text || null,
      dtCreated: toMysqlDateTime3(payload.inserted_at ?? payload.timestamp),
      eMessageEventTypeID: 1
    });
    if (!iMessageId) return { ok: false, error: 'message insert returned no id' };

    // The bytes are already here, so there is nothing for obtainPendingMedia
    // to fetch: the row is written already obtained.
    let stored = 0;
    for (let index = 0; index < attachments.length; index++) {
      const attachment = attachments[index];
      const uidMediaId = uuidv5(`${payload.id}/${index}`, TYCHRON_MEDIA_NAMESPACE);
      try {
        const { dir, filePath, thumbPath } = buildStoragePaths(iBusinessNumber, iCustomerNumber, iMessageId, uidMediaId, attachment.displayName);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(filePath, attachment.buffer);

        let thumbnailPath = null;
        const thumbGenerated = await generateThumbnail(filePath, thumbPath, attachment.contentType);
        if (thumbGenerated) thumbnailPath = relativeStoragePath(thumbPath);

        await insertMedia({
          uidMediaId,
          iMessageId,
          providerId: tychronProviderId(payload.id, index, attachment.displayName),
          iContentLength: attachment.buffer.length
        });
        await echoDb().query('CALL sms_usp_Media_SET(?, ?, ?, ?, ?)', [
          uidMediaId, true, relativeStoragePath(filePath), attachment.contentType, thumbnailPath
        ]);
        stored += 1;
      } catch (mediaErr) {
        if (isDuplicateKeyError(mediaErr)) {
          console.log(`[webhook:tychron:mms] media ${uidMediaId} already stored — redelivery, skipping`);
          continue;
        }
        throw mediaErr; // real fault: let the route answer 5xx so Tychron retries
      }
    }

    console.log(`[webhook:tychron:mms] stored inbound ${payload.id} with ${stored}/${attachments.length} attachment(s)`);
    spamCheck.kick();
    forwarder.kick();
    return { ok: true, stored: 1, media: stored };
  }

  if (kind === 'mms_delivery_report_req') {
    const eMessageEventTypeID = mapMmsStatus(payload.status_code);
    if (!eMessageEventTypeID) {
      console.log(`[webhook:tychron:mms] ignoring in-flight status "${payload.status_code}"`);
      return { ok: true, ignored: 1 };
    }

    const referencedId = payload.mms?.id;
    if (!referencedId) return { ok: false, error: 'mms report references no mms id' };

    const updated = await setMessageEventByExternalMessageId({
      sMessageId: referencedId,
      eMessageEventTypeID,
      dtEvent: toMysqlDateTime3(payload.timestamp ?? payload.inserted_at),
      iErrorCode: null,
      description: tychronStatusDescription(payload.status_code, null)
    });

    if (!updated) console.warn(`[webhook:tychron:mms] no message matches ${referencedId}`);
    return { ok: true, updated: updated ? 1 : 0, lostEvents: updated ? 0 : 1 };
  }

  return { ok: false, error: `unknown mms payload kind "${kind}"` };
}

// ── Media obtain trigger endpoints ──────────────────────────────────────────

app.post('/api/media/obtain', async (_req, res, next) => {
  try {
    console.log('[api] Triggering obtain for ALL pending media');
    const result = await obtainPendingMedia(echoDb(), null);
    res.json({ ok: true, ...result });
  } catch (error) {
    next(error);
  }
});

app.post('/api/media/obtain/:messageId', async (req, res, next) => {
  try {
    const messageId = Number(req.params.messageId);
    if (!messageId) return res.status(400).json({ error: 'messageId required' });
    console.log(`[api] Triggering obtain for message ${messageId}`);
    const result = await obtainPendingMedia(echoDb(), messageId);
    res.json({ ok: true, ...result });
  } catch (error) {
    next(error);
  }
});

// ── Webhooks ────────────────────────────────────────────────────────────────

// Mounted outside the auth check so a *refused* call is counted too. A carrier
// posting with the wrong credentials and a carrier not posting at all produce
// the same empty inbox, and telling them apart was the whole difficulty the
// last time inbound messages stopped.
const watchTychron = webhookWatch.watch('tychron', trustedProxies());
const watchBandwidth = webhookWatch.watch('bandwidth', trustedProxies());


/**
 * EchoBeat: a fault a redelivery could fix (the database) answers 503, so
 * Bandwidth retries and the journal keeps the request for the replay timer.
 * Before, such an event was counted and answered 200, and the message was
 * gone. Events that can never be stored are still acknowledged.
 */
async function handleBandwidthWebhook(req, res) {
  if (!Array.isArray(req.body)) {
    return res.status(400).json({ ok: false, error: 'Payload must be an array' });
  }
  const result = await processBandwidthEvents(req.body);
  if (result.failed > 0) return res.status(503).json({ ...result, ok: false });
  if (req.body.length > 0 && result.invalid === req.body.length) {
    res.locals.journalStatus = 'ignored: no Bandwidth event with a message id and known type';
  }
  return res.json(result);
}

app.post(['/v1/bandwidth/inbound', LEGACY_BANDWIDTH_INBOUND_PATH], watchBandwidth, requireWebhookBasicAuth('BANDWIDTH'), handleBandwidthWebhook);
app.post(['/v1/bandwidth/status', LEGACY_BANDWIDTH_STATUS_PATH], watchBandwidth, requireWebhookBasicAuth('BANDWIDTH'), handleBandwidthWebhook);

// ── Tychron webhooks ────────────────────────────────────────────────────────
//
// Two rules shape these handlers, and both differ from Bandwidth's:
//
//   1. On the SMS endpoint a 200 *with a body* is a reply — Tychron turns the
//      body into an SMS back to the sender. Answering the way the Bandwidth
//      routes do would text every inbound sender our event counters. Only 204
//      acknowledges silently.
//   2. Any non-2xx is a temporary failure and the message is redelivered. So a
//      payload we are never going to accept still has to be acknowledged, or
//      it is retried forever; and a transient fault must *not* be, so that it
//      comes back once the fault clears.

app.post('/v1/tychron/sms', watchTychron, requireWebhookBasicAuth('TYCHRON'), async (req, res) => {
  try {
    const result = await processTychronSmsWebhook(req.body);
    if (result.call) res.locals.journalStatus = 'call';
    if (!result.ok) {
      console.warn(`[webhook:tychron:sms] ${result.error} — acknowledging, a retry would not help`);
      res.locals.journalStatus = `ignored: ${result.error}`;
    }
  } catch (error) {
    console.error('[webhook:tychron:sms] processing failed', error);
    return res.sendStatus(503); // transient — ask Tychron to redeliver
  }
  return res.sendStatus(204); // never a body: a body would be sent to the customer
});

app.post('/v1/tychron/mms', watchTychron, requireWebhookBasicAuth('TYCHRON'), async (req, res) => {
  try {
    const result = await processTychronMmsWebhook(req.body);
    if (!result.ok) {
      console.warn(`[webhook:tychron:mms] ${result.error} — acknowledging, a retry would not help`);
      res.locals.journalStatus = `ignored: ${result.error}`;
    }
  } catch (error) {
    console.error('[webhook:tychron:mms] processing failed', error);
    return res.sendStatus(503); // transient — ask Tychron to redeliver
  }
  return res.sendStatus(204);
});

/**
 * SMS or MMS, from the payload alone: MMS payloads carry `kind`, SMS payloads
 * carry `type`. Used by the single legacy address and by journal replay.
 */
async function processTychronWebhook(payload) {
  if (Array.isArray(payload)) {
    // Not Tychron's documented shape, but a batch is unambiguous: take each.
    const results = [];
    for (const item of payload) results.push(await processTychronWebhook(item));
    const failed = results.find((result) => !result.ok);
    return failed || { ok: true, stored: results.length };
  }
  if (payload && typeof payload.kind === 'string') return processTychronMmsWebhook(payload);
  if (payload && typeof payload.type === 'string') {
    return /^mms/i.test(payload.type) ? processTychronMmsWebhook({ ...payload, kind: payload.type }) : processTychronSmsWebhook(payload);
  }
  return { ok: false, error: 'payload has neither a type nor a kind' };
}

app.post(LEGACY_TYCHRON_PATH, watchTychron, requireWebhookBasicAuth('TYCHRON'), async (req, res) => {
  try {
    const result = await processTychronWebhook(req.body);
    if (result.call) res.locals.journalStatus = 'call';
    if (!result.ok) {
      console.warn(`[webhook:tychron:legacy] ${result.error} — acknowledging, a retry would not help`);
      res.locals.journalStatus = `ignored: ${result.error}`;
    }
  } catch (error) {
    console.error('[webhook:tychron:legacy] processing failed', error);
    return res.sendStatus(503); // transient — ask Tychron to redeliver
  }
  return res.sendStatus(204); // never a body: on SMS a body is sent to the customer
});

// ── EchoBeat: Duda website form submissions (dudaForms.js) ──────────────────
// Its own route, table and sweep: nothing here touches the carrier webhooks.
app.post('/v1/duda/form-submissions/:secret', (req, res) => dudaForms.receive(req, res));

// ── EchoBeat: VibeSite website form submissions (vibesiteForms.js) ──────────
app.post(vibesiteForms.PATH, (req, res, next) => vibesiteForms.receive(req, res).catch(next));

// ── EchoBeat: journal status and replay ─────────────────────────────────────

let replaying = false;

/** Journal routes that carry Bandwidth payloads: /v1/bandwidth/* and the two legacy addresses. */
const BANDWIDTH_ROUTE = /^\/v1\/bandwidth\/|^\/Messaging\/WebhookHandlers\/Bandwidth(Messages|DeliveryReceipts)\/?(\?|$)/i;

/**
 * Process journal entries that never reached the database. Runs on a timer
 * and on demand; `includeRejected` also takes entries that failed webhook
 * authentication, for after a credential mix-up has been put right.
 */
async function replayJournal({ includeRejected = false, minAgeMs } = {}) {
  if (replaying) return { busy: true };
  replaying = true;
  const summary = { tried: 0, stored: 0, ignored: 0, failed: 0 };
  try {
    for (const entry of journal.listPending({ includeRejected, minAgeMs })) {
      summary.tried += 1;
      let payload;
      try {
        payload = JSON.parse(entry.body);
      } catch {
        journal.setOutcome(entry.id, 'ignored: body is not JSON', 'replay');
        summary.ignored += 1;
        continue;
      }
      try {
        const route = entry.route || '';
        if (BANDWIDTH_ROUTE.test(route)) {
          // Bandwidth's own payload: never handed to the Tychron parser below.
          if (!Array.isArray(payload)) {
            journal.setOutcome(entry.id, 'ignored: Bandwidth payload is not an array', 'replay');
            summary.ignored += 1;
            continue;
          }
          const result = await processBandwidthEvents(payload);
          if (result.failed > 0) throw new Error(`${result.failed} Bandwidth event(s) could not be stored`);
          journal.setOutcome(entry.id, 'stored', 'replay');
          summary.stored += 1;
          continue;
        }
        const result = /\/v1\/tychron\/mms(\?|$)/.test(route)
          ? await processTychronMmsWebhook(payload)
          : /\/v1\/tychron\/sms(\?|$)/.test(route)
            ? await processTychronSmsWebhook(payload)
            : await processTychronWebhook(payload);
        if (result.ok) {
          journal.setOutcome(entry.id, result.call ? 'call' : 'stored', 'replay');
          summary.stored += 1;
        } else {
          journal.setOutcome(entry.id, `ignored: ${result.error}`, 'replay');
          summary.ignored += 1;
        }
      } catch (error) {
        summary.failed += 1;
        console.error(`[journal] replay of ${entry.id} failed, will retry: ${error.message}`);
      }
    }
  } finally {
    replaying = false;
  }
  if (summary.tried) console.log(`[journal] replay: ${JSON.stringify(summary)}`);
  return summary;
}

app.get('/api/echobeat/inbound', (_req, res) => {
  res.json({ journal: journal.stats(), webhooks: webhookWatch.snapshot() });
});

/**
 * The Bandwidth numbers and whether the account is set — never the values.
 * Private, for EchoWeb's /admin.
 */
app.get('/api/echobeat/bandwidth', (_req, res) => {
  const account = bandwidthAccount();
  const environment = settings();
  res.json({
    numbers: [...bandwidthNumbers()].map((number) => `1${number}`),
    account: Object.fromEntries(Object.keys(BANDWIDTH_ACCOUNT).map((key) => [key, Boolean(account[key])])),
    callbackAuth: Boolean(environment.BANDWIDTH_WEBHOOK_BASIC_USER || environment.BANDWIDTH_WEBHOOK_BASIC_PASS),
    callbacks: {
      inbound: LEGACY_BANDWIDTH_INBOUND_PATH,
      status: LEGACY_BANDWIDTH_STATUS_PATH,
    },
    webhook: webhookWatch.snapshot().providers?.find((provider) => provider.provider === 'bandwidth') ?? null,
  });
});

app.get('/api/echobeat/tychron', async (_req, res, next) => {
  try {
    const { error, loadedAt } = await loadTychronAdmin();
    const setup = tychronSetup();
    const token = setup.apiToken.value;
    res.json({
      // The API token is never sent back whole; the webhook pair is, because
      // an admin has to be able to read it to enter it in Tychron.
      apiToken: { set: Boolean(token), hint: token ? `…${token.slice(-4)}` : '', source: setup.apiToken.source },
      webhookUser: setup.webhookUser,
      webhookPass: setup.webhookPass,
      smsUrl: { value: setup.smsUrl.source === 'admin' ? setup.smsUrl.value : '', source: setup.smsUrl.source },
      mmsUrl: { value: setup.mmsUrl.source === 'admin' ? setup.mmsUrl.value : '', source: setup.mmsUrl.source },
      endpoints: tychronEndpoints({
        smsUrl: setup.smsUrl.source === 'admin' ? setup.smsUrl.value : '',
        mmsUrl: setup.mmsUrl.source === 'admin' ? setup.mmsUrl.value : '',
      }),
      loadedAt,
      error,
    });
  } catch (error) {
    next(error);
  }
});

/** A string sets a value, an empty string clears it back to .env, absent leaves it. */
app.put('/api/echobeat/tychron', async (req, res, next) => {
  try {
    const current = await loadTychronAdmin();
    if (current.error) return res.status(503).json({ error: 'The database could not be read; nothing was changed' });
    const values = { ...current.values };
    for (const key of Object.keys(TYCHRON_SETUP)) {
      const raw = req.body?.[key];
      if (raw === undefined || raw === null) continue;
      const value = String(raw).trim();
      if (value.length > 500) return res.status(400).json({ error: `${key} is too long` });
      if (key === 'webhookUser' && value.includes(':')) return res.status(400).json({ error: 'The webhook user cannot contain a colon' });
      if (value) values[key] = value;
      else delete values[key];
    }
    try {
      tychronEndpoints({ smsUrl: values.smsUrl, mmsUrl: values.mmsUrl });
    } catch {
      return res.status(400).json({ error: 'Send URLs must be http(s) addresses without embedded credentials' });
    }
    await setCarrierApplication(current.id, ECHOBEAT_APPLICATION, CARRIER_TYCHRON, values);
    await loadTychronAdmin();
    console.log(`[echobeat] Tychron setup changed from /admin: ${Object.keys(TYCHRON_SETUP).filter((key) => req.body?.[key] !== undefined && req.body?.[key] !== null).join(', ') || 'nothing'}`);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

// ── EchoBeat: spam ──────────────────────────────────────────────────────────

/** A person's decision on a sender: {"spam": true | false | null}. */
app.post('/api/conversations/:customer/spam', async (req, res, next) => {
  try {
    const business = normalizeUs10(req.body?.businessNumber ?? req.query.businessNumber);
    const customer = normalizeUs10(req.params.customer);
    if (!business || !customer) return res.status(400).json({ error: 'businessNumber and customer required' });
    const spam = req.body?.spam;
    if (spam !== true && spam !== false && spam !== null) return res.status(400).json({ error: 'spam must be true, false or null' });
    const row = await spamCheck.setNumber(business, customer, spam);
    console.log(`[spam] ${customer} for ${business} set to ${spam} by a person`);
    res.json({ ok: true, spam: row ? Number(row.bSpam) : null });
  } catch (error) {
    if (spamCheck.isMissingTable(error)) return res.status(503).json({ error: 'The spam tables have not been created yet' });
    next(error);
  }
});

app.get('/api/echobeat/spam', async (_req, res, next) => {
  try {
    res.json(await spamCheck.describe());
  } catch (error) {
    next(error);
  }
});

app.put('/api/echobeat/spam', async (req, res, next) => {
  try {
    await spamCheck.saveSettings(req.body || {});
    res.json({ ok: true });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    if (spamCheck.isMissingTable(error)) return res.status(503).json({ error: 'The spam tables have not been created yet' });
    next(error);
  }
});

/** Try the saved key and model on a sample message; nothing is recorded. */
app.post('/api/echobeat/spam/test', async (req, res) => {
  try {
    res.json({ ok: true, verdict: await spamCheck.test(req.body?.text) });
  } catch (error) {
    res.status(error.status === 400 ? 400 : 502).json({ ok: false, error: error.message });
  }
});

// ── EchoBeat: forwarding ────────────────────────────────────────────────────

/**
 * The alert for a forward: one SMS from the tracking number, through the same
 * Tychron setup replies use. Throws with `notSent` when nothing left here.
 */
async function sendForward({ business, to, text }) {
  const phone = await getBusinessPhoneSettings(business);
  // A Bandwidth number announces through Bandwidth: Tychron cannot send from it.
  if (phone && Number(phone.eCarrierId) !== CARRIER_TYCHRON && phone.carrier === 'Bandwidth') {
    return sendBandwidthMessage({ from: toE164Us10(business), to: toE164Us10(to), text, settings: phone.jsonSettings });
  }
  if (!phone || Number(phone.eCarrierId) !== CARRIER_TYCHRON || !phone.jsonSettings?.apiToken) {
    throw Object.assign(new Error('No Tychron API token for this number — set it in /admin → Tychron setup'), { notSent: true });
  }
  return sendTychronMessage({
    from: toE164Us10(business),
    to: toE164Us10(to),
    text,
    attachments: [],
    settings: { ...phone.jsonSettings, applicationName: phone.carrierApplicationName },
  });
}

app.get('/api/echobeat/forwarding', async (req, res, next) => {
  try {
    res.json(await forwarder.describe({ limit: req.query.limit }));
  } catch (error) {
    next(error);
  }
});

app.put('/api/echobeat/forwarding', async (req, res, next) => {
  try {
    await forwarder.saveSettings(req.body || {});
    res.json({ ok: true });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    if (forwarder.isMissingTable(error)) return res.status(503).json({ error: 'The EchoBeat tables have not been created yet' });
    next(error);
  }
});

app.post('/api/echobeat/forwarding/:messageId/retry', async (req, res, next) => {
  try {
    const iMessageId = Number(req.params.messageId);
    if (!Number.isSafeInteger(iMessageId) || iMessageId <= 0) return res.status(400).json({ error: 'messageId must be a number' });
    const updated = await forwarder.retry(iMessageId);
    if (!updated) return res.status(409).json({ error: 'That forward is not one that can be retried (sent, delivered, dry run, or already queued)' });
    res.json({ ok: true });
  } catch (error) {
    if (forwarder.isMissingTable(error)) return res.status(503).json({ error: 'The forwarding tables have not been created yet' });
    next(error);
  }
});

app.get('/api/echobeat/formfills', async (req, res, next) => {
  try {
    res.json(await dudaForms.describe({ limit: req.query.limit }));
  } catch (error) {
    next(error);
  }
});

app.put('/api/echobeat/formfills', async (req, res, next) => {
  try {
    await dudaForms.saveSettings(req.body || {});
    res.json({ ok: true });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    if (dudaForms.isMissingTable(error)) return res.status(503).json({ error: 'The EchoBeat tables have not been created yet' });
    next(error);
  }
});

app.post('/api/echobeat/formfills/:id/retry', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'id must be a number' });
    const updated = await dudaForms.retry(id);
    if (!updated) return res.status(409).json({ error: 'That form fill is not one that can be retried (sent, dry run, or already queued)' });
    res.json({ ok: true });
  } catch (error) {
    if (dudaForms.isMissingTable(error)) return res.status(503).json({ error: 'The form-fill table has not been created yet' });
    next(error);
  }
});

app.get('/api/echobeat/vibesite-formfills', async (req, res, next) => {
  try {
    res.json(await vibesiteForms.describe({ limit: req.query.limit }));
  } catch (error) {
    next(error);
  }
});

app.put('/api/echobeat/vibesite-formfills', async (req, res, next) => {
  try {
    await vibesiteForms.saveSettings(req.body || {});
    res.json({ ok: true });
  } catch (error) {
    if (error.status === 400) return res.status(400).json({ error: error.message });
    if (vibesiteForms.isMissingTable(error)) return res.status(503).json({ error: 'The EchoBeat tables have not been created yet' });
    next(error);
  }
});

app.post('/api/echobeat/vibesite-formfills/:id/retry', async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: 'id must be a number' });
    const updated = await vibesiteForms.retry(id);
    if (!updated) return res.status(409).json({ error: 'Only a text whose outcome is unknown can be retried' });
    res.json({ ok: true });
  } catch (error) {
    if (vibesiteForms.isMissingTable(error)) return res.status(503).json({ error: 'The form-fill table has not been created yet' });
    next(error);
  }
});

app.post('/api/echobeat/replay', async (req, res, next) => {
  try {
    res.json(await replayJournal({ includeRejected: Boolean(req.body?.includeRejected), minAgeMs: 0 }));
  } catch (error) {
    next(error);
  }
});

app.use((err, _req, res, _next) => {
  console.error(err);
  // A settings store that cannot answer is a configuration fault, and saying
  // so beats a 500 that reads as an application fault.
  if (err instanceof SettingsUnavailableError) {
    return res.status(503).json({ error: err.message, reason: err.reason });
  }
  res.status(500).json({ error: 'Internal server error' });
});

const RETRY_DELAY_MS = 5000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Configured startup retries once after five seconds, then exits on failure. */
async function main() {
  const { base, table } = envSource() ? { base: 'process environment', table: 'EchoBeat' } : sourceNames();
  journal.loadFromDisk();
  if (envSource()) {
    // Forwarding acts on spam verdicts as soon as a sweep records them.
    spamCheck.start({ echoDb, environment: () => settings(), onSwept: () => forwarder.kick() });
    forwarder.start({ echoDb, send: sendForward, spamCheckActive: () => spamCheck.active() });
    // Duda form fills reuse the client list, the spam check and the send, unchanged.
    dudaForms.start({
      echoDb,
      send: sendForward,
      spamCheckActive: () => spamCheck.active(),
      classify: (text) => spamCheck.test(text),
      clients: () => forwarder.loadClients(),
    });
    // VibeSite form fills: the same again, with their own table, mode and sweep.
    vibesiteForms.start({
      echoDb,
      send: sendForward,
      spamCheckActive: () => spamCheck.active(),
      classify: (text) => spamCheck.test(text),
      clients: () => forwarder.loadClients(),
    });
    // Keeps webhook authentication in step with /admin within 15 seconds.
    loadTychronAdmin();
    setInterval(loadTychronAdmin, 15_000).unref();
  }
  setInterval(() => {
    replayJournal().catch((error) => console.error(`[journal] replay failed: ${error.message}`));
  }, 60_000).unref();
  for (let attempt = 1; ; attempt++) {
    try {
      await refreshSettings();
      console.log(`[settings] ${base}/${table} read`);
      break;
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      if (attempt === 1) {
        console.warn(`[settings] ${message} — retrying once in ${RETRY_DELAY_MS / 1000}s`);
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      console.error(`[settings] ${message}`);
      console.error(
        '[settings] Cannot start. Check DB_HOST/DB_USER/DB_NAME and the service NocoDB credentials. ' +
          `Selected settings source: ${base}/${table}.`
      );
      process.exit(1);
    }
  }

  // Read the network policy once, and hold it. Deliberately not fatal: a
  // service that cannot learn who to trust should come up refusing traffic and
  // saying why on its error screens, rather than exit into a restart loop where
  // nobody can read the reason. Reloading is an operator action —
  // POST /api/policy/reload, or the button on the screen — not a timer.
  await loadPolicy();

  app.listen(port, '0.0.0.0', () => {
    console.log(`EchoService listening on :${port}`);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
