import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createCueGate, playCue, soundsEnabled, saveSounds, listenForNotificationSounds } from '../src/renderer/services/notificationSounds';
import { NotificationSoundSettings } from '../src/renderer/components/settings/NotificationSoundSettings';
import { NotificationService } from '../src/main/services/notificationService';

test('only fresh owner actions and actual reminders can play in the foreground', () => {
  const cue = createCueGate();
  const event = (insertedType?: string) => ({eventId: 'id', insertedType});
  for (const kind of [undefined, 'work.completed', 'scheduled.completed', 'scheduled.failed', 'scheduled.reminder_preview', 'daily_report.completed',
    'longterm.completed', 'orchestration.attempt.completed', 'surf.completed']) {
    assert.equal(cue(event(kind), true, 0), null);
  }
  assert.equal(cue(event('decision.enqueued'), false, 1), null);
  assert.equal(cue(event('scheduled.reminder'), true, 2), 'reminder');
  assert.equal(cue(event('decision.enqueued'), true, 900), null);
  assert.equal(cue(event('decision.enqueued'), true, 4002), 'decision');
  assert.equal(cue(event('longterm.waiting_owner'), true, 8100), 'decision');
});

test('insert, replay, mark read and mark all read carry just one cue', () => {
  const events: unknown[] = [];
  let inserted = false;
  const store = {
    record: () => !inserted && (inserted = true),
    markRead: () => 1, markAllRead: () => 1, list: () => ({items:[{eventId:'decision:id'}]}),
  };
  const service = new NotificationService(store as any, event => events.push(event));
  const decision = {itemId:'id', taskTitle:'sample', kind:'choice', twinMetabotId:1};
  service.recordDecisionEnqueued(decision);
  service.recordDecisionEnqueued(decision);
  service.markRead(['decision:id']);
  service.markAllRead();
  assert.deepEqual(events, [{eventId:'decision:id',insertedType:'decision.enqueued'},
    {eventId:'decision:id'}, {eventId:'decision:id'}]);
});

test('no storage or audio device defaults to quiet and still renders both previews', async () => {
  assert.equal(soundsEnabled(), false);
  assert.equal(saveSounds(true), false);
  assert.equal(await playCue('decision'), false);
  const html = renderToStaticMarkup(<NotificationSoundSettings zh />);
  assert.match(html, /aria-checked="false"/);
  assert.match(html, /试听到点提醒/);
  assert.match(html, /试听待拍板/);
  for (const cue of ['reminder','decision']) {
    const bytes = readFileSync(new URL('../public/notification-sounds/' + cue + '.wav', import.meta.url));
    assert.equal(bytes.toString('ascii',0,4), 'RIFF');
    assert.equal(bytes.toString('ascii',8,12), 'WAVE');
    assert.ok(bytes.length > 10000 && bytes.length < 40000);
  }
});

test('the desktop listener observes opt-in, focus and dismissal and detaches on unmount', async t => {
  const registered = new Set<(event: {eventId: string; insertedType?: string}) => void>();
  const played: string[] = [];
  let preference: string | null = null;
  let focused = true;
  const page = {hidden:false, hasFocus:() => focused, body:{dataset:{notificationCenterOpen:'false'}}};
  const overrides = {
    window: {electron: {notification: {
      onChanged(callback: (event: {eventId: string; insertedType?: string}) => void) {
        registered.add(callback);
        return () => { registered.delete(callback); };
      },
    }}},
    document: page,
    localStorage: {
      getItem: () => preference,
      setItem: (_key:string, value:string) => { preference = value; },
    },
    Audio: class {
      constructor(private src: string) {}
      pause() {}
      async play() { played.push(this.src); }
    },
  };
  for (const [key, value] of Object.entries(overrides)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
    Object.defineProperty(globalThis, key, {value, configurable:true});
  }
  const stop = listenForNotificationSounds();
  const fire = (insertedType?: string) => {
    for (const listener of registered) listener({eventId:'e', insertedType});
  };
  assert.equal(soundsEnabled(), false);
  fire('decision.enqueued');
  assert.equal(await playCue('reminder'), true);
  assert.equal(soundsEnabled(), false, 'preview must not change the preference');
  assert.equal(saveSounds(true), true);
  focused = false;
  fire('decision.enqueued');
  focused = true;
  page.hidden = true;
  fire('decision.enqueued');
  page.hidden = false;
  page.body.dataset.notificationCenterOpen = 'true';
  fire('decision.enqueued');
  page.body.dataset.notificationCenterOpen = 'false';
  fire();
  assert.deepEqual(played, ['./notification-sounds/reminder.wav']);
  fire('longterm.waiting_owner');
  fire('scheduled.reminder');
  assert.deepEqual(played, ['./notification-sounds/reminder.wav', './notification-sounds/decision.wav']);
  stop();
  assert.equal(registered.size, 0);
  assert.equal(saveSounds(false), true);
  assert.equal(soundsEnabled(), false);
});
