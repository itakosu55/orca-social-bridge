import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import {
  parseCanonicalEnvelope,
  type CanonicalEnvelope,
  type SourceType,
  type ThinTriggerContextItem,
} from '@orca-social-bridge/domain';
import type {
  CommitConfigInput,
  CommunicationRepositoryPort,
  ConfigRepositoryPort,
  ConfigRevision,
  ConfigSnapshot,
  DeliveryEventRecord,
  DeliveryEventType,
  MetricsHourlyRecord,
  MetricsIncrementInput,
  OutboxBatchRecord,
  OutboxBatchStatus,
  OutboxRepositoryPort,
  PollerCursorRecord,
  PollerCursorRepositoryPort,
  TelemetryRepositoryPort,
} from '@orca-social-bridge/application';

function runInImmediateTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Ignore rollback errors if connection already rolled back.
    }
    throw err;
  }
}

export class SqliteCommunicationRepository implements CommunicationRepositoryPort {
  constructor(private readonly db: DatabaseSync) {}

  saveEnvelope(envelope: CanonicalEnvelope): { inserted: boolean } {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO v2_envelopes (
        source, item_key, conversation_key, occurred_at, captured_at,
        sender_id, sender_name, sender_kind, envelope_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const info = stmt.run(
      envelope.source,
      envelope.itemKey,
      envelope.conversationKey,
      envelope.timestamps.occurredAt,
      envelope.timestamps.capturedAt,
      envelope.sender.id,
      envelope.sender.displayName,
      envelope.sender.kind,
      JSON.stringify(envelope),
    );
    return { inserted: Number(info.changes) > 0 };
  }

  updateEnvelopeJson(source: SourceType, itemKey: string, envelope: CanonicalEnvelope): boolean {
    const info = this.db
      .prepare('UPDATE v2_envelopes SET envelope_json = ? WHERE source = ? AND item_key = ?')
      .run(JSON.stringify(envelope), source, itemKey);
    return Number(info.changes) > 0;
  }

  getEnvelopeByItemKey(source: SourceType, itemKey: string): CanonicalEnvelope | null {
    const row = this.db
      .prepare('SELECT envelope_json FROM v2_envelopes WHERE source = ? AND item_key = ?')
      .get(source, itemKey) as { envelope_json: string } | undefined;
    if (!row) return null;
    return parseCanonicalEnvelope(JSON.parse(row.envelope_json));
  }

  getRecentContext(conversationKey: string, limit: number): ThinTriggerContextItem[] {
    const safeLimit = Math.max(0, Math.min(200, Math.floor(limit)));
    if (safeLimit === 0) return [];

    const rows = this.db
      .prepare(
        `SELECT envelope_json FROM v2_envelopes
         WHERE conversation_key = ?
         ORDER BY occurred_at DESC
         LIMIT ?`,
      )
      .all(conversationKey, safeLimit) as Array<{ envelope_json: string }>;

    return rows
      .reverse()
      .map((row) => {
        const env = parseCanonicalEnvelope(JSON.parse(row.envelope_json));
        const text = env.content.resolvedText ?? env.content.normalizedText ?? env.content.rawText;
        return {
          itemKey: env.itemKey,
          authorName: env.sender.displayName,
          isOwner: env.sender.kind === 'owner',
          text,
          occurredAt: env.timestamps.occurredAt,
        };
      });
  }

  listEnvelopes(options: {
    source?: SourceType;
    conversationKey?: string;
    limit?: number;
  } = {}): CanonicalEnvelope[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (options.source) {
      conditions.push('source = ?');
      params.push(options.source);
    }
    if (options.conversationKey) {
      conditions.push('conversation_key = ?');
      params.push(options.conversationKey);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT envelope_json FROM v2_envelopes ${whereClause} ORDER BY occurred_at DESC LIMIT ?`,
      )
      .all(...params) as Array<{ envelope_json: string }>;

    return rows.map((r) => parseCanonicalEnvelope(JSON.parse(r.envelope_json)));
  }
}

interface OutboxRow {
  batch_id: string;
  source: string;
  conversation_key: string;
  target_bot_id: string;
  webhook_ref: string;
  status: string;
  handling_status: string;
  window_state_json: string;
  first_seen_at: string;
  due_at: string;
  max_wait_at: string | null;
  attempts: number;
  last_error: string | null;
  updated_at: string;
}

function mapOutboxRow(row: OutboxRow): OutboxBatchRecord {
  return {
    batchId: row.batch_id,
    source: row.source,
    conversationKey: row.conversation_key,
    targetBotId: row.target_bot_id,
    webhookRef: row.webhook_ref,
    status: row.status as OutboxBatchStatus,
    handlingStatus: row.handling_status as OutboxBatchRecord['handlingStatus'],
    windowState: JSON.parse(row.window_state_json),
    firstSeenAt: row.first_seen_at,
    dueAt: row.due_at,
    maxWaitAt: row.max_wait_at,
    attempts: row.attempts,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

export class SqliteOutboxRepository implements OutboxRepositoryPort {
  constructor(private readonly db: DatabaseSync) {}

  getBatchById(batchId: string): OutboxBatchRecord | null {
    const row = this.db
      .prepare('SELECT * FROM v2_outbox_batches WHERE batch_id = ?')
      .get(batchId) as OutboxRow | undefined;
    return row ? mapOutboxRow(row) : null;
  }

  findOpenBatchByConversation(
    conversationKey: string,
    targetBotId: string,
  ): OutboxBatchRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM v2_outbox_batches
         WHERE conversation_key = ? AND target_bot_id = ? AND status = 'pending'
         ORDER BY first_seen_at ASC LIMIT 1`,
      )
      .get(conversationKey, targetBotId) as OutboxRow | undefined;
    return row ? mapOutboxRow(row) : null;
  }

  findOpenBatchesByConversation(conversationKey: string): OutboxBatchRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM v2_outbox_batches
         WHERE conversation_key = ? AND status = 'pending'
         ORDER BY first_seen_at ASC`,
      )
      .all(conversationKey) as unknown as OutboxRow[];
    return rows.map(mapOutboxRow);
  }

  listDueBatches(nowMs: number, limit = 50): OutboxBatchRecord[] {
    const nowIso = new Date(nowMs).toISOString();
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM v2_outbox_batches
         WHERE status = 'pending' AND due_at <= ?
         ORDER BY due_at ASC LIMIT ?`,
      )
      .all(nowIso, safeLimit) as unknown as OutboxRow[];
    return rows.map(mapOutboxRow);
  }

  listBatchesByStatus(status: OutboxBatchStatus, limit = 100): OutboxBatchRecord[] {
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM v2_outbox_batches
         WHERE status = ?
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(status, safeLimit) as unknown as OutboxRow[];
    return rows.map(mapOutboxRow);
  }

  countBatchesByStatusGroupedBySource(status: OutboxBatchStatus): Record<string, number> {
    const rows = this.db
      .prepare(
        `SELECT source, COUNT(*) AS cnt
         FROM v2_outbox_batches
         WHERE status = ?
         GROUP BY source`,
      )
      .all(status) as Array<{ source: string; cnt: number }>;
    const counts: Record<string, number> = {};
    for (const row of rows) {
      counts[row.source] = Number(row.cnt);
    }
    return counts;
  }

  saveBatch(batch: OutboxBatchRecord): void {
    this.db
      .prepare(
        `INSERT INTO v2_outbox_batches (
          batch_id, source, conversation_key, target_bot_id, webhook_ref,
          status, handling_status, window_state_json, first_seen_at,
          due_at, max_wait_at, attempts, last_error, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(batch_id) DO UPDATE SET
          source = excluded.source,
          conversation_key = excluded.conversation_key,
          target_bot_id = excluded.target_bot_id,
          webhook_ref = excluded.webhook_ref,
          status = excluded.status,
          handling_status = excluded.handling_status,
          window_state_json = excluded.window_state_json,
          first_seen_at = excluded.first_seen_at,
          due_at = excluded.due_at,
          max_wait_at = excluded.max_wait_at,
          attempts = excluded.attempts,
          last_error = excluded.last_error,
          updated_at = excluded.updated_at`,
      )
      .run(
        batch.batchId,
        batch.source,
        batch.conversationKey,
        batch.targetBotId,
        batch.webhookRef,
        batch.status,
        batch.handlingStatus,
        JSON.stringify(batch.windowState),
        batch.firstSeenAt,
        batch.dueAt,
        batch.maxWaitAt,
        batch.attempts,
        batch.lastError,
        batch.updatedAt,
      );
  }

  claimBatchForDelivery(batchId: string, nowMs: number): OutboxBatchRecord | null {
    const nowIso = new Date(nowMs).toISOString();
    return runInImmediateTransaction(this.db, () => {
      const info = this.db
        .prepare(
          `UPDATE v2_outbox_batches
           SET status = 'delivering', updated_at = ?
           WHERE batch_id = ? AND status = 'pending'`,
        )
        .run(nowIso, batchId);

      if (Number(info.changes) === 0) {
        return null;
      }
      return this.getBatchById(batchId);
    });
  }
}

export class SqliteConfigRepository implements ConfigRepositoryPort {
  constructor(private readonly db: DatabaseSync) {}

  getEntry<T = unknown>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM v2_config_entries WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) return null;
    return JSON.parse(row.value_json) as T;
  }

  getSnapshot(): ConfigSnapshot {
    const revRow = this.db
      .prepare('SELECT COALESCE(MAX(revision_id), 0) AS rev FROM v2_config_revisions')
      .get() as { rev: number };
    const rows = this.db
      .prepare('SELECT key, value_json FROM v2_config_entries ORDER BY key ASC')
      .all() as Array<{ key: string; value_json: string }>;

    const entries: Record<string, unknown> = {};
    for (const row of rows) {
      entries[row.key] = JSON.parse(row.value_json);
    }

    return {
      revisionId: revRow.rev,
      entries,
    };
  }

  commitSnapshot(input: CommitConfigInput): ConfigRevision {
    return runInImmediateTransaction(this.db, () => {
      const currentRow = this.db
        .prepare('SELECT COALESCE(MAX(revision_id), 0) AS rev FROM v2_config_revisions')
        .get() as { rev: number };
      const currentRevision = currentRow.rev;

      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
        throw new Error(
          `Config revision conflict: expected ${input.expectedRevision}, actual ${currentRevision}`,
        );
      }

      const snapshotJson = JSON.stringify(input.entries);
      const revInfo = this.db
        .prepare(
          `INSERT INTO v2_config_revisions (changed_at, summary, snapshot_json)
           VALUES (?, ?, ?)`,
        )
        .run(input.changedAt, input.summary, snapshotJson);

      const revisionId = Number(revInfo.lastInsertRowid);

      this.db.prepare('DELETE FROM v2_config_entries').run();
      const insertEntry = this.db.prepare(
        `INSERT INTO v2_config_entries (key, value_json, revision_id, updated_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const [k, v] of Object.entries(input.entries)) {
        insertEntry.run(k, JSON.stringify(v), revisionId, input.changedAt);
      }

      return {
        revisionId,
        changedAt: input.changedAt,
        summary: input.summary,
        snapshot: structuredClone(input.entries),
      };
    });
  }

  listRevisions(limit = 50): ConfigRevision[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT revision_id, changed_at, summary, snapshot_json
         FROM v2_config_revisions
         ORDER BY revision_id DESC LIMIT ?`,
      )
      .all(safeLimit) as Array<{
      revision_id: number;
      changed_at: string;
      summary: string;
      snapshot_json: string;
    }>;

    return rows.map((r) => ({
      revisionId: r.revision_id,
      changedAt: r.changed_at,
      summary: r.summary,
      snapshot: JSON.parse(r.snapshot_json) as Record<string, unknown>,
    }));
  }

  getRevision(revisionId: number): ConfigRevision | null {
    const row = this.db
      .prepare(
        `SELECT revision_id, changed_at, summary, snapshot_json
         FROM v2_config_revisions
         WHERE revision_id = ?`,
      )
      .get(revisionId) as
      | {
          revision_id: number;
          changed_at: string;
          summary: string;
          snapshot_json: string;
        }
      | undefined;

    if (!row) return null;
    return {
      revisionId: row.revision_id,
      changedAt: row.changed_at,
      summary: row.summary,
      snapshot: JSON.parse(row.snapshot_json) as Record<string, unknown>,
    };
  }
}

export class SqlitePollerCursorRepository implements PollerCursorRepositoryPort {
  constructor(private readonly db: DatabaseSync) {}

  getCursor(source: SourceType): PollerCursorRecord | null {
    const row = this.db
      .prepare('SELECT * FROM v2_poller_cursors WHERE source = ?')
      .get(source) as
      | {
          source: string;
          cursor_json: string;
          last_polled_at: string | null;
          last_success_at: string | null;
          last_error: string | null;
          consecutive_failures: number;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      source: row.source,
      cursor: JSON.parse(row.cursor_json) as Record<string, unknown>,
      lastPolledAt: row.last_polled_at,
      lastSuccessAt: row.last_success_at,
      lastError: row.last_error,
      consecutiveFailures: row.consecutive_failures,
      updatedAt: row.updated_at,
    };
  }

  saveCursor(record: PollerCursorRecord): void {
    this.db
      .prepare(
        `INSERT INTO v2_poller_cursors (
          source, cursor_json, last_polled_at, last_success_at,
          last_error, consecutive_failures, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source) DO UPDATE SET
          cursor_json = excluded.cursor_json,
          last_polled_at = excluded.last_polled_at,
          last_success_at = excluded.last_success_at,
          last_error = excluded.last_error,
          consecutive_failures = excluded.consecutive_failures,
          updated_at = excluded.updated_at`,
      )
      .run(
        record.source,
        JSON.stringify(record.cursor),
        record.lastPolledAt,
        record.lastSuccessAt,
        record.lastError,
        record.consecutiveFailures,
        record.updatedAt,
      );
  }
}

export class SqliteTelemetryRepository implements TelemetryRepositoryPort {
  constructor(private readonly db: DatabaseSync) {}

  recordEvent(event: DeliveryEventRecord): void {
    this.db
      .prepare(
        `INSERT INTO v2_delivery_events (
          event_id, batch_id, source, conversation_key, target_bot_id,
          event_type, status, latency_ms, detail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(event_id) DO NOTHING`,
      )
      .run(
        event.eventId,
        event.batchId,
        event.source,
        event.conversationKey,
        event.targetBotId,
        event.eventType,
        event.status,
        event.latencyMs,
        JSON.stringify(event.detail),
        event.createdAt,
      );
  }

  incrementMetric(input: MetricsIncrementInput): void {
    this.db
      .prepare(
        `INSERT INTO v2_metrics_hourly (
          bucket_hour, pipeline, metric, target_bot_id, count, sum_latency_ms
        ) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(bucket_hour, pipeline, metric, target_bot_id) DO UPDATE SET
          count = count + excluded.count,
          sum_latency_ms = sum_latency_ms + excluded.sum_latency_ms`,
      )
      .run(
        input.bucketHour,
        input.pipeline,
        input.metric,
        input.targetBotId ?? '',
        input.countDelta ?? 1,
        input.sumLatencyMsDelta ?? 0,
      );
  }

  listEvents(
    options: {
      source?: SourceType;
      targetBotId?: string;
      eventType?: DeliveryEventType;
      limit?: number;
    } = {},
  ): DeliveryEventRecord[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (options.source) {
      conditions.push('source = ?');
      params.push(options.source);
    }
    if (options.targetBotId) {
      conditions.push('target_bot_id = ?');
      params.push(options.targetBotId);
    }
    if (options.eventType) {
      conditions.push('event_type = ?');
      params.push(options.eventType);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM v2_delivery_events ${where} ORDER BY created_at DESC LIMIT ?`,
      )
      .all(...params) as Array<{
      event_id: string;
      batch_id: string | null;
      source: string;
      conversation_key: string | null;
      target_bot_id: string | null;
      event_type: string;
      status: string;
      latency_ms: number | null;
      detail_json: string;
      created_at: string;
    }>;

    return rows.map((r) => ({
      eventId: r.event_id,
      batchId: r.batch_id,
      source: r.source,
      conversationKey: r.conversation_key,
      targetBotId: r.target_bot_id,
      eventType: r.event_type as DeliveryEventType,
      status: r.status as DeliveryEventRecord['status'],
      latencyMs: r.latency_ms,
      detail: JSON.parse(r.detail_json) as Record<string, unknown>,
      createdAt: r.created_at,
    }));
  }

  queryMetrics(
    options: {
      pipeline?: string;
      metric?: string;
      fromBucketHour?: string;
      toBucketHour?: string;
    } = {},
  ): MetricsHourlyRecord[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (options.pipeline) {
      conditions.push('pipeline = ?');
      params.push(options.pipeline);
    }
    if (options.metric) {
      conditions.push('metric = ?');
      params.push(options.metric);
    }
    if (options.fromBucketHour) {
      conditions.push('bucket_hour >= ?');
      params.push(options.fromBucketHour);
    }
    if (options.toBucketHour) {
      conditions.push('bucket_hour <= ?');
      params.push(options.toBucketHour);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = this.db
      .prepare(
        `SELECT bucket_hour, pipeline, metric, target_bot_id, count, sum_latency_ms
         FROM v2_metrics_hourly ${where}
         ORDER BY bucket_hour ASC, pipeline ASC, metric ASC`,
      )
      .all(...params) as Array<{
      bucket_hour: string;
      pipeline: string;
      metric: string;
      target_bot_id: string;
      count: number;
      sum_latency_ms: number;
    }>;

    return rows.map((r) => ({
      bucketHour: r.bucket_hour,
      pipeline: r.pipeline,
      metric: r.metric,
      targetBotId: r.target_bot_id,
      count: r.count,
      sumLatencyMs: r.sum_latency_ms,
    }));
  }

  purgeOldDeliveryEvents(retentionDays = 30, nowMs = Date.now()): number {
    const cutoffIso = new Date(nowMs - Math.max(1, retentionDays) * 86_400_000).toISOString();
    const info = this.db
      .prepare('DELETE FROM v2_delivery_events WHERE created_at < ?')
      .run(cutoffIso);
    return Number(info.changes);
  }
}
