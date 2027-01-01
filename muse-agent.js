#!/usr/bin/env node
'use strict';

/**
 * Vidzeo Muse worker.
 *
 *   node muse-agent.js pair --cms http://HOST:3210 --code MUSE-XXXX-XXXX [--name "Studio GPU"] [--expect "AG2"] [--force]
 *   node muse-agent.js start
 *   node muse-agent.js claim [--wait 60]
 *   node muse-agent.js deliver --job <id> [--script file] [--video file] [--thumbnail file] [--skip-thumbnail]
 *   node muse-agent.js fail --job <id> --error "reason"
 *   node muse-agent.js status
 *   node muse-agent.js doctor
 *   node muse-agent.js unpair
 *
 * The worker token is stored only in .muse-agent.json and is never printed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const dns = require('dns');
if (typeof dns.setDefaultResultOrder === 'function') dns.setDefaultResultOrder('ipv4first');

function applyEarlyWorkerDir(argv = process.argv.slice(2), env = process.env) {
  let workerDir = String(env.MUSE_WORKER_DIR || '').trim();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--worker-dir' && argv[i + 1]) {
      workerDir = String(argv[i + 1]).trim();
      break;
    }
    if (arg.startsWith('--worker-dir=')) {
      workerDir = arg.slice('--worker-dir='.length).trim();
      break;
    }
  }
  if (!workerDir) return '';
  const resolved = path.resolve(workerDir);
  fs.mkdirSync(resolved, { recursive: true });
  if (!env.MUSE_CONFIG_FILE) env.MUSE_CONFIG_FILE = path.join(resolved, '.muse-agent.json');
  if (!env.MUSE_WORK_DIR) env.MUSE_WORK_DIR = path.join(resolved, 'work');
  if (!env.VIDZEO_BRIDGE_ROOT && !env.MUSE_BRIDGE_ROOT) {
    env.MUSE_BRIDGE_ROOT = path.join(resolved, 'muse-inbox');
  }
  return resolved;
}
const daemonIdentity = require('./lib/daemonIdentity');
const identityFile = process.env.MUSE_DAEMON_IDENTITY_FILE;
const pinnedAgentId = daemonIdentity.restore(identityFile);
applyEarlyWorkerDir();

const config = require('./lib/config');
const log = require('./lib/log');
const { createClient, publicStatus, resetCmsBreaker } = require('./lib/cms');
const jobRunner = require('./lib/jobRunner');
const { sleep } = require('./lib/sleep');
const { retryDelayMs, cmsRetryOptions } = require('./lib/cmsRetry');
const pairing = require('./lib/pairing');
const ffmpeg = require('./lib/ffmpeg');
const python = require('./lib/python');
const museInference = require('./lib/museInference');
const { startResidentInbox, probeInbox, createInboxReadiness } = require('./lib/museInbox');
const { resolveVideoStyle, resolveVideoMode, ENGINES } = require('./lib/videoStyle');
const driveClient = require('./lib/driveClient');
const driveQueue = require('./lib/driveQueue');
const supabaseQueueClient = require('./lib/supabaseQueueClient');
const supabaseJobRunner = require('./lib/supabaseJobRunner');
const autocontinue = require('./lib/autocontinue');
const { runMemoryJanitor } = require('./lib/memoryJanitor');
const { isWatchdogIdle, decideWatchdogAction } = require('./lib/watchdogIdle');

const VERSION = require('./package.json').version;
const MIN_NODE = [18, 17];

function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) { args._.push(token); continue; }
    const raw = token.slice(2);
    const eqIndex = raw.indexOf('=');
    if (eqIndex > 0) {
      args[raw.slice(0, eqIndex)] = raw.slice(eqIndex + 1);
      continue;
    }
    const key = raw;
    const next = argv[index + 1];
    if (next !== undefined && !String(next).startsWith('--')) { args[key] = next; index += 1; }
    else args[key] = true;
  }
  return args;
}

function platform() {
  return `${process.platform}-${process.arch}`;
}

function capabilities() {
  const list = ['script', 'render', 'thumbnail', 'heartbeat', 'style-routing'];
  list.push(String(process.env.MUSE_SCRIPT_COMMAND || '').trim() ? 'script-command' : 'autonomous-narration-synthesizer');
  list.push(String(process.env.MUSE_RENDER_COMMAND || '').trim() ? 'render-command' : 'remotion-native');
  list.push(String(process.env.MUSE_THUMBNAIL_COMMAND || '').trim() ? 'thumbnail-command' : 'video-frame-thumbnail');
  if (String(process.env.MUSE_INFERENCE_COMMAND || process.env.MUSE_INFERENCE_URL || '').trim()) list.push('agent-inference');
  try {
    const documentary = require('./adapters/documentary');
    if (documentary.documentaryRuntimeStatus().available) {
      list.push('one-minute-documentary', 'remotion-documentary', 'style:documentary', 'style:documentary:mode:long', 'style:documentary:mode:shorts');
    }
  } catch { /* ignore if runtime incomplete */ }
  try {
    const stickman = require('./adapters/stickman');
    if (stickman.stickmanRuntimeStatus().available) {
      list.push('2d-stickman', 'style:2d_stickman', 'style:2d_stickman:mode:long', 'style:2d_stickman:mode:shorts');
    }
  } catch { /* ignore if runtime incomplete */ }
  try {
    const { presenterRuntimeStatus } = require('./lib/presenter');
    if (presenterRuntimeStatus().available) {
      list.push('saas-presenter:animated', 'saas-presenter', 'style:saas-presenter', 'style:saas-presenter:mode:long', 'style:saas-presenter:mode:shorts');
    }
  } catch { /* ignore if runtime incomplete */ }
  if (require('./adapters/adaptiveExplainer').available()) {
    list.push('adaptive-explainer','style:adaptive-explainer','style:adaptive-explainer:mode:long','style:adaptive-explainer:mode:shorts');
  }
  try {
    const explainer = require('./adapters/explainerVideo');
    if (explainer.available() || explainer.hasRuntimeFiles()) {
      list.push('explainer-video', 'style:explainer-video', 'style:explainer-video:mode:long', 'style:explainer-video:mode:shorts');
    }
  } catch { /* ignore if runtime incomplete */ }
  return list;
}

async function performHeartbeat(client, info, { isStopping = () => false, signal = null, retryDelayMs = 1200 } = {}) {
  try {
    return await client.heartbeat(info);
  } catch (error) {
    if (error && (error.status === 401 || error.code === 'CIRCUIT_OPEN')) throw error;
    // Do not burn a second circuit-breaker slot on timeouts or 5xx when CMS is slow.
    if (/did not answer in time/i.test(String(error?.message || ''))) throw error;
    if (isStopping() || signal?.aborted) throw error;
    await sleep(Math.max(10, Number(retryDelayMs) || 1200), signal);
    return await client.heartbeat(info);
  }
}

// Heartbeat log assembly (Dec 3, 2026 — CMS reconnect fix): Drive-queue
// jobs (drv_*) have no CMS job record — /progress and /sync 404 for
// them — so the heartbeat's `logs` field is the ONLY channel their
// progress trail reaches the CMS on. Merge the durable outbox events
// (oldest first, in order — they survived the restart on disk) ahead of
// the in-memory ring lines, capped at `limit` total lines. Returns the
// lines to send plus the eventIds that fit, so the caller can
// acknowledge exactly what the heartbeat carried. Pure: unit-tested.
function formatDriveOutboxEvent(event) {
  const at = String(event.reportedAt || '').slice(0, 19).replace('T', ' ') || 'unknown time';
  return `[${at}] Drive ${Number(event.progress) || 0}% — ${String(event.detail || '').slice(0, 500)}`;
}

function buildHeartbeatLogs({ ringLines = [], outboxEvents = [], limit = 50 } = {}) {
  const cap = Math.max(1, Math.floor(Number(limit) || 50));
  const events = Array.isArray(outboxEvents) ? outboxEvents : [];
  const outboxLines = events.map(formatDriveOutboxEvent);
  const lines = [...outboxLines, ...(Array.isArray(ringLines) ? ringLines : [])].slice(0, cap);
  const deliveredEventIds = events.slice(0, Math.min(outboxLines.length, cap)).map(e => e.eventId).filter(Boolean);
  return { lines, deliveredEventIds };
}

// Poll-state snapshot for the heartbeat (Dec 24, 2026 — heartbeat
// without poll): the heartbeat runs on its own 20s timer while job
// polling is single-threaded behind Drive scans, inbox-probe pauses
// and CMS-failure backoff, so a worker can heartbeat through brief
// CMS up-windows for minutes without one /jobs/next attempt landing.
// Without poll state the CMS cannot tell paused/blocked/CMS-down from
// a dead poller and flags every worker. Pure: unit-tested. Timestamps
// accept epoch ms (daemon closure vars) or ISO strings; 0/invalid
// means "never" and reports null, never a fabricated startup time.
function buildPollState({ claimsPaused = false, lastPollAttemptAt = 0, lastPollSuccessAt = 0, pollFailures = 0, active = null } = {}) {
  const iso = (value) => {
    const ms = typeof value === 'number' ? value : Date.parse(String(value || ''));
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
  };
  return {
    claimsPaused: claimsPaused === true,
    lastPollAttemptAt: iso(lastPollAttemptAt),
    lastPollSuccessAt: iso(lastPollSuccessAt),
    pollFailures: Math.max(0, Math.floor(Number(pollFailures) || 0)),
    active: active === true ? true : active === false ? false : null
  };
}

function heartbeatInfo(currentJobId = '', current = null, queueSnapshot = null, { logs = null, activePayload = null, gitBranch = '', gitCommit = '', pollState = null, supabaseState = null } = {}) {
  // The heartbeat is the second live channel to the CMS (every 20s):
  // besides status/currentJobId it now carries the job's current stage,
  // percent and detail, so the CMS can show live progress even if a
  // progress POST is lost to a transient outage. Unknown fields are
  // ignored by the CMS when it does not know them.
  const info = {
    status: currentJobId ? 'busy' : 'idle',
    currentJobId,
    deviceId: config.deviceId(),
    version: VERSION,
    platform: platform(),
    capabilities: capabilities()
  };
  if (gitBranch) info.gitBranch = String(gitBranch);
  if (gitCommit) info.gitCommit = String(gitCommit);
  if (pollState && typeof pollState === 'object') {
    // Lets the CMS distinguish claims-paused / poll-blocked / CMS-down
    // from a dead poller before flagging heartbeat-without-poll.
    info.pollState = buildPollState(pollState);
  }
  if (supabaseState && typeof supabaseState === 'object') {
    supabaseState.transport = ['direct', 'relay'].includes(supabaseState.transport) ? supabaseState.transport : '';
    info.supabaseState = {
      enabled: supabaseState.enabled === true,
      lastClaimAt: supabaseState.lastClaimAt ? new Date(supabaseState.lastClaimAt).toISOString() : null,
      lastError: String(supabaseState.lastError || '').slice(0, 240),
      claimsPaused: supabaseState.claimsPaused === true,
      transport: supabaseState.transport
    };
  }
  if (currentJobId && current && typeof current.stage === 'string') {
    info.currentStage = current.stage;
    info.currentProgress = current.progress;
    info.currentDetail = current.detail;
  }
  if (currentJobId && activePayload && typeof activePayload === 'object') {
    if (activePayload.taskId) info.taskId = activePayload.taskId;
    if (activePayload.title) info.title = activePayload.title;
    const chName = activePayload.channel?.name || activePayload.drive?.channelName || activePayload.channelName || '';
    const chId = activePayload.channel?.id || activePayload.drive?.channelId || activePayload.channelId || '';
    if (chName) info.channelName = chName;
    if (chId) info.channelId = chId;
  }
  if (currentJobId && Array.isArray(logs) && logs.length) {
    info.logs = logs;
  }
  if (queueSnapshot) {
    // Local queue snapshot (lib/queueSnapshot.js): the whole known queue
    // so the CMS can list every job, not just the active one.
    info.queue = queueSnapshot;
  }
  return info;
}

function requireClient() {
  const saved = config.loadConfig();
  const envToken = String(process.env.MUSE_TOKEN || process.env.MUSE_AGENT_KEY || '').trim();
  const token = envToken || config.requireToken(saved);
  const cmsUrl = config.normalizeBaseUrl(process.env.MUSE_CMS_URL || config.cmsUrl(saved));
  return { saved, token, baseUrl: cmsUrl, client: createClient({ baseUrl: cmsUrl, token }) };
}

function loadJobPayload(jobId) {
  if (jobId) {
    const file = path.join(config.workDir(jobId), 'job.json');
    let saved;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { throw new Error(`No claimed job "${jobId}" was found. Run "node muse-agent.js claim" first.`); }
    if (!saved?.job?.jobId) throw new Error(`The saved job file for "${jobId}" is not usable. Claim the job again.`);
    return { job: saved.job, attempt: 1 };
  }
  const active = config.readActiveJob();
  if (!active) throw new Error('There is no active claimed job. Pass --job <id> or run "node muse-agent.js claim".');
  return { job: active.payload, attempt: active.attempt || 1 };
}

async function pairCommand(args) {
  const baseUrl = config.normalizeBaseUrl(args.cms || process.env.MUSE_CMS_URL || 'http://127.0.0.1:3210');
  const staticToken = String(args.token || process.env.MUSE_TOKEN || process.env.MUSE_AGENT_KEY || '').trim();
  const code = String(args.code || '').trim();
  const deviceId = config.deviceId();
  const agentName = String(args.name || '').trim().slice(0, 80) || 'Muse Worker';
  // --expect "<worker name or id>": the code must belong to that worker.
  // A code for AG3 pasted into the AG2 VM must fail loudly, never pair
  // the VM to the wrong worker. Empty = no check (trust the code).
  const expected = String(args.expect || '').trim();
  const force = args.force === true;

  // Already-paired guard (Nov 30, 2026 — multi-VM onboarding): pairing
  // overwrites .muse-agent.json. Refuse to destroy a live pairing by
  // accident — unpair first, or pass --force to replace it deliberately.
  const saved = config.loadConfig();
  let alreadyPaired = null;
  try { config.requireToken(saved); alreadyPaired = saved; } catch { /* not paired */ }
  if (alreadyPaired && !force) {
    throw new Error(
      `This VM is already paired as "${alreadyPaired.agentName || 'unnamed worker'}" (${alreadyPaired.agentId || 'unknown id'}) at ${config.cmsUrl(saved)}. ` +
      'Run "node muse-agent.js unpair" first to remove that pairing, or re-run with --force to replace it.'
    );
  }

  if (staticToken) {
    if (!staticToken.startsWith('muse_')) throw new Error('Static worker token must start with "muse_"');
    const client = createClient({ baseUrl, token: staticToken });
    let heartbeat;
    try {
      heartbeat = await client.heartbeat(heartbeatInfo(''));
    } catch (error) {
      // A flapping CMS must not make a good token look bad: save it, say
      // the verification failed, and let doctor prove it when the CMS answers.
      config.saveConfig({
        cmsUrl: baseUrl,
        token: staticToken,
        agentId: '',
        agentName,
        pairedAt: new Date().toISOString(),
        version: VERSION
      });
      log.warn(`Paired with static token as "${agentName}" but the verification heartbeat failed: ${error.message}. Run "node muse-agent.js doctor" when the CMS is reachable.`);
      console.log(JSON.stringify({
        ok: true,
        cms: baseUrl,
        mode: 'static_token',
        agent: { id: 'unverified', name: agentName, deviceId, active: false },
        credentialStored: path.basename(config.CONFIG_FILE),
        next: 'Run "node muse-agent.js doctor" to verify the pairing when the CMS is reachable.'
      }, null, 2));
      return;
    }
    if (expected && !pairing.matchesExpected(
      { id: heartbeat.agentId || '', name: heartbeat.agentName || agentName }, expected)) {
      throw new Error(
        `This token belongs to "${heartbeat.agentName || heartbeat.agentId || 'another worker'}", not the expected "${expected}". ` +
        'Nothing was saved — this VM is still unpaired. Use the token for the intended worker and re-run.'
      );
    }
    config.saveConfig({
      cmsUrl: baseUrl,
      token: staticToken,
      agentId: heartbeat.agentId || '',
      agentName: heartbeat.agentName || agentName,
      deviceId,
      pairedAt: new Date().toISOString(),
      version: VERSION
    });
    log.info(`Paired with static token as "${heartbeat.agentName || agentName}" at ${baseUrl}`);
    console.log(JSON.stringify({
      ok: true,
      cms: baseUrl,
      mode: 'static_token',
      agent: {
        id: heartbeat.agentId || 'configured',
        name: heartbeat.agentName || agentName,
        deviceId,
        active: heartbeat.active === true,
        poolMode: heartbeat.poolMode === true
      },
      credentialStored: path.basename(config.CONFIG_FILE),
      next: heartbeat.active
        ? 'node muse-agent.js start'
        : 'Select this worker as Active Worker or enable Distributed Pool in Muse agents, then run: node muse-agent.js start'
    }, null, 2));
    return;
  }

  if (!code) throw new Error('Pass pairing code (--code MUSE-XXXX-XXXX) or static worker token (--token muse_...)');
  if (!pairing.codeLooksValid(code)) {
    log.warn('The pairing code does not look like MUSE-XXXX-XXXX — check for a paste error; trying the CMS anyway.');
  }
  // claimPairing retries transient CMS failures and fails loud and clear
  // on a wrong/expired code. It never saves anything — the save below
  // only happens after the claim proves which worker this code belongs to.
  const claimed = await pairing.claimPairing({
    baseUrl,
    code,
    name: agentName,
    deviceId,
    platform: platform(),
    version: VERSION,
    capabilities: capabilities()
  });
  if (expected && !pairing.matchesExpected(claimed.agent, expected)) {
    throw new Error(
      `This pairing code belongs to "${claimed.agent.name}" (${claimed.agent.id}), not the expected "${expected}". ` +
      'Nothing was saved — this VM is still unpaired. Generate a pairing code for the intended worker in the CMS (Muse agents) and re-run with that code.'
    );
  }
  config.saveConfig({
    cmsUrl: baseUrl,
    token: claimed.token,
    agentId: claimed.agent.id,
    agentName: claimed.agent.name,
    deviceId: claimed.agent.deviceId || deviceId,
    pairedAt: new Date().toISOString(),
    version: VERSION
  });
  const client = createClient({ baseUrl, token: claimed.token });
  let heartbeat = null;
  try {
    heartbeat = await client.heartbeat(heartbeatInfo(''));
  } catch (error) {
    // The pairing itself is saved — only the verification heartbeat
    // failed (usually a flapping CMS). Say so plainly instead of making
    // a successful pair look like a failure.
    log.warn(`Paired as "${claimed.agent.name}" but the verification heartbeat failed: ${error.message}. Run "node muse-agent.js doctor" when the CMS is reachable.`);
  }
  const active = heartbeat ? heartbeat.active === true : false;
  log.info(`Paired as "${claimed.agent.name}" (${claimed.agent.id}) at ${baseUrl}`);
  console.log(JSON.stringify({
    ok: true,
    cms: baseUrl,
    mode: 'pairing_code',
    expected: expected || undefined,
    agent: {
      id: claimed.agent.id,
      name: claimed.agent.name,
      deviceId: claimed.agent.deviceId || deviceId,
      active,
      poolMode: heartbeat?.poolMode === true
    },
    credentialStored: path.basename(config.CONFIG_FILE),
    next: active
      ? 'node muse-agent.js start'
      : 'Select this worker as Active Worker or enable Distributed Pool in Muse agents, then run: node muse-agent.js start'
  }, null, 2));
}

async function statusCommand() {
  const saved = config.loadConfig();
  const active = config.readActiveJob();
  const result = {
    worker: 'vidzeo-muse',
    version: VERSION,
    node: process.versions.node,
    platform: platform(),
    cms: config.cmsUrl(saved),
    paired: Boolean(saved.token),
    agentId: saved.agentId || '',
    agentName: saved.agentName || '',
    deviceId: saved.deviceId || '',
    pairedAt: saved.pairedAt || null,
    workRoot: config.WORK_ROOT,
    capabilities: capabilities(),
    activeJob: active ? {
      jobId: active.jobId,
      title: active.payload?.title || '',
      attempt: active.attempt || 1,
      workDir: config.workDir(active.jobId),
      // Last known stage from the live progress checkpoint (progress.json),
      // so `status` shows where the job really is without asking the CMS.
      lastProgress: jobRunner.readProgressCheckpoint(config.workDir(active.jobId))
    } : null
  };
  if (saved.token) {
    try {
      const client = createClient({ baseUrl: config.cmsUrl(saved), token: saved.token });
      const heartbeat = await client.heartbeat(heartbeatInfo(active?.jobId || '', active ? {
        stage: result.activeJob?.lastProgress?.stage,
        progress: result.activeJob?.lastProgress?.progress,
        detail: result.activeJob?.lastProgress?.detail
      } : null));
      result.cmsMode = heartbeat.mode;
      result.activeWorker = heartbeat.active === true;
      result.connected = true;
    } catch (error) {
      result.connected = false;
      result.cmsError = error.message;
    }
  }
  console.log(JSON.stringify(result, null, 2));
}

function configureCommand(args) {
  const saved = config.loadConfig();
  if (!saved.token) throw new Error('This worker is not paired. Pair it before changing its CMS address.');
  const cmsUrl = config.normalizeBaseUrl(args.cms || '');
  config.saveConfig({ cmsUrl });
  console.log(JSON.stringify({
    ok: true,
    cms: cmsUrl,
    paired: true,
    agentName: saved.agentName || '',
    credentialStored: path.basename(config.CONFIG_FILE),
    next: 'Run "node muse-agent.js status" to verify the connection.'
  }, null, 2));
}

async function doctorCommand() {
  const checks = [];
  const add = (name, level, detail) => checks.push({ name, level, detail });
  const [major, minor] = process.versions.node.split('.').map(Number);
  add('Node.js', major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]) ? 'pass' : 'fail',
    `v${process.versions.node} (${MIN_NODE.join('.')}+ required)`);

  const saved = config.loadConfig();
  // The pairing proof (Nov 30, 2026 — multi-VM onboarding): doctor must
  // show WHICH worker this VM is, not just that a token file exists. The
  // token itself is never printed; the name/id come from the stored record
  // and are then verified against the CMS below ('Paired worker').
  add('Worker credential', saved.token ? 'pass' : 'fail',
    saved.token
      ? `Stored in .muse-agent.json as "${saved.agentName || 'unnamed worker'}" (${saved.agentId || 'unknown id'})`
      : 'Not paired. Run "node muse-agent.js pair".');

  let client = null;
  const cms = config.cmsUrl(saved);
  try {
    await publicStatus(cms);
    add('CMS reachable', 'pass', cms);
  } catch (error) {
    add('CMS reachable', 'fail', error.message);
  }

  if (saved.token) {
    client = createClient({ baseUrl: cms, token: saved.token });
    try {
      const heartbeat = await client.heartbeat(heartbeatInfo(''));
      add('Authenticated heartbeat', 'pass', `Muse mode: ${heartbeat.mode}`);
      add('Active worker', heartbeat.active ? 'pass' : 'warn',
        heartbeat.active ? 'This worker receives Muse jobs' : 'Select this worker as Active Worker in Muse agents');
      // Pairing proof: the worker the CMS sees for this token must be the
      // worker recorded locally. A .muse-agent.json copied from another
      // VM (or a stale record after a re-pair) fails here, not silently.
      const proof = await pairing.checkPairedWorker({
        baseUrl: cms,
        token: saved.token,
        storedAgentId: saved.agentId || '',
        storedAgentName: saved.agentName || '',
        heartbeat
      });
      add('Paired worker', proof.level, proof.detail);
    } catch (error) {
      add('Authenticated heartbeat', error.status === 401 ? 'fail' : 'warn', error.message);
      if (error.status === 401) {
        add('Paired worker', 'fail', 'The stored credential was rejected by the CMS (HTTP 401). Re-pair this VM with a fresh code.');
      } else {
        add('Paired worker', 'warn', 'CMS did not answer the verification heartbeat — pairing could not be proven right now. Run doctor again when the CMS is reachable.');
      }
    }
  }

  try {
    fs.mkdirSync(config.WORK_ROOT, { recursive: true });
    const probe = path.join(config.WORK_ROOT, '.doctor');
    fs.writeFileSync(probe, 'ok', 'utf8');
    fs.unlinkSync(probe);
    add('Work folder', 'pass', config.WORK_ROOT);
  } catch (error) {
    add('Work folder', 'fail', error.message);
  }

  const media = await ffmpeg.availability();
  add('FFprobe', media.ffprobe ? 'pass' : 'fail', media.ffprobe || 'Not found. Set FFPROBE_PATH or MUSE_FFMPEG_DIR.');
  add('FFmpeg', media.ffmpeg ? 'pass' : 'fail', media.ffmpeg || 'Not found. Set FFMPEG_PATH or MUSE_FFMPEG_DIR.');

  const py = await python.availability();
  add('Python 3', py.ok ? 'pass' : 'warn',
    py.ok ? `${py.binary}${py.version ? ' (v' + py.version + ')' : ''}` : 'Not found. Install python3 (e.g. sudo apt install python3) or set VIDNETS_PYTHON.');

  const scriptCommand = String(process.env.MUSE_SCRIPT_COMMAND || '').trim();
  add('Script adapter', 'pass', scriptCommand ? 'Custom script command configured' : 'Muse inference script adapter (5-beat Documentary & 2D Stickman)');

  try {
    const documentary = require('./adapters/documentary');
    const docStatus = documentary.documentaryRuntimeStatus();
    add('Documentary (Remotion) adapter', docStatus.available ? 'pass' : 'fail',
      docStatus.available ? `Ready (${docStatus.root})` : `Missing files under ${docStatus.root}: ${docStatus.missing.join(', ')}`);
  } catch (error) {
    add('Documentary (Remotion) adapter', 'fail', error.message);
  }

  try {
    const documentary = require('./adapters/documentary');
    const yt = await documentary.ytDlpRuntimeStatus();
    add('yt-dlp + EJS + JS runtime', yt.ok ? 'pass' : 'warn', yt.detail);
  } catch (error) {
    add('yt-dlp + EJS + JS runtime', 'warn', `CONFIG WARNING: check failed (${error.message}). Fix: pip install -U "yt-dlp[default]" in vidnets/.venv`);
  }

  try {
    const stickman = require('./adapters/stickman');
    const st = stickman.stickmanRuntimeStatus();
    if (!st.available) {
      add('2D Stickman adapter', 'warn', `Missing files under ${st.root}: ${st.missing.join(', ')}`);
    } else {
      add('2D Stickman adapter', 'pass', `Ready (${st.root})`);
    }
  } catch (error) {
    add('2D Stickman adapter', 'warn', error.message);
  }

  {
    const inference = await museInference.verifyMuseInferenceBridge(process.env);
    let probe;
    if (inference.ok) {
      try { probe = await probeInbox(); }
      catch (error) { inference.failures.push(error.message); }
    }
    add('Muse inference (compulsory)', probe ? 'pass' : 'fail',
      probe ? `Muse answered the inbox probe in ${probe.elapsedMs}ms` : inference.failures.join('; '));
  }

  add('Thumbnail adapter', String(process.env.MUSE_THUMBNAIL_COMMAND || '').trim() ? 'pass' : (media.ffmpeg ? 'pass' : 'fail'),
    String(process.env.MUSE_THUMBNAIL_COMMAND || '').trim() || 'FFmpeg frame extraction from the finished master');

  console.log(checks.map(check => `${check.level === 'pass' ? 'PASS' : check.level === 'warn' ? 'WARN' : 'FAIL'}  ${check.name}: ${log.redact(check.detail)}`).join('\n'));
  const failures = checks.filter(check => check.level === 'fail').length;
  console.log(`\n${failures ? `${failures} blocking check(s)` : 'All blocking checks passed'}.`);
  if (failures) process.exitCode = 1;
}

async function claimCommand(args) {
  const { client } = requireClient();
  if (config.readActiveJob()) {
    throw new Error('A Muse job is already active on this worker. Deliver or fail it before claiming another.');
  }
  const waitSeconds = Math.max(0, Number(args.wait) || 0);
  const deadline = Date.now() + waitSeconds * 1000;
  let claim;
  while (true) {
    claim = await client.nextJob();
    if (claim.job || Date.now() >= deadline) break;
    await sleep(Math.max(1000, Number(process.env.MUSE_POLL_MS) || 3000));
  }
  if (!claim.job) {
    console.log(JSON.stringify({ ok: true, job: null, reason: claim.reason || 'idle', message: claim.message || '' }, null, 2));
    return;
  }

  const job = claim.job;
  const digest = jobRunner.payloadDigest(job);
  // RESUME RULE (Nov 10, 2026): same job ID = same job. Before printing
  // fresh-run instructions, check whether this job already has local
  // work — a finished master is delivered, mid-run work is resumed.
  const inspected = await jobRunner.inspectClaim(job);
  const decision = inspected.decision;
  const existing = inspected.existing;
  const workDir = jobRunner.prepareWorkDir(job, digest);
  // Ownership stamp: the daemon claims and is about to execute this job.
  config.writeActiveJob({ jobId: job.jobId, payload: job, attempt: claim.attempt || 1, digest, startedAt: new Date().toISOString(), executorPid: process.pid });
  log.info(`Claimed Muse job ${job.jobId}: ${job.title} — ${decision.decision} (${decision.reason})`);
  const summary = jobRunner.jobSummary(job);
  const scriptPath = path.join(workDir, 'script.txt');
  const videoPath = path.join(workDir, 'video.mp4');
  const thumbnailPath = path.join(workDir, 'thumbnail.jpg');

  // The instructions follow the claim decision, not a fresh run: when an
  // existing master is on disk the operator delivers it; when mid-run
  // work exists the daemon re-attaches to it. Only a job with no local
  // work gets the script/render/deliver steps.
  let instructions;
  const saveToDrive = true;
  if (decision.decision === 'deliver' && existing) {
    const master = existing.masterPath || videoPath;
    const deliverParts = [`node muse-agent.js deliver --job ${job.jobId}`, `--script ${path.join(existing.directory, 'script.txt')}`, `--video ${master}`, '--skip-thumbnail', '--save-to-drive'];
    instructions = [
      `EXISTING WORK FOUND (${decision.reason}). Do NOT regenerate the script or re-render the video.`,
      `DESTINATION = GOOGLE DRIVE (MANDATORY): delivers directly to "${summary.drive?.videosFolderId || 'Videos'}" as "${summary.outputLocations?.driveFileName || 'video.mp4'}" and updates "${summary.drive?.titlesSheetName || 'Titles & Production Queue'}". Never upload the raw video to CMS.`,
      `DELIVER: ${deliverParts.join(' ')}`
    ];
  } else if (decision.decision === 'resume') {
    instructions = [
      `EXISTING WORK FOUND (${decision.reason}). Do NOT start from the script stage.`,
      `RESUME: run "node muse-agent.js start" — the daemon re-attaches to the saved work and continues it.`
    ];
  } else {
    const style = resolveVideoStyle(job);
    const videoMode = resolveVideoMode(job, style);
    const skillGuide = style.engine === ENGINES.ADAPTIVE
      ? 'Follow skills/adaptive-explainer/SKILL.md. Use the built-in renderer and preserve its measured speech, storyboard, provenance and manifest.'
      : style.engine === ENGINES.STICKMAN
      ? 'Follow 2d-stickman/SKILL.md (write script.json -> voice_edge.py -> plan_captions.mjs -> src/shots.js -> capture.mjs check/lint -> mix_audio.py -> capture.mjs video).'
      : style.engine === ENGINES.SAAS_PRESENTER
        ? 'Follow skills/vidnets-saas/SKILL.md and INTEGRATION.md. Write the requested runtime. The worker animates the host and product UI to the channel neural voice in either aspect ratio.'
        : 'Follow one_minute_documentary/SKILL.md (source yt-dlp footage + images -> write 5-beat script.txt -> synthesize voiceover -> build Remotion Documentary edit from one_minute_documentary/templates/remotion-project/ -> render 1080p mp4).';
    const steps = [
      `1. STYLE (${style.label}): ${skillGuide}`,
      `2. SCRIPT: Write complete narration to scriptPath (${scriptPath}). Target: ~${summary.targetWordCount} words (minimum ${summary.minimumWords} words for ${summary.targetDurationMinutes}min).`,
      `3. VIDEO: Render a ${videoMode.mode} master (${videoMode.width}x${videoMode.height}, ${videoMode.aspect}) with audio to videoPath (${videoPath}). CMS mode field: orientation/mode/format/aspect = long|landscape|16:9 or shorts|portrait|9:16 (default long).`,
      `4. DRIVE DESTINATION (MANDATORY): Target channel folder "${summary.drive?.channelFolderId || summary.channel}", Videos folder "${summary.drive?.videosFolderId || 'Videos'}", filename "${summary.outputLocations?.driveFileName || 'video.mp4'}".`,
      `5. DELIVER TO DRIVE: Once script and video exist, run: node muse-agent.js deliver --job ${job.jobId} --skip-thumbnail --save-to-drive (uploads directly to Google Drive, updates Sheet COMPLETED, sends receipt to CMS without raw CMS upload).`
    ];
    instructions = steps;
  }

  console.log(JSON.stringify({
    ok: true,
    job: {
      ...summary,
      attempt: claim.attempt || 1,
      workDir,
      scriptPath,
      videoPath,
      thumbnailPath,
      inferenceDir: path.join(workDir, 'inference'),
      claimDecision: decision.decision,
      claimReason: decision.reason,
      existingWorkDir: existing ? existing.directory : null,
      existingWorkSource: existing ? existing.source : null
    },
    instructions
  }, null, 2));
}

async function deliverCommand(args) {
  const { client } = requireClient();
  const { job, attempt } = loadJobPayload(args.job ? String(args.job) : '');
  const result = await jobRunner.deliverSaved({
    client,
    job,
    attempt,
    scriptFile: args.script ? String(args.script) : '',
    videoFile: args.video ? String(args.video) : '',
    thumbnailFile: args.thumbnail ? String(args.thumbnail) : '',
    skipThumbnail: args['skip-thumbnail'] === true,
    saveToDrive: true
  });
  console.log(JSON.stringify({
    ok: result.ok === true,
    jobId: job.jobId,
    destination: result.destination || (jobRunner.resolveDeliveryTarget(job, true)),
    driveDelivery: result.driveDelivery || null,
    scriptWords: result.scriptWords,
    abandoned: result.abandoned || false,
    message: result.abandoned
      ? 'The CMS no longer considers this job active; saved artifacts were kept.'
      : result.destination === 'google_drive'
        ? `Uploaded directly to Google Drive (${result.driveDelivery?.fileName || 'Videos'}) and settled CMS job without raw CMS upload.`
        : result.thumbnailPath
          ? 'Narration, thumbnail and master delivered. The CMS validates the master before upload.'
          : 'Narration and master delivered (thumbnail skipped). The CMS validates the master before upload.'
  }, null, 2));
}

async function failCommand(args) {
  const { client } = requireClient();
  let job;
  try {
    ({ job } = loadJobPayload(args.job ? String(args.job) : ''));
  } catch (error) {
    // The credential and the claimed job file can diverge after an unpair or a
    // manual cleanup. The CMS only needs the job id to settle the failure.
    if (!args.job) throw error;
    job = { jobId: config.safeJobId(String(args.job)) };
  }
  const reason = String(args.error || args.reason || '').trim();
  if (!reason) throw new Error('Pass --error "what failed" so the CMS records an actionable reason.');
  await client.fail(job.jobId, reason);
  config.clearActiveJob();
  log.info(`Reported failure for ${job.jobId}`);
  console.log(JSON.stringify({ ok: true, jobId: job.jobId, error: log.redact(reason) }, null, 2));
}

function acquireLock(file = path.join(config.WORK_ROOT, 'worker.lock')) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const descriptor = fs.openSync(file, 'wx', 0o600);
      fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, executorIdentity: require('./lib/processIdentity').identity(process.pid), hostname: os.hostname(), startedAt: new Date().toISOString() }));
      fs.closeSync(descriptor);
      return () => {
        try {
          const current = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (current.pid === process.pid) fs.unlinkSync(file);
        } catch { /* already removed */ }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let holder = null;
      try { holder = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* stale or partial */ }
      if (!holder?.pid) {
        // Another process may still be writing its freshly created lock.
        try { if (Date.now() - fs.statSync(file).mtimeMs < 10000) throw Object.assign(new Error('Muse worker lock is being initialized.'), { code: 'EBUSY' }); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      if (holder?.pid && holder.hostname === os.hostname() && require('./lib/processIdentity').alive(holder.pid, holder)) {
        throw new Error(`Another Muse worker is already running on this machine (pid ${holder.pid}).`);
      }
      try { fs.unlinkSync(file); } catch { /* retry */ }
    }
  }
  throw new Error('Could not acquire the Muse worker lock.');
}

async function startCommand(args) {
  if (args.auto === true || args.autonomous === true || args['auto-loop'] === true) {
    process.env.MUSE_AUTO_LOOP = '1';
  }
  const { saved, token: workerToken, baseUrl: cmsBaseUrl, client } = requireClient();
  if (pinnedAgentId && saved.agentId !== pinnedAgentId) {
    throw new Error('Worker identity mismatch. Restore the paired configuration before starting.');
  }
  let identitySaved = false;
  const { bridgeRoot } = require('./lib/museInference');
  const inboxRoot = path.resolve(bridgeRoot());
  fs.mkdirSync(inboxRoot, { recursive: true });
  const blockers = require('./lib/runtimePolicy').automatedRuntimeBlockers();
  if (blockers.length) {
    throw new Error('Automated Muse worker was not started, so it cannot claim and fail production jobs. ' + blockers.join(' '));
  }
  process.env.MUSE_INBOX_DIR = inboxRoot;
  process.env.VIDNETS_AGENT_BRIDGE_DIR = inboxRoot;
  process.env.SCRIPTIT_AGENT_BRIDGE_DIR = inboxRoot;
  const transport = museInference.inferenceTransport();
  const releaseLock = acquireLock();
  // Use one idle update path on startup and during normal polling. The first
  // heartbeat reports the commit loaded by this process, even during checkout.
  const { createRepoUpdateCoordinator } = require('./lib/selfUpdate');
  let repoUpdater = null;
  // CMS queue snapshot (lib/queueSnapshot.js): built once at startup,
  // refreshed when the active job changes or every 15th heartbeat, and
  // carried on the heartbeat so the CMS can list the whole queue.
  // Best-effort throughout — a snapshot failure never blocks startup
  // or the heartbeat loop.
  const { buildQueueSnapshot, syncQueueToCms } = require('./lib/queueSnapshot');
  let queueSnapshot = null;
  let queueSnapshotJobId = '';
  let queueSnapshotSynced = false;
  let heartbeatCount = 0;
  const refreshQueueSnapshot = (jobId, attempt) => {
    try {
      queueSnapshot = buildQueueSnapshot(config.WORK_ROOT, jobId || '', attempt);
      queueSnapshotJobId = jobId || '';
    } catch { /* snapshot is best-effort; heartbeat continues without it */ }
  };
  refreshQueueSnapshot('');
  const abort = new AbortController();
  const probeTimeoutMs = Math.max(5000, Number(process.env.MUSE_INBOX_PROBE_MS) || 15000);
  // Watchdog idle fix (Dec 7, 2026): a restart cannot create inference
  // workers, so a watchdog restart while claims are paused only churns
  // — the gate is the blocker, not a wedged poll loop. Tracked here so
  // the watchdog can refuse to restart while paused.
  let claimsPaused = true;
  const refreshInboxHealth = createInboxReadiness({
    probe: ({ needsFreshProof }) => probeInbox(process.env, {
      timeoutMs: needsFreshProof && transport ? Math.max(probeTimeoutMs, 60000) : probeTimeoutMs,
      checkInference: Boolean(needsFreshProof && transport), signal: abort.signal
    }),
    onReady: proof => {
      claimsPaused = false;
      log.info(`Muse inbox probe answered in ${proof.elapsedMs}ms`);
    },
    onFailure: error => {
      claimsPaused = true;
      if (!abort.signal.aborted) log.warn('Muse claims paused: ' + error.message);
    }
  });
  let stopInbox;
  if (transport) {
    let releaseInboxLock;
    try {
      releaseInboxLock = acquireLock(path.join(inboxRoot, 'resident.lock'));
      const stop = startResidentInbox({
        root: inboxRoot,
        concurrency: museInference.inferenceConcurrency(),
        logger: log,
        onExpiryLimit: () => {
          refreshInboxHealth.invalidate();
          claimsPaused = true;
          log.warn('Muse claims paused after three consecutive inbox expiries. Waiting for a fresh probe.');
        },
        answer: (request, options) => transport.kind === 'command'
          ? museInference.runInferenceCommand(transport.command, request, config.WORK_ROOT, options)
          : museInference.runInferenceHttp(transport.url, request, options)
      });
      process.env.MUSE_RESIDENT_INBOX = '1';
      stopInbox = () => {
        stop();
        releaseInboxLock();
      };
    } catch (error) {
      releaseInboxLock?.();
      releaseLock();
      throw error;
    }
  }
  let current = null;
  let stopping = false;
  let restartRequested = false;
  let fatal = null;
  const once = args.once === true;
  const heartbeatMs = Math.max(10000, Number(process.env.MUSE_HEARTBEAT_MS) || 20000);
  const pollMs = Math.max(1000, Number(process.env.MUSE_POLL_MS) || 3000);
  let heartbeatBusy = false;
  let postHeartbeatSyncBusy = false;
  let lastActiveState = null;
  let inactiveWarnTick = 0;
  let timer = null;
  let watchdogTimer = null;
  let drivePassTimer = null;
  let cmsWasOffline = false;
  let pollRetryWake = null;
  // 0 = never attempted/succeeded yet. The heartbeat reports these
  // verbatim (null in pollState); daemonStartedAt carries the watchdog
  // startup grace the old Date.now() initialisation faked.
  let lastPollAttemptAt = 0;
  let lastPollSuccessAt = 0;
  const daemonStartedAt = Date.now();
  let watchdogWakeAt = 0;
  let watchdogWakePollAt = 0;
  let pendingResumeClaimsReqId = '';
  let pollFailures = 0;
  let lastStuckDivertAt = 0;
  let lastIdleDrivePassAt = 0;
  let lastFinishedDeliveryAt = 0;
  let lastSbClaimAt = 0;
  let lastSbError = '';
  let lastSbTransport = '';
  // Supabase stuck-job resume (Jan 1, 2027 — BF011): stuck q_* jobs
  // preferred to claimNext, when each was last preferred without
  // being re-leased (rotation bound), the shared 60s stuck-scan
  // cache (the scan stats every work dir's media checkpoint — never
  // per poll tick), and the no-job log throttle (explicit reason,
  // at most once a minute, never a silent spin).
  const sbPreferTriedAt = new Map();
  const sbPreferLogAt = new Map();
  let stuckScanCache = { at: 0, stuckJobs: [] };
  let lastSbNoJobLogAt = 0;
  const refreshStuckJobs = (activeIds = new Set()) => {
    const now = Date.now();
    if (now - stuckScanCache.at < 60_000) return stuckScanCache.stuckJobs;
    const stuckJobs = autocontinue.findStuckDriveJobs(config.WORK_ROOT, { activeJobIds: activeIds });
    stuckScanCache = { at: now, stuckJobs };
    return stuckJobs;
  };
  // Expedited CMS re-probe while offline (Dec 3, 2026): one timer only,
  // so a recovered CMS is noticed within seconds, not on the next 20s
  // heartbeat tick.
  const CMS_OFFLINE_PROBE_MS = Math.max(1000, Number(process.env.MUSE_CMS_OFFLINE_PROBE_MS) || 5000);
  let offlineProbeTimer = null;
  // Dec 30, 2026: a fixed 5s offline re-probe + an unthrottled warn per
  // failure wrote 307k "Heartbeat failed" lines (225MB daemon.log) in
  // one flapping period. The probe now backs off 5s→60s (jittered) and
  // failure logs collapse to first + one summary a minute. Recovery is
  // still noticed within a minute; the job is never interrupted either
  // way — heartbeat failure only ever defers CMS sync.
  let heartbeatFailures = 0;
  let lastHeartbeatFailLogAt = 0;
  // Once-only note that a Drive job's progress travels on heartbeat +
  // sheet only (the CMS has no record for drv_ ids).
  let driveSyncSkipLogged = false;
  let lastPostSyncWarnAt = 0;
  const throttledPostSyncWarn = (message) => {
    const now = Date.now();
    if (now - lastPostSyncWarnAt < 60000) return;
    lastPostSyncWarnAt = now;
    log.warn(message);
  };

  let lastDriveCredentialSync = 0;
  const syncDriveCredentialsFromCms = async ({ force = false } = {}) => {
    if (!force && Date.now() - lastDriveCredentialSync < 2 * 60 * 1000) return;
    try {
      const localExisting = driveClient.loadSavedDriveConfig();
      const res = await client.driveCredentials();
      const d = res?.drive || res;
      // Last-known-good guard (Dec 19, 2026): saveDriveConfig merges
      // this raw CMS patch over the saved config — empty catalog /
      // shared sheet / live ids / root from a partial refresh never
      // wipe the saved discovery metadata, and freshness stamps only
      // advance on a genuinely non-empty catalog/root. Pass the raw
      // fields only; never re-save the existing catalog as if fresh.
      if (localExisting.clientId && localExisting.source && localExisting.source !== 'cms') {
        if (Array.isArray(d?.channelDefaults)) {
          driveClient.saveDriveConfig({ sharedQueueSheetId: d.sharedQueueSheetId || '', channelDefaults: d.channelDefaults, liveDriveFolderIds: d.liveDriveFolderIds });
        }
        lastDriveCredentialSync = Date.now();
        return;
      }
      if (d && d.enabled && d.clientId && d.clientSecret && d.refreshToken) {
        driveClient.saveDriveConfig({
          source: 'cms',
          clientId: d.clientId,
          clientSecret: d.clientSecret,
          refreshToken: d.refreshToken,
          rootFolderId: driveClient.extractDriveId(d.rootFolderId || ''),
          rootFolderName: d.rootFolderName || '',
          connectedEmail: d.connectedEmail || '',
          sharedQueueSheetId: d.sharedQueueSheetId || '',
          liveDriveFolderIds: d.liveDriveFolderIds,
          ...(Array.isArray(d.channelDefaults) ? { channelDefaults: d.channelDefaults } : {})
        });
        lastDriveCredentialSync = Date.now();
      }
    } catch { /* non-fatal; retry on next heartbeat */ }
  };

  let driveScan = null;
  let driveCandidate = null;
  let scanOffset = 0;
  let nextIdleScanAt = 0;
  // Loud Drive fallback (Dec 7, 2026): the last completed scan's
  // one-line summary, so every pass can say WHY there was no
  // candidate instead of returning false silently. Before this fix a
  // 3-hour CMS outage ran ~70 fallback attempts with zero log lines.
  let lastDriveScanSummary = '';
  let drivePassRunning = false;
  // Loop-busy activity (Dec 28, 2026): the poll loop awaits
  // DeliveryRecovery/autocontinue passes before stamping a poll
  // attempt; the watchdog must read that as busy-scan, not wedge
  // (a wake cannot interrupt those awaits). Cleared each iteration;
  // capped in isWatchdogIdle so a true wedge still restarts.
  let loopBusySinceMs = 0;
  let loopBusyLabel = '';
  const markLoopBusy = (label) => {
    if (!loopBusySinceMs) { loopBusySinceMs = Date.now(); loopBusyLabel = label; }
  };
  const clearLoopBusy = () => { loopBusySinceMs = 0; loopBusyLabel = ''; };
  const discoverDriveCandidate = async ({ preferTaskIds = [], preferTitles = [], onlyPreferred = false } = {}) => {
    let savedDrive = driveClient.loadSavedDriveConfig();
    if (!savedDrive.clientId || !savedDrive.refreshToken) {
      await syncDriveCredentialsFromCms({ force: true }).catch(() => {});
      savedDrive = driveClient.loadSavedDriveConfig();
    }
    const creds = (savedDrive.clientId && savedDrive.clientSecret && savedDrive.refreshToken)
      ? savedDrive
      : await driveClient.resolveDriveCredentials({ cmsClient: client }).catch(() => null);
    const rootId = driveClient.extractDriveId(args['root-folder'] || creds?.rootFolderId || '');
    const hasCatalog = Array.isArray(creds?.channelDefaults) && creds.channelDefaults.length > 0;
    // CMS-offline ladder (Dec 19, 2026): a missing root folder no
    // longer blocks discovery when a saved catalog or shared queue
    // sheet can still name the channels; the root rung is simply
    // skipped inside selectNextRootChannelCandidate.
    if (!creds?.clientId || !creds?.refreshToken || (!rootId && !hasCatalog && !creds?.sharedQueueSheetId)) {
      lastDriveScanSummary = 'no Drive credentials or root folder configured — fallback cannot run (pair Drive via CMS credentials or drive-connect)';
      log.warn(`[DriveFallback] ${lastDriveScanSummary}`);
      return false;
    }
    const scanDeadline = AbortSignal.timeout(Math.max(5000, Number(process.env.MUSE_DRIVE_SCAN_MS) || 180000));
    const signal = AbortSignal.any([abort.signal, scanDeadline]);
    // The catalog is passed on EVERY scan. The old every-12th-pass
    // catalog bypass zeroed it to force a root listing, and with an
    // empty liveDriveFolderIds that listing filtered to zero
    // channels — "no channels found" with QUEUED work waiting. The
    // ladder in driveQueue now falls back rung by rung in the same
    // scan, so no periodic bypass is needed.
    const drive = driveClient.createDriveClient({ ...creds, signal, discovery: true, fetchTimeoutMs: Math.max(45000, Number(process.env.MUSE_DRIVE_FETCH_TIMEOUT_MS) || 0) });
    const channelReports = [];
    // Quota parks (Dec 8, 2026 — autocontinue): titles whose delivery
    // failed on a full Drive are excluded from the pick until their
    // park expires, so the scan never nominates a title the claim
    // would only have to skip.
    const quotaParkMs = Math.max(1000, Number(process.env.MUSE_DRIVE_QUOTA_PARK_MS) || autocontinue.QUOTA_PARK_MS_DEFAULT);
    const excludeTaskIds = [...autocontinue.readQuotaParks(config.WORK_ROOT, { parkMs: quotaParkMs }).keys()].filter(Boolean);
    const useSharedQueue = !onlyPreferred && !preferTaskIds.length && !preferTitles.length && Boolean(creds.sharedQueueSheetId);
    const nextCand = await driveQueue.selectNextRootChannelCandidate(drive, rootId, {
      // Strict Queue-Sheet-Only policy: workers ONLY process explicitly QUEUED
      // rows from the Shared Queue Sheet — never PLANNED, never UNCOMPLETED
      // retries on their own, and never full-catalog/root scanning when a
      // Shared Queue Sheet is configured.
      retryUncompleted: false, queuedOnly: true,
      strictSharedQueue: useSharedQueue,
      workerName: saved.agentName || 'Muse Worker',
      preferTaskIds, preferTitles, excludeTaskIds, onlyPreferred, signal,
      sharedQueueSheetId: useSharedQueue ? (creds.sharedQueueSheetId || '') : '',
      channelDefaults: hasCatalog ? creds.channelDefaults : [], channelFolderIds: creds.liveDriveFolderIds, scanOffset, repairSheet: 'receipts',
      catalogUpdatedAt: creds.catalogUpdatedAt || '', lastKnownGoodAt: creds.lastKnownGoodAt || '',
      onChannelScanned: (report) => { channelReports.push(report); }
    });
    scanOffset = scanDeadline.aborted || channelReports.some(r => r.error) ? scanOffset + 3 : 0;
    // An empty, healthy scan covers Long and Shorts across the whole
    // fleet. Coalesce the idle timer and CMS/offline polls. Fresh work,
    // retries and an explicit CMS queue signal bypass the cooldown.
    if (!onlyPreferred && !preferTaskIds.length && !preferTitles.length) {
      nextIdleScanAt = !nextCand && !signal.aborted && !channelReports.some(r => r.error)
        ? Date.now() + (creds.sharedQueueSheetId ? 15000 : 65000) + Math.floor(Math.random() * 5000) : 0;
    }
    lastDriveScanSummary = driveQueue.formatDriveScanSummary(channelReports, nextCand);
    log.info(`[DriveFallback] ${lastDriveScanSummary}`);
    if (scanDeadline.aborted) log.warn('[DriveFallback] Scan deadline reached, using completed channel reads');
    return nextCand ? { drive: driveClient.createDriveClient(creds), rootId, creds, nextCand } : null;
  };

  // One background Drive scan at most: the in-flight scan's result is
  // what the next pass uses, so starting a second one would only
  // stack sheet reads. Returns the scan promise for awaiters.
  const startDriveScan = (opts = {}) => {
    // Supabase queue owns claiming (Dec 28): a sheet scan whose
    // candidate can never be claimed (tryDriveCloudQueuePass refuses
    // under Supabase) is pure Sheets quota burn — startup/warm scans
    // included. Sheets fallback opt-in re-enables it.
    if (args['no-supabase-queue'] !== true && supabaseQueueClient.isConfigured(config) && process.env.MUSE_ALLOW_SHEETS_FALLBACK !== '1') {
      return Promise.resolve(null);
    }
    driveScan = discoverDriveCandidate(opts)
      .then(candidate => { driveCandidate = candidate; })
      .catch(error => log.warn('[DriveFallback] Drive queue scan failed: ' + error.message))
      .finally(() => { driveScan = null; });
    return driveScan;
  };

  const tryDriveCloudQueuePass = async (reasonLabel, { awaitScan = false, preferTaskIds = [], preferTitles = [], onlyPreferred = false, onlyExistingMaster = false } = {}) => {
    if (args['no-drive-fallback'] === true || stopping || abort.signal.aborted) return false;
    if (args['no-supabase-queue'] !== true && supabaseQueueClient.isConfigured(config) && process.env.MUSE_ALLOW_SHEETS_FALLBACK !== '1') return false;
    if (!onlyExistingMaster && (claimsPaused || lastActiveState === false)) return false;
    if (drivePassRunning) {
      log.info(`[DriveFallback] ${reasonLabel}: a Drive pass is already running — skipping this attempt`);
      return false;
    }
    // Autocontinue stuck divert (Dec 8, 2026 — VE010): the pass must
    // claim the STUCK title, not whatever the background scan picked
    // before the stuck work was found. Force a fresh scan carrying
    // the preference and wait for it — the stuck divert is the
    // priority path, worth one scan.
    if (preferTaskIds.length > 0 || preferTitles.length > 0 || onlyPreferred) {
      if (driveScan) await driveScan;
      // Recovery requests must not discard an assignment found by the
      // startup/idle scan. Only the normal production pass can use it.
      // Exception (Dec 18, 2026): when the cached own-lease candidate
      // IS one of the preferred orphan masters, the recovery pass is
      // exactly the path that must deliver it — blocking here left
      // finished masters listed forever with no upload attempt.
      const cachedTaskId = String(driveCandidate?.nextCand?.pickedEntry?.row?.taskId || '').toUpperCase();
      const cachedTitle = String(driveCandidate?.nextCand?.pickedEntry?.row?.title || '').trim().toLowerCase();
      const cachedIsPreferred = Boolean(
        (cachedTaskId && preferTaskIds.some(id => String(id).toUpperCase() === cachedTaskId))
        || (cachedTitle && preferTitles.some(t => String(t).trim().toLowerCase() === cachedTitle))
      );
      if (driveCandidate?.nextCand?.ownLease && !cachedIsPreferred && (!claimsPaused || driveCandidate.nextCand.pickedEntry?.row?.status === 'ASSIGNED')) {
        if (onlyExistingMaster || onlyPreferred) return false;
      } else if (!cachedIsPreferred) {
        driveCandidate = null;
        startDriveScan({ preferTaskIds, preferTitles, onlyPreferred });
      }
      awaitScan = true;
    }
    if (!driveCandidate && !driveScan) {
      if (!once && Date.now() < nextIdleScanAt) return false;
      startDriveScan({ preferTaskIds, preferTitles, onlyPreferred });
    }
    if ((awaitScan || once) && driveScan) await driveScan;
    else if (driveScan) {
      log.info(`[DriveFallback] ${reasonLabel}: Drive scan still running — outcome on the next pass`);
      return false;
    }
    if (drivePassRunning || current || (!onlyExistingMaster && (claimsPaused || lastActiveState === false))) return false;
    if (!driveCandidate || stopping || abort.signal.aborted) {
      if (!driveScan) {
        log.info(`[DriveFallback] ${reasonLabel}: no Drive candidate — ${lastDriveScanSummary || 'no scan has completed yet'}`);
      }
      return false;
    }
    const { drive, rootId, creds, nextCand } = driveCandidate;
    driveCandidate = null;
    drivePassRunning = true;
    // Published-video cleanup (Dec 9, 2026 — Armughan order): when
    // the Drive is low, delete the Drive copies of videos already
    // published to YouTube (local master kept) BEFORE producing /
    // uploading, so the space it frees is usable in this same pass.
    // A finished master saved locally while the Drive was full goes
    // up the moment space is available. Best-effort: a cleanup
    // failure never blocks the pass.
    try {
      const cleanup = await driveQueue.runPublishedCleanupPass(drive, rootId, {
        workRoot: config.WORK_ROOT
      });
      if (cleanup.ran && cleanup.deleted.length > 0) {
        log.info(`[DriveFallback] ${reasonLabel}: published-video cleanup freed ${cleanup.bytesFreed} bytes (${cleanup.deleted.length} file(s)) before the pass`);
      }
    } catch (cleanupErr) {
      log.warn(`[DriveCleanup] Cleanup pass failed (${cleanupErr?.message || cleanupErr}) — continuing with the Drive pass anyway`);
    }
    try {
      log.info(`${reasonLabel}: picking next Drive Cloud Queue job from "${nextCand.channelName}"${nextCand.videoMode === 'shorts' ? ' [Shorts]' : ''}`);
      const candidateTaskIds = nextCand.pickedEntry?.row?.taskId
        ? [nextCand.pickedEntry.row.taskId]
        : preferTaskIds;
      const res = await driveQueue.runOfflineDriveQueue({
        drive,
        rootFolderId: rootId,
        channelFolderId: nextCand.channelFolderId,
        channelName: nextCand.channelName,
        videoMode: nextCand.videoMode || '',
        // Poll CMS again after each Sheet job so another idle worker can claim
        // the next selected row and a reconnected CMS can distribute its queue.
        count: 1,
        queuedOnly: true,
        engine: String(args.engine || '').trim(),
        durationMinutes: Number(args.duration) || 0,
        voice: String(args.voice || '').trim(),
        channelDefaults: Array.isArray(creds?.channelDefaults) ? creds.channelDefaults : [],
        retryUncompleted: false,
        preferTaskIds: candidateTaskIds,
        preferTitles,
        onlyPreferred: onlyPreferred || candidateTaskIds.length > 0,
        onlyExistingMaster,
        workerName: saved.agentName || 'Muse Worker',
        onProgress: (job, detail) => {
          current = { jobId: job.jobId, stage: 'Drive', progress: Number(detail.match(/(\d{1,3})%/)?.[1]) || 0, detail };
        },
        signal: abort.signal
      });
      if (res.completedCount > 0) {
        log.info(`Drive Cloud Queue finished ${res.completedCount} video(s) while ${reasonLabel.toLowerCase()}`);
      }
      // Hungry claiming (Dec 8, 2026 — autocontinue): a job just
      // settled, so warm the NEXT candidate scan now, in the
      // background, while the loop goes back to the CMS poll. The
      // next Drive claim then finds a candidate already cached
      // instead of waiting a whole scan cycle. Bounded by
      // shouldWarmNextDriveScan: at most one background scan, only
      // when no scan is running and no candidate is cached.
      if (autocontinue.shouldWarmNextDriveScan({ ranJob: res.completedCount > 0 || res.failedCount > 0, scanRunning: Boolean(driveScan), hasCandidate: Boolean(driveCandidate) })) {
        startDriveScan();
      }
      return res.completedCount > 0 || res.failedCount > 0;
    } catch (driveErr) {
      log.warn(`Drive Cloud Queue check skipped: ${driveErr.message}`);
      return false;
    } finally {
      current = null;
      drivePassRunning = false;
      // Deliberately NOT stamping lastPollAttemptAt here (Dec 24, 2026):
      // a Drive pass is not a CMS poll, and faking the timestamp hid
      // exactly the poll starvation the CMS flagged and would make
      // heartbeat pollState lie. The watchdog's idle signals (current /
      // drivePassRunning / claimsPaused / recent progress) already
      // protect a long pass from a stall restart.
    }
  };

  // Job selection resumes at once after a restart (Dec 7, 2026): kick
  // off the first Drive queue scan in the background at startup instead
  // of waiting for the first 5-minute timer tick or CMS poll failure —
  // otherwise a restarted daemon can sit minutes before it even knows
  // what the sheets hold. The scan is the same background discovery
  // the passes already use; a failure here only logs, it never blocks
  // startup or the CMS poll loop.
  if (!once && args['no-drive-fallback'] !== true && !driveScan && !driveCandidate) {
    startDriveScan();
  }

  const schedulePostHeartbeatSync = (response, activeSnapshot, jobIdSnapshot) => {
    if (postHeartbeatSyncBusy || stopping) return;
    postHeartbeatSyncBusy = true;
    Promise.resolve()
      .then(async () => {
        // CMS reconnect fix (Dec 3, 2026): the CMS has no job record
        // for Drive-queue jobs — /progress and /sync 404 for drv_ ids
        // (proven live) — so flushing or syncing for one burns a call
        // per heartbeat and hides the real channel. Drive-job progress
        // travels on the heartbeat itself (outbox drained as log lines
        // in heartbeat()) and the sheet row; skip both here.
        const driveJobActive = Boolean(jobIdSnapshot && activeSnapshot && !jobRunner.cmsSyncSupportedForJob(activeSnapshot));
        if (driveJobActive) {
          if (!driveSyncSkipLogged) {
            driveSyncSkipLogged = true;
            log.info(`Drive job ${jobIdSnapshot} has no CMS job record; progress travels on heartbeat + sheet only (CMS /progress returns 404 for drv_ ids)`);
          }
        } else {
          if (jobIdSnapshot && activeSnapshot) {
            try {
              const drained = await jobRunner.flushProgressOutbox(
                client,
                config.workDir(jobIdSnapshot),
                jobIdSnapshot,
                { attempt: activeSnapshot.attempt || 1, force: true }
              );
              if (drained.flushed > 0) log.info(`Replayed ${drained.flushed} queued progress event(s) for ${jobIdSnapshot} (${drained.remaining} remaining)`);
            } catch (error) {
              throttledPostSyncWarn(`Could not replay queued progress for ${jobIdSnapshot}: ${error.message}`);
            }
          }
          if (response.syncRequest) {
            try {
              await jobRunner.syncSavedProgress(client, response.syncRequest, activeSnapshot);
              log.info(`Synced saved progress for ${jobIdSnapshot || 'worker'} to CMS`);
            } catch (error) {
              // Honest logging (Dec 3, 2026): the old code swallowed
              // this with .catch(() => {}) while the heartbeat had
              // already claimed the sync landed — the operator saw a
              // "synced" line for a sync that 404'd.
              throttledPostSyncWarn(`Could not sync saved progress to CMS: ${error.message}`);
            }
          }
        }
        await jobRunner.flushCompletedReceipts(client).catch(() => {});
        await syncDriveCredentialsFromCms().catch(() => {});
        if (!queueSnapshotSynced) {
          const cmsJobsSnapshot = queueSnapshot && Array.isArray(queueSnapshot.jobs)
            ? { ...queueSnapshot, jobs: queueSnapshot.jobs.filter(j => !String(j.jobId || '').startsWith('drv_')) }
            : queueSnapshot;
          if (cmsJobsSnapshot?.jobs?.length) {
            // Retry on a later heartbeat until it lands: marking it
            // synced before the attempt meant a CMS outage at startup
            // silently dropped the queue snapshot forever.
            const res = await syncQueueToCms(client, cmsJobsSnapshot).catch(() => null);
            if (res && res.failed === 0) queueSnapshotSynced = true;
            else throttledPostSyncWarn('Could not sync the local queue snapshot to CMS; will retry on a later heartbeat');
          } else {
            queueSnapshotSynced = true;
          }
        }
      })
      .finally(() => {
        postHeartbeatSyncBusy = false;
      });
  };

  const heartbeat = async () => {
    if (heartbeatBusy || stopping) return;
    heartbeatBusy = true;
    try {
      // `current` is kept fresh by executeJob's onBusy on every report(),
      // so the heartbeat carries the live stage/%/detail to the CMS.
      const active = config.readActiveJob();
      const jobId = current?.jobId || active?.jobId || '';
      const progress = current?.stage ? current : jobId
        ? jobRunner.readProgressCheckpoint(config.workDir(jobId))
        : null;
      // Queue snapshot: refresh when the active job changes or every
      // 15th heartbeat, and carry it on the heartbeat.
      heartbeatCount += 1;
      if (!queueSnapshot || jobId !== queueSnapshotJobId || heartbeatCount % 15 === 0) {
        refreshQueueSnapshot(jobId, active?.attempt);
      }
      const driveJob = active?.driveClaim && active.jobId === jobId ? active.payload : null;
      const effectiveProgress = progress || (driveJob ? { stage: 'Drive', progress: 0, detail: '' } : null);
      const reportedQueue = driveJob ? { ...queueSnapshot, active: {
        jobId, title: driveJob.title, channel: driveJob.channel?.name || driveJob.drive?.channelName,
        channelId: driveJob.drive?.channelId || '',
        channelFolderId: driveJob.drive?.channelFolderId, taskId: driveJob.taskId,
        attempt: active?.attempt || 1,
        stage: effectiveProgress?.stage || 'Drive',
        progress: effectiveProgress?.progress ?? 0,
        detail: effectiveProgress?.detail || ''
      } } : queueSnapshot;
      const includeHbLogs = Boolean(jobId && (active?.driveClaim || String(jobId).startsWith('drv_')));
      const hbLogCount = cmsWasOffline ? log.RING_SIZE : 50;
      // CMS reconnect fix (Dec 3, 2026): for a Drive job the heartbeat
      // is the ONLY CMS channel (/progress and /sync 404 for drv_ ids),
      // so drain its durable outbox here, in order, ahead of the
      // in-memory ring lines — a restart or outage replays the trail
      // instead of dropping it. CMS jobs keep the /progress replay in
      // schedulePostHeartbeatSync; their outbox is never acked here.
      const isDriveJob = Boolean(driveJob);
      const driveOutboxEvents = (jobId && isDriveJob) ? jobRunner.readProgressOutbox(config.workDir(jobId)) : [];
      const hbLogs = includeHbLogs
        ? buildHeartbeatLogs({ ringLines: log.recentLines(hbLogCount), outboxEvents: driveOutboxEvents, limit: hbLogCount })
        : { lines: [], deliveredEventIds: [] };
      const gitMeta = repoUpdater ? repoUpdater.getMeta() : { branch: '', commit: '' };
      const response = await performHeartbeat(
        client,
        heartbeatInfo(jobId, effectiveProgress, reportedQueue, {
          logs: includeHbLogs ? hbLogs.lines : null,
          activePayload: driveJob || (active?.jobId === jobId ? active.payload : null),
          gitBranch: gitMeta.branch,
          gitCommit: gitMeta.commit,
          pollState: {
            claimsPaused,
            lastPollAttemptAt,
            lastPollSuccessAt,
            pollFailures,
            active: lastActiveState
          },
          supabaseState: {
            enabled: args['no-supabase-queue'] !== true && supabaseQueueClient.isConfigured(config),
            lastClaimAt: lastSbClaimAt,
            lastError: lastSbError,
            claimsPaused,
            transport: lastSbTransport
          }
        }),
        { isStopping: () => stopping, signal: abort.signal }
      );
      if (response.agentId && saved.agentId && response.agentId !== saved.agentId) {
        fatal = new Error('Worker identity mismatch on heartbeat. Check the paired configuration.');
        abort.abort();
        return;
      }
      try {
        if (daemonIdentity.syncWorkerName(config, saved, response, Boolean(jobId || current || drivePassRunning || config.readActiveJob()))) {
          driveCandidate = null;
          nextIdleScanAt = 0;
          log.info('Updated worker display name from paired CMS heartbeat');
        }
      } catch { log.warn('Could not synchronize paired worker name. Check the saved config.'); }
      if (!identitySaved && identityFile) {
        try {
          daemonIdentity.remember(identityFile, config, saved, inboxRoot);
          identitySaved = true;
        } catch { log.warn('Unable to persist the daemon identity for VM recovery'); }
      }
      // The heartbeat landed: acknowledge exactly the outbox events it
      // carried, so they are never re-sent — and a failed heartbeat
      // leaves them queued for the next attempt.
      if (jobId && hbLogs.deliveredEventIds.length) {
        try { jobRunner.acknowledgeProgressOutbox(config.workDir(jobId), hbLogs.deliveredEventIds); } catch { /* ack is best-effort */ }
      }
      heartbeatFailures = 0;
      if (cmsWasOffline) {
        cmsWasOffline = false;
        pollRetryWake?.abort();
        // Honest wording (Dec 3, 2026): the old line claimed the sync
        // had landed, but for drv_ jobs the /sync it triggers 404s and
        // the error was swallowed — the CMS never saw it. The heartbeat
        // itself is the delivery here; the post-heartbeat sync below
        // logs its own outcome separately.
        if (jobId) log.info(`CMS reconnected; replayed ${driveOutboxEvents.length} queued progress event(s) and buffered logs for ${jobId} on the heartbeat`);
        else log.info('CMS reconnected');
      }
      if (response.updateRequest) {
        repoUpdater.queue(response.updateRequest).catch(error => log.warn('Update acknowledgement failed: ' + error.message));
      }
      if (response.supabaseQueue) {
        try { supabaseQueueClient.syncFromHeartbeat(config, response.supabaseQueue); }
        catch { /* non-fatal */ }
      }
      if (response.resumeClaimsRequest?.id) {
        pendingResumeClaimsReqId = String(response.resumeClaimsRequest.id);
        resetCmsBreaker();
        pollFailures = 0;
        log.info(`CMS requested resume-claims (${pendingResumeClaimsReqId}); waking poll loop`);
        pollRetryWake?.abort();
      } else if (pollFailures > 0 || (!current && !config.readActiveJob() && (Date.now() - lastPollAttemptAt) > 35_000)) {
        resetCmsBreaker();
        pollRetryWake?.abort();
      }
      schedulePostHeartbeatSync(response, active, jobId);
      if (response.active === false) {
        if (lastActiveState !== false || inactiveWarnTick % 15 === 0) {
          log.warn('This worker is paired but not selected on the CMS. Select it or switch to Distributed Pool in Muse agents.');
        }
        inactiveWarnTick += 1;
      } else {
        inactiveWarnTick = 0;
      }
      lastActiveState = response.active;
    } catch (error) {
      if (error.status === 401) {
        fatal = new Error('This worker credential was revoked or replaced on the CMS. Run "node muse-agent.js pair" with a fresh code (and --expect "<worker name>").');
        abort.abort();
      } else {
        cmsWasOffline = true;
        heartbeatFailures += 1;
        const nowMs = Date.now();
        if (heartbeatFailures === 1 || nowMs - lastHeartbeatFailLogAt >= 60000) {
          lastHeartbeatFailLogAt = nowMs;
          log.warn(`Heartbeat failed (${heartbeatFailures} consecutive; CMS queue invisible, not empty — job and saved state unaffected, progress replays on reconnect): ` + error.message);
        }
        // CMS reconnect fix (Dec 3, 2026), backoff Dec 30: probe again
        // while offline so recovery (and outbox replay) is noticed
        // promptly, but 5s doubling to a 60s jittered cap instead of a
        // fixed 5s hammer for a hours-long tunnel outage. One
        // outstanding timer only; heartbeatBusy prevents overlap, and
        // the circuit breaker fail-fasts most of these anyway.
        if (!offlineProbeTimer && !stopping) {
          const probeDelay = retryDelayMs(heartbeatFailures - 1, {
            baseMs: CMS_OFFLINE_PROBE_MS, maxMs: 60000, random: Math.random
          });
          offlineProbeTimer = setTimeout(() => {
            offlineProbeTimer = null;
            heartbeat();
          }, probeDelay);
          offlineProbeTimer.unref?.();
        }
      }
    } finally {
      heartbeatBusy = false;
    }
  };

  // CMS reconnect fix (Dec 3, 2026): force an out-of-band heartbeat at
  // once — used when a job is (re)started, so the CMS shows the worker
  // connected with that job immediately instead of on the next 20s
  // tick. Guarded by heartbeatBusy/stopping inside heartbeat().
  const requestImmediateHeartbeat = () => { if (!stopping) heartbeat(); };

  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    clearInterval(timer);
    clearInterval(watchdogTimer);
    if (drivePassTimer) clearInterval(drivePassTimer);
    if (offlineProbeTimer) clearTimeout(offlineProbeTimer);
    abort.abort();
    stopInbox?.();
    if (current?.jobId) {
      // Never fail the job or clear the resume marker on shutdown: a SIGTERM
      // from a VM reboot (or an operator restart) must leave the job
      // resumable — the next start re-attaches to its checkpoints and
      // continues. Failing here used to destroy the resume on every reboot.
      log.info(`Worker stopping with job ${current.jobId} in flight; saved work retained for resume`);
    }
    releaseLock();
  };

  const interrupt = () => {
    shutdown();
    process.exit(0);
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);

  repoUpdater = createRepoUpdateCoordinator({
    repoRoot: __dirname,
    client,
    isBusy: () => Boolean(current || config.readActiveJob()),
    priorityWhileBusy: () => process.env.MUSE_UPDATE_PRIORITY !== 'wait_idle',
    logger: log,
    onRestart: () => {
      log.info('Restarting Muse daemon onto pulled commits (in-flight job checkpoints retained for resume)...');
      shutdown();
      restartRequested = !once;
    }
  });
  await repoUpdater.refreshMeta();
  // Priority #1: always check for and pull the latest repo BEFORE resuming
  // pending jobs or claiming new work.
  if (!once && process.env.MUSE_AUTO_UPDATE !== '0') {
    await repoUpdater.checkAndApplyAutoUpdate({
      branch: repoUpdater.getMeta().branch || 'main',
      force: true
    }).catch(() => {});
    if (stopping || restartRequested) {
      shutdown();
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', interrupt);
      return restartRequested;
    }
  }

  log.info(`Muse worker ${VERSION} starting for "${saved.agentName || 'Muse agent'}" at ${config.cmsUrl(saved)}`);
  timer = setInterval(() => { heartbeat(); }, heartbeatMs);
  timer.unref?.();
  // Timer-driven Drive fallback (Dec 7, 2026): the CMS can 502 for
  // hours while the poll loop keeps failing, and the Drive queue must
  // be tried on its own clock — not only after CMS poll failures.
  // The pass AWAITS the candidate scan (no fire-and-forget first-call
  // no-op) and runs only while idle, so it never steals a live job's
  // slot. Interval: MUSE_DRIVE_PASS_INTERVAL_MS, default 5 min,
  // floored at 60s. Disabled with --no-drive-fallback or --once.
  if (!once && args['no-drive-fallback'] !== true) {
    const drivePassIntervalMs = Math.max(30_000, Number(process.env.MUSE_DRIVE_PASS_INTERVAL_MS) || 60 * 1000);
    drivePassTimer = setInterval(() => {
      if (stopping || current || drivePassRunning) return;
      // The timer may warm a scan and wake the poll loop. Only the loop
      // can claim. Otherwise jobs/next and a timer claim can both succeed.
      if (claimsPaused || lastActiveState === false || config.readActiveJob()) return;
      if (args['no-supabase-queue'] !== true && supabaseQueueClient.isConfigured(config) && process.env.MUSE_ALLOW_SHEETS_FALLBACK !== '1') {
        pollRetryWake?.abort();
        return;
      }
      if (!driveScan && !driveCandidate && Date.now() >= nextIdleScanAt && process.env.MUSE_AUTO_DRIVE_QUEUE !== '0') startDriveScan();
      pollRetryWake?.abort();
    }, drivePassIntervalMs);
    drivePassTimer.unref?.();
  }
  // Continuous CMS connection & poll watchdog: detects recovered CMS connections
  // immediately and restarts if an idle poll loop wedges >120s.
  const WATCHDOG_MS = Math.max(5000, Number(process.env.MUSE_WATCHDOG_MS) || 10000);
  const IDLE_STALL_RESTART_MS = Math.max(60000, Number(process.env.MUSE_IDLE_STALL_RESTART_MS) || 120000);
  watchdogTimer = setInterval(async () => {
    if (stopping || once) return;
    // Watchdog idle fix (Dec 7, 2026 — VE016): "idle" is a multi-signal
    // decision now (see lib/watchdogIdle.js). The old two-flag test
    // restarted the daemon mid-upload because the poll loop had been
    // blocked inside the job for 30 minutes and the flags disagreed
    // with reality during delivery. A job that wrote progress minutes
    // ago is alive, whatever the flags say — and a restart while claims
    // are paused cannot help, so it is refused as well.
    const isIdle = isWatchdogIdle({
      current,
      activeJob: config.readActiveJob(),
      // A running Drive scan is loop activity too: scans precede the
      // poll attempt and can take minutes on a flapping network.
      drivePassRunning: drivePassRunning || Boolean(driveScan),
      claimsPaused,
      workRoot: config.WORK_ROOT,
      loopBusySinceMs,
    });
    const pollAgeMs = Date.now() - Math.max(lastPollAttemptAt, lastPollSuccessAt, daemonStartedAt);
    if (cmsWasOffline || (isIdle && pollAgeMs > 30_000)) {
      const probe = typeof client.probeHealth === 'function'
        ? await client.probeHealth().catch(() => ({ ok: false }))
        : { ok: false };
      // Wake first, restart only on proof of wedge (Dec 14, 2026):
      // a healthy idle loop sleeping in CMS-failure backoff or
      // scanning Drive is not stalled, and restarting it every
      // ~5 minutes only churns claims, media checkpoints and pool.
      const action = decideWatchdogAction({
        isIdle,
        cmsWasOffline,
        probeOk: Boolean(probe.ok),
        pollAgeMs,
        stallMs: IDLE_STALL_RESTART_MS,
        nowMs: Date.now(),
        lastPollAttemptAt,
        lastWakeAt: watchdogWakeAt,
        wakePollAttemptAt: watchdogWakePollAt,
      });
      if (action === 'online') {
        log.info('[watchdog] CMS connection detected online; waking heartbeat & poll loop');
        cmsWasOffline = false;
        pollFailures = 0;
        requestImmediateHeartbeat();
        pollRetryWake?.abort();
      } else if (action === 'wake') {
        watchdogWakeAt = Date.now();
        watchdogWakePollAt = lastPollAttemptAt;
        pollRetryWake?.abort();
      } else if (action === 'restart') {
        log.warn(`[watchdog] Idle poll loop wedged for ${Math.round(pollAgeMs / 1000)}s despite wake; restarting cleanly to resume claims`);
        shutdown();
        restartRequested = true;
      }
    }
  }, WATCHDOG_MS);
  watchdogTimer.unref?.();
  await heartbeat();
  if (fatal) {
    shutdown();
    throw fatal;
  }



  // A saved job no longer waits on the CMS: resumeActiveJob probes twice
  // and then runs locally from the saved checkpoint if the CMS is
  // unreachable (see lib/jobRunner.js resumeActiveJob). Deferred now means
  // only that the resume was aborted — the marker is kept and the poll
  // loop below re-attempts it. Only a 401 is fatal — any other throw
  // defers instead of killing the daemon on boot.
  let resumed = null;
  try {
    resumed = await jobRunner.resumeActiveJob({
      client,
      signal: abort.signal,
      onBusy: (jobId, stage, progress, detail) => { current = { jobId, stage, progress, detail }; },
      // CMS reconnect fix (Dec 3, 2026): the resumed job announces
      // itself on an immediate heartbeat instead of the next 20s tick.
      onResumed: () => requestImmediateHeartbeat()
    });
  } catch (error) {
    if (error.status === 401) {
      fatal = new Error('This worker credential was revoked. Run "node muse-agent.js pair".');
      throw fatal;
    }
    const savedJob = config.readActiveJob();
    log.warn(`Saved-job resume probe failed at startup (${error.message}); daemon keeps polling and will resume it locally`);
    resumed = { deferred: true, jobId: savedJob?.jobId };
  }
  if (resumed?.supabaseResume) {
    // Supabase-sourced saved job: no CMS probe (it 404s and looped
    // ~40 min on PM001). The poll loop reclaims it via Supabase.
    log.info(`Saved job ${resumed.jobId} is Supabase-sourced; reclaiming via Supabase queue from checkpoint`);
    current = null;
  } else if (resumed?.skipped) {
    // Another executor owns the saved job (e.g. an external runner, or a
    // previous daemon that is still alive). Not settled — the owner will
    // clear the marker when it finishes, and the poll loop below keeps
    // re-attempting the resume until then.
    log.warn(`Resume of saved job ${resumed.jobId} skipped: already running under pid ${resumed.executorPid}; daemon keeps polling and will resume it locally once the owner settles it`);
  } else if (resumed?.deferred) {
    log.warn(`Resume of saved job ${resumed.jobId} deferred (${resumed.error || 'aborted'}); daemon keeps polling and will resume it locally`);
  } else if (resumed) {
    log.info(`Saved job ${resumed.ok ? 'delivered' : 'settled without delivery'}`);
    current = null;
  }


  // Exponential backoff state for the two polling paths. Both reset on
  // success, so a brief blip costs seconds and a hours-long outage
  // settles at one probe a minute instead of hammering a down CMS.
  const retryOptions = cmsRetryOptions();
  let resumeFailures = 0;

  while (!stopping) {
    if (fatal) break;
    clearLoopBusy();

    // One video at a time: while a Drive pass is executing a job, the
    // poll loop neither resumes the saved job nor claims a CMS job.
    if (drivePassRunning) {
      await sleep(pollMs, abort.signal);
      continue;
    }

    // Never claim a new job while a saved job is still owed a resume:
    // the previous run may have failed to report its failure to a down
    // CMS, so the marker is still there and the job must be re-attached
    // (executeJob reuses its checkpoints) before anything new is claimed.
    const activeMarker = config.readActiveJob();
    // Supabase-sourced marker + Supabase queue configured: do NOT enter
    // the CMS resume loop — fall through to claimNext({preferJobId})
    // below, which reclaims the lease and resumes from checkpoints.
    const supabaseResumePending = Boolean(activeMarker?.supabaseClaim)
      && args['no-supabase-queue'] !== true
      && supabaseQueueClient.resolveSupabaseQueueConfig(config).enabled;
    if (activeMarker && !supabaseResumePending) {
      let retry = null;
      try {
        // Two probes per iteration, then resumeActiveJob runs the saved
        // job locally if the CMS is still unreachable — a down CMS must
        // never idle a job whose work is all on disk.
        retry = await jobRunner.resumeActiveJob({
          client,
          signal: abort.signal,
          maxAttempts: 2,
          onBusy: (jobId, stage, progress, detail) => { current = { jobId, stage, progress, detail }; },
          // CMS reconnect fix (Dec 3, 2026): see the startup resume
          // above — a resumed job announces itself at once.
          onResumed: () => requestImmediateHeartbeat()
        });
      } catch (error) {
        if (error.status === 401) {
          fatal = new Error('This worker credential was revoked. Run "node muse-agent.js pair".');
          abort.abort();
          break;
        }
        resumeFailures += 1;
        const delay = retryDelayMs(resumeFailures - 1, { baseMs: pollMs, maxMs: retryOptions.maxMs });
        log.warn(`Saved-job resume probe failed (attempt ${resumeFailures}, ${error.message}); retrying in ${Math.round(delay / 1000)}s — saved work retained`);
        await sleep(delay, abort.signal);
        continue;
      }
      if (retry?.skipped) {
        // The saved job is owned by a live executor elsewhere; back off
        // and re-attempt. Never log this as settled — the job is running,
        // just not here.
        resumeFailures += 1;
        const delay = retryDelayMs(resumeFailures - 1, { baseMs: pollMs, maxMs: retryOptions.maxMs });
        log.warn(`Saved-job resume skipped for job ${retry.jobId} (already running under pid ${retry.executorPid}); re-attempting in ${Math.round(delay / 1000)}s — saved work retained`);
        await sleep(delay, abort.signal);
        continue;
      }
      if (retry?.supabaseResume) {
        // Supabase queue not configured right now: wait for it instead
        // of probing the CMS (which has no record of this job).
        resumeFailures += 1;
        const delay = retryDelayMs(resumeFailures - 1, { baseMs: pollMs, maxMs: retryOptions.maxMs });
        log.warn(`Saved job ${retry.jobId} is Supabase-sourced but the Supabase queue is not configured; waiting ${Math.round(delay / 1000)}s — saved work retained`);
        await sleep(delay, abort.signal);
        continue;
      }
      if (retry?.deferred) {
        resumeFailures += 1;
        if (jobRunner.deferUnreadableClaim(retry, resumeFailures)) {
          log.warn(`Preserved ${retry.jobId} for Sheet recovery after ${resumeFailures} failed reads. Checking other channels.`);
          current = null;
          resumeFailures = 0;
          continue;
        }
        const delay = retryDelayMs(resumeFailures - 1, { baseMs: pollMs, maxMs: retryOptions.maxMs });
        log.warn(`Saved-job resume deferred for job ${retry.jobId} (${retry.error || 'aborted'}); re-attempting in ${Math.round(delay / 1000)}s — saved work retained`);
        await sleep(delay, abort.signal);
        continue;
      }
      resumeFailures = 0;
      if (retry) {
        log.info(`Saved job ${retry.ok ? 'delivered' : 'settled without delivery'}`);
        current = null;
        continue;
      }
      // retry === null: the marker was cleared (409 / no checkpoint) —
      // fall through to normal queue polling below.
    }

    if (repoUpdater) {
      await repoUpdater.flushPending();
      if (stopping || abort.signal.aborted) break;
      if (!once) {
        await repoUpdater.checkAndApplyAutoUpdate({
          branch: repoUpdater.getMeta().branch || 'main',
          minIntervalMs: Math.max(60_000, Number(process.env.MUSE_AUTO_UPDATE_INTERVAL_MS) || 5 * 60 * 1000)
        }).catch(() => {});
        if (stopping || abort.signal.aborted) break;
      }
    }

    // Finished-master Drive delivery recovery (TC006 / TC028 / VE011):
    // uploading an already-rendered video.mp4 requires zero Muse inference,
    // so finish and replay completed deliveries even while claimsPaused is true.
    if (!once && args['no-drive-fallback'] !== true && Date.now() - lastFinishedDeliveryAt >= 60_000) {
      lastFinishedDeliveryAt = Date.now();
      markLoopBusy('DeliveryRecovery');
      void jobRunner.flushCompletedReceipts(client).catch(() => {});
      let orphans = jobRunner.findOrphanedDriveDeliveries(config.WORK_ROOT);
      // Receipt reconciliation FIRST (Dec 18, 2026): masters already
      // in Drive (exact name+size, or sheet row COMPLETED/PUBLISHED
      // with a Drive link) adopt their receipt locally and stop
      // being listed every cycle. Only genuinely undelivered
      // masters go to the claim+upload pass below.
      if (orphans.length > 0) {
        try {
          const savedCreds = driveClient.loadSavedDriveConfig();
          if (savedCreds?.clientId && savedCreds?.clientSecret && savedCreds?.refreshToken) {
            const recDrive = driveClient.createDriveClient(savedCreds);
            const rec = await jobRunner.reconcileOrphanReceipts(recDrive, config.WORK_ROOT, orphans, {
              channelDefaults: savedCreds.channelDefaults || []
            });
            if (rec.adopted.length > 0) {
              log.info(`[DeliveryRecovery] Receipt reconciliation adopted ${rec.adopted.length} Drive receipt(s): ${rec.adopted.map(a => `${a.jobId} (${a.taskId})`).join('; ')}`);
              orphans = jobRunner.findOrphanedDriveDeliveries(config.WORK_ROOT);
            }
            for (const p of rec.parked) {
              log.info(`[DeliveryRecovery] ${p.jobId} (${p.taskId || '?'}) parked: ${p.reason}; next retry next recovery cycle`);
            }
          } else {
            log.warn('[DeliveryRecovery] No saved Drive credentials — receipt reconciliation skipped, orphan upload pass still runs');
          }
        } catch (err) {
          log.warn(`[DeliveryRecovery] Receipt reconciliation failed (${err.message}); orphan upload pass still runs, retry next cycle`);
        }
      }
      let deliveredAny = false;
      for (const orphan of orphans) {
        if (stopping || abort.signal.aborted) break;
        // Supabase-sourced finished masters (Dec 28 PM001): no sheet
        // row exists for the claim pass below, so deliver directly
        // from the drive-job identity, first, before any new claim.
        // Transient failure parks with backoff inside the runner.
        if (orphan.source === 'supabase' && orphan.channelFolderId) {
          try {
            const savedCreds = driveClient.loadSavedDriveConfig();
            if (savedCreds?.clientId && savedCreds?.clientSecret && savedCreds?.refreshToken) {
              log.info(`[DeliveryRecovery] Delivering stranded Supabase master ${orphan.jobId} (${orphan.taskId || '?'}) "${orphan.title || ''}" directly to Google Drive`);
              current = { jobId: orphan.jobId, stage: 'Drive', progress: 99, detail: 'Delivering finished master to Google Drive' };
              const activeClaim = config.readActiveJob();
              const res = await supabaseJobRunner.deliverOrphanedSupabaseMaster({
                drive: driveClient.createDriveClient(savedCreds),
                jobId: orphan.jobId,
                leaseToken: activeClaim?.jobId === orphan.jobId ? (activeClaim.supabaseClaim?.leaseToken || '') : '',
                signal: abort.signal
              });
              if (res?.ok) deliveredAny = true;
            } else {
              log.warn(`[DeliveryRecovery] No saved Drive credentials — Supabase master ${orphan.jobId} delivery deferred, retry next cycle`);
            }
          } catch (err) {
            log.warn(`[DeliveryRecovery] Supabase master delivery failed for ${orphan.jobId}: ${err.message}; parked for persistent retry`);
          } finally {
            current = null;
          }
          continue;
        }
        if (!String(orphan.jobId || '').startsWith('drv_') && orphan.hasJobPayload) {
          log.info(`[DeliveryRecovery] Delivering finished master ${orphan.jobId}${orphan.taskId ? ` (${orphan.taskId})` : ''} "${orphan.title || ''}" directly to Google Drive`);
          try {
            current = { jobId: orphan.jobId, stage: 'Drive', progress: 99, detail: 'Delivering finished master to Google Drive' };
            const res = await jobRunner.deliverParkedMaster({ client, jobId: orphan.jobId, signal: abort.signal });
            if (res?.ok) deliveredAny = true;
          } catch (err) {
            if (err?.status === 401) {
              fatal = new Error('This worker credential was revoked. Run "node muse-agent.js pair".');
              abort.abort();
              break;
            }
            log.warn(`[DeliveryRecovery] Delivery recovery failed for ${orphan.jobId}: ${err.message}`);
          } finally {
            current = null;
          }
        }
      }
      if (stopping || abort.signal.aborted) break;
      const drvOrphans = orphans.filter(o => o.source !== 'supabase'
        && (String(o.jobId || '').startsWith('drv_') || !o.hasJobPayload));
      if (drvOrphans.length > 0) {
        const orphanWork = autocontinue.orderStuckWork({ orphans: drvOrphans, stuckJobs: [] });
        log.info(`[DeliveryRecovery] ${orphanWork.total} Drive master(s) awaiting upload/receipt: ${orphanWork.items.map(i => `${i.taskId || i.jobId} "${i.title || ''}"`).join('; ')}`);
        const ranOrphanDrive = await tryDriveCloudQueuePass('Deliver orphaned Drive master', {
          awaitScan: true,
          preferTaskIds: orphanWork.taskIds,
          preferTitles: orphanWork.titles,
          onlyPreferred: true,
          onlyExistingMaster: true
        });
        if (ranOrphanDrive) deliveredAny = true;
        else {
          log.info(`[DeliveryRecovery] Orphan upload attempt did not run this cycle for ${orphanWork.items.map(i => i.taskId || i.jobId).join(', ')} — row not claimable (closed/max-attempts/live-held) or scan found no candidate; masters preserved, retry next recovery cycle (60s), never abandoned`);
        }
      }
      if (deliveredAny) continue;
    }

    clearLoopBusy();
    // A fresh pool heartbeat or real answer also grants readiness without
    // invoking the probe callback. Mirror the actual result in both paths.
    claimsPaused = !await refreshInboxHealth();
    if (claimsPaused) {
      if (once) break;
      await sleep(pollMs, abort.signal);
      continue;
    }
    if (abort.signal.aborted) break;
    // Autocontinue stuck work (Dec 8, 2026 — VE010): before ANY new
    // claim, stuck work gets first shot, in priority order — (a)
    // finished masters with no delivery receipt (orphans), then (b)
    // in-progress jobs with verified local checkpoints but no live
    // claim (expired lease / cleared marker / lease-lost tombstone
    // with adoptable checkpoints). The Drive pass re-claims the
    // stuck title (strict claim + checkpoint adoption, never a
    // restart from scratch) and only then is fresh work considered.
    // A stuck job is never silently skipped in favour of a fresh
    // one. Throttled to once a minute so a quota-parked or
    // unclaimable stuck job cannot spam Drive scans on every 3s
    // poll tick; the active job itself is never treated as stuck.
    if (!once && args['no-drive-fallback'] !== true
      && Date.now() - lastStuckDivertAt >= 60_000) {
      const activeIds = new Set(
        [current?.jobId, config.readActiveJob()?.jobId].filter(Boolean)
      );
      // Bound the scan itself to once a minute even when nothing is
      // stuck (previously a clean scan repeated every poll tick).
      lastStuckDivertAt = Date.now();
      const orphans = jobRunner.findOrphanedDriveDeliveries(config.WORK_ROOT);
      const stuckJobs = refreshStuckJobs(activeIds);
      // Supabase stuck jobs (q_*) have no sheet row: the Drive
      // onlyPreferred pass can NEVER claim them (BF011 spun here
      // every minute). They resume via claimNext preferJobId below;
      // only Drive/sheet stuck work goes to the Drive pass. Finished
      // Supabase masters are DeliveryRecovery's direct lane.
      const sbStuck = autocontinue.orderSupabaseResumeCandidates(stuckJobs, { triedAtByJobId: new Map(), retryMs: 1 });
      const driveStuckWork = autocontinue.orderStuckWork({
        orphans: orphans.filter(o => o.source !== 'supabase'),
        stuckJobs: stuckJobs.filter(j => !autocontinue.isSupabaseStuckJob(j))
      });
      if (sbStuck.length > 0) {
        log.info(`[Autocontinue] ${sbStuck.length} stuck Supabase job(s) resume via backend preferJobId (not the Drive pass): ${sbStuck.map(j => `${j.taskId || j.jobId} ${j.progress}% "${j.title || ''}"`).join('; ')}`);
      }
      if (driveStuckWork.total > 0) {
        markLoopBusy('Autocontinue');
        log.info(`[Autocontinue] ${driveStuckWork.total} stuck Drive job(s) before any new claim: ${driveStuckWork.items.map(i => `${i.kind} ${i.taskId || i.jobId} "${i.title || ''}"`).join('; ')}`);
        const ranDrive = await tryDriveCloudQueuePass('Autocontinue stuck work', { preferTaskIds: driveStuckWork.taskIds, preferTitles: driveStuckWork.titles, onlyPreferred: true });
        clearLoopBusy();
        if (ranDrive) {
          if (once) break;
          continue;
        }
      }
    }
    // Direct Supabase Queue (laptop-off ready, 0 Google Sheets reads, fair scheduling):
    // When configured (via env or auto-synced CMS heartbeat), claim straight from Supabase
    // before touching CMS /jobs/next or Google Sheets.
    const sbCfg = args['no-supabase-queue'] !== true ? supabaseQueueClient.resolveSupabaseQueueConfig(config) : { enabled: false };
    if (sbCfg.enabled) {
      let sbClient;
      let sbRes;
      let sbPrefer = null;
      let sbCandidateCount = 0;
      try {
        sbClient = supabaseQueueClient.createSupabaseQueueClient({
          functionUrl: sbCfg.functionUrl,
          publishableKey: sbCfg.publishableKey,
          token: workerToken || saved.token,
          relayUrl: cmsBaseUrl ? `${cmsBaseUrl}${sbCfg.relayPath || '/api/muse/agent/supabase-queue'}` : ''
        });
        const gitMeta = repoUpdater ? repoUpdater.getMeta() : { branch: '', commit: '' };
        const activeLocal = config.readActiveJob();
        // Resume preference: the active-job marker first; without a
        // marker, the most-progressed stuck local Supabase job with
        // verified checkpoints (BF011 shape — marker gone, work on
        // disk). Finished masters already had their lane above, so
        // this never jumps a delivery. One job, backend lease
        // fencing governs: preferJobId only asks, the backend
        // re-leases or it does not.
        const sbCandidates = autocontinue.orderSupabaseResumeCandidates(
          refreshStuckJobs(new Set([current?.jobId, activeLocal?.jobId].filter(Boolean))),
          { excludeJobIds: new Set([activeLocal?.jobId].filter(Boolean)), triedAtByJobId: sbPreferTriedAt }
        );
        sbCandidateCount = sbCandidates.length;
        sbPrefer = activeLocal?.supabaseClaim?.jobId
          ? { jobId: activeLocal.supabaseClaim.jobId, taskId: activeLocal.taskId || '', fromMarker: true }
          : (sbCandidates[0] || null);
        if (sbPrefer && !sbPrefer.fromMarker
          && Date.now() - (sbPreferLogAt.get(sbPrefer.jobId) || 0) >= 60_000) {
          // Once a minute per job: claim retries during a transport
          // outage must not repeat this line every few seconds.
          sbPreferLogAt.set(sbPrefer.jobId, Date.now());
          log.info(`[SupabaseQueue] Preferring stuck local job ${sbPrefer.taskId || sbPrefer.jobId} (${sbPrefer.jobId}, ${sbPrefer.progress}%, ${sbPrefer.mediaShots} verified shots, last active ${sbPrefer.updatedAt || 'unknown'}) for resume via preferJobId — no active-job marker`);
        }
        lastPollAttemptAt = Date.now();
        sbRes = await sbClient.claimNext({
          leaseSeconds: Math.max(120, Math.min(3600, Number(process.env.MUSE_SUPABASE_LEASE_SECONDS) || 1800)),
          preferJobId: sbPrefer?.jobId || null,
          pollState: {
            claimsPaused,
            lastPollAttemptAt,
            lastPollSuccessAt,
            pollFailures,
            gitBranch: gitMeta.branch,
            gitCommit: gitMeta.commit
          }
        });
        lastPollSuccessAt = Date.now();
        lastSbClaimAt = lastPollSuccessAt;
        lastSbError = '';
        lastSbTransport = sbClient.getLastTransport ? sbClient.getLastTransport() : '';
        pollFailures = 0;
      } catch (sbErr) {
        lastSbError = String(sbErr?.message || sbErr).slice(0, 240);
        if (sbErr.status === 401) {
          fatal = new Error('This worker credential was revoked on Supabase queue. Run "node muse-agent.js pair".');
          abort.abort();
          break;
        }
        pollFailures += 1;
        const delay = retryDelayMs(pollFailures - 1, { baseMs: Math.max(5000, pollMs), maxMs: 60000, random: Math.random });
        log.warn(`[SupabaseQueue] Claim failed — backend queue invisible (not empty) (attempt ${pollFailures}: ${sbErr.message}); retrying in ${Math.round(delay / 1000)}s`);
        await sleep(delay, abort.signal);
        continue;
      }

      if (sbPrefer && !sbPrefer.fromMarker && sbRes?.job?.id !== sbPrefer.jobId) {
        // Preferred job was not re-leased: rotate so the next claim
        // tries the next stuck candidate (then fresh work), and
        // retry this one after the rotation window — never spin on
        // one unclaimable preference.
        sbPreferTriedAt.set(sbPrefer.jobId, Date.now());
      }
      if (!sbRes?.job && Date.now() - lastSbNoJobLogAt >= 60_000) {
        lastSbNoJobLogAt = Date.now();
        const backendReason = [sbRes?.reason, sbRes?.message, sbRes?.status, sbRes?.queueState]
          .map(v => String(v || '').trim()).filter(Boolean).join(' / ');
        const retryMin = Math.round(autocontinue.SUPABASE_PREFER_RETRY_MS_DEFAULT / 60000);
        if (sbPrefer) {
          log.warn(`[SupabaseQueue] Backend returned no job: preferred stuck job ${sbPrefer.taskId || sbPrefer.jobId} (${sbPrefer.jobId}) was not re-leased and no other job was returned${backendReason ? ` — backend reason: ${backendReason}` : ' — backend gave no reason field (job may be terminal/max-attempts/leased elsewhere, or the queue is otherwise empty)'}; ${sbPrefer.fromMarker ? 'active-job marker retained, preference retried next claim' : `rotating to the next stuck candidate, this job retried as preference in ${retryMin}m`}, checkpoints preserved`);
        } else if (sbCandidateCount === 0 && sbPreferTriedAt.size > 0) {
          log.warn(`[SupabaseQueue] Backend returned no job and no fresh preference to offer: all stuck Supabase candidates were preferred within the last ${retryMin}m without being re-leased${backendReason ? ` — backend reason: ${backendReason}` : ' — backend gave no reason field'}; claiming fresh work meanwhile, stuck checkpoints preserved`);
        } else {
          log.info(`[SupabaseQueue] Backend returned no job: queue empty or nothing claimable for this worker${backendReason ? ` — backend reason: ${backendReason}` : ' (backend gave no reason field)'}`);
        }
      }
      if (sbRes?.job) {
        stuckScanCache = { at: 0, stuckJobs: [] };
        let savedDrive = driveClient.loadSavedDriveConfig();
        if (!savedDrive.clientId || !savedDrive.refreshToken) {
          await syncDriveCredentialsFromCms({ force: true }).catch(() => {});
          savedDrive = driveClient.loadSavedDriveConfig();
        }
        if (!savedDrive.clientId || !savedDrive.refreshToken) {
          log.warn('[SupabaseQueue] Drive credentials missing on worker; failing job as transient until Drive is connected');
          await sbClient.fail({
            jobId: sbRes.job.id,
            leaseToken: sbRes.job.leaseToken,
            error: 'Drive credentials not connected on worker',
            transient: true,
            retryAfterSeconds: 120
          }).catch(() => {});
          await sleep(15000, abort.signal);
          continue;
        }
        const drive = driveClient.createDriveClient(savedDrive);
        current = { jobId: sbRes.job.id, stage: 'claimed', progress: 0, detail: sbRes.job.title };
        log.info(`[SupabaseQueue] Claimed ${sbRes.job.taskId || sbRes.job.id}: ${sbRes.job.title}${sbRes.recovered ? ' (resumed)' : ''}`);
        try {
          try { runMemoryJanitor({ activeJobIds: [sbRes.job.id] }); } catch { /* never blocks */ }
          const execRes = await supabaseJobRunner.executeSupabaseJob({
            sbClient,
            drive,
            creds: savedDrive,
            remoteJob: sbRes.job,
            workerName: saved.agentName || 'Muse Worker',
            signal: abort.signal,
            leaseSeconds: Math.max(120, Math.min(3600, Number(process.env.MUSE_SUPABASE_LEASE_SECONDS) || 1800)),
            onProgress: (jobObj, detail) => {
              current = { jobId: jobObj.jobId, stage: 'Supabase', progress: Number(String(detail).match(/(\d{1,3})%/)?.[1]) || 0, detail };
            }
          });
          if (execRes.completed) {
            log.info(`[SupabaseQueue] Completed ${sbRes.job.taskId || sbRes.job.id} → Drive ${execRes.completed.fileId}`);
          } else if (execRes.leaseLost) {
            log.warn(`[SupabaseQueue] Lease lost on ${sbRes.job.id}: ${execRes.error}`);
          } else if (!execRes.interrupted) {
            log.warn(`[SupabaseQueue] Failed ${sbRes.job.id} (transient=${execRes.transient}): ${execRes.error}`);
          }
        } finally {
          current = null;
        }
        if (once) break;
        await sleep(Math.max(1000, Number(sbRes.retryAfterMs) || 2000), abort.signal);
        continue;
      }

      if (once) break;
      // Do NOT fall back to scanning Google Sheets when Supabase queue is active
      // unless explicitly opted in (keeps Sheets reads at 0 across the entire fleet).
      if (process.env.MUSE_ALLOW_SHEETS_FALLBACK !== '1') {
        const waitMs = Math.max(3000, Math.min(60000, Number(sbRes?.retryAfterMs) || 20000));
        await sleep(waitMs, abort.signal);
        continue;
      }
    }

    lastPollAttemptAt = Date.now();
    let claim;
    try {
      const ackReqId = pendingResumeClaimsReqId;
      claim = await client.nextJob({ recoverClaim: true, resumeClaimsRequestId: ackReqId });
      if (ackReqId && pendingResumeClaimsReqId === ackReqId) pendingResumeClaimsReqId = '';
      lastPollSuccessAt = Date.now();
      pollFailures = 0;
    } catch (error) {
      if (error.status === 401) {
        fatal = new Error('This worker credential was revoked. Run "node muse-agent.js pair".');
        abort.abort();
        break;
      }
      pollFailures += 1;
      cmsWasOffline = true;
      // First failed poll already means CMS unreachable (cmsWasOffline
      // just set): claim from the sheet now, not after a second failure.
      // Never awaitScan here (Dec 24, 2026 — heartbeat without poll):
      // awaiting a full Drive scan (up to ~180s on a flapping network)
      // inside the single-threaded poll loop starved /jobs/next while
      // the independent heartbeat timer landed in brief CMS up-windows,
      // so every worker looked alive-but-not-polling. Use the cached
      // candidate if one is ready; otherwise the background scan keeps
      // running and the next poll cycle (woken by the Drive-pass timer
      // or a heartbeat reconnect) claims from it. Offline claiming is
      // preserved, just never at the cost of the poll loop.
      if (pollFailures >= 1 && cmsWasOffline && args['no-drive-fallback'] !== true && process.env.MUSE_AUTO_DRIVE_QUEUE !== '0') {
        const ranDrive = await tryDriveCloudQueuePass('CMS offline (Cloud Drive continuation)');
        if (ranDrive) {
          if (once) break;
          continue;
        }
      }
      // One-after-another claiming (Dec 24, 2026): while a Drive scan
      // is still running or a candidate is cached, cap the CMS-retry
      // sleep at 5s — the scan may land a QUEUED candidate seconds
      // into a 60s backoff, and the worker must claim it on the next
      // cycle, not sit idle until the backoff or the 60s Drive timer.
      const driveClaimPending = Boolean(driveScan || driveCandidate);
      const delay = Math.min(
        retryDelayMs(pollFailures - 1, { baseMs: pollMs, maxMs: retryOptions.maxMs, random: Math.random }),
        driveClaimPending ? 5000 : Number.POSITIVE_INFINITY
      );
      log.warn(`Muse job poll failed — CMS queue invisible (not empty); offline/backend claiming continues (attempt ${pollFailures}, ${error.message}); retrying in ${Math.round(delay / 1000)}s`);
      if (cmsWasOffline) {
        pollRetryWake = new AbortController();
        await sleep(delay, AbortSignal.any([abort.signal, pollRetryWake.signal]));
        pollRetryWake = null;
      }
      continue;
    }

    if (!claim.job) {
      const autoDriveQueue = process.env.MUSE_AUTO_DRIVE_QUEUE !== '0' && args['no-drive-fallback'] !== true;
      if (claim.reason === 'idle' && lastActiveState !== false &&
          (args['drive-queue'] === true || claim.driveQueuePending === true || autoDriveQueue)) {
        const idleDriveIntervalMs = claim.driveQueuePending === true ? 10_000 : 30_000;
        const dueForDriveScan = Boolean(driveCandidate) || (Date.now() - lastIdleDrivePassAt >= idleDriveIntervalMs);
        if (dueForDriveScan) {
          lastIdleDrivePassAt = Date.now();
          if (claim.driveQueuePending === true) nextIdleScanAt = 0;
          const ranIdleDrive = await tryDriveCloudQueuePass('CMS queue idle (Drive Cloud Queue)', {
            awaitScan: claim.driveQueuePending === true && !driveScan
          });
          if (ranIdleDrive) {
            if (once) break;
            continue;
          }
        }
      }
      if (once) break;
      if (claim.reason === 'not_active' && claim.message) log.warn(claim.message);
      await sleep(pollMs, abort.signal);
      continue;
    }

    const job = claim.job;
    current = { jobId: job.jobId };
    log.info(`Claimed Muse job ${job.jobId}: ${job.title}`);
    try {
      // Low-memory sweep before the claim resolves (QUEUE + RESILIENCE,
      // Nov 30, 2026): only stale junk goes; the claimed job's files are
      // always protected. Best-effort, never blocks the job.
      try { runMemoryJanitor({ activeJobIds: [job.jobId] }); } catch { /* never blocks the job */ }
      // RESUME RULE (Nov 10, 2026 — BNSF incident): same job ID = same
      // job. A claim is never a fresh run by default: resolveClaim first
      // looks up the existing local work for this job id and delivers or
      // resumes it. Only a job with no local work at all starts fresh.
      const result = await jobRunner.resolveClaim({
        client,
        job,
        attempt: claim.attempt || 1,
        signal: abort.signal,
        onBusy: (jobId, stage, progress, detail) => { current = { jobId, stage, progress, detail }; }
      });
      if (result.decision === 'busy') {
        log.warn(`Job ${job.jobId} not started: ${result.activeJobId} is still active on this worker — one video at a time`);
      } else if (result.abandoned) log.warn(`Job ${job.jobId} is no longer active in the CMS; saved work kept`);
    } catch (error) {
      if (error.status === 401) {
        fatal = new Error('This worker credential was revoked. Run "node muse-agent.js pair".');
        abort.abort();
        break;
      }
      if (abort.signal.aborted) break;
      log.error(`Job ${job.jobId} failed: ${error.message}`);
      try {
        const outcome = await jobRunner.reportExecutionFailure(client, job.jobId, claim.attempt || 1, error, abort.signal);
        if (outcome.deferred) {
          log.warn('CMS delivery or failure report deferred; worker stays active for pool recovery: ' + outcome.error);
          await sleep(pollMs, abort.signal);
        }
      } catch (failError) {
        if (failError.status === 401) {
          fatal = new Error('This worker credential was revoked. Run "node muse-agent.js pair".');
          abort.abort();
          break;
        }
        log.warn(`Could not report failure for ${job.jobId} (${failError.message}); clearing local claim so worker stays free in pool`);
        const active = config.readActiveJob();
        if (active && active.jobId === job.jobId) config.clearActiveJob();
        await sleep(pollMs, abort.signal);
      }
    } finally {
      current = null;
    }
    if (once) break;
  }

  shutdown();
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
  if (fatal) throw fatal;
  return restartRequested;
}

// Keep the foreground launcher alive across repo updates. Service managers
// still own ordinary restarts and observe their child's real exit status.
async function restartUpdatedDaemon(argv = process.argv.slice(1)) {
  if (process.env.INVOCATION_ID) process.exit(0); // shipped systemd units use Restart=always
  const restartCode = 75;
  if (process.env.MUSE_UPDATE_SUPERVISED === '1') process.exit(restartCode);
  const { spawn } = require('node:child_process');
  let code;
  do {
    const child = spawn(process.execPath, argv, {
      stdio: 'inherit', env: { ...process.env, MUSE_UPDATE_SUPERVISED: '1' }
    });
    const stopChild = () => child.kill('SIGTERM');
    process.once('SIGINT', stopChild);
    process.once('SIGTERM', stopChild);
    try {
      code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (status, signal) => resolve(status ?? (signal === 'SIGTERM' ? 0 : 1)));
      });
    } finally {
      process.removeListener('SIGINT', stopChild);
      process.removeListener('SIGTERM', stopChild);
    }
  } while (code === restartCode);
  process.exitCode = code;
}

async function unpairCommand() {
  const saved = config.loadConfig();
  config.clearConfig();
  config.clearActiveJob();
  console.log(JSON.stringify({
    ok: true,
    removedCredential: Boolean(saved.token),
    message: 'The local worker credential was removed. Saved work folders were kept.'
  }, null, 2));
}

async function driveConnectCommand(args) {
  let creds = {};
  if (args['from-cms'] === true) {
    const { client } = requireClient();
    const res = await client.driveCredentials();
    const d = res?.drive || {};
    if (!d.enabled || !d.clientId || !d.clientSecret || !d.refreshToken) {
      throw new Error('Google Drive is not connected in CMS yet. Connect Drive in CMS Tools & settings first, or pass --client-id/--client-secret/--refresh-token.');
    }
    creds = {
      clientId: d.clientId,
      clientSecret: d.clientSecret,
      refreshToken: d.refreshToken,
      rootFolderId: driveClient.extractDriveId(args['root-folder'] || d.rootFolderId || ''),
      rootFolderName: d.rootFolderName || '',
      connectedEmail: d.connectedEmail || ''
    };
  } else {
    const clientId = String(args['client-id'] || '').trim();
    const clientSecret = String(args['client-secret'] || '').trim();
    const refreshToken = String(args['refresh-token'] || '').trim();
    const rootFolderId = driveClient.extractDriveId(args['root-folder'] || '');
    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error('Pass --from-cms OR provide --client-id, --client-secret, --refresh-token, and --root-folder.');
    }
    creds = { clientId, clientSecret, refreshToken, rootFolderId };
  }

  const drive = driveClient.createDriveClient(creds);
  const about = await drive.verifyToken();
  const rootMeta = creds.rootFolderId ? await drive.getFile(creds.rootFolderId) : null;
  if (creds.rootFolderId && (!rootMeta || rootMeta.trashed || rootMeta.mimeType !== driveClient.FOLDER_MIME)) {
    throw new Error('The specified --root-folder is not an accessible Google Drive folder.');
  }
  const saved = driveClient.saveDriveConfig({
    ...creds,
    rootFolderName: rootMeta?.name || creds.rootFolderName || 'Channels',
    connectedEmail: about?.user?.emailAddress || creds.connectedEmail || ''
  });
  console.log(JSON.stringify({
    ok: true,
    connectedEmail: saved.connectedEmail,
    rootFolderId: saved.rootFolderId,
    rootFolderName: saved.rootFolderName,
    storedIn: path.basename(driveClient.driveConfigPath())
  }, null, 2));
}

async function driveStatusCommand(args) {
  let cmsClient = null;
  try { ({ client: cmsClient } = requireClient()); } catch {}
  const creds = await driveClient.resolveDriveCredentials({ cmsClient });
  if (!creds.enabled) {
    console.log(JSON.stringify({ ok: false, configured: false, error: 'Google Drive is not connected on this worker or CMS.' }, null, 2));
    process.exitCode = 1;
    return;
  }
  const drive = driveClient.createDriveClient(creds);
  const about = await drive.verifyToken();
  const rootId = driveClient.extractDriveId(args['root-folder'] || creds.rootFolderId || '');
  const folders = rootId ? await driveQueue.listRootChannels(drive, rootId) : [];
  const channels = [];
  for (const f of folders) {
    if (args.channel && f.name.toLowerCase() !== String(args.channel).trim().toLowerCase()) continue;
    try {
      const state = await driveQueue.inspectChannelDriveState(drive, {
        rootFolderId: rootId,
        channelFolderId: f.id,
        repairSheet: args.repair === true
      });
      channels.push({ name: f.name, folderId: f.id, counts: state.counts, repairedCount: state.repairedCount });
    } catch (err) {
      channels.push({ name: f.name, folderId: f.id, error: err.message });
    }
  }
  console.log(JSON.stringify({
    ok: true,
    source: creds.source,
    connectedEmail: about?.user?.emailAddress || creds.connectedEmail || '',
    rootFolderId: rootId,
    channels
  }, null, 2));
}

async function driveQueueCommand(args) {
  if (args['dry-pick'] === true) return driveQueuePass(args);
  const release = acquireLock();
  try {
    const active = config.readActiveJob();
    if (active?.jobId) throw new Error('Resume the existing video before starting another Drive queue pass.');
    return await driveQueuePass(args);
  } finally { release(); }
}

async function driveQueuePass(args) {
  let cmsClient = null;
  try { ({ client: cmsClient } = requireClient()); } catch {}
  const creds = await driveClient.resolveDriveCredentials({ cmsClient });
  if (!creds.enabled) {
    throw new Error('Google Drive credentials are missing. Run "node muse-agent.js drive-connect --from-cms" or "--client-id ... --refresh-token ... --root-folder ...".');
  }
  const rootId = driveClient.extractDriveId(args['root-folder'] || creds.rootFolderId || '');
  const channelName = String(args.channel || '').trim();
  const channelFolderId = driveClient.extractDriveId(args['channel-folder'] || '');
  if (!channelName && !channelFolderId && !rootId) {
    throw new Error('Specify --channel "<Channel Name>", --channel-folder <id/url>, or configure a root folder via drive-connect.');
  }
  const drive = driveClient.createDriveClient(creds);
  const result = await driveQueue.runOfflineDriveQueue({
    drive,
    rootFolderId: rootId,
    channelName,
    channelFolderId,
    count: Number(args.count) || 1,
    engine: String(args.engine || 'vidzeo'),
    durationMinutes: Number(args.duration) || 8,
    voice: String(args.voice || ''),
    retryUncompleted: args['retry-uncompleted'] === true,
    dryPick: args['dry-pick'] === true
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

async function janitorCommand(args) {
  // Memory janitor (QUEUE + RESILIENCE, Nov 30, 2026): clears only safe
  // junk when free memory is low; never touches active-job files.
  const active = config.readActiveJob();
  const report = runMemoryJanitor({ activeJobIds: active?.jobId ? [active.jobId] : [] });
  console.log(JSON.stringify(report, null, 2));
}

function usage() {
  console.log(`Vidzeo Muse worker ${VERSION}

Usage:
  node muse-agent.js pair --cms <url> --code <MUSE-XXXX-XXXX> [--name "Studio GPU"] [--expect "<worker name or id>"] [--worker-dir <dir>] [--force]
  node muse-agent.js configure --cms <url> [--worker-dir <dir>]
  node muse-agent.js start [--once] [--worker-dir <dir>] [--drive-queue] [--no-drive-fallback]
  node muse-agent.js claim [--wait 60]
  node muse-agent.js deliver [--job <id>] [--script <file>] [--video <file>] [--thumbnail <file>] [--skip-thumbnail] [--save-to-drive]
  node muse-agent.js fail --job <id> --error "reason"
  node muse-agent.js drive-connect [--from-cms | --client-id <id> --client-secret <sec> --refresh-token <tok> --root-folder <url/id>]
  node muse-agent.js drive-status [--channel "<name>"] [--repair]
  node muse-agent.js drive-queue [--channel "<name>"] [--count 15] [--engine vidzeo|stickman] [--duration 8] [--retry-uncompleted] [--dry-pick]
  node muse-agent.js janitor [--min-free-mb 1200]
  node muse-agent.js status
  node muse-agent.js doctor
  node muse-agent.js unpair

Environment (see .env.example):
  MUSE_SCRIPT_COMMAND     Muse agent command that writes narration
  MUSE_RENDER_COMMAND     Muse renderer command
  MUSE_THUMBNAIL_COMMAND  Muse thumbnail command
  MUSE_INFERENCE_COMMAND  Muse agent command that answers Vidnets reasoning/vision requests
  MUSE_INFERENCE_URL      HTTP equivalent of the inference command

No provider API key is stored in this repository.`);
}

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const command = args._[0] || (args.help ? 'help' : '');

  switch (command) {
    case 'pair': await pairCommand(args); break;
    case 'configure': configureCommand(args); break;
    case 'start':
      if (await startCommand(args)) await restartUpdatedDaemon();
      break;
    case 'status': await statusCommand(); break;
    case 'doctor': await doctorCommand(); break;
    case 'claim': await claimCommand(args); break;
    case 'deliver': await deliverCommand(args); break;
    case 'fail': await failCommand(args); break;
    case 'drive-connect': await driveConnectCommand(args); break;
    case 'drive-status': await driveStatusCommand(args); break;
    case 'drive-queue': await driveQueueCommand(args); break;
    case 'janitor': await janitorCommand(args); break;
    case 'unpair': await unpairCommand(); break;
    case 'help':
    case '--help':
    case '-h':
      usage();
      break;
    default:
      usage();
      if (command) process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(error => {
    log.error(error.message);
    if (String(process.env.MUSE_LOG_LEVEL).toLowerCase() === 'debug' && error.stack) console.error(log.redact(error.stack));
    process.exitCode = /credential was revoked|Worker identity mismatch|not paired/i.test(error.message) ? 78 : 1;
  });
}

module.exports = { startCommand, restartUpdatedDaemon, capabilities, applyEarlyWorkerDir, performHeartbeat, buildHeartbeatLogs, heartbeatInfo, buildPollState };
