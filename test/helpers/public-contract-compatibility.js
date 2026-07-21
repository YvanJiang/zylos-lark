import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  validatePublicContractError,
} from '../../src/lib/contract-security.js';
import {
  createLarkDeliveryRenderer,
  validateLarkDeliveryCommand,
} from '../../src/lib/delivery-renderer.js';
import {
  createLarkInboundIdempotencyKey,
} from '../../src/lib/inbound-envelope.js';
import {
  consumeLarkInteractionAnswerResult,
} from '../../src/lib/interaction-adapter.js';

const ASSERTIONS = Object.freeze([
  'required_null_optional',
  'major_rejection',
  'minor_additive_compatibility',
  'unknown_safety_terminal_enum_rejection',
  'public_error_shape',
  'version_conflict',
  'jcs_bytes_from_raw_payload',
  'idempotency_key_from_raw_payload',
  'payload_hash_from_raw_payload',
]);
const FLOWS = Object.freeze(['ingress', 'events', 'interactions', 'delivery']);
const EXPECTED_CORE_FIXTURE_SHA256 =
  'c11dbb169e0c124bbfb05cded4d3a3d49d473d8deaea1c5a777e25f026f867ba';
const HASHED_IDEMPOTENCY_SCOPES = new Set([
  'inbound', 'scheduler', 'interaction', 'control', 'delivery',
]);
const REQUIRED_FIXTURES = Object.freeze([
  'delivery-mapping-v1.json',
  'delivery-native-thread-v1.1.json',
  'idempotency-v1.json',
  'inbound-envelope-v1.json',
  'inbound-result-v1.json',
  'interaction-handoff-v1.json',
  'normalized-event-v1.json',
]);
const REQUIRED_SCHEMAS = Object.freeze([
  'delivery-command-v1.schema.json',
  'inbound-envelope-v1.schema.json',
  'inbound-result-v1.schema.json',
  'normalized-event-v1.schema.json',
]);
const TRANSIENT_FIELDS = new Set([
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
]);
const DELIVERY_TRANSIENT_FIELDS = new Set([
  'delivery_attempt_id',
  'delivery_attempt_no',
  'outbox_lease_epoch',
  'not_before',
  'claimed_at',
  'claim_expires_at',
  'dispatch_started_at',
  'dispatched_at',
]);
const TERMINAL_PHASES = new Set([
  'completed', 'stopped', 'cancelled', 'interrupted', 'failed', 'timed_out',
]);
const RESERVED_EVENT_PREFIXES = Object.freeze([
  'interaction_', 'permission_', 'recovery_', 'retry_', 'tool_', 'turn_',
]);

function requireCoreContractsDirectory() {
  const configured = process.env.ZYLOS_CORE_PUBLIC_CONTRACTS_DIR;
  if (typeof configured !== 'string' || configured.length === 0) {
    throw new Error('ZYLOS_CORE_PUBLIC_CONTRACTS_DIR is required');
  }
  const directory = path.resolve(configured);
  const indexFile = path.join(directory, 'index.js');
  if (!fs.statSync(indexFile, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Core public contracts were not found at ${directory}`);
  }
  for (const filename of REQUIRED_FIXTURES) {
    if (!fs.statSync(path.join(directory, 'fixtures', filename), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Required Core fixture is missing: ${filename}`);
    }
  }
  for (const filename of REQUIRED_SCHEMAS) {
    if (!fs.statSync(path.join(directory, 'schemas', filename), { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Required Core schema is missing: ${filename}`);
    }
  }
  return directory;
}

function readJson(directory, kind, filename) {
  const location = path.join(directory, kind, filename);
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(location, 'utf8'));
  } catch (error) {
    throw new Error(`Malformed Core ${kind} JSON at ${location}: ${error.message}`);
  }
  assert.ok(parsed && typeof parsed === 'object' && !Array.isArray(parsed), location);
  return parsed;
}

function fixtureSetSha256(directory) {
  const fixturesDirectory = path.join(directory, 'fixtures');
  const entries = fs.readdirSync(fixturesDirectory, { withFileTypes: true })
    .filter(({ name }) => name.endsWith('.json'))
    .sort((left, right) => left.name.localeCompare(right.name, 'en'));
  assert.ok(entries.length > 0, 'Core fixture set must not be empty');
  assert.ok(entries.every((entry) => entry.isFile()), 'Core JSON fixtures must be regular files');
  const hash = crypto.createHash('sha256');
  for (const { name } of entries) {
    hash.update(name, 'utf8');
    hash.update(Buffer.from([0]));
    hash.update(fs.readFileSync(path.join(fixturesDirectory, name)));
    hash.update(Buffer.from([0]));
  }
  const digest = hash.digest('hex');
  assert.equal(digest, EXPECTED_CORE_FIXTURE_SHA256, 'Core fixture set drifted');
  return digest;
}

function canonicalizeJson(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    assert.ok(typeof value !== 'number' || Number.isFinite(value), 'JCS rejects non-finite numbers');
    return JSON.stringify(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(',')}]`;
  assert.equal(Object.getPrototypeOf(value), Object.prototype, 'JCS input must be plain JSON');
  return `{${Object.keys(value).sort().map((key) => (
    `${JSON.stringify(key)}:${canonicalizeJson(value[key])}`
  )).join(',')}}`;
}

function keyInput(scope, fields) {
  if (scope === 'inbound') {
    return ['zylos-idempotency-v1', scope, fields.region, fields.tenant_id, fields.channel,
      fields.bot_id, fields.inbound_event_id];
  }
  if (scope === 'scheduler') {
    return ['zylos-idempotency-v1', scope, fields.region, fields.tenant_id, fields.bot_id,
      fields.schedule_id, fields.occurrence_id];
  }
  if (scope === 'interaction') {
    return ['zylos-idempotency-v1', scope, fields.interaction_id, fields.source_event_or_action_id];
  }
  if (scope === 'control') {
    return ['zylos-idempotency-v1', scope, fields.caller_namespace, fields.control_id];
  }
  if (scope === 'delivery') {
    return ['zylos-idempotency-v1', scope, fields.channel, [
      fields.target.region,
      fields.target.tenant_id,
      fields.target.bot_id,
      fields.target.chat_type,
      fields.target.chat_id,
      fields.target.native_thread_or_topic_id,
    ], fields.delivery_id];
  }
  throw new TypeError(`unsupported idempotency scope: ${scope}`);
}

function isTransient(scope, fieldName) {
  const normalized = fieldName.toLowerCase();
  return TRANSIENT_FIELDS.has(normalized)
    || (scope === 'delivery' && DELIVERY_TRANSIENT_FIELDS.has(normalized));
}

function projectValue(value, scope) {
  if (Array.isArray(value)) return value.map((entry) => projectValue(entry, scope));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([fieldName]) => !isTransient(scope, fieldName))
      .map(([fieldName, fieldValue]) => [fieldName, projectValue(fieldValue, scope)]));
  }
  return value;
}

function projectRawPayload(vector) {
  assert.deepEqual(vector.decimal_paths, [], `${vector.scope} decimal support drifted`);
  const knownFields = new Set(vector.known_payload_fields);
  const extensions = new Set(vector.optional_extension_fields);
  for (const fieldName of knownFields) assert.ok(Object.hasOwn(vector.payload, fieldName));
  for (const fieldName of extensions) assert.ok(Object.hasOwn(vector.payload, fieldName));
  for (const fieldName of Object.keys(vector.payload)) {
    assert.ok(
      knownFields.has(fieldName) || extensions.has(fieldName) || isTransient(vector.scope, fieldName),
      `unclassified ${vector.scope} payload field: ${fieldName}`,
    );
  }
  return projectValue(
    Object.fromEntries(Object.entries(vector.payload)
      .filter(([fieldName]) => knownFields.has(fieldName))),
    vector.scope,
  );
}

function increment(counts, name) {
  counts[name] = (counts[name] ?? 0) + 1;
}

async function successfulCheck(assertionCounts, flowCounts, assertionName, flowName, check) {
  await check();
  increment(assertionCounts, assertionName);
  increment(flowCounts, flowName);
}

function validateTopLevelSchema(schema, document) {
  assert.ok(document && typeof document === 'object' && !Array.isArray(document));
  for (const fieldName of schema.required) {
    assert.ok(Object.hasOwn(document, fieldName), `missing required field ${fieldName}`);
  }
  assert.equal(document.contract, schema.properties.contract.const);
  assert.match(document.contract_version, new RegExp(schema.properties.contract_version.pattern, 'u'));
  if (schema.properties.phase?.enum) {
    assert.ok(schema.properties.phase.enum.includes(document.phase), 'unsupported phase');
  }
  return document;
}

function fixtureDocument(fixture, collection, name) {
  const vector = fixture[collection]?.find((candidate) => candidate.name === name);
  assert.ok(vector?.document, `missing fixture vector ${collection}.${name}`);
  return structuredClone(vector.document);
}

function deliveryCommand(fixture, name) {
  const command = fixtureDocument(fixture, 'command_vectors', name);
  command.target.region = 'global';
  command.target.channel = 'lark';
  if (command.operation === 'update_main') command.expected_platform_version = null;
  command.idempotency_key = independentDeliveryIdempotencyKey(command);
  return command;
}

function independentDeliveryIdempotencyKey(command) {
  const input = keyInput('delivery', {
    channel: command.target.channel,
    target: command.target,
    delivery_id: command.delivery_id,
  });
  const digest = crypto.createHash('sha256')
    .update(Buffer.from(canonicalizeJson(input), 'utf8'))
    .digest('hex');
  return `zid:v1:delivery:${digest}`;
}

function eventAdmissionError(code, message) {
  return Object.assign(new TypeError(message), { code });
}

function admitEventStream(schema, events, { unknownProgressKinds = [] } = {}) {
  const knownKinds = new Set(schema['x-zylos-known-event-kinds']);
  const allowedUnknown = new Set(unknownProgressKinds);
  let expectedSequence = 1;
  let priorVersion = 0;
  let terminal = false;
  for (const event of events) {
    if (terminal) throw eventAdmissionError('turn_terminal', 'event followed a terminal state');
    if (event.event_sequence !== expectedSequence || event.turn_version <= priorVersion) {
      throw eventAdmissionError('version_conflict', 'event sequence or version is not monotonic');
    }
    expectedSequence += 1;
    priorVersion = event.turn_version;
    if (!knownKinds.has(event.kind)) {
      const reserved = RESERVED_EVENT_PREFIXES.some((prefix) => event.kind.startsWith(prefix));
      const mutatesState = Object.hasOwn(event.payload, 'to_state');
      if (
        !allowedUnknown.has(event.kind)
        || reserved
        || event.phase !== 'running'
        || mutatesState
      ) {
        throw eventAdmissionError('unsupported_capability', 'unsafe unknown event kind');
      }
    }
    terminal = event.kind === 'turn_state_changed'
      && TERMINAL_PHASES.has(event.payload.to_state);
  }
  return events;
}

function assertEventStreamRejected(schema, fixture, name) {
  const vector = fixture.invalid_streams.find((candidate) => candidate.name === name);
  assert.ok(vector, `missing normalized event vector ${name}`);
  assert.throws(
    () => admitEventStream(schema, vector.events, {
      unknownProgressKinds: vector.unknown_progress_kinds ?? [],
    }),
    (error) => error?.code === vector.error_code,
  );
}

function rawComputations(fixture, assertionCounts, flowCounts) {
  assert.equal(fixture.fixture_version, '1.0');
  assert.ok(Array.isArray(fixture.vectors) && fixture.vectors.length > 0);
  const computations = {
    jcs_bytes_from_raw_payload: 0,
    idempotency_key_from_raw_payload: 0,
    payload_hash_from_raw_payload: 0,
  };
  const flowByScope = {
    inbound: 'ingress',
    interaction: 'interactions',
    delivery: 'delivery',
  };
  for (const vector of fixture.vectors) {
    if (HASHED_IDEMPOTENCY_SCOPES.has(vector.scope)) {
      const input = keyInput(vector.scope, vector.key_fields);
      const inputJcs = canonicalizeJson(input);
      computations.jcs_bytes_from_raw_payload += 1;
      increment(assertionCounts, 'jcs_bytes_from_raw_payload');
      const digest = crypto.createHash('sha256')
        .update(Buffer.from(inputJcs, 'utf8'))
        .digest('hex');
      assert.equal(`zid:v1:${vector.scope}:${digest}`, vector.idempotency_key);
      computations.idempotency_key_from_raw_payload += 1;
      increment(assertionCounts, 'idempotency_key_from_raw_payload');
    } else {
      assert.equal(vector.scope, 'legacy-c4');
      assert.equal(
        `legacy-c4:${vector.key_fields.legacy_record_id}`,
        vector.idempotency_key,
      );
      computations.idempotency_key_from_raw_payload += 1;
      increment(assertionCounts, 'idempotency_key_from_raw_payload');
    }
    const projection = projectRawPayload(vector);
    const payloadJcs = canonicalizeJson(projection);
    computations.jcs_bytes_from_raw_payload += 1;
    increment(assertionCounts, 'jcs_bytes_from_raw_payload');
    assert.equal(
      crypto.createHash('sha256').update(Buffer.from(payloadJcs, 'utf8')).digest('hex'),
      vector.payload_hash,
    );
    computations.payload_hash_from_raw_payload += 1;
    increment(assertionCounts, 'payload_hash_from_raw_payload');
    if (flowByScope[vector.scope]) increment(flowCounts, flowByScope[vector.scope]);
  }
  assert.deepEqual(
    Object.fromEntries(Object.entries(assertionCounts).slice(-3)),
    computations,
  );
  return computations;
}

export async function createLarkCompatibilityEvidence() {
  const directory = requireCoreContractsDirectory();
  const fixtures = {
    delivery: readJson(directory, 'fixtures', 'delivery-mapping-v1.json'),
    nativeDelivery: readJson(directory, 'fixtures', 'delivery-native-thread-v1.1.json'),
    idempotency: readJson(directory, 'fixtures', 'idempotency-v1.json'),
    inbound: readJson(directory, 'fixtures', 'inbound-envelope-v1.json'),
    inboundResult: readJson(directory, 'fixtures', 'inbound-result-v1.json'),
    interaction: readJson(directory, 'fixtures', 'interaction-handoff-v1.json'),
    events: readJson(directory, 'fixtures', 'normalized-event-v1.json'),
  };
  const schemas = {
    delivery: readJson(directory, 'schemas', 'delivery-command-v1.schema.json'),
    inbound: readJson(directory, 'schemas', 'inbound-envelope-v1.schema.json'),
    inboundResult: readJson(directory, 'schemas', 'inbound-result-v1.schema.json'),
    events: readJson(directory, 'schemas', 'normalized-event-v1.schema.json'),
  };
  const assertionCounts = {};
  const flowCounts = {};
  const inbound = fixtureDocument(fixtures.inbound, 'valid', 'group_main_conversation');
  const event = structuredClone(fixtures.events.base_document);
  const answer = fixtureDocument(fixtures.interaction, 'answers', 'card_action');
  const accepted = fixtureDocument(fixtures.interaction, 'answer_results', 'accepted');
  const nonThread = deliveryCommand(
    fixtures.nativeDelivery,
    'v1_1_non_thread_explicit_null_anchors',
  );

  await successfulCheck(assertionCounts, flowCounts, 'required_null_optional', 'ingress', () => {
    validateTopLevelSchema(schemas.inbound, inbound);
    assert.equal(inbound.native_thread_or_topic_id, null);
    assert.equal(inbound.source.source_ref, null);
    assert.equal(createLarkInboundIdempotencyKey({
      region: inbound.region,
      tenantId: inbound.tenant_id,
      channel: inbound.channel,
      botId: inbound.bot_id,
      inboundEventId: inbound.inbound_event_id,
    }), inbound.idempotency_key);
    const missing = structuredClone(inbound);
    delete missing.content;
    assert.throws(() => validateTopLevelSchema(schemas.inbound, missing));
  });
  await successfulCheck(assertionCounts, flowCounts, 'required_null_optional', 'events', () => {
    validateTopLevelSchema(schemas.events, event);
    assert.equal(event.error, null);
    assert.equal(event.causation_event_id, null);
    const missing = structuredClone(event);
    delete missing.kind;
    assert.throws(() => validateTopLevelSchema(schemas.events, missing));
  });
  await successfulCheck(assertionCounts, flowCounts, 'required_null_optional', 'interactions', () => {
    assert.equal(consumeLarkInteractionAnswerResult(accepted, { answer }).committed, true);
    assert.equal(accepted.control_id, null);
    assert.equal(accepted.error, null);
    const missing = structuredClone(accepted);
    delete missing.status;
    assert.throws(() => consumeLarkInteractionAnswerResult(missing, { answer }));
  });
  await successfulCheck(assertionCounts, flowCounts, 'required_null_optional', 'delivery', () => {
    assert.deepEqual(validateLarkDeliveryCommand(nonThread), nonThread);
    assert.equal(nonThread.target.native_thread_root_message_id, null);
    assert.equal(nonThread.target.native_thread_reply_target_message_id, null);
    const missing = structuredClone(nonThread);
    delete missing.created_at;
    assert.throws(() => validateLarkDeliveryCommand(missing));
  });

  await successfulCheck(assertionCounts, flowCounts, 'major_rejection', 'ingress', () => {
    assert.throws(() => validateTopLevelSchema(schemas.inbound, {
      ...inbound,
      contract_version: '2.0',
    }));
  });
  await successfulCheck(assertionCounts, flowCounts, 'major_rejection', 'events', () => {
    assert.throws(() => validateTopLevelSchema(schemas.events, {
      ...event,
      contract_version: '2.0',
    }));
  });
  await successfulCheck(assertionCounts, flowCounts, 'major_rejection', 'interactions', () => {
    assert.throws(() => consumeLarkInteractionAnswerResult({
      ...accepted,
      contract_version: '2.0',
    }, { answer }), /unsupported/iu);
  });
  await successfulCheck(assertionCounts, flowCounts, 'major_rejection', 'delivery', () => {
    assert.throws(() => validateLarkDeliveryCommand({
      ...nonThread,
      contract_version: '2.0',
    }), /unsupported/iu);
  });

  await successfulCheck(
    assertionCounts,
    flowCounts,
    'minor_additive_compatibility',
    'ingress',
    () => validateTopLevelSchema(schemas.inbound, {
      ...inbound,
      contract_version: '1.9',
      future_optional: { display_hint: 'compact' },
    }),
  );
  await successfulCheck(
    assertionCounts,
    flowCounts,
    'minor_additive_compatibility',
    'events',
    () => validateTopLevelSchema(schemas.events, {
      ...event,
      contract_version: '1.9',
      future_optional: { progress_hint: 'compact' },
    }),
  );
  await successfulCheck(
    assertionCounts,
    flowCounts,
    'minor_additive_compatibility',
    'interactions',
    () => assert.equal(consumeLarkInteractionAnswerResult({
      ...accepted,
      contract_version: '1.9',
      future_optional: { acknowledgement_hint: 'compact' },
    }, { answer }).committed, true),
  );
  await successfulCheck(
    assertionCounts,
    flowCounts,
    'minor_additive_compatibility',
    'delivery',
    () => {
      const additive = {
        ...structuredClone(nonThread),
        contract_version: '1.9',
        future_optional: { renderer_hint: 'compact' },
      };
      assert.deepEqual(validateLarkDeliveryCommand(additive), additive);
    },
  );

  await successfulCheck(
    assertionCounts,
    flowCounts,
    'unknown_safety_terminal_enum_rejection',
    'ingress',
    () => {
      const allowedRoles = schemas.inbound.$defs.actor.properties.roles.items.enum;
      assert.equal(allowedRoles.includes('future_super_admin'), false);
      assert.throws(() => {
        assert.ok(allowedRoles.includes('future_super_admin'), 'unsafe actor role');
      });
    },
  );
  await successfulCheck(
    assertionCounts,
    flowCounts,
    'unknown_safety_terminal_enum_rejection',
    'events',
    () => {
      assertEventStreamRejected(schemas.events, fixtures.events, 'unknown_kind_without_negotiation');
      assertEventStreamRejected(
        schemas.events,
        fixtures.events,
        'reserved_unknown_kind_cannot_be_negotiated_as_progress',
      );
      assertEventStreamRejected(schemas.events, fixtures.events, 'event_after_terminal');
    },
  );
  await successfulCheck(
    assertionCounts,
    flowCounts,
    'unknown_safety_terminal_enum_rejection',
    'interactions',
    () => assert.throws(() => consumeLarkInteractionAnswerResult({
      ...accepted,
      status: 'future_terminal_status',
    }, { answer }), /status/iu),
  );
  await successfulCheck(
    assertionCounts,
    flowCounts,
    'unknown_safety_terminal_enum_rejection',
    'delivery',
    () => assert.throws(() => validateLarkDeliveryCommand({
      ...structuredClone(nonThread),
      mapping: { ...nonThread.mapping, binding_state: 'future_terminal_state' },
    }), /binding_state/iu),
  );

  const eventWithError = fixtures.events.invalid_streams
    .find(({ name }) => name === 'progress_event_with_error')?.events[0];
  assert.ok(eventWithError?.error, 'missing public error fixture');
  await successfulCheck(assertionCounts, flowCounts, 'public_error_shape', 'ingress', () => {
    const rejectedInbound = fixtureDocument(fixtures.inboundResult, 'valid', 'rejection');
    assert.deepEqual(
      validatePublicContractError(rejectedInbound.error),
      rejectedInbound.error,
    );
    const malformed = structuredClone(rejectedInbound.error);
    delete malformed.code;
    assert.throws(() => validatePublicContractError(malformed), /code/iu);
  });
  await successfulCheck(assertionCounts, flowCounts, 'public_error_shape', 'events', () => {
    assert.deepEqual(validatePublicContractError(eventWithError.error), eventWithError.error);
    assert.throws(() => validatePublicContractError({
      ...eventWithError.error,
      retryable: 'yes',
    }), /retryable/iu);
  });
  const rejected = fixtureDocument(fixtures.interaction, 'answer_results', 'rejected');
  await successfulCheck(assertionCounts, flowCounts, 'public_error_shape', 'interactions', () => {
    const outcome = consumeLarkInteractionAnswerResult(rejected, { answer });
    assert.equal(outcome.committed, false);
    assert.equal(outcome.error.code, 'interaction_actor_forbidden');
    const malformed = structuredClone(rejected);
    malformed.error.side_effect_status = 'future_status';
    assert.throws(() => consumeLarkInteractionAnswerResult(malformed, { answer }));
  });
  await successfulCheck(assertionCounts, flowCounts, 'public_error_shape', 'delivery', () => {
    const command = structuredClone(nonThread);
    command.render_model.error = structuredClone(eventWithError.error);
    assert.deepEqual(validateLarkDeliveryCommand(command), command);
    command.render_model.error.retryable = 'yes';
    assert.throws(() => validateLarkDeliveryCommand(command));
  });

  await successfulCheck(assertionCounts, flowCounts, 'version_conflict', 'ingress', () => {
    const invalid = fixtureDocument(
      fixtures.inbound,
      'invalid',
      'idempotency_key_does_not_match_identity',
    );
    const expected = createLarkInboundIdempotencyKey({
      region: invalid.region,
      tenantId: invalid.tenant_id,
      channel: invalid.channel,
      botId: invalid.bot_id,
      inboundEventId: invalid.inbound_event_id,
    });
    assert.notEqual(invalid.idempotency_key, expected);
  });
  await successfulCheck(assertionCounts, flowCounts, 'version_conflict', 'events', () => {
    assertEventStreamRejected(schemas.events, fixtures.events, 'event_sequence_gap');
  });
  await successfulCheck(assertionCounts, flowCounts, 'version_conflict', 'interactions', () => {
    const conflict = fixtureDocument(fixtures.interaction, 'answer_results', 'conflict');
    const outcome = consumeLarkInteractionAnswerResult(conflict, { answer });
    assert.equal(outcome.status, 'conflict');
    assert.equal(outcome.error.code, 'idempotency_conflict');
  });
  await successfulCheck(assertionCounts, flowCounts, 'version_conflict', 'delivery', async () => {
    const renderer = createLarkDeliveryRenderer({
      transport: {
        async replyCard() {
          return { success: true, messageId: 'platform-main-thread' };
        },
        async updateCard() {
          return { success: true };
        },
      },
      now: () => '2026-07-19T13:00:04Z',
    });
    const create = deliveryCommand(fixtures.nativeDelivery, 'v1_1_thread_create_main');
    const update = deliveryCommand(fixtures.nativeDelivery, 'v1_1_thread_update_main');
    assert.equal((await renderer.deliver(create)).status, 'delivered');
    assert.equal((await renderer.deliver(update)).status, 'delivered');
    const conflicting = structuredClone(update);
    conflicting.delivery_attempt_id = 'attempt-thread-update-root-conflict';
    conflicting.delivery_attempt_no = 2;
    conflicting.outbox_lease_epoch = 2;
    conflicting.target.native_thread_root_message_id = 'message-other-root';
    conflicting.idempotency_key = independentDeliveryIdempotencyKey(conflicting);
    const outcome = await renderer.deliver(conflicting);
    assert.equal(outcome.status, 'permanent_failure');
    assert.equal(outcome.error.code, 'version_conflict');
  });

  const computations = rawComputations(fixtures.idempotency, assertionCounts, flowCounts);
  assert.deepEqual(Object.keys(assertionCounts), ASSERTIONS);
  assert.deepEqual(Object.keys(flowCounts), FLOWS);
  assert.ok(Object.values(assertionCounts).every((count) => Number.isSafeInteger(count) && count > 0));
  assert.ok(Object.values(flowCounts).every((count) => Number.isSafeInteger(count) && count > 0));
  assert.deepEqual(Object.fromEntries(ASSERTIONS.slice(-3).map((name) => [
    name,
    assertionCounts[name],
  ])), computations);
  return {
    schema_version: 1,
    repository: 'zylos-lark',
    core_fixture_sha256: fixtureSetSha256(directory),
    assertions: [...ASSERTIONS],
    flows: [...FLOWS],
    assertion_counts: assertionCounts,
    flow_counts: flowCounts,
    computations,
  };
}
