'use strict';

// CMS-offline execution fix (Dec 19, 2026).
//
// Verified live failure: a partial CMS refresh overwrote the saved
// .muse-drive.json with channelDefaults=[] / sharedQueueSheetId='' /
// liveDriveFolderIds empty; discovery then rejected every folder
// (allowed() with an empty array) and reported "no channels found
// under Drive root" while QUEUED work sat in the sheets and the CMS
// was down. Fixes pinned here:
//   1. Last-known-good guard in saveDriveConfig / mergeDriveConfig /
//      resolveDriveCredentials — empty refreshes never wipe saved
//      discovery metadata; smaller catalogs/live-id lists union-merge.
//   2. Discovery ladder in selectNextRootChannelCandidate — catalog
//      (shared-index accelerated, catalog-verified) -> shared queue
//      without a catalog -> root listing -> Drive connector search;
//      empty channelFolderIds = unrestricted.
//   3. Connector search in lib/sheetsConnector.js — bounded, typed
//      errors, failure cooldown, graceful when absent.
// Claim safety itself (reservation/nonce/lease/quarantine/max
// attempts) is unchanged and covered by duplication-top3,
// sheet-claim-cms-down and cms-reconnect-drive.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-offline-work-'));
process.env.MUSE_WORK_DIR = workRoot;

const driveClient = require('../lib/driveClient');
const driveQueue = require('../lib/driveQueue');
const sheetsConnector = require('../lib/sheetsConnector');

const ROOT = 'root_channels_1';
const FOLDER = 'channel_folder_1';
const SHEET = 'channel_sheet_01';
const LONGS = 'longs_folder_001';
const SHARED = 'shared_sheet_001';
const CATALOG = [{
  channelId: 'chan-1', channelName: 'Chan One', driveFolderId: FOLDER,
  titlesSheetId: SHEET, productionEngine: 'vidzeo'
}];

function sheetRow(taskId, title, status, extra = {}) {
  return [
    taskId, title, status, extra.worker || '', extra.claimTime || '',
    extra.leaseExpiry || '', extra.attempts || '', extra.videoLink || '',
    '', '', '', '', extra.category || '', '', '', extra.progress || ''
  ];
}

function createFakeDrive({ rootChannels = true } = {}) {
  const files = new Map([
    [ROOT, { id: ROOT, name: 'Channels', mimeType: driveClient.FOLDER_MIME, parents: [] }]
  ]);
  if (rootChannels) {
    files.set(FOLDER, { id: FOLDER, name: 'Chan One', mimeType: driveClient.FOLDER_MIME, parents: [ROOT] });
    files.set(LONGS, { id: LONGS, name: 'Longs', mimeType: driveClient.FOLDER_MIME, parents: [FOLDER] });
    files.set(SHEET, { id: SHEET, name: driveClient.TITLES_SHEET_NAME, mimeType: driveClient.SPREADSHEET_MIME, parents: [FOLDER] });
  }
  const sheets = new Map([[SHEET, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('VE100', 'Queued While CMS Down', 'QUEUED', { category: 'PENDING' })
  ]]]);
  const failSheetIds = new Set();
  const drive = {
    files, sheets, failSheetIds,
    async getFile(id) {
      const f = files.get(id);
      if (!f) throw new Error('Drive file not found: ' + id);
      return f;
    },
    async findByQuery({ parentId = '', name = '', mimeType = '' } = {}) {
      return [...files.values()].filter(f =>
        !f.trashed
        && (!parentId || (f.parents || []).includes(parentId))
        && (!name || f.name === name)
        && (!mimeType || f.mimeType === mimeType));
    },
    async listFiles({ q = '' } = {}) {
      const m = q.match(/'([^']+)' in parents/);
      return [...files.values()].filter(f => !f.trashed && (!m || (f.parents || []).includes(m[1])));
    },
    async readSpreadsheetValues({ spreadsheetId } = {}) {
      if (failSheetIds.has(spreadsheetId)) throw new Error('sheet read failed (simulated): ' + spreadsheetId);
      return { source: 'sheets_api', sheetsApiDisabled: false, values: sheets.get(spreadsheetId) || [] };
    }
  };
  return drive;
}

function withDriveFile(initial, fn) {
  return async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-offline-drive-'));
    const file = path.join(dir, '.muse-drive.json');
    const prevFile = process.env.MUSE_DRIVE_FILE;
    const prevEnv = {};
    for (const k of ['MUSE_DRIVE_CLIENT_ID', 'MUSE_DRIVE_CLIENT_SECRET', 'MUSE_DRIVE_REFRESH_TOKEN']) {
      prevEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.MUSE_DRIVE_FILE = file;
    if (initial) fs.writeFileSync(file, JSON.stringify(initial));
    driveClient.clearDriveCaches();
    try {
      await fn(file);
    } finally {
      driveClient.clearDriveCaches();
      if (prevFile === undefined) delete process.env.MUSE_DRIVE_FILE;
      else process.env.MUSE_DRIVE_FILE = prevFile;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

const SAVED = {
  source: 'cms', clientId: 'cid', clientSecret: 'sec', refreshToken: 'ref',
  rootFolderId: ROOT, rootFolderName: 'Channels', connectedEmail: 'a@example.com',
  sharedQueueSheetId: SHARED, liveDriveFolderIds: [FOLDER, 'channel_folder_2'],
  channelDefaults: CATALOG,
  catalogUpdatedAt: '2026-12-19T05:04:26.000Z', lastKnownGoodAt: '2026-12-19T05:04:26.000Z'
};

test('mergeDriveConfig: empty CMS refresh preserves every last-known-good field', () => {
  const merged = driveClient.mergeDriveConfig(SAVED, {
    rootFolderId: '', rootFolderName: '', sharedQueueSheetId: '',
    connectedEmail: null, liveDriveFolderIds: [], channelDefaults: []
  }, { now: new Date('2026-12-20T00:00:00Z') });
  assert.equal(merged.rootFolderId, ROOT);
  assert.equal(merged.rootFolderName, 'Channels');
  assert.equal(merged.sharedQueueSheetId, SHARED);
  assert.equal(merged.connectedEmail, 'a@example.com');
  assert.deepEqual(merged.liveDriveFolderIds, SAVED.liveDriveFolderIds);
  assert.deepEqual(merged.channelDefaults, CATALOG);
  // Freshness stamps must not advance on an empty refresh.
  assert.equal(merged.catalogUpdatedAt, SAVED.catalogUpdatedAt);
  assert.equal(merged.lastKnownGoodAt, SAVED.lastKnownGoodAt);
});

test('mergeDriveConfig: smaller catalog/live-ids union-merge; larger replaces', () => {
  const three = [1, 2, 3].map(n => ({
    channelId: `chan-${n}`, channelName: `Chan ${n}`,
    driveFolderId: `channel_folder_${n}`, titlesSheetId: `channel_sheet_0${n}`
  }));
  const partial = driveClient.mergeDriveConfig(
    { channelDefaults: three, liveDriveFolderIds: ['channel_folder_1', 'channel_folder_2', 'channel_folder_3'] },
    {
      // One channel, with an empty sheet pointer that must not wipe the saved one.
      channelDefaults: [{ channelId: 'chan-2', channelName: 'Chan Two Renamed', titlesSheetId: '' }],
      liveDriveFolderIds: ['channel_folder_2']
    },
    { now: new Date('2026-12-20T00:00:00Z') }
  );
  assert.equal(partial.channelDefaults.length, 3, 'partial catalog retains unmentioned channels');
  const renamed = partial.channelDefaults.find(c => c.channelId === 'chan-2');
  assert.equal(renamed.channelName, 'Chan Two Renamed');
  assert.equal(renamed.titlesSheetId, 'channel_sheet_02', 'empty field never wipes a saved pointer');
  assert.equal(partial.liveDriveFolderIds.length, 3);
  assert.equal(partial.catalogUpdatedAt, '2026-12-20T00:00:00.000Z', 'genuine non-empty catalog stamps freshness');

  const replaced = driveClient.mergeDriveConfig(
    { channelDefaults: three, liveDriveFolderIds: ['channel_folder_1'] },
    {
      channelDefaults: [three[0], three[1], { channelId: 'chan-9', driveFolderId: 'channel_folder_9', titlesSheetId: 'channel_sheet_09' }],
      liveDriveFolderIds: ['channel_folder_9', 'channel_folder_8']
    }
  );
  assert.deepEqual(replaced.channelDefaults.map(c => c.channelId), ['chan-1', 'chan-2', 'chan-9'],
    'same-size catalog is authoritative and replaces');
  assert.deepEqual(replaced.liveDriveFolderIds, ['channel_folder_9', 'channel_folder_8']);
});

test('saveDriveConfig: empty patch preserves saved config on disk and its stamps', withDriveFile(SAVED, async file => {
  const saved = driveClient.saveDriveConfig({
    sharedQueueSheetId: '', channelDefaults: [], liveDriveFolderIds: [],
    rootFolderId: '', rootFolderName: '', connectedEmail: ''
  });
  assert.equal(saved.sharedQueueSheetId, SHARED);
  assert.equal(saved.channelDefaults.length, 1);
  assert.equal(saved.catalogUpdatedAt, SAVED.catalogUpdatedAt);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.rootFolderId, ROOT);
  assert.deepEqual(onDisk.liveDriveFolderIds, SAVED.liveDriveFolderIds);
}));

test('resolveDriveCredentials: partial CMS payload returns and persists last-known-good', withDriveFile(SAVED, async file => {
  const partialCms = {
    async driveCredentials() {
      return { drive: {
        enabled: true, clientId: 'cid', clientSecret: 'sec', refreshToken: 'ref',
        rootFolderId: '', rootFolderName: '', connectedEmail: '',
        sharedQueueSheetId: '', liveDriveFolderIds: [], channelDefaults: []
      } };
    }
  };
  const creds = await driveClient.resolveDriveCredentials({ cmsClient: partialCms });
  assert.equal(creds.source, 'cms');
  assert.equal(creds.rootFolderId, ROOT);
  assert.equal(creds.sharedQueueSheetId, SHARED);
  assert.deepEqual(creds.liveDriveFolderIds, SAVED.liveDriveFolderIds);
  assert.equal(creds.channelDefaults.length, 1);
  assert.equal(creds.catalogUpdatedAt, SAVED.catalogUpdatedAt);
  const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(onDisk.channelDefaults.length, 1, 'partial refresh must not wipe the saved catalog');
  assert.equal(onDisk.sharedQueueSheetId, SHARED);

  // CMS now fully down: saved config still scans and picks QUEUED.
  driveClient.clearDriveCaches();
  const offline = await driveClient.resolveDriveCredentials({
    cmsClient: { async driveCredentials() { throw new Error('CMS offline'); } }
  });
  assert.equal(offline.source, 'local');
  const picked = await driveQueue.selectNextRootChannelCandidate(createFakeDrive(), offline.rootFolderId, {
    queuedOnly: true, retryUncompleted: true, workerName: 'ag 1',
    channelDefaults: offline.channelDefaults, channelFolderIds: offline.liveDriveFolderIds,
    catalogUpdatedAt: offline.catalogUpdatedAt, lastKnownGoodAt: offline.lastKnownGoodAt
  });
  assert.ok(picked, 'saved-config scan must find work while CMS is down');
  assert.equal(picked.pickedEntry.row.taskId, 'VE100');
}));

test('empty liveDriveFolderIds is unrestricted: root scan still finds channels', async () => {
  const picked = await driveQueue.selectNextRootChannelCandidate(createFakeDrive(), ROOT, {
    queuedOnly: true, retryUncompleted: true, workerName: 'ag 1',
    channelDefaults: [], channelFolderIds: []
  });
  assert.ok(picked);
  assert.equal(picked.channelName, 'Chan One');
  assert.equal(picked.pickedEntry.row.taskId, 'VE100');
});

test('shared index semantics preserved: empty index authoritative, outage falls back to catalog', async () => {
  const headers = ['Task ID', 'Channel ID', 'Channel', 'Mode', 'Channel Sheet ID',
    'Title', 'Production Engine', 'Queue Item', 'Folder ID'];
  const drive = createFakeDrive();
  drive.sheets.set(SHARED, [headers]);
  const empty = await driveQueue.selectNextRootChannelCandidate(drive, ROOT, {
    queuedOnly: true, retryUncompleted: true, workerName: 'ag 1',
    sharedQueueSheetId: SHARED, channelDefaults: CATALOG, channelFolderIds: [FOLDER]
  });
  assert.equal(empty, null, 'successfully read empty index is authoritative (existing semantics)');

  drive.failSheetIds.add(SHARED);
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, ROOT, {
    queuedOnly: true, retryUncompleted: true, workerName: 'ag 1',
    sharedQueueSheetId: SHARED, channelDefaults: CATALOG, channelFolderIds: [FOLDER]
  });
  assert.ok(picked, 'shared index outage must fall back to the catalog in the same pass');
  assert.equal(picked.pickedEntry.row.taskId, 'VE100');
});

test('indexed sheets all failing falls back to the rest of the catalog', async () => {
  const drive = createFakeDrive();
  const sheet2 = 'channel_sheet_02';
  drive.sheets.set(sheet2, [
    driveClient.TITLE_SHEET_HEADERS,
    sheetRow('VE200', 'Second Channel Queued', 'QUEUED', { category: 'PENDING' })
  ]);
  drive.sheets.set(SHARED, [
    ['Task ID', 'Channel ID', 'Channel', 'Mode', 'Channel Sheet ID', 'Title', 'Production Engine', 'Queue Item', 'Folder ID'],
    ['VE100', 'chan-1', 'Chan One', 'long', SHEET, 'Queued', 'vidzeo', '', FOLDER]
  ]);
  drive.failSheetIds.add(SHEET);
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, ROOT, {
    queuedOnly: true, retryUncompleted: true, workerName: 'ag 1',
    sharedQueueSheetId: SHARED, channelFolderIds: [],
    channelDefaults: [...CATALOG, {
      channelId: 'chan-2', channelName: 'Chan Two',
      driveFolderId: 'channel_folder_2', titlesSheetId: sheet2
    }]
  });
  assert.ok(picked, 'zero successful indexed scans must not zero the pass');
  assert.equal(picked.pickedEntry.row.taskId, 'VE200');
});

test('catalog rung all failing falls through to root listing in the same pass', async () => {
  const drive = createFakeDrive();
  drive.failSheetIds.add('missing_sheet_01');
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, ROOT, {
    queuedOnly: true, retryUncompleted: true, workerName: 'ag 1',
    channelDefaults: [{ ...CATALOG[0], titlesSheetId: 'missing_sheet_01' }],
    channelFolderIds: []
  });
  assert.ok(picked, 'one rung failing must not zero the scan');
  assert.equal(picked.pickedEntry.row.taskId, 'VE100');
});

test('catalog-absent shared queue: validated pointers build scans, bogus pointers dropped', async () => {
  const drive = createFakeDrive();
  drive.sheets.set(SHARED, [
    ['Task ID', 'Channel ID', 'Channel', 'Mode', 'Channel Sheet ID', 'Title', 'Production Engine', 'Queue Item', 'Folder ID'],
    // Points at the real channel and task — unlisted tasks on the sheet are NOT picked.
    ['VE100', 'chan-1', 'Chan One', 'long', SHEET, 'Real Queued', 'vidzeo', '', FOLDER],
    // Bogus: sheet parent is not the claimed folder.
    ['VE998', 'chan-x', 'Bogus', 'long', SHEET, 'Bogus', 'vidzeo', '', 'channel_folder_9'],
    // Bogus: malformed pointers.
    ['VE997', 'chan-y', 'Broken', 'long', 'not an id', 'Broken', 'vidzeo', '', 'also not']
  ]);
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, '', {
    queuedOnly: true, retryUncompleted: true, workerName: 'ag 1',
    sharedQueueSheetId: SHARED, channelDefaults: [], channelFolderIds: []
  });
  assert.ok(picked);
  assert.equal(picked.channelName, 'Chan One', 'real Drive folder name wins over the cell claim');
  assert.equal(picked.pickedEntry.row.taskId, 'VE100');
});

test('connector rung: search results verified against Drive, then scanned', async () => {
  // Root exists but lists no channels; catalog/shared absent.
  const drive = createFakeDrive({ rootChannels: false });
  drive.files.set(FOLDER, { id: FOLDER, name: 'Chan One', mimeType: driveClient.FOLDER_MIME, parents: [ROOT] });
  drive.files.set(SHEET, { id: SHEET, name: driveClient.TITLES_SHEET_NAME, mimeType: driveClient.SPREADSHEET_MIME, parents: [FOLDER] });
  let calls = 0;
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, ROOT, {
    queuedOnly: true, retryUncompleted: true, workerName: 'ag 1',
    channelDefaults: [], channelFolderIds: [],
    connectorDiscovery: async () => {
      calls += 1;
      return [
        { id: SHEET, name: driveClient.TITLES_SHEET_NAME, mimeType: driveClient.SPREADSHEET_MIME, parents: [FOLDER] },
        { id: 'stray_sheet_001', name: 'Random Sheet', mimeType: driveClient.SPREADSHEET_MIME, parents: [FOLDER] }
      ];
    }
  });
  assert.equal(calls, 1);
  assert.ok(picked);
  assert.equal(picked.channelName, 'Chan One');
  assert.equal(picked.pickedEntry.row.taskId, 'VE100');
});

test('connector rung absent/denied degrades to a logged null, never a crash', async () => {
  const drive = createFakeDrive({ rootChannels: false });
  const picked = await driveQueue.selectNextRootChannelCandidate(drive, ROOT, {
    queuedOnly: true, workerName: 'ag 1', channelDefaults: [], channelFolderIds: [],
    connectorDiscovery: async () => {
      throw Object.assign(new Error('not connected'), { connectorKind: 'not_connected' });
    }
  });
  assert.equal(picked, null);
});

test('sheetsConnector Drive discovery: argv shape, typed failure, cooldown', async () => {
  const calls = [];
  const ok = sheetsConnector.createSheetsConnector({
    execImpl: async (file, args) => {
      calls.push(args);
      return { stdout: JSON.stringify({ files: [{ id: SHEET, name: driveClient.TITLES_SHEET_NAME, parents: [FOLDER] }] }), stderr: '' };
    }
  });
  const found = await ok.listQueueSpreadsheets();
  assert.equal(found.length, 2, 'long + shorts name searches');
  assert.deepEqual(calls[0].slice(0, 3), ['drive', 'files', 'list']);
  assert.match(calls[0][4], /Titles & Production Queue/);
  assert.match(calls[1][4], /Shorts Titles & Production Queue/);

  let failures = 0;
  const denied = sheetsConnector.createSheetsConnector({
    execImpl: async () => {
      failures += 1;
      throw Object.assign(new Error('approval denied by user'), { stdout: '', stderr: 'denied by user' });
    }
  });
  await assert.rejects(denied.listQueueSpreadsheets(), /approval_denied/);
  await assert.rejects(denied.listQueueSpreadsheets(), /approval_denied/);
  assert.equal(failures, 1, 'failure cooldown suppresses repeat CLI calls / approval prompts');
});

test('muse-agent wiring: catalog always passed, no every-12th bypass', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'muse-agent.js'), 'utf8');
  assert.doesNotMatch(source, /catalogPass/, 'periodic catalog bypass must be gone');
  assert.match(source, /channelDefaults: hasCatalog \? creds\.channelDefaults : \[\]/);
  assert.match(source, /catalogUpdatedAt: creds\.catalogUpdatedAt/);
});
