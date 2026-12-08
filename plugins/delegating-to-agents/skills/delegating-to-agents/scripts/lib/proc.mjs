// Agent process lifecycle: own process group, JSONL stdout, group termination.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const GROUP_POLL_MS = 50;

/** Spawn the agent CLI as leader of a new process group so the whole tree can be signalled. */
export function spawnAgent(command, args, { cwd, env, stderrFd }) {
  return spawn(command, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', stderrFd] });
}

export function onJsonLines(stream, onMessage, onInvalid) {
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

export function writeJson(stream, msg) {
  if (stream.writable) stream.write(`${JSON.stringify(msg)}\n`);
}

/** True while any process in the group exists. Only call with a pgid this worker created. */
export function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

export function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch (err) {
    if (err.code !== 'ESRCH') throw err;
  }
}

export async function waitUntil(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, GROUP_POLL_MS));
  }
  return predicate();
}
