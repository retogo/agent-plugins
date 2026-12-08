/**
 * Machine-readable contract shared by the CLI and the worker.
 * The persisted shape is also published as references/state.schema.json.
 */

export const AGENTS = /** @type {const} */ (['codex', 'claude', 'agy']);
export const MODES = /** @type {const} */ (['read-only', 'workspace-write']);
export const DECISIONS = /** @type {const} */ (['allow', 'deny']);

/** `lost` is reported when a non-terminal job has no reachable worker. */
/** @type {readonly JobStatus[]} */
export const TERMINAL_STATUSES = (['completed', 'failed', 'cancelled', 'lost']);
/** Jobs whose agent process is confirmed gone and whose session may be resumed. */
/** @type {readonly JobStatus[]} */
export const RESUMABLE_STATUSES = (['completed', 'failed', 'cancelled']);

/** How read-only is enforced per agent; agents absent here reject read-only. */
export const READ_ONLY_ENFORCEMENT = Object.freeze({
  codex: 'codex-sandbox-read-only',
  claude: 'claude-read-tools-only',
});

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

export const STATE_SCHEMA_VERSION = 1;
export const DEFAULT_TIMEOUT_SEC = 3600;
export const MAX_TIMEOUT_SEC = 86_400;
export const DEPTH_ENV = 'DELEGATING_TO_AGENTS_DEPTH';
export const CLIENT_NAME = 'delegating-to-agents';
export const CLIENT_VERSION = '0.1.0';

export class DelegateError extends Error {
  /**
   * @param {keyof typeof EXIT_BY_ERROR_CODE} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details) {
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

/**
 * @typedef {'codex'|'claude'|'agy'} Agent
 * @typedef {'read-only'|'workspace-write'} Mode
 * @typedef {'starting'|'running'|'waiting_approval'|'cancelling'|'completed'|'failed'|'cancelled'|'lost'} JobStatus
 * @typedef {'completed'|'agent_error'|'interrupted'|'timeout'|'cancelled'|'child_exit'|'spawn_error'|'unsupported'|'worker_error'} ExitReason
 *
 * @typedef {object} PendingApproval
 * @property {string} requestId   Id to pass to `approve --request-id`.
 * @property {string} kind        Agent protocol method or subtype that asked.
 * @property {unknown} request    Full request payload exactly as the agent sent it.
 * @property {string} requestedAt ISO timestamp.
 *
 * @typedef {object} LockRef
 * @property {'writer'|'session'} kind
 * @property {string} key
 * @property {string} path
 *
 * @typedef {object} JobState
 * @property {number} schemaVersion
 * @property {string} jobId
 * @property {string|null} parentJobId
 * @property {Agent} agent
 * @property {Mode} mode
 * @property {string|null} readOnlyEnforcement
 * @property {string} cwd
 * @property {string|null} model
 * @property {string|null} effort
 * @property {number} timeoutSec
 * @property {string|null} resumeSessionId
 * @property {string|null} sessionId
 * @property {string|null} activeTurnId
 * @property {JobStatus} status
 * @property {PendingApproval[]} pendingApprovals
 * @property {LockRef[]} locks
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {string|null} finishedAt
 * @property {ExitReason|null} exitReason
 * @property {string|null} finalText
 * @property {{code: string, message: string, details?: unknown}|null} error
 * @property {{pid: number|null, socketPath: string, childPid: number|null, childPgid: number|null}} worker
 * @property {{events: string, stderr: string, prompt: string}} paths
 *
 * @typedef {object} Outcome
 * @property {'completed'|'failed'} status
 * @property {ExitReason} exitReason
 * @property {string|null} finalText  Assistant answer text only; never reasoning or tool output.
 * @property {{code: string, message: string, details?: unknown}|null} error
 *
 * @typedef {object} ApprovalRequest
 * @property {string} requestId
 * @property {string} kind
 * @property {unknown} request
 * @property {(decision: 'allow'|'deny'|'cancel') => void} respond  May throw DelegateError if the decision cannot be expressed.
 *
 * @typedef {object} AdapterContext  Services the worker gives an adapter.
 * @property {Readonly<JobState>} job
 * @property {(command: string, args: string[]) => import('node:child_process').ChildProcessByStdio<import('node:stream').Writable, import('node:stream').Readable, null>} spawn
 * @property {(type: string, payload?: unknown) => void} event
 * @property {(sessionId: string) => void} setSession
 * @property {(turnId: string|null) => void} setTurn  Marks the job running.
 * @property {(req: ApprovalRequest) => void} requestApproval
 * @property {(requestId: string) => void} cancelApproval
 * @property {(outcome: Outcome) => void} finish  Protocol-level completion; the worker then stops the process.
 * @property {() => boolean} stopRequested  True once cancel or timeout began; the prompt must not be sent after that.
 *
 * @typedef {object} Adapter
 * @property {(prompt: string) => Promise<void>} start
 * @property {(text: string) => Promise<{ack: 'accepted'|'queued', turnId?: string}>} steer
 * @property {() => void} interrupt  Protocol-level cancel; never signals processes.
 * @property {() => void} closeInput
 * @property {(exit: {code: number|null, signal: string|null}) => Outcome|null} [exitOutcome]
 */
