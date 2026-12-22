import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createCapacitorConfig, getFlavor } from '../scripts/flavors.mjs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const rootPackage = JSON.parse(read('../../package.json'));
const nativePackage = JSON.parse(read('../package.json'));

test('staging is the default remote and production requires an explicit flavor', () => {
  const staging = createCapacitorConfig('staging');
  const production = createCapacitorConfig('production');
  assert.equal(staging.server.url, 'https://staging.idbots.world/');
  assert.deepEqual(staging.server.allowNavigation, ['staging.idbots.world']);
  assert.equal(production.server.url, 'https://app.idbots.world/');
  assert.deepEqual(production.server.allowNavigation, ['app.idbots.world']);
  assert.match(nativePackage.scripts['build:android:production'], /production/);
  assert.match(nativePackage.scripts['build:ios:production'], /production/);
  assert.throws(() => getFlavor('development'), /Unknown native flavor/);
});

test('configuration keeps HTTPS, disables mixed content, and uses the bundled error page', () => {
  for (const flavor of ['staging', 'production']) {
    const config = createCapacitorConfig(flavor);
    assert.match(config.server.url, /^https:\/\//);
    assert.equal(config.android.allowMixedContent, false);
    assert.deepEqual(config.android.includePlugins, ['@capacitor/app', '@capacitor/local-notifications', '@capacitor/push-notifications']);
    assert.match(config.server.errorPath, /^offline\.html\?retry=/);
    assert.equal(config.ios.iosScheme, undefined);
    assert.equal(config.server.iosScheme, 'capacitor');
    assert.equal(config.plugins.Keyboard.resize, 'none');
  }
});

test('Android has API 26 and explicit staging and production variants', () => {
  const variables = read('../android/variables.gradle');
  const build = read('../android/app/build.gradle');
  assert.match(variables, /minSdkVersion = 26/);
  assert.match(build, /productFlavors/);
  assert.match(build, /NATIVE_REMOTE_ORIGIN', '"https:\/\/staging\.idbots\.world"/);
  assert.match(build, /NATIVE_REMOTE_ORIGIN', '"https:\/\/app\.idbots\.world"/);
  const manifest = read('../android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
  assert.match(manifest, /android:windowSoftInputMode="adjustResize"/);
  const activity = read('../android/app/src/main/java/com/idbots/world/MainActivity.java');
  assert.match(activity, /registerPlugin\(NativeBackPlugin\.class\)/);
  const backPlugin = read('../android/app/src/main/java/com/idbots/world/NativeBackPlugin.java');
  assert.match(backPlugin, /@CapacitorPlugin\(name = "NativeBack"\)/);
  assert.match(backPlugin, /getBridge\(\)\.getActivity\(\)\.finish\(\)/);
});

test('production startup uses declarative config, safe lifecycle, Android version 0.1.14, and branded launcher assets', () => {
  const build = read('../android/app/build.gradle');
  assert.match(build, /versionCode 16/);
  assert.match(build, /versionName "0\.1\.14"/);
  const iosProject = read('../ios/App/App.xcodeproj/project.pbxproj');
  assert.equal(iosProject.match(/CURRENT_PROJECT_VERSION = 12;/g)?.length, 2);
  assert.equal(iosProject.match(/MARKETING_VERSION = 0\.1\.10;/g)?.length, 2);
  assert.equal(iosProject.match(/CODE_SIGN_IDENTITY = "Apple Distribution: SHOWPAY LIMITED \(48AW2FB7Y2\)";/g)?.length, 2);
  // The Capacitor sync generates ios/App/App/{public,capacitor.config.json,config.xml}
  // right before archiving, so the project MUST reference them as resources or the
  // archived .ipa boots with no web assets and no config (the cause of the 11-03
  // App Store rejection: the app quits at launch with "Unable to find
  // capacitor.config.json").
  assert.equal(iosProject.match(/public in Resources/g)?.length, 2);
  assert.equal(iosProject.match(/capacitor\.config\.json in Resources/g)?.length, 2);
  assert.equal(iosProject.match(/config\.xml in Resources/g)?.length, 2);
  assert.equal(iosProject.match(/TARGETED_DEVICE_FAMILY = 1;/g)?.length, 2);
  assert.doesNotMatch(iosProject, /TARGETED_DEVICE_FAMILY = "1,2";/);
  const iosPlist = read('../ios/App/App/Info.plist');
  assert.match(iosPlist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
  const iosShellConfig = read('../ios/App/App/NativeShellConfiguration.swift');
  assert.doesNotMatch(iosShellConfig, /alipays/);
  const rootGradle = read('../android/build.gradle');
  assert.match(rootGradle, /developer\.huawei\.com\/repo/);
  assert.match(rootGradle, /com\.huawei\.agconnect:agcp:1\.9\.1\.301/);
  const bootstrap = read('../android/app/src/main/java/com/idbots/world/NativeBootstrap.java');
  assert.match(bootstrap, /BuildConfig\.VERSION_NAME/);
  assert.match(bootstrap, /BuildConfig\.VERSION_CODE/);
  assert.doesNotMatch(bootstrap, /readAllBytes\s*\(/);
  assert.match(bootstrap, /ByteArrayOutputStream/);
  const activity = read('../android/app/src/main/java/com/idbots/world/MainActivity.java');
  assert.doesNotMatch(activity, /CapConfig|setServerUrl|setErrorPath/);
  assert.ok(activity.indexOf('registerPlugin(NativeBackPlugin.class)') < activity.indexOf('super.onCreate(savedInstanceState)'));
  assert.match(activity, /protected void load\(\)/);
  assert.match(activity, /if \(bridge == null\) return;/);
  for (const [path, size] of [
    ['../android/app/src/main/res/mipmap-xxxhdpi/ic_launcher.png', 192],
    ['../android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_round.png', 192],
  ]) {
    const png = readFileSync(new URL(path, import.meta.url));
    assert.equal(png.readUInt32BE(16), size, path);
    assert.equal(png.readUInt32BE(20), size, path);
  }
});

function readWebpDimensions(buf) {
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF');
  assert.equal(buf.toString('ascii', 8, 12), 'WEBP');
  const chunk = buf.toString('ascii', 12, 16);
  if (chunk === 'VP8X') {
    return {
      width: 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16)),
      height: 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16)),
    };
  }
  if (chunk === 'VP8 ') {
    return {
      width: buf.readUInt16LE(26) & 0x3fff,
      height: buf.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }
  throw new Error(`Unsupported WebP chunk: ${chunk}`);
}

function readJpegDimensions(buf) {
  assert.equal(buf[0], 0xff);
  assert.equal(buf[1], 0xd8);
  let offset = 2;
  while (offset + 4 < buf.length) {
    if (buf[offset] !== 0xff) break;
    while (offset < buf.length && buf[offset] === 0xff) offset += 1;
    const marker = buf[offset];
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) break;
    const len = buf.readUInt16BE(offset);
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return { height: buf.readUInt16BE(offset + 3), width: buf.readUInt16BE(offset + 5) };
    }
    offset += len;
  }
  throw new Error('Could not parse JPEG dimensions');
}

test('approved warm-orange 3D splash preserves the robot aspect ratio on Android, iOS, and PWA', () => {
  const generator = read('../scripts/generate-splash-assets.mjs');
  assert.match(generator, /Resampling\.LANCZOS/);
  assert.doesNotMatch(generator, /flags=neighbor/);

  const launchColors = read('../android/app/src/main/res/values/launch_colors.xml');
  assert.match(launchColors, /<color name="idbots_launch">#F46A22<\/color>/);
  const styles = read('../android/app/src/main/res/values/styles.xml');
  assert.match(styles, /<item name="windowSplashScreenBackground">@color\/idbots_launch<\/item>/);
  // The launch style is also the runtime theme (postSplashScreenTheme is intentionally unset), so
  // it may only carry splash attributes: a transparent system icon instead of the stock robot.
  assert.match(styles, /<item name="windowSplashScreenAnimatedIcon">@drawable\/splash_system_icon<\/item>/);
  assert.doesNotMatch(
    styles,
    /<item name="(postSplashScreenTheme|android:windowBackground|android:statusBarColor|android:navigationBarColor)">/
  );
  const systemIcon = read('../android/app/src/main/res/drawable/splash_system_icon.xml');
  assert.match(systemIcon, /@android:color\/transparent/);
  const activity = read('../android/app/src/main/java/com/idbots/world/MainActivity.java');
  assert.match(activity, /new NativeLaunchSplash\(this\)/);
  assert.match(activity, /launchSplash\.show\(\)/);
  assert.match(activity, /installNativeWebViewClient\(bridge, launchSplash\)/);
  const launchSplash = read('../android/app/src/main/java/com/idbots/world/NativeLaunchSplash.java');
  assert.match(launchSplash, /R.drawable.splash_art/);
  assert.match(launchSplash, /SplashArtPolicy.computeTransform/);
  assert.doesNotMatch(launchSplash, /console.|System.out|Log./);
  const webViewClient = read('../android/app/src/main/java/com/idbots/world/NativeShellWebViewClient.java');
  assert.match(webViewClient, /postVisualStateCallback/);
  const androidSplash = read('../android/app/src/main/res/drawable/splash.xml');
  assert.match(androidSplash, /@drawable\/splash_art/);
  assert.match(androidSplash, /android:gravity="center"/);
  assert.match(androidSplash, /@color\/idbots_launch/);

  const defaultArt = readWebpDimensions(readFileSync(new URL('../android/app/src/main/res/drawable/splash_art.webp', import.meta.url)));
  assert.deepEqual(defaultArt, { width: 754, height: 844 });
  assert.throws(() => readFileSync(new URL('../android/app/src/main/res/drawable/splash_art.png', import.meta.url)), /ENOENT/);

  for (const [density, scale] of [['mdpi', 1], ['hdpi', 1.5], ['xhdpi', 2], ['xxhdpi', 3], ['xxxhdpi', 4]]) {
    const portPath = `../android/app/src/main/res/drawable-port-${density}/splash_art.webp`;
    const portDims = readWebpDimensions(readFileSync(new URL(portPath, import.meta.url)));
    assert.deepEqual(portDims, { width: Math.round(754 * scale), height: Math.round(844 * scale) }, portPath);

    const landPath = `../android/app/src/main/res/drawable-land-${density}/splash_art.webp`;
    const landDims = readWebpDimensions(readFileSync(new URL(landPath, import.meta.url)));
    assert.deepEqual(landDims, { width: Math.round(844 * scale), height: Math.round(390 * scale) }, landPath);

    for (const orientation of ['port', 'land']) {
      const legacyPng = `../android/app/src/main/res/drawable-${orientation}-${density}/splash_art.png`;
      assert.throws(() => readFileSync(new URL(legacyPng, import.meta.url)), /ENOENT/, legacyPng);
    }
  }

  const storyboard = read('../ios/App/App/Base.lproj/LaunchScreen.storyboard');
  assert.match(storyboard, /contentMode="scaleAspectFit"/);
  assert.doesNotMatch(storyboard, /scaleAspectFill/);
  assert.match(storyboard, /image="LaunchSplash"/);
  assert.match(storyboard, /text="IDBots"/);
  assert.doesNotMatch(storyboard, /userDefinedRuntimeAttributes/);
  for (const [label, scale] of [['1x', 1], ['2x', 2], ['3x', 3]]) {
    const path = `../ios/App/App/Assets.xcassets/LaunchSplash.imageset/launch-splash-${label}.jpg`;
    const dims = readJpegDimensions(readFileSync(new URL(path, import.meta.url)));
    assert.deepEqual(dims, { width: 754 * scale, height: 844 * scale }, path);
  }
  for (const legacy of ['LaunchRobot.imageset/Contents.json', 'LaunchTile.imageset/Contents.json']) {
    assert.throws(() => readFileSync(new URL(`../ios/App/App/Assets.xcassets/${legacy}`, import.meta.url)), /ENOENT/, legacy);
  }

  const pwa = read('../../src/mobile/app/index.html');
  assert.match(pwa, /id="idbots-launch-splash"/);
  assert.match(pwa, /launch-splash\.webp/);
  assert.match(pwa, /object-fit: contain/);
  assert.match(pwa, /#F46A22/);
  const pwaArt = readWebpDimensions(readFileSync(new URL('../../src/mobile/app/public/launch-splash.webp', import.meta.url)));
  assert.deepEqual(pwaArt, { width: 1131, height: 1266 });
  const bootstrap = read('../../src/mobile/app/bootstrap.tsx');
  assert.match(bootstrap, /finally \{/);
  assert.match(bootstrap, /getElementById\('idbots-launch-splash'\)\?\.remove\(\)/);
  const manifest = JSON.parse(read('../../src/mobile/app/public/manifest.webmanifest'));
  assert.equal(manifest.background_color, '#F46A22');
  assert.equal(manifest.theme_color, '#F46A22');
});

test('launcher icons use the full original artwork without adaptive cropping or added margins', () => {
  const generator = read('../scripts/generate-launcher-icons.mjs');
  assert.match(generator, /scale=\$\{size\}:\$\{size\}:flags=neighbor/);
  assert.doesNotMatch(generator, /crop=|pad=/);
  const source = readFileSync(new URL('../../public/logo.png', import.meta.url));
  assert.equal(source.readUInt32BE(16), 1080);
  assert.equal(source.readUInt32BE(20), 1080);
  for (const [density, size] of [
    ['mdpi', 48],
    ['hdpi', 72],
    ['xhdpi', 96],
    ['xxhdpi', 144],
    ['xxxhdpi', 192],
  ]) {
    for (const name of ['ic_launcher.png', 'ic_launcher_round.png']) {
      const png = readFileSync(new URL(`../android/app/src/main/res/mipmap-${density}/${name}`, import.meta.url));
      assert.equal(png.readUInt32BE(16), size, `${density}/${name}`);
      assert.equal(png.readUInt32BE(20), size, `${density}/${name}`);
    }
  }
  for (const [path, size] of [
    ['../ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', 1024],
    ['../../src/mobile/app/public/icon-192.png', 192],
    ['../../src/mobile/app/public/icon-512.png', 512],
    ['../../src/mobile/app/public/apple-touch-icon.png', 180],
    ['../../src/mobile/login/public/icon-192.png', 192],
  ]) {
    const png = readFileSync(new URL(path, import.meta.url));
    assert.equal(png.readUInt32BE(16), size, path);
    assert.equal(png.readUInt32BE(20), size, path);
  }
  for (const path of [
    '../android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml',
    '../android/app/src/main/res/mipmap-anydpi-v26/ic_launcher_round.xml',
    '../../src/mobile/app/public/icon-maskable-512.png',
  ]) {
    assert.throws(() => readFileSync(new URL(path, import.meta.url)), /ENOENT/, path);
  }
  const manifest = JSON.parse(read('../../src/mobile/app/public/manifest.webmanifest'));
  assert.equal(manifest.icons.length, 2);
  assert.equal(manifest.icons.at(-1).src, 'icon-512.png');
  assert.equal(manifest.icons.at(-1).purpose, 'any');
  assert.equal(manifest.icons.some((icon) => icon.purpose === 'maskable'), false);
});

test('Gradle wrapper remains executable in Git and on disk', () => {
  const entry = execFileSync('git', ['ls-files', '--stage', 'mobile-shell/android/gradlew'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.match(entry, /^100755 /);
  assert.ok(statSync(new URL('../android/gradlew', import.meta.url)).mode & 0o111);
});

test('both platforms install the adapter before remote application scripts', () => {
  assert.match(read('../android/app/src/main/java/com/idbots/world/NativeShellWebView.java'), /DOCUMENT_START_SCRIPT/);
  assert.match(read('../ios/App/App/NativeBridgeViewController.swift'), /injectionTime: \.atDocumentStart, forMainFrameOnly: true/);
  const iosNavigation = read('../ios/App/App/NativeShellNavigationDelegate.swift');
  assert.match(iosNavigation, /decisionHandler\(\.cancel\)/);
  assert.match(iosNavigation, /navigationAction\.targetFrame\?\.isMainFrame == false[\s\S]*?decisionHandler\(\.allow\)/);
  assert.ok(iosNavigation.indexOf('navigationAction.targetFrame?.isMainFrame == false') < iosNavigation.indexOf('let topLevel'));
  const androidNavigation = read('../android/app/src/main/java/com/idbots/world/NativeShellWebViewClient.java');
  assert.match(androidNavigation, /!request\.isForMainFrame\(\)[\s\S]*?NativeOriginPolicy\.isAllowedSubframe\(candidate\)/);
  assert.ok(androidNavigation.indexOf('!request.isForMainFrame()') < androidNavigation.indexOf('openExternal(candidate)'));
});

test('offline UI is small, bilingual, and has no cached online application or service worker', () => {
  const offline = read('../www/offline.html');
  assert.match(offline, /You’re offline/);
  assert.match(offline, /当前无法连接/);
  assert.match(offline, /does not provide offline Agent execution/);
  assert.doesNotMatch(offline, /serviceWorker|dist-mobile|\/app\/assets/);
  assert.ok(offline.length < 5000);
});

test('native dependencies stay outside the root package and Electron artifact', () => {
  assert.doesNotMatch(rootPackage.scripts.postinstall, /mobile-shell/);
  assert.equal(rootPackage.dependencies['@capacitor/core'], undefined);
  assert.equal(rootPackage.devDependencies['@capacitor/core'], undefined);
  const electronBuilder = JSON.parse(read('../../electron-builder.json'));
  assert.doesNotMatch(JSON.stringify(electronBuilder.files), /mobile-shell/);
  assert.doesNotMatch(JSON.stringify(electronBuilder.extraResources), /mobile-shell/);
  for (const dependency of ['@capacitor/camera', '@capacitor/share']) {
    assert.equal(nativePackage.dependencies[dependency], undefined);
  }
  assert.equal(nativePackage.dependencies['@capacitor/push-notifications'], '8.1.3');
  assert.equal(nativePackage.dependencies['@capacitor/keyboard'], '8.0.6');
  assert.equal(nativePackage.dependencies['@capacitor/local-notifications'], '8.3.1');
});

test('Android notification permission, category channels and event-only tap routing are present', () => {
  assert.match(read('../android/app/src/main/AndroidManifest.xml'), /android\.permission\.POST_NOTIFICATIONS/);
  const activity = read('../android/app/src/main/java/com/idbots/world/MainActivity.java');
  for (const channel of ['work', 'action', 'report', 'system']) assert.match(activity, new RegExp(`"${channel}"`));
  assert.match(read('../native/idbots-native-bootstrap.js'), /event\?\.notification\?\.data\?\.eventId/);
});

test('NS2 native capabilities are registered with privacy and size boundaries', () => {
  const activity = read('../android/app/src/main/java/com/idbots/world/MainActivity.java');
  assert.match(activity, /registerPlugin\(NativeCapabilitiesPlugin\.class\)/);
  const android = read('../android/app/src/main/java/com/idbots/world/NativeCapabilitiesPlugin.java');
  assert.match(android, /25L \* 1024L \* 1024L/);
  assert.match(android, /FLAG_SECURE/);
  assert.match(android, /ACTION_OPEN_DOCUMENT/);
  assert.doesNotMatch(android, /console\.|System\.out|Log\./);
  const ios = read('../ios/App/App/NativeCapabilitiesPlugin.swift');
  assert.match(ios, /UIDocumentPickerViewController/);
  assert.match(ios, /UIActivityViewController/);
  assert.match(ios, /startAccessingSecurityScopedResource/);
  assert.match(ios, /25 \* 1024 \* 1024/);
  const controller = read('../ios/App/App/NativeBridgeViewController.swift');
  assert.match(controller, /registerPluginInstance\(NativeCapabilitiesPlugin\(\)\)/);
  const scene = read('../ios/App/App/SceneDelegate.swift');
  assert.match(scene, /NativeSecureScreen\.didEnterBackground/);
  assert.match(scene, /NativeSecureScreen\.willEnterForeground/);
  const project = read('../ios/App/App.xcodeproj/project.pbxproj');
  assert.match(project, /NativeCapabilitiesPlugin\.swift in Sources/);
  const plist = read('../ios/App/App/Info.plist');
  assert.match(plist, /NSCameraUsageDescription/);
  assert.match(plist, /NSPhotoLibraryUsageDescription/);
});

test('the Android shell hosts WebView fullscreen instead of dismissing it', () => {
  // Why the override exists: Capacitor's stock chrome client revokes every custom view on arrival.
  const stock = read('../node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/BridgeWebChromeClient.java');
  assert.match(stock, /void onShowCustomView\(View view, CustomViewCallback callback\)\s*\{\s*callback\.onCustomViewHidden\(\);/);

  const activity = read('../android/app/src/main/java/com/idbots/world/MainActivity.java');
  assert.match(activity, /new NativeFullscreenHost\(this\)/);
  assert.match(activity, /installNativeWebChromeClient\(bridge, fullscreenHost\)/);
  assert.match(activity, /bridge\.getWebView\(\)\.setWebChromeClient\(new NativeShellWebChromeClient\(bridge, host\)\)/);

  const chrome = read('../android/app/src/main/java/com/idbots/world/NativeShellWebChromeClient.java');
  // Dialogs, file chooser and permission prompts must keep coming from Capacitor's implementation.
  assert.match(chrome, /extends BridgeWebChromeClient/);
  assert.match(chrome, /void onShowCustomView\(View view, CustomViewCallback callback\)\s*\{\s*fullscreen\.show\(view, callback\);/);
  assert.match(chrome, /void onHideCustomView\(\)\s*\{\s*fullscreen\.hide\(\);/);

  const host = read('../android/app/src/main/java/com/idbots/world/NativeFullscreenHost.java');
  // Immersive, orientation-aware, and the back key leaves it (never trapped in fullscreen).
  assert.match(host, /controller\.hide\(WindowInsetsCompat\.Type\.systemBars\(\)\)/);
  assert.match(host, /addCallback\(activity, backCallback\)/);
  assert.match(host, /callback\.onCustomViewHidden\(\);/);
  // Whole-window, black holder. Capacitor's SystemBars pads the decor by the system bars and
  // the display cutout on every insets dispatch and repaints the decor in the theme's window
  // background on each configuration change, so the holder reaches past that padding with
  // negative margins and carries its own background instead of relying on the decor's.
  const systemBars = read('../node_modules/@capacitor/android/capacitor/src/main/java/com/getcapacitor/plugin/SystemBars.java');
  assert.match(systemBars, /ViewCompat\.setOnApplyWindowInsetsListener\(view, \(v, insets\) -> \{/);
  assert.match(systemBars, /getActivity\(\)\.getWindow\(\)\.getDecorView\(\)\.setBackgroundColor\(getThemeColor\(getContext\(\), android\.R\.attr\.windowBackground\)\)/);
  assert.match(host, /decor\.setClipToPadding\(false\)/);
  assert.match(host, /decor\.setClipToPadding\(decorClipToPadding\)/);
  assert.match(host, /decor\.addView\(holder, layoutSpanningPadding\(decor\)\)/);
  assert.match(host, /-decor\.getPaddingLeft\(\), -decor\.getPaddingTop\(\), -decor\.getPaddingRight\(\), -decor\.getPaddingBottom\(\)/);
  assert.match(host, /holder\.setBackgroundColor\(Color\.BLACK\)/);
  // The custom view stays inside the cutout-safe area (the rotation moves the cutout to another
  // edge), and the page must not inset its fullscreen content a second time.
  assert.match(host, /holder\.setOnApplyWindowInsetsListener\(this::fullscreenInsets\)/);
  assert.match(host, /applySafeAreaMargin\(ViewCompat\.getRootWindowInsets\(view\)\)/);
  assert.match(host, /rootInsets\.getInsets\(SYSTEM_BARS_OR_CUTOUT\)/);
  assert.match(host, /\.setInsets\(SYSTEM_BARS_OR_CUTOUT, Insets\.NONE\)/);
  assert.match(host, /LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS/);
  // The window changes shape only after the fullscreen swap has been drawn, never in the same frame.
  assert.match(host, /afterNextDraw\(this::enterImmersiveMode\)/);
  assert.match(host, /afterNextDraw\(this::leaveImmersiveMode\)/);
  assert.doesNotMatch(host, /console\.|System\.out|Log\./);

  const plugin = read('../android/app/src/main/java/com/idbots/world/NativeCapabilitiesPlugin.java');
  assert.match(plugin, /void prepareVideoFullscreen\(PluginCall call\)/);
  assert.match(plugin, /host\.prepare\(orientation\);/);
  // iOS needs no shell part: WKWebView presents video fullscreen by itself.
  const bootstrap = read('../native/idbots-native-bootstrap.js');
  assert.match(bootstrap, /videoFullscreen: platform === 'ios' \|\| hasNativeMethod\('prepareVideoFullscreen'\)/);
});

test('root package guidance remains synchronized', () => {
  const agents = read('../../AGENTS.md');
  const claude = read('../../CLAUDE.md');
  const normalized = agents.replace('# AGENTS.md', '# CLAUDE.md').replace('Codex (Codex.ai/code)', 'Claude Code (claude.ai/code)');
  assert.equal(normalized, claude);
  assert.match(agents, /Four packages, four lockfiles/);
  assert.match(agents, /never installed by root `postinstall` or packaged into Electron/);
});


test('iOS push entitlements, AppDelegate forwarding, plugin pod, and bootstrap copies are wired', () => {
  const entitlements = read('../ios/App/App/App.entitlements');
  assert.doesNotMatch(entitlements, /aps-environment/);
  assert.match(read('../ios/App/App/AppPush.entitlements'), /<key>aps-environment<\/key>\s*<string>production<\/string>/);
  assert.match(read('../scripts/build-ios.mjs'), /IDBOTS_IOS_PUSH/);
  assert.match(read('../scripts/build-ios.mjs'), /IDBOTS_IOS_ENTITLEMENTS=App\/AppPush\.entitlements/);
  const project = read('../ios/App/App.xcodeproj/project.pbxproj');
  assert.equal(project.match(/CODE_SIGN_ENTITLEMENTS = "\$\(IDBOTS_IOS_ENTITLEMENTS\)";/g)?.length, 2);
  assert.equal(project.match(/IDBOTS_IOS_ENTITLEMENTS = App\/App\.entitlements;/g)?.length, 2);
  const appDelegate = read('../ios/App/App/AppDelegate.swift');
  assert.match(appDelegate, /\.capacitorDidRegisterForRemoteNotifications, object: deviceToken/);
  assert.match(appDelegate, /\.capacitorDidFailToRegisterForRemoteNotifications, object: error/);
  assert.match(read('../ios/App/Podfile'), /CapacitorPushNotifications/);
  assert.match(read('../native/idbots-native-bootstrap.js'), /setAccessoryBarVisible\(\{ isVisible: false \}\)/);

  execFileSync(process.execPath, [new URL('../scripts/select-flavor.mjs', import.meta.url).pathname, 'staging'], { cwd: new URL('..', import.meta.url).pathname });
  const androidCopy = read('../android/app/src/main/assets/idbots-native-bootstrap.js');
  const iosCopy = read('../ios/App/App/idbots-native-bootstrap.js');
  assert.equal(androidCopy, iosCopy);
  assert.match(androidCopy, /pushProvider: __IDBOTS_PUSH_PROVIDER_JSON__/);
});

test('Android JPush integration is optional, pinned, registered, and carries no secrets', () => {
  const gradle = read('../android/app/build.gradle');
  assert.match(gradle, /cn\.jiguang\.sdk:jpush:6\.3\.1/);
  assert.match(gradle, /cn\.jiguang\.sdk:jcore:5\.6\.0/);
  assert.doesNotMatch(gradle, /cn\.jiguang\.sdk:jpush:\[[^\]]/);
  assert.match(gradle, /JPUSH_APPKEY/);
  assert.match(gradle, /JPUSH_CHANNEL/);
  assert.match(gradle, /jpushAppKey \? 'jpush' : 'fcm'/);
  assert.match(gradle, /agconnect-services\.json/);
  assert.match(gradle, /XIAOMI_APPID/);
  assert.match(gradle, /OPPO_APPSECRET/);
  assert.match(gradle, /jpushOppoManifestValue/);
  assert.match(gradle, /VIVO_APPKEY/);
  assert.match(gradle, /developer\.hihonor\.com\/repo/);
  const manifest = read('../android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:name="JPUSH_APPKEY" android:value="\$\{JPUSH_APPKEY\}"/);
  assert.match(manifest, /cn\.jpush\.android\.intent\.RECEIVER_MESSAGE/);
  const activity = read('../android/app/src/main/java/com/idbots/world/MainActivity.java');
  assert.match(activity, /registerPlugin\(JPushNativePlugin\.class\)/);
  const plugin = read('../android/app/src/main/java/com/idbots/world/JPushNativePlugin.java');
  assert.match(plugin, /JCollectionAuth\.setAuth\(context, true\)/);
  assert.match(plugin, /getSharedPreferences\(PREFS/);
  assert.match(plugin, /pushNotificationActionPerformed/);
  const receiver = read('../android/app/src/main/java/com/idbots/world/JPushReceiver.java');
  assert.match(receiver, /onRegister\(Context context, String registrationId\)/);
  assert.match(receiver, /onNotifyMessageOpened/);
  assert.match(receiver, /optString\("eventId"\)/);
  const rootGradle = read('../android/build.gradle');
  assert.match(rootGradle, /developer\.huawei\.com\/repo/);
  assert.match(rootGradle, /com\.huawei\.agconnect:agcp:1\.9\.1\.301/);
  const bootstrap = read('../android/app/src/main/java/com/idbots/world/NativeBootstrap.java');
  assert.match(bootstrap, /BuildConfig\.JPUSH_PROVIDER/);
  assert.doesNotMatch(`${gradle}\n${manifest}\n${plugin}\n${receiver}`, /masterSecret|MASTER_SECRET/i);
});
