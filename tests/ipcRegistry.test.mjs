import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

/**
 * REQ-A-12: every main-process invoke channel must be registered through
 * registerIpcHandler (src/main/ipc/registry.ts) so the gateway can dispatch
 * to it without a renderer. A bare `ipcMain.handle(` outside the registry
 * module fails this test, with one sanctioned exception: the desktop-only
 * channels pinned in DESKTOP_ONLY_INVOKE_CHANNELS below.
 *
 * REQ-A-14: renderer broadcasts go through broadcastToRenderers
 * (src/main/ipc/broadcast.ts). A `BrowserWindow.getAllWindows()` loop that
 * sends to windows outside the broadcast module fails this test (single
 * specific-window sends and non-send lookups are fine).
 */

const srcMainDir = path.join(process.cwd(), 'src', 'main');

const listTsFiles = (dir) => {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
};

const registryModulePath = path.join(srcMainDir, 'ipc', 'registry.ts');
const broadcastModulePath = path.join(srcMainDir, 'ipc', 'broadcast.ts');
const preloadModulePath = path.join(srcMainDir, 'preload.ts');

/**
 * CR-DESK-001 (M2) narrow exemption: these desktop-only remote-access
 * management channels are registered directly on `ipcMain` ON PURPOSE,
 * outside the gateway invoke registry, so a remote mobile client can never
 * invoke them even if the allowlist were bypassed (see the comment at their
 * registration in main.ts). Putting them through registerIpcHandler would
 * undo that defence. They are pinned by exact channel name: a new
 * desktop-only channel is added here deliberately, and the companion test
 * below keeps every pinned channel tier N and out of the registry.
 */
const DESKTOP_ONLY_INVOKE_CHANNELS = new Set([
  'remoteAccess:getStatus',
  'remoteAccess:requestBindSmsCaptcha',
  'remoteAccess:sendBindSms',
  'remoteAccess:verifyBindSms',
  'remoteAccess:unbind',
  'remoteAccess:setEnabled',
  'remoteAccess:reconnectNow',
  'remoteAccess:renameDevice',
  'remoteAccess:setPreventSleep',
  'remoteAccess:addAllowedDir',
  'remoteAccess:removeAllowedDir',
  'remoteAccess:setControlPlaneOrigin',
]);

function isIpcCall(node, receiver, method) {
  return ts.isCallExpression(node)
    && ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression)
    && node.expression.expression.text === receiver
    && node.expression.name.text === method;
}

// Only the first argument of the exact call is exempt, even for multiline
// registrations. A reference inside the handler body is checked separately.
function inspectInvokeChannels(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const result = { bare: [], misplaced: [], registered: [] };
  const location = (node) => {
    const { line } = tree.getLineAndCharacterOfPosition(node.getStart(tree));
    return `${path.relative(process.cwd(), file)}:${line + 1}`;
  };

  function visit(node) {
    if (file !== registryModulePath && isIpcCall(node, 'ipcMain', 'handle')) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteralLike(arg) && DESKTOP_ONLY_INVOKE_CHANNELS.has(arg.text)) {
        result.registered.push(arg.text);
      } else {
        result.bare.push(location(node));
      }
    }

    if (ts.isStringLiteralLike(node) && DESKTOP_ONLY_INVOKE_CHANNELS.has(node.text)) {
      const call = node.parent;
      const permitted = (file !== registryModulePath && isIpcCall(call, 'ipcMain', 'handle'))
        || (file === preloadModulePath && isIpcCall(call, 'ipcRenderer', 'invoke'));
      if (!permitted || call.arguments[0] !== node) result.misplaced.push(location(node));
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return result;
}

const invokeChecks = listTsFiles(srcMainDir).flatMap((file) => {
  const source = fs.readFileSync(file, 'utf8');
  if (!source.includes('ipcMain') && !source.includes('remoteAccess:')) return [];
  return [inspectInvokeChannels(file, source)];
});

test('multiline IPC registrations exempt only the pinned channel argument', () => {
  const file = path.join(srcMainDir, 'fixture.ts');
  const source = [
    'ipcMain.handle(',
    "  'remoteAccess:sendBindSms',",
    "  () => registerIpcHandler('remoteAccess:sendBindSms', callback),",
    ');',
    'ipcMain.handle(dynamicChannel, callback);',
    "ipcMain.handle('unlisted', callback);",
  ].join('\n');
  const relative = path.relative(process.cwd(), file);
  assert.deepEqual(inspectInvokeChannels(file, source), {
    registered: ['remoteAccess:sendBindSms'],
    misplaced: [`${relative}:3`],
    bare: [`${relative}:5`, `${relative}:6`],
  });
});

test('no ipcMain.handle outside src/main/ipc/registry.ts', () => {
  const offenders = invokeChecks.flatMap((check) => check.bare);
  assert.deepEqual(
    offenders,
    [],
    `bare ipcMain.handle registrations found outside the registry:\n${offenders.join('\n')}`,
  );
});

test('desktop-only channels stay out of the gateway: tier N, registered nowhere but bare ipcMain.handle', () => {
  const { lookupInvokeChannelWithSource } = require('../dist-electron/main/gateway/allowlist.js');
  for (const channel of DESKTOP_ONLY_INVOKE_CHANNELS) {
    const { entry, matched } = lookupInvokeChannelWithSource(channel);
    assert.notEqual(matched, 'default', `${channel} must have an explicit tier rule`);
    assert.equal(entry.tier, 'N', `${channel} must stay tier N (never exposed to remote mobile clients)`);
  }
  const offenders = invokeChecks.flatMap((check) => check.misplaced);
  assert.deepEqual(
    offenders,
    [],
    `pinned desktop-only channels referenced outside their bare ipcMain.handle registration and the preload wrapper:\n${offenders.join('\n')}`,
  );
  assert.deepEqual(
    invokeChecks.flatMap((check) => check.registered).sort(),
    [...DESKTOP_ONLY_INVOKE_CHANNELS].sort(),
    'every pinned desktop-only channel must be registered exactly once through bare ipcMain.handle',
  );
});

test('no getAllWindows broadcast loop outside src/main/ipc/broadcast.ts', () => {
  const offenders = [];
  for (const file of listTsFiles(srcMainDir)) {
    if (file === broadcastModulePath) continue;
    const source = fs.readFileSync(file, 'utf8');
    // A getAllWindows() site whose surrounding loop body still performs a
    // webContents.send is an un-migrated broadcast. Specific-window lookups
    // (.find / .filter without a send) are allowed.
    const lines = source.split('\n');
    lines.forEach((line, index) => {
      if (!line.includes('getAllWindows()')) return;
      const window = lines.slice(index, index + 8).join('\n');
      if (/webContents\.send\(/.test(window)) {
        offenders.push(`${path.relative(process.cwd(), file)}:${index + 1}`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `un-migrated broadcast loops found outside the broadcast module:\n${offenders.join('\n')}`,
  );
});

test('registry and broadcast modules expose the gateway seams', () => {
  const registrySource = fs.readFileSync(registryModulePath, 'utf8');
  assert.match(registrySource, /export function registerIpcHandler\(/);
  assert.match(registrySource, /export function getRegisteredIpcHandler\(/);
  assert.match(registrySource, /export async function invokeRegisteredHandler\(/);
  assert.match(registrySource, /ipcMain\.handle\(channel, handler\)/);

  const broadcastSource = fs.readFileSync(broadcastModulePath, 'utf8');
  assert.match(broadcastSource, /export function broadcastToRenderers\(/);
  assert.match(broadcastSource, /export function addBroadcastListener\(/);
});
