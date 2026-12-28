'use strict';

// Dec 28 clip-yield fix: PM001 landed 3/240 clips. Root causes:
// planner demanded impossible URL recall (zero supplied), Commons
// searched long archival sentences literally, gate read title only
// (canonical Hindenburg clip rejected), busy-search empties cached
// for the whole build, long sources consumed by one shot.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const documentary = require('../adapters/documentary');

test('deriveClipQuery: long archival sentence reduces to subject phrase', () => {
  const q = documentary.deriveClipQuery({
    query: 'Hindenburg Lakehurst 1937 silver airship descending through low cloud over wet field wide archival view',
  });
  assert.ok(q.toLowerCase().includes('hindenburg'), q);
  assert.ok(q.split(' ').length <= 3, q);
  assert.ok(!/archival|view|cloud/i.test(q), q);
});

test('deriveClipQuery: planner clipQuery wins, capped at 5 words', () => {
  assert.equal(
    documentary.deriveClipQuery({ clipQuery: 'steam locomotive station', query: 'whatever long sentence here' }),
    'steam locomotive station',
  );
});

test('normalizeShots: every shot carries a clipQuery, promoted included', () => {
  const plan = Array.from({ length: 20 }, (_, i) => ({
    kind: 'image', durationSec: 6,
    query: `Hindenburg airship scene ${i} archival photograph wide view`,
    title: `Shot ${i}`,
  }));
  const out = documentary.normalizeShots(plan, 20 * 180, { title: 'Hindenburg' });
  assert.ok(out.every((s) => s.clipQuery && s.clipQuery.length > 2));
  assert.ok(out.filter((s) => s.kind === 'video').length >= 8);
});

test('gate: categories + synonyms corroborate the canonical clip', () => {
  // Title alone shares neither subject token; categories do.
  assert.equal(documentary.commonsTitleMatchesQuery(
    '1937-05-10 Special Release - Zeppelin Explodes Scores Dead.ogv',
    'Hindenburg disaster',
  ), false);
  assert.equal(documentary.commonsTitleMatchesQuery(
    '1937-05-10 Special Release - Zeppelin Explodes Scores Dead.ogv',
    'Hindenburg disaster',
    'Hindenburg disaster Media from the Prelinger Archives',
  ), true);
  // Synonym: airship query, zeppelin title + explodes.
  assert.equal(documentary.commonsTitleMatchesQuery(
    'Zeppelin Explodes Scores Dead.ogv', 'airship explosion',
  ), true);
  // Two-token rule intact: one shared word still rejects.
  assert.equal(documentary.commonsTitleMatchesQuery(
    'Steam locomotive at the station.ogv', 'Hindenburg disaster',
    'Railway stations',
  ), false);
});

test('searchCommonsVideos: busy error payload retries, never returns empty', async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls += 1;
    if (calls < 3) {
      return {
        ok: true,
        json: async () => ({ error: { code: 'cirrussearch-too-busy-error', info: 'too busy' } }),
      };
    }
    return {
      ok: true,
      json: async () => ({
        query: {
          pages: {
            1: {
              title: 'File:Hindenburg Explodes.webm',
              categories: [{ title: 'Category:Hindenburg disaster' }],
              videoinfo: [{
                url: 'https://upload.wikimedia.org/x.webm', width: 640, height: 480,
                duration: 60, mime: 'video/webm',
                descriptionurl: 'https://commons.wikimedia.org/wiki/File:Hindenburg_Explodes.webm',
                derivatives: [],
              }],
            },
          },
        },
      }),
    };
  };
  const videos = await documentary.searchCommonsVideos('Hindenburg', {
    fetchFn, sleepFn: async () => {},
  });
  assert.equal(calls, 3);
  assert.equal(videos.length, 1);
  assert.deepEqual(videos[0].categories, ['Hindenburg disaster']);
});

test('clusterVideoShots: same-subject video shots cluster, images excluded', () => {
  const shots = [
    { kind: 'video', clipQuery: 'Hindenburg disaster', query: 'a' },
    { kind: 'image', clipQuery: 'Hindenburg disaster', query: 'b' },
    { kind: 'video', clipQuery: 'Hindenburg airship', query: 'c' },
    { kind: 'video', clipQuery: 'steam locomotive', query: 'd' },
  ];
  const clusters = documentary.clusterVideoShots(shots);
  assert.equal(clusters.length, 2);
  assert.deepEqual(clusters[0].shotIndices, [0, 2]);
  assert.deepEqual(clusters[1].shotIndices, [3]);
});

test('researchMediaPlan: validates URLs, writes media-plan.json, fail-open shape', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clip-yield-'));
  const shots = Array.from({ length: 8 }, (_, i) => ({
    kind: 'video', clipQuery: 'Hindenburg disaster',
    query: `Hindenburg disaster shot ${i}`,
  }));
  const inferFn = async () => ({
    content: JSON.stringify({
      clusters: [{
        cluster: 0,
        urls: [
          { url: 'https://www.youtube.com/watch?v=AAAAAAAAAAA', title: 'Hindenburg Disaster Newsreel 1937', channel: 'Archive' },
          { url: 'https://www.youtube.com/shorts/BBBBBBBBBBB', title: 'Hindenburg Disaster short', channel: 'X' },
          { url: 'https://www.youtube.com/watch?v=CCCCCCCCCCC', title: 'Cooking pasta at home', channel: 'Food' },
          { url: 'not a url', title: 'Hindenburg Disaster', channel: 'Y' },
        ],
      }],
    }),
  });
  const result = await documentary.researchMediaPlan({
    job: { jobId: 'test', title: 'Hindenburg' }, shots, workDir, inferFn,
  });
  assert.equal(result.supplied, 1);
  const plan = JSON.parse(fs.readFileSync(path.join(workDir, 'media-plan.json'), 'utf8'));
  assert.equal(plan.youtube['0'][0].url, 'https://www.youtube.com/watch?v=AAAAAAAAAAA');
  assert.equal(Object.keys(plan.youtube).length, 8);
  // Second call: checkpoint exists, no inference spent.
  const again = await documentary.researchMediaPlan({
    job: { jobId: 'test', title: 'Hindenburg' }, shots, workDir,
    inferFn: async () => { throw new Error('must not be called'); },
  });
  assert.ok(again.skipped);
});
