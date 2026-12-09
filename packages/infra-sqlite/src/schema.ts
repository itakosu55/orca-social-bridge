import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const V2_CONTROL_PLANE_SCHEMA_VERSION = 1;

const V2_DDL_STATEMENTS = `
CREATE TABLE IF NOT EXISTS v2_migrations (
  name TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS v2_envelopes (
  source TEXT NOT NULL,
  item_key TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  sender_kind TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  PRIMARY KEY (source, item_key)
);

CREATE INDEX IF NOT EXISTS idx_v2_envelopes_conv_occurred
  ON v2_envelopes(conversation_key, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_v2_envelopes_source_occurred
  ON v2_envelopes(source, occurred_at DESC);

CREATE TABLE IF NOT EXISTS v2_config_entries (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  revision_id INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS v2_config_revisions (
  revision_id INTEGER PRIMARY KEY AUTOINCREMENT,
  changed_at TEXT NOT NULL,
  summary TEXT NOT NULL,
  snapshot_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS v2_storage_policies (
  source TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  retention_days INTEGER,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS v2_poller_cursors (
  source TEXT PRIMARY KEY,
  cursor_json TEXT NOT NULL,
  last_polled_at TEXT,
  last_success_at TEXT,
  last_error TEXT,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS v2_outbox_batches (
  batch_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  target_bot_id TEXT NOT NULL,
  webhook_ref TEXT NOT NULL,
  status TEXT NOT NULL,
  handling_status TEXT NOT NULL,
  window_state_json TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  due_at TEXT NOT NULL,
  max_wait_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v2_outbox_status_due
  ON v2_outbox_batches(status, due_at ASC);

CREATE INDEX IF NOT EXISTS idx_v2_outbox_conv_status
  ON v2_outbox_batches(conversation_key, status);

CREATE TABLE IF NOT EXISTS v2_delivery_events (
  event_id TEXT PRIMARY KEY,
  batch_id TEXT,
  source TEXT NOT NULL,
  conversation_key TEXT,
  target_bot_id TEXT,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  latency_ms INTEGER,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v2_delivery_events_created
  ON v2_delivery_events(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_v2_delivery_events_source_type
  ON v2_delivery_events(source, event_type, created_at DESC);

CREATE TABLE IF NOT EXISTS v2_metrics_hourly (
  bucket_hour TEXT NOT NULL,
  pipeline TEXT NOT NULL,
  metric TEXT NOT NULL,
  target_bot_id TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  sum_latency_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_hour, pipeline, metric, target_bot_id)
);
`;

/**
 * Idempotently applies the v2 control-plane SQLite tables and indexes.
 * Safe to execute on an existing v1 `bridge.sqlite` database without modifying v1 tables.
 */
export function migrateV2ControlPlaneSchema(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(V2_DDL_STATEMENTS);
}

/**
 * Opens a SQLite database with WAL mode enabled and applies the v2 control-plane schema.
 */
export function openControlPlaneDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
  }
  migrateV2ControlPlaneSchema(db);
  return db;
}
