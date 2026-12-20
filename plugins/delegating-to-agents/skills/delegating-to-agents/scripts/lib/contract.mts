/**
 * Machine-readable contract shared by the CLI and the worker.
 * The persisted shape is also published as references/state.schema.json.
 */
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

export const AGENTS = ['codex', 'claude', 'agy'] as const;

/** `lost` is reported when a non-terminal job has no reachable worker. */
export const TERMINAL_STATUSES: readonly JobStatus[] = ['completed', 'failed', 'cancelled', 'lost'];
/** Jobs whose agent process is confirmed gone and whose session may be resumed. */
export const RESUMABLE_STATUSES: readonly JobStatus[] = ['completed', 'failed', 'cancelled'];

export const EXIT = Object.freeze({
  OK: 0,
  USAGE: 2,
  LOCKED: 3,
  INVALID_STATE: 4,
  UNAVAILABLE: 5,
});

const EXIT_BY_ERROR_CODE = Object.freeze({
  usage: EXIT.USAGE,
  not_found: EXIT.USAGE,
  nested_delegation: EXIT.USAGE,
  unsupported: EXIT.USAGE,
  locked: EXIT.LOCKED,
  invalid_state: EXIT.INVALID_STATE,
  worker_unreachable: EXIT.UNAVAILABLE,
  internal: EXIT.UNAVAILABLE,
});

/** How long the worker waits at each step of stopping an agent. */
export const STOP_TIMINGS_MS = Object.freeze({
  /** After a protocol cancel, how long the agent gets to wind down on its own. */
  protocolCancelGrace: 2000,
  /** After stdin is closed, how long the agent gets to exit before SIGTERM. */
  exitAfterInputClosed: 2000,
  sigtermGrace: 2000,
  sigkillWait: 10_000,
  /** Lets buffered stdout lines be processed after the process exits. */
  stdoutDrain: 500,
});
/** Longest a stop can take: protocol grace, stdin grace, then SIGTERM/SIGKILL for the leader and again for leftovers. */
export const WORST_CASE_STOP_MS =
  STOP_TIMINGS_MS.protocolCancelGrace +
  STOP_TIMINGS_MS.exitAfterInputClosed +
  2 * (STOP_TIMINGS_MS.sigtermGrace + STOP_TIMINGS_MS.sigkillWait) +
  STOP_TIMINGS_MS.stdoutDrain;

export const STATE_SCHEMA_VERSION = 3;
export const DEFAULT_TIMEOUT_SEC = 3600;
export const MAX_TIMEOUT_SEC = 86_400;
/** Levels of delegation when the user did not allow more: agents started by a job may not delegate. */
export const DEFAULT_MAX_DEPTH = 1;
export const MAX_DEPTH_LIMIT = 3;
/** Set for every agent a job starts: its own level, and the limit for what it may start in turn. */
export const DEPTH_ENV = 'DELEGATING_TO_AGENTS_DEPTH';
export const MAX_DEPTH_ENV = 'DELEGATING_TO_AGENTS_MAX_DEPTH';
/** The job an agent belongs to and the state directory it is recorded in, so that jobs it starts can be found again. */
export const JOB_ENV = 'DELEGATING_TO_AGENTS_JOB';
export const STATE_DIR_ENV = 'DELEGATING_TO_AGENTS_STATE_DIR';
/** Job ids, and the session ids of every supported agent. */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const CLIENT_NAME = 'delegating-to-agents';
export const CLIENT_VERSION = '0.3.1';

export class DelegateError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }

  get exitCode() {
    return EXIT_BY_ERROR_CODE[this.code] ?? EXIT.UNAVAILABLE;
  }

  toJSON() {
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) };
  }
}

export type Agent = (typeof AGENTS)[number];
export type JobStatus =
  | 'starting'
  | 'running'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'lost';
export type ExitReason =
  | 'completed'
  | 'agent_error'
  | 'interrupted'
  | 'timeout'
  | 'cancelled'
  | 'child_exit'
  | 'spawn_error'
  | 'unsupported'
  | 'worker_error';
export type ErrorCode = keyof typeof EXIT_BY_ERROR_CODE;

/** JSON received from another process. Its shape is the sender's protocol, which the compiler cannot verify. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

export interface LockRef {
  key: string;
  path: string;
}

export interface JobError {
  code: string;
  message: string;
  details?: unknown;
}

export interface JobState {
  schemaVersion: number;
  jobId: string;
  /** Finished job whose session this one continues. */
  parentJobId: string | null;
  /** Job whose agent started this one; null when the user's own agent did. */
  delegatedBy: string | null;
  agent: Agent;
  cwd: string;
  model: string | null;
  effort: string | null;
  timeoutSec: number;
  resumeSessionId: string | null;
  sessionId: string | null;
  activeTurnId: string | null;
  status: JobStatus;
  locks: LockRef[];
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  exitReason: ExitReason | null;
  finalText: string | null;
  error: JobError | null;
  worker: { pid: number | null; socketPath: string; childPid: number | null; childPgid: number | null };
  paths: { events: string; stderr: string; prompt: string };
}

export interface Outcome {
  status: 'completed' | 'failed';
  exitReason: ExitReason;
  /** Assistant answer text only; never reasoning or tool output. */
  finalText: string | null;
  error: JobError | null;
}

export function failureOutcome(exitReason: ExitReason, message: string, details?: unknown): Outcome {
  return { status: 'failed', exitReason, finalText: null, error: { code: exitReason, message, ...(details ? { details } : {}) } };
}

export type AgentProcess = ChildProcessByStdio<Writable, Readable, null>;

/** Services the worker gives an adapter. */
export interface AdapterContext {
  job: Readonly<JobState>;
  spawn: (command: string, args: string[]) => AgentProcess;
  event: (type: string, payload?: unknown) => void;
  setSession: (sessionId: string) => void;
  /** Marks the job running. */
  setTurn: (turnId: string | null) => void;
  /** Protocol-level completion; the worker then stops the process. */
  finish: (outcome: Outcome) => void;
  /** True once cancel or timeout began; the prompt must not be sent after that. */
  stopRequested: () => boolean;
}

export interface SteerAck {
  ack: 'accepted' | 'queued';
  turnId?: string;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface Adapter {
  start: (prompt: string) => Promise<void>;
  steer: (text: string) => Promise<SteerAck>;
  /** Protocol-level cancel; never signals processes. */
  interrupt: () => void;
  closeInput: () => void;
  exitOutcome?: (exit: ExitInfo) => Outcome | null;
}

export interface AdapterModule {
  createAdapter: (ctx: AdapterContext) => Adapter;
  /** Sessions open on a screen, which a job must not continue; null when the agent CLI refuses that itself. */
  openSessionIds: ((env: NodeJS.ProcessEnv) => string[] | Promise<string[]>) | null;
}

/** Requests the CLI sends to a worker over the control socket. */
export type ControlRequest =
  | { op: 'status' }
  | { op: 'steer'; text: string }
  | { op: 'cancel' };
