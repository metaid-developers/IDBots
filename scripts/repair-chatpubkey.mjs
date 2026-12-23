#!/usr/bin/env node
/**
 * Audit / repair a local MetaBot's on-chain /info/chatpubkey record.
 *
 * Peers (and resolveChatPubkeyForProvider) encrypt new private chats to the
 * key returned by the MetaID info API, which follows the latest
 * /info/chatpubkey pin. If a newer pin carries a key the bot's wallet cannot
 * decrypt with, every new inbound DM silently fails with "decrypt failed".
 * This tool compares the on-chain key against the wallet-derived key and,
 * with --broadcast, republishes the wallet-derived key (latest pin wins).
 *
 * Usage:
 *   node scripts/repair-chatpubkey.mjs --metabot AI_Sunny
 *   node scripts/repair-chatpubkey.mjs --metabot AI_Sunny --broadcast
 *
 * Options:
 *   --metabot <id|name>   MetaBot id or name (required)
 *   --user-data <dir>     IDBots userData dir (default: platform app data dir)
 *   --broadcast           Actually broadcast the repair pin (default: dry run)
 *   --fee-rate <n>        MVC fee rate (default: 1)
 *   --wait-sec <n>        Seconds to wait for the info API to flip (default: 90)
 *
 * The script opens the app database READ-ONLY and never prints the mnemonic.
 * Run it with the desktop app closed when possible; it does not write the
 * local DB, only the chain pin.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(repoRoot, 'dist-electron', 'main');

function parseArgs(argv) {
  const args = { broadcast: false, feeRate: 1, waitSec: 90 };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--broadcast') args.broadcast = true;
    else if (flag === '--metabot') args.metabot = argv[++i];
    else if (flag === '--user-data') args.userData = argv[++i];
    else if (flag === '--fee-rate') args.feeRate = Math.max(1, Math.trunc(Number(argv[++i]) || 1));
    else if (flag === '--wait-sec') args.waitSec = Math.max(0, Math.trunc(Number(argv[++i]) || 0));
    else if (flag === '--help' || flag === '-h') args.help = true;
    else {
      console.error(`Unknown argument: ${flag}`);
      args.help = true;
    }
  }
  return args;
}

function defaultUserDataDir() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'IDBots');
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'IDBots');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'IDBots');
}

function shortKey(value) {
  const key = typeof value === 'string' ? value.trim() : '';
  return key ? `${key.slice(0, 16)}…` : '(none)';
}

function resolveElectronExecutable() {
  try {
    const require = createRequire(import.meta.url);
    const resolved = require('electron');
    if (typeof resolved === 'string' && fs.existsSync(resolved)) return resolved;
  } catch {
    /* fall through to platform candidates */
  }
  const candidates = process.platform === 'darwin'
    ? [
        path.join(repoRoot, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'),
      ]
    : process.platform === 'win32'
      ? [path.join(repoRoot, 'node_modules', 'electron', 'dist', 'electron.exe')]
      : [path.join(repoRoot, 'node_modules', 'electron', 'dist', 'electron')];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? '';
}

function runPinWorker({ electronExe, workerPath, mnemonic, walletPath, payload }) {
  return new Promise((resolve, reject) => {
    const child = spawn(electronExe, [workerPath], {
      cwd: repoRoot,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        IDBOTS_METABOT_MNEMONIC: mnemonic,
        IDBOTS_METABOT_PATH: walletPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      let parsed = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const candidate = JSON.parse(lines[i]);
          if (candidate && typeof candidate === 'object' && ('success' in candidate || 'pinId' in candidate)) {
            parsed = candidate;
            break;
          }
        } catch {
          /* keep scanning */
        }
      }
      if (parsed?.success) {
        resolve(parsed);
        return;
      }
      const message = parsed?.error || stderr.trim().split(/\r?\n/).slice(-3).join(' | ') || `worker exited with code ${code}`;
      reject(new Error(message));
    });
    child.stdin.write(JSON.stringify(payload), () => child.stdin.end());
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.metabot) {
    console.log('Usage: node scripts/repair-chatpubkey.mjs --metabot <id|name> [--user-data <dir>] [--broadcast] [--fee-rate 1] [--wait-sec 90]');
    process.exit(args.help ? 0 : 1);
  }

  const userDataDir = path.resolve(args.userData || defaultUserDataDir());
  const dbPath = path.join(userDataDir, 'idbots.sqlite');
  if (!fs.existsSync(dbPath)) {
    console.error(`Database not found: ${dbPath}`);
    process.exit(1);
  }
  const servicePath = path.join(distDir, 'services', 'chatPubkeyHealthService.js');
  const workerPath = path.join(distDir, 'libs', 'createPinWorker.js');
  if (!fs.existsSync(servicePath) || !fs.existsSync(workerPath)) {
    console.error('dist-electron is missing; run "pnpm run compile:electron" first.');
    process.exit(1);
  }
  const service = await import(pathToFileURL(servicePath).href);

  const db = new DatabaseSync(dbPath, { readOnly: true });
  let bot;
  try {
    const selector = String(args.metabot).trim();
    const numericId = /^\d+$/.test(selector) ? Number(selector) : null;
    bot = numericId != null
      ? db.prepare('SELECT id, name, globalmetaid, chat_public_key, chat_public_key_pin_id, wallet_id FROM metabots WHERE id = ?').get(numericId)
      : db.prepare('SELECT id, name, globalmetaid, chat_public_key, chat_public_key_pin_id, wallet_id FROM metabots WHERE name = ?').get(selector);
    if (!bot) {
      console.error(`MetaBot not found: ${selector}`);
      process.exit(1);
    }
    bot.wallet = db.prepare('SELECT mnemonic, path FROM metabot_wallets WHERE id = ?').get(bot.wallet_id);
  } finally {
    db.close();
  }
  if (!bot.wallet?.mnemonic) {
    console.error(`MetaBot ${bot.name} (#${bot.id}) has no wallet mnemonic`);
    process.exit(1);
  }

  const expectedChatPubkey = await service.deriveChatPubkeyFromWallet(bot.wallet.mnemonic, bot.wallet.path);
  const chainInfoBefore = await service.fetchChainChatPubkeyInfo(bot.globalmetaid);

  console.log(`MetaBot: ${bot.name} (#${bot.id}, ${bot.globalmetaid})`);
  console.log(`  wallet-derived chatpubkey: ${shortKey(expectedChatPubkey)}`);
  console.log(`  local stored chatpubkey:   ${shortKey(bot.chat_public_key)}`);
  console.log(`  on-chain info chatpubkey:  ${shortKey(chainInfoBefore?.chatpubkey)}  (pin ${chainInfoBefore?.chatpubkeyId ?? 'unknown'})`);

  if (chainInfoBefore?.chatpubkey === expectedChatPubkey) {
    console.log('On-chain chatpubkey already matches the wallet-derived key; nothing to repair.');
    process.exit(0);
  }
  if (!chainInfoBefore?.chatpubkey) {
    console.error('Could not read the on-chain chatpubkey from the info API; retry later.');
    process.exit(2);
  }
  if (!args.broadcast) {
    console.log('DRY RUN: the on-chain chatpubkey differs from the wallet-derived key, so new inbound DMs cannot be decrypted.');
    console.log('Re-run with --broadcast to publish the repair /info/chatpubkey pin.');
    process.exit(0);
  }

  const electronExe = resolveElectronExecutable();
  if (!electronExe) {
    console.error('Electron executable not found under node_modules/electron; run "pnpm install" first.');
    process.exit(1);
  }
  console.log('Broadcasting repair /info/chatpubkey pin…');
  const pinResult = await runPinWorker({
    electronExe,
    workerPath,
    mnemonic: bot.wallet.mnemonic,
    walletPath: bot.wallet.path || "m/44'/10001'/0'/0/0",
    payload: {
      feeRate: args.feeRate,
      network: 'mvc',
      metaidData: {
        operation: 'create',
        path: '/info/chatpubkey',
        encryption: '0',
        version: '1.0.0',
        contentType: 'text/plain',
        payload: expectedChatPubkey,
        encoding: 'utf-8',
      },
      excludeOutpoints: [],
      preferredFundingUtxos: [],
    },
  });
  console.log(`Broadcast OK: pin=${pinResult.pinId} tx=${(pinResult.txids ?? []).join(',')} cost=${pinResult.totalCost ?? '?'} sats`);

  const deadline = Date.now() + args.waitSec * 1000;
  let confirmed = false;
  while (Date.now() <= deadline) {
    try {
      const info = await service.fetchChainChatPubkeyInfo(bot.globalmetaid);
      if (info?.chatpubkey === expectedChatPubkey) {
        confirmed = true;
        console.log(`Info API verified: chatpubkey now matches wallet-derived key (pin ${info.chatpubkeyId ?? 'unknown'}).`);
        break;
      }
    } catch {
      /* retry until deadline */
    }
    await new Promise((resolve) => setTimeout(resolve, 4000));
  }
  if (!confirmed) {
    console.error('Pin broadcasted but the info API has not flipped yet; re-run without --broadcast after a minute to verify.');
    process.exit(3);
  }
}

main().catch((error) => {
  console.error(`Repair failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
