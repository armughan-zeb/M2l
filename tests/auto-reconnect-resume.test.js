'use strict';

// Auto-reconnect + resume (Dec 7, 2026 — VE016).
//
// Live cost: a Drive upload was 95% done when the watchdog restarted
// the daemon anyway. The poll loop had been blocked inside the job for
// 30 minutes (so pollAge looked like a stall), and the watchdog's idle
// test — in-memory `current` + active-job marker only — disagreed with
// reality during the delivery phase. The restart killed the upload;
// the marker was gone after it, so the daemon claimed a new job
// (CR012) instead of resuming the delivery. While the daemon was down
// the claims-paused gate was also the blocker (no live inference
// workers), and the watchdog kept restarting in a loop that could not
// fix it.
//
// These tests pin the three fixes:
//   1. watchdog idle is a multi-signal decision (lib/watchdogIdle.js):
//      a job that wrote progress minutes ago is alive, whatever the
//      flags say; a Drive pass running, or claims paused, is busy.
//   2. orphaned Drive deliveries are found by a marker-independent
//      scan (jobRunner.findOrphanedDriveDeliveries): stage Drive, a
//      real video.mp4, no receipt, no lease loss. The daemon gives
//      the Drive queue first shot at these before claiming new work.
//   3. the CMS reconnect path itself is already covered by
//      circuit-breaker / cms-resilience / cms-reconnect-drive tests;
//      what those do not pin is the watchdog refusing to restart into
//      a live upload — covered here through the activity signal.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { hasRecentJobActivity, isWatchdogIdle, DEFAULT_RECENT_ACTIVITY_MS } = require('../lib/watchdogIdle');
const { findOrphanedDriveDeliveries } = require('../lib/jobRunner');

function writeProgress(dir, { stage = 'Drive', progress = 95, mtimeMs = Date.now(), detail = null } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'progress.json');
  fs.writeFileSync(file, JSON.stringify({
    stage, progress,
    detail: detail ?? `${progress}% · Uploading Test - VE016.mp4 to Drive Videos`,
    updatedAt: new Date(mtimeMs).toISOString(),
  }) + '\n', 'utf8');
  fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}

// --- watchdog idle -------------------------------------------------------

test('watchdog idle: truly idle when nothing is running and nothing reported recently', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-reconnect-idle-'));
  try {
    assert.equal(isWatchdogIdle({ workRoot: dir }), true);
    assert.equal(hasRecentJobActivity(dir), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watchdog idle: a current job, a marker, a running Drive pass, or paused claims are all busy', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-reconnect-busy-'));
  try {
    assert.equal(isWatchdogIdle({ current: { jobId: 'x' }, workRoot: dir }), false, 'current job is busy');
    assert.equal(isWatchdogIdle({ activeJob: { jobId: 'x' }, workRoot: dir }), false, 'marker is busy');
    assert.equal(isWatchdogIdle({ drivePassRunning: true, workRoot: dir }), false, 'Drive pass is busy');
    assert.equal(isWatchdogIdle({ claimsPaused: true, workRoot: dir }), false, 'paused claims are busy (restart cannot create workers)');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watchdog idle: a job that wrote progress 35 seconds ago is alive even with both flags clear (VE016)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-reconnect-ve016-'));
  try {
    const now = Date.now();
    writeProgress(path.join(dir, 'drv_ve016_8'), { mtimeMs: now - 35_000 });
    assert.equal(hasRecentJobActivity(dir, now), true);
    assert.equal(
      isWatchdogIdle({ workRoot: dir, nowMs: now }),
      false,
      'VE016 wrote progress 35s before the 12:23:37 restart — the old two-flag test called that idle and killed the upload',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watchdog idle: progress older than the window is idle again', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-reconnect-old-'));
  try {
    const now = Date.now();
    writeProgress(path.join(dir, 'drv_old_1'), { mtimeMs: now - DEFAULT_RECENT_ACTIVITY_MS - 1000 });
    assert.equal(hasRecentJobActivity(dir, now), false);
    assert.equal(isWatchdogIdle({ workRoot: dir, nowMs: now }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('watchdog idle: a missing work root is idle, not an error', () => {
  assert.equal(hasRecentJobActivity(path.join(os.tmpdir(), 'auto-reconnect-no-such-root-xyz')), false);
  assert.equal(isWatchdogIdle({ workRoot: path.join(os.tmpdir(), 'auto-reconnect-no-such-root-xyz') }), true);
  assert.equal(isWatchdogIdle({}), true);
});

// --- orphaned Drive deliveries -------------------------------------------

function orphanDir(root, jobId, { stage = 'Drive', masterBytes = 169046552, receipt = false, leaseLost = false, progress = 95, detail = null } = {}) {
  const dir = path.join(root, jobId);
  writeProgress(dir, { stage, progress, detail });
  if (masterBytes > 0) {
    // Sparse file: the byte count is real (stat size) without writing
    // 169 MB into the 512 MB /tmp tmpfs.
    const fd = fs.openSync(path.join(dir, 'video.mp4'), 'w');
    fs.ftruncateSync(fd, masterBytes);
    fs.closeSync(fd);
  }
  if (receipt) fs.writeFileSync(path.join(dir, 'drive-delivered.json'), '{"jobId":"' + jobId + '"}\n', 'utf8');
  if (leaseLost) fs.writeFileSync(path.join(dir, 'lease-lost.json'), '{"reason":"stolen"}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'drive-job.json'), JSON.stringify({ jobId, taskId: jobId.split('_')[1] || 'VE016', title: 'Why GTA 6 NPCs Feel Unbelievably Real' }), 'utf8');
  return dir;
}

test('orphan scan: finds a Drive-stage job with a finished master and no receipt (VE016 shape)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-reconnect-orphan-'));
  try {
    orphanDir(root, 'drv_ve016_8');
    const found = findOrphanedDriveDeliveries(root);
    assert.equal(found.length, 1);
    assert.equal(found[0].jobId, 'drv_ve016_8');
    assert.equal(found[0].taskId, 've016');
    assert.equal(found[0].masterBytes, 169046552);
    assert.equal(found[0].progress, 95);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('orphan scan: finds a job killed during Drive setup — stage still video, detail says uploading to Drive (CR012 shape)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-reconnect-orphan-cr012-'));
  try {
    orphanDir(root, 'r_mxd8xxeurr2ghj', {
      stage: 'video',
      progress: 99,
      masterBytes: 161865177,
      detail: 'Uploading ORIGINAL master to Google Drive (The Regency Act The Forgotten Law That Could Strip the King of Power Overnight - CR012.mp4, 162 MB) — no transcode, no shrink, no size cap',
    });
    const found = findOrphanedDriveDeliveries(root);
    assert.equal(found.length, 1);
    assert.equal(found[0].jobId, 'r_mxd8xxeurr2ghj');
    assert.equal(found[0].masterBytes, 161865177);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('orphan scan: skips delivered jobs, lease-lost jobs, non-Drive stages, and missing masters', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-reconnect-orphan-skip-'));
  try {
    orphanDir(root, 'drv_done_1', { receipt: true });
    orphanDir(root, 'drv_lost_1', { leaseLost: true });
    orphanDir(root, 'drv_media_1', { stage: 'media' });
    orphanDir(root, 'drv_render_1', { stage: 'video', progress: 87, detail: 'Rendered frame 12379/17730 (87%)' });
    orphanDir(root, 'drv_nomaster_1', { masterBytes: 0 });
    orphanDir(root, 'drv_ve016_8');
    const found = findOrphanedDriveDeliveries(root);
    assert.deepEqual(found.map(f => f.jobId), ['drv_ve016_8']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('orphan scan: oldest unfinished delivery first, empty root finds nothing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-reconnect-orphan-order-'));
  try {
    const now = Date.now();
    const a = path.join(root, 'drv_a_1');
    writeProgress(a, { mtimeMs: now - 60_000 });
    fs.writeFileSync(path.join(a, 'video.mp4'), 'x');
    const b = path.join(root, 'drv_b_1');
    writeProgress(b, { mtimeMs: now - 120_000 });
    fs.writeFileSync(path.join(b, 'video.mp4'), 'x');
    assert.deepEqual(findOrphanedDriveDeliveries(root).map(f => f.jobId), ['drv_b_1', 'drv_a_1']);
    assert.deepEqual(findOrphanedDriveDeliveries(path.join(root, 'no-such-dir')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
