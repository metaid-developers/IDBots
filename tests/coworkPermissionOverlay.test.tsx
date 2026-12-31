import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import coworkReducer, {
  enqueuePendingPermission,
  dequeuePendingPermission,
  setStageInteractionPresented,
  setSessions,
  setCurrentSession,
} from '../src/renderer/store/slices/coworkSlice';
import CoworkQuestionDialog from '../src/renderer/components/cowork/CoworkQuestionDialog';
import CoworkPermissionOverlay, {
  buildAllowResult, PermissionOverlayContent, permissionsForOverlay,
} from '../src/renderer/components/cowork/CoworkPermissionOverlay';
import { visibleStudioApprovalSession } from '../src/renderer/components/cowork/OrderbookApprovalCard';
import { studioOrderbookApproval } from '../src/renderer/components/cowork/orderbookApproval';
import { i18nService } from '../src/renderer/services/i18n';

/**
 * The global permission overlay is the answer to "owner confirmation dialog
 * invisible": prompts raised by sessions that are not the currently open chat
 * (background, IM-automation, hidden_from_session_list sessions) must render
 * somewhere answerable instead of silently burning the 60s watchdog.
 */

const permission = (overrides: Record<string, unknown> = {}) => ({
  sessionId: 'sess-hidden-1',
  toolName: 'Bash',
  toolInput: { command: 'npm install --save lodash', description: 'Install dependency' },
  requestId: 'req-1',
  toolUseId: null,
  ...overrides,
});

const sessionSummary = (overrides: Record<string, unknown> = {}) => ({
  id: 'sess-hidden-1',
  title: 'Deploy the staging bot',
  status: 'running' as const,
  pinned: false,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

function renderOverlay(
  permissions: Array<Record<string, unknown>>,
  inlineSessionId: string | null,
  sessions: Array<Record<string, unknown>> = [],
  currentSession: Record<string, unknown> | null = null,
  managed = false,
) {
  const store = configureStore({ reducer: { cowork: coworkReducer } });
  if (sessions.length > 0) {
    store.dispatch(setSessions(sessions as never));
  }
  if (currentSession) {
    store.dispatch(setCurrentSession(currentSession as never));
  }
  permissions.forEach((entry) => store.dispatch(enqueuePendingPermission(entry as never)));
  return renderToStaticMarkup(
    <Provider store={store as never}>
      <CoworkPermissionOverlay inlineSessionId={inlineSessionId}
        processLabel={id => id === 'sess-hidden-1' ? 'Twin · Community shift' : null}
        onOpenProcess={managed ? () => {} : undefined} onOpenStudio={managed ? () => {} : undefined} />
    </Provider>,
  );
}

test('a hidden supervisor can be inspected and answered without exposing a BotWorks transcript', () => {
  const command = 'python3 check.py ' + 'a'.repeat(200) + ' report.md';
  const gate = permission({
    permissionSurface: 'process', toolName: 'AskUserQuestion', timeoutDefault: 'allow',
    toolInput: {
      questions: [{ question: 'Inspect this action', options: [{label:'Allow this operation'}, {label:'Deny this operation'}] }],
      context: { requestedToolName: 'bash', requestedToolInput: { command }, destructive: true },
    },
  });
  // The hidden transcript has no sidebar summary, including after a reload.
  const html = renderOverlay([gate], null, [], null, true);
  assert.match(html, /data-permission-surface="process"/);
  assert.ok(html.includes(i18nService.t('coworkProcessPermissionTitle')));
  assert.ok(html.includes('Twin · Community shift'));
  assert.ok(html.includes(i18nService.t('coworkPermissionOpenProcess')));
  assert.ok(!html.includes(i18nService.t('coworkGlobalPermissionOpenSession')));
  assert.ok(html.includes(command), 'the complete host-supplied command can be reviewed in place');
  assert.ok(html.includes(i18nService.t('coworkApprovalAllowDelete')));
  assert.ok(html.includes(i18nService.t('coworkDeny')));
  assert.deepEqual(buildAllowResult(gate as never), buildAllowResult({...gate, permissionSurface: undefined} as never));
});

test('use the owning surface without inferring it from a title or tool payload', () => {
  const render = (overrides: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    renderOverlay([permission(extra)], null, [sessionSummary(overrides)], null, true);
  assert.match(render({autoOrigin:'orchestration'}), /data-permission-surface="process"/);
  assert.match(render({autoOrigin:'longterm'}), /data-permission-surface="process"/);
  assert.match(render({sessionType:'browser'}), /data-permission-surface="studio"/);
  for (const session of [
    {title:'[督办] weekly', sessionType:'standard'}, {sessionType:'a2a'},
    {imChannel:'qq',autoOrigin:'orchestration'}, {autoOrigin:'schedule',foldOverride:'out'},
    {autoOrigin:'orchestration',followUpState:'pending',followUpSource:'manual'},
  ]) {
    const html = render(session,{toolInput:{permissionSurface:'process',command:'pwd'}});
    assert.ok(html.includes(i18nService.t('coworkGlobalPermissionOpenSession')));
    assert.doesNotMatch(html, /data-permission-surface="(process|studio)"/);
  }
});

test('overlay renders nothing when no permission is pending', () => {
  assert.equal(renderOverlay([], 'sess-current'), '');
});

test('a kept-alive Studio gives its trade reminder back to the corner while a catalog is open', () => {
  const trade = permission({
    requestId: 'trade-hidden', toolName: 'AskUserQuestion',
    toolInput: { context: { requestedToolName: 'orderbook_take' } },
  });
  const pending = [trade];
  const visible = { isBrowserPaneVisible: true, isSidebarCollapsed: false, isOverlayActive: false };
  function seats(view: typeof visible) {
    const sessionId = visibleStudioApprovalSession(trade.sessionId, view);
    const inline = studioOrderbookApproval(pending, sessionId, false);
    const corner = permissionsForOverlay(pending, null, new Map(), null, null, new Set(), inline?.requestId ?? null);
    return { inline: inline?.requestId, corner: corner.map(item => item.requestId) };
  }
  const cornerOnly = { inline: undefined, corner: [trade.requestId] };
  assert.deepEqual(seats(visible), { inline: trade.requestId, corner: [] });
  assert.deepEqual(seats({ ...visible, isBrowserPaneVisible: false }), cornerOnly);
  assert.deepEqual(seats({ ...visible, isSidebarCollapsed: true }), cornerOnly);
  assert.deepEqual(seats({ ...visible, isOverlayActive: true }), cornerOnly);
});

test('overlay renders the prompt of a background session with its title and tool input', () => {
  const markup = renderOverlay(
    [permission()],
    'sess-current',
    [sessionSummary()],
  );

  assert.ok(markup.includes('data-cowork-permission-overlay="true"'), 'overlay container rendered');
  assert.ok(markup.includes(i18nService.t('coworkGlobalPermissionTitle')), 'fixed title rendered');
  assert.ok(markup.includes('Deploy the staging bot'), 'owning session title rendered');
  assert.ok(markup.includes('Bash'), 'requested tool name rendered');
  assert.ok(markup.includes(i18nService.t('coworkGlobalPermissionOpenSession')), 'open-session action rendered');

  // Since 8b41467e the compact overlay renders the tool name as the summary;
  // only AskUserQuestion prompts surface their tool input (first question).
  const askMarkup = renderOverlay(
    [permission({ toolName: 'AskUserQuestion', toolInput: { questions: [{ question: 'npm install --save lodash?' }] } })],
    'sess-current',
    [sessionSummary()],
  );
  assert.ok(askMarkup.includes('npm install --save lodash?'), 'tool input summary rendered');
});

test('overlay skips the prompt already rendered inline for the open chat', () => {
  const markup = renderOverlay(
    [permission({ sessionId: 'sess-open', requestId: 'req-open' })],
    'sess-open',
  );
  assert.equal(markup, '');
});

test('overlay keeps covering the open session when it is an A2A conversation (no inline seat)', () => {
  const markup = renderOverlay(
    [permission({ sessionId: 'sess-a2a', requestId: 'req-a2a' })],
    'sess-a2a',
    [sessionSummary({ id: 'sess-a2a', sessionType: 'a2a' })],
  );

  assert.ok(markup.includes('data-cowork-permission-overlay="true"'), 'A2A prompt stays answerable in the overlay');
  assert.ok(markup.includes('npm install --save lodash'), 'A2A prompt summary rendered');
});

test('overlay renders inline allow and deny actions', () => {
  const markup = renderOverlay(
    [permission()],
    'sess-current',
    [sessionSummary()],
  );

  assert.ok(markup.includes(i18nService.t('coworkDeny')), 'deny action rendered');
  assert.ok(markup.includes(i18nService.t('coworkApprovalAllowOnce')), 'allow-once action rendered for a plain tool prompt');
});

test('overlay renders the destructive allow label for safety approvals', () => {
  const safetyPermission = permission({
    toolName: 'AskUserQuestion',
    toolInput: {
      questions: [
        {
          header: '安全确认',
          question: '工具 "bash" 将执行删除操作。是否允许本次操作？',
          options: [
            { label: '允许本次操作', description: '仅允许当前这一次操作继续执行。' },
            { label: '拒绝本次操作', description: '拒绝当前操作。' },
          ],
        },
      ],
      answers: {},
      // buildSafetyQuestionInput stamps destructive for delete-class gates
      // (isDeleteOperation) — the only safety approvals that may render the
      // red "允许删除" chrome.
      context: { requestedToolName: 'bash', requestedToolInput: { command: 'rm -rf ./dist' }, destructive: true },
    },
  });
  const markup = renderOverlay([safetyPermission], 'sess-current', [sessionSummary()]);

  assert.ok(markup.includes(i18nService.t('coworkApprovalAllowDelete')), 'destructive allow action rendered');
  assert.ok(markup.includes(i18nService.t('coworkDeny')), 'deny action rendered');
});

/**
 * 2026-11-13 aaee4df7 incident: the chain-upload gate asked "…是否允许本次上
 * 传？" but the overlay's allow button read "允许删除" for every safety
 * approval. Non-destructive safety approvals (upload/transfer/install/
 * location) must keep the plain allow-once look; only host-stamped
 * destructive gates take the red chrome.
 */
test('overlay keeps the plain allow-once label for non-destructive safety approvals', () => {
  const uploadGatePermission = permission({
    toolName: 'AskUserQuestion',
    toolInput: {
      questions: [
        {
          header: '安全确认',
          question: 'Agent 将把工作区之外的以下文件上传上链公开发布（不可撤销）：\n- /tmp/video.mp4\n是否允许本次上传？',
          options: [
            { label: '允许本次操作', description: '仅允许当前这一次操作继续执行。' },
            { label: '拒绝本次操作', description: '拒绝当前操作。' },
          ],
        },
      ],
      answers: {},
      context: {
        requestedToolName: 'upload_file',
        requestedToolInput: { files: ['/tmp/video.mp4'] },
        destructive: false,
      },
    },
  });
  const markup = renderOverlay([uploadGatePermission], 'sess-current', [sessionSummary()]);

  assert.ok(markup.includes('是否允许本次上传'), 'the real gate question is the visible summary');
  assert.ok(markup.includes(i18nService.t('coworkApprovalAllowOnce')), 'non-destructive allow stays allow-once');
  assert.ok(!markup.includes(i18nService.t('coworkApprovalAllowDelete')), 'no delete label on an upload approval');
  // The red destructive allow chrome is reserved for delete-class gates.
  const allowLabel = i18nService.t('coworkApprovalAllowOnce');
  const allowIndex = markup.indexOf(allowLabel);
  const allowButtonMarkup = markup.slice(markup.lastIndexOf('<button', allowIndex), allowIndex);
  assert.ok(!allowButtonMarkup.includes('bg-red-600'), 'non-destructive allow is not styled as the destructive red button');
});

test('overlay skips the open chat composer seat and still shows a later prompt for that chat', () => {
  const markup = renderOverlay(
    [
      permission({ sessionId: 'sess-open', requestId: 'req-open', toolName: 'Read' }),
      permission({ sessionId: 'sess-open', requestId: 'req-open-2', toolName: 'Write', toolInput: { file_path: 'later-card.txt' } }),
    ],
    'sess-open',
    [sessionSummary({ id: 'sess-open', sessionType: 'standard', title: 'Open chat' })],
  );

  assert.ok(!markup.includes('>Read<') && !markup.includes('Read:'), 'composer seat is not duplicated');
  assert.ok(!markup.includes('Read'), 'the first open-chat prompt stays in the composer');
  assert.ok(markup.includes('later-card.txt'), 'a later prompt for the open chat still reaches the corner');
});

test('overlay shows every uncovered prompt, top to bottom, instead of keeping only the first', () => {
  const markup = renderOverlay(
    [
      permission({ sessionId: 'sess-hidden-1', requestId: 'req-a', toolName: 'Write' }),
      permission({ sessionId: 'sess-hidden-2', requestId: 'req-b', toolName: 'Bash', toolInput: { command: 'echo second-card' } }),
    ],
    'sess-open',
    [
      sessionSummary({ id: 'sess-hidden-1', title: 'First background' }),
      sessionSummary({ id: 'sess-hidden-2', title: 'Second background' }),
    ],
  );

  assert.ok(markup.includes('Write'), 'first uncovered prompt rendered');
  assert.ok(markup.includes('echo second-card'), 'second uncovered prompt rendered beside it');
  assert.ok(markup.includes('First background') && markup.includes('Second background'), 'each card keeps its session title');
});

/**
 * Real-device regression (2026-10-30 S6 final verification): the A2A friend
 * invite's owner authorization must render in the global overlay while the
 * owner is watching that exact A2A conversation. The prompt carries the
 * payload requestSuspendedApproval builds (AskUserQuestion + safety-style
 * options + context) for a session the owner has open.
 */
const friendInvitePermission = () => permission({
  sessionId: 'sess-a2a-invite',
  requestId: 'req-invite-1',
  toolName: 'AskUserQuestion',
  toolInput: {
    questions: [
      {
        header: '好友确认',
        question: '机器人「瑞幸店员」请求与「AI_Sunny」互加好友：授权后将用该机器人的钱包写链 /follow（contentBody=对方 GlobalMetaID，链上公开且不可撤销）。是否授权？',
        options: [
          { label: '允许本次操作', description: '仅允许当前这一次操作继续执行。' },
          { label: '拒绝本次操作', description: '拒绝当前操作，保持安全边界。' },
        ],
      },
    ],
    answers: {},
    context: { action: 'invite', peerGlobalMetaId: 'idq1peer', peerName: 'AI_Sunny', metabotId: 31 },
  },
});

test('A2A friend-invite approval leaves the overlay while that A2A chat is the open session', () => {
  const markup = renderOverlay(
    [friendInvitePermission()],
    'sess-a2a-invite',
    [sessionSummary({ id: 'sess-a2a-invite', sessionType: 'a2a', title: 'AI_Sunny' })],
  );

  assert.equal(markup, '', 'the open A2A chat seats the invite at the bottom, not in the corner');
});

test('A2A friend-invite approval stays in the overlay when another chat is open', () => {
  const markup = renderOverlay(
    [friendInvitePermission()],
    'sess-other',
    [
      sessionSummary({ id: 'sess-a2a-invite', sessionType: 'a2a', title: 'AI_Sunny' }),
      sessionSummary({ id: 'sess-other', title: 'Other chat' }),
    ],
  );

  assert.ok(markup.includes('data-cowork-permission-overlay="true"'), 'invite overlay rendered away from its conversation');
  assert.ok(markup.includes('互加好友'), 'invite question rendered as the summary');
  assert.ok(markup.includes(i18nService.t('coworkApprovalAllowOnce')), 'plain allow-once action rendered');
  assert.ok(markup.includes(i18nService.t('coworkDeny')), 'deny action rendered');
});

test('A2A invite approval leaves the overlay when currentSession identifies the open A2A chat', () => {
  // List-reload gap: the open A2A chat is missing from state.cowork.sessions
  // but is loaded as currentSession. The bottom bar is the seat, so the
  // corner must not also render the same invite.
  const markup = renderOverlay(
    [friendInvitePermission()],
    'sess-a2a-invite',
    [],
    sessionSummary({ id: 'sess-a2a-invite', sessionType: 'a2a', title: 'AI_Sunny' }),
  );

  assert.equal(markup, '', 'currentSession fallback still recognizes the in-conversation seat');
});

/**
 * S6 final-verification defect #4 (deny-arm visibility): the real device
 * found no CLEARLY visible deny entry on the friend authorization card,
 * leaving the reject branch untestable. The friend card must render an
 * unmistakable side-by-side 允许/拒绝 pair — its own header as the title and
 * an explicitly red-styled deny — while generic prompts keep their original
 * subtle styling byte-for-byte.
 */
test('friend-action card: clear side-by-side allow/deny pair, header title, explicit deny styling', () => {
  const markup = renderOverlay(
    [friendInvitePermission()],
    'sess-other',
    [sessionSummary({ id: 'sess-a2a-invite', sessionType: 'a2a', title: 'AI_Sunny' })],
  );

  assert.ok(markup.includes('data-friend-action-card="invite"'), 'friend card is marked for styling');
  assert.ok(markup.includes('好友确认'), 'friend card title renders the question header, not the generic title');
  assert.ok(!markup.includes(i18nService.t('coworkGlobalPermissionTitle')), 'generic title is replaced on the friend card');
  // Both actions visible side by side in the same action row.
  const denyLabel = i18nService.t('coworkDeny');
  const allowLabel = i18nService.t('coworkApprovalAllowOnce');
  assert.ok(markup.includes(denyLabel), 'deny action rendered');
  assert.ok(markup.includes(allowLabel), 'allow action rendered');
  const actionRowStart = markup.indexOf('data-friend-action-card="invite"');
  const denyIndex = markup.indexOf(denyLabel, actionRowStart);
  const allowIndex = markup.indexOf(allowLabel, actionRowStart);
  assert.ok(denyIndex > actionRowStart && allowIndex > denyIndex, 'deny and allow sit side by side inside the friend action row');
  // The deny arm must be visible WITHOUT hover: explicit red border+text.
  const denyButtonStart = markup.lastIndexOf('<button', denyIndex);
  const denyButtonMarkup = markup.slice(denyButtonStart, denyIndex);
  assert.ok(denyButtonMarkup.includes('border-red-300'), 'deny carries a visible red border');
  assert.ok(denyButtonMarkup.includes('text-red-600'), 'deny carries visible red text');
  assert.ok(denyButtonMarkup.includes('font-semibold'), 'deny is bolded for prominence');
});

test('generic prompts keep the original subtle deny styling and generic title', () => {
  const markup = renderOverlay(
    [permission()],
    'sess-current',
    [sessionSummary()],
  );

  assert.ok(!markup.includes('data-friend-action-card='), 'generic prompt is not marked as a friend card');
  assert.ok(markup.includes(i18nService.t('coworkGlobalPermissionTitle')), 'generic title kept');
  const denyLabel = i18nService.t('coworkDeny');
  const denyIndex = markup.indexOf(denyLabel);
  const denyButtonMarkup = markup.slice(markup.lastIndexOf('<button', denyIndex), denyIndex);
  assert.ok(denyButtonMarkup.includes('border-claude-border'), 'generic deny keeps the subtle outline');
  assert.ok(!denyButtonMarkup.includes('border-red-300'), 'generic deny does not take the friend-card red styling');
});


const genericA2AApproval = () => permission({
  sessionId: 'sess-a2a-payment',
  requestId: 'req-payment-1',
  toolName: 'AskUserQuestion',
  toolInput: {
    questions: [{
      header: 'Transfer 10 SPACE',
      question: 'Send exactly 10 SPACE to Peer Bot. The transaction is public and irreversible.',
      options: [
        { label: '允许本次操作', description: '仅允许当前这一次操作继续执行。' },
        { label: '拒绝本次操作', description: '拒绝当前操作，保持安全边界。' },
      ],
    }],
    answers: {},
    context: { a2aApproval: true, category: 'payment', title: 'Transfer 10 SPACE' },
  },
});

test('generic A2A approval uses the bottom seat while its chat is open', () => {
  const markup = renderOverlay(
    [genericA2AApproval()],
    'sess-a2a-payment',
    [sessionSummary({ id: 'sess-a2a-payment', sessionType: 'a2a', title: 'Peer Bot' })],
  );
  assert.equal(markup, '');
});

test('generic A2A approval keeps jump, allow and deny actions in the corner away from its chat', () => {
  const markup = renderOverlay(
    [genericA2AApproval()],
    'sess-other',
    [
      sessionSummary({ id: 'sess-a2a-payment', sessionType: 'a2a', title: 'Peer Bot' }),
      sessionSummary({ id: 'sess-other', title: 'Other chat' }),
    ],
  );
  assert.ok(markup.includes('data-a2a-approval-card="payment"'));
  assert.ok(markup.includes('Transfer 10 SPACE'));
  assert.ok(markup.includes('public and irreversible'));
  assert.ok(markup.includes(i18nService.t('coworkGlobalPermissionOpenSession')));
  assert.ok(markup.includes(i18nService.t('coworkApprovalAllowOnce')));
  assert.ok(markup.includes(i18nService.t('coworkDeny')));
  assert.ok(markup.includes('border-red-300'));
});

test('background questions have no implicit answer even in hidden, queued and A2A sessions', () => {
  const ask = permission({
    toolName: 'AskUserQuestion',
    toolInput: { questions: [
      { question: 'Which color?', options: ['Red', 'Blue'] },
      { question: 'Which sizes?', multiSelect: true, options: ['S', 'M'] },
      { question: 'Anything else?' },
    ] },
  });
  assert.equal(buildAllowResult(ask), null);
  for (const markup of [
    renderOverlay([ask], null),
    renderOverlay([permission({ requestId: 'earlier' }), ask], ask.sessionId),
    renderOverlay([ask], ask.sessionId, [sessionSummary({ sessionType: 'a2a' })]),
  ]) {
    assert.ok(markup.includes(i18nService.t('coworkQuestionViewAndAnswer')));
    assert.ok(markup.includes(i18nService.t('coworkDeny')));
    assert.ok(!markup.includes(i18nService.t('coworkApprovalAllowOnce')));
    assert.match(markup, /aria-haspopup="dialog"/);
  }
  const wizard = renderToStaticMarkup(<CoworkQuestionDialog permission={ask} sessionTitle={null} onClose={() => {}} />);
  assert.match(wizard, /Which color\?/);
  assert.match(wizard, /1 \/ 3/);
  assert.equal(wizard.match(/aria-checked="false"/g)?.length, 2);
  assert.doesNotMatch(wizard, /aria-checked="true"/);
  assert.match(wizard, /<button[^>]*disabled=""[^>]*>[^<]+<\/button><\/div><\/section>/);
});

test('an open question stays mounted when the composer or stage takes its card', () => {
  const store = configureStore({ reducer: { cowork: coworkReducer } });
  const ask = permission({
    toolName: 'AskUserQuestion', toolInput: { questions: [{ question: 'Which date?' }] },
  });
  const render = (stage = false) => renderToStaticMarkup(
    <Provider store={store as never}>
      <PermissionOverlayContent
        inlineSessionId={stage ? null : ask.sessionId}
        stageSessionId={stage ? ask.sessionId : null}
        answerId={ask.requestId}
        setAnswerId={() => {}}
      />
    </Provider>,
  );
  store.dispatch(enqueuePendingPermission(permission({ requestId: 'earlier' }) as never));
  store.dispatch(enqueuePendingPermission(ask as never));
  const dialog = render().match(/<dialog[\s\S]*?<\/dialog>/)?.[0];
  assert.ok(dialog?.includes('Which date?'));
  store.dispatch(dequeuePendingPermission({ requestId: 'earlier' }));
  for (const stage of [false, true]) {
    if (stage) store.dispatch(setStageInteractionPresented({ requestId: ask.requestId, presented: true }));
    const markup = render(stage);
    assert.ok(markup.includes(dialog), 'dialog survives an empty corner');
    assert.doesNotMatch(markup, /data-cowork-permission-card=/);
  }
  store.dispatch(dequeuePendingPermission({ requestId: ask.requestId }));
  assert.equal(render(), '', 'resolution closes the dialog');
});

test('free text and malformed asks cannot be approved by opening their dialog', () => {
  for (const questions of [[{ question: 'Enter a name' }], []]) {
    const ask = permission({ toolName: 'AskUserQuestion', toolInput: { questions } });
    assert.equal(buildAllowResult(ask), null);
    const dialog = renderToStaticMarkup(<CoworkQuestionDialog permission={ask} sessionTitle="Work" onClose={() => {}} />);
    assert.ok(!dialog.includes(i18nService.t('coworkApprovalAllowOnce')));
    if (questions.length) {
      assert.ok(dialog.includes(i18nService.t('coworkQuestionWizardOtherPlaceholder')));
      assert.match(dialog, /<button[^>]*disabled=""[^>]*>[^<]+<\/button><\/div><\/section>/);
    } else {
      assert.ok(dialog.includes(i18nService.t('coworkApprovalUnavailableBody')));
      assert.ok(dialog.includes(i18nService.t('coworkDeny')));
    }
  }
});

test('approval buttons require a recognized host confirmation and never use option order', () => {
  const make = (context: Record<string, unknown>, options: string[]) => permission({
    toolName: 'AskUserQuestion', toolInput: { context, questions: [{ question: 'Confirm?', options }] },
  });
  const options = ['Deny this operation', 'Allow this operation'];
  const context = { requestedToolName: 'upload_file', requestedToolInput: {} };
  assert.equal(buildAllowResult(make({}, options)), null);
  assert.equal(buildAllowResult(make(context, ['A', 'B'])), null);
  assert.equal(buildAllowResult(make({ ...context, requestedToolName: 'orderbook_take' }, options)), null);
  const gate = make(context, options);
  assert.deepEqual(buildAllowResult(gate), {
    behavior: 'allow', updatedInput: { ...gate.toolInput, answers: { 'Confirm?': 'Allow this operation' } },
  });
  assert.equal(buildAllowResult(friendInvitePermission())?.behavior, 'allow');
  assert.equal(buildAllowResult(genericA2AApproval())?.behavior, 'allow');
});
