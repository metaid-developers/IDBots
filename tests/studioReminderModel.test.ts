import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRows } from '../src/renderer/components/activityCenter/model';
import { notificationEvent } from '../src/renderer/components/activityCenter/notificationEvent';
import type { ActivitySnapshot } from '../src/renderer/types/activityCenter';

test('a reminder has its own delivery identity, no decision and no dependency on a chat or a live rule', () => {
  const snapshot: ActivitySnapshot = { digests:[], processes:[{
    id:'schedule:one',kind:'schedule',title:'Old task title',actor:'Nova',state:'stopped',
    at:100,origin:'Studio',reason:'',sessions:[],logs:[],decisions:[],reports:[],
  }],reminders:[
    {eventId:'scheduled:r1',taskId:'one',at:99,text:'Drink water',preview:false,unread:true},
    {eventId:'scheduled:r2',taskId:'deleted',at:98,text:'Preview',preview:true,unread:false},
  ]};
  const rows = buildRows(snapshot,'notification');
  assert.equal(rows.length,2);
  const event = notificationEvent(rows[0],true);
  assert.equal(event.kind,'reminder');
  assert.equal(event.title,'Drink water');
  assert.equal(event.source,'到点提醒');
  assert.equal(event.urgent,false);
  assert.equal(rows[0].key,'scheduled:r1');
  assert.equal(rows[0].process?.id,'schedule:one');
  assert.equal(rows[1].process,undefined);
  assert.equal(notificationEvent(rows[1],true).source,'提醒预览');
  assert.equal(buildRows(snapshot,'process').length,1);
  assert.equal(buildRows({...snapshot,reminders:[]},'notification').length,0);
});
