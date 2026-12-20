// Pure simulation only. No I/O, timers, client, messages or real session data.
const delays = Object.freeze([5, 15, 45]);
const phases = new Set(['disconnected', 'ready', 'retry', 'pairing-required', 'halted']);
const events = new Set(['responsive', 'transient', 'pairing-required', 'unknown']);
export const initial = () => ({ phase: 'disconnected', attempts: 0, retryAfterSec: null });

export function advance(state, event) {
  if (!state || !phases.has(state.phase) ||
      !Number.isInteger(state.attempts) || state.attempts < 0 ||
      state.attempts > delays.length || !events.has(event) ||
      Object.keys(state).length !== 3 ||
      (state.phase === 'retry' ? state.attempts === 0 ||
        state.retryAfterSec !== delays[state.attempts - 1] : state.retryAfterSec !== null) ||
      (['ready', 'disconnected'].includes(state.phase) && state.attempts !== 0)) {
    throw new TypeError('INVALID_MOCK_STATE_OR_EVENT');
  }
  // Terminal states cannot be cleared by an event or an automated retry.
  if (state.phase === 'halted' || state.phase === 'pairing-required') return { ...state };
  if (event === 'pairing-required') {
    return { phase: 'pairing-required', attempts: state.attempts, retryAfterSec: null };
  }
  if (event === 'responsive') return { phase: 'ready', attempts: 0, retryAfterSec: null };
  if (event === 'unknown' || state.attempts === delays.length) {
    return { phase: 'halted', attempts: state.attempts, retryAfterSec: null };
  }
  return { phase: 'retry', attempts: state.attempts + 1, retryAfterSec: delays[state.attempts] };
}
