'use strict';

/**
 * Prune heavy intermediates of a VERIFIED-delivered job (Dec 14, 2026).
 *
 * Home quota filled Dec 9 and Dec 13 (writes fail EDQUOT while df
 * shows tens of GB free); M2l/work reached 65G because every finished
 * job keeps ~1-1.5G of raw downloads, render chunks and concat
 * intermediates forever. Armughan rejected a cleanup SCHEDULE, so
 * this is event-driven instead: the moment a job's Drive delivery is
 * verified (receipt drive-delivered.json with a Drive fileId, master
 * still on disk), its heavy intermediates are pruned in the same
 * pass. Master, manifest, script and checkpoints are always kept —
 * re-delivery and provenance never need the intermediates.
 *
 * Safety: no receipt / no fileId / no master on disk = touch
 * nothing. Undelivered, parked and active jobs are never pruned.
 * Kill-switch: VIDZEO_PRUNE_DELIVERED=off.
 */

const fs = require('node:fs');
const path = require('node:path');

const PRUNE_DIRS = [
  path.join('documentary-project', 'footage-raw'),
  path.join('documentary-project', 'render-chunks'),
  path.join('documentary-project', 'public', 'footage'),
  path.join('documentary-project', 'public', 'images'),
  path.join('documentary-project', 'public', 'audio'),
];
const PRUNE_PREFIXES = ['concat-normalize-', 'concat-'];
const PRUNE_SUFFIXES = ['.part.mp4'];

function dirBytes(target) {
  let total = 0;
  let entries;
  try { entries = fs.readdirSync(target, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const p = path.join(target, entry.name);
    try {
      if (entry.isDirectory()) total += dirBytes(p);
      else total += fs.statSync(p).size;
    } catch { /* raced delete */ }
  }
  return total;
}

function deliveryVerified(workDir) {
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(path.join(workDir, 'drive-delivered.json'), 'utf8'));
  } catch { return false; }
  const fileId = receipt?.payload?.driveDelivery?.fileId;
  if (!fileId) return false;
  try {
    const master = fs.statSync(path.join(workDir, 'video.mp4'));
    if (!master.isFile() || master.size < 1024 * 1024) return false;
  } catch { return false; }
  return true;
}

function pruneDeliveredJob(workDir, { env = process.env } = {}) {
  if (!workDir || env.VIDZEO_PRUNE_DELIVERED === 'off') return { pruned: false, bytesFreed: 0, reason: 'disabled' };
  if (!deliveryVerified(workDir)) return { pruned: false, bytesFreed: 0, reason: 'not-verified-delivered' };
  let bytesFreed = 0;
  const removed = [];
  for (const rel of PRUNE_DIRS) {
    const target = path.join(workDir, rel);
    if (!fs.existsSync(target)) continue;
    bytesFreed += dirBytes(target);
    try { fs.rmSync(target, { recursive: true, force: true }); removed.push(rel); } catch { /* best-effort */ }
  }
  let entries = [];
  try { entries = fs.readdirSync(workDir, { withFileTypes: true }); } catch { /* gone */ }
  for (const entry of entries) {
    const isConcat = entry.isDirectory() && PRUNE_PREFIXES.some((p) => entry.name.startsWith(p));
    const isPart = entry.isFile() && PRUNE_SUFFIXES.some((s) => entry.name.endsWith(s));
    if (!isConcat && !isPart) continue;
    const target = path.join(workDir, entry.name);
    bytesFreed += entry.isDirectory() ? dirBytes(target) : (() => { try { return fs.statSync(target).size; } catch { return 0; } })();
    try { fs.rmSync(target, { recursive: true, force: true }); removed.push(entry.name); } catch { /* best-effort */ }
  }
  return { pruned: removed.length > 0, bytesFreed, removed };
}

module.exports = { pruneDeliveredJob, deliveryVerified, PRUNE_DIRS };
