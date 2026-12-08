// Antigravity CLI via `agy acp` (Agent Client Protocol, JSON-RPC 2.0 over stdio). workspace-write only.
import { CLIENT_NAME, DelegateError } from '../contract.mjs';
import { JsonRpcPeer, METHOD_NOT_FOUND } from '../rpc.mjs';
import { onJsonLines } from '../proc.mjs';

const ACP_PROTOCOL_VERSION = 1;
const PERMISSION_METHOD = 'session/request_permission';
/** One-shot options only: an approval never widens into allow_always/reject_always. */
const OPTION_KIND_BY_DECISION = { allow: 'allow_once', deny: 'reject_once' };

const textPrompt = (text) => [{ type: 'text', text }];

function permissionOutcome(options, decision) {
  if (decision === 'cancel') return { outcome: 'cancelled' };
  const kind = OPTION_KIND_BY_DECISION[decision];
  const option = options?.find((o) => o.kind === kind);
  if (!option) throw new DelegateError('invalid_state', `agy offered no ${kind} option for this request`);
  return { outcome: 'selected', optionId: option.optionId };
}

/**
 * @param {import('../contract.mjs').AdapterContext} ctx
 * @returns {import('../contract.mjs').Adapter}
 */
export function createAdapter(ctx) {
  const { job } = ctx;
  if (job.mode !== 'workspace-write') throw new DelegateError('unsupported', 'agy has no enforceable read-only mode');
  const child = ctx.spawn('agy', ['acp', '--sandbox']);
  let sessionId = null;
  let text = '';
  /** session/load replays history as session/update; none of it belongs to this job's result. */
  let replaying = false;

  /** Only set options agy advertised for this session, and only to values it lists. */
  async function setConfigOption(configOptions, category, value) {
    const option = configOptions?.find((o) => o.category === category);
    if (!option) throw new DelegateError('unsupported', `agy advertises no ${category} config option`);
    const values = (option.options ?? []).map((o) => o.value);
    if (!values.includes(value)) {
      throw new DelegateError('unsupported', `agy ${category} "${value}" is not offered; choose one of ${values.join(', ')}`);
    }
    await rpc.request('session/set_config_option', { sessionId, configId: option.id, value });
    ctx.event('config_option_set', { configId: option.id, value });
  }

  const rpc = new JsonRpcPeer(child.stdin, {
    header: true,
    onNotification: ({ method, params }) => {
      if (method !== 'session/update') {
        ctx.event('notification', { method, params });
        return;
      }
      const { update } = params;
      if (replaying) {
        ctx.event('session_replay', update);
      } else if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        text += update.content.text;
        ctx.event('assistant_delta', { delta: update.content.text });
      } else {
        ctx.event('session_update', update);
      }
    },
    onRequest: ({ id, method, params }) => {
      if (method === PERMISSION_METHOD) {
        ctx.requestApproval({
          requestId: String(id),
          kind: method,
          request: params,
          respond: (decision) => rpc.respond(id, { outcome: permissionOutcome(params.options, decision) }),
        });
        return;
      }
      ctx.event('unsupported_request', { method, params });
      rpc.respondError(id, METHOD_NOT_FOUND, `${CLIENT_NAME} does not support ${method}`);
    },
  });
  onJsonLines(child.stdout, (msg) => rpc.handle(msg), (line) => ctx.event('protocol_error', { line }));
  child.on('exit', () => rpc.failAll('agy acp exited'));

  // Each session/prompt is an epoch. A steering prompt makes earlier prompts return early,
  // so the job is only finished by the latest epoch that agy did not reject.
  let latestEpoch = 0;
  /** @type {Map<number, import('../contract.mjs').Outcome>} */
  const settled = new Map();
  const rejected = new Set();

  function latestStanding() {
    let epoch = latestEpoch;
    while (rejected.has(epoch)) epoch -= 1;
    return epoch;
  }

  function finishIfLatestSettled() {
    const epoch = latestStanding();
    if (settled.has(epoch)) ctx.finish(settled.get(epoch));
  }

  /** @returns {import('../contract.mjs').Outcome} */
  function outcomeFor(result) {
    if (result.stopReason === 'end_turn') {
      return { status: 'completed', exitReason: 'completed', finalText: text || null, error: null };
    }
    return {
      status: 'failed',
      exitReason: result.stopReason === 'cancelled' ? 'interrupted' : 'agent_error',
      finalText: text || null,
      error: { code: 'agent_error', message: `stopReason ${result.stopReason}` },
    };
  }

  function sendPrompt(promptText) {
    latestEpoch += 1;
    const epoch = latestEpoch;
    rpc.request('session/prompt', { sessionId, prompt: textPrompt(promptText) }).then(
      (result) => {
        ctx.event('prompt_completed', { epoch, stopReason: result.stopReason });
        settled.set(epoch, outcomeFor(result));
        finishIfLatestSettled();
      },
      (err) => {
        ctx.event('prompt_failed', { epoch, message: err.message });
        if (epoch === 1) {
          ctx.finish({
            status: 'failed',
            exitReason: 'agent_error',
            finalText: text || null,
            error: { code: 'agent_error', message: err.message },
          });
          return;
        }
        // A rejected steering prompt does not end the job; the newest epoch still standing decides.
        rejected.add(epoch);
        finishIfLatestSettled();
      },
    );
  }

  return {
    async start(prompt) {
      const init = await rpc.request('initialize', { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} });
      let session;
      if (job.resumeSessionId) {
        if (!init.agentCapabilities?.loadSession) {
          throw new DelegateError('unsupported', 'agy did not advertise loadSession; cannot resume');
        }
        replaying = true;
        session = await rpc.request('session/load', { sessionId: job.resumeSessionId, cwd: job.cwd, mcpServers: [] });
        replaying = false;
        sessionId = job.resumeSessionId;
      } else {
        session = await rpc.request('session/new', { cwd: job.cwd, mcpServers: [] });
        sessionId = session.sessionId;
      }
      ctx.setSession(sessionId);
      if (job.model) await setConfigOption(session.configOptions, 'model', job.model);
      if (job.effort) await setConfigOption(session.configOptions, 'thought_level', job.effort);
      if (ctx.stopRequested()) return;
      ctx.setTurn(null);
      sendPrompt(prompt);
    },

    async steer(steerText) {
      if (settled.has(latestStanding())) throw new DelegateError('invalid_state', 'agy already finished the latest prompt');
      sendPrompt(steerText);
      return { ack: 'queued' };
    },

    interrupt() {
      if (sessionId) rpc.notify('session/cancel', { sessionId });
    },

    closeInput() {
      child.stdin.end();
    },
  };
}
