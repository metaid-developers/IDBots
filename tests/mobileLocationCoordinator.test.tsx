import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createMobileLocationCoordinator } from '../src/mobile/app/services/mobileLocation.ts';
import type {
  MobileLocationPublicStatus,
  MobileLocationRequestPayload,
  MobileLocationResponsePayload,
  MobileLocationUpdatePayload,
} from '../src/mobile/bridge/types.ts';
import type { MobileNativeLocationPermission } from '../src/mobile/native/idbotsNative.ts';
import { GeneralPage } from '../src/mobile/app/screens/me/GeneralPage.tsx';
import { mobileI18n } from '../src/mobile/i18n.ts';

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, v); },
  };
}

function createFakeElectron() {
  const updates: MobileLocationUpdatePayload[] = [];
  const responses: MobileLocationResponsePayload[] = [];
  let onRequestCb: ((req: MobileLocationRequestPayload) => void) | null = null;
  let serverStatus: MobileLocationPublicStatus = {
    enabled: true,
    permission: 'prompt',
    source: 'none',
    hasDeviceFix: false,
    hasIpFallback: true,
    resolvedPlace: null,
    timeZone: null,
    capturedAt: null,
    updatedAt: null,
  };

  const electron = {
    mobile: {
      updateLocation: async (payload: MobileLocationUpdatePayload) => {
        updates.push(payload);
        const hasFix = typeof payload.latitude === 'number' && typeof payload.longitude === 'number';
        serverStatus = {
          ...serverStatus,
          enabled: payload.enabled ?? serverStatus.enabled,
          permission: payload.permission ?? serverStatus.permission,
          source: hasFix ? (payload.source === 'native' ? 'native' : 'web') : (serverStatus.hasIpFallback ? 'ip' : 'none'),
          hasDeviceFix: payload.enabled === false ? false : (hasFix || serverStatus.hasDeviceFix),
          resolvedPlace: payload.enabled === false ? null : (hasFix ? {
            country: '中国',
            region: '上海市',
            city: '上海市',
            district: '徐汇区',
            latitude: payload.latitude!,
            longitude: payload.longitude!,
            provider: 'bigdatacloud',
          } : serverStatus.resolvedPlace),
          timeZone: payload.timeZone ?? serverStatus.timeZone,
          capturedAt: payload.enabled === false ? null : (payload.capturedAt ?? serverStatus.capturedAt),
          updatedAt: Date.now(),
        };
        return { success: true, status: serverStatus };
      },
      getLocationStatus: async () => ({ success: true, status: serverStatus }),
      respondLocationRequest: async (payload: MobileLocationResponsePayload) => {
        responses.push(payload);
        if (payload.ok && typeof payload.latitude === 'number') {
          serverStatus = {
            ...serverStatus,
            permission: 'granted',
            source: payload.source === 'native' ? 'native' : 'web',
            hasDeviceFix: true,
            resolvedPlace: {
              country: '中国',
              region: '广东省',
              city: '深圳市',
              district: '南山区',
              latitude: payload.latitude,
              longitude: payload.longitude!,
              provider: 'bigdatacloud',
            },
            capturedAt: payload.capturedAt ?? Date.now(),
            updatedAt: Date.now(),
          };
        } else if (payload.permission) {
          serverStatus = { ...serverStatus, permission: payload.permission };
        }
        return { success: true, status: serverStatus };
      },
      onLocationRequest: (cb: (req: MobileLocationRequestPayload) => void) => {
        onRequestCb = cb;
        return () => { onRequestCb = null; };
      },
    },
  };

  return {
    electron,
    updates,
    responses,
    triggerRequest: (req: MobileLocationRequestPayload) => onRequestCb?.(req),
  };
}

test('native coordinator never prompts on cold start when permission is prompt, but still syncs timezone', async () => {
  let nativeLocCalls = 0;
  const fake = createFakeElectron();
  const coordinator = createMobileLocationCoordinator({
    adapter: {
      isNative: true,
      getCapabilities: () => ({
        camera: false, photos: false, files: false, share: false, saveMedia: false,
        appState: true, backButton: true, externalUrls: true, secureScreen: false,
        updateChecks: false, pushNotifications: false, haptics: false, location: true,
      }),
      getLocationPermission: async () => 'prompt',
      getCurrentLocation: async () => {
        nativeLocCalls += 1;
        return { latitude: 31.2, longitude: 121.4, capturedAt: 1700000000000 };
      },
      openLocationSettings: async () => undefined,
      onAppStateChange: () => () => undefined,
    },
    getElectron: () => fake.electron,
    storage: createMemoryStorage(),
    getTimeZone: () => 'Asia/Shanghai',
  });

  await coordinator.syncIfNeeded({ force: true });
  assert.equal(nativeLocCalls, 0, 'cold start must not invoke OS location prompt');
  assert.equal(fake.updates.length, 1);
  assert.equal(fake.updates[0].permission, 'prompt');
  assert.equal(fake.updates[0].timeZone, 'Asia/Shanghai');
  assert.equal(fake.updates[0].source, 'none');
});

test('native coordinator silently refreshes when permission is already granted and handles on-demand pull', async () => {
  let permission: MobileNativeLocationPermission = 'prompt';
  const locOptions: Array<{ precise?: boolean; promptIfNeeded?: boolean }> = [];
  const fake = createFakeElectron();
  let clock = 1_700_000_000_000;

  const coordinator = createMobileLocationCoordinator({
    adapter: {
      isNative: true,
      getCapabilities: () => ({
        camera: false, photos: false, files: false, share: false, saveMedia: false,
        appState: true, backButton: true, externalUrls: true, secureScreen: false,
        updateChecks: false, pushNotifications: false, haptics: false, location: true,
      }),
      getLocationPermission: async () => permission,
      getCurrentLocation: async (opts) => {
        locOptions.push({ precise: opts?.precise, promptIfNeeded: opts?.promptIfNeeded });
        permission = 'granted';
        return { latitude: 22.533, longitude: 113.936, accuracyMeters: 12, capturedAt: clock };
      },
      openLocationSettings: async () => undefined,
      onAppStateChange: () => () => undefined,
    },
    getElectron: () => fake.electron,
    storage: createMemoryStorage(),
    getTimeZone: () => 'Asia/Shanghai',
    now: () => clock,
  });

  const stop = coordinator.start();
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(locOptions.length, 0);

  // Bot calls get_host_location -> server sends mobile:location:request -> phone prompts on demand.
  fake.triggerRequest({ requestId: 'req-1', granularity: 'coarse', reason: 'agent_tool' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(locOptions.length, 1);
  assert.deepEqual(locOptions[0], { precise: false, promptIfNeeded: true });
  assert.equal(fake.responses.length, 1);
  assert.equal(fake.responses[0].requestId, 'req-1');
  assert.equal(fake.responses[0].ok, true);
  assert.equal(fake.responses[0].source, 'native');
  assert.equal(coordinator.getSnapshot().resolvedPlace?.city, '深圳市');

  // After 20 minutes, silent refresh acquires without prompting.
  clock += 20 * 60 * 1000;
  await coordinator.syncIfNeeded();
  assert.equal(locOptions.length, 2);
  assert.deepEqual(locOptions[1], { precise: false, promptIfNeeded: false });
  stop();
});

test('web/PWA fallback uses navigator.geolocation when native location capability is unavailable', async () => {
  let geoCalls = 0;
  const fake = createFakeElectron();
  const coordinator = createMobileLocationCoordinator({
    adapter: {
      isNative: false,
      getCapabilities: () => ({
        camera: false, photos: false, files: false, share: false, saveMedia: false,
        appState: false, backButton: false, externalUrls: false, secureScreen: false,
        updateChecks: false, pushNotifications: false, haptics: false, location: false,
      }),
      getLocationPermission: async () => 'unavailable',
      getCurrentLocation: async () => { throw new Error('should not call native'); },
      openLocationSettings: async () => undefined,
      onAppStateChange: () => () => undefined,
    },
    getElectron: () => fake.electron,
    geolocation: {
      getCurrentPosition: (success) => {
        geoCalls += 1;
        success({
          coords: {
            latitude: 31.188,
            longitude: 121.436,
            accuracy: 45,
            altitude: null,
            altitudeAccuracy: null,
            heading: null,
            speed: null,
            toJSON: () => ({}),
          },
          timestamp: 1700000000000,
          toJSON: () => ({}),
        } as GeolocationPosition);
      },
    },
    queryWebPermission: async () => 'granted',
    storage: createMemoryStorage(),
    getTimeZone: () => 'Asia/Shanghai',
  });

  await coordinator.syncIfNeeded({ force: true });
  assert.equal(geoCalls, 1);
  assert.equal(fake.updates.at(-1)?.source, 'web');
  assert.equal(coordinator.getSnapshot().resolvedPlace?.city, '上海市');

  // Turning off location access clears fix and declines subsequent on-demand requests.
  await coordinator.setEnabled(false);
  assert.equal(coordinator.getSnapshot().enabled, false);
  assert.equal(coordinator.getSnapshot().hasDeviceFix, false);

  await coordinator.handleLocationRequest({ requestId: 'req-off', granularity: 'coarse', reason: 'agent_tool' });
  assert.equal(fake.responses.at(-1)?.ok, false);
  assert.equal(fake.responses.at(-1)?.reason, 'disabled');
});

test('GeneralPage SSR renders the Location Access panel in both English and Chinese', () => {
  mobileI18n.setLanguage('en');
  const enHtml = renderToStaticMarkup(React.createElement(GeneralPage, { onBack: () => undefined }));
  assert.match(enHtml, /data-testid="general-location-panel"/);
  assert.match(enHtml, /data-testid="location-enabled-switch"/);
  assert.match(enHtml, /data-testid="location-refresh-button"/);
  assert.match(enHtml, /Location Access/);

  mobileI18n.setLanguage('zh');
  const zhHtml = renderToStaticMarkup(React.createElement(GeneralPage, { onBack: () => undefined }));
  assert.match(zhHtml, /data-testid="general-location-panel"/);
  assert.match(zhHtml, /data-testid="location-enabled-switch"/);
  assert.match(zhHtml, /位置服务/);
  mobileI18n.setLanguage('en');
});
