import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * Domain-separated HMAC-SHA256 folder trust signer.
 *
 * Uses atomic temp-file + linkSync creation so concurrent startup across
 * Sidecar, MCP server, and Hooks never diverges on distinct trust keys.
 */
const FOLDER_DOMAIN = 'butler-space-folder-v1\0';

export class SpaceTrustSigner {
  #key: Buffer;
  #keyPath: string;

  constructor(keyPath: string) {
    this.#keyPath = resolve(keyPath);
    this.#key = this.#loadOrCreateKey();
  }

  #readExistingKey(): Buffer | null {
    if (!existsSync(this.#keyPath)) return null;
    const buf = readFileSync(this.#keyPath);
    return buf.length >= 32 ? buf.subarray(0, 32) : null;
  }

  #loadOrCreateKey(): Buffer {
    const existing = this.#readExistingKey();
    if (existing) return existing;

    mkdirSync(dirname(this.#keyPath), { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    const tmpPath = `${this.#keyPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmpPath, key, { mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // non-POSIX filesystem
    }

    try {
      linkSync(tmpPath, this.#keyPath);
      return key;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
        const winner = this.#readExistingKey();
        if (winner) return winner;
      }
      throw err;
    } finally {
      try {
        unlinkSync(tmpPath);
      } catch {
        // already removed
      }
    }
  }

  canonicalFolderPath(folderPath: string): string {
    const abs = resolve(String(folderPath || ''));
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  }

  signFolder(spaceId: string, folderPath: string): string {
    if (!spaceId || !folderPath || String(folderPath).includes('\0')) {
      throw new Error('Invalid spaceId or folderPath for signing');
    }
    const canonical = this.canonicalFolderPath(folderPath);
    return createHmac('sha256', this.#key)
      .update(FOLDER_DOMAIN)
      .update(String(spaceId))
      .update('\0')
      .update(canonical)
      .digest('hex');
  }

  verifyFolder(spaceId: string, folderPath: string, macHex: string): boolean {
    if (!macHex || typeof macHex !== 'string' || !/^[0-9a-f]{64}$/i.test(macHex)) {
      return false;
    }
    try {
      const expected = Buffer.from(this.signFolder(spaceId, folderPath), 'hex');
      const actual = Buffer.from(macHex, 'hex');
      return expected.length === actual.length && timingSafeEqual(expected, actual);
    } catch {
      return false;
    }
  }
}
