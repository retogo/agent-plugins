import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSandbox, DELEGATE } from './helpers.mts';

const EXIT_INVALID_STATE = 4;
/** Larger than any real pid, so the process never exists. */
const DEAD_PID = 99_999_999;
const STALE = '00000000-0000-4000-8000-000000000099';

const sb = createSandbox({
  FAKE_AGY_CONVERSATIONS: JSON.stringify([['00000000-0000-4000-8000-000000000012', 'active', 'Open'], ['00000000-0000-4000-8000-000000000013', 'idle', 'was active once']]),
});
after(() => sb.cleanup());

const sessionsDir = join(sb.root, '.claude', 'sessions');
mkdirSync(sessionsDir, { recursive: true });
const ownStart = spawnSync('ps', ['-o', 'lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }).stdout.trim();

function addClaudeSession(sessionId: string, pid: number, procStart = ownStart): void {
  writeFileSync(join(sessionsDir, `${pid}.json`), JSON.stringify({ sessionId, pid, procStart }));
}

const agyStart = (session: string) => sb.start('agy', 'SUCCESS', ['--session', session]);

test('T37 start --session refuses a claude or agy session that is open on a screen', () => {
  addClaudeSession('00000000-0000-4000-8000-000000000007', process.pid);
  for (const r of [sb.start('claude', 'SUCCESS', ['--session', '00000000-0000-4000-8000-000000000007']), agyStart('00000000-0000-4000-8000-000000000012')]) {
    assert.equal(r.code, EXIT_INVALID_STATE, r.stdout);
    assert.match(r.json.error.message, /open on a screen/);
  }
  assert.deepEqual(sb.fakeLog(), []);
});

test('T37 sessions that are closed, or whose process is gone, can be continued', async () => {
  addClaudeSession('00000000-0000-4000-8000-000000000008', DEAD_PID);
  for (const r of [sb.start('claude', 'SUCCESS', ['--session', '00000000-0000-4000-8000-000000000008']), agyStart('00000000-0000-4000-8000-000000000013')]) {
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
  addClaudeSession('00000000-0000-4000-8000-000000000009', DEAD_PID);
  const holder = sb.start('claude', 'HANG', ['--session', '00000000-0000-4000-8000-000000000009']);
  assert.equal(holder.code, 0, holder.stdout);
  addClaudeSession('00000000-0000-4000-8000-000000000009', process.pid);
  const r = sb.start('claude', 'SUCCESS', ['--session', '00000000-0000-4000-8000-000000000009']);
  assert.equal(r.json.error.code, 'locked', r.stdout);
  assert.equal(r.json.error.details.ownerJobId, holder.json.jobId);
  assert.equal(sb.run(['cancel', holder.json.jobId]).code, 0);
});

test('T43 a session file left behind by a crash does not count as open once its pid belongs to another process', async () => {
  addClaudeSession(STALE, process.pid, 'Thu Jan  1 00:00:00 2026');
  const r = sb.start('claude', 'SUCCESS', ['--session', STALE]);
  assert.equal(r.code, 0, r.stdout);
  await sb.waitTerminal(r.json.jobId);
});

test('T44 an unreadable session file is ignored when its process is gone, and named when it is alive', async () => {
  const broken = { gone: join(sessionsDir, `${DEAD_PID}.json`), alive: join(sessionsDir, `${process.pid}.json`) };
  rmSync(broken.alive, { force: true });
  writeFileSync(broken.gone, '');
  const ok = sb.start('claude', 'SUCCESS', ['--session', STALE]);
  assert.equal(ok.code, 0, ok.stdout);
  await sb.waitTerminal(ok.json.jobId);

  writeFileSync(broken.alive, '{"sessionId":');
  const refused = sb.start('claude', 'SUCCESS', ['--session', STALE]);
  rmSync(broken.alive);
  assert.equal(refused.code, EXIT_INVALID_STATE, refused.stdout);
  assert.ok(refused.json.error.message.includes(broken.alive), refused.stdout);
});

test('T45 killing start while it looks for open sessions does not leave the session locked', async () => {
  const args = ['start', '--agent', 'agy', '--cwd', sb.root, '--prompt-file', sb.prompt('SUCCESS'), '--session', STALE, '--state-dir', sb.stateDir];
  const slow = spawn(process.execPath, [DELEGATE, ...args], { env: { ...sb.env, FAKE_AGY_LIST_DELAY_MS: '3000' }, stdio: 'ignore' });
  const exited = new Promise((r) => slow.once('exit', r));
  await new Promise((r) => setTimeout(r, 1000));
  slow.kill('SIGKILL');
  await exited;
  const r = agyStart(STALE);
  assert.equal(r.code, 0, r.stdout);
  await sb.waitTerminal(r.json.jobId);
});
