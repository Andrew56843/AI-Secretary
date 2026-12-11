'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { measureSpeechLevel, calculateVoiceGainDb, createVoiceLeveler } = require('../voice-level');

function pcm16(samples) {
  const buffer = Buffer.alloc(samples.length * 2);
  samples.forEach((sample, index) => buffer.writeInt16LE(sample, index * 2));
  return buffer;
}

function tone(amplitude, durationMs = 400, sampleRate = 8000) {
  return pcm16(Array.from({ length: sampleRate * durationMs / 1000 }, (_, index) =>
    Math.round(amplitude * Math.sin(2 * Math.PI * 400 * index / sampleRate))));
}

test('speech measurement excludes pauses and low-level noise', () => {
  const phrase = tone(2500);
  const quiet = tone(50, 200);
  const joined = Buffer.concat([quiet, phrase, Buffer.alloc(3200), phrase, quiet]);
  const speech = measureSpeechLevel(phrase);
  const mixed = measureSpeechLevel(joined);
  assert.equal(mixed.speechDbfs, speech.speechDbfs);
  assert.equal(mixed.peakDbfs, speech.peakDbfs);
  assert.equal(mixed.activeMs, 800);
  assert.equal(mixed.durationMs, 1400);
});

test('silent and sub-200ms samples are not amplified by calibration', () => {
  for (const silence of [Buffer.alloc(0), Buffer.alloc(6400)]) {
    const level = measureSpeechLevel(silence);
    assert.equal(level.speechDbfs, null);
    assert.equal(level.peakDbfs, null);
    assert.equal(level.activeMs, 0);
    assert.equal(calculateVoiceGainDb(level), 0);
  }
  assert.equal(calculateVoiceGainDb(measureSpeechLevel(tone(1500, 120))), 0);
  assert.equal(calculateVoiceGainDb({ speechDbfs: -25, activeMs: NaN }), 0);
});

test('gain calibration moves valid speech to its target within the configured cap', () => {
  const input = tone(3000);
  const gainDb = calculateVoiceGainDb(measureSpeechLevel(input), { targetDbfs: -23 });
  const output = createVoiceLeveler(gainDb)(input);
  assert.ok(Math.abs(measureSpeechLevel(output).speechDbfs + 23) < 0.02);
  assert.equal(calculateVoiceGainDb({ speechDbfs: -40, activeMs: 400 }), 6);
  assert.equal(calculateVoiceGainDb({ speechDbfs: -9, activeMs: 400 }), -6);
  assert.equal(calculateVoiceGainDb({ speechDbfs: -40, activeMs: 400 }, { maxGainDb: 3 }), 3);
});

test('leveling does not change timing, silence, or ordinary unity-gain audio', () => {
  const input = tone(3000);
  const original = Buffer.from(input);
  assert.deepEqual(createVoiceLeveler(0)(input), input);
  assert.deepEqual(createVoiceLeveler(6)(Buffer.alloc(1000)), Buffer.alloc(1000));
  assert.deepEqual(createVoiceLeveler(6)(Buffer.alloc(0)), Buffer.alloc(0));
  assert.equal(createVoiceLeveler(6)(input).length, input.length);
  assert.deepEqual(input, original);
});

test('soft peak guard preserves signs and never exceeds -1 dBFS', () => {
  const samples = [0, 1000, 14000, 16000, 20000, 24000, 30000, 32767];
  const input = pcm16([...samples, ...samples.map((sample) => -sample), -32768]);
  const apply = createVoiceLeveler(6);
  const output = apply(input);
  const read = (index) => output.readInt16LE(index * 2);
  assert.equal(read(1), Math.round(1000 * 10 ** (6 / 20)));
  for (let i = 1; i < samples.length; i++) {
    assert.ok(read(i) > read(i - 1), 'guard should not hard-clip loud peaks');
    assert.equal(read(i), -read(samples.length + i));
  }
  const level = measureSpeechLevel(output);
  assert.ok(level.peakDbfs <= -1);
  assert.equal(level.clippedSamples, 0);
  assert.equal(measureSpeechLevel(input).clippedSamples, 3);
  assert.deepEqual(Buffer.concat([apply(input.subarray(0, 10)), apply(input.subarray(10))]), output);
});

test('rejects invalid PCM framing, sample rates and gain bounds', () => {
  assert.throws(() => measureSpeechLevel(Uint8Array.of(0, 0)), /PCM16LE/);
  assert.throws(() => measureSpeechLevel(Buffer.from([0])), /PCM16LE/);
  assert.throws(() => measureSpeechLevel(Buffer.alloc(0), 0), /sample rate/);
  assert.throws(() => createVoiceLeveler(7), /gain/);
  assert.throws(() => createVoiceLeveler(NaN), /gain/);
  assert.throws(() => createVoiceLeveler()(Buffer.from([0])), /PCM16LE/);
  assert.throws(() => calculateVoiceGainDb({}, { maxGainDb: -1 }), /bounds/);
  assert.throws(() => calculateVoiceGainDb({}, { targetDbfs: 0 }), /bounds/);
  assert.throws(() => calculateVoiceGainDb({}, { maxGainDb: 7 }), /bounds/);
});
