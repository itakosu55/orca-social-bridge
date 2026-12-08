import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const REDACTED = '<REDACTED>';
export const DEFAULT_CLE_URL = 'https://www.cle.osaka-u.ac.jp';

const SENSITIVE_HEADER_NAME_PATTERN =
  /cookie|set-cookie|authorization|auth|token|secret|xsrf|csrf|session|key|ticket|passwd|password|sig|signature/i;

const NOTABLE_AUTH_HEADER_NAMES = new Set([
  'x-blackboard-xsrf',
  'x-csrf-token',
  'x-xsrf-token',
  'x-requested-with',
  'authorization',
  'cookie',
]);

const SENSITIVE_JSON_KEY_PATTERN =
  /(cookie|set-cookie|authorization|auth|token|xsrf|csrf|secret|password|passwd|totp|otp|pin|session|sid|jsessionid|ticket|saml|signature|sig|credential|private_?key|api_?key|email|mail|phone|mobile|tel|address|birth|student_?id|user_?name|login|netid|ouid|family_?name|given_?name|ssn)/i;

const STATIC_RESOURCE_TYPES = new Set(['image', 'font', 'stylesheet', 'media']);
const STATIC_EXTENSION_PATTERN = /\.(css|js|mjs|map|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|eot)$/i;
const BINARY_CONTENT_TYPE_PATTERN =
  /(application\/pdf|application\/octet-stream|application\/zip|application\/x-zip|application\/vnd\.|application\/msword|application\/x-msdownload|text\/csv)/i;

export type CleRequestCategory =
  | 'bbcswebdav'
  | 'attachment_download'
  | 'calendar_ical'
  | 'learn_api'
  | 'session_keepalive'
  | 'webapps'
  | 'auth_idp'
  | 'api_other'
  | 'navigation'
  | 'static_ignored';

export interface SanitizedProbeUrl {
  rawValid: boolean;
  origin: string;
  host: string;
  path: string;
  queryKeys: string[];
  maskedUrl: string;
  isCleHost: boolean;
}

export interface FormControlMeta {
  tag: string;
  id: string | null;
  name: string | null;
  type: string | null;
  autocomplete: string | null;
  placeholder: string | null;
  role: string | null;
  ariaLabel: string | null;
  labelText: string | null;
  text: string | null;
  disabled: boolean;
  selectorHint: string;
}

export interface FormContainerMeta {
  id: string | null;
  name: string | null;
  method: string | null;
  actionMasked: string | null;
}

export interface PageTransitionSnapshot {
  index: number;
  capturedAt: string;
  url: SanitizedProbeUrl;
  frameUrl: SanitizedProbeUrl | null;
  pageTitle: string;
  headings: string[];
  forms: FormContainerMeta[];
  elements: FormControlMeta[];
}

export interface SanitizedResponseMeta {
  status: number;
  contentType: string | null;
  contentDisposition: string | null;
  contentLength: string | null;
  cacheControl: string | null;
  locationMasked: string | null;
  hasSetCookie: boolean;
  responseHeaderNames: string[];
  sensitiveHeaders: Record<string, string>;
}

export interface CleNetworkEvent {
  index: number;
  timestamp: string;
  category: CleRequestCategory;
  resourceType: string;
  method: string;
  url: SanitizedProbeUrl;
  pathPattern: string;
  requestHeaderNames: string[];
  notableAuthHeaders: string[];
  sensitiveRequestHeaders: Record<string, string>;
  response: SanitizedResponseMeta;
  jsonSchema?: unknown;
  jsonSample?: unknown;
}

export interface CleEndpointSummary {
  key: string;
  category: CleRequestCategory;
  method: string;
  pathPattern: string;
  hosts: string[];
  samplePaths: string[];
  queryKeys: string[];
  statuses: number[];
  requestHeaderNames: string[];
  notableAuthHeaders: string[];
  responseContentTypes: string[];
  hitCount: number;
  jsonSchema: unknown | null;
  jsonSamples: unknown[];
}

export interface CleAttachmentObservation {
  timestamp: string;
  category: CleRequestCategory;
  method: string;
  url: SanitizedProbeUrl;
  pathPattern: string;
  status: number;
  contentDisposition: string | null;
  contentType: string | null;
  contentLength: string | null;
  refererPath: string | null;
  notableAuthHeaders: string[];
}

export interface CleProbeStats {
  totalResponsesSeen: number;
  recordedNetworkEvents: number;
  ignoredStaticCount: number;
  transitionSnapshots: number;
  uniqueEndpoints: number;
  learnApiCount: number;
  webappsCount: number;
  bbcswebdavCount: number;
  calendarCount: number;
  sessionKeepaliveCount: number;
  authIdpCount: number;
  attachmentCount: number;
  jsonResponseCount: number;
}

export interface CleProbeReport {
  schemaVersion: number;
  generatedAt: string;
  startedAt: string;
  endedAt: string;
  targetUrl: string;
  profileDir: string;
  browserExecutable: string | null;
  privacyPolicy: {
    redactedPlaceholder: string;
    inputValuesCaptured: false;
    sensitiveHeadersRedacted: true;
    queryValuesMasked: true;
  };
  stats: CleProbeStats;
  transitions: PageTransitionSnapshot[];
  endpoints: CleEndpointSummary[];
  attachments: CleAttachmentObservation[];
  networkEvents: CleNetworkEvent[];
}

/**
 * URL のクエリ値・userinfo・フラグメントを `<REDACTED>` に置換し、パスとクエリキー名のみを安全に抽出する。
 */
export function sanitizeProbeUrl(rawUrl: string): SanitizedProbeUrl {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return {
      rawValid: false,
      origin: '',
      host: '',
      path: '',
      queryKeys: [],
      maskedUrl: '',
      isCleHost: false,
    };
  }

  try {
    const parsed = new URL(rawUrl);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol !== 'http:' && protocol !== 'https:') {
      return {
        rawValid: false,
        origin: `${protocol}//`,
        host: parsed.host,
        path: parsed.pathname,
        queryKeys: [],
        maskedUrl: `${protocol}${REDACTED}`,
        isCleHost: false,
      };
    }

    const queryKeys: string[] = [];
    const seenKeys = new Set<string>();
    for (const key of parsed.searchParams.keys()) {
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        queryKeys.push(key);
      }
    }

    const authPrefix = parsed.username || parsed.password ? `${REDACTED}@` : '';
    const querySuffix = queryKeys.length > 0 ? `?${queryKeys.map((k) => `${k}=${REDACTED}`).join('&')}` : '';
    const hashSuffix = parsed.hash && parsed.hash !== '#' ? `#${REDACTED}` : '';
    const hostLower = parsed.hostname.toLowerCase();
    const isCleHost = hostLower === 'cle.osaka-u.ac.jp' || hostLower.endsWith('.cle.osaka-u.ac.jp');

    return {
      rawValid: true,
      origin: parsed.origin,
      host: parsed.host,
      path: parsed.pathname || '/',
      queryKeys,
      maskedUrl: `${parsed.protocol}//${authPrefix}${parsed.host}${parsed.pathname || '/'}${querySuffix}${hashSuffix}`,
      isCleHost,
    };
  } catch {
    const qIdx = rawUrl.indexOf('?');
    const hIdx = rawUrl.indexOf('#');
    const cutIdx =
      qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx;
    const base = cutIdx >= 0 ? rawUrl.slice(0, cutIdx) : rawUrl;
    return {
      rawValid: false,
      origin: '',
      host: '',
      path: base,
      queryKeys: [],
      maskedUrl: cutIdx >= 0 ? `${base}?${REDACTED}` : base,
      isCleHost: false,
    };
  }
}

/**
 * Blackboard Learn の内部 ID（`_12345_1` / `pid-...-dt-content-rid-...` / `xid-...` / UUID / 数値セグメント）を
 * 正規化し、エンドポイント集計用の URL パターンを返す。
 */
export function normalizeClePathPattern(pathname: string): string {
  if (!pathname) return '/';
  return pathname
    .replace(/pid-\d+-dt-content-rid-\d+/gi, 'pid-<id>-dt-content-rid-<id>')
    .replace(/xid-\d+_\d+/gi, 'xid-<id>')
    .replace(/_\d+_\d+/g, '<bb_id>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/\/\d+(?=\/|$)/g, '/<num>');
}

/**
 * テキスト中の Bearer / JWT / Cookie / セッションパラメータ / メールアドレス / URL クエリ値を `<REDACTED>` にマスクする。
 */
export function redactSensitiveString(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text;

  // URL 単体の場合はクエリ値ごとマスクする
  if (/^https?:\/\/\S+$/i.test(out.trim())) {
    return sanitizeProbeUrl(out.trim()).maskedUrl;
  }

  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED}`);
  out = out.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g, REDACTED);
  out = out.replace(
    /\b(JSESSIONID|BbRouter|session_id|csrftoken|XSRF-TOKEN|X-Blackboard-XSRF|SAMLRequest|SAMLResponse|ticket|code|access_token|refresh_token)=([^;\s&"']+)/gi,
    `$1=${REDACTED}`,
  );
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, REDACTED);
  out = out.replace(/https?:\/\/[^\s"'<>]+/gi, (matched) => sanitizeProbeUrl(matched).maskedUrl);
  return out;
}

export function safeTruncateText(value: unknown, maxLength = 160): string {
  if (typeof value !== 'string') return '';
  const cleaned = redactSensitiveString(value.replace(/\s+/g, ' ').trim());
  const chars = Array.from(cleaned);
  if (chars.length <= maxLength) return cleaned;
  return `${chars.slice(0, maxLength).join('')}…`;
}

/**
 * リクエストおよびレスポンスメタ情報から CLE 調査向けのカテゴリを判定する。
 */
export function classifyCleRequest(
  urlInfo: SanitizedProbeUrl,
  resourceType: string,
  contentType: string | null,
  contentDisposition: string | null,
): CleRequestCategory {
  const pathLower = urlInfo.path.toLowerCase();
  const ctLower = (contentType ?? '').toLowerCase();
  const cdLower = (contentDisposition ?? '').toLowerCase();

  if (pathLower.startsWith('/bbcswebdav/')) {
    return 'bbcswebdav';
  }

  if (
    cdLower.includes('attachment') ||
    cdLower.includes('filename=') ||
    (pathLower.startsWith('/learn/api/') && pathLower.endsWith('/download')) ||
    BINARY_CONTENT_TYPE_PATTERN.test(ctLower)
  ) {
    return 'attachment_download';
  }

  if (
    pathLower.includes('ical') ||
    pathLower.includes('calendar') ||
    pathLower.endsWith('.ics') ||
    urlInfo.queryKeys.some((k) => /ical|calendar/i.test(k)) ||
    ctLower.includes('text/calendar')
  ) {
    return 'calendar_ical';
  }

  if (pathLower.startsWith('/learn/api/')) {
    if (/(keepalive|keep-alive|session|ping|refresh|xsrf|csrf)/i.test(pathLower)) {
      return 'session_keepalive';
    }
    return 'learn_api';
  }

  if (
    STATIC_RESOURCE_TYPES.has(resourceType) ||
    STATIC_EXTENSION_PATTERN.test(pathLower)
  ) {
    return 'static_ignored';
  }

  if (
    /(keepalive|keep-alive|session|ping|refresh|xsrf|csrf|auth|login|logout|sso|saml|oidc|oauth|mfa|totp|shibboleth|idp)/i.test(
      pathLower,
    )
  ) {
    return urlInfo.isCleHost ? 'session_keepalive' : 'auth_idp';
  }

  if (pathLower.startsWith('/webapps/')) {
    return 'webapps';
  }

  if (!urlInfo.isCleHost && (resourceType === 'document' || resourceType === 'xhr' || resourceType === 'fetch')) {
    return 'auth_idp';
  }

  if (urlInfo.isCleHost && (ctLower.includes('json') || ctLower.includes('xml'))) {
    return 'api_other';
  }

  if (resourceType === 'document') {
    return 'navigation';
  }

  return 'static_ignored';
}

/**
 * リクエスト／レスポンスヘッダーを機微情報非保存でサニタイズする。
 * リクエスト側はヘッダー名一覧のみ保持し、値は一切保持しない。
 */
export function sanitizeHeaderMetadata(
  reqHeaderNames: readonly string[],
  resHeaders: Readonly<Record<string, string>>,
  status: number,
): {
  requestHeaderNames: string[];
  notableAuthHeaders: string[];
  sensitiveRequestHeaders: Record<string, string>;
  response: SanitizedResponseMeta;
} {
  const reqNames = [...new Set(reqHeaderNames.map((n) => n.toLowerCase()))].sort();
  const notableAuthHeaders = reqNames.filter((n) => NOTABLE_AUTH_HEADER_NAMES.has(n));
  const sensitiveRequestHeaders: Record<string, string> = {};
  for (const name of reqNames) {
    if (SENSITIVE_HEADER_NAME_PATTERN.test(name)) {
      sensitiveRequestHeaders[name] = REDACTED;
    }
  }

  const normalizedRes: Record<string, string> = {};
  for (const [k, v] of Object.entries(resHeaders)) {
    normalizedRes[k.toLowerCase()] = v;
  }

  const responseHeaderNames = Object.keys(normalizedRes).sort();
  const sensitiveHeaders: Record<string, string> = {};
  for (const name of responseHeaderNames) {
    if (SENSITIVE_HEADER_NAME_PATTERN.test(name)) {
      sensitiveHeaders[name] = REDACTED;
    }
  }

  const rawLocation = normalizedRes['location'];
  const rawDisposition = normalizedRes['content-disposition'];

  return {
    requestHeaderNames: reqNames,
    notableAuthHeaders,
    sensitiveRequestHeaders,
    response: {
      status,
      contentType: normalizedRes['content-type'] ?? null,
      contentDisposition: rawDisposition ? redactSensitiveString(rawDisposition) : null,
      contentLength: normalizedRes['content-length'] ?? null,
      cacheControl: normalizedRes['cache-control'] ?? null,
      locationMasked: rawLocation ? sanitizeProbeUrl(rawLocation).maskedUrl : null,
      hasSetCookie: 'set-cookie' in normalizedRes,
      responseHeaderNames,
      sensitiveHeaders,
    },
  };
}

/**
 * JSON レスポンスのキー構造（スキーマ要約）を抽出する。値は記録しない。
 */
export function summarizeJsonSchema(value: unknown, depth = 0, maxDepth = 5): unknown {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (depth >= maxDepth) {
      return { _type: 'array', length: value.length, itemSchema: '<max_depth>' };
    }
    if (value.length === 0) {
      return { _type: 'array', length: 0, itemSchema: 'empty' };
    }
    const sampleItems = value.slice(0, 5);
    const merged = mergeSchemas(sampleItems.map((item) => summarizeJsonSchema(item, depth + 1, maxDepth)));
    return {
      _type: 'array',
      length: value.length,
      itemSchema: merged,
    };
  }
  if (typeof value === 'object') {
    if (depth >= maxDepth) return '<object:max_depth>';
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 50);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      out[k] = summarizeJsonSchema(v, depth + 1, maxDepth);
    }
    if (Object.keys(value as Record<string, unknown>).length > 50) {
      out._truncatedKeys = true;
    }
    return out;
  }
  if (typeof value === 'string') {
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return 'string(iso-date)';
    if (/^https?:\/\//i.test(value)) return 'string(url)';
    return 'string';
  }
  return typeof value;
}

function mergeSchemas(schemas: unknown[]): unknown {
  const nonNull = schemas.filter((s) => s !== 'null');
  if (nonNull.length === 0) return schemas[0] ?? 'unknown';
  const first = nonNull[0];
  if (
    nonNull.every(
      (s) => s !== null && typeof s === 'object' && !Array.isArray(s) && !('_type' in (s as Record<string, unknown>)),
    )
  ) {
    const merged: Record<string, unknown> = {};
    for (const s of nonNull) {
      for (const [k, v] of Object.entries(s as Record<string, unknown>)) {
        if (!(k in merged) || merged[k] === 'null') {
          merged[k] = v;
        }
      }
    }
    return merged;
  }
  return first;
}

/**
 * JSON レスポンスをキーマスク・配列件数制限・文字列長制限の上で短いサンプルへサニタイズする。
 */
export function sanitizeJsonSample(value: unknown, depth = 0, maxDepth = 5): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    return safeTruncateText(value, 160);
  }
  if (Array.isArray(value)) {
    if (depth >= maxDepth) return ['<max_depth>'];
    const sliced = value.slice(0, 2).map((item) => sanitizeJsonSample(item, depth + 1, maxDepth));
    if (value.length > 2) {
      sliced.push(`<+${value.length - 2} more items>`);
    }
    return sliced;
  }
  if (typeof value === 'object') {
    if (depth >= maxDepth) return '<object:max_depth>';
    const entries = Object.entries(value as Record<string, unknown>).slice(0, 40);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      if (SENSITIVE_JSON_KEY_PATTERN.test(k)) {
        out[k] = REDACTED;
      } else {
        out[k] = sanitizeJsonSample(v, depth + 1, maxDepth);
      }
    }
    const totalKeys = Object.keys(value as Record<string, unknown>).length;
    if (totalKeys > 40) {
      out._truncatedKeys = totalKeys - 40;
    }
    return out;
  }
  return String(value);
}

/**
 * 利用可能な Chromium / Google Chrome 実行ファイルパスを探索する。
 */
export function findBrowserExecutable(
  env: NodeJS.ProcessEnv = process.env,
  homeDirPath: string = homedir(),
): string | null {
  const override = env.CLE_PROBE_BROWSER_PATH ?? env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (override && existsSync(override)) {
    return override;
  }

  const linuxPwRoot = join(homeDirPath, '.cache', 'ms-playwright');
  if (existsSync(linuxPwRoot)) {
    const dirs = readdirSync(linuxPwRoot)
      .filter((d) => /^chromium-\d+$/.test(d))
      .sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]));
    for (const dir of dirs) {
      for (const rel of ['chrome-linux/chrome', 'chrome-linux64/chrome']) {
        const candidate = join(linuxPwRoot, dir, rel);
        if (existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }

  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export interface TransitionCaptureInput {
  capturedAt?: string;
  url: string;
  frameUrl?: string | null;
  pageTitle: string;
  headings: string[];
  forms: Array<{ id: string | null; name: string | null; method: string | null; action: string | null }>;
  elements: FormControlMeta[];
}

export interface NetworkCaptureInput {
  timestamp?: string;
  url: string;
  resourceType: string;
  method: string;
  requestHeaderNames: string[];
  responseHeaders: Record<string, string>;
  status: number;
  referer?: string | null;
  jsonBody?: unknown;
  hasJsonBody?: boolean;
}

const MAX_NETWORK_EVENTS = 1000;
const MAX_ENDPOINTS = 300;
const MAX_TRANSITIONS = 120;

export class CleProbeRecorder {
  private readonly startedAt: string;
  private readonly targetUrl: string;
  private readonly profileDir: string;
  private readonly browserExecutable: string | null;

  private readonly transitions: PageTransitionSnapshot[] = [];
  private readonly transitionSignatures = new Set<string>();
  private readonly endpointMap = new Map<string, CleEndpointSummary>();
  private readonly networkEvents: CleNetworkEvent[] = [];
  private readonly attachments: CleAttachmentObservation[] = [];

  private totalResponsesSeen = 0;
  private ignoredStaticCount = 0;
  private learnApiCount = 0;
  private webappsCount = 0;
  private bbcswebdavCount = 0;
  private calendarCount = 0;
  private sessionKeepaliveCount = 0;
  private authIdpCount = 0;
  private attachmentCount = 0;
  private jsonResponseCount = 0;

  constructor(options: {
    targetUrl: string;
    profileDir: string;
    browserExecutable: string | null;
    startedAt?: string;
  }) {
    this.startedAt = options.startedAt ?? new Date().toISOString();
    this.targetUrl = options.targetUrl;
    this.profileDir = options.profileDir;
    this.browserExecutable = options.browserExecutable;
  }

  recordTransition(input: TransitionCaptureInput): boolean {
    if (this.transitions.length >= MAX_TRANSITIONS) return false;

    const urlInfo = sanitizeProbeUrl(input.url);
    if (!urlInfo.rawValid) return false;

    const frameUrlInfo =
      input.frameUrl && input.frameUrl !== input.url ? sanitizeProbeUrl(input.frameUrl) : null;

    const sanitizedForms: FormContainerMeta[] = input.forms.slice(0, 20).map((f) => ({
      id: f.id ? safeTruncateText(f.id, 80) : null,
      name: f.name ? safeTruncateText(f.name, 80) : null,
      method: f.method ? f.method.toUpperCase() : null,
      actionMasked: f.action ? sanitizeProbeUrl(f.action).maskedUrl : null,
    }));

    const sanitizedElements: FormControlMeta[] = input.elements.slice(0, 120).map((el) => ({
      tag: el.tag.toLowerCase(),
      id: el.id ? safeTruncateText(el.id, 80) : null,
      name: el.name ? safeTruncateText(el.name, 80) : null,
      type: el.type ? safeTruncateText(el.type, 40) : null,
      autocomplete: el.autocomplete ? safeTruncateText(el.autocomplete, 60) : null,
      placeholder: el.placeholder ? safeTruncateText(el.placeholder, 100) : null,
      role: el.role ? safeTruncateText(el.role, 40) : null,
      ariaLabel: el.ariaLabel ? safeTruncateText(el.ariaLabel, 100) : null,
      labelText: el.labelText ? safeTruncateText(el.labelText, 120) : null,
      text: el.text ? safeTruncateText(el.text, 120) : null,
      disabled: Boolean(el.disabled),
      selectorHint: safeTruncateText(el.selectorHint, 120),
    }));

    const pageTitle = safeTruncateText(input.pageTitle, 140);
    const headings = input.headings
      .map((h) => safeTruncateText(h, 120))
      .filter((h) => h.length > 0)
      .slice(0, 6);

    const signature = JSON.stringify({
      host: urlInfo.host,
      path: urlInfo.path,
      framePath: frameUrlInfo?.path ?? null,
      title: pageTitle,
      elements: sanitizedElements.map((e) => [e.tag, e.id, e.name, e.type, e.text, e.labelText]),
    });

    if (this.transitionSignatures.has(signature)) {
      return false;
    }
    this.transitionSignatures.add(signature);

    this.transitions.push({
      index: this.transitions.length + 1,
      capturedAt: input.capturedAt ?? new Date().toISOString(),
      url: urlInfo,
      frameUrl: frameUrlInfo,
      pageTitle,
      headings,
      forms: sanitizedForms,
      elements: sanitizedElements,
    });
    return true;
  }

  recordNetworkEvent(input: NetworkCaptureInput): CleNetworkEvent | null {
    const urlInfo = sanitizeProbeUrl(input.url);
    if (!urlInfo.rawValid) return null;

    this.totalResponsesSeen += 1;

    const headerMeta = sanitizeHeaderMetadata(
      input.requestHeaderNames,
      input.responseHeaders,
      input.status,
    );

    const category = classifyCleRequest(
      urlInfo,
      input.resourceType,
      headerMeta.response.contentType,
      headerMeta.response.contentDisposition,
    );

    if (category === 'static_ignored') {
      this.ignoredStaticCount += 1;
      return null;
    }

    switch (category) {
      case 'learn_api':
        this.learnApiCount += 1;
        break;
      case 'webapps':
        this.webappsCount += 1;
        break;
      case 'bbcswebdav':
        this.bbcswebdavCount += 1;
        break;
      case 'calendar_ical':
        this.calendarCount += 1;
        break;
      case 'session_keepalive':
        this.sessionKeepaliveCount += 1;
        break;
      case 'auth_idp':
        this.authIdpCount += 1;
        break;
      case 'attachment_download':
        this.attachmentCount += 1;
        break;
      default:
        break;
    }

    const method = input.method.toUpperCase();
    const pathPattern = normalizeClePathPattern(urlInfo.path);
    const timestamp = input.timestamp ?? new Date().toISOString();

    let jsonSchema: unknown | undefined;
    let jsonSample: unknown | undefined;
    if (input.hasJsonBody) {
      this.jsonResponseCount += 1;
      jsonSchema = summarizeJsonSchema(input.jsonBody);
      jsonSample = sanitizeJsonSample(input.jsonBody);
    }

    const event: CleNetworkEvent = {
      index: this.networkEvents.length + 1,
      timestamp,
      category,
      resourceType: input.resourceType,
      method,
      url: urlInfo,
      pathPattern,
      requestHeaderNames: headerMeta.requestHeaderNames,
      notableAuthHeaders: headerMeta.notableAuthHeaders,
      sensitiveRequestHeaders: headerMeta.sensitiveRequestHeaders,
      response: headerMeta.response,
      ...(jsonSchema !== undefined ? { jsonSchema } : {}),
      ...(jsonSample !== undefined ? { jsonSample } : {}),
    };

    if (this.networkEvents.length < MAX_NETWORK_EVENTS) {
      this.networkEvents.push(event);
    }

    if (
      category === 'bbcswebdav' ||
      category === 'attachment_download' ||
      Boolean(headerMeta.response.contentDisposition)
    ) {
      const refererInfo = input.referer ? sanitizeProbeUrl(input.referer) : null;
      this.attachments.push({
        timestamp,
        category,
        method,
        url: urlInfo,
        pathPattern,
        status: input.status,
        contentDisposition: headerMeta.response.contentDisposition,
        contentType: headerMeta.response.contentType,
        contentLength: headerMeta.response.contentLength,
        refererPath: refererInfo?.rawValid ? refererInfo.path : null,
        notableAuthHeaders: headerMeta.notableAuthHeaders,
      });
    }

    const endpointKey = `${method} ${pathPattern}`;
    const existing = this.endpointMap.get(endpointKey);
    if (existing) {
      existing.hitCount += 1;
      if (!existing.hosts.includes(urlInfo.host)) existing.hosts.push(urlInfo.host);
      if (existing.samplePaths.length < 3 && !existing.samplePaths.includes(urlInfo.path)) {
        existing.samplePaths.push(urlInfo.path);
      }
      for (const k of urlInfo.queryKeys) {
        if (!existing.queryKeys.includes(k)) existing.queryKeys.push(k);
      }
      if (!existing.statuses.includes(input.status)) existing.statuses.push(input.status);
      for (const h of headerMeta.requestHeaderNames) {
        if (!existing.requestHeaderNames.includes(h)) existing.requestHeaderNames.push(h);
      }
      for (const h of headerMeta.notableAuthHeaders) {
        if (!existing.notableAuthHeaders.includes(h)) existing.notableAuthHeaders.push(h);
      }
      if (
        headerMeta.response.contentType &&
        !existing.responseContentTypes.includes(headerMeta.response.contentType)
      ) {
        existing.responseContentTypes.push(headerMeta.response.contentType);
      }
      if (jsonSchema !== undefined) {
        existing.jsonSchema = existing.jsonSchema
          ? mergeSchemas([existing.jsonSchema, jsonSchema])
          : jsonSchema;
      }
      if (jsonSample !== undefined && existing.jsonSamples.length < 2) {
        existing.jsonSamples.push(jsonSample);
      }
    } else if (this.endpointMap.size < MAX_ENDPOINTS) {
      this.endpointMap.set(endpointKey, {
        key: endpointKey,
        category,
        method,
        pathPattern,
        hosts: [urlInfo.host],
        samplePaths: [urlInfo.path],
        queryKeys: [...urlInfo.queryKeys],
        statuses: [input.status],
        requestHeaderNames: [...headerMeta.requestHeaderNames],
        notableAuthHeaders: [...headerMeta.notableAuthHeaders],
        responseContentTypes: headerMeta.response.contentType ? [headerMeta.response.contentType] : [],
        hitCount: 1,
        jsonSchema: jsonSchema ?? null,
        jsonSamples: jsonSample !== undefined ? [jsonSample] : [],
      });
    }

    return event;
  }

  buildReport(endedAt = new Date().toISOString()): CleProbeReport {
    const endpoints = [...this.endpointMap.values()].map((ep) => ({
      ...ep,
      requestHeaderNames: [...ep.requestHeaderNames].sort(),
      notableAuthHeaders: [...ep.notableAuthHeaders].sort(),
      statuses: [...ep.statuses].sort((a, b) => a - b),
    }));

    return {
      schemaVersion: 1,
      generatedAt: endedAt,
      startedAt: this.startedAt,
      endedAt,
      targetUrl: this.targetUrl,
      profileDir: this.profileDir,
      browserExecutable: this.browserExecutable,
      privacyPolicy: {
        redactedPlaceholder: REDACTED,
        inputValuesCaptured: false,
        sensitiveHeadersRedacted: true,
        queryValuesMasked: true,
      },
      stats: {
        totalResponsesSeen: this.totalResponsesSeen,
        recordedNetworkEvents: this.networkEvents.length,
        ignoredStaticCount: this.ignoredStaticCount,
        transitionSnapshots: this.transitions.length,
        uniqueEndpoints: endpoints.length,
        learnApiCount: this.learnApiCount,
        webappsCount: this.webappsCount,
        bbcswebdavCount: this.bbcswebdavCount,
        calendarCount: this.calendarCount,
        sessionKeepaliveCount: this.sessionKeepaliveCount,
        authIdpCount: this.authIdpCount,
        attachmentCount: this.attachmentCount,
        jsonResponseCount: this.jsonResponseCount,
      },
      transitions: this.transitions,
      endpoints,
      attachments: this.attachments,
      networkEvents: this.networkEvents,
    };
  }
}

/**
 * 調査レポートから人間が読みやすい Markdown サマリーを生成する。
 */
export function renderMarkdownReport(report: CleProbeReport): string {
  const lines: string[] = [];
  lines.push('# 大阪大学 CLE 初回調査レポート (cle-probe)');
  lines.push('');
  lines.push(`- 開始時刻: ${report.startedAt}`);
  lines.push(`- 終了時刻: ${report.endedAt}`);
  lines.push(`- 対象 URL: ${report.targetUrl}`);
  lines.push(`- ブラウザ実行ファイル: ${report.browserExecutable ?? '(不明)'}`);
  lines.push(`- 永続プロファイル: ${report.profileDir}`);
  lines.push(
    `- 機密保護: クエリ値マスク=${report.privacyPolicy.queryValuesMasked}, 入力値取得=${report.privacyPolicy.inputValuesCaptured}, マスク文字=\`${report.privacyPolicy.redactedPlaceholder}\``,
  );
  lines.push('');

  lines.push('## 1. 観測サマリー');
  lines.push('');
  lines.push('| 項目 | 件数 |');
  lines.push('| --- | ---: |');
  lines.push(`| 観測レスポンス総数 | ${report.stats.totalResponsesSeen} |`);
  lines.push(`| 記録ネットワークイベント | ${report.stats.recordedNetworkEvents} |`);
  lines.push(`| 除外した静的アセット | ${report.stats.ignoredStaticCount} |`);
  lines.push(`| 画面遷移・フォームスナップショット | ${report.stats.transitionSnapshots} |`);
  lines.push(`| ユニークエンドポイント数 | ${report.stats.uniqueEndpoints} |`);
  lines.push(`| \`/learn/api/...\` | ${report.stats.learnApiCount} |`);
  lines.push(`| \`/webapps/...\` | ${report.stats.webappsCount} |`);
  lines.push(`| \`/bbcswebdav/...\` | ${report.stats.bbcswebdavCount} |`);
  lines.push(`| iCal / カレンダー | ${report.stats.calendarCount} |`);
  lines.push(`| keep-alive / session | ${report.stats.sessionKeepaliveCount} |`);
  lines.push(`| SSO / IdP 認証 | ${report.stats.authIdpCount} |`);
  lines.push(`| 添付ファイル / ダウンロード | ${report.stats.attachmentCount} |`);
  lines.push(`| JSON レスポンス解析数 | ${report.stats.jsonResponseCount} |`);
  lines.push('');

  lines.push('## 2. SSO ログイン遷移・フォーム要素構造');
  lines.push('');
  if (report.transitions.length === 0) {
    lines.push('_画面遷移スナップショットは記録されませんでした。_');
    lines.push('');
  } else {
    for (const tr of report.transitions) {
      lines.push(`### 遷移 #${tr.index}: ${tr.pageTitle || '(無題)'}`);
      lines.push(`- URL: \`${tr.url.maskedUrl}\``);
      if (tr.frameUrl) {
        lines.push(`- Frame URL: \`${tr.frameUrl.maskedUrl}\``);
      }
      if (tr.headings.length > 0) {
        lines.push(`- 見出し: ${tr.headings.map((h) => `\`${h}\``).join(', ')}`);
      }
      if (tr.forms.length > 0) {
        lines.push(
          `- Form 要素: ${tr.forms
            .map((f) => `method=${f.method ?? '?'} action=${f.actionMasked ?? '?'} id=${f.id ?? '-'} name=${f.name ?? '-'}`)
            .join(' / ')}`,
        );
      }
      if (tr.elements.length > 0) {
        lines.push('');
        lines.push('| tag | id | name | type | autocomplete | placeholder | label/text | selectorHint |');
        lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
        for (const el of tr.elements.slice(0, 40)) {
          const labelOrText = el.labelText || el.text || el.ariaLabel || '-';
          lines.push(
            `| ${escapeMdCell(el.tag)} | ${escapeMdCell(el.id ?? '-')} | ${escapeMdCell(el.name ?? '-')} | ${escapeMdCell(el.type ?? '-')} | ${escapeMdCell(el.autocomplete ?? '-')} | ${escapeMdCell(el.placeholder ?? '-')} | ${escapeMdCell(labelOrText)} | \`${escapeMdCell(el.selectorHint)}\` |`,
          );
        }
      }
      lines.push('');
    }
  }

  lines.push('## 3. CLE 内部通信・API エンドポイント一覧');
  lines.push('');
  if (report.endpoints.length === 0) {
    lines.push('_対象となるエンドポイントは観測されませんでした。_');
    lines.push('');
  } else {
    lines.push('| カテゴリ | Method | パスパターン | クエリキー | Status | 認証/CSRFヘッダ | Content-Type | 回数 |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | ---: |');
    for (const ep of report.endpoints) {
      lines.push(
        `| ${ep.category} | ${ep.method} | \`${escapeMdCell(ep.pathPattern)}\` | ${escapeMdCell(ep.queryKeys.join(', ') || '-')} | ${ep.statuses.join(', ')} | ${escapeMdCell(ep.notableAuthHeaders.join(', ') || '-')} | ${escapeMdCell(ep.responseContentTypes.join(', ') || '-')} | ${ep.hitCount} |`,
      );
    }
    lines.push('');

    const jsonEndpoints = report.endpoints.filter((ep) => ep.jsonSchema !== null);
    if (jsonEndpoints.length > 0) {
      lines.push('### 3.1 JSON レスポンス スキーマ要約・サニタイズ済みサンプル');
      lines.push('');
      for (const ep of jsonEndpoints) {
        lines.push(`#### \`${ep.method} ${ep.pathPattern}\` (${ep.category})`);
        lines.push(`- 観測パス例: ${ep.samplePaths.map((p) => `\`${p}\``).join(', ')}`);
        lines.push(`- 送信ヘッダ名: ${ep.requestHeaderNames.map((h) => `\`${h}\``).join(', ')}`);
        lines.push('');
        lines.push('スキーマ要約:');
        lines.push('```json');
        lines.push(JSON.stringify(ep.jsonSchema, null, 2));
        lines.push('```');
        if (ep.jsonSamples.length > 0) {
          lines.push('サニタイズ済みサンプル:');
          lines.push('```json');
          lines.push(JSON.stringify(ep.jsonSamples[0], null, 2));
          lines.push('```');
        }
        lines.push('');
      }
    }
  }

  lines.push('## 4. 添付ファイル・ダウンロード観測');
  lines.push('');
  if (report.attachments.length === 0) {
    lines.push('_添付ファイルまたはダウンロードレスポンスは観測されませんでした。_');
  } else {
    lines.push('| Method | パスパターン | Status | Content-Disposition | Content-Type | Content-Length |');
    lines.push('| --- | --- | ---: | --- | --- | --- |');
    for (const att of report.attachments) {
      lines.push(
        `| ${att.method} | \`${escapeMdCell(att.pathPattern)}\` | ${att.status} | ${escapeMdCell(att.contentDisposition ?? '-')} | ${escapeMdCell(att.contentType ?? '-')} | ${escapeMdCell(att.contentLength ?? '-')} |`,
      );
    }
  }
  lines.push('');

  return `${lines.join('\n')}\n`;
}

function escapeMdCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/**
 * JSON・Markdown レポートをパーミッション 0o600 で書き出す。
 */
export function writeProbeReports(
  report: CleProbeReport,
  paths: { jsonPath: string; mdPath: string },
): { jsonPath: string; mdPath: string } {
  const jsonAbs = resolve(paths.jsonPath);
  const mdAbs = resolve(paths.mdPath);

  mkdirSync(dirname(jsonAbs), { recursive: true });
  mkdirSync(dirname(mdAbs), { recursive: true });

  const jsonContent = `${JSON.stringify(report, null, 2)}\n`;
  const mdContent = renderMarkdownReport(report);

  writeFileSync(jsonAbs, jsonContent, { encoding: 'utf8', mode: 0o600 });
  chmodSync(jsonAbs, 0o600);

  writeFileSync(mdAbs, mdContent, { encoding: 'utf8', mode: 0o600 });
  chmodSync(mdAbs, 0o600);

  return { jsonPath: jsonAbs, mdPath: mdAbs };
}
