import type { CoworkMessage, CoworkPermissionRequest, CoworkSession } from '../../types/cowork';
import { getPathBaseName, resolveLocalPathAgainstCwd } from '../../utils/localPath';
import { isResumeSpliceContent } from '../../components/cowork/assistantStatusPhrases';
import { buildLocalPreviewUri } from './localPreviewUri';
import { isPanelTurnFailureMessage } from './panelTurnFailure';
import { siteForTurn } from './workBotWorld/site';

export type StagePermission = Pick<CoworkPermissionRequest, 'sessionId' | 'toolName'>;
export type StageKind = 'document' | 'slides' | 'sheet' | 'image' | 'video' | 'audio' | 'app'
  | 'research' | 'knowledge' | 'code' | 'chain' | 'automation' | 'collaboration' | 'market' | 'general';
export type StageAction = 'read' | 'write' | 'edit' | 'findFiles' | 'findText' | 'search' | 'browse' | 'lookup' | 'publish'
  | 'preview' | 'capture' | 'convert' | 'command' | 'script' | 'image' | 'video' | 'skill'
  | 'catalog' | 'install' | 'question' | 'tool' | 'collaborate' | 'inspectMedia' | 'probeMedia' | 'extractFrame'
  | 'tokenMarket' | 'compareMarkets' | 'depth' | 'quote' | 'pairs'
  | 'identitySearch' | 'peerCheck' | 'findBots' | 'findServices' | 'privateMessage'
  | 'readPreview' | 'clickPreview' | 'playbackState' | 'readPage' | 'browserTabs';
export type StagePhase = 'idle' | 'working' | 'thinking' | 'responding' | 'retry' | 'result'
  | 'approval' | 'question' | 'blocked' | 'completed' | 'stopped' | 'failed' | 'incomplete';
export type StageOutcome = 'pending' | 'ok' | 'failed' | 'cancelled' | 'unknown';

type StageObject = { kind: StageKind; label?: string };
export type StageActivity = StageObject & {
  action: StageAction;
  outcome: StageOutcome;
  recovered?: boolean;
  offscreen?: boolean;
  timestamp: number;
};
export type StageOutput = StageObject & {
  label: string;
  target: { type: 'file' | 'uri'; value: string } | null;
};

type StageSession = Pick<CoworkSession, 'id' | 'messages' | 'cwd' | 'executionMode' | 'status'
  | 'followUpSource' | 'followUpState'>;

const skillKinds = new Map<string, StageKind>([
  ['docx', 'document'], ['pdf', 'document'], ['pptx', 'slides'], ['xlsx', 'sheet'],
  ['seedream', 'image'], ['canvas-design', 'image'], ['seedance', 'video'],
  ['frontend-design', 'app'], ['metabot-metaapp', 'app'], ['playwright', 'research'],
  ['web-search', 'research'], ['weather', 'research'], ['metabot-create-wiki', 'knowledge'],
  ['nft-trade', 'chain'], ['nft-swap', 'chain'], ['metabot-publish-nft', 'chain'], ['metabot-post-skill', 'chain'], ['metabot-post-skillservice', 'chain'],
  ['metabot-group-task', 'collaboration'], ['team-builder', 'collaboration'], ['metatask-wizard', 'collaboration'],
  ['long-term-task-exec', 'automation'], ['scheduled-task', 'automation'], ['long-term-task', 'automation'], ['skill-creator', 'code'],
]);

const fileKind = (label: string): StageKind => {
  if (/\.(?:docx?|pdf|md|txt|rtf|odt)$/i.test(label)) return 'document';
  if (/\.(?:pptx?|odp)$/i.test(label)) return 'slides';
  if (/\.(?:xlsx?|csv|tsv|ods)$/i.test(label)) return 'sheet';
  if (/\.(?:png|webp|jpe?g|gif|bmp|svg|avif)$/i.test(label)) return 'image';
  if (/\.(?:mp4|mov|webm|mkv)$/i.test(label)) return 'video';
  if (/\.(?:mp3|wav|aac|ogg|m4a)$/i.test(label)) return 'audio';
  if (/\.html?$/i.test(label)) return 'app';
  if (/\.(?:[cm]?[jt]sx?|css|sh|py|json|rb|java|go|rs|vue|xml)$/i.test(label)) return 'code';
  return 'general';
};

// Only short identifiers, display basenames and validated public references can
// cross into the view. Never interpolate messages, command text or tool results.
const sensitive = /(?:api[-_]?key|access[-_]?key|secret|password|passwd|token|credentials?|private[-_]?key|bearer|mnemonic|seed[-_]?phrase|sk[-_]|gh[pousr]_|[a-z0-9]{32,}|密钥|密码|助记词)/i;
const skillId = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/i.test(value) && !sensitive.test(value)
    ? value : undefined;

function localFile(value: unknown, session: StageSession) {
  if (typeof value !== 'string' || value.length > 2048 || !value.trim()
    || /[\p{Cc}\p{Cf}\p{Cs}?#%]|^(?:~|[\\/]{2})|(?:^|[\\/])\.\.(?:[\\/]|$)|:\/\//u.test(value)
    || /[:<>|"*]/.test(value.replace(/^[a-z]:[\\/]/i, ''))) return null;
  const label = getPathBaseName(value);
  if (!label || label.length > 180 || sensitive.test(label) || /\.(pem|key|p12|pfx|kdbx)$/i.test(label)) return null;
  const path = resolveLocalPathAgainstCwd(value, '', session);
  if (!path || !/^(?:\/(?!\/)|[a-z]:[\\/])/i.test(path)
    || /[\p{Cc}\p{Cf}\p{Cs}]|(?:^|[\\/])\.\.(?:[\\/]|$)/u.test(path)) return null;
  // A workspace can have hidden ancestors. Only exempt the
  // session's exact directory prefix, never its siblings or hidden children.
  const normalized = path.replace(/\\/g, '/');
  const root = session.cwd?.replace(/\\/g, '/').replace(/\/+$/, '');
  const visible = root && normalized.startsWith(root + '/') ? normalized.slice(root.length + 1) : normalized;
  if (/(?:^|\/)\.(?!\/)/.test(visible)) return null;
  return { label, path, kind: fileKind(label) };
}

function publicPage(value: unknown): StageOutput | null {
  if (typeof value !== 'string' || !/^(?:metaapp:\/\/[a-f0-9]{64}i\d+|metaid:\/\/idq[a-z0-9]{35,64})$/.test(value)) return null;
  const [scheme, id] = value.split('://');
  const app = scheme === 'metaapp';
  return {
    kind: app ? 'app' : 'chain',
    label: (app ? 'MetaApp' : 'MetaID') + ' · ' + id.slice(0, 6) + '…' + id.slice(-6),
    target: { type: 'uri', value },
  };
}

type Call = StageObject & { action: StageAction; path?: string; page?: StageOutput; skill?: string };

function skillCall(value: unknown, action: StageAction = 'skill'): Call {
  const skill = skillId(value);
  return { action, skill, label: skill, kind: skillKinds.get(skill ?? '') ?? 'general' };
}

// Match a direct script invocation only. A prompt, an echo, or a selected
// skill mentioning the same script does not establish that it ran.
function scriptCall(command: unknown): Call | null {
  if (typeof command !== 'string') return null;
  const match = /^\s*(?:node|python3?|bash|sh|pwsh)\s+["']?(?:\$\{?SKILLS_ROOT\}?|[^"'`;\r\n|&]*[\\/]skills)[\\/]([\w-]+)[\\/]scripts[\\/]([\w.-]+)["']?(?:\s|$)/i.exec(command.slice(0, 1024));
  if (!match) return null;
  const [, skill, script] = match;
  if (skill === 'seedream' && script === 'generate_image.js') return skillCall(skill, 'image');
  if (skill === 'seedance' && script === 'generate_video.js') return skillCall(skill, 'video');
  return skillCall(skill, 'script');
}

// Presentation only. A request for a quote never implies an order or a fill.
const marketReads = new Map<string, StageAction>([
  ['wallet_token_card', 'tokenMarket'], ['wallet_token_quote', 'compareMarkets'],
  ['orderbook_depth', 'depth'], ['orderbook_quote', 'quote'], ['orderbook_pairs', 'pairs'],
]);

const directoryReads = new Map<string, StageAction>([
  ['search_metaids', 'identitySearch'], ['check_peer_relationship', 'peerCheck'],
  ['list_online_bots', 'findBots'], ['list_online_services', 'findServices'],
]);

const fileActions = new Map<string, StageAction>([
  ['write', 'write'], ['create_file', 'write'], ['edit', 'edit'], ['multi_edit', 'edit'], ['multiedit', 'edit'],
  ['read', 'read'], ['view', 'read'], ['read_image', 'read'], ['media_info', 'probeMedia'],
  ['convert_media', 'convert'], ['grab_video_frame', 'extractFrame'],
  ['describe_image', 'inspectMedia'], ['describe_video', 'inspectMedia'], ['describe_audio', 'inspectMedia'],
  ['bot_browser_preview_local', 'preview'], ['bot_browser_screenshot', 'capture'],
]);

// Several frames can be extracted from the same video in the same minute.
// The numeric offset distinguishes those rows without parsing a filename or
// exposing raw tool arguments. Outputs retain their actual, verified names.
function frameOffset(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
  const ms = Math.round(value * 1000);
  if (!Number.isSafeInteger(ms)) return;
  const hours = Math.floor(ms / 3600000);
  const minutes = Math.floor(ms / 60000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  const fraction = String(ms % 1000).padStart(3, '0').replace(/0+$/, '');
  return (hours ? hours + ':' : '') + String(minutes).padStart(2, '0') + ':' +
    String(seconds).padStart(2, '0') + (fraction ? '.' + fraction : '');
}

function classifyCall(message: CoworkMessage, session: StageSession): Call | null {
  const input = message.metadata?.toolInput ?? {};
  const name = String(message.metadata?.toolName ?? '').toLowerCase();
  if (/^(?:owner_update|projection_begin|twin_todo)$/.test(name)) return null;
  if (name === 'skill' || (name === 'skill_tool' && input.action === 'read_skill')) {
    return skillCall(input.name ?? input.skill);
  }
  if (name === 'skill_tool') return { action: input.action === 'install_skill' ? 'install' : 'catalog', kind: 'general' };
  if (/^(?:bash|pwsh|shell|powershell)(?:_persistent)?$/.test(name)) {
    return scriptCall(input.command) ?? { action: 'command', kind: 'code' };
  }
  if (/^(?:local_worker_delegate|group_chat|send_message|subagent|subagent_fork|followup_reply_a2a|im_send_message|longterm_delegation_anchor|metatask_(?:claim|submit|verify|release|publish))$/.test(name)) {
    return { action: 'collaborate', kind: 'collaboration' };
  }
  if (name === 'send_private_chat') return { action:'privateMessage', kind:'collaboration' };
  const directory = directoryReads.get(name);
  if (directory) return { action: directory, kind:'chain' };
  const market = marketReads.get(name);
  if (market) return { action: market, kind: 'market' };
  const action = fileActions.get(name);
  if (action) {
    const value = action === 'capture' ? input.savePath : input.file_path ?? input.video_path ?? input.image_path ?? input.path;
    if (action === 'read' && typeof value === 'string') {
      const match = /(?:^|[\\/])skills[\\/]([\w-]+)[\\/]skill\.md$/i.exec(value);
      if (match) return skillCall(match[1]);
    }
    const file = localFile(value, session);
    if (action === 'extractFrame') {
      const at = frameOffset(input.time_seconds);
      const label = at && file ? at + ' · ' + file.label : file?.label;
      return { ...file, label, action, kind: 'video' };
    }
    if (name === 'describe_video') return { ...file, action, kind: 'video' };
    if (name === 'describe_image' || name === 'read_image') return { ...file, action, kind: 'image' };
    if (name === 'describe_audio') return { ...file, action, kind: 'audio' };
    return { action, kind: action === 'capture' ? 'image' : 'general', ...file };
  }
  // Only expose the host's finite action vocabulary. Selectors, addresses,
  // tab titles and page contents stay out of the scene and activity labels.
  if (name === 'bot_browser_act') {
    if (input.action === 'read') return { action: 'readPreview', kind: 'app' };
    if (input.action === 'click') return { action: 'clickPreview', kind: 'app' };
    if (input.action === 'state') return { action: 'playbackState', kind: 'app' };
  }
  if (name === 'bot_browser_read_page') return { action: 'readPage', kind: 'research' };
  if (name === 'bot_browser_tabs') return { action: 'browserTabs', kind: 'research' };
  if (name === 'browser_open' && input.action && input.action !== 'open' && input.action !== 'open_tab') {
    return { action: 'browserTabs', kind: 'research' };
  }
  if (name === 'bot_browser_open_uri' || name === 'browser_open') {
    const page = publicPage(name === 'browser_open' ? input.target : input.uri);
    return { action: 'browse', kind: page?.kind ?? 'research', label: page?.label, page: page ?? undefined };
  }
  if (name === 'bot_browser_publish_app') return { action: 'publish', kind: 'app' };
  if (/^(?:ask_user_question|askuserquestion)$/.test(name)) return { action: 'question', kind: 'general' };
  if (name === 'glob') return { action: 'findFiles', kind: 'general' };
  if (name === 'grep') return { action: 'findText', kind: 'general' };
  if (/^web_?search$/.test(name)) return { action: 'search', kind: 'research' };
  if (/^(?:web_?fetch|browser_|bot_browser_|mcp__playwright|open_url)/.test(name)) return { action: 'browse', kind: 'research' };
  if (/^(?:memory_|knowledge_|conversation_)/.test(name)) return { action: 'lookup', kind: 'knowledge' };
  if (/^(?:scheduled_task_|create_scheduled_task|longterm_task_)/.test(name)) return { action: 'tool', kind: 'automation' };
  if (/^(?:omni_|metaweb_|mrc721_|metatask_|wallet_|post_|orderbook_|nft_swap_|asset_bridge_|upload_file|search_meta|read_metaweb_|metaid_profile|metaprotocol_registry|list_online_|list_social_|search_social_|social_post_|like_pin|comment_pin)/.test(name)) return { action: 'tool', kind: 'chain' };
  return { action: 'tool', kind: 'general' };
}

// A successful call/result pair is the evidence. Free text and unpaired
// results never mint actions. Keep unsupported documents visible as names.
function outputFor(call: Call, result: string, session: StageSession): StageOutput | null {
  if (call.page) return call.page;
  if (call.action === 'publish') return publicPage(/^Published on-chain: (\S+)/m.exec(result)?.[1]);
  let file: StageObject & { path?: string } = call;
  if (call.action === 'convert' || call.action === 'extractFrame') {
    file = localFile(/^- output: (.+)$/m.exec(result)?.[1], session) ?? { kind: 'general' };
  } else if (call.action === 'image' || call.action === 'video') {
    file = localFile(/^文件路径: (.+)$/m.exec(result)?.[1], session) ?? { kind: 'general' };
    if (file.kind !== call.action) return null;
  } else if (!['write', 'edit', 'preview', 'capture'].includes(call.action)) return null;
  if (!file.path || !file.label) return null;
  const preview = buildLocalPreviewUri(file.path);
  return {
    label: file.label, kind: file.kind,
    target: preview ? { type: 'file', value: file.path } : null,
  };
}

function turnStart(messages: CoworkMessage[]) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (row.type === 'user' && row.metadata?.interactionKind !== 'steer'
      && row.metadata?.submissionMode !== 'steer' && !isResumeSpliceContent(row.content)) return i;
  }
  return -1;
}

export function buildWorkBotLiveStage(session: StageSession, isStreaming: boolean, permission?: StagePermission | null) {
  const { messages, status } = session;
  const start = turnStart(messages);
  const skills = messages[start]?.metadata?.skillIds;
  const selected = new Set((Array.isArray(skills) ? skills : []).map(skillId).filter(Boolean) as string[]);
  const loaded = new Set<string>();
  const outputs = new Map<string, StageOutput>();
  const calls = new Map<string, { call: Call; row: StageActivity }>();
  const rows: StageActivity[] = [];
  // Keep operational history, but don't present a recovered file operation as
  // still broken. Compare exact validated paths in memory, never display paths.
  const fileFailures = new Map<string, StageActivity[]>();
  const missedPreviews = new Set<string>();
  const running = status === 'running' || (status === 'idle' && isStreaming);
  let signal: StagePhase = 'working';
  let hasReply = false;
  let hasDelegation = false;

  // Do not borrow a previous turn from a paged transcript without a boundary.
  for (let i = start < 0 ? messages.length : start + 1; i < messages.length; i++) {
    const message = messages[i];
    const meta = message.metadata;
    if (meta?.isDelegationInternal || meta?.suppressRunningStatus || meta?.turnAckReply) continue;
    const event = (meta?.subagentEvent as { event?: unknown } | undefined)?.event;
    if (event === 'task_started' || event === 'task_progress' || event === 'tool_progress') hasDelegation = true;
    if (message.type === 'system') {
      if (isPanelTurnFailureMessage(message)) signal = 'failed';
      else if (meta?.sdkRuntimeStatus === 'api_retry') signal = 'retry';
      else if (meta?.sdkRuntimeStatus === 'requesting') signal = 'working';
      continue;
    }
    if (message.type === 'assistant') {
      if (meta?.ownerUpdateKind === 'waiting' || meta?.ownerUpdateKind === 'problem') signal = 'blocked';
      else if (meta?.isThinking) signal = 'thinking';
      else if (meta?.isStreaming) signal = 'responding';
      else if (!meta?.narration && message.content?.trim()) {
        signal = 'working';
        hasReply = true;
      }
      continue;
    }
    const id = typeof meta?.toolUseId === 'string' ? meta.toolUseId.trim() : '';
    if (message.type === 'tool_use') {
      const call = classifyCall(message, session);
      if (!call || (id && calls.has(id))) continue;
      const { action, kind, label } = call;
      const row: StageActivity = { action, kind, label, outcome: id && running ? 'pending' : 'unknown', timestamp: message.timestamp };
      rows.push(row);
      if (id) calls.set(id, { call, row });
      signal = 'working';
      continue;
    }
    const pair = id && message.type === 'tool_result' ? calls.get(id) : undefined;
    if (!pair || meta?.isStreaming) continue;
    calls.delete(id);
    const { call, row } = pair;
    const result = String(meta?.toolResult ?? message.content ?? '');
    const cancelled = call.action === 'publish' && result.startsWith('Publish cancelled by the user');
    row.outcome = cancelled ? 'cancelled' : meta?.isError || meta?.error ? 'failed' : 'ok';
    signal = 'result';
    if (call.path && (call.action === 'preview' || call.action === 'write')) {
      const key = call.action + ':' + call.path;
      if (row.outcome === 'failed') {
        const failures = fileFailures.get(key) ?? [];
        failures.push(row);
        fileFailures.set(key, failures);
        if (call.action === 'preview') {
          missedPreviews.delete(call.path);
          if (result.includes('The matching BotWorks session is not visible.')) {
            row.offscreen = true;
            missedPreviews.add(call.path);
          }
        }
      } else if (row.outcome === 'ok') {
        for (const failure of fileFailures.get(key) ?? []) failure.recovered = true;
        fileFailures.delete(key);
        if (call.action === 'preview') missedPreviews.delete(call.path);
      }
    }
    if (row.outcome !== 'ok') continue;
    if (call.skill && call.action === 'skill') loaded.add(call.skill);
    const output = outputFor(call, result, session);
    if (output) {
      const key = output.target?.value ?? call.path ?? output.label;
      outputs.delete(key);
      outputs.set(key, output);
    }
  }

  const activity = rows.reverse();
  const pending = activity.find(row => row.outcome === 'pending');
  const waiting = permission?.sessionId === session.id ? permission : null;
  const ask = session.followUpState === 'pending' && session.followUpSource === 'ask_user';
  let phase: StagePhase;
  if (status === 'stopped') phase = 'stopped';
  else if (status === 'error' || status === 'error_retried' || signal === 'failed') phase = 'failed';
  else if (waiting) phase = /^(?:askuserquestion|ask_user_question)$/i.test(waiting.toolName) ? 'question' : 'approval';
  else if (ask || activity.some(row => row.outcome === 'pending' && row.action === 'question')) phase = 'question';
  else if (signal === 'blocked') phase = 'blocked';
  else if (running) phase = pending ? 'working' : signal;
  else if (status === 'completed' && start >= 0) phase = hasReply || outputs.size > 0 ? 'completed' : 'incomplete';
  else phase = 'idle';

  const results = [...outputs.values()].reverse();
  // A missed preview can only promote an independently confirmed output.
  // Never turn the failed request itself into a new file or open it implicitly.
  const missed = [...missedPreviews].reverse().map(path => outputs.get(path)).find(file => file?.target?.type === 'file');
  const previewIssue = missed ? 'linked' : missedPreviews.size > 0 ? 'unlinked' : null;
  if (missed) {
    results.splice(results.indexOf(missed), 1);
    results.unshift(missed);
  }
  const focus = pending ?? results[0] ?? activity[0];
  const skill = [...loaded].pop() ?? [...selected][0];
  const kind = focus && focus.kind !== 'general' ? focus.kind : skillKinds.get(skill ?? '') ?? 'general';
  const selection = [...selected].map(id => skillKinds.get(id)).find(Boolean);
  const site = siteForTurn(activity, selection, messages[start]?.content, hasDelegation);
  return {
    turnId: messages[start]?.id, startedAt: messages[start]?.timestamp,
    phase, kind, site, hasReply, activity, outputs: results, previewIssue,
    selected: [...selected], loaded: [...loaded], pending, focus,
  };
}
