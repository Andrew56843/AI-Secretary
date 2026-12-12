'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createLiveCallState } = require('../live-call-state');
const { createLiveTranscript } = require('../live-transcript');
const { createLiveNameCheck } = require('../live-caller-name');
const { canForwardCall } = require('../voice-forwarding');
const { createVoiceLeveler } = require('../voice-level');
const { createDownsampler24kTo8k } = require('../audio-resampling');
const { stripSpeechMarkup } = require('../voice-transcript');
const { anchorTranscript, completeTranscript } = require('../voice-timeline');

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
const matchFinal = vm.runInNewContext(section('function normalizeAssistantText(', '\nfunction meanAbsPcm16(') + '\nisAssistantFinalText');

function liveFixture({ userId = 'owner', profileId = 'profile', forwarding = false, forwardingOnComplete = forwarding, forwardingOnStalemate = forwarding, redirectAllowed = false, deferClose = false, voice = 'marin', livePhoneGains = {} } = {}) {
  let time = 1_000;
  let callbacks;
  let releaseClose;
  const closePromise = deferClose ? new Promise((resolve) => { releaseClose = resolve; }) : Promise.resolve({ expected: true });
  const calls = { hangups: [], redirects: [], transcripts: [], rawDeltas: [], audio: [], errors: [], closes: 0, starts: 0, cleared: 0 };
  const timers = [];
  const context = {
    Buffer, Date: { now: () => time },
    CONFIG: { openAiApiKey: 'local-test', liveBackendModel: 'test-backend', wsCloseAfterNoSessionMs: 1000, asteriskFrameMs: 20 },
    clientCfg: { realtimeModel: 'gpt-live-1.1', userId, assistantProfileId: profileId, voice, autoGreeting: true, greetingText: 'Hello.', forwardingEnabled: forwarding, forwardingOnComplete, forwardingOnStalemate },
    meta: { platformProfile: { forwardingEnabled: forwarding } },
    closed: false, redirectRequested: false, sessionReady: false,
    liveSession: null, liveCallState: null, liveStateTimer: null, livePendingActions: 0,
    liveTranscript: null, liveTranscriptPending: [], liveTranscriptFinalized: false,
    liveInputDroppedMs: 0, liveRecentInputLoss: [],
    liveAudiblePlaybackUntil: 0, liveFailureHandled: false, assistantPlaybackUntil: 0,
    responseAudioDone: false, outboundQueue: [], proxyAgent: {},
    summary: { turns: { user: 0, assistant: 0 }, logs: {}, recordings: {}, callerFrames: 0, pcm24BytesFromOpenAI: 0, openaiUsage: [] },
    totalTextSpeech: '', transcriptPath: 'live-transcript.jsonl',
    fs: { appendFileSync: (_file, data) => calls.rawDeltas.push(...data.trim().split('\n').map((line) => JSON.parse(line))) },
    buildSessionUpdate: () => ({ session: { instructions: 'Account rules.' } }),
    isCalendarToolEnabled: () => false,
    isAssistantFinalText: (text) => /goodbye\./i.test(text) || matchFinal(text),
    createLiveNameCheck, stripSpeechMarkup,
    canForwardCall, createLiveTranscript, createVoiceLeveler, livePhoneGains,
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
        close: () => { calls.closes += 1; return closePromise; },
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
  const api = vm.runInNewContext(`${isLiveCode}\n${openLiveCode}\n${cleanupCode}\n({ openLive, cleanup, finishLiveTranscript })`, context);
  api.openLive();
  return {
    ...api, context, calls, at: (value) => { time = value; }, options: () => callbacks, tick: () => timers[0]?.(),
    drain: async () => { releaseClose?.({ expected: true }); await new Promise(setImmediate); },
  };
}

test('Live applies the selected voice gain to telephone output without changing PCM timing', () => {
  const pcm24 = Buffer.alloc(4800);
  for (let i = 0; i < pcm24.length; i += 2) pcm24.writeInt16LE(Math.round(800 * Math.sin(i / 17)), i);
  const quiet = liveFixture({ voice: 'quartz', livePhoneGains: { quartz: 6, shimmer: -2 } });
  const normal = liveFixture({ voice: 'quartz' });
  quiet.options().onAudio(pcm24);
  normal.options().onAudio(pcm24);
  assert.equal(quiet.options().voice, 'quartz');
  assert.equal(quiet.context.summary.livePhoneGainDb, 6);
  assert.equal(quiet.calls.audio[0].length, normal.calls.audio[0].length);
  assert.deepEqual(quiet.calls.audio[0], createVoiceLeveler(6)(normal.calls.audio[0]));
});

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
  f.options().onTranscript({ role: 'assistant', text: 'Goodbye.', startMs: 0, endMs: 500 });
  f.tick();
  f.at(10_000);
  f.tick();
  assert.equal(f.calls.hangups.length, 0);
  await f.options().onToolCall({ name: 'callsec_end_call' });
  f.options().onTranscript({ role: 'assistant', text: 'Goodbye.', startMs: 9000, endMs: 9500 });
  f.tick();
  f.at(10_900);
  f.options().onTranscript({ role: 'user', text: 'Wait, that time is wrong.', startMs: 9800, endMs: 10_000 });
  f.tick();
  assert.equal(f.calls.hangups.length, 0);
  assert.equal(f.context.liveTranscript.getTurns().filter((turn) => turn.role === 'user').length, 1);
});

test('Live completion waits for sparse audible output playback, not its average volume', async () => {
  const f = liveFixture();
  await f.options().onToolCall({ name: 'callsec_end_call' });
  f.options().onTranscript({ role: 'assistant', text: 'Goodbye.', startMs: 0, endMs: 500 });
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

test('Live completes a confirmed Russian farewell without a tool, unless interrupted', () => {
  for (const mode of ['hangup', 'interrupted', 'transfer']) {
    const f = liveFixture({ forwarding: true, forwardingOnComplete: mode === 'transfer', redirectAllowed: true });
    const { onTranscript, onAudio } = f.options();
    onTranscript({ role: 'assistant', text: 'Готово, запись перенесена. Всё верно?', startMs: 28600, endMs: 33800 });
    f.tick();
    f.at(37000);
    onTranscript({ role: 'assistant', text: ' Тогда', startMs: 36800, endMs: 37000 });
    onTranscript({ role: 'user', text: ' Да', startMs: 37000, endMs: 37200 });
    onTranscript({ role: 'assistant', text: ' спасибо, хорошего дня, до свидания.', startMs: 37000, endMs: 39400 });
    onAudio(Buffer.alloc(960, 8));
    f.at(39500);
    f.tick();
    assert.equal(f.calls.hangups.length, 0);
    if (mode === 'interrupted') {
      onTranscript({ role: 'user', text: ' А можно ещё вопрос?', startMs: 39600, endMs: 40500 });
    }
    f.at(41000);
    f.tick();
    f.tick();
    assert.equal(f.calls.redirects.length, mode === 'transfer' ? 1 : 0);
    assert.equal(f.calls.hangups.length, mode === 'hangup' ? 1 : 0);
    if (mode === 'hangup') assert.equal(f.calls.hangups[0].reason, 'live_confirmed_farewell');
  }
});

test('Live rechecks a disputed introduction on caller-only audio, never writes the wrong calendar name', async () => {
  const f = liveFixture();
  const actions = [], clips = [];
  const calendarCode = section('  function parseToolArguments(', '\n  function cancelActiveResponse(');
  const wavCode = section('function makeWavHeader(', '\nfunction patchWavHeader(');
  Object.assign(f.context, {
    callerWav: { fd: 13, bytes: 48000, sampleRate: 8000 },
    sendPlatformCalendarAction: async ({ action }) => {
      actions.push(action.action);
      return { result: { status: 'availability' }, assistantInstruction: 'Свободно.' };
    },
    openAiTranscribeWav: async (bytes) => {
      clips.push(bytes);
      return clips.length === 1 ? 'Меня зовут Андрей. Завтра на двенадцать.' : 'Имя Андрей.';
    },
  });
  f.context.fs.readSync = (fd, out, offset, size, pos) => {
    assert.equal(fd, 13);
    assert.ok(pos >= 44 && pos + size <= f.context.callerWav.bytes + 44);
    out.fill(42, offset, offset + size);
    return size;
  };
  Object.assign(f.context.CONFIG, { postCallLogEnabled: true, postCallAudioTranscriptionEnabled: true });
  vm.runInNewContext(wavCode + '\n' + calendarCode, f.context);
  const { onReady, onToolCall, onTranscript } = f.options();
  onReady({});
  const calendar = (action, customerName) => onToolCall({
    name: 'callsec_calendar_action', callId: 'calendar', arguments: JSON.stringify({ action, customerName }),
  });
  f.context.callerWav.bytes = 36 * 16000;
  onTranscript({ role: 'user', text: 'Меня зовут Андрей Чина, завтра на 12:00', startMs: 22400, endMs: 25600 });
  onTranscript({ role: 'assistant', text: 'Подтверждаете номер?', startMs: 25800, endMs: 30200 });
  onTranscript({ role: 'user', text: 'Да', startMs: 32400, endMs: 32600 });
  const slots = await calendar('FIND_SLOTS');
  assert.match(slots.assistantInstruction, /Свободно.*Андрей/);
  assert.doesNotMatch(slots.assistantInstruction, /Чина/);
  assert.equal(clips[0].toString('ascii', 0, 4), 'RIFF');
  assert.equal(clips[0].readUInt32LE(40), clips[0].length - 44);
  assert.ok(clips[0].length <= 12 * 16000 + 44);
  assert.equal((await calendar('CREATE', 'Андрей Чина')).ok, false);
  assert.equal(clips.length, 1);
  f.context.callerWav.bytes = 85 * 16000;
  onTranscript({ role: 'user', text: ' Имя', startMs: 69200, endMs: 69400 });
  onTranscript({ role: 'user', text: ' Андрич', startMs: 70200, endMs: 70400 });
  const check = await onToolCall({ name: 'callsec_check_caller_name', arguments: '{}' });
  assert.match(check.assistantInstruction, /по буквам/);
  assert.equal((await calendar('CREATE', 'Андрич')).ok, false);
  assert.deepEqual(actions, ['FIND_SLOTS']);
  assert.equal(clips.length, 2);
  onTranscript({ role: 'assistant', text: ' Уточните по буквам?', startMs: 75000, endMs: 76000 });
  onTranscript({ role: 'user', text: ' А-н-д-р-е-й.', startMs: 78000, endMs: 79000 });
  await calendar('CREATE', 'Андрей');
  assert.deepEqual(actions, ['FIND_SLOTS', 'CREATE']);
  assert.equal(clips.length, 2);
});

test('name checks respect caller spelling, other attendees, a disabled recognizer and per-call request bounds', async () => {
  const user = (text, startMs = 0) => ({ role: 'user', text, startMs, endMs: startMs + 1000 });
  let requests = 0;
  const checker = createLiveNameCheck(async () => { requests++; throw new Error('timeout'); });
  assert.equal(await checker.check([user('Меня зовут Вера. Записываю дочку.')]), null);
  assert.equal(await checker.check([user('Сколько стоит стрижка?')]), null);
  assert.equal(requests, 0);
  const turns = [user('Меня зовут Сергей.')];
  const original = await checker.check(turns);
  assert.equal(original.candidate, 'Сергей');
  assert.equal(checker.blocksBooking(original, { action: 'CREATE', customerName: 'Сергей' }), false);
  for (let i = 1; i < 6; i++) {
    turns.push(user('Имя Сергеич.', i * 2000));
    const disputed = await checker.check(turns);
    assert.equal(checker.blocksBooking(disputed, { action: 'CREATE', customerName: 'Сергеич' }), true);
    assert.equal(checker.blocksBooking(disputed, { action: 'CANCEL', customerName: 'Сергей' }), false);
  }
  assert.equal(requests, 3);
  const second = createLiveNameCheck(async () => 'Меня зовут Анна-Мария.');
  assert.equal((await second.check([user('Меня зовут Анна-Мария.')])).candidate, 'Анна-Мария');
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
    f.options().onTranscript({ role: 'assistant', text: 'Late greeting.', startMs: 1000, endMs: 1200 });
    f.options().onTranscript({ role: 'user', text: 'Late caller caption.', startMs: 1300, endMs: 1500 });
    f.at(4_000);
    f.tick();
    assert.equal(f.calls.audio.length, beforeForward);
    assert.equal(f.calls.transcripts.length, 0);
    assert.equal(f.calls.rawDeltas.length, 2);
    assert.equal(f.calls.hangups.length, 0);
  }
});

test('AudioSocket cleanup waits for Live drain, preserves late captions and stops state exactly once', async () => {
  const f = liveFixture({ deferClose: true });
  f.options().onTranscript({ role: 'assistant', text: 'Pending ', startMs: 0, endMs: 100 });
  f.cleanup('socket_close');
  f.cleanup('socket_close');
  assert.equal(f.calls.closes, 1);
  assert.equal(f.calls.cleared, 1);
  assert.equal(f.context.closed, true);
  assert.equal(f.context.liveTranscriptFinalized, false);
  assert.equal(f.calls.transcripts.length, 0);
  f.options().onAudio(Buffer.alloc(960));
  f.options().onTranscript({ role: 'assistant', text: 'words.', startMs: 100, endMs: 200 });
  f.options().onTranscript({ role: 'user', text: 'Late event.', startMs: 200, endMs: 300 });
  await f.drain();
  assert.equal(f.context.liveTranscriptFinalized, true);
  assert.equal(f.context.totalTextSpeech, 'Assi: Pending words.\nUser: Late event.');
  assert.equal(f.context.summary.turns.assistant, 1);
  assert.equal(f.context.summary.turns.user, 1);
  assert.equal(f.calls.rawDeltas.length, 3);
  assert.equal(f.context.liveCallState.requestFinish(), false);
  f.options().onTranscript({ role: 'user', text: 'Too late.', startMs: 300, endMs: 400 });
  f.at(10_000);
  f.tick();
  assert.equal(f.calls.audio.length, 0);
  assert.equal(f.context.liveTranscript.stats().eventCount, 3);
  assert.equal(f.calls.hangups.length, 0);
});

test('native Live captions preserve complete words across multiple state polls and retain their timestamps', () => {
  const f = liveFixture();
  const fragments = ['Your appoint', 'ment is con', 'firmed.'];
  fragments.forEach((text, index) => {
    f.options().onTranscript({ role: 'assistant', text, startMs: index * 100, endMs: (index + 1) * 100 });
    f.at(1_000 + index * 1_000);
    f.tick();
  });
  assert.equal(f.calls.transcripts.length, 0);
  assert.equal(f.calls.rawDeltas.length, 3);
  assert.deepEqual(f.calls.rawDeltas.map(({ text, startMs, endMs }) => ({ text, startMs, endMs })), [
    { text: fragments[0], startMs: 0, endMs: 100 },
    { text: fragments[1], startMs: 100, endMs: 200 },
    { text: fragments[2], startMs: 200, endMs: 300 },
  ]);
  f.finishLiveTranscript();
  assert.equal(f.context.totalTextSpeech, 'Assi: Your appointment is confirmed.');
  assert.equal(f.context.summary.turns.assistant, 1);
  assert.equal(f.context.summary.logs.liveTranscript.complete, true);
  assert.equal(f.calls.hangups.length, 0);
});

test('a native transcript append failure cannot interrupt polling or canonical finalization', () => {
  for (const code of ['EACCES', undefined]) {
    const f = liveFixture();
    const failure = new Error('private-error-detail');
    if (code) failure.code = code;
    f.context.fs.appendFileSync = () => { throw failure; };
    f.options().onTranscript({ role: 'user', text: 'Complete caller words.', startMs: 0, endMs: 500 });
    assert.doesNotThrow(() => f.tick());
    assert.equal(f.context.liveTranscriptPending.length, 1);
    assert.doesNotThrow(() => f.finishLiveTranscript());
    assert.equal(f.context.totalTextSpeech, 'User: Complete caller words.');
    assert.equal(f.context.liveTranscriptFinalized, true);
    assert.equal(f.context.summary.logs.liveTranscript.complete, true);
    assert.equal(f.context.summary.logs.liveTranscriptWriteError, code || 'WRITE_FAILED');
    assert.doesNotMatch(JSON.stringify(f.context.summary), /private-error-detail/);
    assert.doesNotMatch(JSON.stringify(f.calls.errors), /private-error-detail/);
  }
});

test('technical Live failures respect the logical-stalemate forwarding switch', () => {
  for (const forwardingOnStalemate of [false, true]) {
    const f = liveFixture({ forwarding: true, forwardingOnComplete: true, forwardingOnStalemate, redirectAllowed: true });
    f.options().onError({ code: 'local_test', message: 'Simulated failure' });
    assert.equal(f.calls.redirects.length, forwardingOnStalemate ? 1 : 0);
    assert.equal(f.calls.hangups.length, forwardingOnStalemate ? 0 : 1);
  }
});

test('human-transfer tool requires an exact structured reason and the matching forwarding policy', async () => {
  const f = liveFixture({ forwarding: true, forwardingOnComplete: false, forwardingOnStalemate: false, redirectAllowed: true });
  const tool = f.options().tools.find((item) => item.name === 'callsec_transfer_to_human');
  assert.deepEqual(Array.from(tool.parameters.properties.reason.enum), ['explicit_human', 'completion', 'stalemate']);
  for (const args of [undefined, '{}', 'null', 'not-json', '{"reason":"technical"}', '{"reason":"author"}', '{"reason":"completion"}', '{"reason":"stalemate"}', '{"reason":"explicit_human"}']) {
    const output = await f.options().onToolCall({ name: 'callsec_transfer_to_human', arguments: args });
    assert.equal(output.ok, false, String(args));
  }
  assert.equal(f.calls.redirects.length, 0);
  const allowed = liveFixture({ forwarding: true, forwardingOnComplete: false, forwardingOnStalemate: true, redirectAllowed: true });
  const result = await allowed.options().onToolCall({ name: 'callsec_transfer_to_human', arguments: '{"reason":"explicit_human"}' });
  assert.equal(result.ok, true);
  assert.equal(allowed.calls.redirects.length, 1);
});

test('confirmed completion waits for goodbye before the configured handoff or hangup', async () => {
  for (const forwardingOnComplete of [false, true]) {
    const f = liveFixture({ forwarding: true, forwardingOnComplete, forwardingOnStalemate: false, redirectAllowed: true });
    const tool = forwardingOnComplete
      ? { name: 'callsec_transfer_to_human', arguments: '{"reason":"completion"}' }
      : { name: 'callsec_end_call', arguments: '{}' };
    const result = await f.options().onToolCall(tool);
    assert.equal(result.ok, true);
    f.at(5_000);
    f.tick();
    assert.equal(f.calls.redirects.length, 0);
    assert.equal(f.calls.hangups.length, 0);
    f.options().onTranscript({ role: 'assistant', text: 'Goodbye.', startMs: 4_000, endMs: 4_500 });
    f.tick();
    f.at(5_900);
    f.tick();
    assert.equal(f.calls.redirects.length, forwardingOnComplete ? 1 : 0);
    assert.equal(f.calls.hangups.length, forwardingOnComplete ? 0 : 1);
    if (forwardingOnComplete) assert.equal(f.calls.redirects[0], 'live_completed_transfer');
  }
});

test('pending backend work blocks completion and input loss is bounded by the recent window', async () => {
  const f = liveFixture();
  await f.options().onToolCall({ name: 'callsec_end_call', arguments: '{}' });
  f.options().onTranscript({ role: 'assistant', text: 'Goodbye.', startMs: 0, endMs: 500 });
  f.tick();
  f.context.liveSession.backendPending = true;
  f.at(5_000);
  f.tick();
  assert.equal(f.calls.hangups.length, 0);
  f.context.liveSession.backendPending = false;
  f.tick();
  assert.equal(f.calls.hangups.length, 1);

  const losses = liveFixture();
  losses.options().onInputDrop({ milliseconds: 750 });
  losses.at(12_000);
  losses.options().onInputDrop({ milliseconds: 750 });
  losses.at(13_000);
  losses.options().onInputDrop({ milliseconds: 750 });
  assert.equal(losses.calls.hangups.length, 0);
  losses.at(13_100);
  losses.options().onInputDrop({ milliseconds: 500 });
  assert.equal(losses.calls.hangups.length, 1);
  assert.equal(losses.context.summary.liveInputDroppedMs, 2_750);
});

test('missing native user captions still invoke caller-only audio recovery for Live but preserve Realtime fallback', async () => {
  const statsCode = section('function getRawTranscriptStats(', '\nasync function buildProcessedCallLog(');
  const finalLogCode = section('  async function sendFinalCallLog(', '\n  function appendTalkFrame(');
  const hello = [{ role: 'assistant', text: 'Hello.', startMs: 20, endMs: 100 }];
  for (const live of [false, true]) {
    const processed = [], saved = [];
    const context = {
      CONFIG: { postCallLogMinRawTurns: 2 }, path,
      clientCfg: {}, isLiveCall: () => live, getCallTranscriptHeader: () => 'call in +79990000001 end',
      anchorTranscript, liveTranscript: { getTurns: () => hello }, getRealtimeTurns: () => hello,
      summary: { turns: {}, logs: {}, callerFrames: 5, recordings: { caller: 'caller_8k.wav' } },
      sessionDir: 'local-records', realtimeTranscriptTextPath: null, processedTranscriptPath: null,
      callerAudioTranscriptPath: null, diarizedTranscriptPath: null, diarizedTranscriptJsonPath: null,
      nowIso: () => '2026-01-01T00:00:00.000Z', log: () => {}, logErr: () => {}, persistMeta: () => {},
      redirectRequested: false,
      persistFinalCallLog: async (text) => { saved.push(text); },
      buildProcessedCallLog: async (raw, options) => { processed.push({ raw, options }); return 'Assi: Hello.\nUser: Recovered answer.'; },
    };
    const finalize = vm.runInNewContext(`${statsCode}\n${finalLogCode}\nsendFinalCallLog`, context);
    await finalize('Assi: Hello.');
    assert.equal(processed.length, live ? 1 : 0);
    assert.equal(saved.length, 1);
    if (live) {
      assert.equal(processed[0].options.nativeLiveTranscript, true);
      assert.equal(processed[0].options.callerWavPath, path.join('local-records', 'caller_8k.wav'));
      assert.match(saved[0], /User: Recovered answer\./);
    } else {
      assert.equal(context.summary.logs.processedStatus, 'skipped');
    }
  }
});

test('native Live recovery uses caller-only audio and skips mixed diarization without changing Realtime', async () => {
  const processingCode = section('async function buildProcessedCallLog(', '\nfunction normalizeAssistantText(');
  for (const live of [false, true]) {
    let callerRequests = 0, mixedRequests = 0;
    const processLog = vm.runInNewContext(`${processingCode}\nbuildProcessedCallLog`, {
      CONFIG: { postCallLogEnabled: true, postCallAudioTranscriptionEnabled: true, postCallDiarizationEnabled: true },
      DEFAULT_TRANSCRIPTION_PROMPT: '', completeTranscript,
      openAiTranscribeWav: async () => { callerRequests += 1; return 'Recovered caller answer.'; },
      openAiTranscribeDiarizedWav: async () => { mixedRequests += 1; return { segments: [] }; },
      formatDiarizedTranscript: () => ({ text: '', assistantScore: 0 }),
      log: () => {}, logErr: () => {},
    });
    const timeline = anchorTranscript({
      turns: [{ role: 'assistant', text: 'Hello.', startMs: 0, endMs: 400 }],
      activity: { assistant: [{ startMs: 0, endMs: 400 }], user: [{ startMs: 950, endMs: 2050 }], durationMs: 2100 },
    });
    const result = await processLog(timeline.text, { timeline, nativeLiveTranscript: live, callerWavPath: 'caller.wav', conversationWavPath: 'mixed.wav' });
    assert.equal(callerRequests, 1);
    assert.equal(mixedRequests, live ? 0 : 1);
    assert.match(result, /User: Recovered caller answer\./);
  }
});

test('one API callback contains the same final transcript as the file, with uncertain automation blocked', async () => {
  const methods = [
    section('function getRawTranscriptStats(', '\nfunction normalizeAssistantText('),
    section('  async function persistPlatformCallLog(', '\n  function appendTalkFrame('),
    'sendFinalCallLog',
  ].join('\n');
  for (const live of [true, false]) {
    const calls = [];
    const files = new Map();
    const turns = [
      { role: 'user', text: 'Да.', startMs: 1800, endMs: 2100 },
      { role: 'assistant', text: '<say>Отменить?</say>', startMs: 100, endMs: 1100 },
    ];
    const finish = vm.runInNewContext(methods, {
      CONFIG: { postCallLogMinRawTurns: 2, postCallLogEnabled: true, postCallAudioTranscriptionEnabled: true, postCallAudioMaxBytes: 50000 },
      DEFAULT_TRANSCRIPTION_PROMPT: '', clientCfg: { assistantProfileId: 'owner' },
      meta: {}, uuidHex: 'call', nowIso: () => 'now', redirectRequested: false, path,
      getCompletedCallSeconds: () => 3, isLiveCall: () => live, getCallTranscriptHeader: () => 'call end',
      anchorTranscript, completeTranscript, liveTranscript: { getTurns: () => turns }, getRealtimeTurns: () => turns,
      summary: { platform: {}, durationMs: 3000, turns: {}, logs: {}, callerFrames: 150, recordings: { caller: 'caller.wav', talk: 'stereo.wav' } },
      sessionDir: 'records', realtimeTranscriptTextPath: 'raw', processedTranscriptPath: 'final',
      callerAudioTranscriptPath: null, diarizedTranscriptPath: null, diarizedTranscriptJsonPath: null,
      fs: {
        promises: { stat: async () => ({ size: 96044 }), readFile: async () => 'two tracks' },
        writeFileSync: (file, data) => files.set(file, data.trim()),
      },
      getSpeechActivity: () => ({
        assistant: [{ startMs: 100, endMs: 1100 }], user: [{ startMs: 1800, endMs: 2100 }], durationMs: 3000,
      }),
      openAiTranscribeWav: async () => 'Нет.',
      sendPlatformCallLog: async (payload) => { calls.push(payload); return { log: { id: 'log' } }; },
      log() {}, logErr: assert.fail, persistMeta() {},
    });
    await finish('User: Да.\nAssi: <say>Отменить?</say>');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].transcript, 'call end\nAssi: Отменить?\nUser: [неразборчиво]');
    assert.equal(calls[0].transcript, files.get('final'));
    assert.equal(calls[0].skipCalendarExtraction, true);
    assert.match(files.get('raw'), /User: Да/);
  }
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
