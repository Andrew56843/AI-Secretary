'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { getSpeechActivity } = require('../voice-activity');

function stereo(durationMs, user = [], assistant = []) {
  const wav = Buffer.alloc(44 + durationMs * 32);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (const [channel, spans] of [user, assistant].entries()) {
    for (const [start, end, magnitude = 1200] of spans) {
      for (let i = start * 8; i < end * 8; i++) {
        wav.writeInt16LE(i % 16 < 8 ? magnitude : -magnitude, 44 + i * 4 + channel * 2);
      }
    }
  }
  return wav;
}

test('preserves independent overlapping speech and short confirmations on the caller channel', () => {
  const wav = stereo(2600, [[200, 400, 350], [1600, 1740, 350]], [[0, 300, 18000], [920, 1400, 18000]]);
  const initial = Buffer.from(wav);
  assert.deepEqual(getSpeechActivity(wav), {
    user: [{ startMs: 200, endMs: 400 }, { startMs: 1600, endMs: 1740 }],
    assistant: [{ startMs: 0, endMs: 300 }, { startMs: 920, endMs: 1400 }],
    durationMs: 2600,
  });
  assert.deepEqual(wav, initial);
});

test('bounds the per-channel gate and ignores low noise and isolated impulses', () => {
  const wav = stereo(4000,
    [[0, 500, 140], [1100, 1120, 32000], [2000, 2180, 350], [3300, 3340, 1000]],
    [[0, 500, 350], [2400, 2800, 25000], [3400, 3600, 600]]);
  assert.deepEqual(getSpeechActivity(wav), {
    user: [{ startMs: 2000, endMs: 2180 }],
    assistant: [{ startMs: 2400, endMs: 2800 }, { startMs: 3400, endMs: 3600 }],
    durationMs: 4000,
  });
});

test('bridges 320 ms but not 340 ms of silence; never extends a partial frame past the recording', () => {
  const wav = stereo(907.125, [[0, 80], [400, 480], [820, 907.125]], [[840, 907.125]]);
  assert.deepEqual(getSpeechActivity(wav), {
    user: [{ startMs: 0, endMs: 480 }, { startMs: 820, endMs: 907.125 }],
    assistant: [{ startMs: 840, endMs: 907.125 }],
    durationMs: 907.125,
  });
});

test('valid silence differs from missing, wrong-format or unfinished recordings', () => {
  assert.deepEqual(getSpeechActivity(stereo(200)), { user: [], assistant: [], durationMs: 200 });
  for (const wav of [null, undefined, 'file', Buffer.alloc(12), stereo(0), stereo(200).subarray(0, -4)]) {
    assert.equal(getSpeechActivity(wav), null);
  }
  for (const offset of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const wav = stereo(200);
    wav[offset] ^= 1;
    assert.equal(getSpeechActivity(wav), null, 'header byte ' + offset);
  }
});
