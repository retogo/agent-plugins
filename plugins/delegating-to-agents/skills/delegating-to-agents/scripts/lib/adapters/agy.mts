// Antigravity CLI via `agy acp` (Agent Client Protocol, JSON-RPC 2.0 over stdio).
import { spawnSync } from 'node:child_process';
import {
  CLIENT_NAME,
  CLIENT_VERSION,
  DelegateError,
  type Adapter,
  type AdapterContext,
  type Json,
  type Outcome,
} from '../contract.mts';
import { JsonRpcPeer, METHOD_NOT_FOUND, TransportClosedError } from '../rpc.mts';
import { onJsonLines } from '../proc.mts';
import { errorMessage } from '../errors.mts';

const AGY_LIST_TIMEOUT_MS = 15_000;
/** `<id>  <size> <unit>  <date> <time>  active  <title>`: a running agy process holds the conversation. */
const AGY_OPEN_ROW = /^(\S+)\s+[\d.]+ \S+\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}\s+active\s/;
const ACP_PROTOCOL_VERSION = 1;
const PERMISSION_METHOD = 'session/request_permission';
/** Approves edits and safe commands; whatever it still asks about is rejected. */
const AUTO_MODE = 'auto';
const REJECT_KIND = 'reject_once';

interface PermissionOption {
  optionId: string;
  kind: string;
}

interface ConfigValue {
  value: string;
}

interface ConfigOption {
  id: string;
  category: string;
  options?: (ConfigValue | { options: ConfigValue[] })[];
}

const textPrompt = (text: string) => [{ type: 'text', text }];

function rejection(options: PermissionOption[]): object {
  const option = options.find((o) => o.kind === REJECT_KIND);
  return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' };
}

/** Conversations a running agy process holds. */
export function openSessionIds(): string[] {
  const res = spawnSync('agy', ['conversations', 'list', '--limit', '0'], { encoding: 'utf8', timeout: AGY_LIST_TIMEOUT_MS });
  if (res.error || res.status !== 0) {
    throw new DelegateError('internal', `agy conversations list failed: ${res.error ? errorMessage(res.error) : res.stderr.trim()}`);
  }
  return res.stdout.split('\n').flatMap((line) => AGY_OPEN_ROW.exec(line)?.[1] ?? []);
}

export function createAdapter(ctx: AdapterContext): Adapter {
  const { job } = ctx;
  const child = ctx.spawn('agy', ['acp', '--sandbox']);
  let sessionId: string | null = null;
  let text = '';
  /** Set when a steering prompt is sent, so its answer starts a new paragraph. */
  let paragraphBreak = false;
  /** session/load replays history as session/update; none of it belongs to this job's result. */
  let replaying = false;

  /**
   * Only set options agy advertised for this session, and only to values it lists. Options may be flat
   * or grouped. Returns the session's options after the change, since one choice can change another's values.
   */
  async function setConfigOption(
    configOptions: ConfigOption[] | undefined,
    category: string,
    value: string,
  ): Promise<ConfigOption[] | undefined> {
    const option = configOptions?.find((o) => o.category === category);
    if (!option) throw new DelegateError('unsupported', `agy advertises no ${category} config option`);
    const values = (option.options ?? []).flatMap((o) => ('options' in o && Array.isArray(o.options) ? o.options : [o as ConfigValue])).map((o) => o.value);
    if (!values.includes(value)) {
      throw new DelegateError('unsupported', `agy ${category} "${value}" is not offered; choose one of ${values.join(', ')}`);
    }
    const res = await rpc.request('session/set_config_option', { sessionId, configId: option.id, value });
    ctx.event('config_option_set', { configId: option.id, value });
    return res?.configOptions ?? configOptions;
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
        if (paragraphBreak && text) text += '\n\n';
        paragraphBreak = false;
        text += update.content.text;
        ctx.event('assistant_delta', { delta: update.content.text });
      } else {
        ctx.event('session_update', update);
      }
    },
    onRequest: ({ id, method, params }) => {
      if (method === PERMISSION_METHOD) {
        ctx.event('permission_denied', { kind: method, request: params });
        rpc.respond(id, { outcome: rejection(params.options) });
        return;
      }
      ctx.event('unsupported_request', { method, params });
      rpc.respondError(id, METHOD_NOT_FOUND, `${CLIENT_NAME} does not support ${method}`);
    },
  });
  onJsonLines(child.stdout, (msg) => rpc.handle(msg), (line) => ctx.event('protocol_error', { line }));
  // 'close' fires after stdout is fully read, so no response still in the pipe is failed early.
  child.on('close', () => rpc.failAll('agy acp exited'));

  // Each session/prompt is an epoch. A steering prompt makes earlier prompts return early,
  // so the job is only finished by the latest epoch that agy did not reject.
  let latestEpoch = 0;
  const settled = new Map<number, Outcome>();
  const rejected = new Set<number>();

  /** Newest epoch at or below `from` that agy did not reject; 0 when there is none. */
  function standingFrom(from: number): number {
    let epoch = from;
    while (rejected.has(epoch)) epoch -= 1;
    return epoch;
  }

  const latestStanding = () => standingFrom(latestEpoch);

  function finishIfLatestSettled() {
    const settledOutcome = settled.get(latestStanding());
    if (settledOutcome) ctx.finish(settledOutcome);
  }

  function outcomeFor(result: Json): Outcome {
    if (result.stopReason === 'end_turn') {
      return { status: 'completed', exitReason: 'completed', finalText: text || null, error: null };
    }
    const interrupted = result.stopReason === 'cancelled';
    return {
      status: 'failed',
      exitReason: interrupted ? 'interrupted' : 'agent_error',
      finalText: text || null,
      error: { code: interrupted ? 'interrupted' : 'agent_error', message: `stopReason ${result.stopReason}` },
    };
  }

  function sendPrompt(promptText: string): void {
    latestEpoch += 1;
    const epoch = latestEpoch;
    paragraphBreak = epoch > 1;
    rpc.request('session/prompt', { sessionId, prompt: textPrompt(promptText) }).then(
      (result) => {
        ctx.event('prompt_completed', { epoch, stopReason: result.stopReason });
        settled.set(epoch, outcomeFor(result));
        finishIfLatestSettled();
      },
      (err: unknown) => {
        const message = errorMessage(err);
        ctx.event('prompt_failed', { epoch, message });
        // The worker judges a dead process from its exit status.
        if (err instanceof TransportClosedError) return;
        // agy refuses a steering prompt while the prompt before it is still running. Once that earlier
        // prompt has returned, agy took the steer over, so its failure is the job's failure.
        const previous = standingFrom(epoch - 1);
        if (previous > 0 && !settled.has(previous)) {
          rejected.add(epoch);
        } else {
          settled.set(epoch, {
            status: 'failed',
            exitReason: 'agent_error',
            finalText: text || null,
            error: { code: 'agent_error', message },
          });
        }
        finishIfLatestSettled();
      },
    );
  }

  return {
    async start(prompt) {
      const init = await rpc.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
      });
      if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new DelegateError('unsupported', `agy answered ACP protocol version ${init.protocolVersion}; only ${ACP_PROTOCOL_VERSION} is supported`);
      }
      if (ctx.stopRequested()) return;
      let session: Json;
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
        sessionId = session.sessionId as string;
      }
      ctx.setSession(sessionId);
      let configOptions = await setConfigOption(session?.configOptions, 'mode', AUTO_MODE);
      if (job.model) configOptions = await setConfigOption(configOptions, 'model', job.model);
      if (job.effort) await setConfigOption(configOptions, 'thought_level', job.effort);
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
