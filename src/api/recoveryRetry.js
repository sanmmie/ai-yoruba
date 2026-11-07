/**
 * src/api/recoveryRetry.js
 * Bounded retry controller for frontend recovery (Phase 15).
 * - Exponential backoff with jitter
 * - Max 3 automatic attempts per recovery cycle
 * - Respects offline state
 * - Stops on auth failure or invalid payload
 * - Never mutates original request payload/ID
 */

export const MAX_RECOVERY_ATTEMPTS = 3;
const BASE_MS = 1000;
const MAX_MS = 10000;

function isOffline() {
  try { return typeof navigator !== 'undefined' && navigator.onLine === false; } catch { return false; }
}

export function backoffDelayMs(attemptIndex, rand = Math.random) {
  const exp = Math.min(MAX_MS, BASE_MS * Math.pow(2, Math.max(0, attemptIndex - 1)));
  const jitter = Math.floor(rand() * Math.max(1, Math.floor(exp * 0.25)));
  return exp + jitter;
}

export function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', () => { try { clearTimeout(t); } catch {} resolve(); }, { once: true });
    }
  });
}

export function classifyRecoveryError(err) {
  const code = err?.code || err?.name || '';
  const status = err?.status;
  if (code === 'UNAUTHORIZED' || code === 'unauthenticated' || status === 401 || status === 403) return 'auth';
  if (code === 'invalid_argument' || code === 'INVALID_PAYLOAD' || code === 'idempotency_payload_mismatch') return 'invalid_payload';
  if (code === 'consent_required' || code === 'CONSENT_REQUIRED') return 'consent';
  if (code === 'session_missing' || code === 'SESSION_MISSING') return 'session_missing';
  if (isOffline()) return 'offline';
  return 'retryable';
}

export function shouldAutoRetry({ attempt, err, active }) {
  if (active) return false;
  if (attempt >= MAX_RECOVERY_ATTEMPTS) return false;
  const cls = classifyRecoveryError(err);
  if (cls === 'auth' || cls === 'invalid_payload') return false;
  if (cls === 'offline') return true; // wait and retry when back online/next cycle
  return true;
}
