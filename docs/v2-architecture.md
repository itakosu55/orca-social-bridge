# `orca-social-bridge` v2 Architecture Specification

> **Status**: Phase 4 Chrome Extension Thin Sensor (`apps/browser-extension`) + Web Management Console (`apps/web-console`) & Unified Daemon Hosting  
> **Scope**: Domain core, Application ports/use-cases, SQLite control-plane schema, physical `0600` secret vault, declarative smart-routing AST, Thin Trigger YAML digest formatting, 4 unified SourceAdapters, Domain Event Bus & PollingScheduler, `/v2/*` HTTP + SSE control plane, Daemon `/mcp` endpoint, `OrcaTopologyInspector`, Local Web Security Middleware, and the React/Vite Web Management Console hosted directly by `bridge-daemon`.

---

## 1. DDD + Hexagonal Layer Boundaries

`orca-social-bridge` v2 separates business invariants from transport, storage, and platform SDKs using a strict inward dependency rule:

```text
  packages/adapters/*       packages/infra-sqlite       apps/* (daemon / web-console / extension)
           \                          |                          /
            \                         |                         /
             +-----------> packages/application <---------------+
                                      |
                                      v
                              packages/domain
```

| Package | Responsibility | Allowed Dependencies |
| --- | --- | --- |
| `@orca-social-bridge/domain` | Pure entities, value objects, aggregates, Zod schema contracts, predicate AST evaluator, `DebounceWindow` state machine, `ThinTriggerDigest` formatter | `zod` only (ZERO Node `fs`/`http`/`sqlite` or platform SDKs) |
| `@orca-social-bridge/application` | Hexagonal ports (inbound/outbound interfaces) and orchestration use cases (`IngestEnvelopeUseCase`, `EvaluateRoutingDryRunUseCase`, `FlushDueOutboxUseCase`, `ReplayOutboxBatchUseCase`, `ManageConfigUseCase`, `RunScheduledPollUseCase`) | `@orca-social-bridge/domain` only |
| `@orca-social-bridge/infra-sqlite` | Concrete SQLite (`node:sqlite`) control-plane repositories, schema migrations, storage maintenance, `0600` `FileSecretVault`, and idempotent `LegacyConfigMigrator` | `@orca-social-bridge/domain`, `@orca-social-bridge/application`, `@orca-social-bridge/core` (coexistence) |
| `packages/adapters/*` & `apps/*` | Source ingestion adapters (`discord`, `google_chat`, `gmail`, `cle`, `slack`, etc.), HTTP server, MCP server, and management console | Application ports + Domain contracts |

---

## 2. `CanonicalEnvelope` & Self-Describing `SourceManifest`

### 2.1 `CanonicalEnvelope`

All source adapters normalize platform-specific payloads into a single `CanonicalEnvelope` before reaching the application layer:

- `source`: Open string union (`'discord' | 'google_chat' | 'gmail' | 'cle' | (string & {})`)
- `itemKey`: Source-unique item identifier for deduplication
- `conversationKey`: Stable thread/room/conversation key (used for grouping and Orca `subject-from=` routing)
- `scope`: `'direct' | 'group_direct' | 'room' | 'broadcast' | 'assignment'`
- `containers`: Ordered hierarchy `Array<{ kind: string; id: string; name?: string }>` unifying Guild/Channel/Thread, Space, Mailbox/Label, Term/Course, and Workspace/Channel
- `sender`: `{ id, displayName, handle?, address?, domain?, kind: 'owner' | 'human' | 'bot' | 'system' }`
- `tags`: String labels, role IDs/names, or content categories
- `signals`: `AttentionSignal[]` (`'direct_message' | 'direct_mention' | 'group_mention' | 'reply_to_owner' | 'urgent' | 'deadline_updated' | 'activity_only'`)
- `content`: `{ rawText, normalizedText, resolvedText?, replyTo?, attachments[] }` (transient signed download URLs are never persisted)
- `traits`: Extensible `Record<string, string | number | boolean | string[]>` declared by the source's `SourceManifest`
- `timestamps`: `{ occurredAt, capturedAt }` (ISO-8601)

### 2.2 `SourceManifest`

Each adapter exposes a self-describing `SourceManifest` so the daemon, routing simulator, and management UI can inspect capabilities and retention defaults without hardcoding platform names:

- `source`, `displayName`, `mode` (`'push' | 'poll' | 'hybrid'`), `authKind`
- `containerKinds`: Ordered container hierarchy supported by the source (e.g., `['guild', 'channel', 'thread']` or `['term', 'course', 'assignment']`)
- `traitDefinitions`: `{ key, label, valueType, optionsSource?, description? }[]`
- `defaultRetentionPolicy`: `{ mode: 'full' }` | `{ mode: 'windowed', retentionDays }` | `{ mode: 'metadata_only' }`

---

## 3. Declarative Predicate AST (`RuleSpecification`) & Smart Routing

Filtering and direct bot routing share a single Zod-validated predicate AST with **zero platform-specific branches** (`if (source === ...)` is strictly forbidden in evaluators).

### 3.1 AST Grammar

- **Combinators**:
  - `{ op: 'all', rules: RuleNode[] }` (logical AND)
  - `{ op: 'any', rules: RuleNode[] }` (logical OR)
  - `{ op: 'not', rule: RuleNode }` (logical NOT)
- **Leaf Predicates**: `{ op, field, value?, caseInsensitive? }`
  - **Operators**: `eq`, `neq`, `in`, `not_in`, `contains`, `prefix`, `glob`, `exists`
  - **Fields**: `source`, `scope`, `containers.id`, `containers.kind`, `containers.name`, `sender.id`, `sender.domain`, `sender.kind`, `tags`, `signals`, `traits.<key>`

### 3.2 Ordered `RoutingTable` & Dry-Run Trace

Rules in a `RoutingTable` are sorted by `priority` descending (ties broken by declaration order). The first matching enabled rule selects a `RoutingAction`:

- `drop`: Discard without delivery (recorded in `v2_delivery_events` as `filtered_drop`)
- `store_only`: Persist in local history for search/context without triggering a webhook
- `deliver`: Enqueue into a `DebounceWindow` targeting `targetBotId` (e.g., `inbox-router`, `community-bot`, `academic-bot`) via `webhookRef`

Every evaluation returns a full `RuleTraceNode` tree (`matched`, `extractedValues`, `expected`, `reason`, `children`) powering the Dry-Run Routing Simulator (`EvaluateRoutingDryRunUseCase`).

Example routing rule (all identifiers generic):

```json
{
  "id": "route-urgent-mail",
  "name": "Route Urgent Direct Mail to Inbox Router",
  "priority": 100,
  "enabled": true,
  "when": {
    "op": "all",
    "rules": [
      { "op": "eq", "field": "source", "value": "gmail" },
      { "op": "in", "field": "signals", "value": ["urgent", "direct_message"] },
      { "op": "neq", "field": "sender.domain", "value": "noreply.example.com", "caseInsensitive": true }
    ]
  },
  "action": {
    "type": "deliver",
    "targetBotId": "inbox-router",
    "webhookRef": "bot:inbox-router",
    "debouncePolicy": { "slidingWindowMs": 0, "maxWaitMs": 0, "immediate": true },
    "deliverHandled": true
  }
}
```

---

## 4. `DebounceWindow` Unified State Machine

`DebounceWindow` consolidates all per-conversation waiting, restart recovery, and reply-state tracking across every source:

- **Sliding Window** (default `30m` / `1,800,000ms`): Each new inbound message pushes `dueAtMs = nowMs + slidingWindowMs`.
- **Max Wait Cap** (default `90m` / `5,400,000ms`): Prevents indefinite starvation during long active threads by clamping `dueAtMs <= firstSeenAtMs + maxWaitMs`.
- **Immediate Bypass**: `immediate: true`, `signals` containing `'urgent'`, or `slidingWindowMs === 0` sets `dueAtMs = nowMs`.
- **Startup Grace** (default `60s` / `60,000ms`): On daemon restart or sleep recovery, restored open batches advance `dueAtMs` to at least `nowMs + startupGraceMs` so reply/reaction prechecks settle before firing.
- **2-Mode Handling Status**:
  - Statuses in precedence order: `owner_replied` > `owner_acknowledged` > `peer_handled` > `informational` > `unreplied`.
  - `requiresReplyDraft` is `true` **only** when `handlingStatus === 'unreplied'`.
  - **Mode 1 (`deliverHandled: false`)**: Owner or peer handling cancels the pending batch (`status = 'canceled'`).
  - **Mode 2 (`deliverHandled: true`)**: Keeps the batch open and delivers it with `handlingStatus` + `requiresReplyDraft: false` so downstream bots maintain situational awareness without proposing reply drafts.

---

## 5. Thin Trigger Hybrid Webhook Payload

Orca webhook automation enforces a 4,096-character prompt budget. `ThinTriggerDigest` replaces verbose JSON message arrays with a minimal JSON outer envelope carrying a compact, YAML-safe `digest`:

```json
{
  "schemaVersion": 2,
  "source": "google_chat",
  "conversationKey": "google_chat:room_alpha:thread_01",
  "targetBotId": "inbox-router",
  "handlingStatus": "unreplied",
  "requiresReplyDraft": true,
  "triggerCount": 1,
  "digest": "source: \"google_chat\"\nconversation: \"google_chat:room_alpha:thread_01\"\nhandling: \"unreplied\"\nrequires_reply_draft: true\n..."
}
```

Design properties:

1. **Top-level JSON keys** (`schemaVersion`, `source`, `conversationKey`, `targetBotId`, `handlingStatus`, `requiresReplyDraft`, `triggerCount`) remain directly addressable in Orca `where=` / `subject-from=` / `pick=` expressions.
2. **YAML Injection Safety**: All untrusted fields (`sender`, `containers`, `text`, `recent_context`) are serialized as double-quoted YAML scalars with control characters stripped, ensuring untrusted newlines, `---`, `#`, or `: ` sequences cannot alter YAML structure.
3. **No Duplication & Empty Field Omission**: Only the best single text representation (`resolvedText ?? normalizedText ?? rawText`) is emitted; empty tags/attachments/context blocks are omitted.
4. **Strict Budget Enforcement (`maxDigestChars = 3600` default)**:
   - Drops oldest `recent_context` lines (`"[HH:mm] Author: preview"`) first.
   - Drops optional metadata extras next if needed.
   - Proportionally truncates oversized trigger text and injects `mcp_hint` instructing the target bot to fetch full thread context on demand via Daemon `/mcp` (`get_message_context` / `get_recent_messages`).

---

## 6. Three-Tier Configuration, Secret Vault & SQLite Control Plane

### 6.1 Three-Tier Separation

1. **Tier 1 — Minimal `.env` Bootstrap**: Only paths and bind/runtime flags (`HOST=127.0.0.1`, `PORT`, `ALLOWED_HOSTS`, `DB_FILE`, `SECRETS_FILE`).
2. **Tier 2 — SQLite Revisioned Non-Secret Config (`v2_config_entries` & `v2_config_revisions`)**:
   - Optimistic concurrency control via `expectedRevision`.
   - Immutable revision snapshots supporting 1-click rollback (`ManageConfigUseCase.rollbackToRevision`).
   - **Safe JSON Export / Import**: Strictly rejects any secret-like keys or values (`whsec_`, `Bearer `, `token`, `password`, `webhook_url`, etc.) so exported configs are safe to version or share.
3. **Tier 3 — Physical `0600` Secret Vault & Auth State (`FileSecretVault` & `data/auth-state.json`)**:
   - `FileSecretVault` (`secrets.json`) stores webhook URLs, Standard Webhooks signing secrets (`whsec_...`), `bridge.token`, and OAuth/session credentials in a dedicated `0600` JSON file written atomically via temp-file + `chmod 0o600` + `rename`. Public/UI queries (`listMetadata()`) return only masked previews (`whsec_****abcd`, `updatedAt`, `configured`), never plaintext.
   - `AuthLifecycleManager` persists active 7-day (`604800s`) session SHA-256 hashes (`tokenHash`, never raw session tokens) and WebAuthn passkey public keys in `data/auth-state.json` (`0600` atomic writes, physically isolated from `bridge.sqlite` so read-only `/mcp` queries and Safe JSON Config Export cannot read or tamper with authentication trust anchors).

### 6.2 SQLite v2 Control-Plane Tables

All v2 tables (`v2_migrations`, `v2_envelopes`, `v2_config_entries`, `v2_config_revisions`, `v2_storage_policies`, `v2_poller_cursors`, `v2_outbox_batches`, `v2_delivery_events`, `v2_metrics_hourly`) are created idempotently alongside existing v1 `bridge.sqlite` tables (`messages`, `messages_fts`, `coverage_intervals`, etc.) without data loss.

- **Outbox & DLQ**: `v2_outbox_batches` tracks lifecycle (`pending` -> `delivering` -> `delivered` | `dead_letter` | `canceled`) with atomic `claimBatchForDelivery`, exponential backoff retries, and 1-click DLQ replay (`ReplayOutboxBatchUseCase`).
- **Audit & Rollups**: `v2_delivery_events` keeps a 30-day audit trail; `v2_metrics_hourly` aggregates counts and latency sums atomically via `ON CONFLICT DO UPDATE`.
- **Maintenance**: `runStorageMaintenance` enforces per-source `v2_storage_policies` (`full` / `windowed` / `metadata_only`), purges expired `v2_delivery_events`, runs `FTS5 optimize` on `messages_fts` when present, and checkpoints WAL (`PRAGMA wal_checkpoint(TRUNCATE)`).

---

## 7. Phase 2 Control-Plane HTTP/SSE APIs & `/mcp` Contract (for Phase 3 Console)

All `/v2/*`, `/v1/extension/heartbeat`, and `/mcp` endpoints enforce the **Local Web Security Middleware**:
- **`Host` Header Allowlist**: By default only `127.0.0.1:<port>`, `localhost:<port>`, and `[::1]:<port>` are accepted; all other hosts return `403 { ok: false, error: "forbidden_host" }` to block DNS rebinding. When `ALLOWED_HOSTS` is configured (e.g. `ALLOWED_HOSTS=my-bridge-host.example.ts.net` for Tailscale Serve HTTPS 443 -> `http://127.0.0.1:48731`), bare entries match `<host>` and `<host>:443` while `<host>:<port>` entries match that explicit port only.
- **Authentication & Passkey Recovery**: Requests accept either `Authorization: Bearer <BRIDGE_TOKEN>` or an `HttpOnly; SameSite=Strict; Path=/; Max-Age=604800` (7-day TTL) session cookie (`osb_session`) issued by `POST /v2/auth/session` or `POST /v2/auth/passkey/login/verify`, persisted across daemon restarts via SHA-256 `tokenHash` in `0600` `auth-state.json`. Proxy headers such as `Tailscale-User-Login` are **never** trusted to bypass authentication. WebAuthn `rpId` and `expectedOrigin` are derived dynamically from the validated `Host` header + HTTPS/localhost scheme (`localhost` -> `http://localhost:<port>`, `ALLOWED_HOSTS` + `X-Forwarded-Proto: https` -> `https://<host>`, while IP literals like `127.0.0.1` disable WebAuthn and offer a 1-click `?ticket=` jump to `http://localhost:<port>`).
- **Reverse-Proxy HTTPS `Secure` Cookie**: When `X-Forwarded-Proto` starts with `https` (or the socket is TLS / `Origin` is `https://` on an allowed host), session `Set-Cookie` headers (and logout cookie clears) include `; Secure`, while plain local `http://127.0.0.1:<port>` omits `; Secure` so local and Tailscale HTTPS sessions coexist seamlessly.
- **CSRF Protection**: Mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) reject `Sec-Fetch-Site: cross-site` with `403`. Cookie-authenticated mutations must provide a matching local `Origin` (`http://127.0.0.1:<port>`, `http://localhost:<port>`, configured `chrome-extension://<id>`), or an HTTPS origin derived from `ALLOWED_HOSTS` (`https://my-bridge-host.example.ts.net`). CORS (`Access-Control-Allow-Origin`) is never relaxed for web origins.

### 7.1 Auth & Extension Heartbeat
| Endpoint | Method | Request / Query | Response |
| --- | --- | --- | --- |
| `/v2/auth/status`, `/v2/auth/session` | `GET` | Host-checked | `{ ok: true, authenticated: boolean, method: 'bearer' \| 'session' \| 'none', authMethod?, expiresAt?, passkeySupportedHost, rpId, passkeyAvailable, passkeyCountForHost, suggestedLocalUrl? }` |
| `/v2/auth/session`, `/v2/auth/login`, `/v2/auth/ticket-exchange` | `POST` | `{ token }` or `{ ticket }` | Sets `osb_session` cookie; returns `{ ok: true, authenticated: true, method, authMethod, expiresAt }` |
| `/v2/auth/passkey/login/options` | `POST` | Public, CSRF Origin checked | Single-use 120s `generateAuthenticationOptions` (`challengeId`, `options`) for current `rpId` |
| `/v2/auth/passkey/login/verify` | `POST` | `{ challengeId, response }` (429 rate-limited) | Verifies assertion (`userVerification: 'required'`), persists updated counter, sets 7-day `osb_session` cookie |
| `/v2/auth/passkeys` | `GET` | Auth required | Lists registered passkeys across all RP IDs (never returning raw `publicKey`) |
| `/v2/auth/passkey/register/options` | `POST` | Auth + CSRF Origin required | Single-use 120s `generateRegistrationOptions` (`{ challengeId, options }`) |
| `/v2/auth/passkey/register/verify` | `POST` | `{ challengeId, response, label? }` | Verifies attestation, persists passkey in `0600` `auth-state.json` |
| `/v2/auth/passkeys/:id` | `DELETE` | Auth + CSRF Origin required | Revokes and removes passkey from `auth-state.json` |
| `/v2/auth/localhost-ticket` | `POST` | Auth + CSRF Origin required | Mints 1-click `http://localhost:<port>/?ticket=...` URL for `127.0.0.1` -> `localhost` upgrade |
| `/v2/auth/ticket` | `POST` | Bearer / Session | Mints a short-lived single-use ticket `{ ok: true, ticket, expiresAt }` for `pnpm ui` |
| `/v2/auth/logout` | `POST` | Cookie / Origin | Clears `osb_session` cookie and removes `tokenHash` from `auth-state.json`; `{ ok: true, authenticated: false }` |
| `/v2/auth/providers` | `GET` | — | Masked/safe auth provider summary (`bridgeToken`, `google_chat`, `gmail`, `cle` 30-day MFA countdown) |
| `/v2/auth/cle/launch`, `/v2/pollers/cle/reauth` | `POST` | — | Concurrency-locked (`409` if running) headed CLE MFA browser launcher (`202` + SSE progress) |
| `/v2/auth/google/:service/reauth` | `POST` | — | Concurrency-locked local PKCE OAuth flow returning `authUrl` (`google_chat` \| `gmail`) |
| `/v2/auth/google/:service/credentials` | `PUT` | Client JSON | Stores OAuth Client ID/Secret into `0600` `FileSecretVault` (Write-Only) |
| `/v1/extension/heartbeat`, `/v2/extension/heartbeat` | `POST` | `{ extensionVersion, autoAttachEnabled, tabs: [{ tabId, url, cdpAttached, gatewayReady, guildCount }], decodeErrors, queueDepth }` | `{ ok: true, status }` (computes 4-stage status: `disconnected` \| `no_target_tab` \| `cdp_detached` \| `gateway_ready`, default 45s staleness) |
| `/v2/extension/status` | `GET` | — | `{ ok: true, status }` |

### 7.2 Manifests, Smart Routing, Webhooks & Outbox
| Endpoint | Method | Request / Query | Response |
| --- | --- | --- | --- |
| `/v2/manifests` | `GET` | — | `{ ok: true, manifests: SourceManifest[], observedEntities: { spaces, channels, roles, cleCourses, tags } }` |
| `/v2/routing/rules` | `GET` | — | `{ ok: true, revisionId, routingTable }` |
| `/v2/routing/rules` | `PUT` | `{ routingTable, expectedRevision?, summary? }` | `{ ok: true, revisionId, routingTable }` (`409` on revision conflict) |
| `/v2/routing/dry-run` | `POST` | `{ envelope? \| (source, itemKey), routingTable?, recentContextLimit?, maxDigestChars? }` | `{ ok: true, envelope, decision, matchedRule, targetBotId, debouncePolicy, evaluationTrace, previewPayload }` |
| `/v2/webhooks` | `GET` | — | `{ ok: true, webhooks: [{ botId, webhookRef, optedIn, urlConfigured, maskedUrl, secretConfigured, maskedSecret, updatedAt, lastTestResult }], optIn: { explicit, optInBotIds } }` |
| `/v2/webhooks/:botId/opt-in` | `PUT` | `{ optedIn: boolean, expectedRevision? }` | Updates `orca.webhook_bots` opt-in list in revisioned SQLite config (`ManageConfigUseCase`) |
| `/v2/webhooks/:botId` | `PUT` | `{ url?, signingSecret? }` | Updates `FileSecretVault` (`0600`), returns masked metadata only |
| `/v2/webhooks/:botId/test` | `POST` | — | Sends signed Standard Webhooks test ping; returns `{ botId, ok, statusCode, latencyMs, testedAt, error? }` |
| `/v2/outbox` | `GET` | `?status=...&limit=100` | `{ ok: true, batches, counts: { pending, delivering, delivered, dead_letter, canceled } }` |
| `/v2/outbox/:batchId/flush` | `POST` | — | Immediate flush of a `pending` batch (`{ ok: true, result }`) |
| `/v2/outbox/:batchId/cancel` | `POST` | — | Cancels a `pending` batch (`{ ok: true, batch }`) |
| `/v2/outbox/:batchId/replay` | `POST` | `{ flushImmediately?: boolean }` (default `true`) | 1-click DLQ/canceled replay (`{ ok: true, batchId, status, flushOutcome? }`) |
| `/v2/outbox/replay-batch` | `POST` | `{ batchIds: string[], flushImmediately?: boolean }` | Batch replay for multiple DLQ/canceled items |
| `/v2/messages/recent` | `GET` | `?source=...&limit=25` | Recent `CanonicalEnvelope` samples for Dry-Run Simulator picker |

### 7.3 Revisioned Config, Secrets, Pollers, Telemetry, Topology & SSE
| Endpoint | Method | Request / Query | Response |
| --- | --- | --- | --- |
| `/v2/config` | `GET` / `PUT` | `{ expectedRevision?, patch?, replaceEntries?, removeKeys?, summary? }` | `{ ok: true, revisionId, entries }` / `{ ok: true, revision }` |
| `/v2/config/revisions` | `GET` | `?limit=50` | `{ ok: true, revisions }` |
| `/v2/config/rollback` | `POST` | `{ targetRevisionId, expectedRevision?, summary? }` | `{ ok: true, revision }` |
| `/v2/config/export` | `GET` | — | Secret-free Safe JSON export payload |
| `/v2/config/import` | `POST` | Safe JSON payload | `{ ok: true, revision }` (`400` if any secret-like key/value is present) |
| `/v2/secrets` | `GET` | — | `{ ok: true, secrets: SecretMetadata[] }` (masked only) |
| `/v2/secrets/:key` | `PUT` | `{ value }` | `{ ok: true, secret: SecretMetadata }` (masked) |
| `/v2/storage/policies` | `GET` | — | Effective per-source `StorageRetentionPolicy` list + SQLite DB/WAL/FTS5 stats |
| `/v2/storage/policies/:source` | `PUT` | `StorageRetentionPolicy` | Updates retention policy (`full` \| `windowed` \| `metadata_only`) |
| `/v2/storage/maintenance` | `POST` | `{ optimizeFts?, walCheckpoint? }` | Runs `runStorageMaintenance` (retention purge, FTS5 optimize, WAL checkpoint) |
| `/v2/pollers` | `GET` | — | `{ ok: true, pollers: PollerRuntimeState[] }` |
| `/v2/pollers/:source/trigger` | `POST` | `{ force?: boolean }` | `{ ok: true, result, poller }` |
| `/v2/metrics` | `GET` | `?hours=24&pipeline=...&metric=...` | `{ ok: true, hours, fromBucketHour, toBucketHour, metrics }` |
| `/v2/audit-events` | `GET` | `?source=...&targetBotId=...&eventType=...&limit=100` | `{ ok: true, count, events }` |
| `/v2/mcp/clients` | `GET` | — | `{ ok: true, clients: McpClientTelemetryRecord[] }` |
| `/v2/topology` | `GET` | `?refresh=1` | `{ ok: true, inspectedAt, cached, nodes, edges, warnings, webhookOptIn, extension, pollers, mcpClients, orca, agent }` |
| `/v2/stream` | `GET` | SSE (`text/event-stream`) | Typed SSE events: `topology`, `outbox`, `poller`, `extension`, `metrics`, `config` + `: heartbeat` |

### 7.4 Daemon-Hosted `/mcp` Endpoint & Thin CLI Proxy
- **`POST /mcp`** (with `?bot=<botId>` or `X-Orca-Bot: <botId>`): Handles MCP JSON-RPC 2.0 (`initialize`, `notifications/initialized` -> `202`, `ping`, `tools/list`, `tools/call`) directly over HTTP, recording per-bot/per-tool calls, errors, latency (`sum_latency_ms`), and `lastCalledAt` in `v2_metrics_hourly` (`pipeline: 'mcp'`) and `GET /v2/mcp/clients`.
- **Thin CLI Proxy (`packages/orca-sink/src/mcp-cli.ts`)**: Accepts `--bot <botId>` (or `ORCA_BOT_NAME` env) and forwards stdio JSON-RPC to `POST http://127.0.0.1:48731/mcp?bot=<botId>` when `BRIDGE_TOKEN` is resolved, falling back cleanly to local read-only SQLite when the Daemon is unreachable.

---

## 8. Phase 3 Web Management Console (`apps/web-console`) & Unified Daemon Hosting

### 8.1 Unified Static Hosting & One-Time Ticket Flow (`pnpm ui`)
- `apps/web-console` builds a React 19 + Vite + Tailwind CSS + shadcn/ui-architecture SPA into `apps/web-console/dist`.
- `bridge-daemon` (`StaticSpaHandler` in `packages/bridge-daemon/src/v2/static-spa-handler.ts`) serves `/`, `/assets/*`, `/favicon.svg`, and HTML5 client routes (`/routing`, `/config`, `/metrics`) directly on the same `127.0.0.1:<port>` listener, enforcing:
  - Loopback-only `Host` header allowlist (`403 forbidden_host` on DNS rebinding attempts).
  - Strict `Content-Security-Policy` (`default-src 'self'; frame-ancestors 'none'`), `X-Frame-Options: DENY`, and `X-Content-Type-Options: nosniff`.
  - Unauthenticated access to the static SPA shell so the Login Gate renders cleanly, while keeping all `/v2/*` control endpoints and `/v2/stream` protected by `osb_session` (`HttpOnly; SameSite=Strict`) or `Authorization: Bearer <BRIDGE_TOKEN>`.
- **`pnpm ui` & Tailscale Serve Remote Access (`packages/bridge-daemon/src/ui-cli.ts`)**:
  - `pnpm ui` resolves the local `BRIDGE_TOKEN` (`.env`, `data/secrets.json`, or `data/bridge-token.local`), mints a single-use ticket via `POST http://127.0.0.1:<port>/v2/auth/ticket`, prints `http://localhost:<port>/?ticket=<ticket>` (so WebAuthn Passkey registration & recovery work out of the box), and opens the browser (unless `--no-open` / `--print-only` is passed).
  - `pnpm ui -- --tailscale` (or `pnpm ui:tailscale` / `--remote` / `--host <hostname[:port]>`) mints the one-time ticket locally and prints `https://my-bridge-host.example.ts.net/?ticket=<ticket>` (defaulting to print-only unless `--open` is passed), allowing remote devices on the Tailnet to access the Console via `tailscale serve --bg http://127.0.0.1:48731` while `bridge-daemon` stays bound strictly to `127.0.0.1`.
  - SSE `/v2/stream` emits `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no` to prevent proxy buffering.
- On startup, the SPA exchanges `?ticket=...` via `POST /v2/auth/session` (setting the `HttpOnly; SameSite=Strict` cookie) and immediately strips `?ticket=...` from the browser URL via `window.history.replaceState`.

### 8.2 Live SSE Sync & 4 Console Views
Once authenticated, `apps/web-console` opens `EventSource('/v2/stream', { withCredentials: true })` and automatically invalidates `@tanstack/react-query` caches on `topology`, `outbox`, `poller`, `extension`, `metrics`, and `config` events:

1. **Topology & Live Connection Status (`トポロジ & 接続状況`)**:
   - Interactive `@xyflow/react` graph (and mobile-default Card List View) covering Sources (Discord Extension 4-stage heartbeat, Google Chat poller, Gmail poller with `source.sync_requested` trigger edge to CLE, CLE 30-day MFA countdown), Daemon Core (`Smart Router & Outbox`, `Daemon /mcp & SQLite`), Opted-in / Candidate / Rule-referenced Orca Bots (hiding unrelated non-opted-in bots by default behind a **"対象外 Bot も表示"** toggle, with opt-in-aware Drift Diagnostics), and AI Agent MCP paths.
   - Responsive `Sheet` inspector drawer (with 1-click opt-in action for candidate/excluded bots) + Pending Outbox / Debounce queue table with 1-click **Flush Now** and **Cancel**.
2. **Smart Routing & Webhook Management (`スマートルーティング & Webhook 管理`)**:
   - Recursive `RuleSpecification` AST builder dynamically generated from `GET /v2/manifests` (`SourceManifest` fields, `traitDefinitions`, and `observedEntities`) with priority reordering, raw AST JSON tab, and warnings when targeting non-opted-in bots.
   - Dry-Run Routing Simulator (`POST /v2/routing/dry-run`) with sample envelope picker (`GET /v2/messages/recent`), step-by-step `RuleTraceNode` evaluation tree, Thin Trigger YAML preview, and character budget meter (`3,600` safe target vs `4,096` hard limit).
   - Per-Bot Webhook Opt-in (`orca.webhook_bots` in revisioned SQLite config, auto-inheriting legacy Vault/routing targets on first upgrade while preserving explicit empty selections), Write-Only Webhook Vault editor, and 1-click signed ping (`POST /v2/webhooks/:botId/test`).
3. **Unified Settings & Auth Lifecycle (`設定・認証一元管理`)**:
   - `react-hook-form` + `zod` forms for source polling intervals, debounce timings, and filter settings (`PUT /v2/config`), per-source SQLite FTS5 retention policies (`full` / `windowed` / `metadata_only`) with manual FTS5 optimize & WAL checkpoint (`POST /v2/storage/maintenance`).
   - Write-Only Secret Vault rotation (`PUT /v2/secrets/:key`), Google Chat / Gmail OAuth re-authorization (`POST /v2/auth/google/:service/reauth`), concurrency-locked headed CLE MFA browser launcher (`POST /v2/auth/cle/launch`), Safe JSON Export/Import, and 1-click Revision Rollback.
4. **Metrics, Audit Log & DLQ (`統計・監査ログ`)**:
   - `Recharts` 24h / 7d hourly pipeline traffic & Daemon `/mcp` per-bot latency charts (`GET /v2/metrics`).
   - Dead-Letter Queue (`dead_letter` batches) with single and batch 1-click Replay (`POST /v2/outbox/:id/replay`, `POST /v2/outbox/replay-batch`).
   - Searchable, sortable `@tanstack/react-table` Audit Log (`GET /v2/audit-events`) with event detail drawer.

---

## 9. Phase 4 Chrome Extension Thin Sensor (`apps/browser-extension`)

### 9.1 Thin Sensor Architecture & 15-Second Heartbeat
- `apps/browser-extension` focuses strictly on local browser-side sensing (Discord passive CDP WebSocket/REST capture, auto-attach/auto-reload, local tab backfill navigation) while delegating routing, filter rules, webhooks, Vault secrets, retention policies, and OAuth/MFA lifecycle to the Daemon Web Management Console (`apps/web-console`).
- **Heartbeat Cadence & MV3 Resilience** (`apps/browser-extension/src/shared/heartbeat.ts`):
  - Emits `POST /v1/extension/heartbeat` every **15 seconds** (`setInterval(..., 15_000)`) while the MV3 Service Worker is awake.
  - Registers a `chrome.alarms` fallback (`periodInMinutes: 0.5`, requiring `"alarms"` permission in `manifest.json`) so suspended service workers still report sensor health periodically.
  - Sends an **immediate heartbeat** on key lifecycle/state transitions (`onInstalled`, `onStartup`, `sw_init`, `attach` success/failure, `detach`, `chrome.debugger.onDetach`, Discord Gateway socket open/READY/close, Discord tab open/navigate/remove, auto-attach toggle, and bridge settings save/health check).
- **4-Stage Status Model** (`ExtensionHeartbeatTracker` in `packages/bridge-daemon/src/adapters/extension-heartbeat.ts`):
  - `no_target_tab`: No open `https://discord.com/*` (or PTB/Canary) tab exists.
  - `cdp_detached`: Target Discord tab exists, not yet capturing Gateway frames (carries `detachReason` such as `manual_detach`, `canceled_by_user`, `auto_attach_disabled`, `attaching`, or `awaiting_gateway`).
  - `gateway_ready`: Attached via `chrome.debugger` with an open/active Discord Gateway socket.
  - `disconnected`: Automatic daemon-side fallback when heartbeats are unseen beyond `EXTENSION_HEARTBEAT_STALENESS_MS` (default `45,000ms`), broadcasting an `extension` SSE event on `/v2/stream` and updating Screen 1 (`TopologyScreen.tsx`) in real time.

### 9.2 Extension ↔ Daemon CORS & 1-Click Ticket-Authenticated Console Deep-Link
- `LocalWebSecurityMiddleware` and `V2HttpRouter` accept `chrome-extension://*` origins on Bearer/`x-bridge-token`-authenticated `/v1/extension/heartbeat`, `/v2/extension/heartbeat`, and `/v2/auth/ticket` requests (including `OPTIONS` preflight with exact `Origin` reflection, never wildcard `*`).
- **1-Click Web Console Launcher** (`apps/browser-extension/src/shared/console-launcher.ts`):
  - Extension `sidepanel`, `options`, and `coverage` pages expose a **"管理コンソールで一元管理を開く"** launcher and deep-link shortcuts (`topology` `/`, `routing` `/routing`, `config` `/config`, `metrics` `/metrics`).
  - When `BRIDGE_TOKEN` is configured, `OPEN_WEB_CONSOLE` calls `POST <daemonUrl>/v2/auth/ticket` (keeping background API calls on `http://127.0.0.1:<port>`) and normalizes the opened browser tab URL onto `http://localhost:<port>/<view>?ticket=<ticket>` for zero-prompt `HttpOnly; SameSite=Strict` cookie login on the WebAuthn-capable `localhost` origin; when offline or unconfigured, it falls back cleanly to `http://localhost:<port>/<view>`.
- Legacy `filters.local.json` editing in `options.html` is collapsed under a deprecated compatibility toggle (`#legacy-filters-details`) with direct guidance to the Web Management Console.
