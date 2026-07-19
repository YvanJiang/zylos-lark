import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildTurnMainCard,
  buildTurnTextFallback,
  createLarkDeliveryRenderer,
  createLarkDeliveryTransport,
  validateLarkDeliveryCommand,
} from '../src/lib/delivery-renderer.js';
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
const rendererFixture = JSON.parse(fs.readFileSync(
  new URL('./fixtures/delivery-renderer-v1.json', import.meta.url),
  'utf8',
));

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

function larkCommand(name) {
  const command = structuredClone(
    coreFixture.command_vectors.find((vector) => vector.name === name).document,
  );
  command.target.region = 'global';
  command.target.channel = 'lark';
  command.idempotency_key = deliveryIdempotencyKey(command);
  if (command.operation === 'update_main') command.expected_platform_version = null;
  return command;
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

test('Lark renderer fixtures contain no channel-private payloads or secrets', () => {
  assert.equal(validatePublicFixtureSafety(rendererFixture), true);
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

  const additiveMinor = mergePatch(valid, { contract_version: '1.7' });
  assert.deepEqual(validateLarkDeliveryCommand(additiveMinor), additiveMinor);
});

test('card and text render provider-neutral progress without adding interaction actions', () => {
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

  const card = buildTurnMainCard(renderModel);
  const markdown = card.body.elements[0].content;
  const text = buildTurnTextFallback(renderModel);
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

test('the Lark SDK transport creates idempotently and patches only the explicit message', async () => {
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

  assert.deepEqual({ created, updated, calls }, {
    created: { success: true, messageId: 'platform-message-A' },
    updated: { success: true },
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
    ],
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
  const olderCreate = mergePatch(larkCommand('create_main_bound'), {
    delivery_attempt_id: 'delivery-attempt-create-late',
    delivery_attempt_no: 3,
    outbox_lease_epoch: 10,
  });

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
