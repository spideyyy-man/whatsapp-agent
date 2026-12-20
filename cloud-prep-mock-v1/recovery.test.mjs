import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, advance } from './recovery.mjs';

test('transient failures have a bounded retry budget', () => {
  let s = initial();
  for (const delay of [5, 15, 45]) {
    s = advance(s, 'transient');
    assert.equal(s.phase, 'retry');
    assert.equal(s.retryAfterSec, delay);
  }
  s = advance(s, 'transient');
  assert.equal(s.phase, 'halted');
  assert.equal(s.retryAfterSec, null);
  assert.deepEqual(advance(s, 'responsive'), s);
});

test('responsive mock transport resets the retry budget', () => {
  const s = advance(advance(initial(), 'transient'), 'responsive');
  assert.deepEqual(s, { phase: 'ready', attempts: 0, retryAfterSec: null });
});

test('pairing loss stops automatic recovery', () => {
  const s = advance(initial(), 'pairing-required');
  assert.equal(s.phase, 'pairing-required');
  assert.deepEqual(advance(s, 'responsive'), s);
});

test('unknown or invalid signals fail closed', () => {
  assert.equal(advance(initial(), 'unknown').phase, 'halted');
  assert.throws(() => advance(initial(), 'unrecognized'), TypeError);
  assert.throws(() => advance({ phase: 'retry', attempts: -1 }, 'transient'), TypeError);
});
