import { createContext } from 'react';

export const OpenWorkerProcess = createContext<((sessionId: string, attemptId?: string) => void) | null>(null);
export const ActivityQuote = createContext<{
  text: string; preview?: string; insert: () => void; clear: () => void;
} | null>(null);
