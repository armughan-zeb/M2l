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
