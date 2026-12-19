import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox, isAlive, waitFor } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

test('T10 agent ignoring stdin EOF and SIGTERM is SIGKILLed with its whole process group', async () => {
  const { json } = sb.start('codex', 'STUBBORN');
  const { jobId } = json;
  await sb.waitStatus(jobId, 'running');
  const grandchild = await waitGrandchild();
  assert.ok(isAlive(grandchild));

  const cancel = sb.run(['cancel', jobId]);
  assert.equal(cancel.code, 0, cancel.stdout);
  assert.equal(cancel.json.job.status, 'cancelled');
  assert.ok(!isAlive(grandchild), 'grandchild must be killed');
  assert.ok(!isAlive(-sb.state(jobId).worker.childPgid!));
  const signals = sb.events(jobId).filter((e) => e.type === 'signal').map((e) => e.payload.signal);
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  assert.ok(sb.fakeLog().some((e) => e.event === 'sigterm_ignored'));
});

test('T11 timeout interrupts the agent and ends as failed/timeout', async () => {
  const { json } = sb.start('codex', 'HANG', ['--timeout-sec', '1']);
  const done = await sb.waitTerminal(json.jobId, 10_000);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitReason, 'timeout');
  assert.equal(done.error!.code, 'timeout');
  assert.ok(!isAlive(-done.worker.childPgid!));
  assert.ok(sb.events(json.jobId).some((e) => e.type === 'stop_requested' && e.payload.reason === 'timeout'));
});

test('T11b cancel during a stop already in progress waits for the same stop instead of failing', async () => {
  const { json } = sb.start('codex', 'STUBBORN', ['--timeout-sec', '1']);
  await sb.waitStatus(json.jobId, 'cancelling', 5000);
  const cancel = sb.run(['cancel', json.jobId]);
  assert.equal(cancel.code, 0, cancel.stdout);
  assert.equal(cancel.json.job.status, 'failed');
  assert.equal(cancel.json.job.exitReason, 'timeout');
});

test('T25 dead worker is reported lost; lock is kept until cancel confirms worker and agent group are gone', async () => {
  const { mkdirSync } = await import('node:fs');
  const dir = `${sb.root}/lost`;
  mkdirSync(dir);
  const startHere = (prompt = 'HANG') =>
    sb.run(['start', '--agent', 'codex', '--cwd', dir, '--prompt-file', sb.prompt(prompt), '--mode', 'workspace-write']);
  const { json } = startHere('STUBBORN');
  const st = await sb.waitStatus(json.jobId, 'running');
  process.kill(st.worker.pid!, 'SIGKILL');
  await waitFor(() => !isAlive(st.worker.pid!));

  const status = sb.run(['status', json.jobId]);
  assert.equal(status.code, 0);
  assert.equal(status.json.job.status, 'lost');
  assert.equal(status.json.workerAlive, false);
  const unconfirmed = sb.run(['result', json.jobId]);
  assert.equal(unconfirmed.code, 4, unconfirmed.stdout);
  assert.match(unconfirmed.json.error.message, /cancel/);
  assert.equal(startHere().code, 3, 'lock must not be released automatically');

  const refused = sb.run(['cancel', json.jobId]);
  assert.equal(refused.code, 5, refused.stdout);
  assert.match(refused.json.error.message, /process group/);
  assert.ok(isAlive(-st.worker.childPgid!), 'unconfirmed processes must not be killed by cancel');

  process.kill(-st.worker.childPgid!, 'SIGKILL');
  await waitFor(() => !isAlive(-st.worker.childPgid!));
  const confirmed = sb.run(['cancel', json.jobId]);
  assert.equal(confirmed.code, 0, confirmed.stdout);
  assert.equal(confirmed.json.job.status, 'lost');
  assert.equal(sb.state(json.jobId).status, 'lost');
  const next = startHere();
  assert.equal(next.code, 0, next.stdout);
  assert.equal(sb.run(['cancel', next.json.jobId]).code, 0);
});

test('T29 an unreachable socket with a live worker is reported as unreachable, never as lost', async () => {
  const { rmSync } = await import('node:fs');
  const { json } = sb.start('codex', 'HANG');
  const st = await sb.waitStatus(json.jobId, 'running');
  rmSync(st.worker.socketPath);

  for (const command of ['status', 'result']) {
    const res = sb.run([command, json.jobId]);
    assert.equal(res.code, 5, res.stdout);
    assert.equal(res.json.error.code, 'worker_unreachable');
  }
  assert.ok(isAlive(st.worker.pid!));
  assert.equal(sb.state(json.jobId).status, 'running');
});

async function waitGrandchild() {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const entry = sb.fakeLog().find((e) => e.event === 'grandchild');
    if (entry) return entry.grandchildPid;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('grandchild not spawned');
}
