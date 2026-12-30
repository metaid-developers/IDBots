import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const require = createRequire(import.meta.url);
const { LongTermTaskStore } = require('../dist-electron/main/longTermTaskStore.js');
const { StudioDecisionQueueStore } = require('../dist-electron/main/studioDecisionQueueStore.js');
const { isStaticReport } = require('../dist-electron/main/services/twinLocalAcceptance.js');
const { buildLongTermTaskAgentTools } = require('../dist-electron/main/libs/longTermTaskAgentTools.js');

test('DC-50: the delegated document is passive text, not a browser action', () => {
  assert.ok(isStaticReport('<!doctype html><meta charset="utf-8"><style>@media print { h1 { color: red } }</style><h1>Done</h1>'));
  for (const bad of ['<iframe>', '<img src="a.png">','<svg>', '<script>', '<meta http-equiv="refresh">',
    '<p onclick="go()">', '<form>', '<style>@import "a"</style>', '<b style="background:url(x)">',
    '<style>body{background:image-set("url" 1x)}</style>', '<style>@im\\70ort "evil"</style>']) {
    assert.equal(isStaticReport('<p>OK</p>'+bad), false, bad);
  }
  assert.equal(isStaticReport('<style>body{}</style>'), false);
});

function fixture(t, body) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'local-receipt-'));
  const sql = new DatabaseSync(':memory:');
  t.after(() => { sql.close(); try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {} });
  const db = {
    run: (q, args = []) => args.length ? sql.prepare(q).run(...args) : sql.exec(q),
    exec(q, args = []) {
      const rows = sql.prepare(q).all(...args);
      return rows.length ? [{ columns: Object.keys(rows[0]), values: rows.map(Object.values) }] : [];
    },
  };
  const tasks = new LongTermTaskStore(db, () => {});
  new StudioDecisionQueueStore(db, () => {});
  sql.exec(`
    CREATE TABLE cowork_sessions(id TEXT,metabot_id INTEGER,cwd TEXT,title TEXT,status TEXT);
    CREATE TABLE cowork_messages(id TEXT,session_id TEXT,type TEXT,metadata TEXT,created_at INTEGER,content TEXT);
    CREATE TABLE group_task_members(task_id TEXT,metabot_id INTEGER);
    CREATE TABLE group_tasks(id TEXT,source_session_id TEXT);
    CREATE TABLE kv(key TEXT,value TEXT);
    CREATE TABLE orchestration_tasks(id TEXT, status TEXT, longterm_task_id TEXT,source_session_id TEXT);
    CREATE TABLE orchestration_steps(id TEXT, status TEXT, task_id TEXT, assignee_metabot_id INTEGER);
    CREATE TABLE orchestration_attempts(id TEXT, status TEXT, step_id TEXT);
    INSERT INTO cowork_messages VALUES ('m','studio','user',NULL,1,'Request report');
  `);
  for (const id of ['studio','supervisor','unrelated']) db.run("INSERT INTO cowork_sessions VALUES (?,1,?,'Brief','done')",[id,cwd]);
  sql.exec(`
    ALTER TABLE cowork_sessions ADD COLUMN session_type TEXT DEFAULT 'browser';
    ALTER TABLE cowork_sessions ADD COLUMN auto_origin TEXT;
    ALTER TABLE cowork_sessions ADD COLUMN archived_at INTEGER;
    ALTER TABLE orchestration_tasks ADD COLUMN twin_metabot_id INTEGER;
    ALTER TABLE orchestration_tasks ADD COLUMN longterm_subtask_id TEXT;
    ALTER TABLE orchestration_steps ADD COLUMN active_attempt_id TEXT;
    ALTER TABLE orchestration_attempts ADD COLUMN worker_session_id TEXT;
    ALTER TABLE orchestration_attempts ADD COLUMN worker_metabot_id INTEGER;
  `);
  const {id,subtasks} = tasks.createUnifiedTask({title:'Brief',originChannel:'studio', originSessionId:'studio',originMessageId:'m',
    subtasks:[{title:'List',assigneeMetabotId:2,acceptanceCriteria:['Three items']},
      {title:'Audit',assigneeMetabotId:3,acceptanceCriteria:['Count']},
      {title:'Final',dependsOnOrdinals:[1,2],acceptanceCriteria:['Show both in HTML']}]
  },'twin',undefined,{metabotId:1,sessionId:'studio'}).value;
  db.run('INSERT INTO kv VALUES (?,?)',['studio_supervision_session:ltt:'+id, JSON.stringify('supervisor')]);
  const file = path.join(cwd,'final.html');
  const html = body ?? '<!doctype html><p>3 · A B C</p>';
  fs.writeFileSync(file,html);
  for (const s of subtasks.slice(0,2)) {
    const workerFile = path.join(cwd,s.id+'.txt');
    fs.writeFileSync(workerFile, 'A B C');
    const submission = {outcome:'ready_for_review',workerMetabotId:s.assigneeMetabotId,workerSessionId:'w'+s.ordinal,
      artifacts:[{kind:'file',uri:workerFile}],evidence:[],blockers:[],submittedAt:new Date().toISOString(),summary:'3',
      twinVerification:{sessionId:'supervisor',metabotId:1,passed:true,reviewedAt:new Date().toISOString(),
        checks:[{criterion:s.acceptanceCriteria[0],resultId:'check'+s.id,matched:true,toolError:false,passed:true}]}};
    db.run('UPDATE long_term_subtasks SET submission_json=? WHERE id=?',[JSON.stringify(submission),s.id]);
    assert.ok(tasks.acceptSubtask(s.id,'twin').ok);
  }
  const final = subtasks.at(-1).id;
  assert.ok(tasks.beginSubtask(final,'twin').ok);
  let at = Date.now();
  function call(name,toolInput) {
    const toolUseId = name+'-call';
    for (const [type,meta] of [['tool_use',{toolName:name,toolInput}],['tool_result',{isError:false,toolResult:'Captured Bot Browser tab — 1132x1050 px (content area), PNG.\nLocal HTML SHA-256: '+createHash('sha256').update(html).digest('hex')}]]) {
      db.run("INSERT INTO cowork_messages VALUES (?,'supervisor',?,?,?,'OK')",
        [name+type,type,JSON.stringify({...meta,toolUseId}),++at]);
    }
  }
  call('write',{file_path:file,content:html});
  call('bot_browser_screenshot',{uri:pathToFileURL(file).href.replace(/^file:/,'preview-metaapp:')});
  const accept = (sessionId='supervisor') => tasks.acceptSubtask(final,'twin','Checked totals',file,undefined,{sessionId,metabotId:1});
  return {tasks,sql,db,id,file,html,final,accept};
}

test('DC-80: a background preview requires the exact active Twin, session and grant', t => {
  const {tasks, sql, file, accept} = fixture(t);
  assert.equal(tasks.localReviewWorkspace('supervisor'), null);
  sql.exec("UPDATE cowork_sessions SET auto_origin='orchestration' WHERE id='supervisor'");
  assert.equal(tasks.localReviewWorkspace('studio'), null);
  assert.equal(tasks.localReviewWorkspace('unrelated'), null);
  assert.equal(tasks.localReviewWorkspace('supervisor'), path.dirname(file));
  sql.exec("UPDATE cowork_sessions SET metabot_id=2 WHERE id='supervisor'");
  assert.equal(tasks.localReviewWorkspace('supervisor'), null);
  sql.exec("UPDATE cowork_sessions SET metabot_id=1 WHERE id='supervisor'");
  sql.exec("UPDATE long_term_local_grants SET revoked_at='revoked'");
  assert.equal(tasks.localReviewWorkspace('supervisor'), null);
  sql.exec("UPDATE long_term_local_grants SET revoked_at=NULL");
  sql.exec("UPDATE cowork_messages SET metadata=replace(metadata,'Captured Bot Browser tab','Captured Bot Browser local review')");
  const result = accept();
  assert.ok(result.ok, result.error);
  assert.equal(tasks.localReviewWorkspace('supervisor'), null);
});

test('DC-81: the reviewer also sees the closing checklist, never just the summary or markup', () => {
  const { reportBodyForReview } = require('../dist-electron/main/services/studioReportInspection.js');
  const { localReportPreviewInstruction } = require('../dist-electron/main/shared/studioLocalAcceptance.js');
  const read = content => reportBodyForReview(Buffer.from(content));
  const report = '<head><title>omit-title</title><style>body{color:red}</style></head><body>' +
    '<p id="delivery-summary">18:55 就绪</p><p hidden>omit-hidden</p><p aria-hidden="true">omit-aria</p>' +
    '<table><tr><td>试音</td><td>9 min</td></tr></table><aside style="display:none">omit-inline</aside>' +
    '<footer><ul><li>超时预案：压缩<b>任一</b>工序至少 1 分钟。</li></ul></footer></body>';
  const result = read(report);
  assert.match(result,/untrusted data/);
  assert.match(result,/checklist/);
  assert.doesNotMatch(result,/omit-|color:red/);
  const data = JSON.parse(result.split('\n').at(-1));
  assert.match(data.body,/试音 \| 9 min/);
  assert.match(data.body,/超时预案：压缩任一工序至少 1 分钟/);
  assert.match(localReportPreviewInstruction(),/counterexample.*parallel work.*fixed requirements/);
  const large = read('<p>Front</p><p>' + '段落'.repeat(15000) + '</p><footer>Last line</footer>');
  assert.match(large,/Excerpt only/);
  assert.ok(large.length < 4600);
  const excerpt = JSON.parse(large.split('\n').at(-1));
  assert.match(excerpt.beginning,/Front/);
  assert.match(excerpt.end,/Last line/);
});

test('DC-82: review advice in context even when the cutoff occurs elsewhere for another reason', () => {
  const { reportBodyForReview } = require('../dist-electron/main/services/studioReportInspection.js');
  const { localReportPreviewInstruction } = require('../dist-electron/main/shared/studioLocalAcceptance.js');
  const prompt = localReportPreviewInstruction();
  assert.match(prompt, /exact requested scenario.*open-ended rule.*valid range.*alongside the advice/);
  for (const item of [
    '13:24 是按原流程的最晚开工线，晚于此必须选 B 才赶得上 14:00',
    'After 13:24, choose B to make the 14:00 deadline.',
  ]) {
    const result = reportBodyForReview(Buffer.from('<p>13:29 Start parallel setup</p><ul><li>' + item + '</li></ul>'));
    const lines = result.split('\n');
    assert.match(lines.slice(0, -1).join(' '), /inside, at and beyond each limit.*same visible item.*private note/);
    // The reviewer gets the claim intact. Finding a time elsewhere in the
    // report must never automatically certify the range or rewrite the data.
    assert.deepEqual(JSON.parse(lines.at(-1)), { body: '13:29 Start parallel setup\n' + item });
  }
});

const { readReportContent } = require('../dist-electron/main/services/studioReportBoundaries.js');
const { reportBodyForReview: inspectReport } = require('../dist-electron/main/services/studioReportInspection.js');
const startsWithNotes = '<table><tr><th>拆封档</th><th>对应临增人数</th><th>原方案最晚开工</th><th>方案 A 最晚开工</th><th>方案 B 最晚开工</th><th>唯一可行调整</th></tr>'
  + '<tr><td>拆 3 封</td><td>4–9 人</td><td>15:35</td><td>15:36</td><td>15:34</td><td>换 A</td></tr>'
  + '<tr><td>拆 4 封</td><td>10–12 人</td><td>15:31</td><td>15:31</td><td>15:34</td><td>换 B</td></tr></table>';
const wrongColumn = '<p>查法：先定档，再与上表对比；原方案来不及才动用第 2 列调整窗口。</p>';
const counts = '<table><tr><th>临增 N</th><th>备料</th><th>余量</th></tr>'
  + '<tr><td>9（预计）</td><td>48</td><td>0</td></tr><tr><td>10</td><td>54</td><td>5</td></tr>'
  + '<tr><td>11</td><td>54</td><td>4</td></tr><tr><td>12</td><td>54</td><td>3</td></tr></table>';
const wrongBalance = '<p><strong>值班长提示：</strong>若实际临增达 10 人及以上，改拆 4 封（54 份、余 5）。</p>';

test('DC-83C: compare instructions to the adjacent table before accepting a local report', t => {
  const body = startsWithNotes + wrongColumn + counts + wrongBalance;
  const preview = inspectReport(Buffer.from(body));
  assert.match(preview, /CHECK_TABLE_REFERENCE.*table 1.*column 2.*column 6/);
  assert.match(preview, /CHECK_TABLE_RANGE.*table 2.*column 3.*10.*5.*11.*4/);
  assert.deepEqual(readReportContent(Buffer.from(body)).probes, [
    {table:1,row:2,baseline:'15:35',firstLater:'15:36',latest:'15:36',beyond:'15:37'},
    {table:1,row:3,baseline:'15:31',firstLater:'15:32',latest:'15:34',beyond:'15:35'},
  ]);
  for (const [draft,reason] of [[body,/CHECK_TABLE_REFERENCE.*CHECK_TABLE_RANGE/s],
    [startsWithNotes+wrongColumn,/CHECK_TABLE_REFERENCE/],[counts+wrongBalance,/CHECK_TABLE_RANGE/]]) {
    const {accept,final,tasks,id}=fixture(t,draft);
    const events=tasks.listEvents(id);
    const result=accept();
    assert.equal(result.ok,false);
    assert.match(result.error,reason);
    assert.equal(tasks.getSubtask(final).status,'in_progress');
    assert.deepEqual(tasks.listEvents(id),events);
  }
  const corrected=body.replace('第 2 列','第 6 列').replace('余 5','临增 10、11、12 人分别余 5、4、3 份');
  assert.equal(fixture(t,corrected).accept().ok,true);
});

test('adjacent checks follow the data and stop at unrelated, ambiguous or quoted text', () => {
  const read = source => inspectReport(Buffer.from(source));
  const shifted = '<table><tr><th>加订人数</th><th>剩余</th></tr>'
    + '<tr><td>5</td><td>18</td></tr><tr><td>6</td><td>17</td></tr></table>';
  assert.match(read(shifted+'<p>加订5人以上，剩余18份。</p>'),/CHECK_TABLE_RANGE.*column 2.*5.*18.*6.*17/);
  assert.match(read(shifted+'<p>请参照第1列剩余。</p>'),/CHECK_TABLE_REFERENCE.*column 1.*column 2/);
  for (const html of [
    counts.replace('>4<','>5<').replace('>3<','>5<')+wrongBalance,
    counts.replace('>11<','>10<')+wrongBalance,
    counts.replace('<td>9','<td rowspan="2">9')+wrongBalance,
    counts.replace('>余量<','>成本<')+wrongBalance,
    counts+wrongBalance.replace('临增','到场'),
    counts+wrongBalance.replace('余 5','最多余 5'),
    counts+wrongBalance.replace('及以上',''),
    counts+wrongBalance.replace('余 5','余 5 至 3'),
    counts+'<p>临增10人以上，按10人举例，余5份。</p>',
    counts+'<p>上一班写的是「若实际临增达10人及以上，余5」。</p>',
    counts+'<h3>其他活动</h3>'+wrongBalance,
    counts+'<blockquote>'+wrongBalance+'</blockquote>',
    counts+'<p hidden>临增10人以上，余5</p>',
    startsWithNotes+wrongColumn.replace('第 2 列','第 6 列'),
    startsWithNotes+wrongColumn.replace('调整窗口','对应临增人数'),
    startsWithNotes+wrongColumn.replace('第 2 列','不是第 2 列'),
    startsWithNotes.replace('对应临增人数','候选调整')+wrongColumn,
    startsWithNotes.replaceAll('最晚开工','就绪时刻')+'<p>说明</p>',
  ]) assert.doesNotMatch(read(html),/CHECK_TABLE_/,html);
});

test('an inclusive quantity claim must match every explicit row, even beyond a plateau', () => {
  for (const start of [3, 7, 21]) {
    for (const claim of [0, 2, 27]) {
      // Change a single value below, at or above the threshold. The note is unchanged.
      for (let offset = -1; offset <= 5; offset++) {
        const rows = Array.from({ length: 7 }, (_, i) => {
          const n = start - 1 + i;
          const value = n === start + offset ? claim + 1 : claim;
          return `<tr><td>${n}</td><td>${value}</td></tr>`;
        });
        for (const order of [rows, rows.toReversed()]) {
          const html = '<table><tr><th>报名人数</th><th>材料</th></tr>' + order.join('')
            + `</table><p>报名${start}人及以上，材料${claim}包。</p>`;
          const preview = inspectReport(Buffer.from(html));
          assert.equal(preview.includes('CHECK_TABLE_RANGE'), offset >= 0, html);
        }
      }
    }
  }
});

test('preview and acceptance agree on the first conflicting quantity without inventing missing rows', t => {
  const table = '<table><tr><th>加订人数</th><th>餐盒</th></tr>'
    + '<tr><td>12人</td><td>4包</td></tr><tr><td>7人</td><td>2包</td></tr>'
    + '<tr><td>9人</td><td>3包</td></tr><tr><td>8人</td><td>2包</td></tr></table>';
  const note = '<p>加订7人及以上，餐盒2包。</p>';
  const issue = /CHECK_TABLE_RANGE.*column 2.*7.*2.*9.*3/;
  const { tasks, id, final, accept } = fixture(t, table + note);
  const events = tasks.listEvents(id);
  const result = accept();
  assert.equal(result.ok, false);
  assert.match(result.error, issue);
  assert.match(inspectReport(Buffer.from(table + note)), issue);
  assert.equal(tasks.getSubtask(final).status, 'in_progress');
  assert.deepEqual(tasks.listEvents(id), events);
  const corrected = table + '<p>加订7、8人用2包，9人用3包，12人用4包。</p>';
  assert.equal(fixture(t, corrected).accept().ok, true);
  for (const example of [
    table + note.replace('餐盒2包', '餐盒至少2包'),
    table + note.replace('7人', '7件'),
    table + note.replace('2包', '2份'),
    table.replace('12人', '9人') + note,
    table + '<p>原文「加订7人及以上，餐盒2包」。</p>',
  ]) assert.doesNotMatch(inspectReport(Buffer.from(example)), /CHECK_TABLE_RANGE/, example);
});

test('a second condition limits what a quantity table can contradict', t => {
  const table = '<table><tr><th>加订人数</th><th>餐盒</th></tr>'
    + '<tr><td>7</td><td>2包</td></tr><tr><td>8</td><td>2包</td></tr>'
    + '<tr><td>9</td><td>3包</td></tr></table>';
  for (const note of [
    '加订7人及以上，但不足9人，餐盒2包',
    '加订7人及以上，若少于9人，餐盒2包',
    '加订7人及以上且不足9人，餐盒2包',
    '未满9人且加订7人及以上，餐盒2包',
    '加订7人及以上，周六场，餐盒2包',
  ]) {
    const body = table + '<p>' + note + '。</p>';
    assert.doesNotMatch(inspectReport(Buffer.from(body)), /CHECK_TABLE_RANGE/, note);
    assert.equal(fixture(t, body).accept().ok, true, note);
  }
  const plain = table + '<p>加订7人及以上，餐盒2包。</p>';
  assert.match(inspectReport(Buffer.from(plain)), /CHECK_TABLE_RANGE.*9.*3/);
  assert.equal(fixture(t, plain).accept().ok, false);
});

const timing = '<h2>对照 · 各方案最晚开工点</h2><table>'
  + '<tr><th>数量</th><th>不调整</th><th>A（缩短布展）</th><th>B（缩短处理）</th></tr>'
  + '<tr><td>2 包</td><td>09:29</td><td>09:32</td><td>09:29（不省时）</td></tr>'
  + '<tr><td>3 包（预计档）</td><td>09:26</td><td>09:26</td><td><b>09:29</b></td></tr></table>';

test('DC-83: a valid hash and correct example cannot endorse an unqualified instruction contradicting the baseline',t=>{
  const advice = '<p>最晚 09:29 换用 B。</p><ol><li>再定方案：2 包档用原方案或 A；3 包档（临增 2–5 人）<b>只能用 B</b>（A 在 3 包档不省时）。</li></ol>';
  const bytes = Buffer.from(timing+advice);
  const {probes,conflict}=readReportContent(bytes);
  assert.deepEqual(probes,[
    {table:1,row:2,baseline:'09:29',firstLater:'09:30',latest:'09:32',beyond:'09:33'},
    {table:1,row:3,baseline:'09:26',firstLater:'09:27',latest:'09:29',beyond:'09:30'},
  ]);
  assert.deepEqual(conflict,probes[1]);
  const preview = inspectReport(bytes);
  assert.match(preview,/CHECK_ADVICE_SCOPE.*table 1, row 3.*09:26.*09:27.*09:29.*09:30/);
  const {accept,tasks,id,final} = fixture(t,bytes.toString());
  const events = tasks.listEvents(id);
  const refused = accept();
  assert.equal(refused.ok,false);
  assert.match(refused.error,/CHECK_ADVICE_SCOPE.*09:26.*09:27.*09:29.*09:30/);
  assert.doesNotMatch(refused.error,/临增|缩短布展|只能用/);
  assert.deepEqual(tasks.listEvents(id),events);
  assert.equal(tasks.getSubtask(final).status,'in_progress');
  const fixed=timing+'<p>3 包档最晚 09:26 可不调整。09:27–09:29 只能用 B，09:30 起均不达标。</p>';
  assert.equal(fixture(t,fixed).accept().ok,true);
});

test('DC-83: the scope check follows the actual case, baseline column and option, even outside a long excerpt',()=>{
  const plan='<table><caption>Latest start times</caption>'
    +'<tr><th>Route</th><th>Option D</th><th>Baseline</th></tr>'
    +'<tr><td>Line 7</td><td>15:00</td><td>14:51</td></tr></table>';
  const claim='<p>For Line 7, use only option D.</p>';
  const preview=inspectReport(Buffer.from('<p>'+'x'.repeat(3000)+'</p>'+plan+claim+'<p>'+'y'.repeat(3000)+'</p>'));
  assert.match(preview,/CHECK_ADVICE_SCOPE.*14:51.*14:52.*15:00.*15:01/);
  assert.match(preview,/Excerpt only/);
  assert.doesNotMatch(preview,/Line 7/);
  for (const s of [
    plan+claim.replace('7','17'), plan+claim.replace('D','A'), plan+claim.replace('use only','do not use only'),
    plan+claim.replace('use only','after 14:51 use only'), plan.replace('15:00','14:40')+claim,
    plan.replace('15:00','00:04')+claim, plan.replace('15:00','23:59')+claim,
    plan.replace('Latest start times','Finish times')+claim, plan.replace('Baseline','Service')+claim,
    plan.replace('15:00','25:00')+claim,plan.replace('<table>','<table hidden>')+claim,
    plan.replace('<td>15:00','<td colspan="2">15:00')+claim,plan+'<blockquote>'+claim+'</blockquote>',
    plan+claim.replace('<p>','<p hidden>'),plan+claim.replace('<p>','<p style="display:none">'),
  ]) assert.equal(readReportContent(Buffer.from(s)).conflict,undefined,s);
});

test('DC-83: unrelated clocks, historical statements and scoped advice do not establish a conflict',()=>{
  for (const recommendation of ['13 包只能用 B','3 包不必只能用 B','3 包若临时受限必须用 B','3 包推荐 B',
    '3 包 09:27–09:29 只能用 B','3 包只能用 A','3 包只能用 B 的说法不对','「3 包只能用 B」',
    '3 包档只能用 B，另有场地限制','3 包档选择不调整最晚 09:26','3 包档可用 B 最晚 09:29']) {
    const {conflict}=readReportContent(Buffer.from(timing+'<p>'+recommendation+'</p>'));
    assert.equal(conflict,undefined,recommendation);
  }
  assert.equal(readReportContent(Buffer.from(timing.replace('最晚开工点','就绪时刻')+'<p>3 包只能用 B</p>')).probes.length,0);
});

const groupedTimes = '<h2>各方案最晚开工对照表</h2><table>'
  + '<tr><th>分组</th><th>方案</th><th>用时</th><th>最晚开工</th></tr>'
  + '<tr><td rowspan="3">2 包</td><td>原方案</td><td>27 分</td><td>13:17</td></tr>'
  + '<tr><td>A（分装）</td><td>27 分</td><td>13:17</td></tr>'
  + '<tr><td>B（搭台）</td><td>25 分</td><td>13:19</td></tr>'
  + '<tr><td rowspan="3">3 包（预计档）</td><td>原方案</td><td>32 分</td><td>13:12</td></tr>'
  + '<tr><td>A（分装）</td><td>27 分</td><td>13:17</td></tr>'
  + '<tr><td>B（搭台）</td><td>32 分</td><td>13:12</td></tr></table>';
const handoffAdvice = '<div class="note">1. 13:17 需改 A。<br>2. 「再不行就换 A」的顺序两档都不成立：2 包档 A 无收益，3 包档应直接用 A。原方案来得及就不调整。</div>';

test('DC-83B: compare grouped plan rows to instructions at the end of the actual report', t => {
  const document = groupedTimes + handoffAdvice;
  const { probes, conflict } = readReportContent(Buffer.from(document));
  assert.deepEqual(probes, [
    { table:1, row:2, baseline:'13:17', firstLater:'13:18', latest:'13:19', beyond:'13:20' },
    { table:1, row:5, baseline:'13:12', firstLater:'13:13', latest:'13:17', beyond:'13:18' },
  ]);
  assert.deepEqual(conflict, probes[1]);
  assert.match(inspectReport(Buffer.from(document)), /CHECK_ADVICE_SCOPE.*row 5.*13:12.*13:13.*13:17.*13:18/);
  const { accept, tasks, id } = fixture(t,document);
  const events = tasks.listEvents(id);
  const result = accept();
  assert.equal(result.ok,false);
  assert.match(result.error,/CHECK_ADVICE_SCOPE.*row 5/);
  assert.deepEqual(tasks.listEvents(id), events);
  const fixed = document.replace('3 包档应直接用 A','3 包档 13:12 及以前不调整，13:13–13:17 用 A，再晚不能达标');
  assert.equal(fixture(t,fixed).accept().ok,true);
});

test('DC-83B: check the explanation of a quotation independently of the recommendation', () => {
  const statement = '「再来三四个都不用改」只对临增 3 人（2 包档）成立';
  const read = text => readReportContent(Buffer.from(groupedTimes + '<div>1. ' + text + '</div>')).conflict;
  assert.equal(read(statement)?.baseline,'13:12');
  assert.equal(read('原方案仅对3 包档可行')?.baseline,'13:17');
  for (const ok of [
    '「再来三四个都不用改」', '「原方案仅对3 包档可行」', '原方案仅对13 包档可行',
    '13:17 开工时，' + statement, statement + '（仅在 13:17 开工时）',
    '「早 5 分钟不用改」的说法不可靠', '「不用改」只对临增 3 人（2 包档）成立的说法不对',
    '「13:17 开工不用改」只对临增 3 人（2 包档）成立',
  ]) assert.equal(read(ok),undefined,ok);
});

test('DC-83B: repeated group labels and reordered columns preserve the baseline row reference', () => {
  const plan = '<table><tr><th>Line</th><th>Latest departure</th><th>Option</th></tr>'
    + '<tr><td>Lane 9</td><td>16:08</td><td>C</td></tr>'
    + '<tr><td>Lane 9</td><td>15:58</td><td>Baseline</td></tr></table>';
  const advice = '<div>For Lane 9, use only option C.</div>';
  assert.deepEqual(readReportContent(Buffer.from(plan + advice)).conflict,
    { table:1,row:3,baseline:'15:58',firstLater:'15:59',latest:'16:08',beyond:'16:09' });
  for (const wrong of [plan.replace('Latest departure','Arrival'),plan.replace('15:58','00:04'),
    plan.replace('15:58','25:58'),plan.replace('Option','Duration'),plan.replace('>C<','>Baseline<')]) {
    assert.deepEqual(readReportContent(Buffer.from(wrong + advice)).probes,[]);
  }
});

test('DC-83B: never borrow a time from another group or infer instructions from quotes and scoped clauses', () => {
  for (const table of [groupedTimes.replace('rowspan="3"', 'rowspan="4"'),
    groupedTimes.replace('rowspan="3"', 'rowspan="0"'),groupedTimes.replace('rowspan="3"', 'colspan="3"'),
    groupedTimes.replace('<td>27 分', '<td rowspan="2">27 分'), groupedTimes.replace('<td>A（分装）','<td></td><td>A（分装）')]) {
    assert.deepEqual(readReportContent(Buffer.from(table+handoffAdvice)).probes,[]);
  }
  for (const note of [
    '<div>2 包档 A 无收益，3 包档应直接用 B</div>', '<div>2 包档 A 无收益，13 包档应直接用 A</div>',
    '<div>原方案赶不上时，3 包档应直接用 A</div>', '<div>3 包档应直接用 A（13:13–13:17）</div>',
    '<div>「3 包档应直接用 A」</div>', '<div><blockquote>3 包档应直接用 A</blockquote></div>',
    '<div><code>3 包档应直接用 A</code></div>', '<div>3 包档应直接用 A 的说法不准确</div>',
    '<div>3 包档若受场地限制应直接用 A</div>', '<div hidden>3 包档应直接用 A</div>',
  ]) assert.equal(readReportContent(Buffer.from(groupedTimes + note)).conflict, undefined, note);
});

test('DC-80: the local review surface renders only passive bytes, rechecks the file and closes on every outcome', async t => {
  const { inspectLocalReport } = require('../dist-electron/main/services/studioReportInspection.js');
  const {file, html} = fixture(t);
  const root = path.dirname(file);
  for (const scenario of ['ok','inactive','revoked','changed','load-error','empty','active-html','outside']) {
    fs.writeFileSync(file, scenario === 'active-html' ? '<script>not a report</script>' : html);
    let created = 0, destroyed = 0, painted = false;
    const inspect = () => inspectLocalReport(file,
      () => scenario === 'inactive' || (scenario === 'revoked' && painted) ? null : scenario === 'outside' ? path.join(root,'sub') : root,
      options => {
        created++;
        assert.equal(options.show, false);
        assert.equal(options.webPreferences.javascript, false);
        assert.equal(options.webPreferences.sandbox, true);
        let ready;
        return {
          once(event, callback) { assert.equal(event,'ready-to-show'); ready = callback; },
          async loadURL(uri) {
            assert.equal(uri,'data:text/html;charset=utf-8;base64,' + Buffer.from(html).toString('base64'));
            if (scenario === 'load-error') throw new Error('offline');
            ready();
          },
          webContents:{ async capturePage() {
            painted = true;
            if (scenario === 'changed') fs.writeFileSync(file,'<p>replacement</p>');
            return {isEmpty:()=>scenario==='empty', getSize:()=>({width:1120,height:800}),toPNG:()=>Buffer.from('local PNG')};
          }},
          isDestroyed:()=>false, destroy:()=>{destroyed++;},
        };
      });
    if (scenario === 'ok') {
      const result = await inspect();
      assert.equal(result.digest,createHash('sha256').update(html).digest('hex'));
      assert.equal(result.width,1120);
      assert.match(result.reviewText,/untrusted data/);
    } else if (scenario === 'inactive') assert.equal(await inspect(),null);
    else await assert.rejects(inspect(),/offline|LOCAL_|STATIC_HTML_REQUIRED/);
    assert.equal(created, ['inactive','active-html','outside'].includes(scenario)?0:1,scenario);
    assert.equal(destroyed,created,scenario);
  }
});

test('DC-56R: the tool echo keeps the link and review counts without copying audit metadata into Studio', async t => {
  const {tasks,id,file,final} = fixture(t);
  const {toAgentTaskDetailView} = require('../dist-electron/main/libs/longTermTaskAgentTools.js');
  let invoke;
  buildLongTermTaskAgentTools({sessionId:'supervisor',tool(name,_,schema,handle){if(name==='task_subtask_accept')invoke=handle;},
    control:{store:()=>tasks,resolveSessionIdentity:()=>({actor:'twin',metabotId:1,isTwin:true})}});
  const result=await invoke({subtaskId:final,reportHtmlPath:file,note:'Checked totals'});
  assert.ok(!result.isError,result.content[0].text);
  const echo=JSON.parse(result.content[0].text);
  assert.match(echo.ownerReplyGuidance,/outcome.*single link/);
  const detail=toAgentTaskDetailView(tasks.getTask(id));
  const retry=JSON.parse((await invoke({subtaskId:final})).content[0].text);
  for(const step of [echo.subtask,detail.subtasks.at(-1),retry.subtask]){
    assert.equal(step.evidence[0].uri,file);
    assert.deepEqual(step.evidence[0].localReview,{verifiedSubtasks:2,verifiedCriteria:2});
    assert.doesNotMatch(JSON.stringify(step.evidence),/sha256|previewSessionId|previewResultId/);
  }
  assert.ok(tasks.getSubtask(final).evidence[0].twinLocalReceipt.sha256);
});

test('DC-50: verified worker submissions plus a fresh Twin preview deliver once, no owner ruling', async t => {
  const {tasks,sql,id,file,html,final,accept} = fixture(t);
  assert.equal(accept('unrelated').ok,false);
  const result=accept();
  assert.ok(result.ok,result.error);
  const receipt=result.value.evidence[0];
  assert.equal(receipt.acceptedReport,true);
  assert.equal(receipt.uri,file);
  assert.equal(receipt.twinLocalReceipt.verifiedSubtasks,2);
  assert.equal(receipt.twinLocalReceipt.verifiedCriteria,2);
  assert.equal(receipt.twinLocalReceipt.sha256,createHash('sha256').update(html).digest('hex'));
  assert.equal(tasks.getTask(id).stage,'done');
  assert.equal(sql.prepare('SELECT count(*) n FROM studio_decision_queue').get().n,0);
  const events=tasks.listEvents(id);
  let invoke;
  buildLongTermTaskAgentTools({sessionId:'supervisor',tool(name,_,schema,handle){if(name==='task_subtask_accept')invoke=handle;},
    control:{store:()=>tasks,resolveSessionIdentity:()=>({actor:'twin',metabotId:1,isTwin:true})}});
  assert.match((await invoke({subtaskId:final})).content[0].text,/alreadyAccepted/);
  assert.deepEqual(tasks.listEvents(id),events);
});

test('DC-58: a Worker already occupying the final step cannot be silently signed off', t => {
  const {sql,accept,tasks,id}=fixture(t);
  sql.exec('UPDATE long_term_subtasks SET assignee_metabot_id=3 WHERE ordinal=3');
  assert.match(accept().error,/LOCAL_FINAL_OCCUPIED/);
  assert.equal(tasks.getTask(id).stage,'active');
});

for (const [reason, mutate] of Object.entries({
  'checks reference a different Studio request': ({sql})=>sql.exec("UPDATE long_term_subtasks SET submission_json=json_set(submission_json,'$.twinVerification.requestMessageId','other') WHERE ordinal=1"),
  'owner involvement requested later': ({sql})=>sql.exec("UPDATE long_term_subtasks SET preferred_channel='owner_together' WHERE ordinal=3"),
  'file changed': ({file})=>fs.writeFileSync(file,'<p>Changed</p>'),
  'unconfirmed preview': ({sql})=>sql.exec("UPDATE cowork_messages SET metadata=json_remove(metadata,'$.toolResult') WHERE id='bot_browser_screenshottool_result'"),
  'digest inside a save path': ({sql})=>sql.exec(`UPDATE cowork_messages
    SET metadata=json_set(metadata,'$.toolResult',replace(json_extract(metadata,'$.toolResult'),
      'Local HTML SHA-256:', 'Saved to /screenshots/' || char(10) || 'Local HTML SHA-256:'))
    WHERE id='bot_browser_screenshottool_result'`),
  'wrong preview': ({sql})=>sql.exec("DELETE FROM cowork_messages WHERE id='bot_browser_screenshottool_result'"),
  'owner decision': ({db,id})=>db.run("INSERT INTO studio_decision_queue (id,dedupe_key,twin_metabot_id,title,status,longterm_task_id,created_at,updated_at) VALUES('q','review',1,'Review','presenting',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",[id]),
  'worker still running': ({db,id})=>db.run("INSERT INTO orchestration_tasks(id,status,longterm_task_id) VALUES('s','running',?)",[id]),
  'worker review no longer valid': ({sql})=>sql.exec("UPDATE long_term_subtasks SET submission_json=json_set(submission_json,'$.twinVerification.invalidatedAt','today') WHERE ordinal=1"),
  'unresolved Worker blocker': ({sql})=>sql.exec("UPDATE long_term_subtasks SET submission_json=json_set(submission_json,'$.blockers',json('[1]')) WHERE ordinal=1"),
  'external delivery': ({sql})=>sql.exec("UPDATE long_term_subtasks SET submission_json=json_set(submission_json,'$.artifacts[0].kind','pin') WHERE ordinal=2"),
  'goal changed': ({tasks,id})=>tasks.updateTask({taskId:id,goal:'Publish it'},'twin'),
})) test('DC-50 refuses local finalization with '+reason,t=>{
  const context=fixture(t);
  mutate(context);
  assert.equal(context.accept().ok,false);
  assert.equal(context.tasks.getTask(context.id).stage,'active');
  assert.equal(context.tasks.getSubtask(context.final).acceptedBy,null);
});

test('DC-50: a silent supervisor close takes precedence over a stale Studio update only for the same single request', async t => {
  const { generateStudioChapterCard, studioChapterDialogue } = require('../dist-electron/main/libs/studioChapterCard.js');
  const { requestLocalAcceptance } = require('../dist-electron/main/shared/studioLocalAcceptance.js');
  const {tasks, id, file, accept} = fixture(t);
  const localDelivery = mid => tasks.getSoloStudioLocalDelivery('studio', mid, 0);
  const messages = [
    {id:'m',type:'user',content:requestLocalAcceptance('做一页包裹通知样稿','zh'),timestamp:1},
    {id:'a',type:'assistant',content:'两份提交待复验。',timestamp:150},
  ];
  assert.deepEqual(studioChapterDialogue(messages, {chapterIndex:1,startedAt:97}),messages);
  assert.deepEqual(studioChapterDialogue(messages, {chapterIndex:2,startedAt:97}),messages.slice(1));
  let calls = 0;
  const generate = (turns = messages) => generateStudioChapterCard({
    messages:turns, previousOpenLoops:['Unrelated prior question'], localDelivery,
    callLlm:async () => { calls++; return '{"title":"Other","summary":"Pending","open_loops":["Pending"]}'; },
  });
  assert.equal(localDelivery('m'),null);
  assert.deepEqual(tasks.listStudioLocalDeliveries('studio'), []);
  assert.ok(accept().ok);
  const [record] = tasks.listStudioLocalDeliveries('studio');
  assert.equal(record.id, id);
  assert.equal(record.originAt, 1);
  assert.deepEqual(tasks.listStudioLocalDeliveries('elsewhere'), []);
  assert.deepEqual(tasks.listStudioLocalDeliveries('studio', record.doneAt), []);
  assert.deepEqual(tasks.listStudioLocalDeliveries('studio', record.doneAt + 1), [record]);
  assert.equal(localDelivery('another'),null);
  assert.equal(tasks.getSoloStudioLocalDelivery('elsewhere','m',0),null);
  const {source,card} = await generate();
  assert.equal(source,'receipt');
  assert.equal(calls,0);
  assert.match(card.title,/已验收/);
  assert.match(card.summaryMarkdown,/2 份提交、2 项标准/);
  assert.deepEqual(card.artifacts,[id,file]);
  assert.deepEqual(card.openLoops,['Unrelated prior question']);
  assert.notEqual((await generate([...messages,{...messages[0],id:'second'}])).source,'receipt');
  assert.notEqual((await generate([...messages,{...messages[1],timestamp:Date.now()+10000}])).source,'receipt');
  tasks.createUnifiedTask({title:'Another request',originChannel:'studio',originSessionId:'studio',originMessageId:'m'},'twin');
  assert.equal(localDelivery('m'),null);
  assert.notEqual((await generate()).source,'receipt');
});

test('DC-50: successful dispatch, Worker and supervisor turns are process events, including after final acceptance', t => {
  const {tasks, id, accept} = fixture(t);
  for (const sid of ['Nova','Echo']) assert.ok(tasks.linkSession(id,sid,{role:'worker_exec'}).ok);
  const quiet = sid => tasks.isQuietLocalSession(sid,()=> 'm');
  assert.ok(quiet('studio'));
  assert.ok(quiet('Nova'));
  assert.ok(quiet('Echo'));
  assert.ok(quiet('supervisor'));
  assert.ok(tasks.isQuietLocalTask(id));
  assert.equal(quiet('unrelated'),false);
  assert.equal(tasks.isQuietLocalSession('studio',()=> 'other'),false);
  assert.equal(tasks.isQuietLocalTask('other'),false);
  assert.ok(accept().ok);
  assert.ok(quiet('supervisor'));
  assert.equal(tasks.isQuietLocalSession('studio',()=> null),false);
});

test('DC-50: a blocker or withdrawn grant restores ordinary updates', t => {
  const {tasks,sql,id} = fixture(t);
  for (const status of ['waiting_owner','waiting_external','rejected']) {
    sql.prepare('UPDATE long_term_subtasks SET status=? WHERE ordinal=3').run(status);
    assert.equal(tasks.isQuietLocalTask(id),false);
  }
  sql.exec("UPDATE long_term_subtasks SET status='in_progress' WHERE ordinal=3");
  assert.ok(tasks.updateTask({taskId:id,acceptanceDelegate:false},'owner').ok);
  assert.equal(tasks.isQuietLocalTask(id),false);
});

test('DC-50: a verified Worker step points back to Twin while authorized, without accepting it',async t=>{
  const {tasks,sql,id}=fixture(t);
  const first=tasks.getTask(id).subtasks[0].id;
  sql.prepare("UPDATE long_term_subtasks SET status='in_progress',accepted_at=NULL,accepted_by=NULL WHERE id=?").run(first);
  sql.prepare("INSERT INTO long_term_events(task_id,subtask_id,kind,actor,detail,created_at) VALUES(?,?,'submitted','worker:2','ready',?)")
    .run(id,first,new Date().toISOString());
  const {token,after}=tasks.verificationTarget(first);
  let invoke;
  buildLongTermTaskAgentTools({sessionId:'supervisor',tool(name,_,schema,handle){if(name==='task_subtask_verify')invoke=handle;},
    control:{store:()=>tasks,resolveSessionIdentity:()=>({actor:'twin',metabotId:1,isTwin:true}),
      readInspectionMessages:()=>[
        {id:'inspect',type:'tool_use',timestamp:after+1,metadata:{toolName:'read',toolUseId:'read'}},
        {id:'output',type:'tool_result',timestamp:after+2,content:'A B C',metadata:{toolUseId:'read',isError:false}},
      ]}});
  const query=async()=>JSON.parse((await invoke({subtaskId:first})).content[0].text);
  const preview=await query();
  assert.equal(preview.originalRequest.content,'Request report');
  assert.equal(preview.criterionCount,2);
  const omitted = await invoke({subtaskId:first,token,checks:[
    {criterion:1,resultId:'output',expectedText:'A B C',observation:'Three items',verdict:'pass'},
  ]});
  assert.equal(omitted.isError,true);
  assert.match(omitted.content[0].text,/CHECK_EVERY_CRITERION/);
  const check=async()=>JSON.parse((await invoke({subtaskId:first,token,checks:[
    {criterion:1,resultId:'output',expectedText:'A B C',observation:'Three items',verdict:'pass'},
    ...((await query()).criterionCount === 2
      ? [{criterion:2,resultId:'output',expectedText:'A B C',observation:'Report matches the original request',verdict:'pass'}] : []),
  ]})).content[0].text);
  assert.equal((await check()).next,'eligible_for_twin_step_acceptance');
  assert.equal(tasks.getSubtask(first).submission.twinVerification.requestMessageId,'m');
  assert.equal(tasks.getSubtask(first).status,'in_progress');
  assert.ok(tasks.updateTask({taskId:id,acceptanceDelegate:false},'owner').ok);
  assert.equal((await check()).next,'eligible_for_owner_review');
});

function replaceProof(sql, ordinal, edit) {
  const {submission_json} = sql.prepare('SELECT submission_json FROM long_term_subtasks WHERE ordinal=?').get(ordinal);
  const submission = JSON.parse(submission_json);
  Object.assign(submission, edit(submission.artifacts[0]));
  sql.prepare('UPDATE long_term_subtasks SET submission_json=? WHERE ordinal=?').run(JSON.stringify(submission),ordinal);
}

test('DC-51: local verification annotations are neither deliverables nor extra criteria', t => {
  const {sql,accept} = fixture(t);
  replaceProof(sql, 1, file => ({evidence:[file, {kind:'other',uri:'internal:ls-wc',note:'89 lines'}]}));
  replaceProof(sql, 2, file => ({evidence:[file, {
    kind:'other', uri:'grep 验证记录（本会话工具输出）：口令仅在详情行；关键数字 14:35/14:32/14:24/剩4分钟/已取消 全文一致',
  }]}));
  const result = accept();
  assert.ok(result.ok,result.error);
  assert.equal(result.value.evidence[0].twinLocalReceipt.verifiedCriteria,2);
});

test('DC-54: a machine-check annotation from the submitting session is not a second file', t => {
  const {sql,accept} = fixture(t);
  const workerSessionId = '04107784-d8ef-43bd-9603-1e6abea37613';
  replaceProof(sql,1,file => ({workerSessionId,evidence:[file,
    {kind:'other',uri:'machine-check@session:'+workerSessionId,note:'Local checks on the original'}]}));
  const result = accept();
  assert.ok(result.ok,result.error);
  assert.equal(result.value.evidence[0].twinLocalReceipt.verifiedCriteria,2);
});

test('DC-51: a local file supplied only through evidence remains valid', t => {
  const {sql,accept} = fixture(t);
  replaceProof(sql, 1, file => ({artifacts:[],evidence:[file]}));
  assert.ok(accept().ok);
});

for (const [reason, edit] of Object.entries({
  'annotations without an original': () => ({artifacts:[],evidence:[{kind:'other',uri:'internal:ls-wc'}]}),
  'another session': () => ({evidence:[{kind:'other',uri:'machine-check@session:w1'}]}),
  'a disguised external reference': () => ({evidence:[{kind:'other',uri:'machine-check@session:w2/https://example.org'}]}),
  'a check offered as an artifact': () => ({artifacts:[{kind:'other',uri:'machine-check@session:w2'}]}),
  'a check instead of an original': () => ({artifacts:[],evidence:[{kind:'other',uri:'machine-check@session:w2'}]}),
  'unclassified artifact': () => ({artifacts:[{kind:'other',uri:'internal:ls-wc'}]}),
  'external pin': () => ({evidence:[{kind:'pin',uri:'pin://external'}]}),
  'relative path in a note': () => ({evidence:[{kind:'other',uri:'grep 见 ../报价 单.pdf'}]}),
  'non-ASCII domain in a note': () => ({evidence:[{kind:'other',uri:'read 参见 例子.测试/会场'}]}),
  'arbitrary text': () => ({evidence:[{kind:'other',uri:'unidentified reference'}]}),
  'untyped link': () => ({evidence:[{kind:'other',uri:'see https://example.org/report'}]}),
  'untyped pin': () => ({evidence:[{kind:'other',uri:'pin://external'}]}),
  'network file': () => ({evidence:[{kind:'file',uri:'//server/share/report.txt'}]}),
  'relative file': () => ({evidence:[{kind:'file',uri:'report.txt'}]}),
  'missing original': file => ({artifacts:[{kind:'file',uri:file.uri+'.missing'}]}),
  'directory instead of a file': file => ({artifacts:[{kind:'file',uri:path.dirname(file.uri)}]}),
})) test('DC-51: identify the exact Worker step with '+reason, t => {
  const {sql,accept,tasks,id} = fixture(t);
  replaceProof(sql, 2, edit);
  const result = accept();
  assert.equal(result.ok,false);
  assert.match(result.error,/LOCAL_FILES_ONLY: Worker step #2/);
  assert.equal(tasks.getTask(id).stage,'active');
});

test('DC-80: report incompatible references across both prior submissions in a single refusal', t => {
  const {sql,accept} = fixture(t);
  for (const ordinal of [1, 2]) {
    replaceProof(sql,ordinal,file => ({evidence:[file,
      {kind:'dir',uri:path.dirname(file.uri),note:'Checked the directory'},
      {kind:'other',uri:'local:python3-arithmetic-assert'}]}));
  }
  const result = accept();
  assert.equal(result.ok,false);
  for (const ordinal of [1, 2]) {
    assert.ok(result.error.includes('Worker step #' + ordinal + ' evidence[1] (kind=dir), evidence[2] (kind=other) in current submission revision 1'), result.error);
  }
  assert.doesNotMatch(result.error,/local:python3/);
});

test('DC-54: a whole-window capture needs a new content preview, not another write or Worker acceptance', t => {
  const {sql,accept,html,file,tasks,id} = fixture(t);
  const change = sql.prepare("UPDATE cowork_messages SET metadata=json_set(metadata,'$.toolInput',json(?)) WHERE id='bot_browser_screenshottool_use'");
  const uri = pathToFileURL(file).href.replace(/^file:/,'preview-metaapp:');
  const events = tasks.listEvents(id);
  for (const extra of [{fullSurface:true}, {clip:{x:0,y:0,width:32,height:32}}, {tabId:7}]) {
    change.run(JSON.stringify({uri,...extra}));
    const failure = accept();
    assert.equal(failure.ok,false);
    assert.match(failure.error,/PREVIEW_RECEIPT_REQUIRED.*omit fullSurface, clip and tabId.*Local HTML SHA-256/);
    assert.deepEqual(tasks.listEvents(id),events);
  }
  change.run(JSON.stringify({uri}));
  fs.writeFileSync(file,html+' ');
  assert.match(accept().error,/WRITE_AND_PREVIEW_REQUIRED.*write/);
  fs.writeFileSync(file,html);
  assert.equal(accept().value.evidence[0].twinLocalReceipt.verifiedSubtasks,2);
});

// Keep the source write, preview and desired on-disk version independent:
// the last two can agree even when the Twin did not author those bytes.
function correctionHistory(t, source) {
  const f = fixture(t, source);
  const { sql, file } = f;
  let at = sql.prepare('SELECT max(created_at) AS time FROM cowork_messages').get().time;
  let count = 0;
  const put = (type, meta, session, time) => {
    const id = 'change-' + ++count;
    sql.prepare("INSERT INTO cowork_messages VALUES (?,?,?,?,?,'ok')")
      .run(id, session, type, JSON.stringify(meta), time ?? ++at);
    return id;
  };
  function begin(toolName, toolInput, session='supervisor', time) {
    const toolUseId = 'action-' + count;
    put('tool_use',{toolName, toolInput, toolUseId},session,time);
    return (result={}, when) => put('tool_result',{toolUseId,isError:false,...result},session,when);
  }
  const edit = (old_string,new_string,extra={},session) =>
    begin('edit',{file_path:file,old_string,new_string,...extra},session);
  const preview = (html,time) => {
    const uri = pathToFileURL(file).href.replace(/^file:/,'preview-metaapp:');
    const toolResult = 'Captured Bot Browser local review — 1120x800 px, PNG.\nLocal HTML SHA-256: '
      + createHash('sha256').update(html).digest('hex');
    const finish = begin('bot_browser_screenshot',{uri},'supervisor',time);
    return when => finish({toolResult},when);
  };
  return {...f,begin,edit,preview,clock:()=>at};
}

test('DC-83: a fresh preview covers two exact Twin corrections without regenerating the entire report',t=>{
  const source = '<p id="delivery-summary">两种都行</p><p>See also</p>';
  const {sql,accept,file,edit,preview,tasks,id} = correctionHistory(t,source);
  const final = '<p id="delivery-summary">09:30 仅 A</p><p>Price $& $1</p>';
  edit('两种都行','09:30 仅 A')();
  edit('See also','Price $& $1',{file_path:'final.html',replace_all:false})();
  fs.writeFileSync(file,final);
  const events = tasks.listEvents(id);
  assert.match(accept().error,/PREVIEW_RECEIPT_REQUIRED/);
  preview(source)();
  assert.match(accept().error,/PREVIEW_RECEIPT_REQUIRED/);
  const receiptId = preview(final)();
  fs.writeFileSync(file,final+' ');
  assert.match(accept().error,/WRITE_AND_PREVIEW_REQUIRED/);
  assert.deepEqual(tasks.listEvents(id),events);
  fs.writeFileSync(file,final);
  const proof = accept().value.evidence[0].twinLocalReceipt;
  assert.equal(proof.previewResultId,receiptId);
  assert.equal(proof.outcome,'09:30 仅 A');
  assert.equal(proof.sha256,createHash('sha256').update(final).digest('hex'));
  assert.equal(sql.prepare("SELECT count(*) AS n FROM cowork_messages WHERE json_extract(metadata,'$.toolName')='write'").get().n,1);
});

for (const [name,apply] of Object.entries({
  'no original write': ({sql,edit})=>{sql.exec("DELETE FROM cowork_messages WHERE id='writetool_use'");edit('A','B')();},
  'other session': ({edit})=>edit('A','B',{},'unrelated')(),
  'another path': ({edit})=>edit('A','B',{file_path:'other.html'})(),
  'failed edit': ({edit})=>edit('A','B')({isError:true}),
  'unfinished edit': ({edit})=>edit('A','B')({isStreaming:true}),
  'unsupported bulk edit': ({edit})=>edit('A','B',{replace_all:true})(),
  'absent source': ({edit})=>edit('C','B')(),
  'empty source': ({edit})=>edit('','B')(),
  'only a stale preview': ({edit,preview})=>{preview('<p>B</p>')();edit('A','B')();},
  'overlapping preview': ({edit,preview})=>{const finish=preview('<p>B</p>');edit('A','B')();finish();},
  'interleaved edits': ({edit})=>{const done=edit('C','B');edit('A','C')();done();},
})) test('DC-83: refuse corrected bytes with '+name,t=>{
  const f = correctionHistory(t,'<p>A</p>');
  const final = '<p>B</p>';
  apply(f);
  fs.writeFileSync(f.file,final);
  if (!name.includes('preview')) f.preview(final)();
  assert.match(f.accept().error,/WRITE_AND_PREVIEW_REQUIRED|PREVIEW_RECEIPT_REQUIRED/);
  f.begin('write',{file_path:f.file,content:final})();
  f.preview(final)();
  assert.ok(f.accept().ok);
});

test('DC-83: matching preview bytes do not authorize an ambiguous replacement',t=>{
  const {edit,preview,accept,file} = correctionHistory(t,'<p>A A</p>');
  edit('A','B')();
  fs.writeFileSync(file,'<p>B A</p>');
  preview('<p>B A</p>')();
  assert.match(accept().error,/WRITE_AND_PREVIEW_REQUIRED/);
});

test('DC-83: a preview started earlier in the same millisecond cannot follow an edit',t=>{
  const {begin,preview,accept,clock,file} = correctionHistory(t,'<p>A</p>');
  const time = clock()+1;
  const final = '<p>B</p>';
  fs.writeFileSync(file,final);
  const finish = preview(final,time);
  begin('edit',{file_path:file,old_string:'A',new_string:'B'},'supervisor',time)({},time);
  finish(time);
  assert.match(accept().error,/PREVIEW_RECEIPT_REQUIRED/);
  preview(final,time)(time);
  assert.ok(accept().ok);
});

test('DC-51: an explicit handoff produces the owner action without a competing turn completion', t => {
  const {tasks,sql,id} = fixture(t);
  const subtaskId = tasks.getTask(id).subtasks[2].id;
  sql.exec("INSERT INTO cowork_messages VALUES ('followup','studio','user',NULL,10,'I will review')");
  const call = {toolName:'longterm_subtask_wait',toolInput:{kind:'owner',subtaskId}};
  sql.prepare("INSERT INTO cowork_messages VALUES ('tool','studio','tool_use',?,12,'')").run(JSON.stringify(call));
  const quiet = () => tasks.isQuietLocalSession('studio',()=>'followup');
  assert.equal(quiet(),false);
  assert.ok(tasks.waitSubtask(subtaskId,{kind:'owner',note:'Review document'},'twin').ok);
  assert.ok(quiet());
  assert.equal(tasks.isQuietLocalTask(id),false);
  assert.ok(tasks.isQuietLocalSession('supervisor',()=>null));
  sql.exec("INSERT INTO cowork_messages VALUES ('later','studio','user',NULL,13,'Another request')");
  assert.equal(tasks.isQuietLocalSession('studio',()=>'later'),false);
  sql.exec("UPDATE cowork_messages SET metadata='bad' WHERE id='tool'");
  assert.equal(quiet(),false);
});

test('DC-59: repeated file annotations and local command notes are not extra artifacts', t => {
  const {sql,accept} = fixture(t);
  replaceProof(sql,1,file=>({evidence:[file,{kind:'other',uri:file.uri,note:'character count'}]}));
  replaceProof(sql,2,file=>({evidence:[file,
    {kind:'other',uri:'python3断言记录（本会话工具输出）'},
    {kind:'other',uri:'shasum 复算记录（本会话工具输出）'}]}));
  assert.equal(accept().ok,true);
});
for (const [why,edit] of Object.entries({
  'different path': file=>({evidence:[{kind:'other',uri:file.uri+'.other'}]}),
  'URL in annotation': ()=>({evidence:[{kind:'other',uri:'python3断言记录 https://example.org'}]}),
  'wrong digest': file=>({artifacts:[{...file,sha256:'a'.repeat(64)}]}),
})) test('DC-59: reject '+why,t=>{
  const {sql,accept} = fixture(t);
  replaceProof(sql,2,edit);
  assert.match(accept().error,/Worker step #2/);
});

test('DC-60: only one concise public outcome travels with the verified bytes', t => {
  const marked = '<p id="delivery-summary">备 6 盘，共 60 株</p>';
  const inline = '<p id="delivery-summary">核对单已合成，建议限价约 <b>12.50</b> 或 <b>12.75</b>，本次未执行买入。</p>';
  for (const [html,expected] of [
    [marked,'备 6 盘，共 60 株'],[marked+marked,undefined],
    [inline,'核对单已合成，建议限价约 12.50 或 12.75，本次未执行买入。'],
    ['<p id="delivery-summary">Draft <strong>only</strong>.\n  Nothing <em>sent</em>.</p>', 'Draft only. Nothing sent.'],
    [inline+marked,undefined],
    [inline+'<div hidden>'+marked+'</div>',undefined],
    ['<div aria-hidden="TRUE">'+inline+'</div>',undefined],
    ['<div style="opacity: 0">'+inline+'</div>',undefined],
    [inline.replace('<p ', '<p style="display: none" '),undefined],
    [inline.replace('<b>', '<b hidden>'),undefined],
    [inline.replace('<b>', '<b aria-hidden="true">'),undefined],
    [inline.replace('<b>', '<b style="display:none">'),undefined],
    [inline.replace('12.50','/Users/test/file'),undefined],
    [inline.replace('12.50','a'.repeat(100)),undefined],
    [inline.replace('12.50','https:').replace(' 或 ','//example.org '),undefined],
    [inline.replace('12.50','12\u202e5'),undefined],
    [inline.replaceAll('b>', 'del>'),undefined],
    ['<details>'+inline+'</details>',undefined],
    ['<h1>Send the notice</h1><p class="delivery-summary">Plan: send Friday</p><b>25</b>',undefined],
    ['<div hidden>'+marked+'</div><p>ok</p>',undefined],
    [marked.replace('备 6 盘','/Users/test/file'),undefined],
    [marked.replace('备 6 盘','a'.repeat(180)),undefined],
  ]) {
    const {accept} = fixture(t, html);
    assert.equal(accept().value.evidence[0].twinLocalReceipt.outcome,expected);
  }
});
