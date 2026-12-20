import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JobState, Json } from '../skills/delegating-to-agents/scripts/lib/contract.mts';
import { validate } from './schema.mts';

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_DIR = dirname(TESTS_DIR);
export const SKILL_DIR = join(PLUGIN_DIR, 'skills', 'delegating-to-agents');
export const DELEGATE = join(SKILL_DIR, 'scripts', 'delegate.mts');
const FAKES_DIR = join(TESTS_DIR, 'fakes');
const STATE_SCHEMA = JSON.parse(readFileSync(join(SKILL_DIR, 'references', 'state.schema.json'), 'utf8'));
const POLL_MS = 50;
const DEFAULT_WAIT_MS = 10_000;

export interface RunResult {
  code: number | null;
  /** The CLI's JSON output; null when stdout was not JSON. */
  json: Json;
  stdout: string;
  stderr: string;
}

interface RunOptions {
  stateDir?: boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * Isolated sandbox: own state dir, runtime dir and PATH with fake agent CLIs.
 * Tracks started jobs so cleanup only touches processes this test started.
 */
export function createSandbox(extraEnv: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), 'd2a-t-'));
  const binDir = join(root, 'bin');
  const stateDir = join(root, 'state');
  const fakeLog = join(root, 'fake.jsonl');
  mkdirSync(binDir);
  for (const [name, file] of [['codex', 'fake-codex.mts'], ['claude', 'fake-claude.mts'], ['agy', 'fake-agy.mts']]) {
    const wrapper = join(binDir, name);
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(FAKES_DIR, file)}" "$@"\n`);
    chmodSync(wrapper, 0o755);
  }
  const env: NodeJS.ProcessEnv = {
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: root,
    XDG_RUNTIME_DIR: root,
    FAKE_LOG: fakeLog,
    ...extraEnv,
  };
  delete env.DELEGATING_TO_AGENTS_DEPTH;
  const jobs = new Set<{ jobId: string; stateDir: string }>();
  let promptSeq = 0;

  const sandbox = {
    root,
    stateDir,
    env,
    jobs,
    /** Run delegate CLI synchronously. */
    run(args: string[], opts: RunOptions = {}): RunResult {
      const useStateDir = opts.stateDir !== false;
      const fullArgs = useStateDir ? [...args, '--state-dir', stateDir] : args;
      const res = spawnSync(process.execPath, [DELEGATE, ...fullArgs], {
        env: { ...env, ...(opts.env ?? {}) },
        encoding: 'utf8',
        timeout: 30_000,
      });
      let json: Json;
      try {
        json = JSON.parse(res.stdout);
      } catch {
        json = null;
      }
      if (json?.jobId) jobs.add({ jobId: json.jobId, stateDir: json.statePath ? dirname(dirname(dirname(json.statePath))) : stateDir });
      return { code: res.status, json, stdout: res.stdout, stderr: res.stderr };
    },
    prompt(text: string): string {
      const file = join(root, `prompt-${++promptSeq}.txt`);
      writeFileSync(file, text);
      return file;
    },
    start(agent: string, promptText: string, extra: string[] = [], opts: RunOptions = {}): RunResult {
      return sandbox.run(['start', '--agent', agent, '--cwd', root, '--prompt-file', sandbox.prompt(promptText), ...extra], opts);
    },
    /** Reads state.json and enforces the published schema on every read. */
    state(jobId: string, dir = stateDir): JobState {
      const st = JSON.parse(readFileSync(join(dir, 'jobs', jobId, 'state.json'), 'utf8'));
      const errors = validate(STATE_SCHEMA, st);
      if (errors.length) throw new Error(`state.json violates schema: ${errors.join('; ')}`);
      return st;
    },
    events(jobId: string): Json[] {
      const file = join(stateDir, 'jobs', jobId, 'events.jsonl');
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    fakeLog(): Json[] {
      if (!existsSync(fakeLog)) return [];
      return readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    async waitStatus(jobId: string, statuses: string | string[], timeoutMs = DEFAULT_WAIT_MS, dir = stateDir): Promise<JobState> {
      const wanted = [statuses].flat();
      let last = sandbox.state(jobId, dir);
      await waitFor(() => {
        last = sandbox.state(jobId, dir);
        return wanted.includes(last.status);
      }, timeoutMs, () => `job ${jobId} status=${last.status}, wanted ${wanted}`);
      return last;
    },
    async waitTerminal(jobId: string, timeoutMs = DEFAULT_WAIT_MS, dir = stateDir): Promise<JobState> {
      return sandbox.waitStatus(jobId, ['completed', 'failed', 'cancelled'], timeoutMs, dir);
    },
    async waitEvent(jobId: string, predicate: (event: Json) => boolean, timeoutMs = DEFAULT_WAIT_MS): Promise<Json> {
      let found: Json;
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

export async function waitFor(
  fn: () => boolean | Promise<boolean>,
  timeoutMs = DEFAULT_WAIT_MS,
  describe: () => string = () => 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error(`timeout waiting for ${describe()}`);
}

export function isAlive(pidOrNegPgid: number): boolean {
  try {
    process.kill(pidOrNegPgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
