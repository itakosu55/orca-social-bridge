#!/usr/bin/env node
// `orca bot tools add` から直接起動する読み取り専用 MCP サーバー CLI エントリポイント
// 優先順位:
//   1. BRIDGE_TOKEN 解決済み & ローカル bridge-daemon (/mcp) が疎通可能な場合:
//      `POST http://127.0.0.1:48731/mcp?bot=<botId>` へプロキシ転送（Daemon 一元計測）
//   2. Daemon 未到達時フォールバック:
//      - --bridge-url / BRIDGE_URL + BRIDGE_TOKEN 指定時: /v1 HTTP API 経由
//      - --db-file / DB_FILE / ./data/bridge.sqlite: SQLite WAL 直接読取（PRAGMA query_only = ON）
//      - --history-file / HISTORY_FILE: レガシー JSON 読取

import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { LocalHistoryStore, SqliteHistoryStore } from '@orca-social-bridge/core';
import {
  createHttpBridgeDataProvider,
  createSqliteDataProvider,
  createStoreDataProvider,
  DEFAULT_BRIDGE_DAEMON_URL,
  McpDaemonProxyHandler,
  McpHistoryServer,
  resolveBridgeTokenFromPaths,
  startStdioMcpServer,
  type CleSyncRpcClientOptions,
  type McpDataProvider,
  type McpJsonRpcHandler,
  type McpToolProfile,
} from './mcp-server.js';

function resolveMcpRole(rawRole: string | undefined): McpToolProfile {
  const clean = (rawRole ?? '').trim().toLowerCase();
  if (clean === 'reviewer') return 'reviewer';
  if (clean === 'readonly_external' || clean === 'readonly-external') return 'readonly_external';
  return 'standard_reader';
}

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

const args = process.argv.slice(2);
const bridgeUrl = getArgValue(args, '--bridge-url') ?? process.env.BRIDGE_URL ?? '';
const bridgeDaemonUrl =
  bridgeUrl ||
  process.env.ORCA_BRIDGE_DAEMON_URL ||
  DEFAULT_BRIDGE_DAEMON_URL;
const botId =
  getArgValue(args, '--bot-id') ??
  getArgValue(args, '--bot') ??
  process.env.ORCA_BOT_ID ??
  process.env.ORCA_BOT_NAME ??
  'unknown';
const mcpRole = resolveMcpRole(getArgValue(args, '--role') ?? process.env.ORCA_MCP_ROLE);
const explicitDbFile = getArgValue(args, '--db-file') ?? process.env.DB_FILE;
const explicitHistoryFile = getArgValue(args, '--history-file') ?? process.env.HISTORY_FILE;
const resolvedDbFile = explicitDbFile ? resolve(explicitDbFile) : undefined;
const resolvedHistoryFile = explicitHistoryFile ? resolve(explicitHistoryFile) : undefined;
const bridgeToken = resolveBridgeTokenFromPaths({
  explicitToken: getArgValue(args, '--token') ?? process.env.BRIDGE_TOKEN ?? '',
  dbFilePath: resolvedDbFile ?? resolve('./data/bridge.sqlite'),
  historyFilePath: resolvedHistoryFile,
});
const cleSyncClient: CleSyncRpcClientOptions = {
  bridgeDaemonUrl,
  bridgeToken,
};

let fallbackProvider: McpDataProvider | null = null;
let sqliteStore: SqliteHistoryStore | null = null;

if (resolvedDbFile) {
  sqliteStore = new SqliteHistoryStore({ dbPath: resolvedDbFile, readOnly: true });
  fallbackProvider = createSqliteDataProvider(sqliteStore, cleSyncClient);
} else if (resolvedHistoryFile) {
  const siblingSqlite = resolve(dirname(resolvedHistoryFile), 'bridge.sqlite');
  if (resolvedHistoryFile.endsWith('.sqlite') || resolvedHistoryFile.endsWith('.db')) {
    sqliteStore = new SqliteHistoryStore({ dbPath: resolvedHistoryFile, readOnly: true });
    fallbackProvider = createSqliteDataProvider(sqliteStore, cleSyncClient);
  } else if (existsSync(siblingSqlite)) {
    sqliteStore = new SqliteHistoryStore({ dbPath: siblingSqlite, readOnly: true });
    fallbackProvider = createSqliteDataProvider(sqliteStore, cleSyncClient);
  } else {
    fallbackProvider = createStoreDataProvider(new LocalHistoryStore({ filePath: resolvedHistoryFile }));
  }
} else if (bridgeUrl && bridgeToken) {
  fallbackProvider = createHttpBridgeDataProvider({ bridgeUrl, token: bridgeToken });
} else {
  const defaultDb = resolve('./data/bridge.sqlite');
  sqliteStore = new SqliteHistoryStore({ dbPath: defaultDb, readOnly: true });
  fallbackProvider = createSqliteDataProvider(sqliteStore, cleSyncClient);
}

const fallbackServer = new McpHistoryServer(fallbackProvider, {
  cleSyncClient,
  toolProfile: mcpRole,
  defaultBotId: botId,
});

const handler: McpJsonRpcHandler = bridgeToken
  ? new McpDaemonProxyHandler({
      daemonUrl: bridgeDaemonUrl,
      token: bridgeToken,
      botId,
      role: mcpRole,
      fallbackServer,
    })
  : fallbackServer;

const handle = startStdioMcpServer(handler);

const cleanup = () => {
  handle.close();
  sqliteStore?.close(false);
};

process.once('SIGINT', cleanup);
process.once('SIGTERM', cleanup);
process.stdin.once('end', () => {
  sqliteStore?.close(false);
});
