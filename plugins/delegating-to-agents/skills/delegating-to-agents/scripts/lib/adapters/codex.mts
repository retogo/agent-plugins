// Codex CLI via `codex app-server` (JSON-RPC over stdio, no jsonrpc header).
import {
  CLIENT_NAME,
  CLIENT_VERSION,
  DelegateError,
  type Adapter,
  type AdapterContext,
  type Json,
} from '../contract.mts';
import { JsonRpcPeer, METHOD_NOT_FOUND, RpcError } from '../rpc.mts';
import { onJsonLines } from '../proc.mts';

const APPROVAL_METHODS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval']);
/** Codex reviews requests to leave the sandbox itself instead of asking the client. */
const AUTO_POLICY = { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' };

/** What codex must report back; an account or managed config can override the request. */
const isAutoPolicy = (thread: Json): boolean =>
  thread.sandbox?.type === 'workspaceWrite' &&
  thread.approvalPolicy === AUTO_POLICY.approvalPolicy &&
  thread.approvalsReviewer === AUTO_POLICY.approvalsReviewer;

const textInput = (text: string) => [{ type: 'text', text }];

/** Codex refuses to continue an open session itself, with its writer lock. */
export const openSessionIds = null;

export function createAdapter(ctx: AdapterContext): Adapter {
  const { job } = ctx;
  const child = ctx.spawn('codex', ['app-server']);
  const messages: string[] = [];
  let threadId: string | null = null;
  let turnId: string | null = null;
  /** turn/completed can arrive in the same chunk as the turn/start response, before turnId is known. */
  const completedTurns = new Map<string, Json>();

  const rpc = new JsonRpcPeer(child.stdin, {
    header: false,
    onNotification: ({ method, params }) => {
      switch (method) {
        case 'item/agentMessage/delta':
          ctx.event('assistant_delta', { itemId: params.itemId, delta: params.delta });
          break;
        case 'item/completed':
          if (params.item?.type === 'agentMessage') messages.push(params.item.text);
          ctx.event('item_completed', { item: params.item });
          break;
        case 'turn/completed':
          ctx.event('turn_completed', params);
          if (params.turn?.id === turnId) finishTurn(params.turn);
          else completedTurns.set(params.turn?.id, params.turn);
          break;
        default:
          ctx.event('notification', { method, params });
      }
    },
    onRequest: ({ id, method, params }) => {
      if (APPROVAL_METHODS.has(method)) {
        ctx.event('permission_denied', { kind: method, request: params });
        rpc.respond(id, { decision: 'decline' });
        return;
      }
      ctx.event('unsupported_request', { method, params });
      rpc.respondError(id, METHOD_NOT_FOUND, `${CLIENT_NAME} does not support ${method}`);
    },
  });
  onJsonLines(child.stdout, (msg) => rpc.handle(msg), (line) => ctx.event('protocol_error', { line }));
  // 'close' fires after stdout is fully read, so no response still in the pipe is failed early.
  child.on('close', () => rpc.failAll('codex app-server exited'));

  function finishTurn(turn: Json): void {
    const finalText = messages.length ? messages.join('\n\n') : null;
    if (turn.status === 'completed') {
      ctx.finish({ status: 'completed', exitReason: 'completed', finalText, error: null });
    } else if (turn.status === 'interrupted') {
      ctx.finish({ status: 'failed', exitReason: 'interrupted', finalText, error: { code: 'interrupted', message: 'turn interrupted' } });
    } else {
      ctx.finish({
        status: 'failed',
        exitReason: 'agent_error',
        finalText,
        error: { code: 'agent_error', message: turn.error?.message ?? `turn ${turn.status}`, details: turn.error ?? undefined },
      });
    }
  }

  return {
    async start(prompt) {
      await rpc.request('initialize', { clientInfo: { name: CLIENT_NAME, title: CLIENT_NAME, version: CLIENT_VERSION } });
      rpc.notify('initialized');
      const threadParams = { cwd: job.cwd, ...AUTO_POLICY, ...(job.model ? { model: job.model } : {}) };
      const thread = job.resumeSessionId
        ? await rpc.request('thread/resume', { threadId: job.resumeSessionId, ...threadParams })
        : await rpc.request('thread/start', threadParams);
      if (!isAutoPolicy(thread)) {
        const { sandbox, approvalPolicy, approvalsReviewer } = thread;
        throw new DelegateError(
          'unsupported',
          `codex did not apply ${JSON.stringify(AUTO_POLICY)}: ${JSON.stringify({ sandbox, approvalPolicy, approvalsReviewer })}`,
        );
      }
      const sessionId: string = thread.thread.id;
      threadId = sessionId;
      ctx.setSession(sessionId);
      if (ctx.stopRequested()) return;
      const started = await rpc.request('turn/start', {
        threadId,
        input: textInput(prompt),
        ...(job.effort ? { effort: job.effort } : {}),
      });
      const startedId: string = started.turn.id;
      turnId = startedId;
      ctx.setTurn(startedId);
      if (completedTurns.has(startedId)) finishTurn(completedTurns.get(startedId));
    },

    async steer(text) {
      if (!turnId) throw new DelegateError('invalid_state', 'codex turn has not started yet');
      try {
        const res = await rpc.request('turn/steer', { threadId, expectedTurnId: turnId, input: textInput(text) });
        return { ack: 'accepted', turnId: res?.turnId ?? turnId };
      } catch (err) {
        if (err instanceof RpcError) throw new DelegateError('invalid_state', `codex rejected steer: ${err.message}`);
        throw err;
      }
    },

    interrupt() {
      if (!turnId) return;
      rpc.request('turn/interrupt', { threadId, turnId }).catch((err) => ctx.event('interrupt_failed', { message: err.message }));
    },

    closeInput() {
      child.stdin.end();
    },
  };
}
