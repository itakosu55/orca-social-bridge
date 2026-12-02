// Side Panel UI ロジック
// 規約: 生の HTML 文字列代入は一切使用せず、document.createElement + textContent のみで安全に描画する。

import type { AttachmentMeta, SafeRoleDirectoryItem } from '@orca-social-bridge/core';
import type {
  DiscordCapturedMessage,
  PassiveCdpSnapshot,
  SafeGuildInfo,
  SocketMeta,
} from '@orca-social-bridge/adapter-discord-cdp';
import type { BridgeDeliveryStats } from '@orca-social-bridge/extension-core';

interface SafeBridgeSettingsView {
  enabled: boolean;
  bridgeUrl: string;
  hasToken: boolean;
}

interface CandidateTab {
  id: number;
  title: string;
  url: string;
  active: boolean;
  windowId?: number;
  isDiscord: boolean;
  isLocalMock: boolean;
}

interface BrowserCapabilities {
  deflateStream: boolean;
  deflateRawStream: boolean;
  gzipStream: boolean;
  zstdStream: boolean;
}

interface RuntimeEnvelopeResponse {
  ok?: boolean;
  error?: string;
  state?: PassiveCdpSnapshot;
  bridgeSettings?: SafeBridgeSettingsView;
  bridgeStats?: BridgeDeliveryStats;
  capabilities?: BrowserCapabilities;
  tabs?: CandidateTab[];
  health?: { ok: boolean; status: string; detail: string };
}

const statusBadgeEl = document.getElementById('status-badge') as HTMLElement;
const tabSelectEl = document.getElementById('tab-select') as HTMLSelectElement;
const refreshTabsBtn = document.getElementById('refresh-tabs-btn') as HTMLButtonElement;
const attachBtn = document.getElementById('attach-btn') as HTMLButtonElement;
const detachBtn = document.getElementById('detach-btn') as HTMLButtonElement;
const clearBtn = document.getElementById('clear-btn') as HTMLButtonElement;
const attachedInfoEl = document.getElementById('attached-info') as HTMLElement;
const selfUserInfoEl = document.getElementById('self-user-info') as HTMLElement;
const detachInfoEl = document.getElementById('detach-info') as HTMLElement;
const errorBoxEl = document.getElementById('error-box') as HTMLElement;
const capsSummaryEl = document.getElementById('capabilities-summary') as HTMLElement;

const bridgeStatusBadgeEl = document.getElementById('bridge-status-badge') as HTMLElement;
const bridgeEnabledEl = document.getElementById('bridge-enabled') as HTMLInputElement;
const bridgeUrlEl = document.getElementById('bridge-url') as HTMLInputElement;
const bridgeTokenEl = document.getElementById('bridge-token') as HTMLInputElement;
const bridgeSaveBtn = document.getElementById('bridge-save-btn') as HTMLButtonElement;
const bridgeTestBtn = document.getElementById('bridge-test-btn') as HTMLButtonElement;
const bridgeFeedbackEl = document.getElementById('bridge-feedback') as HTMLElement;
const statBridgeSentEl = document.getElementById('stat-bridge-sent') as HTMLElement;
const statBridgeLastEl = document.getElementById('stat-bridge-last') as HTMLElement;

const statWsFramesEl = document.getElementById('stat-ws-frames') as HTMLElement;
const statWsDecodedEl = document.getElementById('stat-ws-decoded') as HTMLElement;
const statWsMessagesEl = document.getElementById('stat-ws-messages') as HTMLElement;
const statWsErrorsEl = document.getElementById('stat-ws-errors') as HTMLElement;
const statRestMatchedEl = document.getElementById('stat-rest-matched') as HTMLElement;
const statRestMessagesEl = document.getElementById('stat-rest-messages') as HTMLElement;

const socketsListEl = document.getElementById('sockets-list') as HTMLElement;
const spacesCountEl = document.getElementById('spaces-count') as HTMLElement;
const spacesListEl = document.getElementById('spaces-list') as HTMLElement;
const messagesCountEl = document.getElementById('messages-count') as HTMLElement;
const sourceFilterEl = document.getElementById('source-filter') as HTMLSelectElement;
const textFilterEl = document.getElementById('text-filter') as HTMLInputElement;
const messagesListEl = document.getElementById('messages-list') as HTMLElement;
const diagnosticsListEl = document.getElementById('diagnostics-list') as HTMLElement;

let currentState: PassiveCdpSnapshot | null = null;
let bridgeFormInitialized = false;

function formatTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString('ja-JP', { hour12: false });
  } catch {
    return iso;
  }
}

function formatBytes(size: number | null): string {
  if (size === null) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDetachReason(reason: string): string {
  const labels: Record<string, string> = {
    canceled_by_user: 'ユーザーが警告バーのキャンセルを押下',
    target_closed: '対象タブが閉じられた',
    user_requested: '拡張機能の停止ボタンで終了',
    tab_closed: '対象タブが閉じられた',
    switch_tab: '別タブへ切り替え',
    sw_resync_not_attached: 'Service Worker 再起動時に未アタッチを確認',
  };
  const label = labels[reason];
  return label ? `${reason}（${label}）` : reason;
}

function showBridgeFeedback(message: string, kind: 'muted' | 'ok' | 'error'): void {
  bridgeFeedbackEl.hidden = false;
  bridgeFeedbackEl.className = 'info-box';
  if (kind === 'ok') bridgeFeedbackEl.classList.add('info-ok');
  else if (kind === 'error') bridgeFeedbackEl.classList.add('info-error');
  else bridgeFeedbackEl.classList.add('info-muted');
  bridgeFeedbackEl.textContent = message;
}

async function refreshTabList(): Promise<void> {
  const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({ type: 'LIST_TABS' });
  if (!res?.ok || !Array.isArray(res.tabs)) return;

  const prevValue = tabSelectEl.value;
  tabSelectEl.replaceChildren();

  const sorted = [...res.tabs].sort((a, b) => {
    if (a.isDiscord !== b.isDiscord) return a.isDiscord ? -1 : 1;
    if (a.isLocalMock !== b.isLocalMock) return a.isLocalMock ? -1 : 1;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return 0;
  });

  for (const tab of sorted) {
    const opt = document.createElement('option');
    opt.value = String(tab.id);
    const prefix = tab.isDiscord ? '[Discord] ' : tab.isLocalMock ? '[Mock] ' : '';
    const activeMark = tab.active ? '★ ' : '';
    opt.textContent = `${activeMark}${prefix}${tab.title} (${tab.url || 'URL不明'})`;
    tabSelectEl.appendChild(opt);
  }

  const attachedId = currentState?.attachedTab?.id;
  if (attachedId && sorted.some((t) => t.id === attachedId)) {
    tabSelectEl.value = String(attachedId);
  } else if (prevValue && sorted.some((t) => String(t.id) === prevValue)) {
    tabSelectEl.value = prevValue;
  }
}

function renderCapabilities(caps?: BrowserCapabilities): void {
  if (!caps) return;
  const zlibLabel = caps.deflateStream ? 'deflate:対応' : 'deflate:非対応';
  const zstdLabel = caps.zstdStream ? 'zstd:対応' : 'zstd:非対応';
  capsSummaryEl.textContent = `DecompressionStream (${zlibLabel} / ${zstdLabel})`;
}

function renderBridgePanel(
  settings?: SafeBridgeSettingsView,
  stats?: BridgeDeliveryStats,
  forceSyncInputs = false,
): void {
  if (settings && (!bridgeFormInitialized || forceSyncInputs)) {
    bridgeEnabledEl.checked = settings.enabled;
    bridgeUrlEl.value = settings.bridgeUrl;
    bridgeTokenEl.placeholder = settings.hasToken ? '設定済み（変更時のみ入力）' : 'BRIDGE_TOKEN を入力';
    bridgeFormInitialized = true;
  } else if (settings) {
    bridgeTokenEl.placeholder = settings.hasToken ? '設定済み（変更時のみ入力）' : 'BRIDGE_TOKEN を入力';
  }

  if (stats) {
    statBridgeSentEl.textContent = `${stats.sentOk} / ${stats.sentErrors}`;
    statBridgeLastEl.textContent = formatTime(stats.lastSentAt);

    bridgeStatusBadgeEl.className = 'badge';
    if (stats.lastHealthStatus === 'ok') {
      bridgeStatusBadgeEl.classList.add('badge-attached');
      bridgeStatusBadgeEl.textContent = settings?.enabled ? '連携 ON (正常)' : '疎通 OK (OFF)';
    } else if (stats.lastHealthStatus === 'unauthorized') {
      bridgeStatusBadgeEl.classList.add('badge-error');
      bridgeStatusBadgeEl.textContent = '認証エラー';
    } else if (stats.lastHealthStatus === 'unreachable') {
      bridgeStatusBadgeEl.classList.add('badge-error');
      bridgeStatusBadgeEl.textContent = '未接続';
    } else {
      bridgeStatusBadgeEl.classList.add('badge-idle');
      bridgeStatusBadgeEl.textContent = settings?.enabled ? '連携 ON' : '連携 OFF';
    }
  }
}

function renderAttachmentList(attachments: AttachmentMeta[]): HTMLElement {
  const ul = document.createElement('ul');
  ul.className = 'attachment-list';
  for (const att of attachments) {
    const li = document.createElement('li');
    li.className = 'attachment-item';
    const metaParts: string[] = [];
    if (att.contentType) metaParts.push(att.contentType);
    const sizeText = formatBytes(att.size);
    if (sizeText) metaParts.push(sizeText);
    if (att.width !== null && att.height !== null) metaParts.push(`${att.width}x${att.height}`);
    const suffix = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : '';
    const desc = att.description ? ` — ${att.description}` : '';
    li.textContent = `📎 ${att.filename}${suffix}${desc}`;
    ul.appendChild(li);
  }
  return ul;
}

function renderState(state?: PassiveCdpSnapshot): void {
  if (!state) return;
  currentState = state;

  statusBadgeEl.className = 'badge';
  if (state.status === 'attached') {
    statusBadgeEl.classList.add('badge-attached');
    statusBadgeEl.textContent = '監視中 (Attached)';
    attachBtn.disabled = false;
    detachBtn.disabled = false;
  } else if (state.status === 'attaching' || state.status === 'detaching') {
    statusBadgeEl.classList.add('badge-busy');
    statusBadgeEl.textContent = state.status === 'attaching' ? '接続中...' : '停止中...';
    attachBtn.disabled = true;
    detachBtn.disabled = true;
  } else {
    statusBadgeEl.classList.add('badge-idle');
    statusBadgeEl.textContent = '待機中';
    attachBtn.disabled = false;
    detachBtn.disabled = true;
  }

  if (state.attachedTab) {
    attachedInfoEl.hidden = false;
    attachedInfoEl.textContent = `監視対象: [tab:${state.attachedTab.id}] ${state.attachedTab.title || '(無題)'} — ${state.attachedTab.url}`;
  } else {
    attachedInfoEl.hidden = true;
    attachedInfoEl.textContent = '';
  }

  if (state.selfUserId) {
    selfUserInfoEl.hidden = false;
    selfUserInfoEl.textContent = `自分ユーザー ID（READY 受動取得）: ${state.selfUserId}`;
  } else {
    selfUserInfoEl.hidden = true;
    selfUserInfoEl.textContent = '';
  }

  if (state.lastDetach) {
    detachInfoEl.hidden = false;
    detachInfoEl.textContent = `最終デタッチ (${formatTime(state.lastDetach.at)}): ${formatDetachReason(state.lastDetach.reason)}`;
  } else {
    detachInfoEl.hidden = true;
    detachInfoEl.textContent = '';
  }

  if (state.lastError) {
    errorBoxEl.hidden = false;
    errorBoxEl.textContent = state.lastError;
  } else {
    errorBoxEl.hidden = true;
    errorBoxEl.textContent = '';
  }

  const s = state.stats;
  statWsFramesEl.textContent = `${s.wsFramesTotal} (T:${s.wsTextFrames} / B:${s.wsBinaryFrames})`;
  statWsDecodedEl.textContent = String(s.wsDecodedOk);
  statWsMessagesEl.textContent = String(s.wsMessagesExtracted);
  statWsErrorsEl.textContent = `${s.wsDecodeErrors} / ${s.wsUnsupportedCompression}`;
  statRestMatchedEl.textContent = `${s.restResponsesMatched} (成功:${s.restBodyFetchSuccess})`;
  statRestMessagesEl.textContent = String(s.restMessagesExtracted);

  renderSockets(state.sockets);
  renderSpaces(state.guilds, state.selfRolesByGuild);
  renderMessages(state.messages, state.selfRolesByGuild, state.roles);
  renderDiagnostics(state.diagnostics);
}

function renderSpaces(
  guilds: Record<string, SafeGuildInfo>,
  selfRolesByGuild: Record<string, string[]> = {},
): void {
  const entries = Object.values(guilds ?? {}).sort((a, b) =>
    (a.name ?? a.id).localeCompare(b.name ?? b.id, 'ja'),
  );
  spacesCountEl.textContent = `${entries.length} 件`;
  spacesListEl.replaceChildren();

  if (entries.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-text';
    li.textContent = 'まだサーバー情報は観測されていません。';
    spacesListEl.appendChild(li);
    return;
  }

  for (const g of entries) {
    const li = document.createElement('li');
    li.className = 'space-item';

    const infoDiv = document.createElement('div');
    infoDiv.className = 'space-info';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'space-name';
    nameSpan.textContent = g.name ?? '(名称未取得)';
    infoDiv.appendChild(nameSpan);

    const idCode = document.createElement('code');
    idCode.className = 'space-id';
    const selfCount = Array.isArray(selfRolesByGuild?.[g.id]) ? selfRolesByGuild[g.id]!.length : 0;
    idCode.textContent = `${g.id} (自ロール: ${selfCount}件)`;
    infoDiv.appendChild(idCode);

    li.appendChild(infoDiv);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn btn-secondary btn-compact';
    copyBtn.textContent = 'IDコピー';
    copyBtn.addEventListener('click', () => {
      void navigator.clipboard?.writeText(g.id).then(
        () => {
          copyBtn.textContent = 'コピー済';
          setTimeout(() => {
            copyBtn.textContent = 'IDコピー';
          }, 1500);
        },
        () => {
          copyBtn.textContent = 'コピー不可';
        },
      );
    });
    li.appendChild(copyBtn);

    spacesListEl.appendChild(li);
  }
}

function renderSockets(sockets: SocketMeta[]): void {
  socketsListEl.replaceChildren();
  if (sockets.length === 0) {
    const p = document.createElement('p');
    p.className = 'empty-text';
    p.textContent = 'まだ WebSocket 接続は検出されていません。';
    socketsListEl.appendChild(p);
    return;
  }

  for (const sock of sockets) {
    const item = document.createElement('div');
    item.className = 'socket-item';

    const urlDiv = document.createElement('div');
    urlDiv.className = 'socket-url';
    urlDiv.textContent = sock.url || '(URL不明)';
    item.appendChild(urlDiv);

    const metaDiv = document.createElement('div');
    metaDiv.className = 'socket-meta';
    const pieces = [
      `状態: ${sock.state}`,
      `圧縮: ${sock.compression}`,
      `形式: ${sock.encoding}`,
      `フレーム数: ${sock.frameCount}`,
    ];
    if (sock.lastEvent) pieces.push(`最終イベント: ${sock.lastEvent}`);
    metaDiv.textContent = pieces.join(' | ');
    item.appendChild(metaDiv);

    if (sock.note) {
      const noteDiv = document.createElement('div');
      noteDiv.className = 'socket-note';
      noteDiv.textContent = sock.note;
      item.appendChild(noteDiv);
    }

    socketsListEl.appendChild(item);
  }
}

function renderMessages(
  messages: DiscordCapturedMessage[],
  selfRolesByGuild: Record<string, string[]> = {},
  roles: Record<string, SafeRoleDirectoryItem> = {},
): void {
  const sourceFilter = sourceFilterEl.value;
  const keyword = textFilterEl.value.trim().toLowerCase();

  const filtered = messages.filter((msg) => {
    if (sourceFilter !== 'ALL' && msg.source !== sourceFilter) return false;
    if (keyword.length > 0) {
      const forwardText = msg.forwards.map((f) => f.content).join(' ');
      const attachmentText = msg.attachments.map((a) => a.filename).join(' ');
      const hay = `${msg.channelId} ${msg.channelName ?? ''} ${msg.guildId ?? ''} ${msg.guildName ?? ''} ${msg.authorName} ${msg.content} ${forwardText} ${attachmentText}`.toLowerCase();
      if (!hay.includes(keyword)) return false;
    }
    return true;
  });

  messagesCountEl.textContent = `${filtered.length} / ${messages.length} 件`;
  messagesListEl.replaceChildren();

  if (filtered.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-text';
    li.textContent =
      messages.length === 0
        ? 'まだメッセージは捕捉されていません。Discord 上で新着メッセージを受信するか、別チャンネルを開いて履歴を読み込んでみてください。'
        : 'フィルタ条件に一致するメッセージはありません。';
    messagesListEl.appendChild(li);
    return;
  }

  for (const msg of filtered) {
    const li = document.createElement('li');
    li.className = `message-item ${msg.source === 'REST' ? 'source-rest' : 'source-ws'}`;

    const header = document.createElement('div');
    header.className = 'message-header';

    const sourceTag = document.createElement('span');
    sourceTag.className = 'tag';
    sourceTag.textContent = msg.source === 'WS' ? `WS:${msg.eventType}` : 'REST';
    header.appendChild(sourceTag);

    const scopeTag = document.createElement('span');
    if (msg.scope === 'dm') {
      scopeTag.className = 'tag tag-dm';
      scopeTag.textContent = 'DM';
    } else if (msg.scope === 'group') {
      scopeTag.className = 'tag tag-dm';
      scopeTag.textContent = 'グループDM';
    } else if (msg.scope === 'guild' && msg.guildId) {
      scopeTag.className = 'tag tag-guild';
      scopeTag.textContent = msg.guildName ? `Guild:${msg.guildName} (${msg.guildId})` : `Guild:${msg.guildId}`;
    } else {
      scopeTag.className = 'tag tag-unknown';
      scopeTag.textContent = 'Guild未特定';
    }
    header.appendChild(scopeTag);

    if (msg.isSelf) {
      const selfTag = document.createElement('span');
      selfTag.className = 'tag tag-self';
      selfTag.textContent = '自分';
      header.appendChild(selfTag);
    }
    if (msg.mentionsSelf) {
      const mentionTag = document.createElement('span');
      mentionTag.className = 'tag tag-mention';
      mentionTag.textContent = '@自分';
      header.appendChild(mentionTag);
    }
    if (msg.guildId && Array.isArray(msg.mentionedRoleIds) && msg.mentionedRoleIds.length > 0) {
      const myRoles = selfRolesByGuild?.[msg.guildId] ?? [];
      const matchedRoles = msg.mentionedRoleIds.filter((rid) => myRoles.includes(rid));
      if (matchedRoles.length > 0) {
        const roleLabels = matchedRoles.map((rid) => {
          const info = roles?.[`${msg.guildId}:${rid}`];
          return info?.name ? `@${info.name}` : `@ロール(${rid})`;
        });
        const roleTag = document.createElement('span');
        roleTag.className = 'tag tag-mention';
        roleTag.textContent = roleLabels.join(', ');
        header.appendChild(roleTag);
      }
    }
    if (msg.editedTimestamp) {
      const editTag = document.createElement('span');
      editTag.className = 'tag';
      editTag.textContent = '編集済';
      header.appendChild(editTag);
    }
    if (msg.isDeleted) {
      const delTag = document.createElement('span');
      delTag.className = 'tag tag-unknown';
      delTag.textContent = '削除済';
      header.appendChild(delTag);
    }

    const authorSpan = document.createElement('span');
    authorSpan.className = 'message-author';
    authorSpan.textContent = msg.authorIsBot ? `${msg.authorName} [BOT]` : msg.authorName;
    header.appendChild(authorSpan);

    const metaSpan = document.createElement('span');
    const channelLabel = msg.channelName ? `#${msg.channelName} (ch:${msg.channelId})` : `ch:${msg.channelId}`;
    metaSpan.textContent = `${channelLabel} • ${formatTime(msg.timestamp || msg.capturedAt)}`;
    header.appendChild(metaSpan);

    li.appendChild(header);

    if (msg.replyTo) {
      const replyDiv = document.createElement('div');
      replyDiv.className = 'attachment-item';
      const who = msg.replyTo.authorName ? `${msg.replyTo.authorName}: ` : '';
      const preview = msg.replyTo.contentPreview ?? `msg:${msg.replyTo.messageId}`;
      replyDiv.textContent = `↩ 返信先 ${who}${preview}`;
      li.appendChild(replyDiv);
    }

    const bodyP = document.createElement('p');
    bodyP.className = 'message-content';
    if (msg.content.trim().length > 0) {
      bodyP.textContent = msg.content;
    } else {
      const fallbackParts: string[] = [];
      if (msg.forwards.length > 0) fallbackParts.push(`転送メッセージ ${msg.forwards.length} 件`);
      if (msg.attachmentCount > 0) fallbackParts.push(`添付ファイル ${msg.attachmentCount} 件`);
      if (msg.embedCount > 0) fallbackParts.push(`埋め込み ${msg.embedCount} 件`);
      bodyP.textContent = fallbackParts.length > 0 ? `[${fallbackParts.join(' / ')}]` : '(本文なし)';
    }

    li.appendChild(bodyP);

    if (msg.attachments.length > 0) {
      li.appendChild(renderAttachmentList(msg.attachments));
    }

    if (msg.forwards.length > 0) {
      for (const fwd of msg.forwards) {
        const fwdBox = document.createElement('div');
        fwdBox.className = 'forward-box';

        const fwdLabel = document.createElement('div');
        fwdLabel.className = 'forward-label';
        fwdLabel.textContent = fwd.timestamp ? `↪ 転送メッセージ (${formatTime(fwd.timestamp)})` : '↪ 転送メッセージ';
        fwdBox.appendChild(fwdLabel);

        if (fwd.content) {
          const fwdText = document.createElement('p');
          fwdText.className = 'message-content';
          fwdText.textContent = fwd.content;
          fwdBox.appendChild(fwdText);
        }

        if (fwd.attachments.length > 0) {
          fwdBox.appendChild(renderAttachmentList(fwd.attachments));
        }

        for (const emb of fwd.embeds) {
          const embDiv = document.createElement('div');
          embDiv.className = 'attachment-item';
          const parts = [emb.title, emb.description, emb.url].filter(Boolean);
          embDiv.textContent = `🔗 Embed: ${parts.join(' — ')}`;
          fwdBox.appendChild(embDiv);
        }

        li.appendChild(fwdBox);
      }
    }

    messagesListEl.appendChild(li);
  }
}

function renderDiagnostics(diagnostics: PassiveCdpSnapshot['diagnostics']): void {
  diagnosticsListEl.replaceChildren();
  if (diagnostics.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty-text';
    li.textContent = '診断ログはありません。';
    diagnosticsListEl.appendChild(li);
    return;
  }

  for (const d of diagnostics) {
    const li = document.createElement('li');
    li.className = 'diag-item';
    if (d.level === 'warn') li.classList.add('diag-warn');
    if (d.level === 'error') li.classList.add('diag-error');
    li.textContent = `[${formatTime(d.at)}] ${d.message}`;
    diagnosticsListEl.appendChild(li);
  }
}

function connectLivePort(): void {
  const port = chrome.runtime.connect({ name: 'sidepanel-live' });
  port.onMessage.addListener((rawMsg) => {
    const msg = rawMsg as RuntimeEnvelopeResponse & { type?: string };
    if (msg?.type === 'STATE_UPDATED') {
      if (msg.capabilities) renderCapabilities(msg.capabilities);
      renderState(msg.state);
      renderBridgePanel(msg.bridgeSettings, msg.bridgeStats);
    }
  });
  port.onDisconnect.addListener(() => {
    setTimeout(() => {
      try {
        connectLivePort();
      } catch {
        // パネル終了時は無視
      }
    }, 1000);
  });
}

// --- イベントハンドラ ---

refreshTabsBtn.addEventListener('click', () => {
  void refreshTabList();
});

attachBtn.addEventListener('click', () => {
  void (async () => {
    const selectedId = Number(tabSelectEl.value);
    const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({
      type: 'ATTACH_TAB',
      tabId: Number.isFinite(selectedId) && selectedId > 0 ? selectedId : undefined,
    });
    if (res?.state) renderState(res.state);
    else if (res?.error) {
      errorBoxEl.hidden = false;
      errorBoxEl.textContent = res.error;
    }
  })();
});

detachBtn.addEventListener('click', () => {
  void (async () => {
    const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({ type: 'DETACH_TAB' });
    if (res?.state) renderState(res.state);
  })();
});

clearBtn.addEventListener('click', () => {
  void (async () => {
    const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({ type: 'CLEAR_DATA' });
    if (res?.state) renderState(res.state);
    renderBridgePanel(res?.bridgeSettings, res?.bridgeStats);
  })();
});

bridgeSaveBtn.addEventListener('click', () => {
  void (async () => {
    const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({
      type: 'SAVE_BRIDGE_SETTINGS',
      enabled: bridgeEnabledEl.checked,
      bridgeUrl: bridgeUrlEl.value,
      token: bridgeTokenEl.value,
    });
    if (res?.ok) {
      bridgeTokenEl.value = '';
      renderBridgePanel(res.bridgeSettings, res.bridgeStats, true);
      showBridgeFeedback('ローカルブリッジ設定を保存しました。', 'ok');
    } else {
      showBridgeFeedback(res?.error ?? '設定の保存に失敗しました。', 'error');
    }
  })();
});

bridgeTestBtn.addEventListener('click', () => {
  void (async () => {
    showBridgeFeedback('接続テスト中...', 'muted');
    const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({
      type: 'TEST_BRIDGE_CONNECTION',
      bridgeUrl: bridgeUrlEl.value,
      token: bridgeTokenEl.value,
    });
    renderBridgePanel(res?.bridgeSettings, res?.bridgeStats);
    if (res?.health?.ok) {
      showBridgeFeedback(res.health.detail, 'ok');
    } else {
      showBridgeFeedback(res?.health?.detail ?? res?.error ?? '接続テストに失敗しました。', 'error');
    }
  })();
});

sourceFilterEl.addEventListener('change', () => {
  if (currentState) renderMessages(currentState.messages);
});

textFilterEl.addEventListener('input', () => {
  if (currentState) renderMessages(currentState.messages);
});

// 初期化
void (async () => {
  connectLivePort();
  const res = await chrome.runtime.sendMessage<RuntimeEnvelopeResponse>({ type: 'GET_STATE' });
  if (res?.ok) {
    renderCapabilities(res.capabilities);
    renderState(res.state);
    renderBridgePanel(res.bridgeSettings, res.bridgeStats, true);
  }
  await refreshTabList();
})();
