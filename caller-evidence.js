'use strict';

const { normalizeTranscriptComparison, reconcileCallerNames, stripSpeechMarkup } = require('./voice-transcript');

function normalize(text) {
  return normalizeTranscriptComparison(text).replace(/ё/g, 'е');
}

function polarity(text) {
  if (/^(?:да(?: да)*|ага|угу|подтверждаю)$/.test(text)) return 1;
  if (/^(?:нет(?: нет)*|(?:не )?нету|неа|не подтверждаю)$/.test(text)) return -1;
  return 0;
}

// Even if the two recognizers segmented the call differently, an incompatible
// instruction or final reply is reason to avoid inferring a calendar action.
function conflictsWithAction(lines, source) {
  const last = source.split(/[.!?…]+/u).map(normalize).filter(Boolean).at(-1);
  if (polarity(lines.at(-1)) * polarity(last) === -1) return true;
  const actions = (text) => new Set([...text.matchAll(
    /(?:^| )(не )?(отмен(?:ить|и|ите|яй|яйте)|перен(?:ести|еси|есите|оси|осите)|запи(?:сать|ши|шите|сывай|сывайте))(?= |$)/gu
  )].map(([, negation, verb]) => (negation || '') + verb.slice(0, 4)));
  const native = actions(lines.join(' '));
  const isolated = actions(normalize(source));
  return native.size > 0 && isolated.size > 0 &&
    (native.size !== isolated.size || [...native].some((action) => !isolated.has(action)));
}

// The isolated track has no clock. Only uniquely occurring complete caller
// turns in the same order can delimit a gap; a repeated "да" cannot.
function anchorsFor(lines, words) {
  const offsets = new Map();
  let stream = ' ';
  words.forEach(([word], index) => {
    offsets.set(stream.length - 1, index);
    stream += normalize(word) + ' ';
  });
  const anchors = [];
  for (const [index, line] of lines.entries()) {
    if (line.length < 5 || polarity(line) || lines.indexOf(line) !== lines.lastIndexOf(line)) continue;
    const phrase = ' ' + line + ' ';
    const offset = stream.indexOf(phrase);
    if (offset < 0 || offset !== stream.lastIndexOf(phrase)) continue;
    const start = offsets.get(offset);
    if (start < (anchors.at(-1)?.end ?? 0)) return [];
    anchors.push({ index, start, end: start + line.split(' ').length });
  }
  return anchors;
}

function compareCallerEvidence(turns, evidence = '') {
  const result = { turns: turns.slice(), uncertain: false, unmatched: [] };
  const positions = [];
  turns.forEach((turn, index) => {
    if (turn.role === 'user') positions.push(index);
  });
  if (!positions.length || !evidence || evidence.length > 50000 || positions.length > 500) return result;
  const source = stripSpeechMarkup(evidence).trim();
  if (!source || /(?:^|\s)(?:Assi|Assistant|User|Speaker\s*\d*)\s*:/iu.test(source)) return result;

  const raw = positions.map((i) => 'User: ' + turns[i].text.replace(/[\r\n]+/g, ' '));
  const rawLog = raw.join('\n');
  if (rawLog.length > 50000) return result;
  const repaired = reconcileCallerNames(rawLog, source).split('\n');
  positions.forEach((i, index) => {
    if (raw[index] !== repaired[index]) result.turns[i] = { ...turns[i], text: repaired[index].slice(6) };
  });
  const lines = positions.map((i) => normalize(result.turns[i].text));
  result.uncertain = conflictsWithAction(lines, source);
  const words = [...source.matchAll(/[\p{L}\p{N}]+/gu)];
  const anchors = anchorsFor(lines, words);
  if (!anchors.length && lines.length !== 1) return result;

  const known = new Set(result.turns.map((turn) => normalize(turn.text)));
  anchors.unshift({ index: -1, end: 0 });
  anchors.push({ index: lines.length, start: words.length });
  for (let n = 1; n < anchors.length; n++) {
    const previous = anchors[n - 1];
    const right = anchors[n];
    const count = right.index - previous.index - 1;
    if (count > 1 || previous.end >= right.start) continue;
    const start = words[previous.end].index;
    const end = words[right.start]?.index ?? source.length;
    const gap = source.slice(start, end).trim();
    const observed = normalize(gap);
    if (count === 1) {
      const index = previous.index + 1;
      if (polarity(lines[index]) * polarity(observed) === -1) {
        const i = positions[index];
        result.turns[i] = { ...turns[i], text: '[неразборчиво]' };
        result.uncertain = true;
      }
      continue;
    }

    // A fragment attached to either neighbour is not a new caller turn.
    // The caller must additionally verify a unique physical speech interval.
    if (previous.end && !/[.!?…]\s*$/u.test(source.slice(0, start))) continue;
    if (right.start < words.length && !/[.!?…]$/u.test(gap)) continue;
    if (gap.length > 160 || /[.!?…]\s+|[\r\n<>]/u.test(gap) || known.has(observed)) continue;
    result.unmatched.push({ text: gap, afterUserIndex: previous.index });
  }
  return result;
}

module.exports = { compareCallerEvidence };
