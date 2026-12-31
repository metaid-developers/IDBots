import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ActivityDecision, ActivityProcess } from '../src/renderer/types/activityCenter';
import NotificationFeed from '../src/renderer/components/activityCenter/NotificationFeed';
import { buildRows, quoteForStudio, taskDecisionHint, taskSummary } from '../src/renderer/components/activityCenter/model';
import { notificationEvent } from '../src/renderer/components/activityCenter/notificationEvent';
import { bindActivityQuote, type ActivityQuoteRequest } from '../src/renderer/components/activityCenter/activityQuote';
import CoworkQuotedSelectionTiles from '../src/renderer/components/cowork/CoworkQuotedSelectionTiles';
import { buildQuotedSelectionsBlock, createQuotedSelection, parseSentSelectionQuoteBlock } from '../src/renderer/components/cowork/coworkQuotedSelections';
import { isExplicitOwnerApproval, ownerBody } from '../src/main/services/studioApproval';

// In DC-53 the recommended rule was intentionally sent before Rule 1.
const rule2 = '规则二：截止前 10 分钟额外本机提醒一次';
const rule1 = '规则一：只在通知中心保留卡片';
const original: ActivityDecision = {
  id:'decision:53',title:'离席提醒',question:'要加一次本机提醒吗？',
  at:1,report:'',background:'离席期间有一项改期即将到期。',progress:'已排除两张失效卡。',
  recommendation:'建议选规则二，降低错过改期的风险。',next:'拍板后生成本地预览。',
  choices:[rule2,rule1],
  choiceDetails:[
    {label:rule2,description:'仅提醒仍待决的卡片，离席期最多一次。',recommended:true},
    {label:rule1,description:'零打扰，错过截止时间则沿用原时段。'},
  ],
};

function fixture(change: Partial<ActivityDecision> = {}, zh = true) {
  const decision = {...original,...change};
  const process: ActivityProcess = {id:'task:53',title:'测试离席提醒',kind:'task',state:'waiting_owner',
    at:1,actor:'Atlas',origin:'Studio',reason:'',reports:[],sessions:[],logs:[],decisions:[decision]};
  const rows = buildRows({processes:[process],digests:[]},'notification');
  const noop = () => undefined;
  const markup = renderToStaticMarkup(<NotificationFeed rows={rows} zh={zh} loading={false} error=""
    target="" archiveView={false} filter="" section="" limit={5} index={new Map([[process.id,process]])}
    sessionOwners={new Map()} onFilter={noop} onSection={noop} onArchiveView={noop} onArchive={noop}
    onMore={noop} onOpen={noop} onProcess={noop} onQuote={noop} onReview={noop} history={noop} previewError={null}/>);
  return {card:markup.slice(markup.indexOf('<article')),quote:quoteForStudio(process,decision,undefined,zh),
    event:notificationEvent(rows[0],zh)};
}

test('DC-80: a fallback wait shows the requested decision, while authority and full context stay intact', () => {
  const question = [
    '1) 背景与已完成进展：'+'已核对开场时间。'.repeat(25),
    '2) 当前状况：机器自主验收门两次拒绝。', '3) 需要你拍板的事项：是否验收 reports/DC-80.html 作为 DC-80 开场单终稿？（回复「验收通过」即可）',
    '4) 选项与利弊：A 验收 B 返工', '5) 推荐项及理由：推荐 A。','6) 拍板后的下一步：按反馈修改。',
  ].join('\n');
  const decision = {...original, question, progress:'已完成核验子项 2 / 3', recommendation:'',
    next:'按你的拍板结论立即执行或归档结项', choices:[],choiceDetails:[]};
  const {event,card,quote} = fixture(decision);
  assert.equal(event.title,'是否验收 DC-80 开场单终稿？');
  assert.match(event.message,/未能完成自主验收/);
  assert.equal(event.report,undefined);
  assert.ok(event.details.some(d=>d.value===question));
  assert.ok(quote.includes(question));
  assert.equal(quote.split('\n')[0], event.title, 'the pending and sent quote start with the actual decision');
  assert.doesNotMatch(card.split('<details')[0],/reports\/|已核对开场|通过」即可|推荐 A/);
  assert.match(card,/Twin 原始说明/);
  assert.match(card,/去 Studio 决定/);
  assert.doesNotMatch(card,/查看原件|去验收</);
  const p = {kind:'task',title:'DC-80',decisions:[decision]} as ActivityProcess;
  assert.equal(taskDecisionHint(p,decision,true),event.title);
  assert.equal(taskSummary(p,true),event.title);
});

test('Studio shows the decision, but routes the full quote and only accepts an explicit reply to this card', () => {
  const { quote, event } = fixture({ targets: [{ taskId: '53', stepId: 'step-2' }] });
  const selection = createQuotedSelection(quote, 'other')!;
  const pendingSelection = { ...selection, previewText: quote.split('\n', 1)[0] };
  const pending = renderToStaticMarkup(<CoworkQuotedSelectionTiles
    selections={[pendingSelection]} onRemove={() => {}} />);
  const sourceLabel = { user: 'Owner', assistant: 'Twin', other: 'Studio' };
  const labels = { header: 'Excerpt', item: 'From {source}', sourceLabel, displayLabel: sourceLabel };
  const block = buildQuotedSelectionsBlock([pendingSelection], labels);
  const message = block + '\n\n验收通过';
  const sent = parseSentSelectionQuoteBlock(message, [labels])!;
  for (const display of [pending, sent.block]) {
    assert.ok(display.includes(event.title));
    assert.doesNotMatch(display, /\[task:|\[decision:|step-2/);
  }
  assert.match(block, /> \[task:53\]\n> \[decision:53\]/);
  assert.match(block, /> \[task:53\] \[step-2\]/);
  assert.ok(block.includes('测试离席提醒') && block.includes(rule2));
  assert.equal(ownerBody(block, '53'), '');
  assert.equal(ownerBody(message, 'different'), '');
  assert.equal(isExplicitOwnerApproval(ownerBody(block + '\n\n稍等', '53')), false);
  assert.equal(isExplicitOwnerApproval(ownerBody(message, '53')), true);
  assert.equal(sent.rest, '验收通过');
});

test('a decision replaces a report suggestion without inserting it or inheriting its callbacks', () => {
  type Slot = ActivityQuoteRequest | null;
  let current: Slot = { text: 'Other report\n[task:82]', preview: 'DC-82.html' };
  const bind = () => bindActivityQuote(current, next => {
    current = typeof next === 'function' ? next(current) : next;
  });
  const report = bind()!;
  assert.equal(report.preview, 'DC-82.html');
  const { quote, event } = fixture();
  current = { text: quote };
  report.insert();
  report.clear();
  const decision = bind()!;
  assert.equal(decision.preview, undefined);
  assert.equal(decision.text.split('\n')[0], event.title);
  assert.match(decision.text, /\[task:53\]\n\[decision:53\]/);
  assert.doesNotMatch(decision.text, /Other report|task:82/);
  decision.clear();
  assert.equal(bind(), null);
  current = { text: report.text, preview: report.preview };
  report.clear();
  assert.equal(bind()!.preview, 'DC-82.html', 'an older instance cannot clear a repeated preview');
  bind()!.insert();
  assert.equal(bind()!.text, report.text);
  assert.equal(bind()!.preview, undefined, 'explicit insert still works');
  current = null;
  report.insert();
  assert.equal(bind(), null, 'a stale callback cannot restore a suggestion after switching Studio');
});

test('DC-80: questions are bounded without dropping qualifications or inventing a decision', () => {
  const question = 'Should we change the plan? Only if '+ 'the caveat holds, '.repeat(12) + 'otherwise wait.';
  const {event} = fixture({question},false);
  assert.ok(event.title.endsWith('…') && Array.from(event.title).length <= 116);
  assert.ok(event.details.some(d=>d.value===question));
  assert.equal(fixture({question:'需要变更时段吗？（仅限周六）'}).event.title,'需要变更时段吗？（仅限周六）');
  assert.equal(fixture({question:'1) Background: X\n3) Decision required: Keep the plan?\n4) Options: A or B'},false).event.title,'Keep the plan?');
});

test('DC-53 preserves the actual option names, impacts and recommendation without introducing ordinals', () => {
  const {card,quote} = fixture();
  for (const text of [card,quote]) {
    assert.ok(text.includes(rule2) && text.indexOf(rule2) < text.indexOf(rule1));
    assert.doesNotMatch(text,/<ol\b|[12][.、)]\s*规则|Twin 建议\s*建议/);
    for (const item of original.choiceDetails!) assert.ok(text.includes(item.description!));
    for (const value of [original.recommendation,original.background,original.progress,original.next]) {
      assert.equal(text.split(value).length,2);
    }
  }
  assert.match(card,/规则二[^<]*<\/strong><span>推荐<\/span>/);
  assert.equal(card.match(/<span>推荐<\/span>/g)?.length,1);
  assert.match(card,/为什么需要我决定.*起因.*经过.*下一步/);
  assert.match(card,/去 Studio 决定/);
  assert.match(quote,/\[task:53\]\n\[decision:53\]/);
  assert.match(quote,/仅供参考.*不按排列顺序推断/);
  assert.match(quote,/规则二.*Twin 推荐/);
});

test('DC-54 preserves the name but renders a redundant recommendation suffix only once', () => {
  const item = {label:'规则二：另说事项类别与错过后果（推荐）',recommended:true};
  const {card,quote} = fixture({choiceDetails:[item]});
  assert.match(card,/错过后果<\/strong><span>推荐<\/span>/);
  assert.match(quote,/错过后果 · Twin 推荐/);
  assert.ok(item.label.endsWith('（推荐）'));
  const english = fixture({choiceDetails:[{label:'B (Recommended)',recommended:true},{label:'A (Recommended)'}]},false);
  assert.match(english.card,/B<\/strong><span>Recommended<\/span>/);
  assert.match(english.card,/A \(Recommended\)<\/strong>/);
});

test('legacy labels work in English, and no choice is inferred from the order', () => {
  const {card,quote} = fixture({choices:['B <test>','A'],choiceDetails:undefined,recommendation:''},false);
  assert.match(card,/B &lt;test&gt;.*<strong>A<\/strong>/);
  assert.doesNotMatch(card,/Recommended|<ol\b|<test>/);
  assert.match(quote,/never the list position\.\nB <test>\nA\n/);
  assert.doesNotMatch(fixture({choices:[],choiceDetails:[]}).card,/nf-choices/);
});

test('long text stays available without turning the collapsed card into a report', () => {
  const recommendation = '建议选规则二。'.repeat(25)+'末尾依据';
  const description = '适用范围。'.repeat(25)+'末尾限制';
  const {card,event,quote} = fixture({recommendation,choiceDetails:[{label:rule2,description}]});
  assert.ok(event.message.length <= 84 && event.message.endsWith('…'));
  assert.match(card,/<details><summary>查看影响与取舍<\/summary>.*末尾限制/);
  assert.match(card,/<details><summary>为什么需要我决定<\/summary>.*末尾依据/);
  assert.ok(quote.includes(recommendation) && quote.includes(description));
});

test('a reply in flight does not authorize anything or invite another reply', () => {
  const {event,card} = fixture({replyState:'processing',report:'/example.html',delivery:'/check.html'});
  assert.equal(event.source,'已收到回复');
  assert.match(card,/Twin 正在处理，决定尚未确认/);
  assert.match(card,/查看任务/);
  assert.equal(card.match(/<button\b/g)?.length,1);
  assert.doesNotMatch(card,/需要你决定|去 Studio|规则二|推荐|nf-choices|查看原件|收起通知|已确认/);
});

test('an unresolved reply keeps the original decision actionable', () => {
  const {card,event} = fixture({replyState:'unresolved'});
  assert.equal(event.source,'需要核对回复');
  assert.match(card,/回复未生效，请在 Studio 核对/);
  assert.match(card,/规则二.*规则一.*去 Studio 决定/);
  assert.doesNotMatch(card,/Twin 正在处理|收起通知/);
  assert.match(fixture({replyState:'unresolved'},false).card,/Check your reply.*Check it in Studio.*Decide in Studio/);
});

const timeout = {label:'不选（超时=原站保管）',description:'不选则包裹由原站保管（场景内不会丢，只是暂时取不了）；样稿仍按「未处理」分支合成。'};
const optionB = {label:'B 明早送至前台',recommended:true};
const optionA = {label:'A 今晚到西门柜取'};

test('DC-56 shows the no-response consequence separately and quotes every option in its original order', () => {
  for (const choiceDetails of [[optionB,optionA,timeout],[timeout,optionB,optionA],[optionB,timeout,optionA]]) {
    const {card,quote} = fixture({choiceDetails,recommendation:'建议选 B。'});
    assert.equal(card.match(/<li>/g)?.length,2);
    assert.equal(card.match(/<aside class="nf-timeout">/g)?.length,1);
    assert.match(card,/未处理时.*不选（超时=原站保管）/);
    assert.match(card,/B 明早送至前台<\/strong><span>推荐/);
    for (const text of [card,quote]) {
      assert.ok(text.includes(timeout.description));
      const positions = choiceDetails.map(({label}) => text.indexOf(label));
      assert.ok(positions[0] >= 0 && positions[0] < positions[1] && positions[1] < positions[2]);
    }
    assert.match(quote,/仅供参考.*不按排列顺序推断/);
  }
});

test('DC-56 never reclassifies a third proposal, ambiguous label, description, or recommendation', () => {
  for (const third of [
    {label:'C 不选（超时=原站保管）'},
    {label:'延期',description:timeout.label},
    {label:'不选（取消订单）'},
    {label:'不选（超时=原站保管）并退款'},
    {...timeout,recommended:true},
  ]) {
    const {card} = fixture({choiceDetails:[optionB,optionA,third]});
    assert.equal(card.match(/<li>/g)?.length,3);
    assert.doesNotMatch(card,/nf-timeout/);
  }
  assert.doesNotMatch(fixture({choiceDetails:[timeout,timeout,optionA]}).card,/nf-timeout/);
  const {card} = fixture({choices:['B','A','No response (timeout: held at station)'],choiceDetails:undefined},false);
  assert.match(card,/If unanswered.*held at station/);
});

test('DC-56 keeps a long recommendation in the full disclosure and Studio quote', () => {
  const recommendation = '建议选 B。' + '两站同名，但身份不同。'.repeat(5) + '只处理甲站。';
  const {event,card,quote} = fixture({recommendation});
  assert.ok(Array.from(event.message).length <= 44 && event.message.endsWith('…'));
  assert.ok(card.indexOf(recommendation) > card.indexOf('为什么需要我决定'));
  assert.ok(quote.includes(recommendation));
});

test('DC-56 processing replies stay in All after actionable rows, even on the same task', () => {
  const process:ActivityProcess = {
    id:'task:56',title:'同名服务',kind:'task',state:'waiting_owner',at:1,actor:'Atlas',origin:'Studio',
    reason:'',reports:[],sessions:[],logs:[],decisions:[
      {...original,id:'in-flight',replyState:'processing',at:9},
      {...original,id:'unresolved',replyState:'unresolved',at:1},
      {...original,id:'untouched',at:2},
    ],
  };
  const rows = buildRows({processes:[process],digests:[]},'notification');
  assert.deepEqual(rows.map(r => [r.key,r.section]),[
    ['untouched','attention'],['unresolved','attention'],['in-flight','twinReview'],
  ]);
  assert.equal(notificationEvent(rows[2],true).source,'已收到回复');
});

test('DC-62: a pending single delivery explains how to approve without suggesting sign-off for other decisions', () => {
  const target = {taskId:'53',stepId:'final'};
  const open = {replyState:'unresolved' as const,delivery:'/verified.html',stepId:'final',targets:[target],
    choices:['验收汇总报告（推荐）','需要修改'],choiceDetails:undefined};
  assert.match(fixture(open).card, /尚未签收.*验收通过.*修改意见/);
  assert.match(fixture(open,false).card, /Not signed off.*Approve/);
  assert.doesNotMatch(fixture({...open,deliveryUnavailable:true}).card, /回复「验收通过」/);
  assert.doesNotMatch(fixture({...open,targets:[{taskId:'a',stepId:'b'}]}).card, /回复「验收通过」/);
  assert.doesNotMatch(fixture({...open,targets:[target,{taskId:'53',stepId:'other'}]}).card, /回复「验收通过」/);
  assert.doesNotMatch(fixture({...open,targets:[]}).card, /回复「验收通过」/);
  assert.doesNotMatch(fixture({...open,choices:[]}).card, /回复「验收通过」/);
});
