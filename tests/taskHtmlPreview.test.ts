import test from 'node:test';
import assert from 'node:assert/strict';
import { taskHtmlOpenHandler } from '../src/renderer/components/longTermTasks/taskHtmlPreview';

test('open local HTML in a new browser tab with encoded path segments', () => {
  const events: CustomEvent[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {
    dispatchEvent: (event: CustomEvent) => events.push(event),
  } });
  try {
    taskHtmlOpenHandler('/tmp/A #1.HTML')?.();
    taskHtmlOpenHandler('C:\\Reports\\draft.htm')?.();
    assert.deepEqual(events.map(e => [e.type, e.detail]), [
      ['botBrowser:openUri', { uri: 'preview-metaapp://localhost/tmp/A%20%231.HTML', newTab: true }],
      ['botBrowser:openUri', { uri: 'preview-metaapp://localhost/C:/Reports/draft.htm', newTab: true }],
    ]);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  }
});

test('preserve normal handling for directories, documents and nonlocal paths', () => {
  assert.equal(taskHtmlOpenHandler('/tmp/dir.html', true), undefined);
  for (const path of ['report.html', '/tmp/file.md', 'https://example.org/a.html', '//host/a.html']) {
    assert.equal(taskHtmlOpenHandler(path), undefined);
  }
});
