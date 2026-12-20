import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox, isAlive } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

const AUTO_POLICY = { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' };

test('T04 codex success: start, status, result with agent messages only', async () => {
  const started = sb.start('codex', 'SUCCESS please review');
  assert.equal(started.code, 0, started.stdout);
  assert.equal(started.json.ok, true);
  const { jobId } = started.json;
  assert.ok(['starting', 'running', 'completed'].includes(started.json.status));

  const status = sb.run(['status', jobId]);
  assert.equal(status.code, 0, status.stdout);
  assert.equal(status.json.job.jobId, jobId);

  await sb.waitTerminal(jobId);
  const result = sb.run(['result', jobId]);
  assert.equal(result.code, 0, result.stdout);
  assert.equal(result.json.status, 'completed');
  assert.equal(result.json.exitReason, 'completed');
  assert.equal(result.json.finalText, 'done: SUCCESS please review');
  assert.equal(result.json.sessionId, '00000000-0000-4000-8000-000000000001');
  assert.doesNotMatch(result.json.finalText, /secret thinking/);

  const sent = sb.fakeLog().filter((e) => e.agent === 'codex' && e.recv).map((e) => e.recv);
  const methods = sent.map((m) => m.method);
  assert.deepEqual(methods.slice(0, 4), ['initialize', 'initialized', 'thread/start', 'turn/start']);
  const threadStart = sent.find((m) => m.method === 'thread/start');
  assert.deepEqual(threadStart.params, { cwd: sb.root, ...AUTO_POLICY });
  const turnStart = sent.find((m) => m.method === 'turn/start');
  assert.equal('effort' in turnStart.params, false);
  assert.equal(turnStart.params.threadId, '00000000-0000-4000-8000-000000000001');

  assert.ok(sb.events(jobId).some((e) => e.type === 'job_finished'));
});

test('T05 codex steer targets the active turn and is refused after the job ends', async () => {
  const { json } = sb.start('codex', 'WAIT_STEER');
  const { jobId } = json;
  await sb.waitStatus(jobId, 'running');
  const steer = sb.run(['steer', jobId, '--message-file', sb.prompt('focus on tests')]);
  assert.equal(steer.code, 0, steer.stdout);
  assert.deepEqual(steer.json.steer, { ack: 'accepted', turnId: 'turn-1' });

  const done = await sb.waitTerminal(jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'steered: focus on tests');
  const steerReq = sb.fakeLog().find((e) => e.recv?.method === 'turn/steer' && e.recv.params.threadId === '00000000-0000-4000-8000-000000000001');
  assert.equal(steerReq.recv.params.expectedTurnId, 'turn-1');
  assert.deepEqual(steerReq.recv.params.input, [{ type: 'text', text: 'focus on tests' }]);

  const late = sb.run(['steer', jobId, '--message-file', sb.prompt('too late')]);
  assert.equal(late.code, 4, late.stdout);
  assert.equal(late.json.error.code, 'invalid_state');
});

test('T06 codex failures: failed turn, crashed process, missing executable', async () => {
  const failed = sb.start('codex', 'FAIL');
  const f = await sb.waitTerminal(failed.json.jobId);
  assert.equal(f.status, 'failed');
  assert.equal(f.exitReason, 'agent_error');
  assert.equal(f.error!.message, 'boom');
  assert.equal(f.finalText, 'partial');

  const crashed = sb.start('codex', 'EXIT');
  const c = await sb.waitTerminal(crashed.json.jobId);
  assert.equal(c.status, 'failed');
  assert.equal(c.exitReason, 'child_exit');
  assert.match(c.error!.message, /code 3/);

  const missing = sb.start('codex', 'SUCCESS', [], {
    env: { PATH: '/nonexistent' },
  });
  assert.equal(missing.code, 0, missing.stdout);
  const m = await sb.waitTerminal(missing.json.jobId);
  assert.equal(m.status, 'failed');
  assert.equal(m.exitReason, 'spawn_error');
  assert.match(m.error!.message, /codex/);
  const r = sb.run(['result', missing.json.jobId]);
  assert.equal(r.code, 0);
  assert.equal(r.json.status, 'failed');
});

test('T08 codex unsupported server request gets a JSON-RPC error; an approval left to the client is declined at once', async () => {
  const q = sb.start('codex', 'QUESTION');
  const qd = await sb.waitTerminal(q.json.jobId);
  assert.equal(qd.status, 'completed');
  assert.equal(qd.finalText, 'question error: -32601');
  assert.ok(sb.events(q.json.jobId).some((e) => e.type === 'unsupported_request' && e.payload.method === 'item/tool/requestUserInput'));

  const asked = sb.start('codex', 'APPROVAL');
  const done = await sb.waitTerminal(asked.json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'decision: decline');
  const denied = sb.events(asked.json.jobId).find((e) => e.type === 'permission_denied');
  assert.equal(denied.payload.request.command, 'touch x');
});

test('T09 codex cancel interrupts the turn, waits for exit, then refuses further control', async () => {
  const { json } = sb.start('codex', 'HANG');
  const { jobId } = json;
  await sb.waitStatus(jobId, 'running');
  const cancel = sb.run(['cancel', jobId]);
  assert.equal(cancel.code, 0, cancel.stdout);
  assert.equal(cancel.json.job.status, 'cancelled');
  assert.equal(cancel.json.job.exitReason, 'cancelled');
  const interrupt = sb.fakeLog().find((e) => e.recv?.method === 'turn/interrupt');
  assert.deepEqual(interrupt.recv.params, { threadId: '00000000-0000-4000-8000-000000000001', turnId: 'turn-1' });
  const st = sb.state(jobId);
  assert.ok(!isAlive(-st.worker.childPgid!), 'agent process group must be gone');
  const types = sb.events(jobId).map((e) => e.type);
  assert.ok(types.indexOf('process_exit') < types.indexOf('job_finished'));

  assert.equal(sb.run(['cancel', jobId]).code, 4);
  assert.equal(sb.run(['steer', jobId, '--message-file', sb.prompt('x')]).code, 4);
});

test('T12 codex resume reuses the explicit thread in a new job and leaves the parent untouched', async () => {
  const first = sb.start('codex', 'SUCCESS first');
  const parentId = first.json.jobId;
  await sb.waitTerminal(parentId);
  const parentBefore = JSON.stringify(sb.state(parentId));

  const resumed = sb.run(['resume', parentId, '--prompt-file', sb.prompt('SUCCESS again')]);
  assert.equal(resumed.code, 0, resumed.stdout);
  const childId = resumed.json.jobId;
  assert.notEqual(childId, parentId);
  const done = await sb.waitTerminal(childId);
  assert.equal(done.status, 'completed');
  assert.equal(done.parentJobId, parentId);
  assert.equal(done.resumeSessionId, '00000000-0000-4000-8000-000000000001');
  assert.equal(done.cwd, sb.root);
  assert.equal(JSON.stringify(sb.state(parentId)), parentBefore);

  const resumeReq = sb.fakeLog().filter((e) => e.recv?.method === 'thread/resume').at(-1).recv;
  assert.deepEqual(resumeReq.params, { threadId: '00000000-0000-4000-8000-000000000001', cwd: sb.root, ...AUTO_POLICY });

  const running = sb.start('codex', 'HANG');
  await sb.waitStatus(running.json.jobId, 'running');
  const refused = sb.run(['resume', running.json.jobId, '--prompt-file', sb.prompt('SUCCESS')]);
  assert.equal(refused.code, 4, refused.stdout);
  sb.run(['cancel', running.json.jobId]);
});

test('T34 codex start --session resumes the given thread', async () => {
  const { json, code, stdout } = sb.start('codex', 'SUCCESS adopted', ['--session', '00000000-0000-4000-8000-000000000002']);
  assert.equal(code, 0, stdout);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.parentJobId, null);
  assert.equal(done.resumeSessionId, '00000000-0000-4000-8000-000000000002');
  const resumeReq = sb.fakeLog().filter((e) => e.recv?.method === 'thread/resume').at(-1).recv;
  assert.deepEqual(resumeReq.params, { threadId: '00000000-0000-4000-8000-000000000002', cwd: sb.root, ...AUTO_POLICY });
});

test('T27 codex turn that completes in the same chunk as the turn/start response still finishes the job', async () => {
  const { json } = sb.start('codex', 'SUCCESS INSTANT');
  const done = await sb.waitTerminal(json.jobId, 5000);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'done: SUCCESS INSTANT');
});

test('T28 cancel while the session is still starting never sends the prompt to the agent', async () => {
  const started = sb.start('codex', 'SUCCESS too late', [], {
    env: { FAKE_CODEX_THREAD_START_DELAY_MS: '1000' },
  });
  const { jobId } = started.json;
  const cancel = sb.run(['cancel', jobId]);
  assert.equal(cancel.code, 0, cancel.stdout);
  assert.equal(cancel.json.job.status, 'cancelled');
  const promptSent = sb.fakeLog().some((e) => e.recv?.method === 'turn/start' && e.recv.params.input[0].text === 'SUCCESS too late');
  assert.equal(promptSent, false);
});

test('T12b resume after the parent job directory was removed is a usage error naming the missing cwd', async () => {
  const { mkdirSync, rmSync } = await import('node:fs');
  const gone = `${sb.root}/gone`;
  mkdirSync(gone);
  const first = sb.run(['start', '--agent', 'codex', '--cwd', gone, '--prompt-file', sb.prompt('SUCCESS gone')]);
  await sb.waitTerminal(first.json.jobId);
  rmSync(gone, { recursive: true });
  const resumed = sb.run(['resume', first.json.jobId, '--prompt-file', sb.prompt('SUCCESS again')]);
  assert.equal(resumed.code, 2, resumed.stdout);
  assert.match(resumed.json.error.message, /does not exist/);
});

test('T41 codex without automatic review fails as unsupported before the prompt is sent', async () => {
  const started = sb.start('codex', 'SUCCESS no auto', [], { env: { FAKE_CODEX_REVIEWER: 'user' } });
  const done = await sb.waitTerminal(started.json.jobId);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'unsupported');
  assert.match(done.error!.message, /auto_review/);
  const prompts = sb.fakeLog().filter((e) => e.recv?.method === 'turn/start').map((e) => e.recv.params.input[0].text);
  assert.ok(!prompts.includes('SUCCESS no auto'));
});
