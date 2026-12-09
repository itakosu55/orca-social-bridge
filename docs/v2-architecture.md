# `orca-social-bridge` v2 Architecture Specification

> **Status**: Phase 1 Core Foundation  
> **Scope**: Domain core, Application ports/use-cases, SQLite control-plane schema, physical `0600` secret vault, declarative smart-routing AST, and Thin Trigger YAML digest formatting.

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

1. **Tier 1 — Minimal `.env` Bootstrap**: Only paths and bind/runtime flags (`HOST=127.0.0.1`, `PORT`, `DB_FILE`, `SECRETS_FILE`).
2. **Tier 2 — SQLite Revisioned Non-Secret Config (`v2_config_entries` & `v2_config_revisions`)**:
   - Optimistic concurrency control via `expectedRevision`.
   - Immutable revision snapshots supporting 1-click rollback (`ManageConfigUseCase.rollbackToRevision`).
   - **Safe JSON Export / Import**: Strictly rejects any secret-like keys or values (`whsec_`, `Bearer `, `token`, `password`, `webhook_url`, etc.) so exported configs are safe to version or share.
3. **Tier 3 — Physical `0600` Secret Vault (`FileSecretVault`)**:
   - Stores webhook URLs, Standard Webhooks signing secrets (`whsec_...`), `bridge.token`, and OAuth/session credentials in a dedicated JSON file written atomically via temp-file + `chmod 0o600` + `rename`.
   - Public/UI queries (`listMetadata()`) return only masked previews (`whsec_****abcd`, `updatedAt`, `configured`), never plaintext.

### 6.2 SQLite v2 Control-Plane Tables

All v2 tables (`v2_migrations`, `v2_envelopes`, `v2_config_entries`, `v2_config_revisions`, `v2_storage_policies`, `v2_poller_cursors`, `v2_outbox_batches`, `v2_delivery_events`, `v2_metrics_hourly`) are created idempotently alongside existing v1 `bridge.sqlite` tables (`messages`, `messages_fts`, `coverage_intervals`, etc.) without data loss.

- **Outbox & DLQ**: `v2_outbox_batches` tracks lifecycle (`pending` -> `delivering` -> `delivered` | `dead_letter` | `canceled`) with atomic `claimBatchForDelivery`, exponential backoff retries, and 1-click DLQ replay (`ReplayOutboxBatchUseCase`).
- **Audit & Rollups**: `v2_delivery_events` keeps a 30-day audit trail; `v2_metrics_hourly` aggregates counts and latency sums atomically via `ON CONFLICT DO UPDATE`.
- **Maintenance**: `runStorageMaintenance` enforces per-source `v2_storage_policies` (`full` / `windowed` / `metadata_only`), purges expired `v2_delivery_events`, runs `FTS5 optimize` on `messages_fts` when present, and checkpoints WAL (`PRAGMA wal_checkpoint(TRUNCATE)`).
