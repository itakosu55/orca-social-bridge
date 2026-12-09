import * as React from 'react';
import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  BarChart3,
  GitBranch,
  LogOut,
  Moon,
  Network,
  Radio,
  RefreshCw,
  SlidersHorizontal,
  Sun,
} from 'lucide-react';
import { api } from '@/api/client';
import { useSseLiveSync, type SseConnectionState } from '@/api/sse';
import { LoginGate } from '@/components/LoginGate';
import { ConfigAuthScreen } from '@/components/screens/ConfigAuthScreen';
import { MetricsAuditScreen } from '@/components/screens/MetricsAuditScreen';
import { RoutingScreen } from '@/components/screens/RoutingScreen';
import { TopologyScreen, type ConsoleTabId } from '@/components/screens/TopologyScreen';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ToastProvider } from '@/components/ui/toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

const TAB_ROUTES: Record<ConsoleTabId, string> = {
  topology: '/',
  routing: '/routing',
  config: '/config',
  metrics: '/metrics',
};

const MOBILE_NAV_ITEMS: Array<{
  id: ConsoleTabId;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'topology', label: 'トポロジ', icon: Network },
  { id: 'routing', label: 'ルーティング', icon: GitBranch },
  { id: 'config', label: '設定', icon: SlidersHorizontal },
  { id: 'metrics', label: '統計・監査', icon: BarChart3 },
];

function resolveInitialTabFromPath(): ConsoleTabId {
  if (typeof window === 'undefined') return 'topology';
  const viewParam = new URLSearchParams(window.location.search).get('view')?.trim();
  if (viewParam === 'routing' || viewParam === 'config' || viewParam === 'metrics' || viewParam === 'topology') {
    return viewParam;
  }
  const path = window.location.pathname;
  if (path.startsWith('/routing')) return 'routing';
  if (path.startsWith('/config')) return 'config';
  if (path.startsWith('/metrics')) return 'metrics';
  return 'topology';
}

function SseStatusBadge({ status }: { status: SseConnectionState }) {
  const variant = status === 'live' ? 'ok' : status === 'reconnecting' ? 'warn' : 'err';
  const label = status === 'live' ? 'Live' : status === 'reconnecting' ? 'Reconnecting' : 'Disconnected';
  return (
    <Badge variant={variant} data-testid="sse-status-badge" className="shrink-0">
      <Radio className="h-3 w-3 shrink-0" />
      <span className="hidden sm:inline">SSE: </span>
      <span>{label}</span>
    </Badge>
  );
}

export function ConsoleAppRoot() {
  const queryClient = useQueryClient();
  const [exchangingTicket, setExchangingTicket] = React.useState(false);
  const [ticketError, setTicketError] = React.useState<string | null>(null);
  const [authenticated, setAuthenticated] = React.useState<boolean | null>(null);
  const [activeTab, setActiveTab] = React.useState<ConsoleTabId>(resolveInitialTabFromPath);
  const [refreshing, setRefreshing] = React.useState(false);
  const [darkMode, setDarkMode] = React.useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
  });

  React.useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

  // Bootstrap authentication & handle ?ticket=... one-time ticket exchange
  React.useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
      const params = new URLSearchParams(window.location.search);
      const ticket = params.get('ticket');
      if (ticket) {
        setExchangingTicket(true);
        // Strip ?ticket=... immediately so it doesn't linger in browser history/referer
        const cleanUrl = `${window.location.pathname}${window.location.hash}`;
        window.history.replaceState({}, '', cleanUrl || '/');
        try {
          const res = await api.exchangeTicket(ticket);
          if (!cancelled) {
            setAuthenticated(res.authenticated);
            setTicketError(null);
          }
        } catch (err) {
          if (!cancelled) {
            setAuthenticated(false);
            setTicketError(
              err instanceof Error
                ? `ワンタイムチケットの検証に失敗しました (${err.message})`
                : 'ワンタイムチケットの検証に失敗しました',
            );
          }
        } finally {
          if (!cancelled) setExchangingTicket(false);
        }
        return;
      }

      try {
        const res = await api.getAuthStatus();
        if (!cancelled) {
          setAuthenticated(res.authenticated);
        }
      } catch {
        if (!cancelled) {
          setAuthenticated(false);
        }
      }
    };
    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, []);

  // Sync browser back/forward navigation with tabs
  React.useEffect(() => {
    const onPop = () => setActiveTab(resolveInitialTabFromPath());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  const navigateTab = (tab: ConsoleTabId) => {
    setActiveTab(tab);
    const targetPath = TAB_ROUTES[tab];
    if (typeof window !== 'undefined' && window.location.pathname !== targetPath) {
      window.history.pushState({}, '', targetPath);
    }
  };

  const sseStatus = useSseLiveSync(authenticated === true);

  const providersQuery = useQuery({
    queryKey: ['auth-providers'],
    queryFn: () => api.getAuthProviders(),
    enabled: authenticated === true,
    refetchInterval: 60_000,
  });

  const handleRefreshAll = async () => {
    setRefreshing(true);
    try {
      await queryClient.invalidateQueries();
    } finally {
      setRefreshing(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } finally {
      setAuthenticated(false);
      queryClient.clear();
    }
  };

  if (authenticated === null) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-background text-xs text-muted-foreground">
        セッションを確認しています...
      </div>
    );
  }

  if (!authenticated) {
    return (
      <LoginGate
        exchangingTicket={exchangingTicket}
        ticketError={ticketError}
        onAuthenticated={() => {
          setTicketError(null);
          setAuthenticated(true);
        }}
      />
    );
  }

  const cleInfo = providersQuery.data?.providers.cle;

  return (
    <div className="min-h-dvh overflow-x-clip bg-background text-foreground">
      <header className="sticky top-0 z-30 border-b border-border bg-card/95 backdrop-blur pt-[env(safe-area-inset-top)]">
        <div className="mx-auto max-w-[1440px] px-3 sm:px-4 py-2 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <img
              src="/logo.svg"
              alt=""
              width={32}
              height={32}
              className="h-7 w-7 sm:h-8 sm:w-8 rounded-lg shrink-0"
            />
            <span className="truncate text-sm font-bold tracking-tight">
              <span className="sm:hidden">Social Bridge</span>
              <span className="hidden sm:inline">Orca Social Bridge Control Plane</span>
            </span>
            <span className="hidden lg:inline-block rounded-full bg-muted px-2 py-0.5 font-mono text-[11px] text-muted-foreground shrink-0">
              v2 Console
            </span>
          </div>

          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            <SseStatusBadge status={sseStatus} />

            {cleInfo && (
              <Badge
                className="hidden sm:inline-flex"
                variant={
                  cleInfo.authState !== 'ok'
                    ? 'err'
                    : (cleInfo.mfaRemainingDaysEstimate ?? 30) <= 7
                      ? 'warn'
                      : 'ok'
                }
              >
                CLE MFA:{' '}
                {cleInfo.mfaRemainingDaysEstimate !== null
                  ? `残 ${cleInfo.mfaRemainingDaysEstimate} 日`
                  : cleInfo.authState}
              </Badge>
            )}

            <Button
              size="icon"
              variant="outline"
              aria-label="データを更新"
              onClick={() => void handleRefreshAll()}
              disabled={refreshing}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', refreshing && 'animate-spin')} />
            </Button>

            <Button
              size="icon"
              variant="outline"
              aria-label="Toggle dark mode"
              onClick={() => setDarkMode((d) => !d)}
            >
              {darkMode ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </Button>

            <Button
              size="sm"
              variant="outline"
              aria-label="ログアウト"
              className="h-10 min-w-10 px-2.5 sm:h-8 md:h-7 sm:px-2.5"
              onClick={handleLogout}
            >
              <LogOut className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">ログアウト</span>
            </Button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] px-3 sm:px-4 py-3 sm:py-4 pb-24 md:pb-8 min-w-0">
        <Tabs value={activeTab} onValueChange={(v) => navigateTab(v as ConsoleTabId)}>
          <TabsList className="hidden md:inline-flex mb-3">
            <TabsTrigger value="topology">1. トポロジ & 接続状況</TabsTrigger>
            <TabsTrigger value="routing">2. スマートルーティング & Webhook</TabsTrigger>
            <TabsTrigger value="config">3. 設定・認証一元管理</TabsTrigger>
            <TabsTrigger value="metrics">4. 統計・監査ログ</TabsTrigger>
          </TabsList>

          <TabsContent value="topology" className="mt-0 md:mt-3 min-w-0">
            <TopologyScreen onNavigateTab={navigateTab} />
          </TabsContent>
          <TabsContent value="routing" className="mt-0 md:mt-3 min-w-0">
            <RoutingScreen />
          </TabsContent>
          <TabsContent value="config" className="mt-0 md:mt-3 min-w-0">
            <ConfigAuthScreen />
          </TabsContent>
          <TabsContent value="metrics" className="mt-0 md:mt-3 min-w-0">
            <MetricsAuditScreen />
          </TabsContent>
        </Tabs>
      </main>

      <nav
        aria-label="モバイルナビゲーション"
        data-testid="mobile-bottom-nav"
        className="md:hidden fixed inset-x-0 bottom-0 z-40 border-t border-border/80 bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/85 pb-[env(safe-area-inset-bottom)]"
      >
        <div className="grid grid-cols-4">
          {MOBILE_NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`mobile-nav-${item.id}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => navigateTab(item.id)}
                className={cn(
                  'min-h-14 flex flex-col items-center justify-center gap-1 px-1 py-1.5 text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                  active
                    ? 'text-primary font-semibold'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                <span
                  className={cn(
                    'flex h-6 w-11 items-center justify-center rounded-full transition-colors',
                    active && 'bg-primary/15 text-primary',
                  )}
                >
                  <Icon className="h-4 w-4" />
                </span>
                <span className="truncate max-w-full">{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    </div>
  );
}

export function createConsoleQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: 1,
        staleTime: 5_000,
      },
    },
  });
}

export function App() {
  const [queryClient] = React.useState(createConsoleQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <ToastProvider>
          <ConsoleAppRoot />
        </ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
