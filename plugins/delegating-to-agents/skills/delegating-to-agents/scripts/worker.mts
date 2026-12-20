#!/usr/bin/env node
// Detached per-job worker: owns one agent process group, the control socket, state.json and events.jsonl.
import { spawn } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import type { Server } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DelegateError,
  STOP_TIMINGS_MS,
  failureOutcome,
  type Adapter,
  type AdapterContext,
  type AgentProcess,
  type ControlRequest,
  type ExitInfo,
  type JobState,
  type Outcome,
} from './lib/contract.mts';
import { loadAdapter } from './lib/adapters/index.mts';
import { errorMessage } from './lib/errors.mts';
import { serve } from './lib/ipc.mts';
import { releaseLocks } from './lib/locks.mts';
import { groupAlive, signalGroup, spawnAgent, waitUntil } from './lib/proc.mts';
import { RpcError } from './lib/rpc.mts';
import { EventLog, readState, unfinishedJobsStartedBy, writeState } from './lib/store.mts';

type StopReason = 'cancelled' | 'timeout';
/** What the job ends with: the agent's own outcome, or a cancellation, which only the worker decides. */
type FinalOutcome = Omit<Outcome, 'status'> & { status: Outcome['status'] | 'cancelled' };

const READY_FD = 3;
const DELEGATE = join(dirname(fileURLToPath(import.meta.url)), 'delegate.mts');
const {
  protocolCancelGrace: PROTOCOL_CANCEL_GRACE_MS,
  exitAfterInputClosed: EXIT_AFTER_INPUT_CLOSED_MS,
  sigtermGrace: SIGTERM_GRACE_MS,
  sigkillWait: SIGKILL_WAIT_MS,
  stdoutDrain: STDOUT_DRAIN_MS,
} = STOP_TIMINGS_MS;

const [root, jobId] = process.argv.slice(2);
let state = readState(root, jobId);
// Cancelled before this process got to run.
if (state.status !== 'starting') process.exit(0);
const events = new EventLog(state.paths.events);
const now = () => new Date().toISOString();

let adapter: Adapter | null = null;
let child: AgentProcess | null = null;
let childExited = false;
let exitInfo: ExitInfo = { code: null, signal: null };
let outcome: Outcome | null = null;
let stopReason: StopReason | null = null;
let shuttingDown = false;
let server: Server | null = null;

function update(patch: Partial<JobState>): void {
  state = { ...state, ...patch, updatedAt: now() };
  writeState(root, state);
}

function setOutcome(next: Outcome): void {
  if (!outcome) outcome = next;
  shutdown();
}

const ctx: AdapterContext = {
  job: state,
  spawn(command, args) {
    const stderrFd = openSync(state.paths.stderr, 'a', 0o600);
    const proc = spawnAgent(command, args, { cwd: state.cwd, env: process.env, stderrFd });
    child = proc;
    closeSync(stderrFd);
    proc.stdin.on('error', (err) => events.append('stdin_error', { message: err.message }));
    proc.on('error', (err) => {
      events.append('spawn_error', { command, message: err.message });
      if (!proc.pid) {
        childExited = true;
        setOutcome(failureOutcome('spawn_error', `${command} could not be started: ${err.message}`));
      }
    });
    proc.on('exit', (code, signal) => {
      childExited = true;
      exitInfo = { code, signal };
      events.append('process_exit', exitInfo);
      const drained = new Promise<void>((r) => {
        if (proc.stdout.readableEnded) r();
        else proc.stdout.once('end', r);
      });
      Promise.race([drained, new Promise((r) => setTimeout(r, STDOUT_DRAIN_MS))]).then(onChildExit);
    });
    if (proc.pid) {
      update({ worker: { ...state.worker, childPid: proc.pid, childPgid: proc.pid } });
      events.append('process_spawned', { command, args, pid: proc.pid });
    }
    return proc;
  },
  event: (type, payload) => events.append(type, payload),
  setSession(sessionId) {
    update({ sessionId });
    events.append('session_ready', { sessionId });
  },
  setTurn(turnId) {
    update({ activeTurnId: turnId, ...(state.status === 'starting' ? { status: 'running' } : {}) });
    events.append('turn_started', { turnId });
  },
  finish: (next) => setOutcome(next),
  stopRequested: () => Boolean(stopReason) || shuttingDown,
};

function onChildExit() {
  if (!outcome && !stopReason) {
    const fromAdapter = adapter?.exitOutcome?.(exitInfo) ?? null;
    outcome =
      fromAdapter ??
      failureOutcome('child_exit', `${state.agent} exited before finishing (code ${exitInfo.code}, signal ${exitInfo.signal})`);
  }
  shutdown();
}

function stop(reason: StopReason): void {
  if (stopReason || shuttingDown) return;
  stopReason = reason;
  update({ status: 'cancelling' });
  events.append('stop_requested', { reason });
  adapter?.interrupt();
  waitUntil(() => shuttingDown || childExited, PROTOCOL_CANCEL_GRACE_MS).then(() => shutdown());
}

function signal(pgid: number, name: NodeJS.Signals, extra: object = {}): void {
  events.append('signal', { signal: name, pgid, ...extra });
  const failure = signalGroup(pgid, name);
  if (failure) events.append('signal_failed', { signal: name, pgid, code: failure });
}

async function terminateProcessGroup() {
  if (!child?.pid) return;
  const pgid = child.pid;
  if (!childExited) {
    adapter?.closeInput();
    if (!(await waitUntil(() => childExited, EXIT_AFTER_INPUT_CLOSED_MS))) {
      signal(pgid, 'SIGTERM');
      if (!(await waitUntil(() => childExited, SIGTERM_GRACE_MS))) {
        signal(pgid, 'SIGKILL');
        await waitUntil(() => childExited, SIGKILL_WAIT_MS);
      }
    }
  }
  if (childExited && groupAlive(pgid)) {
    signal(pgid, 'SIGTERM', { leftover: true });
    if (!(await waitUntil(() => !groupAlive(pgid), SIGTERM_GRACE_MS))) {
      signal(pgid, 'SIGKILL', { leftover: true });
      await waitUntil(() => !groupAlive(pgid), SIGKILL_WAIT_MS);
    }
  }
}

/** Jobs run in process groups of their own, so stopping our agent does not reach the ones it started. */
async function cancelNestedJobs(): Promise<string[]> {
  const tried = new Set<string>();
  for (;;) {
    const unfinished = unfinishedJobsStartedBy(root, jobId);
    const fresh = unfinished.filter((id) => !tried.has(id));
    if (fresh.length === 0) return unfinished;
    events.append('nested_cancel', { jobIds: fresh });
    await Promise.all(
      fresh.map((id) => {
        tried.add(id);
        const cancel = spawn(process.execPath, [DELEGATE, 'cancel', id, '--state-dir', root], { stdio: 'ignore' });
        return new Promise((r) => cancel.once('close', r));
      }),
    );
  }
}

function finalOutcome(): FinalOutcome | null {
  if (stopReason === 'cancelled') {
    return { status: 'cancelled', exitReason: 'cancelled', finalText: outcome?.finalText ?? null, error: null };
  }
  if (stopReason === 'timeout') {
    return { ...failureOutcome('timeout', `exceeded ${state.timeoutSec}s`), finalText: outcome?.finalText ?? null };
  }
  return outcome;
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await terminateProcessGroup();
  const processGone = !child?.pid || (childExited && !groupAlive(child.pid));
  const nestedLeft = stopReason ? await cancelNestedJobs() : [];
  let final = finalOutcome();
  if (nestedLeft.length > 0) final = failureOutcome('worker_error', `nested jobs could not be stopped: ${nestedLeft.join(', ')}`);
  if (!processGone) final = failureOutcome('worker_error', 'agent process group did not exit after SIGKILL; locks are kept');
  update({ ...final, finishedAt: now() });
  events.append('job_finished', final);
  // A surviving agent may still write, so its locks stay until someone verifies it is gone.
  if (processGone) releaseLocks(state.locks, jobId);
  server?.close();
  rmSync(state.worker.socketPath, { force: true });
  process.exit(0);
}

async function handleControl(req: ControlRequest): Promise<object> {
  switch (req.op) {
    case 'status':
      return { job: state, workerAlive: true };
    case 'steer': {
      if (stopReason || shuttingDown) throw new DelegateError('invalid_state', 'job is finishing; steer refused');
      if (state.status !== 'running') throw new DelegateError('invalid_state', `cannot steer while ${state.status}`);
      if (!adapter) throw new DelegateError('invalid_state', 'agent has not started yet');
      const ack = await adapter.steer(req.text);
      events.append('steer', { text: req.text, ...ack });
      return { steer: ack, status: state.status };
    }
    case 'cancel':
      // A stop already under way (timeout, earlier cancel, normal finish) ends the job; the caller waits for it.
      stop('cancelled');
      return { accepted: true, status: state.status };
    default:
      throw new DelegateError('usage', `unknown op ${(req as { op: string }).op}`);
  }
}

function adapterStartFailure(err: unknown): Outcome {
  if (err instanceof DelegateError && err.code === 'unsupported') return failureOutcome('unsupported', err.message);
  if (err instanceof RpcError) return failureOutcome('agent_error', err.message, err.rpc);
  return failureOutcome('worker_error', errorMessage(err));
}

/** Exit code when the worker dies during its own shutdown; state stays non-terminal and status reports lost. */
const SHUTDOWN_FAILURE_EXIT_CODE = 1;

process.on('uncaughtException', (err) => {
  events.append('worker_error', { message: err.stack ?? String(err) });
  // shutdown() itself failed, so it cannot be retried; leave the job for status and cancel to report as lost.
  if (shuttingDown) process.exit(SHUTDOWN_FAILURE_EXIT_CODE);
  setOutcome(failureOutcome('worker_error', err.message));
});
process.on('SIGTERM', () => stop('cancelled'));
process.on('SIGHUP', () => {});

update({ worker: { ...state.worker, pid: process.pid } });
server = await serve(state.worker.socketPath, handleControl);
events.append('worker_ready', { pid: process.pid, socketPath: state.worker.socketPath });
writeSync(READY_FD, 'ready\n');
closeSync(READY_FD);

setTimeout(() => stop('timeout'), state.timeoutSec * 1000);
try {
  const { createAdapter } = await loadAdapter(state.agent);
  if (!ctx.stopRequested()) adapter = createAdapter(ctx);
  await adapter?.start(readFileSync(state.paths.prompt, 'utf8'));
} catch (err) {
  events.append('start_failed', { message: errorMessage(err) });
  if (!childExited) setOutcome(adapterStartFailure(err));
}
