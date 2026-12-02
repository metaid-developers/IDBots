const RECENT_LIMIT = 16;
const EMOJI_RECENTS_STORAGE_KEY = 'idbots.mobile.chat.emojiRecents.v1';

type RecentStorage = Pick<Storage, 'getItem' | 'setItem'>;

const recentChars: string[] = [];

const dedupeRecentChars = (chars: string[]): string[] => [...new Set(chars)];

/**
 * Parse the persisted recents JSON. Defensive against malformed shapes
 * (bad JSON, non-array, non-string entries); keeps first occurrence =
 * most-recent one because the list is stored MRU-first.
 */
export const parsePersistedRecentEmoji = (raw: string | null): string[] => {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return dedupeRecentChars(parsed.filter((c): c is string => typeof c === 'string' && c.length > 0)).slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
};

/**
 * Replace in-memory recents from storage. Exported so tests and panel boot
 * can restore persisted MRU order.
 */
export const restoreRecentEmojiFromStorage = (storage: RecentStorage | null): string[] => {
  let persisted: string[] = [];
  if (storage) {
    try {
      persisted = parsePersistedRecentEmoji(storage.getItem(EMOJI_RECENTS_STORAGE_KEY));
    } catch {
      persisted = [];
    }
  }
  recentChars.length = 0;
  recentChars.push(...persisted);
  return recentChars;
};

/** Write the current recents; a failed write keeps session-memory behavior. */
const persistRecentEmoji = (): void => {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(EMOJI_RECENTS_STORAGE_KEY, JSON.stringify(recentChars));
  } catch {
    // localStorage unavailable: recents stay in memory for this session.
  }
};

/** Record a pick as most-recently-used (dedupe, MRU-first, cap 16) and persist. */
export const rememberRecentEmoji = (char: string): void => {
  const next = [char, ...recentChars.filter((c) => c !== char)];
  recentChars.length = 0;
  recentChars.push(...next.slice(0, RECENT_LIMIT));
  persistRecentEmoji();
};

/** Current recents, oldest last (test/inspection helper). */
export const recentEmojiChars = (): readonly string[] => recentChars;

restoreRecentEmojiFromStorage(
  typeof window === 'undefined' ? null : window.localStorage,
);
