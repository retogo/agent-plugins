// Fake `claude -p --input-format stream-json --output-format stream-json`. Behaviour is chosen by prompt keywords.
import { log, send, onLines, becomeStubborn } from './common.mts';

const AGENT = 'claude';
const argv = process.argv.slice(2);
log(AGENT, { argv });
const resumeIdx = argv.indexOf('--resume');
const sessionId = resumeIdx >= 0 ? argv[resumeIdx + 1] : '00000000-0000-4000-8000-000000000005';
const mode = process.env.FAKE_CLAUDE_MODE ?? 'auto';
let initialized = false;
let waitingSteer = false;
let hanging = false;

const result = (text: string | undefined, { subtype = 'success', isError = false } = {}) =>
  send({ type: 'result', subtype, is_error: isError, ...(text === undefined ? {} : { result: text }), session_id: sessionId });
const assistant = (content: object[]) =>
  send({ type: 'assistant', message: { role: 'assistant', content }, parent_tool_use_id: null, session_id: sessionId });
function handlePrompt(text: string): void {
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
  } else if (text.includes('HOOK')) {
    send({ type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback', callback_id: 'x', input: {} } });
  } else if (text.includes('STUBBORN')) {
    becomeStubborn(AGENT);
  } else {
    hanging = true;
  }
}

onLines(AGENT, (msg) => {
  if (msg.type === 'control_request' && msg.request.subtype === 'set_permission_mode') {
    const response = mode === msg.request.mode
      ? { subtype: 'success', request_id: msg.request_id, response: { mode } }
      : { subtype: 'error', request_id: msg.request_id, error: `Cannot set permission mode to ${msg.request.mode}` };
    send({ type: 'control_response', response });
    return;
  }
  if (msg.type === 'control_response') {
    result('hook answered');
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
    send({ type: 'system', subtype: 'init', session_id: sessionId, permissionMode: mode, model: 'fake' });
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
