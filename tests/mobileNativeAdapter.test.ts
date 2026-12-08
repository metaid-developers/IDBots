import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeAdapter } from '../src/mobile/native/nativeAdapter.ts';
import type { IdbotsNativeBridge, MobileNativeCapabilities } from '../src/mobile/native/idbotsNative.ts';

function capabilities(overrides: Partial<MobileNativeCapabilities> = {}): Required<MobileNativeCapabilities> {
  return {
    camera: false,
    photos: false,
    files: false,
    share: false,
    appState: true,
    backButton: true,
    externalUrls: true,
    secureScreen: false,
    updateChecks: false,
    pushNotifications: false,
    haptics: false,
    saveMedia: false,
    location: false,
    videoFullscreen: false,
    ...overrides,
  };
}

function nativeBridge(overrides: Partial<IdbotsNativeBridge> = {}): IdbotsNativeBridge {
  return {
    nativeBridgeVersion: 1,
    bootstrap: { phase: 'document-start', origin: 'https://staging.idbots.world', platform: 'android' },
    getCapabilities: () => capabilities(),
    ...overrides,
  };
}

function target(bridge?: IdbotsNativeBridge) {
  const opened: string[] = [];
  const assigned: string[] = [];
  const value = {
    Capacitor: { isNativePlatform: () => bridge !== undefined },
    idbotsNative: bridge,
    open: (url: string) => {
      opened.push(url);
      return null;
    },
    location: {
      assign: (url: string) => assigned.push(url),
    },
  } as unknown as Window;
  return { value, opened, assigned };
}

test('browser and PWA adapters need no native bridge and retain web external behavior', async () => {
  const fake = target();
  const adapter = createNativeAdapter(fake.value);
  assert.equal(adapter.isNative, false);
  assert.equal(adapter.getAppVersion(), null);
  assert.deepEqual(adapter.getCapabilities(), capabilities({
    appState: false,
    backButton: false,
    externalUrls: false,
  }));
  await adapter.openExternal(' https://example.com/path ');
  assert.deepEqual(fake.opened, ['https://example.com/path']);
  await adapter.openExternal('alipays://platformapi/startapp?saId=10000007');
  assert.deepEqual(fake.assigned, ['alipays://platformapi/startapp?saId=10000007']);
  assert.equal(adapter.onAppStateChange(() => undefined)(), undefined);
  assert.equal(adapter.onBackButton(() => false)(), undefined);
});

test('native app version is exposed only when the shell provides valid package facts', () => {
  const adapter = createNativeAdapter(target(nativeBridge({ appVersion: '0.1.6', appVersionCode: 8 })).value);
  assert.deepEqual(adapter.getAppVersion(), { versionName: '0.1.6', versionCode: 8 });
  assert.equal(createNativeAdapter(target(nativeBridge()).value).getAppVersion(), null);
  assert.equal(createNativeAdapter(target(nativeBridge({ appVersion: '', appVersionCode: 7 })).value).getAppVersion(), null);
  assert.equal(createNativeAdapter(target(nativeBridge({ appVersion: '0.1.5', appVersionCode: 0 })).value).getAppVersion(), null);
});

test('the native platform and the video fullscreen hint follow the bridge contract', async () => {
  assert.equal(createNativeAdapter(target().value).getPlatform(), null);

  const hints: string[] = [];
  const android = createNativeAdapter(target(nativeBridge({
    getCapabilities: () => capabilities({ videoFullscreen: true }),
    prepareVideoFullscreen: async (orientation) => {
      hints.push(orientation);
      return true;
    },
  })).value);
  assert.equal(android.getPlatform(), 'android');
  assert.equal(android.getCapabilities().videoFullscreen, true);
  assert.equal(await android.prepareVideoFullscreen('landscape'), true);
  assert.deepEqual(hints, ['landscape']);

  // A shell without the capability or method reports "not handed over" instead of throwing.
  const bare = createNativeAdapter(target(nativeBridge()).value);
  assert.equal(await bare.prepareVideoFullscreen('landscape'), false);

  const broken = createNativeAdapter(target(nativeBridge({
    getCapabilities: () => capabilities({ videoFullscreen: true }),
    prepareVideoFullscreen: async () => {
      throw new Error('bridge gone');
    },
  })).value);
  assert.equal(await broken.prepareVideoFullscreen('portrait'), false);

  const ios = createNativeAdapter(target(nativeBridge({
    bootstrap: { phase: 'document-start', origin: 'https://app.idbots.world', platform: 'ios' },
    getCapabilities: () => capabilities({ videoFullscreen: true }),
  })).value);
  assert.equal(ios.getPlatform(), 'ios');
  assert.equal(await ios.prepareVideoFullscreen('auto'), false);
});

test('an absent or mismatched native version cannot capture web fallback behavior', async () => {
  const mismatched = nativeBridge({ nativeBridgeVersion: 2 as unknown as 1 });
  const fake = target(mismatched);
  const adapter = createNativeAdapter(fake.value);
  assert.equal(adapter.isNative, false);
  await adapter.openExternal('https://example.com/');
  assert.deepEqual(fake.opened, ['https://example.com/']);
});

test('native external URLs use the local bridge only when its capability and method exist', async () => {
  const opened: string[] = [];
  const fake = target(nativeBridge({ openExternal: async (url) => opened.push(url) }));
  const adapter = createNativeAdapter(fake.value);
  assert.equal(adapter.isNative, true);
  await adapter.openExternal('https://example.com/');
  await adapter.openExternal('alipays://platformapi/startapp?saId=10000007');
  assert.deepEqual(opened, ['https://example.com/', 'alipays://platformapi/startapp?saId=10000007']);
  assert.deepEqual(fake.opened, []);
  assert.deepEqual(fake.assigned, []);
});

test('missing external capability or method falls back without throwing', async () => {
  const noCapability = target(nativeBridge({
    getCapabilities: () => capabilities({ externalUrls: false }),
    openExternal: async () => assert.fail('disabled native capability must not be called'),
  }));
  await createNativeAdapter(noCapability.value).openExternal('https://example.com/');
  assert.deepEqual(noCapability.opened, ['https://example.com/']);

  const noMethod = target(nativeBridge({ getCapabilities: () => capabilities({ externalUrls: true }) }));
  await createNativeAdapter(noMethod.value).openExternal('https://example.com/');
  assert.deepEqual(noMethod.opened, ['https://example.com/']);
});

test('external URL validation rejects dangerous schemes and userinfo before either path', async () => {
  const opened: string[] = [];
  const fake = target(nativeBridge({ openExternal: async (url) => opened.push(url) }));
  const adapter = createNativeAdapter(fake.value);
  for (const value of ['javascript:alert(1)', 'file:///tmp/private', 'https://user@example.com/']) {
    await assert.rejects(adapter.openExternal(value), /External URL is not allowed/);
  }
  assert.deepEqual(opened, []);
  assert.deepEqual(fake.opened, []);
});

test('app-state and back subscriptions honor capability absence and unsubscribe', () => {
  const states: boolean[] = [];
  let appCallback: ((active: boolean) => void) | undefined;
  let appUnsubscribed = 0;
  const appFake = target(nativeBridge({
    onAppStateChange: (callback) => {
      appCallback = callback;
      return () => { appUnsubscribed += 1; };
    },
  }));
  const unsubscribeApp = createNativeAdapter(appFake.value).onAppStateChange((active) => states.push(active));
  appCallback?.(false);
  appCallback?.(true);
  unsubscribeApp();
  assert.deepEqual(states, [false, true]);
  assert.equal(appUnsubscribed, 1);

  let backCallback: (() => boolean) | undefined;
  let backUnsubscribed = 0;
  const backFake = target(nativeBridge({
    onBackButton: (callback) => {
      backCallback = callback;
      return () => { backUnsubscribed += 1; };
    },
  }));
  const unsubscribeBack = createNativeAdapter(backFake.value).onBackButton(() => true);
  assert.equal(backCallback?.(), true);
  unsubscribeBack();
  assert.equal(backUnsubscribed, 1);

  const unavailable = target(nativeBridge({
    getCapabilities: () => capabilities({ appState: false, backButton: false }),
    onAppStateChange: () => assert.fail('disabled app-state capability must not be called'),
    onBackButton: () => assert.fail('disabled back capability must not be called'),
  }));
  const adapter = createNativeAdapter(unavailable.value);
  assert.equal(adapter.onAppStateChange(() => undefined)(), undefined);
  assert.equal(adapter.onBackButton(() => false)(), undefined);
});

test('push permission, token and notification taps stay behind the native capability', async () => {
  let opened: ((eventId: string) => void) | undefined;
  const bridge = nativeBridge({
    getCapabilities: () => capabilities({ pushNotifications: true }),
    getPushPermission: async () => 'prompt',
    requestPushPermission: async () => 'granted',
    pushProvider: 'apns',
    registerForPush: async () => 'provider-token',
    onPushNotificationOpen: (callback) => { opened = callback; return () => { opened = undefined; }; },
  });
  const adapter = createNativeAdapter(target(bridge).value);
  assert.equal(await adapter.getPushPermission(), 'prompt');
  assert.equal(await adapter.requestPushPermission(), 'granted');
  assert.equal(adapter.getPushProvider(), 'apns');
  assert.equal(await adapter.registerForPush(), 'provider-token');
  const events: string[] = [];
  const unsubscribe = adapter.onPushNotificationOpen((eventId) => events.push(eventId));
  opened?.('cowork:session-1:completed:1');
  unsubscribe();
  assert.deepEqual(events, ['cowork:session-1:completed:1']);
  const unavailable = createNativeAdapter(target().value);
  assert.equal(await unavailable.getPushPermission(), 'unavailable');
  await assert.rejects(unavailable.registerForPush(), (error) => (error as { code?: string }).code === 'UNAVAILABLE');
});

test('malformed capabilities degrade to false instead of crashing feature detection', () => {
  const fake = target(nativeBridge({
    getCapabilities: () => ({ appState: true }) as MobileNativeCapabilities,
  }));
  assert.deepEqual(createNativeAdapter(fake.value).getCapabilities(), capabilities({
    appState: true,
    backButton: false,
    externalUrls: false,
  }));
  const throwing = target(nativeBridge({
    getCapabilities: () => { throw new Error('unknown capability'); },
  }));
  assert.equal(createNativeAdapter(throwing.value).getCapabilities().externalUrls, false);
});

test('native media, sharing and secure-screen methods preserve inputs and ordering', async () => {
  const first = new File(['first'], 'first.txt', { type: 'text/plain' });
  const second = new File(['second'], 'second.pdf', { type: 'application/pdf' });
  const sources: string[] = [];
  const shared: Array<{ url: string; filename: string }> = [];
  const secure: boolean[] = [];
  const bridge = nativeBridge({
    getCapabilities: () => capabilities({ camera: true, photos: true, files: true, share: true, secureScreen: true }),
    pickPhoto: async (source) => { sources.push(source); return first; },
    pickFiles: async (multi) => { sources.push(`files:${multi}`); return [first, second]; },
    shareArtifact: async (input) => { shared.push(input); return 'shared'; },
    setSecureScreen: async (enabled) => { secure.push(enabled); },
  });
  const adapter = createNativeAdapter(target(bridge).value);
  assert.equal(await adapter.pickPhoto('camera'), first);
  assert.equal(await adapter.pickPhoto('photos'), first);
  assert.deepEqual(await adapter.pickFiles(true), [first, second]);
  assert.deepEqual(sources, ['camera', 'photos', 'files:true']);
  assert.equal(await adapter.shareArtifact({ url: 'https://app.example/files/signed', filename: 'report.pdf' }), 'shared');
  assert.deepEqual(shared, [{ url: 'https://app.example/files/signed', filename: 'report.pdf' }]);
  await adapter.setSecureScreen(true);
  await adapter.setSecureScreen(false);
  assert.deepEqual(secure, [true, false]);
});

test('native cancellation is not an error for pickers or system share', async () => {
  const cancelled = Object.assign(new Error('cancelled'), { code: 'CANCELLED' });
  const bridge = nativeBridge({
    getCapabilities: () => capabilities({ camera: true, photos: true, files: true, share: true }),
    pickPhoto: async () => { throw cancelled; },
    pickFiles: async () => { throw cancelled; },
    shareArtifact: async () => { throw cancelled; },
  });
  const adapter = createNativeAdapter(target(bridge).value);
  assert.equal(await adapter.pickPhoto('camera'), null);
  assert.deepEqual(await adapter.pickFiles(true), []);
  assert.equal(await adapter.shareArtifact({ url: 'https://app.example/files/signed', filename: 'report.pdf' }), 'cancelled');
});

test('native permission, size and unavailable failures remain typed', async () => {
  const bridge = nativeBridge({
    getCapabilities: () => capabilities({ camera: true, files: true }),
    pickPhoto: async () => { throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' }); },
    pickFiles: async () => { throw Object.assign(new Error('too large'), { code: 'TOO_LARGE' }); },
  });
  const adapter = createNativeAdapter(target(bridge).value);
  await assert.rejects(adapter.pickPhoto('camera'), (error) => (error as { code?: string }).code === 'PERMISSION_DENIED');
  await assert.rejects(adapter.pickFiles(true), (error) => (error as { code?: string }).code === 'TOO_LARGE');
  const unavailable = createNativeAdapter(target(nativeBridge()).value);
  await assert.rejects(unavailable.pickPhoto('camera'), (error) => (error as { code?: string }).code === 'UNAVAILABLE');
  await assert.rejects(unavailable.shareArtifact({ url: 'https://app.example/f', filename: 'f' }), (error) => (error as { code?: string }).code === 'UNAVAILABLE');
  await assert.rejects(unavailable.setSecureScreen(true), (error) => (error as { code?: string }).code === 'UNAVAILABLE');
});

test('triggerHaptic uses native haptics when available and Web Vibration fallback otherwise', async () => {
  const nativeStyles: string[] = [];
  const nativeTarget = target(nativeBridge({
    getCapabilities: () => capabilities({ haptics: true }),
    haptic: async (style = 'medium') => { nativeStyles.push(style); },
  }));
  const native = createNativeAdapter(nativeTarget.value);
  assert.equal(native.getCapabilities().haptics, true);
  native.triggerHaptic('prepare');
  native.triggerHaptic('ready');
  native.triggerHaptic('light');
  assert.deepEqual(nativeStyles, ['prepare', 'ready', 'light']);

  const vibrations: Array<number | number[]> = [];
  const webTarget = target();
  (webTarget.value as unknown as { navigator: { vibrate: (p: number | number[]) => boolean } }).navigator = {
    vibrate: (pattern) => {
      vibrations.push(pattern);
      return true;
    },
  };
  const web = createNativeAdapter(webTarget.value);
  web.triggerHaptic('prepare');
  assert.deepEqual(vibrations, [], 'prepare never emits an early vibration on web');
  web.triggerHaptic('ready');
  web.triggerHaptic('light');
  assert.deepEqual(vibrations, [35, 10]);
});

test('manual update checks call the native method only when supported', async () => {
  let calls = 0;
  const supported = createNativeAdapter(target(nativeBridge({
    getCapabilities: () => capabilities({ updateChecks: true }),
    checkForUpdate: async () => {
      calls += 1;
      return 'update-available';
    },
  })).value);
  assert.equal(await supported.checkForUpdate(), 'update-available');
  assert.equal(calls, 1);

  const unavailable = createNativeAdapter(target(nativeBridge()).value);
  await assert.rejects(unavailable.checkForUpdate(), (error) => (error as { code?: string }).code === 'UNAVAILABLE');
});

test('saveMedia capability defaults to false on web and reads true when the shell grants it', () => {
  const web = createNativeAdapter(target().value);
  assert.equal(web.getCapabilities().saveMedia, false);
  const native = createNativeAdapter(target(nativeBridge({
    getCapabilities: () => capabilities({ saveMedia: true }),
    saveMedia: async () => 'saved',
  })).value);
  assert.equal(native.getCapabilities().saveMedia, true);
});

test('saveMedia throws UNAVAILABLE when the bridge lacks the capability or method', async () => {
  const web = createNativeAdapter(target().value);
  await assert.rejects(
    web.saveMedia({ url: 'https://m.idbots.world/files/t', filename: 'pic.png', mime: 'image/png', kind: 'image' }),
    (error: unknown) => (error as { code?: string }).code === 'UNAVAILABLE',
  );
  const noCap = createNativeAdapter(target(nativeBridge({
    saveMedia: async () => 'saved',
  })).value);
  await assert.rejects(
    noCap.saveMedia({ url: 'https://m.idbots.world/files/t', filename: 'pic.png', mime: 'image/png', kind: 'image' }),
    (error: unknown) => (error as { code?: string }).code === 'UNAVAILABLE',
  );
});

test('saveMedia passes the input through and maps CANCELLED to cancelled', async () => {
  const seen: Array<{ url: string; filename: string; mime: string; kind: string }> = [];
  const adapter = createNativeAdapter(target(nativeBridge({
    getCapabilities: () => capabilities({ saveMedia: true }),
    saveMedia: async (input) => {
      seen.push(input);
      return 'saved';
    },
  })).value);
  const outcome = await adapter.saveMedia({ url: 'https://m.idbots.world/files/t', filename: 'clip.mp4', mime: 'video/mp4', kind: 'video' });
  assert.equal(outcome, 'saved');
  assert.deepEqual(seen, [{ url: 'https://m.idbots.world/files/t', filename: 'clip.mp4', mime: 'video/mp4', kind: 'video' }]);

  const cancelling = createNativeAdapter(target(nativeBridge({
    getCapabilities: () => capabilities({ saveMedia: true }),
    saveMedia: async () => {
      throw Object.assign(new Error('user cancelled'), { code: 'CANCELLED' });
    },
  })).value);
  assert.equal(await cancelling.saveMedia({ url: 'u', filename: 'f', mime: 'image/png', kind: 'image' }), 'cancelled');

  const failing = createNativeAdapter(target(nativeBridge({
    getCapabilities: () => capabilities({ saveMedia: true }),
    saveMedia: async () => {
      throw Object.assign(new Error('denied'), { code: 'PERMISSION_DENIED' });
    },
  })).value);
  await assert.rejects(
    failing.saveMedia({ url: 'u', filename: 'f', mime: 'image/png', kind: 'image' }),
    (error: unknown) => (error as { code?: string }).code === 'PERMISSION_DENIED',
  );
});

test('location methods stay behind the native capability and pass options through cleanly', async () => {
  const web = createNativeAdapter(target().value);
  assert.equal(web.getCapabilities().location, false);
  assert.equal(await web.getLocationPermission(), 'unavailable');
  await assert.rejects(
    web.getCurrentLocation({ precise: true }),
    (error: unknown) => (error as { code?: string }).code === 'UNAVAILABLE',
  );
  await assert.rejects(
    web.openLocationSettings(),
    (error: unknown) => (error as { code?: string }).code === 'UNAVAILABLE',
  );

  const seenOptions: Array<{ precise?: boolean; promptIfNeeded?: boolean; timeoutMs?: number } | undefined> = [];
  let settingsOpened = 0;
  const native = createNativeAdapter(target(nativeBridge({
    getCapabilities: () => capabilities({ location: true }),
    getLocationPermission: async () => 'granted',
    getCurrentLocation: async (options) => {
      seenOptions.push(options);
      return {
        latitude: 22.5431,
        longitude: 114.0579,
        accuracyMeters: 25,
        capturedAt: 1700000000000,
      };
    },
    openLocationSettings: async () => {
      settingsOpened += 1;
    },
  })).value);

  assert.equal(native.getCapabilities().location, true);
  assert.equal(await native.getLocationPermission(), 'granted');
  const fix = await native.getCurrentLocation({ precise: false, promptIfNeeded: true, timeoutMs: 10_000 });
  assert.deepEqual(fix, {
    latitude: 22.5431,
    longitude: 114.0579,
    accuracyMeters: 25,
    capturedAt: 1700000000000,
  });
  assert.deepEqual(seenOptions, [{ precise: false, promptIfNeeded: true, timeoutMs: 10_000 }]);
  await native.openLocationSettings();
  assert.equal(settingsOpened, 1);
});


test('the push provider falls back to the platform for older native shells', () => {
  assert.equal(createNativeAdapter(target(nativeBridge({
    bootstrap: { phase: 'document-start', origin: 'https://app.idbots.world', platform: 'ios' },
    getCapabilities: () => capabilities({ pushNotifications: true }),
  })).value).getPushProvider(), 'apns');
  assert.equal(createNativeAdapter(target(nativeBridge({
    getCapabilities: () => capabilities({ pushNotifications: true }),
  })).value).getPushProvider(), 'fcm');
  assert.equal(createNativeAdapter(target().value).getPushProvider(), null);
});
