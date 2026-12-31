import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { CoworkMessage, CoworkSession } from '../src/renderer/types/cowork';
import { buildWorkBotLiveStage } from '../src/renderer/features/botBrowser/workBotLiveStageModel';
import { i18nService } from '../src/renderer/services/i18n';

let sequence = 0;
const row = (type: CoworkMessage['type'], metadata: CoworkMessage['metadata'] = {}, content = ''): CoworkMessage =>
  ({ type, id: String(++sequence), timestamp: 1000 + sequence, metadata, content });
const user = (...skillIds: string[]) => row('user', { skillIds }, 'private prompt');
const use = (toolUseId: string | null, toolName: string, toolInput: Record<string, unknown> = {}) =>
  row('tool_use', { toolUseId, toolName, toolInput });
const result = (toolUseId: string | null, content = '', isError = false) =>
  row('tool_result', { toolUseId, isError }, content);

const session = (messages: CoworkMessage[], status: CoworkSession['status'] = 'running'): CoworkSession => ({
  messages, status, id: 'session', cwd: '/work', executionMode: 'local', title: 'private title',
  systemPrompt: 'private system', activeSkillIds: ['stale-session-skill'], claudeSessionId: null,
  createdAt: 0, updatedAt: 0, pinned: false,
});
const stage = (...messages: CoworkMessage[]) => buildWorkBotLiveStage(session(messages), true);

test('the BotWorks stage names the bound Twin and uses only the current conversation for its output', async () => {
  const { default: WorkBotLiveStage } = await import('../src/renderer/features/botBrowser/WorkBotLiveStage');
  const local = session([user(), use('a', 'write', { path: '/work/local.html' }), result('a')], 'completed');
  const html = renderToStaticMarkup(<WorkBotLiveStage session={{ ...local, metabotName: 'Stale Name' }}
    botName="Mark IV" isStreaming={false} onOpenUri={() => {}} onOpenFile={() => {}} />);
  assert.match(html, /aria-label="Mark IV (工作现场|Live Stage)"/);
  assert.match(html, /local\.html/);
  assert.doesNotMatch(html, /Stale Name|WorkBot Live Stage|WorkBot 工作现场|Studio/);
});

test('only the current turn counts, and steering does not split it', () => {
  const state = stage(
    user('docx'), use('old', 'Write', { path: 'old.md' }), result('old'),
    user('xlsx'), use('new', 'Read', { file_path: 'books.xlsx' }),
    row('user', { interactionKind: 'steer' }), result('new'),
  );
  assert.equal(state.kind, 'sheet');
  assert.deepEqual(state.selected, ['xlsx']);
  assert.equal(state.activity.length, 1);
  assert.equal(state.activity[0].label, 'books.xlsx');
  assert.deepEqual(state.outputs, []);
  assert.equal(stage(use('x', 'Write', { path: 'old.md' }), result('x')).activity.length, 0);
});

test('selection, loading instructions, and invoking a bundled script are distinct', () => {
  const selected = user('seedream', 'seedream');
  const load = use('a', 'skill', { name: 'seedream' });
  assert.deepEqual(stage(selected).selected, ['seedream']);
  assert.equal(stage(selected).pending, undefined);
  assert.equal(stage(selected, load).pending?.action, 'skill');
  assert.deepEqual(stage(selected, load, result('a', 'error', true)).loaded, []);
  assert.deepEqual(stage(selected, load, result('a')).loaded, ['seedream']);
  assert.deepEqual(stage(user(), use('b', 'skill_tool', { action: 'read_skill', name: 'pdf' }), result('b')).loaded, ['pdf']);
  assert.deepEqual(stage(user(), use('c', 'Read', { file_path: '/SKILLs/pptx/SKILL.md' }), result('c')).loaded, ['pptx']);
  const command = 'node "$SKILLS_ROOT/seedream/scripts/generate_image.js" --prompt private';
  assert.equal(stage(selected, use('d', 'bash', { command: 'echo ' + command })).pending?.action, 'command');
  const run = use('e', 'bash', { command });
  assert.equal(stage(selected, run).pending?.action, 'image');
  assert.deepEqual(stage(selected, run, result('e', '图片生成成功！\n文件路径: /work/cover.png')).outputs[0]?.target,
    { type: 'file', value: '/work/cover.png' });
});

test('parallel, orphan, duplicate, missing-id, and failed results cannot complete a different activity', () => {
  const state = stage(
    user(), use('a', 'Write', { file_path: 'pending.md' }), use('b', 'Write', { file_path: 'failed.md' }),
    use(null, 'Write', { file_path: 'missing.md' }), result(null), result('orphan'), result('b', 'private', true),
    result('b'), use('c', 'edit', { file_path: 'valid.csv' }), result('c'),
  );
  assert.equal(state.pending?.label, 'pending.md');
  assert.deepEqual(state.activity.map(a => a.outcome), ['ok', 'unknown', 'failed', 'pending']);
  assert.deepEqual(state.outputs.map(a => a.label), ['valid.csv']);
});

test('the output shelf deduplicates confirmed files, never parses chat, and disables unsupported previews', () => {
  const state = stage(
    user(), use('a', 'write', { file_path: './report.html' }), result('a'),
    use('b', 'bot_browser_preview_local', { path: '/work/report.html' }), result('b'),
    use('c', 'write', { file_path: 'slides.pptx' }), result('c'),
    use('d', 'read', { file_path: 'input.pdf' }), result('d'),
    row('assistant', {}, '[fabricated](preview-file://localhost/work/fabricated.pdf)'),
  );
  assert.deepEqual(state.outputs.map(a => a.target), [null, { type: 'file', value: '/work/report.html' }]);
  for (const path of ['../unsafe.txt', '.env', '/x/password.txt', 'javascript:alert(1)', '/x/safe.html?key=1', '/x/a\u202etxt']) {
    assert.equal(stage(user(), use('x', 'write', { path }), result('x')).outputs.length, 0);
  }
});

test('local file discovery and content searches have distinct activities from web research', () => {
  const state = stage(user(), use('a', 'glob'), result('a'), use('b', 'grep'), result('b'), use('c', 'web_search'));
  assert.deepEqual(state.activity.map(a => a.action), ['search', 'findText', 'findFiles']);
});

test('Artifacts under a hidden workspace root stay visible without exposing hidden descendants or sibling roots', () => {
  const cwd = '/home/test/.workspaces/reports/2';
  const path = cwd + '/proof.html';
  const outputs = (file: string) => buildWorkBotLiveStage({ ...session([
    user(), use('a', 'write', { file_path: file }), result('a'),
    use('b', 'bot_browser_preview_local', { path: file }), result('b'),
  ]), cwd }, false).outputs;
  assert.deepEqual(outputs(path).map(o => o.target), [{ type: 'file', value: path }]);
  for (const file of [cwd + '0/proof.html', cwd + '/.tmp/proof.html', cwd + '/../proof.html',
    cwd + '/.env', './.tmp/proof.html', '../proof.html', cwd + '/password.txt']) {
    assert.deepEqual(outputs(file), [], file);
  }
});

test('only explicit successful browser pages or published app receipts produce public targets', () => {
  const uri = 'metaapp://' + 'b'.repeat(64) + 'i0';
  const open = (uri: string) => stage(user(), use('a', 'bot_browser_open_uri', { uri }), result('a')).outputs;
  assert.deepEqual(open(uri)[0]?.target, { type: 'uri', value: uri });
  for (const action of [undefined, 'open', 'open_tab']) {
    const event = use('b', 'browser_open', { action, target: uri });
    assert.deepEqual(stage(user(), event, result('b')).outputs[0]?.target, { type: 'uri', value: uri });
    assert.deepEqual(stage(user(), event, result('b', 'failed', true)).outputs, []);
  }
  for (const action of ['list_tabs','get_active_tab','switch_tab','close_tab']) {
    assert.deepEqual(stage(user(), use('b', 'browser_open', { action, target: uri }), result('b')).outputs, []);
  }
  for (const bad of ['javascript:alert(1)', 'file:///x', 'https://example.org', uri + '?secret', uri + '/a', 'metaapp://short']) {
    assert.deepEqual(open(bad), []);
  }
  const publish = use('p', 'bot_browser_publish_app');
  assert.equal(stage(user(), publish, result('p', 'Publish cancelled by the user')).activity[0].outcome, 'cancelled');
  assert.deepEqual(stage(user(), publish, result('p', 'Published on-chain: ' + uri)).outputs[0]?.target, { type: 'uri', value: uri });
  assert.deepEqual(stage(user(), use('u', 'unknown'), result('u', 'Published on-chain: ' + uri)).outputs, []);
});

test('a permission belongs to its own session and overrides streaming only there', () => {
  const live = session([user(), use('a', 'write', { path: 'draft.md' })]);
  const permission = { sessionId: live.id, toolName: 'Write' };
  assert.equal(buildWorkBotLiveStage(live, true, permission).phase, 'approval');
  assert.equal(buildWorkBotLiveStage(live, true, { ...permission, sessionId: 'other' }).phase, 'working');
  assert.equal(buildWorkBotLiveStage(live, true, { ...permission, toolName: 'AskUserQuestion' }).phase, 'question');
  assert.equal(stage(user(), use('q', 'ask_user_question')).phase, 'question');
  assert.equal(stage(user(), use('q', 'ask_user_question'), result('q')).phase, 'result');
  assert.equal(stage(user(), row('assistant', { narration: true, ownerUpdateKind: 'waiting' })).phase, 'blocked');
});

test('terminal states override stale streams and retry status follows actual runtime messages', () => {
  const rows = [user(), use('a', 'Read', { file_path: '/work/a.txt' })];
  for (const status of ['stopped', 'error', 'error_retried', 'completed'] as const) {
    const terminal = buildWorkBotLiveStage(session(rows, status), true);
    assert.equal(terminal.pending, undefined);
    assert.equal(terminal.phase, status === 'stopped' ? 'stopped' : status === 'completed' ? 'incomplete' : 'failed');
  }
  assert.equal(stage(user(), row('system', { dshTurnStalled: true })).phase, 'failed');
  assert.equal(stage(user(), row('system', { sdkRuntimeStatus: 'api_retry' })).phase, 'retry');
  assert.equal(stage(user(), row('assistant', { isThinking: true })).phase, 'thinking');
  assert.equal(stage(user(), row('assistant', { isStreaming: true }, 'partial reply')).phase, 'responding');
  assert.equal(buildWorkBotLiveStage(session([user(), row('assistant', {}, 'answer')], 'completed'), false).phase, 'completed');
  assert.equal(buildWorkBotLiveStage(session([], 'idle'), false).phase, 'idle');
});

test('the current job chooses its setting without using bot names, images or stale conversations', () => {
  const jobs: [string, string][] = [
    ['frontend-design', 'engineering'], ['seedream', 'atelier'], ['seedance','film'],
    ['team-builder','exchange'], ['web-search','observatory'], ['docx','archive'],
    ['xlsx','data'], ['metabot-post-skill','network'],
  ];
  for (const [job, site] of jobs) {
    const base = session([user('seedance'), use('old','write',{path:'yesterday.mp4'}), result('old'),user(job)]);
    for (const bot of ['designer', 'engineer']) {
      const current = {...base,metabotName: bot, metabotAvatar: bot + '.png'};
      assert.equal(buildWorkBotLiveStage(current,true).site,site);
    }
  }
  const fresh = stage(user('seedream'),use('a','skill',{name:'seedream'}),result('a'),user());
  assert.equal(fresh.site,'dock');
});

test('request hints select only scenery, and tools take precedence over hints', () => {
  for (const [intent, site] of [
    ['帮我画一张太空海报','atelier'],['和另外一个 Bot 协作','exchange'],['剪辑一段视频','film'],
    ['请帮我调试这段代码','engineering'],['不要画一张海报，帮我整理报告','archive'],
    ['不要剪辑。先调研','observatory'],['Edit a video of the skyline','film'],
    ['Do not generate a video. Draw a lighthouse','atelier'],['> 剪辑一段视频','dock'],
  ]) {
    const request = row('user',{},intent);
    const hinted = stage(request);
    assert.equal(hinted.site,site,intent);
    assert.equal(hinted.phase,'working');
    assert.deepEqual(hinted.activity,[]);
    assert.deepEqual(hinted.outputs,[]);
    assert.equal(stage(request, use('a','describe_audio',{audio:'x'})).site,'audio');
  }
  assert.equal(stage(user(),row('assistant',{},'I will draw an image')).site,'dock');
});

test('the set follows the current task through common requests and native tools', () => {
  for (const [input, expected] of [
    ['按你的想法渲染成 html 给我', 'engineering'], ['做个网站', 'engineering'],
    ['画一个表格', 'data'], ['把数据制作成图表', 'data'],
    ['画图', 'atelier'], ['帮我做一张图', 'atelier'], ['做一张视频封面', 'atelier'],
    ['剪个片子', 'film'], ['先查资料', 'observatory'], ['做一期播客', 'audio'],
    ['不需要做图，只要写报告', 'archive'], ['Build a website', 'engineering'],
  ]) assert.equal(stage(row('user', {}, input)).site, expected, input);

  for (const name of ['list_online_bots','search_social_posts','read_metaweb_pin']) {
    const live = stage(user(), use('a',name));
    assert.equal(live.site,'network',name);
    assert.equal(live.activity[0].outcome,'pending');
    assert.equal(live.outputs.length,0);
  }
  assert.equal(stage(user(),use('a','multiedit',{file_path:'app.ts'})).site,'engineering');
  assert.equal(stage(user('nft-trade')).site,'network');
});

test('market reads use the lookout without exposing requests, quotes, balances or a settlement', async () => {
  const { default: WorkBotLiveStage } = await import('../src/renderer/features/botBrowser/WorkBotLiveStage');
  const query = row('user', {}, '帮我看下 MetaID 什么价格');
  assert.equal(stage(query).site, 'market');
  assert.equal(stage(row('user', {}, '这个项目什么价格')).site,'dock');
  for (const [name, action] of [
    ['wallet_token_card','tokenMarket'], ['wallet_token_quote','compareMarkets'],
    ['orderbook_depth','depth'], ['orderbook_pairs','pairs'], ['orderbook_quote','quote'],
  ]) {
    const rows = [user(), use('t',name,{token:'private-asset'})];
    const live = stage(...rows);
    assert.equal(live.site,'market');
    assert.equal(live.pending?.action,action);
    const ended = session([...rows, result('t','private-offer'), row('assistant', {}, 'private-reply')], 'completed');
    const view = renderToStaticMarkup(<WorkBotLiveStage session={ended} isStreaming={false}
      onOpenUri={() => {}} onOpenFile={() => {}} />);
    assert.match(view,/data-site="market"/);
    assert.doesNotMatch(view,/private-|已成交|交易成功|Trade executed|Using a tool|使用工具/);
    assert.deepEqual(buildWorkBotLiveStage(ended, false).outputs,[]);
  }
  assert.equal(stage(query,use('a','orderbook_take')).site,'network');
  assert.equal(stage(user(),use('a','wallet_token_buy')).site,'network');
  assert.equal(stage(query,use('a','wallet_token_card'),result('a'),user()).site,'dock');
});

test('from MetaID discovery to private dispatch without showing a recipient or implying a reply', async () => {
  const { default: WorkBotLiveStage } = await import('../src/renderer/features/botBrowser/WorkBotLiveStage');
  const find = use('f','search_metaids',{query:'private-query'});
  const check = use('c','check_peer_relationship',{peer:'private-peer'});
  const send = use('s','send_private_chat',{target:'private-peer',message:'private-message'});
  const rows = [user(),find,result('f'),check,result('c')];
  const lookup = stage(...rows);
  assert.equal(lookup.site,'network');
  assert.deepEqual(lookup.activity.map(a => a.action),['peerCheck','identitySearch']);
  const sent = [...rows,send,result('s','private-receipt'),row('assistant',{},'private-reply')];
  const pending = stage(...rows,send);
  assert.equal(pending.site,'post');
  assert.equal(pending.pending?.action,'privateMessage');
  const approval = buildWorkBotLiveStage(session([...rows,send]), true, { sessionId:'session',toolName:'send_private_chat' });
  assert.equal(approval.phase,'approval');
  assert.equal(approval.site,'post');
  const ended = session(sent,'completed');
  const view = renderToStaticMarkup(<WorkBotLiveStage session={ended} isStreaming={false}
    onOpenUri={() => {}} onOpenFile={() => {}} />);
  assert.match(view,/data-site="post"/);
  assert.match(view,/发送私信|Sending a private message/);
  assert.doesNotMatch(view,/private-|已送达|对方已读|Delivered|Using a tool|使用工具/);
  assert.deepEqual(buildWorkBotLiveStage(ended,false).outputs,[]);
  assert.equal(stage(...sent, use('next','subagent')).site,'exchange');
});

test('collaboration comes from exposed activity, without inventing another participant or result', () => {
  for(const name of ['local_worker_delegate','subagent','subagent_fork','group_chat','metatask_submit']) {
    const state = stage(user(),use('x',name,{participant:'private'}));
    assert.equal(state.site,'exchange');
    assert.equal(state.pending?.action,'collaborate');
    assert.equal(state.pending?.label,undefined);
    assert.deepEqual(state.outputs,[]);
  }
  assert.equal(stage(user(),row('system',{subagentEvent:{event:'task_progress'}})).site,'exchange');
  assert.equal(stage(user(),row('system',{isDelegationInternal:true,subagentEvent:{event:'task_started'}})).site,'dock');
});

test('supporting files and text reads do not steal a job from its studio', () => {
  const selected = user('seedance');
  const probe = use('a','read',{file_path:'prompt.md'});
  const shell = use('b','bash',{command:'ls'});
  const capture = use('c','bot_browser_screenshot',{savePath:'/work/still.png'});
  assert.equal(stage(selected,probe,result('a'),shell,result('b'),capture,result('c')).site,'film');
  const clip = use('d','grab_video_frame',{video_path:'/work/intro.mp4'});
  const running = stage(user(),clip);
  assert.equal(running.site,'film');
  assert.equal(running.pending?.label,'intro.mp4');
  const extracted = result('d','Frame extracted.\n- output: /work/intro@1s.jpg\n- size: 1 KB');
  const preview = use('e','bot_browser_preview_local',{path:'/work/intro@1s.jpg'});
  const finished = buildWorkBotLiveStage(session([user(),clip,extracted,preview,result('e')],'completed'),false);
  assert.equal(finished.site,'film');
  assert.equal(finished.phase,'completed');
  assert.deepEqual(finished.outputs.map(o=>o.label),['intro@1s.jpg']);
  const code = use('f','write',{file_path:'next.ts'});
  assert.equal(stage(selected,clip,extracted,code).site,'engineering');
});

test('a concluded turn with a failed step never asks for input or implies a clean delivery', async () => {
  const { default: WorkBotLiveStage } = await import('../src/renderer/features/botBrowser/WorkBotLiveStage');
  const messages = [
    user('frontend-design'), use('a','read',{file_path:'first.html'}), result('a','missing',true),
    use('b','write',{file_path:'second.html'}),result('b'),row('assistant',{},'reply'),
  ];
  const view = renderToStaticMarkup(<WorkBotLiveStage session={session(messages,'completed')} isStreaming={false}
    onOpenUri={() => {}} onOpenFile={() => {}} />);
  assert.match(view,/data-phase="completed"/);
  assert.match(view,/data-scene="idle"/);
  assert.match(view,/部分操作失败|Some actions failed/);
  assert.match(view,/second\.html/);
  assert.doesNotMatch(view,/data-running="true"/);
});

test('a deliverable keeps its setting through supporting files and commands', () => {
  const report = row('user', {}, '请写一份给剪辑师的审片报告，记录抽帧结果');
  assert.equal(stage(report).site,'archive');
  assert.equal(stage(row('user', {}, 'Write a screening report for the video editor')).site,'archive');
  assert.equal(stage(row('user', {}, '给剪辑师做一张视频封面')).site,'atelier');
  const footage = row('user', {}, '短片审片。请检查视频，抽帧供剪辑师看');
  const probe = use('a','media_info',{file_path:'/work/reel.mp4'});
  const check = use('b','bash',{command:'ls'});
  assert.equal(stage(footage).site,'film');
  assert.equal(stage(footage,probe).pending?.action,'probeMedia');
  assert.equal(stage(user(),probe,result('a','cannot probe',true),check).site,'film');
  assert.equal(stage(footage,probe,result('a'),check,result('b')).site,'film');
  assert.equal(stage(user(),use('p','media_info',{file_path:'demo.wav'}),check).site,'audio');

  const board = row('user', {}, '请做成一个离线 HTML 余位看板。先修正登记表，再做网页');
  const table = use('c','write',{file_path:'/work/inputs.csv'});
  const page = use('h','write',{file_path:'/work/page.html'});
  const retry = use('r','write',{file_path:'/work/inputs.csv'});
  const preview = use('p','bot_browser_preview_local',{path:'/work/page.html'});
  const steps = [board,table,result('c','read first',true),page,result('h'),retry,result('r'),preview,result('p')];
  for (let n=1;n<=steps.length;n++) assert.equal(stage(...steps.slice(0,n)).site,'engineering','step '+n);
  assert.equal(stage(...steps,use('v','grab_video_frame',{video_path:'/work/reel.mp4'})).site,'film');
  assert.equal(stage(user(),table).site,'data');
  assert.equal(stage(board,table,result('c'),row('user',{},'请统计报名人数')).site,'data');
});

test('a background preview failure keeps the confirmed page first without inventing a pending decision', async () => {
  const { default: WorkBotLiveStage } = await import('../src/renderer/features/botBrowser/WorkBotLiveStage');
  const error = 'Failed to preview private file: The matching BotWorks session is not visible. Open its Bot Browser to continue.';
  const page = { path: '/work/schedule.html' };
  const rows = [
    row('user',{},'做个离线 HTML 页面'), use('a','write',page), result('a'),
    use('b','write',{path:'events.csv'}), result('b','must read first',true),
    use('c','write',{path:'events.csv'}), result('c'),
    use('d','bot_browser_preview_local',page), result('d',error,true),
    use('e','bot_browser_preview_local',page), result('e',error,true), row('assistant',{},'check preview'),
  ];
  const show = (messages:CoworkMessage[]) => renderToStaticMarkup(
    <WorkBotLiveStage session={session(messages,'completed')} isStreaming={false}
      onOpenUri={() => {}} onOpenFile={() => {}} />);
  const stage = buildWorkBotLiveStage(session(rows,'completed'),false);
  assert.equal(stage.phase,'completed');
  assert.equal(stage.pending,undefined);
  assert.equal(stage.site,'engineering');
  assert.equal(stage.previewIssue,'linked');
  assert.deepEqual(stage.outputs.map(v=>v.label),['schedule.html','events.csv']);
  assert.equal(stage.activity.filter(a=>a.recovered).length,1);
  const html=show(rows);
  assert.match(html,/本轮结束，预览未完成|Preview unfinished/);
  assert.match(html,/未在前台|not in the foreground/);
  assert.match(html,/打开 schedule.html|Open schedule.html/);
  assert.doesNotMatch(html,/private file|data-scene="waiting"|matching BotWorks/);
  // A successful edit of a different block must not clear a failed edit, or
  // let a foreground-only explanation hide the failure.
  const mixed = [...rows, use('g','edit',page),result('g','missing block',true),use('h','edit',page),result('h')];
  assert.match(show(mixed),/部分操作失败|Some actions failed/);
  const retried = [...rows,use('f','bot_browser_preview_local',page),result('f')];
  const after = buildWorkBotLiveStage(session(retried,'completed'),false);
  assert.equal(after.previewIssue,null);
  assert.equal(after.activity.filter(a=>a.recovered).length,3);
  assert.match(show(retried),/data-scene="done"/);
  const mismatched = [user(),use('a','write',{path:'/work/other/schedule.html'}),result('a'),
    use('b','bot_browser_preview_local',page),result('b',error,true),row('assistant',{},'reply')];
  assert.equal(buildWorkBotLiveStage(session(mismatched,'completed'),false).previewIssue,'unlinked');
  assert.equal(buildWorkBotLiveStage(session([user(),use('a','write',page),result('a',error,true)],'completed'),false).previewIssue,null);
  assert.equal(buildWorkBotLiveStage(session([...rows,user()]),false).previewIssue,null);
});

test('interacting with a preview is distinct from coding, tab management, or just opening a page', async () => {
  const { default: WorkBotLiveStage } = await import('../src/renderer/features/botBrowser/WorkBotLiveStage');
  const action = (id:string, name:string) => use(id, 'bot_browser_act', { action:name, selector:'#private-select' });
  const start = [row('user', {}, '调试我刚做的离线网页'), use('a','bot_browser_preview_local',{path:'checkin.html'}), result('a')];
  assert.equal(stage(...start).site, 'engineering');
  assert.equal(stage(...start,use('tab','bot_browser_tabs',{action:'list'})).site,'engineering');
  assert.equal(stage(...start,action('b','read')).site,'interaction');
  const steps = [...start, ...['read','click','read','click','read'].flatMap((name, i) => [
    action(String(i),name), result(String(i),'private page content'),
  ])];
  const checked = stage(...steps);
  assert.equal(checked.site,'interaction');
  assert.deepEqual(checked.activity.map(r=>r.action), ['readPreview','clickPreview','readPreview','clickPreview','readPreview','preview']);
  assert.deepEqual(checked.outputs.map(r=>r.label), ['checkin.html']);
  assert.equal(stage(...steps,action('s','state')).pending?.action,'playbackState');
  assert.equal(stage(...steps,use('c','bot_browser_read_page')).site,'interaction');
  assert.equal(stage(...steps,use('w','write',{path:'fixed.html'})).site,'engineering');
  assert.equal(stage(...steps,user()).site,'dock');
  assert.equal(stage(user(),action('x','unknown')).pending?.action,'browse');
  const show = (rows:CoworkMessage[],status:CoworkSession['status']='completed') => renderToStaticMarkup(
    <WorkBotLiveStage session={session(rows,status)} isStreaming={status==='running'}
      onOpenFile={() => {}} onOpenUri={() => {}} />);
  const html = show(steps);
  assert.match(html,/交互实验室|Interaction lab/);
  assert.match(html,/点击页面控件|Clicking a control/);
  assert.match(html,/读取预览内容|Reading the preview/);
  assert.doesNotMatch(html,/private-select|private page content/);
  assert.match(show([...start,action('c','click')],'running'),/data-scene="verify"/);
  assert.match(show([...start,action('r','read')],'running'),/data-scene="read"/);
  assert.match(show([...start,action('f','click'),result('f','missing',true)]),/部分操作失败|Some actions failed/);
});

test('the compact preview reports only confirmed interactions from this turn without mounting a second canvas', async () => {
  const { WorkBotBrowserActivity } = await import('../src/renderer/features/botBrowser/WorkBotLiveStage');
  const render = (rows:CoworkMessage[]) => renderToStaticMarkup(
    <WorkBotBrowserActivity session={session(rows)} isStreaming />);
  const act = (id:string, action:string) => use(id,'bot_browser_act',{action,selector:'private-page-selector'});
  const open = [user(), use('p','bot_browser_preview_local',{path:'report.html'}),result('p')];
  assert.equal(render(open),'');
  const rows = [...open, ...['read','click','read','click','read'].flatMap((op,i) => [
    act(String(i),op), result(String(i),'private page text'),
  ])];
  const receipt = render(rows);
  assert.match(receipt,/读取 3 次|Reads 3/);
  assert.match(receipt,/点击 2 次|Clicks 2/);
  assert.doesNotMatch(receipt,/canvas|selector|private|report.html|id="|role="status"/);
  assert.equal(render([...rows,user()]),'');
  assert.equal(render([user(),row('assistant',{},'clicked a button')]),'');
  assert.match(render([...open,act('x','read')]),/读取预览内容|Reading the preview/);
  const failed = render([...open,act('a','click'),result('a','private failure text',true)]);
  assert.match(failed,/失败 1 次|Failed 1/);
  assert.doesNotMatch(failed,/点击 1 次|Clicks 1|private/);
  assert.match(render([...open,act('s','state'),result('s')]),/检查播放 1 次|Playback checks 1/);
});

test('repeated video frame actions display the requested offset without changing file targets', () => {
  const grab = (id: string, time: unknown) =>
    use(id, 'grab_video_frame', {video_path:'/work/reel.mp4', time_seconds: time});
  const steps = [user(), ...[1,4,7].flatMap(time => [
    grab(String(time), time), result(String(time), 'Frame extracted.\n- output: /work/reel@' + time + '_0s.jpg'),
  ])];
  const turn = stage(...steps);
  assert.deepEqual(turn.activity.map(row => row.label), ['00:07 · reel.mp4','00:04 · reel.mp4','00:01 · reel.mp4']);
  assert.deepEqual(turn.outputs.map(item => item.label), ['reel@7_0s.jpg','reel@4_0s.jpg','reel@1_0s.jpg']);
  assert.equal(stage(user(),grab('g',0)).pending?.label, '00:00 · reel.mp4');
  assert.equal(stage(user(),grab('g',3723.25)).pending?.label, '1:02:03.25 · reel.mp4');
  for (const value of [undefined, 'secret', -5, NaN, Infinity]) {
    assert.equal(stage(user(),grab('g',value)).pending?.label, 'reel.mp4');
  }
  assert.equal(stage(user(),use('o','grab_video_frame',{video_path:'/work/.hidden/raw.mp4',time_seconds:4})).pending?.label, undefined);
});

test('the first operation keeps the worksite in place and elapsed time follows this turn only', async t => {
  const { default: WorkBotLiveStage } = await import('../src/renderer/features/botBrowser/WorkBotLiveStage');
  const now = 1_800_000_042_000;
  t.mock.method(Date, 'now', () => now);
  const recent = { ...user(), timestamp: now - 3_000 };
  const prior = { ...user(), timestamp: now - 5_000_000 };
  const current = { ...user(), timestamp: now - 128_600 };
  const messages = [prior, current, row('assistant', { isThinking: true })];
  const show = (rows: CoworkMessage[], status: CoworkSession['status'] = 'running') => renderToStaticMarkup(
    <WorkBotLiveStage session={session(rows,status)} isStreaming={status === 'running'}
      onOpenFile={() => {}} onOpenUri={() => {}} />);
  const reading = [...messages, use('s','read',{path: 'events.csv'})];
  for (const rows of [messages, reading, [...reading, row('user', { submissionMode:'steer' })]]) {
    assert.match(show(rows), /data-quiet="false"/);
    assert.match(show(rows), /role="timer"[^>]*>2:08</);
  }
  assert.match(show([], 'idle'), /data-quiet="true"/);
  assert.doesNotMatch(show([prior,recent]), /role="timer"/);
  assert.doesNotMatch(show(messages.slice(-1)), /role="timer"/);
  assert.doesNotMatch(show([...messages, use('q','ask_user_question')]), /role="timer"/);
  assert.doesNotMatch(show([...messages, row('assistant',{},'ok')],'completed'), /role="timer"/);
  assert.doesNotMatch(show(messages, 'stopped'), /role="timer"/);
  assert.doesNotMatch(show([{ ...current, timestamp: NaN }]), /role="timer"/);
});

test('the localized surface displays only safe evidence and uses real actions for previewable outputs', async () => {
  const { default: WorkBotLiveStage } = await import('../src/renderer/features/botBrowser/WorkBotLiveStage');
  const original = i18nService.getLanguage();
  const rows = [
    user('pdf'), use('x', 'bash', { command: 'echo private' }), result('x', 'private stdout'),
    use('y', 'private-tool', { query: 'private query' }), result('y', 'private error', true),
    use('z', 'Write', { file_path: '/private/report.pdf', content: 'private content' }), result('z'),
    use('o', 'write', { file_path: 'deck.pptx' }), result('o'), row('assistant', {}, 'private answer'),
  ];
  try {
    for (const language of ['en', 'zh'] as const) {
      i18nService.setLanguage(language, { persist: false });
      const html = renderToStaticMarkup(<WorkBotLiveStage session={session(rows, 'completed')} isStreaming={false}
        onOpenUri={() => {}} onOpenFile={() => {}} zoom={1.1} />);
      assert.match(html, /data-phase="completed"/);
      assert.ok(html.includes(language === 'zh' ? '打开 report.pdf' : 'Open report.pdf'));
      assert.ok(html.includes(language === 'zh' ? '暂不支持预览' : 'No preview'));
      assert.doesNotMatch(html, /private|stale-session-skill|echo|\/work\//i);
      assert.equal(html.match(/<button/g)?.length, 1);
    }
  } finally {
    i18nService.setLanguage(original, { persist: false });
  }
});
