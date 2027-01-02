'use strict';

/**
 * Direct Supabase job executor for Muse workers (`M2l`).
 *
 * Reuses M2l's exact production adapters (script, video/documentary/explainer/
 * stickman/saas, ffmpeg master validation, manifest provenance guard, resumable
 * Drive upload, receipt verification, intermediate pruning) while using
 * Supabase fenced leases instead of Google Sheets rows (ZERO Sheets reads!).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const log = require('./log');
const driveClient = require('./driveClient');
const driveQueue = require('./driveQueue');
const driveReceipt = require('./driveReceipt');
const { driveFileName } = require('./driveNaming');
const { isTransientCmsError } = require('./cmsRetry');
const { isInferenceClassError } = require('./failureClass');
const scriptAdapter = require('../adapters/script');
const videoAdapter = require('../adapters/video');
const ffmpeg = require('./ffmpeg');
const { validateMasterManifest } = require('./masterManifestGuard');
const { resolveVideoStyle } = require('./videoStyle');
const { pruneDeliveredJob } = require('./pruneDelivered');
const autocontinue = require('./autocontinue');

const STOCK_KEYS_TTL_MS = 6 * 60 * 60 * 1000;
const STOCK_KEYS_RETRY_MS = 5 * 60 * 1000;
let stockKeysState = { fetchedAt: 0, retryAfter: 0, pexels: '', pixabay: '' };

function resetStockKeysCache() {
  stockKeysState = { fetchedAt: 0, retryAfter: 0, pexels: '', pixabay: '' };
}

/**
 * Fetch Pexels/Pixabay stock API keys from Supabase Edge Function secrets
 * into memory ONLY (never written to disk, job payloads, or logs).
 * Explicit local env vars always take priority and are never overwritten.
 */
async function ensureStockKeys(sbClient, env = process.env, { now = Date.now(), ttlMs = STOCK_KEYS_TTL_MS, retryMs = STOCK_KEYS_RETRY_MS } = {}) {
  const hasLocalPexels = Boolean(String(env.PEXELS_API_KEY || '').trim());
  const hasLocalPixabay = Boolean(String(env.PIXABAY_API_KEY || '').trim());
  if (hasLocalPexels && hasLocalPixabay) return { pexels: 'local', pixabay: 'local' };

  const applyCached = () => {
    if (!String(env.PEXELS_API_KEY || '').trim() && stockKeysState.pexels) env.PEXELS_API_KEY = stockKeysState.pexels;
    if (!String(env.PIXABAY_API_KEY || '').trim() && stockKeysState.pixabay) env.PIXABAY_API_KEY = stockKeysState.pixabay;
  };
  if (stockKeysState.fetchedAt > 0 && (now - stockKeysState.fetchedAt) < ttlMs) {
    applyCached();
    return { pexels: env.PEXELS_API_KEY ? 'cached' : 'missing', pixabay: env.PIXABAY_API_KEY ? 'cached' : 'missing' };
  }
  if (stockKeysState.retryAfter > 0 && now < stockKeysState.retryAfter) {
    return { pexels: env.PEXELS_API_KEY ? 'local' : 'missing', pixabay: env.PIXABAY_API_KEY ? 'local' : 'missing', deferred: true };
  }
  if (!sbClient || typeof sbClient.fetchStockKeys !== 'function') {
    return { pexels: env.PEXELS_API_KEY ? 'local' : 'missing', pixabay: env.PIXABAY_API_KEY ? 'local' : 'missing' };
  }
  try {
    const res = await sbClient.fetchStockKeys();
    const pexels = typeof res?.pexelsApiKey === 'string' ? res.pexelsApiKey.trim() : '';
    const pixabay = typeof res?.pixabayApiKey === 'string' ? res.pixabayApiKey.trim() : '';
    // Jan 2 audit: an empty/partial response must NOT be cached
    // for the full 6h TTL — secrets added or fixed server-side
    // would stay invisible for 6h while the stock rung silently
    // missed. Cache only a complete pair; otherwise keep any
    // previously fetched keys and retry after the short cooldown.
    const complete = Boolean((pexels || hasLocalPexels) && (pixabay || hasLocalPixabay));
    if (complete) {
      stockKeysState = { fetchedAt: now, retryAfter: 0, pexels, pixabay };
    } else {
      stockKeysState = {
        ...stockKeysState,
        pexels: pexels || stockKeysState.pexels,
        pixabay: pixabay || stockKeysState.pixabay,
        retryAfter: now + retryMs,
      };
    }
    applyCached();
    const loaded = [pexels && !hasLocalPexels ? 'Pexels' : '', pixabay && !hasLocalPixabay ? 'Pixabay' : ''].filter(Boolean);
    if (loaded.length) {
      log.info(`[StockKeys] Loaded ${loaded.join(' & ')} key(s) from Supabase into memory (no disk write)`);
    }
    if (!complete) {
      const missing = [!pexels && !hasLocalPexels ? 'Pexels' : '', !pixabay && !hasLocalPixabay ? 'Pixabay' : ''].filter(Boolean);
      log.warn(`[StockKeys] Supabase returned no ${missing.join(' & ')} key(s) — stock lane degraded for that provider; retrying in ${Math.round(retryMs / 60000)} min (empty response NOT cached for the TTL)`);
    }
    return {
      pexels: hasLocalPexels ? 'local' : (pexels ? 'remote' : 'missing'),
      pixabay: hasLocalPixabay ? 'local' : (pixabay ? 'remote' : 'missing')
    };
  } catch (err) {
    stockKeysState = { ...stockKeysState, retryAfter: now + retryMs };
    log.warn(`[StockKeys] Could not fetch stock keys (${String(err?.message || err).slice(0, 140)}); continuing without remote stock keys`);
    return {
      pexels: hasLocalPexels ? 'local' : 'missing',
      pixabay: hasLocalPixabay ? 'local' : 'missing',
      error: true
    };
  }
}

function leaseLostError(reason = 'stolen') {
  const err = new Error(`Supabase job lease lost (${reason}) — stopping safely without overwriting another worker.`);
  err.code = 'SUPABASE_LEASE_LOST';
  err.leaseReason = reason;
  return err;
}

function buildJobFromRemote(remoteJob, creds = null) {
  const p = remoteJob && typeof remoteJob.payload === 'object' && remoteJob.payload ? remoteJob.payload : {};
  const taskId = String(remoteJob.taskId || p.taskId || '').trim().toUpperCase();
  const title = String(remoteJob.title || p.title || '').trim();
  const videoMode = String(remoteJob.videoMode || p.videoMode || 'long').toLowerCase() === 'shorts' ? 'shorts' : 'long';
  const channelName = String(remoteJob.channelName || p.channelName || '').trim();
  const driveMeta = p.drive && typeof p.drive === 'object' ? p.drive : {};
  const rootFolderId = driveClient.extractDriveId(driveMeta.rootFolderId || creds?.rootFolderId || '');
  const channelFolderId = driveClient.extractDriveId(driveMeta.channelFolderId || '');
  const videosFolderId = driveClient.extractDriveId(driveMeta.videosFolderId || '');

  const base = driveQueue.buildOfflineDriveJob({
    target: {
      channelFolder: { id: channelFolderId, name: channelName },
      videosFolder: { id: videosFolderId },
      sheetFile: { id: driveMeta.sheetId || '' },
      videoMode
    },
    row: {
      taskId,
      title,
      description: p.description || '',
      productionEngine: remoteJob.productionEngine || p.productionEngine || '',
      explainerStyleId: p.explainerStyleId || '',
      durationMinutes: Number(p.targetDurationMinutes) || 0,
      voice: p.voice || ''
    },
    channelName,
    engine: remoteJob.productionEngine || p.productionEngine || '',
    explainerStyleId: p.explainerStyleId || '',
    videoMode,
    durationMinutes: Number(p.targetDurationMinutes) || 0,
    voice: p.voice || '',
    rootFolderId,
    channelDefaults: Array.isArray(creds?.channelDefaults) ? creds.channelDefaults : []
  });

  const namedFile = driveFileName(title, taskId);
  const targetFileName = namedFile === 'video.mp4' ? `${remoteJob.id}_video.mp4` : namedFile;

  return {
    ...base,
    jobId: remoteJob.id,
    runId: remoteJob.runId || remoteJob.id,
    taskId,
    channelId: remoteJob.channelId || p.channelId || '',
    channel: { ...(base.channel || {}), id: remoteJob.channelId || p.channelId || '', name: channelName },
    drive: {
      ...(base.drive || {}),
      rootFolderId,
      channelFolderId,
      channelName,
      videosFolderId,
      videoMode,
      targetFileName
    }
  };
}

function writeProgressFiles(workDir, stage, progress, detail) {
  try {
    const payload = JSON.stringify({
      stage,
      progress: Math.max(0, Math.min(100, Math.round(Number(progress) || 0))),
      detail: String(detail || '').slice(0, 240),
      updatedAt: new Date().toISOString()
    }) + '\n';
    for (const name of ['progress-checkpoint.json', 'progress.json']) {
      const target = path.join(workDir, name);
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, target);
    }
  } catch { /* best-effort checkpoint */ }
}

function isTransientJobError(err) {
  if (!err) return false;
  if (err.code === 'PRESENTER_QUOTA') return false;
  if (driveClient.isDriveQuotaError(err)) return false;
  const msg = String(err.message || err || '');
  // Inference/script/syntax failures are NEVER terminal (Dec 28):
  // invalid JSON, empty/unusable script, QA syntax, timeouts and
  // expired requests all requeue transiently from checkpoint.
  if (isInferenceClassError(err)) return true;
  if (err.code === 'MEMORY_PRESSURE_WAIT'
    || err.code === 'JOB_PROGRESS_STALLED'
    || /Hatch WebGL domain policy/i.test(msg)
    || /\b(MEMORY_PRESSURE_WAIT|JOB_PROGRESS_STALLED|ENOMEM|SIGKILL|SIGSEGV|out of memory|Cannot allocate memory|Allocation failed|JS heap|exit code 137|killed|terminated|fetch failed|ECONNRESET|ETIMEDOUT)\b|BLOCKED:.*available memory/i.test(msg)
    || /Muse inference failed|Muse \S+ request [a-f0-9]+ failed/i.test(msg)
    || (err.retryable === true && /\b(Remotion|Chromium|Chrome|Target closed|Protocol error)\b/i.test(msg))) {
    return true;
  }
  return Boolean(driveClient.isTransientDriveError(err) || isTransientCmsError(err));
}

function isTransientCompleteError(err) {
  if (!err) return false;
  if (err.status === 401 || err.status === 403 || err.status === 400 || err.status === 409) return false;
  if (err.reason === 'not_owner' || err.reason === 'missing_drive_file_id' || err.reason === 'not_found') return false;
  if (typeof err.status === 'number' && err.status >= 500) return true;
  if (err.status === 408 || err.status === 429) return true;
  const msg = String(err.message || err || '');
  return /terminated|fetch failed|ECONNRESET|ETIMEDOUT|EPIPE|aborted|timeout|network|socket/i.test(msg)
    || Boolean(isTransientCmsError(err));
}

async function completeWithRetry(sbClient, args, { delaysMs = [2000, 4000, 8000, 16000, 30000], sleepFn = null } = {}) {
  const wait = sleepFn || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }));
  let lastErr = null;
  const maxAttempts = delaysMs.length + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await sbClient.complete(args);
    } catch (err) {
      lastErr = err;
      if (!isTransientCompleteError(err) || attempt >= maxAttempts - 1) throw err;
      const delay = delaysMs[attempt];
      log.warn(`[SupabaseQueue] Complete for ${args.jobId} hit transient error (${err.message}); retrying in ${Math.round(delay / 1000)}s (attempt ${attempt + 2}/${maxAttempts})`);
      await wait(delay);
    }
  }
  throw lastErr;
}

function progressStalledError(jobId, stage, progress, detail, stallMs) {
  const mins = Math.round(stallMs / 60000);
  const err = new Error(`Job ${jobId} stalled with no advancing progress for ${mins}m at ${stage} ${progress}% (${String(detail || '').slice(0, 120)}) — requeueing from checkpoint`);
  err.code = 'JOB_PROGRESS_STALLED';
  err.retryable = true;
  return err;
}

async function executeSupabaseJob({
  sbClient,
  drive,
  creds = null,
  remoteJob,
  workerName = 'Muse Worker',
  signal = null,
  onProgress = null,
  leaseSeconds = 1800,
  heartbeatIntervalMs = null,
  heartbeatRetryMs = 15_000,
  stallTimeoutMs = null,
  completeRetryDelaysMs = null,
  workDirOverride = null,
  executePipeline = null
} = {}) {
  if (!sbClient) throw new Error('sbClient is required');
  if (!remoteJob?.id || !remoteJob?.leaseToken) throw new Error('remoteJob with id and leaseToken is required');

  const jobId = remoteJob.id;
  const leaseToken = remoteJob.leaseToken;
  const job = buildJobFromRemote(remoteJob, creds);
  const workDir = workDirOverride || config.workDir(jobId);
  fs.mkdirSync(workDir, { recursive: true });

  const digest = crypto.createHash('sha256').update(JSON.stringify(job)).digest('hex');
  try {
    fs.writeFileSync(path.join(workDir, 'drive-job.json'), JSON.stringify({
      jobId,
      taskId: job.taskId,
      title: job.title,
      channelName: job.drive.channelName,
      channelFolderId: job.drive.channelFolderId,
      videosFolderId: job.drive.videosFolderId || '',
      videoMode: job.videoMode || job.drive.videoMode || 'long',
      targetFileName: job.drive.targetFileName || '',
      source: 'supabase',
      claimedAt: new Date().toISOString()
    }, null, 2) + '\n', 'utf8');
  } catch { /* best-effort */ }

  config.writeActiveJob({
    jobId,
    payload: job,
    attempt: Number(remoteJob.attempts) || 1,
    digest,
    startedAt: new Date().toISOString(),
    executorPid: process.pid,
    supabaseClaim: { jobId, leaseToken, worker: workerName }
  });

  const leaseAbort = new AbortController();
  const jobSignal = signal ? AbortSignal.any([signal, leaseAbort.signal]) : leaseAbort.signal;
  let leaseLostReason = '';
  let lastStage = 'claimed';
  let lastProgress = 0;
  let lastDetail = `Claimed by ${workerName}`;
  let lastProgressSig = `${lastStage}|${lastProgress}|${lastDetail}`;
  let lastAdvancingAt = Date.now();
  let lastRemoteHbAt = 0;
  let lastHbWarnAt = 0;
  let hbFailCount = 0;
  let quickRetryTimer = null;
  let settled = false;
  const effectiveStallMs = stallTimeoutMs !== null
    ? Math.max(0, Number(stallTimeoutMs) || 0)
    : (() => {
        const raw = process.env.MUSE_JOB_STALL_MS;
        if (raw === '0') return 0;
        const parsed = Number(raw);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 45 * 60 * 1000;
      })();

  const reportProgress = async (stage, progress, detail, force = false) => {
    lastStage = stage || lastStage;
    lastProgress = Number.isFinite(Number(progress)) ? Math.max(0, Math.min(100, Math.round(Number(progress)))) : lastProgress;
    lastDetail = String(detail || lastDetail).slice(0, 600);
    const sig = `${lastStage}|${lastProgress}|${lastDetail}`;
    if (sig !== lastProgressSig) {
      lastProgressSig = sig;
      lastAdvancingAt = Date.now();
    }
    writeProgressFiles(workDir, lastStage, lastProgress, lastDetail);
    onProgress?.(job, `${lastProgress}% · ${lastDetail}`);
    const now = Date.now();
    if (!force && (now - lastRemoteHbAt) < 30_000) return;
    if (leaseLostReason || settled) return;
    lastRemoteHbAt = now;
    try {
      await sbClient.heartbeat({
        jobId, leaseToken, stage: lastStage, progress: lastProgress, detail: lastDetail, leaseSeconds
      });
      hbFailCount = 0;
    } catch (err) {
      if (err?.status === 409 || err?.reason === 'not_owner') {
        leaseLostReason = 'not_owner';
        leaseAbort.abort(leaseLostError('not_owner'));
      } else {
        hbFailCount += 1;
        if (Date.now() - lastHbWarnAt >= 60_000) {
          lastHbWarnAt = Date.now();
          log.warn(`[SupabaseQueue] Heartbeat failed for ${jobId} (#${hbFailCount}: ${err?.message || err}); retrying quickly`);
        }
      }
    }
  };

  const sendRenewalHeartbeat = async () => {
    if (settled || leaseLostReason) return;
    // Honest stall watchdog (Dec 31): repeated identical heartbeats do
    // NOT count as advancement — kill 70h zombies (e.g. SW002) cleanly.
    if (effectiveStallMs > 0 && (Date.now() - lastAdvancingAt) >= effectiveStallMs) {
      leaseAbort.abort(progressStalledError(jobId, lastStage, lastProgress, lastDetail, effectiveStallMs));
      return;
    }
    lastRemoteHbAt = Date.now();
    try {
      await sbClient.heartbeat({
        jobId, leaseToken, stage: lastStage, progress: lastProgress, detail: lastDetail, leaseSeconds
      });
      hbFailCount = 0;
      if (quickRetryTimer) { clearTimeout(quickRetryTimer); quickRetryTimer = null; }
    } catch (err) {
      if (err?.status === 409 || err?.reason === 'not_owner') {
        leaseLostReason = 'not_owner';
        log.warn(`[SupabaseQueue] Lease lost for ${jobId} — aborting safely`);
        leaseAbort.abort(leaseLostError('not_owner'));
        return;
      }
      hbFailCount += 1;
      if (Date.now() - lastHbWarnAt >= 60_000) {
        lastHbWarnAt = Date.now();
        log.warn(`[SupabaseQueue] Lease renewal failed for ${jobId} (#${hbFailCount}: ${err?.message || err}); retrying in ${Math.round(heartbeatRetryMs / 1000)}s`);
      }
      if (!quickRetryTimer && !settled && !leaseLostReason) {
        quickRetryTimer = setTimeout(() => {
          quickRetryTimer = null;
          void sendRenewalHeartbeat();
        }, Math.max(1000, Number(heartbeatRetryMs) || 15_000));
        quickRetryTimer.unref?.();
      }
    }
  };

  const renewMs = heartbeatIntervalMs !== null
    ? Math.max(1000, Number(heartbeatIntervalMs) || 60_000)
    : Math.max(30_000, Math.min(60_000, Math.floor((leaseSeconds * 1000) / 4)));
  const renewTimer = setInterval(() => { void sendRenewalHeartbeat(); }, renewMs);
  renewTimer.unref?.();

  try {
    let uploaded;
    let manifestObj = null;

    if (typeof executePipeline === 'function') {
      const out = await executePipeline({ job, workDir, signal: jobSignal, reportProgress });
      uploaded = out.uploaded;
      manifestObj = out.manifest || null;
    } else {
      // 1. Check for reusable verified master already rendered in workDir.
      const localVideoPath = path.join(workDir, 'video.mp4');
      let videoPath = '';
      if (fs.existsSync(localVideoPath) && fs.statSync(localVideoPath).size > 0) {
        try {
          const check = await ffmpeg.validateVideoMaster(localVideoPath, job.targetDurationMinutes);
          const resolvedStyle = resolveVideoStyle(job);
          const man = validateMasterManifest(localVideoPath, { jobId, engine: resolvedStyle.engine });
          if (check.ok && man.ok) {
            videoPath = localVideoPath;
            manifestObj = man.manifest || null;
            await reportProgress('video', 92, 'Reusing verified local master', true);
          }
        } catch { videoPath = ''; }
      }

      if (!videoPath) {
        // 2. Generate/reuse script (exact M2l scriptAdapter contract).
        await reportProgress('script', 15, `Writing narration for "${job.title}"`, true);
        const script = await scriptAdapter.generateScript(job, workDir, { signal: jobSignal });
        const scriptCheck = scriptAdapter.validateScript(script?.scriptText, job);
        if (!scriptCheck.ok) throw new Error(scriptCheck.error || 'Script validation failed');

        // 3. Ensure stock API keys are loaded in memory, then render & validate video master.
        const stockKeys = await ensureStockKeys(sbClient);
        log.info(`[StockKeys] Provider status for this job: Pexels=${stockKeys.pexels} Pixabay=${stockKeys.pixabay}${stockKeys.deferred ? ' (retry deferred)' : ''}${stockKeys.error ? ' (fetch error)' : ''}`);
        await reportProgress('video', 20, 'Preparing narration audio and scenes', true);
        let highWater = 20;
        const resolvedStyle = resolveVideoStyle(job);
        const rendered = await videoAdapter.render(job, script.scriptText, workDir, {
          signal: jobSignal,
          attempt: Number(remoteJob.attempts) || 1,
          onProgress: (evOrPct, detailArg) => {
            const rawPct = typeof evOrPct === 'number' ? evOrPct : (evOrPct?.percent ?? evOrPct?.progress);
            const rawDetail = typeof detailArg === 'string' ? detailArg : (evOrPct?.detail || '');
            if (Number.isFinite(Number(rawPct))) {
              highWater = Math.max(highWater, Math.min(89, Math.round(Number(rawPct))));
            }
            const clean = String(rawDetail || 'Rendering video').replace(/^\[[^\]]+\]\s*/i, '').trim() || 'Rendering video';
            void reportProgress('video', highWater, clean, false);
          }
        });
        await reportProgress('video', 90, 'Validating rendered master', true);
        const masterCheck = await ffmpeg.validateVideoMaster(rendered.videoPath, job.targetDurationMinutes);
        if (!masterCheck.ok) throw new Error('Rendered master failed checks: ' + masterCheck.failures.join('; '));
        const manifestCheck = validateMasterManifest(rendered.videoPath, { jobId, engine: resolvedStyle.engine });
        if (!manifestCheck.ok) throw new Error('Rendered master failed provenance checks: ' + manifestCheck.reason);
        videoPath = rendered.videoPath;
        manifestObj = manifestCheck.manifest || null;
      }

      if (leaseLostReason) throw leaseLostError(leaseLostReason);

      // Pre-upload fence check: never upload if lease was lost.
      const preCheck = await sbClient.heartbeat({
        jobId, leaseToken, stage: 'upload', progress: 94, detail: `Uploading ${job.drive.targetFileName}`, leaseSeconds
      });
      if (preCheck?.reason === 'not_owner') {
        leaseLostReason = 'not_owner';
        throw leaseLostError('not_owner');
      }

      // 4. Resolve Drive folder (never touches Google Sheets!).
      const target = await driveClient.resolveChannelTarget(drive, {
        channelFolderId: job.drive.channelFolderId,
        videosFolderId: job.drive.videosFolderId,
        titlesSheetId: '',
        videoMode: job.videoMode,
        createMissingFolder: true
      });
      const targetVideosFolderId = target.videosFolder.id;
      const targetChannelFolderId = target.channelFolder.id;
      job.drive.videosFolderId = targetVideosFolderId;
      job.drive.channelFolderId = targetChannelFolderId;

      await reportProgress('upload', 95, `Uploading ${job.drive.targetFileName} to Google Drive`, true);

      // Receipt-before-upload guard: avoid double uploading if a prior attempt already landed bytes.
      const videoBytes = fs.statSync(videoPath).size;
      uploaded = null;
      if (videoBytes > 0 && typeof drive?.findByQuery === 'function') {
        uploaded = await driveClient.withDriveRetry(
          () => driveReceipt.verifyDriveDelivery(drive, {
            parentId: targetVideosFolderId,
            name: job.drive.targetFileName,
            expectedBytes: videoBytes
          }),
          { maxAttempts: 3, signal: jobSignal }
        ).catch(() => null);
      }
      if (!uploaded) {
        let lastPct = -1;
        uploaded = await drive.uploadFileResumable({
          parentId: targetVideosFolderId,
          name: job.drive.targetFileName,
          filePath: videoPath,
          mimeType: 'video/mp4',
          appProperties: {
            vidzeoType: job.videoMode === 'shorts' ? 'channel_short_video' : 'channel_video',
            vidzeoTaskId: job.taskId,
            vidzeoChannelFolderId: targetChannelFolderId,
            vidzeoVideoMode: job.videoMode
          },
          sessionFile: path.join(workDir, 'drive-upload-session.json'),
          signal: jobSignal,
          onProgress: ev => {
            const pct = Number(ev?.percent) || 0;
            if (pct >= lastPct + 15 || pct === 100) {
              lastPct = pct;
              void reportProgress('upload', Math.max(95, Math.min(99, 95 + Math.round(pct * 0.04))), `Uploading ${job.drive.targetFileName} (${pct}%)`, false);
            }
          }
        });
      }
    }

    if (leaseLostReason) throw leaseLostError(leaseLostReason);

    const resultPayload = {
      fileId: uploaded.id,
      fileName: uploaded.name || job.drive.targetFileName,
      videoUrl: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
      bytes: Number(uploaded.size) || 0,
      channelFolderId: job.drive.channelFolderId,
      videosFolderId: job.drive.videosFolderId,
      taskId: job.taskId,
      ...(manifestObj ? { manifest: manifestObj } : {})
    };

    // Persist verified Drive receipt FIRST (Dec 31 BF009/CR079 fix):
    // even if sbClient.complete hits a transient error or late 409,
    // the uploaded file is recorded permanently on disk and never lost.
    try {
      fs.writeFileSync(path.join(workDir, 'drive-delivered.json'), JSON.stringify({
        jobId,
        attempt: Number(remoteJob.attempts) || 1,
        source: 'supabase',
        payload: { driveDelivery: { ok: true, ...resultPayload } },
        savedAt: new Date().toISOString()
      }, null, 2) + '\n', 'utf8');
    } catch { /* best-effort receipt */ }

    const doneRes = await completeWithRetry(
      sbClient,
      { jobId, leaseToken, result: resultPayload },
      completeRetryDelaysMs ? { delaysMs: completeRetryDelaysMs } : {}
    );
    if (doneRes?.reason === 'not_owner') {
      leaseLostReason = 'not_owner';
      log.warn(`[SupabaseQueue] Complete rejected (not_owner) for ${jobId} AFTER Drive upload ${resultPayload.fileId} — local drive-delivered.json preserved`);
      throw leaseLostError('not_owner');
    }
    settled = true;
    writeProgressFiles(workDir, 'completed', 100, `100% · Saved in Drive (${resultPayload.fileName})`);
    try {
      const pruned = pruneDeliveredJob(workDir);
      if (pruned.pruned) log.info(`[Prune] ${jobId} delivered: freed ${Math.round(pruned.bytesFreed / 1048576)}MB`);
    } catch { /* never blocks completion */ }
    const active = config.readActiveJob();
    if (active && active.jobId === jobId) config.clearActiveJob();
    return { ok: true, completed: resultPayload, rescued: Boolean(doneRes?.rescued) };
  } catch (err) {
    if (signal?.aborted && !leaseLostReason && err?.code !== 'SUPABASE_LEASE_LOST') {
      log.info(`[SupabaseQueue] ${jobId} interrupted by worker restart; checkpoints kept for resume`);
      return { ok: false, interrupted: true };
    }
    if (leaseLostReason || err?.code === 'SUPABASE_LEASE_LOST') {
      const active = config.readActiveJob();
      if (active && active.jobId === jobId) config.clearActiveJob();
      return { ok: false, leaseLost: true, error: err.message };
    }
    const transient = isTransientJobError(err);
    const errMsg = String(err?.message || err || 'Supabase job execution failed').slice(0, 900);
    // Finished master + transient failure (Dec 28 PM001): park the
    // delivery beside the job so DeliveryRecovery re-admits it on
    // park expiry and delivers the existing master first — the job
    // is never terminally failed and never re-rendered.
    try {
      const masterPath = path.join(workDir, 'video.mp4');
      if (transient && fs.existsSync(masterPath) && fs.statSync(masterPath).size >= 1024 * 1024
        && !fs.existsSync(path.join(workDir, 'drive-delivered.json'))) {
        autocontinue.writeDeliveryPark(workDir, {
          jobId, taskId: job.taskId, title: job.title, error: errMsg
        });
      }
    } catch { /* park is best-effort; orphan scan shape still finds it */ }
    try {
      await sbClient.fail({ jobId, leaseToken, error: errMsg, transient, retryAfterSeconds: transient ? 120 : null });
    } catch (failErr) {
      log.warn(`[SupabaseQueue] Could not report failure for ${jobId}: ${failErr.message}`);
    }
    settled = true;
    const active = config.readActiveJob();
    if (active && active.jobId === jobId) config.clearActiveJob();
    return { ok: false, failed: true, transient, error: errMsg };
  } finally {
    clearInterval(renewTimer);
    if (quickRetryTimer) { clearTimeout(quickRetryTimer); quickRetryTimer = null; }
  }
}

/**
 * Deliver a stranded Supabase-sourced finished master (Dec 28, 2026
 * — PM001). The sheet-claim orphan pass can never re-attach these:
 * there is no sheet row, and the lease that owned the job is gone.
 * The drive-job.json identity (task, title, channel folder) is
 * enough: re-validate the master, adopt an exact Drive receipt if
 * the bytes already landed, otherwise upload the ORIGINAL master
 * as-is (resumable, session persisted) to <channel>/Longs|Shorts,
 * record drive-delivered.json, and complete the Supabase job when a
 * lease token is still available. Any transient failure parks the
 * delivery with backoff — persistent retry, never terminal.
 */
async function deliverOrphanedSupabaseMaster({
  drive,
  jobId,
  workDirOverride = null,
  sbClient = null,
  leaseToken = '',
  signal = null,
  validateMaster = null
} = {}) {
  if (!drive) throw new Error('drive client is required');
  if (!jobId) throw new Error('jobId is required');
  const workDir = workDirOverride || config.workDir(jobId);
  if (fs.existsSync(path.join(workDir, 'drive-delivered.json'))) {
    autocontinue.clearDeliveryPark(workDir);
    return { ok: true, alreadyDelivered: true, jobId };
  }
  let identity = {};
  try { identity = JSON.parse(fs.readFileSync(path.join(workDir, 'drive-job.json'), 'utf8')); } catch { identity = {}; }
  const taskId = String(identity.taskId || '').trim().toUpperCase();
  const title = String(identity.title || '').trim();
  const channelFolderId = driveClient.extractDriveId(identity.channelFolderId || '');
  if (!taskId || !channelFolderId) {
    return { ok: false, skipped: true, reason: 'missing_drive_identity', jobId };
  }
  const videoMode = String(identity.videoMode || 'long').toLowerCase() === 'shorts' ? 'shorts' : 'long';
  const masterPath = path.join(workDir, 'video.mp4');
  let masterStat = null;
  try { masterStat = fs.statSync(masterPath); } catch { masterStat = null; }
  if (!masterStat?.isFile() || masterStat.size < 1024 * 1024) {
    return { ok: false, skipped: true, reason: 'missing_master', jobId };
  }
  // Never upload an unvalidated/partial file through recovery.
  if (typeof validateMaster === 'function') {
    const check = await validateMaster(masterPath);
    if (!check?.ok) return { ok: false, skipped: true, reason: 'master_validation_failed', jobId, failures: check?.failures || [] };
  } else {
    const check = await ffmpeg.validateVideoMaster(masterPath, 0);
    if (!check.ok) return { ok: false, skipped: true, reason: 'master_validation_failed', jobId, failures: check.failures || [] };
    const manifest = validateMasterManifest(masterPath, { jobId, engine: 'documentary' });
    if (!manifest.ok) return { ok: false, skipped: true, reason: 'master_manifest_failed', jobId, failures: [manifest.reason || 'manifest'] };
  }
  const fileName = String(identity.targetFileName || '') || driveFileName(title, taskId);
  try {
    const target = await driveClient.resolveChannelTarget(drive, {
      channelFolderId,
      videosFolderId: driveClient.extractDriveId(identity.videosFolderId || ''),
      titlesSheetId: '',
      videoMode,
      createMissingFolder: true
    });
    const videosFolderId = target.videosFolder.id;
    let uploaded = null;
    if (typeof drive.findByQuery === 'function') {
      uploaded = await driveClient.withDriveRetry(
        () => driveReceipt.verifyDriveDelivery(drive, {
          parentId: videosFolderId, name: fileName, expectedBytes: masterStat.size
        }),
        { maxAttempts: 3, signal }
      ).catch(() => null);
    }
    if (!uploaded) {
      uploaded = await drive.uploadFileResumable({
        parentId: videosFolderId,
        name: fileName,
        filePath: masterPath,
        mimeType: 'video/mp4',
        appProperties: {
          vidzeoType: videoMode === 'shorts' ? 'channel_short_video' : 'channel_video',
          vidzeoTaskId: taskId,
          vidzeoChannelFolderId: target.channelFolder.id,
          vidzeoVideoMode: videoMode
        },
        sessionFile: path.join(workDir, 'drive-upload-session.json'),
        signal
      });
    }
    const resultPayload = {
      fileId: uploaded.id,
      fileName: uploaded.name || fileName,
      videoUrl: uploaded.webViewLink || `https://drive.google.com/file/d/${uploaded.id}/view`,
      bytes: Number(uploaded.size) || masterStat.size,
      channelFolderId: target.channelFolder.id,
      videosFolderId,
      taskId
    };
    // Verified receipt first — status updates never gate it.
    fs.writeFileSync(path.join(workDir, 'drive-delivered.json'), JSON.stringify({
      jobId,
      source: 'supabase',
      recovered: true,
      payload: { driveDelivery: { ok: true, ...resultPayload } },
      savedAt: new Date().toISOString()
    }, null, 2) + '\n', 'utf8');
    writeProgressFiles(workDir, 'completed', 100, `100% · Saved in Drive (${resultPayload.fileName})`);
    autocontinue.clearDeliveryPark(workDir);
    let supabaseCompleted = false;
    if (sbClient && leaseToken) {
      try {
        const done = await sbClient.complete({ jobId, leaseToken, result: resultPayload });
        supabaseCompleted = done?.reason !== 'not_owner';
      } catch (err) {
        log.warn(`[DeliveryRecovery] Supabase complete for recovered ${jobId} deferred (${err.message}); Drive receipt is recorded`);
      }
    }
    const active = config.readActiveJob();
    if (active && active.jobId === jobId) config.clearActiveJob();
    log.info(`[DeliveryRecovery] Recovered Supabase master ${jobId} (${taskId}) delivered to Drive: ${resultPayload.fileName} file ${resultPayload.fileId}`);
    return { ok: true, jobId, taskId, ...resultPayload, supabaseCompleted };
  } catch (err) {
    if (signal?.aborted) throw err;
    const parked = autocontinue.writeDeliveryPark(workDir, {
      jobId, taskId, title, error: err?.message || 'orphan delivery failed'
    });
    log.warn(`[DeliveryRecovery] Recovered master ${jobId} (${taskId}) delivery deferred (${err.message}); parked until ${parked?.retryAfter || 'next window'} — persistent retry, never abandoned`);
    return { ok: false, deferred: true, parked: true, jobId, taskId, error: err.message, retryAfter: parked?.retryAfter || '' };
  }
}

module.exports = {
  buildJobFromRemote,
  executeSupabaseJob,
  deliverOrphanedSupabaseMaster,
  ensureStockKeys,
  resetStockKeysCache,
  completeWithRetry,
  isTransientCompleteError,
  isTransientJobError,
  leaseLostError
};
