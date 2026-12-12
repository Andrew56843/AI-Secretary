'use strict';

const HEADER_BYTES = 44;
const SAMPLE_BYTES = 4; // Two interleaved signed PCM16 samples.
const SAMPLES_PER_MS = 8;
const FRAME_MS = 20;
const FRAME_BYTES = FRAME_MS * SAMPLES_PER_MS * SAMPLE_BYTES;

function intervals(levels, durationMs) {
  // Calibrate each channel separately. A single loud click must not hide a quiet answer.
  const sorted = levels.slice().sort();
  const rank = (sorted.length - 1) * 0.985;
  const low = Math.floor(rank);
  const loud = sorted[low] + (sorted[Math.ceil(rank)] - sorted[low]) * (rank - low);
  const gate = Math.max(-43, Math.min(-36, loud - 24));
  const spans = [];
  let first = 0;
  let last = -Infinity;
  let hits = 0;

  function flush() {
    if (hits < 3) return;
    spans.push({ startMs: first * FRAME_MS, endMs: Math.min(durationMs, (last + 1) * FRAME_MS) });
  }

  for (let i = 0; i < levels.length; i++) {
    if (levels[i] <= gate) continue;
    if (i - last > 17) {
      flush();
      first = i;
      hits = 0;
    }
    last = i;
    hits++;
  }
  flush();
  return spans;
}

// Only the finalized talk_8k_stereo.wav format written by server.js. Missing
// evidence (null) is different from silence ([]). Energy alone is not proof of words.
function getSpeechActivity(wav) {
  if (!Buffer.isBuffer(wav) || wav.length <= HEADER_BYTES || wav.length % SAMPLE_BYTES !== 0
    || wav.toString('latin1', 0, 4) !== 'RIFF' || wav.readUInt32LE(4) !== wav.length - 8
    || wav.toString('latin1', 8, 16) !== 'WAVEfmt ' || wav.readUInt32LE(16) !== 16
    || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 2
    || wav.readUInt32LE(24) !== 8000 || wav.readUInt32LE(28) !== 32000
    || wav.readUInt16LE(32) !== SAMPLE_BYTES || wav.readUInt16LE(34) !== 16
    || wav.toString('latin1', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - HEADER_BYTES) {
    return null;
  }

  const length = wav.length - HEADER_BYTES;
  const durationMs = length / SAMPLE_BYTES / SAMPLES_PER_MS;
  const user = new Float64Array(Math.ceil(length / FRAME_BYTES));
  const assistant = new Float64Array(user.length);
  for (let frame = 0; frame < user.length; frame++) {
    const start = HEADER_BYTES + frame * FRAME_BYTES;
    const end = Math.min(start + FRAME_BYTES, wav.length);
    let left = 0;
    let right = 0;
    for (let offset = start; offset < end; offset += SAMPLE_BYTES) {
      const a = wav.readInt16LE(offset);
      const b = wav.readInt16LE(offset + 2);
      left += a * a;
      right += b * b;
    }
    const fullPower = (end - start) / SAMPLE_BYTES * 32768 ** 2;
    user[frame] = 10 * Math.log10(Math.max(1e-16, left / fullPower));
    assistant[frame] = 10 * Math.log10(Math.max(1e-16, right / fullPower));
  }
  return { user: intervals(user, durationMs), assistant: intervals(assistant, durationMs), durationMs };
}

module.exports = { getSpeechActivity };
