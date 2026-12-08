'use strict';

const WebSocket = require('ws');
const { performance } = require('node:perf_hooks');

const LIVE_URL = 'wss://api.openai.com/v1/live/sessions';
const PCM_BYTES_PER_SECOND = 24000 * 2;

function createLiveVoiceSession(options = {}) {
  if (!options.apiKey || typeof options.apiKey !== 'string') throw new Error('Live requires an API key');
  if (!options.proxyAgent || typeof options.proxyAgent !== 'object') throw new Error('Live requires a proxy agent');

  const timeoutMs = positiveInteger(options.startHandshakeTimeout, 15000);
  const closeTimeoutMs = positiveInteger(options.gracefulCloseTimeout, 15000);
  const maxBufferedAmount = positiveInteger(options.maxBufferedAmount, 256000);
  const maxOutputAudioBytes = positiveInteger(options.maxOutputAudioBytes, PCM_BYTES_PER_SECOND * 2);
  const maxInputBytes = Math.min(25, positiveInteger(options.maxInputFrames, 25)) * 960;
  const inputClock = options.inputClock || { now: () => performance.now(), setTimeout, clearTimeout };
  if (typeof inputClock.now !== 'function' || typeof inputClock.setTimeout !== 'function' || typeof inputClock.clearTimeout !== 'function') {
    throw new Error('Live input clock requires now, setTimeout and clearTimeout');
  }
  const tools = (options.tools || []).map(convertTool);
  const allowedTools = new Set(tools.map((tool) => tool.name));
  const factory = options.webSocketFactory || ((url, config) => new WebSocket(url, config));
  let state = 'idle';
  let socket;
  let startTimer;
  let closeTimer;
  let inputTimer;
  let inputBuffer = Buffer.alloc(0);
  let startPromise;
  let resolveStart;
  let rejectStart;
  let closePromise;
  let resolveClose;
  let closedResult;
  let closeRequested = false;
  let commandSequence = 0;
  let batchSequence = 0;
  let drainingTools = false;
  let continuationNeeded = false;
  let continuationInFlight = false;
  const batches = new Map();
  const pendingDelegations = new Map();
  const seenCalls = new Set();

  function clean(value, maxLength = 500) {
    return String(value || '')
      .split(options.apiKey).join('[redacted]')
      .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]')
      .replace(/\b(?:https?|socks\w*):\/\/[^\s/@]+(?::[^\s/@]*)?@/gi, '[redacted-proxy]@')
      .replace(/[\x00-\x1f\x7f]/g, ' ')
      .slice(0, maxLength);
  }

  function errorFor(code, message, status) {
    const error = new Error(clean(message || code));
    error.code = clean(code || 'live_error', 100);
    if (Number.isInteger(status)) error.status = status;
    return error;
  }

  function report(error) {
    try {
      const result = options.onError?.(error);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch { /* Error reporting must not disrupt cleanup. */ }
  }

  function notify(name, value) {
    try {
      const result = options[name]?.(value);
      if (result && typeof result.catch === 'function') {
        result.catch((error) => fail(errorFor('callback_failed', error?.message || 'Live callback failed')));
      }
      return result;
    } catch (error) {
      fail(errorFor('callback_failed', error?.message || 'Live callback failed'));
      return false;
    }
  }

  function finish(code, reason, expected) {
    if (state === 'closed') return;
    state = 'closed';
    clearTimeout(startTimer);
    clearTimeout(closeTimer);
    inputClock.clearTimeout(inputTimer);
    inputBuffer = Buffer.alloc(0);
    batches.clear();
    pendingDelegations.clear();
    continuationNeeded = continuationInFlight = false;
    closedResult = { code, reason: clean(reason, 120), expected: Boolean(expected) };
    if (rejectStart) {
      rejectStart(errorFor('session_closed_before_ready', 'Live closed before session.started'));
      resolveStart = rejectStart = undefined;
    }
    resolveClose?.(closedResult);
    try {
      const result = options.onClose?.(closedResult);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch { /* The session is already closed. */ }
  }

  function terminate() {
    try { socket?.terminate(); } catch { /* Best effort after a transport failure. */ }
  }

  function fail(error) {
    if (state === 'closed') return;
    if (rejectStart) {
      rejectStart(error);
      resolveStart = rejectStart = undefined;
    }
    report(error);
    finish(1006, error.code, false);
    terminate();
  }

  function send(event, closing = false) {
    if (!socket || socket.readyState !== WebSocket.OPEN || (state !== 'ready' && !closing)) return false;
    let payload;
    try { payload = JSON.stringify(event); } catch {
      fail(errorFor('serialization_failed', 'Live event could not be serialized'));
      return false;
    }
    if (socket.bufferedAmount + Buffer.byteLength(payload) > maxBufferedAmount) {
      fail(errorFor('backpressure', 'Live WebSocket output buffer exceeded its limit'));
      return false;
    }
    try {
      socket.send(payload, (error) => {
        if (error && state !== 'closed') fail(errorFor('send_failed', error.message));
      });
      return true;
    } catch (error) {
      fail(errorFor('send_failed', error.message));
      return false;
    }
  }

  function eventId(prefix) {
    return `${prefix}_${++commandSequence}`;
  }

  function makeSession() {
    const session = {
      model: 'gpt-live-1.1',
      instructions: String(options.instructions || ''),
      audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: options.voice || 'marin' } },
      delegation: {
        type: 'responses',
        responses: {
          model: options.backendModel || 'gpt-5.6-luna',
          instructions: String(options.backendInstructions || options.instructions || ''),
          tools,
          tool_choice: 'auto',
          parallel_tool_calls: false,
        },
      },
    };
    if (options.greetingText) {
      const greeting = String(options.greetingText);
      const alreadyPlayed = options.greetingPlayed === true || options.greetingAudioPlayed === true;
      session.input = [{
        type: 'message',
        role: 'developer',
        content: [{
          type: 'input_text',
          text: alreadyPlayed
            ? `The application already played this greeting to the caller: ${JSON.stringify(greeting)}. Do not repeat it. Listen to the caller now.`
            : `Greet the caller now in Russian. Read exactly, without an introduction or explanation: <say>${greeting}</say> Then pause and listen.`,
        }],
      }];
    }
    return session;
  }

  function batchKey(envelope) {
    const directKey = envelope.delegation_id || null;
    if (directKey && batches.has(directKey)) return directKey;
    const responseId = envelope.event?.response?.id || envelope.event?.response_id;
    if (responseId) {
      for (const [key, batch] of batches) if (batch.id === responseId) return key;
    }
    if (envelope.event?.type === 'response.created') return directKey || (responseId ? `response:${responseId}` : 'uncorrelated');
    if (batches.size === 1) {
      const key = batches.keys().next().value;
      if (!directKey || key === 'uncorrelated' || key.startsWith('response:')) return key;
    }
    if (!directKey && batches.size > 1) return null;
    return directKey || 'uncorrelated';
  }

  async function completeBatch(batch) {
    for (const call of batch.calls) {
      if (state !== 'ready') return;
      let output;
      try {
        const args = JSON.parse(call.arguments);
        if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object');
        if (!allowedTools.has(call.name) || typeof options.onToolCall !== 'function') {
          output = { error: 'unsupported_tool' };
        } else {
          output = await options.onToolCall({ callId: call.call_id, name: call.name, arguments: call.arguments });
        }
      } catch (error) {
        report(errorFor('tool_execution_failed', error?.message || 'Live tool execution failed'));
        output = { error: 'tool_execution_failed', outcome_uncertain: true, retryable: false };
      }
      if (state !== 'ready') return;
      let serialized;
      try { serialized = typeof output === 'string' ? output : JSON.stringify(output ?? null); } catch {
        serialized = '{"error":"tool_output_not_serializable","outcome_uncertain":true,"retryable":false}';
      }
      if (Buffer.byteLength(serialized) > 64000) {
        serialized = '{"error":"tool_output_too_large","outcome_uncertain":true,"retryable":false}';
      }
      if (!send({ type: 'response.item.create', event_id: eventId('tool'), item: {
        type: 'function_call_output', call_id: call.call_id, output: serialized,
      } })) return;
      continuationNeeded = true;
    }
  }

  async function drainToolBatches() {
    if (drainingTools || state !== 'ready') return;
    drainingTools = true;
    try {
      // Continuations share the backend input queue, including calls from other delegations.
      while (state === 'ready' && batches.size && [...batches.values()].every((batch) => batch.completed)) {
        const [key, batch] = batches.entries().next().value;
        batches.delete(key);
        await completeBatch(batch);
      }
      if (state === 'ready' && !batches.size && continuationNeeded) {
        continuationNeeded = false;
        continuationInFlight = true;
        send({ type: 'response.create', event_id: eventId('continue') });
      }
    } finally { drainingTools = false; }
  }

  function onBackendEvent(envelope) {
    const event = envelope.event;
    if (!event || typeof event.type !== 'string') return;
    const key = batchKey(envelope);
    if (key === null) return fail(errorFor('uncorrelated_backend_response', 'Live backend event could not be correlated safely'));
    if (event.type === 'response.created') {
      continuationInFlight = false;
      if (envelope.delegation_id) pendingDelegations.delete(envelope.delegation_id);
      else if (pendingDelegations.size === 1) pendingDelegations.clear();
      if (event.response?.id) {
        for (const [id, responseId] of pendingDelegations) if (responseId === event.response.id) pendingDelegations.delete(id);
      }
      if (batches.size >= 32 && !batches.has(key)) return fail(errorFor('too_many_backend_responses', 'Live backend response limit exceeded'));
      const previous = batches.get(key);
      if (previous?.id === event.response?.id) return;
      if (previous?.calls.length) return fail(errorFor('overlapping_backend_response', 'Live replaced a response with pending tool calls'));
      batches.set(key, { id: event.response?.id || `local_${++batchSequence}`, calls: [], completed: false });
    } else if (event.type === 'response.output_item.done' && event.item?.type === 'function_call') {
      const item = event.item;
      if (typeof item.call_id !== 'string' || typeof item.name !== 'string' || typeof item.arguments !== 'string') {
        return fail(errorFor('invalid_tool_call', 'Live backend returned an invalid function call'));
      }
      if (seenCalls.has(item.call_id)) return;
      if (seenCalls.size >= 1024) return fail(errorFor('too_many_tool_calls', 'Live tool call limit exceeded'));
      let batch = batches.get(key);
      if (!batch) {
        if (batches.size >= 32) return fail(errorFor('too_many_backend_responses', 'Live backend response limit exceeded'));
        batch = { id: `local_${++batchSequence}`, calls: [], completed: false };
        batches.set(key, batch);
      }
      if (batch.completed || batch.calls.length >= 16) return fail(errorFor('invalid_tool_batch', 'Live backend tool batch limit exceeded'));
      seenCalls.add(item.call_id);
      batch.calls.push(item);
    } else if (event.type === 'response.completed') {
      if (envelope.delegation_id) pendingDelegations.delete(envelope.delegation_id);
      if (event.response?.usage) notify('onBackendUsage', {
        responseId: event.response.id, delegationId: envelope.delegation_id || null, usage: event.response.usage,
      });
      const batch = batches.get(key);
      if (!batch || batch.completed) return;
      if (event.response?.id && !batch.id.startsWith('local_') && event.response.id !== batch.id) {
        return fail(errorFor('uncorrelated_backend_response', 'Live backend response ID did not match its tool calls'));
      }
      batch.completed = true;
      void drainToolBatches().catch((error) => fail(errorFor('tool_batch_failed', error.message)));
    } else if (event.type === 'response.failed' || event.type === 'response.incomplete' || event.type === 'error') {
      batches.delete(key);
      const error = event.response?.error || event;
      fail(errorFor(error.code || event.type, error.message || 'Live backend response did not complete'));
    }
  }

  function onMessage(raw, isBinary) {
    if (state === 'closed') return;
    let event;
    try {
      if (isBinary) throw new Error('Binary event');
      event = JSON.parse(raw.toString());
      if (!event || typeof event.type !== 'string') throw new Error('Missing event type');
    } catch {
      return fail(errorFor('invalid_event', 'Live sent an invalid JSON event'));
    }
    if (event.type === 'error') return fail(errorFor(event.error?.code, event.error?.message));
    if (event.type === 'session.closed') {
      if (event.usage) notify('onUsage', event.usage);
      finish(1000, event.reason || 'session_closed', closeRequested && event.reason === 'close_requested');
      try { socket.close(1000); } catch { terminate(); }
      return;
    }
    if (event.type === 'session.started' && state === 'starting') {
      clearTimeout(startTimer);
      if (typeof event.session?.id !== 'string' || !event.session.id) {
        return fail(errorFor('invalid_session', 'Live did not return a session ID'));
      }
      if (event.session?.model && event.session.model !== 'gpt-live-1.1') {
        return fail(errorFor('unexpected_model', 'Live returned an unexpected model'));
      }
      state = 'ready';
      const resolve = resolveStart;
      const reject = rejectStart;
      resolveStart = rejectStart = undefined;
      // Absolute deadlines absorb normal timer/send overhead; reanchor after a stall without bursts.
      let nextInputAt = inputClock.now() + 20;
      const scheduleInput = () => {
        inputTimer = inputClock.setTimeout(inputTick, Math.max(1, Math.ceil(nextInputAt - inputClock.now())));
      };
      const inputTick = () => {
        if (state !== 'ready') return;
        if (inputClock.now() < nextInputAt) return scheduleInput();
        const frame = inputBuffer.length >= 960 ? inputBuffer.subarray(0, 960) : Buffer.alloc(960);
        if (inputBuffer.length >= 960) inputBuffer = inputBuffer.subarray(960);
        send({ type: 'session.input_audio.append', audio: frame.toString('base64') });
        if (state !== 'ready') return;
        nextInputAt += 20;
        const now = inputClock.now();
        if (nextInputAt - now < 10) nextInputAt = now + 20;
        scheduleInput();
      };
      scheduleInput();
      const accepted = notify('onReady', event.session);
      if (accepted !== false && state === 'ready') resolve?.(event.session);
      else {
        const error = errorFor('callback_failed', 'Live ready callback failed or closed the session');
        if (state === 'ready') fail(error);
        reject?.(error);
      }
      return;
    }
    if (event.type === 'session.usage.updated') {
      notify('onUsage', event.usage);
      return;
    }
    if ((state === 'ready' || state === 'closing') && (event.type === 'session.input_transcript.delta' || event.type === 'session.output_transcript.delta')) {
      if (typeof event.delta !== 'string' || !Number.isFinite(event.start_ms) || !Number.isFinite(event.end_ms) || event.start_ms < 0 || event.end_ms < event.start_ms) {
        return fail(errorFor('invalid_transcript', 'Live returned an invalid transcript fragment'));
      }
      notify('onTranscript', { role: event.type === 'session.input_transcript.delta' ? 'user' : 'assistant', text: event.delta, startMs: event.start_ms, endMs: event.end_ms });
      return;
    }
    if (state !== 'ready') return;
    if (event.type === 'session.delegation.created' && event.delegation?.target === 'responses') {
      if (typeof event.delegation.id !== 'string' || !event.delegation.id) return fail(errorFor('invalid_delegation', 'Live returned an invalid delegation ID'));
      if (pendingDelegations.size >= 128) return fail(errorFor('too_many_delegations', 'Live pending delegation limit exceeded'));
      pendingDelegations.set(event.delegation.id, event.delegation.response_id || null);
    } else if (event.type === 'session.output_audio.delta') {
      if (event.delta === '') return;
      if (typeof event.delta !== 'string' || event.delta.length > Math.ceil(maxOutputAudioBytes / 3) * 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(event.delta) || event.delta.length % 4) {
        return fail(errorFor('invalid_audio', 'Live returned invalid or oversized PCM audio'));
      }
      const audio = Buffer.from(event.delta, 'base64');
      if (audio.length % 2 || audio.length > maxOutputAudioBytes) return fail(errorFor('invalid_audio', 'Live returned invalid PCM sample framing'));
      if (notify('onAudio', audio) === false && state === 'ready') fail(errorFor('playout_backpressure', 'Live audio player rejected output'));
    } else if (event.type === 'response.event') onBackendEvent(event);
  }

  function start() {
    if (startPromise) return startPromise;
    if (state !== 'idle') return Promise.reject(errorFor('session_closed', 'Live session cannot be restarted'));
    state = 'connecting';
    startPromise = new Promise((resolve, reject) => { resolveStart = resolve; rejectStart = reject; });
    startTimer = setTimeout(() => fail(errorFor('startup_timeout', 'Live session startup timed out')), timeoutMs);
    try {
      socket = factory(LIVE_URL, {
        headers: { Authorization: `Bearer ${options.apiKey}` }, agent: options.proxyAgent,
        handshakeTimeout: timeoutMs, maxPayload: Math.max(256000, maxOutputAudioBytes * 2), perMessageDeflate: false,
      });
      socket.on('error', (error) => { if (state !== 'closed') fail(errorFor('transport_error', error.message)); });
      socket.on('unexpected-response', (_request, response) => {
        const status = response?.statusCode;
        fail(errorFor('handshake_http_error', `Live WebSocket handshake rejected${Number.isInteger(status) ? ` (HTTP ${status})` : ''}`, status));
        response?.resume?.();
        response?.destroy?.();
      });
      socket.on('open', () => {
        if (state !== 'connecting') return terminate();
        state = 'starting';
        send({ type: 'session.start', event_id: eventId('start'), session: makeSession() }, true);
      });
      socket.on('message', onMessage);
      socket.on('close', (code, reason) => {
        if (state === 'closed') return;
        report(errorFor('incomplete_finalization', 'Live socket closed without session.closed'));
        finish(code, clean(reason) || 'connection_lost', false);
      });
    } catch (error) { fail(errorFor('transport_error', error.message)); }
    return startPromise;
  }

  function sendAudio(audio) {
    if (state !== 'ready') return false;
    if (!Buffer.isBuffer(audio) || !audio.length || audio.length % 2) {
      fail(errorFor('invalid_input_audio', 'Live input must contain complete PCM16LE samples'));
      return false;
    }
    const total = inputBuffer.length + audio.length;
    const retainedOldBytes = Math.max(0, maxInputBytes - audio.length);
    inputBuffer = audio.length >= maxInputBytes
      ? Buffer.from(audio.subarray(audio.length - maxInputBytes))
      : Buffer.concat([inputBuffer.subarray(Math.max(0, inputBuffer.length - retainedOldBytes)), audio]);
    if (total > maxInputBytes) notify('onInputDrop', { bytes: total - maxInputBytes, milliseconds: (total - maxInputBytes) / 48 });
    return state === 'ready';
  }

  function close() {
    if (closedResult) return Promise.resolve(closedResult);
    if (closePromise) return closePromise;
    closePromise = new Promise((resolve) => { resolveClose = resolve; });
    closeRequested = true;
    const wasReady = state === 'ready';
    state = 'closing';
    clearTimeout(startTimer);
    inputClock.clearTimeout(inputTimer);
    inputBuffer = Buffer.alloc(0);
    batches.clear();
    if (!wasReady || socket?.readyState !== WebSocket.OPEN) {
      finish(1000, 'closed_before_ready', true);
      terminate();
    } else {
      closeTimer = setTimeout(() => {
        report(errorFor('close_timeout', 'Live did not report final session usage before timeout'));
        finish(1006, 'close_timeout', false);
        terminate();
      }, closeTimeoutMs);
      send({ type: 'session.close', event_id: eventId('close') }, true);
    }
    return closePromise;
  }

  return {
    start, sendAudio, close,
    get backendPending() {
      return state !== 'closed' && Boolean(batches.size || pendingDelegations.size || drainingTools || continuationNeeded || continuationInFlight);
    },
  };
}

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function convertTool(tool) {
  const definition = tool?.type === 'function' && tool.function ? tool.function : tool;
  if (tool?.type !== 'function' || typeof definition?.name !== 'string' || !definition.name) {
    throw new Error('Live supports configured function tools only');
  }
  return {
    type: 'function', name: definition.name,
    ...(definition.description ? { description: definition.description } : {}),
    parameters: definition.parameters || { type: 'object', properties: {} }, strict: false,
  };
}

module.exports = { createLiveVoiceSession };
