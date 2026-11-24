import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { LocalHistoryStore, SCHEMA_VERSION, type NormalizedMessageEvent } from '@orca-social-bridge/core';
import {
  createStoreDataProvider,
  McpHistoryServer,
  startStdioMcpServer,
} from '@orca-social-bridge/orca-sink';

function makeEvent(id: string, content: string, ts: string, conversationKey = 'discord:channel:dm-42'): NormalizedMessageEvent {
  return {
    schemaVersion: SCHEMA_VERSION,
    platform: 'discord',
    source: 'browser-cdp',
    eventType: 'message_create',
    deliveryMode: 'realtime',
    conversationKey,
    scope: 'dm',
    guild: null,
    channel: { id: 'dm-42', name: null, parentId: null },
    message: {
      id,
      authorId: 'u-1',
      authorName: 'アリス',
      authorIsBot: false,
      isSelf: false,
      mentionsSelf: false,
      mentionedUserIds: [],
      repliedToUserId: null,
      content,
      forwards: [],
      attachments: [],
      embedCount: 0,
      timestamp: ts,
      capturedAt: ts,
      jumpUrl: `https://discord.com/channels/@me/dm-42/${id}`,
    },
  };
}

describe('orca-sink: 読み取り専用 MCP サーバー (JSON-RPC / stdio)', () => {
  it('initialize / tools/list / list_conversations / get_recent_messages / get_message_context が動作すること', async () => {
    const store = new LocalHistoryStore();
    store.upsert(makeEvent('m1', '最初のメッセージ', '2026-11-24T10:00:00.000Z'));
    store.upsert(makeEvent('m2', '2件目のメッセージ', '2026-11-24T10:01:00.000Z'));
    store.upsert(makeEvent('m3', '3件目のメッセージ', '2026-11-24T10:02:00.000Z'));

    const server = new McpHistoryServer(createStoreDataProvider(store));

    // initialize
    const initRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    expect(initRes?.result).toMatchObject({
      protocolVersion: '2024-11-05',
      serverInfo: { name: 'orca-social-bridge-mcp' },
    });

    // tools/list: 読み取り専用 3 ツールのみ公開（送信・削除系ツールが存在しないこと）
    const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = (listRes?.result as { tools: Array<{ name: string }> }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      'list_conversations',
      'get_recent_messages',
      'get_message_context',
    ]);

    // list_conversations
    const convCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'list_conversations', arguments: { platform: 'discord', limit: 10 } },
    });
    const convText = (convCall?.result as { content: Array<{ text: string }> }).content[0]!.text;
    const convData = JSON.parse(convText) as { count: number; conversations: Array<{ conversationKey: string }>; note: string };
    expect(convData.count).toBe(1);
    expect(convData.conversations[0]?.conversationKey).toBe('discord:channel:dm-42');
    expect(convData.note).toContain('自動送信は禁止');

    // get_recent_messages
    const recentCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'get_recent_messages', arguments: { conversationKey: 'discord:channel:dm-42', limit: 2 } },
    });
    const recentData = JSON.parse(
      (recentCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as { messages: NormalizedMessageEvent[] };
    expect(recentData.messages.map((m) => m.message.id)).toEqual(['m2', 'm3']);

    // get_message_context
    const ctxCall = await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'get_message_context',
        arguments: { conversationKey: 'discord:channel:dm-42', messageId: 'm2', before: 1, after: 1 },
      },
    });
    const ctxData = JSON.parse(
      (ctxCall?.result as { content: Array<{ text: string }> }).content[0]!.text,
    ) as {
      target: NormalizedMessageEvent | null;
      before: NormalizedMessageEvent[];
      after: NormalizedMessageEvent[];
    };
    expect(ctxData.target?.message.id).toBe('m2');
    expect(ctxData.before.map((m) => m.message.id)).toEqual(['m1']);
    expect(ctxData.after.map((m) => m.message.id)).toEqual(['m3']);
  });

  it('stdio ストリーム上で改行区切り JSON-RPC 2.0 応答を返せること', async () => {
    const store = new LocalHistoryStore();
    store.upsert(makeEvent('m1', 'stdioテスト', '2026-11-24T10:00:00.000Z'));
    const server = new McpHistoryServer(createStoreDataProvider(store));

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on('data', (chunk) => {
      lines.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    });

    const handle = startStdioMcpServer(server, input, output);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'tools/list' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' })}\n`);

    await new Promise((r) => setTimeout(r, 50));
    handle.close();

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).id).toBe(10);
    expect(JSON.parse(lines[1]!).id).toBe(11);
  });
});
