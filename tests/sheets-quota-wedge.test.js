'use strict';

// Dec 28, 2026 — daemon wedge / Sheets quota burn.
// Reconciliation + scans re-read every sheet every cycle, retried
// through 429s, blocked the poll loop past the watchdog threshold,
// and the watchdog restart re-burned quota on startup. These tests
// pin: quota park with backoff (fail-fast, no network), shared scan
// cache (one read per sheet per cycle), scan/reconciliation stopping
// at the first quota park, and watchdog busy-scan vs true wedge.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sheetsQuota = require('../lib/sheetsQuota');
const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');
const jobRunner = require('../lib/jobRunner');
const { isWatchdogIdle, decideWatchdogAction } = require('../lib/watchdogIdle');

const QUOTA_MSG = "Quota exceeded for quota metric 'Read requests' and limit 'Read requests per minute per user' of service 'sheets.googleapis.com' for consumer 'project_number:1'.";

function quotaError() {
  return Object.assign(new Error(QUOTA_MSG), { status: 429, code: 'RESOURCE_EXHAUSTED' });
}

test.beforeEach(() => sheetsQuota.clearSheetsQuotaState());
test.afterEach(() => sheetsQuota.clearSheetsQuotaState());

test('quota classification: sheets read 429 yes, drive upload 429 no', () => {
  assert.equal(sheetsQuota.isSheetsQuotaError(quotaError()), true);
  assert.equal(sheetsQuota.isSheetsQuotaError(Object.assign(new Error('rate limit'), { status: 429 })), false);
  assert.equal(sheetsQuota.isSheetsQuotaError(new Error('fetch failed')), false);
  assert.equal(sheetsQuota.isSheetsQuotaError(null), false);
});

test('quota park: first 429 parks, parked reads fail fast, backoff doubles, success resets', () => {
  const t0 = 1_000_000;
  const parked = sheetsQuota.noteSheetsQuotaError(quotaError(), t0);
  assert.equal(parked.code, 'SHEETS_QUOTA_PARKED');
  assert.equal(parked.status, 429);
  assert.ok(parked.retryAfterMs >= 65_000 && parked.retryAfterMs < 75_000);
  assert.throws(() => sheetsQuota.assertSheetsReadsAllowed(t0 + 1000), /quota parked/);
  // After the window reads are allowed again (recovery).
  sheetsQuota.assertSheetsReadsAllowed(t0 + parked.retryAfterMs + 1);
  // Consecutive park doubles the window.
  const second = sheetsQuota.noteSheetsQuotaError(quotaError(), t0 + parked.retryAfterMs + 1);
  assert.ok(second.retryAfterMs >= 130_000, `expected doubled park, got ${second.retryAfterMs}`);
  // A successful read resets escalation.
  sheetsQuota.noteSheetsReadSuccess();
  sheetsQuota.clearSheetsQuotaState();
  const third = sheetsQuota.noteSheetsQuotaError(quotaError(), t0);
  assert.ok(third.retryAfterMs < 75_000);
});

test('shared scan cache: one network read per sheet per cycle, failures evict', async () => {
  let calls = 0;
  const fn = async () => { calls += 1; return { values: [[calls]] }; };
  const [a, b] = await Promise.all([
    sheetsQuota.sharedScanRead('sheet-1', fn),
    sheetsQuota.sharedScanRead('sheet-1', fn)
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a, b);
  await sheetsQuota.sharedScanRead('sheet-1', fn);
  assert.equal(calls, 1, 'cached within TTL');
  await sheetsQuota.sharedScanRead('sheet-2', fn);
  assert.equal(calls, 2, 'different sheet reads separately');
  let failCalls = 0;
  await assert.rejects(sheetsQuota.sharedScanRead('sheet-3', async () => { failCalls += 1; throw new Error('boom'); }));
  await assert.rejects(sheetsQuota.sharedScanRead('sheet-3', async () => { failCalls += 1; throw new Error('boom'); }));
  assert.equal(failCalls, 2, 'failures are not cached');
});

test('driveClient read: quota 429 parks with no internal retry; parked read makes zero network calls', async () => {
  let fetches = 0;
  const fetchImpl = async (url) => {
    fetches += 1;
    if (String(url).includes('oauth2.googleapis.com')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ access_token: 'tok', expires_in: 3600 }) };
    }
    return {
      ok: false, status: 429, headers: new Headers(),
      text: async () => JSON.stringify({ error: { message: QUOTA_MSG, status: 'RESOURCE_EXHAUSTED', errors: [{ reason: 'rateLimitExceeded' }] } })
    };
  };
  const drive = driveClient.createDriveClient({
    clientId: 'cid', clientSecret: 'sec', refreshToken: 'ref',
    fetchImpl, sheetsTransport: 'api'
  });
  await assert.rejects(
    drive.readSpreadsheetValues({ spreadsheetId: 'sheet-a', sharedScan: true }),
    (err) => err.code === 'SHEETS_QUOTA_PARKED'
  );
  const afterFirst = fetches;
  assert.equal(afterFirst, 2, 'one token fetch + exactly one sheets read (no 3x retry burn)');
  // Parked: next reads (scan or claim-class) fail fast locally.
  await assert.rejects(drive.readSpreadsheetValues({ spreadsheetId: 'sheet-b', sharedScan: true }), /quota parked/);
  await assert.rejects(drive.readSpreadsheetValues({ spreadsheetId: 'sheet-c' }), /quota parked/);
  assert.equal(fetches, afterFirst, 'zero network while parked');
});

test('driveClient sharedScan: repeated scan reads of same sheet hit network once; fresh reads do not use cache', async () => {
  let sheetFetches = 0;
  const fetchImpl = async (url) => {
    if (String(url).includes('oauth2.googleapis.com')) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ access_token: 'tok', expires_in: 3600 }) };
    }
    sheetFetches += 1;
    return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ values: [['Task ID'], ['T1']] }) };
  };
  const drive = driveClient.createDriveClient({
    clientId: 'cid', clientSecret: 'sec', refreshToken: 'ref',
    fetchImpl, sheetsTransport: 'api'
  });
  await drive.readSpreadsheetValues({ spreadsheetId: 's1', sharedScan: true });
  await drive.readSpreadsheetValues({ spreadsheetId: 's1', sharedScan: true });
  assert.equal(sheetFetches, 1, 'reconciliation + scan in same cycle share one read');
  await drive.readSpreadsheetValues({ spreadsheetId: 's1' });
  assert.equal(sheetFetches, 2, 'claim-class read stays fresh');
});

test('scan batch: first quota 429 stops batch, remaining channels reported quota_parked unread', async () => {
  const header = ['Task ID', 'Title', 'Status', 'Worker', 'Attempts', 'Lease Expiry', 'Video Link', 'Progress', 'Error'];
  let reads = 0;
  const fakeDrive = {
    readSpreadsheetValues: async ({ spreadsheetId }) => {
      reads += 1;
      if (spreadsheetId === 'quota-sheet') throw Object.assign(new Error(QUOTA_MSG), { status: 429, code: 'SHEETS_QUOTA_PARKED', quotaParked: true });
      return { values: [header, ['T9', 'Later Title', 'QUEUED', '', '0', '', '', '', '']] };
    },
    listChildren: async () => []
  };
  const reports = [];
  const picked = await driveQueue.selectNextRootChannelCandidate(fakeDrive, 'root', {
    workerName: 'ag 1',
    scanRetryDelayMs: 0,
    channelDefaults: [
      { channelName: 'Quota', driveFolderId: 'f1', titlesSheetId: 'quota-sheet' },
      ...Array.from({ length: 7 }, (_, i) => ({ channelName: `Later${i}`, driveFolderId: `f${i + 2}`, titlesSheetId: `later${i}-sheet` }))
    ],
    onChannelScanned: (r) => reports.push(r)
  });
  // Up to 3 scan workers read in parallel; after the park lands no
  // new channel read starts — the rest report quota_parked unread.
  assert.ok(reads <= 3, `expected at most the 3 in-flight reads, got ${reads}`);
  assert.ok(reports.filter(r => r.failureReason === 'quota_parked').length >= 3, 'remaining channels reported quota_parked, not silently dropped');
});

test('reconciliation: quota park stops sheet phase after first read, orphans parked not failed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm2l-quota-rec-'));
  const dir = path.join(root, 'drv_qq001_1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(4096, 1));
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({
    stage: 'Drive', progress: 99, detail: 'Uploading Some Title - QQ001.mp4 (100%)',
    updatedAt: new Date().toISOString()
  }));
  const orphans = jobRunner.findOrphanedDriveDeliveries(root);
  assert.equal(orphans.length, 1);
  let reads = 0;
  const fakeDrive = {
    readSpreadsheetValues: async () => {
      reads += 1;
      throw Object.assign(new Error(QUOTA_MSG), { status: 429, code: 'SHEETS_QUOTA_PARKED', quotaParked: true });
    },
    findByQuery: async () => []
  };
  const channelDefaults = Array.from({ length: 18 }, (_, i) => ({
    channelName: `Chan${i}`, titlesSheetId: `sheet-${i}`, shortsTitlesSheetId: `shorts-${i}`, videosFolderId: 'videos'
  }));
  const rec = await jobRunner.reconcileOrphanReceipts(fakeDrive, root, orphans, { channelDefaults });
  assert.equal(reads, 1, 'stops at first quota park instead of reading all 36 sheets');
  assert.equal(rec.adopted.length, 0);
  assert.equal(rec.parked.length, 1, 'orphan parked for next cycle, never failed');
  fs.rmSync(root, { recursive: true, force: true });
});

test('watchdog: busy scan is not idle; busy past cap is a true wedge', () => {
  const now = 10_000_000;
  assert.equal(isWatchdogIdle({ nowMs: now, loopBusySinceMs: now - 180_000 }), false, '3-min scan = busy');
  assert.equal(isWatchdogIdle({ nowMs: now, loopBusySinceMs: now - 11 * 60_000 }), true, 'past cap = wedge');
  assert.equal(isWatchdogIdle({ nowMs: now, loopBusySinceMs: 0 }), true);
  // End-to-end decision: busy loop never reaches restart.
  const base = { probeOk: true, pollAgeMs: 300_000, nowMs: now, lastPollAttemptAt: now - 300_000, lastWakeAt: now - 200_000, wakePollAttemptAt: now - 300_000 };
  assert.equal(decideWatchdogAction({ ...base, isIdle: isWatchdogIdle({ nowMs: now, loopBusySinceMs: now - 180_000 }) }), 'none');
  assert.equal(decideWatchdogAction({ ...base, isIdle: isWatchdogIdle({ nowMs: now, loopBusySinceMs: now - 11 * 60_000 }) }), 'restart');
});
