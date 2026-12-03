import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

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

/** Channel literals one line registers through a bare `ipcMain.handle(...)`. */
const bareHandleChannels = (line) =>
  [...line.matchAll(/ipcMain\.handle(?:<[^>]*>)?\(\s*(['"])([^'"]+)\1/g)].map((match) => match[2]);

test('no ipcMain.handle outside src/main/ipc/registry.ts', () => {
  const offenders = [];
  for (const file of listTsFiles(srcMainDir)) {
    if (file === registryModulePath) continue;
    const source = fs.readFileSync(file, 'utf8');
    const lines = source.split('\n');
    lines.forEach((line, index) => {
      if (line.includes('ipcMain.handle(') || line.includes('ipcMain.handle<')) {
        // Only a pinned desktop-only channel is exempt, and only when its
        // channel literal is readable on this line — a registration the test
        // cannot resolve fails closed like any other bare handle.
        const channels = bareHandleChannels(line);
        const exempt = channels.length > 0 && channels.every((channel) => DESKTOP_ONLY_INVOKE_CHANNELS.has(channel));
        if (!exempt) {
          offenders.push(`${path.relative(process.cwd(), file)}:${index + 1}`);
        }
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `bare ipcMain.handle registrations found outside the registry:\n${offenders.join('\n')}`,
  );
});

test('desktop-only channels stay out of the gateway: tier N, registered nowhere but bare ipcMain.handle', () => {
  const { lookupInvokeChannelWithSource } = require('../dist-electron/main/gateway/allowlist.js');
  for (const channel of DESKTOP_ONLY_INVOKE_CHANNELS) {
    assert.equal(
      lookupInvokeChannelWithSource(channel).entry.tier,
      'N',
      `${channel} must stay tier N (never exposed to remote mobile clients)`,
    );
  }

  // Under src/main a pinned channel may appear in exactly two shapes: its
  // bare ipcMain.handle registration, or the desktop preload wrapper that
  // invokes it from the renderer. Anything else — a registerIpcHandler call
  // in particular — would put the channel within the gateway's reach.
  const offenders = [];
  const bareRegistered = new Set();
  for (const file of listTsFiles(srcMainDir)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, index) => {
      const pinned = [...DESKTOP_ONLY_INVOKE_CHANNELS].filter(
        (channel) => line.includes(`'${channel}'`) || line.includes(`"${channel}"`),
      );
      if (pinned.length === 0) return;
      const bare = bareHandleChannels(line);
      if (file !== registryModulePath && bare.length > 0 && bare.every((channel) => pinned.includes(channel))) {
        for (const channel of bare) bareRegistered.add(channel);
        return;
      }
      if (file === preloadModulePath && line.includes('ipcRenderer.invoke(')) return;
      offenders.push(`${path.relative(process.cwd(), file)}:${index + 1}`);
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `pinned desktop-only channels referenced outside their bare ipcMain.handle registration and the preload wrapper:\n${offenders.join('\n')}`,
  );
  assert.deepEqual(
    [...bareRegistered].sort(),
    [...DESKTOP_ONLY_INVOKE_CHANNELS].sort(),
    'every pinned desktop-only channel must be registered through bare ipcMain.handle; drop the pin when a channel is removed',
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
