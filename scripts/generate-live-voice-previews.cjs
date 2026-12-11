'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { voices } = require('../packages/voice-catalog.json');
const { measureSpeechLevel, calculateVoiceGainDb } = require('../voice-level');

const ROOT = path.resolve(__dirname, '..');
const OUTPUT = path.join(ROOT, 'apps/web/public/voice-previews/live-1.1');
const PHONE_GAINS = path.join(ROOT, 'packages/voice-phone-gain.json');
const MODEL = 'gpt-live-1.1';
const PHRASE = '\u0417\u0434\u0440\u0430\u0432\u0441\u0442\u0432\u0443\u0439\u0442\u0435! \u042f \u0432\u0430\u0448 \u0418\u0418-\u0441\u0435\u043a\u0440\u0435\u0442\u0430\u0440\u044c. \u0427\u0435\u043c \u043c\u043e\u0433\u0443 \u043f\u043e\u043c\u043e\u0447\u044c?';
const VOICES = voices.map(({ id }) => id);
const RATE = 24000;
const PREVIEW_TARGET_DBFS = -23;
const PHONE_TARGET_DBFS = -24;

function normalized(text) {
  return String(text).toLowerCase().replace(/\u0451/g, '\u0435').replace(/[^\p{L}\p{N}]/gu, '');
}

function sha256(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function pcmStats(pcm) {
  if (!pcm.length || pcm.length % 2) throw new Error('Invalid PCM framing');
  let squareSum = 0;
  let peak = 0;
  let clipped = 0;
  for (let i = 0; i < pcm.length; i += 2) {
    const sample = Math.abs(pcm.readInt16LE(i));
    peak = Math.max(peak, sample);
    squareSum += sample * sample;
    if (sample >= 32760) clipped++;
  }
  const rms = Math.sqrt(squareSum / (pcm.length / 2));
  return {
    durationSeconds: pcm.length / (RATE * 2),
    rmsDbfs: Number((20 * Math.log10(rms / 32768)).toFixed(2)),
    peakDbfs: Number((20 * Math.log10(peak / 32768)).toFixed(2)),
    clippedFraction: clipped / (pcm.length / 2),
  };
}

function trimSilence(pcm) {
  const windowSamples = 240;
  let first = -1;
  let last = -1;
  for (let start = 0; start < pcm.length / 2; start += windowSamples) {
    let energy = 0;
    const end = Math.min(start + windowSamples, pcm.length / 2);
    for (let i = start; i < end; i++) energy += pcm.readInt16LE(i * 2) ** 2;
    if (Math.sqrt(energy / (end - start)) > 80) {
      if (first < 0) first = start;
      last = end;
    }
  }
  if (first < 0) throw new Error('Preview is silent');
  const start = Math.max(0, first - RATE / 10) * 2;
  const end = Math.min(pcm.length / 2, last + RATE / 10) * 2;
  return { pcm: pcm.subarray(start, end), leadingTrimSeconds: start / (RATE * 2), trailingTrimSeconds: (pcm.length - end) / (RATE * 2) };
}

// Serialized into the existing API container; credentials never leave its environment.
async function captureLive(request) {
  const { createRequire } = require('node:module');
  const Module = require('node:module');
  const appRequire = createRequire(request.moduleRoot || '/app/package.json');
  const { SocksProxyAgent } = appRequire('socks-proxy-agent');
  const { HttpsProxyAgent } = appRequire('https-proxy-agent');
  const WebSocket = appRequire('ws');
  const apiKey = process.env.OPENAI_API_KEY;
  const proxyUrl = process.env.OPENAI_PROXY_URL || process.env.SOCKS_PROXY_URL;
  if (!apiKey || !proxyUrl) throw new Error('Configured API key and proxy are required');
  const proxyProtocol = new URL(proxyUrl).protocol;
  if (!['socks:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:', 'http:', 'https:'].includes(proxyProtocol)) {
    throw new Error('Unsupported proxy protocol');
  }
  const proxyAgent = proxyProtocol.startsWith('socks') ? new SocksProxyAgent(proxyUrl) : new HttpsProxyAgent(proxyUrl);
  const adapter = new Module(pathForModule(request.moduleRoot || '/app/package.json'));
  adapter.filename = pathForModule(request.moduleRoot || '/app/package.json');
  adapter.paths = Module._nodeModulePaths(require('node:path').dirname(adapter.filename));
  adapter._compile(request.adapterSource, adapter.filename);
  const { createLiveVoiceSession } = adapter.exports;
  const chunks = [];
  let transcript = '';
  let lastSpeechAt = 0;
  let transcriptEndMs = 0;
  let readyAt = 0;
  let confirmed;
  let terminalUsage;
  let sessionError;
  let closeResult;
  const normalize = (text) => String(text).toLowerCase().replace(/\u0451/g, '\u0435').replace(/[^\p{L}\p{N}]/gu, '');
  const session = createLiveVoiceSession({
    apiKey, proxyAgent, voice: request.voice,
    greetingText: request.phrase,
    instructions: 'Speak only the exact requested Russian greeting once, naturally and clearly. Do not add any words. Then remain silent and listen.',
    startHandshakeTimeout: 20000,
    gracefulCloseTimeout: 15000,
    webSocketFactory(url, config) {
      const socket = new WebSocket(url, config);
      socket.on('message', (raw, binary) => {
        if (binary) return;
        try {
          const event = JSON.parse(raw.toString());
          if (event.type === 'session.closed') terminalUsage = event.usage;
        } catch { /* The adapter rejects malformed events. */ }
      });
      return socket;
    },
    onReady(value) {
      confirmed = { model: value.model, voice: value.audio?.output?.voice };
      readyAt = Date.now();
      if (confirmed.model !== request.model || confirmed.voice !== request.voice) {
        sessionError = 'Live did not confirm the requested model and voice';
        return false;
      }
    },
    onAudio(chunk) {
      chunks.push(Buffer.from(chunk));
      let energy = 0;
      for (let i = 0; i < chunk.length; i += 2) energy += chunk.readInt16LE(i) ** 2;
      if (Math.sqrt(energy / (chunk.length / 2)) > 80) lastSpeechAt = Date.now();
      if (chunks.reduce((total, item) => total + item.length, 0) > 24 * 48000) return false;
    },
    onTranscript(fragment) {
      if (fragment.role !== 'assistant') return;
      transcript += fragment.text;
      transcriptEndMs = Math.max(transcriptEndMs, fragment.endMs);
    },
    onError(error) { sessionError = error.code || 'live_capture_failed'; },
    onClose(value) { closeResult = value; },
  });
  try {
    await session.start();
    const deadline = readyAt + 22000;
    while (Date.now() < deadline) {
      if (sessionError) throw new Error(sessionError);
      if (closeResult) throw new Error('Live closed before the greeting completed');
      const complete = normalize(transcript) === normalize(request.phrase);
      if (complete && lastSpeechAt && Date.now() - lastSpeechAt >= 700 && Date.now() - readyAt >= transcriptEndMs + 300) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (normalize(transcript) !== normalize(request.phrase)) throw new Error('Live greeting transcript did not match exactly');
    if (Date.now() >= deadline) throw new Error('Live greeting did not finish in time');
    const closed = await session.close();
    if (!closed.expected || closed.reason !== 'close_requested' || !terminalUsage || sessionError) {
      throw new Error('Live did not finalize cleanly with usage');
    }
    return { confirmed, transcript, transcriptEndMs, capturedAt: new Date().toISOString(), adapterSha256: request.adapterSha256, usage: terminalUsage, closed, pcm: Buffer.concat(chunks).toString('base64') };
  } catch (error) {
    error.captureDiagnostics = { confirmed, transcript: transcript.slice(0, 200), transcriptEndMs, audioBytes: chunks.reduce((total, item) => total + item.length, 0), sessionError };
    throw error;
  } finally {
    await session.close();
    proxyAgent.destroy();
  }

  function pathForModule(moduleRoot) {
    return require('node:path').join(require('node:path').dirname(moduleRoot), 'live-voice-preview.cjs');
  }
}

function remoteCapture(request, args) {
  const input = `(${captureLive.toString()})(${JSON.stringify(request)}).then(value => process.stdout.write(JSON.stringify(value))).catch(error => { const known = ['Live greeting transcript did not match exactly', 'Live greeting did not finish in time', 'Live did not finalize cleanly with usage', 'Live closed before the greeting completed', 'Configured API key and proxy are required']; const reason = known.includes(error.message) || /^[a-z0-9_]{1,60}$/.test(error.message) ? error.message : 'capture_failed'; process.stdout.write(JSON.stringify({captureFailure: reason, diagnostics: error.captureDiagnostics})); });`;
  const sshArgs = ['-batch', '-hostkey', args['ssh-host-key'], '-pwfile', args['ssh-password-file'], `root@${args['ssh-host']}`,
    `docker exec -i ${args.container || 'callsec-api-1'} node`];
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(args.container || 'callsec-api-1')) throw new Error('Invalid container name');
  const output = execFileSync(args.plink || 'C:\\Program Files\\PuTTY\\plink.exe', sshArgs, {
    input, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 65000,
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  const result = JSON.parse(output);
  if (result.captureFailure) {
    console.error(JSON.stringify({ captureFailure: result.captureFailure, diagnostics: result.diagnostics }));
    throw new Error('Remote capture failed');
  }
  return result;
}

function ffmpeg(args, input) {
  return execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], {
    input, maxBuffer: 8 * 1024 * 1024, timeout: 15000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function validateAudio(pcm) {
  const stats = pcmStats(pcm);
  if (stats.durationSeconds < 2 || stats.durationSeconds > 8) throw new Error('Preview duration must be 2-8 seconds');
  if (stats.rmsDbfs < -35 || stats.rmsDbfs > -10 || stats.clippedFraction > 0.001) throw new Error('Preview audio level is outside the safe range');
  return stats;
}

function validateOutput(directory = OUTPUT) {
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  if (manifest.model !== MODEL || manifest.phrase !== PHRASE || manifest.previews.length !== VOICES.length) throw new Error('Invalid preview manifest');
  const levels = [];
  const hashes = new Set();
  for (const voice of VOICES) {
    const preview = manifest.previews.find((item) => item.voice === voice);
    if (!preview || preview.confirmedVoice !== voice || preview.confirmedModel !== MODEL || normalized(preview.transcript) !== normalized(PHRASE) || preview.sessionFinalized !== true || !preview.usage) throw new Error('Invalid voice provenance');
    const mp3 = fs.readFileSync(path.join(directory, `${voice}.mp3`));
    if (sha256(mp3) !== preview.sha256) throw new Error('MP3 hash mismatch');
    hashes.add(preview.sha256);
    const decoded = ffmpeg(['-i', 'pipe:0', '-f', 's16le', '-ar', String(RATE), '-ac', '1', 'pipe:1'], mp3);
    const stats = validateAudio(decoded);
    const level = measureSpeechLevel(decoded, RATE);
    if (!Number.isFinite(level.speechDbfs) || !Number.isFinite(preview.phoneGainDb) || Math.abs(preview.phoneGainDb) > 6) throw new Error('Invalid voice calibration');
    levels.push(level.speechDbfs);
    console.log(`${voice}: ${stats.durationSeconds.toFixed(2)}s, ${level.speechDbfs.toFixed(2)} dBFS speech, verified`);
  }
  if (hashes.size !== VOICES.length) throw new Error('Duplicate voice preview recordings');
  if (Math.max(...levels) - Math.min(...levels) > 3) throw new Error('Preview loudness varies by more than 3 dB');
  return manifest;
}

function validatePublishedOutput() {
  const manifest = validateOutput();
  const gains = JSON.parse(fs.readFileSync(PHONE_GAINS, 'utf8'));
  if (Object.keys(gains).length !== VOICES.length || manifest.previews.some((preview) => gains[preview.voice] !== preview.phoneGainDb)) {
    throw new Error('Phone gain data does not match the verified Live captures');
  }
}

async function main() {
  const args = {};
  for (let i = 2; i < process.argv.length; i++) {
    const name = process.argv[i].replace(/^--/, '');
    args[name] = process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[++i] : true;
  }
  if (args.validate) return validatePublishedOutput();
  if (!args.generate) {
    console.log('Paid Live generation: node scripts/generate-live-voice-previews.cjs --generate [--ssh-host HOST --ssh-host-key FINGERPRINT --ssh-password-file PRIVATE_FILE --container callsec-api-1]');
    console.log('Cache PCM privately for re-encoding: --private-runtime PRIVATE_DIRECTORY --reuse-captures. Capture one voice without publishing: --capture-only VOICE.');
    console.log('Re-encode cached captures without any API request: --generate --reuse-only --private-runtime PRIVATE_DIRECTORY');
    console.log('Validate existing assets: node scripts/generate-live-voice-previews.cjs --validate');
    return;
  }
  if (args['ssh-host'] && (!args['ssh-host-key'] || !args['ssh-password-file'])) throw new Error('SSH host key and private password file are required');
  const adapterSource = execFileSync('git', ['show', 'HEAD:live-voice.js'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  const adapterSha256 = sha256(adapterSource);
  const previousManifest = JSON.parse(fs.readFileSync(path.join(OUTPUT, 'manifest.json'), 'utf8'));
  const previousPreviews = new Map(previousManifest.previews.map((preview) => [preview.voice, preview]));
  const selectedVoices = args['capture-only'] ? [args['capture-only']] : VOICES;
  if (selectedVoices.some((voice) => !VOICES.includes(voice))) throw new Error('Unsupported voice');
  const runtime = args['private-runtime'] ? path.resolve(args['private-runtime']) : fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'callsec-live-previews-'));
  const relativeRuntime = path.relative(ROOT, runtime);
  if (!relativeRuntime || (!relativeRuntime.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeRuntime))) throw new Error('Capture cache must be outside the repository');
  fs.mkdirSync(runtime, { recursive: true });
  const staging = fs.mkdtempSync(path.join(runtime, 'staging-'));
  const { createDownsampler24kTo8k } = require('../audio-resampling');
  const manifest = { model: MODEL, phrase: PHRASE, audioFormat: { sampleRate: RATE, sourceSampleRate: RATE, phoneBandSampleRate: 8000, channels: 1, encoding: 'mp3', bitrate: 64000 }, processing: 'Phone-band resampling, edge-only silence trim, active-speech RMS normalization and peak limiting. No pitch or speed changes.', previewTargetSpeechDbfs: PREVIEW_TARGET_DBFS, phoneTargetSpeechDbfs: PHONE_TARGET_DBFS, adapterSha256, downsamplerSha256: sha256(fs.readFileSync(path.join(ROOT, 'audio-resampling.js'))), generatedAt: new Date().toISOString(), previews: [] };
  for (const voice of selectedVoices) {
    console.log(`Capturing ${voice} with ${MODEL}...`);
    const request = { model: MODEL, phrase: PHRASE, voice, adapterSource, adapterSha256, ...(!args['ssh-host'] ? { moduleRoot: path.join(ROOT, 'package.json') } : {}) };
    const cachePath = path.join(runtime, `${voice}.json`);
    if (args['reuse-only'] && !fs.existsSync(cachePath)) throw new Error('Required cached capture is missing');
    let result;
    if ((args['reuse-captures'] || args['reuse-only']) && fs.existsSync(cachePath)) {
      result = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    } else {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          result = args['ssh-host'] ? remoteCapture(request, args) : await captureLive(request);
          break;
        } catch (error) {
          console.error(`${voice}: capture attempt ${attempt + 1} failed`);
          if (attempt === 1) throw error;
        }
      }
    }
    const raw = Buffer.from(result.pcm, 'base64');
    const previous = previousPreviews.get(voice);
    const sourcePcmSha256 = sha256(raw);
    const recognizedCapture = result.adapterSha256 === adapterSha256 || (previous?.sourcePcmSha256 === sourcePcmSha256 && result.adapterSha256 === (previous.adapterSha256 || previousManifest.adapterSha256));
    if (!recognizedCapture || result.confirmed?.model !== MODEL || result.confirmed?.voice !== voice || normalized(result.transcript) !== normalized(PHRASE) || !result.closed?.expected || !result.usage) throw new Error('Cached capture provenance does not match');
    result.capturedAt ||= fs.existsSync(cachePath) ? fs.statSync(cachePath).mtime.toISOString() : new Date().toISOString();
    fs.writeFileSync(cachePath, JSON.stringify(result));
    const trimmed = trimSilence(raw);
    validateAudio(trimmed.pcm);
    const phoneBand = createDownsampler24kTo8k()(trimmed.pcm);
    const sourceLevel = measureSpeechLevel(phoneBand);
    if (!Number.isFinite(sourceLevel.speechDbfs) || sourceLevel.activeMs < 200) throw new Error('Not enough speech for level calibration');
    const gainDb = Math.max(-16, Math.min(16, PREVIEW_TARGET_DBFS - sourceLevel.speechDbfs));
    const phoneGainDb = calculateVoiceGainDb(sourceLevel, { targetDbfs: PHONE_TARGET_DBFS });
    const mp3 = ffmpeg(['-f', 's16le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0', '-ar', String(RATE), '-af', `volume=${gainDb}dB,alimiter=limit=0.8:level=false:latency=true`, '-c:a', 'libmp3lame', '-b:a', '64k', '-f', 'mp3', 'pipe:1'], phoneBand);
    const decoded = ffmpeg(['-i', 'pipe:0', '-f', 's16le', '-ar', String(RATE), '-ac', '1', 'pipe:1'], mp3);
    const stats = validateAudio(decoded);
    fs.writeFileSync(path.join(staging, `${voice}.mp3`), mp3);
    manifest.previews.push({ voice, confirmedModel: result.confirmed.model, confirmedVoice: result.confirmed.voice, phrase: PHRASE, transcript: result.transcript, transcriptEndMs: result.transcriptEndMs, capturedAt: result.capturedAt, sourcePcmSha256, adapterSha256: result.adapterSha256, sha256: sha256(mp3), bytes: mp3.length, ...stats, speechDbfs: measureSpeechLevel(decoded, RATE).speechDbfs, sourceSpeechDbfs: sourceLevel.speechDbfs, phoneGainDb, gainDb, leadingTrimSeconds: trimmed.leadingTrimSeconds, trailingTrimSeconds: trimmed.trailingTrimSeconds, sessionFinalized: result.closed.expected, usage: result.usage });
    fs.writeFileSync(path.join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`${voice}: saved ${stats.durationSeconds.toFixed(2)}s, ${stats.rmsDbfs} dBFS`);
  }
  if (args['capture-only']) return;
  validateOutput(staging);
  fs.mkdirSync(OUTPUT, { recursive: true });
  for (const name of [...VOICES.map((voice) => `${voice}.mp3`), 'manifest.json']) fs.copyFileSync(path.join(staging, name), path.join(OUTPUT, name));
  const phoneGains = Object.fromEntries(manifest.previews.map(({ voice, phoneGainDb }) => [voice, phoneGainDb]));
  fs.writeFileSync(PHONE_GAINS, `${JSON.stringify(phoneGains, null, 2)}\n`);
  validatePublishedOutput();
}

module.exports = { normalized, pcmStats, trimSilence, validateAudio };

if (require.main === module) main().catch(() => {
  // Do not surface child-process arguments, environment, PCM, or network errors.
  console.error('Live preview generation/validation failed. Existing previews remain unchanged outside live-1.1.');
  process.exitCode = 1;
});
