// Synthetic checkpoint prototype. Always allocates a new temporary directory.
import { mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initial, advance } from './recovery.mjs';

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}
function validate(state) {
  if (!exactKeys(state, ['phase', 'attempts', 'retryAfterSec'])) {
    throw new TypeError('INVALID_CHECKPOINT_STATE');
  }
  // Reuse reducer validation without retaining its output.
  advance(state, 'unknown');
  return { phase: state.phase, attempts: state.attempts, retryAfterSec: state.retryAfterSec };
}
export function encode(state) {
  return JSON.stringify({ version: 1, mock: true, state: validate(state) }) + '\n';
}
export function decode(text) {
  if (typeof text !== 'string' || text.length > 1024) throw new TypeError('INVALID_CHECKPOINT');
  const payload = JSON.parse(text);
  if (!exactKeys(payload, ['version', 'mock', 'state']) ||
      payload.version !== 1 || payload.mock !== true) throw new TypeError('INVALID_CHECKPOINT');
  const state = validate(payload.state);
  // A previous READY state is not evidence of live readiness after restart.
  return state.phase === 'ready' ? initial() : state;
}
export async function createMockStore() {
  const directory = await mkdtemp(join(tmpdir(), 'recovery-mock-'));
  const checkpoint = join(directory, 'checkpoint.json');
  const pending = join(directory, 'checkpoint.pending');
  let busy = false;
  let closed = false;
  function available() {
    if (closed || busy) throw new Error('MOCK_STORE_UNAVAILABLE');
  }
  return {
    async save(state, { interruptBeforeRename = false } = {}) {
      available();
      const data = encode(state);
      busy = true;
      let file;
      let ownsPending = false;
      try {
        file = await open(pending, 'wx', 0o600);
        ownsPending = true;
        await file.writeFile(data, 'utf8');
        await file.sync();
        await file.close();
        file = undefined;
        if (interruptBeforeRename) throw new Error('MOCK_INTERRUPTION');
        await rename(pending, checkpoint);
        ownsPending = false;
      } finally {
        try {
          if (file) await file.close();
          if (ownsPending) await rm(pending, { force: true });
        } finally {
          busy = false;
        }
      }
    },
    async restore() {
      available();
      busy = true;
      try {
        return decode(await readFile(checkpoint, 'utf8'));
      } finally {
        busy = false;
      }
    },
    async close() {
      available();
      closed = true;
      await rm(directory, { recursive: true, force: true });
    }
  };
}
