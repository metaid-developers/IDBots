import React, { useState } from 'react';
import type { CoworkMessage } from '../../types/cowork';

// Only the host's opening update can be retired by the same turn's
// completed delegation reply. No text similarity or task-title matching.
export function delegatedOpenings(messages: CoworkMessage[]) {
  const folded = new Set<string>();
  const pending = new Set<string>();
  let ownerTurn = false;
  let opening: string | undefined;
  let delegated = false;
  for (const message of messages) {
    const meta = message.metadata;
    if (message.type === 'user') {
      ownerTurn = (!meta?.origin || meta.origin === 'user' || meta.origin === 'quick_action')
        && !meta?.isDelegationInternal && (meta as {sourceChannel?:string})?.sourceChannel !== 'idbots_cross_session';
      opening = undefined;
      delegated = false;
      pending.clear();
      continue;
    }
    if (!ownerTurn) continue;
    if (meta?.isError || meta?.error || (message.type === 'system' && !meta?.sdkRuntimeStatus)) {
      ownerTurn = false;
      continue;
    }
    if (message.type === 'tool_use' && meta?.toolName === 'local_worker_delegate' && meta.toolUseId) {
      pending.add(meta.toolUseId);
    }
    if (message.type === 'tool_result' && meta?.toolUseId && pending.has(meta.toolUseId)
        && meta.isError === false && !meta.isStreaming) {
      pending.delete(meta.toolUseId);
      delegated = true;
    }
    if (message.type !== 'assistant' || meta?.isThinking || meta?.isDelegationInternal || meta?.turnAckReply) continue;
    if (meta?.isStreaming || !message.content?.trim() || meta?.finalizationFallback || meta?.quotedMessageIds?.length
        || /[?？<\x60]|\]\(|:\/\//.test(message.content)) {
      ownerTurn = false;
      continue;
    }
    if (!opening && meta?.narration && meta.ownerUpdateKind === 'opening') {
      opening = message.id;
      continue;
    }
    if (opening && delegated && !pending.size && meta?.isFinal && !meta.narration && !meta.ownerUpdateKind) {
      folded.add(opening);
    }
    ownerTurn = false;
  }
  return folded;
}

// The original bubble stays mounted, including its quote target and menu.
// Never fold away an opening while the owner is reading earlier messages.
export function StudioOpeningRecap({ reading, label, children }: {
  reading: boolean; label: string; children: React.ReactNode;
}) {
  const [initiallyOpen] = useState(reading);
  return (
    <details open={initiallyOpen || undefined} className="min-w-0">
      <summary className="w-fit cursor-pointer select-none rounded-md px-1.5 py-0.5 text-[11px] leading-4 text-claude-textSecondary hover:bg-black/5 dark:text-claude-darkTextSecondary dark:hover:bg-white/5">
        {label}
      </summary>
      <div className="pt-1">{children}</div>
    </details>
  );
}
