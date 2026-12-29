'use strict';

/**
 * Persistent originality store for directed editing (anti-template gate).
 *
 * A blueprint's *structural* signature — opening grammar sequence, the
 * per-shot visualGrammar/mask/camera/transition sequence, and surface
 * polarity — is reserved per jobId in a JSON store. Colors, names, and
 * on-screen text are deliberately ignored: repainting a previous video
 * is still the same video. A new reservation is blocked when its
 * opening (first 3 shot grammars) collides with a prior job's, or when
 * the full shot sequence is >= 0.8 similar to a prior job's.
 *
 * Transactional: an exclusive lock file serializes writers across
 * processes/workers, and the store is replaced by atomic rename, so a
 * crash mid-write can never corrupt or half-apply a reservation.
 * Deterministic: no clock, no randomness in signatures or decisions
 * (a monotonic counter in the store orders reservations).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const STORE_VERSION = 1;
const SIMILARITY_THRESHOLD = 0.8;
const OPENING_LENGTH = 3;
const WINDOW_LENGTH = 3;

function defaultHistoryPath() {
  return (
    process.env.VIDZEO_EDIT_HISTORY_PATH ||
    path.join(__dirname, '..', '.edit-history.json')
  );
}

/** Normalize a structural token: lowercase snake_case, or a fallback. */
function token(value, fallback) {
  let raw = value;
  if (raw && typeof raw === 'object') {
    // Only the structural discriminator counts — never color/text/name.
    raw = raw.type ?? raw.kind ?? raw.mode ?? raw.name ?? raw.id;
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') return fallback;
  const normalized = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return normalized || fallback;
}

function shotsOf(blueprint) {
  if (!blueprint || typeof blueprint !== 'object') return [];
  const shots = blueprint.shots ?? blueprint.scenes ?? blueprint.sequence ?? [];
  return Array.isArray(shots) ? shots : [];
}

function grammarOf(shot) {
  if (!shot || typeof shot !== 'object') return 'unspecified';
  return token(
    shot.visualGrammar ?? shot.visual_grammar ?? shot.grammar ?? shot.layoutGrammar,
    'unspecified',
  );
}

function shotTuple(shot) {
  const s = shot && typeof shot === 'object' ? shot : {};
  return [
    grammarOf(s),
    token(s.focalZone ?? s.focal_zone ?? s.zone, 'center'),
    token(s.mask ?? s.maskMode ?? s.mask_mode ?? s.maskShape ?? s.clip, 'none'),
    token(s.camera ?? s.cameraMotion ?? s.camera_motion ?? s.cameraMove ?? s.movement, 'none'),
    token(s.transition ?? s.transitionIn ?? s.transition_in ?? s.cut, 'none'),
  ].join('|');
}

function polarityOf(blueprint, concept) {
  const from = (obj) => {
    if (!obj || typeof obj !== 'object') return undefined;
    return (
      obj.surfacePolarity ??
      obj.surfaceMode ??
      obj.surface_mode ??
      obj.polarity ??
      (obj.surface && typeof obj.surface === 'object' ? obj.surface.polarity : undefined)
    );
  };
  return token(from(blueprint) ?? from(concept), 'unspecified');
}

function openingOf(blueprint, shots) {
  const explicit =
    blueprint && typeof blueprint === 'object'
      ? blueprint.openingGrammar ?? blueprint.openingSequence ?? blueprint.opening
      : undefined;
  if (Array.isArray(explicit) && explicit.length) {
    return explicit.slice(0, OPENING_LENGTH).map((g) => token(g, 'unspecified'));
  }
  return shots.slice(0, OPENING_LENGTH).map(grammarOf);
}

/**
 * Structural signature of a blueprint. Pure and deterministic; identical
 * structure with different colors/names/text yields an identical hash.
 */
function structuralSignature(blueprint, concept) {
  const shots = shotsOf(blueprint);
  const signature = {
    version: STORE_VERSION,
    opening: openingOf(blueprint, shots),
    sequence: shots.map(shotTuple),
    polarity: polarityOf(blueprint, concept),
  };
  signature.hash = crypto
    .createHash('sha256')
    .update(JSON.stringify([signature.opening, signature.sequence, signature.polarity]))
    .digest('hex');
  return signature;
}

/** Positional sequence similarity in [0, 1]: matches / max length. */
function sequenceSimilarity(a, b) {
  const left = Array.isArray(a) ? a : [];
  const right = Array.isArray(b) ? b : [];
  const max = Math.max(left.length, right.length);
  if (max === 0) return 1;
  let matches = 0;
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) {
    if (left[i] === right[i]) matches += 1;
  }
  return matches / max;
}

function windowsOf(sequence) {
  const seq = Array.isArray(sequence) ? sequence : [];
  if (seq.length < WINDOW_LENGTH) return [];
  const out = [];
  for (let i = 0; i <= seq.length - WINDOW_LENGTH; i += 1) {
    out.push(seq.slice(i, i + WINDOW_LENGTH).join('||'));
  }
  return out;
}

function windowCollides(aSeq, bSeq) {
  const aWins = windowsOf(aSeq);
  const bWins = new Set(windowsOf(bSeq));
  if (!aWins.length || !bWins.size) return null;
  for (let i = 0; i < aWins.length; i += 1) {
    if (bWins.has(aWins[i])) return { index: i, window: aWins[i].split('||') };
  }
  return null;
}

function openingCollides(a, b) {
  const left = (a || []).slice(0, OPENING_LENGTH);
  const right = (b || []).slice(0, OPENING_LENGTH);
  if (!left.length || left.length !== right.length) return false;
  return left.every((g, i) => g === right[i]);
}

// --- store IO (call only while holding the lock) ---

function readStore(historyPath) {
  let raw;
  try {
    raw = fs.readFileSync(historyPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { version: STORE_VERSION, counter: 0, reservations: {} };
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Fail closed: a corrupt originality store must never silently reset,
    // or every prior structure becomes reusable.
    throw new Error(`editHistory: corrupt store at ${historyPath} (refusing to reset it)`);
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.reservations !== 'object') {
    throw new Error(`editHistory: malformed store at ${historyPath} (refusing to reset it)`);
  }
  return {
    version: STORE_VERSION,
    counter: Number.isFinite(parsed.counter) ? parsed.counter : 0,
    reservations: parsed.reservations || {},
  };
}

let tmpSeq = 0;
function writeStoreAtomic(historyPath, store) {
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  tmpSeq += 1;
  const tmp = `${historyPath}.tmp-${process.pid}-${tmpSeq}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, `${JSON.stringify(store, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, historyPath); // atomic replace on the same filesystem
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn` under the exclusive lock file for this store. A lock older
 * than staleLockMs is presumed abandoned by a crashed writer and broken.
 */
function withLock(historyPath, options, fn) {
  const lockPath = `${historyPath}.lock`;
  const timeoutMs = options.lockTimeoutMs ?? 5000;
  const staleLockMs = options.staleLockMs ?? 30000;
  fs.mkdirSync(path.dirname(historyPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lockPath, 'wx');
      fs.writeSync(fd, `${process.pid}\n`);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (age > staleLockMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statErr) {
        if (statErr.code === 'ENOENT') continue;
        throw statErr;
      }
      if (Date.now() >= deadline) {
        throw new Error(`editHistory: timed out acquiring lock ${lockPath}`);
      }
      sleepSync(10);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try { fs.unlinkSync(lockPath); } catch { /* already gone */ }
  }
}

function requireJobId(jobId) {
  const id = typeof jobId === 'string' ? jobId.trim() : '';
  if (!id) throw new TypeError('editHistory: jobId (non-empty string) is required');
  return id;
}

/**
 * Check a blueprint against all prior reservations and, if original,
 * reserve its structure for this jobId — atomically, under lock.
 * Re-reserving the same jobId replaces its own reservation (resume /
 * re-plan of the same job is never blocked by itself).
 *
 * @returns {{ok: boolean, signature: object, collision: null | {
 *   type: 'opening'|'similarity', jobId: string, similarity: number,
 *   opening: string[] }}}
 */
function checkAndReserve({ jobId, concept, blueprint, historyPath, ...lockOptions } = {}) {
  const id = requireJobId(jobId);
  const storePath = historyPath || defaultHistoryPath();
  const signature = structuralSignature(blueprint, concept);
  return withLock(storePath, lockOptions, () => {
    const store = readStore(storePath);
    for (const [otherId, reservation] of Object.entries(store.reservations)) {
      if (otherId === id || !reservation || !reservation.signature) continue;
      const prior = reservation.signature;
      const similarity = sequenceSimilarity(signature.sequence, prior.sequence);
      if (openingCollides(signature.opening, prior.opening)) {
        return {
          ok: false,
          signature,
          collision: { type: 'opening', jobId: otherId, similarity, opening: [...signature.opening] },
        };
      }
      if (signature.sequence.length && similarity >= SIMILARITY_THRESHOLD) {
        return {
          ok: false,
          signature,
          collision: { type: 'similarity', jobId: otherId, similarity, opening: [...signature.opening] },
        };
      }
      // Catch disguised repeats: an identical 3-shot window copied inside a longer film.
      if (signature.sequence.length >= 4 && prior.sequence?.length >= 4) {
        const winHit = windowCollides(signature.sequence, prior.sequence);
        if (winHit) {
          return {
            ok: false,
            signature,
            collision: { type: 'window', jobId: otherId, similarity, windowIndex: winHit.index, opening: [...signature.opening] },
          };
        }
      }
    }
    store.counter += 1;
    store.reservations[id] = { jobId: id, signature, seq: store.counter };
    writeStoreAtomic(storePath, store);
    return { ok: true, signature, collision: null };
  });
}

/**
 * Drop a job's reservation (job cancelled / structure abandoned).
 * Accepts release(jobId, historyPath?) or release({jobId, historyPath}).
 * @returns {boolean} whether a reservation existed.
 */
function release(jobIdOrOptions, maybeHistoryPath) {
  const options =
    jobIdOrOptions && typeof jobIdOrOptions === 'object'
      ? jobIdOrOptions
      : { jobId: jobIdOrOptions, historyPath: maybeHistoryPath };
  const id = requireJobId(options.jobId);
  const storePath = options.historyPath || defaultHistoryPath();
  return withLock(storePath, options, () => {
    const store = readStore(storePath);
    if (!Object.prototype.hasOwnProperty.call(store.reservations, id)) return false;
    delete store.reservations[id];
    writeStoreAtomic(storePath, store);
    return true;
  });
}

module.exports = {
  checkAndReserve,
  release,
  structuralSignature,
  signatureFor: structuralSignature,
  sequenceSimilarity,
  openingCollides,
  windowCollides,
  SIMILARITY_THRESHOLD,
  OPENING_LENGTH,
  WINDOW_LENGTH,
  defaultHistoryPath,
};
