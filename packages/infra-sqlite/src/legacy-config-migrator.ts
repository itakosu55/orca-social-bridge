import { existsSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  collectVaultWebhookBots,
  DebounceWindow,
  extractDeliverTargetsFromRoutingTable,
  parseRoutingTable,
  resolveEffectiveWebhookBotOptIn,
  WEBHOOK_BOTS_CONFIG_KEY,
  type CanonicalEnvelope,
  type EnvelopeScope,
  type RuleNode,
  type RoutingRule,
  type RoutingTable,
} from '@orca-social-bridge/domain';
import {
  SqliteConfigRepository,
  SqliteOutboxRepository,
  SqlitePollerCursorRepository,
} from './repositories.js';
import { FileSecretVault, webhookSigningSecretKey, webhookUrlSecretKey } from './file-secret-vault.js';

export const LEGACY_MIGRATION_NAME = 'legacy_v1_import';
export const WEBHOOK_BOT_OPT_IN_MIGRATION_NAME = 'webhook_bot_opt_in_v1';

export interface LegacyConfigPaths {
  envFile?: string;
  filtersFile?: string;
  gmailFilterConfigFile?: string;
  cleConfigFile?: string;
  pendingFile?: string;
  googleChatPollerStateFile?: string;
  gmailPollerStateFile?: string;
  clePollerStateFile?: string;
}

export interface LegacyConfigMigratorDeps {
  db: DatabaseSync;
  secretVault: FileSecretVault;
  paths: LegacyConfigPaths;
  nowMs?: () => number;
  seedDefaultRouting?: boolean;
  targetBotMapping?: Partial<Record<'discord' | 'google_chat' | 'gmail' | 'cle', string>>;
}

export interface LegacyMigrationResult {
  alreadyMigrated: boolean;
  revisionId: number | null;
  importedSecrets: string[];
  importedConfigKeys: string[];
  importedPollerCursors: string[];
  importedPendingBatches: number;
}

function parseDotEnvText(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

function readJsonIfExists(filePath?: string): unknown | null {
  if (!filePath || !existsSync(filePath)) {
    return null;
  }
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

function extractSourceMatchFromRuleNode(node: RuleNode): string | null {
  if (node.op === 'all' || node.op === 'any') {
    for (const child of node.rules) {
      const found = extractSourceMatchFromRuleNode(child);
      if (found) return found;
    }
    return null;
  }
  if (node.op === 'not') {
    return null;
  }
  if (node.field === 'source' && node.op === 'eq' && typeof node.value === 'string') {
    return node.value;
  }
  return null;
}

function buildTargetBySourceMap(table: RoutingTable | null): Map<string, { targetBotId: string; webhookRef: string }> {
  const targetBySource = new Map<string, { targetBotId: string; webhookRef: string }>();
  if (!table) return targetBySource;
  const ordered = [...table.rules].sort((a, b) => b.priority - a.priority);
  for (const rule of ordered) {
    if (!rule.enabled || rule.action.type !== 'deliver') continue;
    const source = extractSourceMatchFromRuleNode(rule.when);
    if (source && !targetBySource.has(source)) {
      targetBySource.set(source, {
        targetBotId: rule.action.targetBotId,
        webhookRef: rule.action.webhookRef,
      });
    }
  }
  return targetBySource;
}

function mapLegacyScope(scope: unknown): EnvelopeScope {
  if (scope === 'dm') return 'direct';
  if (scope === 'group') return 'group_direct';
  if (scope === 'guild') return 'room';
  return 'room';
}

function convertLegacyPendingGroup(
  raw: Record<string, unknown>,
  nowMs: number,
  target: { targetBotId: string; webhookRef: string } = { targetBotId: 'default', webhookRef: 'default' },
): DebounceWindow | null {
  if (typeof raw.conversationKey !== 'string' || !Array.isArray(raw.messages) || raw.messages.length === 0) {
    return null;
  }
  const source = typeof raw.source === 'string' && raw.source.length > 0 ? raw.source : 'discord';
  const batchId = `migrated_${raw.conversationKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const delayMs = typeof raw.delayMs === 'number' && Number.isFinite(raw.delayMs) ? raw.delayMs : 1_800_000;

  const window = DebounceWindow.create({
    batchId,
    source,
    conversationKey: raw.conversationKey,
    targetBotId: target.targetBotId,
    webhookRef: target.webhookRef,
    nowMs,
    timing: {
      slidingWindowMs: delayMs,
      maxWaitMs: 5_400_000,
      startupGraceMs: 60_000,
      deliverHandled: true,
    },
  });

  for (const item of raw.messages) {
    if (!item || typeof item !== 'object') continue;
    const ev = item as Record<string, unknown>;
    const msg = (ev.message && typeof ev.message === 'object' ? ev.message : {}) as Record<string, unknown>;
    const itemKey = typeof msg.id === 'string' ? msg.id : `legacy_${Math.random().toString(36).slice(2)}`;
    const content = typeof msg.content === 'string' ? msg.content : '';
    const occurredAt =
      typeof msg.timestamp === 'string'
        ? msg.timestamp
        : typeof msg.capturedAt === 'string'
          ? msg.capturedAt
          : new Date(nowMs).toISOString();

    const envelope: CanonicalEnvelope = {
      source: typeof ev.platform === 'string' ? ev.platform : source,
      itemKey,
      conversationKey: raw.conversationKey,
      scope: mapLegacyScope(ev.scope),
      containers: [],
      sender: {
        id: typeof msg.authorId === 'string' ? msg.authorId : 'unknown',
        displayName: typeof msg.authorName === 'string' ? msg.authorName : 'Unknown',
        kind: msg.isSelf === true ? 'owner' : msg.authorIsBot === true ? 'bot' : 'human',
      },
      tags: [],
      signals: raw.reason === 'dm' ? ['direct_message'] : ['direct_mention'],
      content: {
        rawText: content,
        normalizedText: content,
        attachments: [],
      },
      traits: {},
      timestamps: {
        occurredAt,
        capturedAt: typeof msg.capturedAt === 'string' ? msg.capturedAt : occurredAt,
      },
    };
    window.enqueue(envelope, { nowMs });
  }

  window.applyStartupGrace(nowMs);
  return window;
}

/**
 * Idempotent one-shot importer that reads legacy v1 configuration & state files
 * (leaving all original files untouched on disk) and seeds v2 SQLite + FileSecretVault.
 */
export class LegacyConfigMigrator {
  constructor(private readonly deps: LegacyConfigMigratorDeps) {}

  migrate(): LegacyMigrationResult {
    const existing = this.deps.db
      .prepare('SELECT name FROM v2_migrations WHERE name = ?')
      .get(LEGACY_MIGRATION_NAME) as { name: string } | undefined;

    if (existing) {
      return {
        alreadyMigrated: true,
        revisionId: null,
        importedSecrets: [],
        importedConfigKeys: [],
        importedPollerCursors: [],
        importedPendingBatches: 0,
      };
    }

    const nowMs = this.deps.nowMs ? this.deps.nowMs() : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const importedSecrets: string[] = [];
    const importedPollerCursors: string[] = [];

    const configRepo = new SqliteConfigRepository(this.deps.db);
    const cursorRepo = new SqlitePollerCursorRepository(this.deps.db);
    const outboxRepo = new SqliteOutboxRepository(this.deps.db);

    const currentSnapshot = configRepo.getSnapshot();
    const nextEntries: Record<string, unknown> = structuredClone(currentSnapshot.entries);

    // 1. Parse .env without modifying the file
    let envMap: Record<string, string> = {};
    if (this.deps.paths.envFile && existsSync(this.deps.paths.envFile)) {
      envMap = parseDotEnvText(readFileSync(this.deps.paths.envFile, 'utf8'));

      const secretMappings: Array<[readonly string[], string]> = [
        [['BRIDGE_TOKEN'], 'bridge.token'],
        [['ORCA_WEBHOOK_URL'], webhookUrlSecretKey('default')],
        [['ORCA_WEBHOOK_SECRET'], webhookSigningSecretKey('default')],
        [['GOOGLE_CHAT_WEBHOOK_SECRET'], 'google_chat.webhook.path_secret'],
        [['GOOGLE_CHAT_WEBHOOK_BODY_TOKEN'], 'google_chat.webhook.body_token'],
        [['GOOGLE_CHAT_ORCA_WEBHOOK_URL', 'ORCA_GOOGLE_CHAT_WEBHOOK_URL'], webhookUrlSecretKey('google_chat')],
        [['GOOGLE_CHAT_ORCA_WEBHOOK_SECRET', 'ORCA_GOOGLE_CHAT_WEBHOOK_SECRET'], webhookSigningSecretKey('google_chat')],
        [['ORCA_GMAIL_WEBHOOK_URL', 'GMAIL_ORCA_WEBHOOK_URL'], webhookUrlSecretKey('gmail')],
        [['ORCA_GMAIL_WEBHOOK_SECRET', 'GMAIL_ORCA_WEBHOOK_SECRET'], webhookSigningSecretKey('gmail')],
        [['ORCA_CLE_WEBHOOK_URL', 'CLE_ORCA_WEBHOOK_URL'], webhookUrlSecretKey('cle')],
        [['ORCA_CLE_WEBHOOK_SECRET', 'CLE_ORCA_WEBHOOK_SECRET'], webhookSigningSecretKey('cle')],
      ];

      for (const [envKeys, vaultKey] of secretMappings) {
        const val = envKeys
          .map((k) => envMap[k])
          .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
        if (val) {
          this.deps.secretVault.setSecret(vaultKey, val.trim(), nowIso);
          importedSecrets.push(vaultKey);
        }
      }

      const daemonSettings: Record<string, unknown> = {};
      const nonSecretKeys = [
        'HOST',
        'PORT',
        'DRY_RUN',
        'UNREPLIED_DELAY_MS',
        'UNREPLIED_MAX_WAIT_MS',
        'STARTUP_GRACE_MS',
        'DELIVER_HANDLED',
        'DB_RETENTION_DAYS',
        'GOOGLE_CHAT_POLL_ENABLED',
        'GMAIL_POLL_ENABLED',
        'CLE_ENABLED',
      ];
      for (const key of nonSecretKeys) {
        if (envMap[key] !== undefined && envMap[key] !== '') {
          daemonSettings[key] = envMap[key];
        }
      }
      if (Object.keys(daemonSettings).length > 0) {
        nextEntries['daemon.env_settings'] = daemonSettings;
      }
    }

    // 2. Non-secret JSON configs
    const filtersObj = readJsonIfExists(this.deps.paths.filtersFile);
    if (filtersObj && typeof filtersObj === 'object') {
      nextEntries['discord.filters'] = filtersObj;
    }

    const gmailFiltersObj = readJsonIfExists(this.deps.paths.gmailFilterConfigFile);
    if (gmailFiltersObj && typeof gmailFiltersObj === 'object') {
      nextEntries['gmail.filters'] = gmailFiltersObj;
    }

    const cleConfigObj = readJsonIfExists(this.deps.paths.cleConfigFile);
    if (cleConfigObj && typeof cleConfigObj === 'object') {
      nextEntries['cle.config'] = cleConfigObj;
    }

    // 2b. Seed default v2 Smart Router table from imported webhooks if not already configured
    if (this.deps.seedDefaultRouting !== false && !nextEntries['routing.table']) {
      const hasDefault = Boolean(this.deps.secretVault.getSecret(webhookUrlSecretKey('default')));
      const hasGchat = Boolean(this.deps.secretVault.getSecret(webhookUrlSecretKey('google_chat')));
      const hasGmail = Boolean(this.deps.secretVault.getSecret(webhookUrlSecretKey('gmail')));
      const hasCle = Boolean(this.deps.secretVault.getSecret(webhookUrlSecretKey('cle')));

      if (hasDefault || hasGchat || hasGmail || hasCle) {
        const parseMs = (raw: unknown, fallback: number): number => {
          const num = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : NaN;
          return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback;
        };
        const parseBoolFlag = (raw: unknown, fallback: boolean): boolean => {
          if (typeof raw === 'boolean') return raw;
          if (typeof raw === 'string') {
            const lower = raw.trim().toLowerCase();
            if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
            if (['0', 'false', 'no', 'off'].includes(lower)) return false;
          }
          return fallback;
        };

        const filtersTiming =
          filtersObj && typeof filtersObj === 'object' && !Array.isArray(filtersObj)
            ? ((filtersObj as Record<string, unknown>).timing as Record<string, unknown> | undefined)
            : undefined;
        const gmailFilterRec =
          gmailFiltersObj && typeof gmailFiltersObj === 'object' && !Array.isArray(gmailFiltersObj)
            ? (gmailFiltersObj as Record<string, unknown>)
            : undefined;

        const startupGraceMs = parseMs(envMap.STARTUP_GRACE_MS ?? filtersTiming?.startupGraceMs, 15_000);
        const rules: RoutingRule[] = [];
        const botMap = this.deps.targetBotMapping ?? {};

        if (hasDefault) {
          rules.push({
            id: 'legacy-discord-inbox',
            name: 'Discord Directs & Mentions',
            priority: 100,
            enabled: true,
            when: {
              op: 'all',
              rules: [
                { op: 'eq', field: 'source', value: 'discord' },
                {
                  op: 'in',
                  field: 'signals',
                  value: ['direct_message', 'direct_mention', 'group_mention', 'reply_to_owner', 'urgent'],
                },
              ],
            },
            action: {
              type: 'deliver',
              targetBotId: botMap.discord ?? 'inbox-router',
              webhookRef: 'default',
              debouncePolicy: {
                slidingWindowMs: parseMs(envMap.UNREPLIED_DELAY_MS ?? filtersTiming?.unrepliedDelayMs, 1_800_000),
                maxWaitMs: parseMs(envMap.UNREPLIED_MAX_WAIT_MS ?? filtersTiming?.maxWaitMs, 5_400_000),
                startupGraceMs,
              },
              deliverHandled: parseBoolFlag(envMap.DELIVER_HANDLED ?? filtersTiming?.deliverHandled, true),
            },
          });
        }

        if (hasGchat) {
          rules.push({
            id: 'legacy-google-chat-inbox',
            name: 'Google Chat Directs & Mentions',
            priority: 90,
            enabled: true,
            when: {
              op: 'all',
              rules: [
                { op: 'eq', field: 'source', value: 'google_chat' },
                {
                  op: 'in',
                  field: 'signals',
                  value: ['direct_message', 'direct_mention', 'group_mention', 'reply_to_owner', 'urgent'],
                },
              ],
            },
            action: {
              type: 'deliver',
              targetBotId: botMap.google_chat ?? 'inbox-router',
              webhookRef: 'google_chat',
              debouncePolicy: {
                slidingWindowMs: parseMs(envMap.GOOGLE_CHAT_DEBOUNCE_MS, 1_800_000),
                maxWaitMs: parseMs(envMap.GOOGLE_CHAT_MAX_WAIT_MS, 5_400_000),
                startupGraceMs,
              },
              deliverHandled: parseBoolFlag(envMap.GOOGLE_CHAT_DELIVER_HANDLED, true),
            },
          });
        }

        if (hasGmail) {
          const gmailDelayMin = parseMs(envMap.GMAIL_DELAY_MINUTES ?? gmailFilterRec?.delayMinutes, 30);
          const gmailMaxWait =
            envMap.GMAIL_MAX_WAIT_MINUTES !== undefined
              ? parseMs(envMap.GMAIL_MAX_WAIT_MINUTES, 90) * 60_000
              : parseMs(envMap.GMAIL_MAX_WAIT_MS, parseMs(gmailFilterRec?.maxWaitMinutes, 90) * 60_000);
          rules.push({
            id: 'legacy-gmail-inbox',
            name: 'Gmail Filtered & Urgent Mail',
            priority: 80,
            enabled: true,
            when: {
              op: 'all',
              rules: [
                { op: 'eq', field: 'source', value: 'gmail' },
                {
                  op: 'in',
                  field: 'signals',
                  value: ['urgent', 'direct_message', 'direct_mention', 'reply_to_owner'],
                },
              ],
            },
            action: {
              type: 'deliver',
              targetBotId: botMap.gmail ?? 'inbox-router',
              webhookRef: 'gmail',
              debouncePolicy: {
                slidingWindowMs: gmailDelayMin * 60_000,
                maxWaitMs: gmailMaxWait,
                startupGraceMs,
              },
              deliverHandled: parseBoolFlag(envMap.GMAIL_DELIVER_HANDLED ?? gmailFilterRec?.deliverHandled, true),
            },
          });
        }

        if (hasCle) {
          rules.push({
            id: 'legacy-cle-academic',
            name: 'LMS / CLE Course Updates & Assignments',
            priority: 70,
            enabled: true,
            when: {
              op: 'eq',
              field: 'source',
              value: 'cle',
            },
            action: {
              type: 'deliver',
              targetBotId: botMap.cle ?? 'academic-bot',
              webhookRef: 'cle',
              debouncePolicy: {
                slidingWindowMs: parseMs(envMap.CLE_DEBOUNCE_MS, 1_800_000),
                maxWaitMs: parseMs(envMap.CLE_MAX_WAIT_MS, 5_400_000),
                startupGraceMs,
              },
              deliverHandled: true,
            },
          });
        }

        const table: RoutingTable = {
          version: 1,
          defaultAction: { type: 'store_only', reason: 'unmatched_store_only' },
          rules,
        };
        nextEntries['routing.table'] = table;
      }
    }

    let parsedRoutingTable: RoutingTable | null = null;
    if (nextEntries['routing.table']) {
      try {
        parsedRoutingTable = parseRoutingTable(nextEntries['routing.table']);
      } catch {
        parsedRoutingTable = null;
      }
    }

    if (!nextEntries[WEBHOOK_BOTS_CONFIG_KEY]) {
      let ruleTargetBots = new Set<string>();
      let webhookRefToBot = new Map<string, string>();
      if (parsedRoutingTable) {
        const extracted = extractDeliverTargetsFromRoutingTable(parsedRoutingTable);
        ruleTargetBots = extracted.ruleTargetBots;
        webhookRefToBot = extracted.webhookRefToBot;
      }
      const { vaultWebhookBots } = collectVaultWebhookBots(
        this.deps.secretVault.listMetadata(),
        webhookRefToBot,
      );
      if (vaultWebhookBots.size > 0 || ruleTargetBots.size > 0) {
        const effective = resolveEffectiveWebhookBotOptIn({ vaultWebhookBots, ruleTargetBots });
        nextEntries[WEBHOOK_BOTS_CONFIG_KEY] = {
          version: 1,
          optInBotIds: effective.optInBotIds,
        };
      }
    }

    const importedConfigKeys = Object.keys(nextEntries);
    const revision = configRepo.commitSnapshot({
      expectedRevision: currentSnapshot.revisionId,
      entries: nextEntries,
      summary: 'Legacy v1 configuration import',
      changedAt: nowIso,
    });

    // 3. Poller state cursors
    const pollerFiles: Array<[string, string | undefined]> = [
      ['google_chat', this.deps.paths.googleChatPollerStateFile],
      ['gmail', this.deps.paths.gmailPollerStateFile],
      ['cle', this.deps.paths.clePollerStateFile],
    ];
    for (const [source, path] of pollerFiles) {
      const stateObj = readJsonIfExists(path);
      if (stateObj && typeof stateObj === 'object' && !Array.isArray(stateObj)) {
        const normalizedCursor: Record<string, unknown> = { ...(stateObj as Record<string, unknown>) };
        if (source === 'google_chat' && normalizedCursor.seenIds === undefined && normalizedCursor.handled !== undefined) {
          normalizedCursor.seenIds = normalizedCursor.handled;
        }
        if (source === 'cle' && normalizedCursor.lastSeenIso === undefined && typeof normalizedCursor.lastSyncAt === 'string') {
          normalizedCursor.lastSeenIso = normalizedCursor.lastSyncAt;
        }
        cursorRepo.saveCursor({
          source,
          cursor: normalizedCursor,
          lastPolledAt: null,
          lastSuccessAt: null,
          lastError: null,
          consecutiveFailures: 0,
          updatedAt: nowIso,
        });
        importedPollerCursors.push(source);
      }
    }

    // 4. Pending batches from pending.json
    let importedPendingBatches = 0;
    const targetBySource = buildTargetBySourceMap(parsedRoutingTable);
    const defaultFallbackTarget =
      parsedRoutingTable?.defaultAction.type === 'deliver'
        ? {
            targetBotId: parsedRoutingTable.defaultAction.targetBotId,
            webhookRef: parsedRoutingTable.defaultAction.webhookRef,
          }
        : { targetBotId: 'default', webhookRef: 'default' };
    const pendingObj = readJsonIfExists(this.deps.paths.pendingFile) as
      | { pending?: Array<Record<string, unknown>> }
      | null;
    if (pendingObj && Array.isArray(pendingObj.pending)) {
      for (const rawGroup of pendingObj.pending) {
        const groupSource =
          typeof rawGroup.source === 'string' && rawGroup.source.length > 0 ? rawGroup.source : 'discord';
        const resolvedTarget = targetBySource.get(groupSource) ?? defaultFallbackTarget;
        const window = convertLegacyPendingGroup(rawGroup, nowMs, resolvedTarget);
        if (!window) continue;
        const state = window.snapshot();
        if (!outboxRepo.getBatchById(state.batchId)) {
          outboxRepo.saveBatch({
            batchId: state.batchId,
            source: state.source,
            conversationKey: state.conversationKey,
            targetBotId: state.targetBotId,
            webhookRef: state.webhookRef,
            status: 'pending',
            handlingStatus: state.handlingStatus,
            windowState: state,
            firstSeenAt: new Date(state.firstSeenAtMs).toISOString(),
            dueAt: new Date(state.dueAtMs).toISOString(),
            maxWaitAt: state.maxWaitAtMs ? new Date(state.maxWaitAtMs).toISOString() : null,
            attempts: 0,
            lastError: null,
            updatedAt: nowIso,
          });
          importedPendingBatches += 1;
        }
      }
    }

    // 5. Record migration marker
    this.deps.db
      .prepare(
        `INSERT INTO v2_migrations (name, applied_at, detail_json)
         VALUES (?, ?, ?)`,
      )
      .run(
        LEGACY_MIGRATION_NAME,
        nowIso,
        JSON.stringify({
          revisionId: revision.revisionId,
          importedSecretsCount: importedSecrets.length,
          importedConfigKeys,
          importedPollerCursors,
          importedPendingBatches,
        }),
      );

    return {
      alreadyMigrated: false,
      revisionId: revision.revisionId,
      importedSecrets,
      importedConfigKeys,
      importedPollerCursors,
      importedPendingBatches,
    };
  }
}

/**
 * Idempotent one-shot migration for existing v2 databases that predate `orca.webhook_bots`.
 * Inherits bots from existing Daemon Secret Vault webhook URLs and routing rules.
 */
export function ensureWebhookBotOptInMigrated(deps: {
  db: DatabaseSync;
  secretVault: FileSecretVault;
  nowMs?: () => number;
}): { applied: boolean; optInBotIds: string[] } {
  const existing = deps.db
    .prepare('SELECT name FROM v2_migrations WHERE name = ?')
    .get(WEBHOOK_BOT_OPT_IN_MIGRATION_NAME) as { name: string } | undefined;
  if (existing) {
    return { applied: false, optInBotIds: [] };
  }

  const configRepo = new SqliteConfigRepository(deps.db);
  const snap = configRepo.getSnapshot();
  const nowIso = new Date(deps.nowMs ? deps.nowMs() : Date.now()).toISOString();

  if (snap.entries[WEBHOOK_BOTS_CONFIG_KEY] !== undefined) {
    deps.db
      .prepare('INSERT OR IGNORE INTO v2_migrations (name, applied_at, detail_json) VALUES (?, ?, ?)')
      .run(WEBHOOK_BOT_OPT_IN_MIGRATION_NAME, nowIso, JSON.stringify({ alreadyExplicit: true }));
    return { applied: false, optInBotIds: [] };
  }

  let parsedTable: RoutingTable | null = null;
  let ruleTargetBots = new Set<string>();
  let webhookRefToBot = new Map<string, string>();
  const rawTable = snap.entries['routing.table'];
  if (rawTable !== undefined) {
    try {
      parsedTable = parseRoutingTable(rawTable);
      const extracted = extractDeliverTargetsFromRoutingTable(parsedTable);
      ruleTargetBots = extracted.ruleTargetBots;
      webhookRefToBot = extracted.webhookRefToBot;
    } catch {
      parsedTable = null;
    }
  }

  // Normalize any legacy migrated pending batches still pointing to `default`/`default`
  const mappedDefaultBot = webhookRefToBot.get('default');
  if (mappedDefaultBot && mappedDefaultBot !== 'default') {
    const outboxRepo = new SqliteOutboxRepository(deps.db);
    const pendingBatches = outboxRepo.listBatchesByStatus('pending', 500);
    for (const batch of pendingBatches) {
      if (batch.targetBotId === 'default' && batch.webhookRef === 'default') {
        const nextWindowState = {
          ...batch.windowState,
          targetBotId: mappedDefaultBot,
        };
        outboxRepo.saveBatch({
          ...batch,
          targetBotId: mappedDefaultBot,
          windowState: nextWindowState,
          updatedAt: nowIso,
        });
      }
    }
  }

  const { vaultWebhookBots } = collectVaultWebhookBots(
    deps.secretVault.listMetadata(),
    webhookRefToBot,
  );
  if (vaultWebhookBots.size === 0 && ruleTargetBots.size === 0 && rawTable === undefined) {
    return { applied: false, optInBotIds: [] };
  }

  const effective = resolveEffectiveWebhookBotOptIn({ vaultWebhookBots, ruleTargetBots });
  const nextEntries: Record<string, unknown> = {
    ...structuredClone(snap.entries),
    [WEBHOOK_BOTS_CONFIG_KEY]: {
      version: 1,
      optInBotIds: effective.optInBotIds,
    },
  };
  const revision = configRepo.commitSnapshot({
    expectedRevision: snap.revisionId,
    entries: nextEntries,
    summary: 'Auto-inherit opted-in webhook bots from Vault and routing rules',
    changedAt: nowIso,
  });
  deps.db
    .prepare('INSERT OR IGNORE INTO v2_migrations (name, applied_at, detail_json) VALUES (?, ?, ?)')
    .run(
      WEBHOOK_BOT_OPT_IN_MIGRATION_NAME,
      nowIso,
      JSON.stringify({ revisionId: revision.revisionId, optInBotIds: effective.optInBotIds }),
    );
  return { applied: true, optInBotIds: effective.optInBotIds };
}
