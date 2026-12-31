/** Group rows, guest seats and chain roots have separate identifier spaces. */
export type GroupManageTarget = {
  request: number;
  id?: string;
  scope: 'local' | 'host' | 'guest' | 'meta';
};

export function groupManagementRoute({ id, scope }: GroupManageTarget) {
  if (id === undefined) {
    if (scope === 'local' || scope === 'meta' || scope === 'host' || scope === 'guest') {
      return { kind: 'list', scope } as const;
    }
    return null;
  }
  if (typeof id !== 'string' || !id) return null;
  if (scope === 'meta') {
    // Keep the root PIN opaque and always match its exact projection.
    if (id.length > 256 || /[\s\p{Cc}]/u.test(id) || id in Object.prototype) return null;
    return { kind: 'meta', id } as const;
  }
  // Parsing a prefix or rounding an oversized identifier could open an
  // unrelated local task, with an entirely different set of controls.
  const row = Number(id);
  if (!Number.isSafeInteger(row) || row <= 0 || String(row) !== id) return null;
  if (scope === 'guest') return { kind: 'guest', id: row } as const;
  if (scope === 'local' || scope === 'host') return { kind: 'group', id: row, scope } as const;
  return null;
}
