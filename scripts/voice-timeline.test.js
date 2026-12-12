'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { anchorTranscript, completeTranscript } = require('../voice-timeline');

const span = (startMs, endMs) => ({ startMs, endMs });
const user = (text, start, end) => ({ role: 'user', text, ...span(start, end) });
const assistant = (text, start, end) => ({ role: 'assistant', text, ...span(start, end) });

test('Live: keep the complete date before the request, and the final short yes before the acknowledgement', () => {
  const timeline = anchorTranscript({
    liveOriginMs: 3000,
    turns: [
      assistant('<say>Вы записаны сегодня, 12', 20200, 22400),
      assistant(' декабря, с 14:00 до 15:00. Верно?</say>', 23400, 27000),
      user('Да, а можешь отменить запись?', 30600, 32000),
      assistant('Сейчас отменю.', 32200, 33200),
      assistant('Подтверждаете, что вопросов больше нет?', 37600, 40000),
      assistant('Понял.', 43400, 44000),
      user('Да', 43000, 43200),
    ],
    activity: {
      user: [span(32260, 34080), span(44860, 45160)],
      assistant: [span(24200, 26040), span(26460, 30880), span(36060, 36980), span(41560, 43580), span(47240, 47700)],
      durationMs: 51000,
    },
  });
  const result = completeTranscript(timeline, 'Да, можешь отменить запись?');
  assert.equal(result.text, [
    'Assi: Вы записаны сегодня, 12 декабря, с 14:00 до 15:00. Верно?',
    'User: Да, а можешь отменить запись?',
    'Assi: Сейчас отменю.',
    'Assi: Подтверждаете, что вопросов больше нет?',
    'User: Да',
    'Assi: Понял.',
  ].join('\n'));
  assert.equal(result.uncertain, false);
});

test('never fill an unplayed response from generated text, including after an interruption', () => {
  const turns = [
    { ...assistant('Ваша запись отменена.', 100, 2100), partial: true },
    user('Стой', 550, 940),
    { ...assistant('До свидания.', 1200, 2200), omitted: true },
  ];
  const result = completeTranscript(anchorTranscript({ turns }), '');
  assert.equal(result.text, 'Assi: [реплика прервана]\nUser: Стой');
  assert.equal(result.uncertain, true);
  const activity = { assistant: [], user: [span(550, 940)], durationMs: 1000 };
  assert.equal(anchorTranscript({ turns, activity }).text, 'User: Стой');
  assert.equal(anchorTranscript({ turns: [assistant('Полная фраза', 0, 1900)], liveOriginMs: 0,
    activity: { ...activity, assistant: [span(0, 400)] } }).text, 'Assi: [реплика прервана]');
});

test('a short client interruption prevents merging two close Live questions', () => {
  const timeline = anchorTranscript({
    liveOriginMs: 0,
    turns: [assistant('Завтра?', 0, 1000), assistant('Сегодня?', 1300, 2200), user('Нет', 1050, 1200)],
    activity: { user: [span(1050, 1200)], assistant: [span(0, 1000), span(1300, 2200)], durationMs: 2300 },
  });
  assert.equal(timeline.text, 'Assi: Завтра?\nUser: Нет\nAssi: Сегодня?');
  const conflict = completeTranscript(timeline, 'Да.');
  assert.equal(conflict.text, 'Assi: Завтра?\nUser: [неразборчиво]\nAssi: Сегодня?');
  assert.equal(conflict.uncertain, true);
});

test('restore only in a unique gap with recorded caller speech; ambiguous slots are not guessed', () => {
  const turns = [user('Отмените запись.', 0, 1300), assistant('Есть вопросы?', 2000, 2900), user('До свидания.', 8000, 9100)];
  const transcript = 'Отмените запись. Больше вопросов нет. До свидания.';
  const withGaps = (...gaps) => anchorTranscript({ turns, activity: {
    user: [span(0, 1300), ...gaps, span(8000, 9100)], assistant: [span(2000, 2900)], durationMs: 10000,
  } });
  const unique = withGaps(span(4100, 5080));
  const recovered = completeTranscript(unique, transcript);
  assert.equal(recovered.text, 'User: Отмените запись.\nAssi: Есть вопросы?\nUser: Больше вопросов нет.\nUser: До свидания.');
  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.uncertain, true);
  assert.deepEqual(completeTranscript(unique, transcript), recovered);
  for (const timeline of [withGaps(), withGaps(span(4100, 5080), span(6400, 6800))]) {
    assert.equal(completeTranscript(timeline, transcript).text, timeline.text);
  }
});

test('missing timing is explicitly labelled, never interpreted as an answer to the last question', () => {
  const timeline = anchorTranscript({ turns: [assistant('Отменить?', 2000, 2650)] });
  const result = completeTranscript(timeline, 'Да.');
  assert.equal(result.text, 'Assi: Отменить?\nUser: [без точной привязки ко времени] Да.');
  assert.equal(result.uncertain, true);
  const silent = anchorTranscript({ turns: [], activity: { user: [], assistant: [], durationMs: 5000 } });
  assert.equal(completeTranscript(silent, 'Да.').text, '');
});

test('caller-only recovery cannot reinsert a suppressed echo or add another speaker', () => {
  const greeting = 'Здравствуйте! На какую услугу хотите записаться?';
  const timeline = anchorTranscript({ turns: [assistant(greeting, 0, 1800), user(greeting, 2000, 4000)] });
  assert.equal(timeline.suppressed.length, 1);
  assert.equal(completeTranscript(timeline, greeting).text, 'Assi: ' + greeting);
  assert.equal(completeTranscript(timeline, 'User: Да.\nAssi: Удалено.').text, 'Assi: ' + greeting);
});

test('a short burst and no matching isolated words cannot substantiate a whole new request', () => {
  const text = 'Возможно, у вас есть услуги по окрашиванию?';
  const timeline = anchorTranscript({
    turns: [user(text, 200, 800), user('Только стрижку.', 4100, 4850)],
    activity: { user: [span(200, 800), span(4100, 4850)], assistant: [], durationMs: 5500 },
  });
  const result = completeTranscript(timeline, 'Только стрижку.');
  assert.equal(result.uncertain, true);
  assert.equal(result.text, 'User: [неразборчиво]\nUser: Только стрижку.');
  assert.equal(completeTranscript(timeline, text + ' Только стрижку.').text, timeline.text);
});
