// Exclusive lock files. A lock is only ever removed by (or on behalf of) the job recorded inside it.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, realpathSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { DelegateError } from './contract.mjs';
import { ensurePrivateDir } from './store.mjs';

const LOCK_NAME_HASH_CHARS = 32;

function readOwner(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    // Being written by its creator right now.
    return { jobId: null };
  }
}

/** Variables that make git ignore `-C` and report some other repository, e.g. inside a git hook. */
const GIT_LOCATION_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'];

/** Writers are serialized per checkout: the canonical git toplevel, or the real cwd outside git. */
export function writerLockKey(cwd) {
  const real = realpathSync(cwd);
  const env = { ...process.env };
  for (const name of GIT_LOCATION_ENV) delete env[name];
  const res = spawnSync('git', ['-C', real, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', env });
  return res.status === 0 ? realpathSync(res.stdout.trim()) : real;
}

/**
 * Atomically create a lock file (O_EXCL). Never steals an existing lock, stale or not.
 * @param {'writer'|'session'} kind
 * @returns {import('./contract.mjs').LockRef}
 */
export function acquireLock(root, kind, key, jobId) {
  const dir = ensurePrivateDir(join(root, 'locks'));
  const hash = createHash('sha256').update(key).digest('hex').slice(0, LOCK_NAME_HASH_CHARS);
  const path = join(dir, `${kind}-${hash}.lock`);
  let fd;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const owner = readOwner(path);
    throw new DelegateError('locked', `${kind} lock for ${key} is held by job ${owner?.jobId ?? '(unknown)'}`, {
      kind,
      key,
      ownerJobId: owner?.jobId ?? null,
      lockPath: path,
    });
  }
  writeSync(fd, JSON.stringify({ kind, key, jobId, pid: process.pid, createdAt: new Date().toISOString() }));
  closeSync(fd);
  return { kind, key, path };
}

/** @param {import('./contract.mjs').LockRef[]} locks */
export function releaseLocks(locks, jobId) {
  for (const lock of locks) {
    if (readOwner(lock.path)?.jobId === jobId) rmSync(lock.path);
  }
}
