#!/usr/bin/env node
// Orca Bot（例: 連絡対応 Bot）へ orca-social-bridge のスキル・読み取り専用 MCP・Webhook Automation を
// 導入またはドライラン案内するスクリプト。
//
// 使い方:
//   node orca/scripts/install-to-bot.mjs --bot "連絡対応" --dry-run
//   node orca/scripts/install-to-bot.mjs --bot "連絡対応"

import { execFileSync as defaultExecFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');

export const DEFAULT_WEBHOOK_ON_RULE =
  'webhook.call where="body.platform = discord" subject-from=body.conversationKey pick=body.platform,body.scope,body.reason,body.guild.name,body.channel.name,body.messages,body.recentContext,body.timing';

function printUsage() {
  console.log(`使い方:
  node orca/scripts/install-to-bot.mjs --bot "<Bot名>" [オプション]

オプション:
  --bot <name>              導入先の Orca Bot 名（必須。例: "連絡対応"）
  --bot-dir <path>          Bot ホームディレクトリを明示指定（通常は ~/.orca/bots/*/bot.json から自動解決）
  --dry-run                 実際のファイルコピーや orca CLI 実行を行わず計画のみ表示
  --orca-home <dir>         Orca データディレクトリ（既定: ~/.orca）
  --db-file <path>          MCP が参照する Phase 2 SQLite DB パス（既定: <repo>/data/bridge.sqlite）
  --history-file <path>     レガシー互換: Phase 1 JSON 履歴ファイルパス（--db-file 未指定かつ明示時のみ使用）
  --automation-name <name>  作成する Automation 名（既定: "SNS新着 返信候補提示 (orca-social-bridge)"）
  --skip-mcp                MCP ツール登録をスキップ
  --skip-automation         Automation 作成をスキップ
  --json                    実行計画／結果を JSON 形式で出力
  --help                    このヘルプを表示`);
}

function readNextArg(argv, index, flagName) {
  const value = argv[index + 1];
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`オプション ${flagName} には値が必要です。`);
  }
  return value;
}

export function parseArgs(argv) {
  const opts = {
    bot: '',
    botDir: '',
    dryRun: false,
    orcaHome: join(homedir(), '.orca'),
    dbFile: resolve(repoRoot, 'data/bridge.sqlite'),
    dbFileExplicit: false,
    historyFile: resolve(repoRoot, 'data/history.json'),
    historyFileExplicit: false,
    automationName: 'SNS新着 返信候補提示 (orca-social-bridge)',
    skipMcp: false,
    skipAutomation: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--skip-mcp') {
      opts.skipMcp = true;
    } else if (arg === '--skip-automation') {
      opts.skipAutomation = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--bot') {
      opts.bot = readNextArg(argv, i, '--bot');
      i += 1;
    } else if (arg === '--bot-dir') {
      opts.botDir = resolve(readNextArg(argv, i, '--bot-dir'));
      i += 1;
    } else if (arg === '--orca-home') {
      opts.orcaHome = resolve(readNextArg(argv, i, '--orca-home'));
      i += 1;
    } else if (arg === '--db-file') {
      opts.dbFile = resolve(readNextArg(argv, i, '--db-file'));
      opts.dbFileExplicit = true;
      i += 1;
    } else if (arg === '--history-file') {
      opts.historyFile = resolve(readNextArg(argv, i, '--history-file'));
      opts.historyFileExplicit = true;
      i += 1;
    } else if (arg === '--automation-name') {
      opts.automationName = readNextArg(argv, i, '--automation-name');
      i += 1;
    } else {
      throw new Error(`不明な引数です: ${arg}`);
    }
  }
  return opts;
}

/**
 * Windows 環境で `orca.cmd`（cmd.exe 経由）による改行・引用符・日本語引数の破損を避けるため、
 * ネイティブ実行ファイル `orca.exe` を優先的に解決する。
 */
export function resolveOrcaExecutable({
  platform = process.platform,
  env = process.env,
  fileExists = existsSync,
} = {}) {
  if (platform !== 'win32') {
    return 'orca';
  }

  const pathEnv = env.PATH || env.Path || '';
  const pathDirs = pathEnv
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter((dir) => dir.length > 0);

  const candidates = [];
  for (const dir of pathDirs) {
    candidates.push(join(dir, 'orca.exe'));
  }
  if (env.LOCALAPPDATA) {
    candidates.push(join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'));
  }

  for (const candidate of candidates) {
    if (fileExists(candidate)) {
      return candidate;
    }
  }

  return 'orca';
}

/**
 * `<orcaHome>/bots/<dir>/bot.json` から Bot メタデータ（id / name のみ、秘密情報は読まない）を収集する。
 */
export function discoverBotHomes(orcaHome) {
  const botsRoot = join(orcaHome, 'bots');
  if (!existsSync(botsRoot)) {
    return [];
  }

  const entries = readdirSync(botsRoot, { withFileTypes: true });
  const bots = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(botsRoot, entry.name);
    const botJsonPath = join(dir, 'bot.json');
    if (!existsSync(botJsonPath)) continue;

    try {
      const raw = JSON.parse(readFileSync(botJsonPath, 'utf8'));
      const id = typeof raw?.id === 'string' && raw.id.trim().length > 0 ? raw.id.trim() : null;
      const name = typeof raw?.name === 'string' && raw.name.trim().length > 0 ? raw.name.trim() : null;
      if (!name && !id) continue;
      bots.push({
        folder: entry.name,
        dir,
        id,
        name,
      });
    } catch {
      // 壊れた JSON は無視して他の Bot 探索を継続する
    }
  }

  return bots;
}

/**
 * 指定された `--bot` 名と `--bot-dir` / `<orcaHome>/bots/<dir>/bot.json` から
 * 実際の Bot ホームディレクトリと CLI 用の Bot 名を解決する。
 */
export function resolveBotTarget(opts) {
  const requested = opts.bot.trim();

  if (opts.botDir && opts.botDir.trim().length > 0) {
    const explicitDir = resolve(opts.botDir.trim());
    let botId = null;
    let resolvedName = requested;
    const botJsonPath = join(explicitDir, 'bot.json');
    if (existsSync(botJsonPath)) {
      try {
        const raw = JSON.parse(readFileSync(botJsonPath, 'utf8'));
        if (typeof raw?.id === 'string' && raw.id.trim().length > 0) {
          botId = raw.id.trim();
        }
        if (typeof raw?.name === 'string' && raw.name.trim().length > 0) {
          resolvedName = raw.name.trim();
        }
      } catch {
        // 明示指定ディレクトリでは bot.json 破損時も続行可能とする
      }
    }
    return {
      botName: resolvedName,
      botId,
      botDir: explicitDir,
      resolvedBy: 'bot-dir',
    };
  }

  const discovered = discoverBotHomes(opts.orcaHome);

  if (discovered.length > 0) {
    const requestedLower = requested.toLowerCase();
    const matchers = [
      (b) => b.name === requested,
      (b) => b.name !== null && b.name.toLowerCase() === requestedLower,
      (b) => b.id === requested,
      (b) => b.folder === requested,
    ];

    for (const matcher of matchers) {
      const matches = discovered.filter(matcher);
      if (matches.length === 1) {
        const hit = matches[0];
        return {
          botName: hit.name ?? requested,
          botId: hit.id,
          botDir: hit.dir,
          resolvedBy: 'bot.json',
        };
      }
      if (matches.length > 1) {
        const dirs = matches.map((m) => m.dir).join(', ');
        throw new Error(
          `Bot "${requested}" に一致するホームディレクトリが複数見つかりました (${dirs})。--bot-dir <path> で導入先を明示指定してください。`,
        );
      }
    }

    const available = discovered
      .map((b) => (b.name ? `"${b.name}" (${b.folder})` : b.folder))
      .join(', ');
    throw new Error(
      `Bot "${requested}" のホームディレクトリが ${join(opts.orcaHome, 'bots')} 内に見つかりません。検出された Bot: ${available}。明示指定する場合は --bot-dir <path> を使用してください。`,
    );
  }

  // bots/*/bot.json が 1 件も存在しない環境（テスト用一時ディレクトリ等）のみ従来パスへフォールバック
  return {
    botName: requested,
    botId: null,
    botDir: join(opts.orcaHome, 'bots', requested),
    resolvedBy: 'fallback',
  };
}

export function buildInstallPlan(opts) {
  if (!opts.bot || opts.bot.trim().length === 0) {
    throw new Error('--bot "<Bot名>" の指定が必須です。');
  }

  const skillSrc = resolve(repoRoot, 'orca/skills/social-reply-assistant/SKILL.md');
  const promptTemplatePath = resolve(repoRoot, 'orca/templates/automation-prompt.md');
  const mcpEntryPath = resolve(repoRoot, 'packages/orca-sink/dist/mcp-cli.js');

  if (!existsSync(skillSrc)) {
    throw new Error(`スキル定義ファイルが見つかりません: ${skillSrc}`);
  }
  if (!existsSync(promptTemplatePath)) {
    throw new Error(`プロンプト雛形が見つかりません: ${promptTemplatePath}`);
  }

  const target = resolveBotTarget(opts);
  const botName = target.botName;
  const botCliRef = target.botId ?? botName;
  const botDir = target.botDir;
  const promptText = readFileSync(promptTemplatePath, 'utf8').trim();
  const skillDest = join(botDir, 'skills', 'social-reply-assistant', 'SKILL.md');
  const orcaExecutable = resolveOrcaExecutable();

  const useLegacyHistoryFlag = Boolean(opts.historyFileExplicit && !opts.dbFileExplicit);
  const dbPath = opts.dbFile ?? resolve(repoRoot, 'data/bridge.sqlite');
  const mcpBotFlag = target.botId ? ` --bot-id "${target.botId}"` : ` --bot "${botName}"`;
  const mcpCommand = useLegacyHistoryFlag
    ? `node "${mcpEntryPath}" --history-file "${opts.historyFile}"${mcpBotFlag}`
    : `node "${mcpEntryPath}" --db-file "${dbPath}"${mcpBotFlag}`;
  const mcpNormalizedDetail = useLegacyHistoryFlag
    ? `node ${mcpEntryPath} --history-file ${opts.historyFile}${target.botId ? ` --bot-id ${target.botId}` : ` --bot ${botName}`}`
    : `node ${mcpEntryPath} --db-file ${dbPath}${target.botId ? ` --bot-id ${target.botId}` : ` --bot ${botName}`}`;
  const mcpCliArgs = ['bot', 'tools', 'add', mcpCommand, '--name', 'orca-social-bridge', '--bot', botCliRef];

  const webhookOnRule = DEFAULT_WEBHOOK_ON_RULE;
  const automationCliArgs = [
    'automations',
    'create',
    '--bot',
    botCliRef,
    '--name',
    opts.automationName,
    '--on',
    webhookOnRule,
    '--prompt',
    promptText,
    '--results-to',
    'chat',
  ];

  return {
    botName,
    botId: target.botId,
    botCliRef,
    botDir,
    botDirResolvedBy: target.resolvedBy,
    orcaExecutable,
    dryRun: opts.dryRun,
    skill: {
      src: skillSrc,
      dest: skillDest,
    },
    mcp: opts.skipMcp
      ? null
      : {
          name: 'orca-social-bridge',
          entryPath: mcpEntryPath,
          command: mcpCommand,
          normalizedDetail: mcpNormalizedDetail,
          orcaArgs: mcpCliArgs,
        },
    automation: opts.skipAutomation
      ? null
      : {
          name: opts.automationName,
          onRule: webhookOnRule,
          orcaArgs: automationCliArgs,
        },
    postSteps: [
      'Orca アプリで対象 Bot の Automations 画面を開き、作成された Webhook Automation の「Copy URL」ボタンから Webhook URL をコピーします。',
      'orca-social-bridge の `.env` に `ORCA_WEBHOOK_URL=<コピーしたURL>` と `BRIDGE_TOKEN=<任意の長いランダム文字列>` を設定します。',
      '`pnpm run daemon` でローカル常駐ブリッジを起動し、Chrome 拡張の Side Panel から Bridge URL (`http://127.0.0.1:48731`) と `BRIDGE_TOKEN` を設定して接続テストを行います。',
    ],
  };
}

function queryOrcaJson(orcaBin, args, execFileSyncFn) {
  try {
    const stdout = execFileSyncFn(orcaBin, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function runOrcaMutatingCommand(orcaBin, args, execFileSyncFn) {
  try {
    execFileSyncFn(orcaBin, args, {
      stdio: 'inherit',
      windowsHide: true,
    });
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      throw new Error(
        `orca CLI ("${orcaBin}") が見つかりません。Orca がインストールされ PATH が通っているか確認してください。`,
      );
    }
    const subcommand = args.slice(0, 3).join(' ');
    const status = err && typeof err === 'object' && 'status' in err ? err.status : null;
    const suffix = status !== null ? `（終了コード: ${status}）` : '';
    throw new Error(`orca ${subcommand} の実行に失敗しました${suffix}。直前の出力を確認してください。`);
  }
}

function isEquivalentMcpDetail(existingDetail, mcpPlan) {
  if (typeof existingDetail !== 'string') return false;
  const trimmed = existingDetail.trim();
  if (trimmed === mcpPlan.normalizedDetail || trimmed === mcpPlan.command) {
    return true;
  }
  const normalizedNode = trimmed.replace(/^(?:"[^"]*"|\S+)node(?:\.exe)?\s+/i, 'node ');
  return normalizedNode === mcpPlan.normalizedDetail;
}

export function executeInstall(plan, deps = {}) {
  const execFileSyncFn = deps.execFileSync ?? defaultExecFileSync;
  const fileExistsFn = deps.fileExists ?? existsSync;
  const actions = [];
  const orcaBin = plan.orcaExecutable || resolveOrcaExecutable();

  if (plan.dryRun) {
    actions.push({ step: 'skill', status: 'dry-run', dest: plan.skill.dest });
    if (plan.mcp) {
      actions.push({ step: 'mcp', status: 'dry-run', command: [orcaBin, ...plan.mcp.orcaArgs] });
    }
    if (plan.automation) {
      actions.push({ step: 'automation', status: 'dry-run', command: [orcaBin, ...plan.automation.orcaArgs] });
    }
    return { ok: true, dryRun: true, plan, actions };
  }

  if (plan.mcp && !fileExistsFn(plan.mcp.entryPath)) {
    throw new Error(
      `MCP サーバーのビルド成果物が見つかりません: ${plan.mcp.entryPath}。先に pnpm run build を実行してください。`,
    );
  }

  // 1. スキル配置
  mkdirSync(dirname(plan.skill.dest), { recursive: true });
  copyFileSync(plan.skill.src, plan.skill.dest);
  actions.push({ step: 'skill', status: 'installed', dest: plan.skill.dest });

  // 2. 読み取り専用 MCP ツール登録（同一コマンドで登録済みなら冪等にスキップ）
  if (plan.mcp) {
    const cliTarget = plan.botCliRef ?? plan.botId ?? plan.botName;
    const existingTools = queryOrcaJson(orcaBin, ['bot', 'tools', '--bot', cliTarget, '--json'], execFileSyncFn);
    const ownTools = Array.isArray(existingTools?.result?.own) ? existingTools.result.own : [];
    const existingTool = ownTools.find((t) => t?.name === plan.mcp.name);

    if (existingTool && isEquivalentMcpDetail(existingTool.detail, plan.mcp)) {
      actions.push({ step: 'mcp', status: 'already-installed', name: plan.mcp.name });
    } else {
      if (existingTool) {
        runOrcaMutatingCommand(
          orcaBin,
          ['bot', 'tools', 'rm', plan.mcp.name, '--bot', cliTarget],
          execFileSyncFn,
        );
      }
      try {
        runOrcaMutatingCommand(orcaBin, plan.mcp.orcaArgs, execFileSyncFn);
      } catch (addErr) {
        if (existingTool && typeof existingTool.detail === 'string' && existingTool.detail.trim()) {
          try {
            runOrcaMutatingCommand(
              orcaBin,
              ['bot', 'tools', 'add', existingTool.detail.trim(), '--name', plan.mcp.name, '--bot', cliTarget],
              execFileSyncFn,
            );
          } catch {
            // Best-effort rollback if restoring the previous registration also fails
          }
        }
        throw addErr;
      }
      actions.push({
        step: 'mcp',
        status: existingTool ? 'updated' : 'installed',
        name: plan.mcp.name,
      });
    }
  }

  // 3. Webhook Automation 作成（対象 Bot に同名 Automation が既にあれば重複作成を防止）
  if (plan.automation) {
    const existingAutomations = queryOrcaJson(orcaBin, ['automations', 'list', '--json'], execFileSyncFn);
    const list = Array.isArray(existingAutomations?.result?.automations)
      ? existingAutomations.result.automations
      : [];
    const matchedAutomation = list.find((a) => {
      if (a?.name !== plan.automation.name) return false;
      if (plan.botId && a?.bot?.botId) {
        return a.bot.botId === plan.botId;
      }
      return true;
    });

    if (matchedAutomation) {
      actions.push({
        step: 'automation',
        status: 'already-installed',
        name: plan.automation.name,
        id: matchedAutomation.id ?? null,
      });
    } else {
      runOrcaMutatingCommand(orcaBin, plan.automation.orcaArgs, execFileSyncFn);
      actions.push({ step: 'automation', status: 'installed', name: plan.automation.name });
    }
  }

  return { ok: true, dryRun: false, plan, actions };
}

function formatActionStatus(status) {
  if (status === 'already-installed') return '（既に設定済みのためスキップ）';
  if (status === 'installed') return '（完了）';
  return '';
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const plan = buildInstallPlan(opts);
  const result = executeInstall(plan);

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const mcpAction = result.actions.find((a) => a.step === 'mcp');
  const autoAction = result.actions.find((a) => a.step === 'automation');

  console.log(`=== orca-social-bridge Bot 導入${plan.dryRun ? '（ドライラン）' : ''} ===`);
  console.log(`対象 Bot: ${plan.botName}`);
  console.log(`Bot ホーム: ${plan.botDir}（解決方法: ${plan.botDirResolvedBy}）`);
  console.log(`使用 Orca CLI: ${plan.orcaExecutable}`);
  console.log(`1. スキル配置先: ${plan.skill.dest}`);
  if (plan.mcp) {
    console.log(
      `2. MCP ツール登録${formatActionStatus(mcpAction?.status)}: ${JSON.stringify(plan.orcaExecutable)} ${plan.mcp.orcaArgs.map((a) => JSON.stringify(a)).join(' ')}`,
    );
  }
  if (plan.automation) {
    console.log(`3. Webhook Automation 作成${formatActionStatus(autoAction?.status)}:`);
    console.log(`   名前: ${plan.automation.name}`);
    console.log(`   ルール: ${plan.automation.onRule}`);
  }
  console.log('\n次の手動手順（Webhook URL 設定）:');
  plan.postSteps.forEach((step, idx) => {
    console.log(`  ${idx + 1}. ${step}`);
  });
}

const isDirectRun =
  typeof process.argv[1] === 'string' &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  try {
    main();
  } catch (err) {
    console.error(`エラー: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
