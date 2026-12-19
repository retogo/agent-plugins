import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createSandbox, SKILL_DIR } from './helpers.mts';
import { validate } from './schema.mts';

const sb = createSandbox();
after(() => sb.cleanup());

const schema = JSON.parse(readFileSync(join(SKILL_DIR, 'references', 'state.schema.json'), 'utf8'));
const startNoStateDir = (env: NodeJS.ProcessEnv) =>
  sb.run(['start', '--agent', 'codex', '--cwd', sb.root, '--prompt-file', sb.prompt('SUCCESS')], { stateDir: false, env });

test('T03 state lives under XDG_STATE_HOME or HOME/.local/state, socket dir is private, state matches schema', async () => {
  const xdg = join(sb.root, 'xdg');
  const viaXdg = startNoStateDir({ XDG_STATE_HOME: xdg });
  assert.equal(viaXdg.code, 0, viaXdg.stdout);
  assert.equal(viaXdg.json.statePath, join(xdg, 'agent-plugins', 'delegating-to-agents', 'jobs', viaXdg.json.jobId, 'state.json'));

  const viaHome = startNoStateDir({ XDG_STATE_HOME: '' });
  assert.equal(viaHome.code, 0, viaHome.stdout);
  assert.ok(viaHome.json.statePath.startsWith(join(sb.root, '.local', 'state', 'agent-plugins', 'delegating-to-agents')));

  const dir = join(xdg, 'agent-plugins', 'delegating-to-agents');
  const status = sb.run(['status', viaXdg.json.jobId, '--state-dir', dir], { stateDir: false });
  assert.equal(status.code, 0, status.stdout);
  const socketDir = dirname(status.json.job.worker.socketPath);
  if (status.json.workerAlive) assert.equal(statSync(socketDir).mode & 0o777, 0o700);
  assert.ok(Buffer.byteLength(status.json.job.worker.socketPath) <= 100);
  assert.equal(statSync(dirname(viaXdg.json.statePath)).mode & 0o777, 0o700);

  const final = await sb.waitTerminal(viaXdg.json.jobId, undefined, dir);
  assert.deepEqual(validate(schema, final), []);
  assert.deepEqual(validate(schema, status.json.job), []);
  const seqs = readFileSync(final.paths.events, 'utf8').trim().split('\n').map((l) => JSON.parse(l).seq);
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1));
  await sb.waitTerminal(viaHome.json.jobId, undefined, dirname(dirname(dirname(viaHome.json.statePath))));

  assert.notDeepEqual(validate(schema, { ...final, surprise: true }), []);
  assert.notDeepEqual(validate(schema, { ...final, status: 'paused' }), []);
});
