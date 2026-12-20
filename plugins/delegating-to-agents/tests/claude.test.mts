import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Json } from '../skills/delegating-to-agents/scripts/lib/contract.mts';
import { createSandbox } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

const claudeArgv = () => sb.fakeLog().filter((e) => e.agent === 'claude' && e.argv).at(-1).argv;
const claudeInputs = () => sb.fakeLog().filter((e) => e.agent === 'claude' && e.recv).map((e) => e.recv);

test('T13 claude success uses stream-json in auto mode and ignores tool_use text', async () => {
  const started = sb.start('claude', 'SUCCESS check');
  assert.equal(started.code, 0, started.stdout);
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.finalText, 'final: SUCCESS check');
  assert.equal(done.sessionId, '00000000-0000-4000-8000-000000000005');

  const argv = claudeArgv();
  assert.deepEqual(argv.slice(0, 6), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']);
  assert.deepEqual(argv.slice(6), ['--permission-mode', 'auto', '--permission-prompts', 'none']);

  const [modeRequest, first] = claudeInputs();
  assert.deepEqual(modeRequest.request, { subtype: 'set_permission_mode', mode: 'auto' });
  assert.deepEqual(first, {
    type: 'user',
    message: { role: 'user', content: 'SUCCESS check' },
    parent_tool_use_id: null,
    session_id: '',
  });
});

test('T14 claude steer is an additional user message acknowledged as queued', async () => {
  const { json } = sb.start('claude', 'WAIT_STEER');
  await sb.waitStatus(json.jobId, 'running');
  const steer = sb.run(['steer', json.jobId, '--message-file', sb.prompt('also check docs')]);
  assert.equal(steer.code, 0, steer.stdout);
  assert.deepEqual(steer.json.steer, { ack: 'queued' });
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'steered: also check docs');
  const steerMsg = claudeInputs().filter((m) => m.type === 'user').at(-1);
  assert.equal(steerMsg.session_id, '00000000-0000-4000-8000-000000000005');
  assert.equal(steerMsg.message.content, 'also check docs');
});

test('T15 claude error result fails the job with its subtype', async () => {
  const { json } = sb.start('claude', 'FAIL');
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'agent_error');
  assert.equal((done.error!.details as Json).subtype, 'error_during_execution');
  assert.equal(done.finalText, null);
});

test('T17 claude cancel sends interrupt; resume passes the explicit session id', async () => {
  const { json } = sb.start('claude', 'HANG');
  await sb.waitStatus(json.jobId, 'running');
  const cancel = sb.run(['cancel', json.jobId]);
  assert.equal(cancel.json.job.status, 'cancelled', cancel.stdout);
  const interrupt = claudeInputs().find((m) => m.type === 'control_request' && m.request.subtype === 'interrupt');
  assert.ok(interrupt);

  const resumed = sb.run(['resume', json.jobId, '--prompt-file', sb.prompt('SUCCESS resumed'), '--model', 'opus', '--effort', 'high']);
  assert.equal(resumed.code, 0, resumed.stdout);
  const done = await sb.waitTerminal(resumed.json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.sessionId, '00000000-0000-4000-8000-000000000005');
  const argv = claudeArgv();
  assert.equal(argv[argv.indexOf('--resume') + 1], '00000000-0000-4000-8000-000000000005');
  assert.equal(argv[argv.indexOf('--model') + 1], 'opus');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'high');
  const firstInput = claudeInputs().filter((m) => m.type === 'user').at(-1);
  assert.equal(firstInput.session_id, '00000000-0000-4000-8000-000000000005');
});

test('T32 claude start --session continues a session that no job created', async () => {
  const { json, code, stdout } = sb.start('claude', 'SUCCESS adopted', ['--session', '00000000-0000-4000-8000-000000000006']);
  assert.equal(code, 0, stdout);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.parentJobId, null);
  assert.equal(done.resumeSessionId, '00000000-0000-4000-8000-000000000006');
  assert.equal(done.sessionId, '00000000-0000-4000-8000-000000000006');
  const argv = claudeArgv();
  assert.equal(argv[argv.indexOf('--resume') + 1], '00000000-0000-4000-8000-000000000006');
});

test('claude nonzero exit overrides an otherwise successful result', async () => {
  const { json } = sb.start('claude', 'EXIT_ERROR');
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'child_exit');
});

test('T16 claude control requests the relay does not support get an error and do not stop the job', async () => {
  const { json } = sb.start('claude', 'HOOK');
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  const { response } = claudeInputs().find((m) => m.type === 'control_response');
  assert.equal(response.subtype, 'error');
  assert.equal(response.request_id, 'hook-1');
});

test('T41 claude without auto mode fails as unsupported before the prompt is sent', async () => {
  const started = sb.start('claude', 'SUCCESS no auto', [], {
    env: { FAKE_CLAUDE_MODE: 'default' },
  });
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'unsupported');
  assert.match(done.error!.message, /auto/);
  assert.ok(!claudeInputs().some((m) => m.message?.content === 'SUCCESS no auto'));
});
