import crypto from 'node:crypto';

import { getClient } from './client.js';
import { interactionAnswerKind } from './interaction-policy.js';

const RENDERER_CAPABILITIES = Object.freeze({
  supports_update: true,
  supports_actions: false,
  supports_platform_idempotency: false,
  supports_platform_version: false,
});
const DELIVERY_OPERATIONS = new Set([
  'create_main',
  'update_main',
  'send_text',
  'send_fallback',
]);
const DELIVERY_AGGREGATE_TYPES = new Set([
  'turn_main',
  'interaction',
  'text_notice',
  'security_notice',
  'control_notice',
]);
const DELIVERY_CHAT_TYPES = new Set(['dm', 'group', 'thread', 'synthetic']);
const MAPPING_BINDING_STATES = new Set(['pending', 'bound', 'not_applicable']);
const MAPPING_RECOVERY_REASONS = new Set([
  'mapping_missing',
  'mapping_corrupt',
  'mapping_unbound',
  'provider_lineage_invalid',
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
const COMMAND_FIELDS = Object.freeze([
  'contract',
  'contract_version',
  'outbox_id',
  'delivery_id',
  'trace_id',
  'delivery_attempt_id',
  'delivery_attempt_no',
  'outbox_lease_epoch',
  'target',
  'aggregate_type',
  'aggregate_id',
  'operation',
  'aggregate_version',
  'event_sequence_through',
  'idempotency_key',
  'render_model',
  'mapping',
  'target_platform_message_id',
  'predecessor_delivery_id',
  'expected_platform_version',
  'priority',
  'not_before',
  'created_at',
]);
const HASH_OMITTED_FIELDS = new Set([
  'idempotency_key',
  'trace_id',
  'received_at',
  'headers',
  'http_headers',
  'rpc_headers',
  'signature',
  'credential',
  'credentials',
  'authorization',
  'cookie',
  'detail_ref',
  'source_ref',
  'delivery_attempt_id',
  'delivery_attempt_no',
  'outbox_lease_epoch',
  'not_before',
  'claimed_at',
  'claim_expires_at',
  'dispatch_started_at',
  'dispatched_at',
]);
const MAPPING_IDENTITY_FIELDS = Object.freeze([
  'mapping_id',
  'conversation_id',
  'turn_id',
  'lineage_id',
  'binding_state',
  'mapping_version',
  'reason',
]);
const TARGET_IDENTITY_FIELDS = Object.freeze([
  'region',
  'tenant_id',
  'channel',
  'bot_id',
  'chat_type',
  'chat_id',
  'native_thread_or_topic_id',
  'native_thread_root_message_id',
  'native_thread_reply_target_message_id',
]);
const RENDER_MODEL_FIELDS = Object.freeze([
  'title',
  'phase',
  'text',
  'error',
  'tools',
  'interactions',
  'terminal',
  'user_action_required',
]);
const CONTRACT_ERROR_FIELDS = Object.freeze([
  'code',
  'category',
  'retryable',
  'side_effect_status',
  'user_message',
  'occurred_at',
  'detail_ref',
]);
const RFC3339_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function requireObject(name, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${name} must be a JSON object`);
  }
}

function requireNonEmptyString(name, value) {
  if (typeof value !== 'string' || value.length === 0 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function isWellFormedUnicode(value) {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function requireDisplayString(name, value) {
  if (typeof value !== 'string' || value.trim().length === 0 || !isWellFormedUnicode(value)) {
    throw new TypeError(`${name} must be a displayable string`);
  }
}

function requireFields(name, value, fields) {
  for (const field of fields) {
    if (!Object.hasOwn(value, field)) {
      throw new TypeError(`${name}.${field} is required`);
    }
  }
}

class UnsupportedDeliveryCapabilityError extends TypeError {
  constructor(message) {
    super(message);
    this.name = 'UnsupportedDeliveryCapabilityError';
    this.code = 'unsupported_capability';
  }
}

function rejectUnsupportedCapability(message) {
  throw new UnsupportedDeliveryCapabilityError(message);
}

function requirePositiveInteger(name, value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${name} must be a positive integer`);
  }
}

function requireInteger(name, value) {
  if (!Number.isSafeInteger(value) || Object.is(value, -0)) {
    throw new TypeError(`${name} must be a JSON safe integer`);
  }
}

function requireNullableString(name, value) {
  if (value !== null && typeof value !== 'string') {
    throw new TypeError(`${name} must be a string or null`);
  }
}

function requireNullableOpaqueId(name, value) {
  if (value !== null) requireNonEmptyString(name, value);
}

function requireNullablePositiveInteger(name, value) {
  if (value !== null) requirePositiveInteger(name, value);
}

function requireNullablePlatformVersion(name, value) {
  if (value === null) return;
  if (typeof value === 'string') {
    requireNonEmptyString(name, value);
    return;
  }
  requireInteger(name, value);
  if (value < 0) throw new TypeError(`${name} must not be negative`);
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isRfc3339(value) {
  const match = typeof value === 'string' ? RFC3339_PATTERN.exec(value) : null;
  if (!match) return false;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, zone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const monthDays = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const zoneHour = zone === 'Z' ? 0 : Number(zone.slice(1, 3));
  const zoneMinute = zone === 'Z' ? 0 : Number(zone.slice(4, 6));
  return month >= 1 && month <= 12
    && day >= 1 && day <= monthDays[month - 1]
    && Number(hourText) <= 23
    && Number(minuteText) <= 59
    && Number(secondText) <= 60
    && zoneHour <= 23
    && zoneMinute <= 59;
}

function requireRfc3339(name, value) {
  if (!isRfc3339(value)) {
    throw new TypeError(`${name} must be an RFC 3339 timestamp`);
  }
}

function validateContractError(error) {
  requireObject('render_model.error', error);
  requireFields('render_model.error', error, [
    'code',
    'category',
    'retryable',
    'side_effect_status',
    'user_message',
    'occurred_at',
  ]);
  if (typeof error.code !== 'string' || !/^[a-z][a-z0-9_]*$/.test(error.code)) {
    throw new TypeError('render_model.error.code is invalid');
  }
  if (!ERROR_CATEGORIES.has(error.category)) {
    throw new TypeError('render_model.error.category is invalid');
  }
  if (typeof error.retryable !== 'boolean') {
    throw new TypeError('render_model.error.retryable must be a boolean');
  }
  if (!SIDE_EFFECT_STATUSES.has(error.side_effect_status)) {
    throw new TypeError('render_model.error.side_effect_status is invalid');
  }
  requireDisplayString('render_model.error.user_message', error.user_message);
  requireRfc3339('render_model.error.occurred_at', error.occurred_at);
  if (error.detail_ref !== undefined) {
    requireNonEmptyString('render_model.error.detail_ref', error.detail_ref);
  }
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

function projectStableValue(value) {
  if (Array.isArray(value)) return value.map(projectStableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([fieldName]) => !HASH_OMITTED_FIELDS.has(fieldName.toLowerCase()))
      .map(([fieldName, fieldValue]) => [fieldName, projectStableValue(fieldValue)]));
  }
  return value;
}

function pickFields(value, fields) {
  return Object.fromEntries(fields.map((fieldName) => [
    fieldName,
    Object.hasOwn(value, fieldName) ? value[fieldName] : null,
  ]));
}

function pickPresentFields(value, fields) {
  return Object.fromEntries(fields
    .filter((fieldName) => Object.hasOwn(value, fieldName))
    .map((fieldName) => [fieldName, value[fieldName]]));
}

function mappingIdentity(command) {
  return {
    mapping: pickFields(command.mapping, MAPPING_IDENTITY_FIELDS),
    target: pickFields(command.target, TARGET_IDENTITY_FIELDS),
    aggregate_type: command.aggregate_type,
    aggregate_id: command.aggregate_id,
  };
}

function isCoreBindingTransition(currentIdentity, nextIdentity) {
  const current = currentIdentity.mapping;
  const next = nextIdentity.mapping;
  const immutableMappingFields = [
    'mapping_id',
    'conversation_id',
    'turn_id',
    'reason',
  ];
  return canonicalize(pickFields(currentIdentity, [
    'target',
    'aggregate_type',
    'aggregate_id',
  ])) === canonicalize(pickFields(nextIdentity, [
    'target',
    'aggregate_type',
    'aggregate_id',
  ]))
    && immutableMappingFields.every((fieldName) => current[fieldName] === next[fieldName])
    && current.binding_state === 'pending'
    && current.lineage_id === null
    && current.mapping_version === 1
    && next.binding_state === 'bound'
    && typeof next.lineage_id === 'string'
    && next.lineage_id.length > 0
    && next.mapping_version === 2;
}

function mappingIdentityMatches(currentIdentity, command) {
  const nextIdentity = mappingIdentity(command);
  return canonicalize(currentIdentity) === canonicalize(nextIdentity)
    || isCoreBindingTransition(currentIdentity, nextIdentity);
}

function createDeliveryIdempotencyKey(command) {
  const input = [
    'zylos-idempotency-v1',
    'delivery',
    command.target.channel,
    [
      command.target.region,
      command.target.tenant_id,
      command.target.bot_id,
      command.target.chat_type,
      command.target.chat_id,
      command.target.native_thread_or_topic_id,
    ],
    command.delivery_id,
  ];
  const digest = crypto.createHash('sha256').update(canonicalize(input), 'utf8').digest('hex');
  return `zid:v1:delivery:${digest}`;
}

function commandPayloadHash(command) {
  const stable = Object.fromEntries(
    COMMAND_FIELDS.map((fieldName) => [fieldName, command[fieldName]]),
  );
  stable.target = pickPresentFields(command.target, TARGET_IDENTITY_FIELDS);
  stable.mapping = pickPresentFields(command.mapping, MAPPING_IDENTITY_FIELDS);
  stable.render_model = pickPresentFields(command.render_model, RENDER_MODEL_FIELDS);
  if (command.render_model.error !== null) {
    stable.render_model.error = pickPresentFields(
      command.render_model.error,
      CONTRACT_ERROR_FIELDS,
    );
  }
  const projection = projectStableValue(stable);
  return crypto.createHash('sha256').update(canonicalize(projection), 'utf8').digest('hex');
}

function idempotencyUuid(deliveryId) {
  const digest = crypto.createHash('sha256').update(deliveryId, 'utf8').digest('hex');
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    digest.slice(12, 16),
    digest.slice(16, 20),
    digest.slice(20, 32),
  ].join('-');
}

function constantTimeTextEqual(left, right) {
  const leftDigest = crypto.createHash('sha256').update(String(left), 'utf8').digest();
  const rightDigest = crypto.createHash('sha256').update(String(right), 'utf8').digest();
  return crypto.timingSafeEqual(leftDigest, rightDigest);
}

function validateDeliveryTargetCapabilities(target, { contractMinor, operation }) {
  const nativeThreadFields = [
    'native_thread_or_topic_id',
    'native_thread_root_message_id',
    'native_thread_reply_target_message_id',
  ];
  if (contractMinor >= 1) {
    for (const fieldName of nativeThreadFields) {
      if (!Object.hasOwn(target, fieldName)) {
        rejectUnsupportedCapability(
          `target.${fieldName} is required by zylos.delivery-command@1.1.`,
        );
      }
    }
  } else if (!Object.hasOwn(target, 'native_thread_or_topic_id')) {
    throw new TypeError('target.native_thread_or_topic_id is required');
  }

  for (const fieldName of nativeThreadFields) {
    if (Object.hasOwn(target, fieldName)) {
      requireNullableOpaqueId(`target.${fieldName}`, target[fieldName]);
    }
  }

  if (target.chat_type === 'thread') {
    if (
      target.native_thread_or_topic_id == null
      || (contractMinor >= 1 && (
        target.native_thread_root_message_id == null
        || target.native_thread_reply_target_message_id == null
      ))
    ) {
      rejectUnsupportedCapability(
        'Native-thread delivery requires immutable conversation, root-message, and reply-target anchors.',
      );
    }
    if (
      contractMinor === 0
      && ['create_main', 'send_text', 'send_fallback'].includes(operation)
    ) {
      rejectUnsupportedCapability(
        `${operation} for a native thread requires zylos.delivery-command@1.1.`,
      );
    }
    if (
      target.native_thread_reply_target_message_id
      === target.native_thread_or_topic_id
    ) {
      rejectUnsupportedCapability(
        'The native thread conversation ID cannot be used as the platform reply message target.',
      );
    }
    return;
  }

  if (target.native_thread_or_topic_id !== null) {
    rejectUnsupportedCapability(
      'target.native_thread_or_topic_id must be null outside native-thread delivery.',
    );
  }
  for (const fieldName of nativeThreadFields.slice(1)) {
    if (Object.hasOwn(target, fieldName) && target[fieldName] !== null) {
      rejectUnsupportedCapability(
        `target.${fieldName} must be null outside native-thread delivery.`,
      );
    }
  }
}

export function validateLarkDeliveryCommand(command) {
  requireObject('command', command);
  requireFields('command', command, COMMAND_FIELDS);
  if (
    command.contract !== 'zylos.delivery-command'
    || typeof command.contract_version !== 'string'
    || !/^1\.(0|[1-9]\d*)$/.test(command.contract_version)
  ) {
    throw new TypeError('unsupported delivery command contract');
  }
  const contractMinor = Number(command.contract_version.slice(2));
  for (const fieldName of [
    'outbox_id',
    'delivery_id',
    'trace_id',
    'delivery_attempt_id',
    'aggregate_type',
    'aggregate_id',
    'idempotency_key',
  ]) {
    requireNonEmptyString(fieldName, command[fieldName]);
  }
  for (const fieldName of [
    'delivery_attempt_no',
    'outbox_lease_epoch',
    'aggregate_version',
  ]) {
    requirePositiveInteger(fieldName, command[fieldName]);
  }
  requireNullablePositiveInteger('event_sequence_through', command.event_sequence_through);
  requireInteger('priority', command.priority);
  requireRfc3339('not_before', command.not_before);
  requireRfc3339('created_at', command.created_at);
  if (!DELIVERY_AGGREGATE_TYPES.has(command.aggregate_type)) {
    throw new TypeError(`unsupported aggregate type: ${String(command.aggregate_type)}`);
  }
  if (!DELIVERY_OPERATIONS.has(command.operation)) {
    throw new TypeError(`unsupported delivery operation: ${String(command.operation)}`);
  }
  requireObject('target', command.target);
  requireFields('target', command.target, [
    'region',
    'tenant_id',
    'channel',
    'bot_id',
    'chat_type',
    'chat_id',
  ]);
  if (command.target.region !== 'global' || command.target.channel !== 'lark') {
    throw new TypeError('the Lark renderer only accepts global/lark targets');
  }
  for (const fieldName of ['tenant_id', 'bot_id', 'chat_type', 'chat_id']) {
    requireNonEmptyString(`target.${fieldName}`, command.target[fieldName]);
  }
  if (!DELIVERY_CHAT_TYPES.has(command.target.chat_type)) {
    throw new TypeError('target.chat_type is invalid');
  }
  requireObject('mapping', command.mapping);
  requireFields('mapping', command.mapping, [
    'mapping_id',
    'conversation_id',
    'turn_id',
    'lineage_id',
    'binding_state',
    'mapping_version',
  ]);
  requireNonEmptyString('mapping.mapping_id', command.mapping.mapping_id);
  requireNullableOpaqueId('mapping.conversation_id', command.mapping.conversation_id);
  requireNullableOpaqueId('mapping.turn_id', command.mapping.turn_id);
  requireNullableOpaqueId('mapping.lineage_id', command.mapping.lineage_id);
  requirePositiveInteger('mapping.mapping_version', command.mapping.mapping_version);
  if (!MAPPING_BINDING_STATES.has(command.mapping.binding_state)) {
    throw new TypeError('mapping.binding_state is invalid');
  }
  const hasReason = Object.hasOwn(command.mapping, 'reason');
  if (
    hasReason
    && command.mapping.reason !== null
    && !MAPPING_RECOVERY_REASONS.has(command.mapping.reason)
  ) {
    throw new TypeError('mapping.reason is invalid');
  }
  if (
    command.mapping.binding_state === 'pending'
    && (
      command.mapping.conversation_id === null
      || command.mapping.turn_id === null
      || command.mapping.lineage_id !== null
      || command.mapping.mapping_version !== 1
      || !hasReason
      || command.mapping.reason === null
    )
  ) {
    throw new TypeError('a pending mapping must remain provisional');
  }
  if (command.mapping.binding_state === 'bound') {
    if (
      command.mapping.conversation_id === null
      || command.mapping.turn_id === null
      || command.mapping.lineage_id === null
    ) {
      throw new TypeError('a bound mapping requires conversation_id, turn_id, and lineage_id');
    }
    if (hasReason && command.mapping.reason !== null && command.mapping.mapping_version < 2) {
      throw new TypeError('a recovered bound mapping requires mapping_version 2 or later');
    }
  }
  if (
    command.mapping.binding_state === 'not_applicable'
    && (
      (hasReason && command.mapping.reason !== null)
      || (
        command.mapping.lineage_id !== null
        && (command.mapping.conversation_id === null || command.mapping.turn_id === null)
      )
    )
  ) {
    throw new TypeError('a non-reply mapping cannot expose recovery state or an orphan lineage');
  }
  requireObject('render_model', command.render_model);
  requireFields('render_model', command.render_model, [
    'title',
    'phase',
    'text',
    'error',
    'tools',
    'interactions',
    'terminal',
    'user_action_required',
  ]);
  for (const fieldName of ['title', 'phase', 'text']) {
    requireNullableString(`render_model.${fieldName}`, command.render_model[fieldName]);
  }
  if (command.render_model.error !== null) validateContractError(command.render_model.error);
  for (const fieldName of ['tools', 'interactions']) {
    if (!Array.isArray(command.render_model[fieldName])) {
      throw new TypeError(`render_model.${fieldName} must be an array`);
    }
  }
  for (const fieldName of ['terminal', 'user_action_required']) {
    if (typeof command.render_model[fieldName] !== 'boolean') {
      throw new TypeError(`render_model.${fieldName} must be a boolean`);
    }
  }
  requireNullableOpaqueId(
    'target_platform_message_id',
    command.target_platform_message_id,
  );
  requireNullableOpaqueId('predecessor_delivery_id', command.predecessor_delivery_id);
  requireNullablePlatformVersion(
    'expected_platform_version',
    command.expected_platform_version,
  );
  const mainOperation = command.operation === 'create_main'
    || command.operation === 'update_main'
    || command.operation === 'send_fallback';
  if (
    mainOperation
    && (
      command.aggregate_type !== 'turn_main'
      || command.mapping.binding_state === 'not_applicable'
      || command.mapping.turn_id !== command.aggregate_id
    )
  ) {
    throw new TypeError('main delivery requires the command-specified turn mapping');
  }
  if (command.operation === 'create_main') {
    if (
      command.target_platform_message_id !== null
      || command.predecessor_delivery_id !== null
      || command.expected_platform_version !== null
    ) {
      throw new TypeError('create_main cannot target an existing platform message');
    }
  } else if (command.operation === 'update_main') {
    if (!command.target_platform_message_id || !command.predecessor_delivery_id) {
      throw new TypeError('update_main requires an explicit target and predecessor');
    }
  } else if (command.operation === 'send_text') {
    if (
      command.target_platform_message_id !== null
      || command.predecessor_delivery_id !== null
      || command.expected_platform_version !== null
    ) {
      throw new TypeError('send_text cannot target an existing platform message');
    }
  } else if (
    command.target_platform_message_id !== null
    || !command.predecessor_delivery_id
    || command.expected_platform_version !== null
  ) {
    throw new TypeError('send_fallback requires only an explicit predecessor');
  }
  validateDeliveryTargetCapabilities(command.target, {
    contractMinor,
    operation: command.operation,
  });
  const expectedIdempotencyKey = createDeliveryIdempotencyKey(command);
  if (!constantTimeTextEqual(command.idempotency_key, expectedIdempotencyKey)) {
    throw new TypeError('idempotency_key does not match the delivery target and delivery_id');
  }
  return structuredClone(command);
}

function renderSummaryItem(item, fallback) {
  if (typeof item === 'string' && item.trim()) return item.trim();
  if (!item || typeof item !== 'object' || Array.isArray(item)) return fallback;
  const label = item.title ?? item.name ?? item.tool_name ?? item.label ?? fallback;
  const state = item.status ?? item.phase;
  const summary = item.summary ?? item.text ?? item.message;
  return [label, state, summary]
    .filter((value) => typeof value === 'string' && value.trim())
    .join(' - ') || fallback;
}

function renderSummaryList(items, fallbackPrefix) {
  return items.map(
    (item, index) => renderSummaryItem(item, `${fallbackPrefix} ${index + 1}`),
  );
}

function renderModelSections(renderModel) {
  const sections = [];
  if (renderModel.phase) sections.push({ label: 'Status', text: renderModel.phase });
  if (renderModel.text) sections.push({ label: null, text: renderModel.text });
  if (renderModel.tools.length > 0) {
    sections.push({
      label: 'Tools',
      text: renderSummaryList(renderModel.tools, 'Tool').map((item) => `- ${item}`).join('\n'),
    });
  }
  if (renderModel.interactions.length > 0) {
    sections.push({
      label: 'Interactions',
      text: renderSummaryList(renderModel.interactions, 'Interaction')
        .map((item) => `- ${item}`).join('\n'),
    });
  }
  if (renderModel.error?.user_message) {
    sections.push({ label: 'Error', text: renderModel.error.user_message });
  }
  return sections;
}

function renderMarkdown(renderModel) {
  return renderModelSections(renderModel).map(({ label, text }) => (
    label ? `**${label}:** ${text}` : text
  )).join('\n\n');
}

export function buildTurnTextFallback(renderModel) {
  const sections = renderModelSections(renderModel).map(({ label, text }) => (
    label ? `${label}: ${text}` : text
  ));
  if (renderModel.title) sections.unshift(renderModel.title);
  return sections.join('\n\n') || 'Zylos status update.';
}

export function buildTurnMainCard(renderModel, options) {
  return buildActionCapableCard(renderModel, options);
}

function actionableInteraction(interaction) {
  if (!interaction || typeof interaction !== 'object' || Array.isArray(interaction)) return false;
  const version = interaction.version ?? interaction.interaction_version;
  const structurallyActionable = typeof interaction.interaction_id === 'string'
    && Number.isInteger(version)
    && Array.isArray(interaction.allowed_sources)
    && interaction.allowed_sources.includes('card_action')
    && Array.isArray(interaction.choices)
    && typeof interaction.kind === 'string';
  if (structurallyActionable) interactionAnswerKind(interaction.kind);
  return structurallyActionable;
}

function interactionActions(interaction) {
  const answerKind = interactionAnswerKind(interaction.kind);
  if (answerKind === 'text') return [];
  if (answerKind === 'choice') {
    return interaction.choices.map(({ choice_id: choiceId, label }) => ({
      label,
      value: { kind: 'choice', choice_id: choiceId },
      type: 'default',
    }));
  }
  const choices = interaction.choices.length > 0
    ? interaction.choices
    : [
      { choice_id: 'approve', label: 'Approve' },
      { choice_id: 'deny', label: 'Deny' },
    ];
  return choices
    .filter(({ choice_id: choiceId }) => ['approve', 'deny'].includes(choiceId))
    .map(({ choice_id: choiceId, label }) => ({
      label,
      value: { kind: 'decision', decision: choiceId },
      type: choiceId === 'approve' ? 'primary' : 'default',
    }));
}

function larkElementId(actionId) {
  const digest = actionId.startsWith('lark-action:')
    ? actionId.slice('lark-action:'.length)
    : crypto.createHash('sha256').update(actionId, 'utf8').digest('hex');
  return `za_${digest.slice(0, 17)}`;
}

function buildActionCapableCard(renderModel, { interactionActionCodec, actionContext } = {}) {
  const card = {
    schema: '2.0',
    config: {
      wide_screen_mode: true,
      update_multi: true,
    },
    body: {
      elements: [{ tag: 'markdown', content: renderMarkdown(renderModel) }],
    },
  };
  if (renderModel.title) {
    card.header = {
      title: { tag: 'plain_text', content: renderModel.title },
    };
  }
  const actionable = renderModel.interactions.filter(actionableInteraction);
  if (actionable.length > 0) {
    if (!interactionActionCodec || typeof interactionActionCodec.create !== 'function') {
      const error = new TypeError('actionable interactions require a durable action signer');
      error.code = 'unsupported_capability';
      throw error;
    }
    for (const interaction of actionable) {
      const actions = interactionActions(interaction).map(({ label, value, type }) => {
        const signed = interactionActionCodec.create({
          interaction,
          value,
          context: actionContext,
        });
        return {
          tag: 'button',
          element_id: larkElementId(signed.action_id),
          text: { tag: 'plain_text', content: label },
          type,
          behaviors: [{ type: 'callback', value: signed }],
        };
      });
      if (actions.length > 0) {
        card.body.elements.push({ tag: 'action', layout: 'flow', actions });
      }
    }
  }
  return card;
}

function larkFailure(response) {
  return {
    success: false,
    code: response?.code,
    message: response?.msg || 'Lark rejected the delivery.',
    retryable: response?.code === 230020,
    sideEffectStatus: 'none',
  };
}

function larkThrownFailure(error) {
  const response = error?.response?.data;
  if (response?.code !== undefined) return larkFailure(response);
  return {
    success: false,
    message: 'Lark delivery outcome is unknown.',
    retryable: true,
    sideEffectStatus: 'unknown',
  };
}

function larkLookupThrownFailure(error) {
  const response = error?.response?.data;
  if (response?.code !== undefined) return larkFailure(response);
  return {
    success: false,
    message: 'The Lark reply target could not be verified.',
    retryable: true,
    sideEffectStatus: 'none',
  };
}

function unsupportedReplyTargetFailure(message) {
  return {
    success: false,
    contractErrorCode: 'unsupported_capability',
    message,
    retryable: false,
    sideEffectStatus: 'none',
  };
}

export function createLarkDeliveryTransport({ client = getClient() } = {}) {
  if (!client?.im?.message) {
    throw new TypeError('a Lark SDK client with im.message is required');
  }
  async function verifyNativeThreadReplyTarget({
    messageId,
    nativeThreadOrTopicId,
    nativeThreadRootMessageId,
  }) {
    try {
      const response = await client.im.message.get({
        path: { message_id: messageId },
      });
      if (response.code !== 0) return larkFailure(response);
      const targetMessage = response.data?.items?.[0];
      const effectiveRootMessageId = targetMessage?.root_id || targetMessage?.message_id;
      if (
        targetMessage?.message_id !== messageId
        || targetMessage?.thread_id !== nativeThreadOrTopicId
        || effectiveRootMessageId !== nativeThreadRootMessageId
      ) {
        return unsupportedReplyTargetFailure(
          'The command reply target does not belong to its authoritative native thread and root.',
        );
      }
      return { success: true };
    } catch (error) {
      return larkLookupThrownFailure(error);
    }
  }

  async function createMessage({ chatId, messageType, content, uuid }) {
    try {
      const response = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: chatId,
          msg_type: messageType,
          content,
          uuid,
        },
      });
      if (response.code !== 0) return larkFailure(response);
      return { success: true, messageId: response.data?.message_id };
    } catch (error) {
      return larkThrownFailure(error);
    }
  }

  async function replyMessage({
    messageId,
    nativeThreadOrTopicId,
    nativeThreadRootMessageId,
    messageType,
    content,
    uuid,
  }) {
    const verifiedTarget = await verifyNativeThreadReplyTarget({
      messageId,
      nativeThreadOrTopicId,
      nativeThreadRootMessageId,
    });
    if (verifiedTarget.success !== true) return verifiedTarget;
    try {
      const response = await client.im.message.reply({
        path: { message_id: messageId },
        data: {
          msg_type: messageType,
          content,
          reply_in_thread: true,
          uuid,
        },
      });
      if (response.code !== 0) return larkFailure(response);
      return { success: true, messageId: response.data?.message_id };
    } catch (error) {
      return larkThrownFailure(error);
    }
  }

  return Object.freeze({
    async createCard({ chatId, card, uuid }) {
      return createMessage({
        chatId,
        messageType: 'interactive',
        content: JSON.stringify(card),
        uuid,
      });
    },

    async updateCard({ messageId, card }) {
      try {
        const response = await client.im.message.patch({
          path: { message_id: messageId },
          data: { content: JSON.stringify(card) },
        });
        if (response.code !== 0) return larkFailure(response);
        return { success: true };
      } catch (error) {
        return larkThrownFailure(error);
      }
    },

    async replyCard({
      messageId,
      nativeThreadOrTopicId,
      nativeThreadRootMessageId,
      card,
      uuid,
    }) {
      return replyMessage({
        messageId,
        nativeThreadOrTopicId,
        nativeThreadRootMessageId,
        messageType: 'interactive',
        content: JSON.stringify(card),
        uuid,
      });
    },

    async sendText({ chatId, text, uuid }) {
      return createMessage({
        chatId,
        messageType: 'text',
        content: JSON.stringify({ text }),
        uuid,
      });
    },

    async replyText({
      messageId,
      nativeThreadOrTopicId,
      nativeThreadRootMessageId,
      text,
      uuid,
    }) {
      return replyMessage({
        messageId,
        nativeThreadOrTopicId,
        nativeThreadRootMessageId,
        messageType: 'text',
        content: JSON.stringify({ text }),
        uuid,
      });
    },
  });
}

function baseResult(command, timestamp, rendererCapabilities = RENDERER_CAPABILITIES) {
  return {
    contract: 'zylos.delivery-result',
    contract_version: '1.0',
    trace_id: command.trace_id,
    outbox_id: command.outbox_id,
    delivery_id: command.delivery_id,
    idempotency_key: command.idempotency_key,
    delivery_attempt_id: command.delivery_attempt_id,
    delivery_attempt_no: command.delivery_attempt_no,
    outbox_lease_epoch: command.outbox_lease_epoch,
    mapping_id: command.mapping.mapping_id,
    operation: command.operation,
    aggregate_version: command.aggregate_version,
    applied_platform_version: null,
    renderer_capabilities: { ...rendererCapabilities },
    result_at: timestamp,
  };
}

function deliveredResult(
  command,
  platformMessageId,
  timestamp,
  deliveredAt = timestamp,
  rendererCapabilities = RENDERER_CAPABILITIES,
) {
  return {
    ...baseResult(command, timestamp, rendererCapabilities),
    status: 'delivered',
    platform_message_id: platformMessageId,
    delivered_at: deliveredAt,
    error: null,
  };
}

function obsoleteResult(command, timestamp, rendererCapabilities = RENDERER_CAPABILITIES) {
  return {
    ...baseResult(command, timestamp, rendererCapabilities),
    status: 'obsolete',
    platform_message_id: command.target_platform_message_id,
    delivered_at: null,
    error: {
      code: 'obsolete',
      category: 'conflict',
      retryable: false,
      side_effect_status: 'none',
      user_message: 'A newer aggregate version is already applied.',
      occurred_at: timestamp,
    },
  };
}

function permanentFailureResult(command, {
  code = 'delivery_permanent',
  category = 'channel',
  userMessage,
  sideEffectStatus = 'none',
  timestamp,
}, rendererCapabilities = RENDERER_CAPABILITIES) {
  return {
    ...baseResult(command, timestamp, rendererCapabilities),
    status: 'permanent_failure',
    platform_message_id: command.operation === 'update_main'
      ? command.target_platform_message_id
      : null,
    delivered_at: null,
    error: {
      code,
      category,
      retryable: false,
      side_effect_status: sideEffectStatus,
      user_message: userMessage,
      occurred_at: timestamp,
    },
  };
}

function retryableFailureResult(
  command,
  { sideEffectStatus, timestamp },
  rendererCapabilities = RENDERER_CAPABILITIES,
) {
  return {
    ...baseResult(command, timestamp, rendererCapabilities),
    status: 'retryable_failure',
    platform_message_id: command.operation === 'update_main'
      ? command.target_platform_message_id
      : null,
    delivered_at: null,
    error: {
      code: 'delivery_transient',
      category: 'channel',
      retryable: true,
      side_effect_status: sideEffectStatus,
      user_message: 'Lark delivery is temporarily unavailable.',
      occurred_at: timestamp,
    },
  };
}

function idempotencyConflictResult(
  command,
  timestamp,
  rendererCapabilities = RENDERER_CAPABILITIES,
) {
  return permanentFailureResult(command, {
    code: 'idempotency_conflict',
    category: 'conflict',
    userMessage: 'The delivery id is already bound to a different payload.',
    timestamp,
  }, rendererCapabilities);
}

function failureResult(
  command,
  outcome,
  timestamp,
  rendererCapabilities = RENDERER_CAPABILITIES,
) {
  const normalized = outcome && typeof outcome === 'object' ? outcome : {};
  if (normalized.contractErrorCode === 'unsupported_capability') {
    return permanentFailureResult(command, {
      code: 'unsupported_capability',
      category: 'channel',
      userMessage: normalized.message,
      sideEffectStatus: 'none',
      timestamp,
    }, rendererCapabilities);
  }
  const confirmedResponse = normalized.code !== undefined && normalized.code !== null;
  let retryable = normalized.retryable ?? !confirmedResponse;
  const sideEffectStatus = normalized.sideEffectStatus
    ?? (confirmedResponse ? 'none' : 'unknown');
  if (sideEffectStatus === 'unknown' && command.operation !== 'update_main') {
    retryable = true;
  }
  if (retryable) {
    return retryableFailureResult(
      command,
      { sideEffectStatus, timestamp },
      rendererCapabilities,
    );
  }
  return permanentFailureResult(command, {
    userMessage: 'Lark rejected the delivery.',
    sideEffectStatus,
    timestamp,
  }, rendererCapabilities);
}

export function createLarkDeliveryRenderer({
  transport = createLarkDeliveryTransport(),
  interactionActionCodec,
  now = () => new Date().toISOString(),
} = {}) {
  const rendererCapabilities = Object.freeze({
    ...RENDERER_CAPABILITIES,
    supports_actions: Boolean(
      interactionActionCodec && typeof interactionActionCodec.create === 'function'
    ),
  });
  const makeDeliveredResult = (
    command,
    platformMessageId,
    timestamp,
    deliveredAt = timestamp,
  ) => deliveredResult(
    command,
    platformMessageId,
    timestamp,
    deliveredAt,
    rendererCapabilities,
  );
  const makeObsoleteResult = (command, timestamp) => obsoleteResult(
    command,
    timestamp,
    rendererCapabilities,
  );
  const makePermanentFailureResult = (command, options) => permanentFailureResult(
    command,
    options,
    rendererCapabilities,
  );
  const makeIdempotencyConflictResult = (command, timestamp) => idempotencyConflictResult(
    command,
    timestamp,
    rendererCapabilities,
  );
  const makeFailureResult = (command, outcome, timestamp) => failureResult(
    command,
    outcome,
    timestamp,
    rendererCapabilities,
  );
  const mappings = new Map();
  const logicalDeliveries = new Map();
  const deliveryFences = new Map();
  const attemptResults = new Map();
  const inFlightAttempts = new Map();
  const mappingTails = new Map();

  function rememberAttempt(command, payloadHash, result) {
    attemptResults.set(command.delivery_id, {
      attemptId: command.delivery_attempt_id,
      attemptNo: command.delivery_attempt_no,
      leaseEpoch: command.outbox_lease_epoch,
      payloadHash,
      result: structuredClone(result),
    });
    return result;
  }

  async function deliverOnce(command, payloadHash) {
    const cachedAttempt = attemptResults.get(command.delivery_id);
    if (
      cachedAttempt
      && cachedAttempt.payloadHash === payloadHash
      && cachedAttempt.attemptId === command.delivery_attempt_id
      && cachedAttempt.attemptNo === command.delivery_attempt_no
      && cachedAttempt.leaseEpoch === command.outbox_lease_epoch
    ) {
      return structuredClone(cachedAttempt.result);
    }
    const priorFence = deliveryFences.get(command.delivery_id);
    if (priorFence) {
      const sameFence = command.delivery_attempt_id === priorFence.attemptId
        && command.delivery_attempt_no === priorFence.attemptNo
        && command.outbox_lease_epoch === priorFence.leaseEpoch;
      const newerFence = command.delivery_attempt_no > priorFence.attemptNo
        && command.outbox_lease_epoch > priorFence.leaseEpoch
        && command.delivery_attempt_id !== priorFence.attemptId;
      if (!sameFence && !newerFence) {
        return makePermanentFailureResult(command, {
          code: 'stale_attempt',
          category: 'conflict',
          userMessage: 'The delivery attempt or outbox lease fence is stale.',
          timestamp: now(),
        });
      }
    }
    deliveryFences.set(command.delivery_id, {
      attemptId: command.delivery_attempt_id,
      attemptNo: command.delivery_attempt_no,
      leaseEpoch: command.outbox_lease_epoch,
    });
    const current = mappings.get(command.mapping.mapping_id);
    if (
      current
      && !mappingIdentityMatches(current.identity, command)
    ) {
      return makePermanentFailureResult(command, {
        code: 'version_conflict',
        category: 'conflict',
        userMessage: 'A delivery cannot change its mapping, lineage, aggregate, or target identity.',
        timestamp: now(),
      });
    }
    if (cachedAttempt && cachedAttempt.payloadHash !== payloadHash) {
      return makeIdempotencyConflictResult(command, now());
    }
    const priorDelivery = logicalDeliveries.get(command.delivery_id);
    if (priorDelivery?.payloadHash === payloadHash) {
      const timestamp = now();
      return rememberAttempt(command, payloadHash, makeDeliveredResult(
        command,
        priorDelivery.platformMessageId,
        timestamp,
        priorDelivery.deliveredAt,
      ));
    }
    if (current && command.operation !== 'update_main') {
      return makePermanentFailureResult(command, {
        code: 'version_conflict',
        category: 'conflict',
        userMessage: 'Create, text, and fallback deliveries require a new mapping.',
        timestamp: now(),
      });
    }
    if (current && command.aggregate_version < current.aggregateVersion) {
      if (command.operation === 'update_main') {
        return makeObsoleteResult(command, now());
      }
      return makePermanentFailureResult(command, {
        code: 'version_conflict',
        category: 'conflict',
        userMessage: 'A newer aggregate version is already applied to this mapping.',
        timestamp: now(),
      });
    }
    if (
      current
      && command.aggregate_version === current.aggregateVersion
      && payloadHash !== current.payloadHash
    ) {
      return makePermanentFailureResult(command, {
        code: 'version_conflict',
        category: 'conflict',
        userMessage: 'The aggregate version is already bound to a different payload.',
        timestamp: now(),
      });
    }
    if (
      command.operation === 'update_main'
      && command.expected_platform_version !== null
    ) {
      return makePermanentFailureResult(command, {
        code: 'unsupported_capability',
        category: 'channel',
        userMessage: 'Lark message patching does not expose platform version preconditions.',
        timestamp: now(),
      });
    }
    const transportDeliveryContext = {
      mappingId: command.mapping.mapping_id,
      predecessorDeliveryId: command.predecessor_delivery_id,
      aggregateVersion: command.aggregate_version,
      nativeThreadOrTopicId: command.target.native_thread_or_topic_id,
      nativeThreadRootMessageId: command.target.native_thread_root_message_id,
      nativeThreadReplyTargetMessageId:
        command.target.native_thread_reply_target_message_id,
    };
    let actionable;
    try {
      actionable = command.render_model.interactions.some(actionableInteraction);
    } catch (error) {
      return makePermanentFailureResult(command, {
        code: error?.code === 'unsupported_capability'
          ? 'unsupported_capability'
          : 'delivery_permanent',
        category: 'channel',
        userMessage: 'The interaction projection is not supported by this renderer.',
        timestamp: now(),
      });
    }
    if (actionable && !rendererCapabilities.supports_actions) {
      return makePermanentFailureResult(command, {
        code: 'unsupported_capability',
        category: 'channel',
        userMessage: 'Actionable interactions require a configured durable action signer.',
        timestamp: now(),
      });
    }
    const cardOptions = {
      interactionActionCodec,
      actionContext: {
        target: command.target,
        mapping: command.mapping,
        aggregate_type: command.aggregate_type,
        aggregate_id: command.aggregate_id,
      },
    };
    let platformMessageId;
    let platformResult;
    try {
      if (command.operation === 'create_main') {
        const request = {
          ...transportDeliveryContext,
          card: buildTurnMainCard(command.render_model, cardOptions),
          uuid: idempotencyUuid(command.delivery_id),
        };
        if (command.target.chat_type === 'thread') {
          platformResult = await transport.replyCard({
            ...request,
            messageId: command.target.native_thread_reply_target_message_id,
          });
        } else {
          platformResult = await transport.createCard({
            ...request,
            chatId: command.target.chat_id,
          });
        }
        platformMessageId = platformResult?.messageId;
      } else if (command.operation === 'update_main') {
        if (
          current
          && (
            current.platformMessageId !== command.target_platform_message_id
            || current.deliveryId !== command.predecessor_delivery_id
          )
        ) {
          return makePermanentFailureResult(command, {
            code: 'version_conflict',
            category: 'conflict',
            userMessage: 'The command target or predecessor does not match its mapping.',
            timestamp: now(),
          });
        }
        platformResult = await transport.updateCard({
          ...transportDeliveryContext,
          messageId: command.target_platform_message_id,
          card: buildTurnMainCard(command.render_model, cardOptions),
        });
        platformMessageId = command.target_platform_message_id;
      } else if (command.operation === 'send_text' && actionable) {
        const request = {
          ...transportDeliveryContext,
          card: buildTurnMainCard(command.render_model, cardOptions),
          uuid: idempotencyUuid(command.delivery_id),
        };
        if (command.target.chat_type === 'thread') {
          platformResult = await transport.replyCard({
            ...request,
            messageId: command.target.native_thread_reply_target_message_id,
          });
        } else {
          platformResult = await transport.createCard({
            ...request,
            chatId: command.target.chat_id,
          });
        }
        platformMessageId = platformResult?.messageId;
      } else {
        const request = {
          ...transportDeliveryContext,
          text: buildTurnTextFallback(command.render_model),
          uuid: idempotencyUuid(command.delivery_id),
        };
        if (command.target.chat_type === 'thread') {
          platformResult = await transport.replyText({
            ...request,
            messageId: command.target.native_thread_reply_target_message_id,
          });
        } else {
          platformResult = await transport.sendText({
            ...request,
            chatId: command.target.chat_id,
          });
        }
        platformMessageId = platformResult?.messageId;
      }
    } catch {
      platformResult = {
        success: false,
        retryable: true,
        sideEffectStatus: 'unknown',
      };
    }
    if (platformResult?.success !== true) {
      return rememberAttempt(
        command,
        payloadHash,
        makeFailureResult(command, platformResult, now()),
      );
    }
    if (command.operation !== 'update_main' && !platformMessageId) {
      return rememberAttempt(
        command,
        payloadHash,
        makeFailureResult(command, {
          success: false,
          retryable: true,
          sideEffectStatus: 'unknown',
        }, now()),
      );
    }
    const timestamp = now();
    mappings.set(command.mapping.mapping_id, {
      deliveryId: command.delivery_id,
      platformMessageId,
      aggregateVersion: command.aggregate_version,
      payloadHash,
      deliveredAt: timestamp,
      identity: mappingIdentity(command),
    });
    logicalDeliveries.set(command.delivery_id, {
      payloadHash,
      platformMessageId,
      deliveredAt: timestamp,
    });
    return rememberAttempt(
      command,
      payloadHash,
      makeDeliveredResult(command, platformMessageId, timestamp),
    );
  }

  function queueForMapping(mappingId, task) {
    const prior = mappingTails.get(mappingId) ?? Promise.resolve();
    const result = prior.then(task, task);
    const tail = result.then(() => undefined, () => undefined);
    mappingTails.set(mappingId, tail);
    void tail.then(() => {
      if (mappingTails.get(mappingId) === tail) mappingTails.delete(mappingId);
    });
    return result;
  }

  async function deliver(input) {
    let command;
    try {
      command = validateLarkDeliveryCommand(input);
    } catch (error) {
      if (error?.code !== 'unsupported_capability') throw error;
      return makePermanentFailureResult(input, {
        code: 'unsupported_capability',
        category: 'channel',
        userMessage: error.message,
        timestamp: now(),
      });
    }
    const payloadHash = commandPayloadHash(command);
    const attemptKey = [
      command.delivery_id,
      command.delivery_attempt_id,
      command.delivery_attempt_no,
      command.outbox_lease_epoch,
    ].join('\u0000');
    const active = inFlightAttempts.get(attemptKey);
    if (active) {
      if (active.payloadHash !== payloadHash) {
        return makeIdempotencyConflictResult(command, now());
      }
      return structuredClone(await active.promise);
    }

    const promise = queueForMapping(
      command.mapping.mapping_id,
      () => deliverOnce(command, payloadHash),
    );
    inFlightAttempts.set(attemptKey, { payloadHash, promise });
    try {
      return structuredClone(await promise);
    } finally {
      const current = inFlightAttempts.get(attemptKey);
      if (current?.promise === promise) inFlightAttempts.delete(attemptKey);
    }
  }

  return Object.freeze({ deliver });
}
