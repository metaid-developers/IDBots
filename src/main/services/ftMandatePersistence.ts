import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { FtMandatePersistence, FtMandatePersistenceSnapshot } from './ftMandateGateService';

/** JSON-file storage with same-directory atomic replacement and private POSIX permissions. */
export class JsonFileFtMandatePersistence implements FtMandatePersistence {
  constructor(private readonly filePath: string) {}

  load(): unknown {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, records: [] };
      }
      throw error;
    }
  }

  save(snapshot: FtMandatePersistenceSnapshot): void {
    const directory = path.dirname(this.filePath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);

    const temporaryPath = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    let fd: number | null = null;
    try {
      fd = fs.openSync(temporaryPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${JSON.stringify(snapshot)}\n`, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(temporaryPath, this.filePath);
    } catch (error) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Preserve the original write failure.
        }
      }
      try {
        fs.unlinkSync(temporaryPath);
      } catch {
        // The temporary file may already have been renamed or never created.
      }
      throw error;
    }
  }
}
