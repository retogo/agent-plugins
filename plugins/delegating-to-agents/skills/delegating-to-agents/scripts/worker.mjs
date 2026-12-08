#!/usr/bin/env node
// Detached per-job worker: owns one agent process group, the control socket, state.json and events.jsonl.
import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { DEPTH_ENV, DelegateError } from './lib/contract.mjs';
import { serve } from './lib/ipc.mjs';
import { releaseLocks } from './lib/locks.mjs';
import { groupAlive, signalGroup, spawnAgent, waitUntil } from './lib/proc.mjs';
import { RpcError } from './lib/rpc.mjs';
import { EventLog, readState, writeState } from './lib/store.mjs';
const READY_FD = 3;
/** After a protocol cancel, how long the agent gets to wind down on its own. */
const PROTOCOL_CANCEL_GRACE_MS = 2000;
/** After stdin is closed, how long the agent gets to exit before SIGTERM. */
const EXIT_AFTER_INPUT_CLOSED_MS = 2000;
const SIGTERM_GRACE_MS = 2000;
const SIGKILL_WAIT_MS = 10_000;
/** Lets buffered stdout lines be processed after the process exits. */
const STDOUT_DRAIN_MS = 500;

const [root, jobId] = process.argv.slice(2);
let state = readState(root, jobId);
const events = new EventLog(state.paths.events);
const approvals = new Map();
const now = () => new Date().toISOString();

let adapter = null;
let child = null;
let childExited = false;
let exitInfo = { code: null, signal: null };
/** @type {import('./lib/contract.mjs').Outcome|null} */
let outcome = null;
let stopReason = null;
let shuttingDown = false;
let server = null;

function update(patch) {
  state = { ...state, ...patch, updatedAt: now() };
  writeState(root, state);
}

function setOutcome(next) {
  if (!outcome) outcome = next;
  shutdown();
}

function failureOutcome(exitReason, message, details) {
  return { status: 'failed', exitReason, finalText: null, error: { code: exitReason, message, ...(details ? { details } : {}) } };
}

/** @type {import('./lib/contract.mjs').AdapterContext} */
const ctx = {
  job: state,
  spawn(command, args) {
    const stderrFd = openSync(state.paths.stderr, 'a', 0o600);
    child = spawnAgent(command, args, { cwd: state.cwd, env: { ...process.env, [DEPTH_ENV]: '1' }, stderrFd });
    closeSync(stderrFd);
    child.stdin.on('error', (err) => events.append('stdin_error', { message: err.message }));
    child.on('error', (err) => {
      events.append('spawn_error', { command, message: err.message });
      if (!child.pid) {
        childExited = true;
        setOutcome(failureOutcome('spawn_error', `${command} could not be started: ${err.message}`));
      }
    });
    child.on('exit', (code, signal) => {
      childExited = true;
      exitInfo = { code, signal };
      events.append('process_exit', exitInfo);
      /** @type {Promise<void>} */
      const drained = new Promise((r) => (child.stdout.readableEnded ? r() : child.stdout.once('end', r)));
      Promise.race([drained, new Promise((r) => setTimeout(r, STDOUT_DRAIN_MS))]).then(onChildExit);
    });
    if (child.pid) {
      update({ worker: { ...state.worker, childPid: child.pid, childPgid: child.pid } });
      events.append('process_spawned', { command, args, pid: child.pid });
    }
    return child;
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
  requestApproval({ requestId, kind, request, respond }) {
    if (state.mode === 'read-only' || stopReason || shuttingDown) {
      const decision = state.mode === 'read-only' ? 'deny' : 'cancel';
      respond(decision);
      events.append('approval_auto_resolved', { requestId, kind, request, decision });
      return;
    }
    approvals.set(requestId, respond);
    update({
      status: 'waiting_approval',
      pendingApprovals: [...state.pendingApprovals, { requestId, kind, request, requestedAt: now() }],
    });
    events.append('approval_requested', { requestId, kind, request });
  },
  cancelApproval(requestId) {
    if (!approvals.delete(requestId)) return;
    removePending(requestId);
    events.append('approval_withdrawn', { requestId });
  },
  finish: (next) => setOutcome(next),
};

function removePending(requestId) {
  const pendingApprovals = state.pendingApprovals.filter((p) => p.requestId !== requestId);
  const status = state.status === 'waiting_approval' && pendingApprovals.length === 0 ? 'running' : state.status;
  update({ pendingApprovals, status });
}

function onChildExit() {
  if (!outcome && !stopReason) {
    const fromAdapter = adapter?.exitOutcome?.(exitInfo) ?? null;
    outcome =
      fromAdapter ??
      failureOutcome('child_exit', `${state.agent} exited before finishing (code ${exitInfo.code}, signal ${exitInfo.signal})`);
  }
  shutdown();
}

function stop(reason) {
  if (stopReason || shuttingDown) return;
  stopReason = reason;
  update({ status: 'cancelling', pendingApprovals: [] });
  events.append('stop_requested', { reason });
  for (const [requestId, respond] of approvals) {
    approvals.delete(requestId);
    try {
      respond('cancel');
    } catch (err) {
      events.append('approval_cancel_failed', { requestId, message: err.message });
    }
  }
  adapter?.interrupt();
  waitUntil(() => shuttingDown || childExited, PROTOCOL_CANCEL_GRACE_MS).then(() => shutdown());
}

async function terminateProcessGroup() {
  if (!child?.pid) return;
  const pgid = child.pid;
  if (!childExited) {
    adapter.closeInput();
    if (!(await waitUntil(() => childExited, EXIT_AFTER_INPUT_CLOSED_MS))) {
      events.append('signal', { signal: 'SIGTERM', pgid });
      signalGroup(pgid, 'SIGTERM');
      if (!(await waitUntil(() => childExited, SIGTERM_GRACE_MS))) {
        events.append('signal', { signal: 'SIGKILL', pgid });
        signalGroup(pgid, 'SIGKILL');
        await waitUntil(() => childExited, SIGKILL_WAIT_MS);
      }
    }
  }
  if (childExited && groupAlive(pgid)) {
    events.append('signal', { signal: 'SIGTERM', pgid, leftover: true });
    signalGroup(pgid, 'SIGTERM');
    if (!(await waitUntil(() => !groupAlive(pgid), SIGTERM_GRACE_MS))) {
      events.append('signal', { signal: 'SIGKILL', pgid, leftover: true });
      signalGroup(pgid, 'SIGKILL');
      await waitUntil(() => !groupAlive(pgid), SIGKILL_WAIT_MS);
    }
  }
}

function finalOutcome() {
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
  const final = processGone
    ? finalOutcome()
    : failureOutcome('worker_error', 'agent process group did not exit after SIGKILL; locks are kept');
  update({ ...final, pendingApprovals: [], finishedAt: now() });
  events.append('job_finished', final);
  // A surviving agent may still write, so its locks stay until someone verifies it is gone.
  if (processGone) releaseLocks(state.locks, jobId);
  server?.close();
  rmSync(state.worker.socketPath, { force: true });
  process.exit(0);
}

async function handleControl(req) {
  switch (req.op) {
    case 'status':
      return { job: state, workerAlive: true };
    case 'steer': {
      if (stopReason || shuttingDown) throw new DelegateError('invalid_state', 'job is finishing; steer refused');
      if (state.status !== 'running') throw new DelegateError('invalid_state', `cannot steer while ${state.status}`);
      const ack = await adapter.steer(req.text);
      events.append('steer', { text: req.text, ...ack });
      return { steer: ack, status: state.status };
    }
    case 'approve': {
      const respond = approvals.get(req.requestId);
      if (!respond || stopReason || shuttingDown) {
        throw new DelegateError('invalid_state', `no pending approval ${req.requestId}`);
      }
      respond(req.decision);
      approvals.delete(req.requestId);
      removePending(req.requestId);
      events.append('approval_resolved', { requestId: req.requestId, decision: req.decision });
      return { requestId: req.requestId, decision: req.decision, status: state.status };
    }
    case 'cancel':
      if (stopReason || shuttingDown) throw new DelegateError('invalid_state', 'job is already finishing');
      stop('cancelled');
      return { accepted: true, status: state.status };
    default:
      throw new DelegateError('usage', `unknown op ${req.op}`);
  }
}

function adapterStartFailure(err) {
  if (err instanceof DelegateError && err.code === 'unsupported') return failureOutcome('unsupported', err.message);
  if (err instanceof RpcError) return failureOutcome('agent_error', err.message, err.rpc);
  return failureOutcome('worker_error', err?.message ?? String(err));
}

process.on('uncaughtException', (err) => {
  events.append('worker_error', { message: err.stack ?? String(err) });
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
  const { createAdapter } = await import(`./lib/adapters/${state.agent}.mjs`);
  adapter = createAdapter(ctx);
  await adapter.start(readFileSync(state.paths.prompt, 'utf8'));
} catch (err) {
  events.append('start_failed', { message: err.message });
  if (!childExited) setOutcome(adapterStartFailure(err));
}
