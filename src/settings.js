'use strict';

const {
  CACHE_TTL_MS, SettingsUnavailableError, NocoSettingsStore,
} = require('./nocoSettings');

/**
 * Runtime keys, read only from PlatformConfig.
 *
 * A same-named environment variable is ignored. These used to be pinnable in
 * the environment, where a nonblank value won over the row — and because most
 * of them are credentials, a stale pin meant rotating TYCHRON_WEBHOOK_BASIC_PASS or a
 * Bandwidth secret in the store appeared to work while the old value stayed in
 * force, with nothing on the host to say why.
 *
 * MySQL coordinates also come from PlatformConfig; NocoDB alone is bootstrap.
 */
const SETTING_KEYS = [
  'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD',
  'PARENT_DOMAIN',
  'CORS_ORIGINS',
  'TYCHRON_SMS_URL',
  'TYCHRON_MMS_URL',
  'BANDWIDTH_WEBHOOK_BASIC_USER',
  'BANDWIDTH_WEBHOOK_BASIC_PASS',
  'TYCHRON_WEBHOOK_BASIC_USER',
  'TYCHRON_WEBHOOK_BASIC_PASS',
  'BANDWIDTH_ACCOUNT_ID',
  'BANDWIDTH_API_TOKEN',
  'BANDWIDTH_API_SECRET',
  'BANDWIDTH_APPLICATION_ID',
  'BANDWIDTH_MESSAGING_API_BASE_URL',
  // EchoBeat: one Tychron token for every number that has no carrier
  // application row of its own.
  'TYCHRON_API_TOKEN',
  // EchoBeat: the client numbers that send and receive through Bandwidth
  // rather than Tychron (comma-separated, 10 or 11 digits).
  'ECHOBEAT_BANDWIDTH_NUMBERS',
  // EchoBeat spam check: starting values; /admin can override them.
  'GEMINI_API_KEY',
  'SPAM_CHECK_MODEL',
  'GEMINI_BASE_URL',
];

let cache = null;
let store = null;

/**
 * EchoBeat runs without NocoDB: with SETTINGS_SOURCE=env the settings are the
 * process environment, read once. There is then no store to be unreachable,
 * so the settings gate can never close the carrier webhooks.
 */
function envSource() {
  return (process.env.SETTINGS_SOURCE || '').trim().toLowerCase() === 'env';
}

function envStore() {
  const values = Object.create(null);
  for (const key of SETTING_KEYS) {
    const raw = (process.env[key] || '').trim();
    if (raw) values[key] = raw;
  }
  const cidr = (process.env.TRUSTED_CIDR || '').trim();
  if (cidr) values.trustedCIDR = cidr;
  return { get: async () => values, invalidate() {} };
}

function nocoStore() {
  if (!store && envSource()) store = envStore();
  if (!store) store = new NocoSettingsStore({
    baseUrl: process.env.NOCODB_BASE_URL,
    token: process.env.NOCODB_API_TOKEN,
  });
  return store;
}

/** No configured policy means trust nobody. Platform reads never fall back. */
async function readTrustedCidr() {
  return (await nocoStore().get()).trustedCIDR || '';
}

async function refreshSettings() {
  try {
    const values = { ...(await nocoStore().get()) };
    cache = { at: Date.now(), settings: values };
    return values;
  } catch (error) {
    // Expired settings must not remain available through the synchronous reader.
    invalidateSettings();
    if (error instanceof SettingsUnavailableError) throw error;
    throw new SettingsUnavailableError('unreachable', 'Echo settings could not be read');
  }
}

async function ensureFreshSettings() {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.settings;
  return refreshSettings();
}

function settings() {
  if (!cache) throw new SettingsUnavailableError('unreachable', 'Application settings have not been read yet');
  return cache.settings;
}

function invalidateSettings() {
  cache = null;
  store?.invalidate();
  store = null;
}

module.exports = {
  CACHE_TTL_MS, SETTING_KEYS, envSource,
  SettingsUnavailableError, readTrustedCidr, refreshSettings,
  ensureFreshSettings, settings, invalidateSettings,
};
