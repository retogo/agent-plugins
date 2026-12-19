import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createSandbox } from './helpers.mts';

const sb = createSandbox();
after(() => sb.cleanup());

const EXIT_USAGE = 2;

test('T01 unknown subcommand is a usage error with JSON on stdout', () => {
  const r = sb.run(['frobnicate']);
  assert.equal(r.code, EXIT_USAGE);
  assert.equal(r.json.ok, false);
  assert.equal(r.json.error.code, 'usage');
});

test('T01 start rejects unknown agent, relative cwd, missing prompt file, bad mode and timeout', () => {
  const prompt = sb.prompt('SUCCESS');
  const cases = [
    ['--agent', 'grok', '--cwd', sb.root, '--prompt-file', prompt],
    ['--agent', 'codex', '--cwd', 'relative/dir', '--prompt-file', prompt],
    ['--agent', 'codex', '--cwd', sb.root, '--prompt-file', `${sb.root}/missing.txt`],
    ['--agent', 'codex', '--cwd', sb.root, '--prompt-file', prompt, '--mode', 'full'],
    ['--agent', 'codex', '--cwd', sb.root, '--prompt-file', prompt, '--timeout-sec', '0'],
    ['--agent', 'codex', '--cwd', sb.root, '--prompt-file', prompt, '--timeout-sec', 'abc'],
    ['--agent', 'codex', '--cwd', sb.root, '--prompt-file', prompt, '--bogus', 'x'],
    ['--agent', 'codex', '--cwd', `${sb.root}/nope`, '--prompt-file', prompt],
    ['--agent', 'codex', '--cwd', sb.root, '--prompt-file', prompt, '--model', ''],
  ];
  for (const args of cases) {
    const r = sb.run(['start', ...args]);
    assert.equal(r.code, EXIT_USAGE, `expected usage error for ${args.join(' ')}: ${r.stdout}`);
    assert.equal(r.json.ok, false);
  }
});

test('T33 start rejects a --session that is not a plain session id before any worker starts', () => {
  for (const session of ['', ' ', '-c', '--dangerously-skip-permissions', '../etc', 'two words']) {
    const r = sb.start('claude', 'SUCCESS', [`--session=${session}`]);
    assert.equal(r.code, EXIT_USAGE, `expected usage error for ${JSON.stringify(session)}: ${r.stdout}`);
    assert.match(r.json.error.message, /--session/);
  }
  assert.deepEqual(sb.fakeLog(), []);
});

test('T01 status of unknown job id is a usage error', () => {
  const r = sb.run(['status', '00000000-0000-4000-8000-000000000000']);
  assert.equal(r.code, EXIT_USAGE);
  const bad = sb.run(['status', '../etc']);
  assert.equal(bad.code, EXIT_USAGE);
});

test('T02 nested delegation is refused', () => {
  const r = sb.run(['start', '--agent', 'codex', '--cwd', sb.root, '--prompt-file', sb.prompt('SUCCESS')], {
    env: { DELEGATING_TO_AGENTS_DEPTH: '1' },
  });
  assert.equal(r.code, EXIT_USAGE);
  assert.equal(r.json.error.code, 'nested_delegation');
});

test('T19 agy read-only is refused before any worker starts', () => {
  const r = sb.start('agy', 'SUCCESS');
  assert.equal(r.code, EXIT_USAGE);
  assert.equal(r.json.error.code, 'unsupported');
  assert.match(r.json.error.message, /read-only/);
  assert.deepEqual(sb.fakeLog(), []);
});
