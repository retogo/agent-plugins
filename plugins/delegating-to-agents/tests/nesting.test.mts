import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox, type RunResult } from './helpers.mts';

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
  return sb.fakeLog().find((e) => e.pid === worker.childPid && e.nesting).nesting;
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
