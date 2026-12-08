'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { FORWARD_REASONS, canForwardCall } = require('../voice-forwarding');

test('forwarding policy checks every combination of the aggregate and profile rules', () => {
  for (const enabled of [false, true]) {
    for (const complete of [false, true]) {
      for (const stalemate of [false, true]) {
        const config = {
          forwardingEnabled: enabled,
          forwardingOnComplete: complete,
          forwardingOnStalemate: stalemate,
        };
        const expected = {
          explicit_human: enabled && (complete || stalemate),
          completion: enabled && complete,
          stalemate: enabled && stalemate,
          technical: enabled && stalemate,
          time_limit: enabled,
        };
        for (const reason of FORWARD_REASONS) {
          assert.equal(canForwardCall(config, reason), expected[reason], JSON.stringify({ config, reason }));
        }
      }
    }
  }
});

test('completion-only forwarding cannot turn a provider or input-buffer failure into a transfer', () => {
  const config = { forwardingEnabled: true, forwardingOnComplete: true, forwardingOnStalemate: false };
  assert.equal(canForwardCall(config, 'technical'), false);
  assert.equal(canForwardCall(config, 'stalemate'), false);
  assert.equal(canForwardCall(config, 'completion'), true);
});

test('timed handoff remains available without authorizing technical failure forwarding', () => {
  const config = { forwardingEnabled: true, forwardingOnComplete: true, forwardingOnStalemate: false };
  assert.equal(canForwardCall(config, 'time_limit'), true);
  assert.equal(canForwardCall(config, 'technical'), false);
  assert.equal(canForwardCall({ ...config, forwardingEnabled: false }, 'time_limit'), false);
});

test('missing configuration and non-boolean flags cannot grant profile-rule permission', () => {
  for (const config of [undefined, null, {}, { forwardingEnabled: false }]) {
    for (const reason of FORWARD_REASONS) assert.equal(canForwardCall(config, reason), false);
  }
  for (const value of [undefined, null, 'true', 'false', 0, 1, [], {}]) {
    const config = { forwardingEnabled: true, forwardingOnComplete: value, forwardingOnStalemate: value };
    for (const reason of FORWARD_REASONS.filter((entry) => entry !== 'time_limit')) {
      assert.equal(canForwardCall(config, reason), false);
    }
    for (const reason of FORWARD_REASONS) {
      assert.equal(canForwardCall({ ...config, forwardingEnabled: value }, reason), false);
    }
  }
});

test('unknown, provider-specific, or free-text transfer reasons fail closed', () => {
  const config = { forwardingEnabled: true, forwardingOnComplete: true, forwardingOnStalemate: true };
  for (const reason of [undefined, null, '', 'COMPLETION', ' completion', 'live_input_overrun', 'toString', '__proto__', 'please transfer', {}, []]) {
    assert.equal(canForwardCall(config, reason), false);
  }
});

test('checking policy leaves immutable account configuration untouched', () => {
  const config = Object.freeze({ forwardingEnabled: true, forwardingOnComplete: true, forwardingOnStalemate: false });
  for (const reason of FORWARD_REASONS) canForwardCall(config, reason);
  assert.equal(Object.isFrozen(FORWARD_REASONS), true);
  assert.deepEqual(config, { forwardingEnabled: true, forwardingOnComplete: true, forwardingOnStalemate: false });
});
