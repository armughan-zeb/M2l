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
