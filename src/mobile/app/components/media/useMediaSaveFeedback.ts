import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '../../../i18n';
import { getNativeAdapter } from '../../../native/nativeAdapter';
import type { MobileMediaItem } from '../../../../main/shared/mobileMediaCard';
import { createMediaSaveDeps, saveMediaItem, type MediaSaveError } from './mediaSave';

const FEEDBACK_VISIBLE_MS = 2_500;

export function feedbackKeyForMediaSaveError(error: unknown): string {
  const code = (error as MediaSaveError | null)?.code;
  if (code === 'PERMISSION_DENIED') return 'mobile.media.save.permissionDenied';
  if (code === 'UPDATE_REQUIRED' || code === 'UNAVAILABLE') return 'mobile.media.save.unsupported';
  return 'mobile.media.save.failed';
}

/**
 * Shared save flow + transient feedback line for the media card and viewer.
 * `runSave(item)` uses a synchronous ref guard so rapid taps never race,
 * exposes `saving` for immediate button feedback, and pins a localized
 * `role="status"` line for 2.5 s; a cancel shows nothing.
 */
export function useMediaSaveFeedback(): {
  feedback: string | null;
  saving: boolean;
  runSave: (item: MobileMediaItem) => Promise<void>;
} {
  const [feedback, setFeedback] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const show = useCallback((key: string) => {
    if (timer.current) clearTimeout(timer.current);
    setFeedback(t(key));
    timer.current = setTimeout(() => setFeedback(null), FEEDBACK_VISIBLE_MS);
  }, []);

  const runSave = useCallback(async (item: MobileMediaItem) => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    setFeedback(null);
    try {
      const adapter = getNativeAdapter();
      const outcome = await saveMediaItem(item, createMediaSaveDeps(adapter));
      if (outcome === 'cancelled') return;
      adapter.triggerHaptic('light');
      show(`mobile.media.save.${outcome}`);
    } catch (error) {
      show(feedbackKeyForMediaSaveError(error));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, [show]);

  return { feedback, saving, runSave };
}
