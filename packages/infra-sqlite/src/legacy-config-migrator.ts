import { existsSync, readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import {
  DebounceWindow,
  type CanonicalEnvelope,
  type EnvelopeScope,
} from '@orca-social-bridge/domain';
import {
  SqliteConfigRepository,
  SqliteOutboxRepository,
  SqlitePollerCursorRepository,
} from './repositories.js';
import { FileSecretVault, webhookSigningSecretKey, webhookUrlSecretKey } from './file-secret-vault.js';

export const LEGACY_MIGRATION_NAME = 'legacy_v1_import';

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

function mapLegacyScope(scope: unknown): EnvelopeScope {
  if (scope === 'dm') return 'direct';
  if (scope === 'group') return 'group_direct';
  if (scope === 'guild') return 'room';
  return 'room';
}

function convertLegacyPendingGroup(raw: Record<string, unknown>, nowMs: number): DebounceWindow | null {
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
    targetBotId: 'default',
    webhookRef: 'default',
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
    if (this.deps.paths.envFile && existsSync(this.deps.paths.envFile)) {
      const envMap = parseDotEnvText(readFileSync(this.deps.paths.envFile, 'utf8'));

      const secretMappings: Array<[string, string]> = [
        ['BRIDGE_TOKEN', 'bridge.token'],
        ['ORCA_WEBHOOK_URL', webhookUrlSecretKey('default')],
        ['ORCA_WEBHOOK_SECRET', webhookSigningSecretKey('default')],
        ['GOOGLE_CHAT_WEBHOOK_SECRET', 'google_chat.webhook.path_secret'],
        ['GOOGLE_CHAT_WEBHOOK_BODY_TOKEN', 'google_chat.webhook.body_token'],
        ['GOOGLE_CHAT_ORCA_WEBHOOK_URL', webhookUrlSecretKey('google_chat')],
        ['GOOGLE_CHAT_ORCA_WEBHOOK_SECRET', webhookSigningSecretKey('google_chat')],
        ['GMAIL_ORCA_WEBHOOK_URL', webhookUrlSecretKey('gmail')],
        ['GMAIL_ORCA_WEBHOOK_SECRET', webhookSigningSecretKey('gmail')],
        ['CLE_ORCA_WEBHOOK_URL', webhookUrlSecretKey('cle')],
        ['CLE_ORCA_WEBHOOK_SECRET', webhookSigningSecretKey('cle')],
      ];

      for (const [envKey, vaultKey] of secretMappings) {
        const val = envMap[envKey];
        if (typeof val === 'string' && val.trim().length > 0) {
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
        'GOOGLE_CHAT_POLLER_ENABLED',
        'GMAIL_POLLER_ENABLED',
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
        cursorRepo.saveCursor({
          source,
          cursor: stateObj as Record<string, unknown>,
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
    const pendingObj = readJsonIfExists(this.deps.paths.pendingFile) as
      | { pending?: Array<Record<string, unknown>> }
      | null;
    if (pendingObj && Array.isArray(pendingObj.pending)) {
      for (const rawGroup of pendingObj.pending) {
        const window = convertLegacyPendingGroup(rawGroup, nowMs);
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
