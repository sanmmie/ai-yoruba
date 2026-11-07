'use strict';

/**
 * functions/test/aiHandlerV2.terminal.test.js
 *
 * Regression tests for the POST /api/chat SSE terminal-event lifecycle.
 * Pure unit tests: no Firestore emulator, no network. All I/O dependencies are
 * mocked (firebase-admin, authz middleware, Anthropic SDK, logger, prompts).
 */

jest.mock('firebase-admin', () => ({
  apps: [],
  firestore: jest.fn(),
  FieldValue: {
    serverTimestamp: jest.fn(() => ({ __serverTimestamp: true })),
    increment: jest.fn((n) => ({ __increment: n })),
    delete: jest.fn(() => ({ __delete: true })),
  },
  Timestamp: {
    fromMillis: jest.fn((ms) => ({ toMillis: () => ms })),
  },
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
jest.mock('@anthropic-ai/sdk', () => {
  const Ctor = jest.fn().mockImplementation(() => ({ messages: { stream: jest.fn() } }));
  return Ctor;
});
jest.mock('../src/utils/adminLogger', () => ({ log: { info: jest.fn(), error: jest.fn() } }));
jest.mock('../src/prompts/system', () => ({ SYSTEM_PROMPT: 'test system prompt' }));

// Force a short stream backstop timeout BEFORE the handler module is loaded
// so AI_STREAM_TIMEOUT_MS is captured at module scope.
process.env.AI_STREAM_TIMEOUT_MS = '30';

const admin = require('firebase-admin');
const authz = require('../src/middleware/authz');
const Anthropic = require('@anthropic-ai/sdk');
const { handleChatStream } = require('../src/handlers/aiHandlerV2');

const abortErr = Object.assign(new Error('aborted'), { name: 'AbortError' });

// Controllable latch for anthropicStream.finalMessage(). Tests resolve/reject it
// at the desired moment to drive deterministic lifecycle behavior.
let finalLatchResolve, finalLatchReject;
let finalLatch = new Promise((res, rej) => {
  finalLatchResolve = res;
  finalLatchReject = rej;
});

function makeStream() {
  const handlers = {};
  const stream = {
    on: jest.fn((event, fn) => { handlers[event] = fn; return stream; }),
    abort: jest.fn(() => { stream.aborted = true; }),
    finalMessage: () => finalLatch,
    aborted: false,
  };
  return { stream, handlers };
}

let lastStream;
beforeEach(() => {
  jest.clearAllMocks();
  lastStream = null;
  // Reset the latch for each test.
  finalLatch = new Promise((res, rej) => {
    finalLatchResolve = res;
    finalLatchReject = rej;
  });
  Anthropic.mockImplementation(() => ({
    messages: {
      stream: jest.fn(() => {
        const made = makeStream();
        lastStream = made;
        return made.stream;
      }),
    },
  }));
  authz.authorize.mockResolvedValue({
    uid: 'u1', plan: 'free', quota: { remaining: 9, limit: 10 },
    reservationId: 'res_1', requestId: 'req_1', streamId: 's1',
    idempotentReplay: null, recoverGenerated: false, userRef: {},
  });
  authz.settle.mockReset();
  authz.settle.mockResolvedValue({ state: 'committed' });
  authz.markGenerated.mockResolvedValue(undefined);
  process.env.ANTHROPIC_API_KEY = 'test-key';

  const fakeDoc = (id) => ({ ...fakeDb, id, collection: jest.fn(() => fakeDb), doc: jest.fn((d) => fakeDoc(d)) });
  const fakeDb = {
    collection: jest.fn(() => fakeDb),
    doc: jest.fn((id) => fakeDoc(id)),
    orderBy: jest.fn(() => fakeDb),
    get: jest.fn().mockResolvedValue({ docs: [] }),
    runTransaction: jest.fn(async (fn) => {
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
});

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
  return {
    res,
    writes,
    get status() { return statusCode; },
    get json() { return jsonBody; },
    get ended() { return ended; },
  };
}

function terminalFrames(writes) {
  return writes.filter(w => /^event: (done|error)\n/m.test(w));
}
function frameData(writes, event) {
  const frame = writes.find(w => w.startsWith(`event: ${event}\n`));
  expect(frame).toBeTruthy();
  const dataLine = frame.split('\n').find(l => l.startsWith('data: '));
  return JSON.parse(dataLine.slice(6));
}

const baseBody = { sessionId: 'sess_1', message: 'Bawo ni?', clientRequestId: 'req_x' };

describe('POST /api/chat SSE terminal-event lifecycle', () => {
  test('successful POST emits delta then exactly one done and closes', async () => {
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const promise = handleChatStream(req, res);
    finalLatchResolve({});
    await promise;

    const done = frameData(writes, 'done');
    expect(done.messageId).toBe('res_1__assistant');
    expect(done.remaining).toBe(9);
    expect(done.limit).toBe(10);
    expect(terminalFrames(writes).length).toBe(1);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledWith(
      expect.objectContaining({ uid: 'u1', reservationId: 'res_1' }),
      { success: true, requestId: 'res_1', result: expect.objectContaining({ messageId: 'res_1__assistant' }), error: undefined },
    );
    expect(authz.markGenerated).toHaveBeenCalledTimes(1);
    expect(res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream; charset=utf-8');
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-cache, no-transform');
    expect(res.setHeader).toHaveBeenCalledWith('X-Accel-Buffering', 'no');
  });

  test('success without sessionId still emits done (reservationId-based messageId)', async () => {
    const req = makeReq({ message: 'Bawo ni?', clientRequestId: 'req_nosess' });
    const { res, writes } = makeRes();
    const promise = handleChatStream(req, res);
    finalLatchResolve({});
    await promise;

    expect(admin.firestore().runTransaction).not.toHaveBeenCalled();
    const done = frameData(writes, 'done');
    expect(done.messageId).toBe('res_1__assistant');
    expect(terminalFrames(writes).length).toBe(1);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  test('provider error emits one SSE error event, no done, refunds once', async () => {
    finalLatchReject(new Error('overloaded'));
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    await handleChatStream(req, res);

    expect(terminalFrames(writes).length).toBe(1);
    const err = frameData(writes, 'error');
    expect(err.code).toBe('provider_error');
    expect(writes.some(w => w.startsWith('event: done\n'))).toBe(false);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
  });

  test('provider stream error event aborts upstream and emits stream_aborted instead of hanging', async () => {
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const promise = handleChatStream(req, res);
    // Let handleChatStream reach waitForFinalMessage (it awaits the latch).
    await new Promise(r => setTimeout(r, 10));
    // Provider signals a stream error mid-generation -> abort upstream.
    lastStream.handlers.error(new Error('upstream stream died'));
    finalLatchReject(abortErr);
    await promise;

    expect(lastStream.stream.abort).toHaveBeenCalled();
    expect(terminalFrames(writes).length).toBe(1);
    const err = frameData(writes, 'error');
    expect(err.code).toBe('stream_aborted');
    expect(writes.some(w => w.startsWith('event: done\n'))).toBe(false);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
  });

  test('stalled stream is bounded by the backstop timeout and closed with stream_timeout', async () => {
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    await handleChatStream(req, res); // latch never resolves; 30ms backstop fires

    expect(terminalFrames(writes).length).toBe(1);
    const err = frameData(writes, 'error');
    expect(err.code).toBe('stream_timeout');
    expect(writes.some(w => w.startsWith('event: done\n'))).toBe(false);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
  });

  test('firestore persistence error emits SSE error, refunds once, no done', async () => {
    admin.firestore().runTransaction.mockRejectedValueOnce(new Error('write fail'));
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const promise = handleChatStream(req, res);
    finalLatchResolve({});
    await promise;

    expect(terminalFrames(writes).length).toBe(1);
    const err = frameData(writes, 'error');
    expect(err.code).toBe('firestore_persistence_error');
    expect(writes.some(w => w.startsWith('event: done\n'))).toBe(false);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
    expect(authz.markGenerated).not.toHaveBeenCalled();
  });

  test('settlement error after durable generation still emits done, preserves result, refunds zero times', async () => {
    authz.settle.mockRejectedValueOnce(new Error('settle down'));
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const promise = handleChatStream(req, res);
    finalLatchResolve({});
    await promise;

    const done = frameData(writes, 'done');
    expect(done.messageId).toBe('res_1__assistant');
    expect(terminalFrames(writes).length).toBe(1);
    expect(writes.some(w => w.startsWith('event: error\n'))).toBe(false);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(true);
  });

  test('write failure on delta emission is swallowed; response still completes with done', async () => {
    const { res, writes } = makeRes();
    res.write.mockImplementation((chunk) => {
      const s = String(chunk);
      if (s.startsWith('event: delta')) throw new Error('broken pipe');
      writes.push(s);
      return true;
    });
    const req = makeReq(baseBody);
    const promise = handleChatStream(req, res);
    finalLatchResolve({});
    await promise;

    expect(res.end).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(true);
    expect(terminalFrames(writes).length).toBe(1);
  });

  test('client disconnect before done aborts and ends with no terminal event', async () => {
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const promise = handleChatStream(req, res);
    await new Promise(r => setTimeout(r, 10));
    req._onClose();
    finalLatchReject(abortErr);
    await promise;

    expect(lastStream.stream.abort).toHaveBeenCalled();
    expect(terminalFrames(writes).length).toBe(0);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
    expect(authz.settle.mock.calls[0][1].success).toBe(false);
  });

  test('empty message is rejected before the stream is opened (non-SSE JSON error)', async () => {
    const req = makeReq({ message: '   ', clientRequestId: 'req_empty' });
    const result = makeRes();
    await handleChatStream(req, result.res);

    expect(result.status).toBe(400);
    expect(result.json.error.code).toBe('invalid_argument');
    expect(result.writes.length).toBe(0);
    expect(result.ended).toBe(true);
    expect(authz.authorize).not.toHaveBeenCalled();
  });

  test('idempotent committed replay emits done without AI regeneration', async () => {
    authz.authorize.mockResolvedValue({
      uid: 'u1', plan: 'free', quota: { remaining: 5, limit: 10 },
      reservationId: 'res_replay', requestId: 'req_replay', streamId: 's1',
      idempotentReplay: { done: { messageId: 'old__assistant', remaining: 5, limit: 10 } },
      recoverGenerated: false, userRef: {},
    });
    const req = makeReq({ sessionId: 'sess_1', message: 'Bawo ni?', clientRequestId: 'req_replay' });
    const { res, writes } = makeRes();
    await handleChatStream(req, res);

    expect(Anthropic).not.toHaveBeenCalled();
    const done = frameData(writes, 'done');
    expect(done.messageId).toBe('old__assistant');
    expect(terminalFrames(writes).length).toBe(1);
    expect(res.end).toHaveBeenCalledTimes(1);
    expect(authz.settle).toHaveBeenCalledTimes(1);
  });

  test('error followed by attempted done: done is not emitted after error', async () => {
    finalLatchReject(new Error('boom'));
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    await handleChatStream(req, res);

    const err = frameData(writes, 'error');
    expect(writes.some(w => w.startsWith('event: done\n'))).toBe(false);
    expect(terminalFrames(writes).length).toBe(1);
  });

  test('single terminal event: exactly one done on success', async () => {
    const req = makeReq(baseBody);
    const { res, writes } = makeRes();
    const promise = handleChatStream(req, res);
    finalLatchResolve({});
    await promise;

    expect(terminalFrames(writes).length).toBe(1);
    expect(writes.filter(w => w.startsWith('event: done\n')).length).toBe(1);
  });
});
