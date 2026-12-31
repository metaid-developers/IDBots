import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskNavigationContext } from '../src/renderer/components/activityCenter/TaskNavigation';
import LongTermTaskCard from '../src/renderer/components/longTermTasks/LongTermTaskCard';
import LongTermTaskDetail from '../src/renderer/components/longTermTasks/LongTermTaskDetail';
import LongTermTaskPeekDrawer from '../src/renderer/components/longTermTasks/LongTermTaskPeekDrawer';
import { boardReviewIds, taskProgressLabel } from '../src/renderer/components/longTermTasks/TaskCenterLinks';
import { i18nService } from '../src/renderer/services/i18n';
import type { LongTermTaskDetail as Task } from '../src/renderer/types/longTermTask';

const noop = () => undefined;
test('The task list distinguishes a submitted file from an accepted outcome', () => {
  assert.match(taskProgressLabel('submitted for review: Echo 9378 bytes sha256=...'), /awaiting verification|等待复验/);
  assert.equal(taskProgressLabel('Echo is working'),'Echo is working');
});
const actions = ['accept','reject','skip','unblock','complete'].map(key => i18nService.t('longTermTask.action.'+key));
function render(bindings: Task['studioDecisions'], status = 'waiting_owner', studio = false, stage:Task['stage'] = 'active',
  decisionVersion = 'reviewed-v1', cardOverrides: Partial<Task> = {}, configure?: (task: Task) => void) {
  const task = {
    id:'task54',stage,column:status,title:'DC-54',goal:'Review delivery',participants:[],decisionVersion,
    currentSubtaskId:'step1',currentSubtaskTitle:'Review',currentSubtaskStatus:status,
    progress:{accepted:0,total:3,percent:0},events:[],decisionSessionIds:[],studioDecisions:bindings,
    subtasks:['step1','step2','step3'].map((id,i) => ({
      id,ordinal:i+1,title:id,status:i ? 'waiting_owner' : status,dependsOn:[],acceptanceCriteria:[],evidence:[],sessionId:'exec',
    })),
    sessionLinks:['origin','discussion','worker_exec','supervision'].map(role => ({
      role,sessionId:role,sessionTitle:'link-'+role,updatedAt:'2026-12-18T00:00:00Z',
    })),
  } as Task;
  if (studio) {
    task.originChannel = 'studio';
    task.sessionLinks![0].sessionSurface = 'studio';
    task.sessionLinks![1].sessionSurface = 'process';
  }
  configure?.(task);
  const state = {longTermTask:{details:{task54:task},board:{cards:[task]}}};
  const store = configureStore({reducer:() => state});
  const html = (element: React.ReactElement) => renderToStaticMarkup(<Provider store={store}>
    <TaskNavigationContext.Provider value={{openProcess:noop,openDecision:noop,openStudio:noop,discussInStudio:noop}}>
      {element}
    </TaskNavigationContext.Provider>
  </Provider>);
  return {
    task,detail:html(<LongTermTaskDetail taskId={task.id}/>),
    peek:html(<LongTermTaskPeekDrawer card={{...task,...cardOverrides}} onClose={noop} onExpandDetail={noop}/>),
    card:html(<LongTermTaskCard card={task} onOpen={noop}/>),
  };
}

test('DC-58: a completed or cancelled task never offers retroactive acceptance delegation', () => {
  assert.match(render(undefined).detail,/role="switch"/);
  for (const stage of ['done','cancelled'] as const) {
    assert.doesNotMatch(render(undefined,'done',true,stage).detail,/role="switch"/);
  }
});

test('Studio sources do not display the title of another chapter or expose old worker sessions as discussions', () => {
  const {peek,detail} = render(undefined,'waiting_owner',true);
  for (const view of [peek,detail]) {
    assert.match(view,/Discuss with Twin|与 Twin 讨论/);
    assert.match(view,/original Studio conversation|发起任务的 Studio 对话/);
    assert.doesNotMatch(view,/link-origin|link-discussion|link-worker_exec|link-supervision/);
  }
});

test('DC-54 only a linked step leaves the board for its notification', () => {
  const {task,peek,detail,card} = render([{id:'queue54',stepId:'step1'}]);
  assert.deepEqual(boardReviewIds(task),['step2','step3']);
  for (const view of [peek,detail]) {
    assert.match(view,/Decide in Notifications|去通知中心决定/);
    assert.match(view,/Task overview|任务概览/);
    for (const action of actions) assert.ok(!view.includes('>'+action+'<'),action);
    assert.match(view,/link-origin/);
    assert.match(view,/link-discussion/);
    assert.doesNotMatch(view,/link-worker_exec|link-supervision/);
  }
  assert.match(card,/Task overview|任务概览/);
  assert.ok(detail.includes(i18nService.t('longTermTask.reviewIndividually').replace('{count}','2')));
  assert.doesNotMatch(detail, /Accept all|一键全收/);
});

test('both desktop review surfaces require a detail version and the drawer never signs a different card', () => {
  const ready = render(undefined);
  const missing = render(undefined, 'waiting_owner', false, 'active', '  ');
  const outdated = render(undefined, 'waiting_owner', false, 'active', 'reviewed-v1',
    { updatedAt: '2026-12-21T00:00:00Z', decisionVersion: 'untrusted-card-version' });
  const verdictButtons = (html: string) => [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
    .filter(match => actions.slice(0, 2).includes(match[2].replace(/<[^>]+>/g, '').trim()));
  for (const view of [ready.detail, ready.peek]) {
    const buttons = verdictButtons(view);
    assert.equal(buttons.length, 2);
    assert.ok(buttons.every(button => !button[1].includes(' disabled=')));
  }
  for (const view of [missing.detail, missing.peek, outdated.peek]) {
    assert.ok(view.includes(i18nService.t('longTermTask.refreshDecision')));
    const buttons = verdictButtons(view);
    assert.equal(buttons.length, 2);
    assert.ok(buttons.every(button => button[1].includes(' disabled=')));
  }
});

test('processing does not invite another decision or unlock an externally waiting step', () => {
  const {detail,peek,card} = render([{id:'queue54',stepId:'step1',replyState:'processing'}],'waiting_external');
  for (const view of [detail,peek,card]) {
    assert.match(view,/Task overview|任务概览/);
    assert.doesNotMatch(view,/Decide in Notifications|去通知中心决定/);
    assert.ok(!view.includes('>'+actions[3]+'<'));
  }
  assert.match(render([{id:'queue54',stepId:'step1',replyState:'unresolved'}]).detail,/Decide in Notifications|去通知中心决定/);
});

test('unrelated decisions preserve direct review of ordinary steps but prevent completing the whole task', () => {
  const {detail,peek} = render([{id:'other',stepId:'step2'}]);
  for (const view of [detail,peek]) {
    assert.doesNotMatch(view,/Decide in Notifications|去通知中心决定/);
    assert.ok(view.includes('>'+actions[0]+'<'));
    assert.ok(view.includes('>'+actions[1]+'<'));
  }
  assert.ok(!detail.includes('>'+actions[4]+'<'));
  const legacy = render(undefined,'waiting_external');
  assert.ok(legacy.detail.includes('>'+actions[3]+'<'));
  assert.ok(legacy.detail.includes('>'+actions[4]+'<'));
});

function oneStep(task: Task) {
  const step = task.subtasks[0];
  task.title = task.goal = task.currentSubtaskTitle = step.title = step.description = 'Review checklist';
  task.subtasks = [step];
  task.progress.total = 1;
  step.waitNote = 'acceptance proposed: Checklist ready.\nVerify the quantities.';
  step.assigneeMetabotId = null;
}

test('A single owner review shows one title, one primary verdict and a separate skip-and-close action', t => {
  const previous = i18nService.getLanguage();
  t.after(() => i18nService.setLanguage(previous, { persist: false }));
  for (const language of ['en', 'zh'] as const) {
    i18nService.setLanguage(language, { persist: false });
    const { detail, peek } = render(undefined, 'waiting_owner', true, 'active', 'v1', {}, oneStep);
    for (const html of [detail, peek]) {
      assert.doesNotMatch(html, /acceptance proposed:|Waiting on: Checklist|等待：Checklist/i);
      assert.match(html, /Checklist ready\.\nVerify the quantities\./);
    }
    const text = detail.replace(/<[^>]+>/g, '');
    assert.equal(text.match(/Review checklist/g)?.length, 1);
    assert.doesNotMatch(text, /Unassigned|待分配|Milestones|里程碑|Skip remaining steps|跳过剩余步骤/);
    assert.match(text, /待验收|Ready for review/);
    assert.match(text, /Skip and close task|跳过并结束任务/);
    assert.match(text, /original Studio conversation|发起任务的 Studio 对话/);
    const primary = [...detail.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
      .filter(button => button[1].includes('bg-[#FFDC51]')).map(button => button[2].replace(/<[^>]+>/g, ''));
    assert.deepEqual(primary, [i18nService.t('longTermTask.action.accept')]);
  }
});

test('Studio distinguishes owner sign-off, intermediate delegation and a revocable local report grant', t => {
  const previous = i18nService.getLanguage();
  t.after(() => i18nService.setLanguage(previous, { persist: false }));
  for (const language of ['en', 'zh'] as const) {
    i18nService.setLanguage(language, { persist: false });
    const zh = language === 'zh';
    const studio = (configure: (task: Task) => void) =>
      render(undefined, 'waiting_owner', true, 'active', 'v1', {}, configure).detail;
    for (const enabled of [true, false]) {
      const single = studio(task => {
        oneStep(task);
        task.acceptanceDelegate = enabled;
      });
      assert.match(single, zh ? /最终交付由你验收/ : /You approve the final delivery/);
      assert.doesNotMatch(single, /role="switch"/);
      assert.ok(single.includes('>' + i18nService.t('longTermTask.action.accept') + '<'));
      const multi = studio(task => { task.acceptanceDelegate = enabled; });
      assert.match(multi, zh ? /授权 TwinBot 验收中间步骤/ : /Let TwinBot accept intermediate steps/);
      assert.ok(multi.includes('aria-checked="' + enabled + '"'));
      assert.doesNotMatch(multi, /本次本地 HTML|this local HTML report/);
    }
    const granted = studio(task => {
      task.finalAcceptance = 'twin_local';
      task.acceptanceDelegate = true;
    });
    assert.match(granted, /role="switch" aria-checked="true"/);
    assert.match(granted, zh ? /授权 TwinBot 验收本次本地 HTML/ : /Let TwinBot accept this local HTML report/);
    assert.match(granted, zh ? /重新开启只会恢复中间步骤/ : /restores permission for intermediate steps only/);
    const other = render(undefined, 'waiting_owner', false, 'active', 'v1', {}, oneStep).detail;
    assert.ok(other.includes('>' + i18nService.t('longTermTask.delegateAcceptance') + '<'));
  }
});

test('Local review files keep their path and full expandable verification note while the filename is the link', t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { electron: { activityCenter: {} } } });
  const note = 'SHA-256 ' + 'a'.repeat(64);
  const { detail } = render(undefined, 'waiting_owner', false, 'active', 'v1', {}, task => {
    oneStep(task);
    task.planArtifactUri = '/reports/plan.html';
    task.subtasks[0].evidence = [{ kind: 'file', uri: '/reports/checklist.html', note }];
  });
  assert.match(detail, /href="\/reports\/plan.html"/);
  const link = detail.match(/<a href="\/reports\/checklist\.html"[\s\S]*?<\/a>/)?.[0];
  assert.ok(link?.includes('>checklist.html<'));
  assert.ok(!link?.includes(note));
  const disclosure = detail.match(/<details\b[^>]*><summary[^>]*>[^<]+<\/summary><p[^>]*>SHA-256 a{64}<\/p>/)?.[0];
  assert.ok(disclosure?.includes('overflow-wrap:anywhere'));
  assert.ok(!disclosure?.includes(' open='));
});

test('Step and task closure remain distinct when skipping will not close the task', () => {
  const { detail } = render(undefined, 'waiting_external', false, 'active', 'v1', {}, task => {
    const step = task.subtasks[0];
    step.assigneeMetabotId = 43;
    step.waitNote = 'Keep this wording: acceptance proposed: external quote';
    step.description = 'Preserve this description';
    step.submission = { revision: 2, workerMetabotId: 12, artifacts: [], blockers: [],
      submittedAt: '2026-12-18T00:00:00Z', summary: 'Resubmitted' } as typeof step.submission;
  });
  for (const text of ['Bot #43', 'Bot #12', 'Review delivery', 'Preserve this description', 'Resubmitted',
    'Keep this wording: acceptance proposed: external quote', i18nService.t('longTermTask.delivery.history'),
    i18nService.t('longTermTask.action.complete'), i18nService.t('longTermTask.action.skip')]) {
    assert.ok(detail.includes(text), text);
  }
  const paused = render(undefined, 'waiting_owner', false, 'paused', 'v1', {}, oneStep).detail;
  assert.ok(paused.includes(i18nService.t('longTermTask.action.complete')));
  assert.ok(paused.includes(i18nService.t('longTermTask.action.skip')));
  assert.ok(!paused.includes(i18nService.t('longTermTask.action.skipLast')));
});

test('A proposal marker never bypasses a Studio decision or grants a new verdict on a closed task', () => {
  const bound = render([{ id:'decision', stepId:'step1' }], 'waiting_owner', true, 'active', 'v1', {}, oneStep).detail;
  assert.match(bound, /Decide in Notifications|去通知中心决定/);
  const closed = render(undefined, 'waiting_owner', false, 'done', 'v1', {}, oneStep).detail;
  for (const html of [bound, closed]) {
    for (const key of ['accept', 'reject', 'skip', 'skipLast', 'complete']) {
      assert.ok(!html.includes('>' + i18nService.t('longTermTask.action.' + key) + '<'), key);
    }
  }
});

test('A single step keeps parent navigation and distinguishes the named assignee from the submitter', () => {
  const { detail } = render(undefined, 'waiting_owner', false, 'active', 'v1', {}, task => {
    oneStep(task);
    task.parentTaskId = 'parent';
    task.parentTaskTitle = 'Parent project';
    task.participants = [{ id: 19, name: 'Named worker', avatar: null }];
    const step = task.subtasks[0];
    step.assigneeMetabotId = 19;
    step.submission = { revision: 1, workerMetabotId: 33, artifacts: [], blockers: [],
      submittedAt: '2026-12-18T00:00:00Z', summary: 'Checklist ready.\nVerify the quantities.' } as typeof step.submission;
  });
  assert.match(detail, /Parent project/);
  assert.match(detail, /Named worker/);
  assert.match(detail, /Bot #33/);
  assert.equal(detail.match(/Checklist ready\./g)?.length, 1);
});
