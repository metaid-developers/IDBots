import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { renderToStaticMarkup } from 'react-dom/server';
import WorkspaceRail from '../src/renderer/components/layout/WorkspaceRail';
import { i18nService } from '../src/renderer/services/i18n';
import type { CenterMode } from '../src/renderer/types/activityCenter';

test.beforeEach(t => {
  // Tooltip positions itself after layout. Static markup has no layout phase.
  assert.ok('mock' in t);
  t.mock.method(React, 'useLayoutEffect', React.useEffect);
});

const noop = () => undefined;
const state = {
  scheduledTask: { tasks: [{ enabled: true, state: { runningAtMs: 123, lastStatus: 'running' } }] },
  longTermTask: { board: { cards: [{ id: 'pending', stage: 'active', column: 'waiting_owner' }] } },
};

function render(mode: 'browser'|'home', withBridge = true, selected: CenterMode|null = null) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { electron: { platform: 'darwin', activityCenter: withBridge ? {} : undefined } },
  });
  try {
    const store = configureStore({ reducer: () => state });
    return renderToStaticMarkup(<Provider store={store}>
      <WorkspaceRail mode={mode} internetPane="browser" homeSection="records"
        onSelectInternetPane={noop} onSelectHomeSection={noop} onNewChat={noop} onShowSettings={noop}
        activity={{ mode:selected, toggle:noop, setMode:noop, count:2, processingCount:1 }}/>
    </Provider>);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'window', saved);
    else Reflect.deleteProperty(globalThis, 'window');
  }
}

const railItems = (html:string) => Array.from(html.matchAll(/data-rail-item="([^"]+)"/g), m => m[1]);
function button(html:string, name:string) {
  const start = html.indexOf(`data-rail-item="${name}"`);
  assert.ok(start > 0);
  return html.slice(start,html.indexOf('</button>',start));
}

const centers = [
  { id:'notification', mode:'notification', en:'Notification center', zh:'通知中心' },
  { id:'tasks', mode:'task', en:'Task center', zh:'任务中心' },
  { id:'process', mode:'process', en:'Process center', zh:'进程中心' },
] as const;

for (const face of ['browser','home'] as const) {
  for (const locale of ['zh','en'] as const) {
    test(face+' exposes independent centers in '+locale+' and keeps attention on the bell', t => {
      const saved = i18nService.getLanguage();
      t.after(() => i18nService.setLanguage(saved, { persist:false }));
      i18nService.setLanguage(locale, { persist:false });
      for (const selected of centers) {
        const html = render(face,true,selected.mode);
        const items = railItems(html);
        assert.deepEqual(items.slice(-4),['notification','tasks','process','settings']);
        assert.equal((html.match(/aria-pressed="true"/g) ?? []).length,1);
        for (const center of centers) {
          const item = button(html,center.id);
          assert.equal(items.filter(id => id === center.id).length,1);
          assert.ok(item.includes('aria-pressed="'+(center.mode === selected.mode)+'"'));
          if (center.mode === 'notification') {
            assert.ok(item.includes('aria-label="'+center[locale]+' · '));
            assert.match(item,/1 (need attention|需关注).*1 (processing|处理中)/);
          } else {
            assert.ok(item.includes('aria-label="'+center[locale]+'"'));
            assert.doesNotMatch(item,/right-0|>1<\/span>/);
          }
        }
        assert.doesNotMatch(html,/tracked-task-decision-indicator|scheduled-task-running-indicator/);
      }
    });
  }
}

test('DC-55: BotWorks only starts conversations, even with a live scheduled task', () => {
  const html = render('home');
  assert.deepEqual(railItems(html), ['newTask', 'notification', 'tasks', 'process', 'settings']);
  assert.ok(button(html, 'newTask').includes('aria-label="' + i18nService.t('createNewChat') + '"'));
  assert.doesNotMatch(html, /scheduled-task-running-indicator/);
});

test('DC-55: legacy builds keep the Studio board and its indicator when the activity bridge is absent', () => {
  const studio = render('browser',false);
  assert.deepEqual(railItems(studio),['browser','tasks','metaapps','myBots','settings']);
  assert.match(button(studio,'tasks'), /tracked-task-decision-indicator/);
  assert.deepEqual(railItems(render('home',false)),['newTask','longTerm','groupTasks','settings']);
  assert.match(button(render('home', false), 'longTerm'), /scheduled-task-running-indicator/);
});
