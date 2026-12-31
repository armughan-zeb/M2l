'use strict';

// Dec 31 Phase 2: smart LLM query engine (mocked inference only —
// no live spend in tests), code validation, fail-open, cache +
// checkpoint, research verbatim-query integration, ladder seeding.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const engine = require('../lib/mediaQueryEngine');
const mediaSpeed = require('../lib/mediaSpeed');
const documentary = require('../adapters/documentary');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'phase2-'));
const shot = (over = {}) => ({
  index: 0, beat: 'development', kind: 'video', from: 0, dur: 144,
  query: 'Ben Shapiro speaking at a university event',
  clipQuery: 'Ben Shapiro speech', clipZone: 'intro', stockOk: false,
  ...over,
});
const CTX = {
  title: 'Ben Shapiro and Donald Trump: Karachi to the 1965 War',
  genreId: 'celebrity_culture',
  scriptText: 'Ben Shapiro spoke at a university. Donald Trump announced Chinese tariffs. Karachi streets flooded. The 1965 war began. A honey badger hunted at dawn.',
};

test('HIS example scenes: subject-nature queries validate and apply', async () => {
  const shots = [
    shot(),
    shot({ index: 1, query: 'Donald Trump tariffs on China', clipQuery: 'Donald Trump tariffs' }),
    shot({ index: 2, query: 'Karachi city streets traffic', clipQuery: 'Karachi streets', stockOk: true }),
    shot({ index: 3, query: 'aerial view over Karachi skyline', clipQuery: 'Karachi aerial', stockOk: true }),
    shot({ index: 4, query: '1965 war soldiers archive', clipQuery: '1965 war' }),
    shot({ index: 5, query: 'honey badger hunting savanna', clipQuery: 'honey badger' }),
  ];
  const rows = [
    { shot: 0, entity: 'Ben Shapiro', sceneClass: 'person_speech', role: 'anchor', youtubeQuery: 'Ben Shapiro university speech', youtubeQueryAlt: 'Ben Shapiro campus debate footage', commonsQuery: 'Ben Shapiro', stillQuery: 'Ben Shapiro speaking university', confidence: 0.9 },
    { shot: 1, entity: 'Donald Trump', sceneClass: 'person_speech', role: 'anchor', youtubeQuery: 'Donald Trump Chinese tariffs', youtubeQueryAlt: 'Donald Trump tariffs announcement', commonsQuery: 'Donald Trump', stillQuery: 'Donald Trump tariffs podium', confidence: 0.9 },
    { shot: 2, entity: 'Karachi', sceneClass: 'city_place', role: 'support', youtubeQuery: 'Karachi streets', youtubeQueryAlt: 'Karachi traffic streets footage', commonsQuery: 'Karachi', stillQuery: 'Karachi streets traffic', confidence: 0.8 },
    { shot: 3, entity: 'Karachi', sceneClass: 'city_place', role: 'support', youtubeQuery: 'aerial view of Karachi', youtubeQueryAlt: 'Karachi skyline timelapse', commonsQuery: 'Karachi aerial', stillQuery: 'Karachi skyline aerial', confidence: 0.8 },
    { shot: 4, entity: '', sceneClass: 'historical_event', role: 'evidence', youtubeQuery: '1965 war raw footage', youtubeQueryAlt: '1965 war archive newsreel', commonsQuery: '1965 war', stillQuery: '1965 war soldiers', confidence: 0.8 },
    { shot: 5, entity: 'honey badger', sceneClass: 'wildlife', role: 'anchor', youtubeQuery: 'honey badger hunting', youtubeQueryAlt: 'honey badger savanna footage', commonsQuery: 'honey badger', stillQuery: 'honey badger savanna', confidence: 0.8 },
  ];
  let seenOpts = null;
  const logs = [];
  const { stats } = await engine.runSmartQueryEngine({
    shots, ...CTX, workDir: tmp(), cachePath: '',
    logFn: (l) => logs.push(l),
    inferFn: async (opts) => { seenOpts = opts; return { data: { scenes: rows } }; },
  });
  assert.equal(seenOpts.maxAttempts, 1, 'maxAttempts 1 — enhancement, not generation');
  assert.equal(seenOpts.operation, 'documentary_smart_queries');
  assert.equal(stats.llm, 6);
  assert.equal(stats.fallback, 0);
  assert.equal(shots[0].youtubeQuery, 'Ben Shapiro university speech');
  assert.equal(shots[1].youtubeQuery, 'Donald Trump Chinese tariffs');
  assert.equal(shots[2].youtubeQuery, 'Karachi streets');
  assert.equal(shots[3].youtubeQuery, 'aerial view of Karachi');
  assert.equal(shots[4].youtubeQuery, '1965 war raw footage');
  assert.equal(shots[0].commonsQuery, 'Ben Shapiro');
  assert.equal(shots[2].role, 'support');
  assert.ok(logs.some((l) => l.includes('[smart-query] shot 1/6') && l.includes('yt="Ben Shapiro university speech"') && l.includes('src=llm')),
    'exact per-scene query logging');
  // Prompt carries HIS examples verbatim.
  const prompt = seenOpts.messages[0].content;
  for (const ex of ['Ben Shapiro university speech', 'Donald Trump Chinese tariffs', 'Karachi streets', 'aerial view of Karachi', '1965 war raw footage']) {
    assert.ok(prompt.includes(ex), `prompt example: ${ex}`);
  }
});

test('validation: invented entity/year/proper noun, negative terms, shape limits fall back field-wise', () => {
  const s = shot();
  const { row, rejected } = engine.validateSmartRow({
    shot: 0, entity: 'Jordan Peterson', sceneClass: 'person_speech', role: 'anchor',
    youtubeQuery: 'Ben Shapiro Harvard speech 2099',
    youtubeQueryAlt: 'Ben Shapiro speech haul',
    commonsQuery: 'premium shelf display extra',
    stillQuery: 'Ben Shapiro scene 12 documentary portrait extra words here',
  }, s, CTX);
  assert.ok(rejected.some((r) => r.startsWith('entity:invented')), rejected.join());
  assert.equal(row.youtubeQuery, 'Ben Shapiro speech', 'invented venue + year stripped, valid core kept');
  assert.ok(rejected.some((r) => r.includes('youtubeQueryAlt:negative:haul')), rejected.join());
  assert.ok(!/haul/.test(row.youtubeQueryAlt));
  assert.ok(rejected.some((r) => r.startsWith('commonsQuery:')), rejected.join());
  assert.ok(row.commonsQuery.split(' ').length <= 2);
  assert.ok(rejected.some((r) => r.startsWith('stillQuery:')), rejected.join());
  assert.ok(!/documentary|scene \d/.test(row.stillQuery));

  // Top-N / review / gameplay (non-gaming) rejected; gaming exempt.
  for (const q of ['Ben Shapiro top 5 moments', 'Ben Shapiro speech review', 'Ben Shapiro speech gameplay']) {
    const v = engine.validateSmartRow({
      entity: 'Ben Shapiro', sceneClass: 'person_speech', role: 'anchor',
      youtubeQuery: q, youtubeQueryAlt: 'Ben Shapiro debate footage',
      commonsQuery: 'Ben Shapiro', stillQuery: 'Ben Shapiro speaking',
    }, s, CTX);
    assert.notEqual(v.row.youtubeQuery, q, q);
  }
  assert.equal(engine.negativeTermIn('gta gameplay streets', { genreId: 'gaming_gta' }), '');

  // Anchor without validated entity demotes; support person impersonation cleared.
  const demoted = engine.validateSmartRow({
    entity: 'Nobody Known', sceneClass: 'person_speech', role: 'anchor',
    youtubeQuery: 'university speech debate', youtubeQueryAlt: 'campus speech footage',
    commonsQuery: 'university speech', stillQuery: 'university speech podium',
  }, shot({ query: 'university speech debate', clipQuery: 'university speech' }), CTX);
  assert.notEqual(demoted.row.role, 'anchor');
  const support = engine.validateSmartRow({
    entity: 'Ben Shapiro', sceneClass: 'person_speech', role: 'support',
    youtubeQuery: 'university campus students', youtubeQueryAlt: 'campus debate hall',
    commonsQuery: 'Ben Shapiro', stillQuery: 'university campus students',
  }, s, CTX);
  assert.equal(support.row.entity, '');
  assert.notEqual(support.row.commonsQuery, 'Ben Shapiro');

  // Length limits: youtube 2-7, commons 1-2, still 2-6.
  const long = engine.validateSmartRow({
    entity: 'Ben Shapiro', sceneClass: 'person_speech', role: 'anchor',
    youtubeQuery: 'Ben Shapiro university speech debate campus students questions answers today',
    youtubeQueryAlt: 'Ben Shapiro debate', commonsQuery: 'Ben Shapiro speech',
    stillQuery: 'Ben Shapiro speaking',
  }, s, CTX);
  assert.ok(long.rejected.some((r) => r.startsWith('youtubeQuery:length')), long.rejected.join());
  assert.ok(long.row.youtubeQuery.split(' ').length <= 7);
});

test('fallback row is the deterministic Phase 1 query set', () => {
  const row = engine.fallbackRow(
    shot({ query: 'Fallout Rihanna makeup artist brushes scene 110 documentary', clipQuery: 'Rihanna makeup', stockOk: true }),
    { title: 'Rihanna', genreId: 'celebrity_culture', scriptText: 'Rihanna built a makeup empire.' },
  );
  assert.equal(row.role, 'support');
  assert.ok(!/scene 110|documentary/.test(row.stillQuery), row.stillQuery);
  assert.ok(row.commonsQuery.split(' ').length <= 2);
  assert.ok(row.youtubeQuery.split(' ').length >= 2);
});

test('batching: <=24 scenes, clustered, max 2 concurrent, dedupe identical scenes', async () => {
  const shots = Array.from({ length: 60 }, (_, i) => shot({
    index: i,
    query: `Ben Shapiro university speech scene ${i}`,
    clipQuery: 'Ben Shapiro speech',
    clipZone: i < 15 ? 'intro' : i < 42 ? 'mid' : 'end',
  }));
  // Two identical scenes dedupe to one representative.
  shots[1] = { ...shots[0], index: 1 };
  const { batches } = engine.planBatches(shots, CTX, {});
  assert.ok(batches.every((b) => b.length <= 24));
  assert.equal(batches.flat().length, 59, 'identical scene deduped');

  let inFlight = 0; let maxInFlight = 0; let calls = 0;
  const { stats } = await engine.runSmartQueryEngine({
    shots, ...CTX, workDir: tmp(), cachePath: '',
    inferFn: async (opts) => {
      calls += 1; inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      const scenes = opts.messages[1].content.split('\n')
        .filter((l) => l.startsWith('{')).map((l) => JSON.parse(l))
        .map((s) => ({
          shot: s.shot, entity: 'Ben Shapiro', sceneClass: 'person_speech', role: 'anchor',
          youtubeQuery: 'Ben Shapiro university speech', youtubeQueryAlt: 'Ben Shapiro debate footage',
          commonsQuery: 'Ben Shapiro', stillQuery: 'Ben Shapiro speaking university',
        }));
      return { data: { scenes } };
    },
  });
  assert.ok(calls >= 3, `batched, not one call per scene (${calls})`);
  assert.ok(maxInFlight <= 2, `max 2 concurrent (saw ${maxInFlight})`);
  assert.equal(stats.llm, 60);
});

test('fail-open: inference throw + batch timeout -> fallback rows, job continues', async () => {
  const shots = [shot(), shot({ index: 1, query: 'Karachi streets', clipQuery: 'Karachi streets' })];
  const { stats } = await engine.runSmartQueryEngine({
    shots, ...CTX, workDir: tmp(), cachePath: '',
    inferFn: async () => { throw new Error('pool down'); },
  });
  assert.equal(stats.fallback, 2);
  assert.ok(shots.every((s) => s.youtubeQuery && s.commonsQuery && s.stillQuery));

  const slow = [shot()];
  const t0 = Date.now();
  const res = await engine.runSmartQueryEngine({
    shots: slow, ...CTX, workDir: tmp(), cachePath: '',
    batchTimeoutMs: 60, totalTimeoutMs: 200,
    inferFn: () => new Promise(() => {}), // hangs forever
  });
  assert.ok(Date.now() - t0 < 2000, 'bounded by batch timeout');
  assert.equal(res.stats.fallback, 1);
  assert.ok(slow[0].youtubeQuery);
});

test('cache hit = zero inference; checkpoint resume = zero inference, identical queries', async () => {
  const dir = tmp();
  const cachePath = path.join(dir, 'cache.json');
  const mk = () => [shot(), shot({ index: 1, query: 'Karachi streets traffic', clipQuery: 'Karachi streets', stockOk: true })];
  const inferFn = async (opts) => ({
    data: {
      scenes: opts.messages[1].content.split('\n').filter((l) => l.startsWith('{'))
        .map((l) => JSON.parse(l)).map((s) => (s.shot === 0
          ? { shot: 0, entity: 'Ben Shapiro', sceneClass: 'person_speech', role: 'anchor', youtubeQuery: 'Ben Shapiro university speech', youtubeQueryAlt: 'Ben Shapiro debate footage', commonsQuery: 'Ben Shapiro', stillQuery: 'Ben Shapiro speaking university' }
          : { shot: s.shot, entity: 'Karachi', sceneClass: 'city_place', role: 'support', youtubeQuery: 'Karachi streets', youtubeQueryAlt: 'Karachi skyline timelapse', commonsQuery: 'Karachi', stillQuery: 'Karachi streets traffic' })),
    },
  });
  const work1 = path.join(dir, 'job1'); fs.mkdirSync(work1);
  const first = await engine.runSmartQueryEngine({ shots: mk(), ...CTX, workDir: work1, cachePath, inferFn });
  assert.equal(first.stats.llm, 2);
  assert.ok(fs.existsSync(path.join(work1, 'media-queries.json')), 'checkpoint written');

  // Same job resumed: checkpoint, inferFn must not be called.
  const resumedShots = mk();
  const resumed = await engine.runSmartQueryEngine({
    shots: resumedShots, ...CTX, workDir: work1, cachePath,
    inferFn: async () => { throw new Error('must not be called'); },
  });
  assert.equal(resumed.stats.checkpoint, 2);
  assert.equal(resumedShots[0].youtubeQuery, 'Ben Shapiro university speech');

  // Different job, same scenes: cross-job cache, zero inference.
  const work2 = path.join(dir, 'job2'); fs.mkdirSync(work2);
  const cachedShots = mk();
  const cached = await engine.runSmartQueryEngine({
    shots: cachedShots, ...CTX, workDir: work2, cachePath,
    inferFn: async () => { throw new Error('must not be called'); },
  });
  assert.equal(cached.stats.cache, 2);
  assert.equal(cachedShots[1].youtubeQuery, 'Karachi streets');
});

test('kill-switch: engine skipped, shots untouched (Phase 1 byte-for-byte)', async () => {
  const shots = [shot()];
  const before = JSON.stringify(shots);
  const { stats } = await engine.runSmartQueryEngine({
    shots, ...CTX, workDir: tmp(), cachePath: '',
    env: { MUSE_DOCUMENTARY_SMART_QUERIES: '0' },
    inferFn: async () => { throw new Error('must not be called'); },
  });
  assert.ok(stats.skipped.includes('kill-switch'));
  assert.equal(JSON.stringify(shots), before);
});

test('lane activation: sceneClass wins over genre, end cheap, person never generic', () => {
  const celeb = engine.laneForSmartShot({ genreId: 'celebrity_culture', zone: 'intro', shot: { sceneClass: 'person_performance', role: 'anchor' } });
  assert.deepEqual([celeb.id, celeb.commonsMaxSearches, celeb.genericAllowed], ['entity-person', 1, false]);
  // City support inside a celebrity video is lane D, not A.
  const city = engine.laneForSmartShot({ genreId: 'celebrity_culture', zone: 'intro', shot: { sceneClass: 'city_place', role: 'support' } });
  assert.deepEqual([city.id, city.commonsMaxSearches, city.genericAllowed], ['city-support', 2, true]);
  const hist = engine.laneForSmartShot({ genreId: 'general', zone: 'mid', shot: { sceneClass: 'historical_event', role: 'evidence' } });
  assert.deepEqual([hist.id, hist.commonsMaxSearches], ['commons-first', 3]);
  const product = engine.laneForSmartShot({ genreId: 'tech', zone: 'intro', shot: { sceneClass: 'product_brand', role: 'anchor' } });
  assert.equal(product.ytFirst, true);
  const end = engine.laneForSmartShot({ genreId: 'wildlife_nature', zone: 'end', shot: { sceneClass: 'wildlife', role: 'anchor' } });
  assert.equal(end.commonsMaxSearches, 1);
  assert.equal(end.cheapEnd, true);
  assert.equal(engine.laneForSmartShot({ shot: {} }), null, 'no sceneClass -> Phase 1 lane');
});

test('attempted zones unchanged by the engine (quotas decided before it runs)', async () => {
  const raw = Array.from({ length: 60 }, (_, i) => ({
    kind: 'image', durationSec: 6, beat: 'development',
    query: `Rihanna concert stage scene ${i}`, clipQuery: 'Rihanna concert',
    stockOk: i % 3 === 2, title: `Shot ${i}`,
  }));
  const normalized = documentary.normalizeShots(raw, 60 * 144, { title: 'Rihanna' });
  const before = normalized.map((s) => `${s.clipZone}:${s.kind}`);
  await engine.runSmartQueryEngine({
    shots: normalized, title: 'Rihanna', genreId: 'celebrity_culture',
    scriptText: 'Rihanna performed live.', workDir: tmp(), cachePath: '',
    inferFn: async () => { throw new Error('pool down'); },
  });
  assert.deepEqual(normalized.map((s) => `${s.clipZone}:${s.kind}`), before);
  const attempted = normalized.filter((s) => s.kind === 'video').length;
  assert.equal(attempted, 27, '60-shot HIS 80/40/20 attempted = 12/11/4');
});

test('planner hints: schema carries entity/sceneClass/role, normalize preserves them', () => {
  const props = documentary.SHOTS_PLAN_SCHEMA.json_schema.schema.properties.shots.items.properties;
  assert.ok(props.entity && props.sceneClass && props.role);
  assert.deepEqual(props.role.enum, ['anchor', 'evidence', 'support']);
  const normalized = documentary.normalizeShots([
    { kind: 'video', durationSec: 6, beat: 'hook', query: 'Karachi streets', clipQuery: 'Karachi streets', entity: 'Karachi', sceneClass: 'city_place', role: 'support', title: 'City' },
    { kind: 'image', durationSec: 6, beat: 'development', query: 'Ben Shapiro speech', clipQuery: 'Ben Shapiro speech', entity: 'Ben Shapiro', sceneClass: 'person_speech', role: 'anchor', title: 'Speech' },
    { kind: 'image', durationSec: 6, beat: 'closing', query: 'bogus class', clipQuery: 'bogus', entity: 'X', sceneClass: 'nonsense', role: 'bogus', title: 'End' },
  ], 3 * 144, { title: 'Test' });
  assert.equal(normalized[0].entity, 'Karachi');
  assert.equal(normalized[0].sceneClass, 'city_place');
  assert.equal(normalized[0].clipRole, 'support');
  assert.equal(normalized[2].sceneClass, '', 'invalid sceneClass dropped');
  const prompt = documentary.buildShotsPlanMessages({
    title: 'Test', scriptText: 'Narration.', voiceDurationSec: 60, targetDurationMinutes: 1, channel: {},
  })[0].content;
  assert.ok(prompt.includes('entity') && prompt.includes('sceneClass') && prompt.includes('role'));
});

test('research: supplied queries verbatim, exact used queries returned + checkpointed, deviation logged', async () => {
  const workDir = tmp();
  const shots = Array.from({ length: 8 }, (_, i) => ({
    kind: 'video', clipQuery: 'perfume bottles', stockOk: true,
    query: `perfume bottles shelf ${i}`, clipZone: 'intro',
    entity: '', sceneClass: 'generic_support', role: 'support',
    youtubeQuery: 'perfume bottles display', youtubeQueryAlt: 'perfume bottles shelf footage',
  }));
  let promptSeen = '';
  const inferFn = async (req) => {
    // researchMediaPlan goes through inferWithMuse; the low-level
    // inferFn receives the bridge request shape.
    promptSeen = JSON.stringify(req);
    return {
      content: JSON.stringify({
        clusters: [{
          cluster: 0,
          query: 'perfume bottles display',
          queries: ['perfume bottles display', 'perfume bottles shelf footage'],
          urls: [
            { url: 'https://www.youtube.com/watch?v=AAAAAAAAAAA', title: 'Perfume Bottles Display Shelf', channel: 'X' },
            { url: 'https://www.youtube.com/watch?v=BBBBBBBBBBB', title: 'Perfume Haul Unboxing', channel: 'Y' },
            { url: 'https://www.youtube.com/watch?v=CCCCCCCCCCC', title: 'Bottles on a table', channel: 'Z' },
          ],
        }],
      }),
    };
  };
  const result = await documentary.researchMediaPlan({
    job: { jobId: 'test', title: 'Perfume' }, shots, workDir, inferFn,
  });
  assert.ok(promptSeen.includes('perfume bottles display'), 'supplied youtubeQuery in researcher prompt');
  assert.ok(promptSeen.includes('perfume bottles shelf footage'), 'supplied youtubeQueryAlt in researcher prompt');
  assert.ok(promptSeen.includes('VERBATIM'), 'verbatim instruction');
  assert.equal(result.supplied, 1);
  const plan = JSON.parse(fs.readFileSync(path.join(workDir, 'media-plan.json'), 'utf8'));
  assert.deepEqual(plan.clusterDetail[0].suppliedQueries,
    ['perfume bottles display', 'perfume bottles shelf footage']);
  assert.deepEqual(plan.clusterDetail[0].usedQueries,
    ['perfume bottles display', 'perfume bottles shelf footage']);
  assert.equal(plan.clusterDetail[0].queryDeviation, false);
});

test('research validation improvement (offline measurable): smart-query tokens rescue on-subject titles the clipQuery gate dropped', async () => {
  // Phase 1: clipQuery "fragrance shelf" — a title "Perfume Bottles
  // Display" shares zero subject tokens and is dropped weak-title.
  // Phase 2: supplied youtubeQuery tokens join the gate, so the
  // same on-subject title supplies. Junk still drops.
  const workDir = tmp();
  const shots = Array.from({ length: 8 }, (_, i) => ({
    kind: 'video', clipQuery: 'fragrance shelf', stockOk: true,
    query: `fragrance shelf display ${i}`, clipZone: 'intro',
    entity: '', sceneClass: 'generic_support', role: 'support',
    youtubeQuery: 'perfume bottles display', youtubeQueryAlt: 'perfume bottles shelf',
  }));
  const inferFn = async () => ({
    content: JSON.stringify({
      clusters: [{
        cluster: 0, query: 'perfume bottles display',
        queries: ['perfume bottles display', 'perfume bottles shelf'],
        urls: [
          { url: 'https://www.youtube.com/watch?v=AAAAAAAAAAA', title: 'Perfume Bottles Display Counter', channel: 'X' },
          { url: 'https://www.youtube.com/watch?v=BBBBBBBBBBB', title: 'Perfume Haul Unboxing', channel: 'Y' },
        ],
      }],
    }),
  });
  const result = await documentary.researchMediaPlan({
    job: { jobId: 'test', title: 'Perfume' }, shots, workDir, inferFn,
  });
  assert.equal(result.supplied, 1, 'on-subject title supplies via smart-query tokens');
  assert.ok(result.droppedByReason.negative >= 1, 'haul junk still dropped');
});

test('research clusters key on entity+sceneClass; zone-aimed URL supply', () => {
  const shots = [
    { kind: 'video', clipQuery: 'Rihanna concert', query: 'a', entity: 'Rihanna', sceneClass: 'person_performance', role: 'anchor', clipZone: 'intro', youtubeQuery: 'Rihanna concert performance live' },
    { kind: 'video', clipQuery: 'Rihanna stage', query: 'b', entity: 'Rihanna', sceneClass: 'person_performance', role: 'anchor', clipZone: 'intro', youtubeQuery: 'Rihanna live concert' },
    { kind: 'video', clipQuery: 'Karachi streets', query: 'c', entity: 'Karachi', sceneClass: 'city_place', role: 'support', clipZone: 'end', stockOk: true, youtubeQuery: 'Karachi streets' },
    { kind: 'image', clipQuery: 'Rihanna concert', query: 'd', entity: 'Rihanna', sceneClass: 'person_performance', role: 'anchor' },
  ];
  const clusters = documentary.clusterVideoShots(shots);
  assert.equal(clusters.length, 2);
  assert.equal(clusters[0].entity, 'Rihanna');
  assert.deepEqual(clusters[0].shotIndices, [0, 1]);
  assert.ok(clusters[0].suppliedQueries.includes('Rihanna concert performance live'));
  assert.equal(clusters[1].support, true);
  // Zone-aimed supply: end-only cluster capped at 2, intro up to 20 (more intro URLs, media-ladder fix).
  assert.equal(documentary.researchUrlsWanted({ shotIndices: new Array(14), zones: ['end'] }), 2);
  assert.equal(documentary.researchUrlsWanted({ shotIndices: new Array(14), zones: ['mid'] }), 10);
  assert.equal(documentary.researchUrlsWanted({ shotIndices: new Array(24), zones: ['intro'] }), 20);
  assert.equal(documentary.researchUrlsWanted({ shotIndices: [0] }), 5, 'bounded supply floor');
});

test('commons ladder seeds from smart commonsQuery first', async () => {
  const ladder = mediaSpeed.buildCommonsLadder({
    clipQuery: 'Rihanna concert stage', query: 'Rihanna concert',
    seedQuery: 'Rihanna', maxSearches: 3,
    sceneClassTokens: new Set(['city']),
  });
  assert.equal(ladder[0], 'Rihanna');
  assert.ok(ladder.length <= 3);

  const searched = [];
  const ctx = {
    job: { title: 'Rihanna' }, topicTag: '',
    usedMediaUrls: new Set(), deadMediaUrls: new Set(),
    budgets: documentary.mediaBudgets({}),
    env: {},
    overrides: { searchCommonsFn: async (q) => { searched.push(q); return []; } },
  };
  const got = await documentary.fetchCommonsClipPdf(
    'Rihanna concert stage lights', '/tmp/unused.mp4', '/tmp/unused', 7, ctx,
    { clipQuery: 'Rihanna concert', commonsQuery: 'Rihanna', commonsMaxSearches: 3 },
  );
  assert.equal(got, null);
  assert.equal(searched[0], 'Rihanna', 'smart commonsQuery is the first Commons search');
});

test('ladder/still consume engine fields (clipOpts + stillQuery wiring)', async () => {
  const dir = tmp();
  const projectDir = path.join(dir, 'project');
  const workDir = path.join(dir, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const seen = { commonsOpts: null, stillQuery: null };
  const shots = [
    {
      index: 0, beat: 'hook', kind: 'video', from: 0, dur: 144,
      query: 'Rihanna concert stage scene 1 documentary', clipQuery: 'Rihanna concert',
      clipZone: 'intro', clipRole: 'anchor', role: 'anchor', entity: 'Rihanna',
      sceneClass: 'person_performance', youtubeQuery: 'Rihanna concert performance live',
      commonsQuery: 'Rihanna', stillQuery: 'Rihanna concert stage',
    },
    {
      index: 1, beat: 'closing', kind: 'image', from: 144, dur: 144,
      query: 'Karachi streets scene 2 documentary', clipQuery: 'Karachi streets',
      clipZone: 'end', clipRole: 'support', role: 'support', entity: 'Karachi',
      sceneClass: 'city_place', stockOk: true,
      youtubeQuery: 'Karachi streets', commonsQuery: 'Karachi',
      stillQuery: 'Karachi streets traffic',
    },
  ];
  const writeStill = (imgStem) => {
    const dest = `${imgStem}.jpg`;
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, Buffer.alloc(2048, 9));
    return { assetType: 'image', assetPath: `images/${path.basename(dest)}`, source: `https://example.com/${path.basename(dest)}` };
  };
  await documentary.resolveDocumentaryMedia({
    shots, projectDir, workDir,
    job: { jobId: 'test-phase2', title: 'Rihanna in Karachi' },
    topicTag: 'RIHANNA', pythonBin: 'python3',
    renderWidth: 1920, renderHeight: 1080,
    onProgress: () => {},
    mediaCheckpointPath: path.join(dir, 'media-checkpoint.json'),
    inputDigest: 'test', genreId: 'celebrity_culture',
    overrides: {
      mediaPlan: { youtubeUrls: [] },
      commonsClipFn: async (query, clipFile, rawStem, clipDur, ctx, opts) => {
        if (!seen.commonsOpts) seen.commonsOpts = opts;
        return null;
      },
      stillFn: async (query, imgStem) => {
        if (query.includes('Karachi')) seen.stillQuery = query;
        return writeStill(imgStem);
      },
    },
  });
  assert.equal(seen.commonsOpts.commonsQuery, 'Rihanna');
  assert.equal(seen.commonsOpts.entity, 'Rihanna');
  assert.equal(seen.commonsOpts.sceneClass, 'person_performance');
  assert.equal(seen.commonsOpts.commonsMaxSearches, 1, 'entity-person lane: 1 Commons probe');
  assert.equal(seen.stillQuery, 'Karachi streets traffic', 'still rung uses smart stillQuery, not the junk query');
});
