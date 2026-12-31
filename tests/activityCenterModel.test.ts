import assert from 'node:assert/strict';
import test from 'node:test';
import { latestDeliveryFirst, taskRecap, primaryReportFor, collaborationStats, taskSummary, workerProcess, buildRows, decisionExcerpt, digestSummary, keepInBotWorks, quoteForStudio } from '../src/renderer/components/activityCenter/model';
import { notificationEvent } from '../src/renderer/components/activityCenter/notificationEvent';
import type { ActivitySnapshot } from '../src/renderer/types/activityCenter';

test('route only studio and background runs out of the direct chat view', () => {
  assert.equal(keepInBotWorks({ sessionType:'browser' }),false);
  assert.equal(keepInBotWorks({ sessionType:'standard' }),true);
  assert.equal(keepInBotWorks({ autoOrigin:'schedule', followUpState:'pending', followUpSource:'cerebellum' }),false);
  assert.equal(keepInBotWorks({ autoOrigin:'schedule', followUpState:'pending', followUpSource:'ask_user' }),true);
  assert.equal(keepInBotWorks({ autoOrigin:'orchestration', foldOverride:'out' }),true);
  assert.equal(keepInBotWorks({ autoOrigin:'longterm' }),false);
  assert.equal(keepInBotWorks({ sessionType:'a2a' }),true);
});

const snapshot: ActivitySnapshot = {
  digests:[{ day:'2026-12-18', at:10, groups:[{ id:'schedule:1', runs:6, failures:1, latest:'success' }] }],
  processes:[{ id:'task:1', title:'Draft', at:10, kind:'task', actor:'Twin', state:'done', reason:'',origin:'Studio',
    sessions:['s'], logs:[], reports:[{path:'/v1.html',at:2,label:'Version 1'}],
    decisions:['a','b'].map(id => ({ id, title:'Review', question:'Publish?', at:6, progress:'', background:'', recommendation:'Wait', next:'Review',report:'/v2.html' })) }],
};

test('DC-50: authorized local work stays in process until one verified result appears', () => {
  const data = structuredClone(snapshot);
  data.digests = [];
  const [p] = data.processes;
  p.decisions = [];
  p.state = 'active';
  p.localGrant = 'active';
  assert.match(taskRecap(p,true), /已授权 Twin 自主验收/);
  assert.deepEqual(buildRows(data,'notification'), []);
  p.localGrant = 'revoked';
  assert.match(taskRecap(p,false), /revoked/);
  delete p.localGrant;
  p.state = 'done';
  p.twinAcceptance = { path:'/final.html',verifiedSubtasks:2,verifiedCriteria:5 };
  p.reports.push({path:'/final.html',at:5,label:'Final',source:'accepted'});
  assert.deepEqual(buildRows(data,'notification').map(r => r.section), ['results']);
  assert.equal(buildRows(data,'process')[0].section, 'history');
  assert.equal(taskSummary(p,true), 'Twin 自主验收 · final.html');
  assert.equal(primaryReportFor(p)?.path, '/final.html');
  const card = buildRows(data,'notification')[0];
  assert.match(notificationEvent(card,true).source,/分工核验 5 项/);
  assert.match(notificationEvent(card,true).message,/本地 HTML 文件与验收版本一致/);
  p.twinAcceptance.outcome = '备 6 盘，共 60 株';
  assert.equal(notificationEvent(card,true).message, '备 6 盘，共 60 株');
  assert.match(notificationEvent(card,true).source,/分工核验 5 项/);
  p.deliveryUnavailable = true;
  assert.doesNotMatch(notificationEvent(card,true).message,/60 株/);
  assert.doesNotMatch(notificationEvent(card,true).source,/分工核验/);
  assert.equal(taskSummary(p,true), '交付待复核');
  assert.equal(taskSummary(p,false), 'Delivery needs review');
  p.deliveryIssue = 'authorization';
  assert.match(taskSummary(p,true), /授权/);
  assert.doesNotMatch(taskSummary(p,true), /已变更/);
  p.deliveryIssue = 'changed';
  assert.match(taskSummary(p,true), /已变更/);
  assert.equal(primaryReportFor(p), undefined);
});

test('separate independent rulings under one goal, collapse them after resolution', () => {
  const processes = buildRows(snapshot,'process');
  assert.equal(processes.length,1);
  assert.equal(processes[0].section,'attention');
  assert.deepEqual(buildRows(snapshot,'notification').map(r => r.section),['attention','attention','digest']);
  const resolved = structuredClone(snapshot);
  resolved.processes[0].decisions=[];
  resolved.processes[0].at = 11;
  assert.deepEqual(buildRows(resolved,'notification').map(r => r.section),['results','digest']);
  assert.equal(buildRows(resolved,'process')[0].section,'history');
});

test('one notification per reporting day, with independent history for days without a Twin delivery', () => {
  const data = structuredClone(snapshot);
  data.processes[0].briefing = {day:data.digests[0].day,markdown:'summary',versions:2,hasReplies:true};
  data.processes[0].decisions = [];
  data.digests.push({...data.digests[0], day:'2026-12-17',at:2});
  const rows = buildRows(data,'notification');
  assert.equal(rows.length,2);
  assert.equal(rows[0].process.briefing.markdown,'summary');
  assert.equal(rows[0].digest.groups[0].runs,6);
  assert.equal(rows[1].digest.day,'2026-12-17');
  assert.equal(buildRows(data,'process').length,1);
});

test('quote is bound to the selected report and task', () => {
  const p = snapshot.processes[0];
  const quote = quoteForStudio(p,p.decisions[0],'/v1.html');
  assert.ok(quote.includes('[task:1]'));
  assert.ok(quote.includes('/v1.html'));
  assert.ok(!quote.includes('/v2.html'));
  assert.ok(!quote.includes('[a]'));
  assert.ok(quoteForStudio(p,p.decisions[0]).includes('[a]'));
});

test('internal runs stay in process history until they deliver or need the owner', () => {
  const run = { ...snapshot.processes[0], kind:'orchestration' as const, origin:'Twin', state:'review', decisions:[] };
  const data = { processes:[run], digests:[] };
  assert.equal(buildRows(data,'process')[0].section,'twinReview');
  run.state = 'completed';
  assert.equal(buildRows(data,'notification')[0].section,'results');
  run.reports = [];
  assert.equal(buildRows(data,'notification').length,0);
  assert.equal(buildRows(data,'process')[0].section,'history');
});

test('surface the decision from a structured brief without guessing at unstructured replies', () => {
  assert.equal(decisionExcerpt('【2）当前状况】已完成【3）需要您拍板的事项】是否验收？【4）选项与利弊】稍后'), '是否验收？');
  assert.equal(decisionExcerpt('已完成'), '');
  assert.equal(decisionExcerpt('2) 当前状况\n等待\n3) 需要你拍板的事项\n是否通过第 3 步？\n4) 选项与利弊\n不应带入'), '是否通过第 3 步？');
  assert.equal(decisionExcerpt('3) 需要您拍板的事项\n4) 选项与利弊'), '');
});

test('summaries distinguish recovery from unresolved failure', () => {
  const digest = structuredClone(snapshot.digests[0]);
  assert.match(digestSummary(digest,true), /已自行恢复/);
  digest.groups[0].latest = 'failed';
  assert.doesNotMatch(digestSummary(digest,false), /recovered/);
  assert.match(digestSummary(digest,false), /failed on the latest run/);
});

test('crashes and timeouts count as failures, and empty turns do not signal recovery', () => {
  const digest = structuredClone(snapshot.digests[0]);
  digest.groups = ['crashed','timeout','timed_out','completed_empty','completed'].map((latest,i) =>
    ({id:'schedule:'+i,latest,runs:2,failures:1}));
  assert.match(digestSummary(digest,true),/1 项已自行恢复，3 项最近一次失败/);
  assert.match(digestSummary(digest,false),/1 recovered · 3 failed on the latest run/);
});

test('a schedule decision and its Studio draft use only the evidence attached to the requested run', () => {
  const data = structuredClone(snapshot);
  const [p] = data.processes;
  p.id='schedule:1';
  p.kind='schedule';
  p.title='跟踪会场';
  p.state='scheduled';
  p.origin='冲浪时发起';
  p.reason='确认会场变更';
  p.schedule={source:'surf',autonomous:true,purpose:p.reason,result:'Later run',lastStatus:'completed',lastAt:25,oneShot:false};
  p.reports=[];
  p.followUps=[{at:23,summary:'Unrelated hint'}];
  p.decisions=[];
  assert.deepEqual(buildRows(data,'notification').map(row=>row.section),['digest']);
  const d={id:'followup:1',title:'需要你确认',question:'要通知参会人吗？',at:17,report:'',
    background:'冲浪时发起 · 确认会场变更',progress:'会场已从东厅改为北厅。',recommendation:'建议更新行程。',next:'确认后再发通知。'};
  p.decisions=[d];
  const rows=buildRows(data,'notification');
  assert.deepEqual(rows.map(row=>row.section),['attention','digest']);
  const event=notificationEvent(rows[0],true);
  assert.equal(event.title,d.question);
  assert.equal(event.subject,'冲浪时发起 · 跟踪会场');
  assert.equal(event.message,d.progress);
  assert.ok(event.urgent);
  for (const zh of [true,false]) {
    const quote=quoteForStudio(p,d,undefined,zh);
    for (const text of [d.question,d.background,d.progress,d.recommendation,d.next,'[followup:1]']) assert.ok(quote.includes(text),text);
    assert.doesNotMatch(quote,/Later run|Unrelated hint/);
  }
  d.progress='Details '.repeat(60)+'End of evidence';
  const long=notificationEvent(rows[0],false);
  assert.ok(long.message.length <= 160);
  assert.match(long.message,/…$/);
  assert.match(quoteForStudio(p,d),/End of evidence/);
  d.progress=d.background=d.recommendation=d.next='';
  assert.equal(notificationEvent(rows[0],false).message,'');
  const missing=quoteForStudio(p,d);
  assert.match(missing,/要通知参会人吗/);
  assert.doesNotMatch(missing,/Later run|Unrelated hint|该次结果|建议更新/);
});

test('Studio delegation resolves either worker to the same parent and never defaults to a chat', () => {
  const base = snapshot.processes[0];
  const rows = buildRows({ digests: [], processes: [
    { ...base, id: 'other' },
    { ...base, id: 'studio', kind: 'studio', sessions: ['studio-only'] },
    { ...base, id: 'run', kind: 'orchestration', sessions: ['a','standalone'] },
    { ...base, id: 'parent', sessions: ['a','b'] },
  ] }, 'process');
  for (const id of ['a','b']) assert.equal(workerProcess(rows,id)?.key, 'parent');
  assert.equal(workerProcess(rows,'standalone')?.key, 'run');
  assert.equal(workerProcess(rows,'studio-only'), undefined);
  assert.equal(workerProcess(rows,'missing'), undefined);
});

test('a blocked process surfaces once despite previous deliveries and resumes without the old report', () => {
  const p = { ...snapshot.processes[0], state:'blocked', decisions:[],
    blocker:{ step:'Build', stepId:'step-4', reason:'Quota', next:'Check files', at:42 } };
  for (const mode of ['process','notification'] as const) {
    const rows = buildRows({ processes:[p], digests:[] },mode);
    assert.deepEqual(rows.map(r=>r.section),['blocked']);
  }
  assert.match(quoteForStudio(p),/step-4/);
  assert.doesNotMatch(quoteForStudio(p),/v1.html/);
});

test('DC-47: a lingering correction stays in Twin review without reissuing an old report', () => {
  const data = structuredClone(snapshot);
  data.processes = [{ ...data.processes[0], state: 'reconciling', decisions: [],
    reports: [{path:'/tmp/old.html',label:'v1',at:1}], sessions:['worker-v2'] }];
  data.digests = [];
  const rows = buildRows(data,'process');
  assert.equal(workerProcess(rows,'worker-v2')?.section,'twinReview');
  assert.deepEqual(buildRows(data,'notification'),[]);
  data.processes[0].state = 'done';
  assert.equal(buildRows(data,'notification')[0].section,'results');
});

test('DC-48: do not turn six finished runs into six verified submissions or two owner prompts', () => {
  const data = structuredClone(snapshot);
  data.digests = [];
  const [p] = data.processes;
  p.decisions = [];
  p.rulings = [{note:'B',at:9}];
  p.reports[0].source = 'pastDecision';
  p.workers = (['verified','verified','missing','verified','late','verified'] as const)
    .map((submission,i) => ({taskId:'1',title:'Step',name:i%2?'Echo':'Nova',runState:'completed',state:'completed',at:i,submission}));
  const stats = collaborationStats(p);
  assert.deepEqual([stats.finished,stats.total,stats.submitted,stats.verified,stats.unmatched.length],[6,6,4,4,2]);
  assert.deepEqual(buildRows(data,'notification').map(r=>r.section),['results']);
  assert.match(taskSummary(p,true),/2 次执行/);
  assert.equal(primaryReportFor(p),undefined);
  assert.doesNotMatch(quoteForStudio(p),/v1.html/);
  p.reports.push({path:'/reviewed.html',label:'Legacy',at:9,source:'reviewed'});
  assert.equal(primaryReportFor(p)?.path,'/reviewed.html');
  p.reports.push({path:'/final.html',label:'Accepted',at:8,source:'accepted'});
  assert.equal(primaryReportFor(p)?.path,'/final.html');
  const quote = quoteForStudio(p);
  assert.match(quote,/final.html/);
  assert.match(quote,/上次决定 · B/);
  assert.doesNotMatch(quote,/v1.html|reviewed.html/);
  assert.match(quoteForStudio(p,undefined,'/v1.html'),/历史材料/);
  p.state = 'reconciling';
  assert.equal(primaryReportFor(p),undefined);
  assert.doesNotMatch(quoteForStudio(p),/html/);
});

test('DC-48: quoting an old draft cannot target a new ruling even when it has no file', () => {
  const p = structuredClone(snapshot.processes[0]);
  p.reports[0].source = 'pastDecision';
  const [d] = p.decisions;
  d.targets = [{taskId:'1',stepId:'new-step'}];
  d.choices = ['new-choice'];
  d.report = '';
  const draft = quoteForStudio(p,d,'/v1.html',false);
  assert.match(draft,/Historical material/);
  assert.doesNotMatch(draft,/new-step|new-choice|Publish|\[a\]/);
  assert.doesNotMatch(quoteForStudio(p,d),/v1.html/);
  assert.match(quoteForStudio(p,d),/new-step/);
  d.report = '/v2.html';
  p.reports.push({path:d.report,at:3,label:'Draft',source:'decision'});
  assert.equal(primaryReportFor(p,d)?.path,d.report);
  assert.match(quoteForStudio(p,d,d.report),/new-choice/);
});

test('both centers address the existing Bot Browser tab for a Unicode report', async () => {
  const { reportPreviewUri } = await import('../src/renderer/components/activityCenter/reportPreview');
  assert.equal(reportPreviewUri('/work/DC-48 对照报告 #最终.html'),
    'preview-metaapp://localhost/work/DC-48%20对照报告%20%23最终.html');
  assert.equal(reportPreviewUri('C:\\work\\100% (2).htm'), 'preview-metaapp://localhost/C:/work/100%25%20%282%29.htm');
  for (const invalid of ['//server/m.html','https://example.org/m.html','missing.htm','/work/report.md']) {
    assert.equal(reportPreviewUri(invalid),null);
  }
});

test('DC-49: resolving the layout does not publish a stale result during the next round', () => {
  const data = structuredClone(snapshot);
  data.digests = [];
  const p = data.processes[0];
  p.state = 'active';
  p.reports[0].source = 'pastDecision';
  p.rulings = [{at:10, note:'B'}];
  p.decisions = [];
  assert.deepEqual(buildRows(data,'notification'),[]);
  assert.equal(buildRows(data,'process')[0].section,'active');
  assert.doesNotMatch(quoteForStudio(p),/v1.html/);
  p.state = 'done';
  p.reports.push({path:'/verified.html',at:11,label:'Result',source:'restored'});
  assert.equal(primaryReportFor(p)?.path,'/verified.html');
  assert.match(taskSummary(p,true),/verified.html/);
  assert.match(quoteForStudio(p),/verified.html/);
  assert.equal(buildRows(data,'notification').length,1);
});

test('DC-49: both review files address the same decision, earlier material never selects it', () => {
  const p = structuredClone(snapshot.processes[0]);
  const d = p.decisions[0];
  d.delivery = '/candidate.html';
  p.reports.push({path:d.report,at:3,label:'Brief',source:'decision'},
    {path:d.delivery,at:3,label:'Candidate',source:'decision'});
  assert.equal(primaryReportFor(p,d)?.path,d.delivery);
  assert.match(quoteForStudio(p,d),/candidate.html/);
  assert.match(quoteForStudio(p,d,d.delivery),/\[a\]/);
  assert.match(quoteForStudio(p,d,d.report),/\[a\]/);
  assert.doesNotMatch(quoteForStudio(p,d,'/v1.html'),/\[a\]/);
  p.decisions=[];
  p.reports.push({path:'/prior.html',at:2,label:'Prior',source:'reviewed'});
  p.deliveryUnavailable = true;
  assert.equal(primaryReportFor(p),undefined);
  assert.doesNotMatch(quoteForStudio(p),/prior.html|v1.html/);
});

test('DC-49: an accepted step, a verified submission and an owner decision have separate counts', () => {
  const p = structuredClone(snapshot.processes[0]);
  p.steps = {total:8, accepted:8, skipped:0};
  p.decisions = [];
  p.rulings = [{at:20,note:'Approved'},{at:10,note:'B'}];
  p.workers = Array.from({length:6},(_,i) => ({
    taskId:'1',name:'Worker',title:'Round',state:'completed',runState:'completed',submission:'verified',at:i,
  }));
  assert.equal(taskRecap(p,true),'8/8 步已验收 · 6 份提交通过复验 · 2 次决定已处理');
  p.steps = {total:8, accepted:7, skipped:1};
  assert.match(taskRecap(p,false),/7\/8 steps accepted · 1 skipped/);
});

test('a partly filled sell order is a status update with one linked process and no decision', () => {
  const p = { ...snapshot.processes[0], id:'order:opaque', kind:'order' as const, state:'active',
    title:'Sell order', reason:'1 still listed', reports:[], decisions:[], sessions:[] };
  const data = {processes:[p],digests:[]};
  const rows = buildRows(data,'notification');
  assert.equal(rows.length,1);
  assert.equal(rows[0].section,'results');
  assert.equal(rows[0].decision,undefined);
  assert.equal(buildRows(data,'process')[0].key,p.id);
  p.at++;
  p.state = 'completed';
  assert.equal(buildRows(data,'notification')[0].process?.id,p.id);
  assert.equal(buildRows(data,'process')[0].section,'history');
});

test('a center briefing remains addressable without a session and discusses the merged activity', () => {
  const data = structuredClone(snapshot);
  const p = data.processes[0];
  p.kind='report';
  p.sessions=[];
  p.decisions=[];
  p.briefing={day:data.digests[0].day,markdown:'**Draft delivered**\n\nDetails\n<twin_delegation>',versions:1,hasReplies:false};
  const rows=buildRows(data,'notification');
  assert.equal(rows.length,1);
  assert.equal(rows[0].key,'briefing:2026-12-18:10');
  const event=notificationEvent(rows[0],false);
  assert.match(event.message,/Draft delivered\n.+1 recovered/);
  assert.doesNotMatch(event.briefingBody,/Draft delivered/);
  assert.match(event.briefingBody,/Details/);
  assert.doesNotMatch(event.message,/twin_delegation/);
  const quote=quoteForStudio(p,undefined,'/v1.html',false,rows[0].digest);
  assert.match(quote,/Draft delivered/);
  assert.match(quote,/1 recovered/);
  assert.doesNotMatch(quoteForStudio(p,undefined,undefined,false,{...data.digests[0],day:'2026-12-17'}),/recovered/);
});

test('Studio receives readable task titles for all briefing actions, without process URLs', () => {
  const p = structuredClone(snapshot.processes[0]);
  p.kind='report';
  p.decisions=[];
  p.briefing={day:'2026-12-18',versions:1,hasReplies:false,markdown:[
    '**无需你拍板**',
    '- [会场提醒](idbots://process/task:ltt_abc-1) 已验收',
    '- [快递提醒](idbots://process/task:ltt_xyz) 已交付',
    '[查看历史](idbots://session/s-1)',
  ].join('\n\n')};
  for (const file of [undefined,'/v1.html']) {
    const quote=quoteForStudio(p,undefined,file);
    assert.match(quote,/会场提醒 已验收/);
    assert.match(quote,/快递提醒 已交付/);
    assert.doesNotMatch(quote,/idbots:\/\/process|ltt_/);
    assert.match(quote,/idbots:\/\/session\/s-1/);
  }
});

test('DC-59: a pending preview is never announced as a verified delivery',()=>{
  const p=structuredClone(snapshot.processes[0]);
  p.reports[0].source='decision';
  const d={...p.decisions[0],report:'',previewOnly:'/v1.html',recommendation:'',progress:'LOCAL_REVIEW_BLOCKED '+ 'x'.repeat(700)};
  const row={key:'q',section:'attention' as const,process:p,decision:d,at:6};
  const event=notificationEvent(row,true);
  assert.equal(event.report?.path,'/v1.html');
  assert.equal(event.kind,'decision');
  assert.match(event.message,/自动验收未通过/);
  assert.ok(event.details.some(line=>line.value===d.progress));
  assert.equal(primaryReportFor(p,d),undefined);
});

test('DC-61: show one fresh outcome before older decisions, without duplicates or overriding newer attention',()=>{
  const data=structuredClone(snapshot);
  data.processes.push({...data.processes[0],id:'task:2',decisions:[],
    reports:[{path:'/f.html',source:'accepted',at:12,label:'Report'}],at:12,
    twinAcceptance:{path:'/f.html',verifiedCriteria:3,verifiedSubtasks:1,outcome:'5 min left'}});
  const rows=buildRows(data,'notification');
  const first=latestDeliveryFirst(rows,13);
  assert.deepEqual(first.map(r=>r.section),['results','attention','attention','digest']);
  assert.equal(new Set(first.map(r=>r.key)).size,rows.length);
  assert.equal(latestDeliveryFirst(rows,86400012),rows);
  rows[0].at=13;
  assert.equal(latestDeliveryFirst(rows,14),rows);
});
