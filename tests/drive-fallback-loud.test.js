'use strict';

// Loud Drive fallback (Dec 7, 2026).
//
// Live bug: after a VM reboot the daemon recovered in 1 minute, but the
// CMS API 502'd for 3 hours and the daemon's Drive-queue fallback ran
// ~70 times, found nothing, and logged NOTHING — the user believed the
// worker was dead for 3 hours. Three causes, each tested here:
//
//   1. tryDriveCloudQueuePass returned false silently in every
//      no-candidate case (no scan summary anywhere).
//   2. classifySheetRow: an IN_PROGRESS row with a blank/missing
//      leaseExpiry got leaseMs=NaN -> SKIP_RUNNING, pickable:false,
//      FOREVER. The live queue had 7 such stuck rows (VE010, VE006,
//      VE011, VE001, VE030, VE031, TC033) no worker would ever retry.
//   3. orderedSheetCandidates with queuedOnly:true excluded
//      UNCOMPLETED rows with attempts=0 — explicitly outstanding work —
//      so the fallback could not pick them even with nothing else queued.
//
// The fake Drive below is a two-channel in-memory sheet store (one
// values array per spreadsheet id), following the pattern in
// tests/drive-lease-renewal.test.js.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

// Point the worker state at a scratch dir BEFORE requiring the libs:
// lib/config.js reads MUSE_WORK_DIR at load time.
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-fallback-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');

const NOW_MS = Date.parse('2026-12-07T12:00:00Z');
const iso = ms => new Date(ms).toISOString();
const MIN = 60 * 1000;

function sheetRow(taskId, title, status, extra = {}) {
  return [
    taskId, title, status,
    extra.worker || '', extra.claimTime || '', extra.leaseExpiry || '',
    extra.attempts || '', extra.videoLink || '', extra.error || '',
    extra.completedAt || '', extra.date || '', extra.description || '',
    extra.category || '', extra.museAction || '', extra.youtubeUrl || '',
    extra.progress || ''
  ];
}

function rowObj(taskId, title, status, extra = {}) {
  return {
    rowNumber: extra.rowNumber || 1,
    taskId, title, status,
    worker: extra.worker || '',
    claimTime: extra.claimTime || '',
    leaseExpiry: extra.leaseExpiry || '',
    attempts: extra.attempts || '',
    videoLink: extra.videoLink || '',
    error: extra.error || '',
    completedAt: extra.completedAt || '',
    date: extra.date || '',
    description: extra.description || '',
    category: extra.category || '',
    museAction: extra.museAction || '',
    youtubeUrl: extra.youtubeUrl || '',
    progress: extra.progress || ''
  };
}

function createFakeDrive() {
  const rootId = 'root_channels_12345';
  const channels = [
    { folderId: 'ch_ve_1234', videosId: 'vid_ve_1234', sheetId: 'sheet_ve_1234', name: 'VI Explainers' },
    { folderId: 'ch_ad_1234', videosId: 'vid_ad_1234', sheetId: 'sheet_ad_1234', name: 'After Death' }
  ];
  const files = new Map([
    [rootId, { id: rootId, name: 'Channels', mimeType: driveClient.FOLDER_MIME, parents: [] }]
  ]);
  for (const ch of channels) {
    files.set(ch.folderId, { id: ch.folderId, name: ch.name, mimeType: driveClient.FOLDER_MIME, parents: [rootId] });
    files.set(ch.videosId, { id: ch.videosId, name: 'Videos', mimeType: driveClient.FOLDER_MIME, parents: [ch.folderId] });
    files.set(ch.sheetId, { id: ch.sheetId, name: 'Titles & Production Queue', mimeType: driveClient.SPREADSHEET_MIME, parents: [ch.folderId] });
  }
  const sheets = new Map(channels.map(ch => [ch.sheetId, [driveClient.TITLE_SHEET_HEADERS]]));
  const failSheetIds = new Set();

  const drive = {
    async getFile(id) {
      const f = files.get(id);
      if (!f) throw new Error('Drive file not found: ' + id);
      return f;
    },
    async findByQuery({ parentId = '', name = '', mimeType = '' } = {}) {
      return [...files.values()].filter(f =>
        !f.trashed &&
        (!parentId || (f.parents || []).includes(parentId)) &&
        (!name || f.name === name) &&
        (!mimeType || f.mimeType === mimeType)
      );
    },
    async listFiles({ q = '' } = {}) {
      const pMatch = q.match(/'([^']+)' in parents/);
      return [...files.values()].filter(f => !f.trashed && (!pMatch || (f.parents || []).includes(pMatch[1])));
    },
    async readSpreadsheetValues({ spreadsheetId, range = 'A1:Z2000' } = {}) {
      if (failSheetIds.has(spreadsheetId)) throw new Error('Drive sheet read failed (simulated): ' + spreadsheetId);
      const values = sheets.get(spreadsheetId) || [];
      const m = String(range || '').match(/^A(\d+):P\1$/);
      if (m) {
        const idx = Number(m[1]) - 1;
        return { source: 'sheets_api', sheetsApiDisabled: false, values: values[idx] ? [values[idx]] : [] };
      }
      return { source: 'sheets_api', sheetsApiDisabled: false, values: [...values] };
    },
    async writeSpreadsheetValues({ spreadsheetId, rows }) {
      sheets.set(spreadsheetId, rows);
      return { source: 'sheets_api', sheetsApiDisabled: false };
    },
    async updateSheetRowValues({ spreadsheetId, rowNumber, row }) {
      const serialized = driveClient.serializeSheetRows([row]).slice(1)[0];
      const next = [...(sheets.get(spreadsheetId) || [])];
      next[rowNumber - 1] = serialized;
      sheets.set(spreadsheetId, next);
      return { ok: true, source: 'sheets_api' };
    }
  };

  const readRow = (sheetId, taskId) => {
    const parsed = driveClient.parseSheetRows(sheets.get(sheetId) || []);
    return parsed.rows.find(r => r.taskId === taskId) || null;
  };

  return {
    rootId, channels, drive, failSheetIds, readRow,
    setRows: (sheetId, rows) => { sheets.set(sheetId, [driveClient.TITLE_SHEET_HEADERS, ...rows]); }
  };
}

// ---------------------------------------------------------------------------
// Fix 2 — blank-lease demotion in classifySheetRow
// ---------------------------------------------------------------------------

test('blank lease + no claimTime demotes a stuck IN_PROGRESS row to retryable UNCOMPLETED', () => {
  const cls = driveClient.classifySheetRow(
    rowObj('VE010', 'Stuck Row', 'IN_PROGRESS', { category: 'IN_PROGRESS', worker: 'ag 1' }),
    new Map(), NOW_MS
  );
  assert.equal(cls.category, 'UNCOMPLETED');
  assert.equal(cls.pickable, true);
  assert.equal(cls.expiredLease, true);
  assert.equal(cls.blankLease, true);
});

test('blank lease + claimTime older than a lease window demotes to retryable UNCOMPLETED', () => {
  const cls = driveClient.classifySheetRow(
    rowObj('VE006', 'Old Claim', 'IN_PROGRESS', {
      category: 'IN_PROGRESS', worker: 'ag 1', claimTime: iso(NOW_MS - 2 * 60 * MIN)
    }),
    new Map(), NOW_MS
  );
  assert.equal(cls.category, 'UNCOMPLETED');
  assert.equal(cls.pickable, true);
  assert.equal(cls.blankLease, true);
});

test('blank lease + unparseable claimTime demotes to retryable UNCOMPLETED', () => {
  const cls = driveClient.classifySheetRow(
    rowObj('VE011', 'Garbage Claim', 'IN_PROGRESS', {
      category: 'IN_PROGRESS', worker: 'ag 1', claimTime: 'yesterday'
    }),
    new Map(), NOW_MS
  );
  assert.equal(cls.category, 'UNCOMPLETED');
  assert.equal(cls.pickable, true);
});

test('blank lease + fresh claimTime still skips as running (claim in flight, lease not yet stamped)', () => {
  const cls = driveClient.classifySheetRow(
    rowObj('VE030', 'Fresh Claim', 'IN_PROGRESS', {
      category: 'IN_PROGRESS', worker: 'ag 1', claimTime: iso(NOW_MS - 5 * MIN)
    }),
    new Map(), NOW_MS
  );
  assert.equal(cls.category, 'IN_PROGRESS');
  assert.equal(cls.museAction, 'SKIP_RUNNING');
  assert.equal(cls.pickable, false);
});

test('garbage leaseExpiry string + no claimTime demotes to retryable UNCOMPLETED', () => {
  const cls = driveClient.classifySheetRow(
    rowObj('VE031', 'Garbage Lease', 'IN_PROGRESS', {
      category: 'IN_PROGRESS', worker: 'ag 1', leaseExpiry: 'not-a-date'
    }),
    new Map(), NOW_MS
  );
  assert.equal(cls.category, 'UNCOMPLETED');
  assert.equal(cls.pickable, true);
  assert.equal(cls.blankLease, true);
});

test('valid unexpired lease still skips as running', () => {
  const cls = driveClient.classifySheetRow(
    rowObj('VE001', 'Live Lease', 'IN_PROGRESS', {
      category: 'IN_PROGRESS', worker: 'ag 2',
      claimTime: iso(NOW_MS - 10 * MIN), leaseExpiry: iso(NOW_MS + 35 * MIN)
    }),
    new Map(), NOW_MS
  );
  assert.equal(cls.category, 'IN_PROGRESS');
  assert.equal(cls.museAction, 'SKIP_RUNNING');
  assert.equal(cls.pickable, false);
});

test('expired parseable lease still demotes to retryable UNCOMPLETED (regression)', () => {
  const cls = driveClient.classifySheetRow(
    rowObj('TC033', 'Expired Lease', 'IN_PROGRESS', {
      category: 'IN_PROGRESS', worker: 'ag 1',
      claimTime: iso(NOW_MS - 2 * 60 * MIN), leaseExpiry: iso(NOW_MS - 60 * MIN)
    }),
    new Map(), NOW_MS
  );
  assert.equal(cls.category, 'UNCOMPLETED');
  assert.equal(cls.pickable, true);
  assert.equal(cls.expiredLease, true);
  assert.equal(cls.blankLease, undefined);
});

// ---------------------------------------------------------------------------
// Fix 3 — zero-attempt UNCOMPLETED retry in the fallback (queuedOnly) path
// ---------------------------------------------------------------------------

function classifiedEntries(rows) {
  return rows.map(row => ({ row, classification: driveClient.classifySheetRow(row, new Map(), NOW_MS) }));
}

test('fallback picks an UNCOMPLETED row with 0 attempts', () => {
  const entries = classifiedEntries([
    rowObj('AD001', 'Never Tried', 'UNCOMPLETED', { attempts: '0' })
  ]);
  const picked = driveClient.orderedSheetCandidates(entries, { queuedOnly: true, retryUncompleted: true });
  assert.equal(picked.length, 1);
  assert.equal(picked[0].row.taskId, 'AD001');
});

test('fallback picks QUEUED before a 0-attempt UNCOMPLETED row', () => {
  const entries = classifiedEntries([
    rowObj('AD002', 'Failed Once', 'UNCOMPLETED', { attempts: '0' }),
    rowObj('VE100', 'Queued Title', 'QUEUED', { category: 'PENDING' })
  ]);
  const picked = driveClient.orderedSheetCandidates(entries, { queuedOnly: true, retryUncompleted: true });
  assert.equal(picked[0].row.taskId, 'VE100');
  assert.equal(picked[1].row.taskId, 'AD002');
});

test('fallback still respects the MAX_CLAIM_ATTEMPTS=3 cap', () => {
  const entries = classifiedEntries([
    rowObj('AD003', 'Failed Thrice', 'UNCOMPLETED', { attempts: '3' })
  ]);
  const picked = driveClient.orderedSheetCandidates(entries, { queuedOnly: true, retryUncompleted: true });
  assert.equal(picked.length, 0);
});

test('fallback picks UNCOMPLETED with 1-2 attempts (regression)', () => {
  const entries = classifiedEntries([
    rowObj('AD004', 'Failed Twice', 'UNCOMPLETED', { attempts: '2' })
  ]);
  const picked = driveClient.orderedSheetCandidates(entries, { queuedOnly: true, retryUncompleted: true });
  assert.equal(picked.length, 1);
  assert.equal(picked[0].row.taskId, 'AD004');
});

test('fallback never picks planned rows', () => {
  const entries = classifiedEntries([
    rowObj('VE200', 'Unreleased Backlog', 'planned', { category: 'PENDING' })
  ]);
  const picked = driveClient.orderedSheetCandidates(entries, { queuedOnly: true, retryUncompleted: true });
  assert.equal(picked.length, 0);
});

test('non-fallback ordering unchanged: planned first, then UNCOMPLETED-0 (regression)', () => {
  const entries = classifiedEntries([
    rowObj('AD005', 'Failed Once', 'UNCOMPLETED', { attempts: '0' }),
    rowObj('VE201', 'Planned Title', 'planned', { category: 'PENDING' })
  ]);
  const picked = driveClient.orderedSheetCandidates(entries, { queuedOnly: false, retryUncompleted: true });
  assert.equal(picked[0].row.taskId, 'VE201');
  assert.equal(picked[1].row.taskId, 'AD005');
});

// ---------------------------------------------------------------------------
// Fix 1 — loud scan: per-channel census + one-line summary
// ---------------------------------------------------------------------------

test('summarizeChannelScan splits counts by classification, including blank-lease', () => {
  const entries = classifiedEntries([
    rowObj('VE100', 'Queued Title', 'QUEUED', { category: 'PENDING' }),
    rowObj('VE200', 'Planned One', 'planned', { category: 'PENDING' }),
    rowObj('VE201', 'Planned Two', 'planned', { category: 'PENDING' }),
    rowObj('AD001', 'Never Tried', 'UNCOMPLETED', { attempts: '0' }),
    rowObj('AD003', 'Failed Thrice', 'UNCOMPLETED', { attempts: '3' }),
    rowObj('VE030', 'Fresh Claim', 'IN_PROGRESS', {
      category: 'IN_PROGRESS', worker: 'ag 1', claimTime: iso(NOW_MS - 5 * MIN)
    }),
    rowObj('VE300', 'Published One', 'COMPLETED', { category: 'PUBLISHED' }),
    rowObj('VE301', 'Archived One', 'ARCHIVED', { category: 'ARCHIVED' })
  ]);
  const counts = driveQueue.summarizeChannelScan(entries);
  assert.equal(counts.total, 8);
  assert.equal(counts.queued, 1);
  assert.equal(counts.planned, 2);
  assert.equal(counts.uncompleted, 2);
  assert.equal(counts.uncompletedZeroAttempt, 1);
  assert.equal(counts.uncompletedMaxAttempts, 1);
  assert.equal(counts.inProgress, 1);
  assert.equal(counts.inProgressBlankLease, 1);
  assert.equal(counts.completedSkipped, 2);
});

test('fallback scan picks the QUEUED row and reports both channels with counts', async () => {
  const fake = createFakeDrive();
  const [ve, ad] = fake.channels;
  fake.setRows(ve.sheetId, [
    sheetRow('VE100', 'Queued Title', 'QUEUED', { category: 'PENDING' }),
    sheetRow('VE200', 'Planned One', 'planned', { category: 'PENDING' }),
    sheetRow('VE201', 'Planned Two', 'planned', { category: 'PENDING' }),
    sheetRow('VE300', 'Published One', 'COMPLETED', { category: 'PUBLISHED' }),
    sheetRow('VE301', 'Archived One', 'ARCHIVED', { category: 'ARCHIVED' })
  ]);
  fake.setRows(ad.sheetId, [
    sheetRow('AD001', 'Stuck No Lease', 'IN_PROGRESS', { category: 'IN_PROGRESS', worker: 'ag 1' }),
    sheetRow('AD003', 'Failed Thrice', 'UNCOMPLETED', { attempts: '3' }),
    sheetRow('AD004', 'Fresh Claim', 'IN_PROGRESS', {
      category: 'IN_PROGRESS', worker: 'ag 1', claimTime: new Date().toISOString()
    })
  ]);

  const reports = [];
  const result = await driveQueue.selectNextRootChannelCandidate(fake.drive, fake.rootId, {
    retryUncompleted: true, queuedOnly: true, workerName: 'ag 1',
    onChannelScanned: report => { reports.push(report); }
  });
  assert.ok(result, 'a candidate must be found');
  assert.equal(result.channelName, 'VI Explainers');
  assert.equal(result.pickedEntry.row.taskId, 'VE100');
  assert.equal(reports.length, 2, 'both channels must be reported, not just the winner');
  const veReport = reports.find(r => r.channelName === 'VI Explainers');
  const adReport = reports.find(r => r.channelName === 'After Death');
  assert.equal(veReport.counts.queued, 1);
  assert.equal(veReport.counts.planned, 2);
  assert.equal(veReport.counts.completedSkipped, 2);
  assert.equal(veReport.picked.taskId, 'VE100');
  assert.equal(adReport.counts.uncompleted, 2);
  assert.equal(adReport.counts.uncompletedZeroAttempt, 1);
  assert.equal(adReport.counts.uncompletedMaxAttempts, 1);
  assert.equal(adReport.counts.inProgress, 1);
  assert.equal(adReport.counts.inProgressBlankLease, 1);
  assert.equal(adReport.picked.taskId, 'AD001', 'the demoted blank-lease row is the After Death pick');

  const summary = driveQueue.formatDriveScanSummary(reports, result);
  assert.match(summary, /2 channel\(s\) scanned/);
  assert.match(summary, /1 QUEUED/);
  assert.match(summary, /2 planned \(never picked\)/);
  assert.match(summary, /candidate picked: VI Explainers — VE100 "Queued Title" \(PENDING\)/);

  // The demoted blank-lease row was repaired in place: the sheet now
  // shows it UNCOMPLETED instead of stuck IN_PROGRESS.
  assert.equal(fake.readRow(ad.sheetId, 'AD001').status, 'UNCOMPLETED');
});

test('fallback scan with no QUEUED work picks the demoted blank-lease row (fixes 2+3 end to end)', async () => {
  const fake = createFakeDrive();
  const [ve, ad] = fake.channels;
  fake.setRows(ve.sheetId, [
    sheetRow('VE200', 'Planned One', 'planned', { category: 'PENDING' })
  ]);
  fake.setRows(ad.sheetId, [
    sheetRow('AD001', 'Stuck No Lease', 'IN_PROGRESS', { category: 'IN_PROGRESS', worker: 'ag 1' })
  ]);

  const reports = [];
  const result = await driveQueue.selectNextRootChannelCandidate(fake.drive, fake.rootId, {
    retryUncompleted: true, queuedOnly: true, workerName: 'ag 1',
    onChannelScanned: report => { reports.push(report); }
  });
  assert.ok(result, 'the demoted row must be picked when no QUEUED work exists');
  assert.equal(result.channelName, 'After Death');
  assert.equal(result.pickedEntry.row.taskId, 'AD001');
  const summary = driveQueue.formatDriveScanSummary(reports, result);
  assert.match(summary, /0 QUEUED/);
  assert.match(summary, /candidate picked: After Death — AD001 "Stuck No Lease" \(UNCOMPLETED\)/);
});

test('fallback scan with nothing outstanding returns null and says exactly why', async () => {
  const fake = createFakeDrive();
  const [ve, ad] = fake.channels;
  fake.setRows(ve.sheetId, [
    sheetRow('VE200', 'Planned One', 'planned', { category: 'PENDING' }),
    sheetRow('VE201', 'Planned Two', 'planned', { category: 'PENDING' })
  ]);
  fake.setRows(ad.sheetId, [
    sheetRow('AD003', 'Failed Thrice', 'UNCOMPLETED', { attempts: '3' }),
    sheetRow('VE300', 'Published One', 'COMPLETED', { category: 'PUBLISHED' })
  ]);

  const reports = [];
  const result = await driveQueue.selectNextRootChannelCandidate(fake.drive, fake.rootId, {
    retryUncompleted: true, queuedOnly: true, workerName: 'ag 1',
    onChannelScanned: report => { reports.push(report); }
  });
  assert.equal(result, null);
  const summary = driveQueue.formatDriveScanSummary(reports, result);
  assert.match(summary, /2 channel\(s\) scanned/);
  assert.match(summary, /0 QUEUED/);
  assert.match(summary, /2 planned \(never picked\)/);
  assert.match(summary, /1 UNCOMPLETED \(0 with 0 attempts, 1 at max attempts\)/);
  assert.match(summary, /no candidate: 0 QUEUED, 1 UNCOMPLETED \(1 at max attempts, 0 retryable but unpicked\), 0 IN_PROGRESS skipped/);
});

test('a channel that fails to scan is reported, not silently skipped', async () => {
  const fake = createFakeDrive();
  const [ve, ad] = fake.channels;
  fake.setRows(ve.sheetId, [
    sheetRow('VE100', 'Queued Title', 'QUEUED', { category: 'PENDING' })
  ]);
  fake.setRows(ad.sheetId, [
    sheetRow('AD001', 'Never Tried', 'UNCOMPLETED', { attempts: '0' })
  ]);
  fake.failSheetIds.add(ad.sheetId);

  const reports = [];
  const result = await driveQueue.selectNextRootChannelCandidate(fake.drive, fake.rootId, {
    retryUncompleted: true, queuedOnly: true, workerName: 'ag 1',
    onChannelScanned: report => { reports.push(report); }
  });
  assert.ok(result, 'the healthy channel still yields a candidate');
  assert.equal(result.channelName, 'VI Explainers');
  const failed = reports.find(r => r.channelName === 'After Death');
  assert.ok(failed, 'the failed channel must be reported');
  assert.match(failed.error, /Drive sheet read failed/);
  const summary = driveQueue.formatDriveScanSummary(reports, result);
  assert.match(summary, /1 channel\(s\) failed to scan \(After Death\)/);
});

// ---------------------------------------------------------------------------
// Fix 4 — timer-driven Drive pass wiring (source-level; the live 5-minute
// firing itself cannot be proven by a unit test without running the daemon,
// so these assertions only pin the wiring in place).
// ---------------------------------------------------------------------------

test('timer only warms discovery, the main loop exclusively owns claims', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'muse-agent.js'), 'utf8');
  const timer = source.slice(source.indexOf('drivePassTimer = setInterval'), source.indexOf('drivePassTimer.unref'));
  assert.match(timer, /if \(stopping \|\| current \|\| drivePassRunning\) return;/);
  assert.match(timer, /claimsPaused \|\| lastActiveState === false \|\| config.readActiveJob/);
  assert.match(timer, /startDriveScan/);
  assert.doesNotMatch(timer, /tryDriveCloudQueuePass|nextJob/);
  assert.match(source, /clearInterval\(drivePassTimer\)/);
  assert.match(source, /claimsPaused = !await refreshInboxHealth/);
});

test('daemon logs every fallback attempt outcome, never silently', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'muse-agent.js'), 'utf8');
  assert.match(source, /\[DriveFallback\] \$\{lastDriveScanSummary\}/, 'the scan summary must be logged');
  assert.match(source, /no Drive candidate — /, 'a no-candidate pass must log its reason');
  assert.match(source, /Drive scan still running — outcome on the next pass/,
    'an in-flight scan must be logged, not silently skipped');
  assert.match(source, /no Drive credentials or root folder configured/,
    'a missing-credentials scan must be logged, not silently return false');
});

test('an interrupted scan rotates the first batch without expanding the channel scope', async () => {
  const fake = createFakeDrive();
  const [ve, ad] = fake.channels;
  const reads = [];
  const original = fake.drive.getFile;
  fake.drive.getFile = async id => {
    if (id === ve.folderId || id === ad.folderId) reads.push(id);
    return original(id);
  };
  fake.setRows(ve.sheetId, [sheetRow('VE100', 'First', 'QUEUED')]);
  fake.setRows(ad.sheetId, [sheetRow('AD001', 'Second', 'QUEUED')]);
  const result = await driveQueue.selectNextRootChannelCandidate(fake.drive, fake.rootId, {
    queuedOnly: true, scanOffset: 3, channelFolderIds: [ve.folderId, ad.folderId]
  });
  assert.ok(result);
  assert.equal(reads[0], ad.folderId);
  const restricted = await driveQueue.selectNextRootChannelCandidate(fake.drive, fake.rootId, {
    queuedOnly: true, scanOffset: 3, channelFolderIds: [ad.folderId]
  });
  assert.equal(restricted.pickedEntry.row.taskId, 'AD001');
});
