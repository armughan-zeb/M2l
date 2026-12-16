'use strict';

// Sheet-claim fixes (Dec 12, 2026): when the CMS is down, workers
// claim from the sheet (source of truth). CMS_OWNED rows become
// claimable after lease expiry (never while live), an undelivered
// finished master parks instead of blocking the queue, Drive/Sheets
// fetches time out on fresh sockets so retries fire, and offline
// completions reconcile on reconnect via snapshot + receipt.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sheet-claim-work-'));
process.env.MUSE_WORK_DIR = workRoot;
process.env.MUSE_DELIVERY_PARK_MS = '60000';

const driveClient = require('../lib/driveClient');
const jobRunner = require('../lib/jobRunner');
const autocontinue = require('../lib/autocontinue');
const config = require('../lib/config');
const { buildQueueSnapshot } = require('../lib/queueSnapshot');

const HOUR = 60 * 60 * 1000;
const iso = ms => new Date(ms).toISOString();

function sheetRow(taskId, title, status, category, extra = {}) {
  return [
    taskId, title, status,
    extra.worker || '', extra.claimTime || '', extra.leaseExpiry || '',
    extra.attempts || '', extra.videoLink || '', extra.error || '',
    extra.completedAt || '', extra.date || '', extra.description || '',
    category, extra.museAction || '', extra.youtubeUrl || '', extra.progress || ''
  ];
}

function mockSheetDrive(sheetId, sheetValues) {
  return {
    async readSpreadsheetValues({ spreadsheetId }) {
      return { source: 'sheets_api', sheetsApiDisabled: false, values: sheetValues.get(spreadsheetId) || [] };
    },
    async writeSpreadsheetValues({ spreadsheetId, rows }) {
      sheetValues.set(spreadsheetId, rows);
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      const values = driveClient.serializeSheetRows([row]).slice(1)[0];
      const arr = [...(sheetValues.get(spreadsheetId) || [])];
      arr[rowNumber - 1] = values;
      sheetValues.set(spreadsheetId, arr);
      return { ok: true, source: 'sheets_api' };
    }
  };
}

function claimOptions(sheetId) {
  return { spreadsheetId: sheetId, workerName: 'Pool worker', queuedOnly: true, retryUncompleted: true, jitterMs: 0 };
}

test('CMS_OWNED classification: expired lease pickable, live lease and no-evidence refused', () => {
  const now = Date.now();
  const base = { taskId: 'VE100', title: 'Waiting', status: 'PROCESSING', category: 'IN_PROGRESS', museAction: 'CMS_OWNED' };
  const expired = driveClient.classifySheetRow(
    { ...base, worker: 'ag 2', claimTime: iso(now - 5 * HOUR), leaseExpiry: iso(now - 4 * HOUR) },
    new Map(), now
  );
  assert.equal(expired.pickable, true);
  assert.equal(expired.category, 'UNCOMPLETED');

  const live = driveClient.classifySheetRow(
    { ...base, worker: 'ag 2', claimTime: iso(now - 60000), leaseExpiry: iso(now + HOUR) },
    new Map(), now
  );
  assert.equal(live.pickable, false);
  assert.equal(live.museAction, 'CMS_OWNED');

  const noEvidence = driveClient.classifySheetRow({ ...base }, new Map(), now);
  assert.equal(noEvidence.pickable, false, 'blank lease + no claimTime is never stolen');

  const staleClaim = driveClient.classifySheetRow(
    { ...base, worker: 'ag 2', claimTime: iso(now - 5 * HOUR), leaseExpiry: '' },
    new Map(), now
  );
  assert.equal(staleClaim.pickable, true);
});

test('CMS down: QUEUED sheet row is claimed offline', async () => {
  const sheetId = 'sheet_queued_1';
  const sheetValues = new Map([[sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('VE101', 'Queued offline', 'QUEUED', 'PENDING')
  ]]]);
  const claimed = await driveClient.claimNextSheetRow(mockSheetDrive(sheetId, sheetValues), claimOptions(sheetId));
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.row.taskId, 'VE101');
  assert.equal(claimed.row.worker, 'Pool worker');
});

test('CMS_OWNED expired-lease row is claimed offline; live lease refused', async () => {
  const now = Date.now();
  const sheetId = 'sheet_cms_owned_1';
  const sheetValues = new Map([[sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('VE102', 'CMS claimed, lease dead', 'PROCESSING', 'IN_PROGRESS', {
      museAction: 'CMS_OWNED', worker: 'ag 2',
      claimTime: iso(now - 5 * HOUR), leaseExpiry: iso(now - 4 * HOUR), attempts: '1'
    })
  ]]]);
  const claimed = await driveClient.claimNextSheetRow(mockSheetDrive(sheetId, sheetValues), claimOptions(sheetId));
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.row.taskId, 'VE102');

  const sheetId2 = 'sheet_cms_owned_2';
  const sheetValues2 = new Map([[sheetId2, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('VE103', 'CMS claimed, lease live', 'PROCESSING', 'IN_PROGRESS', {
      museAction: 'CMS_OWNED', worker: 'ag 2',
      claimTime: iso(now - 60000), leaseExpiry: iso(now + HOUR), attempts: '1'
    })
  ]]]);
  const refused = await driveClient.claimNextSheetRow(mockSheetDrive(sheetId2, sheetValues2), claimOptions(sheetId2));
  assert.equal(refused.claimed, false, 'a live CMS_OWNED lease is never stolen');
});

test('own expired lease claimed; another worker live lease refused', async () => {
  const now = Date.now();
  const sheetId = 'sheet_leases_1';
  const sheetValues = new Map([[sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('VE104', 'Other worker running', 'PROCESSING', 'IN_PROGRESS', {
      worker: 'ag 3', claimTime: iso(now - 60000), leaseExpiry: iso(now + HOUR), attempts: '1'
    }),
    sheetRow('VE105', 'Mine, lease expired', 'PROCESSING', 'IN_PROGRESS', {
      worker: 'Pool worker', claimTime: iso(now - 5 * HOUR), leaseExpiry: iso(now - 4 * HOUR), attempts: '1'
    })
  ]]]);
  const drive = mockSheetDrive(sheetId, sheetValues);
  const claimed = await driveClient.claimNextSheetRow(drive, claimOptions(sheetId));
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.row.taskId, 'VE105');
  const second = await driveClient.claimNextSheetRow(drive, claimOptions(sheetId));
  assert.equal(second.claimed, false, 'the other worker live lease stays untouched');
});

test('undelivered finished master parks, marker clears, next QUEUED row claims', async () => {
  const jobId = 'r_park_blocked';
  const dir = path.join(workRoot, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(2 * 1024 * 1024, 1));
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({
    digest: 'x', job: { jobId, title: 'Blocked GTA master', taskId: 'VE106' }
  }));
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({
    stage: 'video', progress: 99, detail: 'Uploading ORIGINAL master to Google Drive', updatedAt: iso(Date.now())
  }));
  config.writeActiveJob({ jobId, payload: { jobId, title: 'Blocked GTA master' }, attempt: 1, digest: 'x', startedAt: iso(Date.now()) });

  const outcome = await jobRunner.reportExecutionFailure(
    { async fail() { assert.fail('CMS outage must not fail the job'); } },
    jobId, 1, Object.assign(new Error('CMS returned HTTP 530'), { status: 530 })
  );
  assert.equal(outcome.deferred, true);
  assert.equal(outcome.parked, true);
  assert.equal(config.readActiveJob(), null, 'active marker cleared — queue unblocked');
  const park = autocontinue.readDeliveryPark(dir);
  assert.ok(park && park.taskId === 'VE106' && park.count === 1);
  assert.equal(autocontinue.isDeliveryParkedDir(dir), true);

  // Fresh park: orphan scan leaves it alone. Expired park: re-admitted.
  assert.equal(jobRunner.findOrphanedDriveDeliveries(workRoot).some(o => o.jobId === jobId), false);
  const expiredPark = { ...park, retryAfter: iso(Date.now() - 1000) };
  fs.writeFileSync(path.join(dir, 'delivery-parked.json'), JSON.stringify(expiredPark));
  const orphans = jobRunner.findOrphanedDriveDeliveries(workRoot);
  assert.ok(orphans.some(o => o.jobId === jobId && o.taskId === 'VE106'), 'expired park re-admitted as orphan delivery');

  // And the next sheet job claims immediately — no head-of-line wait.
  const sheetId = 'sheet_after_park';
  const sheetValues = new Map([[sheetId, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('VE107', 'Next in queue', 'QUEUED', 'PENDING')
  ]]]);
  const claimed = await driveClient.claimNextSheetRow(mockSheetDrive(sheetId, sheetValues), claimOptions(sheetId));
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.row.taskId, 'VE107');
});

test('transient failure without a master still defers with marker retained', async () => {
  const jobId = 'r_park_nomaster';
  const dir = path.join(workRoot, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ digest: 'x', job: { jobId, title: 'Mid render' } }));
  config.writeActiveJob({ jobId, payload: { jobId, title: 'Mid render' }, attempt: 1, digest: 'x', startedAt: iso(Date.now()) });
  try {
    const outcome = await jobRunner.reportExecutionFailure(
      { async fail() { assert.fail('must not fail'); } },
      jobId, 1, Object.assign(new Error('CMS returned HTTP 502'), { status: 502 })
    );
    assert.equal(outcome.deferred, true);
    assert.notEqual(outcome.parked, true);
    assert.equal(config.readActiveJob()?.jobId, jobId);
  } finally {
    config.clearActiveJob();
  }
});

test('Drive fetch: hung socket times out typed, retry fires on fresh connection', async () => {
  assert.equal(driveClient.isTransientDriveError(Object.assign(new Error('x'), { code: 'DRIVE_FETCH_TIMEOUT' })), true);
  const seen = [];
  let calls = 0;
  const fetchImpl = (url, options = {}) => {
    calls += 1;
    seen.push({ url: String(url), connection: new Headers(options.headers || {}).get('connection'), hasSignal: Boolean(options.signal) });
    if (calls === 1) {
      // Hung socket: never answers until the timeout aborts it.
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        });
      });
    }
    return Promise.resolve({
      ok: true, status: 200,
      headers: new Headers(),
      text: async () => JSON.stringify({ user: { emailAddress: 'muse@example.com' } })
    });
  };
  const drive = driveClient.createDriveClient({
    clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh',
    accessToken: 'token', fetchImpl, fetchTimeoutMs: 50
  });
  const res = await drive.verifyToken();
  assert.equal(res.user.emailAddress, 'muse@example.com');
  assert.equal(calls, 2, 'timeout converted to transient error and retried');
  assert.ok(seen.every(s => s.connection === 'close' && s.hasSignal), 'fresh socket + bounded timeout on every request');
});

test('Drive fetch: transient fetch failed is retried', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) throw new Error('fetch failed');
    return {
      ok: true, status: 200, headers: new Headers(),
      text: async () => JSON.stringify({ user: { emailAddress: 'muse@example.com' } })
    };
  };
  const drive = driveClient.createDriveClient({
    clientId: 'id', clientSecret: 'secret', refreshToken: 'refresh',
    accessToken: 'token', fetchImpl, fetchTimeoutMs: 5000
  });
  const res = await drive.verifyToken();
  assert.equal(res.user.emailAddress, 'muse@example.com');
  assert.equal(calls, 2);
});

test('reconnect: settled drv completion stays out of queued jobs and replays its receipt', async () => {
  const jobId = 'drv_ve108_1';
  const dir = path.join(workRoot, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'drive-job.json'), JSON.stringify({
    jobId, taskId: 'VE108', title: 'Offline finished', channelName: 'VI Explainers',
    channelFolderId: 'ch1', rowNumber: 7, claimedAt: iso(Date.now() - HOUR)
  }));
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({
    stage: 'completed', progress: 100, detail: '100% · Saved in Drive Videos', updatedAt: iso(Date.now())
  }));
  fs.writeFileSync(path.join(dir, 'drive-delivered.json'), JSON.stringify({
    jobId, attempt: 1,
    payload: { driveDelivery: { ok: true, fileId: 'file1', fileName: 'Offline finished - VE108.mp4', taskId: 'VE108' } },
    savedAt: iso(Date.now())
  }));

  const snapshot = buildQueueSnapshot(workRoot, '');
  const entry = snapshot.jobs.find(j => j.jobId === jobId);
  assert.equal(entry, undefined, 'a settled Drive job must not reappear as queued');

  const completed = [];
  const flushed = await jobRunner.flushCompletedReceipts({
    async complete(id, payload) { completed.push({ id, payload }); return { ok: true }; }
  }, workRoot);
  assert.ok(flushed.flushed >= 1);
  assert.ok(completed.some(c => c.id === jobId && c.payload.driveDelivery.taskId === 'VE108'));
  assert.equal(fs.existsSync(path.join(dir, 'drive-delivered.json')), false, 'receipt consumed after replay');
});

test('three deferred reads preserve the checkpoint and release only the matching Drive marker', () => {
  const saved = { jobId: 'drv_deferred', payload: { title: 'Train' },
    driveClaim: { taskId: 'TC123', spreadsheetId: 'temporarily-unavailable' }, executorPid: process.pid };
  const result = { jobId: saved.jobId, deferred: true, reason: 'sheet-unreadable' };
  config.writeActiveJob(saved);
  assert.equal(jobRunner.deferUnreadableClaim(result, 2), false);
  assert.equal(jobRunner.deferUnreadableClaim({ ...result, jobId: 'another' }, 3), false);
  assert.equal(jobRunner.deferUnreadableClaim(result, 3), true);
  assert.equal(config.readActiveJob(), null);
  const checkpoint = JSON.parse(fs.readFileSync(path.join(workRoot, saved.jobId, 'deferred-drive-claim.json')));
  assert.deepEqual(checkpoint.saved.driveClaim, saved.driveClaim);
});
