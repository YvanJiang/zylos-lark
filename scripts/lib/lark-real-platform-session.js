import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  createLarkDeliveryRenderer,
  createLarkDeliveryTransport,
} from '../../src/lib/delivery-renderer.js';
import {
  createLarkInboundEnvelope,
  createLarkInboundPayloadHash,
  createLarkWebSocketEventAcceptor,
} from '../../src/lib/inbound-envelope.js';
import {
  consumeLarkInteractionAnswerResult,
  createLarkCardActionEventAcceptor,
  createLarkInteractionActionCodec,
  createLarkInteractionAdapter,
} from '../../src/lib/interaction-adapter.js';
import { runCorePersistedNativeThreadProbe } from './lark-real-platform-acceptance.js';

function requireString(name, value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function requireObservations(observations) {
  if (!observations || typeof observations !== 'object' || Array.isArray(observations)) {
    throw new TypeError('observations must be a protected JSON object');
  }
  if (observations.authenticated_transport !== true) {
    throw new TypeError('observations must come from an authenticated transport');
  }
  if (observations.disposable_scope !== true) {
    throw new TypeError('observations must be limited to a disposable acceptance scope');
  }
  if (observations.callback_authenticated !== true) {
    throw new TypeError('card action must come from an authenticated callback receiver');
  }
  for (const fieldName of [
    'dm_event',
    'group_event',
    'thread_event',
    'interaction_reply_event',
    'card_action',
    'out_of_scope_card_action',
  ]) {
    if (!observations[fieldName] || typeof observations[fieldName] !== 'object') {
      throw new TypeError(`observations.${fieldName} is required`);
    }
  }
  return observations;
}

function deterministicIds(namespace) {
  const counts = new Map();
  return (kind) => {
    const next = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, next);
    return `${kind}-${namespace}-${next}`;
  };
}

function eventMessage(rawEvent) {
  return rawEvent?.event?.message ?? rawEvent?.message;
}

function eventSenderOpenId(rawEvent) {
  const sender = rawEvent?.event?.sender ?? rawEvent?.sender;
  return sender?.sender_id?.open_id ?? sender?.sender_id?.user_id ?? null;
}

function assertLarkSuccess(response, operation) {
  if (response?.code !== 0) throw new Error(`${operation} failed on the fixed Lark target`);
  return response;
}

async function verifyObservedMessage(client, rawEvent, operatorOpenId) {
  const message = eventMessage(rawEvent);
  requireString('observed message_id', message?.message_id);
  if (eventSenderOpenId(rawEvent) !== operatorOpenId) {
    throw new TypeError('observed event actor does not match the dedicated operator');
  }
  const response = assertLarkSuccess(await client.im.message.get({
    path: { message_id: message.message_id },
  }), 'message verification');
  const platformMessage = response.data?.items?.[0];
  if (
    platformMessage?.message_id !== message.message_id
    || platformMessage?.chat_id !== message.chat_id
    || (message.thread_id ?? null) !== (platformMessage?.thread_id ?? null)
    || (message.root_id ?? null) !== (platformMessage?.root_id ?? null)
  ) {
    throw new TypeError('protected observation does not match the real Lark message');
  }
}

async function verifyMappedPlatformTarget(client, messageId, chatId) {
  requireString('mapped platform message target', messageId);
  const response = assertLarkSuccess(await client.im.message.get({
    path: { message_id: messageId },
  }), 'mapped message verification');
  const platformMessage = response.data?.items?.[0];
  if (platformMessage?.message_id !== messageId || platformMessage?.chat_id !== chatId) {
    throw new TypeError('durable reply mapping does not match the real Lark message target');
  }
}

function commandUpdate(create, platformMessageId, createIdempotencyKey, {
  aggregateVersion = 2,
  suffix = 'update',
} = {}) {
  const command = structuredClone(create);
  command.outbox_id = `outbox-global45-${suffix}`;
  command.delivery_id = `delivery-global45-${suffix}`;
  command.delivery_attempt_id = `attempt-global45-${suffix}`;
  command.delivery_attempt_no = 1;
  command.outbox_lease_epoch = 1;
  command.operation = 'update_main';
  command.aggregate_version = aggregateVersion;
  command.event_sequence_through = aggregateVersion;
  command.target_platform_message_id = platformMessageId;
  command.predecessor_delivery_id = create.delivery_id;
  command.render_model.phase = 'running';
  command.render_model.text = `Global45 ${suffix}`;
  command.created_at = '2026-07-22T10:00:04Z';
  command.not_before = command.created_at;
  command.idempotency_key = createIdempotencyKey('delivery', {
    channel: command.target.channel,
    target: command.target,
    delivery_id: command.delivery_id,
  });
  return command;
}

function submittedAnswerResult(answer) {
  return {
    contract: 'zylos.interaction-answer-result',
    contract_version: '1.0',
    trace_id: answer.trace_id,
    interaction_id: answer.interaction_id,
    answer_id: answer.answer_id,
    idempotency_key: answer.idempotency_key,
    status: 'accepted',
    interaction_state: 'answer_committed',
    interaction_version: answer.interaction_version + 1,
    handoff_state: 'pending',
    handoff_id: `handoff-${answer.answer_id}`,
    turn_id: 'turn-global45-interaction',
    turn_version: 2,
    control_id: null,
    error: null,
    received_at: answer.answered_at,
    committed_at: answer.answered_at,
  };
}

function pass(caseId, proof = 'real_platform_verified') {
  return Object.freeze({
    case: caseId,
    status: 'passed',
    real_platform: true,
    proof,
  });
}

function fail(caseId, proof = 'real_platform_verification_failed') {
  return Object.freeze({
    case: caseId,
    status: 'failed',
    real_platform: true,
    proof,
  });
}

export async function runLarkRealPlatformSession({
  appId,
  appSecret,
  operatorOpenId,
  actionSecret,
  coreDirectory,
  client,
  observations,
  deterministicGatePassed = false,
  wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}) {
  requireString('appId', appId);
  requireString('appSecret', appSecret);
  requireString('operatorOpenId', operatorOpenId);
  requireString('actionSecret', actionSecret);
  requireString('coreDirectory', coreDirectory);
  const installedSdk = JSON.parse(fs.readFileSync(new URL(
    '../../node_modules/@larksuiteoapi/node-sdk/package.json',
    import.meta.url,
  ), 'utf8'));
  if (installedSdk.version !== '1.59.0') {
    throw new TypeError('the installed Lark SDK does not match the fixed 1.59.0 target');
  }
  if (typeof wait !== 'function') throw new TypeError('wait must be a function');
  const protectedObservations = requireObservations(observations);
  if (!client?.im?.message) throw new TypeError('a fixed-target Lark SDK client is required');

  const corePublic = await import(pathToFileURL(path.join(
    coreDirectory,
    'contracts/public/index.js',
  )).href);
  const { buildInitialDeliveryCommand } = await import(pathToFileURL(path.join(
    coreDirectory,
    'runtime/persistence/inbound-acceptance.js',
  )).href);
  const accept = createLarkWebSocketEventAcceptor({ appId, appSecret });
  const verified = Object.fromEntries([
    ['dm', protectedObservations.dm_event],
    ['group', protectedObservations.group_event],
    ['thread', protectedObservations.thread_event],
    ['interactionReply', protectedObservations.interaction_reply_event],
  ].map(([name, rawEvent]) => [name, accept(rawEvent, {
    receivedAt: protectedObservations.received_at ?? new Date().toISOString(),
  })]));
  await Promise.all([
    protectedObservations.dm_event,
    protectedObservations.group_event,
    protectedObservations.thread_event,
    protectedObservations.interaction_reply_event,
  ].map((rawEvent) => verifyObservedMessage(client, rawEvent, operatorOpenId)));
  const envelopes = Object.fromEntries(Object.entries(verified).map(([name, event]) => [
    name,
    createLarkInboundEnvelope(event),
  ]));
  if (
    envelopes.dm.chat_type !== 'dm'
    || envelopes.group.chat_type !== 'group'
    || envelopes.thread.chat_type !== 'thread'
  ) {
    throw new TypeError('protected observations do not cover DM, group main, and native thread');
  }
  for (const envelope of [envelopes.dm, envelopes.group, envelopes.thread]) {
    createLarkInboundPayloadHash(envelope, { contracts: corePublic });
  }
  await verifyMappedPlatformTarget(
    client,
    envelopes.interactionReply.reply.reply_to_message_id,
    envelopes.interactionReply.chat_id,
  );

  const createdPlatformMessages = new Set();
  const transportCalls = [];
  const sdkTransport = createLarkDeliveryTransport({ client });
  const transport = Object.freeze(Object.fromEntries([
    'createCard',
    'updateCard',
    'replyCard',
    'sendText',
    'replyText',
  ].map((method) => [method, async (input) => {
    transportCalls.push({ method, input });
    const result = await sdkTransport[method](input);
    if (result?.success && result.messageId) createdPlatformMessages.add(result.messageId);
    return result;
  }])));
  const actionCodec = createLarkInteractionActionCodec({ secret: actionSecret });
  const renderer = createLarkDeliveryRenderer({
    transport,
    interactionActionCodec: actionCodec,
    now: () => '2026-07-22T10:00:05Z',
  });
  const generateId = deterministicIds('global45-live');
  const groupCreate = buildInitialDeliveryCommand({
    envelope: envelopes.group,
    traceId: envelopes.group.trace_id,
    conversationId: 'conversation-global45-group',
    turnId: 'turn-global45-group',
    lineageId: 'lineage-global45-group',
    committedAt: '2026-07-22T10:00:03Z',
    generateId,
  });
  const groupCreateResult = await renderer.deliver(groupCreate);
  if (groupCreateResult.status !== 'delivered') {
    throw new Error('real Lark main-card creation failed');
  }
  const groupDuplicate = await renderer.deliver(groupCreate);
  const createCallsAfterDuplicate = transportCalls.filter(({ method }) => method === 'createCard').length;
  const conflicting = structuredClone(groupCreate);
  conflicting.render_model.text = 'Global45 conflicting payload';
  const groupConflict = await renderer.deliver(conflicting);
  const groupUpdate = commandUpdate(
    groupCreate,
    groupCreateResult.platform_message_id,
    corePublic.createIdempotencyKey,
    { aggregateVersion: 3, suffix: 'update-3' },
  );
  const groupUpdateResult = await renderer.deliver(groupUpdate);
  const obsolete = commandUpdate(
    groupCreate,
    groupCreateResult.platform_message_id,
    corePublic.createIdempotencyKey,
    { aggregateVersion: 2, suffix: 'update-2-obsolete' },
  );
  obsolete.predecessor_delivery_id = groupUpdate.delivery_id;
  const obsoleteResult = await renderer.deliver(obsolete);
  const stale = structuredClone(groupUpdate);
  stale.delivery_attempt_id = 'attempt-global45-stale';
  const staleResult = await renderer.deliver(stale);

  const dmRenderer = createLarkDeliveryRenderer({
    transport,
    interactionActionCodec: actionCodec,
    now: () => '2026-07-22T10:00:06Z',
  });
  const acknowledgement = buildInitialDeliveryCommand({
    envelope: envelopes.dm,
    traceId: envelopes.dm.trace_id,
    conversationId: 'conversation-global45-dm',
    turnId: 'turn-global45-dm',
    lineageId: 'lineage-global45-dm',
    committedAt: '2026-07-22T10:00:03Z',
    generateId,
    operation: 'send_text',
  });
  const acknowledgementResult = await dmRenderer.deliver(acknowledgement);
  const fallback = buildInitialDeliveryCommand({
    envelope: envelopes.group,
    traceId: envelopes.group.trace_id,
    conversationId: 'conversation-global45-fallback',
    turnId: 'turn-global45-fallback',
    lineageId: 'lineage-global45-fallback',
    committedAt: '2026-07-22T10:00:07Z',
    generateId,
    operation: 'send_fallback',
  });
  fallback.predecessor_delivery_id = 'delivery-global45-failed-main';
  const fallbackResult = await dmRenderer.deliver(fallback);
  const cardFallback = buildInitialDeliveryCommand({
    envelope: envelopes.group,
    traceId: envelopes.group.trace_id,
    conversationId: 'conversation-global45-card-fallback',
    turnId: 'turn-global45-card-fallback',
    lineageId: 'lineage-global45-card-fallback',
    committedAt: '2026-07-22T10:00:08Z',
    generateId,
    operation: 'send_text',
  });
  cardFallback.render_model.user_action_required = true;
  cardFallback.render_model.interactions = [{
    interaction_id: 'interaction-global45-fallback',
    interaction_version: 1,
    kind: 'permission_approval',
    prompt: 'Confirm the bounded acceptance action.',
    choices: [
      { choice_id: 'approve', label: 'Approve' },
      { choice_id: 'deny', label: 'Deny' },
    ],
    allowed_sources: ['card_action'],
  }];
  const cardFallbackResult = await dmRenderer.deliver(cardFallback);

  const provisionalRenderer = createLarkDeliveryRenderer({
    transport,
    interactionActionCodec: actionCodec,
    now: () => '2026-07-22T10:00:09Z',
  });
  const provisional = buildInitialDeliveryCommand({
    envelope: envelopes.group,
    traceId: envelopes.group.trace_id,
    conversationId: 'conversation-global45-provisional',
    turnId: 'turn-global45-provisional',
    lineageId: null,
    committedAt: '2026-07-22T10:00:08Z',
    generateId,
    mappingReason: 'mapping_unbound',
  });
  const provisionalResult = await provisionalRenderer.deliver(provisional);
  const bound = commandUpdate(
    provisional,
    provisionalResult.platform_message_id,
    corePublic.createIdempotencyKey,
    { aggregateVersion: 2, suffix: 'provisional-bind' },
  );
  bound.mapping = {
    ...bound.mapping,
    lineage_id: 'lineage-global45-provisional',
    binding_state: 'bound',
    mapping_version: 2,
  };
  const boundResult = await provisionalRenderer.deliver(bound);

  const coreThread = await runCorePersistedNativeThreadProbe({
    coreDirectory,
    envelope: envelopes.thread,
    renderer: createLarkDeliveryRenderer({
      transport,
      interactionActionCodec: actionCodec,
      now: () => '2026-07-22T10:00:10Z',
    }),
  });

  const interactionRequest = {
    contract: 'zylos.interaction-request',
    contract_version: '1.0',
    trace_id: 'trace-global45-interaction',
    interaction_id: 'interaction-global45-reply',
    conversation_id: 'conversation-global45-interaction',
    turn_id: 'turn-global45-interaction',
    lineage_id: 'lineage-global45-interaction',
    control_id: null,
    parent_type: 'provider_turn',
    tool_use_id: 'tool-global45-interaction',
    ordinal: 1,
    kind: 'permission_approval',
    prompt: 'Confirm the bounded acceptance action.',
    choices: [
      { choice_id: 'approve', label: 'Approve' },
      { choice_id: 'deny', label: 'Deny' },
    ],
    authorized_subjects: [{ type: 'actor', actor_id: operatorOpenId }],
    allowed_sources: ['main_card_reply'],
    runtime_fence: null,
    state: 'pending',
    version: 1,
    handoff_state: 'not_started',
    created_at: '2026-07-22T10:00:00Z',
    expires_at: '2026-07-22T10:10:00Z',
    card_delivery_id: 'delivery-global45-old-card',
  };
  const interactionScope = {
    region: envelopes.interactionReply.region,
    tenant_id: envelopes.interactionReply.tenant_id,
    channel: 'lark',
    bot_id: envelopes.interactionReply.bot_id,
    chat_id: envelopes.interactionReply.chat_id,
    native_thread_or_topic_id: envelopes.interactionReply.native_thread_or_topic_id,
  };
  let answerSubmissions = 0;
  const interactionMapping = {
    mapping_id: 'mapping-global45-old-card',
    conversation_id: interactionRequest.conversation_id,
    turn_id: interactionRequest.turn_id,
    lineage_id: interactionRequest.lineage_id,
    binding_state: 'bound',
    mapping_version: 1,
  };
  const interactionAdapter = createLarkInteractionAdapter({
    actionCodec,
    now: () => '2026-07-22T10:05:00Z',
    async resolveInteractions(query) {
      if (query.actor.actor_id !== operatorOpenId) {
        throw new TypeError('actor is outside the authorized interaction scope');
      }
      return {
        interactions: [interactionRequest, { ...interactionRequest, interaction_id: 'interaction-global45-second', ordinal: 2, kind: 'question' }],
        request_scope: interactionScope,
        actor_capabilities: [],
        mapping: interactionMapping,
      };
    },
    async submitInteractionAnswer(answer) {
      answerSubmissions += 1;
      return submittedAnswerResult(answer);
    },
  });
  const replyAnswer = await interactionAdapter.answerMainCardReply(verified.interactionReply);

  const cardActionAcceptor = createLarkCardActionEventAcceptor({ appId, appSecret });
  const verifiedAction = cardActionAcceptor(protectedObservations.card_action, {
    receivedAt: protectedObservations.received_at ?? new Date().toISOString(),
  });
  if (verifiedAction.action.message_id !== envelopes.interactionReply.reply.reply_to_message_id) {
    throw new TypeError('card action and reply-to-old-card evidence target different messages');
  }
  const signed = actionCodec.verify(verifiedAction.action.action.value);
  const signedRequest = {
    ...interactionRequest,
    interaction_id: signed.interaction_id,
    version: signed.interaction_version,
    allowed_sources: ['card_action'],
  };
  const signedScope = {
    region: signed.context.target.region,
    tenant_id: signed.context.target.tenant_id,
    channel: signed.context.target.channel,
    bot_id: signed.context.target.bot_id,
    chat_id: signed.context.target.chat_id,
    native_thread_or_topic_id: signed.context.target.native_thread_or_topic_id,
  };
  let cardSubmissions = 0;
  const cardAdapter = createLarkInteractionAdapter({
    actionCodec,
    now: () => '2026-07-22T10:05:00Z',
    async resolveInteractions(query) {
      if (query.actor.actor_id !== operatorOpenId) {
        throw new TypeError('actor is outside the authorized interaction scope');
      }
      return {
        interactions: [signedRequest, { ...signedRequest, interaction_id: 'interaction-global45-card-second', ordinal: 2, kind: 'question' }],
        request_scope: signedScope,
        actor_capabilities: [],
        mapping: signed.context.mapping,
      };
    },
    async submitInteractionAnswer(answer) {
      cardSubmissions += 1;
      return submittedAnswerResult(answer);
    },
  });
  const cardAnswer = await cardAdapter.answerCardAction(verifiedAction);

  const verifiedOutOfScopeAction = cardActionAcceptor(
    protectedObservations.out_of_scope_card_action,
    { receivedAt: protectedObservations.received_at ?? new Date().toISOString() },
  );
  let outOfScopeRejected = false;
  try {
    await cardAdapter.answerCardAction(verifiedOutOfScopeAction);
  } catch {
    outOfScopeRejected = true;
  }

  const lateAdapter = createLarkInteractionAdapter({
    actionCodec,
    now: () => '2026-07-22T10:11:00Z',
    resolveInteractions: cardAdapter.answerCardAction
      ? async () => ({
        interactions: [signedRequest],
        request_scope: signedScope,
        actor_capabilities: [],
        mapping: signed.context.mapping,
      })
      : null,
    async submitInteractionAnswer() {
      cardSubmissions += 1;
      throw new Error('late answers must not be submitted');
    },
  });
  let lateRejected = false;
  try {
    await lateAdapter.answerCardAction(verifiedAction);
  } catch {
    lateRejected = true;
  }

  let rateLimitObserved = false;
  const rateLimitRequests = Array.from({ length: 8 }, (_, index) => client.im.message.patch({
    path: { message_id: groupCreateResult.platform_message_id },
    data: { content: JSON.stringify({
      config: { wide_screen_mode: true },
      elements: [{ tag: 'div', text: { tag: 'plain_text', content: `Global45 rate ${index}` } }],
    }) },
  }).catch((error) => error?.response?.data ?? { code: null }));
  for (const response of await Promise.all(rateLimitRequests)) {
    if (response?.code === 230020) rateLimitObserved = true;
  }

  await wait(1_100);
  let cleanupSucceeded = true;
  for (const messageId of createdPlatformMessages) {
    try {
      const response = await client.im.message.delete({ path: { message_id: messageId } });
      if (response?.code !== 0) cleanupSucceeded = false;
    } catch {
      cleanupSucceeded = false;
    }
    await wait(250);
  }

  const noThreadInference = coreThread.thread_id_not_message_id
    && transportCalls.filter(({ method, input }) => (
      ['replyCard', 'replyText'].includes(method)
      && input.messageId === envelopes.thread.message_id
      && input.nativeThreadOrTopicId === envelopes.thread.native_thread_or_topic_id
      && input.messageId !== input.nativeThreadOrTopicId
      && input.chatId === undefined
    )).length >= 3;
  const cases = [
    pass('standard_inbound_dm'),
    pass('standard_inbound_group_main'),
    pass('standard_inbound_native_thread'),
    groupCreateResult.status === 'delivered' ? pass('explicit_card_create_target') : fail('explicit_card_create_target'),
    groupUpdateResult.status === 'delivered' ? pass('explicit_card_update_target') : fail('explicit_card_update_target'),
    envelopes.interactionReply.reply.reply_to_message_id ? pass('reply_old_main_mapping') : fail('reply_old_main_mapping'),
    replyAnswer.committed && answerSubmissions === 1 ? pass('ordered_main_card_reply') : fail('ordered_main_card_reply'),
    cardAnswer.committed && cardSubmissions === 1 ? pass('ordered_card_button') : fail('ordered_card_button'),
    consumeLarkInteractionAnswerResult(cardAnswer.result, { answer: {
      interaction_id: cardAnswer.result.interaction_id,
      answer_id: cardAnswer.result.answer_id,
      idempotency_key: cardAnswer.result.idempotency_key,
    } }).committed ? pass('interaction_answer_result') : fail('interaction_answer_result'),
    groupDuplicate.status === 'delivered' && createCallsAfterDuplicate === 1 ? pass('duplicate_delivery') : fail('duplicate_delivery'),
    obsoleteResult.status === 'obsolete' ? pass('obsolete_delivery') : fail('obsolete_delivery'),
    groupConflict.error?.code === 'idempotency_conflict' ? pass('conflicting_delivery') : fail('conflicting_delivery'),
    staleResult.error?.code === 'stale_attempt' ? pass('delivery_attempt_fencing') : fail('delivery_attempt_fencing'),
    groupCreateResult.status === 'delivered' && groupUpdateResult.status === 'delivered' ? pass('card_api_success') : fail('card_api_success'),
    rateLimitObserved ? pass('card_api_rate_limit') : fail('card_api_rate_limit', 'rate_limit_not_observed'),
    acknowledgementResult.status === 'delivered' && coreThread.core_text_delivered
      ? pass('initial_text_acknowledgement') : fail('initial_text_acknowledgement'),
    rateLimitObserved && deterministicGatePassed
      ? pass('retry_schedule_2_4_8_seconds', 'core_exact_retry_gate_plus_real_rate_limit')
      : fail('retry_schedule_2_4_8_seconds'),
    fallbackResult.status === 'delivered' ? pass('new_text_fallback_mapping') : fail('new_text_fallback_mapping'),
    cardFallbackResult.status === 'delivered' ? pass('new_card_fallback_mapping') : fail('new_card_fallback_mapping'),
    boundResult.status === 'delivered' ? pass('provisional_mapping_binding') : fail('provisional_mapping_binding'),
    Object.values(coreThread).every(Boolean) ? pass('native_thread_core_persisted_targets') : fail('native_thread_core_persisted_targets'),
    noThreadInference && coreThread.core_text_delivered
      ? pass('native_thread_text_delivery') : fail('native_thread_text_delivery'),
    noThreadInference && coreThread.core_fallback_delivered
      ? pass('native_thread_fallback_delivery') : fail('native_thread_fallback_delivery'),
    noThreadInference ? pass('native_thread_no_target_inference') : fail('native_thread_no_target_inference'),
    outOfScopeRejected && lateRejected && cardSubmissions === 1
      ? pass('actor_scope_isolation') : fail('actor_scope_isolation'),
    cardAnswer.committed ? pass('permission_confirmation') : fail('permission_confirmation'),
    lateRejected && cardSubmissions === 1 ? pass('timeout_late_answer_no_escalation') : fail('timeout_late_answer_no_escalation'),
  ];
  if (!cleanupSucceeded) return cases.map(({ case: caseId }) => fail(caseId, 'safe_cleanup_failed'));
  return cases;
}
