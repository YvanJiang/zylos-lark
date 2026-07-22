import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

import {
  GLOBAL45_REAL_CASES,
  assertSafeLarkAcceptanceEvidence,
  buildLarkRealPlatformEvidence,
  runCorePersistedNativeThreadProbe,
  runLarkAcceptanceHarness,
} from '../scripts/lib/lark-real-platform-acceptance.js';
import {
  createLarkInboundEnvelope,
  createLarkWebSocketEventAcceptor,
} from '../src/lib/inbound-envelope.js';
import { createLarkDeliveryRenderer } from '../src/lib/delivery-renderer.js';
import { createLarkInteractionActionCodec } from '../src/lib/interaction-adapter.js';
import { runLarkRealPlatformSession } from '../scripts/lib/lark-real-platform-session.js';

const REQUIRED_CASES = [
  'standard_inbound_dm',
  'standard_inbound_group_main',
  'standard_inbound_native_thread',
  'explicit_card_create_target',
  'explicit_card_update_target',
  'reply_old_main_mapping',
  'ordered_main_card_reply',
  'ordered_card_button',
  'interaction_answer_result',
  'duplicate_delivery',
  'obsolete_delivery',
  'conflicting_delivery',
  'delivery_attempt_fencing',
  'card_api_success',
  'card_api_rate_limit',
  'initial_text_acknowledgement',
  'retry_schedule_2_4_8_seconds',
  'new_text_fallback_mapping',
  'new_card_fallback_mapping',
  'provisional_mapping_binding',
  'native_thread_core_persisted_targets',
  'native_thread_text_delivery',
  'native_thread_fallback_delivery',
  'native_thread_no_target_inference',
  'actor_scope_isolation',
  'permission_confirmation',
  'timeout_late_answer_no_escalation',
];
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
const supportsNodeSqlite = nodeMajor > 22 || (nodeMajor === 22 && nodeMinor >= 5);

function prerequisites(overrides = {}) {
  return {
    app_credentials: true,
    dedicated_operator: true,
    websocket_events: true,
    card_callback: true,
    disposable_chat_cleanup: true,
    core_integration: true,
    node_sqlite: true,
    ...overrides,
  };
}

test('Global45 matrix enumerates every required real-platform case without mock substitution', () => {
  assert.deepEqual(GLOBAL45_REAL_CASES.map(({ id }) => id), REQUIRED_CASES);
  for (const acceptanceCase of GLOBAL45_REAL_CASES) {
    assert.equal(acceptanceCase.real_platform_required, true);
    assert.ok(acceptanceCase.requirement.length > 0);
  }
});

test('missing protected prerequisites produces partial non-release evidence with every case unrun', () => {
  const evidence = buildLarkRealPlatformEvidence({
    prerequisites: prerequisites({ app_credentials: false, card_callback: false }),
    caseResults: [],
  });

  assert.equal(evidence.status, 'partial');
  assert.equal(evidence.release_ready, false);
  assert.deepEqual(evidence.missing_prerequisites, ['app_credentials', 'card_callback']);
  assert.deepEqual(evidence.unrun_cases.map(({ case: caseId }) => caseId), REQUIRED_CASES);
  assert.equal(evidence.real_platform.passed_count, 0);
  assert.equal(evidence.deterministic_substitution, false);
  assertSafeLarkAcceptanceEvidence(evidence);
});

test('release readiness requires a live proof for every matrix row and fixed target identities', () => {
  const caseResults = GLOBAL45_REAL_CASES.map(({ id }) => ({
    case: id,
    status: 'passed',
    real_platform: true,
    proof: 'verified',
  }));
  const evidence = buildLarkRealPlatformEvidence({
    prerequisites: prerequisites(),
    caseResults,
  });

  assert.deepEqual(evidence.target, {
    channel: 'lark',
    sdk_version: '1.59.0',
    delivery_contract: 'zylos.delivery-command@1.1',
    core_integration_sha: 'b19b7e9cbb30ca9da25bcb049c8b7f0b6fa5a907',
    acceptance_node: '>=22.5.0',
    lark_base_sha: 'c507a3e1c8a435325e056b20d5966eb69d3bdac9',
    consensus_sha256: '57a67b0a359172924bb923aa5422398efb28e473988546e859b5e08521eac800',
  });
  assert.equal(evidence.status, 'passed');
  assert.equal(evidence.release_ready, true);
  assert.deepEqual(evidence.unrun_cases, []);
  assert.equal(evidence.real_platform.passed_count, REQUIRED_CASES.length);
  assertSafeLarkAcceptanceEvidence(evidence);
});

test('deterministic execution cannot satisfy a real-platform row', async () => {
  const evidence = await runLarkAcceptanceHarness({
    prerequisites: prerequisites(),
    executeCase: async ({ id }) => ({
      case: id,
      status: 'passed',
      real_platform: false,
      proof: 'deterministic_only',
    }),
  });

  assert.equal(evidence.status, 'failed');
  assert.equal(evidence.release_ready, false);
  assert.equal(evidence.real_platform.passed_count, 0);
  assert.equal(evidence.failed_cases.length, REQUIRED_CASES.length);
});

test('evidence rejects secrets, real identifiers and chat content recursively', () => {
  for (const unsafe of [
    { app_secret: 'secret-value' },
    { tenant_access_token: 'token-value' },
    { nested: { chat_id: 'oc_real' } },
    { nested: { message_id: 'om_real' } },
    { nested: { actor_id: 'ou_real' } },
    { nested: { raw_content: 'private chat text' } },
  ]) {
    assert.throws(
      () => assertSafeLarkAcceptanceEvidence(unsafe),
      /must not contain/i,
    );
  }
  assert.throws(() => buildLarkRealPlatformEvidence({
    prerequisites: prerequisites(),
    caseResults: [{
      case: REQUIRED_CASES[0],
      status: 'failed',
      real_platform: true,
      proof: 'om_real_message_identifier',
    }],
  }), /safe evidence enum/i);
});

test('packaged runner reports partial without credentials and --require-live fails closed', () => {
  const runner = new URL('../scripts/e2e/lark-real-platform-acceptance.js', import.meta.url);
  const env = {
    PATH: process.env.PATH,
    ZYLOS_CORE_INTEGRATION_DIR: process.env.ZYLOS_CORE_INTEGRATION_DIR,
  };
  const partial = spawnSync(process.execPath, [runner.pathname], {
    cwd: new URL('..', import.meta.url).pathname,
    env,
    encoding: 'utf8',
  });
  assert.equal(partial.status, 0, partial.stderr);
  assert.match(partial.stdout, /^ZYLOS_LARK_REAL_PLATFORM_EVIDENCE=/m);
  assert.match(partial.stdout, /"status":"partial"/);
  assert.match(partial.stdout, /"release_ready":false/);

  const required = spawnSync(process.execPath, [runner.pathname, '--require-live'], {
    cwd: new URL('..', import.meta.url).pathname,
    env,
    encoding: 'utf8',
  });
  assert.equal(required.status, 1);
  assert.match(required.stdout, /"release_ready":false/);
  assert.doesNotMatch(`${partial.stdout}${partial.stderr}${required.stdout}${required.stderr}`, /app_secret|tenant_access_token|oc_|om_|ou_/i);
});

test('package scripts and operator guide expose the fail-closed real acceptance gate', () => {
  const packageJson = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
  assert.equal(
    packageJson.scripts['test:acceptance:lark:deterministic'],
    'node scripts/verify-lark-platform-deterministic-acceptance.js',
  );
  assert.equal(
    packageJson.scripts['test:integration:lark:real'],
    'node scripts/e2e/lark-real-platform-acceptance.js --require-live',
  );
  assert.match(packageJson.scripts.check, /lark-real-platform-acceptance\.js/);

  const guide = fs.readFileSync(
    new URL('../docs/lark-real-platform-acceptance.md', import.meta.url),
    'utf8',
  );
  assert.match(guide, /disposable/i);
  assert.match(guide, /Keychain|protected credential/i);
  assert.match(guide, /card\.action\.trigger/);
  assert.match(guide, /2.*4.*8/s);
  assert.match(guide, /native_thread_reply_target_message_id/);
  assert.match(guide, /must not.*latest message/i);
  assert.match(guide, /release_ready=false/);
});

test('deterministic harness runs the owning contract suites but never emits real proof', () => {
  const runner = new URL('../scripts/verify-lark-platform-deterministic-acceptance.js', import.meta.url);
  const result = spawnSync(process.execPath, [runner.pathname], {
    cwd: new URL('..', import.meta.url).pathname,
    env: {
      ...process.env,
      ZYLOS_CORE_PUBLIC_CONTRACTS_DIR: process.env.ZYLOS_CORE_PUBLIC_CONTRACTS_DIR,
    },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const line = result.stdout.split('\n').find((candidate) => (
    candidate.startsWith('ZYLOS_LARK_DETERMINISTIC_ACCEPTANCE=')
  ));
  assert.ok(line);
  const evidence = JSON.parse(line.split('=', 2)[1]);
  assert.deepEqual(evidence.suites, [
    'contract-security',
    'inbound-envelope',
    'delivery-renderer',
    'interaction-adapter',
  ]);
  assert.equal(evidence.status, 'passed');
  assert.equal(evidence.real_platform, false);
  assert.equal(evidence.release_ready, false);
});

test('cross-repo probe reopens Core persistence and delivers only its v1.1 native-thread anchors', {
  skip: !supportsNodeSqlite,
}, async () => {
  const accept = createLarkWebSocketEventAcceptor({
    appId: 'test-app-id',
    appSecret: 'test-app-secret',
  });
  const verified = accept({
    schema: '2.0',
    header: {
      event_id: 'test-event-native-thread',
      event_type: 'im.message.receive_v1',
      create_time: '2026-07-22T10:00:00Z',
      tenant_key: 'test-tenant',
      app_id: 'test-app-id',
    },
    event: {
      message: {
        message_id: 'test-reply-message',
        root_id: 'test-root-message',
        parent_id: 'test-root-message',
        thread_id: 'test-native-thread',
        chat_id: 'test-parent-chat',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: 'test acceptance input' }),
      },
      sender: {
        sender_id: { open_id: 'test-actor' },
        sender_type: 'user',
      },
    },
  }, { receivedAt: '2026-07-22T10:00:01Z' });
  const envelope = createLarkInboundEnvelope(verified);
  const calls = [];
  const renderer = createLarkDeliveryRenderer({
    now: () => '2026-07-22T10:00:03Z',
    transport: {
      async replyCard(input) {
        calls.push(input);
        return { success: true, messageId: 'test-created-card-message' };
      },
      async replyText(input) {
        calls.push(input);
        return { success: true, messageId: `test-created-text-message-${calls.length}` };
      },
    },
  });

  const proof = await runCorePersistedNativeThreadProbe({
    coreDirectory: '/Volumes/data/AIWorkspace/beemax/zylos-runtime-migration-workspace/.codex-worktrees/zylos-core-integration',
    envelope,
    renderer,
  });

  assert.deepEqual(proof, {
    core_commit_matched: true,
    database_reopened: true,
    delivery_contract_v1_1: true,
    root_preserved: true,
    reply_target_preserved: true,
    thread_id_not_message_id: true,
    renderer_delivered: true,
    core_text_delivered: true,
    core_fallback_delivered: true,
    core_result_recorded: true,
  });
  assert.equal(calls.length, 4);
  assert.equal(calls[0].messageId, 'test-reply-message');
  assert.equal(calls[0].nativeThreadOrTopicId, 'test-native-thread');
  assert.equal(calls[0].nativeThreadRootMessageId, 'test-root-message');
  assert.notEqual(calls[0].messageId, calls[0].nativeThreadOrTopicId);
  assert.equal(calls[0].chatId, undefined);
  const textCalls = calls.filter(({ text }) => text).map(({ text }) => text);
  assert.equal(textCalls.length, 2);
  assert.ok(textCalls.every((text) => text.includes('Message received.')));
});

test('live session refuses unauthenticated or non-disposable observation input before API use', async () => {
  let apiCalls = 0;
  const client = {
    im: {
      message: new Proxy({}, { get: () => async () => { apiCalls += 1; } }),
    },
  };
  await assert.rejects(
    runLarkRealPlatformSession({
      appId: 'test-app',
      appSecret: 'test-secret',
      operatorOpenId: 'test-operator',
      actionSecret: 'test-only-action-correlation-secret-with-32-bytes',
      coreDirectory: '/Volumes/data/AIWorkspace/beemax/zylos-runtime-migration-workspace/.codex-worktrees/zylos-core-integration',
      client,
      observations: { authenticated_transport: false, disposable_scope: true },
    }),
    /authenticated transport/i,
  );
  await assert.rejects(
    runLarkRealPlatformSession({
      appId: 'test-app',
      appSecret: 'test-secret',
      operatorOpenId: 'test-operator',
      actionSecret: 'test-only-action-correlation-secret-with-32-bytes',
      coreDirectory: '/Volumes/data/AIWorkspace/beemax/zylos-runtime-migration-workspace/.codex-worktrees/zylos-core-integration',
      client,
      observations: { authenticated_transport: true, disposable_scope: false },
    }),
    /disposable acceptance scope/i,
  );
  assert.equal(apiCalls, 0);
});

test('live session derives every case from verified platform observations, SDK calls, and Core gates', {
  skip: !supportsNodeSqlite,
}, async () => {
  const appId = 'test-app';
  const tenantKey = 'test-tenant';
  const operatorOpenId = 'test-operator';
  const actionSecret = 'test-only-action-correlation-secret-with-32-bytes';
  const makeEvent = ({ eventId, messageId, chatId, chatType = 'group', rootId = null, parentId = null, threadId = null }) => ({
    schema: '2.0',
    header: {
      event_id: eventId,
      event_type: 'im.message.receive_v1',
      create_time: '2026-07-22T10:00:00Z',
      tenant_key: tenantKey,
      app_id: appId,
    },
    event: {
      message: {
        message_id: messageId,
        root_id: rootId,
        parent_id: parentId,
        thread_id: threadId,
        chat_id: chatId,
        chat_type: chatType,
        message_type: 'text',
        content: JSON.stringify({ text: 'approve' }),
      },
      sender: {
        sender_id: { open_id: operatorOpenId },
        sender_type: 'user',
      },
    },
  });
  const dmEvent = makeEvent({
    eventId: 'test-live-dm-event',
    messageId: 'test-live-dm-message',
    chatId: 'test-live-dm-chat',
    chatType: 'p2p',
  });
  const groupEvent = makeEvent({
    eventId: 'test-live-group-event',
    messageId: 'test-live-group-message',
    chatId: 'test-live-group-chat',
  });
  const threadEvent = makeEvent({
    eventId: 'test-live-thread-event',
    messageId: 'test-live-thread-message',
    chatId: 'test-live-thread-chat',
    rootId: 'test-live-thread-root',
    parentId: 'test-live-thread-root',
    threadId: 'test-live-thread-id',
  });
  const interactionReplyEvent = makeEvent({
    eventId: 'test-live-interaction-reply-event',
    messageId: 'test-live-interaction-reply-message',
    chatId: 'test-live-group-chat',
    parentId: 'test-live-old-card-message',
  });
  const actionCodec = createLarkInteractionActionCodec({ secret: actionSecret });
  const actionContext = {
    target: {
      region: 'global',
      tenant_id: tenantKey,
      channel: 'lark',
      bot_id: appId,
      chat_type: 'group',
      chat_id: 'test-live-group-chat',
      native_thread_or_topic_id: null,
      native_thread_root_message_id: null,
      native_thread_reply_target_message_id: null,
    },
    mapping: {
      mapping_id: 'mapping-global45-card',
      conversation_id: 'conversation-global45-interaction',
      turn_id: 'turn-global45-interaction',
      lineage_id: 'lineage-global45-interaction',
      binding_state: 'bound',
      mapping_version: 1,
    },
    aggregate_type: 'interaction',
    aggregate_id: 'interaction-global45-card',
  };
  const signedAction = actionCodec.create({
    interaction: {
      interaction_id: 'interaction-global45-card',
      version: 1,
      kind: 'permission_approval',
      prompt: 'Confirm.',
      choices: [
        { choice_id: 'approve', label: 'Approve' },
        { choice_id: 'deny', label: 'Deny' },
      ],
      allowed_sources: ['card_action'],
    },
    value: { kind: 'decision', decision: 'approve' },
    context: actionContext,
  });
  const cardAction = {
    schema: '2.0',
    header: {
      event_id: 'test-live-card-action',
      event_type: 'card.action.trigger',
      create_time: '2026-07-22T10:00:00Z',
      tenant_key: tenantKey,
      app_id: appId,
    },
    event: {
      operator: { operator_id: { open_id: operatorOpenId } },
      context: {
        open_chat_id: 'test-live-group-chat',
        open_message_id: 'test-live-old-card-message',
      },
      action: { value: signedAction },
    },
  };
  const outOfScopeCardAction = structuredClone(cardAction);
  outOfScopeCardAction.header.event_id = 'test-live-out-of-scope-card-action';
  outOfScopeCardAction.event.operator.operator_id.open_id = 'test-other-operator';

  const platformMessages = new Map([
    [dmEvent.event.message.message_id, dmEvent.event.message],
    [groupEvent.event.message.message_id, groupEvent.event.message],
    [threadEvent.event.message.message_id, threadEvent.event.message],
    [interactionReplyEvent.event.message.message_id, interactionReplyEvent.event.message],
    ['test-live-old-card-message', {
      message_id: 'test-live-old-card-message',
      chat_id: 'test-live-group-chat',
      root_id: null,
      thread_id: null,
    }],
  ]);
  let createCount = 0;
  let patchCount = 0;
  const client = {
    im: {
      message: {
        async get({ path: requestPath }) {
          const message = platformMessages.get(requestPath.message_id);
          return { code: message ? 0 : 1, data: { items: message ? [message] : [] } };
        },
        async create() {
          createCount += 1;
          return { code: 0, data: { message_id: `test-created-${createCount}` } };
        },
        async reply() {
          createCount += 1;
          return { code: 0, data: { message_id: `test-replied-${createCount}` } };
        },
        async patch() {
          patchCount += 1;
          return patchCount === 4 ? { code: 230020, msg: 'rate limited' } : { code: 0 };
        },
        async delete() {
          return { code: 0 };
        },
      },
    },
  };

  const results = await runLarkRealPlatformSession({
    appId,
    appSecret: 'test-secret',
    operatorOpenId,
    actionSecret,
    coreDirectory: '/Volumes/data/AIWorkspace/beemax/zylos-runtime-migration-workspace/.codex-worktrees/zylos-core-integration',
    client,
    deterministicGatePassed: true,
    wait: async () => {},
    observations: {
      authenticated_transport: true,
      callback_authenticated: true,
      disposable_scope: true,
      received_at: '2026-07-22T10:00:01Z',
      dm_event: dmEvent,
      group_event: groupEvent,
      thread_event: threadEvent,
      interaction_reply_event: interactionReplyEvent,
      card_action: cardAction,
      out_of_scope_card_action: outOfScopeCardAction,
    },
  });

  assert.equal(results.length, REQUIRED_CASES.length);
  assert.deepEqual(results.map(({ case: caseId }) => caseId), REQUIRED_CASES);
  assert.ok(results.every(({ status, real_platform: realPlatform }) => (
    status === 'passed' && realPlatform === true
  )), JSON.stringify(results));
});
