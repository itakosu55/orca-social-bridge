#!/usr/bin/env node
// `orca bot tools add` から直接起動する読み取り専用 MCP サーバー CLI エントリポイント
// 優先順位:
//   1. --bridge-url / BRIDGE_URL + BRIDGE_TOKEN 指定時: ローカル daemon HTTP API 経由
//   2. --db-file / DB_FILE 指定時: SQLite WAL 直接読取（PRAGMA query_only = ON）
//   3. --history-file / HISTORY_FILE のみ指定時: 同一フォルダに bridge.sqlite があれば自動昇格、無ければレガシー JSON 読取
//   4. 未指定時: ./data/bridge.sqlite を読み取り専用で参照

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { LocalHistoryStore, SqliteHistoryStore } from '@orca-social-bridge/core';
import {
  createHttpBridgeDataProvider,
  createSqliteDataProvider,
  createStoreDataProvider,
  DEFAULT_BRIDGE_DAEMON_URL,
  McpHistoryServer,
  startStdioMcpServer,
  type CleSyncRpcClientOptions,
  type McpDataProvider,
} from './mcp-server.js';

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function resolveBridgeTokenForSync(explicitToken: string): string {
  if (explicitToken) return explicitToken;
  try {
    const envPath = resolve('./.env');
    if (existsSync(envPath)) {
      const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        if (line.startsWith('BRIDGE_TOKEN=')) {
          const val = line.slice('BRIDGE_TOKEN='.length).trim().replace(/^["']|["']$/g, '');
          if (val) return val;
        }
      }
    }
  } catch {
    // ignore
  }
  try {
    const localTokenPath = resolve('./data/bridge-token.local');
    if (existsSync(localTokenPath)) {
      const val = readFileSync(localTokenPath, 'utf8').trim();
      if (val) return val;
    }
  } catch {
    // ignore
  }
  return '';
}

const args = process.argv.slice(2);
const bridgeUrl = getArgValue(args, '--bridge-url') ?? process.env.BRIDGE_URL ?? '';
const bridgeDaemonUrl =
  process.env.ORCA_BRIDGE_DAEMON_URL ?? (bridgeUrl || DEFAULT_BRIDGE_DAEMON_URL);
const bridgeToken = resolveBridgeTokenForSync(process.env.BRIDGE_TOKEN ?? '');
const cleSyncClient: CleSyncRpcClientOptions = {
  bridgeDaemonUrl,
  bridgeToken,
};
const explicitDbFile = getArgValue(args, '--db-file') ?? process.env.DB_FILE;
const explicitHistoryFile = getArgValue(args, '--history-file') ?? process.env.HISTORY_FILE;

let provider: McpDataProvider;
let sqliteStore: SqliteHistoryStore | null = null;

if (bridgeUrl && bridgeToken) {
  provider = createHttpBridgeDataProvider({ bridgeUrl, token: bridgeToken });
} else if (explicitDbFile) {
  sqliteStore = new SqliteHistoryStore({ dbPath: resolve(explicitDbFile), readOnly: true });
  provider = createSqliteDataProvider(sqliteStore, cleSyncClient);
} else if (explicitHistoryFile) {
  const resolvedHistory = resolve(explicitHistoryFile);
  const siblingSqlite = resolve(dirname(resolvedHistory), 'bridge.sqlite');
  if (resolvedHistory.endsWith('.sqlite') || resolvedHistory.endsWith('.db')) {
    sqliteStore = new SqliteHistoryStore({ dbPath: resolvedHistory, readOnly: true });
    provider = createSqliteDataProvider(sqliteStore, cleSyncClient);
  } else if (existsSync(siblingSqlite)) {
    sqliteStore = new SqliteHistoryStore({ dbPath: siblingSqlite, readOnly: true });
    provider = createSqliteDataProvider(sqliteStore, cleSyncClient);
  } else {
    provider = createStoreDataProvider(new LocalHistoryStore({ filePath: resolvedHistory }));
  }
} else {
  const defaultDb = resolve('./data/bridge.sqlite');
  sqliteStore = new SqliteHistoryStore({ dbPath: defaultDb, readOnly: true });
  provider = createSqliteDataProvider(sqliteStore, cleSyncClient);
}

const server = new McpHistoryServer(provider, { cleSyncClient });
const handle = startStdioMcpServer(server);

const cleanup = () => {
  handle.close();
  sqliteStore?.close(false);
};

process.once('SIGINT', cleanup);
process.once('SIGTERM', cleanup);
process.stdin.once('end', () => {
  sqliteStore?.close(false);
});
