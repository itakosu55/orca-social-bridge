// サイドパネルから設定ページ（options.html）を確実に開くためのヘルパー
// Chrome MV3 のサイドパネル等のコンテキストでは chrome.runtime.openOptionsPage() が
// "Could not create an options page." で reject されるケースがあるため、
// try/catch で捕捉した上で既存タブ再利用 → 新規タブ作成へフォールバックする。

export interface OpenOptionsTab {
  id?: number;
  windowId?: number;
  url?: string;
}

export interface OpenOptionsChromeLike {
  runtime?: {
    openOptionsPage?: () => Promise<void> | void;
    getURL?: (path: string) => string;
  };
  tabs?: {
    query?: (queryInfo: { url?: string | string[] }) => Promise<OpenOptionsTab[]>;
    update?: (tabId: number, updateProperties: { active?: boolean }) => Promise<OpenOptionsTab | undefined>;
    create?: (createProperties: { url?: string; active?: boolean }) => Promise<OpenOptionsTab | undefined>;
  };
  windows?: {
    update?: (windowId: number, updateInfo: { focused?: boolean }) => Promise<unknown>;
  };
}

export type OpenOptionsResult =
  | {
      ok: true;
      method: 'runtime.openOptionsPage' | 'tabs.update' | 'tabs.create';
      tabId?: number;
    }
  | {
      ok: false;
      error: string;
    };

export function isMatchingOptionsUrl(tabUrl: string, optionsUrl: string): boolean {
  return (
    tabUrl === optionsUrl ||
    tabUrl.startsWith(`${optionsUrl}#`) ||
    tabUrl.startsWith(`${optionsUrl}?`)
  );
}

function toErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return err ? String(err) : '';
}

function formatOpenOptionsError(primaryError: unknown, fallbackError: unknown): string {
  const primaryMsg = toErrorMessage(primaryError);
  const fallbackMsg = toErrorMessage(fallbackError);
  if (primaryMsg && fallbackMsg) {
    return `設定画面を開けませんでした (${primaryMsg} / フォールバック失敗: ${fallbackMsg})`;
  }
  const detail = fallbackMsg || primaryMsg || '不明なエラー';
  return `設定画面を開けませんでした (${detail})`;
}

/**
 * 設定画面を開く。
 * 1) chrome.runtime.openOptionsPage() を try/catch 付きで試行
 * 2) 失敗または利用不可の場合は chrome.runtime.getURL(optionsPath) を解決し、
 *    既に開いている設定タブがあればアクティブ化（再利用）、無ければ chrome.tabs.create() で開く
 */
export async function openOptionsPageWithFallback(
  chromeApi: OpenOptionsChromeLike,
  optionsPath = 'options/options.html',
): Promise<OpenOptionsResult> {
  let primaryError: unknown = null;

  if (typeof chromeApi.runtime?.openOptionsPage === 'function') {
    try {
      await chromeApi.runtime.openOptionsPage();
      return { ok: true, method: 'runtime.openOptionsPage' };
    } catch (err) {
      primaryError = err;
    }
  }

  if (typeof chromeApi.runtime?.getURL !== 'function') {
    return {
      ok: false,
      error: formatOpenOptionsError(primaryError, new Error('chrome.runtime.getURL が利用できません')),
    };
  }

  const optionsUrl = chromeApi.runtime.getURL(optionsPath);
  let fallbackError: unknown = null;

  if (typeof chromeApi.tabs?.query === 'function' && typeof chromeApi.tabs?.update === 'function') {
    try {
      const candidates = await chromeApi.tabs.query({ url: `${optionsUrl}*` });
      const existing = candidates.find(
        (t) =>
          typeof t.id === 'number' &&
          typeof t.url === 'string' &&
          isMatchingOptionsUrl(t.url, optionsUrl),
      );
      if (existing && typeof existing.id === 'number') {
        await chromeApi.tabs.update(existing.id, { active: true });
        if (typeof existing.windowId === 'number' && typeof chromeApi.windows?.update === 'function') {
          await chromeApi.windows.update(existing.windowId, { focused: true }).catch(() => {});
        }
        return { ok: true, method: 'tabs.update', tabId: existing.id };
      }
    } catch (err) {
      fallbackError = err;
    }
  }

  if (typeof chromeApi.tabs?.create === 'function') {
    try {
      const created = await chromeApi.tabs.create({ url: optionsUrl, active: true });
      return {
        ok: true,
        method: 'tabs.create',
        ...(typeof created?.id === 'number' ? { tabId: created.id } : {}),
      };
    } catch (err) {
      fallbackError = err;
    }
  } else if (!fallbackError) {
    fallbackError = new Error('chrome.tabs.create が利用できません');
  }

  return {
    ok: false,
    error: formatOpenOptionsError(primaryError, fallbackError),
  };
}
