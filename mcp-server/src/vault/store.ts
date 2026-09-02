import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  linkSync,
  renameSync,
  rmSync,
  statSync,
  realpathSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { badRequest, conflict, notFound } from '../core/types.js';
function restoreDisplacedFileLock(displaced: string, lockPath: string): void {
  if (existsSync(lockPath)) return;
  try {
    linkSync(displaced, lockPath);
    rmSync(displaced, { force: true });
  } catch {
    // A successor owns the canonical lock or the displaced lock remains recoverable.
  }
}

function displaceLockIfUnchanged(lockPath: string, expected: string): boolean {
  const displaced = `${lockPath}.stale-${randomUUID()}`;
  try {
    renameSync(lockPath, displaced);
    const actual = readFileSync(displaced, 'utf-8');
    if (actual !== expected) {
      restoreDisplacedFileLock(displaced, lockPath);
      return false;
    }
    rmSync(displaced, { force: true });
    return true;
  } catch {
    return false;
  }
}

function releaseOwnedLock(lockPath: string, ownerPayload: string): void {
  const displaced = `${lockPath}.release-${randomUUID()}`;
  try {
    renameSync(lockPath, displaced);
    const actual = readFileSync(displaced, 'utf-8');
    if (actual === ownerPayload) rmSync(displaced, { force: true });
    else restoreDisplacedFileLock(displaced, lockPath);
  } catch {
    // A recovered or already-released lock is not ours to remove.
  }
}

const DEFAULT_LOCK_TTL_MS = 60_000;
const PROTECTED_DIRS = new Set(['.obsidian', '.trash', '.git', 'node_modules']);

export interface VaultPathOptions {
  allowRoot?: boolean;
}

export interface VaultWriteOptions {
  /** Skip locking when the caller already holds the lock for this path. */
  lock?: boolean;
}

/**
 * Synchronous domain-facing seam for Markdown/vault persistence.
 *
 * The interface intentionally speaks vault-relative paths. This keeps path
 * safety, locking, and byte-preserving writes in one adapter while allowing
 * operation handlers to remain synchronous where they currently are.
 */
export interface VaultStore {
  /** List vault-relative regular files below a vault-relative directory. */
  listFiles(prefix?: string): string[];
  readonly rootPath: string;
  normalizePath(path: string, options?: VaultPathOptions): string;
  resolvePath(path: string, options?: VaultPathOptions): string;
  exists(path: string, options?: VaultPathOptions): boolean;
  isFile(path: string): boolean;
  readBytes(path: string): Buffer | null;
  readText(path: string): string | null;
  readTextRequired(path: string): string;
  ensureDirectory(path: string): void;
  writeText(path: string, content: string, options?: VaultWriteOptions): void;
  appendText(path: string, content: string, options?: VaultWriteOptions): void;
  remove(path: string, options?: VaultWriteOptions): void;
  withLock<T>(path: string, fn: () => T): T;
}

/** Filesystem adapter used by the MCP and Obsidian production composition roots. */
export class FileVaultStore implements VaultStore {
  readonly rootPath: string;
  private readonly realRootPath: string;
  private readonly lockTtlMs: number;

  constructor(rootPath: string, options: { lockTtlMs?: number } = {}) {
    this.rootPath = resolve(rootPath);
    if (!existsSync(this.rootPath)) throw notFound(`Vault not found: ${rootPath}`);
    this.realRootPath = realpathSync(this.rootPath);
    this.lockTtlMs = options.lockTtlMs ?? DEFAULT_LOCK_TTL_MS;
  }

  normalizePath(path: string, options: VaultPathOptions = {}): string {
    if (typeof path !== 'string') throw badRequest('path required');
    const raw = path.trim();
    if (options.allowRoot && (raw === '' || raw === '.' || raw === '/' || raw === './' || raw === '.\\')) {
      return '';
    }
    if (!raw) throw badRequest('path required');
    if (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\') || raw.startsWith('//') || isAbsolute(raw)) {
      throw badRequest('path traversal blocked');
    }
    const normalized = raw.replace(/\\/g, '/').replace(/\/+/g, '/');
    if (normalized.split('/').some((segment) => segment === '..' || segment === '.')) {
      throw badRequest('path traversal blocked');
    }
    const topSegment = normalized.split('/')[0];
    if (PROTECTED_DIRS.has(topSegment)) throw badRequest(`protected path: ${topSegment}`);
    return normalized;
  }

  resolvePath(path: string, options: VaultPathOptions = {}): string {
    const normalized = this.normalizePath(path, options);
    const fullPath = resolve(this.rootPath, normalized);
    const lexicalRelative = relative(this.rootPath, fullPath);
    if (lexicalRelative.startsWith('..') || isAbsolute(lexicalRelative)) {
      throw badRequest('path escapes vault');
    }
    this.assertRealPathInsideVault(fullPath);
    return fullPath;
  }
  listFiles(prefix = ''): string[] {
    const normalized = this.normalizePath(prefix, { allowRoot: true });
    const root = this.resolvePath(normalized, { allowRoot: true });
    if (!existsSync(root) || !statSync(root).isDirectory()) return [];
    const files: string[] = [];
    const walk = (directory: string, relativeDirectory: string): void => {
      let entries;
      try {
        entries = readdirSync(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const relativePath = relativeDirectory ? `${relativeDirectory}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (entry.name === 'schema' || entry.name.startsWith('.') || entry.name.startsWith('_') || PROTECTED_DIRS.has(entry.name)) continue;
          walk(join(directory, entry.name), relativePath);
        } else if (entry.isFile()) {
          files.push(relativePath);
        }
      }
    };
    walk(root, normalized);
    return files.sort();
  }

  exists(path: string, options: VaultPathOptions = {}): boolean {
    return existsSync(this.resolvePath(path, options));
  }

  isFile(path: string): boolean {
    const fullPath = this.resolvePath(path);
    return existsSync(fullPath) && statSync(fullPath).isFile();
  }

  readBytes(path: string): Buffer | null {
    const fullPath = this.resolvePath(path);
    return existsSync(fullPath) ? readFileSync(fullPath) : null;
  }

  readText(path: string): string | null {
    const content = this.readBytes(path);
    return content === null ? null : content.toString('utf-8');
  }

  readTextRequired(path: string): string {
    const content = this.readText(path);
    if (content === null) throw notFound(`Not found: ${path}`);
    return content;
  }

  ensureDirectory(path: string): void {
    mkdirSync(this.resolvePath(path, { allowRoot: true }), { recursive: true });
  }

  writeText(path: string, content: string, options: VaultWriteOptions = {}): void {
    const write = () => {
      const fullPath = this.resolvePath(path);
      mkdirSync(dirname(fullPath), { recursive: true });
      // Buffer writes keep Markdown bytes stable on Windows (no CRLF mode
      // translation) and match the Python renderer's persistence contract.
      writeFileSync(fullPath, Buffer.from(content, 'utf-8'));
    };
    if (options.lock === false) write();
    else this.withLock(path, write);
  }

  appendText(path: string, content: string, options: VaultWriteOptions = {}): void {
    const append = () => {
      const fullPath = this.resolvePath(path);
      mkdirSync(dirname(fullPath), { recursive: true });
      appendFileSync(fullPath, Buffer.from(content, 'utf-8'));
    };
    if (options.lock === false) append();
    else this.withLock(path, append);
  }

  remove(path: string, options: VaultWriteOptions = {}): void {
    const fullPath = this.resolvePath(path);
    if (!existsSync(fullPath)) return;
    const remove = () => rmSync(fullPath, { recursive: true, force: true });
    if (options.lock === false) remove();
    else this.withLock(path, remove);
  }

  withLock<T>(path: string, fn: () => T): T {
    const fullPath = this.resolvePath(path);
    mkdirSync(dirname(fullPath), { recursive: true });
    const lockPath = `${fullPath}.lock`;
    this.assertRealPathInsideVault(lockPath);
    const owner = `${process.pid}:${randomUUID()}`;
    const ownerPayload = JSON.stringify({ owner, pid: process.pid, timestamp: Date.now() });
    let ownerWritten = false;
    const acquire = () => {
      writeFileSync(lockPath, ownerPayload, {
        encoding: 'utf-8',
        flag: 'wx',
      });
      ownerWritten = true;
    };

    try {
      acquire();
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const observed = existsSync(lockPath) ? readFileSync(lockPath, 'utf-8') : '';
      const ageMs = existsSync(lockPath)
        ? Date.now() - statSync(lockPath).mtimeMs
        : this.lockTtlMs + 1;
      if (ageMs < this.lockTtlMs || !displaceLockIfUnchanged(lockPath, observed)) {
        throw conflict(`Lock conflict on ${path.split('/').at(-1)}`);
      }
      acquire();
    }

    try {
      return fn();
    } finally {
      if (ownerWritten) releaseOwnedLock(lockPath, ownerPayload);
    }
  }

  private assertRealPathInsideVault(fullPath: string): void {
    const realTarget = existsSync(fullPath)
      ? realpathSync(fullPath)
      : this.realpathExistingAncestor(dirname(fullPath));
    const realRelative = relative(this.realRootPath, realTarget);
    if (realRelative.startsWith('..') || isAbsolute(realRelative)) {
      throw badRequest('path traversal blocked');
    }
  }

  private realpathExistingAncestor(startPath: string): string {
    let current = startPath;
    while (!existsSync(current)) {
      const parent = dirname(current);
      if (parent === current) throw badRequest('path traversal blocked');
      current = parent;
    }
    return realpathSync(current);
  }
}
