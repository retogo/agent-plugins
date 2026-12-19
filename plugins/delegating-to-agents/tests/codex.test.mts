import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Json } from '../skills/delegating-to-agents/scripts/lib/contract.mts';
import { createSandbox, isAlive } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

test('T04 codex read-only success: start, status, result with agent messages only', async () => {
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
  assert.equal(result.json.sessionId, 'thr-new');
  assert.doesNotMatch(result.json.finalText, /secret thinking/);

  const sent = sb.fakeLog().filter((e) => e.agent === 'codex' && e.recv).map((e) => e.recv);
  const methods = sent.map((m) => m.method);
  assert.deepEqual(methods.slice(0, 4), ['initialize', 'initialized', 'thread/start', 'turn/start']);
  const threadStart = sent.find((m) => m.method === 'thread/start');
  assert.equal(threadStart.params.sandbox, 'read-only');
  assert.equal(threadStart.params.approvalPolicy, 'never');
  assert.equal(threadStart.params.cwd, sb.root);
  assert.equal('model' in threadStart.params, false);
  const turnStart = sent.find((m) => m.method === 'turn/start');
  assert.equal('effort' in turnStart.params, false);
  assert.equal(turnStart.params.threadId, 'thr-new');

  const st = sb.state(jobId);
  assert.equal(st.readOnlyEnforcement, 'codex-sandbox-read-only');
  assert.deepEqual(st.pendingApprovals, []);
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
  const steerReq = sb.fakeLog().find((e) => e.recv?.method === 'turn/steer' && e.recv.params.threadId === 'thr-new');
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

  const missing = sb.run(['start', '--agent', 'codex', '--cwd', sb.root, '--prompt-file', sb.prompt('SUCCESS')], {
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

test('T07 codex workspace-write approval is relayed with the full request and steer waits', async () => {
  const { json } = sb.start('codex', 'APPROVAL', ['--mode', 'workspace-write']);
  const { jobId } = json;
  const waiting = await sb.waitStatus(jobId, 'waiting_approval');
  assert.equal(waiting.pendingApprovals.length, 1);
  const pending = waiting.pendingApprovals[0];
  assert.equal(pending.kind, 'item/commandExecution/requestApproval');
  assert.equal((pending.request as Json).command, 'touch x');
  assert.equal((pending.request as Json).reason, 'needs write');

  const steer = sb.run(['steer', jobId, '--message-file', sb.prompt('hurry')]);
  assert.equal(steer.code, 4, steer.stdout);

  const bad = sb.run(['approve', jobId, '--request-id', pending.requestId, '--decision', 'maybe']);
  assert.equal(bad.code, 2);
  const unknown = sb.run(['approve', jobId, '--request-id', 'nope', '--decision', 'allow']);
  assert.equal(unknown.code, 4);

  const ok = sb.run(['approve', jobId, '--request-id', pending.requestId, '--decision', 'allow']);
  assert.equal(ok.code, 0, ok.stdout);
  assert.equal(ok.json.decision, 'allow');
  const done = await sb.waitTerminal(jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'decision: accept');
  assert.deepEqual(done.pendingApprovals, []);

  const threadStart = sb.fakeLog().filter((e) => e.recv?.method === 'thread/start').at(-1).recv;
  assert.equal(threadStart.params.sandbox, 'workspace-write');
  assert.equal(threadStart.params.approvalPolicy, 'on-request');
});

test('T08 codex unsupported server request gets a JSON-RPC error; read-only approvals are denied, not queued', async () => {
  const q = sb.start('codex', 'QUESTION');
  const qd = await sb.waitTerminal(q.json.jobId);
  assert.equal(qd.status, 'completed');
  assert.equal(qd.finalText, 'question error: -32601');
  assert.ok(sb.events(q.json.jobId).some((e) => e.type === 'unsupported_request' && e.payload.method === 'item/tool/requestUserInput'));

  const ro = sb.start('codex', 'APPROVAL');
  const rd = await sb.waitTerminal(ro.json.jobId);
  assert.equal(rd.finalText, 'decision: decline');
  const auto = sb.events(ro.json.jobId).find((e) => e.type === 'approval_auto_resolved');
  assert.equal(auto.payload.decision, 'deny');
  assert.equal(auto.payload.request.command, 'touch x');
  assert.equal(sb.events(ro.json.jobId).some((e) => e.type === 'approval_requested'), false);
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
  assert.deepEqual(interrupt.recv.params, { threadId: 'thr-new', turnId: 'turn-1' });
  const st = sb.state(jobId);
  assert.ok(!isAlive(-st.worker.childPgid!), 'agent process group must be gone');
  const types = sb.events(jobId).map((e) => e.type);
  assert.ok(types.indexOf('process_exit') < types.indexOf('job_finished'));

  assert.equal(sb.run(['cancel', jobId]).code, 4);
  assert.equal(sb.run(['steer', jobId, '--message-file', sb.prompt('x')]).code, 4);
});

test('T12 codex resume reuses the explicit thread in a new read-only job and leaves the parent untouched', async () => {
  const first = sb.start('codex', 'SUCCESS first', ['--mode', 'workspace-write']);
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
  assert.equal(done.resumeSessionId, 'thr-new');
  assert.equal(done.mode, 'read-only');
  assert.equal(done.cwd, sb.root);
  assert.equal(JSON.stringify(sb.state(parentId)), parentBefore);

  const resumeReq = sb.fakeLog().filter((e) => e.recv?.method === 'thread/resume').at(-1).recv;
  assert.equal(resumeReq.params.threadId, 'thr-new');
  assert.equal(resumeReq.params.sandbox, 'read-only');

  const running = sb.start('codex', 'HANG');
  await sb.waitStatus(running.json.jobId, 'running');
  const refused = sb.run(['resume', running.json.jobId, '--prompt-file', sb.prompt('SUCCESS')]);
  assert.equal(refused.code, 4, refused.stdout);
  sb.run(['cancel', running.json.jobId]);
});

test('T34 codex start --session resumes the given thread under the read-only sandbox', async () => {
  const { json, code, stdout } = sb.start('codex', 'SUCCESS adopted', ['--session', 'thr-user']);
  assert.equal(code, 0, stdout);
  const done = await sb.waitTerminal(json.jobId);
  assert.equal(done.status, 'completed');
  assert.equal(done.parentJobId, null);
  assert.equal(done.resumeSessionId, 'thr-user');
  const resumeReq = sb.fakeLog().filter((e) => e.recv?.method === 'thread/resume').at(-1).recv;
  assert.equal(resumeReq.params.threadId, 'thr-user');
  assert.equal(resumeReq.params.sandbox, 'read-only');
  assert.equal(resumeReq.params.approvalPolicy, 'never');
});

test('T27 codex turn that completes in the same chunk as the turn/start response still finishes the job', async () => {
  const { json } = sb.start('codex', 'SUCCESS INSTANT');
  const done = await sb.waitTerminal(json.jobId, 5000);
  assert.equal(done.status, 'completed');
  assert.equal(done.finalText, 'done: SUCCESS INSTANT');
});

test('T28 cancel while the session is still starting never sends the prompt to the agent', async () => {
  const started = sb.run(['start', '--agent', 'codex', '--cwd', sb.root, '--prompt-file', sb.prompt('SUCCESS too late')], {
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
  for (const mode of [[], ['--mode', 'workspace-write']]) {
    const resumed = sb.run(['resume', first.json.jobId, '--prompt-file', sb.prompt('SUCCESS again'), ...mode]);
    assert.equal(resumed.code, 2, resumed.stdout);
    assert.match(resumed.json.error.message, /does not exist/);
  }
});
