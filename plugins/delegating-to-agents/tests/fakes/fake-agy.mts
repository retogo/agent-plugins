// Fake `agy acp` (Agent Client Protocol, JSON-RPC 2.0). Behaviour is chosen by prompt keywords and FAKE_AGY_* env.
import { log, send, onLines, delay } from './common.mts';
import type { Json } from '../../skills/delegating-to-agents/scripts/lib/contract.mts';

const AGENT = 'agy';
if (process.argv[2] === 'conversations') {
  await delay(Number(process.env.FAKE_AGY_LIST_DELAY_MS ?? 0));
  // FAKE_AGY_CONVERSATIONS: JSON array of [id, status, title].
  const rows: [string, string, string][] = JSON.parse(process.env.FAKE_AGY_CONVERSATIONS ?? '[]');
  console.log(`Saved conversations: ${rows.length} (total 1.0 MB)\n`);
  for (const [id, status, title] of rows) console.log(`${id}  512.0 KB  2026-01-02 03:04  ${status.padEnd(6)}  ${title}`);
  process.exit(0);
}
log(AGENT, { argv: process.argv.slice(2) });
if (process.argv[2] !== 'acp') process.exit(64);

const STEER_LATENCY_MS = 300;
const SLOW_PROMPT_MS = 1500;
let sessionId: string | null = null;
let nextServerId = 500;
const serverWaiters = new Map<number, (msg: Json) => void>();
/** Ids of pending session/prompt requests. */
const activePrompts: number[] = [];
let waitingSteer: number | null = null;

const reply = (id: number, result: object) => send({ jsonrpc: '2.0', id, result });
const replyError = (id: number, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } });
const update = (u: object) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const chunk = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const serverRequest = (method: string, params: object) =>
  new Promise<Json>((resolveReq) => {
    const id = nextServerId++;
    serverWaiters.set(id, resolveReq);
    send({ jsonrpc: '2.0', id, method, params });
  });
const endPrompt = (id: number, stopReason = 'end_turn') => {
  activePrompts.splice(activePrompts.indexOf(id), 1);
  reply(id, { stopReason });
};

const GROUPED = process.env.FAKE_AGY_GROUPED === '1';
let model = 'm1';

/** FAKE_AGY_GROUPED: thought levels come in option groups, and model m2 adds a `max` level. */
const thinkingOptions = () => {
  if (!GROUPED) return [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }];
  const levels = [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, ...(model === 'm2' ? [{ value: 'max', name: 'Max' }] : [])];
  return [{ group: 'standard', name: 'Standard', options: levels }];
};

const modeValues = ['default', 'accept-edits', ...(process.env.FAKE_AGY_NO_AUTO === '1' ? [] : ['auto']), 'plan'];

const configOptions = () => [
  { id: 'mode', name: 'Mode', category: 'mode', currentValue: 'default', options: modeValues.map((value) => ({ value, name: value })) },
  { id: 'model', name: 'Model', category: 'model', currentValue: model, options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] },
  { id: 'thinking', name: 'Thinking', category: 'thought_level', currentValue: 'low', options: thinkingOptions() },
];

const sessionResult = () => ({
  sessionId,
  configOptions: configOptions(),
});

async function runPrompt(id: number, text: string): Promise<void> {
  if (waitingSteer) {
    // Steering prompt: the earlier prompt ends first, the steering prompt finishes later.
    const earlier = waitingSteer;
    waitingSteer = null;
    endPrompt(earlier);
    await delay(STEER_LATENCY_MS);
    if (text.includes('BREAK')) {
      // The steering prompt was accepted but fails while running.
      activePrompts.splice(activePrompts.indexOf(id), 1);
      replyError(id, -32603, 'model quota exceeded');
      return;
    }
    chunk(`steered: ${text.trim()}`);
    endPrompt(id);
    return;
  }
  if (text.includes('SUCCESS')) {
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'secret thinking' } });
    chunk('done: ');
    chunk(text.trim());
    endPrompt(id);
  } else if (text.includes('CRASH')) {
    process.exit(3);
  } else if (text.includes('SLOW')) {
    await delay(SLOW_PROMPT_MS);
    chunk('slow done');
    endPrompt(id);
  } else if (text.includes('TALK_THEN_WAIT')) {
    chunk('thinking aloud');
    waitingSteer = id;
  } else if (text.includes('WAIT_STEER')) {
    waitingSteer = id;
  } else if (text.includes('APPROVAL')) {
    const res = await serverRequest('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'tc1', title: 'write file', kind: 'edit' },
      options: [
        { optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'opt-always', name: 'Always', kind: 'allow_always' },
        { optionId: 'opt-reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const fsRes = await serverRequest('fs/write_text_file', { sessionId, path: '/tmp/x', content: 'x' });
    chunk(`outcome: ${JSON.stringify(res.result.outcome)} fs: ${fsRes.error?.code}`);
    endPrompt(id);
  }
  // HANG: wait for session/cancel.
}

onLines(AGENT, (msg) => {
  if (msg.id !== undefined && msg.method === undefined) {
    serverWaiters.get(msg.id)?.(msg);
    return;
  }
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: Number(process.env.FAKE_AGY_PROTOCOL ?? 1),
        agentCapabilities: { loadSession: process.env.FAKE_AGY_NO_LOAD !== '1', promptCapabilities: {} },
        authMethods: [],
      });
      break;
    case 'session/new':
      sessionId = '00000000-0000-4000-8000-000000000010';
      reply(id, sessionResult());
      break;
    case 'session/load':
      sessionId = params.sessionId;
      chunk('replayed history');
      reply(id, sessionResult());
      break;
    case 'session/set_config_option':
      if (params.configId === 'model') model = params.value;
      reply(id, GROUPED ? { configOptions: configOptions() } : {});
      break;
    case 'session/prompt':
      if (process.env.FAKE_AGY_REJECT_STEER === '1' && activePrompts.length > 0) {
        // Rejected late, so several steering prompts can be in flight at once.
        delay(STEER_LATENCY_MS).then(() => replyError(id, -32000, 'busy with another prompt'));
        break;
      }
      activePrompts.push(id);
      runPrompt(id, params.prompt.map((p: Json) => p.text).join('\n'));
      break;
    case 'session/cancel':
      for (const pid of [...activePrompts]) endPrompt(pid, 'cancelled');
      waitingSteer = null;
      break;
    default:
      if (id !== undefined) replyError(id, -32601, `unknown ${method}`);
  }
});
