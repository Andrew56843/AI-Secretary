// Asterisk AudioSocket voice service entrypoint.
if (process.env.NODE_ENV !== 'production') require('dotenv').config();

const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { performance } = require('node:perf_hooks');
const { exec, execFile } = require('child_process');
const WebSocket = require('ws');

const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const {
  buildCanonicalTranscript,
  findLikelyTranscriptionPromptLeak,
  formatDiarizedTranscript,
  indexRawTranscript,
  isLikelyAssistantEcho,
  reconcileCallerNames,
  sanitizeRealtimeTranscript,
  spokenTextSimilarity,
  stripSpeechMarkup,
} = require('./voice-transcript');
const {
  buildOutboundCallFile,
  getOutboundCallerId,
  getOutboundSipRoute,
  getQueuedCallDirection,
  normalizeDialPhone,
} = require('./outbound-call');
const { SIP_ROUTES_FILE, readSipRoutes, matchingSipRoute } = require('./deploy/asterisk/sip-routing.cjs');
const { checkSipLineHealth, isSipRecoveryBlocked } = require('./sip-line-health');
const { createCallTiming, getCompletedCallSeconds } = require('./call-timing');
const { createDownsampler24kTo8k } = require('./audio-resampling');
const { getDueFrameCount, getNextTickDelayMs } = require('./audio-playout');
const { createLiveVoiceSession } = require('./live-voice');
const { createLiveCallState } = require('./live-call-state');
const { createLiveTranscript } = require('./live-transcript');
const { createLiveNameCheck } = require('./live-caller-name');
const { canForwardCall } = require('./voice-forwarding');
const { createVoiceLeveler } = require('./voice-level');
const { voices: voiceCatalog } = require('./packages/voice-catalog.json');
const livePhoneGains = require('./packages/voice-phone-gain.json');

const DEFAULT_ASTERISK_OUTGOING_DIR = process.env.ASTERISK_OUTGOING_DIR || '/var/spool/asterisk/outgoing';
const primaryVoiceModel = process.env.VOICE_PRIMARY_MODEL || 'gpt-live-1.1';
if (!['gpt-live-1.1', 'gpt-realtime-2'].includes(primaryVoiceModel)) {
  throw new Error('VOICE_PRIMARY_MODEL must be gpt-live-1.1 or gpt-realtime-2');
}

const CONFIG = {
  audioSocketHost: process.env.AUDIOSOCKET_HOST || '127.0.0.1',
  audioSocketPort: Number(process.env.AUDIOSOCKET_PORT || 9019),

  forwardAfterMs: Number(process.env.FORWARD_AFTER_MS || 180000),
  forwardContext: process.env.FORWARD_CONTEXT || 'from-ai-forward',

  metadataHost: process.env.METADATA_HOST || '127.0.0.1',
  forceBargeInPcmThreshold: Number(process.env.FORCE_BARGE_IN_PCM_THRESHOLD || 300),
  metadataPort: Number(process.env.METADATA_PORT || 9020),
  metadataToken: process.env.METADATA_TOKEN || '',
  platformApiBaseUrl: process.env.PLATFORM_API_BASE_URL || '',
  voiceServiceToken: process.env.VOICE_SERVICE_TOKEN || '',
  platformApiTimeoutMs: Number(process.env.PLATFORM_API_TIMEOUT_MS || 5000),
  calendarToolTimeoutMs: Number(process.env.CALENDAR_TOOL_TIMEOUT_MS || 12_000),
  outboundDialerEnabled: String(process.env.OUTBOUND_DIALER_ENABLED || 'false') === 'true',
  outboundDialerIntervalMs: Number(process.env.OUTBOUND_DIALER_INTERVAL_MS || 5000),
  outboundMaxConcurrent: Number(process.env.OUTBOUND_MAX_CONCURRENT || 1),
  outboundWaitTimeSec: Number(process.env.OUTBOUND_WAIT_TIME_SEC || 45),
  outboundContext: process.env.OUTBOUND_CONTEXT || 'ai-outbound',
  outboundExtension: process.env.OUTBOUND_EXTENSION || 's',
  asteriskOutgoingDir: DEFAULT_ASTERISK_OUTGOING_DIR,
  asteriskOutgoingStagingDir:
      process.env.ASTERISK_OUTGOING_STAGING_DIR ||
      path.join(path.dirname(DEFAULT_ASTERISK_OUTGOING_DIR), 'callsec-outgoing-staging'),
  asteriskOutgoingDoneDir: process.env.ASTERISK_OUTGOING_DONE_DIR || '/var/spool/asterisk/outgoing_done',
  sipRoutesFile: SIP_ROUTES_FILE,

  openAiApiKey: process.env.OPENAI_API_KEY || '',
  openAiProxyUrl: process.env.OPENAI_PROXY_URL || process.env.SOCKS_PROXY_URL || '',
  realtimeModel: primaryVoiceModel,
  liveBackendModel: process.env.OPENAI_LIVE_BACKEND_MODEL || 'gpt-5.6-luna',
  defaultForwardPhone: process.env.DEFAULT_FORWARD_PHONE || process.env.FORWARD_PHONE || '',

  telegramBotToken: process.env.TELEGRAM_BOT_TOKEN || '',
  telegramChatId: process.env.TELEGRAM_CHAT_ID || '',
  telegramProxyUrl: process.env.TELEGRAM_PROXY_URL || '',
  telegramLinkPollingEnabled: String(process.env.TELEGRAM_LINK_POLLING_ENABLED || 'true') === 'true',
  telegramLinkPollIntervalMs: Number(process.env.TELEGRAM_LINK_POLL_INTERVAL_MS || 1000),
  telegramLinkPollTimeoutSec: Number(process.env.TELEGRAM_LINK_POLL_TIMEOUT_SEC || 25),

  autoGreeting: String(process.env.AUTO_GREETING || 'true') === 'true',
  recordsDir: process.env.RECORDS_DIR || path.join(process.cwd(), 'records'),
  keepMetadataMs: Number(process.env.KEEP_METADATA_MS || 30 * 60 * 1000),
  maxResponseOutputTokens: Number(process.env.MAX_RESPONSE_OUTPUT_TOKENS || 600),

  inputSampleRate: 8000,
  modelSampleRate: 24000,
  inputPcmGain: Number(process.env.INPUT_PCM_GAIN || 1.4),
  asteriskFrameBytes: 320, // 20ms @ 8kHz mono s16le
  asteriskFrameMs: 20,
  outboundStartBufferFrames: Number(process.env.OUTBOUND_START_BUFFER_FRAMES || 40),
  outboundResumeBufferFrames: Number(process.env.OUTBOUND_RESUME_BUFFER_FRAMES || 30),
  outboundSendFramesPerTick: Number(process.env.OUTBOUND_SEND_FRAMES_PER_TICK || 3),

  vadThreshold: Number(process.env.VAD_THRESHOLD || 0.55),
  vadSilenceMs: Number(process.env.VAD_SILENCE_MS || 450),
  vadPrefixMs: Number(process.env.VAD_PREFIX_MS || 300),
  bargeInEchoGuardMs: Number(process.env.BARGE_IN_ECHO_GUARD_MS || 250),

  noiseReductionType: process.env.NOISE_REDUCTION_TYPE || 'near_field',
  wsHandshakeTimeoutMs: Number(process.env.WS_HANDSHAKE_TIMEOUT_MS || 10000),
  wsCloseAfterNoSessionMs: Number(process.env.WS_CLOSE_AFTER_NO_SESSION_MS || 15000),

  defaultVoice: process.env.DEFAULT_VOICE || 'marin',
  defaultLanguage: process.env.DEFAULT_LANGUAGE || 'ru',

  recordAssistantWav: String(process.env.RECORD_ASSISTANT_WAV || 'false') === 'true',
  recordTalkWav: String(process.env.RECORD_TALK_WAV || 'true') === 'true',
  recordPlaybackWav: String(process.env.RECORD_PLAYBACK_WAV || 'true') === 'true',
  playbackCallerGain: Number(process.env.PLAYBACK_CALLER_GAIN || 1.35),
  playbackAssistantGain: Number(process.env.PLAYBACK_ASSISTANT_GAIN || 1.0),
  playbackTargetPeak: Number(process.env.PLAYBACK_TARGET_PEAK || 0.9),
  postCallLogEnabled: String(process.env.POST_CALL_LOG_ENABLED || 'true') === 'true',
  postCallLogModel: process.env.POST_CALL_LOG_MODEL || 'gpt-4o-mini',
  postCallLogTimeoutMs: Number(process.env.POST_CALL_LOG_TIMEOUT_MS || 45_000),
  postCallAudioTranscriptionEnabled:
      String(process.env.POST_CALL_AUDIO_TRANSCRIPTION_ENABLED || 'true') === 'true',
  postCallAudioTranscriptionModel:
      process.env.POST_CALL_AUDIO_TRANSCRIPTION_MODEL || 'gpt-4o-transcribe',
  postCallAudioTranscriptionTimeoutMs:
      Number(process.env.POST_CALL_AUDIO_TRANSCRIPTION_TIMEOUT_MS || 90_000),
  postCallDiarizationEnabled:
      String(process.env.POST_CALL_DIARIZATION_ENABLED || 'true') === 'true',
  postCallDiarizationModel:
      process.env.POST_CALL_DIARIZATION_MODEL || 'gpt-4o-transcribe-diarize',
  postCallDiarizationTimeoutMs:
      Number(process.env.POST_CALL_DIARIZATION_TIMEOUT_MS || 120_000),
  postCallAudioMaxBytes: Number(process.env.POST_CALL_AUDIO_MAX_BYTES || 25_000_000),
  postCallLogMaxChars: Number(process.env.POST_CALL_LOG_MAX_CHARS || 20_000),
  transcriptionPromptMaxChars: Number(process.env.TRANSCRIPTION_PROMPT_MAX_CHARS || 1024),
  postCallLogFinalizeDelayMs: Number(process.env.POST_CALL_LOG_FINALIZE_DELAY_MS || 750),
  postCallLogMinRawTurns: Number(process.env.POST_CALL_LOG_MIN_RAW_TURNS || 2),
  finalHangupDelayMs: Number(process.env.FINAL_HANGUP_DELAY_MS || 500),
};

if (!CONFIG.openAiApiKey) {
  console.warn('[BOOT] OPENAI_API_KEY is empty. Realtime will not work until it is set.');
}

if (!CONFIG.openAiProxyUrl) {
  console.warn('[BOOT] OPENAI_PROXY_URL is empty. Realtime traffic will not be opened without proxy.');
}

if (!CONFIG.telegramBotToken || !CONFIG.telegramChatId) {
  console.warn('[BOOT] Telegram is not configured. Call summaries will not be sent.');
}

if (CONFIG.telegramBotToken && !CONFIG.telegramProxyUrl) {
  console.warn('[BOOT] TELEGRAM_PROXY_URL is empty. Telegram traffic will not be opened without proxy.');
}

const bootErrors = [];
if (!CONFIG.metadataToken || /change-me|replace-with/i.test(CONFIG.metadataToken)) {
  bootErrors.push('METADATA_TOKEN must be configured with a non-example value');
}
if (!CONFIG.platformApiBaseUrl) {
  bootErrors.push('PLATFORM_API_BASE_URL is required');
}
if (!CONFIG.voiceServiceToken) {
  bootErrors.push('VOICE_SERVICE_TOKEN is required');
}
if (bootErrors.length > 0) {
  throw new Error(`[BOOT] Unsafe voice service configuration: ${bootErrors.join('; ')}`);
}

function createProxyAgent(proxyUrl) {
  if (/^socks(?:4|5|5h)?:\/\//i.test(proxyUrl)) {
    return new SocksProxyAgent(proxyUrl);
  }

  return new HttpsProxyAgent(proxyUrl);
}

const proxyAgent = CONFIG.openAiProxyUrl ? createProxyAgent(CONFIG.openAiProxyUrl) : null;
const telegramProxyAgent = CONFIG.telegramProxyUrl ? createProxyAgent(CONFIG.telegramProxyUrl) : null;

fs.mkdirSync(CONFIG.recordsDir, { recursive: true });

// AudioSocket protocol
const TYPE_TERMINATE = 0x00;
const TYPE_UUID = 0x01;
const TYPE_DTMF = 0x03;
const TYPE_PCM_8K = 0x10;

function nowIso() {
  return new Date().toISOString();
}

function ts() {
  return Date.now();
}

function clampTranscriptionPrompt(prompt) {
  const text = String(prompt || '').trim();
  const maxChars = Math.max(0, CONFIG.transcriptionPromptMaxChars || 1024);

  if (!text || text.length <= maxChars) {
    return text;
  }
  if (maxChars <= 3) {
    return text.slice(0, maxChars);
  }

  return `${text.slice(0, maxChars - 3).trimEnd()}...`;
}

function tgFetch(method, params = {}) {
  return new Promise((resolve, reject) => {
    if (!CONFIG.telegramBotToken) {
      reject(new Error('TELEGRAM_BOT_TOKEN is empty'));
      return;
    }
    if (!telegramProxyAgent) {
      reject(new Error('TELEGRAM_PROXY_URL is empty; refusing Telegram request without proxy'));
      return;
    }

    const payload = JSON.stringify(params);
    const timeoutMs = Math.max(15_000, (CONFIG.telegramLinkPollTimeoutSec + 10) * 1000);
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${CONFIG.telegramBotToken}/${method}`,
      method: 'POST',
      agent: telegramProxyAgent,
      timeout: timeoutMs,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          resolve(text ? JSON.parse(text) : {});
        } catch {
          reject(new Error(`Telegram returned non-JSON response: ${text.slice(0, 300)}`));
        }
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`Telegram request timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}
async function sendTelegram(text, chatId) {
  if (!CONFIG.telegramBotToken || !chatId) return;

  try {
    for (const chunk of splitTelegramText(text)) {
      await tgFetch("sendMessage", {
        chat_id: chatId,
        text: chunk,
      });
    }
  } catch (e) {
    console.log("TG send error:", String(e?.message || e));
  }
}

function splitTelegramText(text, limit = 3900) {
  const src = String(text || '');
  if (src.length <= limit) return [src];

  const chunks = [];
  let rest = src;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = limit;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

function openAiPostJson(apiPath, body, timeoutMs = 45_000) {
  return new Promise((resolve, reject) => {
    if (!CONFIG.openAiApiKey) {
      reject(new Error('OPENAI_API_KEY is empty'));
      return;
    }
    if (!proxyAgent) {
      reject(new Error('OPENAI_PROXY_URL is empty; refusing post-call OpenAI request without proxy'));
      return;
    }

    const payload = JSON.stringify(body);
    const req = https.request(
        {
          hostname: 'api.openai.com',
          path: apiPath,
          method: 'POST',
          agent: proxyAgent,
          timeout: timeoutMs,
          headers: {
            Authorization: `Bearer ${CONFIG.openAiApiKey}`,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = text ? JSON.parse(text) : {};
            } catch {
              reject(new Error(`OpenAI returned non-JSON response: ${text.slice(0, 300)}`));
              return;
            }

            if (res.statusCode < 200 || res.statusCode >= 300) {
              const msg = json?.error?.message || text.slice(0, 300) || `HTTP ${res.statusCode}`;
              reject(new Error(`OpenAI post-call request failed: ${msg}`));
              return;
            }

            resolve(json);
          });
        }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`OpenAI post-call request timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function multipartField(boundary, name, value) {
  return Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
      `${value}\r\n`,
      'utf8'
  );
}

function openAiTranscribeWav(source, timeoutMs = 90_000, transcriptionPrompt = '') {
  return new Promise((resolve, reject) => {
    if (!CONFIG.openAiApiKey) {
      reject(new Error('OPENAI_API_KEY is empty'));
      return;
    }
    if (!proxyAgent) {
      reject(new Error('OPENAI_PROXY_URL is empty; refusing post-call audio transcription without proxy'));
      return;
    }

    let audio;
    try {
      const inMemory = Buffer.isBuffer(source);
      const stat = inMemory ? null : fs.statSync(source);
      const size = inMemory ? source.length : stat.size;
      if ((!inMemory && !stat.isFile()) || size <= 44) {
        throw new Error('caller WAV is empty');
      }
      if (size > CONFIG.postCallAudioMaxBytes) {
        throw new Error('caller WAV exceeds transcription limit');
      }
      audio = inMemory ? source : fs.readFileSync(source);
    } catch (err) {
      reject(err);
      return;
    }

    const boundary = `----callsec-${crypto.randomBytes(12).toString('hex')}`;
    const fileHeader = Buffer.from(
        `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="file"; filename="caller.wav"\r\n' +
        'Content-Type: audio/wav\r\n\r\n',
        'utf8'
    );
    const closing = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const prompt = clampTranscriptionPrompt(transcriptionPrompt);
    const payload = Buffer.concat([
      multipartField(boundary, 'model', CONFIG.postCallAudioTranscriptionModel),
      multipartField(boundary, 'language', CONFIG.defaultLanguage || 'ru'),
      multipartField(boundary, 'response_format', 'json'),
      ...(prompt ? [multipartField(boundary, 'prompt', prompt)] : []),
      fileHeader,
      audio,
      closing,
    ]);

    const req = https.request(
        {
          hostname: 'api.openai.com',
          path: '/v1/audio/transcriptions',
          method: 'POST',
          agent: proxyAgent,
          signal: AbortSignal.timeout(timeoutMs),
          timeout: timeoutMs,
          headers: {
            Authorization: `Bearer ${CONFIG.openAiApiKey}`,
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'content-length': payload.length,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const responseText = Buffer.concat(chunks).toString('utf8');
            let json;
            try {
              json = responseText ? JSON.parse(responseText) : {};
            } catch {
              reject(new Error(`OpenAI transcription returned non-JSON response: ${responseText.slice(0, 300)}`));
              return;
            }

            if (res.statusCode < 200 || res.statusCode >= 300) {
              const message = json?.error?.message || responseText.slice(0, 300) || `HTTP ${res.statusCode}`;
              reject(new Error(`OpenAI audio transcription failed: ${message}`));
              return;
            }

            const text = String(json?.text || '').trim();
            if (!text) {
              reject(new Error('OpenAI audio transcription is empty'));
              return;
            }
            resolve(text);
          });
        }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`OpenAI audio transcription timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function openAiTranscribeDiarizedWav(filePath, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    if (!CONFIG.openAiApiKey) {
      reject(new Error('OPENAI_API_KEY is empty'));
      return;
    }
    if (!proxyAgent) {
      reject(new Error('OPENAI_PROXY_URL is empty; refusing post-call diarization without proxy'));
      return;
    }

    let audio;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size <= 44) {
        throw new Error('conversation WAV is empty');
      }
      if (stat.size > CONFIG.postCallAudioMaxBytes) {
        throw new Error(`conversation WAV is too large: ${stat.size} bytes`);
      }
      audio = fs.readFileSync(filePath);
    } catch (err) {
      reject(err);
      return;
    }

    const boundary = `----callsec-${crypto.randomBytes(12).toString('hex')}`;
    const fileHeader = Buffer.from(
        `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="file"; filename="conversation.wav"\r\n' +
        'Content-Type: audio/wav\r\n\r\n',
        'utf8'
    );
    const closing = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const payload = Buffer.concat([
      multipartField(boundary, 'model', CONFIG.postCallDiarizationModel),
      multipartField(boundary, 'language', CONFIG.defaultLanguage || 'ru'),
      multipartField(boundary, 'response_format', 'diarized_json'),
      multipartField(boundary, 'chunking_strategy', 'auto'),
      fileHeader,
      audio,
      closing,
    ]);

    const req = https.request(
        {
          hostname: 'api.openai.com',
          path: '/v1/audio/transcriptions',
          method: 'POST',
          agent: proxyAgent,
          timeout: timeoutMs,
          headers: {
            Authorization: `Bearer ${CONFIG.openAiApiKey}`,
            'content-type': `multipart/form-data; boundary=${boundary}`,
            'content-length': payload.length,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const responseText = Buffer.concat(chunks).toString('utf8');
            let json;
            try {
              json = responseText ? JSON.parse(responseText) : {};
            } catch {
              reject(new Error(`OpenAI diarization returned non-JSON response: ${responseText.slice(0, 300)}`));
              return;
            }

            if (res.statusCode < 200 || res.statusCode >= 300) {
              const message = json?.error?.message || responseText.slice(0, 300) || `HTTP ${res.statusCode}`;
              reject(new Error(`OpenAI audio diarization failed: ${message}`));
              return;
            }

            if (!Array.isArray(json?.segments) || json.segments.length === 0) {
              reject(new Error('OpenAI audio diarization returned no segments'));
              return;
            }
            resolve(json);
          });
        }
    );

    req.on('timeout', () => {
      req.destroy(new Error(`OpenAI audio diarization timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function platformApiUrl(apiPath) {
  if (!CONFIG.platformApiBaseUrl) return null;
  return new URL(apiPath, CONFIG.platformApiBaseUrl.replace(/\/+$/, '') + '/').toString();
}

async function platformPostJson(apiPath, body, timeoutMs = CONFIG.platformApiTimeoutMs) {
  const url = platformApiUrl(apiPath);
  if (!url || !CONFIG.voiceServiceToken) {
    throw new Error('Platform API integration is not configured');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-voice-service-token': CONFIG.voiceServiceToken,
      },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });

    const text = await response.text();
    let json = {};
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        throw new Error(`Platform API returned non-JSON response: ${text.slice(0, 300)}`);
      }
    }

    if (!response.ok) {
      const message = json?.message || json?.error || text.slice(0, 300) || `HTTP ${response.status}`;
      throw new Error(`Platform API request failed: ${message}`);
    }

    return json;
  } finally {
    clearTimeout(timer);
  }
}

async function resolvePlatformProfile(meta) {
  if (!CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken || (!meta?.did && !meta?.assistantProfileId)) {
    return null;
  }

  try {
    const payload = {
      uuid: normalizeUuid(meta.uuid) || meta.uuid || undefined,
      did: meta.did || undefined,
      callerId: meta.callerId || undefined,
      direction: meta.direction || undefined,
      assistantProfileId: meta.assistantProfileId || undefined,
      outboundContactId: meta.outboundContactId || undefined,
    };

    for (const key of Object.keys(payload)) {
      if (payload[key] == null || payload[key] === '') {
        delete payload[key];
      }
    }

    const response = await platformPostJson('/internal/voice/call/resolve', payload);

    const profile = response?.profile;
    if (response?.ok !== true || !profile || typeof profile !== 'object' || Array.isArray(profile)) return null;
    const action = String(profile.action || '').toUpperCase();
    if (action === 'HANGUP') return profile;
    if ((action && action !== 'OK') || !profile.assistantProfileId ||
        typeof profile.assistantProfileId !== 'string' ||
        !['INBOUND', 'OUTBOUND'].includes(profile.direction)) return null;
    return profile;
  } catch (err) {
    logErr('[PLATFORM]', `resolve failed: ${String(err?.message || err)}`);
    return null;
  }
}

async function sendPlatformCallLog(payload) {
  if (!CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken) {
    return null;
  }

  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await platformPostJson('/internal/voice/call/logs', payload, Math.max(CONFIG.platformApiTimeoutMs, 5000));
    } catch (err) {
      lastError = err;
      if (attempt < 3) {
        await sleep(400 * attempt);
      }
    }
  }

  logErr('[PLATFORM]', `call log failed after 3 attempts: ${String(lastError?.message || lastError)}`);
  return null;
}

async function notifyPlatformCallEnded(payload) {
  if (!CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken || !payload?.callUuid) {
    return null;
  }

  return platformPostJson(
      '/internal/voice/call/ended',
      payload,
      Math.max(CONFIG.platformApiTimeoutMs, 5000)
  );
}

async function sendPlatformCalendarAction(payload) {
  if (!CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken) {
    throw new Error('Platform API integration is not configured');
  }

  return platformPostJson(
      '/internal/voice/calendar/action',
      payload,
      Math.max(CONFIG.platformApiTimeoutMs, CONFIG.calendarToolTimeoutMs)
  );
}

let telegramBotUsername = '';
let telegramPollOffset = 0;
let telegramPollTimer = null;
let telegramPollRunning = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanTelegramUsername(username) {
  const value = String(username || '').trim();
  return value ? value.replace(/^@+/, '') : '';
}

function parseTelegramStartToken(text) {
  const value = String(text || '').trim();
  const match = value.match(/^\/start(?:@\w+)?(?:\s+(.+))?$/i);
  if (!match?.[1]) return '';
  return match[1].trim().split(/\s+/)[0] || '';
}

async function detectTelegramBotUsername() {
  if (telegramBotUsername || !CONFIG.telegramBotToken) {
    return telegramBotUsername;
  }

  try {
    const response = await tgFetch('getMe');
    if (response?.ok && response?.result?.username) {
      telegramBotUsername = cleanTelegramUsername(response.result.username);
      log('[TG]', `bot username @${telegramBotUsername}`);
    } else {
      logErr('[TG]', `getMe failed: ${JSON.stringify(response || {})}`);
    }
  } catch (err) {
    logErr('[TG]', `getMe failed: ${String(err?.message || err)}`);
  }

  return telegramBotUsername;
}

async function linkPlatformTelegramAccount({ linkToken, chatId, username }) {
  if (!CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken) {
    throw new Error('Platform API integration is not configured');
  }

  const botUsername = await detectTelegramBotUsername();
  return platformPostJson(
      '/internal/voice/telegram/link',
      {
        linkToken,
        chatId: String(chatId),
        username: cleanTelegramUsername(username) || undefined,
        botUsername: botUsername || undefined,
      },
      Math.max(CONFIG.platformApiTimeoutMs, 5000)
  );
}

async function handleTelegramUpdate(update) {
  const message = update?.message;
  const text = message?.text || '';
  const linkToken = parseTelegramStartToken(text);
  const chatId = message?.chat?.id;

  if (!linkToken || !chatId) {
    return;
  }

  try {
    await linkPlatformTelegramAccount({
      linkToken,
      chatId,
      username: message?.from?.username || message?.chat?.username || '',
    });
    await sendTelegram('Telegram подключен. Теперь логи звонков будут приходить сюда.', chatId);
    log('[TG]', `linked chat=${chatId} token=${linkToken.slice(0, 6)}...`);
  } catch (err) {
    const messageText = String(err?.message || err);
    logErr('[TG]', `link failed: ${messageText}`);
    await sendTelegram('Не удалось подключить Telegram. Откройте сайт и нажмите подключение ещё раз.', chatId);
  }
}

async function pollTelegramUpdates() {
  if (telegramPollRunning) return;
  telegramPollRunning = true;

  try {
    const response = await tgFetch('getUpdates', {
      offset: telegramPollOffset || undefined,
      timeout: CONFIG.telegramLinkPollTimeoutSec,
      allowed_updates: ['message'],
    });

    if (!response?.ok) {
      throw new Error(JSON.stringify(response || {}));
    }

    for (const update of response.result || []) {
      telegramPollOffset = Math.max(telegramPollOffset, Number(update.update_id || 0) + 1);
      await handleTelegramUpdate(update);
    }
  } catch (err) {
    logErr('[TG]', `poll failed: ${String(err?.message || err)}`);
    await sleep(Math.max(1000, CONFIG.telegramLinkPollIntervalMs));
  } finally {
    telegramPollRunning = false;
  }
}

async function initializeTelegramPollOffset() {
  const response = await tgFetch('getUpdates', {
    timeout: 0,
    allowed_updates: ['message'],
  });

  if (!response?.ok) {
    throw new Error(JSON.stringify(response || {}));
  }

  const updates = response.result || [];
  if (updates.length > 0) {
    telegramPollOffset = Math.max(...updates.map((update) => Number(update.update_id || 0))) + 1;
    log('[TG]', `skipped ${updates.length} old updates`);
  }
}

function scheduleTelegramPolling(delayMs = 0) {
  if (telegramPollTimer) {
    clearTimeout(telegramPollTimer);
  }

  telegramPollTimer = setTimeout(async () => {
    await pollTelegramUpdates();
    scheduleTelegramPolling(CONFIG.telegramLinkPollIntervalMs);
  }, delayMs);
  telegramPollTimer.unref?.();
}

function startTelegramLinkPolling() {
  if (!CONFIG.telegramLinkPollingEnabled) {
    log('[TG]', 'link polling disabled');
    return;
  }
  if (!CONFIG.telegramBotToken) {
    logErr('[TG]', 'link polling skipped: TELEGRAM_BOT_TOKEN is empty');
    return;
  }
  if (!telegramProxyAgent) {
    logErr('[TG]', 'link polling skipped: TELEGRAM_PROXY_URL is empty');
    return;
  }
  if (!CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken) {
    logErr('[TG]', 'link polling skipped: Platform API is not configured');
    return;
  }

  Promise.all([
    detectTelegramBotUsername(),
    initializeTelegramPollOffset(),
  ]).catch((err) => {
    logErr('[TG]', `poll init failed: ${String(err?.message || err)}`);
  }).finally(() => {
    scheduleTelegramPolling(500);
    log('[TG]', 'link polling started');
  });
}

function log(scope, msg, extra) {
  if (extra === undefined) console.log(`${nowIso()} ${scope} ${msg}`);
  else console.log(`${nowIso()} ${scope} ${msg}`, extra);
}

function logErr(scope, msg, extra) {
  if (extra === undefined) console.error(`${nowIso()} ${scope} ${msg}`);
  else console.error(`${nowIso()} ${scope} ${msg}`, extra);
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

function safeName(v) {
  return String(v || '')
      .replace(/[^a-zA-Z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 120) || 'unknown';
}

function normalizeForwardPhone(v) {
  return String(v || '').replace(/\D+/g, '').slice(0, 20);
}

function shellQuote(v) {
  return "'" + String(v).replace(/'/g, "'\\''") + "'";
}

function normalizeUuid(v) {
  return String(v || '')
      .trim()
      .toLowerCase()
      .replace(/-/g, '');
}

function makeHeader(type, length) {
  const h = Buffer.alloc(3);
  h.writeUInt8(type, 0);
  h.writeUInt16BE(length, 1);
  return h;
}

function makeFrame(type, payload = Buffer.alloc(0)) {
  return Buffer.concat([makeHeader(type, payload.length), payload]);
}

function splitBuffer(buf, size) {
  const out = [];
  for (let i = 0; i < buf.length; i += size) {
    out.push(buf.subarray(i, Math.min(i + size, buf.length)));
  }
  return out;
}

// ---------- WAV helpers ----------

function makeWavHeader(dataBytes, sampleRate = 8000, channels = 1, bitsPerSample = 16) {
  const byteRate = sampleRate * channels * bitsPerSample / 8;
  const blockAlign = channels * bitsPerSample / 8;
  const header = Buffer.alloc(44);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataBytes, 4);
  header.write('WAVE', 8);

  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);

  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

function writeWavHeader(fd, dataBytes, sampleRate, channels, bitsPerSample) {
  const header = makeWavHeader(dataBytes, sampleRate, channels, bitsPerSample);
  fs.writeSync(fd, header, 0, header.length, 0);
}

// Native captions start at session.ready and can lag the input. Read only the
// relevant caller audio, never the secretary's guess or an unfinished WAV header.
function readNameAudio(wav, originBytes, { startMs, endMs }) {
  if (wav?.fd == null || !Number.isFinite(originBytes)) return null;
  const bytesPerMs = wav.sampleRate * 2 / 1000;
  const end = Math.min(wav.bytes, originBytes + Math.ceil(endMs + 800) * bytesPerMs);
  const start = Math.max(0, end - 12000 * bytesPerMs, originBytes + Math.floor(startMs - 3000) * bytesPerMs);
  if (end - start < 300 * bytesPerMs) return null;
  const pcm = Buffer.alloc(end - start);
  if (fs.readSync(wav.fd, pcm, 0, pcm.length, 44 + start) !== pcm.length) return null;
  return Buffer.concat([makeWavHeader(pcm.length, wav.sampleRate), pcm]);
}

function patchWavHeader(fd, dataBytes, sampleRate = 8000, channels = 1) {
  writeWavHeader(fd, dataBytes, sampleRate, channels, 16);
}

function openWav(filePath, sampleRate = 8000, channels = 1) {
  const fd = fs.openSync(filePath, 'w+');
  writeWavHeader(fd, 0, sampleRate, channels, 16);
  return { fd, filePath, bytes: 0, sampleRate, channels };
}

function appendWav(wav, pcm) {
  if (!wav || wav.fd == null || !pcm?.length) return;
  fs.writeSync(wav.fd, pcm, 0, pcm.length, 44 + wav.bytes);
  wav.bytes += pcm.length;
}

function closeWav(wav) {
  if (!wav || wav.fd == null) return;
  patchWavHeader(wav.fd, wav.bytes, wav.sampleRate, wav.channels || 1);
  fs.closeSync(wav.fd);
  wav.fd = null;
}

function appendStereoPcm16Frame(wav, leftFrame, rightFrame, frameBytes) {
  if (!wav || wav.fd == null) return;
  const samples = frameBytes / 2;
  const out = Buffer.alloc(frameBytes * 2);

  for (let i = 0; i < samples; i += 1) {
    const src = i * 2;
    const dst = i * 4;
    const left = leftFrame && src + 1 < leftFrame.length ? leftFrame.readInt16LE(src) : 0;
    const right = rightFrame && src + 1 < rightFrame.length ? rightFrame.readInt16LE(src) : 0;
    out.writeInt16LE(left, dst);
    out.writeInt16LE(right, dst + 2);
  }

  appendWav(wav, out);
}

function getWavChunks(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('Unsupported WAV file');
  }

  let fmt = null;
  let data = null;
  let offset = 12;

  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + size;

    if (chunkEnd > buffer.length) break;

    if (id === 'fmt ') {
      fmt = {
        audioFormat: buffer.readUInt16LE(chunkStart),
        channels: buffer.readUInt16LE(chunkStart + 2),
        sampleRate: buffer.readUInt32LE(chunkStart + 4),
        bitsPerSample: buffer.readUInt16LE(chunkStart + 14),
      };
    } else if (id === 'data') {
      data = { offset: chunkStart, size };
    }

    offset = chunkEnd + (size % 2);
  }

  if (!fmt || !data) {
    throw new Error('WAV fmt/data chunks are missing');
  }

  return { fmt, data };
}

function createPlaybackWavFromStereo(stereoPath, playbackPath, options = {}) {
  const input = fs.readFileSync(stereoPath);
  const { fmt, data } = getWavChunks(input);

  if (fmt.audioFormat !== 1 || fmt.channels !== 2 || fmt.bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV format: format=${fmt.audioFormat}, channels=${fmt.channels}, bits=${fmt.bitsPerSample}`);
  }

  const callerGain = Number.isFinite(options.callerGain) ? options.callerGain : 1.35;
  const assistantGain = Number.isFinite(options.assistantGain) ? options.assistantGain : 1.0;
  const targetPeak = Math.max(0.1, Math.min(1, Number.isFinite(options.targetPeak) ? options.targetPeak : 0.9));
  const frameBytes = 4;
  const frames = Math.floor(data.size / frameBytes);
  const target = Math.floor(32767 * targetPeak);
  let peak = 0;

  for (let frame = 0; frame < frames; frame += 1) {
    const src = data.offset + frame * frameBytes;
    const left = input.readInt16LE(src);
    const right = input.readInt16LE(src + 2);
    const mixed = left * callerGain + right * assistantGain;
    peak = Math.max(peak, Math.abs(mixed));
  }

  const scale = peak > 0 ? Math.min(target / peak, 1.2) : 1;
  const output = Buffer.alloc(frames * 2);

  for (let frame = 0; frame < frames; frame += 1) {
    const src = data.offset + frame * frameBytes;
    const left = input.readInt16LE(src);
    const right = input.readInt16LE(src + 2);
    const mixed = Math.round((left * callerGain + right * assistantGain) * scale);
    output.writeInt16LE(clampPcm16(mixed), frame * 2);
  }

  const wav = openWav(playbackPath, fmt.sampleRate, 1);
  appendWav(wav, output);
  closeWav(wav);

  return { frames, peak: Math.round(peak), scale };
}

// ---------- JSON / files ----------

function writeJson(filePath, obj) {
  fs.writeFileSync(
      filePath,
      JSON.stringify(obj, (key, value) => {
        if (key === 'pcm24Base64' && typeof value === 'string') {
          return `[cached audio omitted: ${value.length} base64 chars]`;
        }
        return value;
      }, 2),
      'utf8'
  );
}

function appendJsonl(filePath, obj) {
  fs.appendFileSync(filePath, JSON.stringify(obj) + '\n', 'utf8');
}

const POST_CALL_LOG_SYSTEM_PROMPT = `
Ты восстанавливаешь только реплики клиента в телефонном разговоре с AI-секретарём.
Верни строгий JSON по заданной схеме. Не возвращай markdown или пояснения.

Правила:
- Не возвращай реплики Assi: программа добавит их сама из точного журнала синтеза.
- afterAssistantIndex — номер последней уже прозвучавшей реплики A перед этой репликой клиента; 0 означает речь до первой реплики A.
- Верни каждую реальную реплику клиента ровно один раз и в хронологическом порядке.
- Для ролей и места реплик в разговоре используй диаризацию общего аудио. Короткие фрагменты во время одновременной речи могут быть разделены неточно, поэтому сверяй их с чистой дорожкой клиента и точными строками Assi.
- Для точных слов клиента используй чистую дорожку клиента как основной источник, а диаризацию и realtime-строки User как взаимную проверку. Сохраняй смысл, числа, даты, время, имена и отрицания буквально.
- Если клиент несколько раз называет или исправляет имя, сохрани каждое исправление по чистой дорожке. Не копируй ошибочный вариант из ответа секретаря в слова клиента.
- Если диаризации нет, сохраняй порядок относительно реплик A по индексированному логу. Не ставь ответ клиента раньше приветствия или вопроса, на который он ответил.
- Если в чистой дорожке есть реальная реплика клиента, которой нет в realtime-логе, обязательно верни её, определив место по диаризации и контексту.
- Никогда не удаляй намерение клиента создать, перенести или отменить запись. При расхождении формулировки используй чистую дорожку клиента.
- В телефонном канале речь AI иногда возвращается эхом и ошибочно попадает в строку User.
- Если строка User отсутствует в аудио и похожа на шум, эхо, реплику AI, приветствие или текст сценария, не возвращай её.
- Не выдумывай новые факты, услуги, адреса, имена, суммы и номера.
- Не исправляй ошибочные действия самого секретаря и не переписывай разговор так, будто он прошёл лучше: транскрипт должен честно показывать, что было сказано.
- Если фразу невозможно восстановить уверенно, верни text: "[неразборчиво]".
- Если понятно только частично, оставь понятную часть и добавь "[неразборчиво]".
`.trim();

function buildPostCallLogUserPrompt(rawLog, callInfo = {}, callerAudioTranscript = '', diarizedTranscript = '') {
  const clipped = String(rawLog || '').slice(0, CONFIG.postCallLogMaxChars);
  const indexed = indexRawTranscript(clipped);
  const callerAudio = String(callerAudioTranscript || '').slice(0, CONFIG.postCallLogMaxChars);
  return [
    `DID: ${callInfo.did || '-'}`,
    `Caller: ${callInfo.callerId || '-'}`,
    `Direction: ${callInfo.direction || '-'}`,
    `Greeting: ${String(callInfo.greetingText || '-').slice(0, 800)}`,
    `Assistant scenario: ${String(callInfo.instructions || '-').slice(0, 4000)}`,
    '',
    'Распознавание чистой дорожки клиента (только его речь, по порядку):',
    callerAudio || '[недоступно]',
    '',
    'Диаризация общего аудио (время, роль, распознанный текст):',
    String(diarizedTranscript || '').slice(0, CONFIG.postCallLogMaxChars) || '[недоступно]',
    '',
    'Индексированный сырой лог (A — точный синтез AI, U — предварительное realtime-распознавание клиента):',
    indexed.annotatedText || '[пустой лог]',
  ].join('\n');
}

function getRawTranscriptStats(rawLog) {
  const lines = String(rawLog || '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

  let userTurns = 0;
  let assistantTurns = 0;

  for (const line of lines) {
    if (/^User:\s*/i.test(line)) userTurns += 1;
    if (/^(Assi|Assistant):\s*/i.test(line)) assistantTurns += 1;
  }

  return {
    userTurns,
    assistantTurns,
    turns: userTurns + assistantTurns,
  };
}

async function buildProcessedCallLog(rawLog, callInfo = {}) {
  if (!CONFIG.postCallLogEnabled) return String(rawLog || '').trim();

  let callerAudioTranscript = '';
  let diarizedTranscript = '';
  const callerTask = CONFIG.postCallAudioTranscriptionEnabled && callInfo.callerWavPath
      ? openAiTranscribeWav(
        callInfo.callerWavPath,
        CONFIG.postCallAudioTranscriptionTimeoutMs,
        callInfo.transcriptionPrompt || DEFAULT_TRANSCRIPTION_PROMPT
      )
      : Promise.resolve('');
  const diarizationTask = !callInfo.nativeLiveTranscript && CONFIG.postCallDiarizationEnabled && callInfo.conversationWavPath
      ? openAiTranscribeDiarizedWav(
        callInfo.conversationWavPath,
        CONFIG.postCallDiarizationTimeoutMs
      )
      : Promise.resolve(null);
  const [callerResult, diarizationResult] = await Promise.allSettled([callerTask, diarizationTask]);

  if (callerResult.status === 'fulfilled') {
    callerAudioTranscript = String(callerResult.value || '').trim();
    if (callerAudioTranscript) {
      if (callInfo.callerAudioTranscriptPath) {
        fs.writeFileSync(callInfo.callerAudioTranscriptPath, `${callerAudioTranscript}\n`, 'utf8');
      }
      log('[POSTCALL]', `caller-only audio transcript ready; chars=${callerAudioTranscript.length}`);
    }
  } else {
    logErr('[POSTCALL]', `caller-only audio transcription failed: ${String(callerResult.reason?.message || callerResult.reason)}`);
  }

  if (diarizationResult.status === 'fulfilled' && diarizationResult.value) {
    const diarized = formatDiarizedTranscript(diarizationResult.value.segments, rawLog);
    diarizedTranscript = diarized.text;
    if (callInfo.diarizedTranscriptJsonPath) {
      fs.writeFileSync(callInfo.diarizedTranscriptJsonPath, `${JSON.stringify(diarizationResult.value, null, 2)}\n`, 'utf8');
    }
    if (callInfo.diarizedTranscriptPath) {
      fs.writeFileSync(callInfo.diarizedTranscriptPath, `${diarizedTranscript}\n`, 'utf8');
    }
    log('[POSTCALL]', `diarized transcript ready; segments=${diarizationResult.value.segments.length} assistant=${diarized.assistantSpeaker || 'unknown'} score=${diarized.assistantScore.toFixed(2)}`);
  } else if (diarizationResult.status === 'rejected') {
    logErr('[POSTCALL]', `audio diarization failed: ${String(diarizationResult.reason?.message || diarizationResult.reason)}`);
  }

  rawLog = reconcileCallerNames(rawLog, callerAudioTranscript);
  callInfo.onReconciled?.(rawLog);
  const basePrompt = buildPostCallLogUserPrompt(rawLog, callInfo, callerAudioTranscript, diarizedTranscript);
  let lastError = null;

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const response = await openAiPostJson('/v1/chat/completions', {
      model: CONFIG.postCallLogModel,
      temperature: 0,
      max_tokens: 2400,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'callsec_caller_turns',
          strict: true,
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              userTurns: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    afterAssistantIndex: { type: 'integer', minimum: 0 },
                    text: { type: 'string', minLength: 1 },
                  },
                  required: ['afterAssistantIndex', 'text'],
                },
              },
            },
            required: ['userTurns'],
          },
        },
      },
      messages: [
        { role: 'system', content: POST_CALL_LOG_SYSTEM_PROMPT },
        {
          role: 'user',
          content: attempt === 1
            ? basePrompt
            : `${basePrompt}\n\nПредыдущий ответ не прошёл проверку полноты. Верни все реальные реплики клиента из чистой дорожки, ничего не сокращая.`,
        },
      ],
    }, CONFIG.postCallLogTimeoutMs);

    const text = response?.choices?.[0]?.message?.content?.trim();
    if (!text) {
      lastError = new Error('OpenAI post-call log response is empty');
      continue;
    }
    try {
      return buildCanonicalTranscript(rawLog, text, callerAudioTranscript);
    } catch (error) {
      lastError = error;
      logErr('[POSTCALL]', `canonical transcript validation failed; attempt=${attempt}: ${String(error?.message || error)}`);
    }
  }

  throw lastError || new Error('OpenAI post-call log response is invalid');
}

function normalizeAssistantText(text) {
  return String(text || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
}

function isAssistantFinalText(text) {
  const raw = String(text || '').trim();
  const normalized = normalizeAssistantText(text);
  if (!normalized) return false;

  const awaitsCallerReply =
      /[?？]/u.test(raw) ||
      [
        '\u0432\u044b \u0445\u043e\u0442\u0438\u0442\u0435',
        '\u0445\u043e\u0442\u0438\u0442\u0435 \u043b\u0438',
        '\u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u0435',
        '\u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u0435\u0442\u0435',
        '\u043d\u0430\u0437\u043e\u0432\u0438\u0442\u0435',
        '\u0441\u043a\u0430\u0436\u0438\u0442\u0435',
        '\u0443\u0442\u043e\u0447\u043d\u0438\u0442\u0435',
        '\u0432\u044b\u0431\u0435\u0440\u0438\u0442\u0435',
        '\u0432\u0435\u0440\u043d\u043e',
        '\u043f\u0440\u0430\u0432\u0438\u043b\u044c\u043d\u043e',
      ].some((phrase) => normalized.includes(phrase));

  if (awaitsCallerReply) {
    return false;
  }

  const closingPhrases = [
    '\u0445\u043e\u0440\u043e\u0448\u0435\u0433\u043e \u0434\u043d\u044f',
    '\u0445\u043e\u0440\u043e\u0448\u0435\u0433\u043e \u0432\u0435\u0447\u0435\u0440\u0430',
    '\u0434\u043e \u0441\u0432\u0438\u0434\u0430\u043d\u0438\u044f',
    '\u0432\u0441\u0435\u0433\u043e \u0434\u043e\u0431\u0440\u043e\u0433\u043e',
    '\u0436\u0434\u0435\u043c \u0432\u0430\u0441',
    '\u0436\u0434\u0451\u043c \u0432\u0430\u0441',
    '\u043c\u043e\u0436\u0435\u0442\u0435 \u0437\u0430\u0431\u0440\u0430\u0442\u044c',
    '\u0431\u0443\u0434\u0443 \u043d\u0430 \u0441\u0432\u044f\u0437\u0438',
    '\u043e\u0436\u0438\u0434\u0430\u0439\u0442\u0435 \u043f\u043e\u0434\u0442\u0432\u0435\u0440\u0436\u0434\u0435\u043d\u0438\u044f',
    '\u0435\u0441\u043b\u0438 \u0447\u0442\u043e \u0438\u0437\u043c\u0435\u043d\u0438\u0442\u0441\u044f',
    '\u0441\u043f\u0430\u0441\u0438\u0431\u043e \u0437\u0430 \u0437\u0432\u043e\u043d\u043e\u043a',
    '\u0441\u043f\u0430\u0441\u0438\u0431\u043e \u0447\u0442\u043e \u043e\u0431\u0440\u0430\u0442\u0438\u043b\u0438\u0441\u044c',
  ];

  if (closingPhrases.some((phrase) => normalized.includes(phrase))) {
    return true;
  }

  return false;
}

function meanAbsPcm16(buf) {
  if (!buf || buf.length < 2) return 0;
  let sum = 0;
  const samples = Math.floor(buf.length / 2);
  for (let i = 0; i < samples; i++) {
    sum += Math.abs(buf.readInt16LE(i * 2));
  }
  return Math.round(sum / samples);
}

function clampPcm16(v) {
  if (v > 32767) return 32767;
  if (v < -32768) return -32768;
  return v;
}

function applyPcm16Gain(buf, gain) {
  if (!buf?.length || !Number.isFinite(gain) || gain === 1) return buf;

  const out = Buffer.allocUnsafe(buf.length);
  const samples = Math.floor(buf.length / 2);
  for (let i = 0; i < samples; i++) {
    const v = buf.readInt16LE(i * 2);
    out.writeInt16LE(clampPcm16(Math.round(v * gain)), i * 2);
  }

  if (buf.length % 2) {
    out[out.length - 1] = buf[buf.length - 1];
  }

  return out;
}

// ---------- Resampling ----------

// 8k -> 24k with lightweight linear interpolation for cleaner ASR input.
function upsample8kTo24k(pcm8) {
  const inSamples = Math.floor(pcm8.length / 2);
  const out = Buffer.alloc(inSamples * 2 * 3);

  let outOffset = 0;
  for (let i = 0; i < inSamples; i++) {
    const s0 = pcm8.readInt16LE(i * 2);
    const s1 = i + 1 < inSamples ? pcm8.readInt16LE((i + 1) * 2) : s0;

    out.writeInt16LE(s0, outOffset); outOffset += 2;
    out.writeInt16LE(clampPcm16(Math.round((2 * s0 + s1) / 3)), outOffset); outOffset += 2;
    out.writeInt16LE(clampPcm16(Math.round((s0 + 2 * s1) / 3)), outOffset); outOffset += 2;
  }
  return out;
}

// ---------- Voice profile config ----------

function baseVoiceConfig() {
  return {
    clientId: 'default',
    clientName: 'Default',
    realtimeModel: CONFIG.realtimeModel,
    forwardPhone: '',
    language: CONFIG.defaultLanguage,
    voice: CONFIG.defaultVoice,
    autoGreeting: CONFIG.autoGreeting,
    greetingText: 'Коротко поприветствуй звонящего по-русски и спроси, чем помочь.',
    greetingInstruction: '',
    greetingAudio: null,
    instructions:
        'Ты телефонный AI-секретарь. Всегда отвечай только по-русски. ' +
        'Говори кратко и по делу. Это платный телефонный звонок: береги секунды клиента. ' +
        'Отвечай одним коротким предложением до 12 слов, кроме финального итога. ' +
        'Не перечисляй длинные списки, не растягивай ответ и не произноси служебные фразы. ' +
        'Если информации не хватает, честно скажи об этом и задай один короткий уточняющий вопрос. ' +
        'Если тебя перебивают, сразу переставай говорить и слушай. ' +
        'Если человек просит менеджера, скажи что зафиксируешь обращение.',
    transcriptionModel: 'gpt-4o-transcribe',
    maxResponseOutputTokens: CONFIG.maxResponseOutputTokens,
    turnDetection: {
      threshold: CONFIG.vadThreshold,
      silenceDurationMs: CONFIG.vadSilenceMs,
      prefixPaddingMs: CONFIG.vadPrefixMs,
    },
  };
}

function resolveClientConfig(meta) {
  if (meta?.startAuthorized !== true) return null;
  const byPlatform = meta?.platformProfile || null;
  if (!byPlatform) return null;
  const base = baseVoiceConfig();

  return {
    ...base,
    ...byPlatform,
    turnDetection: {
      ...base.turnDetection,
      ...(byPlatform?.turnDetection || {}),
    },
  };
}

// ---------- Metadata registry ----------

const callRegistry = new Map();

function putCallMeta(meta, startAuthorized = false) {
  const key = normalizeUuid(meta.uuid);
  if (!key) return false;

  callRegistry.set(key, {
    uuid: key,
    createdAt: ts(),
    updatedAt: ts(),
    did: meta.did ? String(meta.did) : null,
    callerId: meta.callerId ? String(meta.callerId) : null,
    clientId: meta.clientId ? String(meta.clientId) : null,
    direction: meta.direction ? String(meta.direction).toUpperCase() : null,
    outboundContactId: meta.outboundContactId ? String(meta.outboundContactId) : null,
    assistantProfileId: meta.assistantProfileId ? String(meta.assistantProfileId) : null,
    channel: meta.channel ? String(meta.channel) : null,
    sipEndpoint: meta.sipEndpoint ? String(meta.sipEndpoint) : null,
    accountId: meta.accountId ? String(meta.accountId) : null,
    note: meta.note ? String(meta.note) : null,
    platformProfile: meta.platformProfile || null,
    startAuthorized: startAuthorized === true,
    raw: meta,
  });
  return true;
}

function getCallMeta(uuid) {
  const m = callRegistry.get(normalizeUuid(uuid));
  if (!m) return null;
  m.updatedAt = ts();
  return m;
}

setInterval(() => {
  const cutoff = ts() - CONFIG.keepMetadataMs;
  for (const [key, value] of callRegistry.entries()) {
    if (value.updatedAt < cutoff) callRegistry.delete(key);
  }
}, 60_000).unref();

function tryParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    try {
      return JSON.parse(raw.replace(/\\,/g, ','));
    } catch {
      return JSON.parse(raw.replace(/\\/g, ''));
    }
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8') || '{}';
        resolve(tryParseJson(raw));
      } catch (err) {
        reject(err);
      }
    });

    req.on('error', reject);
  });
}

// ---------- Outbound dialer ----------

const outboundInFlight = new Map();
let outboundDialerTimer = null;
let outboundDialerRunning = false;

function execCommand(command, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    exec(command, { timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function readAsteriskSipStatus(command) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/sudo', ['-n', '/usr/sbin/asterisk', '-rx', command], {
      timeout: 5000, maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function requestPlatformOutboundJob() {
  if (!CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken) return null;
  const response = await platformPostJson(
      '/internal/voice/outbound/next',
      {},
      Math.max(CONFIG.platformApiTimeoutMs, 5000)
  );
  if (!response?.job || !response?.profile) return null;
  return { job: response.job, profile: response.profile };
}

async function releasePlatformOutboundJob(outboundContactId, reason) {
  if (!outboundContactId || !CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken) return null;
  return platformPostJson(
      '/internal/voice/outbound/release',
      { outboundContactId, reason },
      Math.max(CONFIG.platformApiTimeoutMs, 5000)
  ).catch((err) => {
    logErr('[OUTBOUND]', `release failed: ${String(err?.message || err)}`);
    return null;
  });
}

async function releasePlatformOutboundJobWithoutAttempt(outboundContactId, reason) {
  if (!outboundContactId || !CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken) return null;
  return platformPostJson(
      '/internal/voice/outbound/release',
      { outboundContactId, reason, countAttempt: false },
      Math.max(CONFIG.platformApiTimeoutMs, 5000)
  ).catch((err) => {
    logErr('[OUTBOUND]', `release failed: ${String(err?.message || err)}`);
    return null;
  });
}

async function installOutboundCallFile(fileName, content) {
  const tmpPath = path.join('/tmp', fileName);
  const stagingFileName = `.${fileName}.${process.pid}.${Date.now()}.tmp`;
  const stagingPath = path.join(CONFIG.asteriskOutgoingStagingDir, stagingFileName);
  const destPath = path.join(CONFIG.asteriskOutgoingDir, fileName);
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    await execCommand(
        `sudo /usr/bin/install -d -o asterisk -g asterisk -m 0750 ${shellQuote(CONFIG.asteriskOutgoingDir)} ${shellQuote(CONFIG.asteriskOutgoingStagingDir)}`
    );
    await execCommand(`sudo /usr/bin/install -o asterisk -g asterisk -m 0640 ${shellQuote(tmpPath)} ${shellQuote(stagingPath)}`);
    if (isSipRecoveryBlocked()) throw new Error('SIP recovery is in progress');
    await execCommand(`sudo /usr/local/lib/callsec/publish-outbound-call.cjs ${shellQuote(stagingFileName)} ${shellQuote(fileName)}`);
    return destPath;
  } catch (err) {
    await execCommand(`sudo /bin/rm -f ${shellQuote(stagingPath)}`, 5000).catch(() => null);
    throw err;
  } finally {
    fs.unlink(tmpPath, () => {});
  }
}

function parseArchivedCallStatus(text) {
  const match = String(text || '').match(/^Status:\s*(.+)$/mi);
  return match ? match[1].trim() : '';
}

async function sudoFileExists(filePath) {
  try {
    await execCommand(`sudo /usr/bin/test -f ${shellQuote(filePath)}`, 5000);
    return true;
  } catch {
    return false;
  }
}

async function sudoReadTextFile(filePath) {
  const { stdout } = await execCommand(`sudo /bin/cat ${shellQuote(filePath)}`, 5000);
  return stdout || '';
}

async function scanOutboundDoneFiles() {
  for (const [uuid, item] of [...outboundInFlight.entries()]) {
    const donePath = path.join(CONFIG.asteriskOutgoingDoneDir, item.fileName);
    const doneExists = await sudoFileExists(donePath);
    if (!doneExists) {
      if (Date.now() - item.createdAt > Math.max(120000, (CONFIG.outboundWaitTimeSec + 90) * 1000)) {
        outboundInFlight.delete(uuid);
        log('[OUTBOUND]', `timeout uuid=${uuid} contact=${item.job.id}; releasing queued call without counting attempt`);
        await releasePlatformOutboundJobWithoutAttempt(item.job.id, 'outbound call file timed out');
      }
      continue;
    }

    let status = '';
    try {
      status = parseArchivedCallStatus(await sudoReadTextFile(donePath));
    } catch (err) {
      logErr('[OUTBOUND]', `failed to read archived call file ${donePath}: ${err.message}`);
    }

    outboundInFlight.delete(uuid);
    log('[OUTBOUND]', `archived uuid=${uuid} contact=${item.job.id} status=${status || '-'}`);

    if (/failed|expired/i.test(status)) {
      const direction = getQueuedCallDirection(item.profile);
      await sendPlatformCallLog({
        assistantProfileId: item.profile.assistantProfileId,
        outboundContactId: item.job.id,
        direction,
        customerPhone: item.job.phone,
        status: 'MISSED',
        callUuid: uuid,
        durationSeconds: 0,
        summary: `${direction === 'INBOUND' ? 'Inbound test call' : 'Outbound call'} was not answered or failed before AI conversation. Asterisk status: ${status || 'unknown'}.`,
      });
    }
  }
}

async function outboundDialerTick() {
  if (outboundDialerRunning) return;
  outboundDialerRunning = true;

  try {
    await scanOutboundDoneFiles();

    const maxConcurrent = Math.max(1, CONFIG.outboundMaxConcurrent);
    // Rejected jobs must not keep one tick running indefinitely.
    for (let claims = 0; claims < maxConcurrent && outboundInFlight.size < maxConcurrent; claims += 1) {
      const next = await requestPlatformOutboundJob();
      if (!next) break;

      const { job, profile } = next;
      const phone = normalizeDialPhone(job.phone);
      if (!phone) {
        await releasePlatformOutboundJob(job.id, 'invalid phone');
        continue;
      }

      const outboundCallerId = getOutboundCallerId(profile);
      if (!outboundCallerId) {
        logErr('[OUTBOUND]', `client reserved number is missing for contact=${job.id}; call was not queued`);
        await releasePlatformOutboundJobWithoutAttempt(job.id, 'client reserved number is missing');
        continue;
      }

      let installedSipRoutes;
      try {
        installedSipRoutes = readSipRoutes(CONFIG.sipRoutesFile);
      } catch {
        installedSipRoutes = {};
      }
      const sipRoute = getOutboundSipRoute(profile, installedSipRoutes);
      if (!sipRoute) {
        logErr('[OUTBOUND]', `dedicated SIP route is not ready for contact=${job.id}`);
        await releasePlatformOutboundJobWithoutAttempt(job.id, 'dedicated SIP route is not ready');
        continue;
      }

      const sipHealth = await checkSipLineHealth(sipRoute, { runAsterisk: readAsteriskSipStatus });
      if (!sipHealth.ready) {
        logErr('[OUTBOUND]', `dedicated SIP line is temporarily unavailable for contact=${job.id}; reason=${sipHealth.reason}`);
        await releasePlatformOutboundJobWithoutAttempt(job.id, 'dedicated SIP line temporarily unavailable');
        continue;
      }

      const uuid = crypto.randomUUID();
      const normalizedUuid = normalizeUuid(uuid);
      const direction = getQueuedCallDirection(profile);
      const meta = {
        uuid,
        did: outboundCallerId,
        sipEndpoint: sipRoute.endpoint,
        callerId: phone,
        clientId: profile.clientId || profile.assistantProfileId,
        assistantProfileId: profile.assistantProfileId,
        direction,
        outboundContactId: job.id,
        platformProfile: profile,
        note: 'outbound_dialer',
      };

      putCallMeta(meta);

      const fileName = `ai-secretary-${safeName(job.id)}-${normalizedUuid}.call`;
      const content = buildOutboundCallFile({
        uuid,
        phone,
        profile,
        job,
        installedSipRoutes,
        outboundContext: CONFIG.outboundContext,
        outboundExtension: CONFIG.outboundExtension,
        outboundWaitTimeSec: CONFIG.outboundWaitTimeSec,
      });

      try {
        await installOutboundCallFile(fileName, content);
        outboundInFlight.set(normalizedUuid, {
          fileName,
          job: { ...job, phone },
          profile,
          createdAt: Date.now(),
        });
        log('[OUTBOUND]', `queued contact=${job.id} phone=${phone} uuid=${uuid}`);
      } catch (err) {
        callRegistry.delete(normalizedUuid);
        logErr('[OUTBOUND]', `failed to install call file for ${phone}: ${String(err?.message || err)}`);
        await releasePlatformOutboundJobWithoutAttempt(job.id, 'failed to create Asterisk call file');
      }
    }
  } catch (err) {
    logErr('[OUTBOUND]', String(err?.message || err));
  } finally {
    outboundDialerRunning = false;
  }
}

function scheduleOutboundDialer(delayMs = CONFIG.outboundDialerIntervalMs) {
  if (outboundDialerTimer) clearTimeout(outboundDialerTimer);
  outboundDialerTimer = setTimeout(() => {
    outboundDialerTick().finally(() => scheduleOutboundDialer());
  }, Math.max(1000, delayMs));
  outboundDialerTimer.unref?.();
}

function startOutboundDialer() {
  if (!CONFIG.outboundDialerEnabled) {
    log('[OUTBOUND]', 'dialer disabled');
    return;
  }
  if (!CONFIG.platformApiBaseUrl || !CONFIG.voiceServiceToken) {
    logErr('[OUTBOUND]', 'dialer requires Platform API integration');
    return;
  }
  log('[OUTBOUND]', `dialer enabled interval=${CONFIG.outboundDialerIntervalMs}ms max=${CONFIG.outboundMaxConcurrent}`);
  scheduleOutboundDialer(1000);
}

// ---------- Call start authorization ----------

async function authorizeCallStart(body) {
  const key = normalizeUuid(body?.uuid);
  if (!/^[a-f0-9]{32}$/.test(key)) return { action: 'HANGUP', meta: null, reason: 'invalid_uuid' };
  const existing = getCallMeta(key);
  const mergedBody = { ...(existing?.raw || {}), ...body, uuid: key, platformProfile: null };
  delete mergedBody.startAuthorized;

  function reject(reason) {
    putCallMeta({ ...mergedBody, ...(existing?.raw || {}), uuid: key, platformProfile: null });
    return { action: 'HANGUP', meta: getCallMeta(key), reason };
  }

  // A queued UUID cannot be rebound to another tenant, phone, line or channel.
  for (const field of ['did', 'callerId', 'assistantProfileId', 'outboundContactId', 'direction', 'sipEndpoint', 'channel']) {
    if (!existing?.[field] || !body?.[field]) continue;
    const normalize = field === 'did' || field === 'callerId'
      ? normalizeDialPhone
      : field === 'direction' ? (value) => String(value).toUpperCase() : String;
    if (normalize(existing[field]) !== normalize(body[field])) return reject('call_identity_changed');
  }

  putCallMeta(mergedBody);
  const profile = await resolvePlatformProfile(mergedBody);
  if (!profile) return reject('profile_unavailable');
  const action = String(profile.action || '').toUpperCase();
  if (action !== 'HANGUP') {
    if ((mergedBody.assistantProfileId && mergedBody.assistantProfileId !== profile.assistantProfileId) ||
        (mergedBody.direction && String(mergedBody.direction).toUpperCase() !== profile.direction) ||
        (mergedBody.outboundContactId && mergedBody.outboundContactId !== profile.outboundContact?.id)) {
      return reject('profile_identity_changed');
    }
    if (mergedBody.outboundContactId && (
      normalizeDialPhone(mergedBody.did) !== normalizeDialPhone(profile.outboundCallerId) ||
      mergedBody.sipEndpoint !== profile.outboundSipLine?.endpoint
    )) return reject('sip_route_changed');
  }

  putCallMeta({
    ...mergedBody,
    platformProfile: profile,
    clientId: profile.clientId || profile.assistantProfileId || null,
    assistantProfileId: profile.assistantProfileId || null,
    direction: profile.direction || mergedBody.direction,
    outboundContactId: profile.outboundContact?.id || null,
    accountId: profile.account?.id || profile.userId || null,
  }, true);
  return { action: action === 'HANGUP' ? 'HANGUP' : 'OK', meta: getCallMeta(key), reason: profile.reason || null };
}

// ---------- Metadata HTTP server ----------

const metadataServer = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ts: nowIso() }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/call/start') {
      const token = req.headers['x-metadata-token'];
      if (token !== CONFIG.metadataToken) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }

      const body = await readJsonBody(req);
      const result = await authorizeCallStart(body);
      const saved = result.meta;
      if (!saved) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'uuid required' }));
        return;
      }

      log('[META]', `saved uuid=${saved.uuid} did=${saved.did || '-'} callerId=${saved.callerId || '-'} clientId=${saved.clientId || '-'} action=${result.action} reason=${result.reason || '-'}`);
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(result.action);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/call/meta') {
      const uuid = url.searchParams.get('uuid');
      const meta = getCallMeta(uuid);
      res.writeHead(meta ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: !!meta, meta }));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'not found' }));
  } catch (err) {
    logErr('[META]', err.message);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'internal_error' }));
  }
});

metadataServer.listen(CONFIG.metadataPort, CONFIG.metadataHost, () => {
  log('[META]', `listening on ${CONFIG.metadataHost}:${CONFIG.metadataPort}`);
});

// ---------- OpenAI session builders ----------

const DEFAULT_TRANSCRIPTION_PROMPT = `
Русский телефонный разговор с AI-секретарём.
Ожидаются короткие ответы, имена, телефоны, адреса, названия компаний, услуг, товаров, дат и времени.
Сохраняй короткие русские ответы как короткие ответы: да, нет, ага, алло, повтори, тот же номер.
Не заменяй слова из сценария случайными фамилиями или похожими по звучанию словами.
`.trim();

const SECRETARY_RUNTIME_INSTRUCTIONS = `
ОПЕРАЦИОННЫЕ ПРАВИЛА AI-СЕКРЕТАРЯ:
- Следуй сценарию профиля, который пришёл из сайта, и не придумывай бизнес-правила вне этого сценария.
- Задавай только один уточняющий вопрос за раз.
- Если нужно имя и подтверждение номера, сначала спроси имя. После ответа клиента отдельно уточни номер.
- Если ты только что попросил имя, а клиент ответил коротким словом, принимай его как имя только если это похоже на имя.
- В ответе «меня зовут …» не присоединяй к имени часть следующего слова, дату или время. Не придумывай фамилию и не меняй имя из-за склонения. При сверке говори «Имя: …» в именительном падеже.
- Если клиент повторяет имя после твоей реплики, считай это исправлением. Не повторяй отвергнутый вариант. При расхождении один раз попроси назвать имя по буквам. Подтверждение телефона или времени не подтверждает спорное имя.
- Не считай именем служебные слова связи и реакции: "алло", "ой", "да", "нет", "ага", "повтори", "не слышу", "связь оборвалась".
- Если короткий ответ похож на редкое имя, например "Алли", принимай его как имя. Если сомневаешься, уточни: "Как вас записать?"
- Не начинай длинный ответ со служебных фраз вроде "сейчас уточню", если можно сразу дать полезный ответ.
- Если ответ получается длинным, разбей его на короткое подтверждение и один короткий вопрос.
- Если клиент отвечает "да", "ага", "верно", "всё хорошо" после вопроса подтверждения, считай это подтверждением.
- Не диктуй номер телефона клиента по цифрам без прямой просьбы. Для подтверждения номера спрашивай: "Подтверждаете номер, с которого звоните?"
- Если клиент сам просит продиктовать номер, произнеси все цифры полностью и в конце добавь "верно?".
- Если разговор зашёл в тупик или клиент явно просит человека, используй доступные правила переадресации.
- Сценарий клиента является единственным источником его услуг, товаров, цен, расписания, ограничений и желаемого результата разговора.
- Не переноси правила, термины или факты из других компаний и предыдущих разговоров.
- Не утверждай, что внешнее действие выполнено, если его не подтвердил доступный инструмент или сам сценарий не требует только зафиксировать заявку.
- Никогда не подменяй выбранные клиентом дату, время, услугу, количество или другой существенный параметр ближайшим вариантом. Если вариант недоступен, объясни это и запроси новый выбор.
- Перед необратимым действием коротко повтори существенные параметры и получи явное подтверждение клиента. Ответ на другой вопрос не считается подтверждением.
- Не говори от женского лица, если выбран мужской или нейтральный голос. Не используй женские формы вроде "готова", "записала", "передала", "администраторша", если профиль явно не требует женский голос и женскую роль.
- Если пол роли не задан явно, говори нейтрально: "могу помочь", "запись сделана", "уточню". Не называй себя девушкой, женщиной, администраторшей или мастерицей.
- Телефонный эконом-режим: каждый ответ максимум одно короткое предложение до 12 слов, кроме финального итога.
- Не произноси фразы-заполнители: "давайте аккуратно", "сейчас подумаю", "важный момент", "секунду", "сейчас уточню", если можно сразу спросить или ответить.
- После итогового сообщения дождись подтверждения клиента. Если клиент перебил, уточняет или исправляет данные, ответь на это и не прощайся.
- Только после подтверждения клиента, что всё верно и вопросов нет, закончи явной прощальной фразой.
`.trim();

const MASCULINE_OR_NEUTRAL_VOICES = new Set([
  'alloy', 'ash', 'ballad', 'echo', 'sage', 'verse', 'cedar',
  ...voiceCatalog.filter((voice) => voice.liveOnly && voice.presentation === 'masculine').map((voice) => voice.id),
]);

function buildVoicePersonaInstruction(voice) {
  const normalizedVoice = String(voice || '').trim().toLowerCase();

  if (MASCULINE_OR_NEUTRAL_VOICES.has(normalizedVoice)) {
    return [
      `Выбран голос "${normalizedVoice}". Он должен звучать как мужской или нейтральный AI-секретарь.`,
      'Говори от мужского лица или безлично-нейтрально.',
      'Запрещено использовать женские формы и женскую роль: "готова", "записала", "передала", "администраторша", "девушка", "мастерица".',
    ].join(' ');
  }

  return [
    `Выбран голос "${normalizedVoice || 'default'}".`,
    'Сохраняй роль AI-секретаря последовательной и не меняй пол роли внутри разговора.',
    'Если профиль не задаёт пол явно, говори нейтрально и избегай гендерных форм.',
  ].join(' ');
}

function getClientTimeZone(clientCfg) {
  return String(clientCfg?.account?.timeZone || clientCfg?.timeZone || 'Europe/Moscow').trim() || 'Europe/Moscow';
}

function isCalendarToolEnabled(clientCfg) {
  return String(clientCfg?.account?.google?.status || '').toUpperCase() === 'CONNECTED';
}

function getReferenceLocalDateTime(timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const value = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${value.year}-${value.month}-${value.day} ${value.hour}:${value.minute}:${value.second} ${timeZone}`;
  } catch {
    return new Date().toISOString();
  }
}

function buildCalendarToolInstruction(clientCfg) {
  if (!isCalendarToolEnabled(clientCfg)) {
    return [
      'Внутреннее правило: Google Calendar у этого аккаунта не подключён, инструмента календаря нет.',
      'Не говори клиенту про отсутствие Google Calendar и не пытайся проверять или изменять события во внешней системе.',
      'Следуй сценарию аккаунта. Не заявляй, что календарное событие создано, перенесено или отменено.',
      'Если сценарий требует только принять и зафиксировать заявку, собери нужные данные и честно подтверди именно приём заявки.',
    ].join(' ');
  }

  const timeZone = getClientTimeZone(clientCfg);
  return [
    'Google Calendar is a generic event store for this account scenario. An event may be an appointment, lesson, delivery, order readiness time, visit, rental, callback, or any other time-bound item described by the account scenario.',
    'Use callsec_calendar_action with FIND_SLOTS only when the scenario requires exclusive availability before accepting a time.',
    'Use FIND_APPOINTMENTS when the caller wants to find, cancel, or move an existing calendar event but does not remember its exact date or time. It searches only events matching the caller phone.',
    'FIND_SLOTS requires rangeStartDateTime, rangeEndDateTime, and durationMinutes. If the caller named an exact time, also set requestedStartDateTime to that exact ISO 8601 time. Offer only slots returned by the tool.',
    'Set availabilityMode=EXCLUSIVE when one event occupies a person or resource and overlapping events are forbidden. Set availabilityMode=PARALLEL for time-bound orders, deliveries, reminders, or other events that the scenario allows at the same time.',
    'For EXCLUSIVE events, call FIND_SLOTS before CREATE. For PARALLEL events, do not reject the requested time merely because another event overlaps; CREATE still enforces explicit working hours and breaks from the scenario.',
    'Do not invent capacity rules. Follow explicit scenario rules; when they are absent, appointments and resource reservations are EXCLUSIVE, while orders, deliveries, reminders, and callbacks are PARALLEL.',
    'For a move, after identifying the existing event and collecting the new time, call RESCHEDULE directly. RESCHEDULE preserves the event availability mode, checks relevant constraints, and excludes the event being moved. Never implement a move as CANCEL plus CREATE.',
    'У тебя подключён инструмент Google Calendar callsec_calendar_action.',
    `Рабочая временная зона клиента: ${timeZone}. Текущее локальное время: ${getReferenceLocalDateTime(timeZone)}.`,
    'Когда клиент хочет создать, перенести или отменить событие, сначала собери только данные, которые требует сценарий этого аккаунта.',
    'Не добавляй обязательные поля от себя: для одного клиента это услуга и мастер, для другого состав заказа и адрес, для третьего тема урока.',
    'Не отправляй владельцу для подтверждения обычные календарные действия. Передача владельцу нужна только для тупика, явной просьбы поговорить с человеком или ситуации вне сценария.',
    'Для CREATE обязательны дата, время и все существенные данные, прямо требуемые сценарием. Номер звонящего уже доступен как внутренний факт.',
    'Результат FIND_SLOTS является только списком предложений, а не выбором клиента. Не выбирай слот самостоятельно.',
    'Список предложений FIND_SLOTS может быть ограничен. Нельзя объявлять точное время занятым только потому, что его нет среди первых предложений: проверь названное клиентом время через requestedStartDateTime.',
    'Если клиент отверг предложенные окна или назвал другое время, не используй старый слот. Для EXCLUSIVE-события проверь новое время и попроси явно подтвердить точные дату и время перед CREATE.',
    'Для RESCHEDULE нужны данные, достаточные для поиска старого события, и новое время. Не спрашивай заново уже известные данные, если событие можно найти по телефону и времени.',
    'При переносе найденного события сразу вызывай RESCHEDULE с его старым и новым временем: этот вызов не считает переносимое событие конфликтом.',
    'Для CANCEL нужны старая дата/время или дата, имя или подтверждённый номер.',
    'Перед подтверждением создания, переноса или отмены обязательно вызови callsec_calendar_action и дождись результата. Без успешного результата инструмента запрещено подтверждать успех.',
    'Перед CREATE или RESCHEDULE кратко повтори существенные данные из сценария, дату и время и дождись явного подтверждения именно этих данных.',
    'Если клиент говорит "перенести", "перенос", "поменять время" или "сдвинуть", действие всегда RESCHEDULE, никогда CREATE.',
    'Для CREATE передавай startDateTime и endDateTime в ISO 8601 с UTC offset. Для RESCHEDULE передавай старое время в targetStartDateTime или targetDate и новое время в startDateTime/endDateTime. Для CANCEL передавай targetStartDateTime или targetDate.',
    'Если инструмент вернул conflict, скажи, что это время занято, и попроси другое время. Если not_found, уточни дату, время или имя. Если created, cancelled или rescheduled, подтверди результат коротко.',
    'Не говори "передам владельцу", "ожидайте подтверждения" или "запрос зафиксирован" для обычных календарных действий.',
  ].join(' ');
}

function buildCalendarToolDefinition() {
  return {
    type: 'function',
    name: 'callsec_calendar_action',
    description: [
      'Find live availability or caller events, create, cancel, or reschedule a time-bound event in the connected Google Calendar.',
      'Works for appointments, orders, deliveries, lessons, visits, callbacks, rentals, and other account-defined scenarios.',
      'Call this only after collecting the details required by the account scenario and before confirming success to the caller.',
    ].join(' '),
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['FIND_SLOTS', 'FIND_APPOINTMENTS', 'CREATE', 'CANCEL', 'RESCHEDULE'],
          description: 'Calendar action to perform.',
        },
        title: {
          type: 'string',
          description: 'Short scenario-specific event title, for example "Мужская стрижка" or "Доставка заказа №42". Omit if unknown.',
        },
        customerName: {
          type: 'string',
          description: 'Customer name. Omit if unknown.',
        },
        reason: {
          type: 'string',
          description: 'Service, order, delivery, lesson, callback reason, or other event purpose. Omit if unknown.',
        },
        availabilityMode: {
          type: 'string',
          enum: ['EXCLUSIVE', 'PARALLEL'],
          description: 'EXCLUSIVE forbids overlapping events for a booked person/resource. PARALLEL allows overlap for orders, deliveries, reminders, callbacks, and other scenario-defined concurrent events. Omit on RESCHEDULE to preserve the existing event mode.',
        },
        targetStartDateTime: {
          type: 'string',
          description: 'Existing event start time for CANCEL or RESCHEDULE, ISO 8601 with UTC offset. Omit if unknown.',
        },
        targetDate: {
          type: 'string',
          description: 'Existing event date as YYYY-MM-DD for CANCEL, RESCHEDULE, or FIND_APPOINTMENTS when exact time is unknown. Omit if unknown.',
        },
        startDateTime: {
          type: 'string',
          description: 'New event start time for CREATE or RESCHEDULE, ISO 8601 with UTC offset. Omit if not applicable.',
        },
        endDateTime: {
          type: 'string',
          description: 'New event end time for CREATE or RESCHEDULE, ISO 8601 with UTC offset. Omit if unknown.',
        },
        requestedStartDateTime: {
          type: 'string',
          description: 'Exact time explicitly requested by the caller for FIND_SLOTS, ISO 8601 with UTC offset. Set this whenever the caller named a precise time.',
        },
        rangeStartDateTime: {
          type: 'string',
          description: 'Start of the period to inspect for FIND_SLOTS or FIND_APPOINTMENTS, ISO 8601 with UTC offset.',
        },
        rangeEndDateTime: {
          type: 'string',
          description: 'End of the period to inspect for FIND_SLOTS or FIND_APPOINTMENTS, ISO 8601 with UTC offset. FIND_SLOTS must not exceed 14 days.',
        },
        durationMinutes: {
          type: 'integer',
          minimum: 5,
          maximum: 480,
          description: 'Event duration for FIND_SLOTS. Infer it from the scenario; use 30 only when no duration is provided.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 10,
          description: 'Maximum number of slots to return for FIND_SLOTS. Usually request 3.',
        },
      },
      required: ['action'],
    },
  };
}

function buildSessionUpdate(clientCfg, callMeta) {
  const callerNumber = String(callMeta?.callerId || '').trim();
  const direction = String(clientCfg.direction || callMeta?.direction || 'INBOUND').toUpperCase();
  const contactName = String(clientCfg?.outboundContact?.name || '').trim();
  const callerInstruction = callerNumber
      ? direction === 'OUTBOUND'
          ? `\n- Это исходящий звонок. Номер клиента, которому звоним: ${callerNumber}${contactName ? `. Имя контакта: ${contactName}` : ''}.`
          : `\n- Номер телефона, с которого звонят: ${callerNumber}. Используй его как внутренний факт для записи. Не диктуй его по цифрам без прямой просьбы клиента; для подтверждения спроси: "Подтверждаете номер, с которого звоните?"`
      : '';
  const cachedGreetingWasPlayed = clientCfg?.greetingAudioPlayed === true;
  const directionInstruction = direction === 'OUTBOUND'
      ? cachedGreetingWasPlayed
          ? 'Это исходящий звонок от AI-секретаря. Приветствие уже было воспроизведено. Не повторяй его; после ответа клиента уточни, удобно ли говорить, затем действуй по сценарию пользователя. Не говори, что клиент сам позвонил.'
          : 'Это исходящий звонок от AI-секретаря. Сначала коротко представься по greetingText, уточни, удобно ли говорить, затем действуй по сценарию пользователя. Не говори, что клиент сам позвонил.'
      : '';
  const greetingInstruction = cachedGreetingWasPlayed
      ? `Приветствие уже воспроизведено дословно: "${clientCfg.greetingText}". Не произноси его повторно и продолжай с первой реплики клиента.`
      : '';
  const runtimeInstructions = [
    clientCfg.instructions,
    SECRETARY_RUNTIME_INSTRUCTIONS,
    buildCalendarToolInstruction(clientCfg),
    buildVoicePersonaInstruction(clientCfg.voice),
    directionInstruction,
    greetingInstruction,
    callerInstruction.trim(),
  ].filter(Boolean).join('\n\n');
  const inputTranscription = {
    model: clientCfg.transcriptionModel,
    language: clientCfg.language,
  };

  const transcriptionPrompt = clientCfg.transcriptionPrompt || DEFAULT_TRANSCRIPTION_PROMPT;

  if (transcriptionPrompt) {
    inputTranscription.prompt = clampTranscriptionPrompt(transcriptionPrompt);
  }

  const tools = isCalendarToolEnabled(clientCfg) ? [buildCalendarToolDefinition()] : [];
  const session = {
    type: 'realtime',
    model: clientCfg.realtimeModel || CONFIG.realtimeModel,
    output_modalities: ['audio'],
    instructions: runtimeInstructions,
    max_output_tokens: clientCfg.maxResponseOutputTokens,
    audio: {
      input: {
        format: {
          type: 'audio/pcm',
          rate: CONFIG.modelSampleRate,
        },
        noise_reduction: { type: CONFIG.noiseReductionType },
        turn_detection: {
          type: 'server_vad',
          create_response: true,
          interrupt_response: true,
          silence_duration_ms: clientCfg.turnDetection.silenceDurationMs,
          prefix_padding_ms: clientCfg.turnDetection.prefixPaddingMs,
          threshold: clientCfg.turnDetection.threshold,
        },
        transcription: {
          ...inputTranscription,
        },
      },
      output: {
        format: {
          type: 'audio/pcm',
          rate: CONFIG.modelSampleRate,
        },
        voice: clientCfg.voice,
        speed: 1.0,
      },
    },
    truncation: 'auto',
  };

  if (tools.length > 0) {
    session.tools = tools;
    session.tool_choice = 'auto';
  }

  return {
    type: 'session.update',
    session,
  };
}

function normalizeIntentText(text) {
  const normalized = String(text || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  return normalized;
}

const FORWARD_HUMAN_TARGETS = [
  'оператор',
  'оператора',
  'сотрудник',
  'сотрудника',
  'менеджер',
  'менеджера',
  'владелец',
  'владельца',
  'создател',
  'человек',
  'человека',
  'живой',
  'живым',
  'специалист',
  'специалиста',
  'коллег',
];

function hasForwardHumanTarget(normalized) {
  return FORWARD_HUMAN_TARGETS.some((phrase) => normalized.includes(phrase));
}

function shouldForwardUserText(text) {
  const normalized = normalizeIntentText(text);
  if (!normalized) return false;

  const hasHumanTarget = hasForwardHumanTarget(normalized);
  if (!hasHumanTarget) return false;

  const negatesHumanRequest = [
    'не хочу говорить с',
    'не хочу поговорить с',
    'не хочу разговаривать с',
    'не нужен',
    'не нужна',
    'не надо',
    'не перевод',
    'не переключ',
    'не соедин',
  ].some((phrase) => normalized.includes(phrase));
  if (negatesHumanRequest) return false;

  return [
    'хочу говорить',
    'хочу поговорить',
    'буду говорить',
    'говорить с',
    'разговаривать с',
    'дай',
    'дайте',
    'позови',
    'позовите',
    'приведи',
    'приведите',
    'соедини',
    'соедините',
    'переведи',
    'переведите',
    'переключи',
    'переключите',
    'переадресуй',
    'переадресуйте',
    'передай',
    'передайте',
    'нужен',
    'нужна',
  ].some((phrase) => normalized.includes(phrase));
}

function shouldForwardAssistantText(text) {
  const normalized = normalizeIntentText(text);

  if (!normalized) return false;

  const hasForwardAction = [
    'переадрес',
    'перевож',
    'перевед',
    'перевод',
    'соедин',
    'переключ',
    'передаю',
    'передам',
    'передач',
    'запрос на',
    'заявка на',
    'обращение к',
  ].some((phrase) => normalized.includes(phrase));
  const hasHumanTarget = hasForwardHumanTarget(normalized);

  return hasForwardAction && hasHumanTarget;
}

function buildGreetingResponse(clientCfg) {
  return {
    type: 'response.create',
    response: {
      instructions: clientCfg.greetingInstruction || [
        'Say exactly and completely only this phrase.',
        'Do not rephrase, shorten, add greetings, comments or extra words:',
        clientCfg.greetingText,
      ].join(' '),
      max_output_tokens: clientCfg.maxResponseOutputTokens,
    },
  };
}

// ---------- AudioSocket server ----------

const audioServer = net.createServer((socket) => {
  let forwardTimer = null;

  const connId = crypto.randomUUID().slice(0, 8);
  const startedAt = ts();
  const callTiming = createCallTiming(startedAt);

  socket.setNoDelay(true);
  socket.setKeepAlive(true, 10_000);

  log('[TCP]', `connected ${connId} from ${socket.remoteAddress}:${socket.remotePort}`);

  let buffer = Buffer.alloc(0);
  let uuidHex = null;
  let closed = false;
  let totalTextSpeech = "";

  let meta = null;
  let clientCfg = baseVoiceConfig();
  let sessionDir = null;
  let transcriptPath = null;
  let realtimeTranscriptTextPath = null;
  let processedTranscriptPath = null;
  let callerAudioTranscriptPath = null;
  let diarizedTranscriptPath = null;
  let diarizedTranscriptJsonPath = null;
  let metaPath = null;

  let callerWav = null;
  let assistantWav = null;
  let talkWav = null;
  let talkAssistantFrames = [];

  let ws = null;
  let liveSession = null;
  let liveCallState = null;
  let liveTranscript = null;
  let liveTranscriptPending = [];
  let liveTranscriptFinalized = false;
  let liveStateTimer = null;
  let livePendingActions = 0;
  let liveAudiblePlaybackUntil = 0;
  let liveFailureHandled = false;
  let liveInputDroppedMs = 0;
  let liveRecentInputLoss = [];
  let sessionReady = false;
  let responseActive = false;
  let cancelRequested = false;
  let redirectRequested = false;
  let skipFinalCallLog = false;
  let currentResponseId = null;
  let handshakeTimer = null;

  let outboundQueue = [];
  let outboundPumping = false;
  let outboundTimers = new Set();
  let outboundGeneration = 0;
  let outboundAssemble = Buffer.alloc(0);
  let outboundNextFrameAtMs = 0;
  let outboundUnderflowStartedAtMs = 0;
  let outboundHasStarted = false;

  
  const START_BUFFER_FRAMES = Math.max(1, CONFIG.outboundStartBufferFrames);
  const RESUME_BUFFER_FRAMES = Math.max(1, CONFIG.outboundResumeBufferFrames);
  const SEND_FRAMES_PER_TICK = Math.max(1, CONFIG.outboundSendFramesPerTick);

  let responseAudioDone = false;

  let pendingAssistantTranscript = '';
  let greetingSent = false;
  let cachedGreetingPlayed = false;
  let preSessionInputPcm24 = [];
  let preSessionInputBytes = 0;
  let voiceConfirmationAttempts = 0;
  let suppressNextEchoResponse = false;
  const assistantTranscriptHistory = [];
  let pendingFinalHangupReason = null;
  let finalHangupTimer = null;
  let assistantPlaybackUntil = 0;
  let lastInputLevel = 0;
  const handledToolCallIds = new Set();
  const functionCallNames = new Map();

  const downsample24to8 = createDownsampler24kTo8k();
  const MAX_PRE_SESSION_INPUT_BYTES = CONFIG.modelSampleRate * 2 * 5;

  function isLiveCall() {
    return clientCfg.realtimeModel === 'gpt-live-1.1';
  }

  function flushLiveTranscriptLog() {
    if (!transcriptPath || !liveTranscriptPending.length) return;
    try {
      fs.appendFileSync(transcriptPath, liveTranscriptPending.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf8');
      liveTranscriptPending = [];
    } catch (err) {
      summary.logs.liveTranscriptWriteError = String(err?.code || 'WRITE_FAILED');
      logErr('[POSTCALL]', 'could not persist native Live transcript fragments');
    }
  }

  function finishLiveTranscript() {
    if (!liveTranscript || liveTranscriptFinalized) return;
    flushLiveTranscriptLog();
    totalTextSpeech = liveTranscript.toText();
    const turns = liveTranscript.getTurns();
    summary.turns.user = turns.filter((turn) => turn.role === 'user').length;
    summary.turns.assistant = turns.filter((turn) => turn.role === 'assistant').length;
    summary.logs.liveTranscript = liveTranscript.stats();
    liveTranscriptFinalized = true;
  }

  const summary = {
    connId,
    uuid: null,
    startedAt: nowIso(),
    endedAt: null,
    durationMs: 0,
    remoteAddress: socket.remoteAddress,
    remotePort: socket.remotePort,
    did: null,
    callerId: null,
    clientId: null,
    direction: null,
    outboundContactId: null,
    model: CONFIG.realtimeModel,
    voice: null,
    confirmedVoice: null,
    bytesFromAsterisk: 0,
    bytesToAsterisk: 0,
    pcm24BytesToOpenAI: 0,
    pcm24BytesFromOpenAI: 0,
    callerFrames: 0,
    assistantFrames: 0,
    talkFrames: 0,
    recordings: {
      caller: null,
      assistant: null,
      talk: null,
    },
    logs: {
      realtime: null,
      processed: null,
      processedStatus: 'pending',
      processedError: null,
    },
    platform: {
      assistantProfileId: null,
      logStatus: 'pending',
      logId: null,
      logError: null,
    },
    dtmf: [],
    turns: {
      user: 0,
      assistant: 0,
    },
    playout: {
      underflows: 0,
      underflowMs: 0,
      maxUnderflowMs: 0,
    },
    openaiUsage: [],
    closeReason: null,
    greetingSource: null,
  };

  function redirectCallToMobile(reason = 'manual') {
    if (closed) {
      log('[FWD]', `skip redirect (${reason}): call already closed`);
      return;
    }
    if (redirectRequested) {
      log('[FWD]', `skip duplicate redirect (${reason})`);
      return;
    }

    if (clientCfg?.forwardingEnabled !== true || meta?.platformProfile?.forwardingEnabled !== true) {
      log('[FWD]', `forwarding disabled (${reason})`);
      return;
    }

    const ch = meta?.channel;
    if (!ch) {
      logErr('[FWD]', 'no channel in metadata, cannot redirect');
      return;
    }

    const forwardPhone = normalizeForwardPhone(meta.platformProfile.forwardPhone);
    if (!forwardPhone) {
      logErr('[FWD]', 'no forwardPhone configured, cannot redirect');
      return;
    }
    if (forwardPhone.length < 5 || forwardPhone.length > 15) {
      logErr('[FWD]', `invalid forwardPhone length for ${forwardPhone}`);
      return;
    }

    let sipRoute = null;
    try {
      sipRoute = matchingSipRoute(clientCfg?.outboundSipLine, meta?.did, readSipRoutes(CONFIG.sipRoutesFile));
    } catch {
      // A missing or stale host route must never use the shared legacy line.
    }
    if (!sipRoute || meta?.sipEndpoint !== sipRoute.endpoint) {
      logErr('[FWD]', 'dedicated SIP route is not ready, cannot redirect');
      return;
    }

    redirectRequested = true;
    summary.escalated = true;
    summary.escalationReason = reason;
    const cliCommand = `channel redirect ${ch} ${CONFIG.forwardContext},${forwardPhone},1`;
    exec(`/usr/bin/sudo /usr/sbin/asterisk -rx ${shellQuote(cliCommand)}`, (err, stdout, stderr) => {
      if (err) {
        logErr('[FWD]', `redirect failed: ${err.message}`);
        if (isLiveCall()) {
          summary.escalated = false;
          requestCallHangup('live_forward_failed', { skipFinalLog: false });
        }
        return;
      }

      log('[FWD]', `redirect sent for ${ch} to ${forwardPhone} (${reason})`);
      if (stdout?.trim()) log('[FWD]', stdout.trim());
      if (stderr?.trim()) logErr('[FWD]', stderr.trim());
    });
  }

  function requestCallHangup(reason = 'manual', options = {}) {
    if (closed) {
      log('[HANGUP]', `skip hangup (${reason}): call already closed`);
      return;
    }

    if (options.skipFinalLog !== false) {
      skipFinalCallLog = true;
    }
    const ch = meta?.channel;
    if (!ch) {
      log('[HANGUP]', `no channel in metadata; closing AudioSocket only (${reason})`);
      socket.destroy();
      return;
    }

    const cliCommand = `channel request hangup ${ch}`;
    exec(`/usr/bin/sudo /usr/sbin/asterisk -rx ${shellQuote(cliCommand)}`, (err, stdout, stderr) => {
      if (err) {
        logErr('[HANGUP]', `hangup failed: ${err.message}`);
        socket.destroy();
        return;
      }

      log('[HANGUP]', `hangup requested for ${ch} (${reason})`);
      if (stdout?.trim()) log('[HANGUP]', stdout.trim());
      if (stderr?.trim()) logErr('[HANGUP]', stderr.trim());
      socket.end();
    });
  }

  function scheduleFinalHangupAfterPlayback(reason = 'assistant_completed') {
    if (closed || finalHangupTimer) return;

    pendingFinalHangupReason = null;
    const waitForPlaybackMs = Math.max(0, assistantPlaybackUntil - Date.now());
    const delayMs = Math.max(CONFIG.finalHangupDelayMs, waitForPlaybackMs + CONFIG.finalHangupDelayMs);

    log('[HANGUP]', `scheduled after final assistant phrase in ${delayMs}ms (${reason})`);
    finalHangupTimer = setTimeout(() => {
      outboundTimers.delete(finalHangupTimer);
      finalHangupTimer = null;
      requestCallHangup(reason, { skipFinalLog: false });
    }, delayMs);
    finalHangupTimer.unref?.();
    outboundTimers.add(finalHangupTimer);
  }

  function getPlatformAction() {
    return String(clientCfg?.action || meta?.platformProfile?.action || '').toUpperCase();
  }

  function initFiles() {
    const datePart = new Date().toISOString().slice(0, 10);
    const didPart = safeName(meta?.did || 'no_did');
    const callerPart = safeName(meta?.callerId || 'anonymous');
    const uuidPart = safeName(uuidHex || connId);
    const sessionPart = `${Date.now()}_${callerPart}_${uuidPart}`;

    sessionDir = path.join(
        CONFIG.recordsDir,
        didPart,
        datePart,
        sessionPart
    );
    ensureDir(sessionDir);

    callerWav = openWav(path.join(sessionDir, 'caller_8k.wav'), 8000);
    summary.recordings.caller = 'caller_8k.wav';

    if (CONFIG.recordAssistantWav) {
      assistantWav = openWav(path.join(sessionDir, 'assistant_8k.wav'), 8000);
      summary.recordings.assistant = 'assistant_8k.wav';
    }

    if (CONFIG.recordTalkWav) {
      talkWav = openWav(path.join(sessionDir, 'talk_8k_stereo.wav'), 8000, 2);
      summary.recordings.talk = 'talk_8k_stereo.wav';
    }

    transcriptPath = path.join(sessionDir, 'transcript.jsonl');
    realtimeTranscriptTextPath = path.join(sessionDir, 'transcript_realtime.txt');
    processedTranscriptPath = path.join(sessionDir, 'transcript_processed.txt');
    callerAudioTranscriptPath = path.join(sessionDir, 'transcript_caller_audio.txt');
    diarizedTranscriptPath = path.join(sessionDir, 'transcript_diarized.txt');
    diarizedTranscriptJsonPath = path.join(sessionDir, 'transcript_diarized.json');
    metaPath = path.join(sessionDir, 'meta.json');
    summary.logs.realtime = 'transcript_realtime.txt';
    summary.logs.processed = 'transcript_processed.txt';
    summary.logs.callerAudio = 'transcript_caller_audio.txt';
    summary.logs.diarized = 'transcript_diarized.txt';
    summary.logs.diarizedJson = 'transcript_diarized.json';

    summary.uuid = uuidHex;
    summary.did = meta?.did || null;
    summary.callerId = meta?.callerId || null;
    summary.clientId = meta?.clientId || clientCfg.clientId || null;
    summary.direction = clientCfg.direction || meta?.direction || 'INBOUND';
    summary.outboundContactId = clientCfg?.outboundContact?.id || meta?.outboundContactId || null;
    summary.model = clientCfg.realtimeModel || CONFIG.realtimeModel;
    summary.voice = clientCfg.voice;
    summary.confirmedVoice = null;
    summary.platform.assistantProfileId = clientCfg.assistantProfileId || null;

    writeJson(metaPath, { summary, meta, clientCfg });
  }

  function persistMeta() {
    if (!metaPath) return;
    const timing = callTiming.snapshot(ts());
    summary.endedAt = new Date(timing.endedAt).toISOString();
    summary.durationMs = timing.durationMs;
    writeJson(metaPath, { summary, meta, clientCfg });
  }

  function pushTranscript(role, text, extra = {}) {
    if (!transcriptPath || !text) return;
    appendJsonl(transcriptPath, {
      ts: nowIso(),
      role,
      text,
      ...extra,
    });
  }

  function commitAssistantTranscript(text, extra = {}) {
    const clean = String(text || '').trim();
    if (!clean) return false;

    const previous = assistantTranscriptHistory.at(-1);
    if (previous && spokenTextSimilarity(previous, clean) >= 0.96) {
      return false;
    }

    assistantTranscriptHistory.push(clean);
    if (assistantTranscriptHistory.length > 12) assistantTranscriptHistory.shift();
    summary.turns.assistant += 1;
    totalTextSpeech += `\nAssi: ${clean}`;
    log('[TTS-TXT]', clean);
    pushTranscript('assistant', clean, extra);
    return true;
  }

  function findAssistantEchoMatch(userText) {
    const candidates = [pendingAssistantTranscript, ...assistantTranscriptHistory.slice(-6)].filter(Boolean);
    return candidates.find((candidate) => isLikelyAssistantEcho(userText, candidate)) || null;
  }

  function findTranscriptionPromptLeak(userText) {
    return findLikelyTranscriptionPromptLeak(userText, [
      clientCfg.greetingText,
      clientCfg.instructions,
      clientCfg.transcriptionPrompt,
    ].filter(Boolean));
  }

  function normalizePhoneForCallHeader(value) {
    const raw = String(value || '').trim();
    const digits = raw.replace(/\D/g, '');

    if (!digits) {
      return raw || 'unknown';
    }
    if (digits.length === 11 && digits.startsWith('8')) {
      return `+7${digits.slice(1)}`;
    }
    if (digits.length === 10 && digits.startsWith('9')) {
      return `+7${digits}`;
    }
    if (raw.startsWith('+')) {
      return `+${digits}`;
    }

    return `+${digits}`;
  }

  function getCallTranscriptHeader() {
    const direction = String(clientCfg.direction || meta?.direction || summary.direction || 'INBOUND').toUpperCase() === 'OUTBOUND'
        ? 'out'
        : 'in';
    const phone = normalizePhoneForCallHeader(summary.callerId || meta?.callerId || clientCfg?.outboundContact?.phone || 'unknown');

    return `call ${direction} ${phone} end`;
  }

  async function persistPlatformCallLog(transcriptText, status) {
    const assistantProfileId = clientCfg.assistantProfileId || summary.platform.assistantProfileId || null;
    const direction = String(clientCfg.direction || meta?.direction || summary.direction || 'INBOUND').toUpperCase() === 'OUTBOUND'
        ? 'OUTBOUND'
        : 'INBOUND';
    const outboundContactId = clientCfg?.outboundContact?.id || meta?.outboundContactId || summary.outboundContactId || null;
    if (!assistantProfileId && !summary.did) {
      return;
    }

    const durationSeconds = getCompletedCallSeconds(summary.durationMs || (ts() - startedAt));
    const recordingUrl = sessionDir && summary.recordings.playback
        ? path.join(sessionDir, summary.recordings.playback)
        : sessionDir && summary.recordings.talk
        ? path.join(sessionDir, summary.recordings.talk)
        : sessionDir && summary.recordings.caller
            ? path.join(sessionDir, summary.recordings.caller)
            : undefined;

    const response = await sendPlatformCallLog({
      assistantProfileId,
      callUuid: uuidHex || meta?.uuid || undefined,
      did: summary.did || undefined,
      outboundContactId: outboundContactId || undefined,
      direction,
      customerPhone: summary.callerId || 'unknown',
      status,
      durationSeconds,
      summary: status === 'ESCALATED'
          ? `Call was escalated to the account owner. Direction ${direction}, DID ${summary.did || '-'}, caller ${summary.callerId || '-'}.`
          : `Call was handled by the AI secretary. Direction ${direction}, DID ${summary.did || '-'}, caller ${summary.callerId || '-'}.`,
      transcript: transcriptText || undefined,
      recordingUrl,
    });

    if (response?.log?.id) {
      summary.platform.logStatus = 'ok';
      summary.platform.logId = response.log.id;
      summary.platform.logError = null;
      persistMeta();
    } else {
      summary.platform.logStatus = 'failed';
      summary.platform.logError = 'Platform API did not return a call log id';
      persistMeta();
      throw new Error(summary.platform.logError);
    }
  }

  async function persistFinalCallLog(transcriptText, status) {
    try {
      await persistPlatformCallLog(transcriptText, status);
      return true;
    } catch (err) {
      const message = String(err?.message || err);
      // The API may already have committed and sent Telegram before its response was lost.
      logErr('[POSTCALL]', `platform log failed; transcript retained locally, no direct Telegram resend: ${message}`);
      return false;
    }
  }

  function sendFinalCallLog(rawLog) {
    const realtimeLog = String(rawLog || '').trim();
    const callHeader = getCallTranscriptHeader();
    const realtimeText = `${callHeader}\n${realtimeLog}`.trimEnd();
    const sanitized = sanitizeRealtimeTranscript(realtimeLog, {
      greetingText: clientCfg.greetingText,
      instructions: clientCfg.instructions,
      transcriptionPrompt: clientCfg.transcriptionPrompt,
    });
    const safeRealtimeLog = sanitized.text;
    let fallbackText = `${callHeader}\n${safeRealtimeLog}`.trimEnd();
    const rawStats = getRawTranscriptStats(safeRealtimeLog);

    if (sanitized.suppressed.length > 0) {
      summary.turns.postCallSuppressed = sanitized.suppressed.length;
      log('[POSTCALL]', `suppressed ${sanitized.suppressed.length} transcript leak/echo turn(s)`);
    }

    if (realtimeTranscriptTextPath) {
      fs.writeFileSync(realtimeTranscriptTextPath, realtimeText + '\n', 'utf8');
    }

    const canRecoverLiveCallerAudio = isLiveCall() && summary.callerFrames > 0 && sessionDir && summary.recordings.caller;
    if ((rawStats.userTurns === 0 || rawStats.turns < CONFIG.postCallLogMinRawTurns) && !canRecoverLiveCallerAudio) {
      summary.logs.processedStatus = 'skipped';
      summary.logs.processedError = `not enough realtime transcript turns: user=${rawStats.userTurns}, assistant=${rawStats.assistantTurns}`;
      summary.logs.processedAt = nowIso();
      if (processedTranscriptPath) {
        fs.writeFileSync(processedTranscriptPath, fallbackText + '\n', 'utf8');
      }
      persistMeta();
      persistFinalCallLog(fallbackText, redirectRequested ? 'ESCALATED' : 'SUCCESS')
          .catch((err) => logErr('[POSTCALL]', `fallback post-call handling failed: ${String(err?.message || err)}`));
      return;
    }

    buildProcessedCallLog(safeRealtimeLog, {
      did: summary.did,
      callerId: summary.callerId,
      clientId: summary.clientId,
      direction: summary.direction,
      greetingText: clientCfg.greetingText,
      instructions: clientCfg.instructions,
      transcriptionPrompt: clientCfg.transcriptionPrompt,
      nativeLiveTranscript: isLiveCall(),
      onReconciled: (text) => { fallbackText = (callHeader + '\n' + text).trimEnd(); },
      callerWavPath: sessionDir && summary.recordings.caller
          ? path.join(sessionDir, summary.recordings.caller)
          : null,
      conversationWavPath: sessionDir && summary.recordings.playback
          ? path.join(sessionDir, summary.recordings.playback)
          : sessionDir && summary.recordings.talk
              ? path.join(sessionDir, summary.recordings.talk)
              : null,
      callerAudioTranscriptPath,
      diarizedTranscriptPath,
      diarizedTranscriptJsonPath,
    }).then(async (processed) => {
      const clean = String(processed || '').trim();
      if (!clean) throw new Error('processed log is empty');

      const telegramText = `${callHeader}\n${clean}`;
      if (processedTranscriptPath) {
        fs.writeFileSync(processedTranscriptPath, telegramText + '\n', 'utf8');
      }
      summary.logs.processedStatus = 'ok';
      summary.logs.processedError = null;
      summary.logs.processedAt = nowIso();
      persistMeta();
      await persistFinalCallLog(telegramText, redirectRequested ? 'ESCALATED' : 'SUCCESS');
    }).catch(async (err) => {
      const message = String(err?.message || err);
      logErr('[POSTCALL]', message);
      summary.logs.processedStatus = 'failed';
      summary.logs.processedError = message.slice(0, 500);
      summary.logs.processedAt = nowIso();
      if (processedTranscriptPath) {
        fs.writeFileSync(processedTranscriptPath, fallbackText + '\n', 'utf8');
      }
      persistMeta();
      await persistFinalCallLog(
          fallbackText,
          redirectRequested ? 'ESCALATED' : 'SUCCESS'
      );
    });
  }

  function appendTalkFrame(callerFrame) {
    if (!talkWav) return;
    const assistantFrame = talkAssistantFrames.length ? talkAssistantFrames.shift() : null;
    appendStereoPcm16Frame(talkWav, callerFrame, assistantFrame, CONFIG.asteriskFrameBytes);
    summary.talkFrames += 1;
  }

  function rememberAssistantTalkFrame(frame) {
    if (!talkWav || !frame?.length) return;
    talkAssistantFrames.push(Buffer.from(frame));
  }

  function flushTalkAssistantTail() {
    if (!talkWav) return;
    while (talkAssistantFrames.length) {
      appendStereoPcm16Frame(
          talkWav,
          null,
          talkAssistantFrames.shift(),
          CONFIG.asteriskFrameBytes
      );
      summary.talkFrames += 1;
    }
  }

  function clearOutboundAudio(reason = 'clear') {
    responseAudioDone = false;
    pendingFinalHangupReason = null;
    finalHangupTimer = null;
    outboundQueue = [];
    outboundAssemble = Buffer.alloc(0);
    outboundNextFrameAtMs = 0;
    outboundUnderflowStartedAtMs = 0;
    outboundHasStarted = false;
    assistantPlaybackUntil = 0;

    for (const t of outboundTimers) clearTimeout(t);
    outboundTimers.clear();

    outboundGeneration += 1;
    outboundPumping = false;

    log('[AUDIO-OUT]', `${reason}; generation=${outboundGeneration}`);
  }

  function queuePcm8ToAsterisk(pcm8) {
    if (!pcm8?.length || closed) return;

    outboundAssemble = outboundAssemble.length
        ? Buffer.concat([outboundAssemble, pcm8])
        : Buffer.from(pcm8);

    while (outboundAssemble.length >= CONFIG.asteriskFrameBytes) {
      const frame = outboundAssemble.subarray(0, CONFIG.asteriskFrameBytes);
      outboundQueue.push(frame);
      outboundAssemble = outboundAssemble.subarray(CONFIG.asteriskFrameBytes);
      assistantPlaybackUntil = Math.max(assistantPlaybackUntil, Date.now()) + CONFIG.asteriskFrameMs;
    }

    const needFrames = isLiveCall() ? 1 : outboundHasStarted ? RESUME_BUFFER_FRAMES : START_BUFFER_FRAMES;

    if (!outboundPumping && outboundQueue.length >= needFrames) {
      if (outboundUnderflowStartedAtMs) {
        const underflowMs = Math.max(0, Date.now() - outboundUnderflowStartedAtMs);
        summary.playout.underflowMs += underflowMs;
        summary.playout.maxUnderflowMs = Math.max(summary.playout.maxUnderflowMs, underflowMs);
        log('[AUDIO-OUT]', `buffer recovered after ${underflowMs}ms; queued=${outboundQueue.length}`);
        outboundUnderflowStartedAtMs = 0;
      }
      pumpOutbound();
    }
  }

  function flushOutboundTail() {
    responseAudioDone = true;

    if (outboundAssemble.length) {
      const last = Buffer.alloc(CONFIG.asteriskFrameBytes);
      outboundAssemble.copy(last, 0, 0, outboundAssemble.length);
      outboundQueue.push(last);
      outboundAssemble = Buffer.alloc(0);
      assistantPlaybackUntil = Math.max(assistantPlaybackUntil, Date.now()) + CONFIG.asteriskFrameMs;
    }

    if (!outboundPumping && outboundQueue.length) {
      pumpOutbound();
    }
  }

  function playCachedGreeting() {
    const greetingAudio = clientCfg?.greetingAudio;
    if (!clientCfg.autoGreeting || !greetingAudio?.pcm24Base64) return false;

    const encoding = String(greetingAudio.encoding || '').toLowerCase();
    const sampleRate = Number(greetingAudio.sampleRate);
    const cachedVoice = String(greetingAudio.voice || '').trim().toLowerCase();
    const selectedVoice = String(clientCfg.voice || '').trim().toLowerCase();

    if (encoding !== 'pcm_s16le' || sampleRate !== CONFIG.modelSampleRate) {
      logErr('[GREETING]', `unsupported cached audio ${encoding || '-'}@${sampleRate || 0}`);
      return false;
    }
    if (cachedVoice && selectedVoice && cachedVoice !== selectedVoice) {
      logErr('[GREETING]', `cached voice mismatch cached=${cachedVoice} selected=${selectedVoice}`);
      return false;
    }

    let pcm24;
    try {
      pcm24 = Buffer.from(String(greetingAudio.pcm24Base64), 'base64');
    } catch (err) {
      logErr('[GREETING]', `invalid base64: ${err.message}`);
      return false;
    }

    if (pcm24.length < 2 || pcm24.length % 2 !== 0 || pcm24.length > 4_800_000) {
      logErr('[GREETING]', `invalid PCM size=${pcm24.length}`);
      return false;
    }

    const downsampleGreeting = createDownsampler24kTo8k();
    const pcm8 = downsampleGreeting(pcm24);
    if (!pcm8.length) return false;

    greetingSent = true;
    cachedGreetingPlayed = true;
    clientCfg.greetingAudioPlayed = true;
    summary.greetingSource = 'cached_tts';
    commitAssistantTranscript(clientCfg.greetingText, { source: 'cached_greeting' });
    queuePcm8ToAsterisk(pcm8);
    flushOutboundTail();
    log('[GREETING]', `cached greeting queued voice=${selectedVoice || '-'} pcm24=${pcm24.length} pcm8=${pcm8.length}`);
    return true;
  }

  function bufferInputUntilSessionReady(pcm24) {
    if (!cachedGreetingPlayed || !pcm24?.length || preSessionInputBytes >= MAX_PRE_SESSION_INPUT_BYTES) return;
    const remaining = MAX_PRE_SESSION_INPUT_BYTES - preSessionInputBytes;
    const chunk = pcm24.length > remaining ? pcm24.subarray(0, remaining) : pcm24;
    preSessionInputPcm24.push(Buffer.from(chunk));
    preSessionInputBytes += chunk.length;
  }

  function flushPreSessionInput() {
    if (!sessionReady || !preSessionInputPcm24.length) return;
    for (const pcm24 of preSessionInputPcm24) {
      summary.pcm24BytesToOpenAI += pcm24.length;
      safeWsSend({
        type: 'input_audio_buffer.append',
        audio: pcm24.toString('base64'),
      });
    }
    log('[PCM-IN]', `flushed ${preSessionInputBytes} buffered bytes after session ready`);
    preSessionInputPcm24 = [];
    preSessionInputBytes = 0;
  }

  function pumpOutbound() {
    if (closed || outboundPumping) return;
    if (!outboundQueue.length) return;

    outboundPumping = true;
    outboundHasStarted = true;
    outboundNextFrameAtMs = performance.now();

    const myGeneration = outboundGeneration;

    const scheduleNextTick = () => {
      if (closed || myGeneration !== outboundGeneration || !outboundPumping) return;
      const delayMs = getNextTickDelayMs({
        nowMs: performance.now(),
        nextFrameAtMs: outboundNextFrameAtMs,
        maxDelayMs: CONFIG.asteriskFrameMs,
      });
      const timer = setTimeout(() => {
        outboundTimers.delete(timer);
        sendTick();
      }, delayMs);

      outboundTimers.add(timer);
    };

    const sendTick = () => {
      if (closed || myGeneration !== outboundGeneration) {
        outboundPumping = false;
        return;
      }

      const nowMs = performance.now();
      const dueFrames = getDueFrameCount({
        nowMs,
        nextFrameAtMs: outboundNextFrameAtMs,
        frameMs: CONFIG.asteriskFrameMs,
        maxFrames: SEND_FRAMES_PER_TICK,
      });
      if (!dueFrames) {
        scheduleNextTick();
        return;
      }

      let sent = 0;

      while (sent < dueFrames && outboundQueue.length) {
        const chunk = outboundQueue.shift();

        try {
          socket.write(makeFrame(TYPE_PCM_8K, chunk));
          summary.bytesToAsterisk += chunk.length;
          summary.assistantFrames += 1;
          rememberAssistantTalkFrame(chunk);

          if (assistantWav) {
            appendWav(assistantWav, chunk);
          }
        } catch (err) {
          logErr('[AUDIO-OUT]', err.message);
          outboundPumping = false;
          return;
        }

        sent += 1;
      }

      outboundNextFrameAtMs += sent * CONFIG.asteriskFrameMs;

      if (!outboundQueue.length) {
        outboundPumping = false;
        outboundNextFrameAtMs = 0;

        if (!responseAudioDone) {
          outboundUnderflowStartedAtMs = Date.now();
          summary.playout.underflows += 1;
          log('[AUDIO-OUT]', `underflow waiting for more audio; count=${summary.playout.underflows}`);
        } else {
          outboundHasStarted = false;
        }

        return;
      }

      scheduleNextTick();
    };

    sendTick();
  }

  function safeWsSend(obj) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      logErr('[OA]', `send failed: ${err.message}`);
      return false;
    }
  }

  function parseToolArguments(rawArguments) {
    if (!rawArguments) return {};
    if (typeof rawArguments === 'object') return rawArguments;

    try {
      return JSON.parse(String(rawArguments));
    } catch (err) {
      throw new Error(`invalid tool arguments: ${err.message}`);
    }
  }

  function normalizeCalendarToolArgs(args) {
    const action = String(args?.action || '').toUpperCase();
    const allowed = new Set(['FIND_SLOTS', 'FIND_APPOINTMENTS', 'CREATE', 'CANCEL', 'RESCHEDULE']);
    const normalized = {
      action: allowed.has(action) ? action : 'NONE',
    };

    const availabilityMode = String(args?.availabilityMode || '').toUpperCase();
    if (availabilityMode === 'EXCLUSIVE' || availabilityMode === 'PARALLEL') {
      normalized.availabilityMode = availabilityMode;
    }

    for (const key of [
      'title',
      'customerName',
      'reason',
      'targetStartDateTime',
      'targetDate',
      'startDateTime',
      'endDateTime',
      'requestedStartDateTime',
      'rangeStartDateTime',
      'rangeEndDateTime',
    ]) {
      const value = args?.[key];
      if (value != null && String(value).trim()) {
        normalized[key] = String(value).trim();
      }
    }

    for (const key of ['durationMinutes', 'limit']) {
      const value = Number(args?.[key]);
      if (Number.isInteger(value) && value > 0) {
        normalized[key] = value;
      }
    }

    return normalized;
  }

  function buildCalendarToolFailureOutput(message) {
    return {
      ok: false,
      result: {
        status: 'error',
        reason: message || 'CALENDAR_TOOL_FAILED',
      },
      assistantInstruction: [
        'Календарное действие сейчас не удалось выполнить технически.',
        'Коротко извинись, не подтверждай календарное действие как выполненное, уточни данные или предложи другое время.',
        'Владельцу передавай только если клиент явно просит человека.',
      ].join(' '),
    };
  }

  function extractFunctionCall(evt) {
    const item = evt?.item || evt;
    const callId = evt?.call_id || item?.call_id;
    const name = evt?.name || item?.name || functionCallNames.get(callId);
    const rawArguments = evt?.arguments || item?.arguments;

    if (name !== 'callsec_calendar_action' || !callId) {
      return null;
    }

    return { callId, rawArguments };
  }

  async function handleCalendarToolCall(evt) {
    const call = extractFunctionCall(evt);
    if (!call || handledToolCallIds.has(call.callId)) return;
    handledToolCallIds.add(call.callId);

    const output = await executeCalendarToolCall(call);
    if (closed) return;

    safeWsSend({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: call.callId,
        output: JSON.stringify(output),
      },
    });

    safeWsSend({
      type: 'response.create',
      response: {
        instructions: output?.assistantInstruction || 'Коротко сообщи клиенту результат календарного действия.',
        max_output_tokens: clientCfg.maxResponseOutputTokens,
      },
    });
  }

  async function executeCalendarToolCall(call, nameCheck) {
    let output;
    try {
      const args = normalizeCalendarToolArgs(parseToolArguments(call.rawArguments));
      if (args.action === 'NONE') {
        throw new Error('missing or unsupported calendar action');
      }
      if (!clientCfg.assistantProfileId) {
        throw new Error('assistant profile id is missing');
      }

      const needsName = nameCheck && ['FIND_SLOTS', 'CREATE'].includes(args.action);
      const name = needsName ? nameCheck.check(liveTranscript.getTurns()) : null;
      if (args.action === 'CREATE' && name) {
        const evidence = await name;
        if (closed || redirectRequested) return { ok: false, error: 'CALL_ENDED' };
        if (nameCheck.blocksBooking(evidence, args)) {
          return {
            ok: false, result: { status: 'skipped', reason: 'CUSTOMER_NAME_NEEDS_CONFIRMATION' },
            assistantInstruction: 'Запись не создана. ' + nameCheck.advice(evidence),
          };
        }
      }

      log('[CAL]', `tool call ${call.callId} ${JSON.stringify(args)}`);

      output = await sendPlatformCalendarAction({
        assistantProfileId: clientCfg.assistantProfileId,
        callUuid: uuidHex || undefined,
        customerPhone: meta?.callerId || '',
        direction: clientCfg.direction || meta?.direction || 'INBOUND',
        transcript: (isLiveCall() && liveTranscript ? liveTranscript.toText() : totalTextSpeech).slice(-30_000),
        action: args,
      });

      if (args.action === 'FIND_SLOTS' && name) {
        const evidence = await name;
        if (evidence) {
          output = { ...output, assistantInstruction: [output?.assistantInstruction, nameCheck.advice(evidence)].filter(Boolean).join(' ') };
        }
      }
      log('[CAL]', `tool result ${call.callId} ${JSON.stringify(output?.result || output)}`);
    } catch (err) {
      output = buildCalendarToolFailureOutput(String(err?.message || err));
      logErr('[CAL]', `tool failed ${call.callId}: ${String(err?.message || err)}`);
    }

    return output;
  }

  function cancelActiveResponse(reason = 'barge-in') {
    if (!responseActive || cancelRequested) return;
    if (safeWsSend({ type: 'response.cancel' })) {
      cancelRequested = true;
      log('[OA]', `response.cancel (${reason})`);
    }
  }

  function cleanup(closeReason = 'normal') {
    if (forwardTimer) {
      clearTimeout(forwardTimer);
      forwardTimer = null;
    }
    if (closed) return;
    closed = true;
    callTiming.finish(ts());
    summary.closeReason = closeReason;
    if (liveStateTimer) clearInterval(liveStateTimer);
    const liveDrain = liveSession?.close().catch((err) => logErr('[LIVE]', `finalization failed: ${err.message}`));

    clearOutboundAudio('cleanup');

    if (handshakeTimer) clearTimeout(handshakeTimer);

    try {
      if (ws && ws.readyState === WebSocket.OPEN) ws.close();
    } catch {}

    flushTalkAssistantTail();
    closeWav(callerWav);
    closeWav(assistantWav);
    closeWav(talkWav);

    if (CONFIG.recordPlaybackWav && sessionDir && summary.recordings.talk) {
      const stereoPath = path.join(sessionDir, summary.recordings.talk);
      const playbackName = 'talk_8k_playback.wav';
      const playbackPath = path.join(sessionDir, playbackName);

      try {
        const playback = createPlaybackWavFromStereo(stereoPath, playbackPath, {
          callerGain: CONFIG.playbackCallerGain,
          assistantGain: CONFIG.playbackAssistantGain,
          targetPeak: CONFIG.playbackTargetPeak,
        });
        summary.recordings.playback = playbackName;
        log('[REC]', `playback ${playbackName} frames=${playback.frames} scale=${playback.scale.toFixed(3)}`);
      } catch (err) {
        logErr('[REC]', `playback mix failed: ${String(err?.message || err)}`);
      }
    }

    persistMeta();

    const endedCallUuid = uuidHex || normalizeUuid(meta?.uuid || '');
    if (endedCallUuid) {
      notifyPlatformCallEnded({
        callUuid: endedCallUuid,
        outboundContactId:
            clientCfg?.outboundContact?.id || meta?.outboundContactId || summary.outboundContactId || undefined,
      }).catch((err) => {
        logErr('[CALL-END]', `platform notification failed: ${String(err?.message || err)}`);
      });
    }

    Promise.resolve(liveDrain).then(() => {
      finishLiveTranscript();
      liveCallState?.stop();
      if (!skipFinalCallLog) {
        const finalizeTimer = setTimeout(() => {
          const finalRawLog = totalTextSpeech;
          totalTextSpeech = "";
          sendFinalCallLog(finalRawLog);
        }, Math.max(0, CONFIG.postCallLogFinalizeDelayMs));
        finalizeTimer.unref?.();
      } else {
        log('[POSTCALL]', `skipped final log: ${closeReason}`);
      }
    }).catch((err) => logErr('[POSTCALL]', `transcript finalization failed: ${String(err?.message || err)}`));

    if (sessionDir) {
      log('[CALL]', `saved ${sessionDir}`);
    }
  }

  function openLive() {
    if (liveSession || closed) return;
    if (!clientCfg.userId || !clientCfg.assistantProfileId || !proxyAgent || !CONFIG.openAiApiKey) {
      logErr('[LIVE]', 'Authorized profile, credentials and proxy are required for Live');
      requestCallHangup('live_not_authorized', { skipFinalLog: false });
      return;
    }
    const phoneGainDb = Object.hasOwn(livePhoneGains, clientCfg.voice) ? livePhoneGains[clientCfg.voice] : 0;
    const levelPhoneAudio = createVoiceLeveler(phoneGainDb);
    summary.livePhoneGainDb = phoneGainDb;
    const runtimeInstructions = buildSessionUpdate(clientCfg, meta).session.instructions;
    const transferPolicy = [
      `Transfer policy: on confirmed completion=${canForwardCall(clientCfg, 'completion')}; on logical stalemate=${canForwardCall(clientCfg, 'stalemate')}; explicit human request=${canForwardCall(clientCfg, 'explicit_human')}.`,
      'A question about the author, AI, or a demonstration is not itself a request to transfer. Never invent a customer request for a human.',
    ].join(' ');
    const tools = isCalendarToolEnabled(clientCfg) ? [buildCalendarToolDefinition()] : [];
    let inputOriginBytes;
    const nameCheck = createLiveNameCheck(async (turn) => {
      if (!CONFIG.postCallLogEnabled || !CONFIG.postCallAudioTranscriptionEnabled || closed || redirectRequested) return '';
      const clip = readNameAudio(callerWav, inputOriginBytes, turn);
      if (!clip) return '';
      return openAiTranscribeWav(clip, 2800, 'Русская телефонная речь. Запиши дословно только слышимые слова клиента, включая имя и его исправления. Не добавляй фамилию.');
    });
    tools.push({
      type: 'function', name: 'callsec_check_caller_name',
      description: 'Check the caller’s own introduction or name correction against caller-only speech. Not for third-party names. No booking or other side effect.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    });
    const namePolicy = 'При спорном имени или исправлении клиентом своего имени делегируй проверку через callsec_check_caller_name. До результата не повторяй догадку, не создавай запись. Если имя названо по буквам, используй это написание. Не добавляй имя в title и reason, передавай его через customerName.';
    if (clientCfg.forwardingEnabled === true && meta?.platformProfile?.forwardingEnabled === true) {
      tools.push({
        type: 'function', name: 'callsec_transfer_to_human',
        description: 'Transfer this call to its authorized owner only when the caller explicitly requests a human or the profile explicitly requires a transfer.',
        parameters: { type: 'object', properties: { reason: { type: 'string', enum: ['explicit_human', 'completion', 'stalemate'] } }, required: ['reason'], additionalProperties: false },
      });
    }
    tools.push({
      type: 'function', name: 'callsec_end_call',
      description: 'Request call completion only after the caller confirms that all questions are resolved or explicitly asks to end the call. The voice assistant must then say goodbye before the application disconnects.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
    });
    liveTranscript = createLiveTranscript();
    liveCallState = createLiveCallState({
      isFinalText: isAssistantFinalText,
      onFinish(reason) {
        if (closed || redirectRequested || liveFailureHandled) return;
        summary.liveFinishReason = reason;
        log('[LIVE]', 'completion: ' + reason);
        if (canForwardCall(clientCfg, 'completion')) {
          clearOutboundAudio('live_completed_transfer');
          redirectCallToMobile('live_completed_transfer');
        }
        if (!redirectRequested) requestCallHangup(reason, { skipFinalLog: false });
      },
    });
    liveStateTimer = setInterval(() => {
      if (closed) return;
      liveCallState.flush();
      flushLiveTranscriptLog();
      liveCallState.tick({ playbackUntil: liveAudiblePlaybackUntil, backendPending: livePendingActions > 0 || liveSession?.backendPending === true });
    }, 250);
    liveStateTimer.unref?.();
    const failLive = (reason) => {
      if (closed || redirectRequested || liveFailureHandled) return;
      liveFailureHandled = true;
      sessionReady = false;
      clearOutboundAudio(reason);
      if (canForwardCall(clientCfg, 'technical')) redirectCallToMobile(reason);
      if (!redirectRequested) requestCallHangup(reason, { skipFinalLog: false });
      liveSession?.close().catch(() => {});
    };
    liveSession = createLiveVoiceSession({
      apiKey: CONFIG.openAiApiKey,
      proxyAgent,
      voice: clientCfg.voice,
      backendModel: CONFIG.liveBackendModel,
      startHandshakeTimeout: CONFIG.wsCloseAfterNoSessionMs,
      instructions: [runtimeInstructions,
        transferPolicy,
        namePolicy,
        'Live conversation policy: Speak Russian. Listen while speaking; stop or shorten speech naturally when interrupted. Do not invent actions or claim that a booking or transfer succeeded without a backend result.',
        'Delegate calendar requests, explicit human-transfer requests, and call completion to the backend. After the caller confirms all questions are resolved, delegate call completion, then say one short goodbye. If the caller corrects anything, continue helping instead.',
      ].join('\n\n'),
      backendInstructions: [runtimeInstructions,
        transferPolicy,
        namePolicy,
        'You are the task backend, not the speaking voice. Preserve all business rules and confirmation requirements. Use only the provided tools. Return verified facts, outcomes, or one necessary question for the voice assistant. Never treat a request as already completed.',
        'Use callsec_end_call only after explicit caller confirmation that the conversation is finished. After its success instruct the voice assistant to say a brief goodbye. Use callsec_transfer_to_human only under the profile transfer rules or an explicit caller request.',
      ].join('\n\n'),
      tools,
      greetingText: clientCfg.autoGreeting ? stripSpeechMarkup(clientCfg.greetingText || '').trim() : '',
      greetingPlayed: false,
      onReady(session) {
        if (closed) return;
        if (session.audio?.output?.voice && session.audio.output.voice !== clientCfg.voice) {
          failLive('live_voice_mismatch');
          return false;
        }
        sessionReady = true;
        inputOriginBytes = callerWav?.bytes;
        summary.confirmedVoice = session.audio?.output?.voice || clientCfg.voice;
        summary.greetingSource = clientCfg.autoGreeting ? 'live' : null;
        log('[LIVE]', `session.started model=gpt-live-1.1 voice=${summary.confirmedVoice}`);
        persistMeta();
      },
      onAudio(pcm24) {
        if (closed || redirectRequested) return;
        summary.pcm24BytesFromOpenAI += pcm24.length;
        const audible = liveCallState.noteOutputAudio(pcm24);
        responseAudioDone = true;
        queuePcm8ToAsterisk(levelPhoneAudio(downsample24to8(pcm24)));
        if (audible) liveAudiblePlaybackUntil = assistantPlaybackUntil;
        if (outboundQueue.length > 100) failLive('live_playback_overrun');
      },
      onTranscript({ role, text, startMs, endMs }) {
        if (!liveTranscriptFinalized && liveTranscript) {
          if (liveTranscript.append({ role, text, startMs, endMs })) {
            liveTranscriptPending.push({ ts: nowIso(), role, text, startMs, endMs, source: 'live_delta' });
          }
        }
        if (!closed && !redirectRequested) {
          liveCallState.noteTranscriptDelta(role, text, { startMs, endMs });
        }
      },
      onUsage(usage) {
        summary.openaiUsage.push({ ts: nowIso(), provider: 'live_voice', usage });
        persistMeta();
      },
      onBackendUsage(usage) {
        summary.openaiUsage.push({ ts: nowIso(), provider: 'live_backend', usage });
      },
      onInputDrop({ milliseconds }) {
        liveInputDroppedMs += milliseconds;
        summary.liveInputDroppedMs = liveInputDroppedMs;
        const now = Date.now();
        liveRecentInputLoss = liveRecentInputLoss.filter((entry) => now - entry.at < 10_000);
        liveRecentInputLoss.push({ at: now, milliseconds });
        logErr('[LIVE]', `input backlog dropped ${milliseconds}ms; total=${liveInputDroppedMs}ms`);
        if (liveRecentInputLoss.reduce((sum, entry) => sum + entry.milliseconds, 0) >= 2000) failLive('live_input_overrun');
      },
      async onToolCall(call) {
        if (closed || redirectRequested) return { ok: false, error: 'CALL_ENDED' };
        livePendingActions += 1;
        try {
          if (call.name === 'callsec_check_caller_name') {
            const evidence = await nameCheck.check(liveTranscript.getTurns());
            return { ok: true, assistantInstruction: nameCheck.advice(evidence) };
          }
          if (call.name === 'callsec_calendar_action') {
            return await executeCalendarToolCall({ callId: call.callId, rawArguments: call.arguments }, nameCheck);
          }
          if (call.name === 'callsec_transfer_to_human' && clientCfg.forwardingEnabled === true) {
            let reason;
            try { reason = JSON.parse(call.arguments).reason; } catch { return { ok: false, error: 'INVALID_TRANSFER_REASON' }; }
            if (!['explicit_human', 'completion', 'stalemate'].includes(reason) || !canForwardCall(clientCfg, reason)) {
              return { ok: false, error: 'TRANSFER_NOT_ALLOWED' };
            }
            if (reason === 'completion') {
              liveCallState.requestFinish('live_assistant_completed');
              return { ok: true, completionRequested: true, assistantInstruction: 'Коротко заверши разговор прощальной фразой. Перевод ещё не выполнен.' };
            }
            clearOutboundAudio('live_human_transfer');
            redirectCallToMobile('live_human_transfer');
            return { ok: redirectRequested, transferRequested: redirectRequested };
          }
          if (call.name === 'callsec_end_call') {
            liveCallState.requestFinish('live_assistant_completed');
            return { ok: true, assistantInstruction: 'Коротко попрощайся. Не утверждай, что звонок уже отключён.' };
          }
          return { ok: false, error: 'UNSUPPORTED_TOOL' };
        } finally { livePendingActions -= 1; }
      },
      onError(error) {
        logErr('[LIVE]', `${error.code || 'error'}: ${error.message}`);
        failLive('live_provider_error');
      },
      onClose(result) {
        log('[LIVE]', `close expected=${result.expected} code=${result.code}`);
        if (!result.expected) failLive('live_connection_closed');
      },
    });
    liveSession.start().catch(() => failLive('live_start_failed'));
  }

  function openRealtime() {
    if (ws || !CONFIG.openAiApiKey) return;
    if (!proxyAgent) {
      logErr('[OA]', 'OPENAI_PROXY_URL is empty; refusing to open Realtime without proxy');
      return;
    }
    const realtimeModel = clientCfg.realtimeModel || CONFIG.realtimeModel;
    ws = new WebSocket(
        `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(realtimeModel)}`,
        {
          headers: {
            Authorization: `Bearer ${CONFIG.openAiApiKey}`,
          },
          handshakeTimeout: CONFIG.wsHandshakeTimeoutMs,
          agent: proxyAgent,
        }
    );

    handshakeTimer = setTimeout(() => {
      if (!sessionReady) {
        logErr('[OA]', 'session not ready in time');
      }
    }, CONFIG.wsCloseAfterNoSessionMs);

    ws.on('open', () => {
      log('[OA]', 'open');
      safeWsSend(buildSessionUpdate(clientCfg, meta));
    });

    ws.on('message', (raw) => {
      let evt;
      try {
        evt = JSON.parse(raw.toString());
      } catch {
        return;
      }

      switch (evt.type) {
        case 'session.created':
          log('[OA]', 'session.created');
          break;

        case 'session.updated':
          {
            const requestedVoice = String(clientCfg.voice || '').trim().toLowerCase();
            const confirmedVoice = String(evt.session?.audio?.output?.voice || '').trim().toLowerCase();
            summary.confirmedVoice = confirmedVoice || null;

            if (confirmedVoice && requestedVoice && confirmedVoice !== requestedVoice && voiceConfirmationAttempts < 1) {
              voiceConfirmationAttempts += 1;
              logErr('[OA]', `voice mismatch requested=${requestedVoice} confirmed=${confirmedVoice}; retrying session update`);
              safeWsSend(buildSessionUpdate(clientCfg, meta));
              persistMeta();
              break;
            }

            sessionReady = true;
            if (handshakeTimer) clearTimeout(handshakeTimer);
            log('[OA]', `session.updated voice=${confirmedVoice || 'unreported'} requested=${requestedVoice || 'default'}`);
            flushPreSessionInput();
            persistMeta();

            if (clientCfg.autoGreeting && !greetingSent) {
              greetingSent = safeWsSend(buildGreetingResponse(clientCfg));
            }
          }
          break;

        case 'input_audio_buffer.speech_started': {
          const now = Date.now();
          const likelyEcho = now < assistantPlaybackUntil + CONFIG.bargeInEchoGuardMs;
          const strongMic = lastInputLevel >= CONFIG.forceBargeInPcmThreshold;

          if (likelyEcho && !strongMic) {
            log('[OA]', `speech_started ignored (likely echo, level=${lastInputLevel})`);
            break;
          }

          log('[OA]', `speech_started accepted (level=${lastInputLevel})`);
          clearOutboundAudio('user_speech_started');

          if (responseActive) {
            cancelActiveResponse('speech_started');
          }
          break;
        }

        case 'input_audio_buffer.speech_stopped':
          log('[OA]', 'speech_stopped');
          break;

        case 'conversation.item.input_audio_transcription.completed': {
          const transcript = String(evt.transcript || '').trim();
          if (transcript) {
            const echoMatch = findAssistantEchoMatch(transcript);
            const promptLeak = findTranscriptionPromptLeak(transcript);
            if (echoMatch || promptLeak) {
              const reason = echoMatch ? 'assistant_echo' : 'transcription_prompt_leak';
              const similarity = echoMatch
                  ? spokenTextSimilarity(transcript, echoMatch)
                  : promptLeak.similarity;
              summary.turns.echo = (summary.turns.echo || 0) + 1;
              summary.turns[reason] = (summary.turns[reason] || 0) + 1;
              log('[ASR-ECHO]', `suppressed ${reason} similarity=${similarity.toFixed(2)}`);
              pushTranscript(reason, transcript, {
                itemId: evt.item_id || null,
                contentIndex: evt.content_index ?? null,
                similarity,
              });

              if (pendingAssistantTranscript) {
                commitAssistantTranscript(pendingAssistantTranscript, {
                  responseId: currentResponseId || null,
                  partial: true,
                  recoveredFromEcho: true,
                });
                pendingAssistantTranscript = '';
              }

              if (evt.item_id) {
                safeWsSend({ type: 'conversation.item.delete', item_id: evt.item_id });
              }
              if (responseActive) {
                suppressNextEchoResponse = false;
                cancelActiveResponse('assistant_echo');
              } else {
                suppressNextEchoResponse = true;
              }
              break;
            }

            summary.turns.user += 1;
            totalTextSpeech = totalTextSpeech + "\nUser: " + transcript;
            log('[ASR]', transcript);
            pushTranscript('user', transcript, {
              itemId: evt.item_id || null,
              contentIndex: evt.content_index ?? null,
            });
            if (shouldForwardUserText(transcript)) {
              log('[FWD]', `user requested human: ${transcript}`);
              clearOutboundAudio('user_forward_request');
              if (responseActive) {
                cancelActiveResponse('user_forward_request');
              }
              redirectCallToMobile('user_forward_request');
            }
          }
          break;
        }

        case 'conversation.item.input_audio_transcription.failed':
          logErr('[ASR]', JSON.stringify(evt));
          break;

        case 'response.created':
          if (pendingAssistantTranscript) {
            commitAssistantTranscript(pendingAssistantTranscript, {
              responseId: currentResponseId || null,
              partial: true,
              reason: 'next_response',
            });
          }
          responseActive = true;
          cancelRequested = false;
          responseAudioDone = false;
          currentResponseId = evt.response?.id || evt.response_id || null;
          pendingAssistantTranscript = '';
          log('[OA]', `response.created ${currentResponseId || ''}`.trim());
          if (suppressNextEchoResponse) {
            suppressNextEchoResponse = false;
            cancelActiveResponse('assistant_echo');
          }
          break;

        case 'response.output_item.added':
        case 'conversation.item.created':
          if (evt.item?.type === 'function_call' && evt.item.call_id && evt.item.name) {
            functionCallNames.set(evt.item.call_id, evt.item.name);
          }
          break;

        case 'response.function_call_arguments.done':
          void handleCalendarToolCall(evt);
          break;

        case 'response.output_item.done':
          if (evt.item?.type === 'function_call') {
            void handleCalendarToolCall(evt);
          }
          break;

        case 'response.output_audio.delta': {
          if (!evt.delta || closed) break;
          const pcm24 = Buffer.from(evt.delta, 'base64');
          summary.pcm24BytesFromOpenAI += pcm24.length;

          const pcm8 = downsample24to8(pcm24);
          if (pcm8.length) {
            queuePcm8ToAsterisk(pcm8);
          }
          break;
        }

        case 'response.output_audio_transcript.delta':
          if (evt.delta) pendingAssistantTranscript += evt.delta;
          break;

        case 'response.output_audio_transcript.done': {
          const text = String(evt.transcript || pendingAssistantTranscript || '').trim();
          pendingAssistantTranscript = '';
          if (text) {
            commitAssistantTranscript(text, {
              responseId: evt.response_id || currentResponseId || null,
              itemId: evt.item_id || null,
            });
            if (shouldForwardAssistantText(text)) {
              log('[FWD]', 'redirecting call');
              clearOutboundAudio('forward_to_mobile');
              redirectCallToMobile('assistant_forward');
            } else if (isAssistantFinalText(text)) {
              pendingFinalHangupReason = 'assistant_completed';
              log('[HANGUP]', 'final assistant phrase detected');
              if (responseAudioDone) {
                scheduleFinalHangupAfterPlayback(pendingFinalHangupReason);
              }
            }
          }
          break;
        }

        case 'response.output_audio.done':
          flushOutboundTail();
          log('[OA]', 'output_audio.done');
          if (pendingFinalHangupReason) {
            scheduleFinalHangupAfterPlayback(pendingFinalHangupReason);
          }
          break;

        case 'response.done':
          if (pendingAssistantTranscript) {
            commitAssistantTranscript(pendingAssistantTranscript, {
              responseId: currentResponseId || evt.response?.id || null,
              partial: evt.response?.status !== 'completed',
              reason: evt.response?.status || 'response_done',
            });
            pendingAssistantTranscript = '';
          }
          responseActive = false;
          cancelRequested = false;
          currentResponseId = null;

          if (evt.response?.status_details) {
            log('[OA]', `status_details=${JSON.stringify(evt.response.status_details)}`);
          }
          if (evt.response?.usage) {
            log('[OA]', `usage=${JSON.stringify(evt.response.usage)}`);
          }
          if (evt.response?.usage) {
            summary.openaiUsage.push({
              ts: nowIso(),
              usage: evt.response.usage,
            });
          }

          log('[OA]', 'response.done');
          persistMeta();
          break;

        case 'rate_limits.updated':
          break;

        case 'error':
          responseActive = false;
          cancelRequested = false;
          currentResponseId = null;
          if (evt.error?.code === 'response_cancel_not_active') {
            log('[OA]', `nonfatal ${evt.error.code}: ${evt.error.message || ''}`.trim());
            break;
          }
          logErr('[OA]', JSON.stringify(evt));
          break;

        default:
          break;
      }
    });

    ws.on('close', (code, reason) => {
      responseActive = false;
      cancelRequested = false;
      currentResponseId = null;
      log('[OA]', `close ${code} ${String(reason || '')}`.trim());
      if (!closed) {
        redirectCallToMobile(`openai_close:${code}`);
      }
    });

    ws.on('error', (err) => {
      logErr('[OA]', `ws error: ${err.message}`);
    });
  }

  socket.on('data', (chunk) => {
    summary.bytesFromAsterisk += chunk.length;
    buffer = Buffer.concat([buffer, chunk]);

    while (buffer.length >= 3) {
      const type = buffer.readUInt8(0);
      const len = buffer.readUInt16BE(1);
      if (buffer.length < 3 + len) break;

      const payload = buffer.subarray(3, 3 + len);
      buffer = buffer.subarray(3 + len);

      if (type === TYPE_UUID) {
        uuidHex = normalizeUuid(payload.toString('hex'));
        meta = getCallMeta(uuidHex);
        const resolvedClientCfg = resolveClientConfig(meta);
        if (!resolvedClientCfg) {
          summary.uuid = uuidHex;
          summary.did = meta?.did || null;
          summary.callerId = meta?.callerId || null;
          summary.clientId = meta?.clientId || null;
          summary.direction = meta?.direction || 'INBOUND';
          summary.closeReason = 'profile_unavailable';
          logErr('[CALL]', `rejecting uuid=${uuidHex}: platform profile is unavailable`);
          requestCallHangup('profile_unavailable');
          continue;
        }
        clientCfg = resolvedClientCfg;

        if (getPlatformAction() === 'HANGUP') {
          summary.uuid = uuidHex;
          summary.did = meta?.did || null;
          summary.callerId = meta?.callerId || null;
          summary.clientId = meta?.clientId || clientCfg.clientId || null;
          summary.direction = clientCfg.direction || meta?.direction || 'INBOUND';
          summary.closeReason = clientCfg.reason || meta?.platformProfile?.reason || 'platform_hangup';
          log('[CALL]', `platform requested hangup uuid=${uuidHex} did=${summary.did || '-'} callerId=${summary.callerId || '-'} reason=${summary.closeReason}`);
          requestCallHangup(summary.closeReason);
          continue;
        }

        initFiles();

        const configuredForwardAfterMs = Number.isFinite(Number(clientCfg.forwardAfterMs))
            ? Number(clientCfg.forwardAfterMs)
            : CONFIG.forwardAfterMs;
        const forwardAfterMs = isLiveCall()
            ? Math.max(1000, Math.min(600_000, (Number(clientCfg.maxDialogSeconds) || 90) * 1000))
            : configuredForwardAfterMs;
        if (forwardAfterMs > 0) {
          forwardTimer = setTimeout(() => {
            if (isLiveCall() && clientCfg.forwardingEnabled !== true) {
              requestCallHangup('time_limit', { skipFinalLog: false });
              return;
            }
            log('[FWD]', 'time limit reached, redirecting call');
            clearOutboundAudio('forward_to_mobile');
            redirectCallToMobile('time_limit');
            if (isLiveCall() && !redirectRequested) requestCallHangup('time_limit', { skipFinalLog: false });
          }, forwardAfterMs);
        }

        log('[UUID]', uuidHex);
        if (meta) {
          log('[META]', `did=${meta.did || '-'} callerId=${meta.callerId || '-'} clientId=${meta.clientId || '-'}`);
        }

        persistMeta();
        if (isLiveCall()) {
          openLive();
        } else {
          playCachedGreeting();
          openRealtime();
        }
        continue;
      }

      if (type === TYPE_PCM_8K) {
        appendWav(callerWav, payload);
        appendTalkFrame(payload);
        summary.callerFrames += 1;

        const level = meanAbsPcm16(payload);
        lastInputLevel = level;

        if (summary.callerFrames % 50 === 1) {
          log('[PCM-IN]', `bytes=${payload.length} mean_abs=${level}`);
        }

        const inputPcm8 = applyPcm16Gain(payload, CONFIG.inputPcmGain);
        const pcm24 = upsample8kTo24k(inputPcm8);
        if (isLiveCall()) {
          if (level >= CONFIG.forceBargeInPcmThreshold) liveCallState?.noteInputSpeech();
          if (sessionReady && !closed && !redirectRequested && liveSession?.sendAudio(pcm24)) {
            summary.pcm24BytesToOpenAI += pcm24.length;
          }
        } else if (ws && ws.readyState === WebSocket.OPEN && sessionReady) {
          summary.pcm24BytesToOpenAI += pcm24.length;
          safeWsSend({
            type: 'input_audio_buffer.append',
            audio: pcm24.toString('base64'),
          });
        } else {
          bufferInputUntilSessionReady(pcm24);
        }
        continue;
      }

      if (type === TYPE_DTMF) {
        const tone = payload.toString('ascii');
        summary.dtmf.push({ ts: nowIso(), tone });
        log('[DTMF]', tone);
        continue;
      }

      if (type === TYPE_TERMINATE) {
        log('[TCP]', 'terminate frame received');
        socket.end();
        continue;
      }

      log('[WARN]', `unknown frame type=0x${type.toString(16)} len=${len}`);
    }
  });

  socket.on('close', () => {
    cleanup('socket_close');
    log('[TCP]', `closed ${connId}`);
  });

  socket.on('error', (err) => {
    logErr('[TCP]', `error ${connId}: ${err.message}`);
    cleanup('socket_error');
  });
});

audioServer.listen(CONFIG.audioSocketPort, CONFIG.audioSocketHost, () => {
  log('[LISTEN]', `AudioSocket on ${CONFIG.audioSocketHost}:${CONFIG.audioSocketPort}`);
});

startTelegramLinkPolling();
startOutboundDialer();
