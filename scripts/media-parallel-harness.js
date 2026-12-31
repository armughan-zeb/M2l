'use strict';

// Phase 4 timing harness (Dec 31 media-speed plan §6/§7).
// Two clearly-labelled parts:
//  1. MODELLED job timing: list-scheduling simulation from the
//     plan's recorded baseline (CZ078: ~65 min media for 60 shots
//     sequential; attempted ladder ~120s, still ~20s under
//     80/40/20 attempt counts). This is a model, NOT a measured
//     job — first real job manifest is the production proof.
//  2. MEASURED synthetic scheduler check: real wall time of the
//     lane scheduler on synthetic delays (proves overlap/caps,
//     says nothing about network/inference latency).

const mediaParallel = require('../lib/mediaParallel');
const { createSemaphore } = require('../lib/parallel');

function fixture(shots, attempted) {
  const durations = [];
  for (let i = 0; i < shots; i += 1) {
    // Intro-first scheduling order is applied by the resolver;
    // the model interleaves attempted/still evenly.
    durations.push(i % Math.max(1, Math.round(shots / Math.max(1, attempted))) === 0
      && durations.filter((d) => d > 60000).length < attempted ? 120000 : 20000);
  }
  return {
    shotDurationsMs: durations,
    ytExtractions: Math.round(attempted * 1.1),
    ytPacingMs: 10000,
    ffmpegWorkMs: attempted * 2 * 8000,
    visionWorkMs: Math.round(attempted * 1.5) * 16000,
    commonsWorkMs: attempted * 2 * 4000,
  };
}

async function synthetic() {
  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const indices = Array.from({ length: 12 }, (_, i) => i);
  let t0 = Date.now();
  await mediaParallel.runShotLanes(indices, 1, () => delay(100));
  const sequentialMs = Date.now() - t0;
  t0 = Date.now();
  const { stats } = await mediaParallel.runShotLanes(indices, 3, () => delay(100));
  const parallelMs = Date.now() - t0;
  const sem = createSemaphore(2);
  await Promise.all(indices.map(() => sem.run(() => delay(30))));
  return {
    measuredSynthetic: true, shots: 12, perShotMs: 100,
    sequentialMs, parallelMs, maxInFlight: stats.maxInFlight,
    semaphorePeak: sem.stats().maxInFlight, semaphoreCap: sem.cap,
  };
}

async function main() {
  const out = { modelled: {}, measuredSynthetic: await synthetic() };
  for (const [name, shots, attempted] of [['60-shot (CZ078 scale)', 60, 27], ['240-shot', 240, 105]]) {
    const seq = mediaParallel.simulateMediaTiming({ ...fixture(shots, attempted), lanes: 1 });
    const par = mediaParallel.simulateMediaTiming({ ...fixture(shots, attempted), lanes: 3 });
    out.modelled[name] = {
      attempted, sequentialMinutes: Math.round(seq.sequentialMs / 6000) / 10,
      parallelMinutes: Math.round(par.parallelMs / 6000) / 10,
      speedup: par.speedup, floors: par.floors,
    };
    console.log(`[modelled] ${name}: sequential ${out.modelled[name].sequentialMinutes} min -> 3 lanes ${out.modelled[name].parallelMinutes} min (${par.speedup}x) floors=${JSON.stringify(par.floors)}`);
  }
  console.log(`[measured-synthetic] 12x100ms scheduler: sequential ${out.measuredSynthetic.sequentialMs}ms -> 3 lanes ${out.measuredSynthetic.parallelMs}ms, maxInFlight=${out.measuredSynthetic.maxInFlight}, semaphore peak ${out.measuredSynthetic.semaphorePeak}/${out.measuredSynthetic.semaphoreCap}`);
  console.log(JSON.stringify(out, null, 2));
}

if (require.main === module) main();
module.exports = { fixture, synthetic };
