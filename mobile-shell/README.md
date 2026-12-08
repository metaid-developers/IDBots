# IDBots Native Mobile Shell — NS2

This package contains the Android and iOS Capacitor shells for the deployed IDBots PWA. It is an independent pnpm package: the repository root `postinstall` does not install it, and Electron does not package it.

NS0 provides the native foundation, NS1 adds lifecycle and navigation integration, and NS2 adds system media and sharing capabilities:

- staging and production remote-PWA flavors;
- exact-origin privileged navigation and system handoff for approved external links and Alipay;
- a bundled bilingual offline/error page with retry;
- a versioned native bootstrap installed at document start, before React use;
- a typed local adapter with browser/PWA and per-capability fallbacks;
- native app-state recovery through the existing reconnect/read-only-resync flow;
- Android Back through current sheets, drawers, recharge state, and tabs without a second history;
- camera, photo-library, and multi-document selection into the existing upload pipeline;
- native system artifact sharing with current signed URLs and existing web fallbacks;
- Android secure screenshots and iOS opaque background/app-switcher masking;
- automatic and manual Android APK update checks, direct background downloads, integrity/signature verification, and guided installation;
- keyboard, safe-area, theme, and iOS-native recharge policy integration;
- focused static, adapter, lifecycle, navigation, origin-policy, build, and WebView evidence.

Push notifications, TestFlight, and public store rollout are intentionally not implemented. Physical-device and real-service acceptance is a separate gate, not implied by debug builds. Android release signing uses the owner-held identity documented in `SIGNING.md`.

## Architecture

Normal use loads `https://staging.idbots.world/` or `https://app.idbots.world/` in the privileged WebView. Existing PWA `fetch`, WebSocket, HttpOnly cookie, and `window.electron`/C2 paths remain unchanged. The shell has no native API client, Agent, LLM, wallet, chain, memory, skill, session, or task implementation.

The bundled `www/` directory contains only the offline/error experience. It is not a cached PWA and has no service worker or offline Agent execution.

The shell installs `window.idbotsNative` at document start on the exact remote origin. The PWA entry guard in `src/mobile/native/` validates its version, origin, platform, phase, and capabilities before React mounts. `window.idbotsMobile` remains a separate client-fact surface. External pages leave the privileged WebView and do not receive the native surface.

## Toolchain

Verified NS0/NS1 toolchain versions:

| Component | Version / requirement |
|---|---|
| Node.js | `>=24 <27` (verified with 26.7.0) |
| pnpm | 11.24.0 |
| Capacitor core / CLI / Android / iOS | 8.5.3 |
| `@capacitor/app` | 8.1.2 |
| Android JDK | 21 |
| Android Gradle Plugin | 8.13.0 |
| Gradle | 8.14.3 |
| AndroidX WebKit | 1.14.0 |
| Android compile / target SDK | 36 |
| Android minimum SDK | 26 (Android 8) |
| Xcode | 26.0 or later (verified with 27.1) |
| CocoaPods | 1.16.x |
| iOS deployment target | 15.0 or later |

Install this package explicitly:

```bash
cd mobile-shell
pnpm install --frozen-lockfile
```

Set `JAVA_HOME` to a JDK 21 installation and `ANDROID_HOME` (or `ANDROID_SDK_ROOT`) to the Android SDK. Android builds use `mobile-shell/.tooling/gradle` as `GRADLE_USER_HOME`, keeping generated caches inside this package. The build script also recognizes the optional local JDK at `.tooling/jdk-home/Home`; `.tooling/` is ignored and never committed.

If the host uses an HTTP(S) proxy, Java does not necessarily inherit the desktop setting. Supply standard non-secret Java proxy properties through `JAVA_TOOL_OPTIONS` and `GRADLE_OPTS`, for example `-Dhttps.proxyHost=<host> -Dhttps.proxyPort=<port>`. Do not place proxy credentials in this repository or delivery notes.

CocoaPods commands require UTF-8 locale settings. The iOS build script supplies `LANG=en_US.UTF-8` and `LC_ALL=en_US.UTF-8`.

## System notifications

The Android shell includes the typed push adapter, Android 13+ permission flow, Work / Action required / Reports / System channels, and event-only notification taps. Permission is requested only from an explicit enable action; the notification inbox works without it. Installation IDs are not credentials and provider tokens are never stored in localStorage.

A working FCM installation needs both the control-plane FCM configuration and the matching local `android/app/google-services.json`. That file is not committed. `CP_PUSH_PROVIDER=disabled` is the safe default and does not pretend that a notification was delivered. `fake` is limited to localhost/staging automated tests.

Android can alternatively use JPush (极光) for mainland-China devices. The build is intentionally inert without credentials: pass `JPUSH_APPKEY` (and optionally `JPUSH_CHANNEL`, default `official`) either as Gradle properties (`./gradlew -PJPUSH_APPKEY=...`) or environment variables. The app key is not the Master Secret; the Master Secret belongs only to the control plane and must never be committed or placed in the shell. Without `JPUSH_APPKEY`, the APK still builds and the bridge keeps reporting `pushProvider: 'fcm'`; with it, the bootstrap reports `pushProvider: 'jpush'`. JPush collection is privacy-gated: the shell does not call `JCollectionAuth.setAuth(context, true)` or initialize JPush until the explicit enable-notifications action has recorded user consent.

Vendor-channel integration is build-time optional and never required for the base build: Xiaomi uses `JPUSH_XIAOMI_APPID`/`JPUSH_XIAOMI_APPKEY`, Honor uses `JPUSH_HONOR_APPID`, OPPO uses `JPUSH_OPPO_APPID`/`JPUSH_OPPO_APPKEY`/`JPUSH_OPPO_APPSECRET` (raw console values are fine; the build adds the required `OP-` prefix unless already present), and Vivo uses `JPUSH_VIVO_APPID`/`JPUSH_VIVO_APPKEY` as Gradle properties or environment variables; each vendor dependency is added only when its complete credential set is present. Huawei is enabled only when `android/app/agconnect-services.json` exists locally; that file also gates the Huawei Maven repository and the AGConnect Gradle plugin. Those credential files/properties are supplied by release/build infrastructure and are not committed.

An APK build and fake-provider tests do not validate real delivery. Release acceptance must cover physical devices in foreground/background/process-killed states, logout and token revocation, offline/reconnect, and cold/warm taps. Chinese OEM channels and APNs entitlements/credentials remain separate launch work; their absence is not covered up by the FCM adapter.

## Flavors

Staging is the default. Production is always an explicit command.

| Flavor | Remote origin | Android variant |
|---|---|---|
| `staging` | `https://staging.idbots.world/` | `stagingDebug` |
| `production` | `https://app.idbots.world/` | `productionDebug` |

`scripts/select-flavor.mjs` updates `capacitor.config.json`, copies the shared bootstrap template into both native projects, and writes the iOS `NativeShellFlavor.plist`. Android also has native `staging` and `production` product flavors whose `BuildConfig.NATIVE_REMOTE_ORIGIN` is authoritative for navigation and bootstrap. Production selection does not deploy anything.

```bash
pnpm run sync                 # staging, both platforms
pnpm run sync:staging
pnpm run sync:production      # explicit production selection

pnpm run build:android        # staging debug APK
pnpm run build:android:staging
pnpm run build:android:production

# Signed production APK; use one of the signing mechanisms in SIGNING.md.
IDBOTS_ANDROID_SIGNING_INIT_SCRIPT=/absolute/path/prod-signing-init.gradle pnpm run build:android:release

pnpm run build:ios            # staging Simulator debug app
pnpm run build:ios:staging
pnpm run build:ios:production
```

iOS builds are Simulator Debug builds with `CODE_SIGNING_ALLOWED=NO`. Production-flavor debug builds are not production releases. No signing key, Apple credential, store submission, TestFlight upload, staging deployment, or production deployment is used.

The iOS push entitlement is intentionally build-time optional. The tracked default `ios/App/App/App.entitlements` is empty so unsigned simulator builds and release signing do not require the Push Notifications App ID capability. After Push is enabled on the App ID and the provisioning profile is regenerated, opt in with `IDBOTS_IOS_PUSH=1` (accepted values: `1`, `true`, `yes`); the build then uses `ios/App/App/AppPush.entitlements`, which carries `aps-environment=production`. Manual signed `xcodebuild` invocations can use the same override: `xcodebuild ... IDBOTS_IOS_ENTITLEMENTS=App/AppPush.entitlements`. Never commit real provisioning profiles or Apple credentials.

The iOS shell uses `@capacitor/keyboard` 8.0.6 (published 2026-10-02) and disables the keyboard accessory bar from the document-start bootstrap. This plugin is the newest Capacitor 8-compatible keyboard release more than seven days old; Capacitor Keyboard 9 targets the next Capacitor major line and is not mixed into this Capacitor 8 shell. Android explicitly allowlists its existing npm plugins in `createCapacitorConfig`, so the iOS-only keyboard plugin is not synced into or loaded by the Android shell. The plugin's resize mode is explicitly `none`; composer keyboard placement remains owned by the existing `useKeyboardInset` visualViewport logic.

For a particular iOS Simulator, set `IDBOTS_IOS_DESTINATION`, for example `platform=iOS Simulator,id=<device-udid>`.

## Verification

```bash
pnpm test
cd android && ./gradlew --no-daemon testStagingDebugUnitTest
```

Run the repository regression checks from the root after changing `src/mobile/`:

```bash
pnpm test
pnpm run test:mobile
pnpm run lint
pnpm run build:mobile
pnpm run build:skills
pnpm run test:e2e:mobile
pnpm run test:e2e:mobile:gateway
```

## Android Staging CI

`.github/workflows/android-staging.yml` builds the staging Debug APK on `ubuntu-24.04` with Node 24, JDK 21, and the runner's preinstalled Android SDK. It checks that Android platform 36 is available, installs the independent lockfiles, runs the root mobile tests and native-shell tests, verifies DSH dependencies and kernel patches, builds the production PWA bundles and Android APK, runs Android JVM tests, and uploads the APK with its SHA-256 and build provenance.

After the workflow reaches the default branch, use **Actions → Android Staging → Run workflow**. A push to `ci/android-cloud-build` can exercise it before merge when the workflow or mobile code changes. The artifact is named `IDBots-android-staging-run-<run-number>` and is retained for 10 days.

The workflow only builds and tests. It does not sign a release, deploy the PWA, update staging, push to a registry, or publish to a store. Download the artifact through the GitHub Actions run page and install it with `adb install -r app-staging-debug.apk`.

## Android APK Updates

Production Android shells check `https://idbots.ai/update.json` on launch and after returning to the foreground, with a six-hour check interval. The existing desktop fields remain independent; native updates live in `data.value.android` and contain `version`, `versionCode`, `minVersionCode`, `date`, `url`, `sha256`, `size`, and bilingual `changeLog` entries. APKs use the versioned `https://app.idbots.world/downloads/` channel.

A newer version opens a bilingual native update dialog. After the user chooses Update now, the shell downloads directly into private app storage with progress updates, avoiding OEM DownloadManager and external-storage differences. The shell verifies the exact size and SHA-256, then checks the archive package name, integer version code, and complete signing-certificate set against the installed app before offering installation. Direct APK distribution cannot bypass Android's installation confirmation or, when required, the per-app unknown-sources permission.

A user-dismissed version is not offered again for 24 hours unless its `minVersionCode` makes it required. Me → About provides a manual Check for updates button that bypasses the six-hour check interval and dismissed-version suppression, with update-available, up-to-date, and check-failed states. Failed checks stay quiet and failed downloads offer Retry with a specific reason, without affecting the installed app. Update state contains no account or product data.

After building a signed release, generate a complete candidate manifest from the current live manifest and the exact APK:

```bash
curl --noproxy '*' -fsSL https://idbots.ai/update.json -o artifacts/update-before.json
pnpm run release:android:metadata -- \
  artifacts/IDBots-Android-0.1.11.apk \
  artifacts/update-before.json \
  artifacts/update.json
```

Edit `release-notes/android-release.json` for each release's date and bilingual notes. The metadata command derives the version from Gradle and calculates the APK size and SHA-256; never copy these values by hand. Build and verify the final production artifact from `main`, then publish the APK and manifest together and verify both public URLs.

## Native Surface

`nativeBridgeVersion` is `1`. `getCapabilities()` returns a fresh object with these values:

| Capability | Value | Meaning |
|---|---|---|
| `camera`, `photos` | `true` when `NativeCapabilities.pickPhoto` exists | System camera/photo-library selection is available; hardware or permission failure is reported separately |
| `files` | `true` when `pickFiles` and `readFile` exist | Ordered multi-document selection and bounded reads are available |
| `share` | `true` when `shareArtifact` exists | Current signed HTTP(S) artifact URLs can enter the system share flow |
| `saveMedia` | `true` when `saveMedia` exists | Same-origin signed `/files/` media can be downloaded and saved to the system library |
| `appState` | `true` when the App listener exists | Native foreground/background events are available; otherwise the adapter falls back |
| `backButton` | Android when the App listener exists | Current UI handlers run first; product roots exit rather than history-returning to login |
| `externalUrls` | `true` | Native exact-origin policy and system handoff are implemented |
| `secureScreen` | `true` when `setSecureScreen` exists | Android uses `FLAG_SECURE`; iOS uses an opaque background/app-switcher mask |
| `videoFullscreen` | `true` when `prepareVideoFullscreen` exists; always `true` on iOS | Video cards open in a real fullscreen player. Android hosts the WebView's fullscreen view itself; WKWebView presents video fullscreen without shell code |

The bootstrap also records `phase: 'document-start'`, the expected origin, and the platform. The PWA adds a separate `before-react` proof after validation. Browser and PWA execution do not require or synthesize `window.idbotsNative`; the local adapter supplies no-op lifecycle/back fallbacks and normal browser external opening. A native bootstrap that is missing, late, from the wrong origin/platform, or has an unsupported bridge version remains fail-closed before React.

## Fullscreen Video

Capacitor's stock `BridgeWebChromeClient` revokes every WebView custom view the moment it arrives (`onShowCustomView` starts with `callback.onCustomViewHidden()`), so an HTML fullscreen request was granted and withdrawn in the same breath and fullscreen video did nothing. `MainActivity` installs `NativeShellWebChromeClient` instead: it extends Capacitor's client — dialogs, file chooser and permission prompts keep coming from there — and hands the custom view to `NativeFullscreenHost`.

The host shows the custom view in a black holder that spans the whole window: immersive (system bars hidden, back by swipe), laid out into the display cutout, and rotated to the clip's orientation through the `prepareVideoFullscreen` hint the page sends right before requesting fullscreen. The custom view itself is inset to the cutout-safe area inside the holder, so no control can end up under a camera cutout; the page is told so by the capability and adds no inset of its own there. Capacitor's `SystemBars` plugin keeps the decor padded by the system bars and the cutout and repaints the decor on every configuration change, which is why the holder reaches past that padding with negative margins and carries its own background instead of relying on the window's. The window changes shape (immersive mode, orientation, cutout mode) only once the swap to or from the fullscreen view has been drawn, never in the same frame.

The Android back key leaves fullscreen. The page dismisses the player as soon as the element has left fullscreen, but keeps its `<video>` mounted — and painted, at an opacity the eye cannot see — for `NATIVE_FULLSCREEN_RELEASE_MS` (1.5 s) longer. Leaving native fullscreen makes the WebView destroy and rebuild the drawing path its content goes through, and the fullscreen video has to sit that out: removed or hidden at the exit (opacity 0 counts as hidden — Chromium releases the decoder of an un-painted video), the WebView crashed with a null dereference on its `VizWebView` thread. On an Android 15 emulator with WebView 124 that happened in 3 of 41 open/close cycles with the video taken away at the exit, in 6 of 245 with it kept mounted but un-painted, and in none of 319 with it kept painted (160 on the emulator's normal GPU path, 159 under software rendering, where a frame takes a second or more). That is a mitigation measured on one WebView build, not a fix for a crash inside the WebView.

Older Android shells report `videoFullscreen: false` and the page keeps the player as a viewport-filling overlay instead of requesting a fullscreen that would be dismissed at once. iOS needs no shell code: WKWebView presents video fullscreen itself, and the page asks the video element for it, since only a video can go fullscreen on iPhone.

## NS2 Media, Sharing, and Privacy

Native selection returns ordinary `File` objects to the existing picker → size/type checks → image re-encoding → ordered upload progress → per-session draft pipeline. Each file is read sequentially. Both native layers enforce the same 25 MiB limit before and during reads; they do not persist document URIs or selected content. Only app-created camera files are temporary and are removed after reads or cancellation.

Picker cancellation resolves without an error. Permission denial, unsupported capability, oversize input, and native failure remain distinct result categories. A native failure does not open a second picker or replay an upload. Browser file selection, Web Share, clipboard, download, and open-new-tab behavior remain available when the corresponding native capability is absent.

Voice input keeps using the remote PWA's `getUserMedia` pipeline; audio does not cross the `NativeCapabilities` plugin. On Android, the installed Capacitor `BridgeWebChromeClient` handles `AUDIO_CAPTURE` and launches the runtime `RECORD_AUDIO` / `MODIFY_AUDIO_SETTINGS` requests declared in the manifest. iOS declares `NSMicrophoneUsageDescription` so the system can present its permission prompt when recording is first requested. Neither platform requests microphone access at application launch, and a denial leaves the existing voice error handling intact.

Android sharing reports that the system chooser was handed the signed URL; Android does not expose a reliable user-cancellation result. iOS reports the `UIActivityViewController` completed/cancelled result. Signed URLs are never logged or persisted by the shell. iOS secure screen is an opaque background mask, not a claim that screenshots can be prevented.

`saveMedia` downloads a same-origin signed `/files/<token>` media URL with the WebView session cookies (both shells re-validate scheme, exact host, `/files/` prefix and media kind natively, cap the download at 250 MiB, and never persist or log the signed URL). iOS checks the add-only Photos permission before downloading anything, imports images and videos into the photo library, and falls back to the share sheet for audio and for formats Photos refuses; Android inserts images, videos and audio into `MediaStore` under `IDBots/` on API 29+ without any new manifest permission, and shares through the existing FileProvider on older devices. The capability ships with a new shell release: older shells report `saveMedia: false`, so the PWA falls back to the Web Share file flow in browsers that support it, or shows the owner an update-the-app message instead of a dead end.

## Lifecycle and Navigation

Native foreground events call the existing `reconnectNow()` when the gateway is not online. If the gateway is already online, they run the existing coalesced read-only resync; reconnect completion uses the same path through `onReconnected`. Background events do no recovery work. No native lifecycle handler starts a session, submits or retries a message, creates an order, or performs a chain write.

Every cold login entry probes the existing C3 `getMe()` with the persisted HttpOnly cookie. Ready/degraded tenants open `/app/` with `location.replace`, provisioning/failed tenants continue through the existing preparing flow, only `UNAUTHORIZED` opens the login form, and transient failures offer retry. Browser `offline` moves a non-terminal gateway connection to the existing offline banner immediately; `online` still calls `reconnectNow()`.

Android Back closes the highest-priority mounted BottomSheet or session drawer, then closes recharge or returns Tasks/Me to Chat. An unhandled `/app/` or `/login` product root exits through `App.exitApp()` instead of history-returning to login; non-product-root WebView history remains available. The dispatcher stores mounted callbacks, not navigation entries, so browser/PWA history remains unchanged.

Approved HTTP(S) and Alipay URLs use main-frame navigation to reach the NS0 native system-handoff delegates. The PWA keeps `window.open` for HTTP(S), same-tab Alipay navigation, QR fallback, and existing order recovery. A failed native handoff is not blindly repeated through a second path.

Android declares `adjustResize`; the PWA retains its visual-viewport composer inset, safe-area padding, connection banners, and light/dark/system themes. Recharge is hidden only when the existing client facts report `shell=capacitor` and `os=ios`; iOS PWA, Android native, browsers, and redeem-code behavior remain unchanged. OS eviction reloads the remote PWA through the existing native delegates and restores authoritative tenant state rather than a native session snapshot.

## DEBUG WebView Smoke

DEBUG builds log only non-secret bootstrap fields: origin, platform, bridge version, phase, capability booleans, and client facts. They do not log cookies, query strings, account identifiers, phone numbers, message content, signed URLs, or native storage.

For iOS Simulator smoke runs, `NS0_SMOKE` is honored only in DEBUG and only when explicitly supplied:

```bash
SIMCTL_CHILD_NS0_SMOKE=external xcrun simctl launch booted com.idbots.world
SIMCTL_CHILD_NS0_SMOKE=offline xcrun simctl launch booted com.idbots.world
SIMCTL_CHILD_NS0_SMOKE=offline-retry xcrun simctl launch booted com.idbots.world
```

- `external` asks the privileged WebView to navigate to `https://example.com/`; native policy cancels it and hands it to the system browser.
- `offline` presents the bundled error page.
- `offline-retry` presents the bundled page and activates its retry button, returning to the staging login page.

For Android, enable WebView debugging in the DEBUG build, forward its DevTools socket, then run the CDP smoke script:

```bash
adb forward tcp:9222 "localabstract:webview_devtools_remote_$(adb shell pidof com.idbots.world | tr -d '\r')"
node scripts/android-webview-smoke.mjs bootstrap
node scripts/android-webview-smoke.mjs external
node scripts/android-webview-smoke.mjs offline
```

The Android smoke checks the actual staging bootstrap, verifies that external navigation leaves the privileged WebView, emulates an unreachable network, captures the bundled offline page, and restores the network before activating retry.

Normal launches and Release builds do not run these actions. Screenshots and logs belong in `mobile-shell/artifacts/`, which is ignored and outside git.

## Storage and Secrets

NS0 and NS1 add no custom native persistent storage and no native preferences for account or product data. Capacitor may keep non-secret binary-version bookkeeping; the WebView owns the existing HttpOnly session cookie. No session cookie is copied into native preferences, files, logs, JavaScript bridge values, or analytics.

Do not place signing keys, Apple credentials, device tokens, phone numbers, message contents, mnemonics, provider keys, redeem codes, payment QR payloads, signed file URLs, or session tokens in this package or its evidence.
