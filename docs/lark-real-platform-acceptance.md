# Lark real-platform acceptance

This is the Global45/49 release gate for the fixed Lark adapter candidate. It is an opt-in,
operator-assisted acceptance against a dedicated real Lark tenant and bot. Deterministic tests are
necessary development evidence, but they never replace a row that requires real-platform proof.
The runner therefore reports `release_ready=false` whenever a protected prerequisite or live case
is unavailable.

## Safety and prerequisites

- Use only a dedicated test operator and disposable DM/group/native-thread conversations. The bot
  must not send to unrelated people or groups.
- Load `LARK_APP_ID` and `LARK_APP_SECRET` from Keychain or another protected credential source.
  Do not place them in arguments, repository files, transcripts, or evidence.
- Supply the dedicated operator identifier only through the protected environment. Emitted evidence
  contains no tenant, chat, message, actor, user, callback, or content identifiers.
- Enable WebSocket `im.message.receive_v1` for inbound evidence. A separately authenticated HTTPS
  callback receiver is required for `card.action.trigger`; it must return within the platform
  callback deadline.
- Feed the receiver's protected JSON observation object through stdin. It contains the raw DM,
  group-main, native-thread, reply-to-old-card, in-scope card-action, and real out-of-scope
  card-action events only in memory; the runner
  rejects non-authenticated or non-disposable input, caps it at 2 MiB, and never echoes or persists it.
- Load the 32-byte-or-longer `ZYLOS_LARK_ACTION_SECRET` from the same protected source used by the
  card producer so the callback's signed correlation can be verified. Set the WebSocket, callback,
  and explicit cleanup acknowledgements only after those controls are active.
- Point `ZYLOS_CORE_INTEGRATION_DIR` at Core commit
  `b19b7e9cbb30ca9da25bcb049c8b7f0b6fa5a907`.
- The real acceptance harness requires Node 22.5 or newer for its built-in `node:sqlite` Core
  persistence probe. This does not change the product package's Node 20 runtime support; on older
  Node releases only the two cross-repository acceptance tests are skipped and the live gate remains
  fail-closed.
- Cleanup permission is explicit. The harness retracts only messages it created during the run and
  fails all live rows if any retraction fails; it never dissolves or mutates the input chats. The
  operator remains responsible for disposing those dedicated chats after the run.

Run the fail-closed gate with:

```bash
npm run test:integration:lark:real
```

Load credentials through Keychain or a protected process supervisor before running the command,
and redirect the authenticated receiver's JSON object to stdin. Never place the observation object
or its identifiers in a regular file, command arguments, or shell history.

## Required matrix

The matrix covers standard inbound for DM, group main, and native thread/topic; explicit main-card
create/update targets; reply-to-old-card mapping; ordered ordinary-reply and signed-button
interaction; answer-result correlation; duplicate, obsolete, conflict, and attempt/lease fencing;
real card API and rate-limit classification; initial text acknowledgement; exact 2, 4, and 8 second
Core retry schedule; new text/card fallback mappings; and provisional-to-bound mapping.

For a native thread, the live lane is accepted by Core, the Core database is closed and reopened,
and the claimed `zylos.delivery-command@1.1` is delivered. Its
`native_thread_root_message_id` scopes the thread while
`native_thread_reply_target_message_id` is the only reply API target. The adapter must not use a latest message,
must not use the thread ID as a message ID, and must not fall back to the parent
chat. Text acknowledgement and text/card fallback use the same authoritative target.

Actor and permission checks use the authenticated real event/callback scope. A different actor,
chat, tenant, bot, source, stale signed action, or late/expired answer must fail before Core answer
submission and cannot grant or escalate permission.

## Evidence interpretation

The runner emits one machine-readable line prefixed with
`ZYLOS_LARK_REAL_PLATFORM_EVIDENCE=`. `passed` is possible only when every row reports a real
platform proof. Missing credentials, callback ingress, operator participation, Core SHA, cleanup
authority, or any individual row remains explicit in `missing_prerequisites` or `unrun_cases` with
`release_ready=false`.
