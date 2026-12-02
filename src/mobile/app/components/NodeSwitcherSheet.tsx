import { useState } from 'react';
import {
  ArrowPathIcon,
  CloudIcon,
  ComputerDesktopIcon,
  PencilSquareIcon,
  TrashIcon,
} from '@heroicons/react/24/outline';
import { t } from '../../i18n';
import { renameNode, revokeNode, type NodeSummary } from '../../login/loginApi';
import { switchToNode } from '../nodeContext';
import { BottomSheet } from './BottomSheet';

function platformLabel(platform?: NodeSummary['platform']): string {
  switch (platform) {
    case 'darwin':
      return 'macOS';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    default:
      return '';
  }
}

export function NodeSwitcherSheet(props: {
  nodes: NodeSummary[];
  activeNodeId: string | null;
  hasCloudNode: boolean;
  loading?: boolean;
  onRefresh: () => Promise<void>;
  onClose: () => void;
}): JSX.Element {
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [revokingNode, setRevokingNode] = useState<NodeSummary | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveActiveId = props.activeNodeId
    ?? props.nodes.find((n) => n.kind === 'cloud')?.id
    ?? null;

  const handleRenameSave = async (nodeId: string) => {
    const trimmed = renameDraft.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await renameNode(nodeId, trimmed);
      setRenamingId(null);
      setRenameDraft('');
      await props.onRefresh();
    } catch {
      setError(t('mobile.nodes.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleRevokeConfirm = async () => {
    if (!revokingNode || busy) return;
    const target = revokingNode;
    setBusy(true);
    setError(null);
    try {
      await revokeNode(target.id);
      setRevokingNode(null);
      if (target.id === effectiveActiveId) {
        window.location.assign('/login?pick=1');
        return;
      }
      await props.onRefresh();
    } catch {
      setError(t('mobile.nodes.actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet title={t('mobile.nodes.sheetTitle')} onClose={props.onClose}>
      <div className="space-y-3" data-testid="node-switcher-sheet">
        <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
          {t('mobile.nodes.sheetSubtitle')}
        </p>

        {revokingNode ? (
          <div className="space-y-3 rounded-xl border border-red-500/30 bg-red-500/5 p-3.5" data-testid="node-revoke-confirm">
            <p className="text-sm font-semibold text-[var(--text-primary)]">
              {t('mobile.nodes.revokeConfirmTitle')}
            </p>
            <p className="text-xs leading-relaxed text-[var(--text-secondary)]">
              {t('mobile.nodes.revokeConfirmBody', { name: revokingNode.name })}
            </p>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => setRevokingNode(null)}
                className="twin-button twin-button-secondary flex-1"
              >
                {t('mobile.common.cancel')}
              </button>
              <button
                type="button"
                data-testid="node-revoke-confirm-btn"
                disabled={busy}
                onClick={() => void handleRevokeConfirm()}
                className="twin-button flex-1 bg-red-600 text-white"
              >
                {t('mobile.nodes.revokeConfirmCta')}
              </button>
            </div>
          </div>
        ) : props.nodes.length === 0 ? (
          <p className="py-4 text-center text-sm text-[var(--text-secondary)]">
            {t('mobile.nodes.empty')}
          </p>
        ) : (
          <div className="space-y-2">
            {props.nodes.map((node) => {
              const isCurrent = node.id === effectiveActiveId;
              const isEditing = renamingId === node.id;
              const displayName = node.kind === 'cloud' ? t('mobile.nodes.cloudLabel') : node.name;
              const meta = node.kind === 'cloud'
                ? t('mobile.nodes.cloudLabel')
                : [t('mobile.nodes.desktopLabel'), platformLabel(node.platform)].filter(Boolean).join(' · ');

              const itemKey = node.id || node.kind;
              return (
                <div
                  key={itemKey}
                  data-testid={`node-switcher-item-${itemKey}`}
                  className={`rounded-xl border p-3 ${
                    isCurrent
                      ? 'border-[var(--accent-color,#D9A600)] bg-[var(--bg-secondary)]'
                      : 'border-[var(--border-color)]'
                  }`}
                >
                  {isEditing ? (
                    <div className="space-y-2">
                      <input
                        type="text"
                        maxLength={64}
                        value={renameDraft}
                        data-testid="node-rename-input"
                        onChange={(e) => setRenameDraft(e.target.value)}
                        placeholder={t('mobile.nodes.renamePlaceholder')}
                        className="twin-input w-full"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => {
                            setRenamingId(null);
                            setRenameDraft('');
                          }}
                          className="twin-button twin-button-secondary flex-1"
                        >
                          {t('mobile.common.cancel')}
                        </button>
                        <button
                          type="button"
                          data-testid="node-rename-save"
                          disabled={busy || !renameDraft.trim()}
                          onClick={() => void handleRenameSave(node.id)}
                          className="twin-button twin-button-primary flex-1"
                        >
                          {t('mobile.nodes.renameSave')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center gap-3">
                      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-tertiary,rgba(128,128,135,0.12))] text-[var(--text-primary)]">
                        {node.kind === 'cloud' ? (
                          <CloudIcon className="h-5 w-5" aria-hidden />
                        ) : (
                          <ComputerDesktopIcon className="h-5 w-5" aria-hidden />
                        )}
                      </span>
                      <button
                        type="button"
                        data-testid={`node-switcher-select-${itemKey}`}
                        onClick={() => {
                          if (isCurrent) {
                            props.onClose();
                            return;
                          }
                          switchToNode(node.id || null);
                        }}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-sm font-semibold text-[var(--text-primary)]">
                            {displayName}
                          </span>
                          {isCurrent ? (
                            <span className="shrink-0 rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-600">
                              {t('mobile.nodes.currentBadge')}
                            </span>
                          ) : null}
                        </div>
                        <div className="mt-0.5 flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                          <span>{meta}</span>
                          <span className="inline-flex items-center gap-1">
                            <span
                              aria-hidden
                              className={`h-1.5 w-1.5 rounded-full ${node.online ? 'bg-emerald-500' : 'bg-zinc-400'}`}
                            />
                            {t(node.online ? 'mobile.nodes.online' : 'mobile.nodes.offline')}
                          </span>
                        </div>
                      </button>

                      {node.kind === 'desktop' ? (
                        <div className="flex shrink-0 items-center gap-1">
                          <button
                            type="button"
                            aria-label={t('mobile.nodes.renameAction')}
                            data-testid={`node-rename-btn-${node.id}`}
                            onClick={() => {
                              setRenamingId(node.id);
                              setRenameDraft(node.name);
                              setError(null);
                            }}
                            className="rounded-lg p-2 text-[var(--text-secondary)] active:bg-[var(--bg-hover)]"
                          >
                            <PencilSquareIcon className="h-4 w-4" aria-hidden />
                          </button>
                          <button
                            type="button"
                            aria-label={t('mobile.nodes.revokeAction')}
                            data-testid={`node-revoke-btn-${node.id}`}
                            onClick={() => {
                              setRevokingNode(node);
                              setError(null);
                            }}
                            className="rounded-lg p-2 text-red-600 active:bg-red-500/10"
                          >
                            <TrashIcon className="h-4 w-4" aria-hidden />
                          </button>
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {error ? <p className="text-center text-xs text-red-600" role="alert">{error}</p> : null}

        <div className="flex flex-col gap-2 pt-1">
          <button
            type="button"
            data-testid="node-switcher-refresh"
            disabled={props.loading || busy}
            onClick={() => void props.onRefresh()}
            className="twin-button twin-button-secondary twin-button-full inline-flex items-center justify-center gap-1.5"
          >
            <ArrowPathIcon className="h-4 w-4" aria-hidden />
            <span>{t('mobile.nodes.refresh')}</span>
          </button>
          {!props.hasCloudNode ? (
            <button
              type="button"
              data-testid="node-switcher-activate-cloud"
              onClick={() => window.location.assign('/login?tab=signup')}
              className="py-1.5 text-center text-xs font-medium text-[var(--text-secondary)] underline"
            >
              {t('mobile.nodes.activateCloud')}
            </button>
          ) : null}
        </div>
      </div>
    </BottomSheet>
  );
}
