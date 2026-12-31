'use strict';

// Dec 31 Phase 1: Commons ladder 5->3 (intitle deleted), head-noun
// validation, still-query cleanup, balance lanes, research gate.
const test = require('node:test');
const assert = require('node:assert/strict');
const mediaSpeed = require('../lib/mediaSpeed');
const documentary = require('../adapters/documentary');

const SCENE = new Set(['savanna', 'wildlife', 'city', 'ocean', 'forest', 'grassland']);

test('commons ladder v2: max 3 searches, never intitle, no junk head', () => {
  for (const clipQuery of ['honey badger', 'premium shelf', 'empty studio', 'royal procession', 'fan queue', 'Rihanna concert']) {
    const ladder = mediaSpeed.buildCommonsLadder({
      clipQuery, query: `${clipQuery} savanna scene`, allowGeneric: true,
      maxSearches: 3, sceneClassTokens: SCENE,
    });
    assert.ok(ladder.length <= 3, `${clipQuery}: ${ladder}`);
    assert.ok(ladder.every((q) => !q.includes('intitle:')), `${clipQuery}: ${ladder}`);
    assert.ok(ladder.every((q) => !['premium', 'empty', 'royal', 'fan'].includes(q)),
      `${clipQuery} junk head rung: ${ladder}`);
  }
  assert.deepEqual(
    mediaSpeed.buildCommonsLadder({ clipQuery: 'premium shelf', query: '', sceneClassTokens: SCENE }),
    ['shelf'],
  );
  assert.deepEqual(
    mediaSpeed.buildCommonsLadder({ clipQuery: 'honey badger', query: 'honey badger savanna', sceneClassTokens: SCENE }),
    ['honey badger', 'badger', 'badger savanna'],
  );
});

test('commons ladder: lane budget caps searches (probe=1, support=2)', () => {
  const probe = mediaSpeed.buildCommonsLadder({
    clipQuery: 'Rihanna concert', query: 'Rihanna concert stage',
    maxSearches: 1, sceneClassTokens: SCENE,
  });
  assert.deepEqual(probe, ['Rihanna concert']);
  const legacy = mediaSpeed.buildCommonsLadder({
    clipQuery: 'honey badger', query: 'honey badger savanna',
    allowGeneric: true, maxSearches: 5, ladderV2: false, sceneClassTokens: SCENE,
  });
  assert.ok(legacy.some((q) => q.includes('intitle:')), 'kill-switch restores legacy ladder');
});

test('head-noun validation: stoplist and verb forms rejected, proper/scene kept', () => {
  for (const w of ['premium', 'empty', 'red', 'fan', 'royal', 'stage', 'document', 'business', 'sprinting']) {
    assert.equal(mediaSpeed.isValidHeadNoun(w, { sceneClassTokens: SCENE }), false, w);
  }
  for (const w of ['Rihanna', 'shelf', 'studio', 'procession', 'savanna', 'badger']) {
    assert.equal(mediaSpeed.isValidHeadNoun(w, { sceneClassTokens: SCENE }), true, w);
  }
});

test('still cleaner: anchor keeps entity, support scene-only, junk stripped', () => {
  const q = 'Fallout Rihanna makeup artist brushes scene 110 documentary';
  assert.equal(
    mediaSpeed.cleanStillQuery(q, { role: 'anchor', entityTokens: ['Rihanna'] }),
    'Rihanna makeup artist brushes',
  );
  assert.equal(
    mediaSpeed.cleanStillQuery(q, { role: 'support', stockOk: true, entityTokens: ['Rihanna'] }),
    'makeup artist brushes',
  );
  // Niche anchor survives for the relatedness gate.
  assert.equal(
    mediaSpeed.cleanStillQuery('GTA VI empty street scene 3 documentary', {
      role: 'support', stockOk: true, entityTokens: ['GTA'], anchorLabel: 'GTA VI',
    }),
    'GTA VI empty street',
  );
  // Wrong-franchise anchor strips even when planner-anchored.
  assert.equal(
    mediaSpeed.cleanStillQuery('Fallout Rihanna makeup counter scene 163 documentary', {
      role: 'anchor', entityTokens: ['Fallout Rihanna'], stripLeadingWords: ['Fallout'],
    }),
    'Rihanna makeup counter',
  );
  // Duplicates collapse.
  assert.equal(
    mediaSpeed.cleanStillQuery('Karachi Karachi streets documentary', { role: 'support', stockOk: true }),
    'Karachi streets',
  );
});

test('balance lanes: entity-person probe, commons-first wildlife/history, product ytFirst, end cheap', () => {
  const celeb = mediaSpeed.mediaLaneFor({
    genreId: 'celebrity_culture', zone: 'intro',
    shot: { clipQuery: 'Rihanna concert', query: 'Rihanna concert stage' },
  });
  assert.equal(celeb.id, 'entity-person');
  assert.equal(celeb.commonsMaxSearches, 1);
  assert.equal(celeb.genericAllowed, false);

  const royalPerson = mediaSpeed.mediaLaneFor({
    genreId: 'history_royal', zone: 'mid',
    shot: { clipQuery: 'Prince Edward', query: 'Prince Edward portrait' },
  });
  assert.equal(royalPerson.id, 'entity-person');

  const royalEvent = mediaSpeed.mediaLaneFor({
    genreId: 'history_royal', zone: 'mid',
    shot: { clipQuery: 'coronation ceremony', query: 'coronation ceremony palace' },
  });
  assert.equal(royalEvent.id, 'commons-first');
  assert.equal(royalEvent.commonsMaxSearches, 3);

  for (const genreId of ['wildlife_nature', 'engineering_transport']) {
    const lane = mediaSpeed.mediaLaneFor({
      genreId, zone: 'intro',
      shot: { clipQuery: 'honey badger', query: 'honey badger savanna' },
    });
    assert.equal(lane.id, 'commons-first', genreId);
    assert.equal(lane.commonsMaxSearches, 3, genreId);
  }

  const product = mediaSpeed.mediaLaneFor({
    genreId: 'tech', zone: 'intro',
    shot: { clipQuery: 'iPhone launch', query: 'iPhone launch stage' },
  });
  assert.equal(product.id, 'product');
  assert.equal(product.ytFirst, true);
  assert.equal(product.commonsMaxSearches, 1);

  const support = mediaSpeed.mediaLaneFor({
    genreId: 'celebrity_culture', zone: 'mid',
    shot: { clipQuery: 'city crowd', query: 'city crowd street', stockOk: true },
  });
  assert.equal(support.id, 'support');
  assert.equal(support.commonsMaxSearches, 2);
  assert.equal(support.genericAllowed, true);

  const end = mediaSpeed.mediaLaneFor({
    genreId: 'wildlife_nature', zone: 'end',
    shot: { clipQuery: 'honey badger', query: 'honey badger savanna' },
  });
  assert.equal(end.commonsMaxSearches, 1);
  assert.equal(end.cheapEnd, true);
});

test('negative title list: haul/tutorial/top-N rejected, subject footage kept', () => {
  assert.ok(documentary.clipTitleHasNegativeSignal('GRWM Makeup Haul 2026', 'makeup brushes'));
  assert.ok(documentary.clipTitleHasNegativeSignal('Top 5 Rihanna Moments', 'Rihanna concert'));
  assert.ok(documentary.clipTitleHasNegativeSignal('Perfume Routine Tutorial', 'perfume bottles'));
  assert.equal(documentary.clipTitleHasNegativeSignal('Rihanna Live Concert Performance', 'Rihanna concert'), '');
});

test('research gate: support cluster needs 2 title tokens, anchor needs entity', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase1-research-'));
  const shots = Array.from({ length: 8 }, (_, i) => ({
    kind: 'video', clipQuery: 'perfume bottles', stockOk: true,
    query: `perfume bottles shelf ${i}`,
  }));
  const inferFn = async () => ({
    content: JSON.stringify({
      clusters: [{
        cluster: 0, query: 'perfume bottles display',
        urls: [
          { url: 'https://www.youtube.com/watch?v=AAAAAAAAAAA', title: 'Perfume Bottles Display Shelf', channel: 'X' },
          { url: 'https://www.youtube.com/watch?v=BBBBBBBBBBB', title: 'Perfume Haul Unboxing', channel: 'Y' },
          { url: 'https://www.youtube.com/watch?v=CCCCCCCCCCC', title: 'Bottles on a table', channel: 'Z' },
        ],
      }],
    }),
  });
  const result = await documentary.researchMediaPlan({
    job: { jobId: 'test', title: 'Perfume' }, shots, workDir, inferFn,
  });
  assert.equal(result.supplied, 1);
  assert.ok(result.droppedByReason.negative >= 1);
  assert.ok(result.droppedByReason['weak-title'] >= 1);
});

test('zone budgets: intro 180s/4, mid 150s/3, end 110s/2 (measured serial costs)', () => {
  const budgets = documentary.mediaBudgets({});
  assert.deepEqual(budgets.zoneShotBudgetMs, { intro: 180000, mid: 150000, end: 110000 });
  assert.deepEqual(budgets.zoneCandidateCaps, { intro: 4, mid: 3, end: 2 });
});
