import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSandbox } from './helpers.mts';

const EXIT_INVALID_STATE = 4;
/** Larger than any real pid, so the process never exists. */
const DEAD_PID = 99_999_999;

const sb = createSandbox({
  FAKE_AGY_CONVERSATIONS: JSON.stringify([['conv-open', 'active', 'Open'], ['conv-closed', 'idle', 'was active once']]),
});
after(() => sb.cleanup());

function addClaudeSession(sessionId: string, pid: number): void {
  const dir = join(sb.root, '.claude', 'sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.json`), JSON.stringify({ sessionId, pid }));
}

const agyStart = (session: string) => sb.start('agy', 'SUCCESS', ['--session', session]);

test('T37 start --session refuses a claude or agy session that is open on a screen', () => {
  addClaudeSession('sess-open', process.pid);
  for (const r of [sb.start('claude', 'SUCCESS', ['--session', 'sess-open']), agyStart('conv-open')]) {
    assert.equal(r.code, EXIT_INVALID_STATE, r.stdout);
    assert.match(r.json.error.message, /open on a screen/);
  }
  assert.deepEqual(sb.fakeLog(), []);
});

test('T37 sessions that are closed, or whose process is gone, can be continued', async () => {
  addClaudeSession('sess-gone', DEAD_PID);
  for (const r of [sb.start('claude', 'SUCCESS', ['--session', 'sess-gone']), agyStart('conv-closed')]) {
    assert.equal(r.code, 0, r.stdout);
    assert.equal((await sb.waitTerminal(r.json.jobId)).status, 'completed');
  }
});

test('T37 resume refuses a job session the user has opened since', async () => {
  const first = sb.start('claude', 'SUCCESS');
  const { sessionId } = await sb.waitTerminal(first.json.jobId);
  assert.ok(sessionId);
  addClaudeSession(sessionId, process.pid);
  const r = sb.run(['resume', first.json.jobId, '--prompt-file', sb.prompt('SUCCESS')]);
  assert.equal(r.code, EXIT_INVALID_STATE, r.stdout);
});

test('T37 a session that one of our own jobs is using is reported as locked, not as open on a screen', async () => {
  addClaudeSession('sess-ours', DEAD_PID);
  const holder = sb.start('claude', 'HANG', ['--session', 'sess-ours']);
  assert.equal(holder.code, 0, holder.stdout);
  addClaudeSession('sess-ours', process.pid);
  const r = sb.start('claude', 'SUCCESS', ['--session', 'sess-ours']);
  assert.equal(r.json.error.code, 'locked', r.stdout);
  assert.equal(r.json.error.details.ownerJobId, holder.json.jobId);
  assert.equal(sb.run(['cancel', holder.json.jobId]).code, 0);
});
