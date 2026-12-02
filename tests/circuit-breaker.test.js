'use strict';

// Per-host circuit breakers — hierarchy P0 (Nov 30, 2026).
// The stall-recovery layer already rested a host for 30s after ONE
// throttle (the cool-down registry). What it did NOT have was a
// breaker: nothing counted repeated failures, nothing named a host as
// DOWN, and nothing stopped the third, fourth, fifth call into a wall.
// These tests pin the breaker state machine (lib/circuitBreaker.js):
// closed -> 3 consecutive failures -> open -> half-open trial ->
// closed on success / open again (longer) on failure. A tripped
// breaker fails fast instead of retrying into a wall, and its state
// is visible — a dead host is named, not guessed.

const test = require('node:test');
const assert = require('node:assert/strict');

const { createCircuitBreaker } = require('../lib/circuitBreaker');

function makeBreaker(overrides = {}) {
  let nowMs = 0;
  const breaker = createCircuitBreaker({
    failureThreshold: 3,
    openMs: 30000,
    maxOpenMs: 120000,
    now: () => nowMs,
    ...overrides,
  });
  return { breaker, advance: (ms) => { nowMs += ms; }, now: () => nowMs };
}

test('breaker: closed, counts failures, and trips open on the third consecutive failure', () => {
  const { breaker } = makeBreaker();
  assert.equal(breaker.state('youtube').state, 'closed');
  assert.equal(breaker.allow('youtube'), true, 'a closed host allows calls');

  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').state, 'closed', 'one failure does not trip');
  assert.equal(breaker.state('youtube').failures, 1);
  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').state, 'closed', 'two failures do not trip');
  assert.equal(breaker.state('youtube').failures, 2);

  const tripped = breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(tripped.state, 'open', 'the third consecutive failure trips the breaker open');
  assert.equal(tripped.trips, 1);
  assert.equal(tripped.remainingMs, 30000, 'the first trip rests the host for the base window');
  assert.equal(breaker.allow('youtube'), false, 'an open breaker fails fast — no call is attempted');
});

test('breaker: a success resets the failure count — a host that answers is healthy', () => {
  const { breaker } = makeBreaker();
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteSuccess('youtube');
  assert.equal(breaker.state('youtube').failures, 0, 'the count resets on success');
  assert.equal(breaker.state('youtube').state, 'closed');
  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').state, 'closed', 'one failure after a success does not trip');
});

test('breaker: the open window ends in a half-open trial — success closes, failure re-opens longer', () => {
  const { breaker, advance } = makeBreaker();
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').state, 'open');

  advance(29999);
  assert.equal(breaker.allow('youtube'), false, '1ms before the window ends the breaker is still open');
  advance(1);
  assert.equal(breaker.allow('youtube'), true, 'the window ended: exactly one trial call is allowed');
  assert.equal(breaker.allow('youtube'), false, 'a second call while the trial is in flight is not allowed');
  assert.equal(breaker.state('youtube').state, 'half-open');

  // The trial failed: back to open, and the window doubled.
  breaker.noteFailure('youtube', 'HTTP 429');
  const reopened = breaker.state('youtube');
  assert.equal(reopened.state, 'open');
  assert.equal(reopened.trips, 2);
  assert.equal(reopened.remainingMs, 60000, 'the second trip rests the host twice as long');
  assert.equal(reopened.openMs, 60000);

  // The next window ends in a trial that succeeds: closed, count reset.
  advance(60000);
  assert.equal(breaker.allow('youtube'), true, 'the second window ended: one trial again');
  breaker.noteSuccess('youtube');
  const closed = breaker.state('youtube');
  assert.equal(closed.state, 'closed');
  assert.equal(closed.failures, 0);
  assert.equal(breaker.allow('youtube'), true, 'a closed host allows calls again');
});

test('breaker: the open window doubles per trip, capped at the max', () => {
  const { breaker, advance } = makeBreaker();
  const trip = () => {
    breaker.noteFailure('youtube', 'HTTP 429');
    breaker.noteFailure('youtube', 'HTTP 429');
    breaker.noteFailure('youtube', 'HTTP 429');
  };
  trip();
  assert.equal(breaker.state('youtube').openMs, 30000, 'trip 1: 30s');
  advance(30000);
  assert.equal(breaker.allow('youtube'), true, 'trial after trip 1');
  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').openMs, 60000, 'trip 2: 60s');
  advance(60000);
  assert.equal(breaker.allow('youtube'), true, 'trial after trip 2');
  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').openMs, 120000, 'trip 3: 120s (the cap)');
  advance(120000);
  assert.equal(breaker.allow('youtube'), true, 'trial after trip 3');
  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').openMs, 120000, 'trip 4: still capped at 120s');
});

test('breaker: per-host independence — tripping YouTube never touches Wikimedia', () => {
  const { breaker } = makeBreaker();
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').state, 'open');
  assert.equal(breaker.state('wikimedia').state, 'closed');
  assert.equal(breaker.allow('wikimedia'), true, 'Wikimedia still flows while YouTube is open');
  breaker.noteSuccess('wikimedia');
  assert.equal(breaker.state('youtube').state, 'open', 'a Wikimedia success does not close YouTube');
});

test('breaker: state and snapshot name the host, the trips, and the remaining window', () => {
  const { breaker, advance } = makeBreaker();
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  const st = breaker.state('youtube');
  assert.equal(st.host, 'youtube');
  assert.equal(st.state, 'open');
  assert.equal(st.trips, 1);
  assert.equal(st.lastReason, 'HTTP 429', 'the last failure reason is kept, so the log can name it');
  advance(10000);
  assert.equal(breaker.state('youtube').remainingMs, 20000, 'the remaining window ticks down');
  const snap = breaker.snapshot();
  assert.equal(snap.youtube.state, 'open');
  assert.equal(snap.youtube.trips, 1);
  assert.equal(snap.wikimedia, undefined, 'a host never touched has no entry');
});

test('breaker: failures while open do not extend the window, and the open error names the host', () => {
  const { breaker, advance } = makeBreaker();
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  advance(10000);
  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').remainingMs, 20000, 'a failure reported while open does not extend the window');
  assert.equal(breaker.state('youtube').trips, 1, 'and does not count as another trip');

  const error = breaker.openError('youtube');
  assert.equal(error.code, 'CIRCUIT_OPEN');
  assert.equal(error.host, 'youtube');
  assert.match(error.message, /youtube/, 'the error names the host');
  assert.match(error.message, /1 trip/, 'the error names the trip count');
  assert.match(error.message, /20s left/, 'the error names the remaining window');
});

test('breaker: reset clears every host', () => {
  const { breaker } = makeBreaker();
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  breaker.noteFailure('youtube', 'HTTP 429');
  assert.equal(breaker.state('youtube').state, 'open');
  breaker.reset();
  assert.deepEqual(breaker.snapshot(), {}, 'the snapshot is empty after a reset — no host carries over');
  assert.equal(breaker.state('youtube').state, 'closed');
  assert.equal(breaker.state('youtube').failures, 0);
  assert.equal(breaker.state('youtube').trips, 0);
});
