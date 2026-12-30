/** Desktop Studio history is read-only. Dates are local calendar keys. */
export interface StudioChatHistoryQuery {
  metabotId: number;
  keyword?: string;
  sender?: 'user' | 'assistant';
  day?: string;
  month?: string;
  /** Supply at most one visible message id as a cursor. */
  before?: string;
  after?: string;
  around?: string;
  limit?: number;
}

export interface StudioChatHistoryMessage {
  id: string;
  sessionId: string;
  type: 'user' | 'assistant';
  timestamp: number;
  content: string;
}

export interface StudioChatHistoryPage {
  /** Newest first, including the anchor in an around query. */
  messages: StudioChatHistoryMessage[];
  hasOlder: boolean;
  hasNewer: boolean;
  /** Days with visible matching messages in the requested month. */
  activeDays: string[];
}
