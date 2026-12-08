#!/usr/bin/env node
// 大阪大学 CLE 有頭再認証 CLI (`pnpm cle:auth`)
// - 30日に1回（または初回）にオーナーが実行し、有頭 Chrome で永続プロファイルを開いて SSO + 30日MFA免除 + TOTP を通過する。
// - /learn/api/v1/users/me の 200 OK を確認後、data/cle-poller-state.json の authState を "ok" にリセットして終了する。

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type BrowserContext } from 'playwright-core';
import {
  acquireCleProfileLock,
  DEFAULT_CLE_BASE_URL,
  ensurePrivateProfileDir,
  findCleBrowserExecutable,
  loadClePollerState,
  saveClePollerStateAtomic,
} from './cle-state.js';
import { loadBridgeConfig } from './config.js';

interface CleAuthCliOptions {
  url: string;
  profileDir: string;
  stateFile: string;
  browserPath?: string;
  checkEnv: boolean;
  help: boolean;
}

function readFlagValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

export function parseCleAuthCliArgs(
  argv: readonly string[],
  cwd: string = process.cwd(),
): CleAuthCliOptions {
  const config = loadBridgeConfig(process.env, { cwd });
  const defaultProfileDir = config.cle?.profileDir ?? resolve(cwd, './data/cle-browser-profile');
  const defaultStateFile = config.cle?.pollerStateFile ?? resolve(cwd, './data/cle-poller-state.json');

  const rawProfile = readFlagValue(argv, '--profile-dir');
  const rawState = readFlagValue(argv, '--state-file');

  return {
    url: readFlagValue(argv, '--url') ?? `${DEFAULT_CLE_BASE_URL}/ultra`,
    profileDir: rawProfile ? resolve(cwd, rawProfile) : defaultProfileDir,
    stateFile: rawState ? resolve(cwd, rawState) : defaultStateFile,
    browserPath: readFlagValue(argv, '--browser-path') ?? config.cle?.browserPath,
    checkEnv: argv.includes('--check-env'),
    help: argv.includes('--help') || argv.includes('-h'),
  };
}

function printHelp(): void {
  console.log(`大阪大学 CLE 有頭再認証コマンド (pnpm cle:auth)

使い方:
  pnpm cle:auth [-- [オプション]]

オプション:
  --url <url>            初期表示 URL（既定: ${DEFAULT_CLE_BASE_URL}/ultra）
  --profile-dir <path>   永続ブラウザプロファイル（既定: CLE_PROFILE_DIR または ./data/cle-browser-profile）
  --state-file <path>    CLE 状態 JSON パス（既定: CLE_POLLER_STATE_FILE または ./data/cle-poller-state.json）
  --browser-path <path>  Chrome / Chromium バイナリパスを明示指定
  --check-env            ブラウザを起動せず環境（DISPLAY / バイナリパス等）のみ確認
  --help, -h             このヘルプを表示`);
}

export async function runCleAuthCli(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const options = parseCleAuthCliArgs(argv, process.cwd());
  if (options.help) {
    printHelp();
    return;
  }

  const browserExecutable = findCleBrowserExecutable(options.browserPath);
  const displayEnv = process.env.DISPLAY ?? '';
  const waylandEnv = process.env.WAYLAND_DISPLAY ?? '';

  if (options.checkEnv) {
    console.log('=== CLE 再認証 CLI 環境確認 ===');
    console.log(`対象 URL             : ${options.url}`);
    console.log(`永続プロファイル     : ${options.profileDir}`);
    console.log(`状態ファイル         : ${options.stateFile}`);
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
      '有頭ブラウザ起動に必要な DISPLAY または WAYLAND_DISPLAY 環境変数が設定されていません。デスクトップ環境上で実行してください。',
    );
  }
  if (!browserExecutable) {
    throw new Error(
      '利用可能な Chrome / Chromium バイナリが見つかりません。--browser-path で指定してください。',
    );
  }

  const safeProfileDir = ensurePrivateProfileDir(options.profileDir);
  const releaseLock = acquireCleProfileLock(safeProfileDir);

  let context: BrowserContext | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let finished = false;
  let authenticatedSuccess = false;

  console.log('=== 大阪大学 CLE 有頭再認証を開始します ===');
  console.log(`プロファイル: ${safeProfileDir} (0700)`);
  console.log(`状態ファイル: ${options.stateFile}`);
  console.log('');
  console.log('開いたブラウザウィンドウで以下を完了してください:');
  console.log('  1. 大阪大学個人 ID / パスワードでログイン');
  console.log('  2. 「今後30日間はこのメッセージを表示しない」にチェック');
  console.log('  3. TOTP 認証コードを入力して CLE Ultra 画面へ遷移');
  console.log('（認証完了を自動検知すると state を "ok" に戻して自動終了します）');
  console.log('');

  try {
    context = await chromium.launchPersistentContext(safeProfileDir, {
      executablePath: browserExecutable,
      headless: false,
      viewport: null,
      acceptDownloads: true,
    });

    const page = context.pages()[0] ?? (await context.newPage());

    await new Promise<void>((resolveWait) => {
      let checking = false;

      const finish = (success: boolean, reason: string) => {
        if (finished) return;
        finished = true;
        authenticatedSuccess = success;
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
        console.log(reason);
        resolveWait();
      };

      const onSigInt = () => finish(false, '\nSIGINT を受信したため中断しました。');
      const onSigTerm = () => finish(false, '\nSIGTERM を受信したため中断しました。');
      process.once('SIGINT', onSigInt);
      process.once('SIGTERM', onSigTerm);

      context!.once('close', () => {
        finish(false, 'ブラウザウィンドウが閉じられました（認証未確認のため authState は変更しません）。');
      });

      const checkAuth = async () => {
        if (finished || checking || !context) return;
        checking = true;
        try {
          for (const p of context.pages()) {
            if (p.isClosed()) continue;
            const currentUrl = p.url();
            if (!currentUrl.startsWith(`${DEFAULT_CLE_BASE_URL}/ultra`)) continue;

            const ok = await p
              .evaluate(async (base) => {
                try {
                  const res = await fetch(`${base}/learn/api/v1/users/me`, {
                    method: 'GET',
                    credentials: 'include',
                    headers: { accept: 'application/json' },
                  });
                  if (!res.ok) return false;
                  const data = (await res.json().catch(() => null)) as { id?: string } | null;
                  return Boolean(data?.id);
                } catch {
                  return false;
                }
              }, DEFAULT_CLE_BASE_URL)
              .catch(() => false);

            if (ok) {
              const nowIso = new Date().toISOString();
              const prevState = loadClePollerState(options.stateFile);
              saveClePollerStateAtomic(options.stateFile, {
                ...prevState,
                authState: 'ok',
                authStateUpdatedAt: nowIso,
                authStateReason: 'interactive_reauth_succeeded',
                notifiedAuthState: null,
                lastReauthAt: nowIso,
                lastError: null,
              });
              finish(true, `\nCLE ログイン確認完了！ ${options.stateFile} の authState を "ok" にリセットしました。`);
              return;
            }
          }
        } finally {
          checking = false;
        }
      };

      pollTimer = setInterval(() => {
        void checkAuth();
      }, 1500);

      void page.goto(options.url, { waitUntil: 'domcontentloaded' }).catch((err) => {
        console.warn(
          `初期遷移時の警告（手動操作は継続できます）: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    });

    if (!authenticatedSuccess) {
      process.exitCode = 1;
    }
  } finally {
    if (pollTimer) {
      clearInterval(pollTimer);
    }
    if (context) {
      await context.close().catch(() => {});
    }
    releaseLock();
  }
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isDirectRun) {
  void runCleAuthCli().catch((err) => {
    process.stderr.write(`CLE 再認証エラー: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
