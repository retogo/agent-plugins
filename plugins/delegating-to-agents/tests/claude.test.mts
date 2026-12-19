import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Json } from '../skills/delegating-to-agents/scripts/lib/contract.mts';
import { createSandbox } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

const claudeArgv = () => sb.fakeLog().filter((e) => e.agent === 'claude' && e.argv).at(-1).argv;
const claudeInputs = () => sb.fakeLog().filter((e) => e.agent === 'claude' && e.recv).map((e) => e.recv);

test('T13 claude read-only success uses stream-json, read tools only, and ignores tool_use text', async () => {
  const started = sb.start('claude', 'SUCCESS check');
  assert.equal(started.code, 0, started.stdout);
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.finalText, 'final: SUCCESS check');
  assert.equal(done.sessionId, 'sess-new');
  assert.equal(done.readOnlyEnforcement, 'claude-read-tools-only');

  const argv = claudeArgv();
  assert.deepEqual(argv.slice(0, 6), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose']);
  const flag = (name: string) => argv[argv.indexOf(name) + 1];
  assert.ok(argv.includes('--restricted'));
  assert.ok(argv.includes('--strict-mcp-config'));
  assert.equal(flag('--mcp-config'), '{"mcpServers":{}}');
  assert.equal(flag('--tools'), 'Read,Glob,Grep');
  assert.equal(flag('--allowedTools'), 'Read,Glob,Grep');
  assert.equal(flag('--permission-mode'), 'dontAsk');
  for (const absent of ['--model', '--effort', '--resume', '--permission-prompt-tool']) assert.ok(!argv.includes(absent), absent);

  const [first] = claudeInputs();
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
  assert.equal(steerMsg.session_id, 'sess-new');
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

test('T16 claude can_use_tool is relayed; deny answers control_response; unknown subtypes get an error', async () => {
  const { json } = sb.start('claude', 'APPROVAL', ['--mode', 'workspace-write']);
  const waiting = await sb.waitStatus(json.jobId, 'waiting_approval');
  const [pending] = waiting.pendingApprovals;
  assert.equal(pending.requestId, 'perm-1');
  assert.equal(pending.kind, 'can_use_tool');
  assert.deepEqual((pending.request as Json).input, { command: 'touch x' });
  assert.equal((pending.request as Json).tool_name, 'Bash');

  const hookReply = sb.fakeLog().find((e) => e.event === 'hook_reply');
  assert.equal(hookReply.response.subtype, 'error');
  assert.equal(hookReply.response.request_id, 'hook-1');

  const deny = sb.run(['approve', json.jobId, '--request-id', 'perm-1', '--decision', 'deny']);
  assert.equal(deny.code, 0, deny.stdout);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.finalText, 'decision: deny');
  const response = claudeInputs().find((m) => m.type === 'control_response' && m.response.request_id === 'perm-1');
  assert.equal(response.response.subtype, 'success');
  assert.equal(response.response.response.behavior, 'deny');

  const argv = claudeArgv();
  assert.equal(argv[argv.indexOf('--permission-prompt-tool') + 1], 'stdio');
  assert.ok(!argv.includes('--tools'));
  assert.equal(argv[argv.indexOf('--permission-mode') + 1], 'default');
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
  assert.equal(done.sessionId, 'sess-new');
  const argv = claudeArgv();
  assert.equal(argv[argv.indexOf('--resume') + 1], 'sess-new');
  assert.equal(argv[argv.indexOf('--model') + 1], 'opus');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'high');
  const firstInput = claudeInputs().filter((m) => m.type === 'user').at(-1);
  assert.equal(firstInput.session_id, 'sess-new');
});

test('T32 claude start --session continues a session that no job created', async () => {
  const { json, code, stdout } = sb.start('claude', 'SUCCESS adopted', ['--session', 'sess-user']);
  assert.equal(code, 0, stdout);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.parentJobId, null);
  assert.equal(done.resumeSessionId, 'sess-user');
  assert.equal(done.sessionId, 'sess-user');
  assert.equal(done.mode, 'read-only');
  const argv = claudeArgv();
  assert.equal(argv[argv.indexOf('--resume') + 1], 'sess-user');
});

test('claude nonzero exit overrides an otherwise successful result', async () => {
  const { json } = sb.start('claude', 'EXIT_ERROR');
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'child_exit');
});

test('T30 claude can_use_tool after the result closed stdin is not offered for approval, since no answer can be delivered', async () => {
  const { json } = sb.start('claude', 'ASK_AFTER_RESULT', ['--mode', 'workspace-write']);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'done before asking');
  const types = sb.events(json.jobId).map((e) => e.type);
  assert.equal(types.includes('approval_requested'), false);
  assert.ok(types.includes('approval_unanswerable'));
});
