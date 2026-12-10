import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteHistoryStore } from '@orca-social-bridge/core';
import {
  McpDaemonProxyHandler,
  McpHistoryServer,
  createSqliteDataProvider,
  resolveBridgeTokenFromPaths,
} from '@orca-social-bridge/orca-sink';
import {
  createBridgeServer,
  loadBridgeConfig,
  OrcaTopologyInspector,
  type BridgeDaemonConfig,
  type BridgeServerHandle,
} from '@orca-social-bridge/bridge-daemon';

const tempDirs: string[] = [];
const handles: BridgeServerHandle[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'osb-v2-mcp-topo-'));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(dir: string): BridgeDaemonConfig {
  return loadBridgeConfig(
    {
      PORT: '0',
      BRIDGE_TOKEN: 'mcp-token-9988',
      DRY_RUN: 'true',
      DB_FILE: join(dir, 'bridge.sqlite'),
      SECRETS_FILE: join(dir, 'secrets.json'),
    },
    { envFile: '__nonexistent__.env', cwd: dir },
  );
}

afterEach(async () => {
  while (handles.length > 0) {
    await handles.pop()!.stop();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Daemon /mcp telemetry, McpDaemonProxyHandler & OrcaTopologyInspector', () => {
  it('serves MCP JSON-RPC 2.0 on POST /mcp, meters per-bot tool calls/errors, and falls back to SQLite when unreachable', async () => {
    const dir = makeTempDir();
    const handle = createBridgeServer({ config: makeConfig(dir) });
    handles.push(handle);

    // Seed a searchable message
    handle.store.ingestBatch({
      events: [
        {
          schemaVersion: '1',
          platform: 'discord',
          source: 'browser-cdp',
          eventType: 'message_create',
          deliveryMode: 'realtime',
          conversationKey: 'discord:channel:ch-mcp',
          scope: 'guild',
          guild: { id: 'g-mcp', name: 'Workspace' },
          channel: { id: 'ch-mcp', name: 'general', parentId: null },
          message: {
            id: 'msg-mcp-1',
            authorId: 'u-1',
            authorName: 'Alice',
            authorIsBot: false,
            isSelf: false,
            mentionsSelf: false,
            mentionedUserIds: [],
            repliedToUserId: null,
            content: 'DaemonMcpSearchToken123',
            forwards: [],
            attachments: [],
            embedCount: 0,
            timestamp: '2026-12-09T09:00:00.000Z',
            capturedAt: '2026-12-09T09:00:01.000Z',
            jumpUrl: null,
          },
        },
      ],
    });

    const { url } = await handle.start();

    // 1. Direct POST /mcp with ?bot=inbox-router
    const initRes = await fetch(`${url}/mcp?bot=inbox-router`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer mcp-token-9988',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    });
    expect(initRes.status).toBe(200);

    // Notification returns 202
    const notifRes = await fetch(`${url}/mcp?bot=inbox-router`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer mcp-token-9988',
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    // 2. McpDaemonProxyHandler forwards stdio JSON-RPC to Daemon /mcp
    const readOnlyFallback = new SqliteHistoryStore({ dbPath: join(dir, 'bridge.sqlite'), readOnly: true });
    const fallbackServer = new McpHistoryServer(createSqliteDataProvider(readOnlyFallback));

    const proxy = new McpDaemonProxyHandler({
      daemonUrl: url,
      token: 'mcp-token-9988',
      botId: 'academic-bot',
      fallbackServer,
    });

    const searchRes = await proxy.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'search_messages', arguments: { query: 'DaemonMcpSearchToken123' } },
    });
    const searchText = (searchRes?.result as { content: Array<{ text: string }> })?.content[0]?.text ?? '';
    expect(searchText).toContain('DaemonMcpSearchToken123');

    // Also trigger an error call to verify error count metering
    await proxy.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'nonexistent_tool', arguments: {} },
    });

    // Check /v2/mcp/clients and /v2/metrics?pipeline=mcp
    const clientsRes = await fetch(`${url}/v2/mcp/clients`, {
      headers: { authorization: 'Bearer mcp-token-9988' },
    });
    const clientsJson = (await clientsRes.json()) as {
      clients: Array<{ botId: string; totalCalls: number; totalErrors: number; tools: Record<string, { calls: number; errors: number }> }>;
    };
    const academic = clientsJson.clients.find((c) => c.botId === 'academic-bot');
    expect(academic).toBeDefined();
    expect(academic?.totalCalls).toBe(2);
    expect(academic?.totalErrors).toBe(1);
    expect(academic?.tools.search_messages?.calls).toBe(1);

    const mcpMetricsRes = await fetch(`${url}/v2/metrics?pipeline=mcp&hours=24`, {
      headers: { authorization: 'Bearer mcp-token-9988' },
    });
    const mcpMetricsJson = (await mcpMetricsRes.json()) as {
      metrics: Array<{ targetBotId: string; metric: string; count: number }>;
    };
    expect(
      mcpMetricsJson.metrics.some(
        (m) => m.targetBotId === 'academic-bot' && m.metric === 'tool:search_messages:calls' && m.count === 1,
      ),
    ).toBe(true);

    // 3. Stop daemon -> McpDaemonProxyHandler gracefully falls back to local read-only SQLite!
    await handle.stop();
    handles.pop();

    const fallbackSearch = await proxy.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'search_messages', arguments: { query: 'DaemonMcpSearchToken123' } },
    });
    const fallbackText = (fallbackSearch?.result as { content: Array<{ text: string }> })?.content[0]?.text ?? '';
    expect(fallbackText).toContain('DaemonMcpSearchToken123');

    readOnlyFallback.close(false);
  });

  it('inspects Orca CLI & local agent MCP/skills with drift warnings, caching, and strict secret redaction', async () => {
    const dir = makeTempDir();
    const mcpConfigPath = join(dir, 'mcp_config.json');
    const pluginsDir = join(dir, 'plugins');
    mkdirSync(join(pluginsDir, 'gdrive-plugin', 'skills', 'gdrive'), { recursive: true });

    writeFileSync(
      mcpConfigPath,
      JSON.stringify({
        mcpServers: {
          'remote-mcp': {
            serverUrl: 'https://mcp.example.com/v1/sse?apiKey=SUPER_SECRET_QUERY_TOKEN',
            headers: { Authorization: 'Bearer SUPER_SECRET_HEADER_TOKEN' },
            oauth: { clientSecret: 'SUPER_SECRET_OAUTH_VALUE' },
            disabledTools: ['dangerous_write'],
          },
          'local-stdio': {
            command: '/usr/local/bin/local-tool',
            env: { API_TOKEN: 'SUPER_SECRET_ENV_VALUE' },
          },
        },
      }),
      'utf8',
    );

    writeFileSync(
      join(pluginsDir, 'gdrive-plugin', 'skills', 'gdrive', 'SKILL.md'),
      '---\nname: gdrive\ndescription: Browse Google Drive files\n---\n# gdrive\n',
      'utf8',
    );

    let cliCalls = 0;
    const inspector = new OrcaTopologyInspector({
      agentMcpConfigPath: mcpConfigPath,
      agentPluginsDir: pluginsDir,
      cacheTtlMs: 60_000,
      getVaultSecretsMetadata: () => [
        { key: 'webhook.inbox-router.url', configured: true, maskedValue: 'ht****ok', updatedAt: '2026-12-09T00:00:00Z' },
      ],
      getRoutingTable: () => ({
        version: 1,
        defaultAction: { type: 'store_only' },
        rules: [
          {
            id: 'r1',
            name: 'Rule 1',
            priority: 10,
            enabled: true,
            when: { op: 'eq', field: 'source', value: 'gmail' },
            action: { type: 'deliver', targetBotId: 'community-bot', webhookRef: 'community-bot' },
          },
        ],
      }),
      execRunner: async (_file, args) => {
        cliCalls += 1;
        const joined = args.join(' ');
        if (joined.startsWith('bot list')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { name: 'inbox-router', status: 'active' },
              { name: 'academic-bot', status: 'active' },
            ]),
          };
        }
        if (joined.startsWith('automations list')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { id: 'auto-1', bot: 'inbox-router', enabled: false, triggerType: 'webhook' },
            ]),
          };
        }
        if (joined.startsWith('webhooks list --bot inbox-router')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ id: 'wh-1', name: 'inbox-hook', enabled: true }]),
          };
        }
        if (joined.startsWith('webhooks list --bot academic-bot')) {
          return { exitCode: 0, stderr: '', stdout: JSON.stringify([]) };
        }
        if (joined.startsWith('bot tools --bot inbox-router')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({ own: ['orca-social-bridge-mcp'], inherited: ['bash'], problems: [] }),
          };
        }
        if (joined.startsWith('bot tools --bot academic-bot')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({ own: [], inherited: [], problems: ['missing bridge token'] }),
          };
        }
        return { exitCode: 1, stderr: 'unknown', stdout: '' };
      },
    });

    const snap1 = await inspector.inspect();
    expect(snap1.cached).toBe(false);
    expect(snap1.orca.available).toBe(true);
    expect(snap1.orca.bots.map((b) => b.name)).toEqual(['inbox-router', 'academic-bot']);

    // Drift warnings detected (academic-bot is unrelated -> zero warnings for it)
    const warningCodes = snap1.warnings.map((w) => w.code);
    expect(warningCodes).toContain('webhook_target_automation_disabled');
    expect(warningCodes).toContain('rule_target_missing_vault_webhook');
    expect(warningCodes).not.toContain('bot_missing_webhook');
    expect(snap1.warnings.some((w) => w.entityId === 'academic-bot')).toBe(false);
    expect(snap1.nodes.find((n) => n.id === 'bot:academic-bot')?.meta.visibleByDefault).toBe(false);

    // Secret redaction on mcp_config.json
    const serialized = JSON.stringify(snap1);
    expect(serialized).not.toContain('SUPER_SECRET_QUERY_TOKEN');
    expect(serialized).not.toContain('SUPER_SECRET_HEADER_TOKEN');
    expect(serialized).not.toContain('SUPER_SECRET_OAUTH_VALUE');
    expect(serialized).not.toContain('SUPER_SECRET_ENV_VALUE');

    const remoteSrv = snap1.agent.mcpServers.find((s) => s.name === 'remote-mcp');
    expect(remoteSrv?.urlDisplay).toBe('https://mcp.example.com/v1/sse');
    expect(remoteSrv?.disabledTools).toEqual(['dangerous_write']);
    expect(snap1.agent.skills).toEqual([
      { plugin: 'gdrive-plugin', name: 'gdrive', description: 'Browse Google Drive files' },
    ]);

    // Cached call does not re-invoke CLI
    const callsBeforeCache = cliCalls;
    const snap2 = await inspector.inspect();
    expect(snap2.cached).toBe(true);
    expect(cliCalls).toBe(callsBeforeCache);

    // ?refresh=1 forces re-inspection
    const snap3 = await inspector.inspect({ refresh: true });
    expect(snap3.cached).toBe(false);
    expect(cliCalls).toBeGreaterThan(callsBeforeCache);

    // Graceful degradation when orca CLI is absent
    const missingCliInspector = new OrcaTopologyInspector({
      agentMcpConfigPath: join(dir, 'missing.json'),
      agentPluginsDir: join(dir, 'missing-plugins'),
      execRunner: async () => ({ exitCode: 127, stdout: '', stderr: 'not found' }),
    });
    const degraded = await missingCliInspector.inspect();
    expect(degraded.orca.available).toBe(false);
    expect(degraded.warnings.some((w) => w.code === 'orca_cli_unavailable')).toBe(true);
  });

  it('resolves BRIDGE_TOKEN from data/secrets.json and unwraps live Orca CLI result envelopes', async () => {
    const dir = makeTempDir();
    const dataDir = join(dir, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, 'secrets.json'),
      JSON.stringify({ version: 1, secrets: { 'bridge.token': { value: 'vault-secret-tok-777', updatedAt: '2026-12-09T00:00:00Z' } } }),
      'utf8',
    );
    expect(resolveBridgeTokenFromPaths({ dbFilePath: join(dataDir, 'bridge.sqlite'), cwd: dir })).toBe('vault-secret-tok-777');

    const inspector = new OrcaTopologyInspector({
      agentMcpConfigPath: join(dir, 'missing.json'),
      agentPluginsDir: join(dir, 'missing-plugins'),
      getVaultSecretsMetadata: () => [
        { key: 'webhook.default.url', configured: true, maskedValue: 'ht****dc', updatedAt: '2026-12-09T00:00:00Z' },
      ],
      getRoutingTable: () => ({
        version: 1,
        defaultAction: { type: 'store_only' },
        rules: [
          {
            id: 'r-dc',
            name: 'Discord Rule',
            priority: 100,
            enabled: true,
            when: { op: 'eq', field: 'source', value: 'discord' },
            action: { type: 'deliver', targetBotId: 'Router Bot', webhookRef: 'default' },
          },
        ],
      }),
      execRunner: async (_file, args) => {
        const joined = args.join(' ');
        if (joined.startsWith('bot list')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: { bots: [{ id: 'bot-uuid-1', name: 'Router Bot', paused: false }] },
            }),
          };
        }
        if (joined.startsWith('automations list')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                automations: [
                  {
                    id: 'auto-1',
                    name: 'Discord Inbound',
                    bot: { botId: 'bot-uuid-1' },
                    enabled: true,
                    on: [{ source: 'webhook' }],
                  },
                ],
              },
            }),
          };
        }
        if (joined.startsWith('webhooks list')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: {
                hooks: [{ hookId: 'wh_12345', state: 'live', automationName: 'Discord Inbound' }],
              },
            }),
          };
        }
        if (joined.startsWith('bot tools')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({
              ok: true,
              result: { own: [{ name: 'orca-social-bridge' }], inherited: [], problems: {} },
            }),
          };
        }
        return { exitCode: 1, stderr: 'unknown', stdout: '' };
      },
    });

    const snap = await inspector.inspect();
    expect(snap.orca.available).toBe(true);
    expect(snap.orca.bots).toEqual([{ id: 'bot-uuid-1', name: 'Router Bot', status: 'active' }]);
    expect(snap.orca.automations[0]?.bot).toBe('Router Bot');
    expect(snap.orca.automations[0]?.triggerType).toBe('webhook');
    expect(snap.orca.webhooksByBot['bot-uuid-1']?.[0]?.id).toBe('wh_12345');
    expect(snap.warnings.filter((w) => w.code === 'rule_target_missing_vault_webhook')).toHaveLength(0);
    expect(snap.nodes.some((n) => n.id === 'bot:default')).toBe(false);
  });

  it('enforces opt-in Drift Diagnostics rules (2-A) and topology visibility metadata across all bot categories', async () => {
    const dir = makeTempDir();
    const inspector = new OrcaTopologyInspector({
      agentMcpConfigPath: join(dir, 'missing.json'),
      agentPluginsDir: join(dir, 'missing-plugins'),
      getWebhookBotOptIn: () => ({
        version: 1,
        optInBotIds: ['Alpha Bot', 'Ops Bot'],
      }),
      getVaultSecretsMetadata: () => [
        { key: 'webhook.Alpha Bot.url', configured: true, maskedValue: 'ht****ab', updatedAt: '2026-12-09T00:00:00Z' },
        { key: 'webhook.Dormant Bot.url', configured: true, maskedValue: 'ht****cd', updatedAt: '2026-12-09T00:00:00Z' },
      ],
      getRoutingTable: () => ({
        version: 1,
        defaultAction: { type: 'deliver', targetBotId: 'Rule Misconfig Bot', webhookRef: 'Rule Misconfig Bot' },
        rules: [
          {
            id: 'r-alpha',
            name: 'Route Alpha',
            priority: 100,
            enabled: true,
            when: { op: 'eq', field: 'source', value: 'discord' },
            action: { type: 'deliver', targetBotId: 'Alpha Bot', webhookRef: 'Alpha Bot' },
          },
        ],
      }),
      execRunner: async (_file, args) => {
        const joined = args.join(' ');
        if (joined.startsWith('bot list')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { name: 'Alpha Bot', status: 'active' },
              { name: 'Ops Bot', status: 'active' },
              { name: 'Candidate Bot', status: 'active' },
              { name: 'Unrelated Bot', status: 'active' },
              { name: 'Dormant Bot', status: 'active' },
            ]),
          };
        }
        if (joined.startsWith('automations list')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([
              { id: 'a-alpha', bot: 'Alpha Bot', enabled: true, triggerType: 'webhook' },
              { id: 'a-cand', bot: 'Candidate Bot', enabled: true, triggerType: 'webhook' },
            ]),
          };
        }
        if (joined.startsWith('webhooks list --bot Alpha Bot')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ id: 'wh-alpha', name: 'Alpha Hook', enabled: true }]),
          };
        }
        if (joined.startsWith('webhooks list --bot Candidate Bot')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ id: 'wh-cand', name: 'Candidate Hook', enabled: true }]),
          };
        }
        if (joined.startsWith('webhooks list')) {
          return { exitCode: 0, stderr: '', stdout: JSON.stringify([]) };
        }
        if (joined.startsWith('bot tools --bot Alpha Bot')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({ own: ['orca-social-bridge'], inherited: [], problems: ['stale mcp url'] }),
          };
        }
        if (joined.startsWith('bot tools')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify({ own: [], inherited: [], problems: [] }),
          };
        }
        return { exitCode: 1, stderr: 'unknown', stdout: '' };
      },
    });

    const snap = await inspector.inspect();
    expect(snap.webhookOptIn).toEqual({
      explicit: true,
      optInBotIds: ['Alpha Bot', 'Ops Bot'],
    });

    // 1. Alpha Bot: opted-in, Vault + Orca configured, has MCP tool problem
    const alphaNode = snap.nodes.find((n) => n.id === 'bot:Alpha Bot');
    expect(alphaNode?.meta).toMatchObject({
      optedIn: true,
      visibleByDefault: true,
      category: 'opted_in',
    });
    expect(snap.warnings.some((w) => w.entityId === 'Alpha Bot' && w.code === 'bot_mcp_tool_problem')).toBe(true);
    expect(snap.edges.some((e) => e.to === 'bot:Alpha Bot' && e.kind === 'delivers_webhook')).toBe(true);

    // 2. Ops Bot: opted-in, missing Vault & Orca webhook
    expect(
      snap.warnings.some((w) => w.entityId === 'Ops Bot' && w.code === 'opted_in_bot_missing_webhook'),
    ).toBe(true);
    expect(snap.nodes.find((n) => n.id === 'bot:Ops Bot')?.meta.visibleByDefault).toBe(true);

    // 3. Candidate Bot: unopted, Orca webhook detected -> warning + visible by default
    expect(
      snap.warnings.some(
        (w) => w.entityId === 'Candidate Bot' && w.code === 'orca_webhook_bot_not_opted_in',
      ),
    ).toBe(true);
    expect(snap.nodes.find((n) => n.id === 'bot:Candidate Bot')?.meta).toMatchObject({
      optedIn: false,
      orcaWebhookDetected: true,
      visibleByDefault: true,
      category: 'orca_webhook_candidate',
    });

    // 4. Unrelated Bot: unopted, no Orca webhook, no rule, no Vault -> ZERO warnings & hidden by default
    expect(snap.warnings.some((w) => w.entityId === 'Unrelated Bot')).toBe(false);
    expect(snap.nodes.find((n) => n.id === 'bot:Unrelated Bot')?.meta).toMatchObject({
      optedIn: false,
      orcaWebhookDetected: false,
      ruleReferenced: false,
      visibleByDefault: false,
      category: 'unrelated',
    });

    // 5. Rule Misconfig Bot: unopted, targeted by defaultAction -> error + visible by default
    expect(
      snap.warnings.some(
        (w) =>
          w.entityId === 'Rule Misconfig Bot' &&
          w.code === 'rule_target_not_opted_in' &&
          w.severity === 'error',
      ),
    ).toBe(true);
    expect(snap.nodes.find((n) => n.id === 'bot:Rule Misconfig Bot')?.meta.visibleByDefault).toBe(true);

    // 6. Dormant Bot: Vault URL remnant, opted-out, no Orca webhook, no rule -> info notice, no delivers_webhook edge
    expect(
      snap.warnings.some(
        (w) => w.entityId === 'Dormant Bot' && w.code === 'vault_webhook_bot_opted_out',
      ),
    ).toBe(true);
    expect(snap.edges.some((e) => e.to === 'bot:Dormant Bot' && e.kind === 'delivers_webhook')).toBe(false);
    expect(snap.nodes.find((n) => n.id === 'bot:Dormant Bot')?.meta).toMatchObject({
      optedIn: false,
      vaultWebhookConfigured: true,
      visibleByDefault: false,
      category: 'vault_remnant_off',
    });

    // 7. Cron-only automation + Vault URL still warns missing webhook automation; prototype key 'constructor' is safe
    const cronInspector = new OrcaTopologyInspector({
      agentMcpConfigPath: join(dir, 'missing.json'),
      agentPluginsDir: join(dir, 'missing-plugins'),
      getWebhookBotOptIn: () => ({ version: 1, optInBotIds: ['Cron Bot', 'constructor'] }),
      getVaultSecretsMetadata: () => [
        { key: 'webhook.Cron Bot.url', configured: true, maskedValue: 'ht****cr', updatedAt: '2026-12-09T00:00:00Z' },
      ],
      execRunner: async (_file, args) => {
        const joined = args.join(' ');
        if (joined.startsWith('bot list')) {
          return { exitCode: 0, stderr: '', stdout: JSON.stringify([{ name: 'Cron Bot', status: 'active' }]) };
        }
        if (joined.startsWith('automations list')) {
          return {
            exitCode: 0,
            stderr: '',
            stdout: JSON.stringify([{ id: 'cron-1', bot: 'Cron Bot', enabled: true, triggerType: 'cron' }]),
          };
        }
        if (joined.startsWith('webhooks list')) return { exitCode: 0, stderr: '', stdout: '[]' };
        if (joined.startsWith('bot tools')) {
          return { exitCode: 0, stderr: '', stdout: JSON.stringify({ own: [], inherited: [], problems: [] }) };
        }
        return { exitCode: 1, stderr: '', stdout: '' };
      },
    });
    const cronSnap = await cronInspector.inspect();
    expect(
      cronSnap.warnings.some(
        (w) => w.entityId === 'Cron Bot' && w.code === 'vault_webhook_missing_orca_automation',
      ),
    ).toBe(true);
  });

  it('warns when a routing rule references an unconfigured webhookRef even if targetBotId has another webhook in Vault', async () => {
    const inspector = new OrcaTopologyInspector({
      agentMcpConfigPath: join(makeTempDir(), 'missing-mcp.json'),
      agentPluginsDir: join(makeTempDir(), 'missing-plugins'),
      getVaultSecretsMetadata: () => [
        { key: 'webhook.Inbox Router.url', configured: true, maskedValue: 'ht****dc', updatedAt: '2026-12-10T00:00:00Z' },
      ],
      getRoutingTable: () => ({
        version: 1,
        defaultAction: { type: 'store_only' },
        rules: [
          {
            id: 'r-gchat',
            name: 'Google Chat Directs',
            priority: 90,
            enabled: true,
            when: { op: 'eq', field: 'source', value: 'google_chat' },
            action: { type: 'deliver', targetBotId: 'Inbox Router', webhookRef: 'google_chat' },
          },
        ],
      }),
      execRunner: async () => ({ exitCode: 1, stderr: 'unavailable', stdout: '' }),
    });

    const snap = await inspector.inspect();
    const warning = snap.warnings.find((w) => w.code === 'rule_target_missing_vault_webhook');
    expect(warning).toBeDefined();
    expect(warning?.entityId).toBe('Inbox Router');
    expect(warning?.message).toContain('google_chat');
  });
});
