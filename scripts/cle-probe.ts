#!/usr/bin/env node
// 大阪大学 CLE (Blackboard Learn) 初回調査用 有頭 Playwright スクリプト (`pnpm cle:probe`)
// - 永続プロファイル: ./data/cle-browser-profile/（既存 bridge-daemon や通常 Chrome プロファイルと完全分離）
// - セキュリティ: Cookie / Authorization / X-Blackboard-XSRF / クエリ値 / 入力値・パスワード・TOTP は一切保存せず <REDACTED> マスク
// - 終了方法: ブラウザウィンドウを閉じるか、ターミナルで Enter キーを押すとレポート (.json / .md) を保存して終了

import { chmodSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type BrowserContext, type Frame, type Page, type Response } from 'playwright-core';
import {
  CleProbeRecorder,
  DEFAULT_CLE_URL,
  findBrowserExecutable,
  writeProbeReports,
  type FormControlMeta,
  type TransitionCaptureInput,
} from './cle-probe-lib.js';

interface CliOptions {
  url: string;
  profileDir: string;
  reportJson: string;
  reportMd: string;
  browserPath?: string;
  checkEnv: boolean;
  help: boolean;
}

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

function readFlagValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

function parseCliOptions(argv: readonly string[], cwd: string): CliOptions {
  return {
    url: readFlagValue(argv, '--url') ?? DEFAULT_CLE_URL,
    profileDir: resolve(cwd, readFlagValue(argv, '--profile-dir') ?? './data/cle-browser-profile'),
    reportJson: resolve(cwd, readFlagValue(argv, '--report-json') ?? './data/cle-probe-report.json'),
    reportMd: resolve(cwd, readFlagValue(argv, '--report-md') ?? './data/cle-probe-report.md'),
    browserPath: readFlagValue(argv, '--browser-path'),
    checkEnv: argv.includes('--check-env'),
    help: argv.includes('--help') || argv.includes('-h'),
  };
}

function printHelp(): void {
  console.log(`大阪大学 CLE 初回調査ツール (有頭 Playwright)

使い方:
  pnpm cle:probe [-- [オプション]]

オプション:
  --url <url>            初期表示 URL（既定: ${DEFAULT_CLE_URL}）
  --profile-dir <path>   永続ブラウザプロファイル（既定: ./data/cle-browser-profile）
  --report-json <path>   JSON レポート出力先（既定: ./data/cle-probe-report.json）
  --report-md <path>     Markdown サマリー出力先（既定: ./data/cle-probe-report.md）
  --browser-path <path>  使用する Chrome/Chromium バイナリパスを明示指定
  --check-env            ブラウザを起動せず環境（DISPLAY / バイナリパス等）のみ確認
  --help, -h             このヘルプを表示`);
}

interface RawFrameDomSnapshot {
  pageTitle: string;
  headings: string[];
  forms: Array<{ id: string | null; name: string | null; method: string | null; action: string | null }>;
  elements: FormControlMeta[];
}

const FRAME_DOM_SNAPSHOT_SCRIPT = `(() => {
  const clean = (s, max = 120) => {
    if (!s) return null;
    const normalized = String(s).replace(/\\s+/g, ' ').trim();
    if (!normalized) return null;
    return normalized.length > max ? normalized.slice(0, max) + '…' : normalized;
  };

  const buildSelectorHint = (el) => {
    const tag = el.tagName.toLowerCase();
    const id = el.getAttribute('id');
    if (id) return '#' + id;
    const name = el.getAttribute('name');
    if (name) return tag + '[name="' + name + '"]';
    const type = el.getAttribute('type');
    const aria = el.getAttribute('aria-label');
    if (aria) return tag + '[aria-label="' + aria.slice(0, 40) + '"]';
    if (type) return tag + '[type="' + type + '"]';
    return tag;
  };

  const findLabelText = (el) => {
    if (el.labels && el.labels.length > 0) {
      const texts = Array.from(el.labels)
        .map((l) => clean(l.textContent, 100))
        .filter(Boolean);
      if (texts.length > 0) return texts.join(' / ');
    }
    const id = el.getAttribute('id');
    if (id) {
      const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/"/g, '\\\\"');
      const lbl = document.querySelector('label[for="' + escaped + '"]');
      if (lbl) return clean(lbl.textContent, 100);
    }
    const parentLabel = el.closest('label');
    if (parentLabel) {
      return clean(parentLabel.textContent, 100);
    }
    return null;
  };

  const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
    .map((h) => clean(h.textContent, 100))
    .filter(Boolean)
    .slice(0, 6);

  const forms = Array.from(document.querySelectorAll('form'))
    .slice(0, 20)
    .map((f) => ({
      id: clean(f.getAttribute('id'), 80),
      name: clean(f.getAttribute('name'), 80),
      method: clean(f.getAttribute('method'), 16),
      action: f.getAttribute('action') ? (f.action || f.getAttribute('action')) : null,
    }));

  const controls = Array.from(
    document.querySelectorAll('input, button, select, textarea, [role="button"], [role="checkbox"]'),
  ).slice(0, 120);

  const elements = controls.map((el) => {
    const tag = el.tagName.toLowerCase();
    const typeAttr = clean(el.getAttribute('type'), 40);
    const typeLower = (typeAttr || '').toLowerCase();

    // セキュリティ上、input の value はボタン表示用 (submit/button/reset) を除き絶対に読み取らない
    let text = null;
    if (tag === 'input') {
      if (typeLower === 'submit' || typeLower === 'button' || typeLower === 'reset') {
        text = clean(el.getAttribute('value'), 100);
      }
    } else {
      text = clean(el.textContent, 100);
    }

    return {
      tag,
      id: clean(el.getAttribute('id'), 80),
      name: clean(el.getAttribute('name'), 80),
      type: typeAttr,
      autocomplete: clean(el.getAttribute('autocomplete'), 60),
      placeholder: clean(el.getAttribute('placeholder'), 100),
      role: clean(el.getAttribute('role'), 40),
      ariaLabel: clean(el.getAttribute('aria-label'), 100),
      labelText: findLabelText(el),
      text,
      disabled: Boolean(el.disabled),
      selectorHint: buildSelectorHint(el),
    };
  });

  return {
    pageTitle: clean(document.title, 120) || '',
    headings,
    forms,
    elements,
  };
})()`;

/**
 * ページまたはフレーム内のフォーム要素メタデータのみを安全に抽出する。
 * 入力値 (el.value) は絶対に読み取らない。
 */
async function captureFrameSnapshot(frame: Frame, pageUrl: string, recorder: CleProbeRecorder): Promise<void> {
  const frameUrl = frame.url();
  if (!frameUrl.startsWith('http://') && !frameUrl.startsWith('https://')) {
    return;
  }

  let raw: RawFrameDomSnapshot | null = null;
  try {
    raw = (await frame.evaluate(FRAME_DOM_SNAPSHOT_SCRIPT)) as RawFrameDomSnapshot;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      !msg.includes('Execution context was destroyed') &&
      !msg.includes('Target page, context or browser has been closed') &&
      !msg.includes('Frame was detached') &&
      !msg.includes('frame was detached')
    ) {
      console.warn(`[DOM取得警告] ${msg}`);
    }
    return;
  }

  if (!raw) return;

  // 入力欄もボタンもフォームも無い空ページは遷移ログを汚さないためスキップ（ただしメインフレームにタイトル/見出しがあれば記録）
  if (raw.elements.length === 0 && raw.forms.length === 0 && frame !== frame.page().mainFrame()) {
    return;
  }

  const input: TransitionCaptureInput = {
    url: pageUrl,
    frameUrl,
    pageTitle: raw.pageTitle,
    headings: raw.headings,
    forms: raw.forms,
    elements: raw.elements,
  };
  const added = recorder.recordTransition(input);
  if (added) {
    const safeUrl = recorder.buildReport().transitions.at(-1)?.url.maskedUrl ?? pageUrl;
    console.log(`[遷移記録] ${raw.pageTitle || '(無題)'} | ${safeUrl} (要素=${raw.elements.length})`);
  }
}

async function capturePageSnapshot(page: Page, recorder: CleProbeRecorder): Promise<void> {
  if (page.isClosed()) return;
  const pageUrl = page.url();
  if (!pageUrl.startsWith('http://') && !pageUrl.startsWith('https://')) {
    return;
  }
  for (const frame of page.frames()) {
    await captureFrameSnapshot(frame, pageUrl, recorder);
  }
}

function attachPageListeners(page: Page, recorder: CleProbeRecorder): void {
  let delayedTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleCapture = (delayMs = 0) => {
    if (delayMs <= 0) {
      void capturePageSnapshot(page, recorder);
      return;
    }
    if (delayedTimer) clearTimeout(delayedTimer);
    delayedTimer = setTimeout(() => {
      delayedTimer = null;
      void capturePageSnapshot(page, recorder);
    }, delayMs);
  };

  page.on('domcontentloaded', () => scheduleCapture(0));
  page.on('load', () => {
    scheduleCapture(0);
    scheduleCapture(1200);
  });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) {
      scheduleCapture(800);
    }
  });
  page.once('close', () => {
    if (delayedTimer) {
      clearTimeout(delayedTimer);
      delayedTimer = null;
    }
  });
}

async function processResponse(response: Response, recorder: CleProbeRecorder): Promise<void> {
  const url = response.url();
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return;
  }

  const request = response.request();
  const status = response.status();
  const resourceType = request.resourceType();
  const method = request.method();

  const [reqHeadersObj, resHeadersObj] = await Promise.all([
    request.allHeaders().catch(() => request.headers()),
    response.allHeaders().catch(() => response.headers()),
  ]);

  const reqHeaderNames = Object.keys(reqHeadersObj);
  const referer = reqHeadersObj['referer'] ?? reqHeadersObj['Referer'] ?? null;

  const contentType = resHeadersObj['content-type'] ?? '';
  const shouldReadJson =
    contentType.toLowerCase().includes('json') &&
    status !== 204 &&
    status !== 304 &&
    (status < 300 || status >= 400);

  let hasJsonBody = false;
  let jsonBody: unknown = undefined;

  if (shouldReadJson) {
    try {
      const bodyText = await response.text();
      if (bodyText.length > 0 && Buffer.byteLength(bodyText, 'utf8') <= MAX_JSON_BODY_BYTES) {
        jsonBody = JSON.parse(bodyText) as unknown;
        hasJsonBody = true;
      }
    } catch {
      // リダイレクト・中断・非JSONボディは無視
    }
  }

  const recorded = recorder.recordNetworkEvent({
    url,
    resourceType,
    method,
    requestHeaderNames: reqHeaderNames,
    responseHeaders: resHeadersObj,
    status,
    referer,
    hasJsonBody,
    jsonBody,
  });

  if (recorded && recorded.category !== 'navigation') {
    const xsrfMark = recorded.notableAuthHeaders.includes('x-blackboard-xsrf') ? ' [XSRF]' : '';
    console.log(
      `[${recorded.category}] ${recorded.method} ${recorded.url.path} -> ${recorded.response.status}${xsrfMark}`,
    );
  }
}

export async function runCleProbe(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const options = parseCliOptions(argv, process.cwd());
  if (options.help) {
    printHelp();
    return;
  }

  const browserExecutable =
    options.browserPath ?? findBrowserExecutable(process.env);
  const displayEnv = process.env.DISPLAY ?? '';
  const waylandEnv = process.env.WAYLAND_DISPLAY ?? '';

  if (options.checkEnv) {
    console.log('=== CLE Probe 環境確認 ===');
    console.log(`作業ディレクトリ     : ${process.cwd()}`);
    console.log(`対象 URL             : ${options.url}`);
    console.log(`永続プロファイル     : ${options.profileDir}`);
    console.log(`JSON レポート出力先  : ${options.reportJson}`);
    console.log(`MD レポート出力先    : ${options.reportMd}`);
    console.log(`DISPLAY              : ${displayEnv || '(未設定)'}`);
    console.log(`WAYLAND_DISPLAY      : ${waylandEnv || '(未設定)'}`);
    console.log(`ブラウザ実行ファイル : ${browserExecutable ?? '(未検出)'}`);
    if (!browserExecutable) {
      process.exitCode = 1;
    }
    return;
  }

  if (!displayEnv && !waylandEnv) {
    throw new Error(
      '有頭ブラウザ起動に必要な DISPLAY または WAYLAND_DISPLAY 環境変数が設定されていません。X11/Wayland デスクトップセッション上で実行してください。',
    );
  }

  if (!browserExecutable) {
    throw new Error(
      '利用可能な Chrome / Chromium バイナリが見つかりません。--browser-path で指定するか Google Chrome / Playwright Chromium を導入してください。',
    );
  }

  mkdirSync(options.profileDir, { recursive: true, mode: 0o700 });
  chmodSync(options.profileDir, 0o700);

  const recorder = new CleProbeRecorder({
    targetUrl: options.url,
    profileDir: options.profileDir,
    browserExecutable,
  });

  console.log('=== 大阪大学 CLE 初回調査ツールを起動します ===');
  console.log(`対象 URL            : ${options.url}`);
  console.log(`ブラウザ            : ${browserExecutable}`);
  console.log(`永続プロファイル    : ${options.profileDir} (既存 Chrome / daemon とは完全分離)`);
  console.log(`出力予定レポート    : ${options.reportJson}`);
  console.log(`                      ${options.reportMd}`);
  console.log('');
  console.log('セキュリティ保護:');
  console.log('  - Cookie / Set-Cookie / Authorization / X-Blackboard-XSRF / クエリ値は <REDACTED> にマスクされます');
  console.log('  - パスワード・TOTP コード等の入力値は一切取得・保存しません');
  console.log('');
  console.log('ブラウザ上で以下の順を目安に操作してください:');
  console.log('  [ ] 1. SSO ログイン（60日 MFA 免除チェックボックス・TOTP 入力画面含む）');
  console.log('  [ ] 2. コース一覧');
  console.log('  [ ] 3. Ultra コース / Original コース（履修中コースを開く）');
  console.log('  [ ] 4. 課題・提出状況');
  console.log('  [ ] 5. 資料・添付ファイル（1件開く/ダウンロードするとヘッダーも記録されます）');
  console.log('  [ ] 6. アナウンス');
  console.log('  [ ] 7. アクティビティストリーム・カレンダー（iCal 取得リンク等）');
  console.log('');
  console.log('調査終了方法: ブラウザウィンドウを閉じるか、このターミナルで Enter キーを押してください。');
  console.log('');

  let context: BrowserContext | null = null;
  const inFlightResponses = new Set<Promise<void>>();
  let finalized = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;

  let resolveDone!: () => void;
  const donePromise = new Promise<void>((res) => {
    resolveDone = res;
  });

  const onStdinData = (chunk: Buffer | string) => {
    const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (str.includes('\n') || str.includes('\r')) {
      void finalize('ターミナルで Enter キーを受信');
    }
  };

  const onSigInt = () => void finalize('SIGINT を受信');
  const onSigTerm = () => void finalize('SIGTERM を受信');

  const finalize = async (reason: string): Promise<void> => {
    if (finalized) return;
    finalized = true;
    console.log(`\n調査を終了します (${reason})...`);

    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    process.stdin.off('data', onStdinData);
    try {
      process.stdin.pause();
      if (typeof process.stdin.unref === 'function') {
        process.stdin.unref();
      }
    } catch {
      // 無視
    }
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);

    if (context) {
      try {
        await Promise.allSettled(
          context.pages().map((p) => capturePageSnapshot(p, recorder)),
        );
      } catch {
        // 既に閉じている場合は無視
      }
    }

    if (inFlightResponses.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlightResponses]),
        new Promise<void>((r) => setTimeout(r, 1500)),
      ]);
    }

    if (context) {
      try {
        await context.close();
      } catch {
        // 既に閉じている場合は無視
      }
      context = null;
    }

    const report = recorder.buildReport();
    const written = writeProbeReports(report, {
      jsonPath: options.reportJson,
      mdPath: options.reportMd,
    });

    console.log('\n=== レポート出力完了 (0600) ===');
    console.log(`JSON     : ${written.jsonPath}`);
    console.log(`Markdown : ${written.mdPath}`);
    console.log(
      `集計     : 遷移=${report.stats.transitionSnapshots}, エンドポイント=${report.stats.uniqueEndpoints}, 記録通信=${report.stats.recordedNetworkEvents}, 添付/bbcswebdav=${report.attachments.length}`,
    );

    resolveDone();
  };

  try {
    context = await chromium.launchPersistentContext(options.profileDir, {
      executablePath: browserExecutable,
      headless: false,
      viewport: null,
      acceptDownloads: true,
    });

    context.on('response', (res) => {
      const p = processResponse(res, recorder).finally(() => {
        inFlightResponses.delete(p);
      });
      inFlightResponses.add(p);
    });

    for (const existingPage of context.pages()) {
      attachPageListeners(existingPage, recorder);
    }

    context.on('page', (newPage) => {
      attachPageListeners(newPage, recorder);
    });

    context.once('close', () => {
      void finalize('ブラウザウィンドウが閉じられました');
    });

    pollTimer = setInterval(() => {
      if (!context || finalized) return;
      for (const p of context.pages()) {
        void capturePageSnapshot(p, recorder);
      }
    }, 2000);

    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);

    if (process.stdin.readable) {
      process.stdin.resume();
      process.stdin.on('data', onStdinData);
    }

    const initialPage = context.pages()[0] ?? (await context.newPage());
    await initialPage.goto(options.url, { waitUntil: 'domcontentloaded' }).catch((err) => {
      console.warn(
        `初期ページ遷移中に警告が発生しました（ブラウザ上での手動操作は継続できます）: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
    await capturePageSnapshot(initialPage, recorder);

    await donePromise;
  } catch (err) {
    if (!finalized) {
      await finalize('エラー発生');
    }
    throw err;
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  void runCleProbe().catch((err) => {
    process.stderr.write(`CLE Probe エラー: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
