import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const V2_CONTROL_PLANE_SCHEMA_VERSION = 2;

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

CREATE TABLE IF NOT EXISTS v2_review_bot_states (
  bot_id TEXT PRIMARY KEY,
  bootstrap_rowid INTEGER NOT NULL DEFAULT 0,
  bootstrap_at TEXT NOT NULL,
  last_successful_batch_id TEXT,
  last_successful_at TEXT,
  last_cle_assignments_sync_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS v2_review_cursors (
  bot_id TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  platform TEXT NOT NULL,
  last_reviewed_rowid INTEGER NOT NULL DEFAULT 0,
  last_reviewed_captured_at TEXT,
  last_reviewed_effective_ts TEXT,
  last_reviewed_message_id TEXT,
  last_batch_id TEXT,
  last_status TEXT NOT NULL DEFAULT 'reviewed',
  skip_reason TEXT,
  reviewed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (bot_id, conversation_key)
);

CREATE INDEX IF NOT EXISTS idx_v2_review_cursors_bot_platform
  ON v2_review_cursors(bot_id, platform, updated_at DESC);

CREATE TABLE IF NOT EXISTS v2_review_batches (
  batch_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  status TEXT NOT NULL,
  snapshot_max_rowid INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  committed_at TEXT,
  total_conversations INTEGER NOT NULL DEFAULT 0,
  tier1_count INTEGER NOT NULL DEFAULT 0,
  tier2_count INTEGER NOT NULL DEFAULT 0,
  tier3_skipped_count INTEGER NOT NULL DEFAULT 0,
  cle_assignments_count INTEGER NOT NULL DEFAULT 0,
  summary_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_v2_review_batches_bot_status
  ON v2_review_batches(bot_id, status, started_at DESC);

CREATE TABLE IF NOT EXISTS v2_review_batch_items (
  batch_id TEXT NOT NULL REFERENCES v2_review_batches(batch_id) ON DELETE CASCADE,
  conversation_key TEXT NOT NULL,
  platform TEXT NOT NULL,
  tier INTEGER NOT NULL,
  from_rowid INTEGER NOT NULL,
  to_rowid INTEGER NOT NULL,
  message_count INTEGER NOT NULL,
  from_effective_ts TEXT,
  to_effective_ts TEXT,
  delivered_inline INTEGER NOT NULL DEFAULT 0,
  viewed_detail INTEGER NOT NULL DEFAULT 0,
  has_unread_pages INTEGER NOT NULL DEFAULT 0,
  commit_status TEXT NOT NULL DEFAULT 'pending',
  skip_reason TEXT,
  triage_reason TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (batch_id, conversation_key)
);

CREATE INDEX IF NOT EXISTS idx_v2_review_batch_items_conv
  ON v2_review_batch_items(conversation_key, updated_at DESC);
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
