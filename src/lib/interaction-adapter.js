import crypto from 'node:crypto';

import {
  constantTimeTextEqual,
  deepFreeze,
  isValidRfc3339Timestamp,
  isWellFormedUnicode,
  requireOpaqueString,
  toRfc3339,
} from './contract-security.js';
import { createLarkInboundEnvelope } from './inbound-envelope.js';
import { interactionAnswerKind } from './interaction-policy.js';

const ACTION_PROTOCOL = 'zylos.lark-interaction-action@1';
const IDEMPOTENCY_PREFIX = 'zylos-idempotency-v1';
const VERIFIED_CARD_ACTIONS = new WeakSet();
const BLOCKING_STATES = new Set([
  'pending',
  'answer_committed',
  'answer_delivering',
  'delivery_unknown',
]);
const ANSWER_RESULT_STATUSES = new Set(['accepted', 'duplicate', 'rejected', 'conflict']);
const INTERACTION_STATES = new Set([
  'pending',
  'answer_committed',
  'answer_delivering',
  'delivery_unknown',
  'answered',
  'rejected',
  'expired',
  'cancelled',
]);
const ERROR_CATEGORIES = new Set([
  'validation',
  'authentication',
  'authorization',
  'conflict',
  'capacity',
  'provider',
  'channel',
  'storage',
  'internal',
]);
const SIDE_EFFECT_STATUSES = new Set(['none', 'known', 'unknown']);
const ANSWER_RESULT_FIELDS = Object.freeze([
  'contract',
  'contract_version',
  'trace_id',
  'interaction_id',
  'answer_id',
  'idempotency_key',
  'status',
  'interaction_state',
  'interaction_version',
  'handoff_state',
  'handoff_id',
  'turn_id',
  'turn_version',
  'control_id',
  'error',
  'received_at',
  'committed_at',
]);
const SOURCE_SCOPE_FIELDS = Object.freeze([
  'region',
  'tenant_id',
  'channel',
  'bot_id',
  'chat_id',
  'native_thread_or_topic_id',
]);
const MAPPING_FIELDS = Object.freeze([
  'mapping_id',
  'conversation_id',
  'turn_id',
  'lineage_id',
  'binding_state',
  'mapping_version',
  'reason',
]);

function requirePlainObject(fieldName, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${fieldName} must be an object`);
  }
  return value;
}

function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalize(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function pickFields(value, fields) {
  return Object.fromEntries(fields.map((fieldName) => [
    fieldName,
    Object.hasOwn(value, fieldName) ? value[fieldName] : null,
  ]));
}

function parentKey(interaction) {
  const parentId = interaction.parent_type === 'provider_turn'
    ? interaction.turn_id
    : interaction.control_id;
  return `${interaction.parent_type}\u0000${interaction.conversation_id}\u0000${parentId}`;
}

function validateInteractionShape(interaction) {
  requirePlainObject('interaction', interaction);
  requireOpaqueString('interaction.interaction_id', interaction.interaction_id);
  requireOpaqueString('interaction.parent_type', interaction.parent_type);
  if (!Number.isInteger(interaction.ordinal) || interaction.ordinal < 1) {
    throw new TypeError('interaction.ordinal must be a positive integer');
  }
  if (!Number.isInteger(interaction.version) || interaction.version < 1) {
    throw new TypeError('interaction.version must be a positive integer');
  }
  if (!Array.isArray(interaction.allowed_sources)) {
    throw new TypeError('interaction.allowed_sources must be an array');
  }
  return interaction;
}

function normalizeRenderedInteraction(interaction) {
  requirePlainObject('interaction', interaction);
  const normalized = {
    ...structuredClone(interaction),
    version: interaction.version ?? interaction.interaction_version,
  };
  requireOpaqueString('interaction.interaction_id', normalized.interaction_id);
  if (!Number.isInteger(normalized.version) || normalized.version < 1) {
    throw new TypeError('interaction version must be a positive integer');
  }
  requireOpaqueString('interaction.kind', normalized.kind);
  interactionAnswerKind(normalized.kind);
  if (!Array.isArray(normalized.choices) || !Array.isArray(normalized.allowed_sources)) {
    throw new TypeError('rendered interaction choices and allowed_sources must be arrays');
  }
  return normalized;
}

function currentBlockingInteractions(resolved) {
  requirePlainObject('Core interaction resolution', resolved);
  if (!Array.isArray(resolved.interactions) || resolved.interactions.length === 0) {
    throw new TypeError('Core interaction resolution must contain interactions');
  }
  const interactions = resolved.interactions.map(validateInteractionShape);
  const blocking = interactions.filter(({ state }) => BLOCKING_STATES.has(state));
  if (blocking.length === 0) {
    throw new TypeError('Core interaction resolution has no blocking interaction');
  }
  return { interactions, blocking };
}

function selectSmallestBlocking(resolved, source) {
  const { interactions, blocking } = currentBlockingInteractions(resolved);
  const parentKeys = new Set(blocking.map(parentKey));
  if (parentKeys.size !== 1) {
    throw new TypeError('interaction resolution is ambiguous across multiple parents');
  }
  const smallestOrdinal = Math.min(...blocking.map(({ ordinal }) => ordinal));
  const smallest = blocking.filter(({ ordinal }) => ordinal === smallestOrdinal);
  if (smallest.length !== 1) {
    throw new TypeError('interaction resolution has an ambiguous smallest blocking ordinal');
  }
  if (smallest[0].state !== 'pending') {
    throw new TypeError('the smallest blocking interaction is stale and no longer pending');
  }
  if (!smallest[0].allowed_sources.includes(source)) {
    throw new TypeError('the smallest blocking interaction does not allow this answer source');
  }
  return { request: smallest[0], interactions };
}

function selectSignedInteraction(resolved, signed) {
  const { interactions, blocking } = currentBlockingInteractions(resolved);
  const matches = blocking.filter((interaction) => (
    interaction.interaction_id === signed.interaction_id
  ));
  if (matches.length !== 1) {
    throw new TypeError('signed card action correlation is ambiguous or no longer current');
  }
  const request = matches[0];
  if (request.version !== signed.interaction_version) {
    throw new TypeError('signed card action interaction version is stale');
  }
  if (request.state !== 'pending') {
    throw new TypeError('signed card action is stale and no longer pending');
  }
  if (!request.allowed_sources.includes('card_action')) {
    throw new TypeError('signed card action source is no longer allowed');
  }
  const sameParentBlocking = interactions.filter((interaction) => (
    parentKey(interaction) === parentKey(request)
    && BLOCKING_STATES.has(interaction.state)
  ));
  const smallestOrdinal = Math.min(...sameParentBlocking.map(({ ordinal }) => ordinal));
  if (request.ordinal !== smallestOrdinal) {
    throw new TypeError('signed card action does not target the smallest blocking interaction');
  }
  return { request, interactions };
}

function validateAnswerValue(request, value) {
  requirePlainObject('answer value', value);
  const answerKind = interactionAnswerKind(request.kind);
  if (answerKind === 'text') {
    if (value.kind !== 'text' || typeof value.text !== 'string' || value.text.length === 0) {
      throw new TypeError('question interactions require a non-empty text answer');
    }
    return structuredClone(value);
  }
  if (answerKind === 'choice') {
    if (
      value.kind !== 'choice'
      || typeof value.choice_id !== 'string'
      || !request.choices.some(({ choice_id: choiceId }) => choiceId === value.choice_id)
    ) {
      throw new TypeError('choice answer is not one of the current interaction choices');
    }
    return structuredClone(value);
  }
  if (
    value.kind !== 'decision'
    || !['approve', 'deny'].includes(value.decision)
  ) {
    throw new TypeError('approval interactions require an approve or deny decision');
  }
  return structuredClone(value);
}

function valueFromPlainText(request, text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new TypeError('ordinary interaction reply must contain plain text');
  }
  const answerKind = interactionAnswerKind(request.kind);
  if (answerKind === 'text') return { kind: 'text', text };
  const normalized = text.trim().toLocaleLowerCase('en-US');
  if (answerKind === 'choice') {
    const matches = request.choices.filter(({ choice_id: choiceId, label }) => (
      choiceId.toLocaleLowerCase('en-US') === normalized
      || label.toLocaleLowerCase('en-US') === normalized
    ));
    if (matches.length !== 1) {
      throw new TypeError('ordinary reply does not identify exactly one interaction choice');
    }
    return { kind: 'choice', choice_id: matches[0].choice_id };
  }
  const choices = request.choices.filter(({ choice_id: choiceId, label }) => (
    choiceId.toLocaleLowerCase('en-US') === normalized
    || label.toLocaleLowerCase('en-US') === normalized
  ));
  if (choices.length === 1 && ['approve', 'deny'].includes(choices[0].choice_id)) {
    return { kind: 'decision', decision: choices[0].choice_id };
  }
  if (['approve', 'allow', 'yes', 'y'].includes(normalized)) {
    return { kind: 'decision', decision: 'approve' };
  }
  if (['deny', 'reject', 'no', 'n'].includes(normalized)) {
    return { kind: 'decision', decision: 'deny' };
  }
  throw new TypeError('ordinary reply must unambiguously approve or deny the interaction');
}

function validateResolutionScope(resolved) {
  requirePlainObject('request_scope', resolved.request_scope);
  for (const fieldName of SOURCE_SCOPE_FIELDS) {
    if (!Object.hasOwn(resolved.request_scope, fieldName)) {
      throw new TypeError(`request_scope.${fieldName} is required`);
    }
  }
  if (!Array.isArray(resolved.actor_capabilities)) {
    throw new TypeError('actor_capabilities must be an array');
  }
  requirePlainObject('mapping', resolved.mapping);
}

function requireCurrentProviderMapping(request, mapping) {
  if (request.parent_type !== 'provider_turn') return;
  if (
    mapping.turn_id !== request.turn_id
    || mapping.conversation_id !== request.conversation_id
    || mapping.binding_state !== 'bound'
    || mapping.lineage_id === null
  ) {
    throw new TypeError('a provisional mapping or null lineage is not a current reply mapping');
  }
  if (mapping.lineage_id !== request.lineage_id) {
    throw new TypeError('the Core reply mapping lineage does not match the interaction');
  }
}

function requireCurrentDeadline(request, answeredAt) {
  if (
    typeof request.expires_at !== 'string'
    || Date.parse(answeredAt) >= Date.parse(request.expires_at)
  ) {
    throw new TypeError('the interaction deadline has expired');
  }
}

function requireMatchingRequestScope(requestScope, sourceContext) {
  if (!sameDocument(requestScope, sourceContext)) {
    throw new TypeError('the Core interaction request scope does not match the verified source');
  }
}

function scopeFromEnvelope(envelope) {
  return pickFields(envelope, SOURCE_SCOPE_FIELDS);
}

function sameDocument(left, right) {
  return canonicalize(left) === canonicalize(right);
}

function createInteractionIdempotencyKey(interactionId, sourceId) {
  const input = [
    IDEMPOTENCY_PREFIX,
    'interaction',
    interactionId,
    sourceId,
  ];
  return `zid:v1:interaction:${sha256(canonicalize(input))}`;
}

function createAnswer({ request, actor, sourceContext, source, value, sourceId, traceId, now }) {
  return {
    contract: 'zylos.interaction-answer',
    contract_version: '1.0',
    trace_id: traceId,
    interaction_id: request.interaction_id,
    interaction_version: request.version,
    answer_id: `lark-answer:${sha256(`${request.interaction_id}\u0000${sourceId}`)}`,
    source_event_or_action_id: sourceId,
    actor: structuredClone(actor),
    source_context: {
      ...pickFields(sourceContext, SOURCE_SCOPE_FIELDS),
      platform_message_or_action_id: sourceId,
    },
    source,
    value: validateAnswerValue(request, value),
    answered_at: now,
    idempotency_key: createInteractionIdempotencyKey(request.interaction_id, sourceId),
  };
}

function normalizeCardAction(rawAction) {
  const event = rawAction?.event ?? rawAction;
  const header = rawAction?.header ?? {};
  const operator = event?.operator ?? {};
  const context = event?.context ?? {};
  return {
    schema: rawAction?.schema ?? null,
    header: {
      event_id: header.event_id ?? rawAction?.event_id ?? null,
      event_type: header.event_type ?? rawAction?.event_type ?? rawAction?.type ?? null,
      create_time: header.create_time ?? rawAction?.create_time ?? null,
      tenant_key: header.tenant_key ?? event?.tenant_key ?? rawAction?.tenant_key ?? null,
      app_id: header.app_id ?? event?.app_id ?? rawAction?.app_id ?? null,
    },
    actor_id: operator?.operator_id?.open_id
      ?? operator?.open_id
      ?? event?.open_id
      ?? rawAction?.open_id
      ?? null,
    chat_id: context.open_chat_id ?? event?.open_chat_id ?? rawAction?.open_chat_id ?? null,
    message_id: context.open_message_id
      ?? event?.open_message_id
      ?? rawAction?.open_message_id
      ?? null,
    action: event?.action ?? rawAction?.action,
  };
}

export function createLarkCardActionEventAcceptor({ appId, appSecret } = {}) {
  const trustedAppId = requireOpaqueString('appId', appId);
  requireOpaqueString('appSecret', appSecret);
  return Object.freeze(function acceptAuthenticatedCardAction(
    rawAction,
    { receivedAt = new Date().toISOString() } = {},
  ) {
    const normalized = normalizeCardAction(rawAction);
    if (normalized.header.event_type !== 'card.action.trigger') {
      throw new TypeError('card callback must be an authenticated card.action.trigger event');
    }
    if (normalized.header.app_id !== trustedAppId) {
      throw new TypeError('card callback app_id does not match the authenticated app');
    }
    for (const [fieldName, value] of [
      ['event_id', normalized.header.event_id],
      ['tenant_key', normalized.header.tenant_key],
      ['actor_id', normalized.actor_id],
      ['chat_id', normalized.chat_id],
      ['message_id', normalized.message_id],
    ]) requireOpaqueString(`card callback ${fieldName}`, value);
    requirePlainObject('card callback action', normalized.action);
    requirePlainObject('card callback action.value', normalized.action.value);
    const snapshot = structuredClone(normalized);
    const verified = Object.freeze({
      action: deepFreeze(snapshot),
      receivedAt: toRfc3339('receivedAt', receivedAt),
    });
    VERIFIED_CARD_ACTIONS.add(verified);
    return verified;
  });
}

export function createLarkInteractionActionCodec({ secret } = {}) {
  const signingSecret = requireOpaqueString('secret', secret);
  if (Buffer.byteLength(signingSecret, 'utf8') < 32) {
    throw new TypeError('secret must contain at least 32 bytes');
  }

  function actionId(interactionId, interactionVersion, value) {
    return `lark-action:${sha256(canonicalize([
      ACTION_PROTOCOL,
      interactionId,
      interactionVersion,
      value,
    ]))}`;
  }

  function sign(unsigned) {
    return `hmac-sha256:${crypto.createHmac('sha256', signingSecret)
      .update(canonicalize(unsigned), 'utf8')
      .digest('hex')}`;
  }

  function create({ interaction, value, context }) {
    const renderedInteraction = normalizeRenderedInteraction(interaction);
    const normalizedValue = validateAnswerValue(renderedInteraction, value);
    requirePlainObject('action context', context);
    requirePlainObject('action context.target', context.target);
    requirePlainObject('action context.mapping', context.mapping);
    const unsigned = {
      protocol: ACTION_PROTOCOL,
      action_id: actionId(
        renderedInteraction.interaction_id,
        renderedInteraction.version,
        normalizedValue,
      ),
      interaction_id: renderedInteraction.interaction_id,
      interaction_version: renderedInteraction.version,
      value: normalizedValue,
      context: {
        target: structuredClone(context.target),
        mapping: pickFields(context.mapping, MAPPING_FIELDS),
        aggregate_type: requireOpaqueString('context.aggregate_type', context.aggregate_type),
        aggregate_id: requireOpaqueString('context.aggregate_id', context.aggregate_id),
      },
    };
    return deepFreeze({ ...unsigned, correlation: sign(unsigned) });
  }

  function verify(value) {
    requirePlainObject('signed action', value);
    const unsigned = {
      protocol: value.protocol,
      action_id: value.action_id,
      interaction_id: value.interaction_id,
      interaction_version: value.interaction_version,
      value: value.value,
      context: value.context,
    };
    if (unsigned.protocol !== ACTION_PROTOCOL) {
      throw new TypeError('signed action protocol is unsupported');
    }
    const expectedActionId = actionId(
      requireOpaqueString('interaction_id', unsigned.interaction_id),
      unsigned.interaction_version,
      unsigned.value,
    );
    if (!constantTimeTextEqual(unsigned.action_id, expectedActionId)) {
      throw new TypeError('signed action id does not match its interaction intent');
    }
    if (!constantTimeTextEqual(value.correlation, sign(unsigned))) {
      throw new TypeError('signed action correlation is invalid');
    }
    return structuredClone(value);
  }

  return Object.freeze({ create, verify });
}

function requirePositiveInteger(fieldName, value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${fieldName} must be a positive safe integer`);
  }
}

function requireNullableOpaqueString(fieldName, value) {
  if (value !== null) requireOpaqueString(fieldName, value);
}

function requireRfc3339(fieldName, value) {
  if (!isValidRfc3339Timestamp(value)) {
    throw new TypeError(`${fieldName} must be an RFC 3339 timestamp`);
  }
}

function validateContractErrorShape(error) {
  requirePlainObject('interaction answer result error', error);
  if (typeof error.code !== 'string' || !/^[a-z][a-z0-9_]*$/u.test(error.code)) {
    throw new TypeError('interaction answer result error.code is invalid');
  }
  if (!ERROR_CATEGORIES.has(error.category)) {
    throw new TypeError('interaction answer result error.category is unsupported');
  }
  if (typeof error.retryable !== 'boolean') {
    throw new TypeError('interaction answer result error.retryable must be a boolean');
  }
  if (!SIDE_EFFECT_STATUSES.has(error.side_effect_status)) {
    throw new TypeError('interaction answer result error.side_effect_status is unsupported');
  }
  if (
    typeof error.user_message !== 'string'
    || error.user_message.trim().length === 0
    || !isWellFormedUnicode(error.user_message)
  ) {
    throw new TypeError('interaction answer result error.user_message is invalid');
  }
  if (
    error.detail_ref !== undefined
    && (
      typeof error.detail_ref !== 'string'
      || error.detail_ref.length === 0
      || !isWellFormedUnicode(error.detail_ref)
    )
  ) {
    throw new TypeError('interaction answer result error.detail_ref is invalid');
  }
  requireRfc3339('interaction answer result error.occurred_at', error.occurred_at);
}

function validateInteractionAnswerResultDocument(result) {
  requirePlainObject('interaction answer result', result);
  for (const fieldName of ANSWER_RESULT_FIELDS) {
    if (!Object.hasOwn(result, fieldName)) {
      throw new TypeError(`interaction answer result field ${fieldName} is required`);
    }
  }
  if (result.contract !== 'zylos.interaction-answer-result' || result.contract_version !== '1.0') {
    throw new TypeError('interaction answer result contract is unsupported');
  }
  for (const fieldName of ['trace_id', 'interaction_id', 'answer_id', 'idempotency_key']) {
    requireOpaqueString(`interaction answer result ${fieldName}`, result[fieldName]);
  }
  if (!/^zid:v1:interaction:[0-9a-f]{64}$/u.test(result.idempotency_key)) {
    throw new TypeError('interaction answer result idempotency_key is invalid');
  }
  if (!ANSWER_RESULT_STATUSES.has(result.status)) {
    throw new TypeError('interaction answer result status is unsupported');
  }
  requireNullableOpaqueString('interaction answer result turn_id', result.turn_id);
  requireNullableOpaqueString('interaction answer result control_id', result.control_id);
  if (result.turn_id === null) {
    if (result.turn_version !== null) {
      throw new TypeError('interaction answer result turn_version requires a turn parent');
    }
  } else {
    requirePositiveInteger('interaction answer result turn_version', result.turn_version);
  }

  const committed = result.status === 'accepted' || result.status === 'duplicate';
  if (committed) {
    if (result.interaction_state !== 'answer_committed') {
      throw new TypeError('committed answer result interaction_state must be answer_committed');
    }
    requirePositiveInteger(
      'interaction answer result interaction_version',
      result.interaction_version,
    );
    if (result.handoff_state !== 'pending') {
      throw new TypeError('committed answer result handoff_state must be pending');
    }
    requireOpaqueString('interaction answer result handoff_id', result.handoff_id);
    if (result.turn_id === null && result.control_id === null) {
      throw new TypeError('committed answer result must identify a turn or control parent');
    }
    if (result.error !== null) {
      throw new TypeError('committed answer result error must be null');
    }
    requireRfc3339('interaction answer result received_at', result.received_at);
    requireRfc3339('interaction answer result committed_at', result.committed_at);
    return;
  }

  if (result.interaction_state === null || result.interaction_version === null) {
    if (result.interaction_state !== null || result.interaction_version !== null) {
      throw new TypeError('uncommitted interaction state and version must be null together');
    }
  } else {
    if (!INTERACTION_STATES.has(result.interaction_state)) {
      throw new TypeError('uncommitted interaction_state is unsupported');
    }
    requirePositiveInteger(
      'interaction answer result interaction_version',
      result.interaction_version,
    );
  }
  if (result.handoff_state !== 'not_applicable' || result.handoff_id !== null) {
    throw new TypeError('uncommitted answer result cannot project a handoff');
  }
  validateContractErrorShape(result.error);
  if (result.received_at !== null || result.committed_at !== null) {
    throw new TypeError('uncommitted answer result timestamps must be null');
  }
}

export function consumeLarkInteractionAnswerResult(result, { answer } = {}) {
  requirePlainObject('interaction answer', answer);
  validateInteractionAnswerResultDocument(result);
  if (
    result.interaction_id !== answer.interaction_id
    || result.answer_id !== answer.answer_id
    || !constantTimeTextEqual(result.idempotency_key, answer.idempotency_key)
  ) {
    throw new TypeError('interaction answer result correlation does not match the submitted answer');
  }
  const committed = result.status === 'accepted' || result.status === 'duplicate';
  return Object.freeze({
    status: result.status,
    committed,
    duplicate: result.status === 'duplicate',
    provider_acknowledged: false,
    handoff_state: result.handoff_state,
    handoff_id: result.handoff_id,
    error: result.error,
    result,
  });
}

export function createLarkInteractionAdapter({
  actionCodec,
  resolveInteractions,
  submitInteractionAnswer,
  now = () => new Date().toISOString(),
} = {}) {
  if (!actionCodec || typeof actionCodec.verify !== 'function') {
    throw new TypeError('an interaction action codec is required');
  }
  if (typeof resolveInteractions !== 'function') {
    throw new TypeError('resolveInteractions must be a function');
  }
  if (typeof submitInteractionAnswer !== 'function') {
    throw new TypeError('submitInteractionAnswer must be a function');
  }

  async function submit({ request, interactions, resolved, answer }) {
    validateResolutionScope(resolved);
    requireCurrentProviderMapping(request, resolved.mapping);
    if (!interactions.some(({ interaction_id: interactionId }) => (
      interactionId === request.interaction_id
    ))) {
      throw new TypeError('selected interaction is not in the Core resolution');
    }
    const result = await submitInteractionAnswer(structuredClone(answer));
    return consumeLarkInteractionAnswerResult(result, { answer });
  }

  async function answerMainCardReply(verifiedEvent, { actorAuthorization } = {}) {
    const envelope = createLarkInboundEnvelope(verifiedEvent, { actorAuthorization });
    if (envelope.content.kind !== 'text') {
      throw new TypeError('ordinary interaction replies must contain plain text');
    }
    const targetMessageId = envelope.reply.reply_to_message_id;
    if (targetMessageId === null) {
      throw new TypeError('ordinary interaction reply must target an exact main-card message');
    }
    const sourceContext = scopeFromEnvelope(envelope);
    const resolved = await resolveInteractions({
      source: 'main_card_reply',
      platform_target_message_id: targetMessageId,
      source_context: sourceContext,
      actor: structuredClone(envelope.actor),
    });
    validateResolutionScope(resolved);
    const { request, interactions } = selectSmallestBlocking(resolved, 'main_card_reply');
    requireMatchingRequestScope(resolved.request_scope, sourceContext);
    const answeredAt = toRfc3339('now', now());
    requireCurrentDeadline(request, answeredAt);
    const answer = createAnswer({
      request,
      actor: envelope.actor,
      sourceContext,
      source: 'main_card_reply',
      value: valueFromPlainText(request, envelope.content.text),
      sourceId: envelope.message_id,
      traceId: envelope.trace_id,
      now: answeredAt,
    });
    return submit({ request, interactions, resolved, answer });
  }

  async function answerCardAction(verifiedAction) {
    if (!verifiedAction || !VERIFIED_CARD_ACTIONS.has(verifiedAction)) {
      throw new TypeError('an authenticated verified Lark card action is required');
    }
    const callback = verifiedAction.action;
    const signed = actionCodec.verify(callback.action.value);
    const signedScope = pickFields(signed.context.target, SOURCE_SCOPE_FIELDS);
    if (
      signedScope.region !== 'global'
      || signedScope.channel !== 'lark'
      || signedScope.tenant_id !== callback.header.tenant_key
      || signedScope.bot_id !== callback.header.app_id
      || signedScope.chat_id !== callback.chat_id
    ) {
      throw new TypeError('signed action scope does not match the verified callback');
    }
    const actor = {
      type: 'user',
      actor_id: callback.actor_id,
      authenticated: true,
      roles: ['member'],
    };
    const resolved = await resolveInteractions({
      source: 'card_action',
      action_id: signed.action_id,
      interaction_id: signed.interaction_id,
      interaction_version: signed.interaction_version,
      platform_target_message_id: callback.message_id,
      source_context: signedScope,
      actor,
    });
    validateResolutionScope(resolved);
    const { request, interactions } = selectSignedInteraction(resolved, signed);
    if (!sameDocument(pickFields(resolved.mapping, MAPPING_FIELDS), signed.context.mapping)) {
      throw new TypeError('signed action mapping correlation is stale');
    }
    if (!sameDocument(resolved.request_scope, signedScope)) {
      throw new TypeError('signed action request scope is stale');
    }
    const sourceId = callback.header.event_id;
    const answeredAt = toRfc3339('now', now());
    requireCurrentDeadline(request, answeredAt);
    const answer = createAnswer({
      request,
      actor,
      sourceContext: signedScope,
      source: 'card_action',
      value: signed.value,
      sourceId,
      traceId: `lark-card-action:${sourceId}`,
      now: answeredAt,
    });
    return submit({ request, interactions, resolved, answer });
  }

  async function answerMagicCommandRepeat(verifiedEvent, { actorAuthorization } = {}) {
    const envelope = createLarkInboundEnvelope(verifiedEvent, { actorAuthorization });
    if (envelope.content.kind !== 'text') {
      throw new TypeError('magic command repeat requires the full original plain text');
    }
    const sourceContext = scopeFromEnvelope(envelope);
    const resolved = await resolveInteractions({
      source: 'magic_command_repeat',
      original_plain_text: envelope.content.text,
      source_context: sourceContext,
      actor: structuredClone(envelope.actor),
    });
    validateResolutionScope(resolved);
    const { request, interactions } = selectSmallestBlocking(resolved, 'magic_command_repeat');
    const repeat = requirePlainObject('magic_command_repeat correlation', resolved.magic_command_repeat);
    const answeredAt = toRfc3339('now', now());
    if (!constantTimeTextEqual(envelope.content.text, repeat.original_plain_text)) {
      throw new TypeError('magic command repeat must preserve the exact original plain text');
    }
    if (envelope.actor.actor_id !== repeat.actor_id) {
      throw new TypeError('magic command repeat actor does not match the original actor');
    }
    if (!sameDocument(sourceContext, repeat.request_scope)) {
      throw new TypeError('magic command repeat scope does not match the original scope');
    }
    requireMatchingRequestScope(resolved.request_scope, sourceContext);
    const deadline = toRfc3339('magic command repeat deadline', repeat.deadline);
    if (
      Date.parse(answeredAt) >= Date.parse(deadline)
      || Date.parse(answeredAt) >= Date.parse(request.expires_at)
    ) {
      throw new TypeError('magic command repeat deadline has expired');
    }
    const answer = createAnswer({
      request,
      actor: envelope.actor,
      sourceContext,
      source: 'magic_command_repeat',
      value: { kind: 'decision', decision: 'approve' },
      sourceId: envelope.message_id,
      traceId: envelope.trace_id,
      now: answeredAt,
    });
    return submit({ request, interactions, resolved, answer });
  }

  return Object.freeze({
    answerMainCardReply,
    answerCardAction,
    answerMagicCommandRepeat,
  });
}
