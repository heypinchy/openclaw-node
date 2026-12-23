# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## 0.16.0 — 2026-12-23

### Added

- **`maxReconnectDelayMs` option.** The longest wait between two reconnect attempts. The wait doubles up to this value, so it is also how late a client can notice that a restarted Gateway is back. The default stays 30000 ms. A lower cap also uses up `maxReconnectAttempts` sooner, so raise that or use `Infinity` to keep retrying as long.

## 0.15.1 — 2026-12-12

Same code as 0.15.0, which never reached npm: its publish run failed on an expired token and left a provenance entry behind that blocked a second attempt. Use 0.15.1.

## 0.15.0 — 2026-12-03

### Added

- **`caps` option.** The capabilities the client announces in the connect handshake, for example `["tool-events"]`. The default stays an empty list.

### Fixed

- **A lost connection reconnects once on Node 24.** Node 24's WebSocket fires `error` and then `close` for a connection that fails or is cut, and the client reconnected on each. A Gateway that died left two connections behind, the next time four, and every event was delivered once per connection. A connection now ends once: a refused connection uses one reconnect attempt and emits `error`, and a connection that breaks once it is open emits `disconnected` and no `error`.
- **`disconnect()` and `connect()` in a row leave one connection.** The old socket's late end reconnected a second time beside the new connection and reset its state. `disconnect()` now also rejects requests that are still unanswered at once.
- **A throwing or missing `error` listener no longer keeps `connect()` pending** or stops the reconnect after a refused connection.
- **`disconnect()` cancels a reconnect that is already scheduled.** It used to connect again once its backoff had passed.
- **Turns stay separated with newer Gateways.** OpenClaw sends the cumulative `text` only on the first frame of each assistant message. The client lost track of what it had seen, so no `done` chunk marked the boundary after a tool call and the next turn's text ran into the previous one.
- **The `ws` fallback works on Node 20.** From the ESM build `ws` was never found, and from the CommonJS build `connect()` never settled, because sending read the missing global `WebSocket`.

### Security

- **The `ws` fallback requires 8.23.0 or newer**, which fixes a memory exhaustion through unbounded automatic pong responses ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)).

## 0.14.0 — 2026-07-22

### Added

- **Tool results now reach consumers.** The streaming `chat()` generator now emits a `tool_result` chunk for the current Gateway's tool-result event shape (`stream:"tool", phase:"result"`, with the tool in `name` and the payload in `result`). Previously the tool handler only recognized the older `phase:"end"`/`output` shape — which the current Gateway does not send — so `tool_result` chunks were never produced and all tool output was invisible to consumers. Both shapes are now supported, and the tool name is read from `name` (falling back to the legacy `tool` field). The chunk text is the tool's actual text output (the `content[].text` items of `toTranscriptToolResult` joined with newlines), preserving literal quotes so structured markers a plugin writes into its output survive to the consumer. Exposes a `toolResultText(payload)` helper for the same normalization. (heypinchy/pinchy#703)

## 0.13.1 — 2026-07-02

### Fixed

- **A device-identity persist failure no longer kills the client.** `loadOrCreateDeviceIdentity` ran its create-and-persist block outside the try/catch, so any filesystem error while writing the identity file — EACCES after a root backup-restore or root `docker exec`, ENOSPC on first boot, EROFS on hardened mounts — threw straight out of the `OpenClawClient` constructor. Callers constructing the client inside an async startup block saw only an `unhandledRejection`: the client was never created, `autoReconnect` never armed, and the process kept running with no gateway connection at all (took down Pinchy staging on 2026-07-02). Persistence is now best-effort: on failure the client continues with an ephemeral in-memory identity and emits a `DeviceIdentityPersistWarning` naming the path, the error, and the consequence (re-pair on every restart until the path is writable). The identity is generated once per process, so reconnects within the same process keep presenting the same approved device. (#38)

## 0.13.0 — 2026-06-16

### Added

Liveness RPC wrappers for the chat-liveness redesign (#32):

- `agentWait(runId, { timeoutMs? })` — wraps `agent.wait`, the gateway's authoritative run-liveness oracle (`AgentWaitResult`).
- `sessions.describe(key, { agentId? })` — wraps `sessions.describe` (`SessionDescribeResult`).
- `sessions.subscribeMessages(key, handler, { agentId? })` — subscribes to a session's live event stream (assistant deltas, transcript snapshots, lifecycle), returns `{ unsubscribe }`. Canonical-key-safe filtering, listener registered before subscribe, best-effort teardown.

### Notes

- Additive, no breaking changes.

## 0.12.1 — 2026-06-03

### Fixed

- **In-flight requests now reject immediately when the connection drops**, instead of stalling until the 30 s request timeout. When the Gateway restarts (e.g. its first-time secrets-bootstrap restart) while a `config.get`/`config.apply` (or any other RPC) is awaiting its response, the WebSocket closes with the request still pending. Previously that request was orphaned and only failed after the 30 s timeout; across a storm of config pushes those stalls compounded so a freshly-created agent's config could fail to reach OpenClaw's runtime within the caller's retry budget, leaving chat dispatch stuck on `unknown agent id` (root cause of the Pinchy dispatch-probe E2E flake, [heypinchy/pinchy#464](https://github.com/heypinchy/pinchy/issues/464)). Both the `close` and the `error` handlers now reject every pending request with an error whose message contains `Not connected to OpenClaw Gateway`, so callers recognize a disconnect and retry the moment the Gateway is back rather than stalling 30 s.

## 0.12.0 — 2026-06-03

### Added

- `client.agents.list()` wraps the Gateway's `agents.list` RPC and returns the **runtime** agent list (`{ defaultId, mainKey, scope, agents: [{ id, name, identity, … }] }`). The Gateway derives this from the same `getRuntimeConfig()` view its chat-dispatch handler checks before accepting a message, so it is the authoritative readiness signal: once an agent `id` appears here, a `chat`/`agent` dispatch for that id will not be rejected with `unknown agent id`. This is distinct from `config.get()`, which reads the config FILE and can lead the applied runtime by seconds-to-minutes while a write propagates — the root of the freshly-created-agent dispatch race in Pinchy's E2E suite (see [heypinchy/pinchy#464](https://github.com/heypinchy/pinchy/issues/464)). Polling/deadline policy intentionally lives in the consumer, not here.
- New exported types `AgentsListResult`, `AgentSummary`, `AgentIdentity`.

### Notes

- Wire protocol unchanged (protocol v4). Compatible with the same Gateway versions as 0.11.0 (OC ≥ 2026.5.12); `agents.list` is advertised by OC 2026.5.28. Consumers can guard with `client.hasMethod("agents.list")` before calling on older Gateways.

## 0.11.0 — 2026-05-27

### Added

- Every `ChatChunk` variant now carries the Gateway-correlated `runId`. The Gateway already tags every event payload with `runId` and openclaw-node has been filtering on it internally since 0.x; this release forwards it to consumers so they can route mid-stream events to a server-side run record across a disconnect+reconnect (e.g. Pinchy's Tier 2 streaming-resume work — see [heypinchy/pinchy#310](https://github.com/heypinchy/pinchy/issues/310)).

### Changed

- **BREAKING (TypeScript only):** `ChatChunk` is a discriminated union with a new required `runId: string` field on every variant. The change is purely additive at runtime (no chunk shape changed semantics), but any code that constructs `ChatChunk` literals — e.g. mocks, tests, or middleware — will need to add `runId`. Real consumers that only read chunks from `client.chat()` need no code changes other than picking up the new typings.
- `userMessagePersisted` chunk: gains `runId: string` next to its existing `clientMessageId`, `sessionKey`, `persistedAt` fields.

### Notes

- Wire protocol unchanged. Compatible with the same Gateway versions as 0.10.0 (OC ≥ 2026.5.12).
- For runs that error before the Gateway sends an `accepted` response, openclaw-node falls back to `runId === requestId` (which is the Gateway's own contract for fresh runs).

## 0.10.0 — 2026-05-20

### Changed

- **BREAKING:** advertise Gateway protocol v4 (`minProtocol`/`maxProtocol` = 4) in the connect frame. OC 2026.5.12 raised the minimum required client protocol from 3 to 4 (PR #80725, "require v4 clients and stream explicit `deltaText`/`replace` frames"). Gateways at 2026.5.12+ close v3 clients with code 1002 (`protocol mismatch ... min=3 max=3 expected=4 probeMin=4`) before the handshake completes. This release moves openclaw-node to v4 so it can connect to current Gateway releases.

### Security

- Bump `ws` dependency range to `^8.20.1` to pick up the patched release for [GHSA-58qx-3vcg-4xpx](https://github.com/advisories/GHSA-58qx-3vcg-4xpx) (uninitialized memory disclosure in `ws` <8.20.1).

### Notes

- Wire-level chat streaming compatibility is unchanged: OC 2026.5.18 still broadcasts the legacy `event: "agent"` payload (`stream: "assistant"`, `data.delta` / `data.text`) alongside the new `event: "chat"` v4 payload, so the existing assistant-text chunk handler keeps working.
- This release is **not** compatible with OC < 2026.5.12 (older Gateways validate `min`/`max` against PROTOCOL_VERSION = 3 and will reject v4 clients with the same mismatch error in the opposite direction). Stay on `openclaw-node@0.9.0` if you need to keep talking to OC ≤ 2026.5.7.

## 0.9.0 — 2026-05-11

### Added

- `ChatOptions.provider` / `ChatOptions.model` overrides forwarded to the Gateway's `agent` RPC. When set together, the Gateway's vision-capability check resolves against the explicit pair instead of falling back to its default model. Set both fields to work around the Gateway issue where `resolveSessionModelRef(cfg, entry, undefined)` discards `agentId` inside the `agent` RPC handler, which makes image attachments fail with `UnsupportedAttachmentError: active model does not accept image inputs` even on vision-capable per-agent models.

### Notes

- Backwards-compatible: omitting both fields preserves the existing behavior.
- Forward-compatible with a future Gateway-side fix that honours `agentId` directly.

## 0.8.0 — 2026-05-05

### Added

- `pairingRequired` event surfaces OC 4.29+ pairing-required close reasons (close code 1008, reason `pairing required: <reason> (requestId: <id>)`). Consumers can drive an external approval flow (e.g. via `openclaw devices approve <requestId>` from inside the gateway container) and rely on auto-reconnect to recover.
- `parsePairingRequiredReason()` exported helper for parsing close-reason strings.
- `PairingRequiredEvent` type exported from package root.
- `pairingRequired` added to `ClientEventMap` (type-level documentation for `.on()` consumers).

### Notes

- No behavioral change for already-paired devices or for setups that approve pairings out-of-band.
- This event surfaces the condition that previously caused infinite reconnect loops with no diagnostic.

## [0.7.0] - 2026-04-28

### Removed

- **BREAKING:** `continueLastTurn({ sessionKey })` is gone. The method was designed to send an agent request without a `message` field so the Gateway would re-run from existing session history, but OpenClaw's `AgentParamsSchema` requires `message: NonEmptyString` — so the call was rejected by every recent gateway version. The supported pattern for retry is to resend the user's last message via `chat()`; that's what the gateway's protocol was always designed for.

## [0.6.0] - 2026-04-28

### Added

- `agent_start` and `agent_end` chunk types on `ChatChunk` — emitted on lifecycle phase transitions so consumers can render turn boundaries.
- Lifecycle errors are now surfaced as `{ type: "error" }` chunks, deduped against res-error to avoid double-reporting.

## [0.5.0] - 2026-04-23

### Added

- `clientMessageId` option on `chat()` — when provided, yields a `userMessagePersisted` chunk after the Gateway acknowledges receipt of the user message (before the first assistant chunk). Useful for delivery-status tracking.
- `continueLastTurn({ sessionKey })` method — re-triggers the assistant response for the last user message in the session without appending a new user message. Useful for retry flows.

### Fixed

- All test files now use isolated `tmpDir` for device identity (previously relied on `~/.openclaw` which fails in sandboxed environments)

## [0.4.0] - 2025-04-08

### Added

- Persist per-device token from `hello-ok` and use on reconnect for session continuity
