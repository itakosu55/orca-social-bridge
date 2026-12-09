import type { DatabaseSync } from 'node:sqlite';
import {
  StorageRetentionPolicySchema,
  type SourceType,
  type StorageRetentionPolicy,
} from '@orca-social-bridge/domain';
import { SqliteTelemetryRepository } from './repositories.js';

export interface StoredStoragePolicy {
  source: SourceType;
  policy: StorageRetentionPolicy;
  updatedAt: string;
}

export class SqliteStoragePolicyRepository {
  constructor(private readonly db: DatabaseSync) {}

  upsertPolicy(
    source: SourceType,
    policy: StorageRetentionPolicy,
    nowMs = Date.now(),
  ): StoredStoragePolicy {
    const validated = StorageRetentionPolicySchema.parse(policy);
    const updatedAt = new Date(nowMs).toISOString();
    const retentionDays = validated.mode === 'windowed' ? validated.retentionDays : null;

    this.db
      .prepare(
        `INSERT INTO v2_storage_policies (source, mode, retention_days, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source) DO UPDATE SET
           mode = excluded.mode,
           retention_days = excluded.retention_days,
           updated_at = excluded.updated_at`,
      )
      .run(source, validated.mode, retentionDays, updatedAt);

    return { source, policy: validated, updatedAt };
  }

  getPolicy(source: SourceType): StoredStoragePolicy | null {
    const row = this.db
      .prepare('SELECT source, mode, retention_days, updated_at FROM v2_storage_policies WHERE source = ?')
      .get(source) as
      | { source: string; mode: string; retention_days: number | null; updated_at: string }
      | undefined;

    if (!row) return null;
    const policy =
      row.mode === 'windowed'
        ? { mode: 'windowed' as const, retentionDays: row.retention_days ?? 30 }
        : row.mode === 'metadata_only'
          ? { mode: 'metadata_only' as const }
          : { mode: 'full' as const };

    return {
      source: row.source,
      policy,
      updatedAt: row.updated_at,
    };
  }

  listPolicies(): StoredStoragePolicy[] {
    const rows = this.db
      .prepare('SELECT source, mode, retention_days, updated_at FROM v2_storage_policies ORDER BY source ASC')
      .all() as Array<{ source: string; mode: string; retention_days: number | null; updated_at: string }>;

    return rows.map((row) => ({
      source: row.source,
      policy:
        row.mode === 'windowed'
          ? { mode: 'windowed' as const, retentionDays: row.retention_days ?? 30 }
          : row.mode === 'metadata_only'
            ? { mode: 'metadata_only' as const }
            : { mode: 'full' as const },
      updatedAt: row.updated_at,
    }));
  }
}

export interface StorageMaintenanceOptions {
  nowMs?: number;
  deliveryEventRetentionDays?: number;
  optimizeFts?: boolean;
  walCheckpoint?: boolean;
}

export interface StorageMaintenanceResult {
  purgedEnvelopes: number;
  redactedMetadataOnlyEnvelopes: number;
  purgedDeliveryEvents: number;
  ftsOptimized: boolean;
  walCheckpointed: boolean;
}

/**
 * Executes per-source retention cleanup, 30-day delivery audit log purge,
 * optional FTS5 optimize, and WAL checkpoint(TRUNCATE).
 */
export function runStorageMaintenance(
  db: DatabaseSync,
  options: StorageMaintenanceOptions = {},
): StorageMaintenanceResult {
  const nowMs = options.nowMs ?? Date.now();
  const policyRepo = new SqliteStoragePolicyRepository(db);
  const policies = policyRepo.listPolicies();

  let purgedEnvelopes = 0;
  let redactedMetadataOnlyEnvelopes = 0;

  for (const item of policies) {
    if (item.policy.mode === 'windowed') {
      const cutoffIso = new Date(nowMs - item.policy.retentionDays * 86_400_000).toISOString();
      const info = db
        .prepare('DELETE FROM v2_envelopes WHERE source = ? AND occurred_at < ?')
        .run(item.source, cutoffIso);
      purgedEnvelopes += Number(info.changes);
    } else if (item.policy.mode === 'metadata_only') {
      const rows = db
        .prepare('SELECT item_key, envelope_json FROM v2_envelopes WHERE source = ?')
        .all(item.source) as Array<{ item_key: string; envelope_json: string }>;
      const updateStmt = db.prepare(
        'UPDATE v2_envelopes SET envelope_json = ? WHERE source = ? AND item_key = ?',
      );
      for (const r of rows) {
        const parsed = JSON.parse(r.envelope_json) as {
          content?: { rawText?: string; normalizedText?: string; resolvedText?: string };
        };
        if (
          parsed.content &&
          (parsed.content.rawText !== '' ||
            parsed.content.normalizedText !== '' ||
            parsed.content.resolvedText !== undefined)
        ) {
          parsed.content.rawText = '';
          parsed.content.normalizedText = '';
          delete parsed.content.resolvedText;
          updateStmt.run(JSON.stringify(parsed), item.source, r.item_key);
          redactedMetadataOnlyEnvelopes += 1;
        }
      }
    }
  }

  const telemetryRepo = new SqliteTelemetryRepository(db);
  const purgedDeliveryEvents = telemetryRepo.purgeOldDeliveryEvents(
    options.deliveryEventRetentionDays ?? 30,
    nowMs,
  );

  let ftsOptimized = false;
  if (options.optimizeFts !== false) {
    const ftsExists = db
      .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
      .get() as { ok: number } | undefined;
    if (ftsExists) {
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('optimize')");
      ftsOptimized = true;
    }
  }

  let walCheckpointed = false;
  if (options.walCheckpoint !== false) {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    walCheckpointed = true;
  }

  return {
    purgedEnvelopes,
    redactedMetadataOnlyEnvelopes,
    purgedDeliveryEvents,
    ftsOptimized,
    walCheckpointed,
  };
}
