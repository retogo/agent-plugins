#!/usr/bin/env node
// CLI entry: start/status/result/steer/cancel/resume. Always prints one JSON object on stdout.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  AGENTS,
  DEFAULT_MAX_DEPTH,
  DEFAULT_TIMEOUT_SEC,
  DEPTH_ENV,
  DelegateError,
  EXIT,
  JOB_ENV,
  MAX_DEPTH_ENV,
  MAX_DEPTH_LIMIT,
  MAX_TIMEOUT_SEC,
  RESUMABLE_STATUSES,
  STATE_DIR_ENV,
  STATE_SCHEMA_VERSION,
  TERMINAL_STATUSES,
  UUID_PATTERN,
  WORST_CASE_STOP_MS,
  type Agent,
  type ControlRequest,
  type JobState,
  type Json,
  type LockRef,
} from './lib/contract.mts';
import { errorMessage } from './lib/errors.mts';
import { request } from './lib/ipc.mts';
import { loadAdapter } from './lib/adapters/index.mts';
import { acquireSessionLock, releaseLocks } from './lib/locks.mts';
import { groupAlive, pidExists } from './lib/proc.mts';
import {
  assertJobId,
  ensurePrivateDir,
  jobDir,
  readState,
  resolveStateRoot,
  socketPathFor,
  statePath,
  writeState,
} from './lib/store.mts';

const WORKER = join(dirname(fileURLToPath(import.meta.url)), 'worker.mts');
const READY_FD = 3;
const WORKER_READY_TIMEOUT_MS = 10_000;
/** Slack for the workers to write their terminal states after the slowest possible stop. */
const CANCEL_WAIT_MARGIN_MS = 2000;
/** A job is only finished once the jobs its agent started are, one level after another. */
const CANCEL_WAIT_MS = MAX_DEPTH_LIMIT * WORST_CASE_STOP_MS + CANCEL_WAIT_MARGIN_MS;
const POLL_MS = 100;

type Values = Record<string, string | undefined>;

interface RunOptions {
  prompt: string;
  model: string | null;
  effort: string | null;
  timeoutSec: number;
  /** Nesting level of the new job's agent; 1 when the user's own agent starts it. */
  depth: number;
  maxDepth: number;
}

interface JobSpec extends RunOptions {
  agent: Agent;
  cwd: string;
  parentJobId: string | null;
  resumeSessionId: string | null;
}

type JobCommandName = 'resume' | 'status' | 'result' | 'steer' | 'cancel';
type CommandName = 'start' | JobCommandName;
type Command = { name: 'start'; values: Values } | { name: JobCommandName; values: Values; jobId: string };
type Options = Record<string, { type: 'string' }>;

const COMMON_OPTIONS: Options = { 'state-dir': { type: 'string' } };
const RUN_OPTIONS: Options = {
  ...COMMON_OPTIONS,
  'prompt-file': { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  'timeout-sec': { type: 'string' },
  'max-depth': { type: 'string' },
};
const COMMANDS: Record<CommandName, { options: Options; positionals: 0 | 1 }> = {
  start: {
    options: { ...RUN_OPTIONS, agent: { type: 'string' }, cwd: { type: 'string' }, session: { type: 'string' } },
    positionals: 0,
  },
  resume: { options: RUN_OPTIONS, positionals: 1 },
  status: { options: COMMON_OPTIONS, positionals: 1 },
  result: { options: COMMON_OPTIONS, positionals: 1 },
  steer: { options: { ...COMMON_OPTIONS, 'message-file': { type: 'string' } }, positionals: 1 },
  cancel: { options: COMMON_OPTIONS, positionals: 1 },
};

const USAGE = `usage: delegate.mts <command> [options]
  start  --agent codex|claude|agy --cwd <abs dir> --prompt-file <file> [--session <id>]
         [--model <id>] [--effort <level>] [--timeout-sec <n>] [--max-depth <n>]
  resume <jobId> --prompt-file <file> [--model ...] [--effort ...] [--timeout-sec <n>] [--max-depth <n>]
  status <jobId> | result <jobId> | cancel <jobId>
  steer  <jobId> --message-file <file>
  all commands accept --state-dir <abs dir>`;

const isCommandName = (name: string | undefined): name is CommandName => name !== undefined && Object.hasOwn(COMMANDS, name);

function parseCommand(argv: string[]): Command {
  const [name, ...rest] = argv;
  if (!isCommandName(name)) throw new DelegateError('usage', `unknown command: ${name ?? '(none)'}\n${USAGE}`);
  const spec = COMMANDS[name];
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: spec.options, allowPositionals: true, strict: true });
  } catch (err) {
    throw new DelegateError('usage', `${errorMessage(err)}\n${USAGE}`);
  }
  if (parsed.positionals.length !== spec.positionals) {
    throw new DelegateError('usage', `${name} expects ${spec.positionals} positional argument(s)\n${USAGE}`);
  }
  const values = parsed.values as Values;
  return name === 'start' ? { name, values } : { name, values, jobId: assertJobId(parsed.positionals[0]) };
}

function required(values: Values, key: string): string {
  const value = values[key];
  if (value === undefined || value === '') throw new DelegateError('usage', `--${key} is required`);
  return value;
}

function optionalNonEmpty(values: Values, key: string): string | null {
  const value = values[key];
  if (value === undefined) return null;
  if (!value.trim()) throw new DelegateError('usage', `--${key} must not be empty`);
  return value;
}

function parseAgent(raw: string): Agent {
  const agent = AGENTS.find((candidate) => candidate === raw);
  if (!agent) throw new DelegateError('usage', `--agent must be one of ${AGENTS.join(', ')}`);
  return agent;
}

function readTextFile(file: string, flag: string): string {
  const path = resolve(file);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new DelegateError('usage', `--${flag} cannot be read: ${errorMessage(err)}`);
  }
  if (!text.trim()) throw new DelegateError('usage', `--${flag} is empty`);
  return text;
}

function positiveInteger(values: Values, key: string, fallback: number, max: number): number {
  const raw = values[key];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > max) {
    throw new DelegateError('usage', `--${key} must be an integer between 1 and ${max}`);
  }
  return n;
}

/** Only full ids: `claude --resume` also takes names, which the open-session check and the lock cannot match. */
function parseSessionId(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (!UUID_PATTERN.test(raw)) throw new DelegateError('usage', '--session must be a full session id (UUID)');
  return raw;
}

function parseCwd(raw: string): string {
  if (!isAbsolute(raw)) throw new DelegateError('usage', '--cwd must be an absolute path');
  let st;
  try {
    st = statSync(raw);
  } catch {
    throw new DelegateError('usage', `--cwd does not exist: ${raw}`);
  }
  if (!st.isDirectory()) throw new DelegateError('usage', `--cwd is not a directory: ${raw}`);
  return raw;
}

/** Level for a new job. Inside a job the inherited limit applies, and can only be lowered. */
function nestingOptions(values: Values, env: NodeJS.ProcessEnv): { depth: number; maxDepth: number } {
  if (!env[DEPTH_ENV]) {
    return { depth: 1, maxDepth: positiveInteger(values, 'max-depth', DEFAULT_MAX_DEPTH, MAX_DEPTH_LIMIT) };
  }
  const inherited = Number(env[MAX_DEPTH_ENV] ?? DEFAULT_MAX_DEPTH);
  const depth = Number(env[DEPTH_ENV]) + 1;
  if (depth > inherited) {
    throw new DelegateError('nested_delegation', `this job may not delegate further (--max-depth ${inherited})`);
  }
  return { depth, maxDepth: positiveInteger(values, 'max-depth', inherited, inherited) };
}

/** Validated run options common to start and resume. */
function runOptions(values: Values, env: NodeJS.ProcessEnv): RunOptions {
  return {
    ...nestingOptions(values, env),
    prompt: readTextFile(required(values, 'prompt-file'), 'prompt-file'),
    model: optionalNonEmpty(values, 'model'),
    effort: optionalNonEmpty(values, 'effort'),
    timeoutSec: positiveInteger(values, 'timeout-sec', DEFAULT_TIMEOUT_SEC, MAX_TIMEOUT_SEC),
  };
}

/** Wait for the worker to report its socket is listening, or to die trying. */
function waitWorkerReady(worker: ChildProcess, ready: Readable): Promise<'ready' | 'timeout' | 'exited'> {
  return new Promise((resolveReady) => {
    let buffer = '';
    const timer = setTimeout(() => resolveReady('timeout'), WORKER_READY_TIMEOUT_MS);
    ready.setEncoding('utf8');
    ready.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.includes('ready')) {
        clearTimeout(timer);
        resolveReady('ready');
      }
    });
    worker.once('exit', () => {
      clearTimeout(timer);
      resolveReady(buffer.includes('ready') ? 'ready' : 'exited');
    });
    worker.once('error', () => {
      clearTimeout(timer);
      resolveReady('exited');
    });
  });
}

async function isSessionOpen(agent: Agent, sessionId: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const { openSessionIds } = await loadAdapter(agent);
  return openSessionIds !== null && (await openSessionIds(env)).includes(sessionId);
}

/** Create the job directory and state, spawn the detached worker and wait until it can be controlled. */
async function launchJob(root: string, env: NodeJS.ProcessEnv, spec: JobSpec): Promise<object> {
  ensurePrivateDir(join(root, 'jobs'));
  const jobId = randomUUID();
  const locks: LockRef[] = [];
  try {
    if (spec.resumeSessionId) {
      // Looked up first: it can take seconds, and a lock taken before would stay behind if we were killed meanwhile.
      const open = await isSessionOpen(spec.agent, spec.resumeSessionId, env);
      locks.push(acquireSessionLock(root, spec.agent, spec.resumeSessionId, jobId));
      // None of our jobs held the lock, so it is open on a screen, and continuing it would fork its history.
      if (open) {
        throw new DelegateError(
          'invalid_state',
          `${spec.agent} session ${spec.resumeSessionId} is open on a screen; close it before continuing it`,
        );
      }
    }
    return await spawnJob(root, env, spec, jobId, locks);
  } catch (err) {
    // An unready but possibly alive worker owns its locks; every other failure means no worker holds them.
    if (!(err instanceof DelegateError && err.code === 'worker_unreachable')) releaseLocks(locks, jobId);
    throw err;
  }
}

async function spawnJob(
  root: string,
  env: NodeJS.ProcessEnv,
  spec: JobSpec,
  jobId: string,
  locks: LockRef[],
): Promise<object> {
  const dir = ensurePrivateDir(jobDir(root, jobId));
  const paths = { events: join(dir, 'events.jsonl'), stderr: join(dir, 'stderr.log'), prompt: join(dir, 'prompt.txt') };
  writeFileSync(paths.prompt, spec.prompt, { mode: 0o600 });
  const createdAt = new Date().toISOString();
  const state: JobState = {
    schemaVersion: STATE_SCHEMA_VERSION,
    jobId,
    parentJobId: spec.parentJobId,
    delegatedBy: env[JOB_ENV] ?? null,
    agent: spec.agent,
    cwd: spec.cwd,
    model: spec.model,
    effort: spec.effort,
    timeoutSec: spec.timeoutSec,
    resumeSessionId: spec.resumeSessionId,
    sessionId: null,
    activeTurnId: null,
    status: 'starting',
    locks,
    createdAt,
    updatedAt: createdAt,
    finishedAt: null,
    exitReason: null,
    finalText: null,
    error: null,
    worker: { pid: null, socketPath: socketPathFor(env, jobId), childPid: null, childPgid: null },
    paths,
  };
  writeState(root, state);

  const stderrFd = openSync(paths.stderr, 'a', 0o600);
  const worker = spawn(process.execPath, [WORKER, root, jobId], {
    detached: true,
    cwd: dir,
    env: {
      ...env,
      [DEPTH_ENV]: String(spec.depth),
      [MAX_DEPTH_ENV]: String(spec.maxDepth),
      [JOB_ENV]: jobId,
      [STATE_DIR_ENV]: root,
    },
    stdio: ['ignore', 'ignore', stderrFd, 'pipe'],
  });
  closeSync(stderrFd);
  const ready = worker.stdio[READY_FD] as Readable;
  const readiness = await waitWorkerReady(worker, ready);
  ready.destroy();
  worker.unref();
  if (readiness === 'exited') {
    const finishedAt = new Date().toISOString();
    writeState(root, {
      ...readState(root, jobId),
      status: 'failed',
      exitReason: 'worker_error',
      error: { code: 'worker_error', message: `worker exited before becoming ready; see ${paths.stderr}` },
      updatedAt: finishedAt,
      finishedAt,
    });
    throw new DelegateError('internal', `worker failed to start for job ${jobId}; see ${paths.stderr}`, { jobId });
  }
  if (readiness === 'timeout') {
    // Record the pid ourselves if the worker hung before doing so, so status and cancel never treat it as gone.
    const current = readState(root, jobId);
    if (!current.worker.pid && worker.pid) writeState(root, { ...current, worker: { ...current.worker, pid: worker.pid } });
    throw new DelegateError('worker_unreachable', `worker for job ${jobId} did not become ready`, { jobId });
  }
  const current = readState(root, jobId);
  return { jobId, status: current.status, statePath: statePath(root, jobId), eventsPath: paths.events, stderrPath: paths.stderr };
}

async function cmdStart(root: string, values: Values, env: NodeJS.ProcessEnv): Promise<object> {
  const agent = parseAgent(required(values, 'agent'));
  const cwd = parseCwd(required(values, 'cwd'));
  const opts = runOptions(values, env);
  return launchJob(root, env, { ...opts, agent, cwd, parentJobId: null, resumeSessionId: parseSessionId(values.session) });
}

/** New job continuing a finished job's explicit session. The parent job is only read. */
async function cmdResume(root: string, parentJobId: string, values: Values, env: NodeJS.ProcessEnv): Promise<object> {
  const parent = readState(root, parentJobId);
  if (!RESUMABLE_STATUSES.includes(parent.status)) {
    throw new DelegateError('invalid_state', `job ${parentJobId} is ${parent.status}; only finished jobs can be resumed`, {
      status: parent.status,
    });
  }
  if (!parent.sessionId) throw new DelegateError('invalid_state', `job ${parentJobId} has no session id to resume`);
  const opts = runOptions(values, env);
  return launchJob(root, env, {
    ...opts,
    agent: parent.agent,
    cwd: parseCwd(parent.cwd),
    parentJobId,
    resumeSessionId: parent.sessionId,
  });
}

/**
 * Current state plus whether a worker answered. A non-terminal job is reported as lost only when its
 * worker pid is gone; an unreachable socket with a live pid stays worker_unreachable.
 */
async function observe(root: string, jobId: string): Promise<{ job: JobState; workerAlive: boolean }> {
  const state = readState(root, jobId);
  if (TERMINAL_STATUSES.includes(state.status)) return { job: state, workerAlive: false };
  let unreachable: DelegateError | undefined;
  try {
    const reply = await request(state.worker.socketPath, { op: 'status' });
    if (reply.ok) return { job: reply.job, workerAlive: true };
  } catch (err) {
    if (!(err instanceof DelegateError && err.code === 'worker_unreachable')) throw err;
    unreachable = err;
  }
  const latest = readState(root, jobId);
  if (TERMINAL_STATUSES.includes(latest.status)) return { job: latest, workerAlive: false };
  const { pid } = latest.worker;
  if (unreachable && pid && pidExists(pid)) {
    throw new DelegateError('worker_unreachable', `${unreachable.message}; worker pid ${pid} still exists`, { pid });
  }
  return { job: { ...latest, status: 'lost' }, workerAlive: false };
}

async function cmdResult(root: string, jobId: string): Promise<object> {
  const { job } = await observe(root, jobId);
  if (!TERMINAL_STATUSES.includes(job.status)) {
    throw new DelegateError('invalid_state', `job ${jobId} is still ${job.status}`, { status: job.status });
  }
  if (job.status === 'lost' && readState(root, jobId).status !== 'lost') {
    throw new DelegateError('invalid_state', `job ${jobId} looks lost but is unconfirmed; run cancel to confirm it first`, {
      status: job.status,
    });
  }
  return {
    jobId,
    status: job.status,
    exitReason: job.exitReason,
    finalText: job.finalText,
    error: job.error,
    agent: job.agent,
    sessionId: job.sessionId,
    parentJobId: job.parentJobId,
    eventsPath: job.paths.events,
    stderrPath: job.paths.stderr,
  };
}

/** Send a control op to a live worker; terminal jobs refuse control with invalid_state. */
async function control(root: string, jobId: string, body: ControlRequest): Promise<object> {
  const state = readState(root, jobId);
  if (TERMINAL_STATUSES.includes(state.status)) {
    throw new DelegateError('invalid_state', `job ${jobId} is already ${state.status}`, { status: state.status });
  }
  let reply: Json;
  try {
    reply = await request(state.worker.socketPath, body);
  } catch (err) {
    const latest = readState(root, jobId);
    if (TERMINAL_STATUSES.includes(latest.status)) {
      throw new DelegateError('invalid_state', `job ${jobId} is already ${latest.status}`, { status: latest.status });
    }
    throw err;
  }
  if (!reply.ok) throw new DelegateError(reply.error.code, reply.error.message, reply.error.details);
  const { ok: _ok, ...rest } = reply;
  return { jobId, ...rest };
}

/**
 * The worker is unreachable. Record `lost` and release its locks only when neither the worker pid
 * nor the agent process group exists any more. Nothing is killed here: a bare pid proves no identity.
 */
function closeLostJob(root: string, jobId: string): { job: JobState } {
  const state = readState(root, jobId);
  // The worker may have written its terminal state just before it went away.
  if (TERMINAL_STATUSES.includes(state.status)) return { job: state };
  const { pid, childPgid } = state.worker;
  if (pid && pidExists(pid)) {
    throw new DelegateError('worker_unreachable', `worker socket is unreachable but pid ${pid} still exists; verify it manually`, {
      pid,
    });
  }
  if (childPgid && groupAlive(childPgid)) {
    throw new DelegateError(
      'worker_unreachable',
      `worker is gone but agent process group ${childPgid} still exists; verify and stop it manually, then cancel again`,
      { childPgid },
    );
  }
  const finishedAt = new Date().toISOString();
  const lost: JobState = {
    ...state,
    status: 'lost',
    exitReason: 'worker_error',
    error: { code: 'worker_lost', message: 'worker died without recording a terminal state' },
    updatedAt: finishedAt,
    finishedAt,
  };
  writeState(root, lost);
  releaseLocks(state.locks, jobId);
  return { job: lost };
}

/** Ask the worker to stop and wait until it has confirmed the agent exited and written a terminal state. */
async function cmdCancel(root: string, jobId: string): Promise<{ job: JobState }> {
  try {
    await control(root, jobId, { op: 'cancel' });
  } catch (err) {
    if (err instanceof DelegateError && err.code === 'worker_unreachable') return closeLostJob(root, jobId);
    throw err;
  }
  const deadline = Date.now() + CANCEL_WAIT_MS;
  while (Date.now() < deadline) {
    const state = readState(root, jobId);
    if (TERMINAL_STATUSES.includes(state.status)) return { job: state };
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  const { job } = await observe(root, jobId);
  if (TERMINAL_STATUSES.includes(job.status)) return { job };
  throw new DelegateError('worker_unreachable', `job ${jobId} did not finish within ${CANCEL_WAIT_MS}ms after cancel`, {
    status: job.status,
  });
}

function runCommand(root: string, cmd: Command, env: NodeJS.ProcessEnv): Promise<object> {
  switch (cmd.name) {
    case 'start':
      return cmdStart(root, cmd.values, env);
    case 'resume':
      return cmdResume(root, cmd.jobId, cmd.values, env);
    case 'status':
      return observe(root, cmd.jobId);
    case 'result':
      return cmdResult(root, cmd.jobId);
    case 'steer':
      return control(root, cmd.jobId, {
        op: 'steer',
        text: readTextFile(required(cmd.values, 'message-file'), 'message-file'),
      });
    case 'cancel':
      return cmdCancel(root, cmd.jobId);
  }
}

async function main(): Promise<void> {
  try {
    const cmd = parseCommand(process.argv.slice(2));
    const root = resolveStateRoot(cmd.values['state-dir'], process.env);
    const output = await runCommand(root, cmd, process.env);
    process.stdout.write(`${JSON.stringify({ ok: true, ...output })}\n`);
    process.exitCode = EXIT.OK;
  } catch (err) {
    const error = err instanceof DelegateError ? err : new DelegateError('internal', (err as Error | null)?.stack ?? String(err));
    process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    process.exitCode = error.exitCode;
  }
}

await main();
