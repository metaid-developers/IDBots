interface MobileNativeCapabilities {
  camera: boolean;
  photos: boolean;
  files: boolean;
  share: boolean;
  appState: boolean;
  backButton: boolean;
  externalUrls: boolean;
  secureScreen: boolean;
  updateChecks: boolean;
  pushNotifications: boolean;
  haptics?: boolean;
  saveMedia?: boolean;
  location?: boolean;
  videoFullscreen?: boolean;
}

type MobileNativeLocationPermission = 'granted' | 'denied' | 'prompt' | 'unavailable';

interface MobileNativeLocationFix {
  latitude: number;
  longitude: number;
  accuracyMeters?: number;
  capturedAt: number;
}

interface MobileNativeLocationOptions {
  precise?: boolean;
  promptIfNeeded?: boolean;
  timeoutMs?: number;
}

interface IdbotsNativeListenerHandle {
  remove(): Promise<void>;
}

interface IdbotsNativeAppPlugin {
  addListener?(
    eventName: 'appStateChange' | 'backButton',
    listener: (event: { isActive?: boolean; canGoBack?: boolean }) => void,
  ): Promise<IdbotsNativeListenerHandle>;
  exitApp?(): Promise<void>;
}

type MobileNativePhotoSource = 'camera' | 'photos';
type MobileNativeHapticStyle = 'prepare' | 'ready' | 'light' | 'medium' | 'heavy';
type MobileNativeVideoOrientation = 'landscape' | 'portrait' | 'auto';

interface IdbotsNativeBridge {
  readonly nativeBridgeVersion: 1;
  readonly appVersion?: string;
  readonly appVersionCode?: number;
  readonly bootstrap: {
    readonly phase: 'document-start';
    readonly origin: string;
    readonly platform: 'android' | 'ios';
  };
  readonly pushProvider?: 'apns' | 'fcm' | 'jpush';
  getCapabilities(): MobileNativeCapabilities;
  pickPhoto?(source: MobileNativePhotoSource): Promise<File | null>;
  pickFiles?(multi: boolean): Promise<File[]>;
  shareArtifact?(input: { url: string; filename: string }): Promise<'shared' | 'cancelled'>;
  saveMedia?(input: { url: string; filename: string; mime: string; kind: 'image' | 'video' | 'audio' }): Promise<'saved' | 'shared' | 'cancelled'>;
  setSecureScreen?(enabled: boolean): Promise<void>;
  haptic?(style?: MobileNativeHapticStyle): Promise<void>;
  openExternal?(url: string): Promise<void>;
  checkForUpdate?(): Promise<'update-available' | 'up-to-date' | 'check-failed'>;
  onAppStateChange?(callback: (active: boolean) => void): () => void;
  onBackButton?(callback: () => boolean): () => void;
  getPushPermission?(): Promise<'granted' | 'denied' | 'prompt'>;
  requestPushPermission?(): Promise<'granted' | 'denied' | 'prompt'>;
  registerForPush?(): Promise<string>;
  onPushNotificationOpen?(callback: (eventId: string) => void): () => void;
  openNotificationSettings?(): Promise<void>;
  getLocationPermission?(): Promise<MobileNativeLocationPermission>;
  getCurrentLocation?(options?: MobileNativeLocationOptions): Promise<MobileNativeLocationFix>;
  openLocationSettings?(): Promise<void>;
  prepareVideoFullscreen?(orientation: MobileNativeVideoOrientation): Promise<boolean>;
}

interface IdbotsNativeProof {
  readonly phase: 'before-react';
  readonly origin: string;
  readonly platform: 'android' | 'ios';
  readonly nativeBridgeVersion: 1;
  readonly confirmedAtMs: number;
}

declare global {
  interface Window {
    Capacitor?: {
      isNativePlatform?: () => boolean;
      Plugins?: {
        App?: IdbotsNativeAppPlugin;
      };
    };
    idbotsNative?: IdbotsNativeBridge;
    idbotsNativeProof?: IdbotsNativeProof;
    idbotsNativeBootstrapError?: string;
  }
}

export type {
  IdbotsNativeAppPlugin,
  IdbotsNativeBridge,
  IdbotsNativeListenerHandle,
  IdbotsNativeProof,
  MobileNativeCapabilities,
  MobileNativeHapticStyle,
  MobileNativeLocationFix,
  MobileNativeLocationOptions,
  MobileNativeLocationPermission,
  MobileNativePhotoSource,
  MobileNativeVideoOrientation,
};
