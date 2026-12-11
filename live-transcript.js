'use strict';

const { stripSpeechMarkup } = require('./voice-transcript');

function createLiveTranscript({
  maxChars = 100_000,
  maxEvents = 12_000,
  utteranceGapMs = 600,
} = {}) {
  for (const [name, value] of Object.entries({ maxChars, maxEvents })) {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive safe integer`);
    }
  }
  if (!Number.isFinite(utteranceGapMs) || utteranceGapMs < 0) {
    throw new RangeError('utteranceGapMs must be a nonnegative finite number');
  }

  const events = [];
  let charCount = 0;
  let invalidCount = 0;
  let overflowCount = 0;
  let cachedTurns = null;

  function hasWordBoundary(previous, next) {
    // Older Live greetings sometimes end in a truncated closing tag instead of punctuation.
    if (/<\/say>?$/iu.test(previous) && !next.startsWith('>')) return true;
    if (/\s$/u.test(previous) || /^\s/u.test(next)) return true;
    if (/\d[.:,]$/u.test(previous) && /^\d/u.test(next)) return false;
    return /[.!?;:,\u2026\u3002\uff01\uff1f]$/u.test(previous);
  }

  function append(event) {
    if (!event || !['user', 'assistant'].includes(event.role)
      || typeof event.text !== 'string'
      || !Number.isFinite(event.startMs) || !Number.isFinite(event.endMs)
      || event.startMs < 0 || event.endMs < event.startMs) {
      invalidCount += 1;
      return false;
    }
    if (!event.text.length) return true;
    if (events.length >= maxEvents || charCount + event.text.length > maxChars) {
      overflowCount += 1;
      return false;
    }
    events.push({
      role: event.role,
      text: event.text,
      startMs: event.startMs,
      endMs: event.endMs,
      arrivalIndex: events.length,
    });
    charCount += event.text.length;
    cachedTurns = null;
    return true;
  }

  function buildTurns() {
    const turns = [];
    for (const role of ['user', 'assistant']) {
      const fragments = events.filter((event) => event.role === role)
        .sort((left, right) => left.startMs - right.startMs || left.arrivalIndex - right.arrivalIndex);
      let turn = null;
      for (const fragment of fragments) {
        // Native gaps form display groups only, never provider turn completion or business actions.
        const boundary = turn && fragment.startMs - turn.endMs >= utteranceGapMs
          && hasWordBoundary(turn.text, fragment.text);
        if (!turn || boundary) {
          turn = { ...fragment };
          turns.push(turn);
        } else {
          turn.text += fragment.text;
          turn.endMs = Math.max(turn.endMs, fragment.endMs);
          turn.arrivalIndex = Math.min(turn.arrivalIndex, fragment.arrivalIndex);
        }
      }
    }
    // A single tag can span multiple out-of-order deltas. Clean only assembled display turns.
    for (const turn of turns) {
      if (turn.role === 'assistant') turn.text = stripSpeechMarkup(turn.text);
    }
    return turns.filter((turn) => turn.text.trim())
      .sort((left, right) => left.startMs - right.startMs || left.arrivalIndex - right.arrivalIndex)
      .map(({ role, text, startMs, endMs }) => ({ role, text, startMs, endMs }));
  }

  function getTurns() {
    if (!cachedTurns) cachedTurns = buildTurns();
    return cachedTurns.map((turn) => ({ ...turn }));
  }

  function toText() {
    return getTurns()
      .map((turn) => `${turn.role === 'user' ? 'User' : 'Assi'}: ${turn.text.trim().replace(/\r\n?|\n/g, ' ')}`)
      .join('\n');
  }

  function stats() {
    return {
      eventCount: events.length,
      charCount,
      rejectedCount: invalidCount + overflowCount,
      invalidCount,
      overflowCount,
      overflowed: overflowCount > 0,
      complete: invalidCount === 0 && overflowCount === 0,
    };
  }

  return { append, getTurns, toText, stats };
}

module.exports = { createLiveTranscript };
