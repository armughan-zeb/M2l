'use strict';

/**
 * Google Sheets CONNECTOR transport (Dec 19, 2026 — duplication audit F1).
 *
 * The CMS credential's Google Cloud project has no Sheets API enabled,
 * so sheet writes fell back to CSV whole-sheet rewrites that can erase
 * another worker's claim. The operator cannot enable the Sheets API,
 * but the Muse Google Sheets connector is connected on the worker VM:
 * it performs real cell-level values.get / values.update and the
 * conditional findReplace reservation through
 * `/opt/hatch/bin/hatch_gws_cli sheets ...`.
 *
 * This module is the ONLY place that shells out to that CLI. Callers
 * (lib/driveClient.js) prefer it when connected, then the CMS-credential
 * Sheets API, then — loudly — the CSV fallback. On worker VMs without
 * the connector it degrades gracefully: status is cached, one guidance
 * log line is emitted, and no crash loop is possible.
 *
 * Env: VIDZEO_SHEETS_TRANSPORT=connector|api|csv forces a transport
 * (default auto). VIDZEO_SHEETS_CLI overrides the CLI path (tests).
 *
 * Dec 19, 2026 — CMS-offline discovery: this module is also the only
 * place that shells out for Drive CONNECTOR discovery (the last rung
 * of the lib/driveQueue.js ladder): when catalog, shared queue and
 * root listing all yield zero scans, `drive files list` searches for
 * the per-channel queue spreadsheets by exact name. Bounded timeout,
 * typed error kinds, and a failure cooldown so a disconnected
 * connector or a denied approval cannot spam a card every scan pass.
 */

const { execFile } = require('node:child_process');
const log = require('./log');

const DEFAULT_CLI = '/opt/hatch/bin/hatch_gws_cli';
const STATUS_TTL_MS = 5 * 60 * 1000;
const CALL_TIMEOUT_MS = 60_000; // raised from 45s Dec 19, 2026 (scan timeout discipline)
// Shared-sheet writes (anyone-with-link queue sheets) classify as
// `values.update.shared` / `batch_update.shared`, whose connector
// permission defaults to Ask with no Always-allow button — every
// write pops an approval card on the operator (Dec 19, 2026). When a
// write stalls on approval (timeout) or is denied, block further
// connector writes for this long: callers fall back immediately and
// no new card is generated. Reads stay auto-allowed and unaffected.
const WRITE_BLOCK_MS = 30 * 60 * 1000;

function transportMode(env = process.env) {
  const raw = String(env.VIDZEO_SHEETS_TRANSPORT || '').trim().toLowerCase();
  return ['connector', 'api', 'csv'].includes(raw) ? raw : 'auto';
}

function classifyConnectorError(error, stdout = '', stderr = '') {
  const text = `${error?.message || ''} ${stdout} ${stderr}`;
  if (/not_connected|connection_required|not connected/i.test(text)) return 'not_connected';
  if (/insufficientFilePermissions|insufficient permissions|permission denied|403|forbidden/i.test(text)) return 'permission';
  if (/approval|denied by user|user denied/i.test(text)) return 'approval_denied';
  if (/timed out|timeout|ETIMEDOUT/i.test(text) || error?.killed) return 'timeout';
  if (/ENOENT|no such file/i.test(text)) return 'cli_missing';
  return 'connector_error';
}

function createSheetsConnector({
  execImpl = null,
  cliPath = process.env.VIDZEO_SHEETS_CLI || DEFAULT_CLI,
  timeoutMs = CALL_TIMEOUT_MS,
  statusTtlMs = STATUS_TTL_MS,
  writeBlockMs = Number(process.env.VIDZEO_SHEETS_WRITE_BLOCK_MS) > 0
    ? Number(process.env.VIDZEO_SHEETS_WRITE_BLOCK_MS) : WRITE_BLOCK_MS,
  nowFn = Date.now
} = {}) {
  const run = execImpl || ((file, args, opts) => new Promise((resolve, reject) => {
    execFile(file, args, opts, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
      } else resolve({ stdout, stderr });
    });
  }));

  let statusCache = null; // { connected, at }
  let guidanceLogged = false;
  const tabIdCache = new Map();
  // Drive-discovery failure cooldown: one failed/denied connector
  // search suppresses retries for STATUS_TTL_MS (the error is
  // re-thrown from cache, no new CLI call, no new approval card).
  let driveDiscoveryFailure = null; // { error, at }
  let driveDiscoveryCache = null; // { files, at } — success cached too
  let writesBlockedUntil = 0; // approval circuit breaker (see WRITE_BLOCK_MS)

  function assertWritesAllowed() {
    if (nowFn() < writesBlockedUntil) {
      throw Object.assign(
        new Error('Sheets connector writes approval-blocked (shared-sheet Ask permission); falling back without a new approval card'),
        { code: 'SHEETS_CONNECTOR_APPROVAL_BLOCKED', connectorKind: 'approval_blocked' }
      );
    }
  }

  async function guardedWrite(fn) {
    assertWritesAllowed();
    try {
      const res = await fn();
      writesBlockedUntil = 0;
      return res;
    } catch (error) {
      if (error.connectorKind === 'approval_denied' || error.connectorKind === 'timeout') {
        writesBlockedUntil = nowFn() + writeBlockMs;
        log.warn(`[SheetsTransport] Connector write ${error.connectorKind} — approval circuit breaker open for ${Math.round(writeBlockMs / 60000)}min; sheet writes fall back, no further approval cards`);
      }
      throw error;
    }
  }

  async function call(args) {
    let stdout;
    try {
      ({ stdout } = await run(cliPath, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }));
    } catch (error) {
      const kind = classifyConnectorError(error, error.stdout || '', error.stderr || '');
      const detail = String(error.stderr || error.stdout || error.message || '').trim().slice(0, 300);
      throw Object.assign(
        new Error(`Sheets connector ${args.slice(0, 3).join(' ')} failed (${kind})${detail ? ': ' + detail : ''}`),
        { code: 'SHEETS_CONNECTOR_' + kind.toUpperCase(), connectorKind: kind, cause: error }
      );
    }
    try {
      return JSON.parse(stdout);
    } catch {
      throw Object.assign(
        new Error(`Sheets connector returned non-JSON output: ${String(stdout).slice(0, 200)}`),
        { code: 'SHEETS_CONNECTOR_BAD_JSON', connectorKind: 'connector_error' }
      );
    }
  }

  /** Cached connection probe. Never throws. */
  async function status({ force = false } = {}) {
    const now = nowFn();
    if (!force && statusCache && now - statusCache.at < statusTtlMs) return statusCache;
    let connected = false;
    let reason = '';
    try {
      const res = await call(['sheets', 'status']);
      connected = res?.status === 'connected';
      reason = connected ? '' : String(res?.reason || res?.status || 'not_connected');
    } catch (error) {
      reason = error.connectorKind || 'connector_error';
    }
    statusCache = { connected, reason, at: now };
    if (!connected && !guidanceLogged) {
      guidanceLogged = true;
      log.warn(`[SheetsTransport] Google Sheets connector not connected on this worker (${reason}) — sheet writes fall back to CMS-credential Sheets API / CSV. Connect Google Sheets on this VM (and set sheet-write permission to Always allow) for cell-level claim safety.`);
    }
    if (connected) guidanceLogged = false;
    return statusCache;
  }

  async function available() {
    return (await status()).connected;
  }

  async function valuesGet(spreadsheetId, range = 'A1:Z') {
    const res = await call(['sheets', 'spreadsheets', 'values', 'get',
      '--params', JSON.stringify({ spreadsheetId, range })]);
    return Array.isArray(res?.values) ? res.values : [];
  }

  /** One batch read of several ranges (fast pick: single round trip). */
  async function valuesBatchGet(spreadsheetId, ranges) {
    const res = await call(['sheets', 'spreadsheets', 'values', 'batchGet',
      '--params', JSON.stringify({ spreadsheetId, ranges })]);
    return (res?.valueRanges || []).map(v => Array.isArray(v.values) ? v.values : []);
  }

  async function valuesUpdate(spreadsheetId, range, values) {
    return guardedWrite(() => call(['sheets', 'spreadsheets', 'values', 'update',
      '--params', JSON.stringify({ spreadsheetId, range, valueInputOption: 'RAW' }),
      '--json', JSON.stringify({ range, majorDimension: 'ROWS', values })]));
  }

  async function firstTabId(spreadsheetId) {
    if (tabIdCache.has(spreadsheetId)) return tabIdCache.get(spreadsheetId);
    const meta = await call(['sheets', 'spreadsheets', 'get',
      '--params', JSON.stringify({ spreadsheetId, fields: 'sheets(properties(sheetId,title))' })]);
    const id = meta?.sheets?.[0]?.properties?.sheetId;
    if (!Number.isInteger(id)) throw new Error('Sheets connector: cannot identify queue sheet tab');
    tabIdCache.set(spreadsheetId, id);
    return id;
  }

  /**
   * Conditional single-cell reservation: replace the status cell only
   * while it still holds `expected`. True iff exactly one occurrence
   * changed — the atomic claim primitive, identical semantics to the
   * Sheets API findReplace path.
   */
  async function reserveStatus({ spreadsheetId, rowNumber, expected, token }) {
    assertWritesAllowed();
    const sheetId = await firstTabId(spreadsheetId);
    const body = {
      requests: [{
        findReplace: {
          range: {
            sheetId,
            startRowIndex: rowNumber - 1,
            endRowIndex: rowNumber,
            startColumnIndex: 2,
            endColumnIndex: 3
          },
          find: expected,
          replacement: token,
          matchEntireCell: true,
          matchCase: true
        }
      }]
    };
    const res = await guardedWrite(() => call(['sheets', 'spreadsheets', 'batchUpdate',
      '--params', JSON.stringify({ spreadsheetId }),
      '--json', JSON.stringify(body)]));
    return res?.replies?.[0]?.findReplace?.occurrencesChanged === 1;
  }

  /** Drive connector: list files matching a Drive query. */
  async function driveFilesList({ q = '', pageSize = 100 } = {}) {
    const res = await call(['drive', 'files', 'list', '--params', JSON.stringify({
      q,
      pageSize: Math.min(1000, Math.max(1, Number(pageSize) || 100)),
      fields: 'files(id,name,mimeType,parents,trashed,webViewLink,modifiedTime)',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true
    })]);
    return Array.isArray(res?.files) ? res.files : [];
  }

  /** Drive connector: one file's metadata (channel-folder name). */
  async function driveFileGet(fileId) {
    return call(['drive', 'files', 'get', '--params', JSON.stringify({
      fileId, fields: 'id,name,mimeType,parents,trashed,webViewLink', supportsAllDrives: true
    })]);
  }

  /**
   * Last-rung discovery: find every channel queue spreadsheet by its
   * exact name. Returns raw file records ({ id, name, mimeType,
   * parents }); lib/driveQueue.js validates parentage before any
   * scan is built from them. Throws a typed connector error; a
   * failure is cached for STATUS_TTL_MS so repeated idle scans do
   * not re-shell the CLI (or re-prompt for approval) in a loop.
   */
  async function listQueueSpreadsheets({ sheetNames = ['Titles & Production Queue', 'Shorts Titles & Production Queue'] } = {}) {
    const now = nowFn();
    if (driveDiscoveryFailure && now - driveDiscoveryFailure.at < statusTtlMs) {
      throw driveDiscoveryFailure.error;
    }
    if (driveDiscoveryCache && now - driveDiscoveryCache.at < statusTtlMs) {
      return driveDiscoveryCache.files;
    }
    try {
      const found = [];
      for (const name of sheetNames) {
        const escaped = String(name).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
        const files = await driveFilesList({
          q: `name = '${escaped}' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false`,
          pageSize: 200
        });
        found.push(...files);
      }
      driveDiscoveryFailure = null;
      driveDiscoveryCache = { files: found, at: nowFn() };
      return found;
    } catch (error) {
      driveDiscoveryFailure = { error, at: nowFn() };
      throw error;
    }
  }

  return {
    status, available, valuesGet, valuesBatchGet, valuesUpdate, reserveStatus,
    driveFilesList, driveFileGet, listQueueSpreadsheets, call, cliPath
  };
}

let shared = null;
function defaultSheetsConnector() {
  if (!shared) shared = createSheetsConnector();
  return shared;
}

module.exports = {
  createSheetsConnector,
  defaultSheetsConnector,
  // Same shared instance: Sheets writes and Drive discovery shell
  // out through one module/one CLI path.
  createGoogleConnector: createSheetsConnector,
  defaultGoogleConnector: defaultSheetsConnector,
  transportMode,
  classifyConnectorError,
  DEFAULT_CLI
};
