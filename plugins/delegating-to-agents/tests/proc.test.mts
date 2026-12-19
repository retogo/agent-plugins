import { test } from 'node:test';
import assert from 'node:assert/strict';
import { signalGroup } from '../skills/delegating-to-agents/scripts/lib/proc.mts';

function withKillFailing<T>(code: string, fn: () => T): T {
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
