// Chrome 拡張機能からローカル常駐ブリッジ（127.0.0.1）へ安全にイベント配送・接続確認するクライアント

import { isLoopbackUrl, type NormalizedMessageEvent } from '@orca-social-bridge/core';
import type { BridgeClientSettings } from './settings.js';

export interface BridgeHealthResult {
  ok: boolean;
  status: 'ok' | 'unauthorized' | 'unreachable';
  httpStatus?: number;
  detail: string;
}

export interface BridgePostResult {
  ok: boolean;
  httpStatus?: number;
  accepted?: number;
  error?: string;
}

export interface BridgeClientDeps {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * ローカルブリッジの疎通およびトークン認証を確認する。
 */
export async function checkBridgeHealth(
  settings: BridgeClientSettings,
  deps: BridgeClientDeps = {},
): Promise<BridgeHealthResult> {
  if (!isLoopbackUrl(settings.bridgeUrl)) {
    return {
      ok: false,
      status: 'unreachable',
      detail: '送信先がループバック（127.0.0.1 / localhost）ではありません。',
    };
  }

  const doFetch = deps.fetch ?? fetch;
  const headers: Record<string, string> = {};
  if (settings.token.trim().length > 0) {
    headers.Authorization = `Bearer ${settings.token.trim()}`;
  }

  try {
    const res = await doFetch(`${settings.bridgeUrl.replace(/\/+$/, '')}/v1/health`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(deps.timeoutMs ?? 5000),
    });

    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        status: 'unauthorized',
        httpStatus: res.status,
        detail: 'ブリッジへ接続できましたが認証トークンが一致しません（HTTP 401）。',
      };
    }

    if (!res.ok) {
      return {
        ok: false,
        status: 'unreachable',
        httpStatus: res.status,
        detail: `ブリッジが異常ステータスを返しました（HTTP ${res.status}）。`,
      };
    }

    const body = (await res.json().catch(() => ({}))) as { auth?: string; version?: string };
    if (body.auth === 'missing') {
      return {
        ok: false,
        status: 'unauthorized',
        httpStatus: res.status,
        detail: 'ブリッジは稼働中ですが、拡張側で認証トークンが未設定です。',
      };
    }

    return {
      ok: true,
      status: 'ok',
      httpStatus: res.status,
      detail: `接続成功（orca-social-bridge v${body.version ?? '?'} / 認証 OK）`,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      status: 'unreachable',
      detail: `ローカルブリッジへ接続できませんでした: ${reason}`,
    };
  }
}

/**
 * 正規化イベントをローカルブリッジ `POST /v1/events` へ送信する。
 * Authorization トークンや機密文字列はエラーメッセージへ絶対に含めない。
 */
export async function postEventsToBridge(
  settings: BridgeClientSettings,
  events: readonly NormalizedMessageEvent[],
  deps: BridgeClientDeps = {},
): Promise<BridgePostResult> {
  if (events.length === 0) {
    return { ok: true, accepted: 0 };
  }
  if (!isLoopbackUrl(settings.bridgeUrl)) {
    return { ok: false, error: '送信先 URL がループバックではありません' };
  }
  if (settings.token.trim().length === 0) {
    return { ok: false, error: 'ローカルブリッジ認証トークンが未設定です' };
  }

  const doFetch = deps.fetch ?? fetch;
  try {
    const res = await doFetch(`${settings.bridgeUrl.replace(/\/+$/, '')}/v1/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${settings.token.trim()}`,
      },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? 8000),
    });

    if (res.status === 401 || res.status === 403) {
      return { ok: false, httpStatus: res.status, error: '認証エラー（HTTP 401: トークンを確認してください）' };
    }
    if (!res.ok) {
      return { ok: false, httpStatus: res.status, error: `送信失敗（HTTP ${res.status}）` };
    }

    const body = (await res.json().catch(() => ({}))) as { accepted?: number };
    return {
      ok: true,
      httpStatus: res.status,
      accepted: typeof body.accepted === 'number' ? body.accepted : events.length,
    };
  } catch (err) {
    return {
      ok: false,
      error: `通信エラー: ${err instanceof Error ? err.name : 'UnknownError'}`,
    };
  }
}
