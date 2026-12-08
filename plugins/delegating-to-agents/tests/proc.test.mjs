import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { SKILL_DIR } from './helpers.mjs';

const { signalGroup } = await import(join(SKILL_DIR, 'scripts', 'lib', 'proc.mjs'));

function withKillFailing(code, fn) {
  const original = process.kill;
  process.kill = () => {
    throw Object.assign(new Error(code), { code });
  };
  try {
    return fn();
  } finally {
    process.kill = original;
  }
}

test('T31 signalGroup reports a group it may not signal instead of throwing, so shutdown can still finish', () => {
  assert.equal(withKillFailing('EPERM', () => signalGroup(12345, 'SIGTERM')), 'EPERM');
  assert.equal(withKillFailing('ESRCH', () => signalGroup(12345, 'SIGTERM')), null);
});
