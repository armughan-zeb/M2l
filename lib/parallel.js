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
  const acquire = () => new Promise((resolve) => {
    if (active < cap) {
      active += 1;
      maxInFlight = Math.max(maxInFlight, active);
      resolve();
    } else {
      waiters.push(resolve);
    }
  });
  const release = () => {
    completed += 1;
    const next = waiters.shift();
    if (next) {
      // Slot transfers directly to the oldest waiter; active and
      // the peak are unchanged.
      next();
    } else {
      active -= 1;
    }
  };
  return {
    cap,
    async run(fn) {
      await acquire();
      try { return await fn(); } finally { release(); }
    },
    stats: () => ({cap, active, queued: waiters.length, maxInFlight, completed}),
  };
}

module.exports = {mapLimit, createSemaphore};
