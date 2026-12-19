// Claude Code via `claude -p` with stream-json input/output and the stdio control protocol for permissions.
import { DelegateError, type Adapter, type AdapterContext, type JobState, type Json, type Outcome } from '../contract.mts';
import { onJsonLines, writeJson } from '../proc.mts';

const STREAM_ARGS = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'];
const READ_ONLY_TOOLS = 'Read,Glob,Grep';
const READ_ONLY_ARGS = [
  '--restricted',
  '--strict-mcp-config',
  '--mcp-config',
  '{"mcpServers":{}}',
  '--tools',
  READ_ONLY_TOOLS,
  '--allowedTools',
  READ_ONLY_TOOLS,
  '--permission-mode',
  'dontAsk',
];
/** Routes permission prompts to us as control_request can_use_tool. */
const WORKSPACE_WRITE_ARGS = ['--permission-mode', 'default', '--permission-prompt-tool', 'stdio'];
/** Tools that need an interactive human answer, which this relay cannot provide. */
const INTERACTIVE_TOOLS = new Set(['AskUserQuestion']);
const DENY_MESSAGE = 'Denied by the delegating agent';
const CANCEL_MESSAGE = 'The delegated job was cancelled';

function buildArgs(job: Readonly<JobState>): string[] {
  return [
    ...STREAM_ARGS,
    ...(job.mode === 'read-only' ? READ_ONLY_ARGS : WORKSPACE_WRITE_ARGS),
    ...(job.model ? ['--model', job.model] : []),
    ...(job.effort ? ['--effort', job.effort] : []),
    ...(job.resumeSessionId ? ['--resume', job.resumeSessionId] : []),
  ];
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
  const controlSuccess = (requestId: string, response: object) =>
    writeJson(child.stdin, { type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  const controlError = (requestId: string, error: string) =>
    writeJson(child.stdin, { type: 'control_response', response: { subtype: 'error', request_id: requestId, error } });

  function closeInput() {
    if (inputClosed) return;
    inputClosed = true;
    child.stdin.end();
  }

  function onControlRequest(msg: Json): void {
    const { request_id: requestId, request } = msg;
    if (request?.subtype !== 'can_use_tool') {
      ctx.event('unsupported_request', { subtype: request?.subtype, request });
      controlError(requestId, `unsupported control request: ${request?.subtype}`);
      return;
    }
    if (inputClosed) {
      // stdin is already closed after the result, so no answer could ever reach claude.
      ctx.event('approval_unanswerable', { requestId, request });
      return;
    }
    if (INTERACTIVE_TOOLS.has(request.tool_name)) {
      ctx.event('unsupported_request', { subtype: request.subtype, request });
      controlSuccess(requestId, { behavior: 'deny', message: `${request.tool_name} is not available in delegated jobs` });
      return;
    }
    ctx.requestApproval({
      requestId,
      kind: 'can_use_tool',
      request,
      respond: (decision) =>
        controlSuccess(
          requestId,
          decision === 'allow'
            ? { behavior: 'allow', updatedInput: request.input }
            : { behavior: 'deny', message: decision === 'cancel' ? CANCEL_MESSAGE : DENY_MESSAGE },
        ),
    });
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
        case 'control_request':
          onControlRequest(msg);
          break;
        case 'control_cancel_request':
          ctx.cancelApproval(msg.request_id);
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
