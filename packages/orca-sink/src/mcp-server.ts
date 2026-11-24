// `orca bot tools add` で登録できる読み取り専用 MCP サーバー（stdio / JSON-RPC 2.0）
// 外部メッセージの送信・削除機能は一切提供せず、ローカル履歴の参照ツールのみを公開する。

import { createInterface } from 'node:readline';
import {
  isLoopbackUrl,
  LocalHistoryStore,
  type ConversationScope,
  type ConversationSummary,
  type NormalizedMessageEvent,
} from '@orca-social-bridge/core';
import { UNTRUSTED_DATA_NOTE } from './webhook-client.js';

export interface McpDataProvider {
  listConversations(opts?: {
    platform?: string;
    scope?: ConversationScope;
    limit?: number;
  }): Promise<ConversationSummary[]>;
  getRecentMessages(conversationKey: string, limit?: number): Promise<NormalizedMessageEvent[]>;
  getMessageContext(
    conversationKey: string,
    messageId: string,
    opts?: { before?: number; after?: number },
  ): Promise<{
    target: NormalizedMessageEvent | null;
    before: NormalizedMessageEvent[];
    after: NormalizedMessageEvent[];
  }>;
}

/**
 * ローカル履歴ストア（ファイル永続化時は毎回再読込）をデータ源にするプロバイダ。
 */
export function createStoreDataProvider(store: LocalHistoryStore): McpDataProvider {
  return {
    async listConversations(opts) {
      store.reloadFromDisk();
      return store.listConversations(opts);
    },
    async getRecentMessages(conversationKey, limit) {
      store.reloadFromDisk();
      return store.getRecentMessages(conversationKey, limit);
    },
    async getMessageContext(conversationKey, messageId, opts) {
      store.reloadFromDisk();
      return store.getMessageContext(conversationKey, messageId, opts);
    },
  };
}

/**
 * 稼働中のローカル `bridge-daemon` HTTP API（127.0.0.1 限定）をデータ源にするプロバイダ。
 */
export function createHttpBridgeDataProvider(opts: {
  bridgeUrl: string;
  token: string;
  fetch?: typeof fetch;
}): McpDataProvider {
  if (!isLoopbackUrl(opts.bridgeUrl)) {
    throw new Error('MCP ブリッジ参照先は 127.0.0.1 / localhost のみ指定できます');
  }
  const baseUrl = opts.bridgeUrl.replace(/\/+$/, '');
  const doFetch = opts.fetch ?? fetch;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.token}`,
  };

  async function getJson<T>(pathWithQuery: string): Promise<T> {
    const res = await doFetch(`${baseUrl}${pathWithQuery}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`ローカルブリッジ API 呼び出し失敗 (HTTP ${res.status})`);
    }
    return (await res.json()) as T;
  }

  return {
    async listConversations(params) {
      const qs = new URLSearchParams();
      if (params?.platform) qs.set('platform', params.platform);
      if (params?.scope) qs.set('scope', params.scope);
      if (params?.limit !== undefined) qs.set('limit', String(params.limit));
      const query = qs.toString();
      const data = await getJson<{ conversations: ConversationSummary[] }>(
        `/v1/conversations${query ? `?${query}` : ''}`,
      );
      return data.conversations ?? [];
    },
    async getRecentMessages(conversationKey, limit = 20) {
      const qs = new URLSearchParams({
        conversationKey,
        limit: String(limit),
      });
      const data = await getJson<{ messages: NormalizedMessageEvent[] }>(`/v1/messages?${qs.toString()}`);
      return data.messages ?? [];
    },
    async getMessageContext(conversationKey, messageId, params) {
      const qs = new URLSearchParams({
        conversationKey,
        messageId,
        before: String(params?.before ?? 8),
        after: String(params?.after ?? 4),
      });
      const data = await getJson<{
        target: NormalizedMessageEvent | null;
        before: NormalizedMessageEvent[];
        after: NormalizedMessageEvent[];
      }>(`/v1/messages?${qs.toString()}`);
      return {
        target: data.target ?? null,
        before: data.before ?? [],
        after: data.after ?? [],
      };
    },
  };
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

export const MCP_TOOLS = [
  {
    name: 'list_conversations',
    description:
      'ローカルブリッジに保存されている SNS 会話（DM・サーバーチャンネル・スレッド等）の一覧を新しい順に取得します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      properties: {
        platform: {
          type: 'string',
          description: 'SNS プラットフォームで絞り込み（例: discord）',
        },
        scope: {
          type: 'string',
          enum: ['dm', 'guild', 'group', 'unknown'],
          description: '会話スコープで絞り込み',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 200,
          description: '最大取得件数（既定 30）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_recent_messages',
    description:
      '指定した conversationKey の直近メッセージ履歴を時系列順（古→新）で取得します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      required: ['conversationKey'],
      properties: {
        conversationKey: {
          type: 'string',
          description: '会話キー（例: discord:channel:1234567890）',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: '最大取得件数（既定 20）',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_message_context',
    description:
      '指定した会話・メッセージ ID を中心に前後メッセージの文脈を取得します（読み取り専用）。',
    inputSchema: {
      type: 'object',
      required: ['conversationKey', 'messageId'],
      properties: {
        conversationKey: {
          type: 'string',
          description: '会話キー（例: discord:channel:1234567890）',
        },
        messageId: {
          type: 'string',
          description: '対象メッセージ ID',
        },
        before: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: '直前の件数（既定 8）',
        },
        after: {
          type: 'integer',
          minimum: 0,
          maximum: 50,
          description: '直後の件数（既定 4）',
        },
      },
      additionalProperties: false,
    },
  },
] as const;

const SUPPORTED_PROTOCOL_VERSION = '2024-11-05';

export class McpHistoryServer {
  constructor(private readonly provider: McpDataProvider) {}

  async handleMessage(raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== 'object') {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const req = raw as Partial<JsonRpcRequest>;
    const id = req.id !== undefined ? req.id : null;
    const isNotification = req.id === undefined;

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      };
    }

    if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
      return null;
    }

    if (req.method === 'initialize') {
      const requestedVersion =
        typeof req.params?.protocolVersion === 'string'
          ? req.params.protocolVersion
          : SUPPORTED_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'orca-social-bridge-mcp',
            version: '0.1.0',
          },
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: MCP_TOOLS,
        },
      };
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const toolName = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : {};

      try {
        const resultData = await this.executeTool(toolName, args);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    note: UNTRUSTED_DATA_NOTE,
                    ...resultData,
                  },
                  null,
                  2,
                ),
              },
            ],
          },
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [
              {
                type: 'text',
                text: err instanceof Error ? err.message : String(err),
              },
            ],
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  private async executeTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (name === 'list_conversations') {
      const platform = typeof args.platform === 'string' && args.platform.trim() ? args.platform.trim() : undefined;
      const scope =
        typeof args.scope === 'string' && ['dm', 'guild', 'group', 'unknown'].includes(args.scope)
          ? (args.scope as ConversationScope)
          : undefined;
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 30;
      const conversations = await this.provider.listConversations({ platform, scope, limit });
      return { count: conversations.length, conversations };
    }

    if (name === 'get_recent_messages') {
      const conversationKey = typeof args.conversationKey === 'string' ? args.conversationKey.trim() : '';
      if (!conversationKey) {
        throw new Error('conversationKey は必須です');
      }
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : 20;
      const messages = await this.provider.getRecentMessages(conversationKey, limit);
      return { conversationKey, count: messages.length, messages };
    }

    if (name === 'get_message_context') {
      const conversationKey = typeof args.conversationKey === 'string' ? args.conversationKey.trim() : '';
      const messageId = typeof args.messageId === 'string' ? args.messageId.trim() : '';
      if (!conversationKey || !messageId) {
        throw new Error('conversationKey と messageId は必須です');
      }
      const before = typeof args.before === 'number' && Number.isFinite(args.before) ? Math.floor(args.before) : 8;
      const after = typeof args.after === 'number' && Number.isFinite(args.after) ? Math.floor(args.after) : 4;
      const ctx = await this.provider.getMessageContext(conversationKey, messageId, { before, after });
      return { conversationKey, messageId, ...ctx };
    }

    throw new Error(`未定義のツールです: ${name}`);
  }
}

/**
 * 改行区切り JSON-RPC 2.0（MCP stdio トランスポート）でサーバーを起動する。
 */
export function startStdioMcpServer(
  server: McpHistoryServer,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): { close: () => void } {
  const rl = createInterface({ input, crlfDelay: Infinity });

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void (async () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        const parseErr: JsonRpcResponse = {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        };
        output.write(`${JSON.stringify(parseErr)}\n`);
        return;
      }

      const response = await server.handleMessage(parsed);
      if (response) {
        output.write(`${JSON.stringify(response)}\n`);
      }
    })();
  });

  return {
    close: () => rl.close(),
  };
}
