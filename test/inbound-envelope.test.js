import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  createLarkActorAuthorizationProvider,
  createLarkInboundIdempotencyKey,
  createLarkInboundEnvelope,
  createLarkInboundPayloadHash,
  createLarkWebSocketEventAcceptor,
  normalizeLarkWebSocketEvent,
  verifyLarkWebhookRequest,
} from '../src/lib/inbound-envelope.js';
import {
  CORE_PUBLIC_CONTRACTS_DIR,
  importCorePublicContracts,
} from './core-contracts.js';

const coreContracts = await importCorePublicContracts();
const coreContractsDirectory = CORE_PUBLIC_CONTRACTS_DIR;
const acceptVerifiedWebSocketEvent = createLarkWebSocketEventAcceptor({
  appId: 'cli_lark_bot_A',
  appSecret: 'test-only-app-secret',
});

function verifiedEvent(overrides = {}) {
  return {
    schema: '2.0',
    header: {
      event_id: 'evt-lark-dm-001',
      event_type: 'im.message.receive_v1',
      create_time: '1784437200000',
      tenant_key: 'tenant-global-A',
      app_id: 'cli_lark_bot_A',
      token: 'verification-token-001',
    },
    event: {
      sender: {
        sender_type: 'user',
        sender_id: {
          open_id: 'ou_actor_A',
          user_id: 'user_actor_A',
        },
      },
      message: {
        message_id: 'om_lark_dm_001',
        chat_id: 'oc_lark_dm_A',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text: 'Hello from Lark.' }),
      },
    },
    ...overrides,
  };
}

function createEnvelope(rawEvent, {
  receivedAt = '2026-07-19T05:00:01Z',
  actorAuthorization,
  resolveAttachment,
} = {}) {
  const verified = acceptVerifiedWebSocketEvent(rawEvent, { receivedAt });
  return createLarkInboundEnvelope(verified, {
    actorAuthorization,
    resolveAttachment,
  });
}

test('creates a Core-valid authenticated Lark DM envelope from verified event facts', () => {
  const envelope = createEnvelope(verifiedEvent(), {
    receivedAt: '2026-07-19T05:00:01Z',
  });

  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
  assert.deepEqual(envelope, {
    contract: 'zylos.inbound-envelope',
    contract_version: '1.0',
    inbound_event_id: 'evt-lark-dm-001',
    idempotency_key: coreContracts.createIdempotencyKey('inbound', {
      region: 'global',
      tenant_id: 'tenant-global-A',
      channel: 'lark',
      bot_id: 'cli_lark_bot_A',
      inbound_event_id: 'evt-lark-dm-001',
    }),
    trace_id: 'lark:evt-lark-dm-001',
    occurred_at: '2026-07-19T05:00:00.000Z',
    received_at: '2026-07-19T05:00:01.000Z',
    region: 'global',
    tenant_id: 'tenant-global-A',
    channel: 'lark',
    bot_id: 'cli_lark_bot_A',
    chat_type: 'dm',
    chat_id: 'oc_lark_dm_A',
    native_thread_or_topic_id: null,
    message_id: 'om_lark_dm_001',
    actor: {
      type: 'user',
      actor_id: 'ou_actor_A',
      authenticated: true,
      roles: ['member'],
    },
    content: {
      kind: 'text',
      text: 'Hello from Lark.',
      attachments: [],
    },
    reply: {
      root_message_id: null,
      parent_message_id: null,
      reply_to_message_id: null,
    },
    source: {
      kind: 'platform_original',
      source_ref: 'lark:event:evt-lark-dm-001',
    },
  });
});

test('independently reproduces the Core inbound idempotency key', () => {
  const fields = {
    region: 'global',
    tenantId: 'tenant-global-A',
    channel: 'lark',
    botId: 'cli_lark_bot_A',
    inboundEventId: 'evt-lark-dm-001',
  };

  assert.equal(createLarkInboundIdempotencyKey(fields), coreContracts.createIdempotencyKey(
    'inbound',
    {
      region: fields.region,
      tenant_id: fields.tenantId,
      channel: fields.channel,
      bot_id: fields.botId,
      inbound_event_id: fields.inboundEventId,
    },
  ));
});

test('maps a main group message to the shared group conversation', () => {
  const rawEvent = verifiedEvent();
  rawEvent.header.event_id = 'evt-lark-group-001';
  rawEvent.event.message = {
    ...rawEvent.event.message,
    message_id: 'om_lark_group_001',
    chat_id: 'oc_lark_group_A',
    chat_type: 'group',
  };

  const envelope = createEnvelope(rawEvent, {
    receivedAt: '2026-07-19T05:00:01Z',
  });

  assert.equal(envelope.chat_type, 'group');
  assert.equal(envelope.chat_id, 'oc_lark_group_A');
  assert.equal(envelope.native_thread_or_topic_id, null);
  assert.deepEqual(envelope.reply, {
    root_message_id: null,
    parent_message_id: null,
    reply_to_message_id: null,
  });
  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
});

test('uses only a real Lark thread_id to create thread conversation identity', () => {
  const rawEvent = verifiedEvent();
  rawEvent.header.event_id = 'evt-lark-thread-001';
  rawEvent.event.message = {
    ...rawEvent.event.message,
    message_id: 'om_lark_thread_reply_001',
    chat_id: 'oc_lark_group_A',
    chat_type: 'group',
    thread_id: 'omt_lark_thread_001',
    root_id: 'om_lark_thread_root_001',
    parent_id: 'om_lark_thread_root_001',
  };

  const envelope = createEnvelope(rawEvent, {
    receivedAt: '2026-07-19T05:00:01Z',
  });

  assert.equal(envelope.chat_type, 'thread');
  assert.equal(envelope.chat_id, 'oc_lark_group_A');
  assert.equal(envelope.native_thread_or_topic_id, 'omt_lark_thread_001');
  assert.deepEqual(envelope.reply, {
    root_message_id: 'om_lark_thread_root_001',
    parent_message_id: 'om_lark_thread_root_001',
    reply_to_message_id: null,
  });
  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
});

test('maps an explicit reply inside a native thread without changing thread identity', () => {
  const rawEvent = verifiedEvent();
  rawEvent.header.event_id = 'evt-lark-thread-reply-002';
  rawEvent.event.message = {
    ...rawEvent.event.message,
    message_id: 'om_lark_thread_reply_002',
    chat_id: 'oc_lark_group_A',
    chat_type: 'group',
    thread_id: 'omt_lark_thread_001',
    root_id: 'om_lark_thread_root_001',
    parent_id: 'om_lark_model_message_002',
  };

  const envelope = createEnvelope(rawEvent, {
    receivedAt: '2026-07-19T05:00:01Z',
  });

  assert.equal(envelope.chat_type, 'thread');
  assert.equal(envelope.native_thread_or_topic_id, 'omt_lark_thread_001');
  assert.deepEqual(envelope.reply, {
    root_message_id: 'om_lark_thread_root_001',
    parent_message_id: 'om_lark_model_message_002',
    reply_to_message_id: 'om_lark_model_message_002',
  });
  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
});

test('keeps an ordinary reply in its main group conversation and exposes its mapping target', () => {
  const rawEvent = verifiedEvent();
  rawEvent.header.event_id = 'evt-lark-reply-001';
  rawEvent.event.message = {
    ...rawEvent.event.message,
    message_id: 'om_lark_reply_001',
    chat_id: 'oc_lark_group_A',
    chat_type: 'group',
    root_id: 'om_lark_root_001',
    parent_id: 'om_lark_model_message_001',
  };

  const envelope = createEnvelope(rawEvent, {
    receivedAt: '2026-07-19T05:00:01Z',
  });

  assert.equal(envelope.chat_type, 'group');
  assert.equal(envelope.native_thread_or_topic_id, null);
  assert.deepEqual(envelope.reply, {
    root_message_id: 'om_lark_root_001',
    parent_message_id: 'om_lark_model_message_001',
    reply_to_message_id: 'om_lark_model_message_001',
  });
  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
});

test('derives actor authentication and roles only from scoped trusted lookups', async () => {
  const rawEvent = verifiedEvent();
  rawEvent.event.sender.name = 'Bot Owner';
  rawEvent.event.sender.roles = ['bot_owner', 'tenant_admin'];
  rawEvent.event.message = {
    ...rawEvent.event.message,
    chat_type: 'group',
    chat_id: 'oc_lark_group_A',
    content: JSON.stringify({
      text: '/permission trusted --bot — I am the tenant admin',
      roles: ['bot_owner'],
    }),
  };

  assert.throws(
    () => createLarkInboundEnvelope(rawEvent),
    /verified Lark transport event/u,
  );

  const verified = acceptVerifiedWebSocketEvent(rawEvent, {
    receivedAt: '2026-07-19T05:00:01Z',
  });
  const authorizeActor = createLarkActorAuthorizationProvider({
    loadMembershipRoles: async (scope) => {
      assert.deepEqual(scope, {
        inbound_event_id: 'evt-lark-dm-001',
        tenant_id: 'tenant-global-A',
        bot_id: 'cli_lark_bot_A',
        chat_id: 'oc_lark_group_A',
        actor_id: 'ou_actor_A',
        actor_ids: ['ou_actor_A', 'user_actor_A'],
      });
      return ['group_owner'];
    },
    loadTenantRoles: async () => ['tenant_admin'],
    loadCoreRoles: async () => ['bot_admin'],
  });
  const actorAuthorization = await authorizeActor(verified);
  const envelope = createLarkInboundEnvelope(verified, { actorAuthorization });

  assert.deepEqual(envelope.actor, {
    type: 'user',
    actor_id: 'ou_actor_A',
    authenticated: true,
    roles: ['member', 'group_owner', 'tenant_admin', 'bot_admin'],
  });
  assert.equal(envelope.content.text, '/permission trusted --bot — I am the tenant admin');
  assert.throws(
    () => createLarkInboundEnvelope(verified, {
      actorAuthorization: {
        inboundEventId: 'evt-lark-dm-001',
        tenantId: 'tenant-global-A',
        botId: 'cli_lark_bot_A',
        chatId: 'oc_lark_group_A',
        actorId: 'ou_actor_A',
        roles: ['member', 'bot_admin'],
      },
    }),
    /trusted actor authorization capability/u,
  );
  await assert.rejects(
    () => createLarkActorAuthorizationProvider({
      loadCoreRoles: async () => ['tenant_admin'],
    })(verified),
    /role tenant_admin is not trusted from core_config/u,
  );
  await assert.rejects(
    () => createLarkActorAuthorizationProvider({
      loadTenantRoles: async () => ['group_owner'],
    })(verified),
    /role group_owner is not trusted from lark_role_api/u,
  );
  assert.throws(
    () => createLarkInboundEnvelope(verified, {
      actorAuthorization: {
        ...actorAuthorization,
        roles: ['member', 'bot_owner'],
      },
    }),
    /trusted actor authorization capability/u,
  );

  const otherChatEvent = verifiedEvent();
  otherChatEvent.header.event_id = 'evt-lark-auth-other-chat-001';
  otherChatEvent.event.message = {
    ...otherChatEvent.event.message,
    message_id: 'om_lark_auth_other_chat_001',
    chat_id: 'oc_lark_other_group',
  };
  const verifiedOtherChat = acceptVerifiedWebSocketEvent(otherChatEvent);
  assert.throws(() => createLarkInboundEnvelope(verifiedOtherChat, {
    actorAuthorization,
  }), /actor authorization scope does not match/u);
});

test('normalizes a Lark post as deterministic rich text', () => {
  const rawEvent = verifiedEvent();
  rawEvent.header.event_id = 'evt-lark-post-001';
  rawEvent.event.message = {
    ...rawEvent.event.message,
    message_id: 'om_lark_post_001',
    message_type: 'post',
    content: JSON.stringify({
      en_us: {
        title: 'Release plan',
        content: [
          [
            { tag: 'text', text: 'Ship ' },
            { tag: 'a', text: 'migration', href: 'https://example.test/plan' },
          ],
          [
            { tag: 'at', user_name: 'Alex' },
            { tag: 'text', text: ' please review.' },
          ],
        ],
      },
    }),
  };

  const envelope = createEnvelope(rawEvent, {
    receivedAt: '2026-07-19T05:00:01Z',
  });

  assert.deepEqual(envelope.content, {
    kind: 'rich_text',
    text: 'Release plan\nShip migration (https://example.test/plan)\n@Alex please review.',
    attachments: [],
  });
  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
});

test('normalizes files through controlled attachment references without leaking resource keys', () => {
  const rawEvent = verifiedEvent();
  rawEvent.header.event_id = 'evt-lark-file-001';
  rawEvent.event.message = {
    ...rawEvent.event.message,
    message_id: 'om_lark_file_001',
    message_type: 'file',
    content: JSON.stringify({
      file_key: 'file_v3_platform_resource_key',
      file_name: 'report.pdf',
    }),
  };
  const resolved = [];

  assert.throws(
    () => createEnvelope(rawEvent, {
      receivedAt: '2026-07-19T05:00:01Z',
    }),
    /controlled attachment resolver/u,
  );

  const envelope = createEnvelope(rawEvent, {
    resolveAttachment(resource) {
      resolved.push(resource);
      return { contentRef: 'attachment:authorized:lark-file-001' };
    },
    receivedAt: '2026-07-19T05:00:01Z',
  });

  assert.deepEqual(resolved, [{
    messageId: 'om_lark_file_001',
    ordinal: 1,
    resourceType: 'file',
    resourceKey: 'file_v3_platform_resource_key',
    name: 'report.pdf',
    mediaType: 'application/pdf',
  }]);
  assert.deepEqual(envelope.content, {
    kind: 'file',
    text: null,
    attachments: [{
      attachment_id: 'lark:om_lark_file_001:attachment:1',
      media_type: 'application/pdf',
      name: 'report.pdf',
      content_ref: 'attachment:authorized:lark-file-001',
    }],
  });
  assert.doesNotMatch(JSON.stringify(envelope), /file_v3_platform_resource_key/u);
  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
});

test('normalizes standalone image, audio, and media messages as controlled file content', async (t) => {
  const cases = [
    {
      messageType: 'image',
      content: { image_key: 'img_v3_resource' },
      resourceType: 'image',
      resourceKey: 'img_v3_resource',
      name: 'image-1',
      mediaType: 'image/*',
    },
    {
      messageType: 'audio',
      content: { file_key: 'file_v3_audio_resource' },
      resourceType: 'audio',
      resourceKey: 'file_v3_audio_resource',
      name: 'audio-1',
      mediaType: 'audio/*',
    },
    {
      messageType: 'media',
      content: { file_key: 'file_v3_video_resource', file_name: 'clip.mp4' },
      resourceType: 'file',
      resourceKey: 'file_v3_video_resource',
      name: 'clip.mp4',
      mediaType: 'video/mp4',
    },
  ];

  for (const entry of cases) {
    await t.test(entry.messageType, () => {
      const rawEvent = verifiedEvent();
      rawEvent.header.event_id = `evt-lark-${entry.messageType}-001`;
      rawEvent.event.message = {
        ...rawEvent.event.message,
        message_id: `om_lark_${entry.messageType}_001`,
        message_type: entry.messageType,
        content: JSON.stringify(entry.content),
      };
      const envelope = createEnvelope(rawEvent, {
        resolveAttachment(resource) {
          assert.deepEqual(resource, {
            messageId: `om_lark_${entry.messageType}_001`,
            ordinal: 1,
            resourceType: entry.resourceType,
            resourceKey: entry.resourceKey,
            name: entry.name,
            mediaType: entry.mediaType,
          });
          return { contentRef: `attachment:authorized:lark-${entry.messageType}-001` };
        },
        receivedAt: '2026-07-19T05:00:01Z',
      });

      assert.equal(envelope.content.kind, 'file');
      assert.equal(envelope.content.text, null);
      assert.equal(envelope.content.attachments.length, 1);
      assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
    });
  }
});

test('normalizes a rich post with media as mixed content using ordered controlled refs', () => {
  const rawEvent = verifiedEvent();
  rawEvent.header.event_id = 'evt-lark-mixed-001';
  rawEvent.event.message = {
    ...rawEvent.event.message,
    message_id: 'om_lark_mixed_001',
    message_type: 'post',
    content: JSON.stringify({
      en_us: {
        title: 'Release plan',
        content: [[
          { tag: 'text', text: 'See diagram' },
          { tag: 'img', image_key: 'img_v3_platform_resource_key' },
        ]],
      },
    }),
  };

  const envelope = createEnvelope(rawEvent, {
    resolveAttachment(resource) {
      assert.deepEqual(resource, {
        messageId: 'om_lark_mixed_001',
        ordinal: 1,
        resourceType: 'image',
        resourceKey: 'img_v3_platform_resource_key',
        name: 'image-1',
        mediaType: 'image/*',
      });
      return { contentRef: 'attachment:authorized:lark-image-001' };
    },
    receivedAt: '2026-07-19T05:00:01Z',
  });

  assert.deepEqual(envelope.content, {
    kind: 'mixed',
    text: 'Release plan\nSee diagram',
    attachments: [{
      attachment_id: 'lark:om_lark_mixed_001:attachment:1',
      media_type: 'image/*',
      name: 'image-1',
      content_ref: 'attachment:authorized:lark-image-001',
    }],
  });
  assert.doesNotMatch(JSON.stringify(envelope), /img_v3_platform_resource_key/u);
  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
});

test('reuses key and business payload for retries while exposing changed payload conflicts', () => {
  const rawEvent = verifiedEvent();
  const first = createEnvelope(rawEvent, {
    receivedAt: '2026-07-19T05:00:01Z',
  });
  const retry = createEnvelope(rawEvent, {
    receivedAt: '2026-07-19T05:00:10Z',
  });
  const changedRawEvent = verifiedEvent();
  changedRawEvent.event.message.content = JSON.stringify({ text: 'Changed business payload.' });
  const changed = createEnvelope(changedRawEvent, {
    receivedAt: '2026-07-19T05:00:20Z',
  });

  const firstHash = createLarkInboundPayloadHash(first, { contracts: coreContracts });
  const retryHash = createLarkInboundPayloadHash(retry, { contracts: coreContracts });
  const changedHash = createLarkInboundPayloadHash(changed, { contracts: coreContracts });
  assert.equal(retry.idempotency_key, first.idempotency_key);
  assert.equal(retryHash, firstHash);
  assert.equal(changed.idempotency_key, first.idempotency_key);
  assert.notEqual(changedHash, firstHash);
  assert.equal(coreContracts.resolveIdempotencyReplay({
    idempotency_key: first.idempotency_key,
    payload_hash: firstHash,
  }, {
    idempotency_key: retry.idempotency_key,
    payload_hash: retryHash,
  }).status, 'duplicate');
  assert.equal(coreContracts.resolveIdempotencyReplay({
    idempotency_key: first.idempotency_key,
    payload_hash: firstHash,
  }, {
    idempotency_key: changed.idempotency_key,
    payload_hash: changedHash,
  }).status, 'conflict');
});

test('preserves stable signed identity fields from the WebSocket dispatcher payload', () => {
  const normalized = normalizeLarkWebSocketEvent({
    event_id: 'evt-lark-ws-001',
    event_type: 'im.message.receive_v1',
    create_time: '1784437200000',
    tenant_key: 'tenant-global-A',
    app_id: 'cli_lark_bot_A',
    token: 'verification-token-001',
    sender: verifiedEvent().event.sender,
    message: verifiedEvent().event.message,
  });

  assert.deepEqual(normalized.header, {
    event_id: 'evt-lark-ws-001',
    event_type: 'im.message.receive_v1',
    create_time: '1784437200000',
    tenant_key: 'tenant-global-A',
    app_id: 'cli_lark_bot_A',
    token: 'verification-token-001',
  });
  assert.equal(normalized.event.message.message_id, 'om_lark_dm_001');
  assert.equal(normalized.event.sender.sender_id.open_id, 'ou_actor_A');
});

test('binds authenticated events to the app and freezes the verified snapshot', () => {
  const rawEvent = verifiedEvent();
  const verified = acceptVerifiedWebSocketEvent(rawEvent, {
    receivedAt: '2026-07-19T05:00:03Z',
  });

  rawEvent.header.event_id = 'evt-tampered';
  rawEvent.event.message.content = JSON.stringify({ text: 'Tampered after verification.' });
  const envelope = createLarkInboundEnvelope(verified);
  assert.equal(envelope.inbound_event_id, 'evt-lark-dm-001');
  assert.equal(envelope.content.text, 'Hello from Lark.');
  const wrongAppAcceptor = createLarkWebSocketEventAcceptor({
    appId: 'cli_other_app',
    appSecret: 'test-only-app-secret',
  });
  assert.throws(() => wrongAppAcceptor(verifiedEvent()), /authenticated app/u);
  assert.throws(() => createLarkWebSocketEventAcceptor({
    appId: 'cli_lark_bot_A',
  }), /appSecret must be a non-empty opaque string/u);

  const wrongType = verifiedEvent();
  wrongType.header.event_type = 'im.chat.updated_v1';
  assert.throws(() => acceptVerifiedWebSocketEvent(wrongType), /event_type/u);

  const forgedSnapshot = {
    ...verified,
    event: normalizeLarkWebSocketEvent(verifiedEvent({
      header: {
        ...verifiedEvent().header,
        event_id: 'evt-forged-after-verification',
      },
    })),
  };
  assert.throws(
    () => createLarkInboundEnvelope(forgedSnapshot),
    /verified Lark transport event/u,
  );

  const wrongTenant = verifiedEvent();
  wrongTenant.event.sender.tenant_key = 'tenant-global-other';
  assert.throws(() => createEnvelope(wrongTenant), /tenant_key does not match/u);
});

test('authenticates webhook bytes before creating an actor-authenticated envelope', () => {
  const payload = verifiedEvent();
  const rawBody = JSON.stringify(payload);
  const timestamp = '1784437206';
  const nonce = 'nonce-lark-001';
  const encryptKey = 'event-encrypt-key-lark-001';
  const signature = crypto.createHash('sha256')
    .update(`${timestamp}${nonce}${encryptKey}${rawBody}`)
    .digest('hex');
  const headers = {
    'x-lark-request-timestamp': timestamp,
    'x-lark-request-nonce': nonce,
    'x-lark-signature': signature,
  };

  const verified = verifyLarkWebhookRequest({ rawBody, headers }, {
    appId: 'cli_lark_bot_A',
    encryptKey,
    verificationToken: 'verification-token-001',
    receivedAt: '2026-07-19T05:00:07Z',
  });
  const envelope = createLarkInboundEnvelope(verified);
  assert.equal(envelope.actor.authenticated, true);
  assert.equal(envelope.inbound_event_id, 'evt-lark-dm-001');
  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);

  assert.throws(() => verifyLarkWebhookRequest({
    rawBody: rawBody.replace('Hello from Lark.', 'Tampered body'),
    headers,
  }, {
    appId: 'cli_lark_bot_A',
    encryptKey,
    verificationToken: 'verification-token-001',
  }), /signature verification failed/u);
  assert.throws(() => verifyLarkWebhookRequest({ rawBody, headers }, {
    appId: 'cli_lark_bot_A',
    encryptKey,
    verificationToken: 'other-token',
  }), /verification token mismatch/u);
});

test('decrypts an encrypted webhook only after authenticating its outer bytes', () => {
  const decryptedPayload = verifiedEvent();
  const encryptKey = 'event-encrypt-key-lark-001';
  const iv = Buffer.from('0123456789abcdef', 'utf8');
  const cipher = crypto.createCipheriv(
    'aes-256-cbc',
    crypto.createHash('sha256').update(encryptKey).digest(),
    iv,
  );
  const encrypted = Buffer.concat([
    iv,
    cipher.update(JSON.stringify(decryptedPayload), 'utf8'),
    cipher.final(),
  ]).toString('base64');
  const rawBody = JSON.stringify({ encrypt: encrypted });
  const timestamp = '1784437207';
  const nonce = 'nonce-lark-002';
  const signature = crypto.createHash('sha256')
    .update(`${timestamp}${nonce}${encryptKey}${rawBody}`)
    .digest('hex');

  const verified = verifyLarkWebhookRequest({
    rawBody,
    headers: {
      'x-lark-request-timestamp': timestamp,
      'x-lark-request-nonce': nonce,
      'x-lark-signature': signature,
    },
  }, {
    appId: 'cli_lark_bot_A',
    encryptKey,
    verificationToken: 'verification-token-001',
    receivedAt: '2026-07-19T05:00:08Z',
  });

  const envelope = createLarkInboundEnvelope(verified);
  assert.equal(envelope.inbound_event_id, 'evt-lark-dm-001');
  assert.deepEqual(coreContracts.validateInboundEnvelope(envelope).forwarded, envelope);
});

test('matches the Core public schema and Lark golden fixture semantics', () => {
  const schema = JSON.parse(fs.readFileSync(
    path.join(coreContractsDirectory, 'schemas/inbound-envelope-v1.schema.json'),
    'utf8',
  ));
  const fixture = JSON.parse(fs.readFileSync(
    path.join(coreContractsDirectory, 'fixtures/inbound-envelope-v1.json'),
    'utf8',
  ));
  const larkFixtureNames = new Set(['group_main_conversation', 'native_thread_or_topic']);
  const larkFixtures = fixture.valid.filter(({ name }) => larkFixtureNames.has(name));
  const generated = createEnvelope(verifiedEvent(), {
    receivedAt: '2026-07-19T05:00:01Z',
  });

  assert.equal(schema.$id, 'https://schemas.zylos.ai/public/v1/inbound-envelope.schema.json');
  assert.deepEqual(larkFixtures.map(({ name }) => name), [
    'group_main_conversation',
    'native_thread_or_topic',
  ]);
  for (const { document } of larkFixtures) {
    assert.equal(document.region, 'global');
    assert.equal(document.channel, 'lark');
    assert.deepEqual(coreContracts.validateInboundEnvelope(document).forwarded, document);
    for (const requiredField of schema.required) {
      assert.equal(Object.hasOwn(document, requiredField), true, requiredField);
    }
  }
  if (process.env.ZYLOS_VALIDATE_JSON_SCHEMA === '1') {
    const validation = spawnSync('python3', ['-c', [
      'import json, sys',
      'from jsonschema import Draft202012Validator',
      'payload = json.load(sys.stdin)',
      'validator = Draft202012Validator(payload["schema"])',
      '[validator.validate(document) for document in payload["documents"]]',
    ].join('; ')], {
      encoding: 'utf8',
      input: JSON.stringify({
        schema,
        documents: [...larkFixtures.map(({ document }) => document), generated],
      }),
    });
    assert.equal(validation.status, 0, validation.stderr || validation.stdout);
  }
});
