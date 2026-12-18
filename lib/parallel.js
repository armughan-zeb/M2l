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

module.exports = {mapLimit};
