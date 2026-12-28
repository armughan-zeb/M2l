'use strict';

// Dec 28, 2026 — PM001: a Supabase-sourced job rendered its master,
// then a transient 'terminated' error killed it at 90% "Validating
// rendered master". No sheet row exists for Supabase jobs, and the
// orphan scan only matched stage Drive / >=99%, so DeliveryRecovery
// and Autocontinue were both blind to the finished master. These
// tests pin: stale finished-master discovery, receipted/fresh
// exclusion, direct Drive delivery with receipt, and park-on-
// transient-failure (persistent retry, never terminal).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { findOrphanedDriveDeliveries } = require('../lib/jobRunner');
const { deliverOrphanedSupabaseMaster } = require('../lib/supabaseJobRunner');
const autocontinue = require('../lib/autocontinue');

const NOW = Date.parse('2026-12-28T09:30:00.000Z');
const FOLDER = 'application/vnd.google-apps.folder';

function makeJob(root, jobId, { progress = 90, updatedAt = '2026-12-28T07:29:50.000Z', receipt = false } = {}) {
  const dir = path.join(root, jobId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'video.mp4'), Buffer.alloc(2 * 1024 * 1024, 7));
  fs.writeFileSync(path.join(dir, 'progress.json'), JSON.stringify({
    stage: 'video', progress, detail: 'Validating rendered master', updatedAt
  }));
  fs.writeFileSync(path.join(dir, 'drive-job.json'), JSON.stringify({
    jobId, taskId: 'PM001', title: 'Archival Photographs',
    channelName: 'Photo Mysteries', channelFolderId: 'chan-folder',
    source: 'supabase', claimedAt: '2026-12-28T07:04:51.000Z'
  }));
  if (receipt) fs.writeFileSync(path.join(dir, 'drive-delivered.json'), '{}');
  return dir;
}

function mockDrive({ uploadError = null, existing = null } = {}) {
  const calls = { uploads: [] };
  return {
    calls,
    async getFile(id) {
      if (id === 'chan-folder') return { id, name: 'Photo Mysteries', mimeType: FOLDER, parents: ['root'] };
      return null;
    },
    async findByQuery({ parentId, name }) {
      if (name === 'Longs') return [{ id: 'longs-folder', name, mimeType: FOLDER, parents: [parentId] }];
      if (existing && name === existing.name) return [existing];
      return [];
    },
    async uploadFileResumable(args) {
      calls.uploads.push(args);
      if (uploadError) throw uploadError;
      return { id: 'drive-file-1', name: args.name, size: 2 * 1024 * 1024, webViewLink: 'https://drive.google.com/file/d/drive-file-1/view' };
    }
  };
}

test('stale Supabase finished master at 90% is discovered as orphan', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-orphan-'));
  makeJob(root, 'q_pm001');
  const found = findOrphanedDriveDeliveries(root, { nowMs: NOW });
  assert.equal(found.length, 1);
  assert.equal(found[0].taskId, 'PM001');
  assert.equal(found[0].source, 'supabase');
  assert.equal(found[0].channelFolderId, 'chan-folder');
  assert.equal(found[0].fileName, 'Archival Photographs - PM001.mp4');
  // Autocontinue ordering puts it first as an orphan.
  const work = autocontinue.orderStuckWork({ orphans: found, stuckJobs: [] });
  assert.equal(work.items[0].kind, 'orphan');
});

test('fresh progress and receipted masters are not orphans', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-orphan-'));
  makeJob(root, 'q_fresh', { updatedAt: '2026-12-28T09:29:00.000Z' });
  makeJob(root, 'q_done', { receipt: true });
  assert.equal(findOrphanedDriveDeliveries(root, { nowMs: NOW }).length, 0);
});

test('orphan master delivers to Longs as-is and records receipt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-orphan-'));
  const dir = makeJob(root, 'q_pm001');
  const drive = mockDrive();
  const res = await deliverOrphanedSupabaseMaster({
    drive, jobId: 'q_pm001', workDirOverride: dir,
    validateMaster: async () => ({ ok: true })
  });
  assert.equal(res.ok, true);
  assert.equal(res.fileId, 'drive-file-1');
  assert.equal(drive.calls.uploads.length, 1);
  assert.equal(drive.calls.uploads[0].parentId, 'longs-folder');
  assert.equal(drive.calls.uploads[0].name, 'Archival Photographs - PM001.mp4');
  const receipt = JSON.parse(fs.readFileSync(path.join(dir, 'drive-delivered.json'), 'utf8'));
  assert.equal(receipt.payload.driveDelivery.fileId, 'drive-file-1');
  const progress = JSON.parse(fs.readFileSync(path.join(dir, 'progress.json'), 'utf8'));
  assert.equal(progress.progress, 100);
  // Restart persistence: receipted master is no longer an orphan.
  assert.equal(findOrphanedDriveDeliveries(root, { nowMs: NOW }).length, 0);
});

test('exact Drive copy is adopted without re-upload', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-orphan-'));
  const dir = makeJob(root, 'q_pm001');
  const drive = mockDrive({
    existing: {
      id: 'already-there', name: 'Archival Photographs - PM001.mp4',
      size: 2 * 1024 * 1024, parents: ['longs-folder'], trashed: false
    }
  });
  const res = await deliverOrphanedSupabaseMaster({
    drive, jobId: 'q_pm001', workDirOverride: dir,
    validateMaster: async () => ({ ok: true })
  });
  assert.equal(res.ok, true);
  assert.equal(res.fileId, 'already-there');
  assert.equal(drive.calls.uploads.length, 0);
});

test('transient upload failure parks for persistent retry, master kept', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-orphan-'));
  const dir = makeJob(root, 'q_pm001');
  const drive = mockDrive({ uploadError: new Error('terminated') });
  const res = await deliverOrphanedSupabaseMaster({
    drive, jobId: 'q_pm001', workDirOverride: dir,
    validateMaster: async () => ({ ok: true })
  });
  assert.equal(res.ok, false);
  assert.equal(res.deferred, true);
  assert.ok(fs.existsSync(path.join(dir, 'video.mp4')));
  assert.ok(autocontinue.readDeliveryPark(dir));
  // Parked now, re-admitted after park expiry (restart persistence).
  // Park timestamps use the real clock, so probe relative to it.
  assert.equal(findOrphanedDriveDeliveries(root, { nowMs: Date.now() }).length, 0);
  const later = Date.now() + 31 * 60 * 1000;
  assert.equal(findOrphanedDriveDeliveries(root, { nowMs: later }).length, 1);
});
