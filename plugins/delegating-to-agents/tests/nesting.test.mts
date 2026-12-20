import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { createSandbox, isAlive, type RunResult } from './helpers.mts';

const EXIT_USAGE = 2;
const sb = createSandbox();
after(() => sb.cleanup());

const nesting = (depth: number, maxDepth: number): NodeJS.ProcessEnv => ({
  DELEGATING_TO_AGENTS_DEPTH: String(depth),
  DELEGATING_TO_AGENTS_MAX_DEPTH: String(maxDepth),
});

const startIn = (env: NodeJS.ProcessEnv, extra: string[] = []): RunResult =>
  sb.start('codex', 'SUCCESS', extra, { env });

/** Nesting limits the agent of this job was started with. */
async function childLimits(r: RunResult): Promise<NodeJS.ProcessEnv> {
  assert.equal(r.code, 0, r.stdout);
  const { worker } = await sb.waitTerminal(r.json.jobId);
  const env = sb.fakeLog().find((e) => e.pid === worker.childPid && e.nesting).nesting;
  return Object.fromEntries(Object.keys(nesting(0, 0)).map((key) => [key, env[key]]));
}

function assertRefused(r: RunResult, code: string): void {
  assert.equal(r.code, EXIT_USAGE, r.stdout);
  assert.equal(r.json.error.code, code, r.stdout);
}

test('T38 a job may not delegate further unless --max-depth allows it', async () => {
  assert.deepEqual(await childLimits(startIn({})), nesting(1, 1));
  assert.deepEqual(await childLimits(startIn({}, ['--max-depth', '2'])), nesting(1, 2));
  assertRefused(startIn(nesting(1, 1)), 'nested_delegation');
  assertRefused(startIn({ DELEGATING_TO_AGENTS_DEPTH: '1' }), 'nested_delegation');
});

test('T38 a nested job goes one level deeper under the inherited limit, up to that limit', async () => {
  assert.deepEqual(await childLimits(startIn(nesting(1, 2))), nesting(2, 2));
  assertRefused(startIn(nesting(2, 2)), 'nested_delegation');
});

test('T38 a nested job can lower the depth limit but not raise it', async () => {
  assert.deepEqual(await childLimits(startIn(nesting(1, 3), ['--max-depth', '2'])), nesting(2, 2));
  assertRefused(startIn(nesting(1, 2), ['--max-depth', '3']), 'usage');
  for (const value of ['0', '4', 'x', '']) assertRefused(startIn({}, [`--max-depth=${value}`]), 'usage');
});

/** Environment the agent of a running job passes on to the jobs it starts. */
async function agentEnv(jobId: string): Promise<NodeJS.ProcessEnv> {
  const { worker } = await sb.waitStatus(jobId, 'running');
  return sb.fakeLog().find((e) => e.pid === worker.childPid && e.nesting).nesting;
}

/** Three levels of running jobs, each started from inside the one before. Nested jobs use the inherited state directory. */
async function startChain(extra: string[]): Promise<string[]> {
  const top = sb.start('codex', 'HANG', ['--max-depth', '3', ...extra]).json.jobId;
  const chain = [top];
  for (let level = 2; level <= 3; level += 1) {
    const args = ['start', '--agent', 'codex', '--cwd', sb.root, '--prompt-file', sb.prompt('HANG')];
    const nested = sb.run(args, { stateDir: false, env: await agentEnv(chain.at(-1)!) });
    assert.equal(nested.code, 0, nested.stdout);
    assert.equal(sb.state(nested.json.jobId).delegatedBy, chain.at(-1));
    chain.push(nested.json.jobId);
  }
  await sb.waitStatus(chain.at(-1)!, 'running');
  return chain;
}

test('T42 cancelling a job also stops the jobs its agent started, at every level, and no other job', async () => {
  const chain = await startChain([]);
  const other = sb.start('codex', 'HANG').json.jobId;
  const r = sb.run(['cancel', chain[0]]);
  assert.equal(r.json.job.status, 'cancelled', r.stdout);
  for (const jobId of chain) {
    const st = sb.state(jobId);
    assert.equal(st.status, 'cancelled');
    assert.ok(!isAlive(-st.worker.childPgid!));
  }
  assert.ok(isAlive(sb.state(other).worker.pid!));
  assert.equal(sb.run(['cancel', other]).code, 0);
});

test('T42 a job that times out stops the jobs its agent started', async () => {
  const chain = await startChain(['--timeout-sec', '3']);
  assert.equal((await sb.waitTerminal(chain[0])).exitReason, 'timeout');
  for (const jobId of chain.slice(1)) assert.equal(sb.state(jobId).status, 'cancelled');
});

test('T42 a cancelled job whose nested job cannot be stopped says so instead of reporting cancelled', async () => {
  const top = sb.start('codex', 'HANG', ['--max-depth', '2']).json.jobId;
  const started = sb.start('codex', 'HANG', [], { env: await agentEnv(top) });
  assert.equal(started.code, 0, started.stdout);
  const { jobId } = started.json;
  const st = await sb.waitStatus(jobId, 'running');
  rmSync(st.worker.socketPath);
  const r = sb.run(['cancel', top]);
  assert.equal(r.json.job.status, 'failed', r.stdout);
  assert.match(r.json.job.error.message, new RegExp(jobId));
});
