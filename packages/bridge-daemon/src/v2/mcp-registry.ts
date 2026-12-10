import { toBucketHour, type TelemetryRepositoryPort } from '@orca-social-bridge/application';

export interface McpToolClientStats {
  calls: number;
  errors: number;
  sumLatencyMs: number;
  lastCalledAt: string;
}

export interface McpClientTelemetryRecord {
  botId: string;
  totalCalls: number;
  totalErrors: number;
  totalLatencyMs: number;
  avgLatencyMs: number;
  lastCalledAt: string;
  lastMethod: string;
  tools: Record<string, McpToolClientStats>;
}

/**
 * Tracks per-bot, per-tool MCP invocations in memory for `GET /v2/mcp/clients`
 * and persists hourly rollups into `v2_metrics_hourly` (`pipeline: 'mcp'`).
 */
export class McpClientRegistry {
  private readonly clients = new Map<string, McpClientTelemetryRecord>();

  constructor(
    private readonly telemetryRepo: TelemetryRepositoryPort,
    private readonly nowMsFn: () => number = () => Date.now(),
    private readonly resolveBotIdFn?: (rawBotId: string) => string,
  ) {}

  private normalizeBotId(rawBotId: string): string {
    const clean = rawBotId.trim() || 'unknown';
    if (clean === 'unknown' || !this.resolveBotIdFn) return clean;
    return this.resolveBotIdFn(clean) || clean;
  }

  recordRequest(botId: string, method: string): void {
    const cleanBot = this.normalizeBotId(botId);
    const nowIso = new Date(this.nowMsFn()).toISOString();
    const existing = this.clients.get(cleanBot);
    if (!existing) {
      this.clients.set(cleanBot, {
        botId: cleanBot,
        totalCalls: 0,
        totalErrors: 0,
        totalLatencyMs: 0,
        avgLatencyMs: 0,
        lastCalledAt: nowIso,
        lastMethod: method,
        tools: {},
      });
    } else {
      existing.lastCalledAt = nowIso;
      existing.lastMethod = method;
    }
  }

  async recordToolCall(params: {
    botId: string;
    toolName: string;
    latencyMs: number;
    isError: boolean;
  }): Promise<void> {
    const cleanBot = this.normalizeBotId(params.botId);
    const nowMs = this.nowMsFn();
    const nowIso = new Date(nowMs).toISOString();
    const latency = Math.max(0, Math.round(params.latencyMs));

    this.recordRequest(cleanBot, `tools/call:${params.toolName}`);
    const entry = this.clients.get(cleanBot)!;
    entry.totalCalls += 1;
    if (params.isError) {
      entry.totalErrors += 1;
    }
    entry.totalLatencyMs += latency;
    entry.avgLatencyMs = entry.totalCalls > 0 ? Math.round(entry.totalLatencyMs / entry.totalCalls) : 0;
    entry.lastCalledAt = nowIso;

    const toolStats = entry.tools[params.toolName] ?? {
      calls: 0,
      errors: 0,
      sumLatencyMs: 0,
      lastCalledAt: nowIso,
    };
    toolStats.calls += 1;
    if (params.isError) {
      toolStats.errors += 1;
    }
    toolStats.sumLatencyMs += latency;
    toolStats.lastCalledAt = nowIso;
    entry.tools[params.toolName] = toolStats;

    const bucketHour = toBucketHour(nowMs);
    await this.telemetryRepo.incrementMetric({
      bucketHour,
      pipeline: 'mcp',
      metric: `tool:${params.toolName}:calls`,
      targetBotId: cleanBot,
      countDelta: 1,
      sumLatencyMsDelta: latency,
    });
    await this.telemetryRepo.incrementMetric({
      bucketHour,
      pipeline: 'mcp',
      metric: 'tool_calls',
      targetBotId: cleanBot,
      countDelta: 1,
      sumLatencyMsDelta: latency,
    });

    if (params.isError) {
      await this.telemetryRepo.incrementMetric({
        bucketHour,
        pipeline: 'mcp',
        metric: `tool:${params.toolName}:errors`,
        targetBotId: cleanBot,
        countDelta: 1,
        sumLatencyMsDelta: 0,
      });
      await this.telemetryRepo.incrementMetric({
        bucketHour,
        pipeline: 'mcp',
        metric: 'tool_errors',
        targetBotId: cleanBot,
        countDelta: 1,
        sumLatencyMsDelta: 0,
      });
    }
  }

  listClients(): McpClientTelemetryRecord[] {
    return [...this.clients.values()]
      .map((c) => structuredClone(c))
      .sort((a, b) => b.lastCalledAt.localeCompare(a.lastCalledAt));
  }
}
