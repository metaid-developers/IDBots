import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { Provider } from 'react-redux';
import { renderToStaticMarkup } from 'react-dom/server';
import { store } from '../src/renderer/store';
import { setSessions } from '../src/renderer/store/slices/coworkSlice';
import HomeSidebar from '../src/renderer/components/HomeSidebar';
import { i18nService } from '../src/renderer/services/i18n';
import type { CoworkSessionSummary } from '../src/renderer/types/cowork';

test('BotWorks counts direct chats, IM and explicit follow-ups without listing Studio or background work', t => {
  const previous = globalThis.window;
  const saved = store.getState().cowork.sessions;
  t.after(() => {
    store.dispatch(setSessions(saved));
    globalThis.window = previous;
  });
  globalThis.window = {
    electron: { activityCenter: {}, platform: 'darwin' },
    localStorage: { getItem: () => null },
  } as unknown as Window & typeof globalThis;
  const row = (id: string, extra: Partial<CoworkSessionSummary> = {}): CoworkSessionSummary => ({
    id, title: id, sessionType: 'standard', status: 'idle', pinned: false,
    createdAt: 1, updatedAt: 2, ...extra,
  });
  store.dispatch(setSessions([
    row('Direct sample'),
    row('IM sample', {sessionType:'a2a', imChannel:'im:qq:group'}),
    row('Online sample', {sessionType:'a2a'}),
    row('Follow-up sample', {autoOrigin:'schedule', followUpState:'pending', followUpSource:'manual'}),
    row('Hidden Studio', {sessionType:'browser'}),
    row('Hidden group', {sessionType:'group_task'}),
    row('Hidden worker', {autoOrigin:'orchestration'}),
    row('Hidden alarm', {autoOrigin:'schedule'}),
  ]));
  const markup = renderToStaticMarkup(<Provider store={store}>
    <HomeSidebar mode="home" isCollapsed={false} onShowCowork={() => {}} onShowGroupTasks={() => {}}
      onSelectHome={() => {}} onSelectSurface={() => {}} />
  </Provider>);
  for (const title of ['Direct sample', 'IM sample', 'Follow-up sample']) assert.ok(markup.includes(title), title);
  assert.doesNotMatch(markup, /Hidden |Online sample/);
  const count = i18nService.t('coworkTabCountChats');
  assert.ok(markup.includes(count.replace('{count}', '3')));
  assert.ok(markup.includes(count.replace('{count}', '1')));
});
