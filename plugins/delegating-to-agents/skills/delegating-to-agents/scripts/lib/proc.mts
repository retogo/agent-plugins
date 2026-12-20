// Agent process lifecycle: own process group, JSONL stdout, group termination.
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { AgentProcess, Json } from './contract.mts';
import { errnoCode } from './errors.mts';

const GROUP_POLL_MS = 50;

/** Spawn the agent CLI as leader of a new process group so the whole tree can be signalled. */
export function spawnAgent(
  command: string,
  args: string[],
  { cwd, env, stderrFd }: { cwd: string; env: NodeJS.ProcessEnv; stderrFd: number },
): AgentProcess {
  return spawn(command, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', stderrFd] }) as AgentProcess;
}

export function onJsonLines(stream: Readable, onMessage: (msg: Json) => void, onInvalid: (line: string) => void): void {
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      onInvalid(line);
      return;
    }
    onMessage(msg);
  });
}

export function writeJson(stream: Writable, msg: unknown): void {
  if (stream.writable) stream.write(`${JSON.stringify(msg)}\n`);
}

export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errnoCode(err) === 'EPERM';
  }
}

/** Start time of a process as `ps` prints it (C locale, UTC); null when it cannot be read. */
export function processStartTime(pid: number): string | null {
  const res = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  return res.status === 0 ? res.stdout.trim() : null;
}

/** True while any process in the group exists. Only call with a pgid that a job's worker created. */
export function groupAlive(pgid: number): boolean {
  return pidExists(-pgid);
}

/**
 * Signal the whole group. Returns the errno code when the group could not be signalled (e.g. EPERM),
 * or null when it was signalled or is already gone.
 */
export function signalGroup(pgid: number, signal: NodeJS.Signals): string | null {
  try {
    process.kill(-pgid, signal);
    return null;
  } catch (err) {
    const { code } = err as { code: string };
    return code === 'ESRCH' ? null : code;
  }
}

export async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, GROUP_POLL_MS));
  }
  return predicate();
}
