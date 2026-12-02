import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * saveMedia static native-surface assertions: both shells register the
 * plugin method, iOS declares the add-only photo permission, and Android
 * stays permission-free (MediaStore on API 29+, FileProvider share below).
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('iOS registers saveMedia and declares the add-only photo usage description', () => {
  const plist = read('../ios/App/App/Info.plist');
  assert.match(plist, /NSPhotoLibraryAddUsageDescription/);
  assert.match(plist, /Save images and videos from your conversations to your photo library\./);
  const swift = read('../ios/App/App/NativeCapabilitiesPlugin.swift');
  assert.match(swift, /CAPPluginMethod\(name: "saveMedia", returnType: CAPPluginReturnPromise\)/);
  assert.match(swift, /@objc func saveMedia\(_ call: CAPPluginCall\)/);
  assert.match(swift, /authorizationStatus\(for: \.addOnly\)/);
  assert.match(swift, /status == \.authorized \|\| status == \.limited/);
  assert.match(swift, /httpCookieStore\.getAllCookies/);
  assert.match(swift, /PHAssetCreationRequest\.forAsset/);
  assert.match(swift, /UIActivityViewController\(activityItems: \[file\]/);
});

test('Android registers saveMedia, uses MediaStore without new permissions, and keeps the legacy share fallback', () => {
  const java = read('../android/app/src/main/java/com/idbots/world/NativeCapabilitiesPlugin.java');
  assert.match(java, /public void saveMedia\(PluginCall call\)/);
  assert.match(java, /NativeOriginPolicy\.isTrustedRemote/);
  assert.match(java, /MediaStore\.Images\.Media\.getContentUri/);
  assert.match(java, /MediaStore\.Video\.Media\.getContentUri/);
  assert.match(java, /MediaStore\.Audio\.Media\.getContentUri/);
  assert.match(java, /IS_PENDING/);
  assert.match(java, /ACTION_SEND/);
  assert.match(java, /FileProvider\.getUriForFile/);
  assert.match(java, /CookieManager\.getInstance\(\)\.getCookie/);
  const manifest = read('../android/app/src/main/AndroidManifest.xml');
  assert.doesNotMatch(manifest, /WRITE_EXTERNAL_STORAGE/);
  assert.doesNotMatch(manifest, /READ_MEDIA/);
});
