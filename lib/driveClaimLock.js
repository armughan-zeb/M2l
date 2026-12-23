'use strict';

/**
 * Drive claim locks (Dec 19, 2026 — Sheets connector disconnected).
 *
 * The Google Sheets connector was disconnected by the operator
 * (shared-sheet writes generated an approval card per write), so
 * sheet writes are back on the Drive CSV path: whole-sheet rewrites
 * that can erase a concurrent worker's claim. The sheet row is now
 * only a progress record — the claim TRUTH is a lock file in the
 * channel Drive folder, created with the CMS Drive credential:
 *
 *   claim-<TaskID>-<worker>-<nonce>.lock
 *
 * Protocol:
 *   1. Create our lock, then list every `claim-<TaskID>-*` lock.
 *      The earliest createdTime wins deterministically (ties broken
 *      by file id); losers delete their own lock and yield.
 *   2. The winner heartbeats by touching the lock (modifiedTime)
 *      every leaseMs/3 (15 min on the 45-min lease).
 *   3. A lock whose modifiedTime is older than the lease belongs to
 *      a dead worker: delete it, create ours, re-list and confirm
 *      we are earliest before claiming.
 *   4. Job settled (completed/failed/lease-lost): delete the lock.
 *
 * Discipline (Dec 19, 2026 operator order): picking a title locks
 * it FIRST and marks the sheet row immediately; a new agent scanning
 * the channel sees live locks and skips those TaskIDs even when the
 * sheet row still says QUEUED (crash between lock and mark, or a
 * mixed fleet). The claim path fails CLOSED: lock list unreadable,
 * mark/verify mismatch, or a duplicate live lock means yield the
 * title and pick the next — never two producers on one TaskID.
 */

const log = require('./log');

const DEFAULT_LEASE_MS = 45 * 60 * 1000;

function sanitizeLockPart(value) {
  return String(value || '').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'worker';
}

function lockName(taskId, worker, nonce) {
  return `claim-${sanitizeLockPart(taskId)}-${sanitizeLockPart(worker)}-${sanitizeLockPart(nonce)}.lock`;
}

function lockPrefix(taskId) {
  return `claim-${sanitizeLockPart(taskId)}-`;
}

function escapeDriveQuery(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function listLocks(drive, folderId, taskId) {
  const files = await drive.listFiles({
    q: `'${escapeDriveQuery(folderId)}' in parents and name contains '${escapeDriveQuery(lockPrefix(taskId))}' and trashed = false`,
    fields: 'nextPageToken,files(id,name,createdTime,modifiedTime,parents,trashed)'
  });
  return (files || [])
    .filter(f => f && !f.trashed && String(f.name || '').startsWith(lockPrefix(taskId)) && String(f.name).endsWith('.lock'))
    .sort((a, b) => {
      const ta = Date.parse(a.createdTime || '') || 0;
      const tb = Date.parse(b.createdTime || '') || 0;
      if (ta !== tb) return ta - tb;
      return String(a.id).localeCompare(String(b.id));
    });
}

function lockAgeMs(file, nowMs) {
  const touched = Date.parse(file.modifiedTime || file.createdTime || '');
  return Number.isFinite(touched) ? nowMs - touched : Infinity;
}

/**
 * Try to acquire the claim lock for a task.
 * Returns:
 *   { acquired: true, lock: { fileId, name } }
 *   { acquired: false, reason: 'held', holder }   — live rival lock
 *   { acquired: false, reason: 'unavailable', error } — API failure,
 *     caller falls back to the existing claim path (loudly).
 */
async function acquireClaimLock(drive, { folderId, taskId, worker, nonce, leaseMs = DEFAULT_LEASE_MS, nowFn = Date.now } = {}) {
  if (!folderId || !taskId || !drive?.listFiles || !drive?.createTextFile) {
    return { acquired: false, reason: 'unavailable', error: new Error('claim lock prerequisites missing') };
  }
  const lease = Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS);
  const name = lockName(taskId, worker, nonce);
  let mine = null;
  try {
    // Expired locks first: a dead worker's lock must not block the
    // queue forever. Only locks older than the full lease go.
    let existing = await listLocks(drive, folderId, taskId);
    const nowMs = nowFn();
    for (const file of existing) {
      if (file.name !== name && lockAgeMs(file, nowMs) > lease) {
        log.warn(`[ClaimLock] Deleting expired lock ${file.name} for ${taskId} (age ${Math.round(lockAgeMs(file, nowMs) / 60000)}min > lease ${Math.round(lease / 60000)}min)`);
        await drive.deleteDriveFile(file.id).catch(() => {});
      }
    }
    mine = await drive.createTextFile({
      parentId: folderId,
      name,
      content: JSON.stringify({ taskId, worker, nonce, claimedAt: new Date(nowFn()).toISOString(), leaseMs: lease }) + '\n'
    });
    if (!mine?.id) throw new Error('lock create returned no file id');
    existing = await listLocks(drive, folderId, taskId);
    const live = existing.filter(f => f.id === mine.id || lockAgeMs(f, nowFn()) <= lease);
    const winner = live[0];
    if (winner && winner.id === mine.id) {
      return { acquired: true, lock: { fileId: mine.id, name } };
    }
    // Lost the race: earliest live lock is a rival's. Delete ours.
    const mineId = mine.id;
    mine = null;
    await drive.deleteDriveFile(mineId).catch(() => {});
    return { acquired: false, reason: 'held', holder: winner?.name || 'rival lock' };
  } catch (error) {
    // Clean up our lock if createTextFile succeeded before a later failure
    // (e.g. listLocks timeout) so we never orphan a 45-minute lock file.
    if (mine?.id) {
      await drive.deleteDriveFile(mine.id).catch(() => {});
    }
    log.warn(`[ClaimLock] Lock acquisition failed for ${taskId} (${error.message}) — failing closed, title yielded`);
    return { acquired: false, reason: 'unavailable', error };
  }
}

/**
 * Scan-time awareness: which of `taskIds` already have a LIVE lock
 * in this channel folder? One list call for the whole folder, then
 * prefix-match each candidate TaskID (lock names embed worker and
 * nonce after the TaskID, so prefix matching is unambiguous).
 * Expired locks are deleted best-effort (dead worker cleanup) and
 * never block. Returns Map<UPPERCASE taskId, { holder, own }> where
 * `own` means every live lock for that task carries OUR worker name
 * (we crashed after locking, before marking — we may re-claim).
 * Throws when the lock list is unreadable: callers fail closed.
 */
async function liveLockedTaskIds(drive, folderId, taskIds, { worker = '', leaseMs = DEFAULT_LEASE_MS, nowFn = Date.now } = {}) {
  const wanted = [...new Set((taskIds || []).map(t => String(t || '').trim()).filter(Boolean))];
  const locked = new Map();
  if (!wanted.length) return locked;
  if (!folderId || !drive?.listFiles) throw new Error('claim lock list prerequisites missing');
  const lease = Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS);
  const files = await drive.listFiles({
    q: `'${escapeDriveQuery(folderId)}' in parents and name contains 'claim-' and trashed = false`,
    fields: 'nextPageToken,files(id,name,createdTime,modifiedTime,parents,trashed)'
  });
  const nowMs = nowFn();
  const ownPrefix = worker ? `-${sanitizeLockPart(worker)}-` : null;
  for (const file of files || []) {
    const name = String(file?.name || '');
    if (!file || file.trashed || !name.startsWith('claim-') || !name.endsWith('.lock')) continue;
    const taskId = wanted.find(t => name.startsWith(lockPrefix(t)));
    if (!taskId) continue;
    if (lockAgeMs(file, nowMs) > lease) {
      log.warn(`[ClaimLock] Deleting expired lock ${name} for ${taskId} during scan (age ${Math.round(lockAgeMs(file, nowMs) / 60000)}min > lease ${Math.round(lease / 60000)}min)`);
      await drive.deleteDriveFile?.(file.id).catch(() => {});
      continue;
    }
    const key = taskId.toUpperCase();
    const own = Boolean(ownPrefix && name.startsWith(`${lockPrefix(taskId)}${sanitizeLockPart(worker)}-`));
    const prev = locked.get(key);
    locked.set(key, { holder: prev?.holder || name, own: prev ? (prev.own && own) : own });
  }
  return locked;
}

async function releaseClaimLock(drive, lock) {
  if (!lock?.fileId || !drive?.deleteDriveFile) return false;
  try {
    await drive.deleteDriveFile(lock.fileId);
    return true;
  } catch (error) {
    log.warn(`[ClaimLock] Could not delete lock ${lock.name || lock.fileId} (${error.message}) — it expires with the lease`);
    return false;
  }
}

async function touchClaimLock(drive, lock) {
  if (!lock?.fileId || !drive?.touchDriveFile) return false;
  try {
    await drive.touchDriveFile(lock.fileId);
    return true;
  } catch (error) {
    log.warn(`[ClaimLock] Lock heartbeat failed for ${lock.name || lock.fileId} (${error.message})`);
    return false;
  }
}

/** Heartbeat timer: touch every leaseMs/3 (15 min on a 45-min lease). */
function startClaimLockHeartbeat(drive, lock, { leaseMs = DEFAULT_LEASE_MS } = {}) {
  if (!lock?.fileId) return null;
  const lease = Math.max(1000, Number(leaseMs) || DEFAULT_LEASE_MS);
  const timer = setInterval(() => { void touchClaimLock(drive, lock); }, Math.max(100, Math.floor(lease / 3)));
  timer.unref?.();
  timer.stop = () => clearInterval(timer);
  return timer;
}

module.exports = {
  DEFAULT_LEASE_MS,
  lockName,
  lockPrefix,
  listLocks,
  liveLockedTaskIds,
  acquireClaimLock,
  releaseClaimLock,
  touchClaimLock,
  startClaimLockHeartbeat
};
