'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createRealtimePlayout } = require('../realtime-playout');

test('a short call interrupts the cached greeting and omits the next queued response', () => {
  const p = createRealtimePlayout();
  p.generated('cached_greeting', 16000 * 6);
  p.generated('response', 640);
  for (let i = 0; i < 200; i++) p.sent(320, 60 + i * 20);
  p.cleared();
  assert.deepEqual(p.get('cached_greeting'), { startMs: 60, endMs: 4060, partial: true, omitted: false });
  assert.deepEqual(p.get('response'), { startMs: null, endMs: null, partial: false, omitted: true });
  assert.equal(p.get('unknown'), null);
});

test('tail padding is not counted as speech or attributed to a future response', () => {
  const p = createRealtimePlayout();
  p.generated('first', 320);
  p.generated('first', 160);
  p.generated(null, 160);
  p.generated('second', 320);
  p.sent(320, 0);
  p.sent(320, 0);
  assert.deepEqual(p.get('first'), { startMs: 0, endMs: 30, partial: false, omitted: false });
  assert.equal(p.get('second').omitted, true);
  p.sent(320, 0);
  assert.deepEqual(p.get('second'), { startMs: 40, endMs: 60, partial: false, omitted: false });
});

test('interruption discards old bytes and does not erase previously sent audio', () => {
  const p = createRealtimePlayout();
  p.generated('old', 640);
  p.sent(320, 140);
  p.cleared();
  p.cleared();
  p.generated('new', 320);
  p.sent(320, 2200);
  p.generated('old', 320);
  p.sent(320, 2300);
  p.cleared();
  assert.deepEqual(p.get('old'), { startMs: 140, endMs: 2320, partial: true, omitted: false });
  assert.deepEqual(p.get('new'), { startMs: 2200, endMs: 2220, partial: false, omitted: false });
});

test('unlabelled audio and partial frame boundaries retain sample-accurate offsets', () => {
  const p = createRealtimePlayout();
  p.generated(undefined, 80);
  p.generated('first', 100);
  p.generated('second', 460);
  p.sent(320, 100);
  p.sent(320, 120);
  assert.equal(p.get(undefined), null);
  assert.deepEqual(p.get('first'), { startMs: 105, endMs: 111.25, partial: false, omitted: false });
  assert.deepEqual(p.get('second'), { startMs: 111.25, endMs: 140, partial: false, omitted: false });
});

test('Realtime orders delayed caller captions by VAD and only reports audio sent to the phone', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  function section(start, end) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    assert.ok(from >= 0 && to > from, `Missing Realtime integration section: ${start}`);
    return source.slice(from, to);
  }
  const summary = { callerFrames: 0, talkFrames: 0, pcm24BytesToOpenAI: 0 };
  const talkAssistantFrames = [];
  const { input, push, get, sent, playout } = vm.runInNewContext([
    section('  const playout = createRealtimePlayout();', '  let handshakeTimer'),
    section('  function markRealtimeSpeech(', '  function commitAssistantTranscript('),
    section('  function rememberAssistantTalkFrame(', '  function flushTalkAssistantTail('),
    '({ input: markRealtimeSpeech, push: pushTranscript, get: getRealtimeTurns, sent: rememberAssistantTalkFrame, playout })',
  ].join('\n'), {
    Buffer, createRealtimePlayout, transcriptPath: null, isLiveCall: () => false,
    CONFIG: { asteriskFrameMs: 20, modelSampleRate: 24000 },
    summary, talkWav: true, talkAssistantFrames,
  });

  push('assistant', 'unheard words', { source: 'cached_greeting' });
  playout.generated('cached_greeting', 640);
  sent(Buffer.alloc(320));
  playout.cleared();
  playout.generated('dropped', 320);
  push('assistant', 'never sent', { responseId: 'dropped' });
  playout.cleared();

  // Two seconds recorded, one uploaded: the first second preceded the handshake.
  Object.assign(summary, { callerFrames: 100, talkFrames: 100, pcm24BytesToOpenAI: 48000 });
  talkAssistantFrames.length = 0;
  input('caller', 'startMs', 10);
  input('caller', 'endMs', 900);
  push('assistant', 'answer', { responseId: 'reply' });
  playout.generated('reply', 640);
  sent(Buffer.alloc(320));
  sent(Buffer.alloc(320));
  push('user', 'question', { itemId: 'caller' });
  push('assistant_echo', 'discard', { itemId: 'echo' });
  summary.callerFrames = 150;
  push('user', 'fallback', { itemId: 'missing-vad' });

  const turns = get();
  assert.equal(turns[0].partial, true);
  assert.deepEqual(Array.from(turns, t => [t.role, t.text, t.startMs, t.endMs]), [
    ['assistant', '[реплика прервана]', 0, 20],
    ['user', 'question', 1010, 1900],
    ['assistant', 'answer', 2000, 2040],
    ['user', 'fallback', 3000, 3000],
  ]);
});
