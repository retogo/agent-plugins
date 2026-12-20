// Claude Code via `claude -p` with stream-json input/output.
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DelegateError, type Adapter, type AdapterContext, type JobState, type Json, type Outcome } from '../contract.mts';
import { errnoCode } from '../errors.mts';
import { onJsonLines, pidExists, processStartTime, writeJson } from '../proc.mts';

const STREAM_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
const SESSION_FILE = /^(\d+)\.json$/;
const SESSION_READ_ATTEMPTS = 5;
const SESSION_READ_RETRY_MS = 50;
/** `Sat Dec 19 10:01:50 2026`; other platforms may record the start time in another form. */
const PS_START_TIME = /^\w{3} \w{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}\s*$/;
const AUTO_MODE = 'auto';
const MODE_REQUEST_ID = 'set-auto-mode';
/** Claude decides each permission itself; what it would still ask about is denied, as nobody is there to answer. */
const PERMISSION_ARGS = ['--permission-mode', AUTO_MODE, '--permission-prompts', 'none'];

function buildArgs(job: Readonly<JobState>): string[] {
  return [
    ...STREAM_ARGS,
    ...PERMISSION_ARGS,
    ...(job.model ? ['--model', job.model] : []),
    ...(job.effort ? ['--effort', job.effort] : []),
    ...(job.resumeSessionId ? ['--resume', job.resumeSessionId] : []),
  ];
}

/** Claude Code rewrites these files in place, so a read can catch one half-written. */
async function readSession(path: string): Promise<Json> {
  for (let attempt = 1; ; attempt += 1) {
    const text = readFileSync(path, 'utf8');
    try {
      return JSON.parse(text);
    } catch {
      if (attempt === SESSION_READ_ATTEMPTS) {
        throw new DelegateError('invalid_state', `cannot tell which claude sessions are open: ${path} is not valid JSON`);
      }
      await new Promise((r) => setTimeout(r, SESSION_READ_RETRY_MS));
    }
  }
}

/** False when the file outlived its process and the pid now belongs to another one. */
function isSameProcess(pid: number, procStart: unknown): boolean {
  if (typeof procStart !== 'string' || !PS_START_TIME.test(procStart)) return true;
  const actual = processStartTime(pid);
  return actual === null || actual === procStart.trim();
}

/** Claude Code keeps one `<pid>.json` per running session and removes it on exit. */
export async function openSessionIds(env: NodeJS.ProcessEnv): Promise<string[]> {
  const dir = join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'sessions');
  const ids: string[] = [];
  try {
    for (const file of readdirSync(dir)) {
      const pid = Number(SESSION_FILE.exec(file)?.[1]);
      if (!pid || !pidExists(pid)) continue;
      const session = await readSession(join(dir, file)).catch((err) => {
        if (errnoCode(err) === 'ENOENT') return null;
        throw err;
      });
      if (session && isSameProcess(pid, session.procStart)) ids.push(session.sessionId);
    }
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') throw err;
  }
  return ids;
}

export function createAdapter(ctx: AdapterContext): Adapter {
  const { job } = ctx;
  const child = ctx.spawn('claude', buildArgs(job));
  let sessionId = job.resumeSessionId ?? '';
  let inputClosed = false;
  let lastResult: Json = null;
  let interruptSeq = 0;
  const modeReply = Promise.withResolvers<Json>();

  const sendUser = (text: string) =>
    writeJson(child.stdin, {
      type: 'user',
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
      session_id: sessionId,
    });
  function closeInput() {
    if (inputClosed) return;
    inputClosed = true;
    child.stdin.end();
  }

  onJsonLines(
    child.stdout,
    (msg) => {
      switch (msg.type) {
        case 'system':
          if (msg.subtype === 'init') {
            sessionId = msg.session_id;
            ctx.setSession(sessionId);
            ctx.setTurn(null);
          }
          ctx.event('system', msg);
          break;
        case 'assistant':
          ctx.event('assistant', { message: msg.message });
          break;
        case 'result':
          lastResult = msg;
          ctx.event('result', msg);
          // No pending steer can be guaranteed delivered after a result; let the CLI drain and exit.
          closeInput();
          break;
        case 'control_response':
          if (msg.response.request_id === MODE_REQUEST_ID) modeReply.resolve(msg.response);
          ctx.event('control_response', { request_id: msg.response.request_id, subtype: msg.response.subtype, error: msg.response.error });
          break;
        case 'control_request':
          ctx.event('unsupported_request', { subtype: msg.request?.subtype, request: msg.request });
          writeJson(child.stdin, {
            type: 'control_response',
            response: { subtype: 'error', request_id: msg.request_id, error: `unsupported control request: ${msg.request?.subtype}` },
          });
          break;
        default:
          ctx.event(msg.type ?? 'message', msg);
      }
    },
    (line) => ctx.event('protocol_error', { line }),
  );

  return {
    async start(prompt) {
      // --permission-mode falls back silently when auto is unavailable; this request says so before any work starts.
      writeJson(child.stdin, {
        type: 'control_request',
        request_id: MODE_REQUEST_ID,
        request: { subtype: 'set_permission_mode', mode: AUTO_MODE },
      });
      const reply = await modeReply.promise;
      if (reply.subtype !== 'success') throw new DelegateError('unsupported', `claude cannot run in auto mode: ${reply.error}`);
      if (ctx.stopRequested()) return;
      sendUser(prompt);
    },

    async steer(text) {
      if (inputClosed) throw new DelegateError('invalid_state', 'claude already produced its result; steer refused');
      sendUser(text);
      return { ack: 'queued' };
    },

    interrupt() {
      if (inputClosed) return;
      writeJson(child.stdin, { type: 'control_request', request_id: `interrupt-${++interruptSeq}`, request: { subtype: 'interrupt' } });
    },

    closeInput,

    exitOutcome({ code, signal }): Outcome | null {
      if (code !== 0 || signal) return null;
      if (!lastResult) return null;
      const finalText = typeof lastResult.result === 'string' ? lastResult.result : null;
      if (lastResult.is_error || lastResult.subtype !== 'success') {
        return {
          status: 'failed',
          exitReason: 'agent_error',
          finalText,
          error: { code: 'agent_error', message: finalText ?? lastResult.subtype, details: { subtype: lastResult.subtype } },
        };
      }
      return { status: 'completed', exitReason: 'completed', finalText, error: null };
    },
  };
}
