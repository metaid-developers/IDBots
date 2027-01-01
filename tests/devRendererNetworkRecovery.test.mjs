import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const repoRoot = path.resolve(import.meta.dirname, '..');
const indexHtml = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
const desktopViteConfig = fs.readFileSync(path.join(repoRoot, 'vite.config.ts'), 'utf8');
const mobileViteConfig = fs.readFileSync(path.join(repoRoot, 'vite.mobile.config.ts'), 'utf8');
const appSource = fs.readFileSync(path.join(repoRoot, 'src/renderer/App.tsx'), 'utf8');
const shellSource = fs.readFileSync(
  path.join(repoRoot, 'src/renderer/features/botBrowser/useBotBrowserShell.ts'),
  'utf8',
);

function extractRecoveryScript() {
  const match = indexHtml.match(
    /<script id="idbots-dev-network-recovery">([\s\S]*?)<\/script>/
  );
  assert.ok(match, 'index.html must include the dev network recovery bootstrap');
  return match[1];
}

function createHarness() {
  const listeners = new Map();
  let reloadCount = 0;
  let now = 1_000_000;
  const scheduled = [];
  const sessionStorage = new Map();
  const warnings = [];
  const errors = [];

  const window = {
    location: {
      protocol: 'http:',
      hostname: 'localhost',
      reload: () => {
        reloadCount += 1;
      },
    },
    navigator: {
      onLine: true,
    },
    sessionStorage: {
      getItem: (key) => sessionStorage.get(key) ?? null,
      setItem: (key, value) => sessionStorage.set(key, String(value)),
    },
    addEventListener: (type, listener) => {
      const items = listeners.get(type) ?? [];
      items.push(listener);
      listeners.set(type, items);
    },
  };

  const context = {
    window,
    location: window.location,
    navigator: window.navigator,
    sessionStorage: window.sessionStorage,
    Date: {
      now: () => now,
    },
    setTimeout: (callback, delay) => {
      scheduled.push({ callback, delay });
      return scheduled.length;
    },
    clearTimeout: () => {},
    console: {
      warn: (...args) => warnings.push(args.join(' ')),
      error: (...args) => errors.push(args.join(' ')),
    },
  };

  vm.runInNewContext(extractRecoveryScript(), context);

  return {
    dispatch(type, event) {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
    runTimers() {
      while (scheduled.length > 0) {
        const item = scheduled.shift();
        item.callback();
      }
    },
    setOnline(value) {
      window.navigator.onLine = value;
    },
    advance(ms) {
      now += ms;
    },
    get reloadCount() {
      return reloadCount;
    },
    get warnings() {
      return warnings;
    },
    get errors() {
      return errors;
    },
  };
}

test('dev network recovery bootstrap runs before Vite module graph', () => {
  const recoveryIndex = indexHtml.indexOf('idbots-dev-network-recovery');
  const moduleIndex = indexHtml.indexOf('src="/src/renderer/main.tsx"');

  assert.notEqual(recoveryIndex, -1);
  assert.notEqual(moduleIndex, -1);
  assert.equal(recoveryIndex < moduleIndex, true);
});

test('dev network recovery reloads after a module request hits ERR_NETWORK_CHANGED', () => {
  const harness = createHarness();

  harness.dispatch('unhandledrejection', {
    reason: new TypeError(
      'Failed to fetch dynamically imported module: http://localhost:5175/src/renderer/components/skills/SkillsManager.tsx net::ERR_NETWORK_CHANGED'
    ),
  });

  harness.runTimers();

  assert.equal(harness.reloadCount, 1);
});

test('dev network recovery waits for online before reloading when offline', () => {
  const harness = createHarness();
  harness.setOnline(false);

  harness.dispatch('error', {
    message: 'Importing a module script failed.',
    filename: 'http://localhost:5175/src/renderer/components/gigSquare/GigSquareView.tsx',
  });
  harness.runTimers();
  assert.equal(harness.reloadCount, 0);

  harness.setOnline(true);
  harness.dispatch('online', {});
  harness.runTimers();

  assert.equal(harness.reloadCount, 1);
});

test('dev network recovery suppresses infinite reload loops on persistent module failures', () => {
  const harness = createHarness();
  const persistentError = {
    message:
      'Uncaught TypeError: Failed to fetch dynamically imported module: http://127.0.0.1:5175/src/renderer/components/metabots/MetabotsView.tsx',
  };

  // Attempt 1 -> reload #1
  harness.dispatch('error', persistentError);
  harness.runTimers();
  assert.equal(harness.reloadCount, 1);

  // Attempt 2 (after 3s cooldown) -> reload #2
  harness.advance(4_000);
  harness.dispatch('error', persistentError);
  harness.runTimers();
  assert.equal(harness.reloadCount, 2);

  // Attempt 3 within the 60s window -> suppressed to prevent an infinite loop
  harness.advance(4_000);
  harness.dispatch('error', persistentError);
  harness.runTimers();
  assert.equal(harness.reloadCount, 2);
  assert.ok(
    harness.errors.some((entry) => entry.includes('Suppressed dev renderer auto-reload')),
    'should log a clear diagnostic when suppressing auto-reload',
  );

  // A subsequent online event must not bypass the suppression guard.
  harness.dispatch('online', {});
  harness.runTimers();
  assert.equal(harness.reloadCount, 2);

  // Once the 60s sliding window expires, genuine future network changes recover again.
  harness.advance(61_000);
  harness.dispatch('error', persistentError);
  harness.runTimers();
  assert.equal(harness.reloadCount, 3);
});

test('desktop and mobile Vite configs use isolated cacheDir paths per target and port', () => {
  assert.match(
    desktopViteConfig,
    /const desktopCacheDir = devPort === 5175\s*\?\s*'node_modules\/\.vite-desktop'\s*:\s*`node_modules\/\.vite-desktop-\$\{devPort\}`;/,
    'vite.config.ts must isolate desktop optimizeDeps cache per port',
  );
  assert.match(desktopViteConfig, /cacheDir:\s*desktopCacheDir,/);

  assert.match(
    mobileViteConfig,
    /const mobileCacheDir = devPort === 5176\s*\?\s*'node_modules\/\.vite-mobile'\s*:\s*`node_modules\/\.vite-mobile-\$\{devPort\}`;/,
    'vite.mobile.config.ts must isolate mobile optimizeDeps cache per port',
  );
  assert.match(mobileViteConfig, /cacheDir:\s*mobileCacheDir,/);
});

test('App and useBotBrowserShell wrap lazy pane switches in startTransition and isolate pane failures with PaneErrorBoundary', () => {
  assert.match(appSource, /import PaneErrorBoundary from '\.\/components\/common\/PaneErrorBoundary';/);
  assert.match(appSource, /import \{ lazyWithRetry \} from '\.\/utils\/lazyWithRetry';/);
  assert.match(appSource, /const MetabotsView = lazyWithRetry\(\(\) => import\('\.\/components\/metabots\/MetabotsView'\)\);/);
  assert.match(appSource, /<PaneErrorBoundary resetKey=\{`\$\{showHomeSurface \? 'home' : 'browser'\}:\$\{rightPaneKey\}`\}>/);
  assert.match(appSource, /<PaneErrorBoundary resetKey="botBrowserSurface">/);
  assert.match(appSource, /startTransition\(\(\) => \{\s*setMainView\('scheduledTasks'\);/);
  assert.match(shellSource, /const selectInternetPane = useCallback\(\(pane: BotInternetPane\) => \{[\s\S]{0,120}startTransition\(\(\) => \{/);
});
