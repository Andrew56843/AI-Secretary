'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { compareCallerEvidence } = require('../caller-evidence');

const user = (text) => ({ role: 'user', text });
const assistant = (text) => ({ role: 'assistant', text });

test('isolated repeated name repairs only the caller, preserving positions, times and original turns', () => {
  const turns = [
    user('Меня зовут Андрей.'),
    assistant('Записать Андрича?'),
    { ...user('Имя Андрич.'), startMs: 7040, endMs: 7700, id: 'u2' },
    user('Андрич.'),
  ];
  const result = compareCallerEvidence(turns, 'Меня зовут Андрей. Имя Андрей. Андрей.');
  assert.deepEqual(result, {
    turns: [turns[0], turns[1], { ...turns[2], text: 'Имя Андрей.' }, user('Андрей.')],
    uncertain: false,
    unmatched: [],
  });
  assert.equal(turns[2].text, 'Имя Андрич.');
});

test('a direct yes/no conflict is flagged, not replaced by a guess', () => {
  const reply = { ...user('Да!'), startMs: 2000, endMs: 2300 };
  const turns = [user('Хочу на стрижку.'), assistant('На завтра?'), reply, user('Спасибо вам.')];
  const result = compareCallerEvidence(turns, 'Хочу на стрижку, нет, спасибо вам!');
  assert.deepEqual(result, {
    turns: [turns[0], turns[1], { ...reply, text: '[неразборчиво]' }, turns[3]],
    uncertain: true,
    unmatched: [],
  });
  assert.equal(compareCallerEvidence([user('Нет')], 'Да.').uncertain, true);
});

test('missing evidence, dropped words and ambiguous responses do not erase or move any turn', () => {
  const turns = [user('Запишите меня.'), user('Да.'), assistant('Понял.'), user('До свидания.')];
  for (const evidence of [
    undefined,
    'Запишите меня. До свидания.',
    'Запишите меня. Да нет, всё хорошо. До свидания.',
    'До свидания. Нет. Запишите меня.',
    'Запишите меня. Нет. Запишите меня. До свидания.',
    'Запишите меня. Assistant: Нет. До свидания.',
    'Запишите меня. Нет. До свидания.' + ' '.repeat(50000),
  ]) {
    assert.deepEqual(compareCallerEvidence(turns, evidence), { turns, uncertain: false, unmatched: [] });
  }
});

test('names, dates, negations and repeated short answers are never inferred from loose text', () => {
  const turns = [user('Меня зовут Иван.'), user('Завтра в 12.'), user('Не отменяйте.'), user('Да.'), user('Да.')];
  const evidence = 'Меня зовут Андрей. Завтра в 14. Отменяйте. Нет.';
  assert.deepEqual(compareCallerEvidence(turns, evidence), { turns, uncertain: true, unmatched: [] });
});

test('conflicting requests without exact anchors block automation without rewriting the caller', () => {
  const turns = [user('Хочу отменить запись.'), assistant('На завтра?'), user('Да')];
  for (const evidence of ['Хочу перенести запись. Да.', 'Нужно отменить запись. Нет.', 'Не отменяйте.']) {
    assert.deepEqual(compareCallerEvidence(turns, evidence), { turns, uncertain: true, unmatched: [] });
  }
  assert.equal(compareCallerEvidence(turns, 'Отмените запись. Да.').uncertain, false);
});

test('only a distinct standalone response is proposed for a separate time check', () => {
  const turns = [assistant('Здравствуйте!'), user('Отмените запись.'), assistant('Готово.'), user('До свидания.')];
  const result = compareCallerEvidence(turns, 'Отмените запись. Больше вопросов нет. До свидания.');
  assert.deepEqual(result, {
    turns,
    uncertain: false,
    unmatched: [{ text: 'Больше вопросов нет.', afterUserIndex: 0 }],
  });
  assert.deepEqual(compareCallerEvidence(turns, 'Алло! Отмените запись. До свидания. Спасибо.').unmatched, [
    { text: 'Алло!', afterUserIndex: -1 }, { text: 'Спасибо.', afterUserIndex: 1 },
  ]);
  for (const evidence of [
    'Отмените запись на завтра. До свидания.',
    'Отмените запись. Ну, до свидания.',
    'Отмените запись. Да. Нет. До свидания.',
    'Отмените запись. Отмените запись. До свидания.',
    'Отмените запись. Готово! До свидания.',
  ]) {
    assert.deepEqual(compareCallerEvidence(turns, evidence).unmatched, []);
  }
});
