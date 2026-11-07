/**
 * src/api/recoveryController.js
 * Startup/request recovery controller (Phase 15).
 *
 * - Runs only after auth + active session restoration.
 * - Reuses exact original payload + clientRequestId (no regeneration).
 * - Acquires request lock per request; releases on every exit path.
 * - Bounded retries with backoff; retains pending records on uncertain outcomes.
 * - Reconciles messages via recoveryDedup before deleting pending record.
 */

const missingStream = async () => { throw new Error('streamChat not provided'); };
import * as pendingApi from './pendingRequests.js';
import { reconcileRecoveredExchange } from './recoveryDedup.js';
import * as retryApi from './recoveryRetry.js';

const BC = 'ygpt.recovery.v1';

function online() { try { return typeof navigator === 'undefined' || navigator.onLine !== false; } catch { return true; } }

export function createRecoveryController({ getUser, getActiveSessionId, onStatus, onApplyHistory, isProcessing, deps: injected } = {}) {
  const deps = { streamChat: missingStream, getSessionData: async () => null, saveSessionData: async () => {}, ...pendingApi, ...retryApi, reconcileRecoveredExchange, ...(injected || {}) };
  let started = false;
  let startedFor = null;
  let running = false;
  let bc = null;

  function status(kind, extra = {}) { try { onStatus?.(kind, extra); } catch {} }

  async function recoverOne(user, rec) {
    const uid = user?.uid;
    const cid = rec.clientRequestId;
    if (!uid || !cid) return { state: 'skip' };
    if (rec.uid !== uid) return { state: 'skip' };
    if (!deps.isValidRecoveryPayload(rec)) {
      deps.updatePending(cid, uid, { status: 'invalid', recoveryState: 'invalid_payload', lastError: 'invalid_payload' });
      status('failed', { reason: 'invalid_payload', clientRequestId: cid, canRetry: false });
      return { state: 'invalid' };
    }

    const sess = await deps.getSessionData(uid, rec.sessionId).catch(() => null);
    if (!sess) {
      deps.updatePending(cid, uid, { status: 'paused', recoveryState: 'session_missing', lastError: 'session_missing' });
      status('failed', { reason: 'session_missing', clientRequestId: cid, canRetry: false });
      return { state: 'session_missing' };
    }

    const lock = deps.acquireLock(cid);
    if (!lock.acquired) {
      // another tab is handling it
      return { state: 'locked' };
    }
    const owner = lock.owner;
    let renewTimer = null;
    try {
      renewTimer = setInterval(() => { try { deps.renewLock(cid, owner); } catch {} }, 10000);
      deps.broadcast(BC, { type: 'recovery_started', clientRequestId: cid, uid });
      status('recovering', { clientRequestId: cid });

      let attempt = Number(rec.recoveryAttempts || 0);
      while (attempt < deps.MAX_RECOVERY_ATTEMPTS) {
        attempt += 1;
        deps.updatePending(cid, uid, { status: 'recovering', recoveryState: 'recovering', recoveryAttempts: attempt, lastAttemptAt: Date.now() });
        if (!online()) {
          deps.updatePending(cid, uid, { status: 'paused', recoveryState: 'offline' });
          status('paused', { reason: 'offline', clientRequestId: cid, canRetry: true });
          return { state: 'paused' };
        }
        if (isProcessing?.() && getActiveSessionId?.() === rec.sessionId) {
          // don't race with an active send in this tab
          deps.updatePending(cid, uid, { status: 'paused', recoveryState: 'active' });
          status('paused', { reason: 'active', clientRequestId: cid, canRetry: true });
          return { state: 'paused' };
        }
        status(attempt > 1 ? 'reconnecting' : 'recovering', { clientRequestId: cid, attempt });

        let full = '';
        let donePayload = null;
        let streamErr = null;
        try {
          // exact original payload + same clientRequestId
          await deps.streamChat(
            {
              sessionId: rec.sessionId,
              message: rec.message,
              clientRequestId: cid,
              mode: rec.mode || 'chat',
              regenerate: !!rec.regenerate,
              expectedLastMessageId: rec.expectedLastMessageId,
            },
            {
              onDelta: (t) => { full += t || ''; },
              onDone: (p) => { donePayload = p || {}; },
              onError: (e) => { streamErr = e; },
            }
          );
          if (streamErr) throw streamErr;
          if (!donePayload) throw Object.assign(new Error('incomplete_stream'), { code: 'incomplete_stream' });

          // Reconcile into active session view/history (authoritative local state for this tab)
          const activeId = getActiveSessionId?.();
          if (activeId === rec.sessionId) {
            const tsUser = rec.timestamp || new Date().toLocaleTimeString();
            const tsAsst = new Date().toLocaleTimeString();
            await onApplyHistory?.(rec.sessionId, (history) => reconcileRecoveredExchange(history, {
              clientRequestId: cid,
              userMessage: { role: 'user', content: rec.message, timestamp: tsUser, clientRequestId: cid },
              assistantMessage: { role: 'assistant', content: full, timestamp: tsAsst, messageId: donePayload?.messageId || null, clientRequestId: cid },
            }), { recovered: true });
          } else {
            // Persist reconciliation for non-active session without clobbering unrelated state
            const data = await deps.getSessionData(uid, rec.sessionId).catch(() => null);
            if (data && Array.isArray(data.history)) {
              const next = reconcileRecoveredExchange(data.history, {
                clientRequestId: cid,
                userMessage: { role: 'user', content: rec.message, timestamp: rec.timestamp || null, clientRequestId: cid },
                assistantMessage: { role: 'assistant', content: full, timestamp: new Date().toLocaleTimeString(), messageId: donePayload?.messageId || null, clientRequestId: cid },
              });
              await deps.saveSessionData(uid, rec.sessionId, next, data.draft ?? '');
            }
          }

          // Delete pending record only after successful reconciliation
          deps.deletePending(cid, uid);
          deps.broadcast(BC, { type: 'recovery_done', clientRequestId: cid, uid });
          status('recovered', { clientRequestId: cid });
          return { state: 'recovered' };
        } catch (err) {
          const cls = deps.classifyRecoveryError(err);
          if (cls === 'auth') {
            deps.updatePending(cid, uid, { status: 'paused', recoveryState: 'auth', lastError: err?.code || 'unauthenticated' });
            status('failed', { reason: 'auth', clientRequestId: cid, canRetry: false });
            return { state: 'auth' };
          }
          if (cls === 'invalid_payload' || cls === 'session_missing') {
            deps.updatePending(cid, uid, { status: 'paused', recoveryState: cls, lastError: err?.code || cls });
            status('failed', { reason: cls, clientRequestId: cid, canRetry: false });
            return { state: cls };
          }
          const can = deps.shouldAutoRetry({ attempt, err, active: false });
          deps.updatePending(cid, uid, { status: can ? 'pending' : 'paused', recoveryState: cls, lastError: err?.code || err?.message || 'error', recoveryAttempts: attempt });
          if (!can) {
            status('failed', { reason: 'paused', clientRequestId: cid, canRetry: true });
            return { state: 'paused' };
          }
          await deps.sleep(deps.backoffDelayMs(attempt), undefined);
          if (!online()) {
            deps.updatePending(cid, uid, { status: 'paused', recoveryState: 'offline' });
            status('paused', { reason: 'offline', clientRequestId: cid, canRetry: true });
            return { state: 'paused' };
          }
          // loop retries (bounded)
        }
      }

      deps.updatePending(cid, uid, { status: 'paused', recoveryState: 'max_attempts' });
      status('failed', { reason: 'max_attempts', clientRequestId: cid, canRetry: true });
      return { state: 'paused' };
    } finally {
      try { if (renewTimer) clearInterval(renewTimer); } catch {}
      try { deps.releaseLock(cid, owner); } catch {}
    }
  }

  async function run(opts = {}) {
    const user = getUser?.();
    const uid = user?.uid;
    if (!user || !uid) return { ran: false, reason: 'no_user' };
    if (running) return { ran: false, reason: 'running' };
    running = true;
    try {
      const activeId = getActiveSessionId?.();
      const all = deps.listPending(uid).filter(r => r && r.uid === uid);
      // recover active session first
      const ordered = activeId ? [...all.filter(r => r.sessionId === activeId), ...all.filter(r => r.sessionId !== activeId)] : all;
      for (const rec of ordered) {
        if (!rec || rec.clientRequestId === null || rec.clientRequestId === undefined) continue;
        if (opts.onlyClientRequestId && rec.clientRequestId !== opts.onlyClientRequestId) continue;
        if (!getUser?.() || getUser().uid !== uid) return { ran: true, reason: 'user_changed' };
        await recoverOne(user, rec);
      }
      return { ran: true };
    } finally {
      running = false;
      try { status('idle'); } catch {}
    }
  }

  function start() {
    const uid = getUser?.()?.uid;
    if (!uid) return;
    if (started && startedFor === uid) return;
    started = true; startedFor = uid;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel(BC);
        bc.onmessage = (ev) => {
          const msg = ev?.data;
          if (!msg || msg.uid !== uid) return;
          // lock verification remains authoritative; this only nudges UI/state refresh
        };
      }
    } catch {}
    // kick off after auth+session restored (caller invokes start at that point)
    setTimeout(() => { run().catch(() => {}); }, 0);
  }

  function stop() {
    started = false; startedFor = null;
    try { bc?.close?.(); } catch {}
    bc = null;
  }

  return { start, stop, run, manualRetry: (clientRequestId) => run({ onlyClientRequestId: clientRequestId }) };
}
