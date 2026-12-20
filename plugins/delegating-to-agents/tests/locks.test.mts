import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox, type RunResult } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

test('T23 jobs on the same directory run in parallel', () => {
  const jobs = ['codex', 'claude', 'agy'].map((agent) => sb.start(agent, 'HANG'));
  for (const r of jobs) assert.equal(r.code, 0, r.stdout);
  for (const r of jobs) assert.equal(sb.run(['cancel', r.json.jobId]).json.job.status, 'cancelled');
});

test('T24 the same session cannot be resumed twice at once', async () => {
  const parent = sb.start('codex', 'SUCCESS');
  await sb.waitTerminal(parent.json.jobId);
  const first = sb.run(['resume', parent.json.jobId, '--prompt-file', sb.prompt('HANG')]);
  assert.equal(first.code, 0, first.stdout);
  const second = sb.run(['resume', parent.json.jobId, '--prompt-file', sb.prompt('SUCCESS')]);
  assert.equal(second.code, 3, second.stdout);
  assert.equal(second.json.error.details.ownerJobId, first.json.jobId);
  assert.equal(sb.run(['cancel', first.json.jobId]).code, 0);
  const third = sb.run(['resume', parent.json.jobId, '--prompt-file', sb.prompt('SUCCESS')]);
  assert.equal(third.code, 0, third.stdout);
  await sb.waitTerminal(third.json.jobId);
});

test('T36 start --session shares the session lock with start --session and resume', async () => {
  const parent = sb.start('codex', 'SUCCESS');
  const sessionId = (await sb.waitTerminal(parent.json.jobId)).sessionId!;
  const holder = sb.start('codex', 'HANG', ['--session', sessionId]);
  assert.equal(holder.code, 0, holder.stdout);
  const refused = [
    sb.start('codex', 'SUCCESS', ['--session', sessionId]),
    sb.run(['resume', parent.json.jobId, '--prompt-file', sb.prompt('SUCCESS')]),
  ];
  for (const r of refused) {
    assert.equal(r.code, 3, r.stdout);
    assert.equal(r.json.error.details.ownerJobId, holder.json.jobId);
  }
  assert.equal(sb.run(['cancel', holder.json.jobId]).code, 0);
});

test('T24b concurrent starts on the same session: exactly one wins', async () => {
  const { spawn } = await import('node:child_process');
  const { DELEGATE } = await import('./helpers.mts');
  const runs = Array.from({ length: 4 }, () =>
    new Promise<Pick<RunResult, 'code' | 'json'>>((resolveRun) => {
      const p = spawn(process.execPath, [
        DELEGATE, 'start', '--agent', 'codex', '--cwd', sb.root, '--prompt-file', sb.prompt('HANG'),
        '--session', '00000000-0000-4000-8000-000000000004', '--state-dir', sb.stateDir,
      ], { env: sb.env });
      let out = '';
      p.stdout.on('data', (c) => (out += c));
      p.on('exit', (code) => resolveRun({ code, json: JSON.parse(out) }));
    }),
  );
  const results = await Promise.all(runs);
  for (const r of results) if (r.json.jobId) sb.jobs.add({ jobId: r.json.jobId, stateDir: sb.stateDir });
  const winners = results.filter((r) => r.code === 0);
  assert.equal(winners.length, 1, JSON.stringify(results));
  assert.ok(results.filter((r) => r.code !== 0).every((r) => r.code === 3));
  assert.equal(sb.run(['cancel', winners[0].json.jobId]).code, 0);
});
