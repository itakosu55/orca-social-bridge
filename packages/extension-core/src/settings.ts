// Chrome 拡張機能向けローカルブリッジ設定モデル・バリデーション

import { isLoopbackUrl } from '@orca-social-bridge/core';

export const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:48731';

export interface BridgeClientSettings {
  enabled: boolean;
  bridgeUrl: string;
  token: string;
}

export interface AutoAttachSettings {
  autoAttach: boolean;
  autoReloadOnAttach: boolean;
}

export interface BridgeDeliveryStats {
  sentOk: number;
  sentErrors: number;
  lastSentAt: string | null;
  lastError: string | null;
  lastHealthStatus: 'unknown' | 'ok' | 'unauthorized' | 'unreachable';
  lastHealthCheckedAt: string | null;
}

export function createDefaultBridgeSettings(): BridgeClientSettings {
  return {
    enabled: false,
    bridgeUrl: DEFAULT_BRIDGE_URL,
    token: '',
  };
}

export function createDefaultAutoAttachSettings(): AutoAttachSettings {
  return {
    autoAttach: true,
    autoReloadOnAttach: true,
  };
}

export function normalizeAutoAttachSettings(
  input: Partial<AutoAttachSettings> | null | undefined,
): AutoAttachSettings {
  return {
    autoAttach: typeof input?.autoAttach === 'boolean' ? input.autoAttach : true,
    autoReloadOnAttach: typeof input?.autoReloadOnAttach === 'boolean' ? input.autoReloadOnAttach : true,
  };
}

export function createEmptyBridgeDeliveryStats(): BridgeDeliveryStats {
  return {
    sentOk: 0,
    sentErrors: 0,
    lastSentAt: null,
    lastError: null,
    lastHealthStatus: 'unknown',
    lastHealthCheckedAt: null,
  };
}

/**
 * ユーザーが入力したローカルブリッジ設定を検証・正規化する。
 * 機密保護のため、送信先は 127.0.0.1 / localhost / [::1] のループバック URL のみ許可する。
 */
export function normalizeBridgeSettings(
  input: Partial<BridgeClientSettings> | null | undefined,
): { ok: true; settings: BridgeClientSettings } | { ok: false; error: string } {
  const rawUrl = typeof input?.bridgeUrl === 'string' ? input.bridgeUrl.trim() : DEFAULT_BRIDGE_URL;
  const candidateUrl = rawUrl.length > 0 ? rawUrl.replace(/\/+$/, '') : DEFAULT_BRIDGE_URL;

  if (!isLoopbackUrl(candidateUrl)) {
    return {
      ok: false,
      error: 'ローカルブリッジ URL はセキュリティ上 127.0.0.1 または localhost のみ指定できます。',
    };
  }

  const token = typeof input?.token === 'string' ? input.token.trim() : '';
  const enabled = Boolean(input?.enabled);

  return {
    ok: true,
    settings: {
      enabled,
      bridgeUrl: candidateUrl,
      token,
    },
  };
}
