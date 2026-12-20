import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { DelegateError, STATE_DIR_ENV, TERMINAL_STATUSES, UUID_PATTERN, type JobState } from './contract.mts';
import { errnoCode } from './errors.mts';

const STATE_SUBDIR = join('agent-plugins', 'delegating-to-agents');
const PRIVATE_DIR_MODE = 0o700;
/** Linux sun_path is 108 bytes and macOS 104; keep a margin. */
const MAX_SOCKET_PATH_BYTES = 100;
const SOCKET_NAME_CHARS = 16;

export function resolveStateRoot(stateDirOption: string | undefined, env: NodeJS.ProcessEnv): string {
  if (stateDirOption !== undefined) {
    if (!isAbsolute(stateDirOption)) throw new DelegateError('usage', '--state-dir must be an absolute path');
    return stateDirOption;
  }
  const inherited = env[STATE_DIR_ENV];
  if (inherited) return inherited;
  const xdg = env.XDG_STATE_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(env.HOME || homedir(), '.local', 'state');
  return join(base, STATE_SUBDIR);
}

/** Create (or verify) a directory only the current user can enter. */
export function ensurePrivateDir(dir: string): string {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new DelegateError('internal', `${dir} is not a real directory`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new DelegateError('internal', `${dir} is owned by another user`);
  }
  if ((st.mode & 0o777) !== PRIVATE_DIR_MODE) chmodSync(dir, PRIVATE_DIR_MODE);
  return dir;
}

export function assertJobId(jobId: string): string {
  if (!UUID_PATTERN.test(jobId)) {
    throw new DelegateError('usage', `invalid job id: ${jobId}`);
  }
  return jobId;
}

export const jobDir = (root: string, jobId: string): string => join(root, 'jobs', assertJobId(jobId));
export const statePath = (root: string, jobId: string): string => join(jobDir(root, jobId), 'state.json');

export function readState(root: string, jobId: string): JobState {
  let text;
  try {
    text = readFileSync(statePath(root, jobId), 'utf8');
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') throw new DelegateError('not_found', `job not found: ${jobId}`);
    throw err;
  }
  return JSON.parse(text);
}

/** Unfinished jobs started by the agent of this job. */
export function unfinishedJobsStartedBy(root: string, jobId: string): string[] {
  return readdirSync(join(root, 'jobs')).filter((id) => {
    if (!UUID_PATTERN.test(id)) return false;
    let state: JobState;
    try {
      state = readState(root, id);
    } catch (err) {
      // Its directory was just created; no worker runs before its state is written.
      if (err instanceof DelegateError && err.code === 'not_found') return false;
      throw err;
    }
    return state.delegatedBy === jobId && !TERMINAL_STATUSES.includes(state.status);
  });
}

/** Atomically replace state.json via rename. */
export function writeState(root: string, state: JobState): void {
  const target = statePath(root, state.jobId);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, target);
}

/** Append-only event log with a monotonically increasing seq. Single writer: the worker. */
export class EventLog {
  readonly #path: string;
  #seq = 0;

  constructor(path: string) {
    this.#path = path;
  }

  append(type: string, payload: unknown = {}): void {
    this.#seq += 1;
    appendFileSync(this.#path, `${JSON.stringify({ seq: this.#seq, ts: new Date().toISOString(), type, payload })}\n`, {
      mode: 0o600,
    });
  }
}

/** Short socket path in a private runtime directory (state paths can exceed sun_path limits). */
export function socketPathFor(env: NodeJS.ProcessEnv, jobId: string): string {
  const runtime = env.XDG_RUNTIME_DIR && isAbsolute(env.XDG_RUNTIME_DIR) ? env.XDG_RUNTIME_DIR : tmpdir();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  const dir = ensurePrivateDir(join(runtime, `d2a-${uid}`));
  const path = join(dir, `${jobId.replaceAll('-', '').slice(0, SOCKET_NAME_CHARS)}.sock`);
  if (Buffer.byteLength(path) > MAX_SOCKET_PATH_BYTES) {
    throw new DelegateError('internal', `socket path too long (${path}); set XDG_RUNTIME_DIR to a shorter directory`);
  }
  return path;
}
