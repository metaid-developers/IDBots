import type { MobileMeInviteStatus } from '../../me/mePointsStore';

type InviteCodeEntry = MobileMeInviteStatus['codes'][number];

export function isInviteCodeUsable(code: InviteCodeEntry): boolean {
  return code.status === 1 && code.usedCount < code.maxUses;
}

export function selectPrimaryInviteCode(codes: readonly InviteCodeEntry[]): InviteCodeEntry | null {
  if (codes.length === 0) return null;
  const usable = codes.find((entry) => isInviteCodeUsable(entry));
  return usable ?? codes[0] ?? null;
}

export function countUsableInviteCodes(codes: readonly InviteCodeEntry[]): number {
  return codes.filter((entry) => isInviteCodeUsable(entry)).length;
}

export function sortInviteCodes(codes: readonly InviteCodeEntry[]): InviteCodeEntry[] {
  return [...codes].sort((a, b) => {
    const aUsable = isInviteCodeUsable(a) ? 0 : 1;
    const bUsable = isInviteCodeUsable(b) ? 0 : 1;
    if (aUsable !== bUsable) return aUsable - bUsable;
    return (b.createdAt || 0) - (a.createdAt || 0);
  });
}
