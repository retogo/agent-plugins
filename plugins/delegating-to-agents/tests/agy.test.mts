import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Json } from '../skills/delegating-to-agents/scripts/lib/contract.mts';
import { createSandbox } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

const WRITE = ['--mode', 'workspace-write'];
const agyInputs = () => sb.fakeLog().filter((e) => e.agent === 'agy' && e.recv).map((e) => e.recv);

test('T18 agy workspace-write success: ACP session without plan mode, thoughts excluded', async () => {
  const started = sb.start('agy', 'SUCCESS hello', WRITE);
  assert.equal(started.code, 0, started.stdout);
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.finalText, 'done: SUCCESS hello');
  assert.equal(done.sessionId, 'agy-sess-1');
  assert.equal(done.readOnlyEnforcement, null);

  assert.deepEqual(sb.fakeLog().filter(e => e.agent === 'agy' && e.argv).at(-1).argv, ['acp', '--sandbox']);
  const sent = agyInputs();
  assert.ok(sent.every((m) => m.method === undefined || m.jsonrpc === '2.0'));
  assert.deepEqual(sent[0].params, { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'delegating-to-agents', version: '0.2.0' } });
  const newSession = sent.find((m) => m.method === 'session/new');
  assert.deepEqual(newSession.params, { cwd: sb.root, mcpServers: [] });
  const prompt = sent.find((m) => m.method === 'session/prompt');
  assert.deepEqual(prompt.params, { sessionId: 'agy-sess-1', prompt: [{ type: 'text', text: 'SUCCESS hello' }] });
  for (const forbidden of ['session/set_mode', 'session/set_config_option']) {
    assert.ok(!sent.some((m) => m.method === forbidden), forbidden);
  }
});

test('T20 agy steer waits for the latest prompt even though the earlier prompt ends first', async () => {
  const { json } = sb.start('agy', 'WAIT_STEER', WRITE);
  await sb.waitStatus(json.jobId, 'running');
  const steer = sb.run(['steer', json.jobId, '--message-file', sb.prompt('new direction')]);
  assert.equal(steer.code, 0, steer.stdout);
  assert.deepEqual(steer.json.steer, { ack: 'queued' });

  await sb.waitEvent(json.jobId, (e) => e.type === 'prompt_completed' && e.payload.epoch === 1);
  const between = sb.state(json.jobId);
  assert.equal(between.status, 'running', 'earlier end_turn must not finish the job');

  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'steered: new direction');
  const prompts = agyInputs().filter((m) => m.method === 'session/prompt').slice(-2);
  assert.deepEqual(prompts[1].params.prompt, [{ type: 'text', text: 'new direction' }]);
});

test('T20e agy answer text from before and after a steer is kept as separate paragraphs', async () => {
  const { json } = sb.start('agy', 'TALK_THEN_WAIT', WRITE);
  await sb.waitStatus(json.jobId, 'running');
  await sb.waitEvent(json.jobId, (e) => e.type === 'assistant_delta');
  assert.equal(sb.run(['steer', json.jobId, '--message-file', sb.prompt('next')]).code, 0);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.finalText, 'thinking aloud\n\nsteered: next');
});

test('T20b agy steering prompts in flight together and rejected oldest first leave the original prompt to finish the job', async () => {
  const env = { FAKE_AGY_REJECT_STEER: '1' };
  const started = sb.run(['start', '--agent', 'agy', '--cwd', sb.root, '--prompt-file', sb.prompt('SLOW'), ...WRITE], { env });
  const { jobId } = started.json;
  await sb.waitStatus(jobId, 'running');
  for (const text of ['second', 'third']) assert.equal(sb.run(['steer', jobId, '--message-file', sb.prompt(text)]).code, 0);
  const done = await sb.waitTerminal(jobId, 5000);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'slow done');
  const rejected = sb.events(jobId).filter((e) => e.type === 'prompt_failed').map((e) => e.payload.epoch);
  assert.deepEqual(rejected, [2, 3]);
});

test('T20c agy steering prompt that agy accepted and then failed fails the job instead of reviving the earlier prompt', async () => {
  const { json } = sb.start('agy', 'WAIT_STEER', WRITE);
  await sb.waitStatus(json.jobId, 'running');
  assert.equal(sb.run(['steer', json.jobId, '--message-file', sb.prompt('BREAK please')]).code, 0);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'agent_error');
  assert.match(done.error!.message, /quota/);
});

test('T20d agy crashing mid-prompt ends as child_exit with its exit code, not as a protocol error', async () => {
  const { json } = sb.start('agy', 'CRASH', WRITE);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'child_exit');
  assert.match(done.error!.message, /code 3/);
});

test('T21 agy permission request is relayed, steer is refused meanwhile, allow selects allow_once', async () => {
  const { json } = sb.start('agy', 'APPROVAL', WRITE);
  const waiting = await sb.waitStatus(json.jobId, 'waiting_approval');
  const [pending] = waiting.pendingApprovals;
  assert.equal(pending.kind, 'session/request_permission');
  assert.equal((pending.request as Json).toolCall.title, 'write file');
  assert.equal((pending.request as Json).options.length, 3);

  const steer = sb.run(['steer', json.jobId, '--message-file', sb.prompt('go')]);
  assert.equal(steer.code, 4, steer.stdout);

  const ok = sb.run(['approve', json.jobId, '--request-id', pending.requestId, '--decision', 'allow']);
  assert.equal(ok.code, 0, ok.stdout);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'outcome: {"outcome":"selected","optionId":"opt-allow"} fs: -32601');
  assert.ok(sb.events(json.jobId).some((e) => e.type === 'unsupported_request' && e.payload.method === 'fs/write_text_file'));
});

test('T22a agy cancel sends session/cancel and the prompt ends cancelled', async () => {
  const { json } = sb.start('agy', 'HANG', WRITE);
  await sb.waitStatus(json.jobId, 'running');
  const cancel = sb.run(['cancel', json.jobId]);
  assert.equal(cancel.json.job.status, 'cancelled', cancel.stdout);
  const cancelMsg = agyInputs().find((m) => m.method === 'session/cancel');
  assert.deepEqual(cancelMsg.params, { sessionId: 'agy-sess-1' });
  assert.equal(cancelMsg.id, undefined);
  assert.ok(sb.events(json.jobId).some((e) => e.type === 'prompt_completed' && e.payload.stopReason === 'cancelled'));
  assert.equal(sb.events(json.jobId).some((e) => e.type === 'signal'), false, 'protocol cancel should suffice');
});

test('T22f cancel with a pending permission sends session/cancel before answering the permission as cancelled', async () => {
  const { json } = sb.start('agy', 'APPROVAL', WRITE);
  const waiting = await sb.waitStatus(json.jobId, 'waiting_approval');
  const permissionId = Number(waiting.pendingApprovals[0].requestId);
  const fromHere = sb.fakeLog().length;
  assert.equal(sb.run(['cancel', json.jobId]).code, 0);
  const received = sb.fakeLog().slice(fromHere).filter((e) => e.agent === 'agy' && e.recv).map((e) => e.recv);
  const cancelAt = received.findIndex((m) => m.method === 'session/cancel');
  const answerAt = received.findIndex((m) => m.id === permissionId && m.method === undefined);
  assert.ok(cancelAt >= 0 && answerAt >= 0, JSON.stringify(received));
  assert.ok(cancelAt < answerAt, 'session/cancel must come first');
  assert.deepEqual(received[answerAt].result, { outcome: { outcome: 'cancelled' } });
});

test('T22b agy resume loads the explicit session, ignores replay, and sets model/effort only when given', async () => {
  const first = sb.start('agy', 'SUCCESS one', WRITE);
  await sb.waitTerminal(first.json.jobId);

  const readOnly = sb.run(['resume', first.json.jobId, '--prompt-file', sb.prompt('SUCCESS two')]);
  assert.equal(readOnly.code, 2, readOnly.stdout);
  assert.equal(readOnly.json.error.code, 'unsupported');

  const resumed = sb.run([
    'resume', first.json.jobId, '--prompt-file', sb.prompt('SUCCESS two'), ...WRITE, '--model', 'm2', '--effort', 'high',
  ]);
  assert.equal(resumed.code, 0, resumed.stdout);
  const done = await sb.waitTerminal(resumed.json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.finalText, 'done: SUCCESS two', 'replayed history must not leak into the result');
  assert.equal(done.sessionId, 'agy-sess-1');

  const sent = agyInputs();
  const load = sent.find((m) => m.method === 'session/load');
  assert.deepEqual(load.params, { sessionId: 'agy-sess-1', cwd: sb.root, mcpServers: [] });
  const configs = sent.filter((m) => m.method === 'session/set_config_option').map((m) => m.params);
  assert.deepEqual(configs, [
    { sessionId: 'agy-sess-1', configId: 'model', value: 'm2' },
    { sessionId: 'agy-sess-1', configId: 'thinking', value: 'high' },
  ]);

  const badModel = sb.start('agy', 'SUCCESS', [...WRITE, '--model', 'nope']);
  const bad = await sb.waitTerminal(badModel.json.jobId);
  assert.equal(bad.status, 'failed');
  assert.equal(bad.exitReason, 'unsupported');
  assert.match(bad.error!.message, /m1, m2/);
});

test('T35 agy start --session loads the given session and leaves its replayed history out of the result', async () => {
  const { json, code, stdout } = sb.start('agy', 'SUCCESS adopted', [...WRITE, '--session', 'agy-user']);
  assert.equal(code, 0, stdout);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.sessionId, 'agy-user');
  assert.equal(done.finalText, 'done: SUCCESS adopted');
  const load = agyInputs().filter((m) => m.method === 'session/load').at(-1);
  assert.deepEqual(load.params, { sessionId: 'agy-user', cwd: sb.root, mcpServers: [] });
});

test('T22d agy effort is checked against the grouped options agy returns after the model change', async () => {
  const env = { FAKE_AGY_GROUPED: '1' };
  const args = ['start', '--agent', 'agy', '--cwd', sb.root, '--prompt-file', sb.prompt('SUCCESS grouped'), ...WRITE];
  const started = sb.run([...args, '--model', 'm2', '--effort', 'max'], { env });
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  const thinking = agyInputs().filter((m) => m.method === 'session/set_config_option' && m.params.configId === 'thinking').at(-1);
  assert.equal(thinking.params.value, 'max');
});

test('T22e agy answering with another ACP protocol version is refused as unsupported before any session', async () => {
  const started = sb.run(['start', '--agent', 'agy', '--cwd', sb.root, '--prompt-file', sb.prompt('SUCCESS'), ...WRITE], {
    env: { FAKE_AGY_PROTOCOL: '2' },
  });
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'unsupported');
  assert.match(done.error!.message, /protocol version 2/);
});

test('T22c agy resume without loadSession capability fails as unsupported', async () => {
  const first = sb.start('agy', 'SUCCESS one', WRITE);
  await sb.waitTerminal(first.json.jobId);
  const resumed = sb.run(['resume', first.json.jobId, '--prompt-file', sb.prompt('SUCCESS two'), ...WRITE], {
    env: { FAKE_AGY_NO_LOAD: '1' },
  });
  const done = await sb.waitTerminal(resumed.json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'unsupported');
});
