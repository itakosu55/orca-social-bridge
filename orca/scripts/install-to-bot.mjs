#!/usr/bin/env node
// Orca Bot（例: 連絡対応 Bot）へ orca-social-bridge のスキル・読み取り専用 MCP・Webhook Automation を
// 導入またはドライラン案内するスクリプト。
//
// 使い方:
//   node orca/scripts/install-to-bot.mjs --bot "連絡対応" --dry-run
//   node orca/scripts/install-to-bot.mjs --bot "連絡対応"

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');

function printUsage() {
  console.log(`使い方:
  node orca/scripts/install-to-bot.mjs --bot "<Bot名>" [オプション]

オプション:
  --bot <name>              導入先の Orca Bot 名（必須。例: "連絡対応"）
  --dry-run                 実際のファイルコピーや orca CLI 実行を行わず計画のみ表示
  --orca-home <dir>         Orca データディレクトリ（既定: ~/.orca）
  --history-file <path>     MCP が参照するローカル履歴 JSON パス（既定: <repo>/data/history.json）
  --automation-name <name>  作成する Automation 名（既定: "SNS新着 返信候補提示 (orca-social-bridge)"）
  --skip-mcp                MCP ツール登録をスキップ
  --skip-automation         Automation 作成をスキップ
  --json                    実行計画／結果を JSON 形式で出力
  --help                    このヘルプを表示`);
}

export function parseArgs(argv) {
  const opts = {
    bot: '',
    dryRun: false,
    orcaHome: join(homedir(), '.orca'),
    historyFile: resolve(repoRoot, 'data/history.json'),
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
    } else if (arg === '--bot' && argv[i + 1]) {
      opts.bot = argv[++i];
    } else if (arg === '--orca-home' && argv[i + 1]) {
      opts.orcaHome = resolve(argv[++i]);
    } else if (arg === '--history-file' && argv[i + 1]) {
      opts.historyFile = resolve(argv[++i]);
    } else if (arg === '--automation-name' && argv[i + 1]) {
      opts.automationName = argv[++i];
    } else {
      throw new Error(`不明な引数です: ${arg}`);
    }
  }
  return opts;
}

export function buildInstallPlan(opts) {
  if (!opts.bot || opts.bot.trim().length === 0) {
    throw new Error('--bot "<Bot名>" の指定が必須です。');
  }

  const botName = opts.bot.trim();
  const skillSrc = resolve(repoRoot, 'orca/skills/social-reply-assistant/SKILL.md');
  const promptTemplatePath = resolve(repoRoot, 'orca/templates/automation-prompt.md');
  const mcpEntryPath = resolve(repoRoot, 'packages/orca-sink/dist/mcp-cli.js');

  if (!existsSync(skillSrc)) {
    throw new Error(`スキル定義ファイルが見つかりません: ${skillSrc}`);
  }
  if (!existsSync(promptTemplatePath)) {
    throw new Error(`プロンプト雛形が見つかりません: ${promptTemplatePath}`);
  }

  const promptText = readFileSync(promptTemplatePath, 'utf8').trim();
  const botDir = join(opts.orcaHome, 'bots', botName);
  const skillDest = join(botDir, 'skills', 'social-reply-assistant', 'SKILL.md');

  const mcpCommand = `node "${mcpEntryPath}" --history-file "${opts.historyFile}"`;
  const mcpCliArgs = ['bot', 'tools', 'add', mcpCommand, '--name', 'orca-social-bridge', '--bot', botName];

  const webhookOnRule =
    'webhook.call where=platform==discord subject-from=conversationKey pick=platform,scope,reason,guild.name,channel.name,messages,recentContext';
  const automationCliArgs = [
    'automations',
    'create',
    '--bot',
    botName,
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
    dryRun: opts.dryRun,
    skill: {
      src: skillSrc,
      dest: skillDest,
    },
    mcp: opts.skipMcp
      ? null
      : {
          name: 'orca-social-bridge',
          command: mcpCommand,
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

export function executeInstall(plan) {
  const actions = [];

  if (plan.dryRun) {
    actions.push({ step: 'skill', status: 'dry-run', dest: plan.skill.dest });
    if (plan.mcp) {
      actions.push({ step: 'mcp', status: 'dry-run', command: ['orca', ...plan.mcp.orcaArgs] });
    }
    if (plan.automation) {
      actions.push({ step: 'automation', status: 'dry-run', command: ['orca', ...plan.automation.orcaArgs] });
    }
    return { ok: true, dryRun: true, plan, actions };
  }

  // 1. スキル配置
  mkdirSync(dirname(plan.skill.dest), { recursive: true });
  copyFileSync(plan.skill.src, plan.skill.dest);
  actions.push({ step: 'skill', status: 'installed', dest: plan.skill.dest });

  // 2. 読み取り専用 MCP ツール登録
  if (plan.mcp) {
    execFileSync('orca', plan.mcp.orcaArgs, { stdio: 'inherit' });
    actions.push({ step: 'mcp', status: 'installed', name: plan.mcp.name });
  }

  // 3. Webhook Automation 作成
  if (plan.automation) {
    execFileSync('orca', plan.automation.orcaArgs, { stdio: 'inherit' });
    actions.push({ step: 'automation', status: 'installed', name: plan.automation.name });
  }

  return { ok: true, dryRun: false, plan, actions };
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

  console.log(`=== orca-social-bridge Bot 導入${plan.dryRun ? '（ドライラン）' : ''} ===`);
  console.log(`対象 Bot: ${plan.botName}`);
  console.log(`1. スキル配置先: ${plan.skill.dest}`);
  if (plan.mcp) {
    console.log(`2. MCP ツール登録: orca ${plan.mcp.orcaArgs.map((a) => JSON.stringify(a)).join(' ')}`);
  }
  if (plan.automation) {
    console.log(`3. Webhook Automation 作成:`);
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
