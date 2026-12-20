import test from 'node:test';
import assert from 'node:assert/strict';
import { initial, advance } from './recovery.mjs';
import { createMockStore, encode, decode } from './mock-checkpoint.mjs';

test('checkpoint restore retains retry budget and never restores stale readiness', async () => {
  const store = await createMockStore();
  try {
    const retry = advance(initial(), 'transient');
    await store.save(retry);
    assert.deepEqual(await store.restore(), retry);
    await store.save(advance(retry, 'responsive'));
    assert.deepEqual(await store.restore(), initial());
  } finally { await store.close(); }
});

test('pairing-required and exhausted states remain terminal after restore', async () => {
  const store = await createMockStore();
  try {
    const states = [advance(initial(), 'pairing-required'),
      Array.from({ length: 4 }).reduce(s => advance(s, 'transient'), initial())];
    for (const state of states) {
      await store.save(state);
      const restored = await store.restore();
      assert.deepEqual(restored, state);
      assert.deepEqual(advance(restored, 'responsive'), state);
    }
  } finally { await store.close(); }
});

test('interrupted write leaves previous committed checkpoint intact', async () => {
  const store = await createMockStore();
  try {
    await store.save(initial());
    const retry = advance(initial(), 'transient');
    await assert.rejects(store.save(retry, { interruptBeforeRename: true }), /MOCK_INTERRUPTION/);
    assert.deepEqual(await store.restore(), initial());
    await store.save(retry);
    assert.deepEqual(await store.restore(), retry);
  } finally { await store.close(); }
});

test('corruption, wrong version, private-looking fields and invalid state are rejected', () => {
  assert.throws(() => decode('{'), SyntaxError);
  const good = JSON.parse(encode(initial()));
  assert.throws(() => decode(JSON.stringify({ ...good, version: 2 })), TypeError);
  assert.throws(() => decode(JSON.stringify({ ...good, mock: false })), TypeError);
  assert.throws(() => encode({ ...initial(), unexpected: 'synthetic' }), TypeError);
  assert.throws(() => encode({ ...initial(), attempts: 3 }), TypeError);
});

test('competing operations in the same store fail closed', async () => {
  const store = await createMockStore();
  try {
    const writing = store.save(initial());
    await assert.rejects(store.save(initial()), /MOCK_STORE_UNAVAILABLE/);
    await writing;
    assert.deepEqual(await store.restore(), initial());
  } finally { await store.close(); }
});
