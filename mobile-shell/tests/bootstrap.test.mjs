import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createContext, runInContext } from 'node:vm';

const template = readFileSync(new URL('../native/idbots-native-bootstrap.js', import.meta.url), 'utf8');

function bootstrap(origin, platform = 'android', remoteOrigin = 'https://staging.idbots.world', pushProvider = null) {
  const script = template
    .replace('__IDBOTS_REMOTE_ORIGIN_JSON__', JSON.stringify(remoteOrigin))
    .replace('__IDBOTS_PLATFORM_JSON__', JSON.stringify(platform))
    .replace('__IDBOTS_APP_VERSION_JSON__', JSON.stringify('0.1.11'))
    .replace('__IDBOTS_APP_VERSION_CODE_JSON__', '13')
    .replaceAll('__IDBOTS_PUSH_PROVIDER_JSON__', JSON.stringify(pushProvider ?? (platform === 'ios' ? 'apns' : 'fcm')));
  const listeners = new Map();
  const window = {
    location: {
      origin,
      assign(url) { window.assigned.push(url); },
    },
    history: { back() { window.historyBacks += 1; } },
    assigned: [],
    historyBacks: 0,
    exits: 0,
    nativeExits: 0,
    listeners,
    Capacitor: {
      Plugins: {
        App: {
          async addListener(eventName, callback) {
            listeners.set(eventName, callback);
            return { remove: async () => listeners.delete(eventName) };
          },
          async exitApp() { window.exits += 1; },
        },
      },
    },
  };
  window.top = window;
  runInContext(script, createContext({
    window,
    URL,
    File,
    atob: (value) => Buffer.from(value, 'base64').toString('binary'),
    setTimeout,
    clearTimeout,
  }));
  return window;
}

test('Android installs the versioned bridge at document start on the exact origin', () => {
  const window = bootstrap('https://staging.idbots.world');
  assert.equal(window.idbotsNative.nativeBridgeVersion, 1);
  assert.equal(window.idbotsNative.appVersion, '0.1.11');
  assert.equal(window.idbotsNative.appVersionCode, 13);
  assert.deepEqual({ ...window.idbotsMobile }, { isMobile: true, os: 'android', shell: 'capacitor' });
  assert.deepEqual({ ...window.idbotsNative.bootstrap }, {
    phase: 'document-start',
    origin: 'https://staging.idbots.world',
    platform: 'android',
  });
  assert.equal(window.idbotsNative.pushProvider, 'fcm');
  assert.deepEqual({ ...window.idbotsNative.getCapabilities() }, {
    camera: false,
    photos: false,
    files: false,
    share: false,
    saveMedia: false,
    appState: true,
    backButton: true,
    externalUrls: true,
    secureScreen: false,
    updateChecks: false,
    pushNotifications: false,
    haptics: false,
    location: false,
    videoFullscreen: false,
  });
});

test('push registration returns only the token and taps expose only a bounded event ID', async () => {
  const window = bootstrap('https://staging.idbots.world');
  window.Capacitor.Plugins.PushNotifications = {
    async checkPermissions() { return { receive: 'prompt' }; },
    async requestPermissions() { return { receive: 'granted' }; },
    async register() { window.listeners.get('registration')({ value: 'provider-token' }); },
    async addListener(eventName, callback) {
      window.listeners.set(eventName, callback);
      return { remove: async () => window.listeners.delete(eventName) };
    },
  };
  assert.equal(window.idbotsNative.getCapabilities().pushNotifications, true);
  assert.equal(await window.idbotsNative.getPushPermission(), 'prompt');
  assert.equal(await window.idbotsNative.requestPushPermission(), 'granted');
  assert.equal(await window.idbotsNative.registerForPush(), 'provider-token');
  const events = [];
  window.idbotsNative.onPushNotificationOpen((eventId) => events.push(eventId));
  window.listeners.get('pushNotificationActionPerformed')({ notification: { data: { eventId: 'cowork:session-1:completed:1' } } });
  window.listeners.get('pushNotificationActionPerformed')({ notification: { data: { eventId: `https://evil.example/${'x'.repeat(201)}` } } });
  assert.deepEqual(events, ['cowork:session-1:completed:1']);
  assert.equal(window.location.href, undefined);
});

test('a configured Android JPush build uses the NativePush plugin contract', async () => {
  const window = bootstrap('https://staging.idbots.world', 'android', 'https://staging.idbots.world', 'jpush');
  assert.equal(window.idbotsNative.pushProvider, 'jpush');
  assert.equal(window.idbotsNative.getCapabilities().pushNotifications, false);
  window.Capacitor.Plugins.NativePush = {
    async checkPermissions() { return { receive: 'granted' }; },
    async requestPermissions() { return { receive: 'granted' }; },
    async register() { window.listeners.get('registration')({ value: 'jpush-registration-id' }); },
    async addListener(eventName, callback) {
      window.listeners.set(eventName, callback);
      return { remove: async () => window.listeners.delete(eventName) };
    },
  };
  assert.equal(window.idbotsNative.getCapabilities().pushNotifications, true);
  assert.equal(await window.idbotsNative.getPushPermission(), 'granted');
  assert.equal(await window.idbotsNative.registerForPush(), 'jpush-registration-id');
});

test('iOS reports its own platform and no Android back capability', async () => {
  const window = bootstrap('https://app.idbots.world', 'ios', 'https://app.idbots.world');
  assert.equal(window.idbotsNative.bootstrap.platform, 'ios');
  assert.equal(window.idbotsNative.pushProvider, 'apns');
  assert.equal(window.idbotsNative.getCapabilities().backButton, false);
  assert.equal(window.idbotsNative.getCapabilities().externalUrls, true);
  // WKWebView presents video fullscreen itself: no shell method is needed.
  assert.equal(window.idbotsNative.getCapabilities().videoFullscreen, true);
  assert.equal(await window.idbotsNative.prepareVideoFullscreen('landscape'), false);
});

test('video fullscreen capability needs the shell host, and the orientation hint is normalized', async () => {
  const window = bootstrap('https://staging.idbots.world');
  // An Android shell predating the fullscreen build: no capability, hint reports "not handed over".
  assert.equal(window.idbotsNative.getCapabilities().videoFullscreen, false);
  assert.equal(await window.idbotsNative.prepareVideoFullscreen('landscape'), false);

  const hints = [];
  window.Capacitor.Plugins.NativeCapabilities = {
    async prepareVideoFullscreen({ orientation }) {
      hints.push(orientation);
      return { prepared: orientation !== 'portrait' };
    },
  };
  assert.equal(window.idbotsNative.getCapabilities().videoFullscreen, true);
  assert.equal(await window.idbotsNative.prepareVideoFullscreen('landscape'), true);
  assert.equal(await window.idbotsNative.prepareVideoFullscreen('portrait'), false, 'the bridge reports the native answer');
  // Anything but landscape/portrait is handed over as auto: keep the current orientation.
  assert.equal(await window.idbotsNative.prepareVideoFullscreen('upside-down'), true);
  assert.deepEqual(hints, ['landscape', 'portrait', 'auto']);
});

test('an external page never receives the privileged native surface', () => {
  const window = bootstrap('https://evil.example');
  assert.equal(window.idbotsNative, undefined);
  const lookalike = bootstrap('https://staging.idbots.world.evil.example');
  assert.equal(lookalike.idbotsNative, undefined);
});

test('the bridge is non-writable and capabilities cannot be mutated globally', () => {
  const window = bootstrap('https://staging.idbots.world');
  const descriptor = Object.getOwnPropertyDescriptor(window, 'idbotsNative');
  assert.equal(descriptor.writable, false);
  assert.equal(descriptor.configurable, false);
  const first = window.idbotsNative.getCapabilities();
  first.camera = true;
  assert.equal(window.idbotsNative.getCapabilities().camera, false);
});

test('capabilities reflect an unavailable App plugin instead of claiming lifecycle support', () => {
  const window = bootstrap('https://staging.idbots.world');
  delete window.Capacitor.Plugins.App;
  assert.equal(window.idbotsNative.getCapabilities().appState, false);
  assert.equal(window.idbotsNative.getCapabilities().backButton, false);
  assert.equal(window.idbotsNative.onAppStateChange(() => {})(), undefined);
  assert.equal(window.idbotsNative.onBackButton(() => false)(), undefined);
});

test('app-state subscriptions forward booleans and remove asynchronous listeners', async () => {
  const window = bootstrap('https://staging.idbots.world');
  const states = [];
  const unsubscribe = window.idbotsNative.onAppStateChange((active) => states.push(active));
  window.listeners.get('appStateChange')({ isActive: false });
  window.listeners.get('appStateChange')({ isActive: true });
  assert.deepEqual(states, [false, true]);
  await new Promise((resolve) => setImmediate(resolve));
  unsubscribe();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(window.listeners.has('appStateChange'), false);
});

test('Android back consumes current UI handlers before history or app exit', () => {
  const window = bootstrap('https://staging.idbots.world');
  let handled = true;
  window.idbotsNative.onBackButton(() => handled);
  window.listeners.get('backButton')({ canGoBack: true });
  assert.equal(window.historyBacks, 0);
  assert.equal(window.exits, 0);

  handled = false;
  window.listeners.get('backButton')({ canGoBack: true });
  assert.equal(window.historyBacks, 1);
  assert.equal(window.exits, 0);
  window.listeners.get('backButton')({ canGoBack: false });
  assert.equal(window.exits, 1);
});

test('Android Back exits at product roots instead of returning to login history', () => {
  for (const pathname of ['/app/', '/login']) {
    const window = bootstrap('https://staging.idbots.world');
    window.location.pathname = pathname;
    window.idbotsNative.onBackButton(() => false);
    window.listeners.get('backButton')({ canGoBack: true });
    assert.equal(window.historyBacks, 0, pathname);
    assert.equal(window.exits, 1, pathname);
  }
});

test('Android root Back prefers the deterministic NativeBack plugin', () => {
  const window = bootstrap('https://staging.idbots.world');
  window.location.pathname = '/app/';
  window.Capacitor.Plugins.NativeBack = {
    exitApp: async () => { window.nativeExits += 1; },
  };
  window.idbotsNative.onBackButton(() => false);
  window.listeners.get('backButton')({ canGoBack: true });
  assert.equal(window.nativeExits, 1);
  assert.equal(window.exits, 0, 'App exitApp must not be used when NativeBack exists');
});

test('native external opening uses main-frame navigation only for approved URLs', async () => {
  const window = bootstrap('https://staging.idbots.world');
  await window.idbotsNative.openExternal(' https://example.com/path ');
  await window.idbotsNative.openExternal('alipays://platformapi/startapp?saId=10000007');
  assert.deepEqual(window.assigned, [
    'https://example.com/path',
    'alipays://platformapi/startapp?saId=10000007',
  ]);
  await assert.rejects(async () => window.idbotsNative.openExternal('javascript:alert(1)'));
  await assert.rejects(async () => window.idbotsNative.openExternal('https://user@example.com/'));
  assert.equal(window.assigned.length, 2);

  const iosWindow = bootstrap('https://app.idbots.world', 'ios', 'https://app.idbots.world');
  await iosWindow.idbotsNative.openExternal('https://example.com/support');
  await assert.rejects(async () => iosWindow.idbotsNative.openExternal('alipays://platformapi/startapp?saId=10000007'));
  assert.deepEqual(iosWindow.assigned, ['https://example.com/support']);
});

test('NS2 capabilities convert native files in order and preserve share and secure-screen behavior', async () => {
  const window = bootstrap('https://staging.idbots.world');
  const calls = [];
  window.Capacitor.Plugins.NativeCapabilities = {
    async pickFiles({ allowMultiple }) {
      assert.equal(allowMultiple, true);
      return {
        files: [
          { uri: 'content://first', name: 'first.txt', mime: 'text/plain', size: 5, temporary: false },
          { uri: 'content://second', name: 'second.txt', mime: 'text/plain', size: 6, temporary: false },
        ],
      };
    },
    async pickPhoto() { return null; },
    async readFile({ uri }) {
      calls.push(uri);
      const name = uri === 'content://first' ? 'first.txt' : 'second.txt';
      const content = uri === 'content://first' ? 'first' : 'second';
      return { name, mime: 'text/plain', size: content.length, data: Buffer.from(content).toString('base64') };
    },
    async shareArtifact(input) {
      calls.push(input);
      return { result: 'shared' };
    },
    async setSecureScreen(input) {
      calls.push(input);
    },
  };
  assert.equal(window.idbotsNative.pushProvider, 'fcm');
  assert.deepEqual({ ...window.idbotsNative.getCapabilities() }, {
    camera: true,
    photos: true,
    files: true,
    share: true,
    saveMedia: false,
    appState: true,
    backButton: true,
    externalUrls: true,
    secureScreen: true,
    updateChecks: false,
    pushNotifications: false,
    haptics: false,
    location: false,
    videoFullscreen: false,
  });
  const files = await window.idbotsNative.pickFiles(true);
  assert.deepEqual(Array.from(files, (file) => file.name), ['first.txt', 'second.txt']);
  assert.equal(await files[0].text(), 'first');
  assert.equal(await files[1].text(), 'second');
  assert.deepEqual(calls.slice(0, 2), ['content://first', 'content://second']);
  assert.equal(await window.idbotsNative.pickPhoto('camera'), null);
  assert.equal(await window.idbotsNative.shareArtifact({ url: 'https://app.example/files/signed', filename: 'report.pdf' }), 'shared');
  await window.idbotsNative.setSecureScreen(true);
  assert.deepEqual({ ...calls.at(-2) }, { url: 'https://app.example/files/signed', filename: 'report.pdf' });
  assert.deepEqual({ ...calls.at(-1) }, { enabled: true });
  await assert.rejects(window.idbotsNative.shareArtifact({ url: 'file:///private', filename: 'private' }));
});

test('NS2 native files use bounded chunks with legacy fallback and preserve exact bytes', async () => {
  const window = bootstrap('https://staging.idbots.world');
  const content = Buffer.alloc(700_000);
  for (let index = 0; index < content.length; index++) content[index] = index % 251;
  const calls = [];
  window.Capacitor.Plugins.NativeCapabilities = {
    async pickPhoto() {
      return { file: { uri: 'content://photo', name: 'photo.jpg', mime: 'image/jpeg', size: content.length, temporary: true } };
    },
    async readFile({ uri, offset, length, temporary }) {
      calls.push({ uri, offset, length, temporary });
      const endOffset = Math.min(content.length, offset + length);
      return {
        name: 'photo.jpg',
        mime: 'image/jpeg',
        size: content.length,
        offset,
        chunked: true,
        end: endOffset === content.length,
        data: content.subarray(offset, endOffset).toString('base64'),
      };
    },
  };
  const file = await window.idbotsNative.pickPhoto('photos');
  assert.equal(file.size, content.length);
  assert.equal(file.type, 'image/jpeg');
  assert.ok(Buffer.from(await file.arrayBuffer()).equals(content));
  assert.deepEqual(calls.map((call) => call.offset), [0, 256 * 1024, 512 * 1024]);
  assert.ok(calls.every((call) => call.length === 256 * 1024 && call.temporary === true));
});

test('NS2 rejects an oversized native file before reading any bytes', async () => {
  const window = bootstrap('https://staging.idbots.world');
  let reads = 0;
  window.Capacitor.Plugins.NativeCapabilities = {
    async pickPhoto() {
      return { file: { uri: 'content://large', size: 25 * 1024 * 1024 + 1 } };
    },
    async readFile() {
      reads += 1;
      return {};
    },
  };
  await assert.rejects(window.idbotsNative.pickPhoto('photos'), (error) => error.code === 'TOO_LARGE');
  assert.equal(reads, 0);
});

test('NativeCapabilities haptic forwards normalized tactile styles and rejects UNAVAILABLE when absent', async () => {
  const window = bootstrap('https://staging.idbots.world');
  assert.equal(window.idbotsNative.getCapabilities().haptics, false);
  await assert.rejects(window.idbotsNative.haptic('ready'), (error) => error.code === 'UNAVAILABLE');

  const styles = [];
  window.Capacitor.Plugins.NativeCapabilities = {
    async haptic({ style }) {
      styles.push(style);
    },
  };
  assert.equal(window.idbotsNative.getCapabilities().haptics, true);
  await window.idbotsNative.haptic('prepare');
  await window.idbotsNative.haptic('ready');
  await window.idbotsNative.haptic('light');
  await window.idbotsNative.haptic();
  assert.deepEqual(styles, ['prepare', 'ready', 'light', 'medium']);
});

test('saveMedia capability tracks the plugin method and validates the signed same-origin URL', async () => {
  const window = bootstrap('https://staging.idbots.world');
  assert.equal(window.idbotsNative.getCapabilities().saveMedia, false);
  await assert.rejects(
    window.idbotsNative.saveMedia({ url: 'https://staging.idbots.world/files/token', filename: 'a.png', mime: 'image/png', kind: 'image' }),
    (error) => error.code === 'UNAVAILABLE',
  );

  const calls = [];
  window.Capacitor.Plugins.NativeCapabilities = {
    async saveMedia(input) {
      calls.push(input);
      return { result: 'saved' };
    },
  };
  assert.equal(window.idbotsNative.getCapabilities().saveMedia, true);
  const outcome = await window.idbotsNative.saveMedia({
    url: ' https://staging.idbots.world/files/abc.def?x=1 ',
    filename: '  photo.png  ',
    mime: ' image/png ',
    kind: 'image',
  });
  assert.equal(outcome, 'saved');
  assert.deepEqual({ ...calls[0] }, {
    url: 'https://staging.idbots.world/files/abc.def?x=1',
    filename: 'photo.png',
    mime: 'image/png',
    kind: 'image',
  });
});

test('saveMedia maps plugin results and rejects everything outside the signed same-origin contract', async () => {
  const window = bootstrap('https://staging.idbots.world');
  window.Capacitor.Plugins.NativeCapabilities = {
    async saveMedia(input) {
      if (input.filename === 'cancel-me') return { result: 'cancelled' };
      if (input.filename === 'share-me') return { result: 'shared' };
      return { result: 'saved' };
    },
  };
  const base = { url: 'https://staging.idbots.world/files/t', filename: 'a.png', mime: 'image/png', kind: 'image' };
  assert.equal(await window.idbotsNative.saveMedia({ ...base, filename: 'cancel-me' }), 'cancelled');
  assert.equal(await window.idbotsNative.saveMedia({ ...base, filename: 'share-me' }), 'shared');
  // An unknown plugin result normalizes to 'saved'.
  window.Capacitor.Plugins.NativeCapabilities.saveMedia = async () => ({});
  assert.equal(await window.idbotsNative.saveMedia(base), 'saved');

  const rejected = [
    { ...base, url: 'https://app.idbots.world/files/t' }, // cross-origin shell mismatch
    { ...base, url: 'http://staging.idbots.world/files/t' }, // http
    { ...base, url: 'https://staging.idbots.world/other/t' }, // non-/files/ path
    { ...base, url: 'https://user@staging.idbots.world/files/t' }, // userinfo
    { ...base, kind: 'document' }, // bad kind
    { ...base, kind: undefined },
    { url: 'https://staging.idbots.world/files/t' }, // missing kind
  ];
  for (const input of rejected) {
    await assert.rejects(
      window.idbotsNative.saveMedia(input),
      (error) => error.code === 'NATIVE_FAILED',
      JSON.stringify(input),
    );
  }
});

test('saveMedia caps the filename at 120 chars and falls back to media', async () => {
  const window = bootstrap('https://staging.idbots.world');
  const calls = [];
  window.Capacitor.Plugins.NativeCapabilities = {
    async saveMedia(input) {
      calls.push(input);
      return { result: 'saved' };
    },
  };
  const base = { url: 'https://staging.idbots.world/files/t', mime: 'image/png', kind: 'image' };
  await window.idbotsNative.saveMedia({ ...base, filename: 'x'.repeat(200) });
  assert.equal(calls[0].filename.length, 120);
  await window.idbotsNative.saveMedia({ ...base, filename: '   ' });
  assert.equal(calls[1].filename, 'media');
  await window.idbotsNative.saveMedia({ ...base });
  assert.equal(calls[2].filename, 'media');
});

test('location capability proxies permission, fix coordinates, and settings when plugin methods exist', async () => {
  const window = bootstrap('https://staging.idbots.world');
  const calls = [];
  window.Capacitor.Plugins.NativeCapabilities = {
    async getLocationPermission() {
      calls.push({ op: 'perm' });
      return { status: 'granted' };
    },
    async getCurrentLocation(input) {
      calls.push({ op: 'loc', input });
      return {
        latitude: 31.2304,
        longitude: 121.4737,
        accuracyMeters: 18,
        capturedAt: 1700000000000,
      };
    },
    async openLocationSettings() {
      calls.push({ op: 'settings' });
    },
  };
  assert.equal(window.idbotsNative.getCapabilities().location, true);
  assert.equal(await window.idbotsNative.getLocationPermission(), 'granted');
  const fix = await window.idbotsNative.getCurrentLocation({ precise: true, promptIfNeeded: true, timeoutMs: 12000 });
  assert.deepEqual({ ...fix }, {
    latitude: 31.2304,
    longitude: 121.4737,
    accuracyMeters: 18,
    capturedAt: 1700000000000,
  });
  assert.deepEqual({ ...calls[1].input }, { precise: true, promptIfNeeded: true, timeoutMs: 12000 });
  await window.idbotsNative.openLocationSettings();
  assert.equal(calls[2].op, 'settings');

  // Out-of-range coordinates are rejected as NATIVE_FAILED.
  window.Capacitor.Plugins.NativeCapabilities.getCurrentLocation = async () => ({
    latitude: 95,
    longitude: 121,
  });
  await assert.rejects(
    window.idbotsNative.getCurrentLocation(),
    (error) => error.code === 'NATIVE_FAILED',
  );
});

test('Android reports jpush only when the build injects a configured JPush provider', () => {
  assert.equal(bootstrap('https://staging.idbots.world').idbotsNative.pushProvider, 'fcm');
  const configured = bootstrap('https://staging.idbots.world', 'android', 'https://staging.idbots.world', 'jpush');
  assert.equal(configured.idbotsNative.pushProvider, 'jpush');
});
