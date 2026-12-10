import type { DatabaseSync } from 'node:sqlite';
import {
  BOT_DIRECTORY_CONFIG_KEY,
  canonicalizeRoutingTable,
  extractDeliverTargetsFromRoutingTable,
  extractOrcaHookIdFromUrl,
  isUuidString,
  mergeBotDirectoryEntries,
  parseBotDirectoryConfig,
  parseRoutingTable,
  parseWebhookBotOptInConfig,
  parseWebhookTargetsConfig,
  WEBHOOK_BOTS_CONFIG_KEY,
  WEBHOOK_TARGETS_CONFIG_KEY,
  type BotDirectoryEntry,
  type RoutingTable,
  type WebhookTargetBinding,
} from '@orca-social-bridge/domain';
import {
  FileSecretVault,
  webhookSigningSecretKey,
  webhookUrlSecretKey,
} from './file-secret-vault.js';
import { SqliteConfigRepository } from './repositories.js';

export const BOT_ID_CANONICAL_MIGRATION_NAME = 'bot_id_canonical_v1' as const;

export interface DiscoveredOrcaWebhookHook {
  hookId: string;
  automationId?: string;
  automationName?: string;
}

export interface DiscoveredOrcaBot {
  id: string;
  name: string;
  status?: string;
  folderSlug?: string;
  hooks: DiscoveredOrcaWebhookHook[];
}

export interface BotIdMigrationDeps {
  db: DatabaseSync;
  secretVault: FileSecretVault;
  discoveredBots: ReadonlyArray<DiscoveredOrcaBot>;
  orcaCliAvailable: boolean;
  partialDiscovery?: boolean;
  nowMs?: () => number;
}

export interface BotIdMigrationResult {
  applied: boolean;
  alreadyMigrated: boolean;
  deferredReason?: string;
  unresolvedRefs: string[];
  migratedBotMappings: Record<string, string>;
  migratedWebhookRefs: Record<string, string>;
  updatedOutboxBatches: number;
  updatedDeliveryEvents: number;
  mergedMetricRows: number;
  revisionId: number | null;
}

function normalizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Fast local check to determine whether the database or secret vault contains any
 * webhook secrets, routing targets, opt-in lists, or telemetry that may need
 * Orca Bot ID canonicalization. Avoids spawning Orca CLI subprocesses on fresh/empty DBs.
 */
export function hasLegacyBotReferences(
  db: DatabaseSync,
  secretVault: FileSecretVault,
): boolean {
  for (const meta of secretVault.listMetadata()) {
    if (meta.configured && /^webhook\.(.+)\.(url|signingSecret)$/.test(meta.key)) {
      return true;
    }
  }
  const configRepo = new SqliteConfigRepository(db);
  const routingRaw = configRepo.getEntry<unknown>('routing.table');
  if (routingRaw !== null && routingRaw !== undefined) {
    try {
      const table = parseRoutingTable(routingRaw);
      if (table.rules.length > 0 || table.defaultAction.type === 'deliver') {
        return true;
      }
    } catch {
      return true;
    }
  }
  const optInRaw = configRepo.getEntry<unknown>(WEBHOOK_BOTS_CONFIG_KEY);
  if (optInRaw !== null && optInRaw !== undefined) {
    try {
      const optIn = parseWebhookBotOptInConfig(optInRaw);
      if (optIn.optInBotIds.length > 0) {
        return true;
      }
    } catch {
      return true;
    }
  }
  if (db.prepare('SELECT 1 FROM v2_outbox_batches LIMIT 1').get()) return true;
  if (db.prepare('SELECT 1 FROM v2_delivery_events LIMIT 1').get()) return true;
  if (db.prepare('SELECT 1 FROM v2_metrics_hourly LIMIT 1').get()) return true;
  return false;
}

/**
 * Idempotent migration (`bot_id_canonical_v1`) that converts mutable Bot display names
 * in `routing.table`, `orca.webhook_bots`, `secrets.json`, `v2_outbox_batches`,
 * `v2_delivery_events`, and `v2_metrics_hourly` into immutable Orca Bot UUIDs and
 * `wh_<hookId>` / canonical `webhookRef`s, while initializing `orca.bot_directory`.
 */
export function migrateToCanonicalBotIds(deps: BotIdMigrationDeps): BotIdMigrationResult {
  const existing = deps.db
    .prepare('SELECT name FROM v2_migrations WHERE name = ?')
    .get(BOT_ID_CANONICAL_MIGRATION_NAME) as { name: string } | undefined;

  if (existing) {
    return {
      applied: false,
      alreadyMigrated: true,
      unresolvedRefs: [],
      migratedBotMappings: {},
      migratedWebhookRefs: {},
      updatedOutboxBatches: 0,
      updatedDeliveryEvents: 0,
      mergedMetricRows: 0,
      revisionId: null,
    };
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const configRepo = new SqliteConfigRepository(deps.db);
  const snap = configRepo.getSnapshot();
  const nextEntries: Record<string, unknown> = structuredClone(snap.entries);

  // Build lookup indices from discovered Orca bots & webhooks (never hardcoding personal bot names)
  const botById = new Map<string, DiscoveredOrcaBot>();
  const hookIdToBot = new Map<
    string,
    { botId: string; hookId: string; automationId?: string; automationName?: string }
  >();
  for (const bot of deps.discoveredBots) {
    const cleanId = bot.id.trim();
    if (!cleanId) continue;
    botById.set(cleanId, bot);
    for (const hook of bot.hooks) {
      if (hook.hookId?.trim()) {
        hookIdToBot.set(hook.hookId.trim(), {
          botId: cleanId,
          hookId: hook.hookId.trim(),
          ...(hook.automationId ? { automationId: hook.automationId } : {}),
          ...(hook.automationName ? { automationName: hook.automationName } : {}),
        });
      }
    }
  }

  let existingDirBots: Record<string, BotDirectoryEntry> = {};
  if (nextEntries[BOT_DIRECTORY_CONFIG_KEY] !== undefined) {
    try {
      existingDirBots = parseBotDirectoryConfig(nextEntries[BOT_DIRECTORY_CONFIG_KEY]).bots;
    } catch {
      existingDirBots = {};
    }
  }

  const mergedDir = mergeBotDirectoryEntries(
    existingDirBots,
    deps.discoveredBots.map((b) => ({
      id: b.id,
      name: b.name,
      status: b.status,
      folderSlug: b.folderSlug,
    })),
    nowIso,
    { markUnseenMissing: deps.orcaCliAvailable },
  );
  const dirBots = mergedDir.bots;

  const resolveBotId = (raw: string, hookIdHint?: string | null): string | null => {
    const clean = raw.trim();
    if (!clean) return null;

    if (hookIdHint && hookIdToBot.has(hookIdHint)) {
      return hookIdToBot.get(hookIdHint)!.botId;
    }
    if (botById.has(clean)) {
      return clean;
    }
    if (isUuidString(clean)) {
      return clean;
    }

    const byExactName = deps.discoveredBots.filter((b) => b.name.trim() === clean);
    if (byExactName.length === 1) return byExactName[0]!.id.trim();

    const lower = clean.toLowerCase();
    const byCiName = deps.discoveredBots.filter((b) => b.name.trim().toLowerCase() === lower);
    if (byCiName.length === 1) return byCiName[0]!.id.trim();

    const byFolder = deps.discoveredBots.filter((b) => b.folderSlug === clean);
    if (byFolder.length === 1) return byFolder[0]!.id.trim();

    const slug = normalizeSlug(clean);
    if (slug) {
      const bySlug = deps.discoveredBots.filter(
        (b) => b.folderSlug && normalizeSlug(b.folderSlug) === slug,
      );
      if (bySlug.length === 1) return bySlug[0]!.id.trim();
    }

    // Fallback to pre-existing directory aliases if any
    for (const entry of Object.values(dirBots)) {
      if (
        entry.currentName === clean ||
        entry.lastKnownName === clean ||
        entry.aliases.includes(clean)
      ) {
        return entry.botId;
      }
    }

    return null;
  };

  let parsedTable: RoutingTable | null = null;
  let webhookRefToBot = new Map<string, string>();
  if (nextEntries['routing.table'] !== undefined) {
    try {
      parsedTable = parseRoutingTable(nextEntries['routing.table']);
      webhookRefToBot = extractDeliverTargetsFromRoutingTable(parsedTable).webhookRefToBot;
    } catch {
      parsedTable = null;
    }
  }

  let parsedOptInIds: string[] | null = null;
  if (nextEntries[WEBHOOK_BOTS_CONFIG_KEY] !== undefined) {
    try {
      parsedOptInIds = parseWebhookBotOptInConfig(nextEntries[WEBHOOK_BOTS_CONFIG_KEY]).optInBotIds;
    } catch {
      parsedOptInIds = null;
    }
  }

  let existingTargets: Record<string, WebhookTargetBinding> = {};
  if (nextEntries[WEBHOOK_TARGETS_CONFIG_KEY] !== undefined) {
    try {
      existingTargets = parseWebhookTargetsConfig(nextEntries[WEBHOOK_TARGETS_CONFIG_KEY]).targets;
    } catch {
      existingTargets = {};
    }
  }

  // Inspect Vault webhook.<ref>.(url|secret) entries
  const vaultMeta = deps.secretVault.listMetadata();
  const vaultRefs = new Set<string>();
  for (const item of vaultMeta) {
    if (!item.configured) continue;
    const u = /^webhook\.(.+)\.url$/.exec(item.key);
    if (u) vaultRefs.add(u[1]!);
    const s = /^webhook\.(.+)\.secret$/.exec(item.key);
    if (s) vaultRefs.add(s[1]!);
  }

  const refPlan = new Map<
    string,
    {
      oldRef: string;
      newRef: string;
      botId: string | null;
      hookId: string | null;
      url: string | null;
      signingSecret: string | null;
    }
  >();
  const unresolvedSet = new Set<string>();
  const migratedBotMappings: Record<string, string> = {};
  const migratedWebhookRefs: Record<string, string> = {};

  for (const oldRef of vaultRefs) {
    const url = deps.secretVault.getSecret(webhookUrlSecretKey(oldRef));
    const signingSecret = deps.secretVault.getSecret(webhookSigningSecretKey(oldRef));
    const hookId = url ? extractOrcaHookIdFromUrl(url) : null;
    const ruleBotRaw = webhookRefToBot.get(oldRef);
    const resolvedFromHookOrRef = resolveBotId(oldRef, hookId);
    const resolvedFromRule = ruleBotRaw ? resolveBotId(ruleBotRaw, hookId) : null;
    const botId = resolvedFromHookOrRef ?? resolvedFromRule;

    if (!botId) {
      unresolvedSet.add(oldRef);
    }

    let newRef = oldRef;
    if (botId && hookId && hookIdToBot.has(hookId)) {
      newRef = hookId;
    } else if (botId && hookId && isUuidString(botId)) {
      newRef = hookId;
    } else if (botId && oldRef !== botId && !isUuidString(oldRef)) {
      // Only rewrite oldRef -> botId if oldRef appears to be a Bot name rather than a custom generic ref
      const matchedName = resolveBotId(oldRef, null);
      if (matchedName === botId) {
        newRef = botId;
      }
    }

    if (botId && oldRef !== botId) {
      migratedBotMappings[oldRef] = botId;
    }
    if (newRef !== oldRef) {
      migratedWebhookRefs[oldRef] = newRef;
    }

    refPlan.set(oldRef, {
      oldRef,
      newRef,
      botId,
      hookId,
      url,
      signingSecret,
    });
  }

  // Check all routing targets & optInBotIds for resolution
  if (parsedTable) {
    for (const rule of parsedTable.rules) {
      if (rule.action.type === 'deliver') {
        const resolved = resolveBotId(
          rule.action.targetBotId,
          refPlan.get(rule.action.webhookRef)?.hookId,
        );
        if (!resolved) {
          unresolvedSet.add(rule.action.targetBotId);
        } else if (resolved !== rule.action.targetBotId) {
          migratedBotMappings[rule.action.targetBotId] = resolved;
        }
      }
    }
    if (parsedTable.defaultAction.type === 'deliver') {
      const resolved = resolveBotId(
        parsedTable.defaultAction.targetBotId,
        refPlan.get(parsedTable.defaultAction.webhookRef)?.hookId,
      );
      if (!resolved) {
        unresolvedSet.add(parsedTable.defaultAction.targetBotId);
      } else if (resolved !== parsedTable.defaultAction.targetBotId) {
        migratedBotMappings[parsedTable.defaultAction.targetBotId] = resolved;
      }
    }
  }

  if (parsedOptInIds) {
    for (const rawId of parsedOptInIds) {
      const resolved = resolveBotId(rawId);
      if (!resolved) {
        unresolvedSet.add(rawId);
      } else if (resolved !== rawId) {
        migratedBotMappings[rawId] = resolved;
      }
    }
  }

  const unresolvedRefs = [...unresolvedSet].sort();

  // Critical safety guard: if Orca CLI is unavailable (or partially failed) at startup
  // and legacy references cannot be verified/resolved yet, defer without marking bot_id_canonical_v1 as completed.
  if ((!deps.orcaCliAvailable || deps.partialDiscovery) && unresolvedRefs.length > 0) {
    return {
      applied: false,
      alreadyMigrated: false,
      deferredReason: !deps.orcaCliAvailable
        ? 'orca_cli_unavailable_with_unresolved_refs'
        : 'orca_cli_partial_discovery_with_unresolved_refs',
      unresolvedRefs,
      migratedBotMappings: {},
      migratedWebhookRefs: {},
      updatedOutboxBatches: 0,
      updatedDeliveryEvents: 0,
      mergedMetricRows: 0,
      revisionId: null,
    };
  }

  // Step A: Write new Vault secret keys FIRST (before deleting old keys or committing SQLite)
  for (const plan of refPlan.values()) {
    if (plan.newRef === plan.oldRef) continue;
    if (plan.url && plan.url.trim().length > 0) {
      const existingNewUrl = deps.secretVault.getSecret(webhookUrlSecretKey(plan.newRef));
      if (!existingNewUrl) {
        deps.secretVault.setSecret(webhookUrlSecretKey(plan.newRef), plan.url, nowIso);
      }
    }
    if (plan.signingSecret && plan.signingSecret.trim().length > 0) {
      const existingNewSec = deps.secretVault.getSecret(webhookSigningSecretKey(plan.newRef));
      if (!existingNewSec) {
        deps.secretVault.setSecret(
          webhookSigningSecretKey(plan.newRef),
          plan.signingSecret,
          nowIso,
        );
      }
    }
  }

  // Record aliases for every resolved legacy display name
  for (const [oldName, botId] of Object.entries(migratedBotMappings)) {
    const entry = dirBots[botId];
    if (entry && oldName !== entry.currentName && !entry.aliases.includes(oldName)) {
      entry.aliases = [...entry.aliases, oldName];
      entry.updatedAt = nowIso;
    }
  }

  // Build updated webhook_targets bindings
  const nextTargets: Record<string, WebhookTargetBinding> = { ...existingTargets };
  for (const plan of refPlan.values()) {
    if (!plan.botId) continue;
    const hookInfo = plan.hookId ? hookIdToBot.get(plan.hookId) : undefined;
    nextTargets[plan.newRef] = {
      webhookRef: plan.newRef,
      botId: plan.botId,
      ...(plan.hookId ? { hookId: plan.hookId } : {}),
      ...(hookInfo?.automationId ? { automationId: hookInfo.automationId } : {}),
      ...(hookInfo?.automationName ? { label: hookInfo.automationName } : {}),
      updatedAt: nowIso,
    };
  }
  // Also register all discovered Orca webhook hooks so UI can offer 1:N webhook choices
  for (const hookInfo of hookIdToBot.values()) {
    if (!nextTargets[hookInfo.hookId]) {
      nextTargets[hookInfo.hookId] = {
        webhookRef: hookInfo.hookId,
        botId: hookInfo.botId,
        hookId: hookInfo.hookId,
        ...(hookInfo.automationId ? { automationId: hookInfo.automationId } : {}),
        ...(hookInfo.automationName ? { label: hookInfo.automationName } : {}),
        updatedAt: nowIso,
      };
    }
  }

  const resolveBotIdOrKeep = (raw: string): string => migratedBotMappings[raw] ?? resolveBotId(raw) ?? raw;
  const resolveWebhookRefOrKeep = (rawRef: string): string =>
    migratedWebhookRefs[rawRef] ?? refPlan.get(rawRef)?.newRef ?? rawRef;

  if (parsedTable) {
    const canon = canonicalizeRoutingTable(parsedTable, {
      resolveBotId: resolveBotIdOrKeep,
      resolveWebhookRef: (ref) => resolveWebhookRefOrKeep(ref),
    });
    nextEntries['routing.table'] = canon.table;
  }

  if (parsedOptInIds) {
    const nextOptIn = parsedOptInIds.map((id) => resolveBotIdOrKeep(id));
    nextEntries[WEBHOOK_BOTS_CONFIG_KEY] = parseWebhookBotOptInConfig({
      version: 1,
      optInBotIds: nextOptIn,
    });
  }

  if (Object.keys(dirBots).length > 0) {
    nextEntries[BOT_DIRECTORY_CONFIG_KEY] = {
      version: 1,
      bots: dirBots,
    };
  }

  if (Object.keys(nextTargets).length > 0) {
    nextEntries[WEBHOOK_TARGETS_CONFIG_KEY] = {
      version: 1,
      targets: nextTargets,
    };
  }

  // Step B: Single atomic SQLite transaction updating batches, delivery events, metrics, config, and migration marker
  let updatedOutboxBatches = 0;
  let updatedDeliveryEvents = 0;
  let mergedMetricRows = 0;
  let revisionId: number | null = null;

  deps.db.exec('BEGIN IMMEDIATE');
  try {
    // 1. v2_outbox_batches
    const batchRows = deps.db
      .prepare('SELECT batch_id, target_bot_id, webhook_ref, window_state_json FROM v2_outbox_batches')
      .all() as Array<{
      batch_id: string;
      target_bot_id: string;
      webhook_ref: string;
      window_state_json: string;
    }>;

    const updateBatchStmt = deps.db.prepare(
      `UPDATE v2_outbox_batches
       SET target_bot_id = ?, webhook_ref = ?, window_state_json = ?, updated_at = ?
       WHERE batch_id = ?`,
    );

    for (const row of batchRows) {
      const nextBot = resolveBotIdOrKeep(row.target_bot_id);
      const nextRef = resolveWebhookRefOrKeep(row.webhook_ref);
      let wsChanged = false;
      let nextWsJson = row.window_state_json;
      try {
        const ws = JSON.parse(row.window_state_json) as Record<string, unknown>;
        if (ws.targetBotId !== nextBot || ws.webhookRef !== nextRef) {
          ws.targetBotId = nextBot;
          ws.webhookRef = nextRef;
          nextWsJson = JSON.stringify(ws);
          wsChanged = true;
        }
      } catch {
        // Ignore malformed JSON
      }

      if (nextBot !== row.target_bot_id || nextRef !== row.webhook_ref || wsChanged) {
        updateBatchStmt.run(nextBot, nextRef, nextWsJson, nowIso, row.batch_id);
        updatedOutboxBatches += 1;
      }
    }

    // 2. v2_delivery_events
    const eventRows = deps.db
      .prepare(
        'SELECT event_id, target_bot_id, detail_json FROM v2_delivery_events WHERE target_bot_id IS NOT NULL',
      )
      .all() as Array<{
      event_id: string;
      target_bot_id: string;
      detail_json: string;
    }>;

    const updateEventStmt = deps.db.prepare(
      'UPDATE v2_delivery_events SET target_bot_id = ?, detail_json = ? WHERE event_id = ?',
    );

    for (const row of eventRows) {
      const nextBot = resolveBotIdOrKeep(row.target_bot_id);
      let detailChanged = false;
      let nextDetailJson = row.detail_json;
      try {
        const detail = JSON.parse(row.detail_json) as Record<string, unknown>;
        if (typeof detail.targetBotId === 'string') {
          const mapped = resolveBotIdOrKeep(detail.targetBotId);
          if (mapped !== detail.targetBotId) {
            detail.targetBotId = mapped;
            detailChanged = true;
          }
        }
        if (typeof detail.webhookRef === 'string') {
          const mappedRef = resolveWebhookRefOrKeep(detail.webhookRef);
          if (mappedRef !== detail.webhookRef) {
            detail.webhookRef = mappedRef;
            detailChanged = true;
          }
        }
        if (detailChanged) {
          nextDetailJson = JSON.stringify(detail);
        }
      } catch {
        // Ignore malformed detail JSON
      }

      if (nextBot !== row.target_bot_id || detailChanged) {
        updateEventStmt.run(nextBot, nextDetailJson, row.event_id);
        updatedDeliveryEvents += 1;
      }
    }

    // 3. v2_metrics_hourly (merge counts & latencies on PK collision)
    const metricRows = deps.db
      .prepare(
        "SELECT bucket_hour, pipeline, metric, target_bot_id, count, sum_latency_ms FROM v2_metrics_hourly WHERE target_bot_id != ''",
      )
      .all() as Array<{
      bucket_hour: string;
      pipeline: string;
      metric: string;
      target_bot_id: string;
      count: number;
      sum_latency_ms: number;
    }>;

    const deleteMetricStmt = deps.db.prepare(
      'DELETE FROM v2_metrics_hourly WHERE bucket_hour = ? AND pipeline = ? AND metric = ? AND target_bot_id = ?',
    );
    const upsertMetricStmt = deps.db.prepare(
      `INSERT INTO v2_metrics_hourly (
         bucket_hour, pipeline, metric, target_bot_id, count, sum_latency_ms
       ) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(bucket_hour, pipeline, metric, target_bot_id) DO UPDATE SET
         count = count + excluded.count,
         sum_latency_ms = sum_latency_ms + excluded.sum_latency_ms`,
    );

    for (const row of metricRows) {
      const nextBot = resolveBotIdOrKeep(row.target_bot_id);
      if (nextBot !== row.target_bot_id) {
        deleteMetricStmt.run(row.bucket_hour, row.pipeline, row.metric, row.target_bot_id);
        upsertMetricStmt.run(
          row.bucket_hour,
          row.pipeline,
          row.metric,
          nextBot,
          row.count,
          row.sum_latency_ms,
        );
        mergedMetricRows += 1;
      }
    }

    // 4. Commit new config snapshot revision inside the same transaction
    const snapshotJson = JSON.stringify(nextEntries);
    const revInfo = deps.db
      .prepare(
        `INSERT INTO v2_config_revisions (changed_at, summary, snapshot_json)
         VALUES (?, ?, ?)`,
      )
      .run(
        nowIso,
        'Canonicalized Bot UUIDs and webhookRefs (bot_id_canonical_v1)',
        snapshotJson,
      );
    revisionId = Number(revInfo.lastInsertRowid);

    deps.db.prepare('DELETE FROM v2_config_entries').run();
    const insertEntryStmt = deps.db.prepare(
      `INSERT INTO v2_config_entries (key, value_json, revision_id, updated_at)
       VALUES (?, ?, ?, ?)`,
    );
    for (const [k, v] of Object.entries(nextEntries)) {
      insertEntryStmt.run(k, JSON.stringify(v), revisionId, nowIso);
    }

    // 5. Record migration marker
    deps.db
      .prepare(
        `INSERT INTO v2_migrations (name, applied_at, detail_json)
         VALUES (?, ?, ?)`,
      )
      .run(
        BOT_ID_CANONICAL_MIGRATION_NAME,
        nowIso,
        JSON.stringify({
          revisionId,
          migratedBotMappings,
          migratedWebhookRefs,
          unresolvedRefs,
          updatedOutboxBatches,
          updatedDeliveryEvents,
          mergedMetricRows,
        }),
      );

    deps.db.exec('COMMIT');
  } catch (err) {
    try {
      deps.db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors
    }
    throw err;
  }

  // Step C: Delete superseded Vault keys ONLY AFTER SQLite transaction committed
  const keptNewRefs = new Set([...refPlan.values()].map((p) => p.newRef));
  for (const plan of refPlan.values()) {
    if (plan.newRef !== plan.oldRef && !keptNewRefs.has(plan.oldRef)) {
      deps.secretVault.deleteSecret(webhookUrlSecretKey(plan.oldRef));
      deps.secretVault.deleteSecret(webhookSigningSecretKey(plan.oldRef));
    }
  }

  return {
    applied: true,
    alreadyMigrated: false,
    unresolvedRefs,
    migratedBotMappings,
    migratedWebhookRefs,
    updatedOutboxBatches,
    updatedDeliveryEvents,
    mergedMetricRows,
    revisionId,
  };
}
