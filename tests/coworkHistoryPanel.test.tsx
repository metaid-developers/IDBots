import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import CoworkHistoryPanel, { MessageHit, HistoryText } from '../src/renderer/features/botBrowser/CoworkHistoryPanel';
import { extendHistory, historyDayLabel, historySnippet } from '../src/renderer/features/botBrowser/studioHistoryView';
import { i18nService } from '../src/renderer/services/i18n';
import type { StudioChatHistoryMessage, StudioChatHistoryPage } from '../src/shared/studioChatHistory';
import { calendarCells, initialMonthView, localDayKey, monthOptionLabel, yearOptions } from '../src/renderer/features/botBrowser/panelHistoryDateFilter';
import { copyCoworkSessionLinkToClipboard } from '../src/renderer/components/cowork/coworkSessionLink.js';

const twin = {id:1, name:'Nova', avatar:null};
const noop = () => {};
const message = (id: string, content = '确认验收'): StudioChatHistoryMessage =>
  ({id, sessionId: 'physical-session-1',timestamp:new Date(2026,11,29,7,6).getTime(),type:'user',content});

test('Studio opens on messages with a search field, sender controls and collapsed date filter in both languages', t => {
  const initial = i18nService.getLanguage();
  t.after(() => i18nService.setLanguage(initial, {persist:false}));
  for (const lang of ['zh','en'] as const) {
    i18nService.setLanguage(lang, {persist:false});
    const html = renderToStaticMarkup(<CoworkHistoryPanel twin={twin} onQuote={noop} onClose={noop}/>);
    assert.match(html, /role="dialog"/);
    assert.match(html, /role="searchbox"/);
    assert.match(html, /Nova/);
    assert.match(html, /aria-expanded="false"/);
    assert.ok(html.includes(lang === 'zh' ? '搜索聊天内容' : 'Search messages'));
    assert.ok(html.includes(lang === 'zh' ? '聊天记录' : 'Chat history'));
    assert.doesNotMatch(html, /Session history|会话|改名|置顶|删除|cowork-session-item|studioHistory[A-Z]/);
  }
});

test('no Twin cannot search or select a different bot', () => {
  const html = renderToStaticMarkup(<CoworkHistoryPanel twin={null} onQuote={noop} onClose={noop}/>);
  assert.ok(html.includes(i18nService.t('studioHistoryNoTwin')));
  assert.doesNotMatch(html, /searchbox|combobox/);
});

test('each hit shows the real speaker, time and literal highlighted match, never the session id', () => {
  const hit = (input:StudioChatHistoryMessage, keyword:string) =>
    renderToStaticMarkup(<MessageHit twin={twin} message={input} keyword={keyword} open={noop}/>);
  const html = hit(message('owner'), '验收');
  assert.match(html,/07:06/);
  assert.match(html,/确认<mark[^>]+>验收<\/mark>/);
  assert.ok(html.includes(i18nService.t('studioHistoryMe')));
  assert.doesNotMatch(html, /physical-session-1|Nova/);
  const reply = hit({...message('reply','文'.repeat(300)+'[*] Delta <img>'), type:'assistant'}, '[*]');
  assert.match(reply, /Nova/);
  assert.match(reply, /…文+<mark[^>]+>\[\*\]<\/mark>/);
  assert.doesNotMatch(reply, /<img/);
});

test('long replies show a compact snippet around a match without splitting emoji', () => {
  const raw = '🎈'.repeat(160)+' **Seats** [report](/long/123.html) ' + '🎈'.repeat(80);
  const preview = historySnippet(raw, 'seats', 35);
  assert.match(preview,/^…🎈+ Seats report 🎈+…$/u);
  assert.doesNotMatch(preview, /\uFFFD|123.html|\*\*/);
  assert.match(historySnippet(raw,'123.html'),/123\.html/);
});

test('the reading view never instantiates a link, live preview or remote media', () => {
  const html = renderToStaticMarkup(<HistoryText message={{...message('old',
    '**Report** [decision](idbots://abc) ![image](https://example.org/image.png) <script>x</script>'),type:'assistant'}}/>);
  assert.match(html,/<strong>Report<\/strong>/);
  assert.match(html,/decision/);
  assert.doesNotMatch(html,/<script|<iframe|<img|<a |href=|https:|idbots:/);
});

test('context can page in both directions across the anchor without dropping the opposite cursor', () => {
  const make = (ids:string[], hasOlder:boolean, hasNewer:boolean): StudioChatHistoryPage =>
    ({messages:ids.map(id=>message(id)),hasOlder,hasNewer,activeDays:[]});
  const first = make(['c','b'], true,true);
  const older = extendHistory(first, make(['b','a'],false,true),'before');
  assert.equal(older.hasNewer,true);
  const both = extendHistory(older, make(['e','d','c'],true,false),'after');
  assert.deepEqual(both.messages.map(m=>m.id),['e','d','c','b','a']);
  assert.equal(both.hasOlder,false);
  assert.equal(both.hasNewer,false);
  assert.deepEqual(first.messages.map(m=>m.id),['c','b']);
});

test('day headings are local and show the year across New Year', () => {
  const now = new Date(2027,0,1,0,4).getTime();
  assert.match(historyDayLabel(now,true,now),/^今天/);
  assert.match(historyDayLabel(now - 10 * 60_000,true,now),/^昨天.*2026/);
  assert.match(historyDayLabel(now - 10 * 60_000,false,now),/^Yesterday.*2026/);
});

test('copy session id uses the same payload as the BotWorks row action', () => {
  let copied = '';
  const copiedSuccessfully = copyCoworkSessionLinkToClipboard('session-1', {
    writeText(value: string) {
      copied = value;
      return Promise.resolve();
    },
  });
  assert.equal(copiedSuccessfully, true);
  assert.equal(copied, 'IDBots://session-1');
});

// ── panelHistoryDateFilter (the inline date filter's pure model) ──────────

// Fixed reference instants, built through the LOCAL Date constructor so the
// expectations hold whatever timezone this machine runs in.
const NOV_2026 = (day: number, hour = 12) => new Date(2026, 10, day, hour).getTime();

test('localDayKey stamps a local YYYY-MM-DD key', () => {
  assert.equal(localDayKey(NOV_2026(11, 23)), '2026-11-11');
  assert.equal(localDayKey(new Date(2026, 0, 2).getTime()), '2026-01-02');
});

test('the calendar grid is Monday-first with six fixed weeks', () => {
  // 2026-11-01 is a Sunday: six lead slots (Oct 26 Mon … Oct 31 Sat) come
  // first, the month starts at slot 6, and the grid always holds 42 cells.
  const cells = calendarCells(2026, 10);
  assert.equal(cells.length, 42);
  assert.equal(cells[6].key, '2026-11-01');
  assert.ok(cells[0].inMonth === false && cells[5].inMonth === false);
  assert.equal(cells[0].day, 26);
  const inMonth = cells.filter((cell) => cell.inMonth);
  assert.equal(inMonth.length, 30);
  assert.equal(inMonth[0].day, 1);
  assert.equal(inMonth.at(-1)!.day, 30);
});

test('the view opens on the newest scoped month and the year list stays reachable', () => {
  const sessions = [
    { id: 'old', updatedAt: new Date(2024, 5, 1).getTime() },
    { id: 'new', updatedAt: NOV_2026(2) },
  ];
  assert.deepEqual(initialMonthView(sessions, NOV_2026(11)), { year: 2026, month: 10 });
  assert.deepEqual(initialMonthView([], NOV_2026(11)), { year: 2026, month: 10 });
  const years = yearOptions(sessions, { year: 2026, month: 10 }, NOV_2026(11));
  assert.deepEqual(years, [2026, 2024]);
});

test('month option labels follow the active language', () => {
  assert.equal(monthOptionLabel(10, 'zh'), '11月');
  assert.equal(monthOptionLabel(0, 'en'), 'January');
});

test('a quiet bot opens on its last active month across a year boundary', () => {
  const now = new Date(2027, 0, 3).getTime();
  const newest = new Date(2026, 11, 31, 23, 59).getTime();
  const rows = [{ updatedAt: newest }, { updatedAt: NOV_2026(1) }];
  const view = initialMonthView(rows, now);
  assert.deepEqual(view, { year: 2026, month: 11 });
  assert.deepEqual(yearOptions(rows, view, now), [2027, 2026]);
  assert.deepEqual(initialMonthView([], now), { year: 2027, month: 0 });
});

test('invalid activity timestamps cannot hide a valid month or break the empty fallback', () => {
  const now = NOV_2026(1);
  const invalid = [
    { updatedAt: NaN },
    { updatedAt: Infinity },
    { updatedAt: 0 },
    { updatedAt: null as unknown as number },
  ];
  assert.deepEqual(initialMonthView(invalid, now), { year: 2026, month: 10 });
  assert.deepEqual(yearOptions(invalid, { year: 2026, month: 10 }, now), [2026]);
  const rows = [...invalid, { updatedAt: new Date(2025, 6, 1).getTime() }];
  const view = initialMonthView(rows, now);
  assert.deepEqual(view, { year: 2025, month: 6 });
  assert.deepEqual(yearOptions(rows, view, now), [2026, 2025]);
});
