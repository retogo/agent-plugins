// Private Unix socket control channel: one JSON request line, one JSON response line per connection.
import { chmodSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { DelegateError } from './contract.mjs';

const CLIENT_TIMEOUT_MS = 5000;

/**
 * @param {string} socketPath
 * @param {(req: any) => Promise<any>} handler returns the response body; DelegateError becomes {ok:false}
 */
export function serve(socketPath, handler) {
  const server = createServer((conn) => {
    const rl = createInterface({ input: conn, crlfDelay: Infinity });
    rl.once('line', async (line) => {
      rl.close();
      let reply;
      try {
        reply = { ok: true, ...(await handler(JSON.parse(line))) };
      } catch (err) {
        const error = err instanceof DelegateError ? err : new DelegateError('internal', err?.message ?? String(err));
        reply = { ok: false, error };
      }
      conn.end(`${JSON.stringify(reply)}\n`);
    });
    conn.on('error', () => {});
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => {
      chmodSync(socketPath, 0o600);
      resolveListen(server);
    });
  });
}

/** Send one request. Rejects with DelegateError('worker_unreachable') when nobody is listening. */
export function request(socketPath, body, timeoutMs = CLIENT_TIMEOUT_MS) {
  return new Promise((resolveReq, rejectReq) => {
    const conn = createConnection(socketPath);
    let buffer = '';
    const timer = setTimeout(() => {
      conn.destroy();
      rejectReq(new DelegateError('worker_unreachable', `worker did not answer within ${timeoutMs}ms`));
    }, timeoutMs);
    conn.setEncoding('utf8');
    conn.on('connect', () => conn.write(`${JSON.stringify(body)}\n`));
    conn.on('data', (chunk) => {
      buffer += chunk;
    });
    conn.on('end', () => {
      clearTimeout(timer);
      try {
        resolveReq(JSON.parse(buffer));
      } catch {
        rejectReq(new DelegateError('worker_unreachable', 'worker closed the connection without a reply'));
      }
    });
    conn.on('error', (err) => {
      clearTimeout(timer);
      rejectReq(new DelegateError('worker_unreachable', `worker socket unavailable: ${('code' in err ? err.code : err.message)}`));
    });
  });
}
