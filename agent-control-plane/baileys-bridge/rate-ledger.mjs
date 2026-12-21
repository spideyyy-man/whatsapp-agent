import { isAbsolute } from "node:path";
import { LIMITS, RateLimit } from "../whatsapp-gateway.mjs";
import { openEncryptedSnapshot } from "./encrypted-session.mjs";

const DAY = 24 * 3_600_000;
const KINDS = ["send", "prompt"];
const failure = () => new Error("Rate ledger unavailable");
const validKind = kind => KINDS.includes(kind);
const validTime = time => Number.isSafeInteger(time) && time >= 0;
const encode = state => Buffer.from(JSON.stringify(state));
const remaining = (times, time) => times.filter(t => time - t < DAY);
const limited = (times, time) => times.length >= LIMITS.perDay ||
  times.filter(t => time - t < LIMITS.windowMs).length >= LIMITS.perWindow;

function validate(bytes) {
  const state = JSON.parse(bytes.toString("utf8"));
  if (state?.version !== 1 || !validTime(state.lastClock) ||
      Object.keys(state).sort().join(",") !== "lastClock,prompt,send,version") throw failure();
  for (const kind of KINDS) {
    const times = state[kind];
    if (!Array.isArray(times) || times.length > LIMITS.perDay ||
        times.some((t, i) => !validTime(t) || t > state.lastClock || (i > 0 && t < times[i - 1]))) throw failure();
  }
  return state;
}

// Legacy local/synthetic mode only; deliberately not restart-safe.
export function createMemoryRateLedger() {
  const limits = { send: new RateLimit(), prompt: new RateLimit() };
  return Object.freeze({
    check(kind) {
      if (!validKind(kind)) throw failure();
      return Boolean(limits[kind].check());
    },
    reserve(kind) {
      if (!validKind(kind)) throw failure();
      if (limits[kind].check()) return false;
      limits[kind].record();
      return true;
    }
  });
}

// Explicit operator provisioning in a dedicated quota directory, never the
// session directory. Existing/corrupt snapshots cannot be replaced. A missing
// quota is a startup failure, not a reason to create an empty ledger.
export async function provisionRateLedger({ directory, owner, key, verifyPrivateDirectory, authorizeProvision } = {}) {
  if (typeof directory !== "string" || !isAbsolute(directory) ||
      typeof owner !== "string" || !/^\d{5,20}@(c\.us|lid)$/.test(owner) ||
      !Buffer.isBuffer(key) || key.length !== 32 || typeof verifyPrivateDirectory !== "function" ||
      typeof authorizeProvision !== "function") throw failure();
  const secret = Buffer.from(key);
  try {
    if (await verifyPrivateDirectory(directory) !== true ||
        await authorizeProvision(Object.freeze({ operation: "initialize_rate_ledger", owner, directory })) !== true ||
        await verifyPrivateDirectory(directory) !== true) throw failure();
    const initial = encode({ version: 1, lastClock: Date.now(), send: [], prompt: [] });
    const snapshot = await openEncryptedSnapshot({ directory, owner, key: secret, initial });
    await snapshot.close();
    return true;
  } catch { throw failure(); }
  finally { secret.fill(0); }
}

// Owner-bound single-writer lease and atomic encrypted replacement come from
// the existing snapshot primitive. Reserve first; ambiguous sends count even
// if the socket later fails. No message content or recipient is persisted.
export async function openRateLedger({ directory, owner, key, now = Date.now } = {}) {
  if (typeof now !== "function") throw failure();
  let snapshot, state;
  try {
    snapshot = await openEncryptedSnapshot({ directory, owner, key });
    state = validate(await snapshot.read());
    const current = now();
    if (!validTime(current) || current < state.lastClock) throw failure();
  } catch {
    await snapshot?.close().catch(() => {});
    throw failure();
  }
  let queue = Promise.resolve(), closing = false, poisoned = false, closePromise;
  function time() {
    const current = now();
    if (!validTime(current) || current < state.lastClock) throw failure();
    return current;
  }
  function operation(kind, reserve) {
    if (!validKind(kind) || closing || poisoned) return Promise.reject(failure());
    const result = queue.then(async () => {
      if (poisoned) throw failure();
      try {
        const at = time(), times = remaining(state[kind], at);
        const blocked = limited(times, at);
        if (!reserve) return blocked;
        if (blocked) return false;
        const next = { version: 1, lastClock: at,
          send: remaining(state.send, at), prompt: remaining(state.prompt, at) };
        next[kind].push(at);
        await snapshot.replace(encode(next));
        state = next;
        return true;
      } catch {
        // A clock rollback or persistence failure requires operator review.
        // No silent reset or fallback to an in-memory limiter.
        poisoned = true;
        throw failure();
      }
    });
    queue = result.catch(() => {});
    return result;
  }
  return Object.freeze({
    check: kind => operation(kind, false),
    reserve: kind => operation(kind, true),
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = queue.then(() => snapshot.close());
      }
      return closePromise;
    }
  });
}
