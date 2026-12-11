'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createLiveTranscript } = require('../live-transcript');

function add(transcript, role, text, startMs, endMs) {
  assert.equal(transcript.append({ role, text, startMs, endMs }), true);
}

test('split words survive arbitrary display polls without trimming raw fragments', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', '  Здравствуйте. Слу', 20, 980);
  assert.equal(transcript.toText(), 'Assi: Здравствуйте. Слу');
  add(transcript, 'assistant', 'шаю', 990, 1_100);
  assert.equal(transcript.toText(), 'Assi: Здравствуйте. Слушаю');
  add(transcript, 'assistant', ' вас.  ', 1_100, 1_400);
  assert.equal(transcript.toText(), 'Assi: Здравствуйте. Слушаю вас.');
  assert.deepEqual(transcript.getTurns(), [
    { role: 'assistant', text: '  Здравствуйте. Слушаю вас.  ', startMs: 20, endMs: 1_400 },
  ]);
});

test('a split greeting tag and its unfinished close cannot swallow the caller turn', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', '<say', 0, 100);
  assert.equal(transcript.toText(), '');
  add(transcript, 'assistant', '>Здравствуйте! На какую услугу хотите записаться?', 100, 4_000);
  add(transcript, 'assistant', '</say', 4_000, 4_050);
  add(transcript, 'user', 'На стрижку.', 5_000, 6_000);
  add(transcript, 'assistant', 'Понял', 7_000, 7_200);
  add(transcript, 'assistant', ' вас.', 7_200, 7_500);
  assert.deepEqual(transcript.getTurns(), [
    { role: 'assistant', text: 'Здравствуйте! На какую услугу хотите записаться?', startMs: 0, endMs: 4_050 },
    { role: 'user', text: 'На стрижку.', startMs: 5_000, endMs: 6_000 },
    { role: 'assistant', text: 'Понял вас.', startMs: 7_000, endMs: 7_500 },
  ]);
  assert.equal(transcript.stats().eventCount, 6);
});

test('late fragments spanning complete speech tags keep the original words and times', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', 'ay>Здравствуйте.</sa', 100, 700);
  add(transcript, 'assistant', '<s', 0, 100);
  add(transcript, 'assistant', 'y', 700, 750);
  add(transcript, 'assistant', '>', 1_500, 1_550);
  assert.equal(transcript.toText(), 'Assi: Здравствуйте.');
  assert.equal(transcript.getTurns()[0].endMs, 1_550);
});

test('a timing gap inside a word never inserts a word boundary', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', 'Назо', 0, 100);
  add(transcript, 'assistant', 'вите имя.', 1_000, 1_100);
  assert.equal(transcript.toText(), 'Assi: Назовите имя.');
  assert.equal(transcript.getTurns().length, 1);
});

test('punctuation inside times, dates and hyphenated words is not a display boundary', () => {
  for (const [prefix, suffix] of [['19:', '30'], ['12.', '12.2026'], ['1,', '5'], ['по-', 'русски']]) {
    const transcript = createLiveTranscript();
    add(transcript, 'assistant', prefix, 0, 100);
    add(transcript, 'assistant', suffix, 1_000, 1_100);
    assert.equal(transcript.toText(), `Assi: ${prefix}${suffix}`);
    assert.equal(transcript.getTurns().length, 1);
  }
});

test('distinct repeated words and identical events are never semantically deduplicated', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'user', 'нет ', 0, 100);
  add(transcript, 'user', 'нет', 100, 200);
  add(transcript, 'user', ' нет', 200, 300);
  add(transcript, 'user', ' нет', 200, 300);
  assert.equal(transcript.toText(), 'User: нет нет нет нет');
  assert.equal(transcript.stats().eventCount, 4);
});

test('source timing restores late fragments and retains full duplex display groups', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', ' вас.', 350, 600);
  add(transcript, 'user', 'Да, ', 100, 250);
  add(transcript, 'assistant', 'Слушаю', 0, 350);
  add(transcript, 'user', 'здравствуйте.', 250, 650);
  assert.deepEqual(transcript.getTurns(), [
    { role: 'assistant', text: 'Слушаю вас.', startMs: 0, endMs: 600 },
    { role: 'user', text: 'Да, здравствуйте.', startMs: 100, endMs: 650 },
  ]);
});

test('equal source starts retain arrival order across roles and within one role', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', 'Слу', 0, 100);
  add(transcript, 'user', 'Алло.', 0, 100);
  add(transcript, 'assistant', 'шаю.', 0, 200);
  assert.deepEqual(transcript.getTurns().map((turn) => [turn.role, turn.text]), [
    ['assistant', 'Слушаю.'], ['user', 'Алло.'],
  ]);
});

test('native 600ms gaps split display groups only at explicit text boundaries', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', 'Первая.', 10, 100);
  add(transcript, 'assistant', 'Вторая ', 700, 800);
  add(transcript, 'assistant', 'третья', 1_400, 1_500);
  add(transcript, 'assistant', ' четвертая', 2_100, 2_200);
  assert.deepEqual(transcript.getTurns().map((turn) => turn.text), [
    'Первая.', 'Вторая ', 'третья', ' четвертая',
  ]);
  assert.equal(transcript.toText(), 'Assi: Первая.\nAssi: Вторая\nAssi: третья\nAssi: четвертая');
});

test('gaps below the threshold preserve exact raw spaces within one group', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'user', 'Да. ', 0, 100);
  add(transcript, 'user', '  Именно.', 699, 800);
  assert.deepEqual(transcript.getTurns(), [
    { role: 'user', text: 'Да.   Именно.', startMs: 0, endMs: 800 },
  ]);
});

test('overlapping intervals preserve the full maximum end rather than the last fragment end', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', 'Первая ', 0, 1_000);
  add(transcript, 'assistant', 'часть.', 100, 200);
  add(transcript, 'assistant', ' Вторая.', 1_200, 1_300);
  assert.deepEqual(transcript.getTurns(), [
    { role: 'assistant', text: 'Первая часть. Вторая.', startMs: 0, endMs: 1_300 },
  ]);
});

test('invalid or missing source intervals are observable and never become fabricated timing', () => {
  const transcript = createLiveTranscript();
  const valid = { role: 'user', text: 'Да.', startMs: 1, endMs: 2 };
  for (const event of [
    null, { ...valid, role: 'system' }, { ...valid, text: null },
    { ...valid, startMs: undefined }, { ...valid, endMs: undefined },
    { ...valid, startMs: NaN }, { ...valid, endMs: Infinity },
    { ...valid, startMs: -1 }, { ...valid, endMs: 0 },
    { ...valid, startMs: '1' },
  ]) assert.equal(transcript.append(event), false);
  assert.deepEqual(transcript.getTurns(), []);
  assert.equal(transcript.stats().invalidCount, 10);
  assert.equal(transcript.stats().complete, false);
  add(transcript, 'user', 'Да.', 1, 2);
  assert.equal(transcript.toText(), 'User: Да.');
});

test('character limits reject a whole fragment without losing previous words', () => {
  const transcript = createLiveTranscript({ maxChars: 5 });
  add(transcript, 'user', 'hello', 0, 100);
  assert.equal(transcript.append({ role: 'user', text: ' world', startMs: 100, endMs: 200 }), false);
  assert.equal(transcript.toText(), 'User: hello');
  assert.deepEqual(transcript.stats(), {
    eventCount: 1, charCount: 5, rejectedCount: 1, invalidCount: 0,
    overflowCount: 1, overflowed: true, complete: false,
  });
});

test('event limits reject complete events and do not silently evict earlier speech', () => {
  const transcript = createLiveTranscript({ maxEvents: 2 });
  add(transcript, 'user', 'one ', 0, 100);
  add(transcript, 'user', 'two', 100, 200);
  assert.equal(transcript.append({ role: 'user', text: ' three', startMs: 200, endMs: 300 }), false);
  assert.equal(transcript.toText(), 'User: one two');
  assert.equal(transcript.stats().eventCount, 2);
  assert.equal(transcript.stats().overflowed, true);
});

test('callers cannot mutate accepted source events or returned display groups', () => {
  const transcript = createLiveTranscript();
  const source = { role: 'user', text: 'hello', startMs: 0, endMs: 100 };
  assert.equal(transcript.append(source), true);
  source.text = 'changed';
  transcript.getTurns()[0].text = 'changed again';
  assert.equal(transcript.toText(), 'User: hello');
  assert.equal(transcript.stats().complete, true);
});

test('late earlier source events invalidate cached views without changing repeated reads', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', 'вас.', 100.5, 200.25);
  assert.equal(transcript.toText(), 'Assi: вас.');
  const initial = transcript.getTurns();
  assert.deepEqual(transcript.getTurns(), initial);
  add(transcript, 'assistant', 'Слушаю ', 0, 100.5);
  assert.equal(transcript.toText(), 'Assi: Слушаю вас.');
  assert.deepEqual(transcript.getTurns(), [
    { role: 'assistant', text: 'Слушаю вас.', startMs: 0, endMs: 200.25 },
  ]);
});

test('zero duration source intervals are retained without invented offsets', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'user', 'Да.', 25.5, 25.5);
  assert.deepEqual(transcript.getTurns(), [
    { role: 'user', text: 'Да.', startMs: 25.5, endMs: 25.5 },
  ]);
});

test('empty and whitespace fragments preserve joining without emitting empty display groups', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', '', 0, 0);
  add(transcript, 'assistant', ' ', 0, 10);
  add(transcript, 'assistant', 'Здравствуйте.', 10, 200);
  add(transcript, 'user', '  ', 0, 50);
  assert.equal(transcript.toText(), 'Assi: Здравствуйте.');
  assert.equal(transcript.getTurns()[0].text, ' Здравствуйте.');
});

test('empty deltas are harmless no-ops that cannot anchor speech to a false earlier time', () => {
  const transcript = createLiveTranscript({ maxEvents: 2 });
  add(transcript, 'assistant', '', 0, 0);
  add(transcript, 'assistant', 'Здравствуйте.', 100, 200);
  add(transcript, 'user', 'Алло.', 50, 80);
  add(transcript, 'assistant', '', 0, 0);
  assert.deepEqual(transcript.getTurns(), [
    { role: 'user', text: 'Алло.', startMs: 50, endMs: 80 },
    { role: 'assistant', text: 'Здравствуйте.', startMs: 100, endMs: 200 },
  ]);
  assert.equal(transcript.stats().eventCount, 2);
  assert.equal(transcript.stats().complete, true);
});

test('plain text rendering keeps one labeled line per display group without changing raw text', () => {
  const transcript = createLiveTranscript();
  add(transcript, 'assistant', 'Здравствуйте.\r\nСлушаю\nвас.', 0, 100);
  assert.equal(transcript.getTurns()[0].text, 'Здравствуйте.\r\nСлушаю\nвас.');
  assert.equal(transcript.toText(), 'Assi: Здравствуйте. Слушаю вас.');
});

test('invalid limits fail early and custom display gap thresholds are supported', () => {
  for (const options of [{ maxChars: 0 }, { maxEvents: 1.5 }, { utteranceGapMs: Infinity }, { utteranceGapMs: -1 }]) {
    assert.throws(() => createLiveTranscript(options), RangeError);
  }
  const transcript = createLiveTranscript({ utteranceGapMs: 900 });
  add(transcript, 'user', 'Hello. ', 0, 100);
  add(transcript, 'user', 'Again.', 800, 900);
  assert.equal(transcript.toText(), 'User: Hello. Again.');
});
