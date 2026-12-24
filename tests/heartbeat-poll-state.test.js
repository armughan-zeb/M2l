'use strict';

// Heartbeat-without-poll fix (Dec 24, 2026).
//
// CMS flagged every worker (ag 1, andrewgn012, vidnets, Muse Worker
// 5-8): heartbeats landing, no /api/muse/agent/jobs/next polls. Root
// causes, all worker-side:
//   1. Heartbeat is an independent 20s timer; polling is
//      single-threaded. When the CMS tunnel flapped 530/502 the poll
//      failed and the CMS-offline Drive pass awaited a full Drive
//      scan (up to ~180s) inside the poll loop, while heartbeats
//      landed in brief CMS up-windows.
//   2. The claimsPaused inbox-probe gate skips nextJob entirely with
//      no signal to the CMS.
//   3. The heartbeat carried no poll state, so the CMS could not
//      distinguish paused/blocked/CMS-down from a dead poller.
//   4. tryDriveCloudQueuePass stamped lastPollAttemptAt on exit,
//      faking a CMS poll that never happened.
//
// Fix pinned here:
//   - heartbeatInfo carries normalized pollState {claimsPaused,
//     lastPollAttemptAt, lastPollSuccessAt, pollFailures, active};
//     unknown fields are already ignored by older CMS builds.
//   - 0/invalid timestamps report null ("never"), never a fabricated
//     startup time.
//   - The CMS-offline Drive pass must not awaitScan (cached candidate
//     / background scan, claim next cycle).
//   - A Drive pass never stamps lastPollAttemptAt.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

process.env.MUSE_WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'heartbeat-poll-state-work-'));

const agent = require('../muse-agent');

test('buildPollState normalizes epoch ms to ISO and keeps flags exact', () => {
  const attempt = Date.parse('2026-12-24T00:20:00.000Z');
  const success = Date.parse('2026-12-24T00:19:00.000Z');
  assert.deepEqual(agent.buildPollState({
    claimsPaused: true,
    lastPollAttemptAt: attempt,
    lastPollSuccessAt: success,
    pollFailures: 3,
    active: false
  }), {
    claimsPaused: true,
    lastPollAttemptAt: '2026-12-24T00:20:00.000Z',
    lastPollSuccessAt: '2026-12-24T00:19:00.000Z',
    pollFailures: 3,
    active: false
  });
});

test('buildPollState reports never-polled as null, never a fabricated time', () => {
  assert.deepEqual(agent.buildPollState({}), {
    claimsPaused: false,
    lastPollAttemptAt: null,
    lastPollSuccessAt: null,
    pollFailures: 0,
    active: null
  });
  const state = agent.buildPollState({
    claimsPaused: 'yes',
    lastPollAttemptAt: 0,
    lastPollSuccessAt: 'not-a-date',
    pollFailures: -2,
    active: 'true'
  });
  assert.equal(state.claimsPaused, false);
  assert.equal(state.lastPollAttemptAt, null);
  assert.equal(state.lastPollSuccessAt, null);
  assert.equal(state.pollFailures, 0);
  assert.equal(state.active, null);
});

test('heartbeatInfo includes pollState only when provided', () => {
  const withState = agent.heartbeatInfo('', null, null, {
    pollState: { claimsPaused: false, lastPollAttemptAt: 1766535600000, lastPollSuccessAt: 0, pollFailures: 1, active: true }
  });
  assert.equal(withState.status, 'idle');
  assert.deepEqual(withState.pollState, {
    claimsPaused: false,
    lastPollAttemptAt: new Date(1766535600000).toISOString(),
    lastPollSuccessAt: null,
    pollFailures: 1,
    active: true
  });

  const without = agent.heartbeatInfo('');
  assert.equal('pollState' in without, false);
});

test('daemon heartbeat sends live poll state', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'muse-agent.js'), 'utf8');
  assert.match(source, /pollState: \{\s*claimsPaused,\s*lastPollAttemptAt,\s*lastPollSuccessAt,\s*pollFailures,\s*active: lastActiveState\s*\}/);
});

test('CMS-offline Drive pass never awaits the scan inside the poll loop', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'muse-agent.js'), 'utf8');
  assert.match(source, /tryDriveCloudQueuePass\('CMS offline \(Cloud Drive continuation\)'\)/);
  assert.doesNotMatch(source, /CMS offline \(Cloud Drive continuation\)', \{ awaitScan: true \}/);
});

test('Drive pass exit does not fake a CMS poll attempt', () => {  const source = fs.readFileSync(path.join(__dirname, '..', 'muse-agent.js'), 'utf8');
  const passStart = source.indexOf('const tryDriveCloudQueuePass');
  const passEnd = source.indexOf('// Job selection resumes at once after a restart', passStart);
  assert.ok(passStart >= 0 && passEnd > passStart);
  assert.doesNotMatch(source.slice(passStart, passEnd), /lastPollAttemptAt = Date\.now\(\)/);
});

// Claim chain (Dec 24, 2026 — "workers always there to claim one after
// another and save to Drive"): claim -> produce -> Drive receipt ->
// next claim, with no idle gap or stuck state between jobs.
test('offline retry sleep is capped while a Drive claim is pending', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'muse-agent.js'), 'utf8');
  assert.match(source, /const driveClaimPending = Boolean\(driveScan \|\| driveCandidate\);/);
  assert.match(source, /driveClaimPending \? 5000 : Number\.POSITIVE_INFINITY/);
});

test('Drive pass claims exactly one job, then the loop re-polls', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'muse-agent.js'), 'utf8');
  // count:1 — one video at a time per worker; the pass returns and
  // the poll loop immediately goes back to nextJob / next candidate.
  assert.match(source, /count: 1,\s*queuedOnly: true,/);
  // Hungry claiming: next candidate scan warmed in background on settle.
  assert.match(source, /shouldWarmNextDriveScan/);
});

test('claimsPaused gate re-probes every cycle, never latches', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'muse-agent.js'), 'utf8');
  assert.match(source, /claimsPaused = !await refreshInboxHealth\(\);\s*if \(claimsPaused\) \{\s*if \(once\) break;\s*await sleep\(pollMs, abort\.signal\);\s*continue;\s*\}/);
  const inbox = fs.readFileSync(path.join(__dirname, '..', 'lib', 'museInbox.js'), 'utf8');
  // invalidate() (3 expiries) forces a fresh probe on the next check.
  assert.match(inbox, /isReady\.invalidate = \(\) => \{\s*generation \+= 1;\s*readyUntil = 0;\s*checkAfter = 0;/);
});

test('master goes to Drive with receipt first, never CMS binary upload', () => {
  const runner = fs.readFileSync(path.join(__dirname, '..', 'lib', 'jobRunner.js'), 'utf8');
  assert.match(runner, /Uploaded master directly to Google Drive .* skipping raw CMS video upload/);
  assert.match(runner, /drive-delivered\.json/);
  assert.doesNotMatch(runner, /uploadArtifact|putArtifact/);
});
