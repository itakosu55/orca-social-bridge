import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  getPaginationRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from '@tanstack/react-table';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { ArrowUpDown, ChevronLeft, ChevronRight, Eye, RotateCw, Search } from 'lucide-react';
import { api } from '@/api/client';
import type { DeliveryEventRecord, OutboxBatchRecord } from '@/api/types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/select';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { useToast } from '@/components/ui/toast';
import { useIsMobile } from '@/lib/use-mobile';
import { formatBotLabel, formatDateTimeLocal, mergeBotDirectories } from '@/lib/utils';

const columnHelper = createColumnHelper<DeliveryEventRecord>();

function statusBadgeVariant(event: DeliveryEventRecord): 'ok' | 'warn' | 'err' | 'info' | 'default' {
  if (event.status === 'error' || event.eventType === 'dead_lettered' || event.eventType === 'poll_error') {
    return 'err';
  }
  if (event.eventType === 'filtered_drop' || event.eventType === 'retry_scheduled' || event.eventType === 'canceled') {
    return 'warn';
  }
  if (event.eventType === 'delivered' || event.eventType === 'replayed') {
    return 'ok';
  }
  if (event.eventType === 'enqueued') {
    return 'info';
  }
  return 'default';
}

function isReplayableAuditEvent(event: DeliveryEventRecord): boolean {
  return Boolean(
    event.batchId && (event.eventType === 'dead_lettered' || event.eventType === 'canceled'),
  );
}

export function MetricsAuditScreen() {
  const { pushToast } = useToast();
  const queryClient = useQueryClient();
  const isMobile = useIsMobile();

  const [hours, setHours] = React.useState<24 | 168>(24);
  const [sourceFilter, setSourceFilter] = React.useState('');
  const [botFilter, setBotFilter] = React.useState('');
  const [eventTypeFilter, setEventTypeFilter] = React.useState('');
  const [searchText, setSearchText] = React.useState('');
  const [sorting, setSorting] = React.useState<SortingState>([]);
  const [pagination, setPagination] = React.useState({ pageIndex: 0, pageSize: 25 });
  const [selectedEvent, setSelectedEvent] = React.useState<DeliveryEventRecord | null>(null);
  const [selectedDlqIds, setSelectedDlqIds] = React.useState<Set<string>>(new Set());
  const [selectedReviewBatchId, setSelectedReviewBatchId] = React.useState<string | null>(null);

  const reviewBatchesQuery = useQuery({
    queryKey: ['review-batches', botFilter],
    queryFn: () => api.getReviewBatches({ botId: botFilter || undefined, limit: 30 }),
    refetchInterval: 30_000,
  });

  const reviewBatchDetailQuery = useQuery({
    queryKey: ['review-batch-detail', selectedReviewBatchId],
    queryFn: () => api.getReviewBatchDetail(selectedReviewBatchId!),
    enabled: Boolean(selectedReviewBatchId),
  });

  const metricsQuery = useQuery({
    queryKey: ['metrics', hours],
    queryFn: () => api.getMetrics(hours),
    refetchInterval: 30_000,
  });

  const mcpClientsQuery = useQuery({
    queryKey: ['mcp-clients'],
    queryFn: () => api.getMcpClients(),
    refetchInterval: 30_000,
  });

  const auditQuery = useQuery({
    queryKey: ['audit-events', sourceFilter, botFilter, eventTypeFilter],
    queryFn: () =>
      api.getAuditEvents({
        source: sourceFilter || undefined,
        targetBotId: botFilter || undefined,
        eventType: eventTypeFilter || undefined,
        limit: 250,
      }),
    refetchInterval: 15_000,
  });

  const dlqQuery = useQuery({
    queryKey: ['outbox', 'dead_letter'],
    queryFn: () => api.getOutbox('dead_letter', 100),
    refetchInterval: 15_000,
  });

  const replayOneMutation = useMutation({
    mutationFn: (batchId: string) => api.replayOutbox(batchId, true),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      void queryClient.invalidateQueries({ queryKey: ['audit-events'] });
      void queryClient.invalidateQueries({ queryKey: ['metrics'] });
      pushToast({
        title: `DLQ バッチ ${res.batchId} を再送しました (${res.status})`,
        tone: res.status === 'delivered' ? 'success' : 'info',
      });
    },
    onError: (err) => {
      pushToast({
        title: 'DLQ 再送失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const replayBatchMutation = useMutation({
    mutationFn: (batchIds: string[]) => api.replayOutboxBatch(batchIds, true),
    onSuccess: (res) => {
      setSelectedDlqIds(new Set());
      void queryClient.invalidateQueries({ queryKey: ['outbox'] });
      void queryClient.invalidateQueries({ queryKey: ['audit-events'] });
      void queryClient.invalidateQueries({ queryKey: ['metrics'] });
      const okCount = res.results.filter((r) => r.ok).length;
      pushToast({
        title: `一括再送完了: ${okCount} / ${res.results.length} 件`,
        tone: okCount === res.results.length ? 'success' : 'info',
      });
    },
    onError: (err) => {
      pushToast({
        title: '一括再送失敗',
        description: err instanceof Error ? err.message : undefined,
        tone: 'error',
      });
    },
  });

  const botDirectory = React.useMemo(
    () =>
      mergeBotDirectories(
        metricsQuery.data?.botDirectory,
        mcpClientsQuery.data?.botDirectory,
        auditQuery.data?.botDirectory,
        dlqQuery.data?.botDirectory,
      ),
    [
      metricsQuery.data?.botDirectory,
      mcpClientsQuery.data?.botDirectory,
      auditQuery.data?.botDirectory,
      dlqQuery.data?.botDirectory,
    ],
  );

  const metrics = metricsQuery.data?.metrics ?? [];
  const allSources = React.useMemo(() => {
    const set = new Set<string>(['discord', 'google_chat', 'gmail', 'cle']);
    for (const m of metrics) {
      if (m.pipeline !== 'mcp') set.add(m.pipeline);
    }
    return [...set].sort();
  }, [metrics]);

  const allBots = React.useMemo(() => {
    const set = new Set<string>();
    for (const m of metrics) {
      if (m.targetBotId) set.add(m.targetBotId);
    }
    for (const c of mcpClientsQuery.data?.clients ?? []) {
      set.add(c.botId);
    }
    return [...set].sort((a, b) =>
      formatBotLabel(a, botDirectory).localeCompare(formatBotLabel(b, botDirectory)),
    );
  }, [metrics, mcpClientsQuery.data, botDirectory]);

  const { hourlyData, kpiSummary } = React.useMemo(() => {
    const byHour = new Map<
      string,
      {
        hour: string;
        ingested: number;
        filtered: number;
        delivered: number;
        failed: number;
        avgLatencyMs: number;
        _latSum: number;
        _latCount: number;
      }
    >();

    let ingestedTotal = 0;
    let deliveredTotal = 0;
    let deliveredLatSum = 0;
    let failedTotal = 0;
    let mcpCalls = 0;
    let mcpLatSum = 0;

    for (const m of metrics) {
      if (m.pipeline === 'mcp') {
        if (!botFilter || m.targetBotId === botFilter) {
          if (m.metric === 'tool_calls') {
            mcpCalls += m.count;
            mcpLatSum += m.sumLatencyMs;
          }
        }
        continue;
      }
      if (sourceFilter && m.pipeline !== sourceFilter) continue;
      if (botFilter && m.targetBotId !== botFilter) continue;

      const label = m.bucketHour.slice(11, 16) || m.bucketHour;
      const bucket = byHour.get(m.bucketHour) ?? {
        hour: label,
        ingested: 0,
        filtered: 0,
        delivered: 0,
        failed: 0,
        avgLatencyMs: 0,
        _latSum: 0,
        _latCount: 0,
      };

      if (m.metric === 'ingested') {
        bucket.ingested += m.count;
        ingestedTotal += m.count;
      } else if (m.metric === 'filtered_drop' || m.metric === 'store_only') {
        bucket.filtered += m.count;
      } else if (m.metric === 'delivered') {
        bucket.delivered += m.count;
        bucket._latSum += m.sumLatencyMs;
        bucket._latCount += m.count;
        deliveredTotal += m.count;
        deliveredLatSum += m.sumLatencyMs;
      } else if (m.metric === 'delivery_failed' || m.metric === 'dead_lettered') {
        bucket.failed += m.count;
        failedTotal += m.count;
      }

      bucket.avgLatencyMs =
        bucket._latCount > 0 ? Math.round(bucket._latSum / bucket._latCount) : 0;
      byHour.set(m.bucketHour, bucket);
    }

    return {
      hourlyData: [...byHour.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, v]) => v),
      kpiSummary: {
        ingestedTotal,
        deliveredTotal,
        avgDeliveryMs: deliveredTotal > 0 ? Math.round(deliveredLatSum / deliveredTotal) : null,
        failedTotal,
        mcpCalls,
        avgMcpMs: mcpCalls > 0 ? Math.round(mcpLatSum / mcpCalls) : null,
      },
    };
  }, [metrics, sourceFilter, botFilter]);

  const mcpChartData = React.useMemo(() => {
    return (mcpClientsQuery.data?.clients ?? []).map((c) => ({
      botId: formatBotLabel(c.botId, botDirectory),
      rawBotId: c.botId,
      calls: c.totalCalls,
      errors: c.totalErrors,
      avgLatencyMs: c.avgLatencyMs,
    }));
  }, [mcpClientsQuery.data, botDirectory]);

  const filteredAuditEvents = React.useMemo(() => {
    const list = auditQuery.data?.events ?? [];
    const q = searchText.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (ev) =>
        ev.source.toLowerCase().includes(q) ||
        (ev.targetBotId ?? '').toLowerCase().includes(q) ||
        formatBotLabel(ev.targetBotId, botDirectory).toLowerCase().includes(q) ||
        (ev.conversationKey ?? '').toLowerCase().includes(q) ||
        ev.eventType.toLowerCase().includes(q) ||
        JSON.stringify(ev.detail).toLowerCase().includes(q),
    );
  }, [auditQuery.data, searchText, botDirectory]);

  const columns = React.useMemo(
    () => [
      columnHelper.accessor('createdAt', {
        header: 'Time',
        cell: (info) => (
          <span className="font-mono text-[11px] tabular-nums">
            {formatDateTimeLocal(info.getValue())}
          </span>
        ),
      }),
      columnHelper.accessor('source', {
        header: 'Source',
        cell: (info) => <span className="font-mono">{info.getValue()}</span>,
      }),
      columnHelper.accessor('eventType', {
        header: 'Event',
        cell: (info) => (
          <Badge variant={statusBadgeVariant(info.row.original)}>{info.getValue()}</Badge>
        ),
      }),
      columnHelper.accessor('targetBotId', {
        header: 'Bot',
        cell: (info) => {
          const val = info.getValue();
          return (
            <span className="font-semibold" title={val ?? ''}>
              {val ? formatBotLabel(val, botDirectory) : '—'}
            </span>
          );
        },
      }),
      columnHelper.accessor('conversationKey', {
        header: 'Conversation',
        cell: (info) => (
          <span className="font-mono text-[11px] max-w-[240px] block truncate" title={info.getValue() ?? ''}>
            {info.getValue() ?? '—'}
          </span>
        ),
      }),
      columnHelper.accessor('latencyMs', {
        header: 'Latency',
        cell: (info) => {
          const val = info.getValue();
          return (
            <span className="font-mono text-[11px] tabular-nums">
              {val !== null && val !== undefined ? `${val}ms` : '—'}
            </span>
          );
        },
      }),
      columnHelper.display({
        id: 'actions',
        header: '',
        cell: (info) => (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setSelectedEvent(info.row.original)}
            aria-label={`Inspect event ${info.row.original.eventId}`}
          >
            <Eye className="h-3.5 w-3.5" />
          </Button>
        ),
      }),
    ],
    [botDirectory],
  );

  const table = useReactTable({
    data: filteredAuditEvents,
    columns,
    state: { sorting, pagination },
    onSortingChange: setSorting,
    onPaginationChange: setPagination,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    getPaginationRowModel: getPaginationRowModel(),
  });

  const dlqBatches = dlqQuery.data?.batches ?? [];
  const visibleRows = table.getRowModel().rows;
  const pageCount = Math.max(1, table.getPageCount());

  return (
    <div className="space-y-3 sm:space-y-4 min-w-0">
      {/* Summary KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
        <Card>
          <CardHeader className="p-3 pb-1 sm:p-4 sm:pb-1">
            <CardTitle className="text-xs font-medium text-muted-foreground">
              受信 ({hours === 24 ? '24h' : '7d'})
            </CardTitle>
          </CardHeader>
          <CardContent className="p-3 pt-1 sm:p-4 sm:pt-2">
            <div className="text-xl sm:text-2xl font-bold font-mono tabular-nums">
              {kpiSummary.ingestedTotal.toLocaleString()}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-3 pb-1 sm:p-4 sm:pb-1">
            <CardTitle className="text-xs font-medium text-muted-foreground">配送成功</CardTitle>
          </CardHeader>
          <CardContent className="p-3 pt-1 sm:p-4 sm:pt-2">
            <div className="text-xl sm:text-2xl font-bold font-mono tabular-nums">
              {kpiSummary.deliveredTotal.toLocaleString()}
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              平均 {kpiSummary.avgDeliveryMs !== null ? `${kpiSummary.avgDeliveryMs}ms` : '—'}
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-3 pb-1 sm:p-4 sm:pb-1">
            <CardTitle className="text-xs font-medium text-muted-foreground">失敗 / DLQ</CardTitle>
          </CardHeader>
          <CardContent className="p-3 pt-1 sm:p-4 sm:pt-2">
            <div className="text-xl sm:text-2xl font-bold font-mono tabular-nums">
              {kpiSummary.failedTotal}{' '}
              <span className="text-xs font-normal text-muted-foreground">/ DLQ {dlqBatches.length}</span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-3 pb-1 sm:p-4 sm:pb-1">
            <CardTitle className="text-xs font-medium text-muted-foreground">Daemon /mcp</CardTitle>
          </CardHeader>
          <CardContent className="p-3 pt-1 sm:p-4 sm:pt-2">
            <div className="text-xl sm:text-2xl font-bold font-mono tabular-nums">
              {kpiSummary.mcpCalls.toLocaleString()}
            </div>
            <div className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
              平均 {kpiSummary.avgMcpMs !== null ? `${kpiSummary.avgMcpMs}ms` : '—'}
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Metrics Controls & Charts */}
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="min-w-0">
            <CardTitle>Route Metrics & Daemon /mcp Latency ({hours === 24 ? '24h' : '7d'})</CardTitle>
            <CardDescription className="mt-1">
              <code className="font-mono">v2_metrics_hourly</code> に記録された時間別トラフィックとレイテンシを表示します。
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-md border border-border overflow-hidden">
              <button
                type="button"
                onClick={() => setHours(24)}
                className={`px-3 py-2 md:py-1 text-xs font-semibold cursor-pointer ${
                  hours === 24 ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground'
                }`}
              >
                24h
              </button>
              <button
                type="button"
                onClick={() => setHours(168)}
                className={`px-3 py-2 md:py-1 text-xs font-semibold cursor-pointer ${
                  hours === 168 ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground'
                }`}
              >
                7d
              </button>
            </div>

            <NativeSelect
              aria-label="Filter metrics by source"
              className="w-full sm:w-36"
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
            >
              <option value="">All Sources</option>
              {allSources.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </NativeSelect>

            <NativeSelect
              aria-label="Filter metrics by bot"
              className="w-full sm:w-40"
              value={botFilter}
              onChange={(e) => setBotFilter(e.target.value)}
            >
              <option value="">All Bots</option>
              {allBots.map((b) => (
                <option key={b} value={b}>
                  {formatBotLabel(b, botDirectory)}
                </option>
              ))}
            </NativeSelect>
          </div>
        </CardHeader>
        <CardContent className="grid grid-cols-1 lg:grid-cols-2 gap-4 min-w-0">
          <div className="rounded-md border border-border p-3 min-w-0">
            <div className="text-xs font-semibold mb-2">Hourly Message Volume</div>
            <div className="h-56 sm:h-72 w-full min-w-0">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={180}>
                <BarChart data={hourlyData} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.25} />
                  <XAxis dataKey="hour" tick={{ fontSize: 10 }} />
                  <YAxis tick={{ fontSize: 10 }} width={40} />
                  <RechartsTooltip />
                  <Legend wrapperStyle={{ fontSize: 10 }} />
                  <Bar dataKey="ingested" name="Ingested" stackId="a" fill="#2563eb" />
                  <Bar dataKey="filtered" name="Filtered/Stored" stackId="a" fill="#f59e0b" />
                  <Bar dataKey="delivered" name="Delivered" stackId="a" fill="#10b981" />
                  <Bar dataKey="failed" name="Failed/DLQ" stackId="a" fill="#ef4444" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="rounded-md border border-border p-3 min-w-0">
            <div className="text-xs font-semibold mb-2">Daemon /mcp Per-Bot Tool Calls & Avg Latency (ms)</div>
            <div className="h-56 sm:h-72 w-full min-w-0">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={180}>
                <BarChart data={mcpChartData} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.25} />
                  <XAxis dataKey="botId" tick={{ fontSize: 10 }} />
                  <YAxis tick={{ fontSize: 10 }} width={40} />
                  <RechartsTooltip />
                  <Legend wrapperStyle={{ fontSize: 10 }} />
                  <Bar dataKey="calls" name="Tool Calls" fill="#2563eb" />
                  <Bar dataKey="avgLatencyMs" name="Avg Latency (ms)" fill="#10b981" />
                  <Bar dataKey="errors" name="Errors" fill="#ef4444" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Daily Review Batch History & Item Audit */}
      <Card data-testid="review-batches-card">
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>
              日次振り返りバッチ履歴 & スキップ監査 ({Array.isArray(reviewBatchesQuery.data?.batches) ? reviewBatchesQuery.data.batches.length : 0} 件)
            </CardTitle>
            <CardDescription className="mt-1">
              Tier 1 / 2 / 3 判定・スキップ理由・閲覧済みフラグ・自動期限切れロールバックを会話単位で確認できます。
            </CardDescription>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          {!Array.isArray(reviewBatchesQuery.data?.batches) || reviewBatchesQuery.data.batches.length === 0 ? (
            <div className="rounded-md border border-dashed border-border py-5 text-center text-muted-foreground">
              日次振り返りバッチの実行履歴はまだありません。
            </div>
          ) : (
            <div className="space-y-2">
              {reviewBatchesQuery.data.batches.map((b) => (
                <div
                  key={b.batchId}
                  className="rounded-lg border border-border bg-background/60 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant={
                          b.status === 'committed'
                            ? 'ok'
                            : b.status === 'in_progress'
                              ? 'info'
                              : 'warn'
                        }
                      >
                        {b.status}
                      </Badge>
                      <span className="font-semibold">{formatBotLabel(b.botId, botDirectory)}</span>
                      <span className="font-mono text-[11px] text-muted-foreground truncate">
                        {b.batchId}
                      </span>
                    </div>
                    <div className="text-[11px] text-muted-foreground tabular-nums">
                      開始: {formatDateTimeLocal(b.startedAt)} · 会話数:{b.totalConversations} (T1:{b.tier1Count} / T2:{b.tier2Count} / T3:{b.tier3SkippedCount})
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant={selectedReviewBatchId === b.batchId ? 'default' : 'outline'}
                    onClick={() =>
                      setSelectedReviewBatchId((prev) => (prev === b.batchId ? null : b.batchId))
                    }
                  >
                    <Eye className="h-3.5 w-3.5" />
                    {selectedReviewBatchId === b.batchId ? '明細を閉じる' : '監査明細'}
                  </Button>
                </div>
              ))}
            </div>
          )}

          {selectedReviewBatchId && Array.isArray(reviewBatchDetailQuery.data?.items) && (
            <div className="rounded-lg border border-border bg-muted/20 p-3 space-y-2">
              <div className="font-semibold">
                明細: {selectedReviewBatchId} ({reviewBatchDetailQuery.data.items.length} 会話)
              </div>
              <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
                {reviewBatchDetailQuery.data.items.map((item) => (
                  <div
                    key={item.conversationKey}
                    className="rounded border border-border bg-background/80 p-2 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5"
                  >
                    <div className="min-w-0">
                      <div className="font-mono text-[11px] font-semibold truncate">
                        {item.spaceName ? `${item.spaceName} / ` : ''}
                        {item.channelName ?? item.conversationKey}
                      </div>
                      <div className="text-[11px] text-muted-foreground truncate">
                        {item.platform} · {item.messageCount}通 · reason: {item.skipReason ?? item.triageReason}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Badge variant={item.tier === 'tier1' ? 'warn' : item.tier === 'tier2' ? 'info' : 'default'}>
                        {item.tier}
                      </Badge>
                      <Badge variant={item.commitStatus === 'reviewed' ? 'ok' : 'default'}>
                        {item.commitStatus}
                      </Badge>
                      {item.viewedDetail && <Badge variant="ok">viewed</Badge>}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Dead-Letter Queue (DLQ) & 1-Click Replay */}
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="min-w-0">
            <CardTitle>Dead-Letter Queue (DLQ · {dlqBatches.length} 件)</CardTitle>
            <CardDescription className="mt-1">
              リトライ上限に達した配送失敗バッチを1クリックで再送します。
            </CardDescription>
          </div>
          {selectedDlqIds.size > 0 && (
            <Button
              size="sm"
              className="w-full sm:w-auto"
              disabled={replayBatchMutation.isPending}
              onClick={() => replayBatchMutation.mutate([...selectedDlqIds])}
            >
              <RotateCw className="h-3.5 w-3.5" />
              選択 {selectedDlqIds.size} 件を一括再送
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {dlqBatches.length === 0 ? (
            <div className="rounded-md border border-dashed border-border py-5 text-center text-xs text-muted-foreground">
              Dead-Letter Queue に失敗バッチはありません。
            </div>
          ) : isMobile ? (
            <div className="space-y-2.5">
              {dlqBatches.map((batch: OutboxBatchRecord) => (
                <div
                  key={batch.batchId}
                  className="rounded-lg border border-border bg-background/60 p-3 space-y-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        aria-label={`Select DLQ ${batch.batchId}`}
                        checked={selectedDlqIds.has(batch.batchId)}
                        onChange={(e) => {
                          const next = new Set(selectedDlqIds);
                          if (e.target.checked) next.add(batch.batchId);
                          else next.delete(batch.batchId);
                          setSelectedDlqIds(next);
                        }}
                      />
                      <span className="font-mono text-[11px] font-semibold truncate">{batch.batchId}</span>
                    </label>
                    <Badge variant="err" className="shrink-0">
                      attempts: {batch.attempts}
                    </Badge>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-mono text-primary">[{batch.source}]</span>
                    <span className="font-semibold" title={batch.targetBotId}>
                      {formatBotLabel(batch.targetBotId, botDirectory)}
                    </span>
                  </div>
                  <div className="font-mono text-[11px] break-all text-foreground">
                    {batch.conversationKey}
                  </div>
                  {batch.lastError && (
                    <div className="rounded border border-red-500/30 bg-red-500/10 p-2 text-[11px] text-red-600 dark:text-red-300 break-words">
                      {batch.lastError}
                    </div>
                  )}
                  <Button
                    size="default"
                    className="w-full min-h-11"
                    disabled={replayOneMutation.isPending}
                    onClick={() => replayOneMutation.mutate(batch.batchId)}
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                    1クリック再送
                  </Button>
                </div>
              ))}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border text-left text-[11px] text-muted-foreground bg-muted/40">
                    <th className="px-3 py-2 w-8">
                      <input
                        type="checkbox"
                        aria-label="Select all DLQ items"
                        checked={
                          dlqBatches.length > 0 &&
                          dlqBatches.every((b) => selectedDlqIds.has(b.batchId))
                        }
                        onChange={(e) => {
                          if (e.target.checked) {
                            setSelectedDlqIds(new Set(dlqBatches.map((b) => b.batchId)));
                          } else {
                            setSelectedDlqIds(new Set());
                          }
                        }}
                      />
                    </th>
                    <th className="px-3 py-2 font-semibold">Batch ID</th>
                    <th className="px-3 py-2 font-semibold">Source / Conversation</th>
                    <th className="px-3 py-2 font-semibold">Target Bot</th>
                    <th className="px-3 py-2 font-semibold">Attempts</th>
                    <th className="px-3 py-2 font-semibold">Last Error</th>
                    <th className="px-3 py-2 font-semibold text-right">Replay</th>
                  </tr>
                </thead>
                <tbody>
                  {dlqBatches.map((batch: OutboxBatchRecord) => (
                    <tr key={batch.batchId} className="border-b border-border/70">
                      <td className="px-3 py-2">
                        <input
                          type="checkbox"
                          aria-label={`Select DLQ ${batch.batchId}`}
                          checked={selectedDlqIds.has(batch.batchId)}
                          onChange={(e) => {
                            const next = new Set(selectedDlqIds);
                            if (e.target.checked) next.add(batch.batchId);
                            else next.delete(batch.batchId);
                            setSelectedDlqIds(next);
                          }}
                        />
                      </td>
                      <td className="px-3 py-2 font-mono text-[11px]">{batch.batchId}</td>
                      <td className="px-3 py-2 font-mono text-[11px]">
                        [{batch.source}] {batch.conversationKey}
                      </td>
                      <td className="px-3 py-2 font-semibold" title={batch.targetBotId}>
                        {formatBotLabel(batch.targetBotId, botDirectory)}
                      </td>
                      <td className="px-3 py-2 font-mono tabular-nums">{batch.attempts}</td>
                      <td className="px-3 py-2 text-red-600 dark:text-red-300 max-w-[260px] truncate">
                        {batch.lastError ?? '—'}
                      </td>
                      <td className="px-3 py-2 text-right">
                        <Button
                          size="sm"
                          disabled={replayOneMutation.isPending}
                          onClick={() => replayOneMutation.mutate(batch.batchId)}
                        >
                          <RotateCw className="h-3 w-3" />
                          1クリック再送
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Audit Log Table (Desktop) / Card List (Mobile) */}
      <Card>
        <CardHeader className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="min-w-0">
            <CardTitle>Audit Log ({filteredAuditEvents.length} events)</CardTitle>
            <CardDescription className="mt-1">
              受信・フィルタ・Webhook 配送・DLQ・ポーリングの監査ログを検索・ソートできます。
            </CardDescription>
          </div>
          <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-2 w-full sm:w-auto">
            <div className="relative w-full sm:w-52">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-3 md:top-2.5" />
              <Input
                aria-label="Search audit events"
                className="pl-8 w-full"
                placeholder="Search logs..."
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value);
                  setPagination((p) => ({ ...p, pageIndex: 0 }));
                }}
              />
            </div>

            <NativeSelect
              aria-label="Filter audit by event type"
              className="w-full sm:w-40"
              value={eventTypeFilter}
              onChange={(e) => {
                setEventTypeFilter(e.target.value);
                setPagination((p) => ({ ...p, pageIndex: 0 }));
              }}
            >
              <option value="">All Event Types</option>
              <option value="delivered">delivered</option>
              <option value="filtered_drop">filtered_drop</option>
              <option value="dead_lettered">dead_lettered</option>
              <option value="replayed">replayed</option>
              <option value="enqueued">enqueued</option>
              <option value="canceled">canceled</option>
              <option value="store_only">store_only</option>
              <option value="poll_success">poll_success</option>
              <option value="poll_error">poll_error</option>
              <option value="review_batch_committed">review_batch_committed</option>
              <option value="review_batch_expired">review_batch_expired</option>
              <option value="review_cursor_reset">review_cursor_reset</option>
              <option value="review_suspicious_bulk_skip">review_suspicious_bulk_skip</option>
            </NativeSelect>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {isMobile ? (
            visibleRows.length === 0 ? (
              <div className="rounded-md border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
                条件に一致する監査イベントはありません。
              </div>
            ) : (
              <div data-testid="mobile-audit-cards" className="space-y-2.5">
                {visibleRows.map((row) => {
                  const ev = row.original;
                  const replayable = isReplayableAuditEvent(ev);
                  return (
                    <div
                      key={row.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => setSelectedEvent(ev)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          setSelectedEvent(ev);
                        }
                      }}
                      className="rounded-lg border border-border bg-background/60 p-3 space-y-2 text-xs text-left transition-colors hover:border-primary active:bg-muted/40 cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <Badge variant={statusBadgeVariant(ev)}>{ev.eventType}</Badge>
                        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                          {ev.latencyMs !== null && ev.latencyMs !== undefined ? `${ev.latencyMs}ms · ` : ''}
                          {formatDateTimeLocal(ev.createdAt)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-foreground" title={ev.targetBotId ?? ''}>
                          {ev.source} → {ev.targetBotId ? formatBotLabel(ev.targetBotId, botDirectory) : '—'}
                        </span>
                        <span className="text-[11px] text-primary font-medium shrink-0">詳細</span>
                      </div>
                      {ev.conversationKey && (
                        <div className="font-mono text-[11px] break-all text-muted-foreground">
                          {ev.conversationKey}
                        </div>
                      )}
                      {replayable && (
                        <div className="pt-1">
                          <Button
                            size="default"
                            className="w-full min-h-10"
                            disabled={replayOneMutation.isPending}
                            onClick={(e) => {
                              e.stopPropagation();
                              replayOneMutation.mutate(ev.batchId!);
                            }}
                          >
                            <RotateCw className="h-3.5 w-3.5" />
                            Replay ({ev.batchId})
                          </Button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  {table.getHeaderGroups().map((hg) => (
                    <tr
                      key={hg.id}
                      className="border-b border-border text-left text-[11px] text-muted-foreground bg-muted/40"
                    >
                      {hg.headers.map((header) => (
                        <th key={header.id} className="px-3 py-2 font-semibold">
                          {header.isPlaceholder ? null : (
                            <button
                              type="button"
                              className="inline-flex items-center gap-1 hover:text-foreground cursor-pointer"
                              onClick={header.column.getToggleSortingHandler()}
                            >
                              {flexRender(header.column.columnDef.header, header.getContext())}
                              {header.column.getCanSort() && <ArrowUpDown className="h-3 w-3 opacity-60" />}
                            </button>
                          )}
                        </th>
                      ))}
                    </tr>
                  ))}
                </thead>
                <tbody>
                  {visibleRows.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                        条件に一致する監査イベントはありません。
                      </td>
                    </tr>
                  ) : (
                    visibleRows.map((row) => (
                      <tr
                        key={row.id}
                        onClick={() => setSelectedEvent(row.original)}
                        className="border-b border-border/70 hover:bg-muted/30 cursor-pointer"
                      >
                        {row.getVisibleCells().map((cell) => (
                          <td key={cell.id} className="px-3 py-2">
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                          </td>
                        ))}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}

          {filteredAuditEvents.length > pagination.pageSize && (
            <div className="flex items-center justify-between gap-2 pt-2 border-t border-border text-xs">
              <span className="text-muted-foreground tabular-nums">
                Page {pagination.pageIndex + 1} / {pageCount} ({filteredAuditEvents.length} events)
              </span>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  className="min-h-10 md:min-h-7"
                  disabled={!table.getCanPreviousPage()}
                  onClick={() => table.previousPage()}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  前へ
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  className="min-h-10 md:min-h-7"
                  disabled={!table.getCanNextPage()}
                  onClick={() => table.nextPage()}
                >
                  次へ
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Audit Event Detail Drawer */}
      <Sheet open={selectedEvent !== null} onOpenChange={(open) => !open && setSelectedEvent(null)}>
        <SheetContent side="responsive">
          <SheetHeader>
            <SheetTitle>Audit Event Detail</SheetTitle>
            <SheetDescription className="font-mono break-all">{selectedEvent?.eventId}</SheetDescription>
          </SheetHeader>
          {selectedEvent && (
            <div className="space-y-3 text-xs">
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">Timestamp</span>
                <span className="font-mono tabular-nums">{formatDateTimeLocal(selectedEvent.createdAt)}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">Event Type</span>
                <Badge variant={statusBadgeVariant(selectedEvent)}>{selectedEvent.eventType}</Badge>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">Source / Bot</span>
                <span className="font-mono" title={selectedEvent.targetBotId ?? ''}>
                  {selectedEvent.source} →{' '}
                  {selectedEvent.targetBotId
                    ? formatBotLabel(selectedEvent.targetBotId, botDirectory)
                    : '—'}
                </span>
              </div>
              {selectedEvent.conversationKey && (
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Conversation</span>
                  <span className="font-mono break-all text-right">{selectedEvent.conversationKey}</span>
                </div>
              )}
              {typeof selectedEvent.detail.webhookRef === 'string' && (
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Webhook Ref</span>
                  <span className="font-mono">{selectedEvent.detail.webhookRef}</span>
                </div>
              )}
              {typeof selectedEvent.detail.webhookTarget === 'string' && (
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Webhook Target</span>
                  <span className="font-mono break-all text-right">{selectedEvent.detail.webhookTarget}</span>
                </div>
              )}
              {selectedEvent.batchId && (
                <div className="flex justify-between gap-2">
                  <span className="text-muted-foreground">Batch ID</span>
                  <span className="font-mono break-all">{selectedEvent.batchId}</span>
                </div>
              )}
              <div className="space-y-1">
                <div className="font-semibold">Event Metadata / Detail</div>
                <pre className="rounded border border-border bg-muted/50 p-2.5 font-mono text-[11px] overflow-auto max-h-72 whitespace-pre-wrap break-words">
                  {JSON.stringify(selectedEvent.detail, null, 2)}
                </pre>
              </div>
              {isReplayableAuditEvent(selectedEvent) && (
                <Button
                  size="default"
                  className="w-full sm:w-auto"
                  onClick={() => replayOneMutation.mutate(selectedEvent.batchId!)}
                  disabled={replayOneMutation.isPending}
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  このバッチを再送する
                </Button>
              )}
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}
