// Chrome MV3 拡張機能向け最小限の型定義（外部 @types/chrome 依存なしで厳密型チェックを行うため）

declare namespace chrome {
  namespace runtime {
    interface Port {
      name: string;
      postMessage(message: unknown): void;
      onMessage: { addListener(cb: (message: unknown) => void): void };
      onDisconnect: { addListener(cb: () => void): void };
    }
    interface MessageSender {
      id?: string;
      tab?: tabs.Tab;
    }
  }
  namespace storage {
    interface StorageArea {
      get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
    }
  }
  namespace tabs {
    interface Tab {
      id?: number;
      title?: string;
      url?: string;
      active?: boolean;
      windowId?: number;
    }
    interface TabChangeInfo {
      url?: string;
      title?: string;
      status?: string;
    }
  }
}

declare const chrome: {
  runtime: {
    onInstalled: { addListener(cb: (details: { reason: string }) => void): void };
    onStartup: { addListener(cb: () => void): void };
    onConnect: { addListener(cb: (port: chrome.runtime.Port) => void): void };
    onMessage: {
      addListener(
        cb: (
          message: unknown,
          sender: chrome.runtime.MessageSender,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void;
    };
    connect(connectInfo?: { name?: string }): chrome.runtime.Port;
    sendMessage<T = unknown>(message: unknown): Promise<T>;
    getURL(path: string): string;
    getManifest?(): { version: string; name?: string };
    openOptionsPage(): Promise<void>;
  };
  alarms?: {
    create(name: string, alarmInfo: { delayInMinutes?: number; periodInMinutes?: number }): Promise<void> | void;
    get?(
      name: string,
    ): Promise<{ name: string; scheduledTime: number; periodInMinutes?: number } | undefined>;
    clear?(name?: string): Promise<boolean> | void;
    onAlarm: {
      addListener(cb: (alarm: { name: string }) => void): void;
    };
  };
  storage: {
    local: chrome.storage.StorageArea;
    session: chrome.storage.StorageArea;
  };
  action: {
    setBadgeText(details: { text: string }): Promise<void>;
    setBadgeBackgroundColor(details: { color: string }): Promise<void>;
  };
  sidePanel: {
    setPanelBehavior(options: { openPanelOnActionClick: boolean }): Promise<void>;
  };
  tabs: {
    get(tabId: number): Promise<chrome.tabs.Tab>;
    query(queryInfo: {
      active?: boolean;
      lastFocusedWindow?: boolean;
      currentWindow?: boolean;
      url?: string | string[];
    }): Promise<chrome.tabs.Tab[]>;
    create(createProperties: { url?: string; active?: boolean; windowId?: number }): Promise<chrome.tabs.Tab>;
    update(tabId: number, updateProperties: { active?: boolean; url?: string }): Promise<chrome.tabs.Tab>;
    reload(tabId: number, reloadProperties?: { bypassCache?: boolean }): Promise<void>;
    onRemoved: { addListener(cb: (tabId: number) => void): void };
    onUpdated: { addListener(cb: (tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void): void };
  };
  windows?: {
    update(windowId: number, updateInfo: { focused?: boolean }): Promise<unknown>;
  };
  debugger: {
    attach(target: { tabId?: number }, requiredVersion: string): Promise<void>;
    detach(target: { tabId?: number }): Promise<void>;
    sendCommand(
      target: { tabId?: number },
      method: string,
      commandParams?: Record<string, unknown>,
    ): Promise<unknown>;
    getTargets(): Promise<Array<{ attached: boolean; tabId?: number; title?: string; url?: string }>>;
    onEvent: {
      addListener(
        cb: (source: { tabId?: number }, method: string, params?: Record<string, unknown>) => void,
      ): void;
    };
    onDetach: { addListener(cb: (source: { tabId?: number }, reason: string) => void): void };
  };
};
