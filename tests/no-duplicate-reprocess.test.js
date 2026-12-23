'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const driveClient = require('../lib/driveClient');

test('COMPLETED / READY_TO_UPLOAD rows never auto-demote to UNCOMPLETED when MP4 is absent from listing', () => {
  const emptyMp4s = new Map();
  for (const status of ['COMPLETED', 'READY_TO_UPLOAD', 'COMPLETE']) {
    const cls = driveClient.classifySheetRow(
      { taskId: 'VC099', title: 'Already Finished Video', status, category: 'COMPLETED' },
      emptyMp4s
    );
    assert.equal(cls.category, 'COMPLETED', status);
    assert.equal(cls.pickable, false, status);
    assert.equal(cls.needsRepair, false, status);
  }
});

test('rows with durable completion evidence (videoLink, completedAt, youtubeUrl) are never pickable even if status drifted', () => {
  const cases = [
    { taskId: 'VC101', title: 'Has Drive Link', status: 'QUEUED', category: 'PENDING', videoLink: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view' },
    { taskId: 'VC102', title: 'Has CompletedAt', status: 'UNCOMPLETED', category: 'UNCOMPLETED', completedAt: '2026-12-20T10:00:00.000Z' },
    { taskId: 'VC103', title: 'Has YouTube URL', status: 'QUEUED', category: 'PENDING', youtubeUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
  ];
  for (const row of cases) {
    const cls = driveClient.classifySheetRow(row, new Map());
    assert.equal(cls.pickable, false, row.taskId);
    assert.ok(['COMPLETED', 'PUBLISHED'].includes(cls.category), `${row.taskId}: ${cls.category}`);
  }
});

test('orderedSheetCandidates blocks duplicate normalized titles against PUBLISHED, COMPLETED, and IN_PROGRESS rows', () => {
  const rows = [
    { rowNumber: 2, taskId: 'VC001', title: 'How Every Ending in GTA 6 Plays Out!', status: 'COMPLETED', category: 'COMPLETED', videoLink: 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view' },
    { rowNumber: 3, taskId: 'VC002', title: 'how every ending in gta 6 plays out', status: 'QUEUED', category: 'PENDING', attempts: '0' },
    { rowNumber: 4, taskId: 'VC003', title: 'Another Video Already Published', status: 'PUBLISHED', category: 'PUBLISHED' },
    { rowNumber: 5, taskId: 'VC004', title: 'Another Video Already Published?', status: 'UNCOMPLETED', category: 'UNCOMPLETED', attempts: '0' },
    { rowNumber: 6, taskId: 'VC005', title: 'Currently Processing Topic', status: 'PROCESSING', category: 'IN_PROGRESS', leaseExpiry: new Date(Date.now() + 30 * 60_000).toISOString() },
    { rowNumber: 7, taskId: 'VC006', title: 'Currently Processing Topic', status: 'QUEUED', category: 'PENDING', attempts: '0' },
    { rowNumber: 8, taskId: 'VC007', title: 'Genuinely Fresh Failed Video', status: 'UNCOMPLETED', category: 'UNCOMPLETED', attempts: '1' },
    { rowNumber: 9, taskId: 'VC008', title: 'Genuinely Fresh Queued Video', status: 'QUEUED', category: 'PENDING', attempts: '0' },
  ];
  const classified = rows.map(row => ({ row, classification: driveClient.classifySheetRow(row, new Map()) }));
  const picks = driveClient.orderedSheetCandidates(classified, { queuedOnly: true, retryUncompleted: true });
  assert.deepEqual(picks.map(p => p.row.taskId), ['VC008', 'VC007']);
});

test('claimNextSheetRow never re-claims a row with videoLink or duplicate title of a COMPLETED row', async () => {
  const sheet = [
    driveClient.TITLE_SHEET_HEADERS,
    ['VC010', 'Exact Duplicate Title Check', 'COMPLETED', 'vidnets', '', '', '1', 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view', '', '2026-12-20T00:00:00Z', '', '', 'COMPLETED', 'SKIP_READY_IN_DRIVE', '', 'Saved', '8', '', 'vidzeo'],
    ['VC011', 'Exact Duplicate Title Check!', 'QUEUED', '', '', '', '0', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', 'Waiting', '8', '', 'vidzeo'],
    ['VC012', 'Row With Stale Link', 'QUEUED', '', '', '', '0', 'https://drive.google.com/file/d/1ZyXwVuTsRqPoNmLkJi/view', '', '', '', '', 'PENDING', 'PICK_NEXT', '', 'Waiting', '8', '', 'vidzeo'],
  ];
  const mockDrive = {
    async readSpreadsheetValues() { return { values: sheet }; },
  };
  const res = await driveClient.claimNextSheetRow(mockDrive, {
    spreadsheetId: 'sheet_dedup_test',
    workerName: 'idle-worker',
    queuedOnly: true,
    retryUncompleted: true,
  });
  assert.equal(res.claimed, false);
  assert.equal(res.row, null);
});

test('strict Queue-Sheet-Only mode ignores PLANNED, SCHEDULED, and UNCOMPLETED rows and never falls back to catalog scan', async () => {
  const driveQueue = require('../lib/driveQueue');
  const rows = [
    { rowNumber: 2, taskId: 'P001', title: 'Planned Only Topic', status: 'PLANNED', category: 'PENDING', attempts: '0' },
    { rowNumber: 3, taskId: 'P002', title: 'Scheduled Only Topic', status: 'SCHEDULED', category: 'PENDING', attempts: '0' },
    { rowNumber: 4, taskId: 'U001', title: 'Failed Earlier Topic', status: 'UNCOMPLETED', category: 'UNCOMPLETED', attempts: '1' },
    { rowNumber: 5, taskId: 'Q001', title: 'Explicitly Queued Topic', status: 'QUEUED', category: 'PENDING', attempts: '0' },
  ];
  const classified = rows.map(row => ({ row, classification: driveClient.classifySheetRow(row, new Map()) }));
  const picks = driveClient.orderedSheetCandidates(classified, { queuedOnly: true, retryUncompleted: false });
  assert.deepEqual(picks.map(p => p.row.taskId), ['Q001']);

  let catalogReadCalled = false;
  const mockDrive = {
    async readSpreadsheetValues({ spreadsheetId }) {
      if (spreadsheetId === 'shared_q') throw new Error('Shared queue temporarily unreachable');
      catalogReadCalled = true;
      return { values: [driveClient.TITLE_SHEET_HEADERS] };
    },
    async listFiles() { catalogReadCalled = true; return []; },
  };
  const cand = await driveQueue.selectNextRootChannelCandidate(mockDrive, 'root_1', {
    sharedQueueSheetId: 'shared_q',
    strictSharedQueue: true,
    queuedOnly: true,
    retryUncompleted: false,
    channelDefaults: [{ channelName: 'Test Ch', driveFolderId: 'fld_1', titlesSheetId: 'sheet_ch_1' }],
  });
  assert.equal(cand, null);
  assert.equal(catalogReadCalled, false, 'strictSharedQueue must never scan channel sheets or Drive folders');
});

test('Unicode titles are deduplicated properly by orderedSheetCandidates', () => {
  const rows = [
    { rowNumber: 2, taskId: 'UR001', title: 'پاکستان کی تاریخ کا سب سے بڑا راز', status: 'PUBLISHED', category: 'PUBLISHED' },
    { rowNumber: 3, taskId: 'UR002', title: 'پاکستان کی تاریخ کا سب سے بڑا راز!', status: 'QUEUED', category: 'PENDING', attempts: '0' },
    { rowNumber: 4, taskId: 'UR003', title: 'بالکل نیا اور مختلف موضوع یہاں ہے', status: 'QUEUED', category: 'PENDING', attempts: '0' },
  ];
  const classified = rows.map(row => ({ row, classification: driveClient.classifySheetRow(row, new Map()) }));
  const picks = driveClient.orderedSheetCandidates(classified, { queuedOnly: true, retryUncompleted: false });
  assert.deepEqual(picks.map(p => p.row.taskId), ['UR003']);
});

test('sharedDiscoveryWithoutCatalog populates jobs Set to restrict Rung 2 scans to Shared Queue IDs', () => {
  const driveQueue = require('../lib/driveQueue');
  const values = [
    ['Task ID', 'Channel ID', 'Channel', 'Mode', 'Channel Sheet ID', 'Title', 'Production Engine', 'Queue Item', 'Folder ID'],
    ['Q101', 'ch_1', 'Test Channel', 'shorts', '1AbCdEfGhIjKlMnOpQrSt', 'Allowed Short 1', 'explainer:macbook-3d-showcase', 'qi_1', '1ZyXwVuTsRqPoNmLkJiHg'],
    ['Q102', 'ch_1', 'Test Channel', 'shorts', '1AbCdEfGhIjKlMnOpQrSt', 'Allowed Short 2', 'explainer:macbook-3d-showcase', 'qi_2', '1ZyXwVuTsRqPoNmLkJiHg'],
  ];
  const scans = driveQueue.sharedDiscoveryWithoutCatalog(values);
  assert.equal(scans.length, 1);
  assert.deepEqual([...scans[0].jobs], ['Q101', 'Q102']);
});

test('selectNextRootChannelCandidate blocks duplicate titles against PUBLISHED sibling rows and ignores removed ownLease under strictSharedQueue', async () => {
  const driveQueue = require('../lib/driveQueue');
  const sharedValues = [
    ['Task ID', 'Channel ID', 'Channel', 'Mode', 'Channel Sheet ID', 'Title', 'Production Engine', 'Queue Item', 'Folder ID'],
    ['Q202', 'ch_1', 'Test Ch', 'long', 'sheet_ch_1', 'Exact Sibling Duplicate Title', 'vidzeo', 'qi_1', 'fld_1'],
  ];
  const channelValues = [
    driveClient.TITLE_SHEET_HEADERS,
    ['Q201', 'Exact Sibling Duplicate Title', 'PUBLISHED', 'vidnets', '', '', '1', '', '', '2026-12-20T00:00:00Z', '', '', 'PUBLISHED', 'SKIP_PUBLISHED', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', '', '8', '', 'vidzeo'],
    ['Q202', 'Exact Sibling Duplicate Title', 'QUEUED', '', '', '', '0', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', '', '8', '', 'vidzeo'],
    ['Q203', 'Removed Own Lease Topic', 'PROCESSING', 'worker-a', new Date().toISOString(), new Date(Date.now() + 30 * 60_000).toISOString(), '1', '', '', '', '', '', 'IN_PROGRESS', 'SKIP_RUNNING', '', '10%', '8', '', 'vidzeo'],
  ];
  const mockDrive = {
    async readSpreadsheetValues({ spreadsheetId }) {
      if (spreadsheetId === 'shared_q') return { values: sharedValues };
      if (spreadsheetId === 'sheet_ch_1') return { values: channelValues };
      return { values: [driveClient.TITLE_SHEET_HEADERS] };
    },
    async listFiles() { return []; },
  };
  const cand = await driveQueue.selectNextRootChannelCandidate(mockDrive, 'root_1', {
    sharedQueueSheetId: 'shared_q',
    strictSharedQueue: true,
    queuedOnly: true,
    retryUncompleted: false,
    workerName: 'worker-a',
    channelDefaults: [{ channelId: 'ch_1', channelName: 'Test Ch', driveFolderId: 'fld_1', titlesSheetId: 'sheet_ch_1' }],
  });
  assert.equal(cand, null, 'must block Q202 duplicate of PUBLISHED Q201 and skip ownLease Q203 absent from Shared Queue');
});

test('acquireClaimLock cleans up created lock file if listLocks fails afterward', async () => {
  const driveClaimLock = require('../lib/driveClaimLock');
  let listCalls = 0;
  const deletedIds = [];
  const mockDrive = {
    async listFiles() {
      listCalls += 1;
      if (listCalls === 1) return [];
      throw new Error('simulated transient Drive list timeout');
    },
    async createTextFile() { return { id: 'lock_created_123' }; },
    async deleteDriveFile(id) { deletedIds.push(id); },
  };
  const res = await driveClaimLock.acquireClaimLock(mockDrive, {
    folderId: 'fld_1',
    taskId: 'T999',
    worker: 'worker-a',
    nonce: 'abc123',
  });
  assert.equal(res.acquired, false);
  assert.equal(res.reason, 'unavailable');
  assert.deepEqual(deletedIds, ['lock_created_123']);
});

test('claimNextSheetRow re-checks full sheet duplicates on fresh pre-claim re-read (CSV fallback path)', async () => {
  const initialSheet = [
    driveClient.TITLE_SHEET_HEADERS,
    ['D001', 'Races To Completed Title', 'PLANNED', '', '', '', '0', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', '', '8', '', 'vidzeo'],
    ['D002', 'Races To Completed Title', 'QUEUED', '', '', '', '0', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', '', '8', '', 'vidzeo'],
  ];
  const racedSheet = [
    driveClient.TITLE_SHEET_HEADERS,
    ['D001', 'Races To Completed Title', 'COMPLETED', 'other', '', '', '1', 'https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQr/view', '', '2026-12-22T00:00:00Z', '', '', 'COMPLETED', 'SKIP_READY_IN_DRIVE', '', '', '8', '', 'vidzeo'],
    ['D002', 'Races To Completed Title', 'QUEUED', '', '', '', '0', '', '', '', '', '', 'PENDING', 'PICK_NEXT', '', '', '8', '', 'vidzeo'],
  ];
  let reads = 0;
  let wroteSheet = false;
  const mockDrive = {
    async readSpreadsheetValues() {
      reads += 1;
      // Call 1 sees initial sheet; Call 2 (inside CSV whole-sheet write) sees D001 completed
      return { values: reads >= 2 ? racedSheet : initialSheet };
    },
    async writeSpreadsheetValues() { wroteSheet = true; },
  };
  const res = await driveClient.claimNextSheetRow(mockDrive, {
    spreadsheetId: 'sheet_race',
    workerName: 'worker-b',
    queuedOnly: true,
    retryUncompleted: false,
    jitterMs: 0,
  });
  assert.equal(res.claimed, false);
  assert.equal(wroteSheet, false, 'CSV whole-sheet write must abort when a sibling duplicate row completes before write');
});
