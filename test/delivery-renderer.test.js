import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  createLarkDeliveryRenderer,
  createLarkDeliveryTransport,
  validateLarkDeliveryCommand,
} from '../src/lib/delivery-renderer.js';
import { createLarkInteractionActionCodec } from '../src/lib/interaction-adapter.js';
import {
  CORE_PUBLIC_CONTRACTS_DIR,
  importCorePublicContracts,
} from './core-contracts.js';

const {
  validateDeliveryCommand,
  validateDeliveryResult,
  validatePublicFixtureSafety,
} = await importCorePublicContracts();
const coreFixture = JSON.parse(fs.readFileSync(
  path.join(CORE_PUBLIC_CONTRACTS_DIR, 'fixtures/delivery-mapping-v1.json'),
  'utf8',
));
const nativeThreadFixture = JSON.parse(fs.readFileSync(
  path.join(CORE_PUBLIC_CONTRACTS_DIR, 'fixtures/delivery-native-thread-v1.1.json'),
  'utf8',
));
const deliveryCommandSchema = JSON.parse(fs.readFileSync(
  path.join(CORE_PUBLIC_CONTRACTS_DIR, 'schemas/delivery-command-v1.schema.json'),
  'utf8',
));
const rendererFixture = JSON.parse(fs.readFileSync(
  new URL('./fixtures/delivery-renderer-v1.json', import.meta.url),
  'utf8',
));
const interactionFixture = JSON.parse(fs.readFileSync(
  path.join(CORE_PUBLIC_CONTRACTS_DIR, 'fixtures/interaction-handoff-v1.json'),
  'utf8',
));
const interactionActionCodec = createLarkInteractionActionCodec({
  secret: 'test-only-action-correlation-secret-with-32-bytes',
});

function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalize(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

function deliveryIdempotencyKey(command) {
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

function commandFromFixture(fixture, name) {
  const command = structuredClone(
    fixture.command_vectors.find((vector) => vector.name === name).document,
  );
  command.target.region = 'global';
  command.target.channel = 'lark';
  command.idempotency_key = deliveryIdempotencyKey(command);
  if (command.operation === 'update_main') command.expected_platform_version = null;
  return command;
}

const larkCommand = (name) => commandFromFixture(coreFixture, name);
const nativeThreadCommand = (name) => commandFromFixture(nativeThreadFixture, name);

function validResultFenceFor(command) {
  const fence = structuredClone(command);
  fence.contract_version = '1.1';
  if (fence.target.chat_type === 'thread') {
    fence.target.native_thread_or_topic_id ??= 'thread-native-001';
    fence.target.native_thread_root_message_id ??= 'message-thread-root-001';
    fence.target.native_thread_reply_target_message_id = 'message-thread-001';
  } else {
    fence.target.native_thread_or_topic_id = null;
    fence.target.native_thread_root_message_id = null;
    fence.target.native_thread_reply_target_message_id = null;
  }
  fence.idempotency_key = deliveryIdempotencyKey(fence);
  return fence;
}

function withDeliveryId(command, deliveryId) {
  const next = structuredClone(command);
  next.delivery_id = deliveryId;
  next.idempotency_key = deliveryIdempotencyKey(next);
  return next;
}

function mergePatch(value, patch) {
  const merged = structuredClone(value);
  for (const [key, next] of Object.entries(patch)) {
    if (
      next
      && typeof next === 'object'
      && !Array.isArray(next)
      && merged[key]
      && typeof merged[key] === 'object'
      && !Array.isArray(merged[key])
    ) {
      merged[key] = mergePatch(merged[key], next);
    } else {
      merged[key] = structuredClone(next);
    }
  }
  return merged;
}

function interactionProjection(name = 'provider_turn') {
  const request = structuredClone(
    interactionFixture.requests.find((candidate) => candidate.name === name).document,
  );
  return {
    interaction_id: request.interaction_id,
    ordinal: request.ordinal,
    interaction_version: request.version,
    handoff_version: null,
    kind: request.kind,
    prompt: request.prompt,
    choices: request.choices,
    allowed_sources: request.allowed_sources,
  };
}

test('Lark validates every Core delivery command golden vector independently', () => {
  for (const vector of coreFixture.command_vectors) {
    const command = structuredClone(vector.document);
    command.target.region = 'global';
    command.target.channel = 'lark';
    command.idempotency_key = deliveryIdempotencyKey(command);
    if (vector.valid) {
      assert.deepEqual(validateLarkDeliveryCommand(command), command, vector.name);
      assert.deepEqual(validateDeliveryCommand(command).forwarded, command, vector.name);
    } else {
      assert.throws(() => validateLarkDeliveryCommand(command), undefined, vector.name);
    }
  }
});

test('Lark consumes the Core v1.1 native-thread schema and golden fixtures', () => {
  assert.deepEqual(deliveryCommandSchema['x-zylos-native-thread-target'], {
    conversation_identity: 'native_thread_or_topic_id',
    reply_api_target: 'native_thread_reply_target_message_id',
    root_scope: 'native_thread_root_message_id',
    reply_target_must_differ_from_conversation_identity: true,
    target_change: 'version_conflict',
    missing_capability: 'unsupported_capability',
    fallback_inference: false,
  });
  assert.deepEqual(
    Object.keys(deliveryCommandSchema.$defs.target.properties).filter(
      (fieldName) => fieldName.startsWith('native_thread_'),
    ),
    [
      'native_thread_or_topic_id',
      'native_thread_root_message_id',
      'native_thread_reply_target_message_id',
    ],
  );

  for (const vector of nativeThreadFixture.command_vectors) {
    const command = nativeThreadCommand(vector.name);
    if (vector.valid) {
      assert.deepEqual(validateLarkDeliveryCommand(command), command, vector.name);
      assert.deepEqual(validateDeliveryCommand(command).forwarded, command, vector.name);
      continue;
    }

    assert.throws(
      () => validateLarkDeliveryCommand(command),
      (error) => error?.code === vector.expected_error_code,
      vector.name,
    );
    assert.throws(
      () => validateDeliveryCommand(command),
      (error) => error?.contractError?.code === vector.expected_error_code,
      vector.name,
    );
  }
});

test('Lark enforces the Core v1.1 required/null native-thread target matrix', () => {
  for (const vectorName of [
    'v1_1_thread_create_main',
    'v1_1_thread_update_main',
    'v1_1_thread_send_text',
    'v1_1_thread_send_fallback',
  ]) {
    const valid = nativeThreadCommand(vectorName);
    for (const fieldName of [
      'native_thread_or_topic_id',
      'native_thread_root_message_id',
      'native_thread_reply_target_message_id',
    ]) {
      const missing = structuredClone(valid);
      delete missing.target[fieldName];
      assert.throws(
        () => validateLarkDeliveryCommand(missing),
        (error) => error?.code === 'unsupported_capability',
        `${vectorName}:missing:${fieldName}`,
      );

      const explicitNull = mergePatch(valid, { target: { [fieldName]: null } });
      assert.throws(
        () => validateLarkDeliveryCommand(explicitNull),
        (error) => error?.code === 'unsupported_capability',
        `${vectorName}:null:${fieldName}`,
      );
    }
  }

  const nonThread = nativeThreadCommand('v1_1_non_thread_explicit_null_anchors');
  assert.deepEqual(validateLarkDeliveryCommand(nonThread), nonThread);
  for (const fieldName of [
    'native_thread_root_message_id',
    'native_thread_reply_target_message_id',
  ]) {
    const missing = structuredClone(nonThread);
    delete missing.target[fieldName];
    assert.throws(
      () => validateLarkDeliveryCommand(missing),
      (error) => error?.code === 'unsupported_capability',
      `non-thread:missing:${fieldName}`,
    );
    const nonNull = mergePatch(nonThread, { target: { [fieldName]: 'message-unexpected' } });
    assert.throws(
      () => validateLarkDeliveryCommand(nonNull),
      (error) => error?.code === 'unsupported_capability',
      `non-thread:non-null:${fieldName}`,
    );
  }

  const legacyExactUpdate = nativeThreadCommand('v1_1_thread_update_main');
  legacyExactUpdate.contract_version = '1.0';
  delete legacyExactUpdate.target.native_thread_root_message_id;
  delete legacyExactUpdate.target.native_thread_reply_target_message_id;
  legacyExactUpdate.idempotency_key = deliveryIdempotencyKey(legacyExactUpdate);
  assert.deepEqual(validateLarkDeliveryCommand(legacyExactUpdate), legacyExactUpdate);
  assert.deepEqual(validateDeliveryCommand(legacyExactUpdate).forwarded, legacyExactUpdate);
});

test('Lark renderer fixtures contain no channel-private payloads or secrets', () => {
  assert.equal(validatePublicFixtureSafety(rendererFixture), true);
  assert.equal(validatePublicFixtureSafety(nativeThreadFixture), true);
});

test('Lark independently rejects unsafe command boundaries before platform delivery', async () => {
  const valid = larkCommand('create_main_bound');
  const invalidCommands = [
    mergePatch(valid, { idempotency_key: 'bogus' }),
    mergePatch(valid, { not_before: 'not-a-timestamp' }),
    mergePatch(valid, { target: { chat_type: 'future-chat-type' } }),
    mergePatch(valid, { render_model: { text: 7 } }),
  ];
  const missingField = structuredClone(valid);
  delete missingField.created_at;
  invalidCommands.push(missingField);

  let platformCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        platformCalls += 1;
        return { success: true, messageId: 'platform-message-A' };
      },
    },
  });
  for (const command of invalidCommands) {
    await assert.rejects(renderer.deliver(command), TypeError);
  }
  assert.equal(platformCalls, 0);

  const additiveMinor = mergePatch(valid, {
    contract_version: '1.7',
    target: {
      native_thread_root_message_id: null,
      native_thread_reply_target_message_id: null,
    },
  });
  assert.deepEqual(validateLarkDeliveryCommand(additiveMinor), additiveMinor);
});

test('card and text render provider-neutral progress through the public delivery seam', async () => {
  const renderModel = mergePatch(larkCommand('create_main_bound').render_model, {
    phase: 'waiting_user',
    text: null,
    tools: [{ name: 'workspace_scan', status: 'running', summary: 'Indexing files' }],
    interactions: [{ title: 'Approval needed', status: 'pending' }],
    error: {
      code: 'provider_context_invalid',
      category: 'provider',
      retryable: false,
      side_effect_status: 'none',
      user_message: 'Context needs attention.',
      occurred_at: '2026-07-19T04:00:00Z',
    },
    user_action_required: true,
  });
  let card;
  let text;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard(request) {
        card = request.card;
        return { success: true, messageId: 'platform-message-A' };
      },
      async sendText(request) {
        text = request.text;
        return { success: true, messageId: 'platform-text-A' };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(mergePatch(larkCommand('create_main_bound'), {
    render_model: renderModel,
  }));
  await renderer.deliver(mergePatch(larkCommand('send_text_bound'), {
    render_model: renderModel,
  }));

  const markdown = card.body.elements[0].content;
  for (const expected of [
    'waiting_user',
    'workspace_scan - running - Indexing files',
    'Approval needed - pending',
    'Context needs attention.',
  ]) {
    assert.match(markdown, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(text, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.equal(card.config.update_multi, true);
  assert.deepEqual(card.body.elements.map(({ tag }) => tag), ['markdown']);
  assert.equal(Object.hasOwn(card, 'actions'), false);
});

test('action-capable main cards render stable signed Core interaction buttons', async () => {
  const interaction = {
    ...interactionProjection(),
    choices: [
      { choice_id: 'approve', label: 'Allow' },
      { choice_id: 'deny', label: 'Deny' },
    ],
  };
  let firstCard;
  let updatedCard;
  const renderer = createLarkDeliveryRenderer({
    interactionActionCodec,
    transport: {
      async createCard(request) {
        firstCard = request.card;
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard(request) {
        updatedCard = request.card;
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const create = mergePatch(larkCommand('create_main_bound'), {
    render_model: {
      phase: 'waiting_user',
      interactions: [interaction],
      user_action_required: true,
    },
  });
  const update = mergePatch(larkCommand('update_main_bound'), {
    render_model: {
      phase: 'waiting_user',
      interactions: [interaction],
      user_action_required: true,
    },
  });

  const createResult = await renderer.deliver(create);
  const updateResult = await renderer.deliver(update);
  for (const [result, command] of [[createResult, create], [updateResult, update]]) {
    assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
    assert.equal(result.renderer_capabilities.supports_actions, true);
  }

  const firstButtons = firstCard.body.elements.find(({ tag }) => tag === 'action').actions;
  const updatedButtons = updatedCard.body.elements.find(({ tag }) => tag === 'action').actions;
  assert.deepEqual(updatedButtons, firstButtons);
  assert.deepEqual(firstButtons.map(({ text }) => text.content), ['Allow', 'Deny']);
  for (const button of firstButtons) {
    assert.equal(button.tag, 'button');
    assert.match(button.element_id, /^za_[0-9a-f]{17}$/u);
    assert.equal(button.behaviors.length, 1);
    assert.equal(button.behaviors[0].type, 'callback');
    const signed = button.behaviors[0].value;
    assert.match(signed.action_id, /^lark-action:[0-9a-f]{64}$/u);
    assert.equal(signed.interaction_id, interaction.interaction_id);
    assert.equal(signed.interaction_version, interaction.interaction_version);
    assert.deepEqual(interactionActionCodec.verify(signed), signed);
  }
});

test('permission send_text renders an interactive signed card and never an unsigned text prompt', async () => {
  const permission = structuredClone(
    interactionFixture.requests.find(({ name }) => name === 'security_control').document,
  );
  permission.conversation_id = 'conversation-A';
  permission.authorized_subjects[0].scope.region = 'global';
  permission.authorized_subjects[0].scope.tenant_id = 'tenant-A';
  permission.authorized_subjects[0].scope.bot_id = 'bot-A';
  let cardCalls = 0;
  let textCalls = 0;
  let card;
  const renderer = createLarkDeliveryRenderer({
    interactionActionCodec,
    transport: {
      async createCard(request) {
        cardCalls += 1;
        card = request.card;
        return { success: true, messageId: 'platform-permission-card-A' };
      },
      async sendText() {
        textCalls += 1;
        return { success: true, messageId: 'platform-unsigned-text-A' };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const command = mergePatch(larkCommand('send_text_bound'), {
    aggregate_type: 'security_notice',
    aggregate_id: permission.control_id,
    mapping: {
      mapping_id: 'mapping-permission-A',
      conversation_id: 'conversation-A',
      turn_id: null,
      lineage_id: null,
      binding_state: 'not_applicable',
      mapping_version: 1,
      reason: null,
    },
    render_model: {
      title: 'Zylos permissions',
      phase: 'permission_confirmation_required',
      text: permission.prompt,
      interactions: [permission],
      terminal: true,
      user_action_required: true,
    },
  });

  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({ status: result.status, cardCalls, textCalls }, {
    status: 'delivered', cardCalls: 1, textCalls: 0,
  });
  assert.equal(result.renderer_capabilities.supports_actions, true);
  const buttons = card.body.elements.find(({ tag }) => tag === 'action').actions;
  assert.deepEqual(buttons.map(({ text }) => text.content), [
    'Enable trusted mode',
    'Keep safe mode',
  ]);
  for (const button of buttons) interactionActionCodec.verify(button.behaviors[0].value);
});

test('an actionable native-thread notice replies only to the explicit Core message target', async () => {
  const permission = structuredClone(
    interactionFixture.requests.find(({ name }) => name === 'security_control').document,
  );
  let reply;
  const renderer = createLarkDeliveryRenderer({
    interactionActionCodec,
    transport: {
      async replyCard(request) {
        reply = request;
        return { success: true, messageId: 'platform-thread-permission-card-A' };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const command = mergePatch(nativeThreadCommand('v1_1_thread_send_text'), {
    aggregate_type: 'security_notice',
    aggregate_id: permission.control_id,
    render_model: {
      title: 'Zylos permissions',
      phase: 'permission_confirmation_required',
      text: permission.prompt,
      interactions: [permission],
      terminal: true,
      user_action_required: true,
    },
  });

  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({
    status: result.status,
    messageId: reply.messageId,
    nativeThreadOrTopicId: reply.nativeThreadOrTopicId,
    nativeThreadRootMessageId: reply.nativeThreadRootMessageId,
    nativeThreadReplyTargetMessageId: reply.nativeThreadReplyTargetMessageId,
  }, {
    status: 'delivered',
    messageId: command.target.native_thread_reply_target_message_id,
    nativeThreadOrTopicId: command.target.native_thread_or_topic_id,
    nativeThreadRootMessageId: command.target.native_thread_root_message_id,
    nativeThreadReplyTargetMessageId: command.target.native_thread_reply_target_message_id,
  });
});

test('an actionable projection fails closed when no durable action signer is configured', async () => {
  let platformCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        platformCalls += 1;
        return { success: true, messageId: 'platform-message-A' };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const command = mergePatch(larkCommand('create_main_bound'), {
    render_model: {
      phase: 'waiting_user',
      interactions: [interactionProjection()],
      user_action_required: true,
    },
  });

  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({ status: result.status, code: result.error.code, platformCalls }, {
    status: 'permanent_failure',
    code: 'unsupported_capability',
    platformCalls: 0,
  });
  assert.equal(result.renderer_capabilities.supports_actions, false);
});

test('unknown interaction kinds fail closed before any Lark side effect', async () => {
  let platformCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    interactionActionCodec,
    transport: {
      async createCard() {
        platformCalls += 1;
        return { success: true, messageId: 'platform-message-A' };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const command = mergePatch(larkCommand('create_main_bound'), {
    render_model: {
      phase: 'waiting_user',
      interactions: [{ ...interactionProjection(), kind: 'future_approval' }],
      user_action_required: true,
    },
  });

  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({ status: result.status, code: result.error.code, platformCalls }, {
    status: 'permanent_failure',
    code: 'unsupported_capability',
    platformCalls: 0,
  });
});

test('an update remains command-authoritative after renderer restart', async () => {
  const calls = [];
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async updateCard(request) {
        calls.push(request);
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const command = larkCommand('update_main_bound');
  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({
    status: result.status,
    calls: calls.map(({ messageId, mappingId, predecessorDeliveryId, aggregateVersion }) => ({
      messageId,
      mappingId,
      predecessorDeliveryId,
      aggregateVersion,
    })),
  }, {
    status: 'delivered',
    calls: [{
      messageId: 'platform-message-A',
      mappingId: 'mapping-A',
      predecessorDeliveryId: 'delivery-create-A',
      aggregateVersion: 2,
    }],
  });
});

test('native-thread create, text acknowledgement, and fallback use only the Core reply target', async () => {
  const platformCalls = [];
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async replyCard(request) {
        platformCalls.push({ operation: 'reply_card', request });
        return { success: true, messageId: 'platform-thread-card' };
      },
      async replyText(request) {
        platformCalls.push({ operation: 'reply_text', request });
        return { success: true, messageId: `platform-thread-text-${platformCalls.length}` };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const commands = [
    nativeThreadCommand('v1_1_thread_create_main'),
    nativeThreadCommand('v1_1_thread_send_text'),
    nativeThreadCommand('v1_1_thread_send_fallback'),
  ];
  const results = [];
  for (const command of commands) {
    const result = await renderer.deliver(command);
    assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
    results.push(result);
  }

  assert.deepEqual(results.map(({ status }) => status), [
    'delivered',
    'delivered',
    'delivered',
  ]);
  assert.deepEqual(platformCalls.map(({ operation, request }) => ({
    operation,
    messageId: request.messageId,
    threadId: request.nativeThreadOrTopicId,
    rootMessageId: request.nativeThreadRootMessageId,
    chatIdPresent: Object.hasOwn(request, 'chatId'),
  })), [
    {
      operation: 'reply_card',
      messageId: 'message-thread-001',
      threadId: 'thread-native-001',
      rootMessageId: 'message-thread-root-001',
      chatIdPresent: false,
    },
    {
      operation: 'reply_text',
      messageId: 'message-thread-001',
      threadId: 'thread-native-001',
      rootMessageId: 'message-thread-root-001',
      chatIdPresent: false,
    },
    {
      operation: 'reply_text',
      messageId: 'message-thread-001',
      threadId: 'thread-native-001',
      rootMessageId: 'message-thread-root-001',
      chatIdPresent: false,
    },
  ]);
});

test('a failed native-thread create is followed by the Core-issued reply acknowledgement', async () => {
  const replyTargets = [];
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async replyCard(request) {
        replyTargets.push(request.messageId);
        return { success: false, retryable: true, sideEffectStatus: 'unknown' };
      },
      async replyText(request) {
        replyTargets.push(request.messageId);
        return { success: true, messageId: 'platform-thread-acknowledgement' };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const create = nativeThreadCommand('v1_1_thread_create_main');
  const acknowledgement = nativeThreadCommand('v1_1_thread_send_text');
  const failedCreate = await renderer.deliver(create);
  const deliveredAcknowledgement = await renderer.deliver(acknowledgement);

  assert.deepEqual(validateDeliveryResult(failedCreate, { command: create }).forwarded, failedCreate);
  assert.deepEqual(
    validateDeliveryResult(deliveredAcknowledgement, { command: acknowledgement }).forwarded,
    deliveredAcknowledgement,
  );
  assert.deepEqual({
    statuses: [failedCreate.status, deliveredAcknowledgement.status],
    replyTargets,
  }, {
    statuses: ['retryable_failure', 'delivered'],
    replyTargets: ['message-thread-001', 'message-thread-001'],
  });
});

test('invalid and legacy native-thread targets return structured fail-closed results', async () => {
  let platformCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() { platformCalls += 1; },
      async updateCard() { platformCalls += 1; },
      async sendText() { platformCalls += 1; },
      async replyCard() { platformCalls += 1; },
      async replyText() { platformCalls += 1; },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const invalidVectors = nativeThreadFixture.command_vectors.filter(({ valid }) => !valid);

  for (const vector of invalidVectors) {
    const command = nativeThreadCommand(vector.name);
    const result = await renderer.deliver(command);
    assert.deepEqual(
      validateDeliveryResult(result, { command: validResultFenceFor(command) }).forwarded,
      result,
      vector.name,
    );
    assert.deepEqual({
      status: result.status,
      errorCode: result.error.code,
      sideEffectStatus: result.error.side_effect_status,
    }, {
      status: 'permanent_failure',
      errorCode: 'unsupported_capability',
      sideEffectStatus: 'none',
    }, vector.name);
  }
  assert.equal(platformCalls, 0);
});

test('the Lark SDK transport creates, patches, and replies only to explicit message targets', async () => {
  const calls = [];
  const client = {
    im: {
      message: {
        async create(payload) {
          calls.push({ operation: 'create', payload });
          return { code: 0, data: { message_id: 'platform-message-A' } };
        },
        async patch(payload) {
          calls.push({ operation: 'patch', payload });
          return { code: 0, data: {} };
        },
        async get(payload) {
          calls.push({ operation: 'get', payload });
          return {
            code: 0,
            data: {
              items: [{
                message_id: 'platform-inbound-thread-message',
                thread_id: 'thread-native-001',
                root_id: 'message-thread-root-001',
              }],
            },
          };
        },
        async reply(payload) {
          calls.push({ operation: 'reply', payload });
          return { code: 0, data: { message_id: `platform-reply-${calls.length}` } };
        },
      },
    },
  };
  const transport = createLarkDeliveryTransport({ client });
  const card = {
    schema: '2.0',
    config: { update_multi: true },
    body: { elements: [] },
  };

  const created = await transport.createCard({
    chatId: 'chat-A',
    card,
    uuid: 'delivery-uuid-A',
  });
  const updated = await transport.updateCard({
    messageId: 'platform-message-A',
    card,
  });
  const repliedCard = await transport.replyCard({
    messageId: 'platform-inbound-thread-message',
    nativeThreadOrTopicId: 'thread-native-001',
    nativeThreadRootMessageId: 'message-thread-root-001',
    card,
    uuid: 'delivery-uuid-thread-card',
  });
  const repliedText = await transport.replyText({
    messageId: 'platform-inbound-thread-message',
    nativeThreadOrTopicId: 'thread-native-001',
    nativeThreadRootMessageId: 'message-thread-root-001',
    text: 'Thread acknowledgement.',
    uuid: 'delivery-uuid-thread-text',
  });

  assert.deepEqual({ created, updated, repliedCard, repliedText, calls }, {
    created: { success: true, messageId: 'platform-message-A' },
    updated: { success: true },
    repliedCard: { success: true, messageId: 'platform-reply-4' },
    repliedText: { success: true, messageId: 'platform-reply-6' },
    calls: [
      {
        operation: 'create',
        payload: {
          params: { receive_id_type: 'chat_id' },
          data: {
            receive_id: 'chat-A',
            msg_type: 'interactive',
            content: JSON.stringify(card),
            uuid: 'delivery-uuid-A',
          },
        },
      },
      {
        operation: 'patch',
        payload: {
          path: { message_id: 'platform-message-A' },
          data: { content: JSON.stringify(card) },
        },
      },
      {
        operation: 'get',
        payload: {
          path: { message_id: 'platform-inbound-thread-message' },
        },
      },
      {
        operation: 'reply',
        payload: {
          path: { message_id: 'platform-inbound-thread-message' },
          data: {
            msg_type: 'interactive',
            content: JSON.stringify(card),
            reply_in_thread: true,
            uuid: 'delivery-uuid-thread-card',
          },
        },
      },
      {
        operation: 'get',
        payload: {
          path: { message_id: 'platform-inbound-thread-message' },
        },
      },
      {
        operation: 'reply',
        payload: {
          path: { message_id: 'platform-inbound-thread-message' },
          data: {
            msg_type: 'text',
            content: JSON.stringify({ text: 'Thread acknowledgement.' }),
            reply_in_thread: true,
            uuid: 'delivery-uuid-thread-text',
          },
        },
      },
    ],
  });
});

test('the Lark SDK boundary fails closed before replying across thread or root scope', async () => {
  const getTargets = [];
  let replyCalls = 0;
  const lookupItems = [
    {
      message_id: 'message-thread-001',
      thread_id: 'thread-other',
      root_id: 'message-thread-root-001',
    },
    {
      message_id: 'message-thread-001',
      thread_id: 'thread-native-001',
      root_id: 'message-other-root',
    },
    null,
  ];
  const transport = createLarkDeliveryTransport({
    client: {
      im: {
        message: {
          async get(payload) {
            getTargets.push(payload.path.message_id);
            const item = lookupItems[getTargets.length - 1];
            return { code: 0, data: { items: item ? [item] : [] } };
          },
          async reply() {
            replyCalls += 1;
            return { code: 0, data: { message_id: 'platform-wrong-scope' } };
          },
        },
      },
    },
  });
  const renderer = createLarkDeliveryRenderer({
    transport,
    now: () => '2026-07-19T04:00:03Z',
  });
  const commands = [
    nativeThreadCommand('v1_1_thread_create_main'),
    nativeThreadCommand('v1_1_thread_send_text'),
    nativeThreadCommand('v1_1_thread_send_fallback'),
  ];
  const results = [];
  for (const command of commands) {
    results.push(await renderer.deliver(command));
  }

  for (let index = 0; index < results.length; index += 1) {
    assert.deepEqual(
      validateDeliveryResult(results[index], { command: commands[index] }).forwarded,
      results[index],
    );
  }
  assert.deepEqual({
    statuses: results.map(({ status }) => status),
    errorCodes: results.map(({ error }) => error?.code),
    sideEffectStatuses: results.map(({ error }) => error?.side_effect_status),
    getTargets,
    replyCalls,
  }, {
    statuses: ['permanent_failure', 'permanent_failure', 'permanent_failure'],
    errorCodes: ['unsupported_capability', 'unsupported_capability', 'unsupported_capability'],
    sideEffectStatuses: ['none', 'none', 'none'],
    getTargets: ['message-thread-001', 'message-thread-001', 'message-thread-001'],
    replyCalls: 0,
  });
});

test('a failed exact-target lookup remains retryable without claiming a reply side effect', async () => {
  let replyCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: createLarkDeliveryTransport({
      client: {
        im: {
          message: {
            async get() {
              throw new Error('lookup connection reset');
            },
            async reply() {
              replyCalls += 1;
              return { code: 0, data: { message_id: 'platform-unexpected-reply' } };
            },
          },
        },
      },
    }),
    now: () => '2026-07-19T04:00:03Z',
  });
  const command = nativeThreadCommand('v1_1_thread_create_main');
  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({
    status: result.status,
    sideEffectStatus: result.error.side_effect_status,
    replyCalls,
  }, {
    status: 'retryable_failure',
    sideEffectStatus: 'none',
    replyCalls: 0,
  });
});

test('a turn main card is created and updated only through command-specified targets', async () => {
  const platformCalls = [];
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard(request) {
        platformCalls.push({ operation: 'create_card', request });
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard(request) {
        platformCalls.push({ operation: 'update_card', request });
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });

  const create = larkCommand('create_main_bound');
  const createResult = await renderer.deliver(create);
  assert.deepEqual(validateDeliveryResult(createResult, { command: create }).forwarded, createResult);

  const update = larkCommand('update_main_bound');
  const updateResult = await renderer.deliver(update);
  assert.deepEqual(validateDeliveryResult(updateResult, { command: update }).forwarded, updateResult);

  assert.deepEqual(platformCalls.map(({ operation, request }) => ({
    operation,
    chatId: request.chatId ?? null,
    messageId: request.messageId ?? null,
    mappingId: request.mappingId,
    predecessorDeliveryId: request.predecessorDeliveryId ?? null,
    aggregateVersion: request.aggregateVersion,
  })), [
    {
      operation: 'create_card',
      chatId: 'chat-A',
      messageId: null,
      mappingId: 'mapping-A',
      predecessorDeliveryId: null,
      aggregateVersion: 1,
    },
    {
      operation: 'update_card',
      chatId: null,
      messageId: 'platform-message-A',
      mappingId: 'mapping-A',
      predecessorDeliveryId: 'delivery-create-A',
      aggregateVersion: 2,
    },
  ]);
});

test('a v1.1 native-thread update patches only its explicit main-card target', async () => {
  const calls = [];
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async updateCard(request) {
        calls.push(request);
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const command = nativeThreadCommand('v1_1_thread_update_main');
  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual(calls.map((request) => ({
    messageId: request.messageId,
    nativeThreadOrTopicId: request.nativeThreadOrTopicId,
    nativeThreadRootMessageId: request.nativeThreadRootMessageId,
    nativeThreadReplyTargetMessageId: request.nativeThreadReplyTargetMessageId,
    chatIdPresent: Object.hasOwn(request, 'chatId'),
  })), [{
    messageId: 'platform-main-thread',
    nativeThreadOrTopicId: 'thread-native-001',
    nativeThreadRootMessageId: 'message-thread-root-001',
    nativeThreadReplyTargetMessageId: 'message-thread-001',
    chatIdPresent: false,
  }]);
});

test('native-thread root and reply targets fence the mapping and payload identity', async () => {
  let updateCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async replyCard() {
        return { success: true, messageId: 'platform-main-thread' };
      },
      async updateCard() {
        updateCalls += 1;
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(nativeThreadCommand('v1_1_thread_create_main'));
  const update = nativeThreadCommand('v1_1_thread_update_main');
  const delivered = await renderer.deliver(update);
  const changedRoot = mergePatch(update, {
    delivery_attempt_id: 'attempt-thread-update-root-conflict',
    delivery_attempt_no: 2,
    outbox_lease_epoch: 2,
    target: { native_thread_root_message_id: 'message-other-root' },
  });
  const changedReplyTarget = mergePatch(update, {
    delivery_attempt_id: 'attempt-thread-update-reply-conflict',
    delivery_attempt_no: 3,
    outbox_lease_epoch: 3,
    target: { native_thread_reply_target_message_id: 'message-other-reply-target' },
  });
  const rootConflict = await renderer.deliver(changedRoot);
  const replyConflict = await renderer.deliver(changedReplyTarget);

  assert.deepEqual(validateDeliveryResult(delivered, { command: update }).forwarded, delivered);
  assert.deepEqual(validateDeliveryResult(rootConflict, { command: changedRoot }).forwarded, rootConflict);
  assert.deepEqual(
    validateDeliveryResult(replyConflict, { command: changedReplyTarget }).forwarded,
    replyConflict,
  );
  assert.deepEqual({
    statuses: [delivered.status, rootConflict.status, replyConflict.status],
    errorCodes: [rootConflict.error.code, replyConflict.error.code],
    updateCalls,
  }, {
    statuses: ['delivered', 'permanent_failure', 'permanent_failure'],
    errorCodes: ['version_conflict', 'version_conflict'],
    updateCalls: 1,
  });
});

test('native-thread retry and renderer restart keep the authoritative reply target', async () => {
  const retryTargets = [];
  let attempt = 0;
  const transport = {
    async replyCard(request) {
      retryTargets.push(request.messageId);
      attempt += 1;
      if (attempt === 1) {
        return { success: false, retryable: true, sideEffectStatus: 'unknown' };
      }
      return { success: true, messageId: 'platform-main-thread' };
    },
  };
  const firstRenderer = createLarkDeliveryRenderer({
    transport,
    now: () => '2026-07-19T04:00:03Z',
  });
  const initial = nativeThreadCommand('v1_1_thread_create_main');
  const failed = await firstRenderer.deliver(initial);
  const retry = mergePatch(initial, {
    delivery_attempt_id: 'attempt-thread-create-retry',
    delivery_attempt_no: 2,
    outbox_lease_epoch: 2,
  });
  const delivered = await firstRenderer.deliver(retry);
  const duplicate = await firstRenderer.deliver(structuredClone(retry));
  const stale = await firstRenderer.deliver(mergePatch(initial, {
    delivery_attempt_id: 'attempt-thread-create-stale',
  }));
  const restartedRenderer = createLarkDeliveryRenderer({
    transport,
    now: () => '2026-07-19T04:00:04Z',
  });
  const replayAfterRestart = await restartedRenderer.deliver(retry);

  assert.deepEqual(validateDeliveryResult(failed, { command: initial }).forwarded, failed);
  assert.deepEqual(validateDeliveryResult(delivered, { command: retry }).forwarded, delivered);
  assert.deepEqual(validateDeliveryResult(duplicate, { command: retry }).forwarded, duplicate);
  assert.deepEqual(
    validateDeliveryResult(stale, {
      command: mergePatch(initial, { delivery_attempt_id: 'attempt-thread-create-stale' }),
    }).forwarded,
    stale,
  );
  assert.deepEqual(
    validateDeliveryResult(replayAfterRestart, { command: retry }).forwarded,
    replayAfterRestart,
  );
  assert.deepEqual({
    statuses: [
      failed.status,
      delivered.status,
      duplicate.status,
      stale.status,
      replayAfterRestart.status,
    ],
    staleErrorCode: stale.error.code,
    retryTargets,
  }, {
    statuses: [
      'retryable_failure',
      'delivered',
      'delivered',
      'permanent_failure',
      'delivered',
    ],
    staleErrorCode: 'stale_attempt',
    retryTargets: ['message-thread-001', 'message-thread-001', 'message-thread-001'],
  });
});

test('concurrent exact duplicates share one in-flight platform side effect', async () => {
  let releaseUpdate;
  let markStarted;
  const updateGate = new Promise((resolve) => { releaseUpdate = resolve; });
  const updateStarted = new Promise((resolve) => { markStarted = resolve; });
  let updateCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard() {
        updateCalls += 1;
        markStarted();
        await updateGate;
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));
  const command = larkCommand('update_main_bound');
  const first = renderer.deliver(command);
  await updateStarted;
  const duplicate = renderer.deliver(structuredClone(command));
  assert.equal(updateCalls, 1);
  releaseUpdate();

  const results = await Promise.all([first, duplicate]);
  assert.equal(updateCalls, 1);
  assert.deepEqual(results[0], results[1]);
  assert.deepEqual(validateDeliveryResult(results[0], { command }).forwarded, results[0]);
});

test('concurrent mapping deliveries remain monotonic so a terminal update cannot be overwritten', async () => {
  let releaseOrdinary;
  let markOrdinaryStarted;
  const ordinaryGate = new Promise((resolve) => { releaseOrdinary = resolve; });
  const ordinaryStarted = new Promise((resolve) => { markOrdinaryStarted = resolve; });
  const updateVersions = [];
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard(request) {
        updateVersions.push(request.aggregateVersion);
        if (request.aggregateVersion === 2) {
          markOrdinaryStarted();
          await ordinaryGate;
        }
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));
  const ordinary = larkCommand('update_main_bound');
  const terminal = mergePatch(larkCommand('update_main_bound'), {
    delivery_attempt_id: 'delivery-attempt-terminal-3',
    delivery_attempt_no: 3,
    outbox_lease_epoch: 10,
    aggregate_version: 3,
    predecessor_delivery_id: 'delivery-update-A',
    render_model: {
      phase: 'completed',
      text: 'The durable final result.',
      terminal: true,
    },
  });
  Object.assign(terminal, withDeliveryId(terminal, 'delivery-update-terminal-A'));
  const ordinaryResult = renderer.deliver(ordinary);
  await ordinaryStarted;
  const terminalResult = renderer.deliver(terminal);
  assert.deepEqual(updateVersions, [2]);
  releaseOrdinary();
  await Promise.all([ordinaryResult, terminalResult]);
  assert.deepEqual(updateVersions, [2, 3]);
});

test('a platform version precondition is rejected before Lark patching', async () => {
  let updateCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard() {
        updateCalls += 1;
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));
  const command = mergePatch(larkCommand('update_main_bound'), {
    expected_platform_version: 1,
  });
  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({
    status: result.status,
    errorCode: result.error.code,
    updateCalls,
  }, {
    status: 'permanent_failure',
    errorCode: 'unsupported_capability',
    updateCalls: 0,
  });
});

test('a failed initial create is followed by the Core-issued text acknowledgement', async () => {
  const platformCalls = [];
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        platformCalls.push('create_card');
        return { success: false, message: 'connection closed' };
      },
      async sendText() {
        platformCalls.push('send_text');
        return { success: true, messageId: 'platform-receipt-A' };
      },
    },
    now: () => '2026-07-19T04:00:01Z',
  });

  const create = larkCommand('create_main_bound');
  const failedCreate = await renderer.deliver(create);
  assert.deepEqual(validateDeliveryResult(failedCreate, { command: create }).forwarded, failedCreate);

  const acknowledgement = larkCommand('send_text_bound');
  const deliveredAcknowledgement = await renderer.deliver(acknowledgement);
  assert.deepEqual(
    validateDeliveryResult(deliveredAcknowledgement, { command: acknowledgement }).forwarded,
    deliveredAcknowledgement,
  );
  assert.deepEqual({
    platformCalls,
    statuses: [failedCreate.status, deliveredAcknowledgement.status],
    receiptPlatformMessageId: deliveredAcknowledgement.platform_message_id,
  }, {
    platformCalls: ['create_card', 'send_text'],
    statuses: ['retryable_failure', 'delivered'],
    receiptPlatformMessageId: 'platform-receipt-A',
  });
});

test('terminal updates consume the Core 2/4/8 command sequence before a new fallback mapping', async () => {
  const calls = [];
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        calls.push({ operation: 'create_card' });
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard(request) {
        calls.push({ operation: 'update_card', aggregateVersion: request.aggregateVersion });
        return { success: false, message: 'connection closed' };
      },
      async sendText(request) {
        calls.push({
          operation: 'send_text',
          mappingId: request.mappingId,
          predecessorDeliveryId: request.predecessorDeliveryId,
        });
        return { success: true, messageId: 'platform-fallback-A' };
      },
    },
    now: () => '2026-07-19T04:00:14Z',
  });

  await renderer.deliver(larkCommand('create_main_bound'));
  const sequence = rendererFixture.core_sequences;
  const attemptResults = [];
  for (let index = 0; index < sequence.terminal_retry_attempts.length; index += 1) {
    const command = mergePatch(larkCommand('update_main_bound'), {
      delivery_attempt_id: `delivery-attempt-terminal-${index + 1}`,
      delivery_attempt_no: sequence.terminal_retry_attempts[index],
      outbox_lease_epoch: sequence.terminal_retry_lease_epochs[index],
      not_before: sequence.terminal_retry_not_before[index],
      aggregate_version: 3,
      render_model: {
        phase: 'completed',
        text: 'The durable final result.',
        terminal: true,
      },
    });
    const result = await renderer.deliver(command);
    assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
    attemptResults.push(result);
  }

  const fallback = larkCommand('send_fallback_bound');
  const fallbackResult = await renderer.deliver(fallback);
  assert.deepEqual(validateDeliveryResult(fallbackResult, { command: fallback }).forwarded, fallbackResult);
  assert.deepEqual({
    attemptStatuses: attemptResults.map(({ status }) => status),
    updateCalls: calls.filter(({ operation }) => operation === 'update_card').length,
    fallbackCall: calls.at(-1),
    fallbackResult: {
      status: fallbackResult.status,
      mappingId: fallbackResult.mapping_id,
      platformMessageId: fallbackResult.platform_message_id,
    },
  }, {
    attemptStatuses: [
      'retryable_failure',
      'retryable_failure',
      'retryable_failure',
      'retryable_failure',
    ],
    updateCalls: 4,
    fallbackCall: {
      operation: 'send_text',
      mappingId: 'mapping-fallback-A',
      predecessorDeliveryId: 'delivery-update-A',
    },
    fallbackResult: {
      status: 'delivered',
      mappingId: 'mapping-fallback-A',
      platformMessageId: 'platform-fallback-A',
    },
  });
});

test('Core command timing owns ordinary throttling and critical bypass', async () => {
  const updateVersions = [];
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard(request) {
        updateVersions.push(request.aggregateVersion);
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:30Z',
  });

  await renderer.deliver(larkCommand('create_main_bound'));
  const ordinary = mergePatch(larkCommand('update_main_bound'), {
    not_before: rendererFixture.core_sequences.ordinary_update_not_before,
  });
  await renderer.deliver(ordinary);
  const critical = mergePatch(larkCommand('update_main_bound'), {
    delivery_attempt_id: 'delivery-attempt-critical-3',
    delivery_attempt_no: 3,
    outbox_lease_epoch: 10,
    aggregate_version: 3,
    predecessor_delivery_id: 'delivery-update-A',
    not_before: rendererFixture.core_sequences.critical_update_not_before,
    render_model: {
      phase: 'completed',
      text: 'The durable final result.',
      terminal: true,
    },
  });
  Object.assign(critical, withDeliveryId(critical, 'delivery-update-critical-A'));
  await renderer.deliver(critical);

  assert.deepEqual({
    ordinaryNotBefore: ordinary.not_before,
    criticalNotBefore: critical.not_before,
    updateVersions,
  }, {
    ordinaryNotBefore: '2026-07-19T04:00:01.500Z',
    criticalNotBefore: '2026-07-19T04:00:00Z',
    updateVersions: [2, 3],
  });
});

test('an older non-update command returns a Core-valid permanent result instead of obsolete', async () => {
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard() {
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));
  await renderer.deliver(larkCommand('update_main_bound'));
  const olderCreate = withDeliveryId(mergePatch(larkCommand('create_main_bound'), {
    delivery_attempt_id: 'delivery-attempt-create-late',
    delivery_attempt_no: 3,
    outbox_lease_epoch: 10,
  }), 'delivery-create-late-A');

  const result = await renderer.deliver(olderCreate);
  assert.deepEqual(validateDeliveryResult(result, { command: olderCreate }).forwarded, result);
  assert.deepEqual({
    status: result.status,
    platformMessageId: result.platform_message_id,
    errorCode: result.error.code,
  }, {
    status: 'permanent_failure',
    platformMessageId: null,
    errorCode: 'version_conflict',
  });
});

test('create, text, and fallback commands cannot reuse an observed mapping', async () => {
  let createCalls = 0;
  let textCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        createCalls += 1;
        return { success: true, messageId: 'platform-message-A' };
      },
      async sendText() {
        textCalls += 1;
        return { success: true, messageId: 'platform-text-A' };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));

  const reusedCreate = withDeliveryId(mergePatch(larkCommand('create_main_bound'), {
    delivery_attempt_id: 'delivery-attempt-create-reuse',
    aggregate_version: 2,
    render_model: { text: 'A second card must not replace this mapping.' },
  }), 'delivery-create-reuse-A');
  const reusedText = mergePatch(larkCommand('send_text_bound'), {
    mapping: larkCommand('create_main_bound').mapping,
  });
  const reusedFallback = mergePatch(larkCommand('send_fallback_bound'), {
    mapping: larkCommand('create_main_bound').mapping,
  });

  const results = await Promise.all([
    renderer.deliver(reusedCreate),
    renderer.deliver(reusedText),
    renderer.deliver(reusedFallback),
  ]);
  for (const [result, command] of [
    [results[0], reusedCreate],
    [results[1], reusedText],
    [results[2], reusedFallback],
  ]) {
    assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  }
  assert.deepEqual({
    statuses: results.map(({ status }) => status),
    errorCodes: results.map(({ error }) => error?.code),
    createCalls,
    textCalls,
  }, {
    statuses: ['permanent_failure', 'permanent_failure', 'permanent_failure'],
    errorCodes: ['version_conflict', 'version_conflict', 'version_conflict'],
    createCalls: 1,
    textCalls: 0,
  });
});

test('an observed mapping cannot change conversation, turn, lineage, or binding identity', async () => {
  let updateCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard() {
        updateCalls += 1;
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));
  const command = mergePatch(larkCommand('update_main_bound'), {
    mapping: { lineage_id: 'lineage-other' },
  });
  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({
    status: result.status,
    errorCode: result.error.code,
    updateCalls,
  }, {
    status: 'permanent_failure',
    errorCode: 'version_conflict',
    updateCalls: 0,
  });
});

test('the same provisional mapping accepts only the Core-issued one-way lineage binding', async () => {
  let updateCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-pending-card-A' };
      },
      async updateCard() {
        updateCalls += 1;
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  const pending = larkCommand('create_main_pending');
  const createResult = await renderer.deliver(pending);
  const bound = withDeliveryId(mergePatch(larkCommand('update_main_bound'), {
    aggregate_id: pending.aggregate_id,
    aggregate_version: 2,
    mapping: {
      mapping_id: pending.mapping.mapping_id,
      conversation_id: pending.mapping.conversation_id,
      turn_id: pending.mapping.turn_id,
      lineage_id: 'lineage-core-selected-A',
      binding_state: 'bound',
      mapping_version: 2,
      reason: pending.mapping.reason,
    },
    target_platform_message_id: createResult.platform_message_id,
    predecessor_delivery_id: pending.delivery_id,
  }), 'delivery-bind-pending-A');

  const boundResult = await renderer.deliver(bound);
  assert.deepEqual(validateDeliveryResult(boundResult, { command: bound }).forwarded, boundResult);
  assert.deepEqual({ status: boundResult.status, updateCalls }, {
    status: 'delivered', updateCalls: 1,
  });

  const replacement = withDeliveryId(mergePatch(bound, {
    delivery_attempt_id: 'delivery-attempt-replace-lineage',
    aggregate_version: 3,
    predecessor_delivery_id: bound.delivery_id,
    mapping: {
      lineage_id: 'lineage-channel-replacement',
      mapping_version: 3,
    },
  }), 'delivery-replace-lineage-A');
  const replacementResult = await renderer.deliver(replacement);
  assert.deepEqual(
    validateDeliveryResult(replacementResult, { command: replacement }).forwarded,
    replacementResult,
  );
  assert.deepEqual({
    status: replacementResult.status,
    code: replacementResult.error.code,
    updateCalls,
  }, {
    status: 'permanent_failure',
    code: 'version_conflict',
    updateCalls: 1,
  });
});

test('an exact delivered replay wins over obsolete handling after a newer update', async () => {
  let updateCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard() {
        updateCalls += 1;
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));
  const first = larkCommand('update_main_bound');
  await renderer.deliver(first);
  const newer = withDeliveryId(mergePatch(first, {
    delivery_attempt_id: 'delivery-attempt-update-newer',
    delivery_attempt_no: 1,
    outbox_lease_epoch: 10,
    aggregate_version: 3,
    predecessor_delivery_id: first.delivery_id,
    render_model: { text: 'A newer projection.' },
  }), 'delivery-update-newer-A');
  await renderer.deliver(newer);
  const replay = mergePatch(first, {
    delivery_attempt_id: 'delivery-attempt-update-replay',
    delivery_attempt_no: 3,
    outbox_lease_epoch: 11,
  });
  const result = await renderer.deliver(replay);

  assert.deepEqual(validateDeliveryResult(result, { command: replay }).forwarded, result);
  assert.deepEqual({ status: result.status, updateCalls }, {
    status: 'delivered',
    updateCalls: 2,
  });
});

test('unknown optional extensions do not split an exact delivery replay', async () => {
  let updateCalls = 0;
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard() {
        updateCalls += 1;
        return { success: true };
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));
  const first = larkCommand('update_main_bound');
  await renderer.deliver(first);
  const replay = mergePatch(first, {
    delivery_attempt_id: 'delivery-attempt-update-extension',
    delivery_attempt_no: 3,
    outbox_lease_epoch: 10,
    future_optional: { ignored: true },
    target: { future_target_optional: true },
    mapping: { future_mapping_optional: true },
    render_model: { future_render_optional: true },
  });
  const result = await renderer.deliver(replay);

  assert.deepEqual(validateDeliveryResult(result, { command: replay }).forwarded, result);
  assert.deepEqual({ status: result.status, updateCalls }, {
    status: 'delivered',
    updateCalls: 1,
  });
});

test('a thrown platform outcome becomes an explicit unknown retryable result', async () => {
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard() {
        throw new Error('connection reset after request');
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));
  const command = larkCommand('update_main_bound');
  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({
    status: result.status,
    sideEffectStatus: result.error.side_effect_status,
  }, {
    status: 'retryable_failure',
    sideEffectStatus: 'unknown',
  });
});

test('a missing transport outcome becomes an explicit unknown retryable result', async () => {
  const renderer = createLarkDeliveryRenderer({
    transport: {
      async createCard() {
        return { success: true, messageId: 'platform-message-A' };
      },
      async updateCard() {
        return undefined;
      },
    },
    now: () => '2026-07-19T04:00:03Z',
  });
  await renderer.deliver(larkCommand('create_main_bound'));
  const command = larkCommand('update_main_bound');
  const result = await renderer.deliver(command);

  assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
  assert.deepEqual({
    status: result.status,
    sideEffectStatus: result.error.side_effect_status,
  }, {
    status: 'retryable_failure',
    sideEffectStatus: 'unknown',
  });
});

for (const vector of rendererFixture.admission_vectors) {
  test(`delivery admission fixture: ${vector.name}`, async () => {
    let updateCalls = 0;
    const renderer = createLarkDeliveryRenderer({
      transport: {
        async createCard() {
          return { success: true, messageId: 'platform-message-A' };
        },
        async updateCard() {
          updateCalls += 1;
          return vector.update_outcome ?? { success: true };
        },
      },
      now: () => '2026-07-19T04:00:03Z',
    });

    await renderer.deliver(larkCommand(vector.seed_command));
    const results = [];
    for (const replay of vector.replays) {
      const command = mergePatch(larkCommand(vector.command), replay);
      if (Object.hasOwn(replay, 'delivery_id')) {
        command.idempotency_key = deliveryIdempotencyKey(command);
      }
      const result = await renderer.deliver(command);
      assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
      results.push(result);
    }

    assert.deepEqual(results.map(({ status }) => status), vector.expected_statuses);
    if (vector.expected_error_codes) {
      assert.deepEqual(
        results.map(({ error }) => error?.code ?? null),
        vector.expected_error_codes,
      );
    }
    assert.equal(updateCalls, vector.expected_update_calls);
  });
}

for (const vector of rendererFixture.result_vectors) {
  test(`delivery result fixture: ${vector.name}`, async () => {
    const renderer = createLarkDeliveryRenderer({
      transport: {
        async createCard() {
          if (vector.command === 'create_main_bound') return vector.platform_outcome;
          return { success: true, messageId: 'platform-message-A' };
        },
        async updateCard() {
          return vector.platform_outcome;
        },
        async sendText() {
          return vector.platform_outcome;
        },
      },
      now: () => '2026-07-19T04:00:03Z',
    });

    if (vector.command === 'update_main_bound') {
      await renderer.deliver(larkCommand('create_main_bound'));
    }
    const command = larkCommand(vector.command);
    const result = await renderer.deliver(command);
    assert.deepEqual(validateDeliveryResult(result, { command }).forwarded, result);
    assert.deepEqual({
      status: result.status,
      platform_message_id: result.platform_message_id,
      delivered_at: result.delivered_at,
      error_code: result.error?.code ?? null,
      side_effect_status: result.error?.side_effect_status ?? null,
    }, vector.expected);
  });
}
