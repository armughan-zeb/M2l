const test = require('node:test');
const assert = require('node:assert/strict');
const driveClient = require('../lib/driveClient');
const { resolveVideoMode } = require('../lib/videoStyle');

const FOLDER = driveClient.FOLDER_MIME;
function fakeDrive(folders) {
  const created = [];
  return {
    created,
    async getFile(id) { return folders.find(f => f.id === id) || null; },
    async findByQuery({ parentId, name, mimeType }) {
      return folders.filter(f => f.parents?.includes(parentId) && f.name === name && (!mimeType || f.mimeType === mimeType));
    },
    async createFolder({ name, parentId }) {
      const folder = { id: `created-${name}`, name, mimeType: FOLDER, parents: [parentId] };
      folders.push(folder); created.push(folder); return folder;
    }
  };
}
const channel = { id: 'chan1', name: 'Chan', mimeType: FOLDER, parents: ['root'] };
const sheet = { id: 'sheet1', name: driveClient.TITLES_SHEET_NAME, mimeType: driveClient.SPREADSHEET_MIME, parents: ['chan1'] };
const shortsSheet = { id: 'sheet2', name: driveClient.SHORTS_TITLES_SHEET_NAME, mimeType: driveClient.SPREADSHEET_MIME, parents: ['chan1'] };

test('long routes to Longs, short routes to Shorts, sheets unchanged', async () => {
  const folders = [channel, sheet, shortsSheet,
    { id: 'longs1', name: 'Longs', mimeType: FOLDER, parents: ['chan1'] },
    { id: 'shorts1', name: 'Shorts', mimeType: FOLDER, parents: ['chan1'] },
    { id: 'videos1', name: 'Videos', mimeType: FOLDER, parents: ['chan1'] }];
  const drive = fakeDrive(folders);
  const long = await driveClient.resolveChannelTarget(drive, { channelFolderId: 'chan1', videoMode: 'long' });
  assert.equal(long.videosFolder.id, 'longs1');
  assert.equal(long.destinationLabel, 'Chan/Longs');
  assert.equal(long.legacyVideosFolder.id, 'videos1');
  assert.equal(long.sheetFile.id, 'sheet1');
  const short = await driveClient.resolveChannelTarget(drive, { channelFolderId: 'chan1', videoMode: 'shorts' });
  assert.equal(short.videosFolder.id, 'shorts1');
  assert.equal(short.destinationLabel, 'Chan/Shorts');
  assert.equal(short.sheetFile.id, 'sheet2');
});

test('missing Longs folder is created; legacy Videos id never routes saves', async () => {
  const folders = [channel, sheet, { id: 'videos1', name: 'Videos', mimeType: FOLDER, parents: ['chan1'] }];
  const drive = fakeDrive(folders);
  const target = await driveClient.resolveChannelTarget(drive, { channelFolderId: 'chan1', videosFolderId: 'videos1', videoMode: 'long' });
  assert.equal(target.videosFolder.name, 'Longs');
  assert.equal(drive.created.length, 1);
  assert.equal(target.legacyVideosFolder.id, 'videos1');
});

test('duplicate mode folders are a plain error, no silent pick', async () => {
  const folders = [channel, sheet,
    { id: 'l1', name: 'Longs', mimeType: FOLDER, parents: ['chan1'] },
    { id: 'l2', name: 'Longs', mimeType: FOLDER, parents: ['chan1'] }];
  await assert.rejects(
    driveClient.resolveChannelTarget(fakeDrive(folders), { channelFolderId: 'chan1', videoMode: 'long' }),
    /Multiple "Longs" folders/);
});

test('wrong-mode configured folder is ignored', async () => {
  const folders = [channel, sheet,
    { id: 'shorts1', name: 'Shorts', mimeType: FOLDER, parents: ['chan1'] },
    { id: 'longs1', name: 'Longs', mimeType: FOLDER, parents: ['chan1'] }];
  const target = await driveClient.resolveChannelTarget(fakeDrive(folders),
    { channelFolderId: 'chan1', videosFolderId: 'shorts1', videoMode: 'long' });
  assert.equal(target.videosFolder.id, 'longs1');
});

test('mode conflict fails closed before routing', () => {
  assert.throws(() => resolveVideoMode({ orientation: 'shorts', width: 1920, height: 1080 }), /Conflicting video modes/);
  assert.equal(driveClient.folderNameForMode(resolveVideoMode({ mode: 'portrait' }).mode), 'Shorts');
  assert.equal(driveClient.folderNameForMode(resolveVideoMode({ aspect: '16:9' }).mode), 'Longs');
});

test('resolveDriveCredentials refreshes live sharedQueueSheetId and channelDefaults from CMS over stale local file', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'drive-cred-refresh-'));
  const prevDriveFile = process.env.MUSE_DRIVE_FILE;
  const prevEnv = {};
  for (const k of ['MUSE_DRIVE_CLIENT_ID', 'MUSE_DRIVE_CLIENT_SECRET', 'MUSE_DRIVE_REFRESH_TOKEN']) {
    prevEnv[k] = process.env[k];
    delete process.env[k];
  }
  const driveFile = path.join(tmpDir, '.muse-drive.json');
  process.env.MUSE_DRIVE_FILE = driveFile;
  try {
    fs.writeFileSync(driveFile, JSON.stringify({
      clientId: 'cid', clientSecret: 'sec', refreshToken: 'ref', rootFolderId: 'root_old',
      sharedQueueSheetId: '', liveDriveFolderIds: ['old_ch']
    }));
    driveClient.clearDriveCaches();
    const cmsClient = {
      async driveCredentials() {
        return {
          drive: {
            enabled: true, clientId: 'cid', clientSecret: 'sec', refreshToken: 'ref',
            rootFolderId: 'root_live_1234', sharedQueueSheetId: 'shared_sheet_live_99',
            liveDriveFolderIds: ['ch_a', 'ch_b'],
            channelDefaults: [{ channelId: 'c1', channelName: 'Vidnets Studios', driveFolderId: 'ch_a' }]
          }
        };
      }
    };
    const refreshed = await driveClient.resolveDriveCredentials({ cmsClient });
    assert.equal(refreshed.source, 'cms');
    assert.equal(refreshed.sharedQueueSheetId, 'shared_sheet_live_99');
    assert.deepEqual(refreshed.liveDriveFolderIds, ['ch_a', 'ch_b']);
    assert.equal(refreshed.channelDefaults.length, 1);

    // Persisted locally so subsequent CMS outage retains the fresh sharedQueueSheetId
    driveClient.clearDriveCaches();
    const fallback = await driveClient.resolveDriveCredentials({
      cmsClient: { async driveCredentials() { throw new Error('CMS offline'); } }
    });
    assert.equal(fallback.source, 'local');
    assert.equal(fallback.sharedQueueSheetId, 'shared_sheet_live_99');
    assert.deepEqual(fallback.liveDriveFolderIds, ['ch_a', 'ch_b']);
  } finally {
    driveClient.clearDriveCaches();
    if (prevDriveFile === undefined) delete process.env.MUSE_DRIVE_FILE;
    else process.env.MUSE_DRIVE_FILE = prevDriveFile;
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
