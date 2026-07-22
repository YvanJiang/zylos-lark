import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TARGET = Object.freeze({
  channel: 'lark',
  sdk_version: '1.59.0',
  delivery_contract: 'zylos.delivery-command@1.1',
  core_integration_sha: 'b19b7e9cbb30ca9da25bcb049c8b7f0b6fa5a907',
  acceptance_node: '>=22.5.0',
  lark_base_sha: 'c507a3e1c8a435325e056b20d5966eb69d3bdac9',
  consensus_sha256: '57a67b0a359172924bb923aa5422398efb28e473988546e859b5e08521eac800',
});

const CASE_DEFINITIONS = [
  ['standard_inbound_dm', 'Authenticated Lark DM becomes the provider-neutral standard inbound envelope.'],
  ['standard_inbound_group_main', 'Authenticated Lark group-main input becomes the standard inbound envelope.'],
  ['standard_inbound_native_thread', 'Authenticated native-thread input preserves its durable conversation and message anchors.'],
  ['explicit_card_create_target', 'The authoritative main card is created only at the Core-command target.'],
  ['explicit_card_update_target', 'The authoritative main card is updated only at the Core-mapped message target.'],
  ['reply_old_main_mapping', 'A reply to an older main-card message resolves through its exact durable mapping.'],
  ['ordered_main_card_reply', 'An ordinary reply answers only the smallest current blocking interaction.'],
  ['ordered_card_button', 'A signed card button answers only the smallest current blocking interaction.'],
  ['interaction_answer_result', 'Lark consumes the correlated durable Core answer result.'],
  ['duplicate_delivery', 'A duplicate delivery is idempotent and does not create a second platform side effect.'],
  ['obsolete_delivery', 'An obsolete aggregate delivery is rejected before a platform side effect.'],
  ['conflicting_delivery', 'A conflicting delivery or mapping is rejected before a platform side effect.'],
  ['delivery_attempt_fencing', 'A stale attempt or lease epoch is rejected before a platform side effect.'],
  ['card_api_success', 'The fixed official Lark card API succeeds in the disposable acceptance chat.'],
  ['card_api_rate_limit', 'Official Lark rate limiting is classified as retryable with no assumed side effect.'],
  ['initial_text_acknowledgement', 'Core-issued initial text acknowledgement uses the same authoritative target.'],
  ['retry_schedule_2_4_8_seconds', 'Core issues the bounded retry schedule at exactly 2, 4, and 8 seconds.'],
  ['new_text_fallback_mapping', 'A new text fallback creates and returns its own durable platform mapping.'],
  ['new_card_fallback_mapping', 'A new-card fallback creates and returns its own durable platform mapping.'],
  ['provisional_mapping_binding', 'A pending mapping binds once to the provider lineage without target mutation.'],
  ['native_thread_core_persisted_targets', 'After Core database reopen, delivery-command@1.1 retains root and reply targets.'],
  ['native_thread_text_delivery', 'Native-thread text uses only the Core reply-target message ID.'],
  ['native_thread_fallback_delivery', 'Native-thread fallback uses only the Core reply-target message ID.'],
  ['native_thread_no_target_inference', 'Thread ID is never used as a message ID and no latest-message or parent-chat fallback occurs.'],
  ['actor_scope_isolation', 'A real actor cannot answer outside the authenticated request scope.'],
  ['permission_confirmation', 'Permission confirmation remains bound to the exact actor, source, scope, and request.'],
  ['timeout_late_answer_no_escalation', 'Expired or late answers are rejected and cannot grant or escalate permission.'],
];

export const GLOBAL45_REAL_CASES = Object.freeze(CASE_DEFINITIONS.map(([id, requirement]) => (
  Object.freeze({ id, requirement, real_platform_required: true })
)));

const PREREQUISITE_ORDER = Object.freeze([
  'app_credentials',
  'dedicated_operator',
  'websocket_events',
  'card_callback',
  'disposable_chat_cleanup',
  'core_integration',
  'node_sqlite',
]);
const SAFE_PROOF_VALUES = new Set([
  'verified',
  'not_verified',
  'deterministic_only',
  'case_execution_failed',
  'real_platform_verified',
  'real_platform_verification_failed',
  'core_exact_retry_gate_plus_real_rate_limit',
  'rate_limit_not_observed',
  'safe_cleanup_failed',
  'live_session_failed',
]);
const FORBIDDEN_EVIDENCE_KEYS = /(?:^|_)(?:app_secret|credential|credentials|access_token|tenant_access_token|authorization|cookie|chat_id|message_id|actor_id|user_id|open_id|tenant_key|raw_content|chat_content)(?:$|_)/iu;

function freeze(value) {
  if (Array.isArray(value)) return Object.freeze(value.map(freeze));
  if (value && typeof value === 'object') {
    return Object.freeze(Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, freeze(item)]),
    ));
  }
  return value;
}

function requirePrerequisites(prerequisites) {
  if (!prerequisites || typeof prerequisites !== 'object' || Array.isArray(prerequisites)) {
    throw new TypeError('prerequisites must be an object');
  }
  return Object.fromEntries(PREREQUISITE_ORDER.map((name) => [
    name,
    prerequisites[name] === true,
  ]));
}

function normalizeCaseResults(caseResults) {
  if (!Array.isArray(caseResults)) throw new TypeError('caseResults must be an array');
  const known = new Set(GLOBAL45_REAL_CASES.map(({ id }) => id));
  const seen = new Set();
  return caseResults.map((result) => {
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      throw new TypeError('case result must be an object');
    }
    if (!known.has(result.case) || seen.has(result.case)) {
      throw new TypeError('case result must identify one unique Global45 case');
    }
    seen.add(result.case);
    if (!['passed', 'failed', 'unrun'].includes(result.status)) {
      throw new TypeError('case result status must be passed, failed, or unrun');
    }
    const livePass = result.status === 'passed' && result.real_platform === true;
    const proof = typeof result.proof === 'string' && result.proof.length > 0
      ? result.proof
      : livePass ? 'verified' : 'not_verified';
    if (!SAFE_PROOF_VALUES.has(proof)) {
      throw new TypeError('case result proof is not a safe evidence enum');
    }
    return freeze({
      case: result.case,
      status: livePass ? 'passed' : result.status === 'unrun' ? 'unrun' : 'failed',
      real_platform: result.real_platform === true,
      proof,
    });
  });
}

export function assertSafeLarkAcceptanceEvidence(value) {
  const visit = (current, path = 'evidence') => {
    if (Array.isArray(current)) {
      current.forEach((item, index) => visit(item, `${path}[${index}]`));
      return;
    }
    if (!current || typeof current !== 'object') return;
    for (const [key, item] of Object.entries(current)) {
      const safePrerequisiteFlag = path === 'evidence.prerequisites'
        && key === 'app_credentials'
        && typeof item === 'boolean';
      if (!safePrerequisiteFlag && FORBIDDEN_EVIDENCE_KEYS.test(key)) {
        throw new TypeError(`acceptance evidence must not contain ${path}.${key}`);
      }
      visit(item, `${path}.${key}`);
    }
  };
  visit(value);
  return value;
}

export function buildLarkRealPlatformEvidence({ prerequisites, caseResults }) {
  const checkedPrerequisites = requirePrerequisites(prerequisites);
  const missingPrerequisites = PREREQUISITE_ORDER.filter(
    (name) => checkedPrerequisites[name] !== true,
  );
  const normalizedResults = normalizeCaseResults(caseResults);
  const resultByCase = new Map(normalizedResults.map((result) => [result.case, result]));
  const unrunCases = [];
  const failedCases = [];
  const passedCases = [];
  for (const acceptanceCase of GLOBAL45_REAL_CASES) {
    const result = resultByCase.get(acceptanceCase.id);
    if (!result || result.status === 'unrun') {
      unrunCases.push(freeze({
        case: acceptanceCase.id,
        reason: missingPrerequisites.length > 0
          ? 'protected_prerequisite_unavailable'
          : 'real_platform_case_not_executed',
      }));
    } else if (result.status === 'passed' && result.real_platform === true) {
      passedCases.push(result);
    } else {
      failedCases.push(result);
    }
  }
  const releaseReady = missingPrerequisites.length === 0
    && unrunCases.length === 0
    && failedCases.length === 0
    && passedCases.length === GLOBAL45_REAL_CASES.length;
  const status = releaseReady
    ? 'passed'
    : failedCases.length > 0 ? 'failed' : 'partial';
  const evidence = freeze({
    evidence_schema_version: 1,
    global: '45/49',
    target: TARGET,
    status,
    release_ready: releaseReady,
    deterministic_substitution: false,
    prerequisites: checkedPrerequisites,
    missing_prerequisites: missingPrerequisites,
    real_platform: {
      required_count: GLOBAL45_REAL_CASES.length,
      passed_count: passedCases.length,
    },
    passed_cases: passedCases,
    failed_cases: failedCases,
    unrun_cases: unrunCases,
  });
  assertSafeLarkAcceptanceEvidence(evidence);
  return evidence;
}

export async function runLarkAcceptanceHarness({ prerequisites, executeCase }) {
  const checkedPrerequisites = requirePrerequisites(prerequisites);
  const missing = PREREQUISITE_ORDER.filter((name) => checkedPrerequisites[name] !== true);
  if (missing.length > 0) {
    return buildLarkRealPlatformEvidence({
      prerequisites: checkedPrerequisites,
      caseResults: [],
    });
  }
  if (typeof executeCase !== 'function') {
    throw new TypeError('executeCase must be a function when prerequisites are satisfied');
  }
  const results = [];
  for (const acceptanceCase of GLOBAL45_REAL_CASES) {
    try {
      results.push(await executeCase(acceptanceCase));
    } catch {
      results.push({
        case: acceptanceCase.id,
        status: 'failed',
        real_platform: true,
        proof: 'case_execution_failed',
      });
    }
  }
  return buildLarkRealPlatformEvidence({
    prerequisites: checkedPrerequisites,
    caseResults: results,
  });
}

export function larkAcceptanceTarget() {
  return TARGET;
}

function openCoreDatabase(filename, DatabaseSync) {
  const raw = new DatabaseSync(filename);
  let transactionDepth = 0;
  const database = {
    prepare: (...args) => raw.prepare(...args),
    exec: (...args) => raw.exec(...args),
    close: () => raw.close(),
    pragma(statement) {
      const normalized = String(statement).trim();
      if (/^(?:journal_mode|busy_timeout|foreign_keys|legacy_alter_table|defer_foreign_keys)\s*=/u.test(normalized)) {
        return raw.exec(`PRAGMA ${normalized}`);
      }
      return raw.prepare(`PRAGMA ${normalized}`).all();
    },
    transaction(work) {
      const wrap = (mode) => (...args) => {
        if (transactionDepth > 0) return work(...args);
        raw.exec(`BEGIN ${mode}`);
        transactionDepth += 1;
        try {
          const value = work(...args);
          raw.exec('COMMIT');
          return value;
        } catch (error) {
          raw.exec('ROLLBACK');
          throw error;
        } finally {
          transactionDepth -= 1;
        }
      };
      const transaction = wrap('DEFERRED');
      transaction.deferred = transaction;
      transaction.immediate = wrap('IMMEDIATE');
      transaction.exclusive = wrap('EXCLUSIVE');
      return transaction;
    },
  };
  return database;
}

function deterministicIds(namespace) {
  const counts = new Map();
  return (kind) => {
    const next = (counts.get(kind) ?? 0) + 1;
    counts.set(kind, next);
    return `${kind}-${namespace}-${next}`;
  };
}

function injectedCoreDeliveryFailure(command, {
  at,
  retryable,
}) {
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
    status: retryable ? 'retryable_failure' : 'permanent_failure',
    platform_message_id: command.operation === 'update_main'
      ? command.target_platform_message_id
      : null,
    applied_platform_version: null,
    delivered_at: null,
    error: {
      code: retryable ? 'delivery_transient' : 'delivery_permanent',
      category: 'channel',
      retryable,
      side_effect_status: 'none',
      user_message: retryable
        ? 'The acceptance probe injected a confirmed pre-send transient failure.'
        : 'The acceptance probe injected a confirmed pre-send permanent failure.',
      occurred_at: at,
    },
    renderer_capabilities: {
      supports_update: true,
      supports_actions: true,
      supports_platform_idempotency: false,
      supports_platform_version: false,
    },
    result_at: at,
  };
}

function cloneInboundForProbe(envelope, suffix, createIdempotencyKey) {
  const cloned = structuredClone(envelope);
  cloned.inbound_event_id = `${envelope.inbound_event_id}-${suffix}`;
  cloned.trace_id = `${envelope.trace_id}-${suffix}`;
  cloned.idempotency_key = createIdempotencyKey('inbound', {
    region: cloned.region,
    tenant_id: cloned.tenant_id,
    channel: cloned.channel,
    bot_id: cloned.bot_id,
    inbound_event_id: cloned.inbound_event_id,
  });
  return cloned;
}

export async function runCorePersistedNativeThreadProbe({
  coreDirectory,
  envelope,
  renderer,
}) {
  if (typeof coreDirectory !== 'string' || coreDirectory.length === 0) {
    throw new TypeError('coreDirectory must be a non-empty string');
  }
  if (!envelope || envelope.chat_type !== 'thread') {
    throw new TypeError('a native-thread inbound envelope is required');
  }
  if (!renderer || typeof renderer.deliver !== 'function') {
    throw new TypeError('renderer.deliver must be a function');
  }
  const coreCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: coreDirectory,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (coreCommit !== TARGET.core_integration_sha) {
    throw new TypeError('Core integration worktree does not match the fixed Global45 target');
  }
  const [
    { DatabaseSync },
    { acceptNormalInbound },
    { createOutboxService },
    { createIdempotencyKey },
    { stageMainProjection },
  ] = await Promise.all([
    import('node:sqlite'),
    import(pathToFileURL(path.join(
      coreDirectory,
      'runtime/persistence/inbound-acceptance.js',
    )).href),
    import(pathToFileURL(path.join(
      coreDirectory,
      'runtime/delivery/outbox-service.js',
    )).href),
    import(pathToFileURL(path.join(
      coreDirectory,
      'contracts/public/index.js',
    )).href),
    import(pathToFileURL(path.join(
      coreDirectory,
      'runtime/persistence/main-projection.js',
    )).href),
  ]);
  const temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'zylos-global45-core-'));
  let database;
  try {
    const openPersistedLane = ({ suffix, acceptedEnvelope, acceptedAt, deliveryAt }) => {
      const databasePath = path.join(temporaryDirectory, `${suffix}.db`);
      database = openCoreDatabase(databasePath, DatabaseSync);
      const accepted = acceptNormalInbound(database, acceptedEnvelope, {
        now: () => acceptedAt,
        generateId: deterministicIds(`global45-${suffix}-inbound`),
      });
      database.close();
      database = openCoreDatabase(databasePath, DatabaseSync);
      const outbox = createOutboxService({
        database,
        channel: 'lark',
        serviceInstanceId: `global45-${suffix}-delivery`,
        now: () => deliveryAt,
        generateId: deterministicIds(`global45-${suffix}-outbox`),
        throttleMs: 0,
      });
      return { accepted, outbox, command: outbox.claimNext() };
    };

    let lane = openPersistedLane({
      suffix: 'main',
      acceptedEnvelope: structuredClone(envelope),
      acceptedAt: '2026-07-22T10:00:02Z',
      deliveryAt: '2026-07-22T10:00:03Z',
    });
    const command = lane.command;
    if (!command) throw new Error('Core did not expose its persisted delivery command');
    const result = await renderer.deliver(command);
    const recorded = lane.outbox.recordResult(result);
    database.close();
    database = null;

    lane = openPersistedLane({
      suffix: 'text',
      acceptedEnvelope: cloneInboundForProbe(envelope, 'text', createIdempotencyKey),
      acceptedAt: '2026-07-22T10:00:04Z',
      deliveryAt: '2026-07-22T10:00:04Z',
    });
    const failedTextMain = lane.command;
    if (failedTextMain?.operation !== 'create_main') {
      throw new Error(`Core exposed ${failedTextMain?.operation ?? 'nothing'} before text acknowledgement`);
    }
    lane.outbox.recordResult(injectedCoreDeliveryFailure(failedTextMain, {
      at: '2026-07-22T10:00:04Z',
      retryable: true,
    }));
    const textCommand = lane.outbox.claimNext();
    if (textCommand?.operation !== 'send_text') {
      throw new Error('Core did not expose the persisted native-thread text acknowledgement');
    }
    const textResult = await renderer.deliver(textCommand);
    const textRecorded = lane.outbox.recordResult(textResult);
    database.close();
    database = null;

    lane = openPersistedLane({
      suffix: 'fallback',
      acceptedEnvelope: cloneInboundForProbe(envelope, 'fallback', createIdempotencyKey),
      acceptedAt: '2026-07-22T10:00:05Z',
      deliveryAt: '2026-07-22T10:00:07Z',
    });
    const failedFallbackMain = lane.command;
    if (failedFallbackMain?.operation !== 'create_main') {
      throw new Error('Core did not expose the native-thread main-card attempt before fallback');
    }
    const fallbackMainResult = await renderer.deliver(failedFallbackMain);
    const fallbackMainRecorded = lane.outbox.recordResult(fallbackMainResult);
    stageMainProjection(database, { turn_id: lane.accepted.turn_id }, {
      event_id: 'event-global45-thread-terminal',
      trace_id: lane.accepted.trace_id,
      conversation_id: lane.accepted.conversation_id,
      turn_id: lane.accepted.turn_id,
      lineage_id: lane.accepted.lineage_id,
      event_sequence: 3,
      turn_version: 3,
      kind: 'turn_state_changed',
      phase: 'completed',
      payload: {
        from_state: 'queued',
        to_state: 'completed',
        reason_code: 'global45_terminal_projection',
      },
      error: null,
      persisted_at: '2026-07-22T10:00:06Z',
    }, {
      generateId: deterministicIds('global45-thread-terminal'),
      throttleMs: 0,
    });
    const failedFallbackUpdate = lane.outbox.claimNext();
    if (failedFallbackUpdate?.operation !== 'update_main') {
      throw new Error(`Core exposed ${failedFallbackUpdate?.operation ?? 'nothing'} before native-thread fallback`);
    }
    lane.outbox.recordResult(injectedCoreDeliveryFailure(failedFallbackUpdate, {
      at: '2026-07-22T10:00:07Z',
      retryable: false,
    }));
    const fallbackCommand = lane.outbox.claimNext();
    if (fallbackCommand?.operation !== 'send_fallback') {
      throw new Error(`Core exposed ${fallbackCommand?.operation ?? 'nothing'} instead of native-thread fallback`);
    }
    const fallbackResult = await renderer.deliver(fallbackCommand);
    const fallbackRecorded = lane.outbox.recordResult(fallbackResult);
    const target = command.target;
    const persistedCommands = [command, textCommand, fallbackCommand];
    const persistedTargetsMatch = persistedCommands.every((candidate) => (
      candidate.contract_version === '1.1'
      && candidate.target.native_thread_or_topic_id === envelope.native_thread_or_topic_id
      && candidate.target.native_thread_root_message_id === envelope.reply.root_message_id
      && candidate.target.native_thread_reply_target_message_id === envelope.message_id
    ));
    return freeze({
      core_commit_matched: true,
      database_reopened: true,
      delivery_contract_v1_1: persistedTargetsMatch,
      root_preserved: persistedTargetsMatch
        && target.native_thread_root_message_id === envelope.reply.root_message_id,
      reply_target_preserved: persistedTargetsMatch
        && target.native_thread_reply_target_message_id === envelope.message_id,
      thread_id_not_message_id: target.native_thread_reply_target_message_id
        !== target.native_thread_or_topic_id,
      renderer_delivered: result.status === 'delivered',
      core_text_delivered: textResult.status === 'delivered',
      core_fallback_delivered: fallbackResult.status === 'delivered',
      core_result_recorded: [
        recorded,
        textRecorded,
        fallbackMainRecorded,
        fallbackRecorded,
      ].every((applied) => (
        applied.status === 'applied' && applied.outbox_status === 'delivered'
      )),
    });
  } finally {
    database?.close();
    fs.rmSync(temporaryDirectory, { recursive: true, force: true });
  }
}
