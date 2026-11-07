'use strict';

/**
 * functions/test/aiHandlerV2.races.test.js
 *
 * Deterministic race-condition tests for handleChatStream lifecycle.
 * Uses jest fake timers + controlled promises (no real-time waits, no emulator).
 */

jest.mock('firebase-admin', () => ({
  apps: [],
  firestore: jest.fn(),
  FieldValue: {
    serverTimestamp: jest.fn(() => ({ __serverTimestamp: true })),
    increment: jest.fn((n) => ({ __increment: n })),
    delete: jest.fn(() => ({ __delete: true })),
  },
  Timestamp: { fromMillis: jest.fn((ms) => ({ toMillis: () => ms })) },
}));
jest.mock('../src/middleware/authz', () => ({
  authorize: jest.fn(),
  settle: jest.fn(),
  markGenerated: jest.fn(),
  ERR: {
    invalid_argument: { code: 'invalid_argument', message: 'Invalid request.' },
    internal: { code: 'internal', message: 'Internal error.' },
  },
}));
jest.mock('@anthropic-ai/sdk', () => jest.fn().mockImplementation(() => ({ messages: { stream: jest.fn() } })));
jest.mock('../src/utils/adminLogger', () => ({ log: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
jest.mock('../src/prompts/system', () => ({ SYSTEM_PROMPT: 'test system prompt' }));

const admin = require('firebase-admin');
const authz = require('../src/middleware/authz');
const Anthropic = require('@anthropic-ai/sdk');

function loadHandler(timeoutMs = 5000) {
  jest.resetModules();
  process.env.AI_STREAM_TIMEOUT_MS = String(timeoutMs);
  jest.doMock('firebase-admin', () => admin);
  jest.doMock('../src/middleware/authz', () => authz);
  jest.doMock('@anthropic-ai/sdk', () => Anthropic);
  jest.doMock('../src/utils/adminLogger', () => ({ log: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
  jest.doMock('../src/prompts/system', () => ({ SYSTEM_PROMPT: 'test system prompt' }));
  return require('../src/handlers/aiHandlerV2');
}

const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });
const baseBody = { sessionId: 'sess_1', message: 'Bawo ni?', clientRequestId: 'req_race' };

function makeReq(body) {
  const req = {
    method: 'POST', url: '/api/chat',
    headers: { authorization: 'Bearer fake-token' },
    body,
    on: jest.fn((event, fn) => { if (event === 'close') req._onClose = fn; }),
    _onClose: null,
  };
  return req;
}

function makeRes() {
  const writes = [];
  let ended = false;
  let jsonBody = null;
  let statusCode = 200;
  const res = {
    setHeader: jest.fn(),
    get writableEnded() { return ended; },
    write: jest.fn((chunk) => { writes.push(String(chunk)); return true; }),
    end: jest.fn(() => { ended = true; }),
    status: jest.fn((code) => { statusCode = code; return res; }),
    json: jest.fn((obj) => { jsonBody = obj; ended = true; return res; }),
  };
  return { res, writes, get status() { return statusCode; }, get json() { return jsonBody; } };
}

function terminalFrames(writes) { return writes.filter(w => /^event: (done|error)\n/m.test(w)); }
function frameData(writes, event) {
  const frame = writes.find(w => w.startsWith(`event: ${event}\n`));
  expect(frame).toBeTruthy();
  const dataLine = frame.split('\n').find(l => l.startsWith('data: '));
  return JSON.parse(dataLine.slice(6));
}
function hasEvent(writes, event) { return writes.some(w => w.startsWith(`event: ${event}\n`)); }

function setupDefaults({ withSession = true, persistOk = true } = {}) {
  let finalRes, finalRej;
  const finalLatch = new Promise((res, rej) => { finalRes = res; finalRej = rej; });
  const handlers = {};
  const stream = {
    on: jest.fn((ev, fn) => { handlers[ev] = fn; return stream; }),
    abort: jest.fn(() => { stream.aborted = true; finalRej(abortErr); }),
    finalMessage: () => finalLatch,
    aborted: false,
  };
  Anthropic.mockImplementation(() => ({ messages: { stream: jest.fn(() => stream) } }));
  authz.authorize.mockReset();
  authz.authorize.mockResolvedValue({
    uid: 'u1', plan: 'free', quota: { remaining: 9, limit: 10 },
    reservationId: 'res_r', requestId: 'req_race', streamId: 's1',
    idempotentReplay: null, recoverGenerated: false, userRef: {},
  });
  authz.settle.mockReset();
  authz.settle.mockResolvedValue({ state: 'committed' });
  authz.markGenerated.mockReset();
  authz.markGenerated.mockResolvedValue(undefined);

  const fakeDb = {
    collection: jest.fn(() => fakeDb),
    doc: jest.fn((id) => ({ ...fakeDb, id, collection: jest.fn(() => fakeDb), doc: jest.fn((d) => ({ ...fakeDb, id: d })) })),
    orderBy: jest.fn(() => fakeDb),
    get: jest.fn().mockResolvedValue({ docs: [] }),
    runTransaction: jest.fn(async (fn) => {
      if (!persistOk) throw new Error('write fail');
      const tx = {
        get: jest.fn(async () => ({ exists: false, data: () => ({}) })),
        set: jest.fn(),
      };
      return fn(tx);
    }),
  };
  admin.firestore.mockReturnValue(fakeDb);
  admin.firestore.FieldValue = {
    serverTimestamp: jest.fn(() => ({ __serverTimestamp: true })),
    increment: jest.fn((n) => ({ __increment: n })),
    delete: jest.fn(() => ({ __delete: true })),
  };
  admin.firestore.Timestamp = { fromMillis: jest.fn((ms) => ({ toMillis: () => ms })) };
  return { finalRes, finalRej, handlers, stream, fakeDb };
}

async function flushMicrotasks(n = 10) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

describe('handleChatStream race conditions (deterministic)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ANTHROPIC_API_KEY = 'test-key';
  });

  test('1) provider error before first delta -> stream_aborted, one terminal, no done, settled false once', async () => {
    const { handleChatStream } = loadHandler(5000);
    const { handlers } = setupDefaults();
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    handlers.error(new Error('provider down before delta'));
    // abort() rejects finalLatch via setupDefaults
    await p;
    expect(terminalFrames(writes)).toHaveLength(1);
    expect(frameData(writes, 'error').code).toBe('stream_aborted');
    expect(hasEvent(writes, 'done')).toBe(false);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
  });

  test('2) provider error after several deltas -> stream_aborted, deltas preserved in stream output, one terminal', async () => {
    const { handleChatStream } = loadHandler(5000);
    const { handlers } = setupDefaults();
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    handlers.text('Ẹ ');
    handlers.text('kú ');
    handlers.text('àbọ̀');
    handlers.error(new Error('mid-stream failure'));
    await p;
    const deltas = writes.filter(w => w.startsWith('event: delta\n'));
    expect(deltas.length).toBe(3);
    expect(terminalFrames(writes)).toHaveLength(1);
    expect(frameData(writes, 'error').code).toBe('stream_aborted');
    expect(hasEvent(writes, 'done')).toBe(false);
    expect(authz.settle).toHaveBeenCalledTimes(1);
  });

  test('3) provider error while finalMessage pending -> abort causes rejection path, stream_aborted terminal', async () => {
    const { handleChatStream } = loadHandler(5000);
    const { handlers, finalRej } = setupDefaults();
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    handlers.error(new Error('error while pending'));
    // Also reject latch explicitly (abort in our mock already does; double-reject is harmless)
    try { finalRej(abortErr); } catch {}
    await p;
    expect(terminalFrames(writes)).toHaveLength(1);
    expect(frameData(writes, 'error').code).toBe('stream_aborted');
    expect(authz.settle).toHaveBeenCalledTimes(1);
  });

  test('4) timeout while provider stream active -> stream_timeout, upstream aborted, one terminal', async () => {
    jest.useFakeTimers();
    try {
      const { handleChatStream } = loadHandler(5000);
      const { stream } = setupDefaults();
      const req = makeReq(baseBody);
      const { res, writes } = makeRes();
      const p = handleChatStream(req, res);
      await flushMicrotasks();
      jest.advanceTimersByTime(5001);
      await flushMicrotasks();
      await p;
      expect(stream.abort).toHaveBeenCalled();
      expect(terminalFrames(writes)).toHaveLength(1);
      expect(frameData(writes, 'error').code).toBe('stream_timeout');
      expect(hasEvent(writes, 'done')).toBe(false);
      expect(authz.settle).toHaveBeenCalledTimes(1);
      expect(authz.settle.mock.calls[0][1].success).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('5) client disconnect before provider completion -> no terminal SSE, settlement false once, upstream aborted', async () => {
    const { handleChatStream } = loadHandler(5000);
    const { stream } = setupDefaults();
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    req._onClose();
    await p;
    expect(stream.abort).toHaveBeenCalled();
    expect(terminalFrames(writes)).toHaveLength(0);
    expect(res.end).toHaveBeenCalled();
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
  });

  test('6) client disconnect during timeout handling -> no terminal SSE to dead connection, settlement recorded', async () => {
    jest.useFakeTimers();
    try {
      const { handleChatStream } = loadHandler(5000);
      const { stream } = setupDefaults();
      const req = makeReq(baseBody);
      const { res, writes } = makeRes();
      const p = handleChatStream(req, res);
      await flushMicrotasks();
      req._onClose(); // sets cancelReason client_disconnect
      jest.advanceTimersByTime(5001); // timeout fires but client_disconnect cause must win
      await flushMicrotasks();
      await p;
      expect(stream.abort).toHaveBeenCalled();
      expect(terminalFrames(writes)).toHaveLength(0);
      expect(hasEvent(writes, 'error')).toBe(false);
      expect(authz.settle).toHaveBeenCalledTimes(1);
      expect(authz.settle.mock.calls[0][1].success).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('7) provider completion wins over timeout (completion just before timer) -> done emitted, no timeout error', async () => {
    jest.useFakeTimers();
    try {
      const { handleChatStream } = loadHandler(5000);
      const { finalRes } = setupDefaults();
      const req = makeReq(baseBody);
      const { res, writes } = makeRes();
      const p = handleChatStream(req, res);
      await flushMicrotasks();
      finalRes({}); // resolve before advancing past timeout
      await flushMicrotasks();
      await p;
      expect(terminalFrames(writes)).toHaveLength(1);
      expect(frameData(writes, 'done').messageId).toBe('res_r__assistant');
      expect(hasEvent(writes, 'error')).toBe(false);
      // advance past timeout - must not create a second terminal
      jest.advanceTimersByTime(10000);
      await flushMicrotasks();
      expect(terminalFrames(writes)).toHaveLength(1);
      expect(authz.settle).toHaveBeenCalledTimes(1);
      expect(authz.settle.mock.calls[0][1].success).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('8) provider error simultaneous with client disconnect -> client_disconnect wins (no terminal write), settled false once', async () => {
    const { handleChatStream } = loadHandler(5000);
    const { handlers } = setupDefaults();
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    req._onClose(); // first authoritative cause
    handlers.error(new Error('provider also failed')); // must not overwrite cause
    await p;
    expect(terminalFrames(writes)).toHaveLength(0);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
  });

  test('9) Firestore persistence failure after provider completion -> firestore_persistence_error, no done, settled false once, markGenerated not called', async () => {
    const { handleChatStream } = loadHandler(5000);
    const { finalRes } = setupDefaults({ persistOk: false });
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    finalRes({});
    await p;
    expect(terminalFrames(writes)).toHaveLength(1);
    expect(frameData(writes, 'error').code).toBe('firestore_persistence_error');
    expect(hasEvent(writes, 'done')).toBe(false);
    expect(authz.markGenerated).not.toHaveBeenCalled();
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
  });

  test('10) quota settlement failure after durable generation -> done emitted, result preserved, settle called with success=true (recovery invariant)', async () => {
    const { handleChatStream } = loadHandler(5000);
    const { finalRes } = setupDefaults({ persistOk: true });
    authz.settle.mockRejectedValueOnce(new Error('settlement transport error'));
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    finalRes({});
    await p;
    expect(terminalFrames(writes)).toHaveLength(1);
    expect(frameData(writes, 'done').messageId).toBe('res_r__assistant');
    expect(hasEvent(writes, 'error')).toBe(false);
    expect(authz.markGenerated).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(true);
  });

  test('abortUpstream is idempotent and does not overwrite client_disconnect with provider failure', async () => {
    const { handleChatStream } = loadHandler(5000);
    const { handlers, stream } = setupDefaults();
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    req._onClose();
    handlers.error(new Error('provider'));
    handlers.error(new Error('provider again'));
    req._onClose();
    await p;
    expect(terminalFrames(writes)).toHaveLength(0); // client_disconnect => no terminal write
    expect(stream.abort.mock.calls.length).toBeGreaterThanOrEqual(1); // called, but cause preserved
    expect(authz.settle).toHaveBeenCalledTimes(1);
  });

  test('client disconnect after durable persistence/markGenerated -> settlement committed (no refund); terminal outcome is deterministic (no duplicate)', async () => {
    const { handleChatStream } = loadHandler(5000);
    let releaseTx;
    const txGate = new Promise((res) => { releaseTx = res; });
    const { finalRes, fakeDb } = setupDefaults({ persistOk: true });
    // Hold the transaction so we can inject disconnect after persist path is committed in our control flow.
    fakeDb.runTransaction.mockImplementation(async (fn) => {
      await txGate;
      const tx = { get: jest.fn(async () => ({ exists: false, data: () => ({}) })), set: jest.fn() };
      return fn(tx);
    });
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    finalRes({});
    await flushMicrotasks();
    // provider done, handler blocked in persist transaction
    req._onClose(); // disconnect while persistence in-flight
    releaseTx(); // allow persist to complete
    await p;
    expect(authz.markGenerated).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(true); // durable generation => committed, never refunded
    expect(terminalFrames(writes).length).toBeLessThanOrEqual(1);
    expect(hasEvent(writes, 'error')).toBe(false);
  });

  test('client disconnect after provider completion but before durable persistence -> no terminal SSE to dead client, settlement false once, persistence/markGenerated not reached (retry may regenerate provider output; uncertainty window)', async () => {
    // Derived from actual implementation (aiHandlerV2.js): request 'close' sets
    // cancelled+client_disconnect and aborts upstream; after finalMessage resolves,
    // if (cancelled && cancelReason==='client_disconnect') it settles false and
    // returns with no terminal SSE BEFORE session persistence/markGenerated.
    // Provider may have completed server-side, but no durable generated state is
    // recorded => generated reservation recovery cannot replay content; a retry
    // with the same clientRequestId may re-reserve/regenerate depending on
    // reservation state (not exactly-once provider execution).
    jest.resetModules();
    process.env.AI_STREAM_TIMEOUT_MS = '5000';
    jest.doMock('firebase-admin', () => admin);
    jest.doMock('../src/middleware/authz', () => authz);
    jest.doMock('@anthropic-ai/sdk', () => Anthropic);
    jest.doMock('../src/utils/adminLogger', () => ({ log: { info: jest.fn(), error: jest.fn(), warn: jest.fn() } }));
    jest.doMock('../src/prompts/system', () => ({ SYSTEM_PROMPT: 'test system prompt' }));
    const { handleChatStream } = require('../src/handlers/aiHandlerV2');

    let finalRes;
    const finalLatch = new Promise((res) => { finalRes = res; });
    const handlers = {};
    const stream = {
      on: jest.fn((ev, fn) => { handlers[ev] = fn; return stream; }),
      abort: jest.fn(() => { stream.aborted = true; }),
      finalMessage: () => finalLatch,
      aborted: false,
    };
    Anthropic.mockImplementation(() => ({ messages: { stream: jest.fn(() => stream) } }));
    authz.authorize.mockResolvedValue({
      uid: 'u1', plan: 'free', quota: { remaining: 9, limit: 10 },
      reservationId: 'res_r', requestId: 'req_race', streamId: 's1',
      idempotentReplay: null, recoverGenerated: false, userRef: {},
    });
    authz.settle.mockResolvedValue({ state: 'refunded' });
    authz.markGenerated.mockResolvedValue(undefined);
    let txEntered = 0;
    const fakeDb = {
      collection: jest.fn(() => fakeDb),
      doc: jest.fn((id) => ({ ...fakeDb, id, collection: jest.fn(() => fakeDb), doc: jest.fn((d) => ({ ...fakeDb, id: d })) })),
      orderBy: jest.fn(() => fakeDb),
      get: jest.fn().mockResolvedValue({ docs: [] }),
      runTransaction: jest.fn(async (fn) => {
        txEntered++;
        const tx = { get: jest.fn(async () => ({ exists: false, data: () => ({}) })), set: jest.fn() };
        return fn(tx);
      }),
    };
    admin.firestore.mockReturnValue(fakeDb);
    admin.firestore.FieldValue = {
      serverTimestamp: jest.fn(() => ({ __serverTimestamp: true })),
      increment: jest.fn((n) => ({ __increment: n })),
      delete: jest.fn(() => ({ __delete: true })),
    };
    admin.firestore.Timestamp = { fromMillis: jest.fn((ms) => ({ toMillis: () => ms })) };

    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flushMicrotasks();
    handlers.text('provider completed content');
    req._onClose(); // client disconnect detected before post-completion durable path
    finalRes({});   // provider stream reaches final message
    await p;

    expect(terminalFrames(writes)).toHaveLength(0); // dead client, no terminal SSE
    expect(res.end).toHaveBeenCalled();
    expect(stream.abort).toHaveBeenCalled();
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false); // pre-durable => refundable/failure settlement path
    expect(txEntered).toBe(0); // durable persistence not started
    expect(authz.markGenerated).not.toHaveBeenCalled(); // no generated reservation state
    // Ambiguity documented by assertion intent: reservation is settled as unsuccessful here;
    // reservation/quota recoverability for same clientRequestId retry is governed by
    // rateLimit/reservation state machine (not exercised by this handler-level mock).
  });
});
