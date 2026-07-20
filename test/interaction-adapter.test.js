import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  consumeLarkInteractionAnswerResult,
  createLarkCardActionEventAcceptor,
  createLarkInteractionActionCodec,
  createLarkInteractionAdapter,
} from '../src/lib/interaction-adapter.js';
import {
  createLarkWebSocketEventAcceptor,
} from '../src/lib/inbound-envelope.js';
import {
  CORE_PUBLIC_CONTRACTS_DIR,
  importCorePublicContracts,
} from './core-contracts.js';

const core = await importCorePublicContracts();
const fixture = JSON.parse(fs.readFileSync(
  path.join(CORE_PUBLIC_CONTRACTS_DIR, 'fixtures/interaction-handoff-v1.json'),
  'utf8',
));
const acceptMessage = createLarkWebSocketEventAcceptor({
  appId: 'cli_lark_bot_A',
  appSecret: 'test-only-app-secret',
});
const actionCodec = createLarkInteractionActionCodec({
  secret: 'test-only-action-correlation-secret-with-32-bytes',
});

function request(name, overrides = {}) {
  const value = structuredClone(
    fixture.requests.find((candidate) => candidate.name === name).document,
  );
  return Object.assign(value, overrides);
}

function requestScope(overrides = {}) {
  return {
    region: 'global',
    tenant_id: 'tenant-global-A',
    channel: 'lark',
    bot_id: 'cli_lark_bot_A',
    chat_id: 'oc_lark_group_A',
    native_thread_or_topic_id: null,
    ...overrides,
  };
}

function boundMapping(overrides = {}) {
  return {
    mapping_id: 'mapping-A',
    conversation_id: 'conversation-A',
    turn_id: 'turn-A',
    lineage_id: 'lineage-A',
    binding_state: 'bound',
    mapping_version: 2,
    reason: 'mapping_missing',
    ...overrides,
  };
}

function messageEvent({
  eventId = 'evt-lark-reply-001',
  actorId = 'ou_actor_A',
  text = 'approve',
  messageId = 'om_lark_reply_001',
  parentId = 'om_lark_main_card_001',
} = {}) {
  return {
    schema: '2.0',
    header: {
      event_id: eventId,
      event_type: 'im.message.receive_v1',
      create_time: '1784437440000',
      tenant_key: 'tenant-global-A',
      app_id: 'cli_lark_bot_A',
    },
    event: {
      sender: {
        sender_type: 'user',
        sender_id: { open_id: actorId },
      },
      message: {
        message_id: messageId,
        chat_id: 'oc_lark_group_A',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text }),
        parent_id: parentId,
      },
    },
  };
}

function actionEvent(value, {
  eventId = 'evt-lark-action-001',
  actorId = 'ou_actor_A',
  messageId = 'om_lark_main_card_001',
} = {}) {
  return {
    schema: '2.0',
    header: {
      event_id: eventId,
      event_type: 'card.action.trigger',
      create_time: '1784437440000',
      tenant_key: 'tenant-global-A',
      app_id: 'cli_lark_bot_A',
    },
    event: {
      operator: { operator_id: { open_id: actorId } },
      context: {
        open_chat_id: 'oc_lark_group_A',
        open_message_id: messageId,
      },
      action: { tag: 'button', value },
    },
  };
}

function interactionResult(answer, requestValue, status = 'accepted') {
  const committed = status === 'accepted' || status === 'duplicate';
  return {
    contract: 'zylos.interaction-answer-result',
    contract_version: '1.0',
    trace_id: `result-${answer.trace_id}`,
    interaction_id: answer.interaction_id,
    answer_id: answer.answer_id,
    idempotency_key: answer.idempotency_key,
    status,
    interaction_state: committed ? 'answer_committed' : requestValue.state,
    interaction_version: committed ? requestValue.version + 1 : requestValue.version,
    handoff_state: committed ? 'pending' : 'not_applicable',
    handoff_id: committed ? `handoff-${answer.answer_id}` : null,
    turn_id: requestValue.turn_id,
    turn_version: requestValue.turn_id === null ? null : 6,
    control_id: requestValue.control_id,
    error: committed ? null : {
      code: status === 'conflict' ? 'idempotency_conflict' : 'interaction_actor_forbidden',
      category: status === 'conflict' ? 'conflict' : 'authorization',
      retryable: false,
      side_effect_status: 'none',
      user_message: status === 'conflict'
        ? 'The answer conflicts with the durable answer.'
        : 'This actor is not authorized to answer the interaction.',
      occurred_at: '2026-07-19T05:04:02Z',
    },
    received_at: committed ? '2026-07-19T05:04:01Z' : null,
    committed_at: committed ? '2026-07-19T05:04:01Z' : null,
  };
}

function resolution(interactions, overrides = {}) {
  return {
    interactions,
    request_scope: requestScope(),
    actor_capabilities: [],
    mapping: boundMapping(),
    ...overrides,
  };
}

function signedAction(interaction, value = { kind: 'decision', decision: 'approve' }) {
  return actionCodec.create({
    interaction,
    value,
    context: {
      target: {
        ...requestScope(),
        chat_type: 'group',
        native_thread_root_message_id: null,
        native_thread_reply_target_message_id: null,
      },
      mapping: boundMapping(),
      aggregate_type: 'turn_main',
      aggregate_id: 'turn-A',
    },
  });
}

test('signed card actions use a stable action id and reject any correlation tampering', () => {
  const interaction = request('provider_turn', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
  });
  const first = signedAction(interaction);
  const replay = signedAction(interaction);

  assert.deepEqual(replay, first);
  assert.match(first.action_id, /^lark-action:[0-9a-f]{64}$/u);
  assert.deepEqual(actionCodec.verify(first), first);

  for (const patch of [
    { interaction_version: 2 },
    { action_id: first.action_id.replace(/.$/u, '0') },
    { value: { kind: 'decision', decision: 'deny' } },
    { context: { ...first.context, aggregate_id: 'turn-other' } },
  ]) {
    assert.throws(
      () => actionCodec.verify({ ...first, ...patch }),
      /correlation|action id/iu,
    );
  }
});

test('an ordinary main-card reply answers only the smallest blocking interaction', async () => {
  const first = request('provider_turn', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
  });
  const second = request('provider_turn_ordinal_2', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
  });
  const submitted = [];
  const adapter = createLarkInteractionAdapter({
    actionCodec,
    resolveInteractions: async (query) => {
      assert.deepEqual(query, {
        source: 'main_card_reply',
        platform_target_message_id: 'om_lark_main_card_001',
        source_context: requestScope(),
        actor: {
          type: 'user', actor_id: 'ou_actor_A', authenticated: true, roles: ['member'],
        },
      });
      return resolution([second, first]);
    },
    submitInteractionAnswer: async (answer) => {
      submitted.push(answer);
      return interactionResult(answer, first);
    },
    now: () => '2026-07-19T05:04:00Z',
  });

  const outcome = await adapter.answerMainCardReply(
    acceptMessage(messageEvent(), { receivedAt: '2026-07-19T05:04:00Z' }),
  );

  assert.equal(outcome.status, 'accepted');
  assert.equal(outcome.committed, true);
  assert.equal(outcome.provider_acknowledged, false);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].value, { kind: 'decision', decision: 'approve' });
  assert.equal(submitted[0].interaction_id, first.interaction_id);
  assert.equal(submitted[0].source, 'main_card_reply');
  assert.deepEqual(
    core.validateInteractionAnswerAgainstRequest(submitted[0], first, {
      interactions: [first, second],
      requestScope: requestScope(),
      actorCapabilities: [],
    }),
    true,
  );
});

test('ordinary replies fail closed for ambiguous ordinals and provisional null lineage', async () => {
  const first = request('provider_turn', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
  });
  const duplicateOrdinal = { ...structuredClone(first), interaction_id: 'interaction-other' };
  let submitted = 0;
  const createAdapter = (resolved) => createLarkInteractionAdapter({
    actionCodec,
    resolveInteractions: async () => resolved,
    submitInteractionAnswer: async () => { submitted += 1; },
    now: () => '2026-07-19T05:04:00Z',
  });
  const verified = acceptMessage(messageEvent(), { receivedAt: '2026-07-19T05:04:00Z' });

  await assert.rejects(
    createAdapter(resolution([first, duplicateOrdinal])).answerMainCardReply(verified),
    /ambiguous/iu,
  );
  await assert.rejects(
    createAdapter(resolution([first], {
      mapping: boundMapping({
        lineage_id: null,
        binding_state: 'pending',
        mapping_version: 1,
      }),
    })).answerMainCardReply(verified),
    /provisional|lineage/iu,
  );
  await assert.rejects(
    createAdapter(resolution([first], {
      request_scope: requestScope({ chat_id: 'oc_lark_other_group' }),
    })).answerMainCardReply(verified),
    /scope/iu,
  );
  await assert.rejects(
    createAdapter(resolution([{ ...first, expires_at: '2026-07-19T05:03:59Z' }]))
      .answerMainCardReply(verified),
    /expired|deadline/iu,
  );
  assert.equal(submitted, 0);
});

test('a later source-compatible interaction cannot bypass the smallest blocking ordinal', async () => {
  const first = request('provider_turn', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
    allowed_sources: ['card_action'],
  });
  const second = request('provider_turn_ordinal_2', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
    allowed_sources: ['main_card_reply'],
  });
  const firstPermission = request('security_control', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
    allowed_sources: ['card_action'],
  });
  const secondPermission = {
    ...structuredClone(firstPermission),
    interaction_id: 'interaction-security-2',
    ordinal: 2,
    allowed_sources: ['magic_command_repeat'],
  };
  let submitted = 0;
  const adapterFor = (resolved) => createLarkInteractionAdapter({
    actionCodec,
    resolveInteractions: async () => resolved,
    submitInteractionAnswer: async () => { submitted += 1; },
    now: () => '2026-07-19T05:04:00Z',
  });

  await assert.rejects(
    adapterFor(resolution([first, second])).answerMainCardReply(
      acceptMessage(messageEvent(), { receivedAt: '2026-07-19T05:04:00Z' }),
    ),
    /smallest.*source|source.*smallest/iu,
  );
  await assert.rejects(
    adapterFor(resolution([firstPermission, secondPermission], {
      mapping: {
        mapping_id: 'mapping-permission-A',
        conversation_id: 'conversation-A',
        turn_id: null,
        lineage_id: null,
        binding_state: 'not_applicable',
        mapping_version: 1,
      },
      magic_command_repeat: {
        original_plain_text: '/trusted on --bot cli_lark_bot_A',
        actor_id: 'ou_actor_A',
        request_scope: requestScope(),
        deadline: '2026-07-19T05:10:00Z',
      },
    })).answerMagicCommandRepeat(acceptMessage(messageEvent({
      eventId: 'evt-mixed-source-magic',
      messageId: 'om-mixed-source-magic',
      text: '/trusted on --bot cli_lark_bot_A',
      parentId: null,
    }), { receivedAt: '2026-07-19T05:04:00Z' })),
    /smallest.*source|source.*smallest/iu,
  );
  assert.equal(submitted, 0);
});

test('a verified card callback submits only its signed current interaction and version', async () => {
  const interaction = request('provider_turn', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
  });
  const signed = signedAction(interaction);
  const acceptAction = createLarkCardActionEventAcceptor({
    appId: 'cli_lark_bot_A',
    appSecret: 'test-only-app-secret',
  });
  let submitted;
  const adapter = createLarkInteractionAdapter({
    actionCodec,
    resolveInteractions: async (query) => {
      assert.equal(query.source, 'card_action');
      assert.equal(query.action_id, signed.action_id);
      assert.equal(query.platform_target_message_id, 'om_lark_main_card_001');
      return resolution([interaction]);
    },
    submitInteractionAnswer: async (answer) => {
      submitted = answer;
      return interactionResult(answer, interaction, 'duplicate');
    },
    now: () => '2026-07-19T05:04:00Z',
  });

  const outcome = await adapter.answerCardAction(acceptAction(actionEvent(signed), {
    receivedAt: '2026-07-19T05:04:00Z',
  }));

  assert.equal(outcome.status, 'duplicate');
  assert.equal(outcome.committed, true);
  assert.equal(outcome.duplicate, true);
  assert.equal(submitted.source, 'card_action');
  assert.deepEqual(submitted.value, signed.value);
  assert.deepEqual(
    core.validateInteractionAnswerAgainstRequest(submitted, interaction, {
      interactions: [interaction],
      requestScope: requestScope(),
      actorCapabilities: [],
    }),
    true,
  );
});

test('card actions reject forged callbacks, stale versions, and ambiguous current requests', async () => {
  const interaction = request('provider_turn', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
  });
  const signed = signedAction(interaction);
  const acceptAction = createLarkCardActionEventAcceptor({
    appId: 'cli_lark_bot_A',
    appSecret: 'test-only-app-secret',
  });
  let submitted = 0;
  const adapterFor = (interactions) => createLarkInteractionAdapter({
    actionCodec,
    resolveInteractions: async () => resolution(interactions),
    submitInteractionAnswer: async () => { submitted += 1; },
  });

  await assert.rejects(
    adapterFor([interaction]).answerCardAction(
      acceptAction(actionEvent({ ...signed, correlation: 'forged' })),
    ),
    /correlation/iu,
  );
  await assert.rejects(
    adapterFor([{ ...interaction, version: 2 }]).answerCardAction(
      acceptAction(actionEvent(signed)),
    ),
    /stale|version/iu,
  );
  await assert.rejects(
    adapterFor([interaction, structuredClone(interaction)]).answerCardAction(
      acceptAction(actionEvent(signed, { eventId: 'evt-lark-action-002' })),
    ),
    /ambiguous/iu,
  );
  assert.equal(submitted, 0);
});

test('magic-command-repeat requires exact original text, actor, scope, and deadline', async () => {
  const permission = request('security_control', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
    expires_at: '2026-07-19T05:10:00Z',
  });
  const repeat = {
    original_plain_text: '/trusted on --bot cli_lark_bot_A',
    actor_id: 'ou_actor_A',
    request_scope: requestScope(),
    deadline: '2026-07-19T05:10:00Z',
  };
  let submitted = 0;
  const adapter = createLarkInteractionAdapter({
    actionCodec,
    resolveInteractions: async () => resolution([permission], {
      mapping: {
        mapping_id: 'mapping-permission-A',
        conversation_id: 'conversation-A',
        turn_id: null,
        lineage_id: null,
        binding_state: 'not_applicable',
        mapping_version: 1,
      },
      magic_command_repeat: repeat,
    }),
    submitInteractionAnswer: async (answer) => {
      submitted += 1;
      return interactionResult(answer, permission);
    },
    now: () => '2026-07-19T05:04:00Z',
  });
  const verify = (overrides) => acceptMessage(messageEvent({
    text: repeat.original_plain_text,
    parentId: null,
    ...overrides,
  }), { receivedAt: '2026-07-19T05:04:00Z' });

  const outcome = await adapter.answerMagicCommandRepeat(verify());
  assert.equal(outcome.status, 'accepted');
  assert.equal(submitted, 1);

  for (const candidate of [
    verify({ text: `${repeat.original_plain_text} `, eventId: 'evt-repeat-space' }),
    verify({ actorId: 'ou_actor_B', eventId: 'evt-repeat-actor' }),
  ]) {
    await assert.rejects(adapter.answerMagicCommandRepeat(candidate), /exact|actor|scope/iu);
  }
  assert.equal(submitted, 1);

  const expired = createLarkInteractionAdapter({
    actionCodec,
    resolveInteractions: async () => resolution([permission], {
      magic_command_repeat: repeat,
    }),
    submitInteractionAnswer: async () => { submitted += 1; },
    now: () => '2026-07-19T05:10:00Z',
  });
  await assert.rejects(
    expired.answerMagicCommandRepeat(verify({ eventId: 'evt-repeat-expired' })),
    /expired|deadline/iu,
  );
  assert.equal(submitted, 1);
});

test('all Core answer-result statuses are consumed without claiming provider acknowledgement', () => {
  const interaction = request('provider_turn');
  const answer = structuredClone(fixture.answers.find(({ name }) => name === 'card_action').document);
  answer.interaction_id = interaction.interaction_id;
  answer.source_event_or_action_id = 'evt-action-result-A';
  answer.source_context.platform_message_or_action_id = 'evt-action-result-A';
  answer.idempotency_key = core.createIdempotencyKey('interaction', {
    interaction_id: answer.interaction_id,
    source_event_or_action_id: answer.source_event_or_action_id,
  });

  for (const status of ['accepted', 'duplicate', 'rejected', 'conflict']) {
    const result = interactionResult(answer, interaction, status);
    assert.deepEqual(core.validateInteractionAnswerResult(result).forwarded, result);
    const consumed = consumeLarkInteractionAnswerResult(result, { answer });
    assert.equal(consumed.status, status);
    assert.equal(consumed.committed, status === 'accepted' || status === 'duplicate');
    assert.equal(consumed.provider_acknowledged, false);
    assert.equal(consumed.duplicate, status === 'duplicate');
    assert.equal(consumed.error, result.error);
  }

  const mismatched = interactionResult(answer, interaction);
  mismatched.answer_id = 'answer-other';
  assert.throws(
    () => consumeLarkInteractionAnswerResult(mismatched, { answer }),
    /correlation/iu,
  );
});

test('malformed answer results never project a durable commitment', () => {
  const interaction = request('provider_turn');
  const answer = structuredClone(fixture.answers.find(({ name }) => name === 'card_action').document);
  const accepted = interactionResult(answer, interaction);
  const rejected = interactionResult(answer, interaction, 'rejected');
  const without = (value, fieldName) => {
    const candidate = structuredClone(value);
    delete candidate[fieldName];
    return candidate;
  };
  const candidates = [
    ...['trace_id', 'interaction_version', 'turn_id', 'turn_version', 'control_id']
      .map((fieldName) => without(accepted, fieldName)),
    { ...structuredClone(accepted), received_at: 'not-a-time' },
    { ...structuredClone(accepted), interaction_version: 0 },
    { ...structuredClone(accepted), turn_id: null, turn_version: 6, control_id: null },
    { ...structuredClone(rejected), error: { code: 'broken' } },
    { ...structuredClone(rejected), interaction_state: null, interaction_version: 1 },
    { ...structuredClone(accepted), trace_id: 'trace-with-unpaired-surrogate-\ud800' },
  ];

  for (const candidate of candidates) {
    assert.throws(
      () => consumeLarkInteractionAnswerResult(candidate, { answer }),
      /result|field|timestamp|version|parent|error/iu,
    );
  }
});

test('answer-result string validation matches Core for Unicode and detail references', () => {
  const interaction = request('provider_turn');
  const answer = structuredClone(fixture.answers.find(({ name }) => name === 'card_action').document);
  const result = interactionResult(answer, interaction, 'rejected');
  result.error.detail_ref = 'provider diagnostics\nline 2';

  assert.deepEqual(core.validateInteractionAnswerResult(result).forwarded, result);
  assert.equal(consumeLarkInteractionAnswerResult(result, { answer }).status, 'rejected');

  const malformed = structuredClone(result);
  malformed.error.user_message = 'malformed surrogate \ud800';
  assert.throws(() => core.validateInteractionAnswerResult(malformed));
  assert.throws(
    () => consumeLarkInteractionAnswerResult(malformed, { answer }),
    /Unicode|string|error/iu,
  );
});

test('interaction answer identifiers and idempotency keys are stable on callback replay', async () => {
  const interaction = request('provider_turn', {
    authorized_subjects: [{ type: 'actor', actor_id: 'ou_actor_A' }],
  });
  const signed = signedAction(interaction);
  const acceptAction = createLarkCardActionEventAcceptor({
    appId: 'cli_lark_bot_A',
    appSecret: 'test-only-app-secret',
  });
  const answers = [];
  const adapter = createLarkInteractionAdapter({
    actionCodec,
    resolveInteractions: async () => resolution([interaction]),
    submitInteractionAnswer: async (answer) => {
      answers.push(answer);
      return interactionResult(answer, interaction, answers.length === 1 ? 'accepted' : 'duplicate');
    },
    now: () => '2026-07-19T05:04:00Z',
  });
  const callback = actionEvent(signed);
  await adapter.answerCardAction(acceptAction(callback));
  await adapter.answerCardAction(acceptAction(structuredClone(callback)));

  assert.equal(answers.length, 2);
  assert.equal(answers[0].answer_id, answers[1].answer_id);
  assert.equal(answers[0].source_event_or_action_id, answers[1].source_event_or_action_id);
  assert.equal(answers[0].idempotency_key, answers[1].idempotency_key);
  assert.equal(
    answers[0].idempotency_key,
    core.createIdempotencyKey('interaction', {
      interaction_id: interaction.interaction_id,
      source_event_or_action_id: answers[0].source_event_or_action_id,
    }),
  );
  assert.equal(
    answers[0].answer_id,
    `lark-answer:${crypto.createHash('sha256').update(
      `${interaction.interaction_id}\u0000${answers[0].source_event_or_action_id}`,
      'utf8',
    ).digest('hex')}`,
  );
});
