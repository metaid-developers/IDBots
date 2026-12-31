import type { Dispatch, SetStateAction } from 'react';

// A report is only a suggestion until the owner inserts it. Keeping its
// filename with its text prevents a transition from inserting the old report
// while a decision is opening. Callbacks belong to one request, even when
// the owner opens the same report twice.
export type ActivityQuoteRequest = { text: string; preview?: string };

export function bindActivityQuote(
  request: ActivityQuoteRequest | null,
  setRequest: Dispatch<SetStateAction<ActivityQuoteRequest | null>>,
) {
  if (!request) return null;
  return {
    ...request,
    insert: () => setRequest(current => current === request ? { text: request.text } : current),
    clear: () => setRequest(current => current === request ? null : current),
  };
}
