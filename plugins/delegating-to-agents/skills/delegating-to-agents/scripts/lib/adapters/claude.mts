// Claude Code via `claude -p` with stream-json input/output.
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DelegateError, failureOutcome, type Adapter, type AdapterContext, type JobState, type Json, type Outcome } from '../contract.mts';
import { errnoCode } from '../errors.mts';
import { onJsonLines, pidExists, writeJson } from '../proc.mts';

const STREAM_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
const AUTO_MODE = 'auto';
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

/** Claude Code keeps one `<pid>.json` per running session and removes it on exit. */
export function openSessionIds(env: NodeJS.ProcessEnv): string[] {
  const dir = join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'sessions');
  let files: string[];
  try {
    files = readdirSync(dir).filter((file) => file.endsWith('.json'));
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return [];
    throw err;
  }
  return files.flatMap((file) => {
    let session: Json;
    try {
      session = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return [];
      throw err;
    }
    return pidExists(session.pid) ? [session.sessionId] : [];
  });
}

export function createAdapter(ctx: AdapterContext): Adapter {
  const { job } = ctx;
  const child = ctx.spawn('claude', buildArgs(job));
  let sessionId = job.resumeSessionId ?? '';
  let inputClosed = false;
  let lastResult: Json = null;
  let interruptSeq = 0;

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
            if (msg.permissionMode !== AUTO_MODE) {
              const message = `claude started in permission mode ${msg.permissionMode}; ${AUTO_MODE} is not available here`;
              ctx.finish(failureOutcome('unsupported', message));
              break;
            }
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
