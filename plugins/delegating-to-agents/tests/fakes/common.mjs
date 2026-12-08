// Shared plumbing for fake agent CLIs: JSONL stdio, logging to FAKE_LOG, grandchild spawning.
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function log(agent, entry) {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ agent, pid: process.pid, ...entry })}\n`);
}

let batch = null;

export function send(msg) {
  const line = `${JSON.stringify(msg)}\n`;
  if (batch) batch.push(line);
  else process.stdout.write(line);
}

/** Emit every message `fn` sends in one stdout write, so the reader receives them in a single chunk. */
export function sendTogether(fn) {
  batch = [];
  try {
    fn();
  } finally {
    const out = batch.join('');
    batch = null;
    process.stdout.write(out);
  }
}

export function onLines(agent, handler) {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    log(agent, { recv: msg });
    handler(msg);
  });
  rl.on('close', () => {
    log(agent, { event: 'stdin_closed' });
    if (!stubborn) setTimeout(() => process.exit(process.exitCode ?? 0), 20);
  });
}

let stubborn = false;

/** For cancel tests: ignore SIGTERM and stdin EOF, and keep a grandchild in the same process group. */
export function becomeStubborn(agent) {
  stubborn = true;
  process.on('SIGTERM', () => log(agent, { event: 'sigterm_ignored' }));
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  log(agent, { event: 'grandchild', grandchildPid: child.pid });
  setInterval(() => {}, 1000);
}

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));
