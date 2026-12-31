import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import cowork, { dequeuePendingPermission, enqueuePendingPermission } from '../src/renderer/store/slices/coworkSlice';
import type { ActivityProcess, ActivityRun } from '../src/renderer/types/activityCenter';
import type { CoworkPermissionRequest } from '../src/renderer/types/cowork';
import { buildRows, quoteForStudio, type ActivityRow } from '../src/renderer/components/activityCenter/model';
import { liveTradeReviews, useActivity } from '../src/renderer/components/activityCenter/useActivity';
import { OrderbookApprovalCard, visibleStudioApprovalSession } from '../src/renderer/components/cowork/OrderbookApprovalCard';
import { orderbookApprovalResult, studioOrderbookApproval } from '../src/renderer/components/cowork/orderbookApproval';
import NotificationFeed from '../src/renderer/components/activityCenter/NotificationFeed';
import ProcessCenter from '../src/renderer/components/activityCenter/ProcessCenter';
import { locateProcess, processLedger, runPhase, tradeTarget } from '../src/renderer/components/activityCenter/processLedger';
import { boardLanes } from '../src/renderer/components/activityCenter/TaskBoard';
import { TaskOverview } from '../src/renderer/components/activityCenter/TaskOverview';

const noop = () => assert.fail('Rendering a notice must not act.');
function feed(rows: ActivityRow[]) {
  return <NotificationFeed rows={rows} zh target="" section="" filter="" limit={50} loading={false}
    error="" previewError={null} archiveView={false} index={new Map()} sessionOwners={new Map()}
    history={()=>null} onArchive={noop} onArchiveView={noop} onFilter={noop} onSection={noop} onMore={noop}
    onReview={noop} onOpen={noop} onProcess={noop} onQuote={noop} onReviewTrade={noop}/>;
}

const at = Date.now();
const approval: CoworkPermissionRequest = {
  requestId:'trade-1', sessionId:'private-session', toolName:'AskUserQuestion',
  expiresAt:at + 60_000, timeoutDefault:'deny',
  toolInput:{
    questions:[{question:'Private host text',options:[{label:'Allow this operation'},{label:'Deny this operation'}]}],
    context:{requestedToolName:'orderbook_take', requestedToolInput:{
      pair:'MC/SPACE',side:'buy',approvedAmount:'1 MC',walletAddress:'private-wallet',
    }},
  },
};

test('a live notification can open a damaged trade for cancellation but cannot grant it', () => {
  const options = [{ label: 'Allow this operation' }, { label: 'Deny this operation' }];
  const gate = { question: 'Reclaim escrow?', options };
  const refund = (questions: unknown[]) => ({
    ...approval,
    toolInput: {
      questions,
      context: { requestedToolName: 'orderbook_refund', requestedToolInput: {
        escrowCount: 1, reclaimSummary: '1 MC', walletAddress: 'private-wallet',
      } },
    },
  });
  assert.equal(orderbookApprovalResult(refund([gate]), at)?.behavior, 'allow');
  for (const questions of [[gate, null], [{ ...gate, options: [...options, null] }]]) {
    const pending = refund(questions);
    assert.equal(liveTradeReviews([pending], at)[0]?.requestId, pending.requestId);
    assert.equal(orderbookApprovalResult(pending, at), null);
    const markup = renderToStaticMarkup(<OrderbookApprovalCard permission={pending} />);
    assert.match(markup, /role="alert"/);
    assert.match(markup, /<button(?![^>]* disabled=)[^>]*>(Cancel|取消)<\/button>/);
  }
});

test('switching to a catalog releases the inline trade without losing its notification', () => {
  const pending = [approval];
  for (const isBrowserPaneVisible of [true, false, true]) {
    const session = visibleStudioApprovalSession(approval.sessionId, {
      isBrowserPaneVisible, isSidebarCollapsed: false, isOverlayActive: false,
    });
    assert.equal(studioOrderbookApproval(pending, session, false), isBrowserPaneVisible ? approval : undefined);
    assert.deepEqual(liveTradeReviews(pending, at).map(link => link.requestId), [approval.requestId]);
  }
});

test('Only live, unique orderbook prompts reach the feed and the Redux badge', () => {
  const store = configureStore({reducer:{cowork}});
  const second = {...approval,requestId:'trade-2',expiresAt:at+20_000};
  const stale = {...approval,requestId:'old',expiresAt:at};
  const ordinary = {...approval,requestId:'other',toolInput:{context:{requestedToolName:'wallet_transfer'}}};
  const prompts = [approval,second,stale,ordinary,second,{...approval,requestId:'missing',expiresAt:null}];
  const reviews = liveTradeReviews(prompts,at);
  assert.deepEqual(reviews.map(a => a.requestId), ['trade-2','trade-1']);
  assert.equal(liveTradeReviews(prompts,at+20_000).length,1);
  assert.equal(liveTradeReviews(prompts,at+60_000).length,0);
  for (const item of prompts) store.dispatch(enqueuePendingPermission(item));
  const Snapshot = () => {
    const activity = useActivity(true);
    return <><output>{activity.count}</output>{feed(buildRows({processes:[],digests:[]},'notification',activity.tradeReviews))}</>;
  };
  const render = () => renderToStaticMarkup(<Provider store={store}><Snapshot/></Provider>);
  const ui = render();
  assert.match(ui, /<output>2<\/output>/);
  assert.match(ui, /待你处理/);
  assert.match(ui, /MC\/SPACE/);
  assert.equal(ui.match(/查看交易详情/g)?.length,2);
  assert.doesNotMatch(ui,/确认买入|Allow this operation|Private host|private-wallet|private-session|去 Studio|收起通知/);
  store.dispatch(dequeuePendingPermission({requestId:'trade-1'}));
  assert.match(render(), /<output>1<\/output>/);
  store.dispatch(dequeuePendingPermission({requestId:'trade-2'}));
  assert.doesNotMatch(render(), /查看交易详情/);
  assert.equal(buildRows({processes:[],digests:[]},'task',reviews).length,0);
});

const run: ActivityRun = {
  id:'order:tx-1',kind:'orderbook',title:'Order status unconfirmed',actor:'MVC Orderbook',
  at,state:'waiting_external',detail:'Check your wallet records.',sessionId:'private-session',
};
const task: ActivityProcess = {
  kind:'task',id:'task:42',title:'Acquire one token',actor:'Twin',at,origin:'Studio',state:'waiting_external',
  sessions:[],reason:'Private original prompt',logs:[],reports:[],decisions:[],
  trade:{status:'unknown',at,headline:run.title,detail:run.detail!,runId:run.id},
  runs:[{...run,id:'worker:1',kind:'worker',title:'Another job',state:'running'},run],
};
const snapshot = (p:ActivityProcess) => ({processes:[p],digests:[]});
const notice = (p:ActivityProcess) => renderToStaticMarkup(feed(buildRows(snapshot(p),'notification')));

test('A linked result navigates to the actual trade and task without proposing another transaction', () => {
  const ui = notice(task);
  assert.equal(ui.match(/<article/g)?.length,1);
  assert.match(ui,/交易结果/);
  assert.match(ui,/查看任务/);
  assert.match(ui,/查看进程/);
  assert.match(ui,/Order status unconfirmed/);
  assert.match(ui,/Check your wallet records/);
  assert.doesNotMatch(ui,/Private original|去 Studio|同意|批准|已完成|重试/);
  const ledger = processLedger(snapshot(task));
  const target = tradeTarget(task.id,task.trade!.runId);
  assert.equal(locateProcess(ledger,target).id,run.id);
  assert.ok(locateProcess(ledger,tradeTarget(task.id,'worker:1')).missing);
  assert.ok(locateProcess(ledger,tradeTarget('task:different',run.id)).missing);
  assert.ok(locateProcess(ledger,tradeTarget(task.id,'order:missing')).missing);
  assert.equal(locateProcess(ledger,tradeTarget(task.id)).tab,'events');
  assert.equal(runPhase(run.state),'waiting');
  const html = renderToStaticMarkup(<ProcessCenter snapshot={snapshot(task)} target={target} zh label={k=>k}
    onTask={noop} onDecision={noop} onSchedule={noop}/>);
  assert.match(html,/订单簿交易/);
  assert.match(html,/查看任务/);
  assert.match(html,/Check your wallet records/);
  assert.doesNotMatch(html,/private-session|工具事件|重试|耗时/);
});

test('A standalone order links only to its process and does not create a goal', () => {
  const standalone:ActivityProcess = {...task,kind:'order',id:run.id,runs:[run]};
  const ui = notice(standalone);
  assert.match(ui,/查看进程/);
  assert.doesNotMatch(ui,/查看任务|去 Studio/);
  assert.equal(buildRows(snapshot(standalone),'task').length,0);
  assert.equal(processLedger(snapshot(standalone)).runs.length,1);
});

test('Each historical execution keeps its own result when the latest trade has a different outcome', () => {
  const earlier = {...run,id:'order:old',title:'Earlier order',state:'cancelled',tradeStatus:'expired'};
  const partial = {...run,id:'order:part',title:'Another order',state:'failed',tradeStatus:'partial'};
  const p = {...task,runs:[earlier,partial,run]};
  const html = renderToStaticMarkup(<ProcessCenter snapshot={snapshot(p)} target={tradeTarget(p.id,earlier.id)}
    zh label={k=>k} onTask={noop} onDecision={noop} onSchedule={noop}/>);
  assert.equal(html.match(/授权超时/g)?.length,2);
  assert.equal(html.match(/部分成交/g)?.length,1);
  assert.equal(html.match(/待核实/g)?.length,1);
  assert.doesNotMatch(html,/已取消|重试|private-session/);
});

test('Trade evidence does not close the parent or turn a failed attempt into an invitation to retry', () => {
  for (const status of ['verified','expired','denied','not_submitted','unknown','partial','execution_error']) {
    const p = {...task,state:status === 'verified' ? 'active' : 'waiting_external',
      trade:{...task.trade!,status,headline:'Recorded '+status}};
    const html = renderToStaticMarkup(<TaskOverview process={p} label={k=>k} zh
      onManageSchedule={noop} onManageGroup={noop}/>);
    assert.match(html,new RegExp('Recorded '+status));
    assert.doesNotMatch(html,/任务已结束|已完成|重试/);
    assert.equal(boardLanes(buildRows(snapshot(p),'task'))[0].lane.key,status === 'verified' ? 'running' : 'waiting');
    assert.equal(buildRows(snapshot(p),'notification').length,1);
    if (['unknown','partial','execution_error'].includes(status)) assert.match(html,/请勿重复提交/);
    if (['expired','denied','not_submitted'].includes(status)) assert.match(html,/重新核价并授权/);
    assert.match(quoteForStudio(p),/不要重新提交交易/);
  }
});
