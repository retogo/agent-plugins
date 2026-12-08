import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { PLUGIN_DIR } from './helpers.mjs';

test('T26 check script: syntax of every module, no bypass flags, SKILL.md size, JSON files parse', () => {
  const res = spawnSync(process.execPath, [join(PLUGIN_DIR, 'tests', 'check.mjs')], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /checked \d+ modules/);
});
