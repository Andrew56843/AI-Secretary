'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createLiveCallState } = require('../live-call-state');
const { createDownsampler24kTo8k } = require('../audio-resampling');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').replace(/\r\n/g, '\n');

function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing voice integration section: ${start}`);
  return source.slice(from, to);
}

const isLiveCode = section('  function isLiveCall() {', '\n  const summary =');
const inputCode = section('        const inputPcm8 = applyPcm16Gain(', '\n        continue;');
const queueCode = section('  function queuePcm8ToAsterisk(', '\n  function flushOutboundTail(');
const pumpCode = section('  function pumpOutbound() {', '\n  function safeWsSend(');
const openLiveCode = section('  function openLive() {', '\n  function openRealtime()');
const cleanupCode = section('  function cleanup(', '\n  function openLive()');
const meanAbsCode = section('function meanAbsPcm16(', '\nfunction clampPcm16(');
const upsampleCode = section('function upsample8kTo24k(', '// ---------- Voice profile config ----------');

function liveFixture({ userId = 'owner', profileId = 'profile', forwarding = false, redirectAllowed = false } = {}) {
  let time = 1_000;
  let callbacks;
  const calls = { hangups: [], redirects: [], transcripts: [], audio: [], errors: [], closes: 0, starts: 0, cleared: 0 };
  const timers = [];
  const context = {
    Buffer,
    CONFIG: { openAiApiKey: 'local-test', liveBackendModel: 'test-backend', wsCloseAfterNoSessionMs: 1000 },
    clientCfg: { realtimeModel: 'gpt-live-1.1', userId, assistantProfileId: profileId, voice: 'marin', autoGreeting: true, greetingText: 'Hello.', forwardingEnabled: forwarding },
    meta: { platformProfile: { forwardingEnabled: forwarding } },
    closed: false, redirectRequested: false, sessionReady: false,
    liveSession: null, liveCallState: null, liveStateTimer: null, livePendingActions: 0,
    liveAudiblePlaybackUntil: 0, liveFailureHandled: false, assistantPlaybackUntil: 0,
    responseAudioDone: false, outboundQueue: [], proxyAgent: {},
    summary: { turns: { user: 0 }, pcm24BytesFromOpenAI: 0, openaiUsage: [] },
    totalTextSpeech: '',
    buildSessionUpdate: () => ({ session: { instructions: 'Account rules.' } }),
    isCalendarToolEnabled: () => false,
    isAssistantFinalText: (text) => /goodbye\./i.test(text),
    createLiveCallState: (options) => createLiveCallState({ ...options, now: () => time }),
    commitAssistantTranscript: (text) => calls.transcripts.push(['assistant', text]),
    pushTranscript: (role, text) => calls.transcripts.push([role, text]),
    requestCallHangup: (reason, options) => calls.hangups.push({ reason, skipFinalLog: options.skipFinalLog }),
    redirectCallToMobile: (reason) => { calls.redirects.push(reason); context.redirectRequested = redirectAllowed; },
    clearOutboundAudio: () => {},
    persistMeta: () => {}, nowIso: () => '2026-01-01T00:00:00.000Z',
    log: () => {}, logErr: (...args) => calls.errors.push(args),
    downsample24to8: createDownsampler24kTo8k(),
    queuePcm8ToAsterisk: (audio) => {
      calls.audio.push(audio);
      context.assistantPlaybackUntil = Math.max(context.assistantPlaybackUntil, time) + audio.length / 16;
    },
    createLiveVoiceSession: (options) => {
      callbacks = options;
      return {
        start: async () => { calls.starts += 1; },
        close: async () => { calls.closes += 1; },
        sendAudio: () => true,
      };
    },
    setInterval: (callback) => { timers.push(callback); return { unref() {} }; },
    clearInterval: () => { calls.cleared += 1; },
    forwardTimer: null, handshakeTimer: null, ws: null,
    callTiming: { finish: () => {} }, ts: () => time,
    flushTalkAssistantTail: () => {}, closeWav: () => {},
    callerWav: null, assistantWav: null, talkWav: null,
    sessionDir: null, uuidHex: null, normalizeUuid: (value) => value,
    skipFinalCallLog: true,
  };
  const api = vm.runInNewContext(`${openLiveCode}\n${cleanupCode}\n({ openLive, cleanup })`, context);
  api.openLive();
  return { ...api, context, calls, at: (value) => { time = value; }, options: () => callbacks, tick: () => timers[0]?.() };
}

test('only the exact Live model selects Live; existing model defaults keep their transport and greeting', () => {
  const dispatch = section('        if (isLiveCall()) {\n          openLive();', '\n        continue;');
  for (const model of [undefined, 'gpt-realtime-2', 'gpt-realtime-mini', 'gpt-live-1.1', 'gpt-live-1.1-extra']) {
    const calls = [];
    vm.runInNewContext(`${isLiveCode}\n${dispatch}`, {
      clientCfg: { realtimeModel: model },
      openLive: () => calls.push('live'), playCachedGreeting: () => calls.push('cache'), openRealtime: () => calls.push('realtime'),
    });
    assert.deepEqual(calls, model === 'gpt-live-1.1' ? ['live'] : ['cache', 'realtime']);
  }
});

test('default voice model follows primary configuration without remapping a frozen model', () => {
  const configCode = section('function baseVoiceConfig()', '// ---------- Metadata registry ----------');
  for (const primary of ['gpt-live-1.1', 'gpt-realtime-2']) {
    const resolve = vm.runInNewContext(`${configCode}\nresolveClientConfig`, { CONFIG: { realtimeModel: primary } });
    assert.equal(resolve({ startAuthorized: true, platformProfile: { userId: 'owner' } }).realtimeModel, primary);
    assert.equal(resolve({ startAuthorized: true, platformProfile: { realtimeModel: 'gpt-realtime-2' } }).realtimeModel, 'gpt-realtime-2');
    assert.equal(resolve({ startAuthorized: true, platformProfile: { realtimeModel: 'gpt-live-1.1' } }).realtimeModel, 'gpt-live-1.1');
  }
});

test('Live requires an authorized identity and is available to every account', () => {
  for (const options of [{ userId: null }, { userId: '' }, { profileId: null }, { profileId: '' }]) {
    const f = liveFixture(options);
    assert.equal(f.calls.starts, 0);
    assert.equal(f.options(), undefined);
    assert.deepEqual(f.calls.hangups, [{ reason: 'live_not_authorized', skipFinalLog: false }]);
  }
  assert.equal(liveFixture({ userId: 'another-account' }).calls.starts, 1);
  const f = liveFixture();
  assert.equal(f.calls.starts, 1);
  assert.equal(f.context.sessionReady, false);
  f.options().onReady({ audio: { output: { voice: 'marin' } } });
  assert.equal(f.context.sessionReady, true);
  assert.equal(f.options().greetingPlayed, false);
  assert.equal(f.context.summary.confirmedVoice, 'marin');
});

test('Live forwards zero PCM continuously without Realtime append events or a pre-session burst', () => {
  const sent = [], realtime = [], buffered = [];
  const context = {
    Buffer, CONFIG: { inputPcmGain: 1, forceBargeInPcmThreshold: 300 }, clientCfg: { realtimeModel: 'gpt-live-1.1' },
    sessionReady: false, closed: false, redirectRequested: false, liveCallState: { noteInputSpeech() {} },
    liveSession: { sendAudio: (pcm) => { sent.push(pcm); return true; } },
    ws: { readyState: 1 }, WebSocket: { OPEN: 1 },
    summary: { pcm24BytesToOpenAI: 0 }, applyPcm16Gain: (pcm) => pcm,
    clampPcm16: (value) => Math.max(-32768, Math.min(32767, value)),
    safeWsSend: (event) => realtime.push(event), bufferInputUntilSessionReady: (pcm) => buffered.push(pcm),
  };
  const input = vm.runInNewContext(`${isLiveCode}\n${meanAbsCode}\n${upsampleCode}\n(payload) => { const level = meanAbsPcm16(payload); ${inputCode} }`, context);
  for (let frame = 0; frame < 5; frame += 1) input(Buffer.alloc(320));
  assert.equal(sent.length, 0);
  assert.equal(buffered.length, 0);
  context.sessionReady = true;
  input(Buffer.alloc(320));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 960);
  assert.equal(sent[0].some((byte) => byte !== 0), false);
  assert.equal(context.summary.pcm24BytesToOpenAI, 960);
  assert.equal(realtime.length, 0);
  context.clientCfg.realtimeModel = 'gpt-realtime-2';
  input(Buffer.alloc(320));
  assert.equal(sent.length, 1);
  assert.equal(realtime[0].type, 'input_audio_buffer.append');
});

test('continuous Live output starts at one frame without changing Realtime buffering', () => {
  for (const model of ['gpt-live-1.1', 'gpt-realtime-2']) {
    let pumped = 0;
    const context = {
      Buffer, Date, clientCfg: { realtimeModel: model }, closed: false,
      CONFIG: { asteriskFrameBytes: 320, asteriskFrameMs: 20 }, START_BUFFER_FRAMES: 40, RESUME_BUFFER_FRAMES: 30,
      outboundAssemble: Buffer.alloc(0), outboundQueue: [], assistantPlaybackUntil: 0,
      outboundHasStarted: false, outboundPumping: false, outboundUnderflowStartedAtMs: 0,
      pumpOutbound: () => { pumped += 1; },
    };
    const queue = vm.runInNewContext(`${isLiveCode}\n${queueCode}\nqueuePcm8ToAsterisk`, context);
    queue(Buffer.alloc(320));
    assert.equal(context.outboundQueue.length, 1);
    assert.equal(pumped, model === 'gpt-live-1.1' ? 1 : 0);
  }
});

test('shared playout records the actual frame sent to Asterisk, not generated audio ahead of playback', () => {
  const frame = Buffer.alloc(320, 3), sent = [], assistant = [], stereo = [];
  const context = {
    Buffer, closed: false, outboundQueue: [frame], outboundPumping: false, outboundHasStarted: false,
    outboundNextFrameAtMs: 0, outboundGeneration: 0, outboundTimers: new Set(), responseAudioDone: true,
    performance: { now: () => 1_000 }, CONFIG: { asteriskFrameMs: 20 }, SEND_FRAMES_PER_TICK: 3,
    getNextTickDelayMs: () => 20, getDueFrameCount: () => 1,
    TYPE_PCM_8K: 0x10, makeFrame: (_type, pcm) => pcm,
    socket: { write: (pcm) => sent.push(pcm) },
    summary: { bytesToAsterisk: 0, assistantFrames: 0 },
    rememberAssistantTalkFrame: (pcm) => stereo.push(pcm), assistantWav: {}, appendWav: (_wav, pcm) => assistant.push(pcm),
    logErr: () => {},
  };
  const pump = vm.runInNewContext(`${pumpCode}\npumpOutbound`, context);
  assert.equal(assistant.length, 0);
  pump();
  assert.deepEqual(sent, [frame]);
  assert.deepEqual(assistant, [frame]);
  assert.deepEqual(stereo, [frame]);
  assert.equal(context.summary.assistantFrames, 1);
  assert.equal(context.summary.bytesToAsterisk, 320);
});

test('Live transcript-only goodbye never hangs up and quiet caller correction revokes explicit completion', async () => {
  const f = liveFixture();
  f.options().onTranscript({ role: 'assistant', text: 'Goodbye.' });
  f.tick();
  f.at(10_000);
  f.tick();
  assert.equal(f.calls.hangups.length, 0);
  await f.options().onToolCall({ name: 'callsec_end_call' });
  f.options().onTranscript({ role: 'assistant', text: 'Goodbye.' });
  f.tick();
  f.at(10_900);
  f.options().onTranscript({ role: 'user', text: 'Wait, that time is wrong.' });
  f.tick();
  assert.equal(f.calls.hangups.length, 0);
  assert.equal(f.context.summary.turns.user, 1);
});

test('Live completion waits for sparse audible output playback, not its average volume', async () => {
  const f = liveFixture();
  await f.options().onToolCall({ name: 'callsec_end_call' });
  f.options().onTranscript({ role: 'assistant', text: 'Goodbye.' });
  const pcm = Buffer.alloc(48_000);
  pcm.writeInt16LE(1_000, 0);
  f.options().onAudio(pcm);
  f.tick();
  assert.ok(f.context.liveAudiblePlaybackUntil >= 1_999);
  f.at(1_900);
  f.tick();
  assert.equal(f.calls.hangups.length, 0);
  f.at(2_100);
  f.tick();
  assert.equal(f.calls.hangups.length, 1);
});

test('Live provider failure hangs up when an authorized transfer route is unavailable', () => {
  const f = liveFixture({ forwarding: true, redirectAllowed: false });
  f.options().onError({ code: 'local_test', message: 'Simulated failure' });
  assert.equal(f.calls.redirects.length, 1);
  assert.equal(f.calls.hangups.length, 1);
  assert.equal(f.calls.hangups[0].skipFinalLog, false);
  assert.equal(f.calls.closes, 1);
  f.options().onClose({ expected: false, code: 1006 });
  assert.equal(f.calls.hangups.length, 1);
});

test('one-second inbound forwarding clears queued Live audio and blocks late output during startup or after ready', () => {
  const timerCode = section('        const configuredForwardAfterMs = ', '\n        log(\'[UUID]\'');
  const clearCode = section('  function clearOutboundAudio(', '\n  function queuePcm8ToAsterisk(');
  for (const ready of [false, true]) {
    const f = liveFixture({ forwarding: true, redirectAllowed: true });
    const scheduled = [], canceled = [], ordering = [];
    Object.assign(f.context, {
      pendingFinalHangupReason: null, finalHangupTimer: null,
      outboundAssemble: Buffer.alloc(100), outboundNextFrameAtMs: 0,
      outboundUnderflowStartedAtMs: 0, outboundHasStarted: true,
      outboundTimers: new Set(['queued-output-timer']), outboundGeneration: 3, outboundPumping: true,
      clearTimeout: (timer) => canceled.push(timer),
      setTimeout: (callback, delay) => { scheduled.push({ callback, delay }); return {}; },
    });
    Object.assign(f.context.clientCfg, { direction: 'INBOUND', maxDialogSeconds: 1, forwardAfterMs: 1000 });
    const clear = vm.runInNewContext(`${clearCode}\nclearOutboundAudio`, f.context);
    const redirect = f.context.redirectCallToMobile;
    f.context.clearOutboundAudio = (reason) => { ordering.push('clear'); clear(reason); };
    f.context.redirectCallToMobile = (reason) => { ordering.push('redirect'); redirect(reason); };
    vm.runInNewContext(`${isLiveCode}\n${timerCode}`, f.context);
    assert.equal(scheduled.length, 1);
    assert.equal(scheduled[0].delay, 1000);
    if (ready) {
      f.options().onReady({ audio: { output: { voice: 'marin' } } });
      f.options().onAudio(Buffer.alloc(960));
    }
    assert.equal(f.calls.audio.length, ready ? 1 : 0);
    f.context.outboundQueue.push(Buffer.alloc(320));
    const beforeForward = f.calls.audio.length;
    f.at(2_000);
    scheduled[0].callback();
    assert.deepEqual(ordering, ['clear', 'redirect']);
    assert.deepEqual(canceled, ['queued-output-timer']);
    assert.equal(f.context.outboundQueue.length, 0);
    assert.equal(f.context.outboundGeneration, 4);
    assert.equal(f.context.redirectRequested, true);
    assert.deepEqual(f.calls.redirects, ['time_limit']);
    f.options().onReady({ audio: { output: { voice: 'marin' } } });
    f.options().onAudio(Buffer.alloc(960));
    f.options().onTranscript({ role: 'assistant', text: 'Late greeting.' });
    f.options().onTranscript({ role: 'user', text: 'Late caller caption.' });
    f.at(4_000);
    f.tick();
    assert.equal(f.calls.audio.length, beforeForward);
    assert.equal(f.calls.transcripts.length, 0);
    assert.equal(f.calls.hangups.length, 0);
  }
});

test('AudioSocket cleanup stops Live state and closes its adapter even before session ready', () => {
  const f = liveFixture();
  f.options().onTranscript({ role: 'assistant', text: 'Pending words.' });
  f.cleanup('socket_close');
  f.cleanup('socket_close');
  assert.equal(f.calls.closes, 1);
  assert.equal(f.calls.cleared, 1);
  assert.equal(f.context.closed, true);
  assert.deepEqual(f.calls.transcripts, [['assistant', 'Pending words.']]);
  f.options().onAudio(Buffer.alloc(960));
  f.options().onTranscript({ role: 'user', text: 'Late event.' });
  f.at(10_000);
  f.tick();
  assert.equal(f.calls.audio.length, 0);
  assert.equal(f.calls.transcripts.length, 1);
  assert.equal(f.calls.hangups.length, 0);
});

test('Realtime calendar wrapper retains one deduplicated tool output and response continuation', async () => {
  const events = [];
  let executions = 0;
  const wrapper = section('  async function handleCalendarToolCall(', '\n  async function executeCalendarToolCall(');
  const handle = vm.runInNewContext(`${wrapper}\nhandleCalendarToolCall`, {
    extractFunctionCall: (call) => call, handledToolCallIds: new Set(), closed: false,
    executeCalendarToolCall: async () => { executions += 1; return { assistantInstruction: 'Verified result.' }; },
    safeWsSend: (event) => events.push(event), clientCfg: { maxResponseOutputTokens: 800 },
  });
  const call = { callId: 'calendar-1', rawArguments: '{}' };
  await handle(call);
  await handle(call);
  assert.equal(executions, 1);
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'conversation.item.create');
  assert.equal(events[0].item.type, 'function_call_output');
  assert.equal(events[0].item.call_id, 'calendar-1');
  assert.equal(events[1].type, 'response.create');
  assert.equal(events[1].response.instructions, 'Verified result.');
  assert.equal(events[1].response.max_output_tokens, 800);
});
