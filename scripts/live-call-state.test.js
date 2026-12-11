'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLiveCallState } = require('../live-call-state');

function fixture(options = {}) {
  let time = 1_000;
  const transcripts = [];
  const finishes = [];
  const state = createLiveCallState({
    now: () => time,
    isFinalText: (text) => /goodbye\./i.test(text),
    onTranscript: (...args) => transcripts.push(args),
    onFinish: (...args) => finishes.push(args),
    ...options,
  });
  return { state, transcripts, finishes, at: (value) => { time = value; } };
}

function audiblePcm(value = 100) {
  const pcm = Buffer.alloc(960);
  pcm.writeInt16LE(value, 0);
  return pcm;
}

function farewell(f) {
  f.state.noteTranscriptDelta('assistant', 'Good');
  f.state.noteTranscriptDelta('assistant', 'bye.');
  f.state.flush('assistant');
}

test('raw deltas join without inserted spaces and roles retain independent timestamps', () => {
  const f = fixture();
  f.state.noteTranscriptDelta('assistant', 'Good');
  f.at(1_100);
  f.state.noteTranscriptDelta('user', 'Wait');
  f.at(1_200);
  f.state.noteTranscriptDelta('assistant', 'bye.');
  f.state.flush();
  assert.deepEqual(f.transcripts, [
    ['assistant', 'Goodbye.', { startedAt: 1_000, updatedAt: 1_200, truncated: false }],
    ['user', 'Wait', { startedAt: 1_100, updatedAt: 1_100, truncated: false }],
  ]);
  assert.deepEqual(f.finishes, []);
});

test('silence, farewell transcripts and backend completion never request a finish', () => {
  const f = fixture();
  farewell(f);
  f.state.noteOutputAudio(Buffer.alloc(960));
  f.at(60_000);
  assert.equal(f.state.tick({ backendPending: false }), false);
  assert.deepEqual(f.finishes, []);
});

function russianFixture() {
  const f = fixture({ isFinalText: (text) => !text.includes('?') && /до свидания|хорошего дня|всего доброго/iu.test(text) });
  const send = (role, text, startMs, endMs = startMs + 200) => {
    f.state.noteTranscriptDelta(role, text, { startMs, endMs });
    f.state.flush();
  };
  return { ...f, send };
}

test('confirmed reschedule: same-frame caller and goodbye deltas survive polling without an end tool', () => {
  const f = russianFixture();
  f.send('assistant', ' Готово, ваша стрижка перенесена на сегодня в 14:00. Всё верно?', 28600, 33800);
  f.at(37000);
  f.send('assistant', ' Тогда', 36800);
  f.send('user', ' Да', 37000);
  f.send('assistant', ' спасибо', 37000);
  f.send('assistant', ', хорош', 37600);
  f.send('assistant', 'его', 37800);
  f.send('assistant', ' дня', 38000);
  f.send('assistant', ', до', 38400);
  f.send('assistant', ' свидания', 38600);
  f.send('assistant', '.', 39200);
  f.at(41000);
  f.state.noteOutputAudio(audiblePcm());
  assert.equal(f.state.tick({ playbackUntil: 43000 }), false);
  f.at(43000);
  assert.equal(f.state.tick({ playbackUntil: 43000 }), false);
  f.at(43799);
  assert.equal(f.state.tick(), false);
  f.at(43800);
  assert.equal(f.state.tick({ backendPending: true }), false);
  assert.equal(f.state.tick(), true);
  assert.equal(f.state.tick(), false);
  assert.equal(f.finishes.length, 1);
  assert.equal(f.finishes[0][0], 'live_confirmed_farewell');
});

test('a late completion tool does not swallow an independently confirmed spoken farewell', () => {
  const f = russianFixture();
  f.send('assistant', 'Вопросы остались?', 200);
  f.send('user', 'Нет', 1000);
  f.send('assistant', 'До свидания.', 2000);
  f.state.noteOutputAudio(audiblePcm());
  f.state.tick({ backendPending: true });
  f.state.requestFinish();
  f.at(2000);
  assert.equal(f.state.tick(), false);
  f.at(2800);
  assert.equal(f.state.tick(), true);
});

test('caller closes explicitly after resuming the conversation; last user caption arrives late', () => {
  const f = russianFixture();
  f.send('assistant', 'Да, на линии, чем помочь?', 56200, 57800);
  f.send('user', ' Не, ', 60800);
  f.send('user', 'всё', 61200);
  f.send('user', ', всё', 61600);
  f.send('user', ' хорошо', 62200);
  f.send('assistant', ' Хорошо, всего доброго, до свидания.', 64000, 66200);
  f.state.noteOutputAudio(audiblePcm());
  f.state.tick();
  f.at(1500);
  f.send('user', ', всё', 62400);
  assert.equal(f.state.tick(), false);
  f.at(2300);
  assert.equal(f.state.tick(), true);
});

test('fallback requires both genuine closure and a spoken goodbye, never a quote or a question', () => {
  for (const [question, answer, closing] of [
    ['Записать вас?', 'Да', 'До свидания.'],
    ['Всё верно?', 'Да, но у меня ещё вопрос.', 'До свидания.'],
    ['Всё верно?', 'Нет, другой день.', 'До свидания.'],
    ['Всё верно?', 'Нет, не всё.', 'До свидания.'],
    ['Всё верно?', 'Не всё хорошо.', 'До свидания.'],
    ['Что отменить?', 'Всё.', 'До свидания.'],
    ['Всё верно?', 'Всё?', 'До свидания.'],
    ['Всё верно?', 'Да', 'Вы сказали «до свидания»?'],
    ['Всё верно?', 'Да', 'В сообщении написано «до свидания».'],
    ['Всё верно?', 'Да', 'Хорошего дня. Ещё что-то?'],
    ['Всё верно?', 'Да', 'Спасибо за звонок. Я уточню.'],
    ['Всё верно?', 'Да', 'Хорошего дня, но я ещё не закончил.'],
    ['Всё верно?', 'Да', ''],
  ]) {
    const f = russianFixture();
    f.send('assistant', question, 200);
    f.send('user', answer, 1000);
    f.send('assistant', closing, 2000);
    f.state.noteOutputAudio(audiblePcm());
    f.state.tick();
    f.at(10000);
    assert.equal(f.state.tick(), false, [question, answer, closing].join(' / '));
  }
});

test('fallback ignores old audio and is revoked by PCM, a later caller correction or continued output', () => {
  for (const change of ['no audio', 'pcm', 'correction', 'continuation']) {
    const f = russianFixture();
    f.state.noteOutputAudio(audiblePcm());
    f.at(2000);
    f.send('assistant', 'Всё верно, вопросов больше нет?', 200);
    f.send('user', 'Не, нету.', 1000);
    f.send('assistant', 'Тогда на этом всё, хорошего дня! Спасибо за звонок! До свидания!', 2000);
    if (change !== 'no audio') f.state.noteOutputAudio(audiblePcm());
    assert.equal(f.state.tick(), false);
    f.at(2700);
    if (change === 'pcm') assert.equal(f.state.noteInputSpeech(), true);
    if (change === 'correction') f.send('user', 'Подождите!', 3200);
    if (change === 'continuation') f.send('assistant', ' Или ещё есть вопросы?', 3000);
    f.at(4000);
    assert.equal(f.state.tick(), false, change);
    f.at(8000);
    assert.equal(f.state.tick(), false, change);
  }
});

test('a late native caption preceding the explicit goodbye does not count as a new interruption', () => {
  const f = russianFixture();
  f.state.requestFinish();
  f.send('assistant', 'До свидания!', 4000, 5000);
  f.send('user', 'Да.', 3600, 3800);
  f.at(1800);
  assert.equal(f.state.tick(), true);
  assert.equal(f.finishes[0][0], 'assistant_completed');
});

test('an explicit finish request alone, or farewell text preceding it, cannot finish', () => {
  const f = fixture();
  f.state.noteTranscriptDelta('assistant', 'Goodbye.');
  assert.equal(f.state.requestFinish(), true);
  assert.equal(f.transcripts.length, 1);
  f.at(60_000);
  assert.equal(f.state.tick(), false);
  f.state.noteTranscriptDelta('assistant', 'I will check that.');
  f.state.flush();
  assert.equal(f.state.tick(), false);
  assert.deepEqual(f.finishes, []);
});

test('finish waits for farewell, audible quiet, drained playback and idle backend exactly once', () => {
  const f = fixture();
  assert.equal(f.state.requestFinish('tool_requested'), true);
  farewell(f);
  f.at(1_300);
  assert.equal(f.state.noteOutputAudio(audiblePcm(-81)), true);
  f.at(2_099);
  assert.equal(f.state.tick(), false);
  f.at(2_100);
  assert.equal(f.state.tick({ playbackUntil: 2_101 }), false);
  assert.equal(f.state.tick({ backendPending: true }), false);
  assert.equal(f.state.requestFinish('duplicate'), false);
  assert.equal(f.state.tick({ playbackUntil: 2_100 }), true);
  assert.equal(f.state.tick(), false);
  assert.equal(f.finishes.length, 1);
  assert.equal(f.finishes[0][0], 'tool_requested');
});

test('caller correction revokes finish and requires a new request and farewell', () => {
  const f = fixture();
  f.state.requestFinish();
  farewell(f);
  assert.equal(f.state.noteInputSpeech(), true);
  f.at(5_000);
  assert.equal(f.state.tick(), false);
  farewell(f);
  f.state.requestFinish();
  f.at(6_000);
  assert.equal(f.state.tick(), false);
  farewell(f);
  f.at(6_800);
  assert.equal(f.state.tick(), true);
  assert.equal(f.finishes.length, 1);
});

test('farewell split across periodic transcript flushes still authorizes explicit completion', () => {
  const f = fixture();
  f.state.requestFinish();
  f.state.noteTranscriptDelta('assistant', 'Good');
  f.state.flush();
  f.at(2_000);
  f.state.noteTranscriptDelta('assistant', 'bye.');
  f.state.flush();
  assert.equal(f.state.tick(), false);
  f.at(2_799);
  assert.equal(f.state.tick(), false);
  f.at(2_800);
  assert.equal(f.state.tick(), true);
  assert.deepEqual(f.transcripts.map((entry) => entry[1]), ['Good', 'bye.']);
});

test('a caller correction clears an old split farewell before a new finish request', () => {
  const f = fixture();
  f.state.requestFinish();
  f.state.noteTranscriptDelta('assistant', 'Good');
  f.state.flush();
  f.state.noteInputSpeech();
  f.state.requestFinish();
  f.state.noteTranscriptDelta('assistant', 'bye.');
  f.state.flush();
  f.at(5_000);
  assert.equal(f.state.tick(), false);
  f.state.noteTranscriptDelta('assistant', 'Goodbye.');
  f.state.flush();
  f.at(5_800);
  assert.equal(f.state.tick(), true);
});

test('rolling farewell recognition remains capped across arbitrarily many flushes', () => {
  const checked = [];
  const f = fixture({ maxTranscriptChars: 8, isFinalText: (text) => { checked.push(text); return text === 'Goodbye.'; } });
  f.state.requestFinish();
  for (let index = 0; index < 20; index += 1) {
    f.state.noteTranscriptDelta('assistant', 'prefix');
    f.state.flush();
  }
  f.state.noteTranscriptDelta('assistant', 'Good');
  f.state.flush();
  f.state.noteTranscriptDelta('assistant', 'bye.');
  f.state.flush();
  assert.equal(checked.at(-1), 'Goodbye.');
  assert.ok(checked.every((text) => text.length <= 8));
  f.at(1_800);
  assert.equal(f.state.tick(), true);
});

test('continuous output silence does not reset audible quiet time', () => {
  const f = fixture();
  f.state.requestFinish();
  farewell(f);
  assert.equal(f.state.noteOutputAudio(audiblePcm(80)), false);
  f.at(1_300);
  assert.equal(f.state.noteOutputAudio(audiblePcm(81)), true);
  f.at(2_100);
  assert.equal(f.state.noteOutputAudio(Buffer.alloc(960)), false);
  assert.equal(f.state.tick(), true);
  assert.equal(f.finishes[0][1].lastAudibleOutputAt, 1_300);
  assert.equal(f.finishes[0][1].lastAssistantOutputAt, 2_100);
});

test('late transcript starts its own quiet window; malformed clocks and playback fail closed', () => {
  const f = fixture();
  f.state.requestFinish();
  f.at(5_000);
  farewell(f);
  assert.equal(f.state.tick(), false);
  f.at(Number.NaN);
  assert.equal(f.state.tick(), false);
  f.at(1_000);
  assert.equal(f.state.tick(), false);
  f.at(5_800);
  assert.equal(f.state.tick({ playbackUntil: Number.NaN }), false);
  assert.equal(f.state.tick({ playbackUntil: Infinity }), false);
  assert.equal(f.state.tick(), true);
});

test('buffers are bounded, unsupported roles ignored, and duplicate flushes do not repeat logs', () => {
  const f = fixture({ maxTranscriptChars: 10 });
  f.state.noteTranscriptDelta('system', 'ignored');
  f.state.noteTranscriptDelta('__proto__', 'ignored');
  f.state.noteTranscriptDelta('user', 'prefix12345');
  f.state.noteTranscriptDelta('user', '67890');
  f.state.noteTranscriptDelta('assistant', null);
  f.state.flush();
  f.state.flush();
  assert.deepEqual(f.transcripts, [
    ['user', '1234567890', { startedAt: 1_000, updatedAt: 1_000, truncated: true }],
  ]);
});

test('stop flushes pending logs once and permanently prevents future actions', () => {
  const f = fixture();
  f.state.requestFinish();
  f.state.noteTranscriptDelta('user', 'Wait.');
  f.state.noteTranscriptDelta('assistant', 'Goodbye.');
  f.at(5_000);
  f.state.stop();
  f.state.stop();
  f.state.flush();
  f.state.noteTranscriptDelta('assistant', 'Later.');
  assert.equal(f.state.requestFinish(), false);
  assert.equal(f.state.noteInputSpeech(), false);
  assert.equal(f.state.noteOutputAudio(audiblePcm()), false);
  assert.equal(f.state.tick(), false);
  assert.equal(f.transcripts.length, 2);
  assert.deepEqual(f.finishes, []);
});
