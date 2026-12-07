#!/usr/bin/env node
'use strict';

/**
 * Recover a missing Drive delivery receipt (Dec 5, 2026 — DRIVE RECEIPT FIX).
 *
 * Usage:
 *   node scripts/recover-drive-receipt.js --jobId drv_vc006_5 --taskId VC006 \
 *     --fileName "The Hidden Cost of Every Military Vehicle - VC006.mp4" \
 *     --channel "VI Club" [--title "The Hidden Cost of Every Military Vehicle"]
 *
 * Verifies the master is in Drive by exact name + byte size (+ sha256
 * when the local master is still on disk), then records the receipt
 * (drive-delivered.json + progress 100%) and marks the sheet row
 * COMPLETED. When the file is NOT in Drive it reports not-in-drive and
 * writes nothing — the caller resumes the resumable upload instead.
 * Safe to re-run: a second run finds the receipt already recorded and
 * the row already COMPLETED.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../lib/config');
const driveClient = require('../lib/driveClient');
const { recoverDriveReceipt } = require('../lib/driveReceipt');

function argValue(argv, name) {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : '';
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

async function main() {
  const argv = process.argv.slice(2);
  const jobId = argValue(argv, '--jobId');
  const taskId = argValue(argv, '--taskId');
  const fileName = argValue(argv, '--fileName');
  const channel = argValue(argv, '--channel');
  const title = argValue(argv, '--title') || '';
  if (!jobId || !taskId || !fileName || !channel) {
    console.error('Usage: node scripts/recover-drive-receipt.js --jobId <id> --taskId <task> --fileName <name> --channel <name> [--title <title>]');
    process.exit(2);
  }
  const workDir = config.workDir(jobId);
  const videoPath = path.join(workDir, 'video.mp4');
  if (!fs.existsSync(videoPath)) {
    console.error(`Local master missing: ${videoPath}`);
    process.exit(2);
  }
  const expectedBytes = fs.statSync(videoPath).size;
  const expectedSha256 = await sha256File(videoPath);
  console.log(`Recovering receipt for ${jobId} (${fileName}, ${expectedBytes} bytes, sha ${expectedSha256.slice(0, 12)}…)`);

  const creds = await driveClient.resolveDriveCredentials({ cmsClient: null });
  if (!creds.enabled) throw new Error('No Drive credentials available');
  const drive = driveClient.createDriveClient(creds);
  const target = await driveClient.resolveChannelTarget(drive, {
    rootFolderId: creds.rootFolderId || '',
    channelName: channel
  });
  console.log(`Channel target: videos folder ${target.videosFolder.id}, sheet ${target.sheetFile?.id || '(none)'}`);

  const res = await recoverDriveReceipt(drive, {
    videosFolderId: target.videosFolder.id,
    fileName,
    expectedBytes,
    expectedSha256,
    workDir,
    jobId,
    taskId,
    spreadsheetId: target.sheetFile?.id || '',
    sheetTitle: title,
    updateSheetRowState: driveClient.updateSheetRowState
  });
  if (!res.recovered) {
    console.log(`NOT IN DRIVE (${res.reason}) — no receipt written; resume the upload instead`);
    process.exit(3);
  }
  console.log(`RECOVERED: ${res.delivery.fileName} -> ${res.delivery.videoUrl}`);
  console.log(`Receipt: ${res.receiptPath} (sheet ${res.sheetUpdated ? 'COMPLETED' : 'not updated'})`);
}

main().catch((error) => {
  console.error(`recover-drive-receipt failed: ${error.message}`);
  process.exit(1);
});
