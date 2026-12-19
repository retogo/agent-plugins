#!/usr/bin/env node
// Supplemental checks for syntax, permission flags, skill structure, and JSON syntax.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
const SKILL_DIR = join(PLUGIN_DIR, 'skills', 'delegating-to-agents');
const SCRIPTS_DIR = join(SKILL_DIR, 'scripts');
const MAX_SKILL_LINES = 300;
const FORBIDDEN_IN_SCRIPTS = [
  'dangerously-skip-permissions',
  'danger-full-access',
  'bypassPermissions',
  'acceptEdits',
  '--yolo',
  'allowDangerously',
];

function walk(dir: string, ext: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(full, ext);
    return full.endsWith(ext) ? [full] : [];
  });
}

const problems: string[] = [];
const modules = walk(PLUGIN_DIR, '.mts');
for (const file of modules) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) problems.push(`syntax: ${relative(PLUGIN_DIR, file)}\n${res.stderr}`);
}
for (const file of walk(SCRIPTS_DIR, '.mts')) {
  const text = readFileSync(file, 'utf8');
  for (const token of FORBIDDEN_IN_SCRIPTS) {
    if (text.includes(token)) problems.push(`forbidden token "${token}" in ${relative(PLUGIN_DIR, file)}`);
  }
}
for (const file of [...walk(PLUGIN_DIR, '.json')]) {
  try {
    JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    problems.push(`json: ${relative(PLUGIN_DIR, file)}: ${(err as Error).message}`);
  }
}
const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
const skillLines = skill.split('\n').length;
if (skillLines > MAX_SKILL_LINES) problems.push(`SKILL.md has ${skillLines} lines (max ${MAX_SKILL_LINES})`);
if (!/^---\nname: delegating-to-agents\n/.test(skill)) problems.push('SKILL.md frontmatter name must be delegating-to-agents');

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`checked ${modules.length} modules, SKILL.md ${skillLines} lines`);
