import crypto from 'node:crypto';

const VERIFIED_EVENTS = new WeakSet();
const ACTOR_AUTHORIZATIONS = new WeakSet();
const INBOUND_KEY_PREFIX = 'zylos-idempotency-v1';
const ACTOR_ROLE_ORDER = Object.freeze([
  'member',
  'group_owner',
  'tenant_admin',
  'bot_owner',
  'bot_admin',
]);
const TRUSTED_ROLE_SOURCES = Object.freeze({
  lark_membership_api: new Set(['member', 'group_owner']),
  lark_role_api: new Set(['tenant_admin']),
  core_config: new Set(['bot_owner', 'bot_admin']),
});
const INBOUND_ENVELOPE_KNOWN_FIELDS = Object.freeze([
  'contract',
  'contract_version',
  'inbound_event_id',
  'idempotency_key',
  'trace_id',
  'occurred_at',
  'received_at',
  'region',
  'tenant_id',
  'channel',
  'bot_id',
  'chat_type',
  'chat_id',
  'native_thread_or_topic_id',
  'message_id',
  'actor',
  'content',
  'reply',
  'source',
]);

export function normalizeLarkWebSocketEvent(data) {
  const header = data?.header || {};
  return {
    schema: data?.schema ?? null,
    header: {
      event_id: data?.event_id ?? header.event_id ?? null,
      event_type: data?.event_type ?? header.event_type ?? null,
      create_time: data?.create_time ?? header.create_time ?? null,
      tenant_key: data?.tenant_key ?? header.tenant_key ?? null,
      app_id: data?.app_id ?? header.app_id ?? null,
      token: data?.token ?? header.token ?? null,
    },
    event: {
      message: data?.message ?? data?.event?.message,
      sender: data?.sender ?? data?.event?.sender,
    },
  };
}

function requireOpaqueString(fieldName, value) {
  if (
    typeof value !== 'string'
    || value.length === 0
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TypeError(`${fieldName} must be a non-empty opaque string`);
  }
  return value;
}

function nullableOpaqueString(fieldName, value) {
  return value === undefined || value === null || value === ''
    ? null
    : requireOpaqueString(fieldName, value);
}

function requireDisplayString(fieldName, value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${fieldName} must be a non-empty display string`);
  }
  return value;
}

function constantTimeTextEqual(left, right) {
  const leftDigest = crypto.createHash('sha256').update(String(left), 'utf8').digest();
  const rightDigest = crypto.createHash('sha256').update(String(right), 'utf8').digest();
  return crypto.timingSafeEqual(leftDigest, rightDigest);
}

function deepFreeze(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

function toRfc3339(fieldName, value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/u.test(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString();
  }

  const numeric = typeof value === 'string' && /^\d+$/u.test(value)
    ? Number(value)
    : value;
  if (typeof numeric !== 'number' || !Number.isFinite(numeric)) {
    throw new TypeError(`${fieldName} must be a platform timestamp`);
  }
  const milliseconds = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) {
    throw new TypeError(`${fieldName} must be a platform timestamp`);
  }
  return date.toISOString();
}

export function createLarkInboundIdempotencyKey({
  region,
  tenantId,
  channel,
  botId,
  inboundEventId,
}) {
  const keyInput = [
    INBOUND_KEY_PREFIX,
    'inbound',
    requireOpaqueString('region', region),
    requireOpaqueString('tenantId', tenantId),
    requireOpaqueString('channel', channel),
    requireOpaqueString('botId', botId),
    requireOpaqueString('inboundEventId', inboundEventId),
  ];
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify(keyInput), 'utf8')
    .digest('hex');
  return `zid:v1:inbound:${digest}`;
}

function decryptWebhookPayload(encryptedPayload, encryptKey) {
  const encryptedBytes = Buffer.from(
    requireOpaqueString('webhook encrypt payload', encryptedPayload),
    'base64',
  );
  if (encryptedBytes.length <= 16) {
    throw new TypeError('Lark webhook encrypted payload is invalid');
  }
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-cbc',
      crypto.createHash('sha256').update(encryptKey, 'utf8').digest(),
      encryptedBytes.subarray(0, 16),
    );
    const plaintext = Buffer.concat([
      decipher.update(encryptedBytes.subarray(16)),
      decipher.final(),
    ]).toString('utf8');
    return JSON.parse(plaintext);
  } catch {
    throw new TypeError('Lark webhook decryption failed');
  }
}

function acceptVerifiedEvent(
  rawEvent,
  { appId, receivedAt = new Date().toISOString(), transport },
) {
  const event = normalizeLarkWebSocketEvent(rawEvent);
  const expectedAppId = requireOpaqueString('appId', appId);
  if (event.header.event_type !== 'im.message.receive_v1') {
    throw new TypeError('header.event_type must be im.message.receive_v1');
  }
  if (event.header.app_id !== expectedAppId) {
    throw new TypeError('header.app_id does not match the authenticated app');
  }
  if (!event.event.message || !event.event.sender) {
    throw new TypeError('verified event must contain message and sender');
  }
  let eventSnapshot;
  try {
    eventSnapshot = structuredClone(event);
  } catch {
    throw new TypeError('event must contain only structured-cloneable values');
  }
  const verifiedEvent = Object.freeze({
    event: deepFreeze(eventSnapshot),
    transport,
    receivedAt: toRfc3339('receivedAt', receivedAt),
  });
  VERIFIED_EVENTS.add(verifiedEvent);
  return verifiedEvent;
}

export function createLarkWebSocketEventAcceptor({ appId, appSecret } = {}) {
  const trustedAppId = requireOpaqueString('appId', appId);
  requireOpaqueString('appSecret', appSecret);
  return Object.freeze(function acceptAuthenticatedWebSocketEvent(
    rawEvent,
    { receivedAt = new Date().toISOString() } = {},
  ) {
    return acceptVerifiedEvent(rawEvent, {
      appId: trustedAppId,
      receivedAt,
      transport: 'websocket',
    });
  });
}

export function verifyLarkWebhookRequest(
  { rawBody, headers },
  {
    appId,
    encryptKey,
    verificationToken,
    receivedAt = new Date().toISOString(),
  } = {},
) {
  const rawBytes = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(String(rawBody ?? ''), 'utf8');
  if (rawBytes.length === 0) throw new TypeError('rawBody must not be empty');
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers || {}).map(([key, value]) => [key.toLowerCase(), value]),
  );
  const timestamp = requireOpaqueString(
    'x-lark-request-timestamp',
    normalizedHeaders['x-lark-request-timestamp'],
  );
  const nonce = requireOpaqueString(
    'x-lark-request-nonce',
    normalizedHeaders['x-lark-request-nonce'],
  );
  const suppliedSignature = requireOpaqueString(
    'x-lark-signature',
    normalizedHeaders['x-lark-signature'],
  );
  const trustedEncryptKey = requireOpaqueString('encryptKey', encryptKey);
  const expectedSignature = crypto.createHash('sha256')
    .update(timestamp, 'utf8')
    .update(nonce, 'utf8')
    .update(trustedEncryptKey, 'utf8')
    .update(rawBytes)
    .digest('hex');
  if (!constantTimeTextEqual(expectedSignature, suppliedSignature)) {
    throw new TypeError('Lark webhook signature verification failed');
  }

  let payload;
  try {
    payload = JSON.parse(rawBytes.toString('utf8'));
  } catch {
    throw new TypeError('Lark webhook body must be valid JSON');
  }
  if (payload?.encrypt) payload = decryptWebhookPayload(payload.encrypt, trustedEncryptKey);
  if (payload?.schema !== '2.0' || !payload.header || !payload.event) {
    throw new TypeError('Lark webhook must use the v2 event envelope');
  }
  const trustedVerificationToken = requireOpaqueString(
    'verificationToken',
    verificationToken,
  );
  if (!constantTimeTextEqual(payload.header.token, trustedVerificationToken)) {
    throw new TypeError('Lark webhook verification token mismatch');
  }
  return acceptVerifiedEvent(payload, {
    appId,
    receivedAt,
    transport: 'webhook',
  });
}

function parseMessageJson(message) {
  try {
    const content = JSON.parse(message.content);
    if (!content || typeof content !== 'object' || Array.isArray(content)) {
      throw new TypeError('event.message.content must be a JSON object');
    }
    return content;
  } catch {
    throw new TypeError('event.message.content must be valid JSON');
  }
}

function selectPostLocale(content) {
  if (Array.isArray(content.content)) return content;
  for (const locale of ['en_us', 'en', 'zh_cn']) {
    if (content[locale]?.content) return content[locale];
  }
  const locale = Object.keys(content)
    .sort()
    .find((key) => Array.isArray(content[key]?.content));
  if (!locale) throw new TypeError('Lark post content has no supported locale body');
  return content[locale];
}

function normalizePostContent(message, content, resolveAttachment) {
  const post = selectPostLocale(content);
  const lines = [];
  const resources = [];
  if (typeof post.title === 'string' && post.title.trim()) {
    lines.push(post.title.trim());
  }
  for (const paragraph of post.content) {
    if (!Array.isArray(paragraph)) continue;
    const parts = paragraph.map((element) => {
      switch (element?.tag) {
        case 'text':
          return element.text || '';
        case 'a':
          return element.href
            ? `${element.text || element.href} (${element.href})`
            : element.text || '';
        case 'at':
          return `@${element.user_name || element.user_id || 'unknown'}`;
        case 'emotion':
          return element.emoji_type ? `[${element.emoji_type}]` : '';
        case 'img': {
          const ordinal = resources.length + 1;
          resources.push({
            messageId: message.message_id,
            ordinal,
            resourceType: 'image',
            resourceKey: requireOpaqueString(
              'event.message.content.image_key',
              element.image_key,
            ),
            name: `image-${ordinal}`,
            mediaType: 'image/*',
          });
          return '';
        }
        case 'media': {
          const ordinal = resources.length + 1;
          const name = element.file_name || `media-${ordinal}`;
          resources.push({
            messageId: message.message_id,
            ordinal,
            resourceType: 'file',
            resourceKey: requireOpaqueString(
              'event.message.content.file_key',
              element.file_key,
            ),
            name,
            mediaType: guessMediaType(name),
          });
          return '';
        }
        default:
          return element?.text || '';
      }
    }).join('').trimEnd();
    if (parts) lines.push(parts);
  }
  const text = lines.length > 0
    ? requireDisplayString('event.message.content.rich_text', lines.join('\n'))
    : null;
  const attachments = resources.map(
    (resource) => resolveControlledAttachment(message, resource, resolveAttachment),
  );
  if (text === null && attachments.length === 0) {
    throw new TypeError('Lark post content must contain text or controlled attachments');
  }
  return {
    kind: attachments.length > 0 ? (text === null ? 'file' : 'mixed') : 'rich_text',
    text,
    attachments,
  };
}

function guessMediaType(name) {
  const extension = name.toLowerCase().match(/\.([a-z0-9]+)$/u)?.[1];
  return ({
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    wav: 'audio/wav',
    mp4: 'video/mp4',
  })[extension] || 'application/octet-stream';
}

function resolveControlledAttachment(message, resource, resolveAttachment) {
  if (typeof resolveAttachment !== 'function') {
    throw new TypeError('Lark file content requires a controlled attachment resolver');
  }
  const resolved = resolveAttachment(resource);
  if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
    throw new TypeError('controlled attachment resolver must return attachment metadata');
  }
  return {
    attachment_id: `lark:${message.message_id}:attachment:${resource.ordinal}`,
    media_type: requireDisplayString(
      'resolved attachment mediaType',
      resolved.mediaType || resource.mediaType,
    ),
    name: requireDisplayString(
      'resolved attachment name',
      resolved.name || resource.name,
    ),
    content_ref: requireOpaqueString(
      'resolved attachment contentRef',
      resolved.contentRef,
    ),
  };
}

function normalizeContent(message, resolveAttachment) {
  const messageType = message.message_type ?? message.msg_type;
  const content = parseMessageJson(message);
  if (messageType === 'text') {
    return {
      kind: 'text',
      text: requireDisplayString('event.message.content.text', content.text),
      attachments: [],
    };
  }
  if (messageType === 'post') {
    return normalizePostContent(message, content, resolveAttachment);
  }
  if (['file', 'image', 'audio', 'media'].includes(messageType)) {
    const isImage = messageType === 'image';
    const resourceKey = requireOpaqueString(
      `event.message.content.${isImage ? 'image_key' : 'file_key'}`,
      isImage ? content.image_key : content.file_key,
    );
    const ordinal = 1;
    const fallbackName = `${messageType}-${ordinal}`;
    const rawName = content.file_name === undefined
      ? fallbackName
      : requireDisplayString('event.message.content.file_name', content.file_name);
    const name = rawName.split(/[\\/]/u).pop() || fallbackName;
    const resourceType = isImage
      ? 'image'
      : messageType === 'audio' ? 'audio' : 'file';
    const mediaType = isImage
      ? 'image/*'
      : messageType === 'audio' ? 'audio/*' : guessMediaType(name);
    const resource = {
      messageId: requireOpaqueString('event.message.message_id', message.message_id),
      ordinal,
      resourceType,
      resourceKey,
      name,
      mediaType,
    };
    return {
      kind: 'file',
      text: null,
      attachments: [resolveControlledAttachment(message, resource, resolveAttachment)],
    };
  }
  throw new TypeError(`unsupported Lark message type: ${String(messageType)}`);
}

function createActorScope(rawEvent) {
  const header = rawEvent?.header;
  const message = rawEvent?.event?.message;
  const sender = rawEvent?.event?.sender;
  if (!header || !message || !sender) {
    throw new TypeError('verified event must contain header, message, and sender');
  }
  if (sender.sender_type !== 'user') {
    throw new TypeError('Only original Lark user messages can produce an inbound envelope');
  }
  const tenantId = requireOpaqueString('header.tenant_key', header.tenant_key);
  if (sender.tenant_key && sender.tenant_key !== tenantId) {
    throw new TypeError('event.sender.tenant_key does not match header.tenant_key');
  }
  const senderIds = sender.sender_id || {};
  const actorId = senderIds.open_id || senderIds.user_id || senderIds.union_id;
  const actorIds = [...new Set(Object.values(senderIds).filter(
    (value) => typeof value === 'string' && value.length > 0,
  ))].sort();
  return {
    inboundEventId: requireOpaqueString('header.event_id', header.event_id),
    tenantId,
    botId: requireOpaqueString('header.app_id', header.app_id),
    chatId: requireOpaqueString('event.message.chat_id', message.chat_id),
    actorId: requireOpaqueString('event.sender.sender_id', actorId),
    actorIds,
  };
}

function normalizeTrustedRoles(source, roles) {
  if (roles === undefined || roles === null) return [];
  if (!Array.isArray(roles)) {
    throw new TypeError(`${source} role lookup must return an array`);
  }
  const allowedRoles = TRUSTED_ROLE_SOURCES[source];
  return roles.map((role) => {
    if (!allowedRoles.has(role)) {
      throw new TypeError(`role ${String(role)} is not trusted from ${source}`);
    }
    return role;
  });
}

function validateRoleLoader(fieldName, loader) {
  if (loader !== undefined && typeof loader !== 'function') {
    throw new TypeError(`${fieldName} must be a function`);
  }
  return loader;
}

export function createLarkActorAuthorizationProvider({
  loadMembershipRoles,
  loadTenantRoles,
  loadCoreRoles,
} = {}) {
  const loaders = [
    ['lark_membership_api', validateRoleLoader('loadMembershipRoles', loadMembershipRoles)],
    ['lark_role_api', validateRoleLoader('loadTenantRoles', loadTenantRoles)],
    ['core_config', validateRoleLoader('loadCoreRoles', loadCoreRoles)],
  ];

  return async function authorizeLarkActor(verifiedEvent) {
    if (!verifiedEvent || !VERIFIED_EVENTS.has(verifiedEvent)) {
      throw new TypeError('a verified Lark transport event is required');
    }
    const scope = createActorScope(verifiedEvent.event);
    const lookupScope = Object.freeze({
      inbound_event_id: scope.inboundEventId,
      tenant_id: scope.tenantId,
      bot_id: scope.botId,
      chat_id: scope.chatId,
      actor_id: scope.actorId,
      actor_ids: Object.freeze([...scope.actorIds]),
    });
    const resolved = await Promise.all(loaders.map(async ([source, loader]) => ({
      source,
      roles: loader ? await loader(lookupScope) : [],
    })));
    const roles = new Set(['member']);
    for (const result of resolved) {
      for (const role of normalizeTrustedRoles(result.source, result.roles)) roles.add(role);
    }
    const actorAuthorization = Object.freeze({
      inboundEventId: scope.inboundEventId,
      tenantId: scope.tenantId,
      botId: scope.botId,
      chatId: scope.chatId,
      actorId: scope.actorId,
      roles: Object.freeze(ACTOR_ROLE_ORDER.filter((role) => roles.has(role))),
    });
    ACTOR_AUTHORIZATIONS.add(actorAuthorization);
    return actorAuthorization;
  };
}

function normalizeActorRoles(actorAuthorization, scope) {
  if (actorAuthorization === undefined) return ['member'];
  if (!actorAuthorization || !ACTOR_AUTHORIZATIONS.has(actorAuthorization)) {
    throw new TypeError('a trusted actor authorization capability is required');
  }
  if (
    actorAuthorization.inboundEventId !== scope.inboundEventId
    || actorAuthorization.tenantId !== scope.tenantId
    || actorAuthorization.botId !== scope.botId
    || actorAuthorization.chatId !== scope.chatId
    || actorAuthorization.actorId !== scope.actorId
  ) {
    throw new TypeError('actor authorization scope does not match the verified event');
  }
  return [...actorAuthorization.roles];
}

export function createLarkInboundEnvelope(verifiedEvent, {
  actorAuthorization,
  resolveAttachment,
} = {}) {
  if (!verifiedEvent || !VERIFIED_EVENTS.has(verifiedEvent)) {
    throw new TypeError('a verified Lark transport event is required');
  }

  const { event: rawEvent, receivedAt } = verifiedEvent;
  const header = rawEvent?.header;
  const event = rawEvent?.event;
  const message = event?.message;
  const sender = event?.sender;
  if (!header || !message || !sender) {
    throw new TypeError('Lark inbound event requires header, event.message, and event.sender');
  }
  const actorScope = createActorScope(rawEvent);
  if (!['p2p', 'group'].includes(message.chat_type)) {
    throw new TypeError(`unsupported Lark chat type: ${String(message.chat_type)}`);
  }
  if (message.chat_type === 'p2p' && message.thread_id) {
    throw new TypeError('Lark DM messages cannot declare a native thread');
  }

  const inboundEventId = actorScope.inboundEventId;
  const tenantId = actorScope.tenantId;
  const botId = actorScope.botId;
  const nativeThreadId = nullableOpaqueString(
    'event.message.thread_id',
    message.thread_id,
  );
  const parentMessageId = nullableOpaqueString(
    'event.message.parent_id',
    message.parent_id,
  );
  const rootMessageId = nullableOpaqueString(
    'event.message.root_id',
    message.root_id,
  );
  const derivedReplyToMessageId = nativeThreadId
    ? (
      rootMessageId !== null
      && parentMessageId !== null
      && parentMessageId !== rootMessageId
        ? parentMessageId
        : null
    )
    : parentMessageId;
  const chatType = nativeThreadId
    ? 'thread'
    : message.chat_type === 'p2p' ? 'dm' : 'group';
  const actorId = actorScope.actorId;
  const chatId = actorScope.chatId;
  const envelope = {
    contract: 'zylos.inbound-envelope',
    contract_version: '1.0',
    inbound_event_id: inboundEventId,
    idempotency_key: createLarkInboundIdempotencyKey({
      region: 'global',
      tenantId,
      channel: 'lark',
      botId,
      inboundEventId,
    }),
    trace_id: `lark:${inboundEventId}`,
    occurred_at: toRfc3339(
      'header.create_time',
      header.create_time ?? message.create_time,
    ),
    received_at: toRfc3339('receivedAt', receivedAt),
    region: 'global',
    tenant_id: tenantId,
    channel: 'lark',
    bot_id: botId,
    chat_type: chatType,
    chat_id: chatId,
    native_thread_or_topic_id: nativeThreadId,
    message_id: requireOpaqueString('event.message.message_id', message.message_id),
    actor: {
      type: 'user',
      actor_id: actorId,
      authenticated: true,
      roles: normalizeActorRoles(actorAuthorization, actorScope),
    },
    content: normalizeContent(message, resolveAttachment),
    reply: {
      root_message_id: rootMessageId,
      parent_message_id: parentMessageId,
      reply_to_message_id: nullableOpaqueString(
        'event.message.reply_to_message_id',
        message.reply_to_message_id ?? derivedReplyToMessageId,
      ),
    },
    source: {
      kind: 'platform_original',
      source_ref: `lark:event:${inboundEventId}`,
    },
  };

  return envelope;
}

export function createLarkInboundPayloadHash(envelope, { contracts } = {}) {
  if (
    typeof contracts?.validateInboundEnvelope !== 'function'
    || typeof contracts?.createPayloadHash !== 'function'
  ) {
    throw new TypeError('Core public contract validation and hashing helpers are required');
  }
  const validated = contracts.validateInboundEnvelope(envelope);
  return contracts.createPayloadHash(envelope, {
    scope: 'inbound',
    knownFields: INBOUND_ENVELOPE_KNOWN_FIELDS,
    extensionFields: Object.keys(validated.extensions),
  });
}
