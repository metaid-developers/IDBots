import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider } from 'react-redux';
import BotBrowserCoworkPanel from '../src/renderer/features/botBrowser/BotBrowserCoworkPanel';
import { store } from '../src/renderer/store';
import { setBrowserSession } from '../src/renderer/store/slices/browserCoworkSlice';
import type { CoworkSession } from '../src/renderer/types/cowork';

test('Studio renders a single scrollable transcript without a second message locator or preview', t => {
  if (typeof window === 'undefined') {
    Object.assign(globalThis, { window: {} });
    t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  }
  const previous = store.getState().browserCowork.currentSession;
  t.after(() => { store.dispatch(setBrowserSession(previous)); });
  store.dispatch(setBrowserSession({
    id: 'studio-reader',
    title: 'Welcome session',
    sessionType: 'browser',
    metabotId: 1,
    messages: [
      { id: 'first', type: 'user', content: 'Unique question', timestamp: 1000 },
      { id: 'last', type: 'assistant', content: 'Unique answer', timestamp: 2000 },
    ],
  } as CoworkSession));
  const markup = renderToStaticMarkup(React.createElement(Provider, {
    store, children: React.createElement(BotBrowserCoworkPanel),
  }));
  assert.equal(markup.match(/studio-transcript[^"]*overflow-y-auto/g)?.length, 1);
  assert.equal(markup.match(/data-panel-message-id=/g)?.length, 2);
  assert.equal(markup.match(/Unique answer/g)?.length, 1);
  assert.doesNotMatch(markup, /panel-locator|scrollbar-width:none|studio-sweep-boundary|panel-scroll-to-bottom/);
});
