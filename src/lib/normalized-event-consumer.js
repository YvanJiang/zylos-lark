import { requireSupportedMajorOneVersion } from './contract-security.js';

const CONTRACT = 'zylos.normalized-event';
const REQUIRED_FIELDS = Object.freeze([
  'contract', 'contract_version', 'event_id', 'trace_id', 'conversation_id', 'turn_id',
  'lineage_id', 'event_sequence', 'turn_version', 'attempt_id', 'attempt_no', 'lease_epoch',
  'kind', 'phase', 'occurred_at', 'persisted_at', 'provider', 'provider_native_id',
  'payload', 'causation_event_id', 'error',
]);
const KNOWN_KINDS = new Set([
  'turn_state_changed', 'text_delta', 'text_snapshot', 'tool_started', 'tool_progress',
  'tool_finished', 'interaction_requested', 'interaction_answer_committed',
  'interaction_answer_handoff_started', 'interaction_answered',
  'interaction_answer_delivery_unknown', 'interaction_rejected', 'interaction_expired',
  'interaction_cancelled', 'retry_scheduled', 'retry_attempt_started', 'retry_exhausted',
  'recovery_started', 'recovery_waiting_decision', 'recovery_finished',
  'permission_changed', 'permission_rejected', 'permission_expired', 'delivery_degraded',
]);
const PHASES = new Set([
  'received', 'queued', 'starting', 'running', 'waiting_user', 'redirecting',
  'recovering', 'completed', 'stopped', 'cancelled', 'interrupted', 'failed', 'timed_out',
]);
const TERMINAL_STATES = new Set([
  'completed', 'stopped', 'cancelled', 'interrupted', 'failed', 'timed_out',
]);
const RESERVED_KIND_PREFIXES = Object.freeze([
  'interaction_', 'permission_', 'recovery_', 'retry_', 'tool_', 'turn_',
]);

function requireRecord(fieldName, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${fieldName} must be an object`);
  }
}

function eventError(code, message) {
  return Object.assign(new TypeError(message), { code });
}

export class NormalizedEventStreamConsumer {
  #expectedSequence = 1;
  #priorTurnVersion = 0;
  #terminal = false;
  #turnId = null;
  #unknownProgressKinds;

  constructor({ unknownProgressKinds = [] } = {}) {
    if (!Array.isArray(unknownProgressKinds)) {
      throw new TypeError('unknownProgressKinds must be an array');
    }
    this.#unknownProgressKinds = new Set(unknownProgressKinds);
  }

  accept(event) {
    requireRecord('normalized event', event);
    for (const field of REQUIRED_FIELDS) {
      if (!Object.hasOwn(event, field)) throw eventError('validation_error', `${field} is required`);
    }
    if (event.contract !== CONTRACT) throw eventError('unsupported_capability', 'unsupported event contract');
    requireSupportedMajorOneVersion('normalized event contract_version', event.contract_version);
    if (this.#terminal) throw eventError('turn_terminal', 'event followed a terminal state');
    if (!Number.isSafeInteger(event.event_sequence) || event.event_sequence !== this.#expectedSequence
      || !Number.isSafeInteger(event.turn_version) || event.turn_version <= this.#priorTurnVersion) {
      throw eventError('version_conflict', 'event sequence or turn version is not monotonic');
    }
    if (this.#turnId !== null && event.turn_id !== this.#turnId) {
      throw eventError('version_conflict', 'event stream changed turn identity');
    }
    if (!PHASES.has(event.phase)) throw eventError('unsupported_capability', 'unknown event phase');
    requireRecord('normalized event payload', event.payload);
    if (!KNOWN_KINDS.has(event.kind)) {
      const reserved = RESERVED_KIND_PREFIXES.some((prefix) => event.kind.startsWith(prefix));
      if (
        !this.#unknownProgressKinds.has(event.kind)
        || reserved
        || event.phase !== 'running'
        || Object.hasOwn(event.payload, 'to_state')
      ) {
        throw eventError('unsupported_capability', 'unsafe unknown event kind');
      }
    }
    this.#turnId = event.turn_id;
    this.#expectedSequence += 1;
    this.#priorTurnVersion = event.turn_version;
    this.#terminal = event.kind === 'turn_state_changed'
      && TERMINAL_STATES.has(event.payload.to_state);
    return Object.freeze({ status: 'accepted', event_sequence: event.event_sequence });
  }
}
