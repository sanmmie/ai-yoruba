import test from 'node:test';
import assert from 'node:assert/strict';
import {
  savePending, listPending, getPending, deletePending, updatePending,
  acquireLock, releaseLock, getLock, clearAllPending,
} from '../pendingRequests.js';
import { reconcileRecoveredExchange, hasUserMessageForRequest } from '../recoveryDedup.js';
import { createRecoveryController } from '../recoveryController.js';
import { backoffDelayMs, classifyRecoveryError, shouldAutoRetry } from '../recoveryRetry.js';

function makeStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    _m: m,
  };
}

function baseRecord(over = {}) {
  return {
    clientRequestId: 'req_12345678',
    uid: 'u1',
    sessionId: 'sess_1',
    message: 'Bawo ni?',
    mode: 'chat',
    regenerate: false,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: 'pending',
    recoveryState: 'none',
    ...over,
  };
}

test.beforeEach(() => {
  globalThis.localStorage = makeStorage();
  try { Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true, writable: true }); } catch { try { globalThis.navigator.onLine = true; } catch {} }
  globalThis.BroadcastChannel = class { postMessage(){} close(){} };
});

test('1) persist before fetch: savePending stores original payload/ids', () => {
  const r = baseRecord();
  assert.equal(savePending(r), true);
  const got = getPending(r.clientRequestId, 'u1');
  assert.equal(got.clientRequestId, r.clientRequestId);
  assert.equal(got.message, r.message);
  assert.equal(got.sessionId, 'sess_1');
});

test('2/3/4/5/18) recovery after auth+session, reload-equivalent, reuses original id/payload, reconciliation deletes pending', async () => {
  const r = baseRecord({ clientRequestId: 'req_reload001' });
  savePending(r);
  const calls = [];
  let history = [];
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async (_sid, updater) => { history = await updater(history); },
    deps: {
      streamChat: async (payload, handlers) => { calls.push(payload); handlers.onDone({ messageId: 'res_1__assistant' }); },
      getSessionData: async () => ({ history: [], draft: '' }),
      saveSessionData: async () => {},
      sleep: async () => {},
    },
  });
  await ctrl.run();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].clientRequestId, 'req_reload001');
  assert.equal(calls[0].message, 'Bawo ni?');
  assert.equal(calls[0].sessionId, 'sess_1');
  assert.equal(getPending('req_reload001', 'u1'), null);
  assert.equal(history.filter(m => m.role === 'user').length, 1);
  assert.equal(history.filter(m => m.role === 'assistant').length, 1);
  assert.equal(history[1].messageId, 'res_1__assistant');
});

test('6/7) generated/committed replay path via idempotent done payload uses returned result without changing request id', async () => {
  savePending(baseRecord({ clientRequestId: 'req_replay01' }));
  const calls = [];
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async () => {},
    deps: {
      streamChat: async (payload, handlers) => { calls.push(payload); handlers.onDone({ messageId: 'old__assistant', remaining: 8, limit: 10 }); },
      getSessionData: async () => ({ history: [], draft: '' }),
      saveSessionData: async () => {},
      sleep: async () => {},
    },
  });
  await ctrl.run();
  assert.equal(calls[0].clientRequestId, 'req_replay01');
  assert.equal(getPending('req_replay01','u1'), null);
});

test('8/9) duplicate user/assistant prevention on reconcile', () => {
  const h1 = reconcileRecoveredExchange([{ role:'user', content:'Bawo ni?', timestamp:'t', clientRequestId:'r1' }], { clientRequestId:'r1', userMessage:{ role:'user', content:'Bawo ni?', timestamp:'t', clientRequestId:'r1' }, assistantMessage:{ role:'assistant', content:'Dara', timestamp:'t2', messageId:'m1', clientRequestId:'r1' } });
  assert.equal(h1.filter(m=>m.role==='user').length, 1);
  assert.equal(h1.filter(m=>m.role==='assistant').length, 1);
  const h2 = reconcileRecoveredExchange(h1, { clientRequestId:'r1', userMessage:{ role:'user', content:'Bawo ni?', timestamp:'t', clientRequestId:'r1' }, assistantMessage:{ role:'assistant', content:'Dara', timestamp:'t2', messageId:'m1', clientRequestId:'r1' } });
  assert.equal(h2.length, 2);
  assert.equal(hasUserMessageForRequest(h2,'r1','Bawo ni?'), true);
});

test('10) partial stream then recovery reconciles to full response (no concatenated duplicate)', () => {
  const partial = [{ role:'user', content:'Q', clientRequestId:'r2' }, { role:'assistant', content:'Par', clientRequestId:'r2', messageId:'m2' }];
  const full = reconcileRecoveredExchange(partial, { clientRequestId:'r2', userMessage:null, assistantMessage:{ role:'assistant', content:'Partial then full', clientRequestId:'r2', messageId:'m2', timestamp:'t' } });
  assert.equal(full.filter(m=>m.role==='assistant').length, 1);
  assert.equal(full[1].content, 'Partial then full');
});

test('11/12) multi-tab lock contention and stale lock ownership', () => {
  const a = acquireLock('req_lock001');
  assert.equal(a.acquired, true);
  const b = acquireLock('req_lock001');
  assert.equal(b.acquired, false);
  assert.equal(releaseLock('req_lock001', 'wrong'), false);
  assert.equal(releaseLock('req_lock001', a.owner), true);
  // stale lock can be reclaimed
  localStorage.setItem('ygpt.recovery.lock.req_lock002', JSON.stringify({ owner:'old', expiresAt: Date.now()-1 }));
  const c = acquireLock('req_lock002');
  assert.equal(c.acquired, true);
  assert.ok(getLock('req_lock002').owner === c.owner);
  releaseLock('req_lock002', c.owner);
});

test('13) bounded retries stop at max attempts and retain pending record', async () => {
  savePending(baseRecord({ clientRequestId: 'req_retry001' }));
  let n = 0;
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async () => {},
    deps: {
      streamChat: async () => { n++; throw Object.assign(new Error('boom'), { code: 'network_error' }); },
      getSessionData: async () => ({ history: [], draft: '' }),
      saveSessionData: async () => {},
      sleep: async () => {},
      backoffDelayMs: () => 0,
    },
  });
  await ctrl.run();
  assert.equal(n, 3);
  const rec = getPending('req_retry001','u1');
  assert.ok(rec);
  assert.equal(rec.status, 'paused');
});

test('14) offline behavior pauses without deleting pending record', async () => {
  try { Object.defineProperty(globalThis, 'navigator', { value: { onLine: false }, configurable: true, writable: true }); } catch { try { globalThis.navigator.onLine = false; } catch {} }
  savePending(baseRecord({ clientRequestId: 'req_off001' }));
  let called = 0;
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async () => {},
    deps: {
      streamChat: async () => { called++; },
      getSessionData: async () => ({ history: [], draft: '' }),
      saveSessionData: async () => {},
      sleep: async () => {},
      backoffDelayMs: () => 0,
    },
  });
  await ctrl.run();
  assert.equal(called, 0);
  assert.ok(getPending('req_off001','u1'));
});

test('15) authentication failure stops automatic retries', async () => {
  savePending(baseRecord({ clientRequestId: 'req_auth001' }));
  let n = 0;
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async () => {},
    deps: {
      streamChat: async () => { n++; throw Object.assign(new Error('unauth'), { code: 'unauthenticated', status: 401 }); },
      getSessionData: async () => ({ history: [], draft: '' }),
      saveSessionData: async () => {},
      sleep: async () => {},
    },
  });
  await ctrl.run();
  assert.equal(n, 1);
  assert.equal(classifyRecoveryError({ code:'unauthenticated' }), 'auth');
  assert.equal(shouldAutoRetry({ attempt:1, err:{ code:'unauthenticated' }, active:false }), false);
  assert.ok(getPending('req_auth001','u1'));
});


test('15b) provider error during recovery: classified, bounded retries, preserves original request ID/payload, pending retained after unsuccessful recovery; later successful replay reconciles and deletes pending', async () => {
  savePending(baseRecord({ clientRequestId: 'req_proverr1', message: '?e alaye', sessionId: 'sess_1' }));
  const calls = [];
  let n = 0;
  let history = [];
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async (_sid, updater) => { history = await updater(history); },
    deps: {
      streamChat: async (payload, handlers) => {
        calls.push({ ...payload });
        n++;
        if (n < 3) throw Object.assign(new Error('provider failed'), { code: 'provider_error' });
        handlers.onDone({ messageId: 'res_prov__assistant' });
      },
      getSessionData: async () => ({ history: [], draft: '' }),
      saveSessionData: async () => {},
      sleep: async () => {},
      backoffDelayMs: () => 0,
    },
  });
  await ctrl.run();
  assert.equal(n, 3);
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.equal(c.clientRequestId, 'req_proverr1');
    assert.equal(c.message, '?e alaye');
    assert.equal(c.sessionId, 'sess_1');
  }
  assert.equal(classifyRecoveryError({ code: 'provider_error' }), 'retryable');
  assert.equal(shouldAutoRetry({ attempt: 1, err: { code: 'provider_error' }, active: false }), true);
  assert.equal(getPending('req_proverr1', 'u1'), null);
  assert.equal(history.filter(m => m.role === 'assistant').length, 1);
  assert.equal(history.find(m => m.role === 'assistant')?.messageId, 'res_prov__assistant');
});

test('15c) provider error during recovery: unsuccessful bounded retries retain pending record (not deleted)', async () => {
  savePending(baseRecord({ clientRequestId: 'req_proverr2' }));
  let n = 0;
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async () => {},
    deps: {
      streamChat: async () => { n++; throw Object.assign(new Error('provider failed'), { code: 'provider_error' }); },
      getSessionData: async () => ({ history: [], draft: '' }),
      saveSessionData: async () => {},
      sleep: async () => {},
      backoffDelayMs: () => 0,
    },
  });
  await ctrl.run();
  assert.equal(n, 3);
  const rec = getPending('req_proverr2', 'u1');
  assert.ok(rec, 'pending record must not be deleted after unsuccessful recovery');
  assert.equal(rec.clientRequestId, 'req_proverr2');
  assert.equal(rec.message, 'Bawo ni?');
  assert.equal(rec.status, 'paused');
});
test('16) invalid payload does not auto-resubmit', async () => {
  savePending(baseRecord({ clientRequestId: 'short', message: 'x' })); // invalid clientRequestId format
  let n = 0;
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async () => {},
    deps: {
      streamChat: async () => { n++; },
      getSessionData: async () => ({ history: [], draft: '' }),
      saveSessionData: async () => {},
      sleep: async () => {},
    },
  });
  await ctrl.run();
  assert.equal(n, 0);
  assert.ok(getPending('short','u1'));
});

test('17) missing/deleted session pauses without resubmitting', async () => {
  savePending(baseRecord({ clientRequestId: 'req_nosess01' }));
  let n = 0;
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async () => {},
    deps: {
      streamChat: async () => { n++; },
      getSessionData: async () => null,
      saveSessionData: async () => {},
      sleep: async () => {},
    },
  });
  await ctrl.run();
  assert.equal(n, 0);
  const rec = getPending('req_nosess01','u1');
  assert.ok(rec);
  assert.equal(rec.recoveryState, 'session_missing');
});

test('19) failed reconciliation retains pending record (apply throws)', async () => {
  savePending(baseRecord({ clientRequestId: 'req_apply001' }));
  const ctrl = createRecoveryController({
    getUser: () => ({ uid: 'u1' }),
    getActiveSessionId: () => 'sess_1',
    isProcessing: () => false,
    onApplyHistory: async () => { throw new Error('apply fail'); },
    deps: {
      streamChat: async (_p, handlers) => { handlers.onDone({ messageId: 'm1' }); },
      getSessionData: async () => ({ history: [], draft: '' }),
      saveSessionData: async () => {},
      sleep: async () => {},
      backoffDelayMs: () => 0,
    },
  });
  await ctrl.run();
  assert.ok(getPending('req_apply001','u1'));
});

test('20) storage failure does not throw and preserves in-memory safety path', () => {
  globalThis.localStorage = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('quota'); }, removeItem: () => { throw new Error('denied'); } };
  assert.equal(savePending(baseRecord()), false);
  assert.deepEqual(listPending('u1'), []);
  assert.equal(deletePending('x','u1'), false);
});

test('retry controller backoff is bounded and jittered', () => {
  const a = backoffDelayMs(1, () => 0);
  const b = backoffDelayMs(2, () => 0.5);
  assert.ok(a >= 1000);
  assert.ok(b >= 2000);
});
