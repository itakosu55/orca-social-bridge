// 1-click で Daemon Web 管理コンソールを認証済み状態で開くヘルパー

import { isLoopbackUrl } from '@orca-social-bridge/core';
import {
  DEFAULT_BRIDGE_URL,
  requestConsoleAuthTicket,
  type BridgeApiResult,
  type BridgeClientSettings,
  type ConsoleAuthTicketResponse,
} from '@orca-social-bridge/extension-core';

export type WebConsoleView = 'topology' | 'routing' | 'config' | 'metrics';

const VIEW_PATHS: Record<WebConsoleView, string> = {
  topology: '/',
  routing: '/routing',
  config: '/config',
  metrics: '/metrics',
};

export function normalizeWebConsoleView(raw: unknown): WebConsoleView {
  if (raw === 'routing' || raw === 'config' || raw === 'metrics' || raw === 'topology') {
    return raw;
  }
  return 'topology';
}

export function normalizeConsoleTabBaseUrl(bridgeUrl: string): string {
  const safeBase = (isLoopbackUrl(bridgeUrl) ? bridgeUrl : DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
  try {
    const parsed = new URL(safeBase);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]' || parsed.hostname === '::1') {
      parsed.hostname = 'localhost';
      return parsed.toString().replace(/\/+$/, '');
    }
  } catch {
    // Fallback to safeBase if URL parsing fails
  }
  return safeBase;
}

export function buildWebConsoleUrl(
  bridgeUrl: string,
  view: WebConsoleView = 'topology',
  ticket?: string | null,
): string {
  const baseUrl = normalizeConsoleTabBaseUrl(bridgeUrl);
  const path = VIEW_PATHS[view] ?? '/';
  if (ticket && ticket.trim().length > 0) {
    return `${baseUrl}${path}?ticket=${encodeURIComponent(ticket.trim())}`;
  }
  return `${baseUrl}${path}`;
}

export interface OpenWebConsoleDeps {
  settings: BridgeClientSettings;
  view?: WebConsoleView;
  requestTicket?: (settings: BridgeClientSettings) => Promise<BridgeApiResult<ConsoleAuthTicketResponse>>;
  createTab: (props: { url: string; active: boolean }) => Promise<{ id?: number; windowId?: number }>;
  focusWindow?: (windowId: number) => Promise<unknown>;
}

export interface OpenWebConsoleResult {
  ok: boolean;
  url?: string;
  tabId?: number | null;
  authenticatedWithTicket?: boolean;
  fallbackReason?: string;
  error?: string;
}

/**
 * `BRIDGE_TOKEN` が設定されている場合は `POST /v2/auth/ticket` でワンタイムチケットを発行し、
 * `<daemonUrl>/<view>?ticket=<ticket>` を新しいタブで開く（1-click ログイン）。
 * トークン未設定または Daemon オフライン時は `<daemonUrl>/<view>` へ安全にフォールバックする。
 */
export async function openWebConsoleWithTicket(deps: OpenWebConsoleDeps): Promise<OpenWebConsoleResult> {
  const view = normalizeWebConsoleView(deps.view);
  const hasToken = deps.settings.token.trim().length > 0;
  const canMintTicket = hasToken && isLoopbackUrl(deps.settings.bridgeUrl);

  let ticket: string | null = null;
  let fallbackReason: string | undefined;

  if (canMintTicket) {
    try {
      const requestTicketFn = deps.requestTicket ?? ((s) => requestConsoleAuthTicket(s));
      const res = await requestTicketFn(deps.settings);
      if (res.ok && res.data.ticket) {
        ticket = res.data.ticket;
      } else if (!res.ok) {
        fallbackReason = res.error;
      }
    } catch (err) {
      fallbackReason = err instanceof Error ? err.message : String(err);
    }
  } else if (!hasToken) {
    fallbackReason = 'missing_token';
  }

  const targetUrl = buildWebConsoleUrl(deps.settings.bridgeUrl, view, ticket);
  try {
    const tab = await deps.createTab({ url: targetUrl, active: true });
    if (typeof tab?.windowId === 'number' && deps.focusWindow) {
      await deps.focusWindow(tab.windowId).catch(() => undefined);
    }
    return {
      ok: true,
      url: targetUrl,
      tabId: tab?.id ?? null,
      authenticatedWithTicket: Boolean(ticket),
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
