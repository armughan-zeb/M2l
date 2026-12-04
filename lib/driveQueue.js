'use strict';

/**
 * Executable Google Drive folder & Spreadsheet queue runner (`M2l`).
 *
 * Works both standalone (even when the laptop / CMS is offline) and with CMS
 * Drive credentials. Strictly enforces per-channel folder isolation and zero
 * duplicate renders by inspecting both `Titles & Production Queue` AND `Videos/`.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const log = require('./log');
const driveClient = require('./driveClient');
const { driveFileName } = require('./driveNaming');
const { isTransientCmsError } = require('./cmsRetry');
const { runMemoryJanitor } = require('./memoryJanitor');
const scriptAdapter = require('../adapters/script');
const videoAdapter = require('../adapters/video');
const ffmpeg = require('./ffmpeg');
const { validateMasterManifest } = require('./masterManifestGuard');
const { resolveVideoStyle } = require('./videoStyle');
const { cleanupAllStagesForJob } = require('./stageCleanup');

// ---------------------------------------------------------------------------
// Durable Drive progress outbox (Dec 3, 2026 — CMS reconnect fix).
//
// Drive-queue jobs (drv_*) have NO CMS job record: POST /jobs/drv_*/progress
// and /jobs/drv_*/sync both return 404 "Muse job not found" (proven live
// Dec 3, 2026 — the CMS only ever sees these jobs through the heartbeat).
// Before this fix executeDriveJob reported progress ONLY to the sheet row
// and the latest-only local checkpoint, so a VM reboot or a CMS outage
// silently dropped every stage in between, and the daemon's reconnect
// machinery (flushProgressOutbox / syncSavedProgress) had nothing to
// replay for these jobs.
//
// Every progress report is now ALSO appended here, beside the job, in
// the same file and event shape lib/jobRunner.js uses
// (progress-outbox.json: { jobId, updatedAt, events[] }). The file IS
// the queue — there is no in-memory copy for a restart to lose — and
// the daemon's heartbeat drains it in order as log lines (the one CMS
// channel that accepts drv_ jobs) and acknowledges what landed, so a
// restart or outage replays the trail instead of dropping it. Capped
// like the CMS-job outbox; dropping the oldest beyond the cap is
// logged, never silent.
// ---------------------------------------------------------------------------
const DRIVE_PROGRESS_OUTBOX_MAX_EVENTS = 500;

function driveOutboxFile(workDir) {
  return path.join(workDir, 'progress-outbox.json');
}

function readDriveProgressOutbox(workDir) {
  try {
    const saved = JSON.parse(fs.readFileSync(driveOutboxFile(workDir), 'utf8'));
    if (!saved || !Array.isArray(saved.events)) return [];
    return saved.events.filter(event => event && typeof event.stage === 'string');
  } catch {
    return [];
  }
}

function appendDriveProgressEvent(workDir, jobId, event) {
  try {
    const events = readDriveProgressOutbox(workDir);
    const entry = {
      eventId: event.eventId || crypto.randomUUID(),
      stage: event.stage,
      progress: event.progress,
      detail: String(event.detail || '').slice(0, 600),
      advancing: event.advancing !== false,
      reportedAt: event.reportedAt || new Date().toISOString(),
      attempt: Number(event.attempt) || 1
    };
    events.push(entry);
    if (events.length > DRIVE_PROGRESS_OUTBOX_MAX_EVENTS) {
      const dropped = events.length - DRIVE_PROGRESS_OUTBOX_MAX_EVENTS;
      events.splice(0, dropped);
      log.warn(`Drive progress outbox for ${jobId} capped at ${DRIVE_PROGRESS_OUTBOX_MAX_EVENTS} events; dropped the ${dropped} oldest (latest state is still in progress-checkpoint.json)`);
    }
    fs.writeFileSync(driveOutboxFile(workDir), JSON.stringify({ jobId, updatedAt: new Date().toISOString(), events }) + '\n', 'utf8');
    return entry;
  } catch (error) {
    log.warn(`Could not queue Drive progress for ${jobId} (non-fatal): ${error.message}`);
    return null;
  }
}

function parseDriveProgressText(text) {
  const m = String(text || '').match(/^(\d{1,3})%\s*(?:·|-|—)?\s*(.*)$/);
  return {
    pct: m ? Math.max(0, Math.min(100, Number(m[1]) || 0)) : 0,
    detail: (m ? m[2] : String(text || '')).trim().slice(0, 240)
  };
}

/** Retry a sheet/drive read with backoff; a network blip must not abort a queue pass. */
async function withQueueRetry(fn, { maxAttempts = 3 } = {}) {
  let lastError;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts - 1 || !driveClient.isTransientDriveError(error)) throw error;
      await new Promise(r => setTimeout(r, driveClient.driveRetryDelayMs(attempt)));
    }
  }
  throw lastError;
}

// ---------------------------------------------------------------------------
// Durable Drive-claim marker + own-lease resume (Nov 30, 2026 — TC010).
//
// TC010 was claimed at 03:35:50 UTC and the daemon restarted 21s later:
// the claim lived only in the old daemon's memory (no active-job.json,
// empty work dir), so the new daemon never resumed it and moved to
// TC018 instead. The sheet row alone is NOT enough — classifySheetRow
// cannot tell our own live lease from another worker's, so the new
// daemon skipped TC010 as SKIP_RUNNING until its 45-min lease expired.
//
// The claim is therefore persisted twice, BEFORE any script/media work:
//   1. the sheet row (claimNextSheetRow — already durable), and
//   2. the shared work/active-job.json marker, so the daemon startup
//      and poll-loop resume guard (config.readActiveJob) sees it.
// A fresh daemon resumes its own lease from either copy: the marker
// (resumeDriveClaim in lib/jobRunner.js) or a scan of the sheet rows
// below (ownLeaseEntry). Both verify ownership before touching the job.
// ---------------------------------------------------------------------------

function driveClaimDigest(job) {
  return crypto.createHash('sha256').update(JSON.stringify(job)).digest('hex');
}

function extractClaimNonce(row) {
  const m = String(row?.progress || '').match(/#([0-9a-f]{6})\b/);
  return m ? m[1] : '';
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1 || n === process.pid) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

function writeDriveClaimMarker(job, { spreadsheetId, channelFolderId, videosFolderId, row, workerName, nonce, attempts }) {
  config.writeActiveJob({
    jobId: job.jobId,
    payload: job,
    attempt: Number(attempts) || 1,
    digest: driveClaimDigest(job),
    startedAt: new Date().toISOString(),
    executorPid: process.pid,
    driveClaim: {
      spreadsheetId: spreadsheetId || '',
      channelFolderId: channelFolderId || '',
      videosFolderId: videosFolderId || '',
      rowNumber: row?.rowNumber || 0,
      taskId: row?.taskId || '',
      claimTime: row?.claimTime || '',
      leaseExpiry: row?.leaseExpiry || '',
      nonce: nonce || '',
      worker: String(workerName || '').trim()
    }
  });
}

function clearDriveClaimMarker(jobId) {
  const active = config.readActiveJob();
  if (active && active.jobId === jobId) config.clearActiveJob();
}

// An IN_PROGRESS row this worker claimed with a lease that is still
// valid is our own unfinished job from a previous (dead) process —
// never another worker's, because distinct agent names per worker are
// the primary claim protection and the lease is only 45 minutes.
function ownLeaseEntry(classifiedRows, workerName, nowMs = Date.now()) {
  const owner = String(workerName || '').trim();
  if (!owner) return null;
  return classifiedRows.find(e => {
    const row = e.row;
    if (e.classification.category !== 'IN_PROGRESS') return false;
    if (String(row.worker || '').trim() !== owner) return false;
    const leaseMs = Date.parse(row.leaseExpiry || '');
    return Number.isFinite(leaseMs) && leaseMs > nowMs;
  }) || null;
}

async function inspectChannelDriveState(drive, { rootFolderId = '', channelName = '', channelFolderId = '', videosFolderId = '', titlesSheetId = '', repairSheet = true } = {}) {
  const target = await driveClient.resolveChannelTarget(drive, {
    rootFolderId,
    channelName,
    channelFolderId,
    videosFolderId,
    titlesSheetId
  });
  const videoFiles = await drive.listFiles({
    q: `'${String(target.videosFolder.id).replace(/'/g, "\\'")}' in parents and trashed = false`,
    fields: 'nextPageToken,files(id,name,mimeType,parents,size,sha256Checksum,modifiedTime,webViewLink,appProperties)'
  });
  const mp4ByTaskId = driveClient.indexVideosMp4(videoFiles);
  if (!target.sheetFile?.id) {
    throw new Error(`Channel "${target.channelFolder.name}" is missing its "${driveClient.TITLES_SHEET_NAME}" spreadsheet.`);
  }
  const sheetRead = await drive.readSpreadsheetValues({ spreadsheetId: target.sheetFile.id });
  const parsed = driveClient.parseSheetRows(sheetRead.values);

  let repaired = 0;
  const counts = { total: 0, PENDING: 0, UNCOMPLETED: 0, IN_PROGRESS: 0, COMPLETED: 0, PUBLISHED: 0, ARCHIVED: 0 };
  const classifiedRows = parsed.rows.map(row => {
    const cls = driveClient.classifySheetRow(row, mp4ByTaskId);
    counts.total += 1;
    counts[cls.category] = (counts[cls.category] || 0) + 1;
    if (cls.needsRepair) {
      repaired += 1;
      row.category = cls.category;
      row.museAction = cls.museAction;
      if (cls.category === 'COMPLETED' && cls.videoFile) {
        row.status = 'COMPLETED';
        row.videoLink = cls.videoFile.webViewLink || `https://drive.google.com/file/d/${cls.videoFile.id}/view`;
        row.leaseExpiry = '';
        row.error = '';
        row.progress = row.progress || 'Saved in Drive';
      } else if (cls.category === 'UNCOMPLETED') {
        row.status = 'UNCOMPLETED';
        row.leaseExpiry = '';
        if (cls.missingVideo) {
          row.videoLink = '';
          row.error = 'Saved Drive video missing from Videos folder';
        } else if (cls.expiredLease) {
          row.error = row.error || 'Previous worker lease expired';
        }
      }
    } else {
      row.category = cls.category;
      row.museAction = cls.museAction;
    }
    return { row, classification: cls };
  });

  if (repairSheet && repaired > 0) {
    // Repair only the rows that changed (row-range update when the
    // drive client supports it) — a whole-sheet rewrite here could
    // clobber a concurrent worker's claim on another row.
    const repairedEntries = classifiedRows.filter(e => e.classification.needsRepair);
    if (typeof drive.updateSheetRowValues === 'function') {
      for (const entry of repairedEntries) {
        try {
          const res = await drive.updateSheetRowValues({
            spreadsheetId: target.sheetFile.id,
            rowNumber: entry.row.rowNumber,
            row: entry.row
          });
          if (res.ok) continue;
        } catch { /* fall through to the whole-sheet write below */ }
        await drive.writeSpreadsheetValues({
          spreadsheetId: target.sheetFile.id,
          name: driveClient.TITLES_SHEET_NAME,
          rows: driveClient.serializeSheetRows(parsed.rows)
        });
        break;
      }
    } else {
      await drive.writeSpreadsheetValues({
        spreadsheetId: target.sheetFile.id,
        name: driveClient.TITLES_SHEET_NAME,
        rows: driveClient.serializeSheetRows(parsed.rows)
      });
    }
  }

  return {
    target,
    mp4ByTaskId,
    rows: parsed.rows,
    classifiedRows,
    counts,
    repairedCount: repaired
  };
}

async function listRootChannels(drive, rootFolderId) {
  if (!rootFolderId) throw new Error('Google Drive root folder ID is required');
  const folders = await drive.findByQuery({
    parentId: rootFolderId,
    mimeType: driveClient.FOLDER_MIME
  });
  return folders.filter(f => !f.trashed && Array.isArray(f.parents) && f.parents.includes(rootFolderId));
}

function resolveChannelDefaults({ target, channelName = '', channelDefaults = [] } = {}) {
  const list = Array.isArray(channelDefaults) && channelDefaults.length
    ? channelDefaults
    : (driveClient.loadSavedDriveConfig()?.channelDefaults || []);
  if (!Array.isArray(list) || !list.length) return null;
  const folderId = String(target?.channelFolder?.id || '').trim();
  const sheetId = String(target?.sheetFile?.id || '').trim();
  const nameLower = String(channelName || target?.channelFolder?.name || '').trim().toLowerCase();
  return list.find(entry => entry && (
    (folderId && entry.driveFolderId === folderId) ||
    (sheetId && entry.titlesSheetId === sheetId) ||
    (nameLower && String(entry.channelName || '').trim().toLowerCase() === nameLower)
  )) || null;
}

function buildOfflineDriveJob({ target, row, channelName, engine = '', durationMinutes = 0, voice = '', rootFolderId = '', channelDefaults = [] }) {
  const matched = resolveChannelDefaults({ target, channelName, channelDefaults });
  const rawEngine = String(engine || matched?.productionEngine || 'vidzeo').toLowerCase();
  const normalizedEngine = rawEngine === 'stickman' ? 'stickman' : 'vidzeo';
  const effectiveDuration = Math.max(1, Number(durationMinutes) || Number(matched?.avgVideoLength) || 8);
  const effectiveVoice = String(voice || matched?.voice || '').trim();
  const taskId = String(row.taskId || '').trim();
  const safeId = `drv_${(taskId || row.title || 'task').toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 24)}_${row.rowNumber || 0}`;
  // Drive filename carries the TITLE: "<Title> - <TaskID>.mp4" (Nov 30,
  // 2026 — QUEUE + RESILIENCE). The sheet title is the source of truth;
  // a missing title falls back to the legacy "<TaskID>_video.mp4" form.
  const namedFile = driveFileName(row.title, taskId);
  const targetFileName = namedFile === 'video.mp4' ? `${safeId}_video.mp4` : namedFile;
  return {
    jobId: safeId,
    runId: safeId,
    taskId,
    title: row.title,
    description: row.description || '',
    saveToDrive: true,
    uploadLater: true,
    deliveryDestination: 'google_drive',
    productionEngine: normalizedEngine,
    videoStyle: normalizedEngine === 'stickman' ? '2d_stickman' : 'documentary',
    targetDurationMinutes: effectiveDuration,
    voice: effectiveVoice,
    drive: {
      saveToDrive: true,
      destination: 'google_drive',
      rootFolderId,
      channelId: matched?.channelId || '',
      channelName: channelName || target.channelFolder.name,
      channelFolderId: target.channelFolder.id,
      channelFolderUrl: target.channelFolder.webViewLink || `https://drive.google.com/drive/folders/${target.channelFolder.id}`,
      videosFolderId: target.videosFolder.id,
      videosFolderUrl: target.videosFolder.webViewLink || `https://drive.google.com/drive/folders/${target.videosFolder.id}`,
      titlesSheetId: target.sheetFile.id,
      titlesSheetUrl: target.sheetFile.webViewLink || `https://docs.google.com/spreadsheets/d/${target.sheetFile.id}/edit`,
      targetFileName,
      taskId,
      strictFolderIsolation: true
    },
    channel: {
      id: matched?.channelId || '',
      name: channelName || target.channelFolder.name,
      productionEngine: normalizedEngine,
      avgVideoLength: effectiveDuration,
      videoOptions: { voice: effectiveVoice, style: normalizedEngine === 'stickman' ? '2d_stickman' : 'documentary' },
      scriptSettings: { duration: `${effectiveDuration}min`, targetMinutes: effectiveDuration }
    },
    requirements: {
      thumbnail: { status: 'deferred_to_upload' }
    }
  };
}

async function selectNextRootChannelCandidate(drive, rootFolderId, { retryUncompleted = false, queuedOnly = false, workerName = null } = {}) {
  const owner = String(workerName || config.loadConfig()?.agentName || os.hostname() || 'muse-worker').trim();
  const folders = await listRootChannels(drive, rootFolderId);
  const candidates = [];
  for (const folder of folders) {
    let state;
    try {
      state = await inspectChannelDriveState(drive, {
        rootFolderId,
        channelFolderId: folder.id,
        repairSheet: true
      });
    } catch { continue; }
    // TC010 resume: a channel whose only unfinished row is OUR OWN live
    // lease is still a candidate — the highest-priority one — or the
    // daemon would never even look at the channel to resume it.
    const ownLease = ownLeaseEntry(state.classifiedRows, owner);
    const pick = ownLease || driveClient.orderedSheetCandidates(state.classifiedRows, { queuedOnly, retryUncompleted })[0];
    if (!pick) continue;
    if (ownLease) {
      return { channelName: folder.name, channelFolderId: folder.id, state };
    }
    const priority = pick.classification.queuedPriority ? 3 : pick.classification.category === 'PENDING' ? 2 : 1;
    const activeInChannel = state.classifiedRows.filter(r => r.classification.category === 'IN_PROGRESS').length;
    candidates.push({ folder, state, priority, activeInChannel, rand: Math.random() });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    if (a.activeInChannel !== b.activeInChannel) return a.activeInChannel - b.activeInChannel;
    return a.rand - b.rand;
  });
  const best = candidates[0];
  return { channelName: best.folder.name, channelFolderId: best.folder.id, state: best.state };
}

/**
 * Produce ONE claimed Drive video end to end: narration -> render ->
 * validate -> resumable Drive upload -> sheet COMPLETED. This is the
 * unit both a fresh claim and an own-lease resume run, so a restart
 * mid-job continues from the saved script (script.txt), the render
 * checkpoints and the upload session instead of starting over. Never
 * throws for a job failure: it settles the sheet row (QUEUED on a
 * transient error, UNCOMPLETED on a real failure) and returns
 * { completed } or { failed }; the caller records it.
 */
async function executeDriveJob({ drive, target, row, job, workDir, workerName, attempts, signal, onProgress, executeOfflineRender = null, leaseMs = driveClient.DEFAULT_LEASE_MS }) {
  let lastSheetProgressAt = 0;
  let lastLocalProgressText = '';
  const writeLocalDriveProgressCheckpoint = (text) => {
    try {
      const { pct, detail } = parseDriveProgressText(text);
      const payload = JSON.stringify({
        stage: 'Drive',
        progress: pct,
        detail: String(text || detail).slice(0, 240),
        updatedAt: new Date().toISOString()
      }) + '\n';
      // CMS reconnect fix (Dec 3, 2026): write the latest state to
      // BOTH checkpoint names. Drive jobs used to write only
      // progress-checkpoint.json, but every shared reader — the
      // daemon heartbeat, the queue snapshot, jobRunner's
      // readProgressCheckpoint — reads progress.json, the file CMS
      // jobs write on every report(). So the heartbeat reported every
      // Drive job as 0% with no detail, and a resume announcement
      // could not say where the job was. progress-checkpoint.json
      // stays as the alias existing probes/tooling read.
      for (const name of ['progress-checkpoint.json', 'progress.json']) {
        const ckptFile = path.join(workDir, name);
        const tmp = `${ckptFile}.${process.pid}.${Date.now()}.tmp`;
        fs.writeFileSync(tmp, payload, 'utf8');
        fs.renameSync(tmp, ckptFile);
      }
    } catch { /* best-effort checkpoint */ }
  };
  const reportSheetProgress = async (progressText, force = false) => {
    const cleanText = String(progressText || '').trim();
    if (cleanText && (force || cleanText !== lastLocalProgressText)) {
      lastLocalProgressText = cleanText;
      writeLocalDriveProgressCheckpoint(cleanText);
      // Durable CMS trail (Dec 3, 2026): the heartbeat drains this
      // outbox in order — the checkpoint above holds only the latest
      // state, so without this a restart drops every earlier stage.
      const { pct } = parseDriveProgressText(cleanText);
      appendDriveProgressEvent(workDir, job.jobId, {
        stage: 'Drive', progress: pct, detail: cleanText.slice(0, 600),
        advancing: true, reportedAt: new Date().toISOString(), attempt: attempts || 1
      });
      onProgress?.(job, cleanText);
    }
    const nowMs = Date.now();
    if (!force && nowMs - lastSheetProgressAt < 25_000) return;
    lastSheetProgressAt = nowMs;
    await driveClient.updateSheetRowState(drive, {
      spreadsheetId: target.sheetFile.id,
      taskId: row.taskId,
      title: row.title,
      rowNumber: row.rowNumber,
      patch: {
        status: 'PROCESSING',
        category: 'IN_PROGRESS',
        museAction: 'SKIP_RUNNING',
        worker: workerName,
        progress: cleanText.slice(0, 140),
        error: ''
      }
    }).catch(() => {});
  };

  // Fix 2(b): the lease renewal timer owns the lease for the whole run
  // (renewing every leaseMs/3 from the claim fingerprint). Progress
  // reports no longer extend the lease — the patch above used to
  // re-stamp leaseExpiry as a side effect, which silently papered over
  // the missing renewal and stopped working the moment progress went
  // quiet. A failed renewal is logged LOUD by the timer, never silent.
  let leaseTimer = null;
  try {
    if (target.sheetFile?.id) {
      leaseTimer = driveClient.startLeaseRenewalTimer(drive, {
        spreadsheetId: target.sheetFile.id,
        taskId: row.taskId,
        title: row.title,
        worker: workerName,
        nonce: extractClaimNonce(row),
        claimTime: row.claimTime,
        leaseMs,
        rowNumber: row.rowNumber
      });
    }
  } catch (error) {
    log.warn(`[DriveQueue] Could not start the sheet lease renewal timer for ${row.taskId}: ${error.message}`);
  }

  try {
    // Low-memory sweep BEFORE the render starts: only stale junk
    // goes; the active job's files (workDir) are always protected.
    // Synchronous and never throws; a failure here never blocks the job.
    try { runMemoryJanitor({ activeJobIds: [job.jobId] }); } catch { /* never blocks the job */ }
    let videoPath = '';
    if (typeof executeOfflineRender === 'function') {
      await reportSheetProgress(`25% · Rendering in Drive queue (${workerName})`, true);
      const rendered = await executeOfflineRender(job, workDir, { signal, reportProgress: reportSheetProgress });
      videoPath = rendered.videoPath;
    } else {
      await reportSheetProgress('15% · Writing narration', true);
      const script = await scriptAdapter.generateScript(job, workDir, { signal });
      const scriptCheck = scriptAdapter.validateScript(script.scriptText, job);
      if (!scriptCheck.ok) throw new Error(scriptCheck.error);
      await reportSheetProgress('40% · Rendering video scenes', true);
      const resolvedStyle = resolveVideoStyle(job);
      const rendered = await videoAdapter.render(job, script.scriptText, workDir, {
        signal,
        attempt: attempts,
        onProgress: (evOrPct, detailArg) => {
          const rawPct = typeof evOrPct === 'number' ? evOrPct : (evOrPct?.percent ?? evOrPct?.progress);
          const rawDetail = typeof detailArg === 'string' ? detailArg : (evOrPct?.detail || '');
          const pct = Math.max(20, Math.min(89, Math.round(Number(rawPct)) || 55));
          const cleanDetail = String(rawDetail || 'Rendering video').replace(/^\[[^\]]+\]\s*/i, '').trim() || 'Rendering video';
          void reportSheetProgress(`${pct}% · ${cleanDetail}`, false);
        }
      });
      await reportSheetProgress('90% · Validating rendered master', true);
      const masterCheck = await ffmpeg.validateVideoMaster(rendered.videoPath, job.targetDurationMinutes);
      if (!masterCheck.ok) throw new Error('Rendered master failed checks: ' + masterCheck.failures.join('; '));
      const manifestCheck = validateMasterManifest(rendered.videoPath, { jobId: job.jobId, engine: resolvedStyle.engine });
      if (!manifestCheck.ok) throw new Error('Rendered master failed provenance checks: ' + manifestCheck.reason);
      videoPath = rendered.videoPath;
    }

    await reportSheetProgress(`95% · Uploading ${job.drive.targetFileName} to Drive Videos`, true);
    // sessionFile persists the resumable-upload session beside the
    // job, so a VM reboot or network drop mid-upload resumes from
    // the finished master at the server's byte offset — never a
    // re-render, never a re-upload from byte 0.
    let lastUploadPct = -1;
    const uploaded = await drive.uploadFileResumable({
      parentId: target.videosFolder.id,
      name: job.drive.targetFileName,
      filePath: videoPath,
      mimeType: 'video/mp4',
      appProperties: {
        vidzeoType: 'channel_video',
        vidzeoTaskId: String(row.taskId || ''),
        vidzeoChannelFolderId: target.channelFolder.id
      },
      sessionFile: path.join(workDir, 'drive-upload-session.json'),
      onProgress: ev => {
        const pct = Number(ev?.percent) || 0;
        if (pct >= lastUploadPct + 15 || pct === 100) {
          lastUploadPct = pct;
          const mappedPct = Math.max(95, Math.min(99, 95 + Math.round(pct * 0.04)));
          void reportSheetProgress(`${mappedPct}% · Uploading ${job.drive.targetFileName} (${pct}%)`, false);
        }
      }
    });

    await driveClient.updateSheetRowState(drive, {
      spreadsheetId: target.sheetFile.id,
      taskId: row.taskId,
      title: row.title,
      rowNumber: row.rowNumber,
      patch: {
        status: 'COMPLETED',
        category: 'COMPLETED',
        museAction: 'SKIP_READY_IN_DRIVE',
        worker: workerName,
        progress: '100% · Saved in Drive Videos',
        videoLink: uploaded.webViewLink,
        completedAt: new Date().toISOString(),
        leaseExpiry: '',
        error: ''
      }
    });

    // Settled: the job is done, so the durable claim marker goes.
    clearDriveClaimMarker(job.jobId);
    return {
      completed: {
        channelName: target.channelFolder.name,
        taskId: row.taskId,
        title: row.title,
        fileId: uploaded.id,
        fileName: uploaded.name || job.drive.targetFileName,
        videoUrl: uploaded.webViewLink
      }
    };
  } catch (err) {
    // A TRANSIENT or low-memory/render interruption (network down, Drive
    // 5xx/429, CMS 5xx, OOM / SIGKILL / MEMORY_PRESSURE_WAIT) must never fail
    // the job: the video goes back to QUEUED so the next pass retries it —
    // saved voiceover, media and verified render-chunks stay on disk and resume
    // from the exact interrupted chunk instead of restarting.
    const msg = String(err?.message || err || '');
    const memoryOrRenderInterrupted = err?.code === 'MEMORY_PRESSURE_WAIT'
      || /\b(MEMORY_PRESSURE_WAIT|ENOMEM|SIGKILL|SIGSEGV|out of memory|Cannot allocate memory|Allocation failed|JS heap|exit code 137|killed)\b|BLOCKED:.*available memory/i.test(msg)
      || (err?.retryable === true && /\b(Remotion|Chromium|Chrome|Target closed|Protocol error)\b/i.test(msg));
    const transient = driveClient.isTransientDriveError(err) || isTransientCmsError(err) || memoryOrRenderInterrupted;
    await driveClient.updateSheetRowState(drive, {
      spreadsheetId: target.sheetFile.id,
      taskId: row.taskId,
      title: row.title,
      rowNumber: row.rowNumber,
      patch: transient
        ? {
            status: 'QUEUED',
            category: 'PENDING',
            museAction: 'PICK_NEXT',
            worker: '',
            progress: memoryOrRenderInterrupted
              ? 'Queued — low-memory/render interruption, resuming from checkpoint'
              : 'Queued — transient error, will retry',
            claimTime: '',
            leaseExpiry: '',
            error: String(err?.message || err).slice(0, 300)
          }
        : {
            status: 'UNCOMPLETED',
            category: 'UNCOMPLETED',
            museAction: 'RETRY_UNCOMPLETED',
            worker: workerName,
            progress: 'Failed — queued for retry',
            leaseExpiry: '',
            error: String(err?.message || err).slice(0, 300)
          }
    }).catch(() => {});
    // Settled for now (QUEUED for retry / UNCOMPLETED): the marker goes
    // so the next claim writes a fresh one. A restart before the next
    // claim resumes from the sheet row instead.
    clearDriveClaimMarker(job.jobId);
    return { failed: { channelName: target.channelFolder.name, taskId: row.taskId, title: row.title, error: String(err?.message || err), transient } };
  } finally {
    if (leaseTimer) clearInterval(leaseTimer);
    try { await cleanupAllStagesForJob(job.jobId); } catch {}
  }
}

async function runOfflineDriveQueue({
  drive,
  rootFolderId = '',
  channelName = '',
  channelFolderId = '',
  count = 1,
  engine = '',
  durationMinutes = 0,
  voice = '',
  channelDefaults = [],
  retryUncompleted = false,
  queuedOnly = false,
  dryPick = false,
  claimJitterMs = null,
  workerName = config.loadConfig()?.agentName || os.hostname() || 'muse-worker',
  signal,
  onProgress,
  executeOfflineRender = null
} = {}) {
  const maxCount = Math.max(1, Math.min(50, parseInt(count, 10) || 1));
  const completed = [];
  const failed = [];
  const skipped = [];
  const selectedQueue = [];
  let resolvedChannelName = channelName;
  let resolvedChannelFolderId = channelFolderId;

  for (let pass = 0; pass < maxCount; pass += 1) {
    if (signal?.aborted) break;
    if (!channelName && !channelFolderId && rootFolderId) {
      const nextChan = await selectNextRootChannelCandidate(drive, rootFolderId, { retryUncompleted, queuedOnly, workerName });
      if (!nextChan) break;
      resolvedChannelName = nextChan.channelName;
      resolvedChannelFolderId = nextChan.channelFolderId;
    }
    const state = await withQueueRetry(() => inspectChannelDriveState(drive, {
      rootFolderId,
      channelName: resolvedChannelName,
      channelFolderId: resolvedChannelFolderId,
      repairSheet: true
    }));
    const { target, classifiedRows, mp4ByTaskId } = state;

    if (pass === 0) {
      for (const entry of classifiedRows) {
        if (!entry.classification.pickable) {
          skipped.push({ taskId: entry.row.taskId, title: entry.row.title, category: entry.classification.category });
        }
      }
    }

    // A dry pick is a READ-ONLY probe: it lists what would be
    // picked and never resumes, claims, marks, or renders — the
    // own-lease resume below must not fire for it (Nov 30, 2026:
    // a --dry-pick probe otherwise started producing TC018).
    const ownLease = ownLeaseEntry(classifiedRows, workerName);
    const orderedCandidates = driveClient.orderedSheetCandidates(classifiedRows, { queuedOnly, retryUncompleted });
    const nextEntry = orderedCandidates[0] || null;
    if (!nextEntry && !ownLease) break;

    if (dryPick) {
      for (const e of orderedCandidates.slice(0, maxCount)) {
        selectedQueue.push({
          channelName: target.channelFolder.name,
          taskId: e.row.taskId,
          title: e.row.title,
          category: e.classification.category,
          queuedPriority: Boolean(e.classification.queuedPriority),
          museAction: e.classification.museAction,
          targetFileName: driveFileName(e.row.title, e.row.taskId),
          videosFolderId: target.videosFolder.id
        });
      }
      break;
    }

    // TC010 resume (Nov 30, 2026): a row WE claimed with a lease that
    // is still valid is our own unfinished job from a previous (dead)
    // process — the sheet row is the only copy that survives when no
    // marker was written (pre-fix claims). Resume it in place: same
    // jobId / workDir, no new claim, claimTime and attempts unchanged.
    // A live process holding a marker (same job or a different one)
    // means one video is already producing — this pass does nothing.
    if (ownLease) {
      const resumeJob = buildOfflineDriveJob({
        target,
        row: ownLease.row,
        channelName: target.channelFolder.name,
        engine,
        durationMinutes,
        voice,
        rootFolderId,
        channelDefaults
      });
      const active = config.readActiveJob();
      if (active && isPidAlive(active.executorPid)) break;
      const resumeWorkDir = config.workDir(resumeJob.jobId);
      fs.mkdirSync(resumeWorkDir, { recursive: true });
      log.info(`[DriveQueue] Resuming own lease ${ownLease.row.taskId || resumeJob.jobId}: ${resumeJob.title} (claimed ${ownLease.row.claimTime || 'unknown'}, lease to ${ownLease.row.leaseExpiry || 'unknown'})`);
      writeDriveClaimMarker(resumeJob, {
        spreadsheetId: target.sheetFile.id,
        channelFolderId: target.channelFolder.id,
        videosFolderId: target.videosFolder.id,
        row: ownLease.row,
        workerName,
        nonce: extractClaimNonce(ownLease.row),
        attempts: parseInt(ownLease.row.attempts, 10) || 1
      });
      const resumeOutcome = await executeDriveJob({
        drive,
        target,
        row: ownLease.row,
        job: resumeJob,
        workDir: resumeWorkDir,
        workerName,
        attempts: parseInt(ownLease.row.attempts, 10) || 1,
        signal,
        onProgress,
        executeOfflineRender
      });
      if (resumeOutcome.completed) completed.push(resumeOutcome.completed);
      else failed.push(resumeOutcome.failed);
      continue;
    }


    // QUEUED → PROCESSING → COMPLETED (Nov 30, 2026 — QUEUE +
    // RESILIENCE): the sheet is the source of truth for the queue, so
    // this pass marks the videos it is about to produce as QUEUED
    // (rows the CMS already marked QUEUED are left untouched). Best
    // effort — a failed mark never blocks the claim.
    for (const entry of queuedOnly ? [] : orderedCandidates.slice(0, Math.max(1, maxCount - pass))) {
      if (String(entry.row.status || '').trim().toUpperCase() === 'QUEUED') continue;
      await driveClient.updateSheetRowState(drive, {
        spreadsheetId: target.sheetFile.id,
        taskId: entry.row.taskId,
        title: entry.row.title,
        rowNumber: entry.row.rowNumber,
        patch: { status: 'QUEUED', category: 'PENDING', museAction: 'PICK_NEXT' }
      }).catch(() => {});
    }


    let claimRes;
    try {
      claimRes = await withQueueRetry(() => driveClient.claimNextSheetRow(drive, {
        spreadsheetId: target.sheetFile.id,
        workerName,
        mp4ByTaskId,
        retryUncompleted,
        queuedOnly,
        jitterMs: claimJitterMs != null ? claimJitterMs : (executeOfflineRender ? 0 : null)
      }));
    } catch (error) {
      log.warn(`[DriveQueue] Sheet claim failed after retries (${error.message}); stopping this pass — the queue is retried on the next pass`);
      break;
    }
    if (!claimRes.claimed || !claimRes.row) {
      if (claimRes.raceYielded) continue;
      break;
    }
    const row = claimRes.row;
    const attempts = claimRes.attempts || ((parseInt(row.attempts, 10) || 0) + 1);

    const job = buildOfflineDriveJob({
      target,
      row,
      channelName: target.channelFolder.name,
      engine,
      durationMinutes,
      voice,
      rootFolderId,
      channelDefaults
    });
    const workDir = config.workDir(job.jobId);
    fs.mkdirSync(workDir, { recursive: true });
    log.info(`[DriveQueue] Producing ${job.taskId || job.jobId}: ${job.title} -> ${target.channelFolder.name}/Videos/${job.drive.targetFileName}`);

    // Durable claim marker BEFORE any script/media work (TC010, Nov 30,
    // 2026): the sheet row alone does not survive a daemon restart as a
    // resume — the new process must find this job in work/active-job.json.
    writeDriveClaimMarker(job, {
      spreadsheetId: target.sheetFile.id,
      channelFolderId: target.channelFolder.id,
      videosFolderId: target.videosFolder.id,
      row,
      workerName,
      nonce: claimRes.nonce || '',
      attempts
    });

    const outcome = await executeDriveJob({
      drive,
      target,
      row,
      job,
      workDir,
      workerName,
      attempts,
      signal,
      onProgress,
      executeOfflineRender
    });
    if (outcome.completed) completed.push(outcome.completed);
    else failed.push(outcome.failed);
  }

  return {
    ok: failed.length === 0,
    channelName: resolvedChannelName || '',
    completedCount: completed.length,
    failedCount: failed.length,
    skippedCount: skipped.length,
    ...(dryPick ? { picks: selectedQueue } : {}),
    completed,
    failed
  };
}

module.exports = {
  inspectChannelDriveState,
  listRootChannels,
  selectNextRootChannelCandidate,
  buildOfflineDriveJob,
  runOfflineDriveQueue,
  executeDriveJob,
  ownLeaseEntry,
  extractClaimNonce,
  writeDriveClaimMarker,
  clearDriveClaimMarker,
  driveClaimDigest,
  readDriveProgressOutbox,
  appendDriveProgressEvent
};
