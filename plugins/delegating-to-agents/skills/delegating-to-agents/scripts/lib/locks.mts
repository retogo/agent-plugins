// Exclusive lock files. A lock is only ever removed by (or on behalf of) the job recorded inside it.
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { DelegateError, type Agent, type LockRef } from './contract.mts';
import { errnoCode } from './errors.mts';
import { ensurePrivateDir } from './store.mts';

const LOCK_NAME_HASH_CHARS = 32;

function readOwner(path: string): { jobId: string | null } | null {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    // Being written by its creator right now.
    return { jobId: null };
  }
}

/** Atomically create a lock file (O_EXCL). Never steals an existing lock, stale or not. */
export function acquireSessionLock(root: string, agent: Agent, sessionId: string, jobId: string): LockRef {
  const key = `${agent}:${sessionId}`;
  const dir = ensurePrivateDir(join(root, 'locks'));
  const hash = createHash('sha256').update(key).digest('hex').slice(0, LOCK_NAME_HASH_CHARS);
  const path = join(dir, `session-${hash}.lock`);
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    if (errnoCode(err) !== 'EEXIST') throw err;
    const owner = readOwner(path);
    throw new DelegateError('locked', `session ${key} is in use by job ${owner?.jobId ?? '(unknown)'}`, {
      key,
      ownerJobId: owner?.jobId ?? null,
      lockPath: path,
    });
  }
  writeSync(fd, JSON.stringify({ key, jobId, pid: process.pid, createdAt: new Date().toISOString() }));
  closeSync(fd);
  return { key, path };
}

export function releaseLocks(locks: readonly LockRef[], jobId: string): void {
  for (const lock of locks) {
    if (readOwner(lock.path)?.jobId === jobId) rmSync(lock.path);
  }
}
