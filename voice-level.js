'use strict';

const FULL_SCALE = 32_768;
const MAX_GAIN_DB = 6;
const MIN_MEASURED_SPEECH_MS = 200;
const KNEE = FULL_SCALE * 10 ** (-3 / 20);
const CEILING = FULL_SCALE * 10 ** (-1 / 20);

function checkPcm16(pcm) {
  if (!Buffer.isBuffer(pcm) || pcm.length % 2 !== 0) {
    throw new TypeError('Expected complete PCM16LE samples');
  }
}

function toDbfs(amplitude) {
  return amplitude === 0 ? null : 20 * Math.log10(amplitude / FULL_SCALE);
}

function measureSpeechLevel(pcm, sampleRate = 8000) {
  checkPcm16(pcm);
  if (!Number.isSafeInteger(sampleRate) || sampleRate < 1_000 || sampleRate > 192_000) {
    throw new RangeError('Invalid PCM sample rate');
  }

  const sampleCount = pcm.length / 2;
  const windowSamples = Math.round(sampleRate * 0.04);
  const windows = [];
  let maxPower = 0;
  let peak = 0;
  let clippedSamples = 0;
  for (let start = 0; start < sampleCount; start += windowSamples) {
    const end = Math.min(start + windowSamples, sampleCount);
    let energy = 0;
    for (let i = start; i < end; i++) {
      const sample = pcm.readInt16LE(i * 2);
      const magnitude = Math.abs(sample);
      energy += sample * sample;
      peak = Math.max(peak, magnitude);
      if (magnitude >= 32_767) clippedSamples += 1;
    }
    const count = end - start;
    const power = energy / count;
    windows.push({ energy, count, power });
    if (count >= windowSamples / 2) maxPower = Math.max(maxPower, power);
  }

  // Gate out pauses and low-level noise before measuring active speech.
  const gate = Math.max(FULL_SCALE ** 2 * 10 ** (-50 / 10), maxPower * 10 ** (-24 / 10));
  let activeSamples = 0;
  let activeEnergy = 0;
  for (const { energy, count, power } of windows) {
    if (power < gate) continue;
    activeSamples += count;
    activeEnergy += energy;
  }
  return {
    speechDbfs: activeSamples > 0 ? toDbfs(Math.sqrt(activeEnergy / activeSamples)) : null,
    peakDbfs: toDbfs(peak),
    activeMs: activeSamples * 1000 / sampleRate,
    durationMs: sampleCount * 1000 / sampleRate,
    clippedSamples,
  };
}

function calculateVoiceGainDb(level, { targetDbfs = -20, maxGainDb = MAX_GAIN_DB } = {}) {
  if (!Number.isFinite(targetDbfs) || targetDbfs >= 0 || !Number.isFinite(maxGainDb)
    || maxGainDb < 0 || maxGainDb > MAX_GAIN_DB) {
    throw new RangeError('Invalid voice gain calibration bounds');
  }
  if (!Number.isFinite(level?.speechDbfs) || !Number.isFinite(level?.activeMs)
    || level.activeMs < MIN_MEASURED_SPEECH_MS) return 0;
  const gain = Math.max(-maxGainDb, Math.min(maxGainDb, targetDbfs - level.speechDbfs));
  return Number(gain.toFixed(2));
}

function createVoiceLeveler(gainDb = 0) {
  if (!Number.isFinite(gainDb) || Math.abs(gainDb) > MAX_GAIN_DB) {
    throw new RangeError('Voice gain must be within +/-6 dB');
  }
  const gain = 10 ** (gainDb / 20);
  const room = CEILING - KNEE;
  return (pcm) => {
    checkPcm16(pcm);
    const out = Buffer.allocUnsafe(pcm.length);
    for (let i = 0; i < pcm.length; i += 2) {
      const sample = pcm.readInt16LE(i) * gain;
      const magnitude = Math.abs(sample);
      const over = magnitude - KNEE;
      // A smooth, memoryless peak guard cannot pump, delay, or depend on chunk boundaries.
      const guarded = over > 0 ? KNEE + room * over / (room + over) : magnitude;
      out.writeInt16LE(Math.sign(sample) * Math.round(guarded), i);
    }
    return out;
  };
}

module.exports = { measureSpeechLevel, calculateVoiceGainDb, createVoiceLeveler };
