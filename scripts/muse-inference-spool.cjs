'use strict';

/**
 * muse-inference-spool.cjs — resident Muse inference transport (spool).
 *
 * This is the MUSE_INFERENCE_COMMAND a fresh Muse worker points the daemon
 * at. It is NOT an inference engine: it cannot judge anything itself. It is
 * a rendezvous point between the daemon's resident inbox
 * (lib/museInbox.js, 1s poll + fs.watch, concurrency 8) and the resident
 * inference worker — a long-lived Muse agent that polls this spool and
 * answers each request with its own real inference (vision + text).
 *
 *   daemon --resident inbox--> this script --spool files--> worker agent
 *          <--answer (stdout)--- this script <--answer file-- worker agent
 *
 * Protocol (matches adapters/vidnets.js runInferenceCommand):
 *   stdin:  { type: 'inference', request, instructions, responseFormat }
 *   stdout: the answer content (plain text, or JSON when the request's
 *           response_format is structured). Printed verbatim from the
 *           worker's answer file.
 *
 * Workers run as a POOL (scripts/resident-inference-worker/
 * POOL_SUPERVISOR_BRIEF.md): several worker agents share this spool and
 * claim work by atomically renaming `<id>.request.json` to
 * `<id>.request.json.claimed-<workerId>`. This script must not care that
 * the request file was renamed — it already holds the payload from stdin,
 * and only waits for `<id>.answer.json` / `<id>.error.json`. After
 * delivery it removes the request file AND any claim file for this id.
 * Liveness is pool-wide: the pool is alive if ANY worker heartbeat
 * `worker-alive-<workerId>.json` (or the legacy single-worker
 * `worker-alive.json`) is fresh.
 * A dead worker's unexpired claim would strand the request until expiry
 * even while other workers are idle, so while waiting this script rescues
 * it: a claim older than 2 minutes whose worker has no fresh heartbeat is
 * renamed back to `<id>.request.json` — but only when another worker IS
 * alive to take it, and never when the claiming worker still heartbeats.
 *
 * Exit codes:
 *   0  answer delivered on stdout.
 *   1  the request expired, the worker reported an error (see
 *      <id>.error.json), or the input was unusable. The resident inbox
 *      records this as a failed request, exactly as it would for any
 *      transport failure.
 *   3  MUSE_TRANSPORT_UNAVAILABLE — the resident worker is not running
 *      (its heartbeat is missing or stale). The resident inbox treats
 *      this specially: it leaves the bridge request PENDING so the host
 *      hook can still answer it, instead of failing the request.
 *
 * Spool location (same rule the worker brief uses, so both sides agree):
 *   MUSE_INFERENCE_SPOOL_DIR, else <bridge-dir>/../inference-spool where
 *   the bridge dir comes from VIDNETS_AGENT_BRIDGE_DIR / VIDZEO_BRIDGE_ROOT
 *   / MUSE_BRIDGE_ROOT / SCRIPTIT_BRIDGE_ROOT, else ./inference-spool.
 * Files are <request-id>.request.json / .answer.json / .error.json plus
 * worker-alive-<workerId>.json (each pool worker's heartbeat, written
 * every ~10s; the legacy single-worker worker-alive.json still counts).
 * A worker claims a request by renaming its .request.json to
 * <request-id>.request.json.claimed-<workerId>; the claim is removed
 * after the answer is delivered (or when the request expires).
 *
 * The worker NEVER answers from this file: it is a dumb pipe. Any answer
 * that arrives here was composed by the resident worker agent. There is no
 * stub, no fixed score, and no auto-approve anywhere in this path.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const UNAVAILABLE = 'MUSE_TRANSPORT_UNAVAILABLE';
const HEARTBEAT_MAX_AGE_MS = 90000;
// A claim must be this old before it can be rescued: the claiming worker
// needs time to start, write its first heartbeat, and begin composing.
// 300s, not 120s: measured composition runs 95-429s per request (job
// 89b01295), and a worker composing a 32-scene plan cannot heartbeat
// mid-turn, so its heartbeat goes stale while it is still working. At
// 120s the spool "rescued" a live worker's claim and discarded ~160s of
// its work (a3dd64dd, 2026-11-18). A genuinely dead worker's claim now
// waits up to 5 min — the request itself has a 15-min wall, and the
// supervisor's dead-worker replacement covers the worker.
const CLAIM_RESCUE_GRACE_MS = 300000;
const CLAIM_RESCUE_CHECK_MS = 2000;
const POLL_MS = 250;
const REQUEST_ID = /^[0-9a-f]{32}$/;

function spoolDir() {
  const explicit = String(process.env.MUSE_INFERENCE_SPOOL_DIR || '').trim();
  if (explicit) return explicit;
  for (const key of ['VIDNETS_AGENT_BRIDGE_DIR', 'VIDZEO_BRIDGE_ROOT', 'MUSE_BRIDGE_ROOT', 'SCRIPTIT_BRIDGE_ROOT']) {
    const bridge = String(process.env[key] || '').trim();
    if (bridge) return path.resolve(path.join(bridge, '..', 'inference-spool'));
  }
  // Dec 1 grand operation: fall back to the repo's shared spool (the
  // same default bridgeRoot() in lib/museInference.js uses), NOT the
  // caller's cwd — a direct driver run from ~/workspace/M2l has no
  // ./inference-spool, so the transport used to report unavailable
  // and every inference request fell back to the slow bridge hook.
  // Explicit env above still wins; the daemon sets
  // MUSE_INFERENCE_SPOOL_DIR in its unit file.
  return path.resolve(path.join(os.homedir(), 'workspace', 'vidnets-runtime', 'temp', 'inference-spool'));
}

function atomicWrite(file, text) {
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function heartbeatAgeMs(dir) {
  // Pool liveness: the youngest fresh heartbeat across all pool workers
  // (worker-alive-<workerId>.json) — plus the legacy single-worker file,
  // which still counts during rollout. Returns Infinity when no heartbeat
  // exists or none parses.
  let youngest = Infinity;
  let found = false;
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return Infinity; }
  for (const entry of entries) {
    if (entry !== 'worker-alive.json' && !/^worker-alive-[A-Za-z0-9._-]+\.json$/.test(entry)) continue;
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8'));
      const updatedAt = Number(raw?.updatedAt);
      if (!Number.isFinite(updatedAt)) continue;
      found = true;
      youngest = Math.min(youngest, Date.now() - updatedAt);
    } catch { /* unreadable heartbeat — ignore it */ }
  }
  return found ? youngest : Infinity;
}

function fail(code, message) {
  process.stderr.write(message + '\n');
  process.exit(code);
}

function heartbeatAgeByWorker(dir) {
  // Map workerId -> heartbeat age in ms (Infinity when the file is
  // missing or unreadable). The legacy single-worker file has no id.
  const ages = new Map();
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return ages; }
  for (const entry of entries) {
    const match = /^(?:worker-alive-([A-Za-z0-9._-]+)|worker-alive)\.json$/.exec(entry);
    if (!match) continue;
    const workerId = match[1] || 'legacy';
    try {
      const updatedAt = Number(JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8'))?.updatedAt);
      ages.set(workerId, Number.isFinite(updatedAt) ? Date.now() - updatedAt : Infinity);
    } catch { ages.set(workerId, Infinity); }
  }
  return ages;
}

// When a worker claimed a request (epoch ms), or null if it cannot be
// established. A claim is an atomic RENAME of the request file, so the
// claim file's mtime is the REQUEST's creation time and must never be
// used as the claim's age. The claim time is the worker's LATEST
// CLAIMED line for this (worker, request) in worker.log — written in
// the same command as the rename, so it is the claim time; a previous
// hold's old line is superseded because only the latest line counts.
// The claim file's ctime (which the rename updates) is the fallback
// for unlogged claims. A timestamp in the future (clock skew) is
// discarded, not trusted.
function claimTimeMs(dir, id, workerId, claimFile) {
  const now = Date.now();
  try {
    const logPath = path.join(dir, 'worker.log');
    const size = fs.statSync(logPath).size;
    const fd = fs.openSync(logPath, 'r');
    const start = Math.max(0, size - 200000);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    const needle = `[${workerId}] CLAIMED ${id}`;
    let latest = null;
    for (const line of buf.toString('utf8').split('\n')) {
      const at = line.indexOf(needle);
      if (at < 0) continue;
      const after = line.slice(at + needle.length);
      if (after !== '' && !/^\s/.test(after)) continue;
      const stamp = Date.parse(line.slice(0, 19).replace(' ', 'T') + 'Z');
      if (!Number.isNaN(stamp) && (latest === null || stamp > latest)) latest = stamp;
    }
    if (latest !== null && latest <= now + 5000) return latest;
  } catch { /* no log line: fall back to ctime */ }
  try {
    const ctime = fs.statSync(claimFile).ctimeMs;
    if (ctime <= now + 5000) return ctime;
  } catch { /* unstatable: no claim time */ }
  return null;
}

function claimedRequestFile(dir, id) {
  // The live claim file for this request id, if any — the worker that
  // holds it renamed <id>.request.json to <id>.request.json.claimed-<worker>.
  try {
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.startsWith(id + '.request.json.claimed-')) continue;
      return path.join(dir, entry);
    }
  } catch { /* spool dir unreadable */ }
  return null;
}

function hasFreshProgressMarker(dir, id) {
  // Dec 1 mechanism-A guard (end of composition): a worker in final
  // validation holds a fresh <id>.answer.json.tmp-* file — it wrote the
  // draft at the end of composition and is about to rename it to the
  // answer, so it is alive even if its heartbeat went stale mid-turn.
  // A future worker-side <id>.progress-* marker, touched while
  // composing, counts the same way. Either file fresh within the
  // heartbeat window blocks the rescue. Freshness is the test: a stale
  // tmp/progress file from a dead worker must not block a real rescue.
  const now = Date.now();
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return false; }
  for (const entry of entries) {
    if (!entry.startsWith(id + '.answer.json.tmp-') && !entry.startsWith(id + '.progress-')) continue;
    try {
      if (now - fs.statSync(path.join(dir, entry)).mtimeMs <= HEARTBEAT_MAX_AGE_MS) return true;
    } catch { /* ignore */ }
  }
  return false;
}

function rescueStaleClaim(dir, id, requestFile) {
  // A dead worker's claim strands the request: no other worker can claim
  // it, so it waits until expiry even though the pool is alive and idle.
  // Rescue it by renaming the claim back to the unclaimed request file —
  // but only when the claiming worker is provably not heartbeating, the
  // claim is old enough that the worker had time to start, and another
  // worker IS alive to take it. Never steal a claim from a live worker
  // (a slow worker on a big answer keeps a fresh heartbeat), and never
  // rescue when nobody else could take the work — the request then falls
  // back to the hook through the spool's own heartbeat check instead.
  const claimFile = claimedRequestFile(dir, id);
  if (!claimFile) return;
  const claimingWorker = path.basename(claimFile).slice((id + '.request.json.claimed-').length);
  if (!claimingWorker) return;
  // Claim age, not request age (2026-11-21 rescue bug — same fix as
  // pool_supervisor.py's sweep): a claim is an atomic RENAME of the
  // request file, and a rename preserves mtime, so mtime is the
  // REQUEST's creation time. A request created 1446s earlier but
  // claimed 111s ago read as 1446s old and was rescued
  // mid-composition. claimTimeMs() below takes the worker's latest
  // CLAIMED log line for this (worker, request), falling back to the
  // claim file's ctime (which the rename updates). Null when no claim
  // time can be established: an unprovable age never rescues.
  const claimTime = claimTimeMs(dir, id, claimingWorker, claimFile);
  if (claimTime === null) return;
  const claimAgeMs = Date.now() - claimTime;
  if (claimAgeMs < CLAIM_RESCUE_GRACE_MS) return;
  const ages = heartbeatAgeByWorker(dir);
  // A fresh legacy heartbeat cannot be attributed to a worker id, so it
  // blocks the rescue: the claiming worker might be the legacy one.
  if (ages.has('legacy') && ages.get('legacy') <= HEARTBEAT_MAX_AGE_MS) return;
  const claimingAge = ages.get(claimingWorker);
  if (claimingAge !== undefined && claimingAge <= HEARTBEAT_MAX_AGE_MS) return;
  let otherLive = false;
  for (const [workerId, age] of ages) {
    if (workerId !== claimingWorker && workerId !== 'legacy' && age <= HEARTBEAT_MAX_AGE_MS) {
      otherLive = true;
      break;
    }
  }
  if (!otherLive) return;
  // A worker in final validation holds a fresh answer tmp file — it is
  // alive and about to deliver, even with a stale heartbeat. Rescuing
  // now would hand its request to a second worker and waste the
  // composition. See hasFreshProgressMarker().
  if (hasFreshProgressMarker(dir, id)) return;
  try {
    fs.renameSync(claimFile, requestFile);
    const msg = `Muse inference spool: rescued request ${id} from dead worker ${claimingWorker} ` +
      `(claim ${Math.round(claimAgeMs / 1000)}s old); re-filed for the pool`;
    process.stderr.write(msg + '\n');
    // Log the rescue to worker.log, not stderr-only: the Nov 30 relay
    // left zero evidence because the transport that rescued and then
    // delivered an answer discarded its stderr (lib/command.js only
    // surfaces stderr on non-zero exit). A rescue that silently steals
    // a live worker's claim must leave a trace.
    try {
      fs.appendFileSync(path.join(dir, 'worker.log'),
        new Date().toISOString().slice(0, 19).replace('T', ' ') + ' UTC [spool] RESCUED ' +
        `${id} from dead worker ${claimingWorker} (claim ${Math.round(claimAgeMs / 1000)}s old); re-filed for the pool\n`);
    } catch { /* log failure never breaks the rescue */ }
  } catch { /* claim vanished mid-rescue — the worker finished or died; move on */ }
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let input;
  try {
    input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    fail(1, 'Muse inference spool: stdin was not valid JSON');
  }
  const request = input?.request || {};
  const id = String(request.id || '');
  if (!REQUEST_ID.test(id)) {
    fail(1, 'Muse inference spool: request has no valid 32-hex id');
  }
  const dir = spoolDir();
  fs.mkdirSync(dir, { recursive: true });

  // Fail fast when the worker is not running: the resident inbox leaves
  // the bridge request pending for the hook instead of failing it.
  const firstAge = heartbeatAgeMs(dir);
  if (!Number.isFinite(firstAge) || firstAge > HEARTBEAT_MAX_AGE_MS) {
    fail(3, `${UNAVAILABLE}: resident inference worker pool heartbeat is stale or missing ` +
      `(last ${Number.isFinite(firstAge) ? Math.round(firstAge / 1000) + 's' : 'never'} ago). ` +
      `Start the pool — see scripts/resident-inference-worker/POOL_SUPERVISOR_BRIEF.md.`);
  }

  const requestFile = path.join(dir, id + '.request.json');
  const answerFile = path.join(dir, id + '.answer.json');
  const errorFile = path.join(dir, id + '.error.json');
  // Dec 1 mechanism-B fix (X-12 script, 54s): a daemon restart re-files
  // the same request id while the first worker still holds its claim —
  // atomicWrite re-creates <id>.request.json alongside the live
  // <id>.request.json.claimed-<worker> file, a second worker claims the
  // same id, and the first worker's composed draft is discarded
  // (CLAIM-LOST). If a claim already exists, do NOT file a duplicate:
  // wait on the existing claim's answer instead. The wait loop below
  // already watches answerFile/errorFile and runs the rescue, so a
  // stale claim is still recovered — just never duplicated.
  const existingClaim = claimedRequestFile(dir, id);
  let filedRequest = false;
  if (existingClaim) {
    process.stderr.write(`Muse inference spool: request ${id} already claimed (${path.basename(existingClaim)}) — ` +
      'waiting on the existing claim instead of filing a duplicate\n');
  } else {
    atomicWrite(requestFile, JSON.stringify(input));
    filedRequest = true;
  }

  const expiresAtMs = Number(request.expires_at) * 1000;
  const cleanup = () => {
    // A duplicate waiter filed nothing: it must not delete the live
    // claim (or the request/answer files) it never owned — deleting
    // them strands the first worker's answer (the exit-3 cleanup
    // hazard in the same family). Only the filer cleans up.
    if (!filedRequest) return;
    for (const file of [requestFile, answerFile, errorFile]) {
      try { fs.unlinkSync(file); } catch { /* already gone */ }
    }
    // A pool worker claims by renaming the request file to
    // <id>.request.json.claimed-<workerId>; remove its claim too so a
    // dead worker's claim never blocks a re-file. Best-effort: the
    // worker also deletes its own claim after writing the answer.
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (entry.startsWith(id + '.request.json.claimed-')) {
          try { fs.unlinkSync(path.join(dir, entry)); } catch { /* already gone */ }
        }
      }
    } catch { /* spool dir unreadable */ }
  };

  let lastRescueCheck = 0;
  while (true) {
    // The worker may have died mid-wait: stop holding the slot and let the
    // bridge request fall back to the hook.
    const age = heartbeatAgeMs(dir);
    if (!Number.isFinite(age) || age > HEARTBEAT_MAX_AGE_MS) {
      cleanup();
      fail(3, `${UNAVAILABLE}: resident inference worker pool heartbeat went stale while waiting for ${id}.`);
    }
    // A dead worker's unexpired claim strands this request until expiry
    // even when other workers are idle — rescue it back to the pool.
    const nowMs = Date.now();
    if (nowMs - lastRescueCheck >= CLAIM_RESCUE_CHECK_MS) {
      lastRescueCheck = nowMs;
      rescueStaleClaim(dir, id, requestFile);
    }
    if (fs.existsSync(errorFile)) {
      let detail = '';
      try { detail = String(JSON.parse(fs.readFileSync(errorFile, 'utf8'))?.error || ''); } catch { /* ignore */ }
      cleanup();
      fail(1, 'Resident inference worker failed request ' + id + (detail ? ': ' + detail.slice(0, 500) : ''));
    }
    if (fs.existsSync(answerFile)) {
      const answer = fs.readFileSync(answerFile, 'utf8');
      cleanup();
      if (!answer.trim()) fail(1, 'Resident inference worker returned an empty answer for ' + id);
      process.stdout.write(answer);
      return;
    }
    if (Number.isFinite(expiresAtMs) && Date.now() >= expiresAtMs) {
      cleanup();
      fail(1, 'Muse inference spool: request ' + id + ' expired while waiting for the resident worker');
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

main().catch(error => fail(1, 'Muse inference spool failed: ' + (error?.message || String(error))));
