import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writerLockKey } from '../skills/delegating-to-agents/scripts/lib/locks.mts';
import { createSandbox, type RunResult } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

function git(cwd: string, ...args: string[]) {
  const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
}

function makeRepo() {
  const repo = join(sb.root, 'repo');
  mkdirSync(join(repo, 'a'), { recursive: true });
  mkdirSync(join(repo, 'b'), { recursive: true });
  git(repo, 'init', '-q');
  writeFileSync(join(repo, 'a', 'f.txt'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  const worktree = join(sb.root, 'wt');
  git(repo, 'worktree', 'add', '-q', worktree);
  return { repo, worktree };
}

const startIn = (cwd: string, prompt: string, mode: string) =>
  sb.run(['start', '--agent', 'codex', '--cwd', cwd, '--prompt-file', sb.prompt(prompt), '--mode', mode]);

test('T23 one writer per git checkout; read-only and other worktrees run in parallel; lock released at end', async () => {
  const { repo, worktree } = makeRepo();
  const writer = startIn(join(repo, 'a'), 'HANG', 'workspace-write');
  assert.equal(writer.code, 0, writer.stdout);

  const rival = startIn(join(repo, 'b'), 'SUCCESS', 'workspace-write');
  assert.equal(rival.code, 3, rival.stdout);
  assert.equal(rival.json.error.code, 'locked');
  assert.equal(rival.json.error.details.ownerJobId, writer.json.jobId);

  const reader = startIn(join(repo, 'b'), 'SUCCESS', 'read-only');
  assert.equal(reader.code, 0, reader.stdout);
  const otherTree = startIn(worktree, 'SUCCESS', 'workspace-write');
  assert.equal(otherTree.code, 0, otherTree.stdout);

  assert.equal(sb.run(['cancel', writer.json.jobId]).code, 0);
  const again = startIn(join(repo, 'b'), 'SUCCESS', 'workspace-write');
  assert.equal(again.code, 0, again.stdout);
  await sb.waitTerminal(again.json.jobId);
  await sb.waitTerminal(reader.json.jobId);
  await sb.waitTerminal(otherTree.json.jobId);
});

test('T24 the same session cannot be resumed twice at once, even read-only', async () => {
  const parent = sb.start('codex', 'SUCCESS');
  await sb.waitTerminal(parent.json.jobId);
  const first = sb.run(['resume', parent.json.jobId, '--prompt-file', sb.prompt('HANG')]);
  assert.equal(first.code, 0, first.stdout);
  const second = sb.run(['resume', parent.json.jobId, '--prompt-file', sb.prompt('SUCCESS')]);
  assert.equal(second.code, 3, second.stdout);
  assert.equal(second.json.error.details.kind, 'session');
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
    assert.equal(r.json.error.details.kind, 'session');
    assert.equal(r.json.error.details.ownerJobId, holder.json.jobId);
  }
  assert.equal(sb.run(['cancel', holder.json.jobId]).code, 0);
});

test('T23 concurrent writer starts on the same checkout: exactly one wins', async () => {
  const dir = join(sb.root, 'plain');
  mkdirSync(dir);
  const { spawn } = await import('node:child_process');
  const { DELEGATE } = await import('./helpers.mts');
  const runs = Array.from({ length: 4 }, () =>
    new Promise<Pick<RunResult, 'code' | 'json'>>((resolveRun) => {
      const p = spawn(process.execPath, [
        DELEGATE, 'start', '--agent', 'codex', '--cwd', dir, '--prompt-file', sb.prompt('HANG'),
        '--mode', 'workspace-write', '--state-dir', sb.stateDir,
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

test('T23c the writer lock key comes from --cwd even when GIT_DIR and GIT_WORK_TREE point at another repository', async () => {
  const { realpathSync } = await import('node:fs');
  const mine = join(sb.root, 'mine');
  const other = join(sb.root, 'other');
  for (const dir of [mine, other]) {
    mkdirSync(dir);
    git(dir, 'init', '-q');
  }
  const overrides = { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other };
  const saved = Object.fromEntries(Object.keys(overrides).map((k) => [k, process.env[k]]));
  Object.assign(process.env, overrides);
  try {
    assert.equal(writerLockKey(mine), realpathSync(mine));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
