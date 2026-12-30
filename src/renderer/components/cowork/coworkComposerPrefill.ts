import { i18nService } from '../../services/i18n';

/** Only opt-in card actions require a completely empty composer. */
export function composerPrefillConflict(
  current: {
    text?: string;
    attachments?: readonly unknown[];
    quotedSelections?: readonly unknown[];
    uploading?: boolean;
  },
): string | null {
  if (!current.text && !current.attachments?.length && !current.quotedSelections?.length && !current.uploading) {
    return null;
  }
  return i18nService.getLanguage() === 'zh'
    ? '已保留原草稿。请先处理输入框中的内容，再点击卡片。'
    : 'Your draft was kept. Finish or clear it before using this card.';
}
