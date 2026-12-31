'use strict';

// Bounded-concurrency map: pool workers are finite (4 inference workers),
// so fan-out is capped, order is deterministic, and every result settles
// independently (one failure never cancels siblings). Stats prove overlap.
async function mapLimit(items, limit, fn) {
  const cap = Math.max(1, Math.min(Number(limit) || 1, items.length || 1));
  const results = new Array(items.length);
  let next = 0, inFlight = 0, maxInFlight = 0;
  const started = Date.now();
  async function worker() {
    while (next < items.length) {
      const i = next++;
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      try { results[i] = {status: 'fulfilled', value: await fn(items[i], i)}; }
      catch (reason) { results[i] = {status: 'rejected', reason}; }
      finally { inFlight--; }
    }
  }
  await Promise.all(Array.from({length: cap}, worker));
  return {results, stats: {concurrency: cap, maxInFlight,
    wallMs: Date.now() - started, items: items.length}};
}

// Counting semaphore with FIFO waiters and peak stats (Phase 4
// media lanes: ffmpeg/Commons/vision/still caps shared across
// parallel shot lanes). run(fn) never exceeds the cap, a throwing
// fn always releases its slot, and stats.maxInFlight proves the
// cap held.
function createSemaphore(limit) {
  const cap = Math.max(1, Math.floor(Number(limit) || 1));
  let active = 0, maxInFlight = 0, completed = 0;
  const waiters = [];
  // Signal/deadline-aware acquire (clip-supply fix): a waiter whose
  // rung budget expires while queued must DROP OUT, not sit as a
  // zombie and later seize a slot for work nobody wants (it then
  // held Commons/vision/ffmpeg slots through dead work and starved
  // live lanes). Expired waiters reject with an abort-class error
  // and are removed from the queue; release() skips settled waiters.
  const acquire = ({ signal = null, deadlineAt = 0 } = {}) => new Promise((resolve, reject) => {
    const expired = () => (signal && signal.aborted)
      || (deadlineAt && Date.now() >= deadlineAt);
    const abortError = () => {
      const e = new Error('semaphore acquire aborted (rung budget expired while queued)');
      e.name = 'AbortError';
      e.semaphoreAcquireAborted = true;
      return e;
    };
    if (expired()) { reject(abortError()); return; }
    if (active < cap && !waiters.length) {
      active += 1;
      maxInFlight = Math.max(maxInFlight, active);
      resolve();
      return;
    }
    const waiter = { settled: false, resolve, reject, timer: null, onAbort: null };
    const drop = () => {
      if (waiter.settled) return;
      waiter.settled = true;
      const idx = waiters.indexOf(waiter);
      if (idx >= 0) waiters.splice(idx, 1);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (signal && waiter.onAbort) signal.removeEventListener('abort', waiter.onAbort);
      reject(abortError());
    };
    waiter.drop = drop;
    if (signal) {
      waiter.onAbort = drop;
      signal.addEventListener('abort', drop, { once: true });
    }
    if (deadlineAt) {
      waiter.timer = setTimeout(drop, Math.max(1, deadlineAt - Date.now()));
      if (waiter.timer.unref) waiter.timer.unref();
    }
    waiters.push(waiter);
  });
  const release = () => {
    completed += 1;
    while (waiters.length) {
      const next = waiters.shift();
      if (next.settled) continue;
      next.settled = true;
      if (next.timer) clearTimeout(next.timer);
      // Slot transfers directly to the oldest live waiter; active
      // and the peak are unchanged.
      next.resolve();
      return;
    }
    active -= 1;
  };
  return {
    cap,
    async run(fn, opts = {}) {
      await acquire(opts || {});
      try { return await fn(); } finally { release(); }
    },
    stats: () => ({cap, active, queued: waiters.filter((w) => !w.settled).length, maxInFlight, completed}),
  };
}

module.exports = {mapLimit, createSemaphore};
