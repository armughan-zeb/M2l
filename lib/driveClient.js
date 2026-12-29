'use strict';

/**
 * Google Drive & Spreadsheet connector for the Muse worker (`M2l`).
 *
 * Uses built-in Node fetch/fs/crypto (zero external dependencies) and supports
 * both Google Sheets API v4 and Drive CSV export/upload fallback.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const log = require('./log');
const { driveFileName, parseDriveVideoName } = require('./driveNaming');
const sheetsConnectorLib = require('./sheetsConnector');
const driveClaimLock = require('./driveClaimLock');
const sheetsQuota = require('./sheetsQuota');

// Transient Google API failures (Nov 30, 2026 — QUEUE + RESILIENCE):
// a 429/5xx or a dropped connection must NEVER fail a job or an upload
// on first sight. The CMS side already has this policy (lib/cmsRetry.js);
// Drive/Sheets calls get the same treatment here.
const TRANSIENT_DRIVE_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const TRANSIENT_DRIVE_MESSAGE = /fetch failed|^terminated$|UND_ERR_SOCKET|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network error|temporarily unavailable|rate limit|quota exceeded|backend error|internal error|Drive upload|Drive resumable|resumable upload|Google Drive|Google API error/i;

// A Drive quota failure is a STATE, not a blip: the Drive is full
// until a human frees space (or a quota park expires). It must never
// be retried hot and must never be treated as transient — the retry
// mechanism is the quota park (lib/autocontinue.js), not backoff.
const DRIVE_QUOTA_EXCEEDED = 'DRIVE_QUOTA_EXCEEDED';
const QUOTA_MESSAGE_RE = /quota exceeded|storage quota|insufficient.*storage|storage.*full/i;

function isDriveQuotaError(error) {
  if (!error) return false;
  if (error.code === DRIVE_QUOTA_EXCEEDED) return true;
  if (error.status === 403 && QUOTA_MESSAGE_RE.test(String(error.message || error))) return true;
  return false;
}

function isTransientDriveError(error) {
  if (!error) return false;
  if (error.code === DRIVE_QUOTA_EXCEEDED) return false;
  if (error.code === 'DRIVE_FETCH_TIMEOUT') return true;
  if (typeof error.status === 'number') return TRANSIENT_DRIVE_STATUSES.has(error.status);
  return TRANSIENT_DRIVE_MESSAGE.test(String(error.message || error));
}

/** Bounded exponential backoff with jitter for Drive calls. */
function driveRetryDelayMs(attempt, { baseMs = 1000, maxMs = 30000 } = {}) {
  const step = Math.max(0, Math.floor(Number(attempt) || 0));
  const base = Math.max(1, Number(baseMs) || 1000);
  const max = Math.max(base, Number(maxMs) || 30000);
  const delay = Math.min(max, base * (2 ** step));
  return delay + Math.floor(Math.random() * 500);
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Bound a Drive operation. Saved sessions survive the delivery pass. */
async function withDriveRetry(fn, { maxAttempts = 3, baseMs = 1000, maxMs = 30000, signal = null, onRetry = null, shouldRetry = null } = {}) {
  let lastError;
  const cap = Math.min(3, Math.max(1, Number(maxAttempts) || 3));
  for (let attempt = 0; attempt < cap; attempt += 1) {
    if (signal?.aborted) throw signal.reason || new Error('Drive operation cancelled');
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw signal.reason || error;
      if (!isTransientDriveError(error) || error.driveRetriesExhausted) throw error;
      // Sheets read-quota 429 is a state, not a blip: retrying inside
      // the minute window only burns more quota (Dec 28 wedge). The
      // quota park in lib/sheetsQuota.js owns the retry timing.
      if (shouldRetry && !shouldRetry(error)) throw error;
      if (attempt === cap - 1) {
        error.driveRetriesExhausted = true;
        throw error;
      }
      const delay = driveRetryDelayMs(attempt, { baseMs, maxMs });
      try { onRetry?.({ attempt: attempt + 1, delayMs: delay, error }); } catch { /* logging only */ }
      await sleepMs(delay);
    }
  }
  throw lastError;
}

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const SPREADSHEET_MIME = 'application/vnd.google-apps.spreadsheet';
const TITLES_SHEET_NAME = 'Titles & Production Queue';
// Media routing (Dec 18, 2026 — operator order): per channel, long
// masters save to 'Longs', shorts to 'Shorts'. Legacy 'Videos' is a
// READ-ONLY fallback for existing masters/receipts/dedupe — new saves
// never go there, and nothing is moved or deleted.
const LONGS_FOLDER_NAME = 'Longs';
const VIDEOS_FOLDER_NAME = LONGS_FOLDER_NAME;
const LEGACY_VIDEOS_FOLDER_NAME = 'Videos';
function folderNameForMode(mode) {
  return String(mode || '').trim().toLowerCase() === 'shorts'
    ? SHORTS_VIDEOS_FOLDER_NAME : LONGS_FOLDER_NAME;
}
const SHORTS_TITLES_SHEET_NAME = 'Shorts Titles & Production Queue';
const SHORTS_VIDEOS_FOLDER_NAME = 'Shorts';
const DEFAULT_LEASE_MS = 45 * 60 * 1000;

const TITLE_SHEET_HEADERS = [
  'Task ID',
  'Title',
  'Status',
  'Assigned Worker',
  'Claim Time',
  'Lease Expiry',
  'Attempts',
  'Video Link',
  'Error',
  'Completed At',
  'Scheduled Date',
  'Description',
  'Category',
  'Muse Action',
  'YouTube URL',
  'Worker Progress',
  'Duration Minutes',
  'Voice',
  'Production Engine'
];

const YOUTUBE_URL_RE = /https?:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=|youtu\.be\/|youtube\.com\/shorts\/)[\w-]+/i;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,120}$/;

function driveConfigPath() {
  return process.env.MUSE_DRIVE_FILE
    ? path.resolve(process.env.MUSE_DRIVE_FILE)
    : path.join(path.dirname(config.CONFIG_FILE), '.muse-drive.json');
}

function loadSavedDriveConfig() {
  try {
    const file = driveConfigPath();
    if (!fs.existsSync(file)) return {};
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

// Last-known-good guard (Dec 19, 2026 — CMS-offline execution): a
// PARTIAL CMS refresh used to overwrite the saved Drive config with
// channelDefaults=[] / sharedQueueSheetId='' / liveDriveFolderIds
// empty, and discovery then found zero channels while the CMS was
// down — the worker sat idle with QUEUED work in the sheets. A
// refresh may ADD or UPDATE discovery metadata, never erase it:
// empty string/array/null in a patch keeps the saved value, and a
// smaller catalog/live-id list is union-merged with the saved one
// (logged) instead of shrinking it; a same-size or larger catalog
// is authoritative and replaces, so genuine CMS removals still land.
// A retained stale channel's scan fails loudly per channel and never
// blocks the others, and claim safety (lease/reservation/quarantine)
// is unchanged. catalogUpdatedAt/lastKnownGoodAt stamp when a
// non-empty catalog/root was last saved so discovery can log the age
// of the config it is trusting while the CMS is offline.
const PROTECTED_DRIVE_CONFIG_FIELDS = [
  'rootFolderId', 'rootFolderName', 'sharedQueueSheetId', 'connectedEmail',
  'clientId', 'clientSecret', 'refreshToken'
];

function isEmptyConfigValue(value) {
  return value == null || (typeof value === 'string' && !value.trim())
    || (Array.isArray(value) && value.length === 0);
}

function channelCatalogKey(entry) {
  if (!entry || typeof entry !== 'object') return '';
  return String(entry.channelId || entry.driveFolderId || entry.titlesSheetId || entry.shortsTitlesSheetId || '').trim();
}

function mergeChannelCatalog(existing, incoming) {
  const prior = Array.isArray(existing) ? existing.filter(e => channelCatalogKey(e)) : [];
  if (!Array.isArray(incoming) || incoming.length === 0) {
    if (prior.length && Array.isArray(incoming)) {
      log.warn(`[DriveConfig] Ignoring empty channelDefaults refresh — keeping last-known-good catalog of ${prior.length} channel(s) for CMS-offline discovery`);
    }
    return prior.length ? prior : (Array.isArray(existing) ? existing : []);
  }
  const incomingEntries = incoming.filter(e => channelCatalogKey(e));
  // A same-size or larger catalog is authoritative (channels may
  // legitimately have been removed/swapped in the CMS) and replaces
  // the saved one. Only a SMALLER catalog is treated as partial and
  // union-merged, so a truncated refresh can never shrink discovery.
  const partial = incomingEntries.length < prior.length;
  const merged = new Map((partial ? prior : []).map(e => [channelCatalogKey(e), e]));
  const priorByKey = new Map(prior.map(e => [channelCatalogKey(e), e]));
  const incomingKeys = new Set();
  for (const entry of incomingEntries) {
    const key = channelCatalogKey(entry);
    incomingKeys.add(key);
    const before = priorByKey.get(key) || {};
    // Incoming wins field by field, but an empty field in a partial
    // entry never wipes a saved sheet/folder pointer.
    const next = { ...before };
    for (const [field, value] of Object.entries(entry)) {
      if (!isEmptyConfigValue(value)) next[field] = value;
    }
    merged.set(key, next);
  }
  if (partial) {
    const retained = [...merged.keys()].filter(key => !incomingKeys.has(key)).length;
    log.warn(`[DriveConfig] Partial channelDefaults refresh (${incomingKeys.size} channel(s), saved catalog has ${prior.length}) union-merged with last-known-good catalog — retaining ${retained} channel(s) the refresh did not mention, catalog now ${merged.size}`);
  }
  return [...merged.values()];
}

function mergeLiveDriveFolderIds(existing, incoming) {
  const prior = Array.isArray(existing) ? existing.map(v => String(v || '').trim()).filter(Boolean) : [];
  if (!Array.isArray(incoming) || incoming.length === 0) {
    if (prior.length && Array.isArray(incoming)) {
      log.warn(`[DriveConfig] Ignoring empty liveDriveFolderIds refresh — keeping ${prior.length} last-known-good folder id(s)`);
    }
    return prior;
  }
  const incomingIds = [...new Set(incoming.map(v => String(v || '').trim()).filter(Boolean))];
  // Same rule as the catalog: same-size/larger replaces, smaller is
  // partial and union-merges rather than shrinking the allow-list.
  if (incomingIds.length >= prior.length) return incomingIds;
  const merged = [...new Set([...prior, ...incomingIds])];
  log.warn(`[DriveConfig] Partial liveDriveFolderIds refresh (${incomingIds.length}, saved has ${prior.length}) union-merged — retaining ${merged.length - incomingIds.length} last-known-good folder id(s), now ${merged.length}`);
  return merged;
}

/**
 * Merge a Drive-config patch over the saved config under the
 * last-known-good guard. Pure apart from the plain log lines above;
 * exported for tests and for the CMS-merge call sites.
 */
function mergeDriveConfig(existing = {}, patch = {}, { now = new Date() } = {}) {
  const prior = existing && typeof existing === 'object' ? existing : {};
  const incoming = patch && typeof patch === 'object' ? patch : {};
  const next = { ...prior, ...incoming };
  for (const field of PROTECTED_DRIVE_CONFIG_FIELDS) {
    if (field in incoming && isEmptyConfigValue(incoming[field]) && !isEmptyConfigValue(prior[field])) {
      log.warn(`[DriveConfig] Ignoring empty ${field} refresh — keeping last-known-good value for CMS-offline discovery`);
      next[field] = prior[field];
    }
  }
  if ('channelDefaults' in incoming || Array.isArray(prior.channelDefaults)) {
    next.channelDefaults = mergeChannelCatalog(prior.channelDefaults, incoming.channelDefaults);
  }
  if ('liveDriveFolderIds' in incoming || Array.isArray(prior.liveDriveFolderIds)) {
    next.liveDriveFolderIds = mergeLiveDriveFolderIds(prior.liveDriveFolderIds, incoming.liveDriveFolderIds);
  }
  const stamp = (now instanceof Date ? now : new Date(now)).toISOString();
  if (Array.isArray(incoming.channelDefaults) && incoming.channelDefaults.length > 0) {
    next.catalogUpdatedAt = stamp;
    next.lastKnownGoodAt = stamp;
  } else if (!isEmptyConfigValue(incoming.rootFolderId)) {
    next.lastKnownGoodAt = stamp;
  }
  // Timestamps only move forward; a patch carrying older stamps (or
  // none) never rewinds the freshness record.
  for (const field of ['catalogUpdatedAt', 'lastKnownGoodAt']) {
    const beforeMs = Date.parse(prior[field] || '');
    const afterMs = Date.parse(next[field] || '');
    if (Number.isFinite(beforeMs) && (!Number.isFinite(afterMs) || afterMs < beforeMs)) next[field] = prior[field];
  }
  return next;
}

/** Age of the last-known-good catalog/root, for discovery logs. */
function driveConfigFreshness(config = {}, nowMs = Date.now()) {
  const stamp = config?.catalogUpdatedAt || config?.lastKnownGoodAt || '';
  const ms = Date.parse(stamp || '');
  if (!Number.isFinite(ms)) return { stamp: '', ageMs: null, label: 'age unknown (no catalogUpdatedAt saved yet)' };
  const ageMs = Math.max(0, nowMs - ms);
  const hours = ageMs / 3600000;
  const label = hours < 1 ? `${Math.max(1, Math.round(ageMs / 60000))}m old`
    : hours < 48 ? `${hours.toFixed(1)}h old` : `${(hours / 24).toFixed(1)}d old`;
  return { stamp, ageMs, label: `last-known-good ${label} (saved ${stamp})` };
}

function saveDriveConfig(patch = {}) {
  const file = driveConfigPath();
  const next = { ...mergeDriveConfig(loadSavedDriveConfig(), patch), updatedAt: new Date().toISOString() };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows ACLs */ }
  return next;
}

function extractDriveId(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw)) {
    let url;
    try { url = new URL(raw); } catch { return ''; }
    const folderMatch = url.pathname.match(/\/folders\/([A-Za-z0-9_-]{10,})/);
    if (folderMatch) return folderMatch[1];
    const sheetMatch = url.pathname.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]{10,})/);
    if (sheetMatch) return sheetMatch[1];
    const fileMatch = url.pathname.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/);
    if (fileMatch) return fileMatch[1];
    const idParam = url.searchParams.get('id');
    if (idParam && DRIVE_ID_RE.test(idParam.trim())) return idParam.trim();
    return '';
  }
  return DRIVE_ID_RE.test(raw) ? raw : '';
}

function escapeDriveQuery(value) {
  return String(value || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function resolveEnvCredentials() {
  const clientId = String(process.env.MUSE_DRIVE_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.MUSE_DRIVE_CLIENT_SECRET || '').trim();
  const refreshToken = String(process.env.MUSE_DRIVE_REFRESH_TOKEN || '').trim();
  const rootFolderId = extractDriveId(process.env.MUSE_DRIVE_ROOT_FOLDER_ID || process.env.MUSE_DRIVE_ROOT_FOLDER_URL || '');
  if (clientId && clientSecret && refreshToken) {
    return { enabled: true, source: 'env', clientId, clientSecret, refreshToken, rootFolderId };
  }
  return null;
}

// Fix 1(a) — in-process Drive setup caches (TTL 10 min, no other
// invalidation). Every job used to re-resolve credentials (a CMS
// round-trip), re-resolve the channel target (up to 3 Drive getFile
// calls) and re-read the whole sheet before its upload; within one
// daemon process those answers do not change job to job.
//   - credentials: single entry, keyed by the cmsClient identity.
//   - channel target: per-drive-client WeakMap, keyed by the input IDs.
//   - sheet row numbers: taskId -> row number, populated by claims and
//     sheet writes, so a later update can read one row instead of the
//     whole sheet. A stale entry is harmless: the row-number path
//     verifies taskId/title and falls back to the full read on a miss.
const DRIVE_CACHE_TTL_MS = 10 * 60 * 1000;
let cachedDriveCredentials = null; // { cmsClient, result, expiresAt }
let channelTargetCache = new WeakMap(); // drive -> Map<key, { result, expiresAt }>
const sheetRowNumberCache = new Map(); // `${spreadsheetId}\n${taskIdUpper}` -> { rowNumber, expiresAt }

// Only an explicit Google SERVICE_DISABLED response establishes this
// project-level fact. Never infer it from latency or a permission denial.
const disabledUntil = new Map();
function clearDriveCaches() {
  disabledUntil.clear();
  sheetsQuota.clearSheetsQuotaState();
  cachedDriveCredentials = null;
  channelTargetCache = new WeakMap();
  sheetRowNumberCache.clear();
}

function rowNumberCacheKey(spreadsheetId, taskId) {
  return `${String(spreadsheetId || '')}\n${String(taskId || '').trim().toUpperCase()}`;
}

function cacheRowNumber(spreadsheetId, taskId, rowNumber) {
  if (!spreadsheetId || !taskId || !Number.isFinite(Number(rowNumber)) || Number(rowNumber) < 1) return;
  sheetRowNumberCache.set(rowNumberCacheKey(spreadsheetId, taskId), {
    rowNumber: Number(rowNumber),
    expiresAt: Date.now() + DRIVE_CACHE_TTL_MS
  });
}

function cachedRowNumber(spreadsheetId, taskId) {
  const hit = sheetRowNumberCache.get(rowNumberCacheKey(spreadsheetId, taskId));
  if (!hit) return 0;
  if (Date.now() >= hit.expiresAt) {
    sheetRowNumberCache.delete(rowNumberCacheKey(spreadsheetId, taskId));
    return 0;
  }
  return hit.rowNumber;
}

async function resolveDriveCredentialsUncached({ cmsClient = null } = {}) {
  const fromEnv = resolveEnvCredentials();
  if (fromEnv) return fromEnv;

  const saved = loadSavedDriveConfig();
  const hasSaved = Boolean(saved.clientId && saved.clientSecret && saved.refreshToken);

  if (cmsClient && typeof cmsClient.driveCredentials === 'function') {
    // Refresh live Drive credentials and fleet metadata (sharedQueueSheetId,
    // liveDriveFolderIds, channelDefaults, rootFolderId) from CMS whenever CMS
    // is reachable (bounded by the 10-minute in-process TTL cache), persisting
    // the latest snapshot locally (0600). If CMS is unreachable or returns an
    // error, fall back cleanly to saved .muse-drive.json so offline Drive
    // claiming and delivery keep working uninterrupted.
    try {
      const res = await cmsClient.driveCredentials();
      const d = res?.drive || res;
      if (d && d.enabled && d.clientId && d.clientSecret && d.refreshToken) {
        // Last-known-good merge: a partial CMS payload (empty
        // catalog/shared sheet/live ids/root) must not wipe the
        // saved discovery metadata — neither on disk nor in the
        // credentials handed to this scan.
        const merged = mergeDriveConfig(saved, {
          source: 'cms',
          sharedQueueSheetId: d.sharedQueueSheetId || '',
          liveDriveFolderIds: d.liveDriveFolderIds,
          clientId: d.clientId,
          clientSecret: d.clientSecret,
          refreshToken: d.refreshToken,
          rootFolderId: extractDriveId(d.rootFolderId || ''),
          rootFolderName: d.rootFolderName || '',
          connectedEmail: d.connectedEmail || '',
          ...(Array.isArray(d.channelDefaults) ? { channelDefaults: d.channelDefaults } : {})
        });
        const credentials = {
          enabled: true,
          source: 'cms',
          sharedQueueSheetId: merged.sharedQueueSheetId || '',
          liveDriveFolderIds: merged.liveDriveFolderIds,
          clientId: merged.clientId,
          clientSecret: merged.clientSecret,
          refreshToken: merged.refreshToken,
          rootFolderId: extractDriveId(merged.rootFolderId || ''),
          rootFolderName: merged.rootFolderName || '',
          connectedEmail: merged.connectedEmail || '',
          channelDefaults: Array.isArray(merged.channelDefaults) ? merged.channelDefaults : [],
          catalogUpdatedAt: merged.catalogUpdatedAt || '',
          lastKnownGoodAt: merged.lastKnownGoodAt || ''
        };
        try {
          // Persist the RAW CMS patch: saveDriveConfig's central
          // last-known-good guard merges it over the saved config,
          // so freshness stamps only advance on a genuinely
          // non-empty catalog/root from the CMS.
          saveDriveConfig({
            source: 'cms',
            sharedQueueSheetId: d.sharedQueueSheetId || '',
            liveDriveFolderIds: d.liveDriveFolderIds,
            clientId: d.clientId,
            clientSecret: d.clientSecret,
            refreshToken: d.refreshToken,
            rootFolderId: extractDriveId(d.rootFolderId || ''),
            rootFolderName: d.rootFolderName || '',
            connectedEmail: d.connectedEmail || '',
            ...(Array.isArray(d.channelDefaults) ? { channelDefaults: d.channelDefaults } : {})
          });
        } catch { /* persistence is best-effort; delivery proceeds */ }
        return credentials;
      }
    } catch (error) {
      log.warn(`[drive] CMS credential fetch failed (${error.message}); ${hasSaved ? 'using saved local Drive config' : 'continuing without CMS'}`);
    }
  }

  if (hasSaved) {
    return {
      enabled: true,
      source: 'local',
      clientId: saved.clientId,
      clientSecret: saved.clientSecret,
      refreshToken: saved.refreshToken,
      rootFolderId: extractDriveId(saved.rootFolderId || ''),
      rootFolderName: saved.rootFolderName || '',
      connectedEmail: saved.connectedEmail || '',
      sharedQueueSheetId: saved.sharedQueueSheetId || '',
      liveDriveFolderIds: saved.liveDriveFolderIds,
      channelDefaults: saved.channelDefaults || [],
      catalogUpdatedAt: saved.catalogUpdatedAt || '',
      lastKnownGoodAt: saved.lastKnownGoodAt || ''
    };
  }

  return { enabled: false };
}

async function resolveDriveCredentials({ cmsClient = null } = {}) {
  const now = Date.now();
  if (cachedDriveCredentials
    && cachedDriveCredentials.cmsClient === cmsClient
    && now < cachedDriveCredentials.expiresAt) {
    return { ...cachedDriveCredentials.result };
  }
  const result = await resolveDriveCredentialsUncached({ cmsClient });
  // Never cache a negative answer: if the CMS was down at first
  // resolve, a 10-minute cached "not enabled" would keep failing
  // deliveries after the CMS recovered.
  if (result.enabled) {
    cachedDriveCredentials = { cmsClient, result, expiresAt: Date.now() + DRIVE_CACHE_TTL_MS };
  }
  return result;
}

function createDriveClient({ clientId, clientSecret, refreshToken, accessToken = '', fetchImpl = globalThis.fetch, fetchTimeoutMs = 0, chunkTimeoutMs = 0, discovery = false, signal: clientSignal, sheetsTransport = null, sheetsConnector = null } = {}) {
  if (!fetchImpl) throw new Error('Global fetch is unavailable in this Node runtime');
  let cachedToken = String(accessToken || '').trim();
  let tokenExpiresAt = cachedToken ? Date.now() + 5 * 60 * 1000 : 0;
  let sheetsApiDisabled = Boolean(clientId && disabledUntil.get(clientId) > Date.now());
  function rememberDisabled() {
    sheetsApiDisabled = true;
    if (clientId) disabledUntil.set(clientId, Date.now() + DRIVE_CACHE_TTL_MS);
  }
  let firstSheetRead;
  let nativeConfirmed = false;

  // Sheets transport (Dec 19, 2026 — duplication audit F1): the CMS
  // credential's project has no Sheets API, so cell writes used to
  // fall back to CSV whole-sheet rewrites that can erase another
  // worker's claim. Prefer the Muse Google Sheets CONNECTOR (real
  // cell-level values + conditional findReplace reservation), then
  // the CMS-credential Sheets API, then — loudly — CSV. Env
  // VIDZEO_SHEETS_TRANSPORT=connector|api|csv forces one transport.
  const connector = sheetsConnector || sheetsConnectorLib.defaultSheetsConnector();
  // Unit tests must never hit the real connector (approval stalls,
  // real sheet writes): auto mode skips it under node:test unless a
  // fake connector was injected or transport was forced explicitly.
  const inTestRunner = Boolean(process.env.NODE_TEST_CONTEXT);
  const forcedTransport = sheetsTransport || sheetsConnectorLib.transportMode();
  const connectorAllowed = Boolean(sheetsConnector) || forcedTransport === 'connector' || !inTestRunner;
  let transportLogged = '';
  let connectorFailureLogged = false;
  async function sheetsTransportName() {
    let name;
    if (forcedTransport === 'csv') name = 'csv';
    else if (forcedTransport === 'api') name = sheetsApiDisabled ? 'csv' : 'api';
    else if (forcedTransport === 'connector') name = (await connector.available()) ? 'connector' : 'csv';
    else if (connectorAllowed && await connector.available()) name = 'connector';
    else name = sheetsApiDisabled ? 'csv' : 'api';
    if (name !== transportLogged) {
      transportLogged = name;
      if (name === 'connector') log.info('[SheetsTransport] Google Sheets connector transport selected — cell-level sheet writes + conditional claim reservation');
      else if (name === 'api') log.info('[SheetsTransport] CMS-credential Sheets API transport selected');
      else log.warn('[SheetsTransport] WARNING: CSV whole-sheet transport — sheet writes rewrite the entire sheet and can erase another worker\'s claim (duplication risk). Connect the Google Sheets connector on this worker.');
    }
    return name;
  }
  function noteConnectorFailure(error, what) {
    if (!connectorFailureLogged) {
      connectorFailureLogged = true;
      log.warn(`[SheetsTransport] Sheets connector ${what} failed (${error.message}) — falling back to Sheets API/CSV for this client; check connector connection + Always-allow sheet-write permission`);
    }
  }

  // Sheet/Drive fetch discipline (Dec 12, 2026 — same failure class
  // as the Dec 11 Commons hang): bare fetch with no timeout meant a
  // hung keep-alive socket never errored, so withDriveRetry never
  // fired and sheet reads died opaquely with "fetch failed" — the
  // worker could not even read the sheet for its lease while the
  // CMS was down. Every request now gets a fresh socket
  // (Connection: close, never queued behind a hung pooled socket)
  // and a bounded timeout; a timeout is a typed transient error so
  // the existing retry actually runs. Reads/writes default 60s
  // (raised from 30s Dec 19, 2026: whole-sheet CSV exports for the
  // larger channels regularly crossed 30s through the proxy and
  // dropped channels from scan passes); 8 MB upload chunks get a
  // generous bound so a slow uplink is never mistaken for a hang.
  const READ_TIMEOUT_MS = Math.max(1000, Number(fetchTimeoutMs) || Number(process.env.MUSE_DRIVE_FETCH_TIMEOUT_MS) || 60_000);
  const CHUNK_TIMEOUT_MS = Math.max(READ_TIMEOUT_MS, Number(chunkTimeoutMs) || Number(process.env.MUSE_DRIVE_CHUNK_TIMEOUT_MS) || 5 * 60 * 1000);

  // All callers consume small JSON/CSV responses, including chunk acknowledgements.
  // Keep one deadline through body consumption, even with a proxy that sends
  // headers then stalls or a fetch implementation that ignores cancellation.
  async function fetchWithTimeout(url, options = {}, timeoutMs = READ_TIMEOUT_MS) {
    // Preserve the caller's header shape (plain object stays plain —
    // injected fetch implementations and mocks read it directly).
    let headers = options.headers || {};
    if (typeof headers.has === 'function' && typeof headers.set === 'function') {
      if (!headers.has('Connection')) headers.set('Connection', 'close');
    } else {
      headers = { ...headers };
      if (!Object.keys(headers).some(k => k.toLowerCase() === 'connection')) headers.Connection = 'close';
    }
    const controller = new AbortController();
    const signal = controller.signal;
    const sources = [clientSignal, options.signal].filter(Boolean);
    const cancel = () => controller.abort(new Error('Drive operation cancelled'));
    for (const source of sources) {
      source.addEventListener('abort', cancel, { once: true });
      if (source.aborted) cancel();
    }
    const timer = setTimeout(() => controller.abort(Object.assign(
      new Error(`Google Drive/Sheets request timed out after ${Math.round(timeoutMs / 1000)}s (fetch failed: hung socket abandoned)`),
      { code: 'DRIVE_FETCH_TIMEOUT', status: 408 }
    )), timeoutMs);
    try {
      if (signal.aborted) throw signal.reason;
      const deadline = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      const request = (async () => {
        const response = await fetchImpl(url, { ...options, headers, signal });
        const body = typeof response.text === 'function' ? await response.text() : '';
        return { status: response.status, ok: response.ok, headers: response.headers, text: async () => body };
      })();
      return await Promise.race([request, deadline]);
    } finally {
      clearTimeout(timer);
      for (const source of sources) source.removeEventListener('abort', cancel);
    }
  }

  let refreshing;
  function ensureAccessToken(force = false) {
    if (!refreshing) refreshing = refreshAccessToken(force).finally(() => { refreshing = null; });
    return refreshing;
  }

  async function refreshAccessToken(force = false) {
    if (!force && cachedToken && Date.now() < tokenExpiresAt - 60000) return cachedToken;
    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error('Google Drive OAuth credentials are incomplete (run "node muse-agent.js drive-connect" or connect Drive in CMS).');
    }
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token'
    });
    const res = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    });
    const text = await res.text();
    let json = {};
    try { json = JSON.parse(text); } catch {}
    if (!res.ok || !json.access_token) {
      throw new Error(`Google Drive token refresh failed (${res.status}): ${json.error_description || json.error || text.slice(0, 200)}`);
    }
    cachedToken = json.access_token;
    tokenExpiresAt = Date.now() + (Number(json.expires_in) || 3500) * 1000;
    return cachedToken;
  }

  async function authedFetch(url, options = {}, { retryAuth = true } = {}) {
    const token = await ensureAccessToken(false);
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    let res = await fetchWithTimeout(url, { ...options, headers });
    if (res.status === 401 && retryAuth) {
      const fresh = await ensureAccessToken(true);
      headers.set('Authorization', `Bearer ${fresh}`);
      res = await fetchWithTimeout(url, { ...options, headers });
    }
    return res;
  }

  // Every Drive/Sheets REST call retries transient failures (429/5xx,
  // dropped connections) with backoff — a network blip mid-queue must
  // not fail a job. The calls retried here are idempotent (reads, PUT
  // values with the same content, PATCH with the same content), so a
  // retry after a timeout cannot double-apply anything.
  async function apiJson(url, options = {}) {
    const { noQuotaRetry = false, ...fetchOptions } = options;
    return withDriveRetry(async () => {
      const options = fetchOptions;
      const res = await authedFetch(url, options);
      const text = await res.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
      if (res.ok && data.raw !== undefined) {
        throw Object.assign(new Error('Invalid Google API JSON response'), { status: 502 });
      }
      if (!res.ok) {
        const err = new Error(data?.error?.message || `Google API request failed (${res.status})`);
        err.status = res.status;
        err.code = data?.error?.errors?.[0]?.reason || data?.error?.status || '';
        throw err;
      }
      return data;
    }, {
      ...(discovery ? { maxAttempts: 1 } : {}),
      ...(noQuotaRetry ? { shouldRetry: error => !sheetsQuota.isSheetsQuotaError(error) } : {})
    });
  }

  async function verifyToken() {
    return apiJson('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress,displayName)');
  }

  // Drive storage quota (Dec 8, 2026 — autocontinue): the delivery
  // gate checks this BEFORE any upload init, so a full Drive parks
  // the delivery instead of burning five resumable-init retries and
  // a re-render. limitBytes is null for unlimited accounts (free is
  // then Infinity). Best-effort at the call site: a failed quota
  // read must never block an upload — the init still enforces it.
  async function getDriveQuota() {
    const data = await apiJson('https://www.googleapis.com/drive/v3/about?fields=storageQuota(limit,usage)');
    const quota = data?.storageQuota || {};
    const limit = quota.limit == null ? null : Number(quota.limit);
    const usage = Number(quota.usage) || 0;
    const free = Number.isFinite(limit) ? Math.max(0, limit - usage) : Infinity;
    return { limitBytes: limit, usageBytes: usage, freeBytes: free };
  }

  async function getFile(fileId, fields = 'id,name,mimeType,parents,trashed,size,webViewLink,sha256Checksum,modifiedTime,appProperties') {
    if (!fileId) throw new Error('Drive fileId is required');
    return apiJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(fields)}&supportsAllDrives=true`);
  }

  async function listFiles({ q = '', pageSize = 200, fields = 'nextPageToken,files(id,name,mimeType,parents,trashed,size,webViewLink,sha256Checksum,createdTime,modifiedTime,appProperties)' } = {}) {
    const files = [];
    let pageToken = '';
    do {
      const params = new URLSearchParams({
        q,
        pageSize: String(Math.min(1000, pageSize)),
        fields,
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true'
      });
      if (pageToken) params.set('pageToken', pageToken);
      const data = await apiJson(`https://www.googleapis.com/drive/v3/files?${params.toString()}`);
      if (Array.isArray(data.files)) files.push(...data.files);
      pageToken = data.nextPageToken || '';
    } while (pageToken);
    return files;
  }

  async function findByQuery({ parentId = '', name = '', mimeType = '' } = {}) {
    const clauses = ['trashed = false'];
    if (parentId) clauses.push(`'${escapeDriveQuery(parentId)}' in parents`);
    if (name) clauses.push(`name = '${escapeDriveQuery(name)}'`);
    if (mimeType) clauses.push(`mimeType = '${escapeDriveQuery(mimeType)}'`);
    return listFiles({ q: clauses.join(' and ') });
  }

  async function createFolder({ name, parentId }) {
    if (!name || !parentId) throw new Error('createFolder requires name and parentId');
    return apiJson('https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,mimeType,parents,webViewLink', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] })
    });
  }

  // Delete a Drive file (Dec 9, 2026 — published-video cleanup):
  // the file goes to trash, it is NOT permanently gone yet. Trash
  // still counts against quota, so a cleanup pass must call
  // emptyTrash afterwards — that is what actually frees the space.
  // Only the Drive copy is ever deleted; the local master is never
  // touched (see lib/driveCleanup.js, which gates every deletion on
  // the local master existing).
  async function deleteDriveFile(fileId) {
    if (!fileId) throw new Error('Drive fileId is required');
    return apiJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true`, {
      method: 'DELETE'
    });
  }

  // Small text file create (claim locks, Dec 19, 2026): one
  // multipart upload, CMS Drive credential only — no connector.
  async function createTextFile({ parentId, name, content = '' } = {}) {
    if (!parentId || !name) throw new Error('createTextFile requires parentId and name');
    const boundary = `vidzeo_lock_${crypto.randomBytes(6).toString('hex')}`;
    const body = [
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name, parents: [parentId], mimeType: 'text/plain' })}\r\n`,
      `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n${content}\r\n`,
      `--${boundary}--`
    ].join('');
    return apiJson('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,createdTime,modifiedTime,parents', {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    });
  }

  // Heartbeat touch: bump modifiedTime so lock age = time since the
  // owner last proved it is alive.
  async function touchDriveFile(fileId) {
    if (!fileId) throw new Error('Drive fileId is required');
    return apiJson(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?supportsAllDrives=true&fields=id,name,modifiedTime`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ modifiedTime: new Date().toISOString() })
    });
  }

  // Empty the whole Drive trash (Dec 9, 2026 — published-video
  // cleanup). This is the only trash operation in the repo. It runs
  // once per cleanup pass, only after published files were deleted
  // into it, and only so their bytes stop counting against quota.
  async function emptyTrash() {
    return apiJson('https://www.googleapis.com/drive/v3/files/trash?supportsAllDrives=true', {
      method: 'DELETE'
    });
  }

  function encodeCsv(rows = []) {
    return rows.map(row => (Array.isArray(row) ? row : []).map(cell => {
      const s = String(cell ?? '');
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }).join(',')).join('\n') + '\n';
  }

  function decodeCsv(text = '') {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    const src = String(text || '');
    for (let i = 0; i < src.length; i += 1) {
      const ch = src[i];
      if (inQuotes) {
        if (ch === '"') {
          if (src[i + 1] === '"') { field += '"'; i += 1; }
          else inQuotes = false;
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\r') {
        if (src[i + 1] === '\n') i += 1;
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  }

  function disabledSheetsApi(error) {
    return error.status === 403 && /accessNotConfigured|SERVICE_DISABLED|has not been used|api.*disabled/i
      .test(`${error.code || ''} ${error.message || ''}`);
  }

  async function readSpreadsheetValues({ spreadsheetId, range = 'A1:S', sharedScan = false } = {}) {
    if (!spreadsheetId) throw new Error('spreadsheetId is required');
    // Quota park (Dec 28, 2026): while parked, every sheet read fails
    // fast locally — no network, no quota burn — with a typed
    // transient error callers park/retry on. Scan-class reads share
    // one cached read per spreadsheet+range across passes in the
    // same cycle; claim/lease/verify reads stay fresh (no opt-in).
    sheetsQuota.assertSheetsReadsAllowed();
    if (sharedScan) {
      return sheetsQuota.sharedScanRead(
        `${clientId || ''}\n${spreadsheetId}\n${range}`,
        () => readSpreadsheetValuesUncached({ spreadsheetId, range })
      );
    }
    return readSpreadsheetValuesUncached({ spreadsheetId, range });
  }

  async function readSpreadsheetValuesUncached({ spreadsheetId, range = 'A1:S' } = {}) {
    try {
      const result = await readSpreadsheetValuesRaw({ spreadsheetId, range });
      sheetsQuota.noteSheetsReadSuccess();
      return result;
    } catch (error) {
      if (sheetsQuota.isSheetsQuotaError(error)) {
        const parked = sheetsQuota.noteSheetsQuotaError(error);
        log.warn(`[SheetsQuota] ${parked.message}`);
        throw parked;
      }
      throw error;
    }
  }

  async function readSpreadsheetValuesRaw({ spreadsheetId, range = 'A1:S' } = {}) {
    if ((await sheetsTransportName()) === 'connector') {
      try {
        const values = await connector.valuesGet(spreadsheetId, range);
        return { source: 'sheets_connector', sheetsApiDisabled: false, values };
      } catch (error) {
        // A quota 429 must not fall through to the Sheets API — that
        // is a second read against the same exhausted quota.
        if (sheetsQuota.isSheetsQuotaError(error)) throw error;
        noteConnectorFailure(error, 'read');
        // fall through to Sheets API / CSV below
      }
    }
    // Let just one tab pay for the initial API availability check.
    // A successful native response is never shared between different tabs.
    if (firstSheetRead) await firstSheetRead;
    if (!sheetsApiDisabled) {
      let release;
      if (!nativeConfirmed) firstSheetRead = new Promise(resolve => { release = resolve; });
      try {
        const res = await apiJson(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}`, { noQuotaRetry: true });
        nativeConfirmed = true;
        return { source: 'sheets_api', sheetsApiDisabled: false, values: Array.isArray(res.values) ? res.values : [] };
      } catch (err) {
        if (disabledSheetsApi(err)) rememberDisabled();
        else throw err;
      } finally {
        if (release) { firstSheetRead = null; release(); }
      }
    }
    // CSV export is the production sheet read (Sheets API disabled)
    // and previously had NO retry wrapper — one 30s timeout dropped
    // the whole channel from the scan pass (Dec 19, 2026). It is an
    // idempotent read: retry transient failures like apiJson, and
    // stamp the HTTP status so callers can tell 403 from timeout.
    const values = await withDriveRetry(async () => {
      const res = await authedFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(spreadsheetId)}/export?mimeType=text/csv&supportsAllDrives=true`);
      if (!res.ok) {
        const msg = await res.text();
        throw Object.assign(
          new Error(`Drive CSV export failed (${res.status}): ${msg.slice(0, 200)}`),
          { status: res.status }
        );
      }
      return decodeCsv(await res.text());
    }, {
      ...(discovery ? { maxAttempts: 1 } : {}),
      shouldRetry: error => !sheetsQuota.isSheetsQuotaError(error)
    });
    return { source: 'drive_csv', sheetsApiDisabled: true, values };
  }

  async function writeSpreadsheetValues({ spreadsheetId, rows = [], range = 'A1' } = {}) {
    if (!spreadsheetId) throw new Error('spreadsheetId is required');
    if ((await sheetsTransportName()) === 'connector') {
      try {
        await connector.valuesUpdate(spreadsheetId, range, rows);
        return { source: 'sheets_connector', sheetsApiDisabled: false };
      } catch (error) {
        noteConnectorFailure(error, 'write');
      }
    }
    if (!sheetsApiDisabled && forcedTransport !== 'csv') {
      try {
        await apiJson(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=RAW`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ range, majorDimension: 'ROWS', values: rows })
        });
        return { source: 'sheets_api', sheetsApiDisabled: false };
      } catch (err) {
        if (disabledSheetsApi(err)) rememberDisabled();
        else throw err;
      }
    }
    // LAST RESORT (F1): CSV whole-sheet rewrite. Loud every time —
    // this is the write that can erase another worker's claim.
    log.warn(`[SheetsTransport] CSV WHOLE-SHEET WRITE to spreadsheet ${String(spreadsheetId).slice(0, 8)}… (${rows.length} rows) — duplication risk: a concurrent worker's claim/progress can be erased. Connect Google Sheets connector / enable Sheets API.`);
    const boundary = `vidzeo_muse_sheet_${crypto.randomBytes(6).toString('hex')}`;
    // PATCH an existing spreadsheet by ID. Updating progress must never
    // rename a Shorts sheet to the Long queue name.
    const metaJson = JSON.stringify({ mimeType: SPREADSHEET_MIME });
    const csvText = encodeCsv(rows);
    const body = [
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaJson}\r\n`,
      `--${boundary}\r\nContent-Type: text/csv; charset=UTF-8\r\n\r\n${csvText}\r\n`,
      `--${boundary}--`
    ].join('');
    await apiJson(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(spreadsheetId)}?uploadType=multipart&supportsAllDrives=true`, {
      method: 'PATCH',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    });
    return { source: 'drive_csv', sheetsApiDisabled: true };
  }

  /**
   * Update ONE sheet row by its 1-based row number (Sheets API
   * values.update, range A{row}:P{row}).
   *
   * This is the multi-worker-safe write (Nov 30, 2026 — QUEUE +
   * RESILIENCE): it touches only that row, so a concurrent worker's
   * claim/progress on another row can never be clobbered by a
   * whole-sheet rewrite. Returns { ok: true, source } or
   * { ok: false, reason: 'sheets_api_disabled' } when only the CSV
   * fallback is available — callers then fall back to the whole-sheet
   * write (the CSV path cannot update a single row).
   */
  async function updateSheetRowValues({ spreadsheetId, rowNumber, row } = {}) {
    if (!spreadsheetId || !Number.isFinite(Number(rowNumber)) || Number(rowNumber) < 1 || !row) {
      throw new Error('spreadsheetId, rowNumber and row are required for a row update');
    }
    const values = [serializeSheetRows([row])[1].slice(0, 16)]; // drop the header row
    const range = `A${rowNumber}:P${rowNumber}`;
    if ((await sheetsTransportName()) === 'connector') {
      try {
        await connector.valuesUpdate(spreadsheetId, range, values);
        return { ok: true, source: 'sheets_connector' };
      } catch (error) {
        noteConnectorFailure(error, 'row update');
        if (sheetsApiDisabled) return { ok: false, reason: 'sheets_api_disabled' };
      }
    }
    if (sheetsApiDisabled || forcedTransport === 'csv') return { ok: false, reason: 'sheets_api_disabled' };
    try {
      await apiJson(`https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(range)}?valueInputOption=RAW`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ range, majorDimension: 'ROWS', values })
      });
      return { ok: true, source: 'sheets_api' };
    } catch (err) {
      if (disabledSheetsApi(err)) {
        rememberDisabled();
        return { ok: false, reason: 'sheets_api_disabled' };
      }
      throw err;
    }
  }

  // Conditional single-cell reservation before writing the full lease. A
  // competing worker that read the same status gets zero replacements.
  const tabIds = new Map();
  async function reserveStatus({ spreadsheetId, rowNumber, expected, token }) {
    if ((await sheetsTransportName()) === 'connector') {
      try {
        return await connector.reserveStatus({ spreadsheetId, rowNumber, expected, token });
      } catch (error) {
        noteConnectorFailure(error, 'reservation');
        if (sheetsApiDisabled) {
          log.warn('[SheetsTransport] Claim reservation unavailable (connector failed, Sheets API disabled) — claiming without conditional reservation, CSV duplication risk');
          return null;
        }
      }
    }
    if (sheetsApiDisabled || forcedTransport === 'csv') {
      log.warn('[SheetsTransport] Claim reservation unavailable (CSV transport) — claiming without conditional reservation, duplication risk');
      return null;
    }
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}`;
    if (!tabIds.has(spreadsheetId)) {
      const meta = await apiJson(`${url}?fields=sheets(properties(sheetId))`);
      const id = meta?.sheets?.[0]?.properties?.sheetId;
      if (!Number.isInteger(id)) throw new Error('Cannot identify queue sheet tab');
      tabIds.set(spreadsheetId, id);
    }
    const range = { sheetId: tabIds.get(spreadsheetId), startRowIndex: rowNumber - 1,
      endRowIndex: rowNumber, startColumnIndex: 2, endColumnIndex: 3 };
    const result = await apiJson(`${url}:batchUpdate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [{ findReplace: {
        range, find: expected, replacement: token, matchEntireCell: true, matchCase: true
      } }] })
    });
    return result.replies?.[0]?.findReplace?.occurrencesChanged === 1;
  }

  // Bounded pass. Resume the saved master at the acknowledged offset.
  async function uploadFileResumable({ parentId, name, filePath, mimeType = 'video/mp4', appProperties = {}, onProgress, sessionFile = '', signal = null, maxTransientAttempts = null, retryBaseMs = 1000 } = {}) {
    if (!parentId) throw new Error('Target Google Drive Videos folder ID is required');
    if (!name) throw new Error('Target Drive file name is required');
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) throw new Error(`Video file is missing or empty: ${filePath}`);
    const totalBytes = stat.size;
    const envCap = Number(process.env.MUSE_DRIVE_UPLOAD_MAX_ATTEMPTS);
    const attemptCap = Math.min(3, Math.max(1, Number(maxTransientAttempts) || envCap || 3));
    const retryOpts = {
      maxAttempts: attemptCap,
      baseMs: Math.max(1, Number(retryBaseMs) || 1000),
      maxMs: 60_000,
      signal,
      onRetry: ({ attempt, delayMs, error }) => log.warn(`[DriveUpload] "${name}" transient failure (${error.message}); retry ${attempt} in ${Math.round(delayMs / 1000)}s — upload continues, master is never abandoned`)
    };
    const retryUpload = (fn) => withDriveRetry(fn, retryOpts);
    const transientStatusError = (status, what, text = '') => Object.assign(
      new Error(`Drive ${what} failed (${status})${text ? ': ' + text.slice(0, 200) : ''}`), { status });

    // Resumable-upload session sidecar: survives reboot/network drop,
    // resumes from the server's byte offset, never re-renders.
    const readSession = () => {
      try {
        if (!sessionFile) return null;
        const saved = JSON.parse(fs.readFileSync(sessionFile, 'utf8'));
        if (saved && saved.uploadUri && saved.name === name && Number(saved.totalBytes) === totalBytes && (!saved.parentId || saved.parentId === parentId)) return saved;
        return null;
      } catch { return null; }
    };
    const writeSession = (session) => {
      if (!sessionFile) return;
      try {
        fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
        const tmp = `${sessionFile}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8');
        fs.renameSync(tmp, sessionFile);
      } catch { /* session persistence is best-effort; the upload still proceeds */ }
    };
    const clearSession = () => {
      if (!sessionFile) return;
      try { fs.unlinkSync(sessionFile); } catch { /* already gone */ }
    };

    const findExactMatch = async () => {
      const existing = await retryUpload(() => findByQuery({ parentId, name }));
      return existing.find(f => !f.trashed && Array.isArray(f.parents) && f.parents.includes(parentId)) || null;
    };
    // Duplicate guard: exact name + exact size already in the target
    // folder = adopt that receipt, never re-upload the same bytes.
    const adoptIfPresent = async () => {
      const match = await findExactMatch();
      if (match && Number(match.size) === totalBytes) {
        const verified = await retryUpload(() => getFile(match.id));
        if (verified && !verified.trashed && Array.isArray(verified.parents)
          && verified.parents.includes(parentId) && Number(verified.size) === totalBytes) {
          clearSession();
          log.info(`[DriveUpload] "${name}" already in Drive at exact size — adopting receipt ${verified.id}, no re-upload`);
          return { ...verified, webViewLink: verified.webViewLink || `https://drive.google.com/file/d/${verified.id}/view` };
        }
      }
      return null;
    };
    const adopted = await adoptIfPresent();
    if (adopted) return adopted;

    let uploadUri = null;
    let offset = 0;

    const querySessionOffset = async (uri) => {
      const statusRes = await retryUpload(async () => {
        const res = await fetchWithTimeout(uri, {
          method: 'PUT',
          headers: { 'Content-Type': mimeType, 'Content-Length': '0', 'Content-Range': `bytes */${totalBytes}` },
          body: '',
          signal
        });
        if (TRANSIENT_DRIVE_STATUSES.has(res.status)) throw transientStatusError(res.status, 'resumable upload status query');
        return res;
      });
      if (statusRes.status === 308) {
        const range = statusRes.headers.get('range') || '';
        const m = range.match(/bytes=0-(\d+)/);
        return { state: 'incomplete', offset: m ? Number(m[1]) + 1 : 0 };
      }
      if ([404, 410].includes(statusRes.status)) return { state: 'expired', offset: 0 };
      // 411 on the zero-body status query: the egress proxy strips
      // Content-Length: 0, so Google demands a length the request
      // already declared (SW007, Dec 29 2026: 604/682 MB uploaded,
      // then every recovery retry 411'd on the saved session and
      // parked 30 min, forever — the fresh-session path was never
      // reached). The query can never succeed through this proxy,
      // so treat the saved session as unusable and re-initialise a
      // fresh resumable session, exactly like an expired one. Chunk
      // PUTs carry a real Content-Length and are unaffected.
      if (statusRes.status === 411) {
        log.warn('[DriveUpload] Status query rejected 411 (zero-length body stripped in transit) — treating saved session as unusable, re-initialising fresh');
        return { state: 'expired', offset: 0 };
      }
      if (statusRes.ok) {
        const done = JSON.parse(await statusRes.text());
        if (done?.id) {
          const verified = await retryUpload(() => getFile(done.id));
          if (verified && !verified.trashed && Array.isArray(verified.parents) && verified.parents.includes(parentId) && Number(verified.size) === totalBytes) {
            return { state: 'complete', file: verified };
          }
        }
        throw new Error('Drive reported completion without a verified parent and byte count');
      }
      throw transientStatusError(statusRes.status, 'resumable upload status query');
    };

    const initSession = async () => {
      const exactMatch = await findExactMatch();
      if (exactMatch && Number(exactMatch.size) === totalBytes) {
        const again = await adoptIfPresent();
        if (again) return { adopted: again };
      }
      // Quota gate before init: a full Drive parks (terminal here),
      // never hot-retries. Failed quota read fails open; init 403
      // quota is tagged the same way.
      const existingBytes = exactMatch ? Number(exactMatch.size) || 0 : 0;
      const neededBytes = Math.max(0, totalBytes - existingBytes);
      const quota = await getDriveQuota().catch(() => null);
      if (quota && Number.isFinite(quota.freeBytes) && quota.freeBytes < neededBytes) {
        const err = new Error(`Drive quota exceeded: need ${neededBytes} bytes, ${quota.freeBytes} bytes free (limit ${quota.limitBytes}, used ${quota.usageBytes})`);
        err.code = DRIVE_QUOTA_EXCEEDED;
        err.status = 403;
        err.quota = { ...quota, neededBytes };
        throw err;
      }
      const initUrl = exactMatch
        ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(exactMatch.id)}?uploadType=resumable&supportsAllDrives=true`
        : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true';
      const initRes = await retryUpload(async () => {
        const res = await authedFetch(initUrl, {
          method: exactMatch ? 'PATCH' : 'POST',
          headers: {
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': mimeType,
            'X-Upload-Content-Length': String(totalBytes)
          },
          body: JSON.stringify(exactMatch ? { name, appProperties } : { name, parents: [parentId], appProperties }),
          signal
        });
        if (TRANSIENT_DRIVE_STATUSES.has(res.status)) throw transientStatusError(res.status, 'resumable init');
        return res;
      });
      if (!initRes.ok) {
        const initText = (await initRes.text()).slice(0, 200);
        if (initRes.status === 403 && QUOTA_MESSAGE_RE.test(initText)) {
          const freshQuota = await getDriveQuota().catch(() => null);
          const err = new Error(`Drive quota exceeded at resumable init (403): ${initText}`);
          err.code = DRIVE_QUOTA_EXCEEDED;
          err.status = 403;
          err.quota = { ...(freshQuota || { limitBytes: null, usageBytes: 0, freeBytes: 0 }), neededBytes };
          throw err;
        }
        throw transientStatusError(initRes.status, 'resumable init', initText);
      }
      const uri = initRes.headers.get('location');
      if (!uri) throw Object.assign(new Error('Google Drive resumable upload did not return a Location header'), { status: 503 });
      writeSession({ uploadUri: uri, parentId, name, totalBytes, uploadedBytes: 0, updatedAt: new Date().toISOString() });
      return { uploadUri: uri };
    };

    const savedSession = readSession();
    if (savedSession) {
      const status = await querySessionOffset(savedSession.uploadUri);
      if (status.state === 'complete') {
        clearSession();
        return { ...status.file, webViewLink: status.file.webViewLink || `https://drive.google.com/file/d/${status.file.id}/view` };
      }
      if (status.state === 'incomplete') {
        uploadUri = savedSession.uploadUri;
        offset = Math.min(status.offset, totalBytes);
        log.info(`Drive upload resuming "${name}" from byte ${offset}/${totalBytes} (interrupted session)`);
      } else {
        log.warn(`[DriveUpload] Saved session for "${name}" expired — re-initialising a fresh resumable session`);
        clearSession();
      }
    }
    if (!uploadUri) {
      const init = await initSession();
      if (init.adopted) return init.adopted;
      uploadUri = init.uploadUri;
      offset = 0;
    }

    const CHUNK = 8 * 1024 * 1024;
    let expiredSessions = 0, stalled = 0;
    function checkExpiryLimit() {
      if (++expiredSessions >= attemptCap) throw transientStatusError(503,'repeated session expiry');
    }
    const fd = fs.openSync(filePath, 'r');
    let uploaded = null;
    try {
      while (offset < totalBytes) {
        if (signal?.aborted) throw signal.reason || new Error('Drive upload cancelled');
        const len = Math.min(CHUNK, totalBytes - offset);
        const buf = Buffer.allocUnsafe(len);
        const read = fs.readSync(fd, buf, 0, len, offset);
        const slice = read === len ? buf : buf.subarray(0, read);
        const end = offset + slice.length - 1;
        let putRes;
        try {
          putRes = await retryUpload(async attempt => {
            if (attempt) {
              const status = await querySessionOffset(uploadUri);
              if (status.state === 'complete') return {reconciled:status.file};
              if (status.state === 'expired') return {status:410};
              if (status.offset !== offset) return {resume:status.offset};
            }
            const res = await fetchWithTimeout(uploadUri, {
              method: 'PUT',
              headers: {
                'Content-Type': mimeType,
                'Content-Length': String(slice.length),
                'Content-Range': `bytes ${offset}-${end}/${totalBytes}`
              },
              body: slice,
              signal
            }, CHUNK_TIMEOUT_MS);
            if (TRANSIENT_DRIVE_STATUSES.has(res.status)) throw transientStatusError(res.status, 'upload chunk');
            return res;
          });
        } catch (error) {
          // A chunk that failed after the retry ladder (bounded test
          // cap) or an abort: before giving up, ask the server what
          // it holds — if it advanced, continue from there instead
          // of failing the delivery.
          if (signal?.aborted || isDriveQuotaError(error) || !isTransientDriveError(error)) throw error;
          const status = await querySessionOffset(uploadUri).catch(() => null);
          if (status?.state === 'complete') { uploaded = status.file; offset = totalBytes; break; }
          if (status?.state === 'incomplete' && status.offset > offset) {
            offset = Math.min(status.offset, totalBytes);
            writeSession({ uploadUri, parentId, name, totalBytes, uploadedBytes: offset, updatedAt: new Date().toISOString() });
            continue;
          }
          throw error;
        }
        if (putRes.reconciled) { uploaded = putRes.reconciled; break; }
        if (putRes.resume !== undefined) {
          if (!(putRes.resume > offset && putRes.resume < totalBytes)) throw transientStatusError(503,'unconfirmed server offset');
          offset = putRes.resume;
          writeSession({ uploadUri, parentId, name, totalBytes, uploadedBytes: offset, updatedAt: new Date().toISOString() });
          continue;
        }
        if (putRes.status === 308) {
          const range = putRes.headers.get('range') || '';
          const m = range.match(/bytes=0-(\d+)/);
          const nextOffset = m ? Number(m[1]) + 1 : 0;
          if (nextOffset <= offset || nextOffset > end + 1) {
            // Offset did not advance as reported: re-query the
            // server truth; if still stuck, treat as transient and
            // retry the same range after backoff — never abandon.
            const status = await querySessionOffset(uploadUri);
            if (status.state === 'complete') { uploaded = status.file; offset = totalBytes; break; }
            if (status.state === 'expired') {
              log.warn(`[DriveUpload] Session for "${name}" expired mid-upload — re-initialising`);
              checkExpiryLimit();
              clearSession();
              const init = await initSession();
              if (init.adopted) return init.adopted;
              uploadUri = init.uploadUri;
              offset = 0;
              continue;
            }
            if (status.offset > offset) { offset = Math.min(status.offset, totalBytes); continue; }
            if (++stalled >= attemptCap) throw transientStatusError(503,'resumable session made no progress');
            await sleepMs(driveRetryDelayMs(stalled-1, { baseMs: retryOpts.baseMs, maxMs: 60_000 }));
            continue;
          }
          stalled = 0;
          offset = nextOffset;
          writeSession({ uploadUri, parentId, name, totalBytes, uploadedBytes: offset, updatedAt: new Date().toISOString() });
          onProgress?.({ uploadedBytes: offset, totalBytes, percent: Math.round((offset / totalBytes) * 100) });
          continue;
        }
        if ([404, 410].includes(putRes.status)) {
          // Expired resumable session mid-upload: re-init and
          // continue from byte 0 of the new session. The master is
          // never abandoned for a session expiry.
          log.warn(`[DriveUpload] Session for "${name}" expired mid-upload (${putRes.status}) — re-initialising a fresh resumable session`);
          checkExpiryLimit();
          clearSession();
          const init = await initSession();
          if (init.adopted) return init.adopted;
          uploadUri = init.uploadUri;
          offset = 0;
          continue;
        }
        const putText = await putRes.text();
        if (!putRes.ok) {
          const err = transientStatusError(putRes.status, 'upload chunk', putText);
          if (putRes.status === 403 && QUOTA_MESSAGE_RE.test(putText)) {
            const freshQuota = await getDriveQuota().catch(() => null);
            err.code = DRIVE_QUOTA_EXCEEDED;
            err.quota = { ...(freshQuota || { limitBytes: null, usageBytes: 0, freeBytes: 0 }), neededBytes: totalBytes - offset };
          }
          throw err;
        }
        uploaded = JSON.parse(putText);
        offset = totalBytes;
        onProgress?.({ uploadedBytes: totalBytes, totalBytes, percent: 100 });
      }
    } finally {
      fs.closeSync(fd);
    }
    if (!uploaded?.id) throw new Error('Google Drive upload completed without returning a file ID');
    const verified = await retryUpload(() => getFile(uploaded.id));
    if (!verified || verified.trashed || !Array.isArray(verified.parents) || !verified.parents.includes(parentId) || !(Number(verified.size) === totalBytes)) {
      throw new Error('Uploaded Drive video failed post-upload parent/size verification');
    }
    clearSession();
    return {
      ...verified,
      webViewLink: verified.webViewLink || `https://drive.google.com/file/d/${verified.id}/view`
    };
  }
  return {
    verifyToken,
    getDriveQuota,
    getFile,
    listFiles,
    findByQuery,
    createFolder,
    createTextFile,
    touchDriveFile,
    deleteDriveFile,
    emptyTrash,
    readSpreadsheetValues,
    writeSpreadsheetValues,
    updateSheetRowValues,
    reserveStatus,
    sheetsTransportName,
    uploadFileResumable
  };
}

function parseSheetRows(values = []) {
  if (!Array.isArray(values) || !values.length) return { headers: TITLE_SHEET_HEADERS, rows: [] };
  const firstRow = Array.isArray(values[0]) ? values[0].map(v => String(v ?? '').trim()) : [];
  const headerKeys = firstRow.map(h => h.toLowerCase());
  const looksLikeHeader = headerKeys.includes('title') || headerKeys.includes('task id');
  const headers = looksLikeHeader ? firstRow : TITLE_SHEET_HEADERS;
  const start = looksLikeHeader ? 1 : 0;

  const findCol = (aliases, fallbackIdx) => {
    for (const a of aliases) {
      const i = headerKeys.indexOf(a);
      if (i !== -1) return i;
    }
    return fallbackIdx;
  };

  const idx = {
    taskId: findCol(['task id', 'task_id', 'taskid'], 0),
    title: findCol(['title', 'video title'], 1),
    status: findCol(['status'], 2),
    worker: findCol(['assigned worker', 'worker'], 3),
    claimTime: findCol(['claim time', 'started at'], 4),
    leaseExpiry: findCol(['lease expiry'], 5),
    attempts: findCol(['attempts'], 6),
    videoLink: findCol(['video link', 'video_link', 'drive link'], 7),
    error: findCol(['error'], 8),
    completedAt: findCol(['completed at'], 9),
    date: findCol(['scheduled date', 'date'], 10),
    description: findCol(['description', 'notes'], 11),
    category: findCol(['category'], 12),
    museAction: findCol(['muse action', 'action'], 13),
    youtubeUrl: findCol(['youtube url', 'youtube link'], 14),
    progress: findCol(['worker progress', 'progress'], 15),
    durationMinutes: findCol(['duration minutes'], 16),
    voice: findCol(['voice'], 17),
    productionEngine: findCol(['production engine'], 18)
  };

  const rows = [];
  for (let i = start; i < values.length; i += 1) {
    const r = Array.isArray(values[i]) ? values[i] : [];
    const cell = col => (col >= 0 && col < r.length ? String(r[col] ?? '').trim() : '');
    const taskId = cell(idx.taskId);
    const title = cell(idx.title);
    if (!taskId && !title) continue;
    rows.push({
      rowNumber: i + 1,
      taskId,
      title,
      status: cell(idx.status),
      worker: cell(idx.worker),
      claimTime: cell(idx.claimTime),
      leaseExpiry: cell(idx.leaseExpiry),
      attempts: cell(idx.attempts),
      videoLink: cell(idx.videoLink),
      error: cell(idx.error),
      completedAt: cell(idx.completedAt),
      date: cell(idx.date),
      description: cell(idx.description),
      category: cell(idx.category),
      museAction: cell(idx.museAction),
      youtubeUrl: cell(idx.youtubeUrl),
      progress: cell(idx.progress),
      durationMinutes: cell(idx.durationMinutes),
      voice: cell(idx.voice),
      productionEngine: cell(idx.productionEngine)
    });
  }
  return { headers, rows };
}

function serializeSheetRows(rows = []) {
  const out = [TITLE_SHEET_HEADERS];
  for (const r of rows) {
    out.push([
      r.taskId || '',
      r.title || '',
      r.status || 'planned',
      r.worker || '',
      r.claimTime || '',
      r.leaseExpiry || '',
      r.attempts != null && r.attempts !== '' ? String(r.attempts) : '',
      r.videoLink || '',
      r.error || '',
      r.completedAt || '',
      r.date || '',
      r.description || '',
      r.category || '',
      r.museAction || '',
      r.youtubeUrl || '',
      r.progress || '',
      r.durationMinutes || '', r.voice || '', r.productionEngine || ''
    ]);
  }
  return out;
}

function normalizeDedupTitle(title) {
  return String(title || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasCompletedEvidence(row = {}) {
  const ytUrl = (String(row.youtubeUrl || '').match(YOUTUBE_URL_RE) || String(row.description || '').match(YOUTUBE_URL_RE) || [])[0] || '';
  if (ytUrl) return true;
  if (extractDriveId(row.videoLink)) return true;
  if (String(row.completedAt || '').trim()) return true;
  return false;
}

function classifySheetRow(row, mp4ByTaskId = new Map(), nowMs = Date.now()) {
  const taskIdUpper = String(row.taskId || '').trim().toUpperCase();
  const catUpper = String(row.category || '').trim().toUpperCase();
  const statusUpper = String(row.status || '').trim().toUpperCase();
  const ytUrl = (String(row.youtubeUrl || '').match(YOUTUBE_URL_RE) || String(row.description || '').match(YOUTUBE_URL_RE) || [])[0] || '';
  const mp4File = (taskIdUpper && mp4ByTaskId.get(taskIdUpper)) || null;
  const linkId = extractDriveId(row.videoLink);
  const completedStamp = Boolean(String(row.completedAt || '').trim());

  if (ytUrl || catUpper === 'PUBLISHED' || ['PUBLISHED', 'DONE'].includes(statusUpper)) {
    return { category: 'PUBLISHED', museAction: 'SKIP_PUBLISHED', pickable: false, needsRepair: false };
  }
  if (catUpper === 'ARCHIVED' || statusUpper === 'ARCHIVED') {
    return { category: 'ARCHIVED', museAction: 'SKIP_ARCHIVED', pickable: false, needsRepair: false };
  }
  // Idempotency invariant: any row with durable completion evidence (a Drive
  // videoLink or completedAt stamp) is already processed and MUST NEVER be
  // re-claimed by an idle worker, even if its status text drifted.
  if (!mp4File && (linkId || completedStamp) && !['QUEUED'].includes(statusUpper)) {
    return {
      category: 'COMPLETED',
      museAction: 'SKIP_READY_IN_DRIVE',
      pickable: false,
      needsRepair: false,
      missingVideo: Boolean(linkId && !mp4File)
    };
  }
  if ((linkId || completedStamp) && ['QUEUED', 'UNCOMPLETED', 'PLANNED', 'PENDING'].includes(statusUpper)) {
    return {
      category: 'COMPLETED',
      museAction: 'SKIP_READY_IN_DRIVE',
      pickable: false,
      needsRepair: false,
      alreadyProcessed: true
    };
  }
  const reservation = /^CLAIMING-(\d+)-/.exec(statusUpper);
  if (reservation && !mp4File) {
    return Number(reservation[1]) > nowMs
      ? { category: 'IN_PROGRESS', museAction: 'SKIP_RUNNING', pickable: false, needsRepair: false }
      : { category: 'UNCOMPLETED', museAction: 'RETRY_UNCOMPLETED', pickable: true, needsRepair: false };
  }
  if (row.museAction === 'CMS_OWNED') {
    // Sheet-claim fix (Dec 12, 2026): CMS_OWNED used to be permanently
    // unpickable offline — checked before any lease logic — so when
    // the CMS died, every job it had claimed sat in the sheet forever
    // and no worker would touch it (the seven waiting jobs). The
    // sheet is the source of truth: a CMS_OWNED row whose lease has
    // EXPIRED (or whose claimTime is older than a whole lease window)
    // is held by nobody and falls through to the normal
    // classification below, where the strict claim (fresh re-read +
    // nonce handshake) governs. A live lease, a fresh claimTime, or
    // no timing evidence at all still means hands off — never steal.
    const leaseMs = row.leaseExpiry ? Date.parse(row.leaseExpiry) : NaN;
    const claimMs = row.claimTime ? Date.parse(row.claimTime) : NaN;
    const leaseExpired = Number.isFinite(leaseMs) && leaseMs <= nowMs;
    const claimStale = !Number.isFinite(leaseMs)
      && Number.isFinite(claimMs) && nowMs - claimMs >= DEFAULT_LEASE_MS;
    if (!leaseExpired && !claimStale) {
      return { category: 'IN_PROGRESS', museAction: 'CMS_OWNED', pickable: false, needsRepair: false };
    }
    // Expired/stale: fall through. Status PROCESSING/IN_PROGRESS
    // classifies UNCOMPLETED (retryable) below; a QUEUED row stays
    // QUEUED-priority; an mp4 already in Drive still wins.
  }
  if (mp4File) {
    const alreadyTagged = (catUpper === 'COMPLETED' || ['COMPLETED', 'READY_TO_UPLOAD'].includes(statusUpper)) && linkId === mp4File.id;
    return {
      category: 'COMPLETED',
      museAction: 'SKIP_READY_IN_DRIVE',
      pickable: false,
      needsRepair: !alreadyTagged,
      videoFile: mp4File
    };
  }
  if (catUpper === 'COMPLETED' || ['COMPLETED', 'READY_TO_UPLOAD', 'COMPLETE'].includes(statusUpper)) {
    // Terminal state invariant: NEVER auto-demote a COMPLETED / READY_TO_UPLOAD
    // row back to UNCOMPLETED/pickable just because the MP4 is absent from a
    // single Drive folder listing (file may be moved, deleted after upload, or
    // temporarily unlisted). Only an explicit operator re-queue resets it.
    return {
      category: 'COMPLETED',
      museAction: 'SKIP_READY_IN_DRIVE',
      pickable: false,
      needsRepair: false,
      missingVideo: true
    };
  }
  if (catUpper === 'IN_PROGRESS' || ['IN_PROGRESS', 'ASSIGNED', 'PROCESSING', 'UPLOADING TO DRIVE', 'CLAIMED', 'RUNNING'].includes(statusUpper)) {
    const leaseMs = row.leaseExpiry ? Date.parse(row.leaseExpiry) : NaN;
    if (Number.isFinite(leaseMs) && leaseMs > nowMs) {
      return { category: 'IN_PROGRESS', museAction: 'SKIP_RUNNING', pickable: false, needsRepair: false };
    }
    if (Number.isFinite(leaseMs)) {
      // Parseable lease, already expired -> retryable (unchanged).
      return { category: 'UNCOMPLETED', museAction: 'RETRY_UNCOMPLETED', pickable: true, needsRepair: true, expiredLease: true };
    }
    // Blank/unparseable lease (Drive-fallback-loud fix, Dec 7, 2026):
    // a claim in flight has a fresh claimTime even before the lease is
    // stamped — do not steal it. But a row with NO claimTime, or a
    // claimTime older than a whole lease window, is held by nobody:
    // demote it to retryable instead of SKIP_RUNNING forever. (Live
    // queue had 7 such rows — VE010/VE006/VE011/VE001/VE030/VE031/
    // TC033 — that no worker would ever retry.)
    const claimMs = row.claimTime ? Date.parse(row.claimTime) : NaN;
    if (Number.isFinite(claimMs) && nowMs - claimMs < DEFAULT_LEASE_MS) {
      return { category: 'IN_PROGRESS', museAction: 'SKIP_RUNNING', pickable: false, needsRepair: false };
    }
    return { category: 'UNCOMPLETED', museAction: 'RETRY_UNCOMPLETED', pickable: true, needsRepair: true, expiredLease: true, blankLease: true };
  }
  if (catUpper === 'UNCOMPLETED' || ['UNCOMPLETED', 'FAILED', 'ERROR', 'INTERRUPTED'].includes(statusUpper)) {
    return { category: 'UNCOMPLETED', museAction: 'RETRY_UNCOMPLETED', pickable: true, needsRepair: false };
  }
  return {
    category: 'PENDING',
    museAction: 'PICK_NEXT',
    queuedPriority: statusUpper === 'QUEUED',
    pickable: true,
    needsRepair: false
  };
}

async function resolveChannelTargetUncached(drive, { rootFolderId = '', channelName = '', channelFolderId = '', videosFolderId = '', titlesSheetId = '', videoMode = 'long', createMissingFolder = true } = {}) {
  const mode = String(videoMode || '').trim().toLowerCase() === 'shorts' ? 'shorts' : 'long';
  const expectedVideosFolderName = mode === 'shorts' ? SHORTS_VIDEOS_FOLDER_NAME : VIDEOS_FOLDER_NAME;
  const expectedSheetName = mode === 'shorts' ? SHORTS_TITLES_SHEET_NAME : TITLES_SHEET_NAME;
  let channelFolder = null;
  if (channelFolderId) {
    const cf = await drive.getFile(channelFolderId);
    if (!cf || cf.trashed || cf.mimeType !== FOLDER_MIME) {
      throw new Error(`Configured Drive channel folder "${channelFolderId}" is missing or invalid.`);
    }
    if (rootFolderId && Array.isArray(cf.parents) && cf.parents.length && !cf.parents.includes(rootFolderId)) {
      throw new Error(`Drive channel folder "${cf.name}" is outside the configured Channels root folder "${rootFolderId}".`);
    }
    channelFolder = cf;
  } else if (rootFolderId && channelName) {
    const matches = await drive.findByQuery({ parentId: rootFolderId, name: channelName, mimeType: FOLDER_MIME });
    const exact = matches.filter(f => !f.trashed && Array.isArray(f.parents) && f.parents.includes(rootFolderId));
    if (exact.length === 0) throw new Error(`No folder named "${channelName}" found inside Google Drive root "${rootFolderId}".`);
    if (exact.length > 1) throw new Error(`Multiple folders named "${channelName}" exist inside root "${rootFolderId}" — resolve duplicate folders first.`);
    channelFolder = exact[0];
  } else {
    throw new Error('Cannot verify Google Drive channel destination: channelFolderId or (rootFolderId + channelName) is required.');
  }

  let resolvedVideos = null;
  let legacyVideosFolder = null;
  if (videosFolderId) {
    const vf = await drive.getFile(videosFolderId).catch(() => null);
    if (vf && !vf.trashed && vf.mimeType === FOLDER_MIME && (!Array.isArray(vf.parents) || vf.parents.includes(channelFolder.id))) {
      // A configured folder only routes saves when its name matches the
      // mode folder. A legacy 'Videos' id (old configs/claims) becomes
      // the read-only fallback; a wrong-mode folder is ignored so a
      // short can never land in Longs (or the reverse).
      if (vf.name === expectedVideosFolderName) resolvedVideos = vf;
      else if (mode === 'long' && vf.name === LEGACY_VIDEOS_FOLDER_NAME) legacyVideosFolder = vf;
    }
  }
  if (!resolvedVideos) {
    const vMatches = await drive.findByQuery({ parentId: channelFolder.id, name: expectedVideosFolderName, mimeType: FOLDER_MIME });
    const valid = vMatches.filter(f => !f.trashed && Array.isArray(f.parents) && f.parents.includes(channelFolder.id));
    if (valid.length > 1) throw new Error(`Multiple "${expectedVideosFolderName}" folders inside channel "${channelFolder.name}" (${valid.length}) — resolve duplicate folders first; refusing to pick one silently.`);
    if (valid.length === 1) resolvedVideos = valid[0];
    else if (createMissingFolder && typeof drive.createFolder === 'function') {
      // Creation happens only on a save path, never during read-only
      // queue scans.
      resolvedVideos = await drive.createFolder({ name: expectedVideosFolderName, parentId: channelFolder.id });
    }
    // Missing + read-only: fall through to the legacy lookup below;
    // legacy 'Videos' then serves reads/dedupe until the first save
    // creates the mode folder.
  }
  if (mode === 'long' && !legacyVideosFolder) {
    const legacyMatches = await drive.findByQuery({ parentId: channelFolder.id, name: LEGACY_VIDEOS_FOLDER_NAME, mimeType: FOLDER_MIME }).catch(() => []);
    const legacyValid = legacyMatches.filter(f => !f.trashed && Array.isArray(f.parents) && f.parents.includes(channelFolder.id));
    if (legacyValid.length > 1) throw new Error(`Multiple legacy "${LEGACY_VIDEOS_FOLDER_NAME}" folders inside channel "${channelFolder.name}" (${legacyValid.length}) — resolve duplicate folders first.`);
    legacyVideosFolder = legacyValid[0] || null;
  }
  if (!resolvedVideos) {
    if (legacyVideosFolder) resolvedVideos = legacyVideosFolder;
    else throw new Error(`Channel "${channelFolder.name}" has no "${expectedVideosFolderName}" folder${mode === 'long' ? ` and no legacy "${LEGACY_VIDEOS_FOLDER_NAME}" folder` : ''}.`);
  }

  let resolvedSheet = null;
  if (titlesSheetId) {
    try {
      const sf = await drive.getFile(titlesSheetId);
      if (sf && !sf.trashed && sf.mimeType === SPREADSHEET_MIME && (!Array.isArray(sf.parents) || sf.parents.includes(channelFolder.id))) {
        resolvedSheet = sf;
      }
    } catch {}
  }
  if (!resolvedSheet) {
    const sMatches = await drive.findByQuery({ parentId: channelFolder.id, name: expectedSheetName, mimeType: SPREADSHEET_MIME });
    const valid = sMatches.filter(f => !f.trashed && Array.isArray(f.parents) && f.parents.includes(channelFolder.id));
    if (valid.length > 1) throw new Error(`Ambiguous queue sheet in channel "${channelFolder.name}"`);
    if (valid.length === 1) resolvedSheet = valid[0];
  }

  return {
    videoMode: mode,
    sheetName: expectedSheetName,
    videosFolderName: expectedVideosFolderName,
    channelFolder,
    videosFolder: resolvedVideos,
    legacyVideosFolder,
    destinationLabel: `${channelFolder.name}/${expectedVideosFolderName}`,
    sheetFile: resolvedSheet
  };
}

async function resolveChannelTarget(drive, { rootFolderId = '', channelName = '', channelFolderId = '', videosFolderId = '', titlesSheetId = '', videoMode = 'long', createMissingFolder = true } = {}) {
  const mode = String(videoMode || '').trim().toLowerCase() === 'shorts' ? 'shorts' : 'long';
  const key = JSON.stringify([rootFolderId, channelName, channelFolderId, videosFolderId, titlesSheetId, mode, createMissingFolder]);
  const now = Date.now();
  let perDrive = channelTargetCache.get(drive);
  if (perDrive) {
    const hit = perDrive.get(key);
    if (hit && now < hit.expiresAt) return hit.result;
  }
  const result = await resolveChannelTargetUncached(drive, {
    rootFolderId, channelName, channelFolderId, videosFolderId, titlesSheetId, videoMode: mode, createMissingFolder
  });
  if (!perDrive) {
    perDrive = new Map();
    channelTargetCache.set(drive, perDrive);
  }
  perDrive.set(key, { result, expiresAt: Date.now() + DRIVE_CACHE_TTL_MS });
  return result;
}

function indexVideosMp4(files = []) {
  const byTaskId = new Map();
  for (const f of files) {
    if (!f || f.trashed || !(Number(f.size) > 0)) continue;
    if (!/\.mp4$/i.test(f.name || '') && !/^video\/mp4$/i.test(f.mimeType || '')) continue;
    // appProperties.vidzeoTaskId is authoritative; the filename parse
    // understands both the current "<Title> - <TaskID>.mp4" form and the
    // legacy "<TaskID>_video.mp4" form.
    let tid = String(f.appProperties?.vidzeoTaskId || '').trim().toUpperCase();
    if (!tid) tid = parseDriveVideoName(f.name).taskId;
    if (tid) byTaskId.set(tid, f);
  }
  return byTaskId;
}

/**
 * Recover a video's title from its channel sheet row (Nov 30, 2026 —
 * QUEUE + RESILIENCE). The sheet is the source of truth for titles: if
 * a job payload somehow arrives without a title, the row is what
 * recovers it, so the Drive filename still carries the real title.
 * Returns '' when the row (or its title) is not found. Never throws.
 */
async function titleFromSheet(drive, { spreadsheetId, taskId } = {}) {
  try {
    if (!drive || !spreadsheetId || !taskId) return '';
    const read = await drive.readSpreadsheetValues({ spreadsheetId });
    const parsed = parseSheetRows(read.values);
    const tidUpper = String(taskId).trim().toUpperCase();
    const row = parsed.rows.find(r => String(r.taskId || '').trim().toUpperCase() === tidUpper);
    return String(row?.title || '').trim();
  } catch {
    return '';
  }
}

/**
 * Read ONE sheet row by its 1-based row number (Sheets API range
 * A{row}:P{row}). A real range read returns just that data row, with
 * no header; a stub that ignores the range returns the whole sheet,
 * in which case the row is found by its parsed rowNumber.
 * Returns the parsed row (with rowNumber forced to the requested one)
 * or null when the row is absent.
 */
async function readSheetRowByNumber(drive, spreadsheetId, rowNumber) {
  const range = `A${rowNumber}:P${rowNumber}`;
  const read = await drive.readSpreadsheetValues({ spreadsheetId, range });
  const parsed = parseSheetRows(read.values);
  let row = parsed.rows.find(r => Number(r.rowNumber) === Number(rowNumber));
  if (!row && parsed.rows.length === 1) row = { ...parsed.rows[0], rowNumber: Number(rowNumber) };
  return row || null;
}

/**
 * Update one sheet row's state (status / worker / progress / ...).
 *
 * STRICT CLAIMS (Dec 7, 2026): pass expectOwner { worker, nonce,
 * claimTime } and the write is refused — with { ok: false, reason:
 * 'not_owner' } and NO write — unless the row still carries that
 * worker's fingerprint (worker + claimTime + nonce when the row has
 * one). A progress report or failure settle that lands after the row
 * changed hands must never overwrite the new owner's claim. Callers
 * without a lease (repairs, queue marking) omit expectOwner and keep
 * the previous behaviour.
 */
async function updateSheetRowState(drive, { spreadsheetId, taskId, title, patch = {}, rowNumber = 0, expectOwner = null, expectedRow = null } = {}) {
  if (!spreadsheetId) return { ok: false, skipped: true };
  const tidUpper = String(taskId || '').trim().toUpperCase();
  const titleLower = String(title || '').trim().toLowerCase();
  const matchesTarget = row => {
    if (!row) return false;
    if (tidUpper) return String(row.taskId || '').trim().toUpperCase() === tidUpper;
    if (titleLower && String(row.title || '').trim().toLowerCase() === titleLower) return true;
    return false;
  };
  // Ownership guard: the row must still be ours before any write.
  // claimMatches checks worker + claimTime (±2s) + the nonce when the
  // row carries one; the lease-expiry side is the row's own value
  // (this guard is about WHO owns the row, not when it expires).
  // When the caller holds NO fingerprint at all (no claim time, no
  // nonce — e.g. a job started from an unclaimed row, which carries
  // no lease to lose), there is nothing to verify against and the
  // guard cannot refuse; a rival-owned row always carries a worker
  // and a claim time, so a real claim is never mistaken for this.
  const ownedBy = row => {
    if (expectedRow && ['taskId', 'title', 'claimTime', 'leaseExpiry', 'worker', 'videoLink', 'status', 'attempts']
      .some(key => row[key] !== expectedRow[key])) return false;
    if (!expectOwner) return true;
    if (!expectOwner.claimTime && !expectOwner.nonce) return true;
    return claimMatches(row, expectOwner.worker, expectOwner.claimTime, row.leaseExpiry, expectOwner.nonce);
  };
  // Row-number path (Fix 1b): a caller that already knows the row
  // (or a previous claim/write cached it) reads just that row instead
  // of the whole sheet. The row is verified against taskId/title, and
  // any miss, mismatch or write failure falls back to the full read
  // below — a stale cached number can never write the wrong row.
  const knownRowNumber = Number(rowNumber) || cachedRowNumber(spreadsheetId, taskId);
  if (knownRowNumber >= 1 && typeof drive.updateSheetRowValues === 'function') {
    try {
      const row = await readSheetRowByNumber(drive, spreadsheetId, knownRowNumber);
      if (row && matchesTarget(row)) {
        if (!ownedBy(row)) return { ok: false, reason: 'not_owner' };
        Object.assign(row, patch);
        const res = await drive.updateSheetRowValues({
          spreadsheetId,
          rowNumber: knownRowNumber,
          row
        });
        if (res.ok) {
          cacheRowNumber(spreadsheetId, taskId, knownRowNumber);
          return { ok: true, row, source: res.source };
        }
      }
    } catch (error) {
      if (error.driveRetriesExhausted || [401, 403].includes(error.status)) throw error;
    }
  }
  const read = await drive.readSpreadsheetValues({ spreadsheetId });
  const parsed = parseSheetRows(read.values);
  const target = parsed.rows.find(r => matchesTarget(r));
  if (!target) return { ok: false, notFound: true };
  if (!ownedBy(target)) return { ok: false, reason: 'not_owner' };
  Object.assign(target, patch);
  cacheRowNumber(spreadsheetId, taskId, target.rowNumber);
  // Row-range update when the drive client supports it: only this row
  // is written, so a concurrent worker's rows can never be clobbered
  // by a whole-sheet rewrite. Falls back to the whole-sheet write
  // (CSV-backed sheets cannot update a single row).
  if (typeof drive.updateSheetRowValues === 'function') {
    const res = await drive.updateSheetRowValues({
      spreadsheetId,
      rowNumber: target.rowNumber,
      row: target
    });
    if (res.ok) return { ok: true, row: target, source: res.source };
    if (res.reason !== 'sheets_api_disabled') return res;
  }
  // Safe CSV (Dec 19, 2026): whole-sheet write from the fresh read
  // above, then VERIFY our row survived. A concurrent whole-sheet
  // write can clobber it; on clobber, re-read, re-merge only our
  // row's patch, and retry (bounded). Ownership is re-checked on
  // every attempt — a row that changed hands is never rewritten.
  let write = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    write = await drive.writeSpreadsheetValues({
      spreadsheetId,
      rows: serializeSheetRows(parsed.rows)
    });
    if (write.source !== 'drive_csv') break;
    const verify = parseSheetRows((await drive.readSpreadsheetValues({ spreadsheetId })).values);
    const landed = verify.rows.find(r => matchesTarget(r));
    const patchLanded = landed && Object.entries(patch).every(([k, v]) => String(landed[k] ?? '') === String(v ?? ''));
    if (patchLanded) break;
    if (attempt === 2) {
      log.warn(`[SafeCsv] Row write for ${taskId || title} clobbered 3 times — giving up this update`);
      return { ok: false, reason: 'clobbered', row: target, source: write.source };
    }
    log.warn(`[SafeCsv] Row write for ${taskId || title} was clobbered by a concurrent sheet write — re-merging and retrying`);
    const fresh = parseSheetRows((await drive.readSpreadsheetValues({ spreadsheetId })).values);
    const freshTarget = fresh.rows.find(r => matchesTarget(r));
    if (!freshTarget) return { ok: false, notFound: true };
    if (!ownedBy(freshTarget)) return { ok: false, reason: 'not_owner' };
    Object.assign(freshTarget, patch);
    parsed.rows = fresh.rows;
    Object.assign(target, freshTarget);
  }
  return { ok: true, row: target, source: write.source };
}

/**
 * Is this the row this worker just claimed? The worker name alone is
 * not proof when two workers share an agent name: the claim timestamp
 * + lease expiry + a per-claim nonce written in the progress text are
 * the fingerprint. Sheets timestamps have ~1s resolution, so two
 * claims made within the same second are indistinguishable by time
 * alone — the nonce is what separates them. Sheets may normalize
 * timestamps on a USER_ENTERED round-trip, so parsed times are
 * compared within 2s; unparseable on either side falls back to the
 * worker-name check alone. A row with no nonce (pre-nonce code) falls
 * back to the time checks — UNLESS options.requireNonce is set, in
 * which case a missing nonce fails: the strict claim handshake
 * (claimNextSheetRow) requires the nonce to be present and equal,
 * because a row without it is not provably ours.
 */
function claimMatches(confirmed, owner, claimTimeIso, leaseExpiryIso, nonce, { requireNonce = false } = {}) {
  if (/^CLAIMING-/i.test(confirmed?.status || '')) return false;
  if (!confirmed || String(confirmed.worker || '').trim() !== owner) return false;
  const claimMs = Date.parse(confirmed.claimTime || '');
  const leaseMs = Date.parse(confirmed.leaseExpiry || '');
  const wantClaimMs = Date.parse(claimTimeIso || '');
  const wantLeaseMs = Date.parse(leaseExpiryIso || '');
  if (Number.isFinite(claimMs) && Number.isFinite(wantClaimMs) && Math.abs(claimMs - wantClaimMs) > 2000) return false;
  if (Number.isFinite(leaseMs) && Number.isFinite(wantLeaseMs) && Math.abs(leaseMs - wantLeaseMs) > 2000) return false;
  if (nonce) {
    const m = String(confirmed.progress || '').match(/#([0-9a-f]{6})\b/);
    if (requireNonce && !m) return false;
    if (m && m[1] !== nonce) return false;
  }
  return true;
}

/**
 * The distinctive error for a lost sheet lease (Dec 7, 2026 — strict
 * claims). A job that loses its lease must STOP, never continue, and
 * must never be retried into a duplicate: the code is checked by
 * isRetryableExecutionError (jobRunner) and by the Drive-queue catch,
 * which skips the sheet settle entirely for it. The message deliberately
 * avoids the transient-error vocabulary ("timed out", "Google Drive
 * ...") so no retry classifier can mistake it for a blip.
 */
function leaseLostError(taskId, reason) {
  const err = new Error(
    `Sheet lease lost for ${taskId || '?'} (${reason || 'stolen'}): the row is no longer owned by this worker — stopping the job so it is not produced twice`
  );
  err.code = 'DRIVE_LEASE_LOST';
  err.leaseReason = reason || 'stolen';
  return err;
}

function leaseHeldError(taskId, holder) {
  const err = new Error(
    `Sheet row for ${taskId || '?'} is live-held by ${holder || 'another worker'} — refusing to produce a duplicate`
  );
  err.code = 'DRIVE_LEASE_HELD';
  err.holder = holder || '';
  return err;
}

// A video that failed 3 times is left UNCOMPLETED for operator attention
// instead of looping forever across workers (QUEUE + RESILIENCE).
const MAX_CLAIM_ATTEMPTS = 3;

/**
 * Re-stamp a claimed row's lease (Fix 2a). The 45-minute lease cannot
 * cover a ~90-minute job: without renewal the row becomes claimable
 * again mid-run and a second worker can steal it.
 *
 * Reads the row (by row number when known, else a full read), verifies
 * the claim fingerprint — worker + claimTime + nonce via claimMatches
 * — and row-range-writes a fresh leaseExpiry = now + leaseMs,
 * preserving worker/claimTime/nonce. A row with no fingerprint that is
 * not live-held by another worker may have the fingerprint established
 * on it. Never throws for a stolen or missing row: returns
 * { ok: false, reason: 'stolen' | 'notFound' }. A live-held row owned
 * by another worker is 'stolen', never taken over.
 */
async function renewSheetRowLease(drive, { spreadsheetId, taskId, title, worker, nonce, claimTime, leaseMs, rowNumber = 0 } = {}) {
  const lease = Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS);
  const owner = String(worker || '').trim();
  if (!spreadsheetId || !owner) return { ok: false, reason: 'notFound' };
  const tidUpper = String(taskId || '').trim().toUpperCase();
  const titleLower = String(title || '').trim().toLowerCase();
  const matchesTarget = row => {
    if (!row) return false;
    if (tidUpper) return String(row.taskId || '').trim().toUpperCase() === tidUpper;
    if (titleLower && String(row.title || '').trim().toLowerCase() === titleLower) return true;
    return false;
  };

  let row = null;
  let allRows = null;
  const knownRowNumber = Number(rowNumber) || cachedRowNumber(spreadsheetId, taskId);
  if (knownRowNumber >= 1) {
    try {
      const byNumber = await readSheetRowByNumber(drive, spreadsheetId, knownRowNumber);
      if (byNumber && matchesTarget(byNumber)) row = byNumber;
    } catch (error) {
      if (error.driveRetriesExhausted || [401, 403].includes(error.status)) throw error;
    }
  }
  if (!row) {
    const read = await drive.readSpreadsheetValues({ spreadsheetId });
    const parsed = parseSheetRows(read.values);
    allRows = parsed.rows;
    row = allRows.find(r => matchesTarget(r)) || null;
  }
  if (!row) return { ok: false, reason: 'notFound' };

  const closed = r => /^CLAIMING-|^(?:COMPLETED|PUBLISHED|ARCHIVED|READY_TO_UPLOAD|DONE)$/i.test(r.status)
    || /^(?:COMPLETED|PUBLISHED|ARCHIVED)$/i.test(r.category) || Boolean(r.youtubeUrl);
  if (closed(row)) return { ok: false, reason: 'stolen' };
  const rowWorker = String(row.worker || '').trim();
  const rowLeaseMs = Date.parse(row.leaseExpiry || '');
  if (rowWorker && rowWorker !== owner && Number.isFinite(rowLeaseMs) && rowLeaseMs > Date.now()) {
    return { ok: false, reason: 'stolen' };
  }
  const rowNonce = String(row.progress || '').match(/#([0-9a-f]{6})\b/);
  const hasFingerprint = Boolean(String(row.claimTime || '').trim() || rowNonce);
  if (hasFingerprint && !claimMatches(row, owner, claimTime, row.leaseExpiry, nonce)) {
    return { ok: false, reason: 'stolen' };
  }

  const nowIso = new Date().toISOString();
  const newExpiry = new Date(Date.now() + lease).toISOString();
  let progress = String(row.progress || '').trim();
  if (nonce && !progress.includes(`#${nonce}`)) {
    const withNonce = progress ? `${progress} · #${nonce}` : `#${nonce}`;
    progress = withNonce.length <= 140 ? withNonce : `Claimed by ${owner} · #${nonce}`;
  }
  const next = {
    ...row,
    status: 'PROCESSING',
    category: 'IN_PROGRESS',
    museAction: 'SKIP_RUNNING',
    worker: owner,
    claimTime: claimTime || row.claimTime || nowIso,
    leaseExpiry: newExpiry,
    progress
  };

  if (typeof drive.updateSheetRowValues === 'function') {
    const res = await drive.updateSheetRowValues({
      spreadsheetId,
      rowNumber: row.rowNumber,
      row: next
    });
    if (res.ok) {
      cacheRowNumber(spreadsheetId, taskId, row.rowNumber);
      return { ok: true, leaseExpiry: newExpiry, rowNumber: row.rowNumber };
    }
    if (res.reason !== 'sheets_api_disabled') throw new Error('Sheet renewal was not acknowledged');
  }
  if (!allRows) {
    const read = await drive.readSpreadsheetValues({ spreadsheetId });
    allRows = parseSheetRows(read.values).rows;
  }
  // Whole-sheet fallback (CSV-only sheets cannot update one row): the
  // snapshot above can be stale, and writing it would erase a
  // concurrent worker's claim on another row. Re-read the sheet fresh
  // immediately before the write and re-verify this row is still ours
  // — if it moved on, refuse instead of writing.
  const freshRead = await drive.readSpreadsheetValues({ spreadsheetId });
  const freshRows = parseSheetRows(freshRead.values).rows;
  const freshRow = freshRows.find(r => Number(r.rowNumber) === Number(row.rowNumber))
    || freshRows.find(r => matchesTarget(r));
  if (!freshRow) return { ok: false, reason: 'notFound' };
  if (!matchesTarget(freshRow) || closed(freshRow)) return { ok: false, reason: 'stolen' };
  const freshRowWorker = String(freshRow.worker || '').trim();
  const freshRowLeaseMs = Date.parse(freshRow.leaseExpiry || '');
  if (freshRowWorker && freshRowWorker !== owner && Number.isFinite(freshRowLeaseMs) && freshRowLeaseMs > Date.now()) {
    return { ok: false, reason: 'stolen' };
  }
  const freshRowNonce = String(freshRow.progress || '').match(/#([0-9a-f]{6})\b/);
  const freshHasFingerprint = Boolean(String(freshRow.claimTime || '').trim() || freshRowNonce);
  if (freshHasFingerprint && !claimMatches(freshRow, owner, claimTime, freshRow.leaseExpiry, nonce)) {
    return { ok: false, reason: 'stolen' };
  }
  const idx = freshRows.findIndex(r => Number(r.rowNumber) === Number(row.rowNumber));
  if (idx === -1) return { ok: false, reason: 'notFound' };
  // Write from the FRESH row, not the stale snapshot: only the lease
  // fields move; a progress report that landed in between survives.
  let freshProgress = String(freshRow.progress || '').trim();
  if (nonce && !freshProgress.includes(`#${nonce}`)) {
    const withNonce = freshProgress ? `${freshProgress} · #${nonce}` : `#${nonce}`;
    freshProgress = withNonce.length <= 140 ? withNonce : `Claimed by ${owner} · #${nonce}`;
  }
  freshRows[idx] = {
    ...freshRow,
    status: 'PROCESSING',
    category: 'IN_PROGRESS',
    museAction: 'SKIP_RUNNING',
    worker: owner,
    claimTime: claimTime || freshRow.claimTime || nowIso,
    leaseExpiry: newExpiry,
    progress: freshProgress
  };
  await drive.writeSpreadsheetValues({
    spreadsheetId,
    rows: serializeSheetRows(freshRows)
  });
  cacheRowNumber(spreadsheetId, taskId, row.rowNumber);
  return { ok: true, leaseExpiry: newExpiry, rowNumber: row.rowNumber };
}

/**
 * The lease renewal timer (Fix 2b/2c, strict Dec 7, 2026). Renews every
 * leaseMs/3 for as long as the caller holds the returned interval; the
 * caller stops it (clearInterval) when the job settles.
 *
 * A failed renewal is LOUD (log.warn) — never silent. Two kinds:
 *   - Transient (network / Drive 5xx throws): the timer keeps trying
 *     on the next tick — a blip must not kill a job.
 *   - Definitive ownership loss (renewSheetRowLease returns ok:false
 *     with reason 'stolen' or 'notFound'): the row is no longer ours.
 *     The timer STOPS itself and calls onLeaseLost ONCE with
 *     { reason } — the caller must STOP the job promptly (halt media /
 *     render / upload, park state, never write the row again). This is
 *     the TC018 fix: a job that kept working after its lease was
 *     stolen can no longer produce a duplicate.
 * The timer never throws into the job.
 */
function startLeaseRenewalTimer(drive, { spreadsheetId, taskId, title, worker, nonce, claimTime, leaseMs = DEFAULT_LEASE_MS, rowNumber = 0, onLeaseLost = null, initialLeaseExpiry = null, safetyMarginMs = null, nowFn = Date.now } = {}) {
  const lease = Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS);
  const intervalMs = Math.max(100, Math.floor(lease / 3));
  // Watchdog margin (F2): stop BEFORE the lease expires if renewal
  // has not succeeded — a partitioned worker must never produce or
  // upload past expiry while another worker legitimately re-claims.
  const marginMs = Math.max(50, Math.min(
    Number(safetyMarginMs) || 3 * 60 * 1000,
    Math.floor(lease / 3)
  ));
  const label = taskId || title || '?';
  let inFlight = false;
  let leaseLostNotified = false;
  let stopped = false;
  let consecutiveFailures = 0;
  let retryTimer = null;
  let lastSuccessAt = nowFn();
  let currentExpiryMs = Date.parse(initialLeaseExpiry || '') || (nowFn() + lease);
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  const watchdogMs = Math.max(50, Math.min(intervalMs, marginMs));
  const watchdog = setInterval(checkDeadline, watchdogMs);
  watchdog.unref?.();
  timer.stop = () => {
    stopped = true;
    clearInterval(timer);
    clearInterval(watchdog);
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
  };
  timer.leaseState = () => ({
    leaseExpiry: new Date(currentExpiryMs).toISOString(),
    lastSuccessAt,
    deadlineMs: currentExpiryMs - marginMs,
    consecutiveFailures,
    stopped
  });
  function notifyLost(reason) {
    if (leaseLostNotified) return;
    leaseLostNotified = true;
    try { onLeaseLost?.({ reason }); } catch { /* callback must never break the timer */ }
  }
  function checkDeadline() {
    if (stopped || leaseLostNotified) return;
    if (nowFn() >= currentExpiryMs - marginMs) {
      log.warn(`[DriveLease] LEASE WATCHDOG for ${label}: no successful renewal by expiry-minus-margin (${new Date(currentExpiryMs).toISOString()} minus ${Math.round(marginMs / 1000)}s, ${consecutiveFailures} failure(s)) — STOPPING the job before lease expiry; it must not produce/upload past expiry (partition duplication guard)`);
      timer.stop();
      notifyLost('renewal_deadline');
    }
  }
  async function renewOnce() {
    const res = await renewSheetRowLease(drive, { spreadsheetId, taskId, title, worker, nonce, claimTime, leaseMs: lease, rowNumber });
    if (!res.ok) {
      log.warn(`[DriveLease] LEASE LOST for ${label} (${res.reason}) — the sheet row is no longer owned by this worker; STOPPING the job, no further media/render/upload work for it`);
      timer.stop();
      notifyLost(res.reason);
      return res;
    }
    lastSuccessAt = nowFn();
    const parsed = Date.parse(res.leaseExpiry || '');
    currentExpiryMs = Number.isFinite(parsed) ? parsed : nowFn() + lease;
    if (consecutiveFailures > 0) {
      log.info(`[DriveLease] Lease renewed for ${label} until ${res.leaseExpiry} after ${consecutiveFailures} transient failure(s)`);
    }
    consecutiveFailures = 0;
    return res;
  }
  // Immediate renewal for pre-upload / pre-COMPLETED gates: resolves
  // { ok:true, leaseExpiry } or { ok:false, reason }; transient
  // errors throw so the caller blocks the upload/completion.
  timer.renewNow = async () => {
    if (stopped || leaseLostNotified) return { ok: false, reason: 'renewal_deadline' };
    if (timer.pending) { try { await timer.pending; } catch { /* fall through to fresh attempt */ } }
    if (stopped || leaseLostNotified) return { ok: false, reason: 'renewal_deadline' };
    inFlight = true;
    try {
      timer.pending = renewOnce();
      return await timer.pending;
    } finally {
      inFlight = false;
    }
  };
  function tick() {
    if (inFlight || stopped) return;
    checkDeadline();
    if (stopped) return;
    inFlight = true;
    timer.pending = renewOnce()
      .catch(error => {
        // Transient: retry SOONER than the next lease/3 tick on a
        // short backoff ladder — but only until the watchdog
        // deadline; past expiry-minus-margin the job stops (F2).
        consecutiveFailures += 1;
        const base = Math.min(30_000, Math.max(100, Math.floor(intervalMs / 10)));
        const delay = Math.min(Math.floor(intervalMs / 2), base * (2 ** (consecutiveFailures - 1)));
        log.warn(`[DriveLease] LEASE RENEWAL FAILED for ${label} (${error.message}) — transient; retrying in ${Math.round(delay / 1000)}s (failure ${consecutiveFailures}), watchdog stops the job at expiry-minus-${Math.round(marginMs / 1000)}s if renewal never lands`);
        checkDeadline();
        if (!stopped) {
          retryTimer = setTimeout(tick, delay);
          retryTimer.unref?.();
        }
      })
      .finally(() => { inFlight = false; });
  }
  return timer;
}

const dirtyRowLogCache = new Map();
function orderedSheetCandidates(classified, { queuedOnly = false, retryUncompleted = false, preferTaskIds = [], preferTitles = [], excludeTaskIds = [] } = {}) {
  // Quota-parked titles (Dec 8, 2026 — autocontinue): a delivery
  // that failed on a full Drive is excluded from the claim until its
  // park expires, so the queue moves on to the next deliverable job
  // instead of re-claiming the same title every pass.
  const excluded = new Set((excludeTaskIds || []).map(t => String(t || '').trim().toUpperCase()).filter(Boolean));
  // Clean-data quarantine (Dec 19, 2026): dirty rows are skipped and
  // logged plainly, never guessed at. Duplicate taskId rows are ALL
  // quarantined (independent locks = duplicate production), blank
  // taskId is never title-only identity, unknown status and
  // unparseable lease dates on in-progress rows are not pickable.
  const CLEAN_STATUSES = new Set(['PLANNED', 'QUEUED', 'PROCESSING', 'IN_PROGRESS', 'COMPLETED', 'COMPLETE', 'READY_TO_UPLOAD', 'PUBLISHED', 'DONE', 'ARCHIVED', 'UNCOMPLETED', 'SCHEDULED', 'PENDING', '']);
  const taskCounts = new Map();
  const processedTaskIds = new Set();
  const processedTitles = new Set();
  for (const e of classified) {
    const id = String(e.row?.taskId || '').trim().toUpperCase();
    if (id) taskCounts.set(id, (taskCounts.get(id) || 0) + 1);
    const cat = String(e.classification?.category || '').toUpperCase();
    const isTerminalOrActive = ['PUBLISHED', 'COMPLETED', 'ARCHIVED', 'IN_PROGRESS'].includes(cat) || hasCompletedEvidence(e.row);
    if (isTerminalOrActive) {
      if (id) processedTaskIds.add(id);
      const tKey = normalizeDedupTitle(e.row?.title);
      if (tKey.length >= 8) processedTitles.add(tKey);
    }
  }
  const dirtyReason = (e) => {
    const id = String(e.row?.taskId || '').trim().toUpperCase();
    if (!id) return 'blank taskId';
    if (taskCounts.get(id) > 1) return `duplicate taskId ${id} (${taskCounts.get(id)} rows)`;
    const status = String(e.row?.status || '').trim().toUpperCase();
    if (!CLEAN_STATUSES.has(status) && !/^CLAIMING-\d+-/.test(status)) return `unknown status "${e.row.status}"`;
    if (['PROCESSING', 'IN_PROGRESS'].includes(status) && e.row?.leaseExpiry
      && !Number.isFinite(Date.parse(e.row.leaseExpiry))) return `bad lease date "${e.row.leaseExpiry}"`;
    if (e.row?.attempts !== '' && e.row?.attempts != null
      && !Number.isInteger(Number(e.row.attempts))) return `non-integer attempts "${e.row.attempts}"`;
    return '';
  };
  let adaptiveReady;
  let explainerReady;
  const rows = classified.filter(e => {
    const dirty = dirtyReason(e);
    if (dirty) {
      const key = `${e.row?.taskId || e.row?.title || '?'}:${dirty}`;
      if (!dirtyRowLogCache.has(key) || Date.now() - dirtyRowLogCache.get(key) > 10 * 60 * 1000) {
        dirtyRowLogCache.set(key, Date.now());
        log.warn(`[SheetClean] Quarantining dirty queue row ${e.row?.taskId || '(no taskId)'} "${e.row?.title || ''}": ${dirty} — skipped, fix the sheet row`);
      }
      return false;
    }
    if (excluded.has(String(e.row?.taskId || '').trim().toUpperCase())) return false;
    // Already-processed duplicate fence: never pick a row whose taskId or
    // normalized title already appears on a PUBLISHED / COMPLETED / ARCHIVED /
    // IN_PROGRESS row, or that carries durable completion evidence itself.
    if (e.classification?.category === 'PENDING' || e.classification?.category === 'UNCOMPLETED') {
      const idUpper = String(e.row?.taskId || '').trim().toUpperCase();
      const titleKey = normalizeDedupTitle(e.row?.title);
      if (hasCompletedEvidence(e.row) || (idUpper && processedTaskIds.has(idUpper)) || (titleKey.length >= 8 && processedTitles.has(titleKey))) {
        const logKey = `dup:${idUpper || titleKey}`;
        if (!dirtyRowLogCache.has(logKey) || Date.now() - dirtyRowLogCache.get(logKey) > 10 * 60 * 1000) {
          dirtyRowLogCache.set(logKey, Date.now());
          log.warn(`[SheetDedup] Skipping already-processed/duplicate row ${idUpper || '(no taskId)'} "${e.row?.title || ''}"`);
        }
        return false;
      }
    }
    const rowEngine = String(e.row?.productionEngine || '').trim();
    if (/^adaptive[-_ ]explainer$/i.test(rowEngine)) {
      // Offline discovery can outlive a VM replacement. A worker missing Muse
      // speech must leave the task available to another worker.
      adaptiveReady ??= require('../adapters/adaptiveExplainer').available();
      return adaptiveReady;
    }
    if (/^explainer(?:[-_ ](?:video|studio)|[:\/][a-z0-9-]+)?$/i.test(rowEngine)) {
      // Only claim explainer-video jobs when the runtime files (and deps, if checked) exist.
      explainerReady ??= require('../adapters/explainerVideo').hasRuntimeFiles();
      return explainerReady;
    }
    return true;
  });
  const queued = rows.filter(e => (parseInt(e.row.attempts, 10) || 0) < MAX_CLAIM_ATTEMPTS && e.classification.category === 'PENDING' && e.classification.queuedPriority);
  const planned = queuedOnly ? [] : rows.filter(e => e.classification.category === 'PENDING' && !e.classification.queuedPriority);
  // Drive-fallback-loud fix (Dec 7, 2026): in the fallback (queuedOnly)
  // path an UNCOMPLETED row with 0 attempts is explicitly outstanding
  // work — unlike a 'planned' row it was submitted and never finished —
  // so it is retryable. QUEUED rows still come first (they head the
  // combined list and 'planned' is empty here), so a 0-attempt retry is
  // only picked when no QUEUED work exists. The MAX_CLAIM_ATTEMPTS cap
  // still applies.
  const retry = retryUncompleted ? rows.filter(e => {
    const attempts = parseInt(e.row.attempts, 10) || 0;
    if (e.row.museAction === 'WAIT_PRESENTER_QUOTA' || /^Presenter video budget exhausted/i.test(e.row.error || '')) return false;
    if (hasCompletedEvidence(e.row) || e.classification.missingVideo) return false;
    return e.classification.category === 'UNCOMPLETED' && attempts < MAX_CLAIM_ATTEMPTS;
  }) : [];
  const list = [...queued, ...planned, ...retry];
  // Autocontinue preference (Dec 8, 2026 — VE010): when the daemon
  // has verified local work for a title (finished master or
  // checkpoints) whose row is claimable, that title is boosted ahead
  // of fresh QUEUED rows in the stuck divert only — a stuck job must
  // never be silently skipped in favour of a fresh job while its
  // local work rots. The boost changes NOTHING when no preference is
  // passed (default order identical), and the strict claim (fresh
  // re-read + nonce handshake in claimNextSheetRow) still governs:
  // an unclaimable preferred row is skipped like any other. A
  // max-attempts row can never be boosted — the cap above already
  // excludes it from `retry`.
  const preferIds = new Set((preferTaskIds || []).map(t => String(t || '').trim().toUpperCase()).filter(Boolean));
  const preferNames = new Set((preferTitles || []).map(t => String(t || '').trim().toLowerCase()).filter(Boolean));
  if (preferIds.size === 0 && preferNames.size === 0) return list;
  const isPreferred = (e) =>
    preferIds.has(String(e.row?.taskId || '').trim().toUpperCase())
    || preferNames.has(String(e.row?.title || '').trim().toLowerCase());
  // Array.sort is stable: preferred entries keep their relative
  // order ahead of the rest.
  return [...list].sort((a, b) => (isPreferred(a) ? 0 : 1) - (isPreferred(b) ? 0 : 1));
}

/**
 * Collision-safe multi-worker Sheet claim (STRICT, Dec 7, 2026).
 *
 * Prioritizes CMS-submitted QUEUED rows first, then ordinary PENDING rows, then
 * UNCOMPLETED (when retryUncompleted=true and attempts < MAX_CLAIM_ATTEMPTS).
 *
 * The claim is ONE write with every claim field together (Status +
 * Assigned Worker + Claim Time + Lease Expiry + Attempts + the
 * per-claim nonce) — never separate column writes. Preferred: one
 * row-range values.update on exactly the claimed row. When the
 * row-range update is unavailable (Sheets API disabled / CSV-only
 * sheet — the production path, where the only write is a whole-sheet
 * rewrite), the claim is ONE whole-sheet write built from a FRESH
 * full re-read taken immediately before the write, with the claim
 * applied to our row only. A whole-sheet write from a stale scan
 * snapshot could erase a concurrent worker's claim on a different
 * row, which is exactly how a duplicate happens — the fresh re-read
 * is what keeps the fallback safe. Failing closed here would make
 * the daemon unable to claim anything at all on the CSV path.
 *
 * Strictness, in order:
 *   1. The candidate comes from a scan, but the row is RE-READ fresh
 *      (by row number) immediately before the write and re-classified
 *      — a row that stopped being claimable since the scan is skipped,
 *      never claimed from the stale snapshot.
 *   2. The claim write is the single write above (row-range, or one
 *      fresh-read whole-sheet write on the CSV path).
 *   3. Handshake: after a short jitter wait (so a concurrent write
 *      lands), the row is re-read and the claim is valid ONLY when it
 *      shows our worker AND our nonce (requireNonce). On any mismatch
 *      the claim is released best-effort — the pre-claim row values
 *      are restored, but ONLY when the row still names us (a row
 *      another worker now owns is left strictly alone) — and the job
 *      is treated as NOT claimed: no work ever starts on it.
 *   4. A row whose lease is unexpired is never claimable, regardless
 *      of which worker holds it (classifySheetRow SKIP_RUNNING).
 *
 * Returns { claimed: true, row, classification, attempts, nonce,
 * claimTime, leaseExpiry } on success, or { claimed: false, row: null,
 * raceYielded?: true, reason?: string } when nothing was claimed.
 */
async function claimNextSheetRow(drive, {
  spreadsheetId,
  workerName,
  mp4ByTaskId = new Map(),
  retryUncompleted = false,
  queuedOnly = false,
  leaseMs = DEFAULT_LEASE_MS,
  jitterMs = null,
  onlyPreferred = false,
  preferTaskIds = [],
  preferTitles = [],
  excludeTaskIds = [],
  lockFolderId = ''
} = {}) {
  if (!spreadsheetId) throw new Error('spreadsheetId is required to claim a Drive row');
  const owner = String(workerName || '').trim() || 'muse-worker';

  // Best-effort release of a claim that failed its handshake: restore
  // the row's pre-claim values, but ONLY when the row still carries
  // OUR nonce. The worker name alone cannot prove ownership — two
  // workers can share an agent name, so a row naming us may be a
  // rival's claim that overwrote ours (same name, different nonce).
  // Restoring over it would erase their claim and let us re-claim the
  // row they own: the duplicate this release exists to prevent. A row
  // with a different nonce — or no nonce at all — is left strictly
  // alone. On the CSV path (no row-range update) the release is one
  // whole-sheet write from a fresh re-read, same nonce check.
  // Never throws.
  const releaseClaimIfOurs = async (rowNumber, preClaimRow, nonce) => {
    try {
      if (!preClaimRow || !nonce || !Number.isFinite(Number(rowNumber)) || Number(rowNumber) < 1) return false;
      const currentNonceOf = (row) => (String(row.progress || '').match(/#([0-9a-f]{6})\b/) || [])[1] || '';
      if (typeof drive.updateSheetRowValues === 'function') {
        const current = await readSheetRowByNumber(drive, spreadsheetId, rowNumber);
        if (!current) return false;
        if (currentNonceOf(current) !== nonce) return false;
        const res = await drive.updateSheetRowValues({
          spreadsheetId,
          rowNumber,
          row: preClaimRow
        });
        if (res && res.ok) return true;
        if (!res || res.reason !== 'sheets_api_disabled') return false;
        // Row-range updates disabled — fall through to whole-sheet.
      }
      const freshRead = await drive.readSpreadsheetValues({ spreadsheetId });
      const freshParsed = parseSheetRows(freshRead.values);
      const freshTarget = freshParsed.rows.find(r => Number(r.rowNumber) === Number(rowNumber));
      if (!freshTarget) return false;
      if (currentNonceOf(freshTarget) !== nonce) return false;
      Object.assign(freshTarget, preClaimRow);
      await drive.writeSpreadsheetValues({
        spreadsheetId,
        rows: serializeSheetRows(freshParsed.rows)
      });
      return true;
    } catch {
      return false;
    }
  };

  const preferred = new Set(preferTaskIds.map(id => String(id).trim().toUpperCase()));
  const eligible = classified => orderedSheetCandidates(classified, {
    queuedOnly, retryUncompleted, preferTaskIds, preferTitles, excludeTaskIds
  }).filter(({ row }) => !onlyPreferred || (preferred.size
    ? preferred.has(String(row.taskId).toUpperCase())
    : preferTitles.some(title => String(title).toLowerCase() === String(row.title).toLowerCase())));
  const yieldedRowNumbers = new Set();
  const maxAttempts = 6;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const read = await drive.readSpreadsheetValues({ spreadsheetId });
    const parsed = parseSheetRows(read.values);
    const classified = parsed.rows.map(row => ({
      row,
      classification: classifySheetRow(row, mp4ByTaskId)
    }));

    const ordered = eligible(classified);
    const unyielded = ordered.filter(c => !yieldedRowNumbers.has(Number(c.row?.rowNumber)));
    // Fail closed: every candidate yielded this pass (live lock,
    // lock API unreadable, mark/verify mismatch) — claim nothing
    // rather than re-picking a yielded title.
    if (ordered.length && !unyielded.length) return { claimed: false, row: null, raceYielded: true };
    const candidate = unyielded[0];
    if (!candidate) return { claimed: false, row: null };

    // (1) Fresh re-read of the candidate row immediately before the
    // write. The scan above can be seconds old; a rival worker may
    // have claimed this row in the meantime. Re-classify the fresh
    // row — if it is no longer pickable, skip it and re-scan.
    let freshRow = candidate.row;
    try {
      const reread = await readSheetRowByNumber(drive, spreadsheetId, candidate.row.rowNumber);
      if (!reread || !reread.taskId || reread.taskId !== candidate.row.taskId ||
          reread.title !== candidate.row.title) continue;
      freshRow = reread;
    } catch (error) {
      // A failed fresh read is transient (network / Drive 5xx): retry
      // the whole claim on the next attempt rather than claiming blind.
      if (error.driveRetriesExhausted || [401, 403].includes(error.status)) throw error;
      log.warn(`[SheetClaim] Fresh pre-claim re-read failed for ${candidate.row.taskId} (${error.message}); retrying the claim`);
      continue;
    }
    const freshClassification = classifySheetRow(freshRow, mp4ByTaskId);
    const freshSheet = classified.map(e => (
      Number(e.row?.rowNumber) === Number(freshRow.rowNumber)
        ? { row: freshRow, classification: freshClassification }
        : e
    ));
    if (hasCompletedEvidence(freshRow) || !eligible(freshSheet).some(e => Number(e.row?.rowNumber) === Number(freshRow.rowNumber))) continue;

    const preClaimRow = { ...freshRow };
    const row = freshRow;
    const nowIso = new Date().toISOString();
    const expiryIso = new Date(Date.now() + Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS)).toISOString();
    const attemptsCount = (parseInt(row.attempts, 10) || 0) + 1;
    // Per-claim nonce: the fingerprint that separates two claims made
    // within the same second by workers sharing an agent name (Sheets
    // timestamps only resolve to ~1s). It rides in the progress text
    // and is checked on the verify re-read.
    const nonce = crypto.randomBytes(3).toString('hex');
    // Drive claim lock FIRST (Dec 19, 2026 discipline order): the
    // lock file in the channel folder is created before the sheet
    // row is marked, so the title is visibly ours from the first
    // instant; the PROCESSING mark + verify follow immediately
    // below, before any other work. Fail closed on ANY ambiguity:
    // a live rival lock yields, and a lock API failure (list
    // unreadable, create failed) also yields — never produce on a
    // title we could not lock, never two producers on one TaskID.
    let claimLock = null;
    if (lockFolderId) {
      const lockRes = await driveClaimLock.acquireClaimLock(drive, {
        folderId: lockFolderId, taskId: row.taskId, worker: owner, nonce,
        leaseMs: Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS)
      });
      if (lockRes.acquired) {
        claimLock = lockRes.lock;
      } else if (lockRes.reason === 'held') {
        log.info(`[ClaimLock] ${row.taskId} held by ${lockRes.holder} — yielding`);
        yieldedRowNumbers.add(Number(row.rowNumber));
        continue;
      } else {
        log.warn(`[ClaimLock] ${row.taskId} lock unavailable (${lockRes.error?.message || lockRes.reason}) — failing closed, yielding title`);
        yieldedRowNumbers.add(Number(row.rowNumber));
        continue;
      }
    }
    const releaseLock = async () => {
      if (claimLock) { await driveClaimLock.releaseClaimLock(drive, claimLock); claimLock = null; }
    };
    if (drive.reserveStatus && row.status) {
      const token = `CLAIMING-${Date.now() + 5 * 60_000}-${nonce}`;
      let reserved;
      try {
        reserved = await drive.reserveStatus({ spreadsheetId, rowNumber: row.rowNumber, expected: row.status, token });
        if (reserved) {
          const locked = await readSheetRowByNumber(drive, spreadsheetId, row.rowNumber);
          if (!locked || locked.status !== token || locked.taskId !== row.taskId ||
              locked.title !== row.title || locked.claimTime !== row.claimTime ||
              locked.leaseExpiry !== row.leaseExpiry || locked.videoLink !== row.videoLink) reserved = false;
        }
      } catch (error) {
        await releaseLock();
        if (error.driveRetriesExhausted || [401, 403].includes(error.status)) throw error;
        log.warn(`[SheetClaim] Reserve failed for ${row.taskId} (${error.message}); lock released, yielding title`);
        yieldedRowNumbers.add(Number(row.rowNumber));
        continue;
      }
      if (reserved !== null && !reserved) {
        await releaseLock();
        yieldedRowNumbers.add(Number(row.rowNumber));
        continue;
      }
    }
    Object.assign(row, {
      status: 'PROCESSING',
      category: 'IN_PROGRESS',
      museAction: 'SKIP_RUNNING',
      worker: owner,
      progress: `0% · Claimed by ${owner} · #${nonce}`,
      claimTime: nowIso,
      leaseExpiry: expiryIso,
      attempts: String(attemptsCount),
      error: ''
    });

    // (2) The claim is ONE write with every claim field together —
    // never separate sequential column writes. Preferred: one
    // row-range values.update. When row-range updates are
    // unavailable — the Sheets API is disabled, which is the
    // production CSV path, where the only write is a whole-sheet
    // rewrite — fall back to ONE whole-sheet write built from a
    // FRESH full re-read taken immediately before the write, with
    // the claim applied to our row only. A stale snapshot could
    // erase another worker's claim on a different row, so the
    // re-read is mandatory, not optional. The handshake in (3)
    // still verifies our own row landed. Failing closed here would
    // make the daemon unable to claim anything at all on the CSV
    // path, so the fallback is the correct strictness: one write,
    // fresh read, handshake-verified.
    let writeRes = null;
    if (typeof drive.updateSheetRowValues === 'function') {
      try {
        writeRes = await drive.updateSheetRowValues({
          spreadsheetId,
          rowNumber: row.rowNumber,
          row
        });
      } catch (error) {
        // A failed claim write is transient (network / Drive 5xx):
        // retry the claim on the next attempt; nothing was claimed.
        // The lock is released on EVERY failure path — a title we
        // could not mark must not stay locked by us.
        await releaseLock();
        if (error.driveRetriesExhausted || [401, 403].includes(error.status)) throw error;
        log.warn(`[SheetClaim] Claim write failed for ${row.taskId} (${error.message}); lock released, retrying the claim`);
        yieldedRowNumbers.add(Number(row.rowNumber));
        continue;
      }
      if (writeRes && writeRes.ok) {
        // Row-range write landed; proceed to the handshake.
      } else if (writeRes && writeRes.reason === 'sheets_api_disabled') {
        // Row-range updates are disabled on this client — fall
        // through to the whole-sheet write below.
        writeRes = null;
      } else {
        await releaseLock();
        return { claimed: false, row: null, reason: 'row_update_unavailable' };
      }
    }
    if (!writeRes || !writeRes.ok) {
      // Whole-sheet fallback (CSV path): fresh full re-read, verify
      // our candidate row is still pickable, apply the claim to
      // that row only, write the sheet once.
      try {
        const freshRead = await drive.readSpreadsheetValues({ spreadsheetId });
        const freshParsed = parseSheetRows(freshRead.values);
        const freshTarget = freshParsed.rows.find(r => Number(r.rowNumber) === Number(row.rowNumber));
        const freshClassified = freshParsed.rows.map(r => ({ row: r, classification: classifySheetRow(r, mp4ByTaskId) }));
        if (!freshTarget || freshTarget.taskId !== row.taskId || freshTarget.title !== row.title ||
            hasCompletedEvidence(freshTarget) ||
            !eligible(freshClassified).some(e => Number(e.row?.rowNumber) === Number(row.rowNumber))) { await releaseLock(); continue; }
        Object.assign(freshTarget, {
          status: 'PROCESSING',
          category: 'IN_PROGRESS',
          museAction: 'SKIP_RUNNING',
          worker: owner,
          progress: `0% · Claimed by ${owner} · #${nonce}`,
          claimTime: nowIso,
          leaseExpiry: expiryIso,
          attempts: String((parseInt(freshTarget.attempts, 10) || 0) + 1),
          error: ''
        });
        await drive.writeSpreadsheetValues({
          spreadsheetId,
          rows: serializeSheetRows(freshParsed.rows)
        });
      } catch (error) {
        await releaseLock();
        if (error.driveRetriesExhausted || [401, 403].includes(error.status)) throw error;
        log.warn(`[SheetClaim] Whole-sheet claim write failed for ${row.taskId} (${error.message}); lock released, retrying the claim`);
        yieldedRowNumbers.add(Number(row.rowNumber));
        continue;
      }
    }

    const waitMs = jitterMs != null ? Math.max(0, Number(jitterMs)) : (350 + Math.floor(Math.random() * 450));
    if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));

    // (3) Handshake: re-read the row and confirm it shows OUR worker
    // AND OUR nonce. Anything else means another worker overwrote us
    // (or our write never landed) — release best-effort and treat the
    // job as NOT claimed. No work ever starts on a failed handshake.
    let confirmed = null;
    try {
      confirmed = await readSheetRowByNumber(drive, spreadsheetId, row.rowNumber);
    } catch { /* fall through to the full read below */ }
    if (!confirmed) {
      try {
        const verifyRead = await drive.readSpreadsheetValues({ spreadsheetId });
        const verifyParsed = parseSheetRows(verifyRead.values);
        const tidUpper = String(row.taskId || '').trim().toUpperCase();
        confirmed = verifyParsed.rows.find(r =>
          Number(r.rowNumber) === Number(row.rowNumber) &&
          tidUpper && String(r.taskId || '').trim().toUpperCase() === tidUpper
        ) || (tidUpper ? verifyParsed.rows.find(r => String(r.taskId || '').trim().toUpperCase() === tidUpper) : null);
      } catch (error) {
        // Mark landed but cannot be verified = ambiguity. Fail
        // closed: release the lock, restore our row best-effort,
        // yield the title. Never produce on an unverified mark.
        log.warn(`[SheetClaim] Claim verify read failed for ${row.taskId} (${error.message}); lock released, yielding title`);
        yieldedRowNumbers.add(Number(row.rowNumber));
        await releaseClaimIfOurs(row.rowNumber, preClaimRow, nonce);
        await releaseLock();
        continue;
      }
    }
    if (confirmed?.taskId === row.taskId && confirmed.title === row.title && claimMatches(confirmed, owner, nowIso, expiryIso, nonce, { requireNonce: true })) {
      // The row number is now known: cache it so later sheet writes
      // for this task can read one row instead of the whole sheet.
      cacheRowNumber(spreadsheetId, row.taskId, confirmed.rowNumber);
      return {
        claimed: true,
        // The claim handshake reads only the mutable A:P range. Carry
        // the planner's settings from the full snapshot of the same task.
        row: { ...confirmed, durationMinutes: candidate.row.durationMinutes,
          voice: candidate.row.voice, productionEngine: candidate.row.productionEngine },
        classification: candidate.classification,
        attempts: attemptsCount,
        // TC010 resume (Nov 30, 2026): the caller must persist the claim
        // fingerprint in the durable local marker, or a daemon restart
        // loses the job even though the sheet row holds the claim.
        nonce,
        claimTime: nowIso,
        leaseExpiry: expiryIso,
        claimLock
      };
    }
    log.warn(`[SheetClaim] Claim mark verify mismatch for ${row.taskId} (row shows status=${confirmed?.status || '?'} worker=${confirmed?.worker || '?'}); lock released, yielding title`);
    yieldedRowNumbers.add(Number(row.rowNumber));
    await releaseClaimIfOurs(row.rowNumber, preClaimRow, nonce);
    await releaseLock();
  }
  return { claimed: false, row: null, raceYielded: true };
}

module.exports = {
  FOLDER_MIME,
  SPREADSHEET_MIME,
  TITLES_SHEET_NAME,
  VIDEOS_FOLDER_NAME,
  LONGS_FOLDER_NAME,
  LEGACY_VIDEOS_FOLDER_NAME,
  folderNameForMode,
  SHORTS_TITLES_SHEET_NAME,
  SHORTS_VIDEOS_FOLDER_NAME,
  DEFAULT_LEASE_MS,
  TITLE_SHEET_HEADERS,
  MAX_CLAIM_ATTEMPTS,
  driveConfigPath,
  loadSavedDriveConfig,
  saveDriveConfig,
  mergeDriveConfig,
  driveConfigFreshness,
  extractDriveId,
  resolveDriveCredentials,
  clearDriveCaches,
  sheetsQuota,
  createDriveClient,
  parseSheetRows,
  serializeSheetRows,
  classifySheetRow,
  normalizeDedupTitle,
  hasCompletedEvidence,
  orderedSheetCandidates,
  resolveChannelTarget,
  indexVideosMp4,
  titleFromSheet,
  updateSheetRowState,
  claimNextSheetRow,
  claimMatches,
  leaseLostError,
  leaseHeldError,
  renewSheetRowLease,
  startLeaseRenewalTimer,
  isTransientDriveError,
  isDriveQuotaError,
  DRIVE_QUOTA_EXCEEDED,
  withDriveRetry,
  driveRetryDelayMs
};
