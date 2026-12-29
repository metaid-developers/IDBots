import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import type { FtMandatePersistence, FtMandatePersistenceSnapshot } from './ftMandateGateService';

type DiskSnapshot = FtMandatePersistenceSnapshot & { integrity: string };

/** JSON-file storage with atomic replacement, private permissions, and snapshot authentication. */
export class JsonFileFtMandatePersistence implements FtMandatePersistence {
  private readonly keyPath: string;

  constructor(private readonly filePath: string) {
    const extension = path.extname(filePath);
    this.keyPath = extension
      ? `${filePath.slice(0, -extension.length)}.key`
      : `${filePath}.key`;
  }

  private ensureDirectory(): void {
    const directory = path.dirname(this.filePath);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') fs.chmodSync(directory, 0o700);
  }

  private readKey(): Buffer | null {
    try {
      const key = fs.readFileSync(this.keyPath);
      if (key.length !== 32) throw new Error('Invalid mandate persistence key');
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  private getOrCreateKey(): Buffer {
    const existing = this.readKey();
    if (existing) return existing;
    this.ensureDirectory();
    const key = crypto.randomBytes(32);
    try {
      const fd = fs.openSync(this.keyPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, key);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const concurrent = this.readKey();
        if (concurrent) return concurrent;
      }
      throw error;
    }
  }

  private integrity(snapshot: FtMandatePersistenceSnapshot, key: Buffer): string {
    return crypto.createHmac('sha256', key).update(JSON.stringify(snapshot)).digest('hex');
  }

  load(): unknown {
    let disk: DiskSnapshot;
    try {
      disk = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as DiskSnapshot;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, records: [] };
      }
      throw error;
    }
    if (!/^[0-9a-f]{64}$/.test(String(disk?.integrity || ''))) {
      throw new Error('Missing mandate snapshot integrity');
    }
    const key = this.readKey();
    if (!key) throw new Error('Missing mandate persistence key');
    const snapshot = { version: disk.version, records: disk.records } as FtMandatePersistenceSnapshot;
    const expected = this.integrity(snapshot, key);
    const actualBuffer = Buffer.from(disk.integrity, 'hex');
    const expectedBuffer = Buffer.from(expected, 'hex');
    if (actualBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(actualBuffer, expectedBuffer)) {
      throw new Error('Mandate snapshot integrity mismatch');
    }
    return snapshot;
  }

  save(snapshot: FtMandatePersistenceSnapshot): void {
    this.ensureDirectory();
    const disk: DiskSnapshot = {
      version: 1,
      records: snapshot.records,
      integrity: this.integrity(snapshot, this.getOrCreateKey()),
    };
    const directory = path.dirname(this.filePath);
    const temporaryPath = path.join(
      directory,
      `.${path.basename(this.filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
    );
    let fd: number | null = null;
    try {
      fd = fs.openSync(temporaryPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${JSON.stringify(disk)}\n`, 'utf8');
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
