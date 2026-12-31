/** A link to the authoritative collaboration ledger, never a grant to act for it. */
export interface TaskCollaboration {
  source: 'local' | 'openTeam' | 'metaTask';
  role: 'host' | 'participant';
  /** Numeric IDs are local row keys. The network key for a MetaTask is its root pin. */
  target: { kind: 'group'; id: number } | { kind: 'membership'; id: number } | { kind: 'metaTask'; id: string };
  status: 'planning' | 'running' | 'review' | 'done' | 'paused' | 'cancelled' | 'stopped' | 'waiting_external';
  groupId?: string;
  orchestrationId?: string;
  coordinator?: string;
  coordinatorMetaId?: string;
  localBots: string[];
  ownerRequest?: { kind: 'checkpoint' | 'review'; id: string; at: number; topic?: string };
}
