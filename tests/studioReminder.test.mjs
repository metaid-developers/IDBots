import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { createSqliteStore } from './memoryTestUtils.mjs';

const require = Module.createRequire(import.meta.url);
const { studioReminderSchedule, directReminder } = require('../dist-electron/main/services/studioReminder.js');
const { NotificationService } = require('../dist-electron/main/services/notificationService.js');
const { NotificationStore } = require('../dist-electron/main/notificationStore.js');
const { ScheduledTaskStore } = require('../dist-electron/main/scheduledTaskStore.js');
const { readActivity, unreadReminderCount, activityDecisionCount } = require('../dist-electron/main/services/activityCenter.js');

const { studioOwnerMessageForTurn } = require('../dist-electron/main/libs/studioLocalAcceptanceTurn.js');
const { buildOwnerTurnInputPrompt } = require('../dist-electron/main/libs/coworkPromptStrategy.js');
const { buildNativeScheduledTaskAgentTools } = require('../dist-electron/main/libs/scheduledTaskAgentTools.js');

const requestAt = new Date('2026-12-29T17:45:16').getTime();
const request = { id:'human', timestamp:requestAt, content:'那这样，一分钟以后提醒我去喝水' };
const input = {schedule:{type:'at',datetime:'2026-12-29T17:46:30'},taskTitle:'Water',prompt:'Remind the owner'};
const create = (changes={}, content=request.content) => studioReminderSchedule({...input,...changes},{...request,content},requestAt+11000);

test('a one-minute reminder uses the owner clock, not the model tool-call clock', () => {
  assert.deepEqual(create(), {type:'at',datetime:'2026-12-29T17:46:16',reminder:{messageId:'human',text:'去喝水'}});
  assert.equal(create({reminderText:'Water break'},'Remind me to drink water in 1 minute').datetime,'2026-12-29T17:46:16');
  assert.equal(create({},'明天早上八点提醒我去机场').datetime,input.schedule.datetime);
  assert.equal(create({targetSessionId:'worker'}).reminder,undefined);
  assert.equal(create({schedule:{type:'interval',intervalMs:60000}}).reminder,undefined);
  assert.equal(create({},'一分钟后检查文件然后提醒我核对').reminder,undefined);
  assert.equal(create({reminderText:'Water break'},'帮我整理今天的周报').reminder,undefined);
  assert.equal(studioReminderSchedule(input,null).reminder,undefined);
  assert.equal(studioReminderSchedule(input,request,requestAt+900000).reminder,undefined);
  assert.equal(directReminder({schedule:create(),originContext:'surf',originSessionId:'s'}),undefined);
});

test('a reminder belongs to its owner turn even if the Studio transcript advances before the tool call', async () => {
  const original = {...request,type:'user',metadata:{submissionId:'posted'}};
  let latest = original;
  const db = {getLatestHumanMessageId:()=>latest.id, getMessageById:()=>latest,
    getSessionWithoutMessages:()=>({sessionType:'browser',metabotId:1,assistantMode:true})};
  const turn = {sessionId:'studio',acknowledgeOwner:true};
  const prompt = buildOwnerTurnInputPrompt(original.content);
  assert.equal(studioOwnerMessageForTurn(db,{...turn,acknowledgeOwner:false},prompt),null);
  const anchor = studioOwnerMessageForTurn(db,turn,prompt);
  assert.equal(anchor?.id,original.id);
  latest = {...request,id:'another',content:'Different message'};
  assert.equal(studioOwnerMessageForTurn(db,turn,prompt),null);
  const calls = [];
  const tools = buildNativeScheduledTaskAgentTools({
    viewer:'twin',sessionId:'studio',reminderOwnerMessageId:()=>anchor.id,
    tool:(name,_description,_schema,handler)=>({name,handler}),
    control:{isStudioSession:()=>true,resolveSessionMetabotId:()=>1,
      listLocalBots:()=>[{id:1,botName:'Nova',role:'twin'},{id:2,botName:'Worker',role:'worker'}],
      createTask:args=>{calls.push(args);return {...args,state:{},id:'id'};}},
  });
  const handler = tools.find(item=>item.name==='scheduled_task_create').handler;
  for (const metabotId of [1,2]) {
    const result = await handler({metabotId,name:'Water',prompt:'One-time reminder',scheduleType:'at',
      at:'2099-12-29T17:46:30',reminderText:'Drink water',reminderOwnerMessageId:'forged'});
    assert.ok(!result.isError,result.content[0].text);
  }
  assert.equal(calls[0].reminderOwnerMessageId,original.id);
  assert.equal(calls[1].reminderOwnerMessageId,undefined);
  assert.equal(calls[1].reminderText,undefined);
});

function schedulerClass() {
  const load = Module._load;
  try {
    Module._load = function(name,...rest) {
      return name === 'electron' ? {BrowserWindow:{getAllWindows:()=>[]}} : load.call(this,name,...rest);
    };
    delete require.cache[require.resolve('../dist-electron/main/ipc/broadcast.js')];
    delete require.cache[require.resolve('../dist-electron/main/libs/scheduler.js')];
    return require('../dist-electron/main/libs/scheduler.js').Scheduler;
  } finally { Module._load = load; }
}

test('preview, one real firing, durable notification, no agent session or secondary report', async t => {
  const {db,cleanup} = await createSqliteStore();
  t.after(cleanup);
  for (const name of ['CoworkStore','StudioDecisionQueueStore','OrchestrationStore','LongTermTaskStore','ProactiveFollowUpStore']) {
    const Store = require('../dist-electron/main/' + name[0].toLowerCase() + name.slice(1) + '.js')[name];
    new Store(db,()=>{},{deferHeavyStartupMaintenance:true});
  }
  const store = new ScheduledTaskStore(db,()=>{});
  const notifications = new NotificationStore(db,()=>{});
  const events = [];
  const service = new NotificationService(notifications,e=>events.push(e.eventId));
  const task = store.createTask({
    name:'Water break',description:'Water',prompt:'Remind me',schedule:{...create(),datetime:new Date(Date.now()+1200).toISOString()},
    origin:'agent',originContext:'studio',originSessionId:'studio',workingDirectory:process.cwd(),
    systemPrompt:'',executionMode:'auto',metabotId:1,enabled:true,expiresAt:null,notifyPlatforms:[],
  });
  const Scheduler = schedulerClass();
  const terminal = [];
  const fired = Promise.withResolvers();
  let agentCalls = 0;
  const scheduler = new Scheduler({
    scheduledTaskStore:store, coworkStore:{}, desktopCenter:true,
    getCoworkRunner:()=>{agentCalls++; throw new Error('unexpected model call');},
    deliverReminder:(rule,run,text)=>{
      assert.equal(service.recordReminder(rule,run,text,true),true);
      assert.equal(service.recordReminder(rule,run,text,true),false);
    },
    onRunTerminal:(_,run)=>{
      terminal.push(run);
      if (run.trigger === 'scheduled') fired.resolve(run);
    },
  });
  scheduler.reportRunToOriginSession = ()=>{agentCalls++;};
  t.after(()=>scheduler.stop());
  await scheduler.executeTask(task,'manual');
  const pending = store.getTask(task.id);
  assert.equal(pending.enabled,true);
  assert.equal(pending.fireCount,0);
  assert.equal(pending.state.nextRunAtMs,task.state.nextRunAtMs);
  assert.equal(unreadReminderCount(db),0);
  assert.equal(notifications.get(events[0]).type,'scheduled.reminder_preview');
  scheduler.start();
  const timeout = setTimeout(()=>fired.reject(new Error('No scheduled delivery')),8000);
  t.after(()=>clearTimeout(timeout));
  const run = await fired.promise;
  assert.ok(Date.parse(run.startedAt)>=task.state.nextRunAtMs);
  assert.deepEqual(terminal.map(r=>[r.trigger,r.status,r.sessionId]),[['manual','completed',null],['scheduled','completed',null]]);
  assert.equal(agentCalls,0);
  assert.equal(store.getTask(task.id).enabled,false);
  assert.equal(store.getTask(task.id).fireCount,1);
  assert.equal(store.getTask(task.id).state.nextRunAtMs,null);
  assert.equal(events.length,2);
  assert.equal(unreadReminderCount(db),1);
  assert.equal(activityDecisionCount(db),0);
  const snapshot = () => readActivity(db,process.cwd(),true);
  const delivered = snapshot().reminders.filter(item=>!item.preview);
  assert.equal(delivered.length,1);
  assert.equal(delivered[0].eventId,events[1]);
  assert.equal(delivered[0].text,'去喝水');
  assert.equal(delivered[0].unread,true);
  assert.equal(snapshot().processes.find(p=>p.id==='schedule:'+task.id).schedule.result,'去喝水');
  service.markRead([events[1]]);
  assert.equal(unreadReminderCount(db),0);
  store.deleteTask(task.id);
  assert.equal(snapshot().reminders.find(item=>item.eventId===events[1]).unread,false);
});

test('the runner releases the owner message after a failed turn and never reuses it for a callback', async () => {
  const originalLoad = Module._load;
  let CoworkRunner;
  try {
    Module._load = function(name, ...rest) {
      if (name === 'electron') return { app: { isPackaged: false, getPath: process.cwd, getAppPath: process.cwd } };
      return originalLoad.call(this, name, ...rest);
    };
    ({ CoworkRunner } = require('../dist-electron/main/libs/coworkRunner.js'));
  } finally {
    Module._load = originalLoad;
  }
  const row = { ...request, type: 'user' };
  const runner = new CoworkRunner({
    getLatestHumanMessageId: () => row.id,
    getMessageById: () => row,
    getSessionWithoutMessages: () => ({sessionType:'browser',metabotId:1,assistantMode:true}),
    updateSession() {},
  });
  const turn = { sessionId:'studio', acknowledgeOwner:true, abortController:new AbortController() };
  runner.runLocalKernel = async session => {
    assert.equal(session.reminderOwnerMessageId, row.id);
    throw new Error('Interrupted owner turn');
  };
  await assert.rejects(runner.runClaudeCode(turn, row.content, process.cwd(), ''), /Interrupted owner turn/);
  assert.equal(turn.reminderOwnerMessageId, null);
  turn.acknowledgeOwner = false;
  runner.runLocalKernel = async session => assert.equal(session.reminderOwnerMessageId, undefined);
  await runner.runClaudeCode(turn, row.content, process.cwd(), '');
  assert.equal(turn.reminderOwnerMessageId, null);
});
