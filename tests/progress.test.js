'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createProgressReporter} = require('../lib/progress');

test('progress reporter: monotonic, counts, throttle, failure labelled', () => {
  const events = [];
  const r = createProgressReporter((pct, msg, adv) => events.push({pct, msg, adv}),
    {prefix: '[adaptive-explainer]', intervalMs: 60000});
  r.stage(22, 'Synthesizing narration · 8 takes in parallel (4 workers)');
  r.count(30, 4, 4, 12, 'Designing beats', 'batches in parallel (cap 4 workers)');
  r.count(30, 4, 4, 12, 'Designing beats', 'batches in parallel (cap 4 workers)'); // dup throttled
  r.count(30, 4, 12, 12, 'Designing beats');
  r.stage(20, 'percent must not go backwards');
  r.fail(34, 'design', new Error('worker hiccup'));
  const pcts = events.filter(e => e.adv).map(e => e.pct);
  assert.deepEqual([...pcts].sort((a, b) => a - b), pcts, 'monotonic');
  assert.ok(events[0].msg.startsWith('[adaptive-explainer] Synthesizing'));
  assert.ok(events.some(e => e.msg.includes('Designing beats 4/12')));
  assert.ok(events.some(e => e.msg.includes('Designing beats 12/12')));
  const fail = events.at(-1);
  assert.equal(fail.adv, false);
  assert.ok(fail.msg.includes('Failed at design: worker hiccup'));
});
