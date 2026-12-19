'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const client = require('../lib/driveClient');
const queue = require('../lib/driveQueue');
const jobs = require('../lib/jobRunner');
const identity = require('../lib/daemonIdentity');
const processIdentity = require('../lib/processIdentity');

function fakeSheets() {
  const rows = [client.TITLE_SHEET_HEADERS,
    ...Array.from({ length: 11 }, (_, i) => client.serializeSheetRows([{
      taskId: 'TC' + (100 + i), title: 'Railway ' + i, status: i === 10 ? 'planned' : 'QUEUED',
      durationMinutes: 13, voice: 'narrator', productionEngine: 'vidzeo'
    }])[1])];
  const fetchImpl = async (url, options) => {
    await new Promise(resolve => setImmediate(resolve));
    const u = new URL(url);
    if (u.pathname.endsWith(':batchUpdate')) {
      const { range, find, replacement, matchEntireCell } = JSON.parse(options.body).requests[0].findReplace;
      assert.equal(range.sheetId, 27);
      assert.equal(range.startColumnIndex, 2);
      assert.ok(matchEntireCell);
      const row = rows[range.startRowIndex];
      const changed = row[2] === find;
      if (changed) row[2] = replacement;
      return Response.json({ replies: [{ findReplace: { occurrencesChanged: Number(changed) } }] });
    }
    if (!u.pathname.includes('/values/')) return Response.json({ sheets: [{ properties: { sheetId: 27 } }] });
    const match = decodeURIComponent(u.pathname).match(/A(\d+):P\d+$/);
    if (!match) return Response.json({ values: rows });
    const row = rows[Number(match[1]) - 1];
    if (options.method === 'PUT') {
      const values = JSON.parse(options.body).values[0];
      assert.equal(values.length, 16);
      row.splice(0, values.length, ...values);
      return Response.json({ updatedRows: 1 });
    }
    return Response.json({ values: [row.slice(0, 16)] });
  };
  return { rows, worker: () => client.createDriveClient({ accessToken: 'test', fetchImpl }) };
}

test('four simultaneous Sheet workers drain ten distinct jobs one at a time with CMS offline', async () => {
  const { rows, worker } = fakeSheets();
  const workers = Array.from({ length: 4 }, () => worker());
  const seen = new Set();
  const mp4ByTaskId = new Map();
  const spreadsheetId = 'sheet';
  for (const expected of [4, 4, 2, 0]) {
    const claims = await Promise.all(workers.map((drive, i) => client.claimNextSheetRow(drive, {
      spreadsheetId, mp4ByTaskId, workerName: 'vm-' + i, queuedOnly: true, jitterMs: 0
    })));
    assert.equal(claims.filter(c => c.claimed).length, expected);
    for (const [i, claim] of claims.entries()) {
      if (!claim.claimed) continue;
      const { row, nonce, claimTime } = claim;
      assert.equal(seen.has(row.taskId), false);
      seen.add(row.taskId);
      const job = queue.buildOfflineDriveJob({ row, target: {
        channelFolder: { id: 'ch', name: 'Trains' }, sheetFile: { id: spreadsheetId }, videosFolder: { id: 'videos' }
      } });
      assert.equal(job.targetDurationMinutes, 13);
      assert.equal(job.voice, 'narrator');
      const id = 'drive-file-' + row.taskId;
      const videoLink = `https://drive.google.com/file/d/${id}/view`;
      mp4ByTaskId.set(row.taskId, { id, webViewLink: videoLink });
      const res = await client.updateSheetRowState(workers[i], { spreadsheetId,
        taskId: row.taskId, rowNumber: row.rowNumber, expectOwner: { worker: 'vm-' + i, nonce, claimTime },
        patch: { status: 'COMPLETED', category: 'COMPLETED', videoLink }
      });
      assert.ok(res.ok);
    }
  }
  assert.equal(seen.size, 10);
  assert.equal(rows.filter(row => row[2] === 'COMPLETED' && row[7]).length, 10);
  assert.equal(rows.at(-1)[2], 'planned');
});

test('a crashed reservation expires, orphan recovery never claims another title, retry cap holds', async () => {
  const { rows, worker } = fakeSheets();
  const drive = worker();
  const opts = { spreadsheetId: 'sheet', workerName: 'test', queuedOnly: true, retryUncompleted: true,
    preferTaskIds: ['TC100'], onlyPreferred: true, jitterMs: 0 };
  rows[1][2] = `CLAIMING-${Date.now() + 30000}-abc123`;
  assert.equal((await client.claimNextSheetRow(drive, opts)).claimed, false);
  rows[1][2] = 'CLAIMING-1-abc123';
  assert.equal((await client.claimNextSheetRow(drive, opts)).row.taskId, 'TC100');
  rows[1][2] = 'QUEUED';
  rows[1][12] = 'PENDING';
  rows[1][6] = '3';
  assert.equal((await client.claimNextSheetRow(drive, opts)).claimed, false);
  assert.equal(rows[2][2], 'QUEUED');
});

test('Drive deadline includes a stalled body that ignores abort, the next read succeeds', async () => {
  let calls = 0;
  const drive = client.createDriveClient({ accessToken: 'test', fetchTimeoutMs: 1000,
    fetchImpl: async () => ++calls === 1 ? { ok: true, status: 200, text: () => new Promise(() => {}) }
      : Response.json({ values: [['ok']] }) });
  const result = await drive.readSpreadsheetValues({ spreadsheetId: 's' });
  assert.equal(result.values[0][0], 'ok');
  assert.equal(calls, 2);
});

test('reused Linux PID does not block checkpoint resume, live matching owner still does', () => {
  const marker = { executorIdentity: 'boot:123' };
  assert.equal(processIdentity.alive(process.pid, marker, () => 'boot:456'), false);
  assert.equal(processIdentity.alive(process.pid, marker, () => 'boot:123'), true);
  assert.equal(processIdentity.alive(process.pid, marker, () => 'dead'), false);
});

test('replacement VM recovers the selected config and work directory without duplicating credentials', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-id-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'identity.json');
  identity.remember(file, { ...require('../lib/config'), CONFIG_FILE: path.join(root, 'selected.json'),
    WORK_ROOT: path.join(root, 'saved-work') }, { agentId: 'w2', token: 'never-save' }, root, {});
  const env = {};
  assert.equal(identity.restore(file, env, ['start']), 'w2');
  assert.equal(env.MUSE_CONFIG_FILE, path.join(root, 'selected.json'));
  assert.equal(env.MUSE_WORK_DIR, path.join(root, 'saved-work'));
  assert.ok(!fs.readFileSync(file, 'utf8').includes('never-save'));
});

test('wrong-owner completion is preserved for reconciliation and replayed only once', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-outbox-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'r_job');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'drive-delivered.json'), JSON.stringify({
    jobId: 'r_job', payload: { driveDelivery: { fileId: 'proof' } }
  }));
  let calls = 0;
  const cms = { async complete() { calls++; throw Object.assign(new Error('This job belongs to another Muse agent'), { status: 403 }); } };
  await Promise.all([jobs.flushCompletedReceipts(cms, root), jobs.flushCompletedReceipts(cms, root)]);
  await jobs.flushCompletedReceipts(cms, root);
  assert.equal(calls, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'drive-reconciliation.json'))).payload.driveDelivery.fileId, 'proof');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'cms-settled.json'))).cmsAccepted, false);
});

test('Commons uses a fourth relevant result after consumed, broken and short clips', async () => {
  const doc = require('../adapters/documentary');
  assert.equal(doc.simplifyQuery('São Paulo железная дорога'), 'são paulo железная дорога');
  const requests = [];
  await doc.fetchCommonsClipPdf('railway bridge', 'unused', 'unused', 7, {
    usedMediaUrls: new Set(['used']), deadMediaUrls: new Set(['broken']),
    budgets: { commonsSearchTimeoutMs: 1000 },
    overrides: {
      searchCommonsFn: async () => ['used', 'broken', 'short', 'fresh'].map(url => ({
        title: 'Railway bridge', url, duration: url === 'short' ? 5 : 8
      })),
      downloadClipFn: async url => { requests.push(url); return null; }
    }
  });
  assert.deepEqual(requests, ['fresh']);
});

test('CSV updates keep the existing Shorts filename and native writes never clear the queue', async () => {
  const calls = [];
  const drive = client.createDriveClient({ accessToken: 'fixture', fetchImpl: async (url, opts) => {
    calls.push([url, opts]);
    if (url.includes('sheets.googleapis.com')) return Response.json({ error: { status: 'SERVICE_DISABLED' } }, { status: 403 });
    return Response.json({ id: 'sheet' });
  } });
  const rows = [client.TITLE_SHEET_HEADERS, ['TCS001', 'Snow', 'ASSIGNED']];
  const result = await drive.writeSpreadsheetValues({ spreadsheetId: 'sheet', rows });
  assert.equal(result.source, 'drive_csv');
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].method, 'PUT');
  assert.ok(!calls[0][0].includes(':clear'));
  assert.equal(calls[1][1].method, 'PATCH');
  assert.doesNotMatch(calls[1][1].body, /"name"\s*:/);
  assert.match(calls[1][1].body, /TCS001/);
});

test('offline discovery uses saved sheet IDs despite a broken root scan, preserving assigned Shorts', async () => {
  const seen = [];
  const drive = {
    findByQuery() { throw Error('root listing unavailable'); },
    async readSpreadsheetValues({ spreadsheetId }) {
      seen.push(spreadsheetId);
      if (spreadsheetId === 'broken') throw Error('terminated');
      const row = { taskId: 'TCS001', title: 'Snow', status: 'ASSIGNED', worker: 'one',
        claimTime: new Date().toISOString(), leaseExpiry: new Date(Date.now()+600000).toISOString() };
      return { values: client.serializeSheetRows(spreadsheetId === 'short' ? [row] :
        [{taskId:'TC016', title:'Already done',status:'COMPLETED'}]) };
    }
  };
  const opts = { channelFolderIds: ['train', 'bad'], workerName: 'one', queuedOnly: true,
    retryUncompleted: true, channelDefaults: [
      { driveFolderId: 'bad', titlesSheetId: 'broken' },
      { driveFolderId: 'train', channelName: 'Train', titlesSheetId: 'long', shortsTitlesSheetId: 'short' },
      { driveFolderId: 'outside', titlesSheetId: 'never' }
    ] };
  const result = await queue.selectNextRootChannelCandidate(drive, 'root', opts);
  assert.equal(result.ownLease, true);
  assert.equal(result.videoMode, 'shorts');
  assert.equal(result.pickedEntry.row.taskId, 'TCS001');
  // 'broken' is read twice: one scan retry after the transient
  // 'terminated' failure (Dec 19, 2026 scan discipline), then reported.
  assert.deepEqual(seen.sort(), ['broken','broken','long','short']);
  assert.equal(await queue.selectNextRootChannelCandidate(drive, 'root', {...opts,workerName:'two'}), null);
  assert.equal(await queue.selectNextRootChannelCandidate(drive, 'root', {...opts,onlyPreferred:true,preferTaskIds:['TC016']}), null);
});

test('concurrent discovery shares a confirmed disabled Sheets API result, isolated by Google project', async () => {
  client.clearDriveCaches();
  let probes = 0;
  const make = clientId => client.createDriveClient({ clientId, discovery: true, accessToken: 'fixture', fetchImpl: async url => {
    if (url.includes('sheets.googleapis.com')) {
      probes++;
      await new Promise(resolve => setTimeout(resolve, 10));
      return Response.json({ error: { status:'SERVICE_DISABLED' } }, {status:403});
    }
    return new Response('Task ID,Title,Status\nTCS001,Snow,ASSIGNED');
  } });
  const drive = make('project1');
  const result = await Promise.all(['a','b','c'].map(spreadsheetId => drive.readSpreadsheetValues({spreadsheetId})));
  assert.ok(result.every(r=>r.source==='drive_csv'));
  await make('project1').readSpreadsheetValues({spreadsheetId:'d'});
  assert.equal(probes, 1);
  await make('project2').readSpreadsheetValues({spreadsheetId:'e'});
  assert.equal(probes, 2);
  client.clearDriveCaches();
});

test('a CMS rename updates only the verified idle worker and never transfers an active lease', () => {
  const saved = { agentId: 'paired', agentName: 'Primary Muse Worker' };
  let disk = { ...saved, other: 'keep' };
  const config = { loadConfig: () => disk, saveConfig: patch => { disk = { ...disk, ...patch }; } };
  const heartbeat = { agentId: 'paired', agentName: 'ag 1' };
  assert.equal(identity.syncWorkerName(config, saved, heartbeat, true), false);
  assert.equal(identity.syncWorkerName(config, saved, { ...heartbeat, agentId: 'other' }, false), false);
  disk.agentId = 'new-pairing';
  assert.equal(identity.syncWorkerName(config, saved, heartbeat, false), false);
  disk.agentId = 'paired';
  assert.equal(identity.syncWorkerName(config, saved, heartbeat, false), true);
  assert.deepEqual(disk, { ...heartbeat, other:'keep' });
  assert.equal(saved.agentName, 'ag 1');
  assert.equal(identity.syncWorkerName(config, saved, heartbeat, false), false);
});
