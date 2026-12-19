// Private Unix socket control channel: one JSON request line, one JSON response line per connection.
import { chmodSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { createInterface } from 'node:readline';
import { DelegateError, type ControlRequest, type Json } from './contract.mts';
import { errnoCode, errorMessage } from './errors.mts';

const CLIENT_TIMEOUT_MS = 5000;

/** `handler` returns the response body; a DelegateError it throws becomes {ok:false}. */
export function serve(socketPath: string, handler: (req: ControlRequest) => Promise<object>): Promise<Server> {
  const server = createServer((conn) => {
    const rl = createInterface({ input: conn, crlfDelay: Infinity });
    rl.once('line', async (line) => {
      rl.close();
      let reply;
      try {
        reply = { ok: true, ...(await handler(JSON.parse(line))) };
      } catch (err) {
        const error = err instanceof DelegateError ? err : new DelegateError('internal', errorMessage(err));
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
export function request(socketPath: string, body: ControlRequest, timeoutMs = CLIENT_TIMEOUT_MS): Promise<Json> {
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
      rejectReq(new DelegateError('worker_unreachable', `worker socket unavailable: ${errnoCode(err) ?? err.message}`));
    });
  });
}
