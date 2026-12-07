#!/usr/bin/env node
'use strict';

/**
 * Live proof for the CMS queue-snapshot sync fix (Dec 5, 2026).
 *
 * Builds the queue snapshot from the local work root exactly as the
 * daemon's heartbeat does and syncs it to the live CMS, printing the
 * result counts. A healthy result is failed: 0 — dead jobs (not-found,
 * cancelled, wrong attempt) are skipped, not failures.
 *
 * Usage: node scripts/prove-queue-sync.js
 * The CMS token is read from .muse-agent.json via lib/config and is
 * never printed.
 */

const config = require('../lib/config');
const { createClient } = require('../lib/cms');
const { buildQueueSnapshot, syncQueueToCms } = require('../lib/queueSnapshot');

async function main() {
  const saved = config.loadConfig();
  const token = config.requireToken(saved);
  const baseUrl = config.normalizeBaseUrl(config.cmsUrl(saved));
  const client = createClient({ baseUrl, token });
  const active = config.readActiveJob();
  const snapshot = buildQueueSnapshot(
    config.WORK_ROOT,
    active?.jobId || '',
    active?.attempt
  );
  console.log(`Snapshot: ${snapshot.jobs.length} job(s), active=${snapshot.active?.jobId || '(none)'} attempt=${snapshot.active?.attempt || ''}`);
  const res = await syncQueueToCms(client, snapshot);
  console.log(`Sync result: synced=${res.synced} failed=${res.failed} skippedDead=${res.skippedDead}`);
  if (res.failed > 0) {
    console.log('RESULT: FAILED — the snapshot did not land cleanly');
    process.exit(1);
  }
  console.log('RESULT: OK — snapshot landed (failed=0)');
}

main().catch((error) => {
  console.error(`prove-queue-sync failed: ${error.message}`);
  process.exit(1);
});
