import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Picker/share static native-surface assertions. Capacitor invokes plugin
 * methods on a background queue, so every UIKit presentation must hop to the
 * main thread itself; and readFile must accept the file:// URLs the photo and
 * document pickers hand back, not only camera temporaries.
 */

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** Extracts one `    }`-terminated method body from the plugin source. */
const methodBody = (swift, signature) => {
  const match = swift.match(new RegExp(`${signature}[\\s\\S]*?\\n    \\}`));
  assert.ok(match, `missing method: ${signature}`);
  return match[0];
};

test('iOS presents the camera, photo, document and share UI on the main thread', () => {
  const swift = read('../ios/App/App/NativeCapabilitiesPlugin.swift');
  assert.match(methodBody(swift, 'private func presentCamera'), /DispatchQueue\.main\.async/);
  const photo = methodBody(swift, 'private func presentPhotoLibrary');
  assert.match(photo, /DispatchQueue\.main\.async/);
  assert.match(photo, /userInterfaceIdiom == \.pad/, 'the iPad photo picker needs a popover anchor');
  assert.match(photo, /popoverPresentationController/);
  assert.match(methodBody(swift, '@objc func pickFiles'), /DispatchQueue\.main\.async/);
  const share = methodBody(swift, '@objc func shareArtifact');
  assert.match(share, /DispatchQueue\.main\.async/);
  assert.match(share, /popoverPresentationController/);
});

test('iOS readFile and readFileChunk accept the URLs picked in this session', () => {
  const swift = read('../ios/App/App/NativeCapabilitiesPlugin.swift');
  assert.match(methodBody(swift, '@objc func readFile'), /isReadablePickedFile/);
  assert.match(methodBody(swift, 'private func readFileChunk'), /isReadablePickedFile/);
  assert.match(methodBody(swift, 'private func isReadablePickedFile'), /pickedFileUrls/);
  assert.match(
    methodBody(swift, 'public func imagePickerController\\(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo'),
    /pickedFileUrls\.insert/,
    'photo-library picks must become readable',
  );
  assert.match(
    methodBody(swift, 'public func documentPicker\\(_ controller: UIDocumentPickerViewController, didPickDocumentsAt'),
    /pickedFileUrls\.formUnion/,
    'document picks must become readable',
  );
});

test('iOS picker state shared across queues is guarded by a lock', () => {
  const swift = read('../ios/App/App/NativeCapabilitiesPlugin.swift');
  assert.match(swift, /private let pickedFilesLock = NSLock\(\)/);
  assert.match(methodBody(swift, 'private func isReadablePickedFile'), /pickedFilesLock\.lock\(\)/);
  assert.match(methodBody(swift, 'private func deleteTemporaryCameraFile'), /pickedFilesLock\.lock\(\)/);
});
