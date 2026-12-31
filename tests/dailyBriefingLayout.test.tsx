import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import DailyReportSection from '../src/renderer/components/metabots/DailyReportSection';

const markup = renderToStaticMarkup(<DailyReportSection metabotId={1} onDelivered={() => {}} />);

test('briefing time has its own labeled row with 24 local hours and no assumed time while loading', () => {
  const switchAt = markup.indexOf('role="switch"');
  const rowAt = markup.indexOf('data-slot="metabot-daily-report-hour-row"');
  assert.ok(switchAt >= 0 && rowAt > switchAt);
  const row = markup.slice(rowAt);
  assert.match(row, /<label for="metabot-daily-report-hour">Report time \(local\)<\/label>/);
  assert.match(row, /<select[^>]+id="metabot-daily-report-hour"[^>]+disabled/);
  assert.match(row, /<option[^>]+selected[^>]*>--:--<\/option>/);
  assert.deepEqual([...row.matchAll(/<option value="(\d+)">([^<]+)<\/option>/g)].map(m => [m[1], m[2]]),
    Array.from({length:24}, (_, hour) => [String(hour), String(hour).padStart(2,'0') + ':00']));
});

test('the compact clock overrides the vertical padding used on process selectors', () => {
  const css = readFileSync(new URL('../src/renderer/components/activityCenter/activityCenter.css', import.meta.url), 'utf8');
  // The generic selector takes 18px from a 30px box, leaving only 10px for 13px digits.
  const clock = css.match(/\.id-activity \.ac-settings select\s*\{([^}]+)\}/)?.[1] ?? '';
  assert.match(clock, /padding:\s*0\s+[\d.]+px\s+0\s+[\d.]+px/);
  assert.match(clock, /line-height:\s*normal/);
});
