export function liveSchedule(row: {
  enabled: number;
  running_at_ms: number | null;
  next_run_at_ms: number | null;
  expires_at: string | null;
  fire_count: number;
  max_fires: number | null;
}, today: string) {
  // Match the scheduler's UTC expiry date. A disabled in-flight rule still
  // occupies its slot until the run settles. Being overdue is not completion.
  return !!row.running_at_ms || (!!row.enabled && !!row.next_run_at_ms
    && (!row.expires_at || (row.expires_at > today &&
      row.next_run_at_ms < Date.parse(row.expires_at + 'T00:00:00Z')))
    && (row.max_fires == null || row.fire_count < row.max_fires));
}
