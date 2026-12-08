'use strict';

const FORWARD_REASONS = Object.freeze([
  'explicit_human',
  'completion',
  'stalemate',
  'technical',
  'time_limit',
]);

function canForwardCall(config, reason) {
  if (config?.forwardingEnabled !== true) return false;

  switch (reason) {
    case 'completion':
      return config.forwardingOnComplete === true;
    case 'stalemate':
    case 'technical':
      return config.forwardingOnStalemate === true;
    case 'explicit_human':
      return config.forwardingOnComplete === true || config.forwardingOnStalemate === true;
    case 'time_limit':
      // The configured duration also supports an intentional timed handoff.
      return true;
    default:
      return false;
  }
}

module.exports = { FORWARD_REASONS, canForwardCall };
