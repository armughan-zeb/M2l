'use strict';

/**
 * Drive delivery receipt recovery (Dec 5, 2026 — DRIVE RECEIPT FIX).
 *
 * VC006 + VC008 proved the failure: the upload bytes landed in Drive
 * (files present, sizes exact) but the daemon never recorded a receipt,
 * so progress.json sat at 99% "Uploading (100%)" for hours and the job
 * was abandoned. The receipt step must never be the single point of
 * failure for a delivery whose bytes are already in Drive:
 *   - verifyDriveDelivery(): the file is found in Drive by exact name
 *     in the Videos folder, with matching byte size (and matching
 *     sha256 when Drive reports one and one is expected);
 *   - recordDriveReceipt(): writes drive-delivered.json (the shape
 *     flushCompletedReceipts replays to the CMS) and flips the job's
 *     progress.json to 100% "Saved in Drive Videos";
 *   - recoverDriveReceipt(): verify, then record + mark the sheet row
 *     COMPLETED (best-effort — a sheet failure never blocks the
 *     receipt). When the file is NOT in Drive it reports
 *     { recovered: false, reason: 'not-in-drive' } so the caller
 *     resumes the resumable upload instead of stalling.
 */

const fs = require('node:fs');
const path = require('node:path');

function webViewLinkFor(file) {
  return file?.webViewLink || (file?.id ? `https://drive.google.com/file/d/${file.id}/view` : '');
}

async function verifyDriveDelivery(drive, { parentId, name, expectedBytes, expectedSha256 = '' } = {}) {
  if (!drive || typeof drive.findByQuery !== 'function') {
    throw new Error('A Drive client with findByQuery is required');
  }
  if (!parentId || !name) throw new Error('parentId and name are required to verify a Drive delivery');
  if (!Number.isFinite(Number(expectedBytes)) || Number(expectedBytes) <= 0) {
    throw new Error('expectedBytes must be a positive number to verify a Drive delivery');
  }
  const candidates = await drive.findByQuery({ parentId, name });
  const match = (candidates || []).find((f) =>
    !f.trashed &&
    String(f.name || '') === String(name) &&
    Array.isArray(f.parents) && f.parents.includes(parentId) &&
    Number(f.size) === Number(expectedBytes) &&
    (!expectedSha256 || !f.sha256Checksum ||
      String(f.sha256Checksum).toLowerCase() === String(expectedSha256).toLowerCase())
  ) || null;
  if (!match) return null;
  return {
    id: match.id,
    name: match.name || name,
    size: Number(match.size),
    webViewLink: webViewLinkFor(match),
    sha256Checksum: match.sha256Checksum || '',
    modifiedTime: match.modifiedTime || ''
  };
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function recordDriveReceipt({ workDir, jobId, attempt = 1, delivery, completedAt = new Date().toISOString() } = {}) {
  if (!workDir || !jobId || !delivery?.fileId) {
    throw new Error('workDir, jobId and a delivery with fileId are required to record a Drive receipt');
  }
  const receiptPath = path.join(workDir, 'drive-delivered.json');
  const payload = { jobId, attempt: Number(attempt) || 1, payload: { driveDelivery: delivery }, savedAt: completedAt };
  writeJsonAtomic(receiptPath, payload);
  // Flip the job's own checkpoint to 100% so a stale "Uploading (100%)"
  // can never strand the job at 99% again.
  const progressPath = path.join(workDir, 'progress.json');
  try {
    const current = JSON.parse(fs.readFileSync(progressPath, 'utf8'));
    writeJsonAtomic(progressPath, {
      ...current,
      stage: 'Drive',
      progress: 100,
      detail: `100% · Saved in Drive Videos (${delivery.fileName})`,
      updatedAt: completedAt
    });
  } catch { /* progress.json is best-effort; the receipt file is the record */ }
  return receiptPath;
}

async function recoverDriveReceipt(drive, {
  videosFolderId, fileName, expectedBytes, expectedSha256 = '',
  workDir, jobId, taskId = '', attempt = 1,
  spreadsheetId = '', sheetTitle = '', updateSheetRowState = null
} = {}) {
  const verified = await verifyDriveDelivery(drive, {
    parentId: videosFolderId, name: fileName, expectedBytes, expectedSha256
  });
  if (!verified) return { recovered: false, reason: 'not-in-drive' };
  const completedAt = new Date().toISOString();
  const delivery = {
    ok: true,
    fileId: verified.id,
    fileName: verified.name,
    videoUrl: verified.webViewLink,
    bytes: verified.size,
    sha256: expectedSha256 || verified.sha256Checksum || '',
    videosFolderId: videosFolderId || '',
    sheetId: spreadsheetId || '',
    taskId: taskId || ''
  };
  const receiptPath = recordDriveReceipt({ workDir, jobId, attempt, delivery, completedAt });
  let sheetUpdated = false;
  if (spreadsheetId && taskId && typeof updateSheetRowState === 'function') {
    try {
      await updateSheetRowState(drive, {
        spreadsheetId,
        taskId,
        title: sheetTitle,
        patch: {
          status: 'COMPLETED',
          category: 'COMPLETED',
          museAction: 'SKIP_READY_IN_DRIVE',
          progress: '100% · Saved in Drive Videos',
          videoLink: verified.webViewLink,
          completedAt,
          leaseExpiry: '',
          error: ''
        }
      });
      sheetUpdated = true;
    } catch { /* a sheet failure never blocks the receipt */ }
  }
  return { recovered: true, delivery, receiptPath, sheetUpdated, verified };
}

module.exports = { verifyDriveDelivery, recordDriveReceipt, recoverDriveReceipt, webViewLinkFor };
