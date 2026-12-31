import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { LongTermSubtask, LongTermTaskDetail } from '../../renderer/types/longTermTask';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 4;

type ReviewTask = Pick<LongTermTaskDetail, 'originChannel' | 'originSessionId'> & {
  subtasks: readonly Pick<LongTermSubtask, 'id' | 'status' | 'submission' | 'evidence'>[];
};

// Use the originating session's workspace and persisted evidence only. Keep
// reads bounded even if a file grows or is replaced while it is being checked.
function fileDigest(root: string, file: string): string | null {
  try {
    if (!path.isAbsolute(root) || !path.isAbsolute(file) || path.normalize(file) !== file
        || /^[\\/]{2}/.test(root) || /^[\\/]{2}/.test(file)) return null;
    const relative = path.relative(root, file);
    if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)
        || (process.platform === 'win32' && relative.includes(':'))) return null;
    const folder = fs.realpathSync(root);
    if (path.parse(folder).root === folder) return null;
    const actual = path.join(folder, relative);
    if (fs.realpathSync(file) !== actual) return null;
    const before = fs.lstatSync(actual, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > MAX_BYTES) return null;
    const sameFile = (stat: fs.BigIntStats) => stat.isFile() && stat.dev === before.dev && stat.ino === before.ino
      && stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
    const fd = fs.openSync(actual, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      if (!sameFile(fs.fstatSync(fd, { bigint: true }))) return null;
      const bytes = Buffer.alloc(Number(before.size) + 1);
      if (fs.readSync(fd, bytes) !== Number(before.size)
          || !sameFile(fs.fstatSync(fd, { bigint: true }))
          || !sameFile(fs.lstatSync(actual, { bigint: true })) || fs.realpathSync(file) !== actual) return null;
      return createHash('sha256').update(bytes.subarray(0, -1)).digest('hex');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// Bind these digests into the owner's decision version on both reads. A null
// entry prevents accepting that step, even if it was unavailable on both
// reads. Worker submissions keep their own verification and revision history.
export function studioFileRevisions(
  detail: ReviewTask,
  workspaceForSession?: (sid: string) => string | undefined,
): Record<string, string | null> {
  const revisions: Record<string, string | null> = Object.create(null);
  if (detail.originChannel !== 'studio') return revisions;
  let root: string | undefined;
  let remaining = MAX_FILES;
  for (const step of detail.subtasks) {
    if (step.status !== 'waiting_owner' || step.submission) continue;
    const digests: string[] = [];
    for (const item of step.evidence) {
      if (item?.kind !== 'file' || typeof item.uri !== 'string' || !/\.html?$/i.test(item.uri)) continue;
      if (remaining === MAX_FILES && detail.originSessionId) {
        try { root = workspaceForSession?.(detail.originSessionId); } catch { /* No trusted workspace. */ }
      }
      const digest = remaining-- > 0 && root ? fileDigest(root, item.uri) : null;
      if (!digest) {
        revisions[step.id] = null;
        break;
      }
      digests.push(digest);
    }
    if (digests.length && revisions[step.id] !== null) {
      revisions[step.id] = createHash('sha256').update(digests.join('')).digest('hex');
    }
  }
  return revisions;
}
