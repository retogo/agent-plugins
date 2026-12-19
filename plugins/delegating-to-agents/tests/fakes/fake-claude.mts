// Fake `claude -p --input-format stream-json --output-format stream-json`. Behaviour is chosen by prompt keywords.
import { log, send, sendTogether, onLines, becomeStubborn } from './common.mts';
import type { Json } from '../../skills/delegating-to-agents/scripts/lib/contract.mts';

const AGENT = 'claude';
const argv = process.argv.slice(2);
log(AGENT, { argv });
const resumeIdx = argv.indexOf('--resume');
const sessionId = resumeIdx >= 0 ? argv[resumeIdx + 1] : 'sess-new';
let initialized = false;
let waitingSteer = false;
let hanging = false;
const controlWaiters = new Map<string, (msg: Json) => void>();

const result = (text: string | undefined, { subtype = 'success', isError = false } = {}) =>
  send({ type: 'result', subtype, is_error: isError, ...(text === undefined ? {} : { result: text }), session_id: sessionId });
const assistant = (content: object[]) =>
  send({ type: 'assistant', message: { role: 'assistant', content }, parent_tool_use_id: null, session_id: sessionId });
const controlRequest = (requestId: string, request: object) =>
  new Promise<Json>((resolveReq) => {
    controlWaiters.set(requestId, resolveReq);
    send({ type: 'control_request', request_id: requestId, request });
  });

async function handlePrompt(text: string): Promise<void> {
  if (text.includes('EXIT_ERROR')) {
    process.exitCode = 1;
    result('incomplete success');
  } else if (text.includes('SUCCESS')) {
    assistant([{ type: 'text', text: 'let me look' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'a' } }]);
    send({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'file body' }] } });
    assistant([{ type: 'text', text: `final: ${text.trim()}` }]);
    result(`final: ${text.trim()}`);
  } else if (text.includes('WAIT_STEER')) {
    waitingSteer = true;
  } else if (text.includes('FAIL')) {
    result(undefined, { subtype: 'error_during_execution', isError: true });
  } else if (text.includes('APPROVAL')) {
    const hook = await controlRequest('hook-1', { subtype: 'hook_callback', callback_id: 'x', input: {} });
    log(AGENT, { event: 'hook_reply', response: hook.response });
    const reply = await controlRequest('perm-1', {
      subtype: 'can_use_tool',
      tool_name: 'Bash',
      input: { command: 'touch x' },
      tool_use_id: 'tu2',
    });
    const behavior = reply.response.response?.behavior;
    result(`decision: ${behavior}`);
  } else if (text.includes('ASK_AFTER_RESULT')) {
    sendTogether(() => {
      result('done before asking');
      send({ type: 'control_request', request_id: 'perm-late', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} } });
    });
  } else if (text.includes('STUBBORN')) {
    becomeStubborn(AGENT);
  } else {
    hanging = true;
  }
}

onLines(AGENT, (msg) => {
  if (msg.type === 'control_response') {
    controlWaiters.get(msg.response.request_id)?.(msg);
    return;
  }
  if (msg.type === 'control_request' && msg.request.subtype === 'interrupt') {
    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    if (hanging || waitingSteer) result(undefined, { subtype: 'error_during_execution', isError: true });
    hanging = false;
    waitingSteer = false;
    return;
  }
  if (msg.type !== 'user') return;
  if (!initialized) {
    initialized = true;
    send({ type: 'system', subtype: 'init', session_id: sessionId, tools: ['Read'], model: 'fake' });
  }
  const text = msg.message.content;
  if (waitingSteer) {
    waitingSteer = false;
    assistant([{ type: 'text', text: `steered: ${text.trim()}` }]);
    result(`steered: ${text.trim()}`);
    return;
  }
  handlePrompt(text);
});
