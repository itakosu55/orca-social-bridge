#!/usr/bin/env node
// `orca bot tools add` から直接起動する読み取り専用 MCP サーバー CLI エントリポイント

import { resolve } from 'node:path';
import { LocalHistoryStore } from '@orca-social-bridge/core';
import {
  createHttpBridgeDataProvider,
  createStoreDataProvider,
  McpHistoryServer,
  startStdioMcpServer,
} from './mcp-server.js';

function getArgValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

const args = process.argv.slice(2);
const bridgeUrl = getArgValue(args, '--bridge-url') ?? process.env.BRIDGE_URL ?? '';
const bridgeToken = process.env.BRIDGE_TOKEN ?? '';
const historyFile = resolve(getArgValue(args, '--history-file') ?? process.env.HISTORY_FILE ?? './data/history.json');

const provider =
  bridgeUrl && bridgeToken
    ? createHttpBridgeDataProvider({ bridgeUrl, token: bridgeToken })
    : createStoreDataProvider(new LocalHistoryStore({ filePath: historyFile }));

const server = new McpHistoryServer(provider);
startStdioMcpServer(server);
