'use strict';

const { sanitizeRealtimeTranscript, stripSpeechMarkup, normalizeTranscriptComparison } = require('./voice-transcript');
const { compareCallerEvidence } = require('./caller-evidence');

const clean = (value) => stripSpeechMarkup(value).replace(/\s+/gu, ' ').trim();
const line = (turn) => (turn.role === 'assistant' ? 'Assi: ' : 'User: ') + turn.text;
const chronological = (a, b) => a.startMs - b.startMs;

function speechWindows(spans, gapMs, other) {
  const windows = [];
  let j = 0;
  for (const span of spans) {
    if (span.endMs - span.startMs < 120) continue;
    const previous = windows.at(-1);
    while (previous && other[j]?.endMs <= previous.endMs) j++;
    const interrupted = previous && other[j]?.startMs < span.startMs &&
      other[j].endMs - Math.max(previous.endMs, other[j].startMs) >= 120;
    if (previous && !interrupted && span.startMs - previous.endMs < gapMs) previous.endMs = span.endMs;
    else windows.push({ ...span });
  }
  return windows;
}

// Each Live stream has its own caption latency. Estimate a constant offset from
// nearby onsets, not from the arrival order of the two text streams.
function streamOffset(turns, windows, originMs) {
  const offsets = [];
  let j = 0;
  for (const turn of turns) {
    if (!windows[j]) break;
    const expected = turn.startMs + originMs;
    while (windows[j + 1] && Math.abs(windows[j + 1].startMs - expected) < Math.abs(windows[j].startMs - expected)) j++;
    if (Math.abs(windows[j].startMs - expected) <= 2500) {
      offsets.push(windows[j].startMs - turn.startMs);
      j++;
    }
  }
  offsets.sort((a, b) => a - b);
  return offsets.length ? offsets[Math.floor(offsets.length / 2)] : originMs;
}

function anchorStream(turns, windows, role, originMs, activity) {
  const offset = originMs == null ? 0 : streamOffset(turns, windows, originMs);
  let j = 0;
  const anchored = [];
  let dropped = false;
  for (const turn of turns) {
    let text = clean(turn.text);
    if (!text || turn.omitted) continue;
    const start = turn.startMs + offset;
    const end = turn.endMs + offset;
    while (windows[j] && windows[j].endMs < start - 350) j++;
    // A close preceding window must not steal an exact match after a short answer.
    while (windows[j + 1] && windows[j].endMs <= start && windows[j + 1].startMs <= end + 350 &&
        windows[j + 1].startMs - end < start - windows[j].endMs) j++;
    const hit = windows[j] && windows[j].startMs <= end + 350 ? windows[j] : null;
    if (role === 'assistant' && activity && !hit) {
      dropped = true;
      continue;
    }
    const clipped = role === 'assistant' && (turn.partial ||
      (activity && end > activity.durationMs + 350));
    if (clipped) text = '[реплика прервана]';
    // Mini's sent frames already have the recording clock: never snap two
    // distinct responses to the beginning of the same stretch of speech.
    const startMs = hit && originMs != null ? hit.startMs : Math.max(0, start, hit?.startMs ?? 0);
    const endMs = hit && originMs != null ? hit.endMs : Math.max(startMs, end);
    const prev = anchored.at(-1);
    if (hit && prev?.window === hit && originMs != null && !clipped && !prev.partial) {
      prev.text = (prev.text + ' ' + text).replace(/\s+([.,!?;:])/gu, '$1');
      continue;
    }
    anchored.push({ role, text, startMs, endMs, window: hit, partial: Boolean(clipped) });
  }
  return { anchored, dropped };
}

// Build the ordering once, before correction. Never use model-generated indices
// to place caller utterances in the conversation.
function anchorTranscript({ turns, activity, liveOriginMs = null, references = {} }) {
  const userWindows = speechWindows(activity?.user || [], 950, activity?.assistant || []);
  const assistantWindows = speechWindows(activity?.assistant || [], 1150, activity?.user || []);
  const stream = (role, windows) => anchorStream(
    turns.filter((t) => t.role === role).sort(chronological), windows, role, liveOriginMs, activity
  );
  const assistant = stream('assistant', assistantWindows);
  const user = stream('user', userWindows);
  const ordered = [...assistant.anchored, ...user.anchored].sort(chronological);
  const sanitized = sanitizeRealtimeTranscript(ordered.map(line).join('\n'), references);
  const kept = sanitized.text.split('\n');
  let next = 0;
  const visible = ordered.filter((turn) => {
    if (line(turn) !== kept[next]) return false;
    next++;
    return true;
  });
  const occupied = new Set(ordered.map((t) => t.window));
  const unused = userWindows.filter((w) => !occupied.has(w));
  const uncertain = assistant.dropped || visible.some(t => t.partial || (activity && !t.window));
  return { turns: visible, unused, timed: Boolean(activity), uncertain,
    text: sanitized.text, suppressed: sanitized.suppressed };
}

function completeTranscript(timeline, callerEvidence, references = {}) {
  const raw = clean(callerEvidence);
  const evidence = raw.length <= 50000 && !/(?:^|\s)(?:Assi|Assistant|User|Speaker\s*\d*)\s*:/iu.test(raw) ? raw : '';
  const unused = new Set(timeline.unused);
  const { turns, uncertain, unmatched } = compareCallerEvidence(timeline.turns, evidence);
  const users = turns.filter((turn) => turn.role === 'user');
  let review = timeline.uncertain || uncertain;
  // A brief noise burst cannot support a whole sentence absent from the
  // isolated track. Keep the time slot; do not turn it into a customer request.
  if (timeline.timed && evidence) {
    const words = new Set(normalizeTranscriptComparison(evidence).split(' '));
    for (const [i, turn] of turns.entries()) {
      if (turn.role !== 'user' || turn.text.length < 32) continue;
      const duration = turn.window ? turn.window.endMs - turn.window.startMs : 0;
      if (duration >= 800 || turn.text.length <= 16 + duration / 30) continue;
      const terms = normalizeTranscriptComparison(turn.text).split(' ').filter(w => w.length >= 4);
      if (terms.length >= 3 && !terms.some(w => words.has(w))) {
        turns[i] = { ...turn, text: '[неразборчиво]' };
        review = true;
      }
    }
  }
  let recovered = 0;
  const missing = users.length || !evidence ? unmatched : [{ afterUserIndex: -1, text: evidence }];
  for (const { afterUserIndex, text } of missing) {
    const before = users[afterUserIndex]?.endMs ?? 0;
    const after = users[afterUserIndex + 1]?.startMs ?? Infinity;
    const slots = [...unused].filter(w => w.startMs >= before && w.endMs <= after);
    const phrase = clean(text);
    // Audio without a matching timestamp is not permission to guess a slot.
    if (slots.length !== 1 || !phrase || phrase.length > 20 + (slots[0].endMs - slots[0].startMs) / 30) {
      review = true;
      if (!users.length && (!timeline.timed || slots.length > 1) && phrase) {
        const check = sanitizeRealtimeTranscript([...turns.map(line), 'User: ' + phrase].join('\n'), references);
        if (!check.suppressed.length) {
          turns.push({ role: 'user', text: '[без точной привязки ко времени] ' + phrase, startMs: Infinity });
        }
      }
      continue;
    }
    const candidate = { ...slots[0], role: 'user', text: phrase };
    const check = sanitizeRealtimeTranscript([...turns, candidate].sort(chronological).map(line).join('\n'), references);
    if (check.suppressed.length) continue;
    turns.push(candidate);
    unused.delete(slots[0]);
    recovered++;
    review = true;
  }
  turns.sort(chronological);
  return { text: turns.map(line).join('\n'), uncertain: review, recovered };
}

module.exports = { anchorTranscript, completeTranscript };
