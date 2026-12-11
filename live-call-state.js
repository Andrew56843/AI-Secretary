'use strict';

function words(text) {
  return text.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function callerConfirmedEnd(question, answer) {
  if (/[?？]/u.test(answer)) return false;
  // Distinguish the interjection "Не, всё хорошо" from the objection "Не всё хорошо".
  const reply = words(answer.replace(/^\s*не[,!.]\s*/iu, ''));
  if (/^(?:(?:ну|да|нет|тогда|хорошо|спасибо) )*(?:до свидания|всего доброго|на этом все|(?:больше )?вопросов (?:больше )?нет)(?: спасибо)?$/u.test(reply)) return true;
  if (/^(?:(?:да|нет|спасибо) )?все(?: все)*(?: хорошо(?: все)*(?: спасибо)?| спасибо)$/u.test(reply)) return true;
  const prompt = words(question);
  if (/^(?:да|ага|верно|правильно|все верно|все правильно)(?: спасибо)?$/u.test(reply)) {
    return /(?:^| )все (?:верно|правильно|понятно)(?: вопросов больше нет)?$/u.test(prompt);
  }
  return /^(?:(?:не|нет) )?(?:нет|нету)(?: спасибо)?$/u.test(reply)
    && /(?:^| )(?:вопросов больше нет|больше вопросов нет|(?:еще )?остались вопросы|вопросы остались|могу еще чем то помочь|что то еще)$/u.test(prompt);
}

// Missing tool calls are recoverable only for a closed exchange, not a greeting,
// a quote, or a booking confirmation in isolation. Native timestamps can arrive
// out of order and short words can be split across polling intervals.
function confirmedFarewell(events, isFinalText) {
  const sorted = [...events].sort((a, b) => a.startMs - b.startMs);
  const caller = sorted.findLast((event) => event.role === 'user');
  if (!caller) return null;
  // Live stamps the two streams separately: the first syllable of "Тогда спасибо"
  // can precede a short "Да" by one frame, and the next syllable can tie it.
  const speech = sorted.filter((event) => event.role === 'assistant');
  const split = speech.findIndex((event) => event.startMs >= caller.endMs - 400);
  if (split === -1) return null;
  const reply = speech.slice(split);
  const farewell = reply.find((event) => event.endMs > caller.endMs);
  if (!farewell || farewell.startMs - caller.endMs > 10_000) return null;
  const join = (fragments) => fragments.map(({ text }) => text).join('');
  const goodbye = join(reply);
  if (goodbye.length > 300 || !isFinalText(goodbye)) return null;
  const closing = words(goodbye);
  if (!/^(?:(?:ну|тогда|ладно|хорошо|отлично|на этом все|спасибо(?: за звонок)?|хорошего (?:дня|вечера)|всего доброго) )*(?:до свидания|всего доброго|хорошего (?:дня|вечера))$/u.test(closing)) return null;
  const prompt = speech[split - 1];
  const answer = sorted.filter((event) => event.role === 'user' && (!prompt || event.endMs > prompt.endMs));
  const question = prompt && caller.startMs - prompt.endMs <= 10_000 ? join(speech.slice(0, split)) : '';
  if (!callerConfirmedEnd(question, join(answer))) return null;
  return { reason: 'live_confirmed_farewell', requestedAt: Math.min(caller.at, farewell.at), inputVersion: farewell.inputVersion };
}

function createLiveCallState({
  onTranscript = () => {},
  onFinish = () => {},
  isFinalText = () => false,
  now = Date.now,
  quietMs = 800,
  maxTranscriptChars = 16_000,
} = {}) {
  const quietDelay = Number.isFinite(quietMs) ? Math.max(0, quietMs) : 800;
  const textLimit = Number.isSafeInteger(maxTranscriptChars) && maxTranscriptChars > 0
    ? maxTranscriptChars : 16_000;
  const pending = { user: null, assistant: null };
  const recent = [];
  let inputVersion = 0;
  let inferredFinish = null;
  let stopped = false;
  let finished = false;
  let lastTime = 0;
  let finishIntent = null;
  let finishAssistantText = '';
  let farewellObservedAt = null;
  let lastAudibleOutputAt = null;
  let lastAssistantOutputAt = null;

  function timestamp() {
    const value = Number(now());
    if (Number.isFinite(value)) lastTime = Math.max(lastTime, value);
    return lastTime;
  }

  function flushPending(role) {
    const entry = pending[role];
    if (!entry) return;
    pending[role] = null;
    const text = entry.text.trim();
    if (!text) return;
    if (!stopped && role === 'assistant' && finishIntent) {
      farewellObservedAt = isFinalText(finishAssistantText) ? timestamp() : null;
    }
    onTranscript(role, text, {
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      truncated: entry.truncated,
    });
  }

  function flush(role) {
    if (stopped) return;
    if (role === undefined) {
      flushAllPending();
    } else if (role === 'user' || role === 'assistant') {
      flushPending(role);
    }
  }

  function flushAllPending() {
    const roles = Object.keys(pending).filter((role) => pending[role])
      .sort((left, right) => pending[left].startedAt - pending[right].startedAt);
    for (const role of roles) flushPending(role);
  }

  function noteTranscriptDelta(role, delta, { startMs, endMs } = {}) {
    if (stopped || finished || !Object.hasOwn(pending, role) || typeof delta !== 'string' || !delta) return;
    const time = timestamp();
    const entry = pending[role] || { text: '', startedAt: time, updatedAt: time, truncated: false };
    const text = entry.text + delta;
    entry.text = text.slice(-textLimit);
    entry.updatedAt = time;
    entry.truncated = entry.truncated || text.length > textLimit;
    pending[role] = entry;
    const timed = Number.isFinite(startMs) && Number.isFinite(endMs) && startMs >= 0 && endMs >= startMs;
    inferredFinish = null;
    if (timed && delta.length <= 512) {
      recent.push({ role, text: delta, startMs, endMs, at: time, inputVersion });
      if (recent.length > 128) recent.shift();
    } else {
      recent.length = 0;
    }
    if (role === 'user' && delta.trim() && finishIntent) {
      // A caption for the caller's previous answer may arrive during the goodbye.
      if (!timed || finishIntent.replyStartMs == null || endMs > finishIntent.replyStartMs) {
        noteInputSpeech();
      }
    }
    if (role === 'assistant' && finishIntent) {
      if (timed) finishIntent.replyStartMs ??= startMs;
      finishAssistantText = (finishAssistantText + delta).slice(-textLimit);
      if (delta.trim()) farewellObservedAt = null;
    }
  }

  function requestFinish(reason = 'assistant_completed') {
    if (stopped || finished || finishIntent || inferredFinish) return false;
    // Text received before the explicit finish request cannot authorize hanging up.
    flushPending('assistant');
    if (stopped || finished) return false;
    finishIntent = { reason, requestedAt: timestamp() };
    finishAssistantText = '';
    farewellObservedAt = null;
    return true;
  }

  function noteInputSpeech() {
    if (stopped || finished) return false;
    const revoked = finishIntent !== null || inferredFinish !== null;
    inputVersion += 1;
    inferredFinish = null;
    finishIntent = null;
    finishAssistantText = '';
    farewellObservedAt = null;
    return revoked;
  }

  function noteOutputAudio(pcm24) {
    if (stopped || finished || !Buffer.isBuffer(pcm24) || pcm24.length < 2) return false;
    const time = timestamp();
    lastAssistantOutputAt = time;
    for (let offset = 0; offset + 1 < pcm24.length; offset += 2) {
      if (Math.abs(pcm24.readInt16LE(offset)) > 80) {
        lastAudibleOutputAt = time;
        return true;
      }
    }
    return false;
  }

  function tick({ playbackUntil = 0, backendPending = false } = {}) {
    if (stopped || finished || backendPending) return false;
    const time = timestamp();
    // Invalid playout timestamps must fail closed, not authorize an early hangup.
    if (!Number.isFinite(playbackUntil) || time < playbackUntil) return false;
    // A delegate may finish after the voice has already said goodbye. Do not
    // wait for a second goodbye when the complete exchange qualifies on its own.
    if ((!finishIntent || !finishAssistantText.trim()) && !inferredFinish) {
      const candidate = confirmedFarewell(recent, isFinalText);
      if (!candidate || candidate.inputVersion !== inputVersion
        || lastAudibleOutputAt === null || lastAudibleOutputAt < candidate.requestedAt) return false;
      finishIntent = null;
      inferredFinish = candidate;
      farewellObservedAt = time;
    }
    const intent = finishIntent || inferredFinish;
    if (farewellObservedAt === null) return false;
    const quietSince = Math.max(intent.requestedAt, farewellObservedAt, lastAudibleOutputAt ?? 0,
      inferredFinish ? playbackUntil : 0);
    if (time - quietSince < quietDelay) return false;
    finished = true;
    onFinish(intent.reason, {
      requestedAt: intent.requestedAt,
      farewellObservedAt,
      lastAudibleOutputAt,
      lastAssistantOutputAt,
    });
    return true;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    finishIntent = null;
    finishAssistantText = '';
    farewellObservedAt = null;
    flushAllPending();
  }

  return { noteTranscriptDelta, flush, requestFinish, noteInputSpeech, noteOutputAudio, tick, stop };
}

module.exports = { createLiveCallState };
