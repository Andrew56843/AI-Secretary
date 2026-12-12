'use strict';

const BYTES_PER_MS = 16; // 8 kHz, mono, signed PCM16

// One ledger per call. Follow the audio FIFO without retaining any audio.
function createRealtimePlayout() {
  const responses = new Map();
  const queue = [];
  let nextMs = 0;

  function generated(id, pcmBytes) {
    if (!Number.isSafeInteger(pcmBytes) || pcmBytes <= 0) return;
    // Null entries reserve space for tail padding or unlabelled audio.
    let response = null;
    if (id) {
      response = responses.get(id);
      if (!response) {
        response = { generated: 0, sent: 0, startMs: null, endMs: null };
        responses.set(id, response);
      }
      response.generated += pcmBytes;
    }
    const tail = queue.at(-1);
    if (tail?.response === response) tail.bytes += pcmBytes;
    else queue.push({ response, bytes: pcmBytes });
  }

  function sent(pcmBytes, atMs) {
    if (!Number.isSafeInteger(pcmBytes) || pcmBytes <= 0 || !Number.isFinite(atMs)) return;
    // A catch-up tick may write several consecutive frames at the same time.
    nextMs = Math.max(nextMs, atMs);
    while (pcmBytes > 0 && queue.length) {
      const head = queue[0];
      const size = Math.min(head.bytes, pcmBytes);
      if (head.response) {
        head.response.startMs ??= nextMs;
        head.response.endMs = nextMs + size / BYTES_PER_MS;
        head.response.sent += size;
      }
      nextMs += size / BYTES_PER_MS;
      head.bytes -= size;
      pcmBytes -= size;
      if (!head.bytes) queue.shift();
    }
  }

  function cleared() {
    // Keep counters: discarded bytes must still make a response incomplete.
    queue.length = 0;
  }

  function get(id) {
    const response = responses.get(id);
    if (!response) return null;
    return {
      startMs: response.startMs,
      endMs: response.endMs,
      partial: response.sent > 0 && response.sent < response.generated,
      omitted: response.sent === 0,
    };
  }

  return { generated, sent, cleared, get };
}

module.exports = { createRealtimePlayout };
