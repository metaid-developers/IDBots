import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Location native-surface assertions: both shells declare OS location
 * permissions, register the three location plugin methods, and Android uses
 * system LocationManager without Google Play Services dependencies.
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('iOS declares NSLocationWhenInUseUsageDescription and implements CoreLocation bridge methods', () => {
  const plist = read('../ios/App/App/Info.plist');
  assert.match(plist, /NSLocationWhenInUseUsageDescription/);

  const swift = read('../ios/App/App/NativeCapabilitiesPlugin.swift');
  assert.match(swift, /import CoreLocation/);
  assert.match(swift, /CLLocationManagerDelegate/);
  assert.match(swift, /CAPPluginMethod\(name: "getLocationPermission", returnType: CAPPluginReturnPromise\)/);
  assert.match(swift, /CAPPluginMethod\(name: "getCurrentLocation", returnType: CAPPluginReturnPromise\)/);
  assert.match(swift, /CAPPluginMethod\(name: "openLocationSettings", returnType: CAPPluginReturnPromise\)/);
  assert.match(swift, /@objc func getLocationPermission\(_ call: CAPPluginCall\)/);
  assert.match(swift, /@objc func getCurrentLocation\(_ call: CAPPluginCall\)/);
  assert.match(swift, /@objc func openLocationSettings\(_ call: CAPPluginCall\)/);
  assert.match(swift, /requestWhenInUseAuthorization/);
  assert.match(swift, /openSettingsURLString/);
});

test('Android declares coarse/fine location permissions and uses LocationManager without GMS', () => {
  const manifest = read('../android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android\.permission\.ACCESS_COARSE_LOCATION/);
  assert.match(manifest, /android\.permission\.ACCESS_FINE_LOCATION/);
  assert.match(manifest, /android\.hardware\.location\.gps.*android:required="false"/);

  const java = read('../android/app/src/main/java/com/idbots/world/NativeCapabilitiesPlugin.java');
  assert.match(java, /alias = "location"/);
  assert.match(java, /public void getLocationPermission\(PluginCall call\)/);
  assert.match(java, /public void getCurrentLocation\(PluginCall call\)/);
  assert.match(java, /public void openLocationSettings\(PluginCall call\)/);
  assert.match(java, /LocationManager/);
  assert.match(java, /FUSED_PROVIDER/);
  assert.match(java, /ACTION_APPLICATION_DETAILS_SETTINGS/);
  assert.doesNotMatch(java, /com\.google\.android\.gms\.location/);
});
