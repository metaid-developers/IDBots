(() => {
  const remoteOrigin = __IDBOTS_REMOTE_ORIGIN_JSON__;
  const platform = __IDBOTS_PLATFORM_JSON__;
  const appVersion = __IDBOTS_APP_VERSION_JSON__;
  const appVersionCode = __IDBOTS_APP_VERSION_CODE_JSON__;
  if (window.top !== window || window.location.origin !== remoteOrigin) return;

  if (!window.idbotsMobile) {
    window.idbotsMobile = { isMobile: true, os: platform, shell: 'capacitor' };
  }

  const appPlugin = () => window.Capacitor?.Plugins?.App;
  const keyboardPlugin = () => window.Capacitor?.Plugins?.Keyboard;
  const nativeBackPlugin = () => window.Capacitor?.Plugins?.NativeBack;
  const nativeCapabilitiesPlugin = () => window.Capacitor?.Plugins?.NativeCapabilities;
  const hasNativeMethod = (name) => typeof nativeCapabilitiesPlugin()?.[name] === 'function';
  const nativeFailure = (message, code) => {
    const error = new Error(message);
    error.code = code;
    return error;
  };
  const MAX_NATIVE_FILE_BYTES = 25 * 1024 * 1024;
  const NATIVE_FILE_CHUNK_BYTES = 256 * 1024;
  const decodeBase64 = (value) => {
    const binary = atob(value || '');
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  };
  const readNativeFile = async (descriptor) => {
    if (!descriptor || typeof descriptor.uri !== 'string' || !hasNativeMethod('readFile')) {
      throw nativeFailure('Native file reading is unavailable', 'UNAVAILABLE');
    }
    if (Number.isFinite(descriptor.size) && descriptor.size > MAX_NATIVE_FILE_BYTES) {
      throw nativeFailure('File exceeds the 25 MB limit', 'TOO_LARGE');
    }
    const readChunk = (offset) => nativeCapabilitiesPlugin().readFile({
      uri: descriptor.uri,
      temporary: descriptor.temporary === true,
      offset,
      length: NATIVE_FILE_CHUNK_BYTES,
    });
    let payload = await readChunk(0);
    if (payload?.chunked !== true) {
      const bytes = decodeBase64(payload.data);
      return new File([bytes], payload.name || descriptor.name || 'file', {
        type: payload.mime || descriptor.mime || 'application/octet-stream',
        lastModified: Date.now(),
      });
    }
    const declaredSize = Number.isFinite(descriptor.size) && descriptor.size >= 0
      ? descriptor.size
      : (Number.isFinite(payload.size) && payload.size >= 0 ? payload.size : null);
    const bytes = declaredSize === null || declaredSize === 0 ? null : new Uint8Array(declaredSize);
    const parts = [];
    let offset = 0;
    while (true) {
      if (payload.offset !== undefined && Number(payload.offset) !== offset) {
        throw nativeFailure('Native file chunk offset mismatch', 'NATIVE_FAILED');
      }
      const chunk = decodeBase64(payload.data);
      if (offset + chunk.length > MAX_NATIVE_FILE_BYTES || (bytes && offset + chunk.length > bytes.length)) {
        throw nativeFailure('File exceeds the 25 MB limit', 'TOO_LARGE');
      }
      if (bytes) bytes.set(chunk, offset);
      else parts.push(chunk);
      offset += chunk.length;
      if (payload.end === true) break;
      if (chunk.length === 0) throw nativeFailure('Native file reading made no progress', 'NATIVE_FAILED');
      payload = await readChunk(offset);
      if (payload?.chunked !== true) throw nativeFailure('Native file chunking is unavailable', 'NATIVE_FAILED');
    }
    let content = bytes;
    if (!content) {
      content = new Uint8Array(offset);
      let position = 0;
      for (const part of parts) {
        content.set(part, position);
        position += part.length;
      }
    }
    return new File([content], payload.name || descriptor.name || 'file', {
      type: payload.mime || descriptor.mime || 'application/octet-stream',
      lastModified: Date.now(),
    });
  };
  const configuredPushProvider = __IDBOTS_PUSH_PROVIDER_JSON__;
  const pushPlugin = () => configuredPushProvider === 'jpush'
    ? window.Capacitor?.Plugins?.NativePush
    : window.Capacitor?.Plugins?.PushNotifications;
  const hasPush = () => typeof pushPlugin()?.register === 'function' && typeof pushPlugin()?.addListener === 'function';
  const addPluginListener = (plugin, eventName, listener) => {
    if (typeof plugin?.addListener !== 'function') return noop;
    let active = true;
    let handle = null;
    try {
      Promise.resolve(plugin.addListener(eventName, listener)).then((registration) => {
        if (!active) {
          void registration.remove().catch(noop);
          return;
        }
        handle = registration;
      }).catch(noop);
    } catch {
      return noop;
    }
    return () => {
      active = false;
      if (handle) void handle.remove().catch(noop);
    };
  };
  const hasAppListeners = () => typeof appPlugin()?.addListener === 'function';
  const exitAndroidApp = () => {
    const plugin = nativeBackPlugin();
    if (typeof plugin?.exitApp !== 'function') return false;
    void Promise.resolve(plugin.exitApp()).catch(noop);
    return true;
  };
  const noop = () => {};
  if (platform === 'ios' && typeof keyboardPlugin()?.setAccessoryBarVisible === 'function') {
    void Promise.resolve(keyboardPlugin().setAccessoryBarVisible({ isVisible: false })).catch(noop);
  }
  const addAppListener = (eventName, listener) => {
    const plugin = appPlugin();
    if (typeof plugin?.addListener !== 'function') return noop;
    let active = true;
    let handle = null;
    try {
      Promise.resolve(plugin.addListener(eventName, listener)).then((registration) => {
        if (!active) {
          void registration.remove().catch(noop);
          return;
        }
        handle = registration;
      }).catch(noop);
    } catch {
      return noop;
    }
    return () => {
      active = false;
      if (handle) void handle.remove().catch(noop);
    };
  };
  let pushRegistration = null;
  let latestPushToken = null;
  let latestPushError = null;
  if (hasPush()) {
    addPluginListener(pushPlugin(), 'registration', (event) => {
      latestPushToken = typeof event?.value === 'string' ? event.value : null;
    });
    addPluginListener(pushPlugin(), 'registrationError', () => {
      latestPushError = nativeFailure('Push registration failed', 'UNAVAILABLE');
    });
  }
  const approvedExternalUrl = (value) => {
    const parsed = new URL(value.trim());
    const allowed = parsed.protocol === 'http:' || parsed.protocol === 'https:' || (platform !== 'ios' && parsed.protocol === 'alipays:');
    if (!allowed || !parsed.host || parsed.username || parsed.password) throw new Error('External URL is not allowed');
    return value.trim();
  };
  const isProductRootRoute = () => ['/', '/app', '/app/', '/login', '/login/'].includes(window.location.pathname);
  const bridge = Object.freeze({
    nativeBridgeVersion: 1,
    appVersion,
    appVersionCode,
    bootstrap: Object.freeze({ phase: 'document-start', origin: remoteOrigin, platform }),
    pushProvider: __IDBOTS_PUSH_PROVIDER_JSON__,
    getCapabilities: () => ({
      camera: hasNativeMethod('pickPhoto'),
      photos: hasNativeMethod('pickPhoto'),
      files: hasNativeMethod('pickFiles') && hasNativeMethod('readFile'),
      share: hasNativeMethod('shareArtifact'),
      saveMedia: hasNativeMethod('saveMedia'),
      appState: hasAppListeners(),
      backButton: platform === 'android' && hasAppListeners(),
      externalUrls: true,
      secureScreen: hasNativeMethod('setSecureScreen'),
      updateChecks: hasNativeMethod('checkForUpdate'),
      pushNotifications: hasPush(),
      haptics: hasNativeMethod('haptic'),
      location: hasNativeMethod('getCurrentLocation') && hasNativeMethod('getLocationPermission'),
      // WKWebView presents video fullscreen itself; Android needs the shell's fullscreen host.
      videoFullscreen: platform === 'ios' || hasNativeMethod('prepareVideoFullscreen'),
    }),
    pickPhoto: async (source = 'photos') => {
      if (!hasNativeMethod('pickPhoto')) throw nativeFailure('Native photo selection is unavailable', 'UNAVAILABLE');
      const result = await nativeCapabilitiesPlugin().pickPhoto({ source });
      return result?.file ? readNativeFile(result.file) : null;
    },
    pickFiles: async (multi = true) => {
      if (!hasNativeMethod('pickFiles') || !hasNativeMethod('readFile')) {
        throw nativeFailure('Native file selection is unavailable', 'UNAVAILABLE');
      }
      const result = await nativeCapabilitiesPlugin().pickFiles({ allowMultiple: multi === true });
      const descriptors = Array.isArray(result?.files) ? result.files : [];
      const files = [];
      for (const descriptor of descriptors) files.push(await readNativeFile(descriptor));
      return files;
    },
    shareArtifact: async ({ url, filename }) => {
      if (!hasNativeMethod('shareArtifact')) throw nativeFailure('Native sharing is unavailable', 'UNAVAILABLE');
      const parsed = new URL(String(url).trim());
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || !parsed.host || parsed.username || parsed.password) {
        throw nativeFailure('Only HTTP(S) artifact URLs can be shared', 'NATIVE_FAILED');
      }
      const result = await nativeCapabilitiesPlugin().shareArtifact({ url: parsed.toString(), filename });
      return result?.result === 'cancelled' ? 'cancelled' : 'shared';
    },
    saveMedia: async ({ url, filename, mime, kind } = {}) => {
      if (!hasNativeMethod('saveMedia')) throw nativeFailure('Native media save is unavailable', 'UNAVAILABLE');
      const parsed = new URL(String(url ?? '').trim());
      const validKind = kind === 'image' || kind === 'video' || kind === 'audio';
      if (
        parsed.protocol !== 'https:' ||
        parsed.origin !== remoteOrigin ||
        !parsed.pathname.startsWith('/files/') ||
        parsed.username ||
        parsed.password
      ) {
        throw nativeFailure('Only same-origin signed media URLs can be saved', 'NATIVE_FAILED');
      }
      if (!validKind) throw nativeFailure('Only image, video and audio media can be saved', 'NATIVE_FAILED');
      const safeName = String(filename ?? '').trim().slice(0, 120) || 'media';
      const safeMime = String(mime ?? '').trim();
      const result = await nativeCapabilitiesPlugin().saveMedia({ url: parsed.toString(), filename: safeName, mime: safeMime, kind });
      return result?.result === 'saved' || result?.result === 'shared' || result?.result === 'cancelled' ? result.result : 'saved';
    },
    setSecureScreen: async (enabled) => {
      if (!hasNativeMethod('setSecureScreen')) throw nativeFailure('Secure screen is unavailable', 'UNAVAILABLE');
      await nativeCapabilitiesPlugin().setSecureScreen({ enabled: enabled === true });
    },
    haptic: async (style = 'medium') => {
      if (!hasNativeMethod('haptic')) throw nativeFailure('Native haptics are unavailable', 'UNAVAILABLE');
      const normalized = typeof style === 'string' && style.length > 0 ? style : 'medium';
      await nativeCapabilitiesPlugin().haptic({ style: normalized });
    },
    openExternal: async (value) => {
      const url = approvedExternalUrl(value);
      window.location.assign(url);
    },
    checkForUpdate: async () => {
      if (!hasNativeMethod('checkForUpdate')) throw nativeFailure('Manual update checks are unavailable', 'UNAVAILABLE');
      const result = await nativeCapabilitiesPlugin().checkForUpdate();
      return result?.status || 'check-failed';
    },
    getPushPermission: async () => {
      if (!hasPush()) throw nativeFailure('Push notifications are unavailable', 'UNAVAILABLE');
      const result = await pushPlugin().checkPermissions();
      return result?.receive || 'prompt';
    },
    requestPushPermission: async () => {
      if (!hasPush()) throw nativeFailure('Push notifications are unavailable', 'UNAVAILABLE');
      const result = await pushPlugin().requestPermissions();
      return result?.receive || 'denied';
    },
    registerForPush: async () => {
      if (!hasPush()) throw nativeFailure('Push notifications are unavailable', 'UNAVAILABLE');
      if (pushRegistration) return pushRegistration;
      latestPushToken = null;
      latestPushError = null;
      pushRegistration = new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          pushRegistration = null;
          reject(nativeFailure('Push registration timed out', 'UNAVAILABLE'));
        }, 15000);
        const offToken = addPluginListener(pushPlugin(), 'registration', (event) => {
          const token = typeof event?.value === 'string' ? event.value : latestPushToken;
          if (!token) return;
          clearTimeout(timeout);
          offToken();
          offError();
          pushRegistration = null;
          resolve(token);
        });
        const offError = addPluginListener(pushPlugin(), 'registrationError', () => {
          clearTimeout(timeout);
          offToken();
          offError();
          pushRegistration = null;
          reject(latestPushError || nativeFailure('Push registration failed', 'UNAVAILABLE'));
        });
        Promise.resolve(pushPlugin().register()).catch(() => {
          clearTimeout(timeout);
          offToken();
          offError();
          pushRegistration = null;
          reject(nativeFailure('Push registration failed', 'UNAVAILABLE'));
        });
      });
      return pushRegistration;
    },
    onPushNotificationOpen: (callback) => {
      if (!hasPush()) return noop;
      return addPluginListener(pushPlugin(), 'pushNotificationActionPerformed', (event) => {
        const eventId = event?.notification?.data?.eventId;
        if (typeof eventId === 'string' && eventId.length > 0 && eventId.length <= 200) callback(eventId);
      });
    },
    openNotificationSettings: async () => {
      if (!hasNativeMethod('openNotificationSettings')) throw nativeFailure('System notification settings are unavailable', 'UNAVAILABLE');
      await nativeCapabilitiesPlugin().openNotificationSettings();
    },
    getLocationPermission: async () => {
      if (!hasNativeMethod('getLocationPermission')) return 'unavailable';
      const result = await nativeCapabilitiesPlugin().getLocationPermission();
      const status = result?.status;
      return status === 'granted' || status === 'denied' || status === 'prompt' ? status : 'unavailable';
    },
    getCurrentLocation: async (options = {}) => {
      if (!hasNativeMethod('getCurrentLocation')) throw nativeFailure('Native geolocation is unavailable', 'UNAVAILABLE');
      const precise = options?.precise === true;
      const promptIfNeeded = options?.promptIfNeeded !== false;
      const rawTimeout = Number(options?.timeoutMs);
      const timeoutMs = Number.isFinite(rawTimeout) ? Math.max(3000, Math.min(30000, Math.round(rawTimeout))) : 15000;
      const result = await nativeCapabilitiesPlugin().getCurrentLocation({ precise, promptIfNeeded, timeoutMs });
      const latitude = Number(result?.latitude);
      const longitude = Number(result?.longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
        throw nativeFailure('Native geolocation returned invalid coordinates', 'NATIVE_FAILED');
      }
      const accuracyRaw = Number(result?.accuracyMeters);
      const capturedRaw = Number(result?.capturedAt);
      return {
        latitude,
        longitude,
        ...(Number.isFinite(accuracyRaw) && accuracyRaw >= 0 ? { accuracyMeters: accuracyRaw } : {}),
        capturedAt: Number.isFinite(capturedRaw) && capturedRaw > 0 ? Math.round(capturedRaw) : Date.now(),
      };
    },
    openLocationSettings: async () => {
      if (!hasNativeMethod('openLocationSettings')) throw nativeFailure('System location settings are unavailable', 'UNAVAILABLE');
      await nativeCapabilitiesPlugin().openLocationSettings();
    },
    // Orientation hint for the next video fullscreen; iOS presents fullscreen itself.
    prepareVideoFullscreen: async (orientation) => {
      if (!hasNativeMethod('prepareVideoFullscreen')) return false;
      const normalized = orientation === 'landscape' || orientation === 'portrait' ? orientation : 'auto';
      const result = await nativeCapabilitiesPlugin().prepareVideoFullscreen({ orientation: normalized });
      return result?.prepared === true;
    },
    onAppStateChange: (callback) => addAppListener('appStateChange', (event) => {
      callback(event?.isActive === true);
    }),
    onBackButton: (callback) => {
      if (platform !== 'android') return noop;
      return addAppListener('backButton', (event) => {
        let handled = false;
        try {
          handled = callback() === true;
        } catch {
          handled = false;
        }
        if (handled) return;
        if (event?.canGoBack && !isProductRootRoute() && typeof window.history?.back === 'function') {
          window.history.back();
          return;
        }
        if (exitAndroidApp()) return;
        const plugin = appPlugin();
        if (typeof plugin?.exitApp === 'function') void plugin.exitApp().catch(noop);
      });
    },
  });
  Object.defineProperty(window, 'idbotsNative', {
    value: bridge,
    enumerable: true,
    configurable: false,
    writable: false,
  });
})();
