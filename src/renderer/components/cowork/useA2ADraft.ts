import { useCallback } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import type { RootState } from '../../store';
import { a2aDraftKey, editA2ADraft, setA2ADraftStatus, type A2ADraftKind } from '../../store/slices/coworkSlice';

// A tab change unmounts the controls, including while delivery is in flight.
export function useA2ADraft(sessionId: string, kind: A2ADraftKind) {
  const dispatch = useDispatch();
  const key = a2aDraftKey(sessionId, kind);
  const draft = useSelector((state: RootState) => state.cowork.a2aDrafts[key]);
  const edit = useCallback((text: string) => dispatch(editA2ADraft({ key, text })), [dispatch, key]);
  const status = useCallback((status: 'sending' | 'sent' | 'failed') =>
    dispatch(setA2ADraftStatus({ key, status })), [dispatch, key]);
  return [draft?.text ?? '', edit, draft?.sending ?? false, status] as const;
}
