import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validate } from './schema.mjs';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_DIR = dirname(TESTS_DIR);
export const SKILL_DIR = join(PLUGIN_DIR, 'skills', 'delegating-to-agents');
export const DELEGATE = join(SKILL_DIR, 'scripts', 'delegate.mjs');
const FAKES_DIR = join(TESTS_DIR, 'fakes');
const STATE_SCHEMA = JSON.parse(readFileSync(join(SKILL_DIR, 'references', 'state.schema.json'), 'utf8'));
const POLL_MS = 50;
const DEFAULT_WAIT_MS = 10_000;

/**
 * Isolated sandbox: own state dir, runtime dir and PATH with fake agent CLIs.
 * Tracks started jobs so cleanup only touches processes this test started.
 */
export function createSandbox(extraEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'd2a-t-'));
  const binDir = join(root, 'bin');
  const stateDir = join(root, 'state');
  const fakeLog = join(root, 'fake.jsonl');
  mkdirSync(binDir);
  for (const [name, file] of [['codex', 'fake-codex.mjs'], ['claude', 'fake-claude.mjs'], ['agy', 'fake-agy.mjs']]) {
    const wrapper = join(binDir, name);
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(FAKES_DIR, file)}" "$@"\n`);
    chmodSync(wrapper, 0o755);
  }
  const env = {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: root,
    XDG_RUNTIME_DIR: root,
    FAKE_LOG: fakeLog,
    ...extraEnv,
  };
  delete env.DELEGATING_TO_AGENTS_DEPTH;
  const jobs = new Set();
  let promptSeq = 0;

  const sandbox = {
    root,
    stateDir,
    env,
    jobs,
    /** Run delegate CLI synchronously. */
    run(args, opts = {}) {
      const useStateDir = opts.stateDir !== false;
      const fullArgs = useStateDir ? [...args, '--state-dir', stateDir] : args;
      const res = spawnSync(process.execPath, [DELEGATE, ...fullArgs], {
        env: { ...env, ...(opts.env ?? {}) },
        encoding: 'utf8',
        timeout: 30_000,
      });
      let json;
      try {
        json = JSON.parse(res.stdout);
      } catch {
        json = null;
      }
      if (json?.jobId) jobs.add({ jobId: json.jobId, stateDir: json.statePath ? dirname(dirname(dirname(json.statePath))) : stateDir });
      return { code: res.status, json, stdout: res.stdout, stderr: res.stderr };
    },
    prompt(text) {
      const file = join(root, `prompt-${++promptSeq}.txt`);
      writeFileSync(file, text);
      return file;
    },
    start(agent, promptText, extra = []) {
      return sandbox.run(['start', '--agent', agent, '--cwd', root, '--prompt-file', sandbox.prompt(promptText), ...extra]);
    },
    /** Reads state.json and enforces the published schema on every read. */
    state(jobId, dir = stateDir) {
      const st = JSON.parse(readFileSync(join(dir, 'jobs', jobId, 'state.json'), 'utf8'));
      const errors = validate(STATE_SCHEMA, st);
      if (errors.length) throw new Error(`state.json violates schema: ${errors.join('; ')}`);
      return st;
    },
    events(jobId) {
      const file = join(stateDir, 'jobs', jobId, 'events.jsonl');
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    fakeLog() {
      if (!existsSync(fakeLog)) return [];
      return readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    async waitStatus(jobId, statuses, timeoutMs = DEFAULT_WAIT_MS, dir = stateDir) {
      const wanted = [].concat(statuses);
      let last;
      await waitFor(() => {
        last = sandbox.state(jobId, dir);
        return wanted.includes(last.status);
      }, timeoutMs, () => `job ${jobId} status=${last?.status}, wanted ${wanted}`);
      return last;
    },
    async waitTerminal(jobId, timeoutMs = DEFAULT_WAIT_MS, dir = stateDir) {
      return sandbox.waitStatus(jobId, ['completed', 'failed', 'cancelled'], timeoutMs, dir);
    },
    async waitEvent(jobId, predicate, timeoutMs = DEFAULT_WAIT_MS) {
      let found;
      await waitFor(() => {
        found = sandbox.events(jobId).find(predicate);
        return Boolean(found);
      }, timeoutMs, () => `event not found in job ${jobId}`);
      return found;
    },
    /** Stop only the workers and agent process groups recorded by this sandbox's jobs. */
    async cleanup() {
      for (const { jobId, stateDir: dir } of jobs) {
        let st;
        try {
          st = sandbox.state(jobId, dir);
        } catch {
          continue;
        }
        if (['completed', 'failed', 'cancelled', 'lost'].includes(st.status)) continue;
        for (const target of [st.worker?.pid, st.worker?.childPgid ? -st.worker.childPgid : null]) {
          if (!target) continue;
          try {
            process.kill(target, 'SIGKILL');
          } catch {
            // already gone
          }
        }
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
  return sandbox;
}

export async function waitFor(fn, timeoutMs = DEFAULT_WAIT_MS, describe = () => 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error(`timeout waiting for ${describe()}`);
}

export function isAlive(pidOrNegPgid) {
  try {
    process.kill(pidOrNegPgid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}
