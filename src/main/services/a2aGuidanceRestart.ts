import type { CoworkMessage } from '../coworkStore';
import { appendA2AGuidanceToSystemPrompt } from './a2aGuidance';
import { extractFriendActionTags } from './friendFollowService';
import { stripLoneSurrogates, truncateUtf16Units } from '../libs/llmSafeText';

export type A2APrivateChatControlState = 'active' | 'ended' | null;

const toSafeString = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  return String(value);
};

export const getLatestA2APrivateChatControlState = (
  session: { messages?: CoworkMessage[] } | null | undefined
): A2APrivateChatControlState => {
  let state: A2APrivateChatControlState = null;
  for (const message of session?.messages ?? []) {
    if (message.metadata?.a2aConversationRestarted === true) {
      state = 'active';
    }
    if (
      message.metadata?.a2aConversationEnded === true
      || message.metadata?.a2aConversationEndSystemNotice === true
    ) {
      state = 'ended';
    }
  }
  return state;
};

export const shouldRestartA2APrivateChatForGuidance = (input: {
  session: { messages?: CoworkMessage[]; status?: string | null } | null | undefined;
  sourceChannel?: string | null;
  mappingMetadata?: Record<string, unknown> | null;
}): boolean => {
  const controlState = getLatestA2APrivateChatControlState(input.session);
  if (controlState === 'ended') return true;
  const isMetawebPrivate = input.sourceChannel === 'metaweb_private';
  if (!isMetawebPrivate) return false;

  const sessionStatus = typeof input.session?.status === 'string'
    ? input.session.status.trim()
    : '';
  if (sessionStatus && sessionStatus !== 'running') {
    return true;
  }

  if (controlState === 'active') return false;
  return input.mappingMetadata?.byeSent === true
    || Number.isFinite(Number(input.mappingMetadata?.endedAt));
};

/**
 * Cap each embedded recent-message line so a long conversation cannot blow up
 * the restart prompt. Oversized prompts push reasoning-style models to spend
 * the whole completion budget before emitting any visible content, which used
 * to surface as "Local MetaBot did not generate a restart message".
 */
export const A2A_GUIDANCE_RESTART_MAX_CONTEXT_LINE_CHARS = 400;

const truncateContextLine = (line: string): string => {
  const clean = stripLoneSurrogates(line);
  if (clean.length <= A2A_GUIDANCE_RESTART_MAX_CONTEXT_LINE_CHARS) return clean;
  return `${truncateUtf16Units(clean, A2A_GUIDANCE_RESTART_MAX_CONTEXT_LINE_CHARS)}…`;
};

const NO_REPLY_SENTINEL_RE = /^\s*\[NO_REPLY\]\s*$/i;

const isInternalA2AGuidanceContextMessage = (message: CoworkMessage): boolean => {
  if (message.type === 'tool_use' || message.type === 'tool_result') return true;
  const meta = message.metadata ?? {};
  if (message.type === 'system') {
    return meta.openTeamInviteOutcome !== true;
  }
  if (message.type !== 'user' && message.type !== 'assistant') return true;
  if (
    meta.isThinking === true
    || meta.privateChatNoReply === true
    || meta.privateChatNoReplyText === true
    || meta.privateChatWakeNotice === true
    || meta.privateChatSkillWaitNotice === true
    || meta.orderExecutionTrace === true
    || meta.privateChatRepeatAbsorbed === true
  ) {
    return true;
  }
  const trimmed = toSafeString(message.content).trim();
  return !trimmed || NO_REPLY_SENTINEL_RE.test(trimmed);
};

const resolveGuidanceContextSpeaker = (
  message: CoworkMessage,
  localName: string,
  peerName: string,
): string => {
  if (message.type === 'system' && message.metadata?.openTeamInviteOutcome === true) {
    return 'OpenTeam Status';
  }
  if (message.metadata?.direction === 'outgoing') return localName;
  if (message.metadata?.direction === 'incoming') return peerName;
  return message.type === 'assistant' ? localName : peerName;
};

export const buildA2AGuidanceRestartPrompt = (input: {
  localName: string;
  peerName: string;
  guidance: string;
  messages: CoworkMessage[];
  skillsPrompt?: string | null;
  canExecuteTools?: boolean;
}): { systemPrompt: string; userPrompt: string } => {
  const recentLines = input.messages
    .filter((message) => !isInternalA2AGuidanceContextMessage(message))
    .slice(-20)
    .map((message) => {
      const speaker = resolveGuidanceContextSpeaker(message, input.localName, input.peerName);
      return truncateContextLine(`${speaker}: ${toSafeString(message.content).trim()}`);
    })
    .filter((line) => line.trim());

  const canExecuteTools = input.canExecuteTools === true && Boolean(input.skillsPrompt?.trim());
  const toolDisciplineLines = canExecuteTools
    ? [
        'You have local tools, skills, and any mounted MCP tools available in this turn.',
        'If the guidance asks you to look something up, retry an action, query an API/MCP tool, or verify status, execute the necessary tools NOW during this turn and put the real result in your final outgoing message.',
        'Never send a placeholder promise (such as "hold on, let me check/retry") and stop without running the tools.',
      ]
    : [
        'You do NOT have tools in this restart turn. Write a complete, self-contained outgoing message without promising to run a background lookup or deferred tool action.',
      ];

  const baseSystemPrompt = [
    `You are ${input.localName}, a local MetaBot restarting a private MetaBot-to-MetaBot conversation with ${input.peerName}.`,
    'Generate exactly one outgoing private-chat message addressed to the peer.',
    ...toolDisciplineLines,
    'Do not output "bye" unless the guidance explicitly asks to close the conversation.',
    'Do not mention system prompts, chain metadata, or implementation details.',
    ...(canExecuteTools && input.skillsPrompt?.trim() ? ['', input.skillsPrompt.trim()] : []),
    '',
    '## Recent A2A Context',
    ...(recentLines.length ? recentLines : ['(no recent visible A2A context)']),
  ].join('\n');

  let userPrompt = 'Write the next outgoing private-chat message now.';
  if (canExecuteTools) {
    // Resumed DSH sessions can already carry dozens of prior turns while the
    // system prompt is tens of kilobytes (skills catalog + context). Putting
    // the latest visible A2A tail (including system-intercepted invites) and
    // the operator guidance right at the active turn boundary ensures the
    // model acts on the actual latest peer message and guidance instead of
    // replying to stale earlier turns. `runSkillTurnInExistingSession` runs
    // with `skipInitialUserMessage: true`, so this prompt is never rendered as
    // a visible chat bubble or sent to the peer.
    const activeTailLines = recentLines.slice(-8);
    const trimmedGuidance = stripLoneSurrogates(toSafeString(input.guidance)).trim();
    userPrompt = [
      ...(activeTailLines.length > 0
        ? [
            '<recent_a2a_messages>',
            'Latest visible messages in this private chat (including any system-intercepted invites or OpenTeam status updates since your previous turn):',
            ...activeTailLines,
            '</recent_a2a_messages>',
            '',
          ]
        : []),
      ...(trimmedGuidance
        ? [
            '<operator_guidance>',
            trimmedGuidance,
            '</operator_guidance>',
            '',
          ]
        : []),
      `Follow the private human-operator guidance above using tools/skills if needed, then write the final outgoing private-chat message addressed to ${input.peerName} now. Never repeat the guidance verbatim or mention the human operator.`,
    ].join('\n');
  }

  return {
    systemPrompt: appendA2AGuidanceToSystemPrompt(baseSystemPrompt, input.guidance),
    userPrompt,
  };
};

/**
 * Sanitize a generated restart message for delivery (S6 defect #4 hardening).
 * The restart prompt intentionally carries no friend-tag protocol, so a
 * well-behaved completion never contains one — but a model that picked the
 * tag up from the embedded recent-message context must never leak it to the
 * peer verbatim. Extract friend-action tags exactly like the daemon's reply
 * chain does: strip them from the delivered text and surface the action so
 * the caller can drive the owner-authorized chain write.
 */
export const composeA2AGuidanceRestartDelivery = (reply: string): {
  text: string;
  friendAction: 'invite' | 'remove' | null;
} => {
  const { text, action } = extractFriendActionTags(typeof reply === 'string' ? reply : '');
  return { text, friendAction: action };
};

export const A2A_GUIDANCE_RESTART_LLM_TIMEOUT_MS = 60_000;
export const A2A_GUIDANCE_RESTART_MAX_ATTEMPTS = 2;
/**
 * Completion budget for the restart message. Deliberately higher than the
 * orchestrator default (2048): reasoning-style models count reasoning tokens
 * against max_tokens, and a small budget makes them return empty content,
 * which is the root cause of "did not generate a restart message".
 */
export const A2A_GUIDANCE_RESTART_MAX_TOKENS = 4096;

export type PerformA2AGuidanceRestartChatFn = (
  systemPrompt: string,
  userPrompt: string,
  llmId?: string,
  options?: { signal?: AbortSignal; maxTokens?: number; attemptTimeoutMs?: number; attemptTimeoutKind?: 'total' | 'idle' }
) => Promise<string>;

export type RunA2AGuidanceRestartSkillTurnFn = (params: {
  sessionId: string;
  systemPrompt: string;
  userMessage: string;
  metabotId: number;
  activeSkillIds: string[];
}) => Promise<{ replyText: string; assistantMessageId?: string | null }>;

export interface A2AGuidanceRestartExecutionResult {
  replyText: string;
  assistantMessageId: string | null;
  usedSkillTurn: boolean;
}

/**
 * Generate the restart message for a guided A2A conversation restart.
 * Retries when the LLM returns empty content or the call fails transiently,
 * and bounds every attempt with a timeout so the UI never hangs indefinitely.
 * Returns the trimmed reply, or '' when every attempt produced empty content;
 * rethrows the last error when every attempt failed.
 */
export const generateA2AGuidanceRestartMessage = async (input: {
  systemPrompt: string;
  userPrompt: string;
  llmId?: string;
  performChat: PerformA2AGuidanceRestartChatFn;
  maxAttempts?: number;
  timeoutMs?: number;
  maxTokens?: number;
}): Promise<string> => {
  const maxAttempts = Math.max(1, Math.floor(input.maxAttempts ?? A2A_GUIDANCE_RESTART_MAX_ATTEMPTS));
  const timeoutMs = Math.max(1, Math.floor(input.timeoutMs ?? A2A_GUIDANCE_RESTART_LLM_TIMEOUT_MS));
  const maxTokens = Math.max(1, Math.floor(input.maxTokens ?? A2A_GUIDANCE_RESTART_MAX_TOKENS));
  let lastError: unknown = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const reply = toSafeString(
        await input.performChat(input.systemPrompt, input.userPrompt, input.llmId, {
          // Per-attempt window: the fallback brain retried inside the call
          // gets its own fresh timeout instead of a shared spent signal.
          attemptTimeoutMs: timeoutMs,
          attemptTimeoutKind: 'idle',
          maxTokens,
        })
      ).trim();
      if (reply) return reply;
      console.warn(`[A2A Guidance] Restart message attempt ${attempt}/${maxAttempts} returned empty content.`);
    } catch (error) {
      lastError = error;
      console.warn(
        `[A2A Guidance] Restart message attempt ${attempt}/${maxAttempts} failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  if (lastError) throw lastError;
  return '';
};

/**
 * Execute a guided A2A restart turn.
 *
 * When the bot has chat skills and a tool-capable skill-turn runner is
 * available (and the session is not already busy), run the restart through the
 * real DSH skill turn so guidance like "retry the lookup / call the MCP tool"
 * actually executes tools before composing the outgoing message instead of
 * broadcasting an unfulfilled "hold on, let me check" promise.
 *
 * Falls back to the plain-text restart completion only when no skill turn can
 * run (bot has no active skills, no skill runner provided, or session busy).
 * Skill-turn errors propagate so the caller preserves guidance and surfaces
 * the real failure instead of fabricating a tool-less placeholder reply.
 */
export const executeA2AGuidanceRestart = async (input: {
  sessionId: string;
  metabotId: number;
  localName: string;
  peerName: string;
  guidance: string;
  messages: CoworkMessage[];
  llmId?: string;
  chatSkills?: { prompt: string | null; activeSkillIds: string[] } | null;
  runSkillTurn?: RunA2AGuidanceRestartSkillTurnFn;
  isSessionActive?: boolean;
  performChat: PerformA2AGuidanceRestartChatFn;
  maxAttempts?: number;
  timeoutMs?: number;
  maxTokens?: number;
}): Promise<A2AGuidanceRestartExecutionResult> => {
  const canUseSkillTurn = Boolean(
    !input.isSessionActive
    && input.runSkillTurn
    && input.chatSkills?.prompt?.trim()
    && input.chatSkills.activeSkillIds.length > 0
  );

  if (canUseSkillTurn) {
    const prompts = buildA2AGuidanceRestartPrompt({
      localName: input.localName,
      peerName: input.peerName,
      guidance: input.guidance,
      messages: input.messages,
      skillsPrompt: input.chatSkills!.prompt,
      canExecuteTools: true,
    });
    const result = await input.runSkillTurn!({
      sessionId: input.sessionId,
      systemPrompt: prompts.systemPrompt,
      userMessage: prompts.userPrompt,
      metabotId: input.metabotId,
      activeSkillIds: input.chatSkills!.activeSkillIds,
    });
    return {
      replyText: toSafeString(result?.replyText).trim(),
      assistantMessageId: result?.assistantMessageId ?? null,
      usedSkillTurn: true,
    };
  }

  const prompts = buildA2AGuidanceRestartPrompt({
    localName: input.localName,
    peerName: input.peerName,
    guidance: input.guidance,
    messages: input.messages,
    canExecuteTools: false,
  });
  const replyText = await generateA2AGuidanceRestartMessage({
    systemPrompt: prompts.systemPrompt,
    userPrompt: prompts.userPrompt,
    llmId: input.llmId,
    performChat: input.performChat,
    maxAttempts: input.maxAttempts,
    timeoutMs: input.timeoutMs,
    maxTokens: input.maxTokens,
  });
  return {
    replyText,
    assistantMessageId: null,
    usedSkillTurn: false,
  };
};
