import React, { useMemo, useRef, useState } from 'react';
import { XMarkIcon } from '@heroicons/react/24/outline';
import { coworkService } from '../../services/cowork';
import { i18nService } from '../../services/i18n';
import type { CoworkPermissionRequest, CoworkPermissionResult } from '../../types/cowork';
import CoworkPermissionPanel, { parseQuestions } from './CoworkPermissionPanel';

// Hidden sessions, A2A chats and queued questions may have no composer seat.
// Opening or dismissing this dialog never resolves the underlying request.
export default function CoworkQuestionDialog({ permission, sessionTitle, onClose }: {
  permission: CoworkPermissionRequest;
  sessionTitle: string | null;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [responding, setResponding] = useState(false);
  const [failed, setFailed] = useState(false);
  const manualQuestion = useMemo(() => ({
    ...permission,
    perQuestionTimeoutMs: null,
    toolInput: { ...permission.toolInput, answers: {} },
  }), [permission]);

  React.useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const respond = async (result: CoworkPermissionResult) => {
    if (responding) return;
    setResponding(true);
    setFailed(false);
    try {
      // Success dequeues the request, which also unmounts this dialog.
      if (!await coworkService.respondToPermission(permission.requestId, result)) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setResponding(false);
    }
  };

  return (
    <dialog
      ref={ref}
      aria-label={i18nService.t('coworkQuestionViewAndAnswer')}
      className="pointer-events-auto m-auto w-[min(40rem,calc(100vw-2rem))] rounded-xl bg-claude-surface p-3 shadow-elevated backdrop:bg-black/30 dark:bg-claude-darkSurface"
      onCancel={onClose}
    >
      <div className="mb-2 flex items-center justify-between gap-2 text-sm text-claude-text dark:text-claude-darkText">
        <span className="truncate">{sessionTitle || permission.sessionId}</span>
        <button type="button" onClick={onClose} aria-label={i18nService.t('close')} className="rounded-lg p-1.5 hover:bg-claude-surfaceHover dark:hover:bg-claude-darkSurfaceHover">
          <XMarkIcon className="h-5 w-5" />
        </button>
      </div>
      {failed && <p role="alert" className="mb-2 text-sm text-red-600">{i18nService.t('tryAgain')}</p>}
      {parseQuestions(manualQuestion).length > 0 ? (
        <CoworkPermissionPanel permission={manualQuestion} responding={responding} onRespond={respond} />
      ) : (
        <>
          <p className="text-sm text-claude-text dark:text-claude-darkText">{i18nService.t('coworkApprovalUnavailableBody')}</p>
          <button type="button" disabled={responding} className="mt-2 rounded-lg border px-3 py-2 text-sm text-red-600"
            onClick={() => void respond({ behavior: 'deny', message: 'Permission denied' })}>
            {i18nService.t('coworkDeny')}
          </button>
        </>
      )}
    </dialog>
  );
}
