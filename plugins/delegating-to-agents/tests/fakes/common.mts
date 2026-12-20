// Shared plumbing for fake agent CLIs: JSONL stdio, logging to FAKE_LOG, grandchild spawning.
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Json } from '../../skills/delegating-to-agents/scripts/lib/contract.mts';

export function log(agent: string, entry: object): void {
  if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG, `${JSON.stringify({ agent, pid: process.pid, ...entry })}\n`);
}

/** Delegation limits this agent was started with. */
export const nesting = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('DELEGATING_TO_AGENTS_')));

let batch: string[] | null = null;

export function send(msg: object): void {
  const line = `${JSON.stringify(msg)}\n`;
  if (batch) batch.push(line);
  else process.stdout.write(line);
}

/** Emit every message `fn` sends in one stdout write, so the reader receives them in a single chunk. */
export function sendTogether(fn: () => void): void {
  const lines: string[] = [];
  batch = lines;
  try {
    fn();
  } finally {
    const out = lines.join('');
    batch = null;
    process.stdout.write(out);
  }
}

export function onLines(agent: string, handler: (msg: Json) => void): void {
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
export function becomeStubborn(agent: string): void {
  stubborn = true;
  process.on('SIGTERM', () => log(agent, { event: 'sigterm_ignored' }));
  const child = spawn('sleep', ['300'], { stdio: 'ignore' });
  log(agent, { event: 'grandchild', grandchildPid: child.pid });
  setInterval(() => {}, 1000);
}

export const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
