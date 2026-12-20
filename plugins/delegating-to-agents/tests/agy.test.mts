import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

const agyInputs = () => sb.fakeLog().filter((e) => e.agent === 'agy' && e.recv).map((e) => e.recv);

test('T18 agy success: ACP session switched to auto mode before the prompt, thoughts excluded', async () => {
  const started = sb.start('agy', 'SUCCESS hello');
  assert.equal(started.code, 0, started.stdout);
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.finalText, 'done: SUCCESS hello');
  assert.equal(done.sessionId, '00000000-0000-4000-8000-000000000010');

  assert.deepEqual(sb.fakeLog().filter(e => e.agent === 'agy' && e.argv).at(-1).argv, ['acp', '--sandbox']);
  const sent = agyInputs();
  assert.ok(sent.every((m) => m.method === undefined || m.jsonrpc === '2.0'));
  assert.deepEqual(sent[0].params, { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'delegating-to-agents', version: '0.3.0' } });
  const newSession = sent.find((m) => m.method === 'session/new');
  assert.deepEqual(newSession.params, { cwd: sb.root, mcpServers: [] });
  const prompt = sent.find((m) => m.method === 'session/prompt');
  assert.deepEqual(prompt.params, { sessionId: '00000000-0000-4000-8000-000000000010', prompt: [{ type: 'text', text: 'SUCCESS hello' }] });
  const configs = sent.filter((m) => m.method === 'session/set_config_option');
  assert.deepEqual(configs.map((m) => m.params), [{ sessionId: '00000000-0000-4000-8000-000000000010', configId: 'mode', value: 'auto' }]);
  assert.ok(sent.indexOf(configs[0]) < sent.indexOf(prompt));
});

test('T20 agy steer waits for the latest prompt even though the earlier prompt ends first', async () => {
  const { json } = sb.start('agy', 'WAIT_STEER');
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
  const { json } = sb.start('agy', 'TALK_THEN_WAIT');
  await sb.waitStatus(json.jobId, 'running');
  await sb.waitEvent(json.jobId, (e) => e.type === 'assistant_delta');
  assert.equal(sb.run(['steer', json.jobId, '--message-file', sb.prompt('next')]).code, 0);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.finalText, 'thinking aloud\n\nsteered: next');
});

test('T20b agy steering prompts in flight together and rejected oldest first leave the original prompt to finish the job', async () => {
  const env = { FAKE_AGY_REJECT_STEER: '1' };
  const started = sb.start('agy', 'SLOW', [], { env });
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
  const { json } = sb.start('agy', 'WAIT_STEER');
  await sb.waitStatus(json.jobId, 'running');
  assert.equal(sb.run(['steer', json.jobId, '--message-file', sb.prompt('BREAK please')]).code, 0);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'agent_error');
  assert.match(done.error!.message, /quota/);
});

test('T20d agy crashing mid-prompt ends as child_exit with its exit code, not as a protocol error', async () => {
  const { json } = sb.start('agy', 'CRASH');
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'child_exit');
  assert.match(done.error!.message, /code 3/);
});

test('T21 agy permission request is rejected once, without stopping the job', async () => {
  const { json } = sb.start('agy', 'APPROVAL');
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'outcome: {"outcome":"selected","optionId":"opt-reject"} fs: -32601');
  const denied = sb.events(json.jobId).find((e) => e.type === 'permission_denied');
  assert.equal(denied.payload.request.toolCall.title, 'write file');
  assert.ok(sb.events(json.jobId).some((e) => e.type === 'unsupported_request' && e.payload.method === 'fs/write_text_file'));
});

test('T41 agy without auto mode fails as unsupported before the prompt is sent', async () => {
  const started = sb.start('agy', 'SUCCESS no auto', [], {
    env: { FAKE_AGY_NO_AUTO: '1' },
  });
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'unsupported');
  assert.match(done.error!.message, /auto/);
  assert.ok(!agyInputs().some((m) => m.method === 'session/prompt' && m.params.prompt[0].text === 'SUCCESS no auto'));
});

test('T22a agy cancel sends session/cancel and the prompt ends cancelled', async () => {
  const { json } = sb.start('agy', 'HANG');
  await sb.waitStatus(json.jobId, 'running');
  const cancel = sb.run(['cancel', json.jobId]);
  assert.equal(cancel.json.job.status, 'cancelled', cancel.stdout);
  const cancelMsg = agyInputs().find((m) => m.method === 'session/cancel');
  assert.deepEqual(cancelMsg.params, { sessionId: '00000000-0000-4000-8000-000000000010' });
  assert.equal(cancelMsg.id, undefined);
  assert.ok(sb.events(json.jobId).some((e) => e.type === 'prompt_completed' && e.payload.stopReason === 'cancelled'));
  assert.equal(sb.events(json.jobId).some((e) => e.type === 'signal'), false, 'protocol cancel should suffice');
});

test('T22b agy resume loads the explicit session, ignores replay, and sets model/effort only when given', async () => {
  const first = sb.start('agy', 'SUCCESS one');
  await sb.waitTerminal(first.json.jobId);

  const resumed = sb.run([
    'resume', first.json.jobId, '--prompt-file', sb.prompt('SUCCESS two'), '--model', 'm2', '--effort', 'high',
  ]);
  assert.equal(resumed.code, 0, resumed.stdout);
  const done = await sb.waitTerminal(resumed.json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.finalText, 'done: SUCCESS two', 'replayed history must not leak into the result');
  assert.equal(done.sessionId, '00000000-0000-4000-8000-000000000010');

  const sent = agyInputs();
  const load = sent.find((m) => m.method === 'session/load');
  assert.deepEqual(load.params, { sessionId: '00000000-0000-4000-8000-000000000010', cwd: sb.root, mcpServers: [] });
  const configs = sent.slice(sent.indexOf(load)).filter((m) => m.method === 'session/set_config_option').map((m) => m.params);
  assert.deepEqual(configs, [
    { sessionId: '00000000-0000-4000-8000-000000000010', configId: 'mode', value: 'auto' },
    { sessionId: '00000000-0000-4000-8000-000000000010', configId: 'model', value: 'm2' },
    { sessionId: '00000000-0000-4000-8000-000000000010', configId: 'thinking', value: 'high' },
  ]);

  const badModel = sb.start('agy', 'SUCCESS', ['--model', 'nope']);
  const bad = await sb.waitTerminal(badModel.json.jobId);
  assert.equal(bad.status, 'failed');
  assert.equal(bad.exitReason, 'unsupported');
  assert.match(bad.error!.message, /m1, m2/);
});

test('T35 agy start --session loads the given session and leaves its replayed history out of the result', async () => {
  const { json, code, stdout } = sb.start('agy', 'SUCCESS adopted', ['--session', '00000000-0000-4000-8000-000000000011']);
  assert.equal(code, 0, stdout);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.sessionId, '00000000-0000-4000-8000-000000000011');
  assert.equal(done.finalText, 'done: SUCCESS adopted');
  const load = agyInputs().filter((m) => m.method === 'session/load').at(-1);
  assert.deepEqual(load.params, { sessionId: '00000000-0000-4000-8000-000000000011', cwd: sb.root, mcpServers: [] });
});

test('T22d agy effort is checked against the grouped options agy returns after the model change', async () => {
  const env = { FAKE_AGY_GROUPED: '1' };
  const started = sb.start('agy', 'SUCCESS grouped', ['--model', 'm2', '--effort', 'max'], { env });
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  const thinking = agyInputs().filter((m) => m.method === 'session/set_config_option' && m.params.configId === 'thinking').at(-1);
  assert.equal(thinking.params.value, 'max');
});

test('T22e agy answering with another ACP protocol version is refused as unsupported before any session', async () => {
  const started = sb.start('agy', 'SUCCESS', [], {
    env: { FAKE_AGY_PROTOCOL: '2' },
  });
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'unsupported');
  assert.match(done.error!.message, /protocol version 2/);
});

test('T22c agy resume without loadSession capability fails as unsupported', async () => {
  const first = sb.start('agy', 'SUCCESS one');
  await sb.waitTerminal(first.json.jobId);
  const resumed = sb.run(['resume', first.json.jobId, '--prompt-file', sb.prompt('SUCCESS two')], {
    env: { FAKE_AGY_NO_LOAD: '1' },
  });
  const done = await sb.waitTerminal(resumed.json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'unsupported');
});
