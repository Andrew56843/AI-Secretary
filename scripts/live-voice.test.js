'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const WebSocket = require('ws');
const { createLiveVoiceSession } = require('../live-voice');

class FakeWebSocket extends EventEmitter {
  constructor() {
    super();
    this.readyState = WebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.sent = [];
    this.terminated = false;
  }
  open() { this.readyState = WebSocket.OPEN; this.emit('open'); }
  receive(event) { this.emit('message', Buffer.from(JSON.stringify(event)), false); }
  send(payload, callback) { this.sent.push(JSON.parse(payload)); callback?.(); }
  close(code = 1000) { this.readyState = WebSocket.CLOSED; this.emit('close', code, Buffer.alloc(0)); }
  terminate() { this.terminated = true; this.close(1006); }
}

function harness(t, overrides = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const socket = new FakeWebSocket();
  const events = { errors: [], audio: [], transcripts: [], usage: [], close: [], drop: [], ready: [] };
  let connection;
  const proxyAgent = {};
  const options = {
    apiKey: 'sk-test-not-a-real-key', proxyAgent,
    instructions: 'Speak Russian. Delegate calendar actions.', backendInstructions: 'Use calendar tools.',
    tools: [{ type: 'function', name: 'calendar', description: 'Calendar access', parameters: { type: 'object', properties: {} } }],
    webSocketFactory: (url, config) => { connection = { url, config }; return socket; },
    onError: (event) => events.errors.push(event), onAudio: (event) => events.audio.push(event),
    onTranscript: (event) => events.transcripts.push(event), onUsage: (event) => events.usage.push(event),
    onReady: (event) => events.ready.push(event), onClose: (event) => events.close.push(event),
    onInputDrop: (event) => events.drop.push(event),
    inputClock: { now: () => Date.now(), setTimeout, clearTimeout },
    ...overrides,
  };
  const session = createLiveVoiceSession(options);
  t.after(async () => {
    const closed = session.close();
    if (socket.readyState === WebSocket.OPEN) socket.receive({ type: 'session.closed', usage: { seconds: 0 }, reason: 'close_requested' });
    await closed;
  });
  return { socket, session, events, options, proxyAgent, get connection() { return connection; } };
}

class SimulatedInputClock {
  constructor(oversleep = [0]) {
    this.time = 0;
    this.oversleep = oversleep;
    this.timers = new Map();
    this.sequence = 0;
    this.fired = 0;
  }
  now() { return this.time; }
  setTimeout(callback, delay) {
    const id = ++this.sequence;
    this.timers.set(id, { callback, at: this.time + delay });
    return id;
  }
  clearTimeout(id) { this.timers.delete(id); }
  nextTimer() {
    return [...this.timers.entries()].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
  }
  fireAt(time, beforeTick) {
    const next = this.nextTimer();
    assert.ok(next, 'The input clock must have a scheduled callback');
    this.time = time;
    this.timers.delete(next[0]);
    beforeTick?.(time);
    this.fired += 1;
    next[1].callback();
  }
  runUntil(end, beforeTick) {
    while (this.timers.size) {
      const next = this.nextTimer();
      const fireAt = Math.max(this.time, next[1].at) + this.oversleep[this.fired % this.oversleep.length];
      if (fireAt > end) break;
      this.fireAt(fireAt, beforeTick);
    }
    this.time = Math.max(this.time, end);
  }
}

async function ready(h) {
  const started = h.session.start();
  h.socket.open();
  h.socket.receive({ type: 'session.started', session: { id: 'live_test', model: 'gpt-live-1.1' } });
  return started;
}

function backend(h, event, delegationId = 'del_1') {
  h.socket.receive({ type: 'response.event', delegation_id: delegationId, event });
}

function functionCall(callId = 'call_1', args = '{}', name = 'calendar') {
  return { type: 'response.output_item.done', item: { type: 'function_call', call_id: callId, name, arguments: args } };
}

test('Live requires an explicit proxy and keeps credentials server-side', async (t) => {
  assert.throws(() => createLiveVoiceSession({ apiKey: 'test' }), /proxy/);
  const h = harness(t);
  await ready(h);
  assert.equal(h.connection.url, 'wss://api.openai.com/v1/live/sessions');
  assert.equal(h.connection.config.agent, h.proxyAgent);
  assert.equal(h.connection.config.headers.Authorization, `Bearer ${h.options.apiKey}`);
  assert.equal(h.connection.config.handshakeTimeout, 15000);
  assert.equal(h.socket.sent[0].type, 'session.start');
  const config = h.socket.sent[0].session;
  assert.equal(config.model, 'gpt-live-1.1');
  assert.deepEqual(config.audio, { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: 'marin' } });
  assert.equal(config.delegation.type, 'responses');
  assert.equal(config.delegation.responses.model, 'gpt-5.6-luna');
  assert.equal(config.delegation.responses.tools[0].strict, false);
  assert.equal(config.delegation.responses.instructions, 'Use calendar tools.');
  assert.equal(JSON.stringify(config).includes(h.options.apiKey), false);
  assert.equal(h.events.ready.length, 1);
});

test('Live converts nested Realtime function definitions without making optional arguments strict', async (t) => {
  const parameters = { type: 'object', properties: { date: { type: 'string' } }, required: [] };
  const h = harness(t, { backendModel: 'configured-backend', tools: [{ type: 'function', function: { name: 'booking', parameters, strict: true } }] });
  await ready(h);
  const config = h.socket.sent[0].session.delegation.responses;
  assert.equal(config.model, 'configured-backend');
  assert.deepEqual(config.tools, [{ type: 'function', name: 'booking', parameters, strict: false }]);
});

test('a fresh Live greeting ends in the exact spoken phrase, without speech tags or trailing instructions', async (t) => {
  const greetingText = 'Здравствуйте! Я ИИ-секретарь салона «Катюша». На какую услугу хотите записаться?';
  const h = harness(t, { greetingText });
  await ready(h);
  const { input } = h.socket.sent[0].session;
  assert.equal(input.length, 1);
  assert.equal(input[0].role, 'developer');
  const { text } = input[0].content[0];
  assert.equal(text.endsWith('\n' + greetingText), true);
  assert.equal(text.split(greetingText).length, 2);
  assert.doesNotMatch(text, /[<>]/);
});

test('greeting history uses one developer input_text and records already-played greetings', async (t) => {
  const h = harness(t, { greetingText: 'Hello caller', greetingPlayed: true });
  await ready(h);
  const input = h.socket.sent[0].session.input;
  assert.equal(input.length, 1);
  assert.equal(input[0].type, 'message');
  assert.equal(input[0].role, 'developer');
  assert.equal(input[0].content[0].type, 'input_text');
  assert.match(input[0].content[0].text, /already played/);
  assert.match(input[0].content[0].text, /Do not repeat/);
});

test('Live input is paced in 20ms frames, includes silence and never bursts presession audio', async (t) => {
  const h = harness(t);
  assert.equal(h.session.sendAudio(Buffer.alloc(960, 7)), false);
  await ready(h);
  assert.equal(h.session.sendAudio(Buffer.alloc(480, 1)), true);
  assert.equal(h.session.sendAudio(Buffer.alloc(480, 2)), true);
  assert.equal(h.socket.sent.length, 1);
  t.mock.timers.tick(20);
  const first = Buffer.from(h.socket.sent[1].audio, 'base64');
  assert.equal(first.length, 960);
  assert.deepEqual(first, Buffer.concat([Buffer.alloc(480, 1), Buffer.alloc(480, 2)]));
  t.mock.timers.tick(20);
  assert.deepEqual(Buffer.from(h.socket.sent[2].audio, 'base64'), Buffer.alloc(960));
  assert.deepEqual(h.socket.sent.slice(1).map((event) => event.type), ['session.input_audio.append', 'session.input_audio.append']);
  const closing = h.session.close();
  h.socket.receive({ type: 'session.closed', usage: { seconds: 1 }, reason: 'close_requested' });
  await closing;
  const sent = h.socket.sent.length;
  t.mock.timers.tick(1000);
  assert.equal(h.socket.sent.length, sent);
});

test('input FIFO drops oldest PCM beyond 500ms instead of replaying a burst', async (t) => {
  const h = harness(t);
  await ready(h);
  const frames = Array.from({ length: 30 }, (_, index) => Buffer.alloc(960, index));
  h.session.sendAudio(Buffer.concat(frames));
  assert.equal(h.events.drop[0].bytes, 5 * 960);
  assert.equal(h.events.drop[0].milliseconds, 100);
  t.mock.timers.tick(20);
  assert.deepEqual(Buffer.from(h.socket.sent[1].audio, 'base64'), frames[5]);
  assert.equal(h.socket.sent.length, 2);
});

test('audio and transcript callbacks preserve raw deltas and timestamps without fabricated turns', async (t) => {
  const h = harness(t);
  await ready(h);
  h.socket.receive({ type: 'session.output_audio.delta', delta: Buffer.from([1, 0, 2, 0]).toString('base64') });
  h.socket.receive({ type: 'session.input_transcript.delta', delta: ' next ', start_ms: 20, end_ms: 40 });
  h.socket.receive({ type: 'session.output_transcript.delta', delta: 'part', start_ms: 25, end_ms: 45 });
  assert.deepEqual(h.events.audio, [Buffer.from([1, 0, 2, 0])]);
  assert.deepEqual(h.events.transcripts, [
    { role: 'user', text: ' next ', startMs: 20, endMs: 40 },
    { role: 'assistant', text: 'part', startMs: 25, endMs: 45 },
  ]);
  assert.equal(h.socket.sent.some((event) => event.type === 'response.create'), false);
});

test('Responses executes each completed function once and continues once after all results', async (t) => {
  const calls = [];
  const h = harness(t, { onToolCall: async (call) => { calls.push(call); return { ok: call.callId }; } });
  await ready(h);
  backend(h, { type: 'response.created', response: { id: 'resp_1' } });
  backend(h, functionCall('call_1', '{"date":"Friday"}'));
  backend(h, functionCall('call_1', '{"date":"Friday"}'));
  backend(h, functionCall('call_2'));
  assert.equal(calls.length, 0);
  backend(h, { type: 'response.completed', response: { id: 'resp_1', output: [] } });
  await new Promise(setImmediate);
  assert.deepEqual(calls.map((call) => call.callId), ['call_1', 'call_2']);
  assert.equal(calls[0].arguments, '{"date":"Friday"}');
  const commands = h.socket.sent.slice(1);
  assert.deepEqual(commands.map((event) => event.type), ['response.item.create', 'response.item.create', 'response.create']);
  assert.equal(commands[0].item.call_id, 'call_1');
  assert.deepEqual(JSON.parse(commands[0].item.output), { ok: 'call_1' });
  assert.equal(commands[2].response, undefined);
  backend(h, { type: 'response.completed', response: { id: 'resp_1' } });
  await new Promise(setImmediate);
  assert.equal(calls.length, 2);
});

test('concurrent delegations share one tool drain and continue only after every known result', async (t) => {
  let releaseFirst;
  const calls = [];
  const h = harness(t, { onToolCall: async (call) => {
    calls.push(call.callId);
    if (call.callId === 'call_a') await new Promise((resolve) => { releaseFirst = resolve; });
    return { ok: true };
  } });
  await ready(h);
  backend(h, { type: 'response.created', response: { id: 'resp_a' } }, 'del_a');
  backend(h, functionCall('call_a'), 'del_a');
  backend(h, { type: 'response.created', response: { id: 'resp_b' } }, 'del_b');
  backend(h, functionCall('call_b'), 'del_b');
  backend(h, { type: 'response.completed', response: { id: 'resp_a' } }, 'del_a');
  assert.deepEqual(calls, []);
  backend(h, { type: 'response.completed', response: { id: 'resp_b' } }, 'del_b');
  assert.deepEqual(calls, ['call_a']);
  assert.equal(h.socket.sent.some((event) => event.type === 'response.create'), false);
  releaseFirst();
  await new Promise(setImmediate);
  assert.deepEqual(calls, ['call_a', 'call_b']);
  const commands = h.socket.sent.slice(1);
  assert.deepEqual(commands.map((event) => event.type), ['response.item.create', 'response.item.create', 'response.create']);
});

test('optional delegation IDs correlate to the sole active response without orphaning calls', async (t) => {
  const calls = [];
  const h = harness(t, { onToolCall: async (call) => { calls.push(call); return 'done'; } });
  await ready(h);
  backend(h, { type: 'response.created', response: { id: 'resp_1' } });
  backend(h, functionCall(), null);
  backend(h, { type: 'response.completed', response: { id: 'resp_1' } });
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.equal(h.socket.sent.at(-1).type, 'response.create');
});

test('ambiguous uncorrelated backend events fail closed instead of leaving tools hanging', async (t) => {
  const h = harness(t, { onToolCall: () => assert.fail('Ambiguous tools must not execute') });
  await ready(h);
  backend(h, { type: 'response.created', response: { id: 'resp_a' } }, 'del_a');
  backend(h, { type: 'response.created', response: { id: 'resp_b' } }, 'del_b');
  backend(h, functionCall(), null);
  assert.equal(h.events.errors[0].code, 'uncorrelated_backend_response');
  assert.equal(h.socket.terminated, true);
});

test('invalid or unknown tools never execute and still return a backend error result', async (t) => {
  const calls = [];
  const h = harness(t, { onToolCall: (call) => calls.push(call) });
  await ready(h);
  backend(h, functionCall('bad', 'not JSON'));
  backend(h, functionCall('unknown', '{}', 'unauthorized'));
  backend(h, { type: 'response.completed', response: { id: 'resp_1' } });
  await new Promise(setImmediate);
  assert.equal(calls.length, 0);
  const outputs = h.socket.sent.filter((event) => event.type === 'response.item.create');
  assert.equal(outputs.length, 2);
  assert.equal(JSON.parse(outputs[0].item.output).error, 'tool_execution_failed');
  assert.equal(JSON.parse(outputs[1].item.output).error, 'unsupported_tool');
});

test('closing stops new tools and discards late results from an already-running tool', async (t) => {
  let resolveTool;
  const calls = [];
  const h = harness(t, { onToolCall: (call) => { calls.push(call); return new Promise((resolve) => { resolveTool = resolve; }); } });
  await ready(h);
  backend(h, functionCall('call_1'));
  backend(h, functionCall('call_2'));
  backend(h, { type: 'response.completed', response: { id: 'resp_1' } });
  assert.equal(calls.length, 1);
  const closing = h.session.close();
  resolveTool({ ok: true });
  await new Promise(setImmediate);
  assert.equal(calls.length, 1);
  assert.equal(h.socket.sent.some((event) => event.type === 'response.item.create'), false);
  h.socket.receive({ type: 'session.closed', usage: { seconds: 4 }, reason: 'close_requested' });
  assert.equal((await closing).expected, true);
});

test('startup timeout fails closed, sanitizes errors and cannot fallback to a direct connection', async (t) => {
  const h = harness(t, { startHandshakeTimeout: 50 });
  const rejection = assert.rejects(h.session.start(), { code: 'startup_timeout' });
  t.mock.timers.tick(50);
  await rejection;
  assert.equal(h.socket.terminated, true);
  assert.equal(h.events.close[0].expected, false);
  assert.equal(h.session.sendAudio(Buffer.alloc(960)), false);
  const h2 = createLiveVoiceSession({ apiKey: 'sk-private-secret', proxyAgent: {}, webSocketFactory: () => { throw new Error('Bearer sk-private-secret http://user:password@proxy:1080'); }, onError: (error) => {
    assert.equal(error.message.includes('sk-private-secret'), false);
    assert.equal(error.message.includes('password'), false);
  } });
  await assert.rejects(h2.start(), { code: 'transport_error' });
});

test('unexpected handshake HTTP failures capture status without retaining provider bodies', async (t) => {
  const h = harness(t);
  const rejected = assert.rejects(h.session.start(), { code: 'handshake_http_error', status: 403 });
  h.socket.emit('unexpected-response', {}, { statusCode: 403, resume() {}, destroy() {} });
  await rejected;
  assert.equal(h.events.errors[0].status, 403);
  assert.equal(h.socket.terminated, true);
});

test('close terminates CONNECTING sockets exactly once', async (t) => {
  const h = harness(t);
  const rejected = assert.rejects(h.session.start(), { code: 'session_closed_before_ready' });
  const closed = await h.session.close();
  await rejected;
  assert.equal(h.socket.terminated, true);
  assert.equal(closed.expected, true);
  assert.equal(h.events.close.length, 1);
  assert.deepEqual(await h.session.close(), closed);
});

test('graceful close waits for final usage and reports incomplete finalization on timeout', async (t) => {
  const h = harness(t, { gracefulCloseTimeout: 50 });
  await ready(h);
  h.socket.receive({ type: 'session.usage.updated', usage: { seconds: 2 } });
  const closing = h.session.close();
  assert.equal(h.socket.sent.at(-1).type, 'session.close');
  assert.equal(h.events.close.length, 0);
  t.mock.timers.tick(50);
  assert.deepEqual(await closing, { code: 1006, reason: 'close_timeout', expected: false });
  assert.equal(h.socket.terminated, true);
  assert.deepEqual(h.events.usage, [{ seconds: 2 }]);
});

test('provider errors and bounded transport or malformed output failures stop audio immediately', async (t) => {
  const h = harness(t);
  await ready(h);
  h.socket.bufferedAmount = 300000;
  t.mock.timers.tick(20);
  assert.equal(h.events.errors[0].code, 'backpressure');
  assert.equal(h.socket.terminated, true);
});

test('provider startup errors reject start with sanitized provider code and message', async (t) => {
  const h = harness(t);
  const rejected = assert.rejects(h.session.start(), { code: 'invalid_model' });
  h.socket.open();
  h.socket.receive({ type: 'error', error: { code: 'invalid_model', message: `Rejected ${h.options.apiKey}` } });
  await rejected;
  assert.equal(h.events.errors[0].message.includes(h.options.apiKey), false);
  assert.equal(h.events.close.length, 1);
});

test('a delayed input tick emits one frame and schedules the next without catch-up', async (t) => {
  const h = harness(t);
  await ready(h);
  h.session.sendAudio(Buffer.alloc(960 * 20, 1));
  t.mock.timers.tick(200);
  assert.equal(h.socket.sent.filter((event) => event.type === 'session.input_audio.append').length, 1);
  t.mock.timers.tick(19);
  assert.equal(h.socket.sent.length, 2);
  t.mock.timers.tick(1);
  assert.equal(h.socket.sent.length, 3);
});

for (const profile of [
  { name: 'variable jitter and callback cost', oversleep: [0.5, 1, 1.5, 2], cost: [0.5, 1, 1.5, 2], inputCost: 0.5 },
  { name: 'constant 2ms oversleep and 2ms callback cost', oversleep: [2], cost: [2], inputCost: 0.5 },
  { name: 'fractional 0.5ms oversleep and callback cost', oversleep: [0.5], cost: [0.5], inputCost: 0 },
]) {
  test(`five minutes of ${profile.name} do not accumulate PCM backlog or drops`, async (t) => {
    const clock = new SimulatedInputClock(profile.oversleep);
    const h = harness(t, { inputClock: clock });
    await ready(h);
    const duration = 300000;
    let nextIncomingAt = 20;
    let produced = 0;
    let transmitted = 0;
    let maxBacklog = 0;
    let lastSentAt;
    let minSpacing = Infinity;
    const pcm = Buffer.alloc(960, 1);
    const produceUntil = (at) => {
      while (nextIncomingAt <= at) {
        assert.equal(h.session.sendAudio(pcm), true);
        produced += 1;
        nextIncomingAt += 20;
        maxBacklog = Math.max(maxBacklog, produced - transmitted);
        clock.time += profile.inputCost;
      }
    };
    const originalSend = h.socket.send.bind(h.socket);
    h.socket.send = (payload, callback) => {
      const event = JSON.parse(payload);
      if (event.type !== 'session.input_audio.append') return originalSend(payload, callback);
      assert.deepEqual(Buffer.from(event.audio, 'base64'), pcm);
      if (lastSentAt !== undefined) minSpacing = Math.min(minSpacing, clock.now() - lastSentAt);
      lastSentAt = clock.now();
      clock.time += profile.cost[transmitted % profile.cost.length];
      transmitted += 1;
      callback?.();
    };
    clock.runUntil(duration, produceUntil);
    produceUntil(duration);
    assert.equal(produced, 15000);
    assert.ok(transmitted >= produced - 1, `Only ${transmitted} of ${produced} frames transmitted`);
    assert.ok(transmitted <= produced);
    assert.ok(maxBacklog <= 2, `PCM backlog grew to ${maxBacklog} frames`);
    assert.ok(minSpacing >= 10, `Input frames burst ${minSpacing}ms apart`);
    assert.deepEqual(h.events.drop, []);
    assert.deepEqual(h.events.errors, []);
    t.diagnostic(`${transmitted}/${produced} frames; maximum backlog ${maxBacklog}; drops 0; minimum spacing ${minSpacing}ms`);
  });
}

test('early fractional callbacks preserve PCM and wait for the absolute deadline', async (t) => {
  const clock = new SimulatedInputClock();
  const h = harness(t, { inputClock: clock });
  await ready(h);
  const frame = Buffer.alloc(960, 3);
  h.session.sendAudio(frame);
  clock.fireAt(19.5);
  assert.equal(h.socket.sent.length, 1);
  assert.equal(clock.timers.size, 1);
  clock.fireAt(20.5);
  assert.equal(h.socket.sent.length, 2);
  assert.deepEqual(Buffer.from(h.socket.sent[1].audio, 'base64'), frame);
});

for (const lateness of [19, 20, 30, 40, 250]) {
  test(`a ${lateness}ms pacing stall reanchors without catch-up frames`, async (t) => {
    const clock = new SimulatedInputClock();
    const h = harness(t, { inputClock: clock });
    await ready(h);
    h.session.sendAudio(Buffer.alloc(960 * 20, 1));
    const resumedAt = 20 + lateness;
    clock.fireAt(resumedAt);
    assert.equal(h.socket.sent.length, 2);
    assert.equal(clock.timers.size, 1);
    assert.equal(clock.nextTimer()[1].at, resumedAt + 20);
    clock.runUntil(resumedAt + 19);
    assert.equal(h.socket.sent.length, 2);
    clock.runUntil(resumedAt + 20);
    assert.equal(h.socket.sent.length, 3);
  });
}

test('slow send callbacks reanchor from post-send time instead of replaying missed slots', async (t) => {
  const clock = new SimulatedInputClock();
  const h = harness(t, { inputClock: clock });
  await ready(h);
  const originalSend = h.socket.send.bind(h.socket);
  h.socket.send = (payload, callback) => {
    originalSend(payload, callback);
    if (JSON.parse(payload).type === 'session.input_audio.append') clock.time += 25;
  };
  clock.fireAt(20);
  assert.equal(clock.now(), 45);
  assert.equal(clock.nextTimer()[1].at, 65);
  assert.equal(h.socket.sent.length, 2);
});

for (const action of ['close', 'fail']) {
  test(`synchronous ${action} during an input send never schedules another pacing callback`, async (t) => {
    const clock = new SimulatedInputClock();
    const h = harness(t, { inputClock: clock });
    await ready(h);
    const originalSend = h.socket.send.bind(h.socket);
    h.socket.send = (payload, callback) => {
      if (JSON.parse(payload).type !== 'session.input_audio.append') return originalSend(payload, callback);
      if (action === 'fail') callback(new Error('Synthetic send failure'));
      else { originalSend(payload, callback); void h.session.close(); }
    };
    clock.fireAt(20);
    assert.equal(clock.timers.size, 0);
    assert.equal(h.session.sendAudio(Buffer.alloc(960)), false);
    if (action === 'fail') assert.equal(h.events.errors[0].code, 'send_failed');
    else assert.equal(h.socket.sent.at(-1).type, 'session.close');
  });
}

test('genuine input overrun stays bounded and its notification can close the session safely', async (t) => {
  const clock = new SimulatedInputClock();
  const h = harness(t, { inputClock: clock });
  await ready(h);
  let droppedMs = 0;
  let closing;
  h.options.onInputDrop = (event) => {
    h.events.drop.push(event);
    droppedMs += event.milliseconds;
    if (droppedMs >= 2000) closing = h.session.close();
  };
  assert.equal(h.session.sendAudio(Buffer.alloc(150 * 960, 1)), false);
  assert.equal(droppedMs, 2500);
  assert.equal(clock.timers.size, 0);
  assert.equal(h.socket.sent.at(-1).type, 'session.close');
  assert.equal(h.session.sendAudio(Buffer.alloc(960)), false);
  h.socket.receive({ type: 'session.closed', usage: { seconds: 1 }, reason: 'close_requested' });
  assert.equal((await closing).expected, true);
  assert.equal(h.events.close.length, 1);
});

test('closing drains final captions and usage but never audio or tools before session.closed', async (t) => {
  const order = [];
  const h = harness(t, {
    onTranscript: (event) => order.push(event.role + ':' + event.text),
    onClose: () => order.push('closed'),
    onToolCall: () => assert.fail('Closing must not execute a new tool'),
  });
  await ready(h);
  const closing = h.session.close();
  let finalized = false;
  void closing.then(() => { finalized = true; });
  h.socket.receive({ type: 'session.input_transcript.delta', delta: 'last user words', start_ms: 100, end_ms: 120 });
  h.socket.receive({ type: 'session.output_transcript.delta', delta: 'last assistant words', start_ms: 110, end_ms: 140 });
  h.socket.receive({ type: 'session.output_audio.delta', delta: Buffer.alloc(960).toString('base64') });
  backend(h, functionCall());
  backend(h, { type: 'response.completed', response: { id: 'resp_1' } });
  h.socket.receive({ type: 'session.usage.updated', usage: { seconds: 5 } });
  assert.equal(finalized, false);
  assert.deepEqual(order, ['user:last user words', 'assistant:last assistant words']);
  assert.deepEqual(h.events.audio, []);
  assert.equal(h.socket.sent.some((event) => event.type === 'response.item.create'), false);
  h.socket.receive({ type: 'session.closed', usage: { seconds: 6 }, reason: 'close_requested' });
  await closing;
  assert.equal(finalized, true);
  assert.deepEqual(order, ['user:last user words', 'assistant:last assistant words', 'closed']);
  assert.deepEqual(h.events.usage, [{ seconds: 5 }, { seconds: 6 }]);
  h.socket.receive({ type: 'session.input_transcript.delta', delta: 'too late', start_ms: 140, end_ms: 160 });
  assert.equal(order.length, 3);
});

test('caption drain stops after the graceful close timeout', async (t) => {
  const h = harness(t, { gracefulCloseTimeout: 50 });
  await ready(h);
  const closing = h.session.close();
  h.socket.receive({ type: 'session.input_transcript.delta', delta: 'before timeout', start_ms: 0, end_ms: 20 });
  t.mock.timers.tick(50);
  assert.equal((await closing).expected, false);
  h.socket.receive({ type: 'session.input_transcript.delta', delta: 'after timeout', start_ms: 20, end_ms: 40 });
  assert.deepEqual(h.events.transcripts.map((event) => event.text), ['before timeout']);
});

test('rejecting readiness fails closed without leaking a ready timer or socket', async (t) => {
  const h = harness(t, { onReady: () => false });
  const rejected = assert.rejects(ready(h), { code: 'callback_failed' });
  await rejected;
  assert.equal(h.socket.terminated, true);
  const count = h.socket.sent.length;
  t.mock.timers.tick(1000);
  assert.equal(h.socket.sent.length, count);
});

test('asynchronous callback failures are observed and close only the affected session', async (t) => {
  const h = harness(t, { onTranscript: async () => { throw new Error('Async callback failed'); } });
  await ready(h);
  h.socket.receive({ type: 'session.input_transcript.delta', delta: 'test', start_ms: 0, end_ms: 20 });
  await new Promise(setImmediate);
  assert.equal(h.events.errors[0].code, 'callback_failed');
  assert.equal(h.socket.terminated, true);
});

test('backend failure never executes functions accumulated in an incomplete response', async (t) => {
  const h = harness(t, { onToolCall: () => assert.fail('Failed response must not execute tools') });
  await ready(h);
  backend(h, functionCall());
  backend(h, { type: 'response.failed', response: { error: { code: 'backend_failed', message: 'Backend failed' } } });
  assert.equal(h.events.errors[0].code, 'backend_failed');
  assert.equal(h.socket.terminated, true);
});

test('malformed output PCM fails closed', async (t) => {
  const h = harness(t);
  await ready(h);
  h.socket.receive({ type: 'session.output_audio.delta', delta: Buffer.from([1]).toString('base64') });
  assert.equal(h.events.errors[0].code, 'invalid_audio');
  assert.equal(h.events.audio.length, 0);
});

test('backendPending includes delegation startup, running tools and queued response continuations', async (t) => {
  let release;
  const h = harness(t, { onToolCall: () => new Promise((resolve) => { release = resolve; }) });
  await ready(h);
  assert.equal(h.session.backendPending, false);
  h.socket.receive({ type: 'session.delegation.created', delegation: { id: 'del_1', target: 'responses', response_id: 'resp_1' } });
  assert.equal(h.session.backendPending, true);
  backend(h, { type: 'response.created', response: { id: 'resp_1' } });
  backend(h, functionCall());
  backend(h, { type: 'response.completed', response: { id: 'resp_1' } });
  assert.equal(h.session.backendPending, true);
  release({ ok: true });
  await new Promise(setImmediate);
  assert.equal(h.socket.sent.at(-1).type, 'response.create');
  assert.equal(h.session.backendPending, true);
  backend(h, { type: 'response.created', response: { id: 'resp_2' } });
  backend(h, { type: 'response.completed', response: { id: 'resp_2' } });
  await new Promise(setImmediate);
  assert.equal(h.session.backendPending, false);
  assert.throws(() => { h.session.backendPending = true; }, TypeError);
});

test('malformed transcript intervals never reach transcript consumers', async (t) => {
  const h = harness(t);
  await ready(h);
  h.socket.receive({ type: 'session.input_transcript.delta', delta: 'test', start_ms: 20, end_ms: 10 });
  assert.equal(h.events.errors[0].code, 'invalid_transcript');
  assert.equal(h.events.transcripts.length, 0);
});

test('normal session.closed reports final usage once before expected transport cleanup', async (t) => {
  const h = harness(t);
  await ready(h);
  const closed = h.session.close();
  h.socket.receive({ type: 'session.closed', usage: { seconds: 15 }, reason: 'close_requested' });
  assert.deepEqual(await closed, { code: 1000, reason: 'close_requested', expected: true });
  assert.deepEqual(h.events.usage, [{ seconds: 15 }]);
  assert.equal(h.events.close.length, 1);
  h.socket.receive({ type: 'session.output_audio.delta', delta: Buffer.alloc(960).toString('base64') });
  assert.equal(h.events.audio.length, 0);
});

test('transport close without final session event stays unexpected even after a close request', async (t) => {
  const h = harness(t);
  await ready(h);
  const closed = h.session.close();
  h.socket.close(1000);
  assert.equal((await closed).expected, false);
  assert.equal(h.events.errors[0].code, 'incomplete_finalization');
});
