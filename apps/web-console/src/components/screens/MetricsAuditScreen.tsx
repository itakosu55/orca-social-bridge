import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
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
import { ArrowUpDown, Eye, RotateCw, Search } from 'lucide-react';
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
import { formatDateTimeLocal } from '@/lib/utils';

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

export function MetricsAuditScreen() {
  const { pushToast } = useToast();
  const queryClient = useQueryClient();

  const [hours, setHours] = React.useState<24 | 168>(24);
  const [sourceFilter, setSourceFilter] = React.useState('');
  const [botFilter, setBotFilter] = React.useState('');
  const [eventTypeFilter, setEventTypeFilter] = React.useState('');
  const [searchText, setSearchText] = React.useState('');
  const [sorting, setSorting] = React.useState<SortingState>([]);
  const [selectedEvent, setSelectedEvent] = React.useState<DeliveryEventRecord | null>(null);
  const [selectedDlqIds, setSelectedDlqIds] = React.useState<Set<string>>(new Set());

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
    return [...set].sort();
  }, [metrics, mcpClientsQuery.data]);

  const hourlyData = React.useMemo(() => {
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

    for (const m of metrics) {
      if (m.pipeline === 'mcp') continue;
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

      if (m.metric === 'ingested') bucket.ingested += m.count;
      else if (m.metric === 'filtered_drop' || m.metric === 'store_only') bucket.filtered += m.count;
      else if (m.metric === 'delivered') {
        bucket.delivered += m.count;
        bucket._latSum += m.sumLatencyMs;
        bucket._latCount += m.count;
      } else if (m.metric === 'delivery_failed' || m.metric === 'dead_lettered') {
        bucket.failed += m.count;
      }

      bucket.avgLatencyMs =
        bucket._latCount > 0 ? Math.round(bucket._latSum / bucket._latCount) : 0;
      byHour.set(m.bucketHour, bucket);
    }

    return [...byHour.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, v]) => v);
  }, [metrics, sourceFilter, botFilter]);

  const mcpChartData = React.useMemo(() => {
    return (mcpClientsQuery.data?.clients ?? []).map((c) => ({
      botId: c.botId,
      calls: c.totalCalls,
      errors: c.totalErrors,
      avgLatencyMs: c.avgLatencyMs,
    }));
  }, [mcpClientsQuery.data]);

  const filteredAuditEvents = React.useMemo(() => {
    const list = auditQuery.data?.events ?? [];
    const q = searchText.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (ev) =>
        ev.source.toLowerCase().includes(q) ||
        (ev.targetBotId ?? '').toLowerCase().includes(q) ||
        (ev.conversationKey ?? '').toLowerCase().includes(q) ||
        ev.eventType.toLowerCase().includes(q) ||
        JSON.stringify(ev.detail).toLowerCase().includes(q),
    );
  }, [auditQuery.data, searchText]);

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
        cell: (info) => <span className="font-semibold">{info.getValue() ?? '—'}</span>,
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
    [],
  );

  const table = useReactTable({
    data: filteredAuditEvents,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });

  const dlqBatches = dlqQuery.data?.batches ?? [];

  return (
    <div className="space-y-4">
      {/* Metrics Controls & Charts */}
      <Card>
        <CardHeader className="flex flex-wrap flex-row items-center justify-between gap-2">
          <div>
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
                className={`px-3 py-1 text-xs font-semibold cursor-pointer ${
                  hours === 24 ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground'
                }`}
              >
                24h
              </button>
              <button
                type="button"
                onClick={() => setHours(168)}
                className={`px-3 py-1 text-xs font-semibold cursor-pointer ${
                  hours === 168 ? 'bg-primary text-primary-foreground' : 'bg-card text-muted-foreground'
                }`}
              >
                7d
              </button>
            </div>

            <NativeSelect
              aria-label="Filter metrics by source"
              className="w-36"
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
              className="w-40"
              value={botFilter}
              onChange={(e) => setBotFilter(e.target.value)}
            >
              <option value="">All Bots</option>
              {allBots.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </NativeSelect>
          </div>
        </CardHeader>
        <CardContent className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="rounded-md border border-border p-3">
            <div className="text-xs font-semibold mb-2">Hourly Message Volume</div>
            <div className="h-[240px] w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={240} minHeight={200}>
                <BarChart data={hourlyData}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.25} />
                  <XAxis dataKey="hour" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <RechartsTooltip />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar dataKey="ingested" name="Ingested" stackId="a" fill="#2563eb" />
                  <Bar dataKey="filtered" name="Filtered/Stored" stackId="a" fill="#f59e0b" />
                  <Bar dataKey="delivered" name="Delivered" stackId="a" fill="#10b981" />
                  <Bar dataKey="failed" name="Failed/DLQ" stackId="a" fill="#ef4444" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          <div className="rounded-md border border-border p-3">
            <div className="text-xs font-semibold mb-2">Daemon /mcp Per-Bot Tool Calls & Avg Latency (ms)</div>
            <div className="h-[240px] w-full">
              <ResponsiveContainer width="100%" height="100%" minWidth={240} minHeight={200}>
                <BarChart data={mcpChartData}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.25} />
                  <XAxis dataKey="botId" tick={{ fontSize: 11 }} />
                  <YAxis tick={{ fontSize: 11 }} />
                  <RechartsTooltip />
                  <Legend wrapperStyle={{ fontSize: 11 }} />
                  <Bar dataKey="calls" name="Tool Calls" fill="#2563eb" />
                  <Bar dataKey="avgLatencyMs" name="Avg Latency (ms)" fill="#10b981" />
                  <Bar dataKey="errors" name="Errors" fill="#ef4444" />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Dead-Letter Queue (DLQ) & 1-Click Replay */}
      <Card>
        <CardHeader className="flex flex-wrap flex-row items-center justify-between gap-2">
          <div>
            <CardTitle>Dead-Letter Queue (DLQ · {dlqBatches.length} 件)</CardTitle>
            <CardDescription className="mt-1">
              リトライ上限に達した配送失敗バッチを1クリックで再送します。
            </CardDescription>
          </div>
          {selectedDlqIds.size > 0 && (
            <Button
              size="sm"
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
                      <td className="px-3 py-2 font-semibold">{batch.targetBotId}</td>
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

      {/* Audit Log Table */}
      <Card>
        <CardHeader className="flex flex-wrap flex-row items-center justify-between gap-2">
          <div>
            <CardTitle>Audit Log ({filteredAuditEvents.length} events)</CardTitle>
            <CardDescription className="mt-1">
              受信・フィルタ・Webhook 配送・DLQ・ポーリングの監査ログを検索・ソートできます。
            </CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute left-2.5 top-2.5" />
              <Input
                aria-label="Search audit events"
                className="pl-8 w-52"
                placeholder="Search logs..."
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
              />
            </div>

            <NativeSelect
              aria-label="Filter audit by event type"
              className="w-40"
              value={eventTypeFilter}
              onChange={(e) => setEventTypeFilter(e.target.value)}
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
            </NativeSelect>
          </div>
        </CardHeader>
        <CardContent>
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
                {table.getRowModel().rows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                      条件に一致する監査イベントはありません。
                    </td>
                  </tr>
                ) : (
                  table.getRowModel().rows.map((row) => (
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
        </CardContent>
      </Card>

      {/* Audit Event Detail Drawer */}
      <Sheet open={selectedEvent !== null} onOpenChange={(open) => !open && setSelectedEvent(null)}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Audit Event Detail</SheetTitle>
            <SheetDescription className="font-mono">{selectedEvent?.eventId}</SheetDescription>
          </SheetHeader>
          {selectedEvent && (
            <div className="space-y-3 text-xs">
              <div className="flex justify-between">
                <span className="text-muted-foreground">Timestamp</span>
                <span className="font-mono tabular-nums">{formatDateTimeLocal(selectedEvent.createdAt)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Event Type</span>
                <Badge variant={statusBadgeVariant(selectedEvent)}>{selectedEvent.eventType}</Badge>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">Source / Bot</span>
                <span className="font-mono">
                  {selectedEvent.source} → {selectedEvent.targetBotId ?? '—'}
                </span>
              </div>
              {selectedEvent.batchId && (
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Batch ID</span>
                  <span className="font-mono">{selectedEvent.batchId}</span>
                </div>
              )}
              <div className="space-y-1">
                <div className="font-semibold">Event Metadata / Detail</div>
                <pre className="rounded border border-border bg-muted/50 p-2.5 font-mono text-[11px] overflow-auto max-h-72 whitespace-pre-wrap break-words">
                  {JSON.stringify(selectedEvent.detail, null, 2)}
                </pre>
              </div>
              {selectedEvent.batchId &&
                (selectedEvent.eventType === 'dead_lettered' || selectedEvent.eventType === 'canceled') && (
                  <Button
                    size="sm"
                    onClick={() => replayOneMutation.mutate(selectedEvent.batchId!)}
                    disabled={replayOneMutation.isPending}
                  >
                    <RotateCw className="h-3 w-3" />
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
