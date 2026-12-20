// Fake `codex app-server`: JSON-RPC over stdio without the jsonrpc header. Behaviour is chosen by prompt keywords.
import { log, nesting, send, sendTogether, onLines, becomeStubborn, delay } from './common.mts';
import type { Json } from '../../skills/delegating-to-agents/scripts/lib/contract.mts';

const AGENT = 'codex';
log(AGENT, { argv: process.argv.slice(2), nesting });
if (process.argv[2] !== 'app-server') {
  process.stderr.write('fake codex: expected app-server\n');
  process.exit(64);
}

let threadId: string | null = null;
let turnSeq = 0;
let turn: { id: string } | null = null;
let nextServerId = 1000;
const serverRequests = new Map<number, (msg: Json) => void>();

const notify = (method: string, params: object) => send({ method, params });
const agentMessage = (text: string) => {
  const id = `msg-${Math.random().toString(16).slice(2)}`;
  notify('item/started', { threadId, turnId: turn?.id, item: { type: 'agentMessage', id, text: '' } });
  notify('item/agentMessage/delta', { threadId, turnId: turn?.id, itemId: id, delta: text });
  notify('item/completed', { threadId, turnId: turn?.id, item: { type: 'agentMessage', id, text } });
};
const complete = (status = 'completed', error: object | null = null) => {
  notify('turn/completed', { threadId, turn: { id: turn?.id, status, items: [], error } });
  turn = null;
};
const serverRequest = (method: string, params: object) =>
  new Promise<Json>((resolveReq) => {
    const id = nextServerId++;
    serverRequests.set(id, resolveReq);
    send({ id, method, params });
  });

/** FAKE_CODEX_REVIEWER: who really reviews approvals, whatever the client asked for. */
const threadResult = () => ({
  thread: { id: threadId },
  approvalPolicy: 'on-request',
  approvalsReviewer: process.env.FAKE_CODEX_REVIEWER ?? 'auto_review',
  sandbox: { type: 'workspaceWrite' },
});

async function runTurn(text: string): Promise<void> {
  if (text.includes('SUCCESS')) {
    notify('item/completed', { threadId, turnId: turn?.id, item: { type: 'reasoning', id: 'r1', summary: ['secret thinking'], content: [] } });
    agentMessage(`done: ${text.trim()}`);
    complete();
  } else if (text.includes('FAIL')) {
    agentMessage('partial');
    complete('failed', { message: 'boom' });
  } else if (text.includes('EXIT')) {
    process.exit(3);
  } else if (text.includes('APPROVAL')) {
    const res = await serverRequest('item/commandExecution/requestApproval', {
      threadId,
      turnId: turn?.id,
      itemId: 'cmd-1',
      command: 'touch x',
      cwd: process.cwd(),
      reason: 'needs write',
    });
    agentMessage(`decision: ${res.result?.decision}`);
    complete();
  } else if (text.includes('QUESTION')) {
    const res = await serverRequest('item/tool/requestUserInput', { threadId, turnId: turn?.id, questions: [] });
    agentMessage(`question error: ${res.error?.code}`);
    complete();
  } else if (text.includes('STUBBORN')) {
    becomeStubborn(AGENT);
  }
  // WAIT_STEER / HANG: wait for steer or interrupt.
}

onLines(AGENT, async (msg) => {
  if (msg.id !== undefined && msg.method === undefined) {
    serverRequests.get(msg.id)?.(msg);
    return;
  }
  const { id, method, params } = msg;
  switch (method) {
    case 'initialize':
      send({ id, result: { userAgent: 'fake-codex/0.0.0' } });
      break;
    case 'initialized':
      break;
    case 'thread/start':
      threadId = '00000000-0000-4000-8000-000000000001';
      await delay(Number(process.env.FAKE_CODEX_THREAD_START_DELAY_MS ?? 0));
      send({ id, result: threadResult() });
      break;
    case 'thread/resume':
      threadId = params.threadId;
      send({ id, result: threadResult() });
      break;
    case 'turn/start': {
      const started = { id: `turn-${++turnSeq}` };
      turn = started;
      const text = params.input.map((i: Json) => i.text).join('\n');
      const startTurn = () => {
        send({ id, result: { turn: { id: started.id, status: 'inProgress', items: [], error: null } } });
        notify('turn/started', { threadId, turn: { id: started.id, status: 'inProgress', items: [], error: null } });
        runTurn(text);
      };
      // INSTANT: the turn/start response and the whole turn arrive in one chunk.
      if (text.includes('INSTANT')) sendTogether(startTurn);
      else startTurn();
      break;
    }
    case 'turn/steer':
      if (!turn || params.expectedTurnId !== turn.id) {
        send({ id, error: { code: -32600, message: `expected turn mismatch: ${params.expectedTurnId}` } });
        break;
      }
      send({ id, result: { turnId: turn.id } });
      agentMessage(`steered: ${params.input.map((i: Json) => i.text).join('\n').trim()}`);
      complete();
      break;
    case 'turn/interrupt':
      send({ id, result: {} });
      if (turn) complete('interrupted');
      break;
    default:
      send({ id, error: { code: -32601, message: `unknown method ${method}` } });
  }
});
