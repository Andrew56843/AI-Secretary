'use strict';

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

  function noteTranscriptDelta(role, delta) {
    if (stopped || finished || !Object.hasOwn(pending, role) || typeof delta !== 'string' || !delta) return;
    const time = timestamp();
    const entry = pending[role] || { text: '', startedAt: time, updatedAt: time, truncated: false };
    const text = entry.text + delta;
    entry.text = text.slice(-textLimit);
    entry.updatedAt = time;
    entry.truncated = entry.truncated || text.length > textLimit;
    pending[role] = entry;
    if (role === 'assistant' && finishIntent) {
      finishAssistantText = (finishAssistantText + delta).slice(-textLimit);
    }
  }

  function requestFinish(reason = 'assistant_completed') {
    if (stopped || finished || finishIntent) return false;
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
    const revoked = finishIntent !== null;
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
    if (stopped || finished || !finishIntent || farewellObservedAt === null || backendPending) return false;
    const time = timestamp();
    // Invalid playout timestamps must fail closed, not authorize an early hangup.
    if (!Number.isFinite(playbackUntil) || time < playbackUntil) return false;
    const quietSince = Math.max(finishIntent.requestedAt, farewellObservedAt, lastAudibleOutputAt ?? 0);
    if (time - quietSince < quietDelay) return false;
    finished = true;
    onFinish(finishIntent.reason, {
      requestedAt: finishIntent.requestedAt,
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
