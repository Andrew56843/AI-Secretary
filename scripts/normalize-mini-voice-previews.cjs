'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { measureSpeechLevel, calculateVoiceGainDb, createVoiceLeveler } = require('../voice-level');

const ROOT = path.resolve(__dirname, '..');
const RELATIVE_OUTPUT = 'apps/web/public/voice-previews';
const OUTPUT = path.join(ROOT, RELATIVE_OUTPUT);
const SOURCE_COMMIT = '1eb909c4a7c3d2a74e028effa9dcb4f16e87dba3';
const VOICES = ['alloy', 'ash', 'ballad', 'cedar', 'coral', 'echo', 'marin', 'sage', 'shimmer', 'verse'];
const SAMPLE_RATE = 24_000;
const TARGET_DBFS = -24;
const SETTINGS = { cwd: ROOT, windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 15_000 };

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function ffmpeg(args, input) {
  return execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], { ...SETTINGS, input });
}

function decode(mp3) {
  return ffmpeg(['-i', 'pipe:0', '-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', 'pipe:1'], mp3);
}

function levels(pcm) {
  return measureSpeechLevel(pcm, SAMPLE_RATE);
}

function verify(directory) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'mini-levels.json'), 'utf8'));
  assert.equal(manifest.sourceCommit, SOURCE_COMMIT);
  assert.equal(manifest.activeSpeechTargetDbfs, TARGET_DBFS);
  assert.deepEqual(manifest.previews.map(({ voice }) => voice), VOICES);
  const activeLevels = [];
  for (const preview of manifest.previews) {
    const bytes = fs.readFileSync(path.join(directory, `${preview.voice}.mp3`));
    assert.equal(sha256(bytes), preview.sha256, `Hash mismatch: ${preview.voice}`);
    const measured = levels(decode(bytes));
    assert.ok(Number.isFinite(measured.speechDbfs) && measured.activeMs >= 200, 'Empty or silent preview');
    assert.ok(measured.peakDbfs <= -1 && measured.clippedSamples === 0, 'Preview is too close to clipping');
    // Re-encoding MP3 can add a frame of encoder delay or padding.
    assert.ok(Math.abs(measured.durationMs - preview.before.durationMs) <= 75, 'Unexpected duration change');
    assert.ok(Math.abs(measured.speechDbfs - preview.after.speechDbfs) < 0.1, 'Measured level differs from manifest');
    activeLevels.push(measured.speechDbfs);
  }
  const spread = Math.max(...activeLevels) - Math.min(...activeLevels);
  assert.ok(spread <= 2, 'Mini preview active speech spread exceeds 2 dB');
  return { previews: manifest.previews.length, spreadDb: Number(spread.toFixed(2)), manifest };
}

function normalize() {
  // Immutable originals ensure repeat runs never amplify or recompress prior outputs.
  const previousManifestPath = path.join(OUTPUT, 'mini-levels.json');
  const previous = fs.existsSync(previousManifestPath) ? verify(OUTPUT).manifest : null;
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'callsec-mini-levels-'));
  try {
    const previews = VOICES.map((voice) => {
      const fileName = `${voice}.mp3`;
      const original = execFileSync('git', ['show', `${SOURCE_COMMIT}:${RELATIVE_OUTPUT}/${fileName}`], SETTINGS);
      const sourceSha256 = sha256(original);
      const currentHash = sha256(fs.readFileSync(path.join(OUTPUT, fileName)));
      assert.ok(currentHash === sourceSha256 || currentHash === previous?.previews.find((item) => item.voice === voice)?.sha256,
        `Refusing to overwrite a changed preview: ${voice}`);
      const pcm = decode(original);
      const before = levels(pcm);
      const appliedGainDb = calculateVoiceGainDb(before, { targetDbfs: TARGET_DBFS });
      const leveled = createVoiceLeveler(appliedGainDb)(pcm);
      const encodedPath = path.join(staging, fileName);
      ffmpeg(['-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1', '-i', 'pipe:0', '-c:a', 'libmp3lame',
        '-b:a', '128k', '-map_metadata', '-1', encodedPath], leveled);
      const encoded = fs.readFileSync(encodedPath);
      return { voice, sourceSha256, sha256: sha256(encoded), appliedGainDb, before, after: levels(decode(encoded)) };
    });
    const manifest = { sourceCommit: SOURCE_COMMIT, sampleRate: SAMPLE_RATE, channels: 1, activeSpeechTargetDbfs: TARGET_DBFS, previews };
    fs.writeFileSync(path.join(staging, 'mini-levels.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    verify(staging);
    for (const name of [...VOICES.map((voice) => `${voice}.mp3`), 'mini-levels.json']) {
      fs.copyFileSync(path.join(staging, name), path.join(OUTPUT, name));
    }
  } finally {
    // These are the only files the script creates in its freshly made staging directory.
    for (const name of [...VOICES.map((voice) => `${voice}.mp3`), 'mini-levels.json']) {
      fs.rmSync(path.join(staging, name), { force: true });
    }
    fs.rmdirSync(staging);
  }
}

if (process.argv[2] === '--write') normalize();
else if (process.argv.length > 2 && process.argv[2] !== '--validate') {
  throw new Error('Use --write to regenerate from the originals, or --validate to check the published previews');
}
const { previews, spreadDb } = verify(OUTPUT);
console.log(`Verified ${previews} Mini previews; active speech spread ${spreadDb} dB`);
