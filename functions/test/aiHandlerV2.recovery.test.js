'use strict';

/**
 * functions/test/aiHandlerV2.recovery.test.js
 *
 * Deterministic tests for generated-reservation recovery and settlement
 * reconciliation (Phase 10). No Firestore emulator, no network.
 *
 * Verifies: reserved->generated->committed recovery path, no refund after durable
 * generation, no duplicate provider invocation, replay idempotency, and
 * post-durable disconnect settlement commit.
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

process.env.AI_STREAM_TIMEOUT_MS = '5000';
const admin = require('firebase-admin');
const authz = require('../src/middleware/authz');
const Anthropic = require('@anthropic-ai/sdk');
const { handleChatStream } = require('../src/handlers/aiHandlerV2');

const baseBody = { sessionId: 'sess_1', message: 'Bawo ni?', clientRequestId: 'req_rec' };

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
function frameData(writes, event) {
  const frame = writes.find(w => w.startsWith(`event: ${event}\n`));
  expect(frame).toBeTruthy();
  return JSON.parse(frame.split('\n').find(l => l.startsWith('data: ')).slice(6));
}
function terminalFrames(writes) { return writes.filter(w => /^event: (done|error)\n/m.test(w)); }

function setupProviderSuccess() {
  let finalRes;
  const finalLatch = new Promise((res) => { finalRes = res; });
  const handlers = {};
  const stream = {
    on: jest.fn((ev, fn) => { handlers[ev] = fn; return stream; }),
    abort: jest.fn(() => { stream.aborted = true; }),
    finalMessage: () => finalLatch,
    aborted: false,
  };
  const streamFn = jest.fn(() => stream);
  Anthropic.mockImplementation(() => ({ messages: { stream: streamFn } }));
  return { finalRes, handlers, stream, streamFn };
}
function setupFirestore({ persistOk = true } = {}) {
  const fakeDb = {
    collection: jest.fn(() => fakeDb),
    doc: jest.fn((id) => ({ ...fakeDb, id, collection: jest.fn(() => fakeDb), doc: jest.fn((d) => ({ ...fakeDb, id: d })) })),
    orderBy: jest.fn(() => fakeDb),
    get: jest.fn().mockResolvedValue({ docs: [] }),
    runTransaction: jest.fn(async (fn) => {
      if (!persistOk) throw new Error('write fail');
      return fn({ get: jest.fn(async () => ({ exists: false, data: () => ({}) })), set: jest.fn() });
    }),
  };
  admin.firestore.mockReturnValue(fakeDb);
  admin.firestore.FieldValue = {
    serverTimestamp: jest.fn(() => ({ __serverTimestamp: true })),
    increment: jest.fn((n) => ({ __increment: n })),
    delete: jest.fn(() => ({ __delete: true })),
  };
  admin.firestore.Timestamp = { fromMillis: jest.fn((ms) => ({ toMillis: () => ms })) };
  return fakeDb;
}

async function flush(n = 8) { for (let i = 0; i < n; i++) await Promise.resolve(); }

describe('Generated reservation recovery & settlement reconciliation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ANTHROPIC_API_KEY = 'test-key';
    setupFirestore();
  });

  test('trace: successful durable generation marks generated then settles committed (no refund)', async () => {
    const { finalRes, streamFn } = setupProviderSuccess();
    authz.authorize.mockResolvedValue({
      uid: 'u1', plan: 'free', quota: { remaining: 9, limit: 10 },
      reservationId: 'res_1', requestId: 'req_rec', streamId: 's1',
      idempotentReplay: null, recoverGenerated: false, userRef: {},
    });
    authz.settle.mockResolvedValue({ state: 'committed' });
    authz.markGenerated.mockResolvedValue(undefined);
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flush();
    finalRes({});
    await p;

    expect(streamFn).toHaveBeenCalledTimes(1);
    expect(authz.markGenerated).toHaveBeenCalledTimes(1);
    expect(authz.markGenerated).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: 'res_1', uid: 'u1' }),
      expect.objectContaining({ result: expect.objectContaining({ messageId: 'res_1__assistant', done: expect.any(Object) }), sessionId: 'sess_1' }),
    );
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: 'res_1' }),
      expect.objectContaining({ success: true, requestId: 'res_1', result: expect.objectContaining({ messageId: 'res_1__assistant' }) }),
    );
    const done = frameData(writes, 'done');
    expect(done.messageId).toBe('res_1__assistant');
    expect(terminalFrames(writes)).toHaveLength(1);
  });

  test('settlement failure after durable generation: done preserved, no refund, generated recoverable on retry (same requestId/payload, no Anthropic, settlement retried, commits)', async () => {
    // First call: persist succeeds, markGenerated records durable state, settle throws (simulated transport failure in authz/rateLimit layer)
    const { finalRes, streamFn } = setupProviderSuccess();
    authz.authorize.mockResolvedValueOnce({
      uid: 'u1', plan: 'free', quota: { remaining: 9, limit: 10 },
      reservationId: 'res_1', requestId: 'req_rec', streamId: 's1',
      idempotentReplay: null, recoverGenerated: false, userRef: {},
    });
    authz.markGenerated.mockResolvedValueOnce(undefined);
    authz.settle.mockRejectedValueOnce(new Error('settlement transport down')); // handler swallows; must not refund

    const req1 = makeReq(baseBody);
    const r1 = makeRes();
    const p1 = handleChatStream(req1, r1.res);
    await flush(); finalRes({}); await p1;

    expect(frameData(r1.writes, 'done').messageId).toBe('res_1__assistant');
    expect(authz.settle).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ success: true })); // no refund
    expect(streamFn).toHaveBeenCalledTimes(1);

    // Second call with same requestId+payload: rateLimit would report recoverGenerated; authz surfaces it.
    const storedResult = { messageId: 'res_1__assistant', done: { messageId: 'res_1__assistant', remaining: 9, limit: 10 } };
    authz.authorize.mockResolvedValueOnce({
      uid: 'u1', plan: 'free', quota: { remaining: 9, limit: 10 },
      reservationId: 'res_1', requestId: 'req_rec', streamId: 's2',
      idempotentReplay: { done: storedResult.done, messageId: storedResult.messageId },
      recoverGenerated: true, userRef: {},
    });
    authz.settle.mockResolvedValueOnce({ state: 'committed' });

    const req2 = makeReq(baseBody);
    const r2 = makeRes();
    await handleChatStream(req2, r2.res);

    expect(streamFn).toHaveBeenCalledTimes(1); // NO second Anthropic invocation
    expect(authz.settle).toHaveBeenCalledTimes(2);
    expect(authz.settle.mock.calls[1][1]).toEqual(expect.objectContaining({ success: true, result: expect.objectContaining({ messageId: 'res_1__assistant' }) }));
    const done2 = frameData(r2.writes, 'done');
    expect(done2).toEqual(storedResult.done);
    expect(terminalFrames(r2.writes)).toHaveLength(1);
  });

  test('repeated replay after committed settlement: returns stored result, no Anthropic, no duplicate charge accounting (settle called as committed replay/no-op contract)', async () => {
    const { streamFn } = setupProviderSuccess();
    const donePayload = { messageId: 'old__assistant', remaining: 8, limit: 10 };
    authz.authorize.mockResolvedValue({
      uid: 'u1', plan: 'free', quota: { remaining: 8, limit: 10 },
      reservationId: 'res_replay', requestId: 'req_rec', streamId: 's1',
      idempotentReplay: { done: donePayload },
      recoverGenerated: false, userRef: {},
    });
    authz.settle.mockResolvedValue({ state: 'committed' });

    const r1 = makeRes(); await handleChatStream(makeReq(baseBody), r1.res);
    const r2 = makeRes(); await handleChatStream(makeReq(baseBody), r2.res);

    expect(streamFn).not.toHaveBeenCalled();
    expect(frameData(r1.writes, 'done')).toEqual(donePayload);
    expect(frameData(r2.writes, 'done')).toEqual(donePayload);
    // committed replay path: handler calls settleOnce(true) (no-op in rateLimit for committed) - not a new charge
    expect(authz.settle).toHaveBeenCalledTimes(2);
    for (const call of authz.settle.mock.calls) {
      expect(call[1].success).toBe(true);
    }
  });

  test('markGenerated is attempted before settlement on durable success (enables recovery if settlement fails later)', async () => {
    const { finalRes } = setupProviderSuccess();
    const order = [];
    authz.authorize.mockResolvedValue({
      uid: 'u1', plan: 'free', quota: { remaining: 9, limit: 10 },
      reservationId: 'res_1', requestId: 'req_rec', streamId: 's1',
      idempotentReplay: null, recoverGenerated: false, userRef: {},
    });
    authz.markGenerated.mockImplementation(async () => { order.push('markGenerated'); });
    authz.settle.mockImplementation(async () => { order.push('settle'); return { state: 'committed' }; });
    const req = makeReq(baseBody);
    const { res } = makeRes();
    const p = handleChatStream(req, res);
    await flush(); finalRes({}); await p;
    expect(order).toEqual(['markGenerated', 'settle']);
  });

  test('provider failure before durable generation settles false (refundable path) and does not call markGenerated', async () => {
    let finalRej;
    const finalLatch = new Promise((_, rej) => { finalRej = rej; });
    Anthropic.mockImplementation(() => ({ messages: { stream: jest.fn(() => ({
      on: jest.fn(), abort: jest.fn(), finalMessage: () => finalLatch, aborted: false,
    })) } }));
    authz.authorize.mockResolvedValue({
      uid: 'u1', plan: 'free', quota: { remaining: 9, limit: 10 },
      reservationId: 'res_1', requestId: 'req_rec', streamId: 's1',
      idempotentReplay: null, recoverGenerated: false, userRef: {},
    });
    authz.settle.mockResolvedValue({ state: 'refunded' });
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flush(); finalRej(new Error('provider boom')); await p;

    expect(authz.markGenerated).not.toHaveBeenCalled();
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
    expect(frameData(writes, 'error').code).toBe('provider_error');
  });

  test('persistence failure settles false and never marks generated (no durable state => refundable)', async () => {
    setupFirestore({ persistOk: false });
    const { finalRes } = setupProviderSuccess();
    authz.authorize.mockResolvedValue({
      uid: 'u1', plan: 'free', quota: { remaining: 9, limit: 10 },
      reservationId: 'res_1', requestId: 'req_rec', streamId: 's1',
      idempotentReplay: null, recoverGenerated: false, userRef: {},
    });
    authz.settle.mockResolvedValue({ state: 'refunded' });
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const p = handleChatStream(req, res);
    await flush(); finalRes({}); await p;

    expect(authz.markGenerated).not.toHaveBeenCalled();
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
    expect(frameData(writes, 'error').code).toBe('firestore_persistence_error');
  });

  test('idempotent replay with generated recovery triggers settlement retry with success (commits without AI)', async () => {
    const { streamFn } = setupProviderSuccess();
    const stored = { messageId: 'res_1__assistant', done: { messageId: 'res_1__assistant', remaining: 7, limit: 10 } };
    authz.authorize.mockResolvedValue({
      uid: 'u1', plan: 'free', quota: { remaining: 7, limit: 10 },
      reservationId: 'res_1', requestId: 'req_rec', streamId: 's1',
      idempotentReplay: { ...stored },
      recoverGenerated: true, userRef: {},
    });
    authz.settle.mockResolvedValue({ state: 'committed' });
    const { res, writes } = makeRes();
    await handleChatStream(makeReq(baseBody), res);

    expect(streamFn).not.toHaveBeenCalled();
    expect(authz.settle).toHaveBeenCalledWith(
      expect.objectContaining({ reservationId: 'res_1' }),
      expect.objectContaining({ success: true, result: expect.objectContaining({ messageId: 'res_1__assistant' }) }),
    );
    expect(frameData(writes, 'done')).toEqual(stored.done);
  });
});
