// Minimal bidirectional JSON-RPC peer over a JSONL stream (Codex app-server and ACP).
import { writeJson } from './proc.mjs';

export const METHOD_NOT_FOUND = -32601;

export class RpcError extends Error {
  constructor(error) {
    super(error?.message ?? 'JSON-RPC error');
    this.rpc = error;
  }
}

/** The agent's stdio closed with requests still pending; the process exit, not the protocol, explains why. */
export class TransportClosedError extends Error {}

export class JsonRpcPeer {
  /**
   * @param {import('node:stream').Writable} stdin
   * @param {{ header: boolean, onRequest: (msg: any) => void, onNotification: (msg: any) => void }} handlers
   *   header: include `"jsonrpc":"2.0"` (ACP) or omit it (Codex app-server).
   */
  constructor(stdin, { header, onRequest, onNotification }) {
    this.stdin = stdin;
    this.header = header;
    this.onRequest = onRequest;
    this.onNotification = onNotification;
    this.nextId = 1;
    this.pending = new Map();
  }

  #send(msg) {
    writeJson(this.stdin, this.header ? { jsonrpc: '2.0', ...msg } : msg);
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq });
      this.#send({ id, method, params });
    });
  }

  notify(method, params) {
    this.#send(params === undefined ? { method } : { method, params });
  }

  respond(id, result) {
    this.#send({ id, result });
  }

  respondError(id, code, message) {
    this.#send({ id, error: { code, message } });
  }

  handle(msg) {
    if (msg.method !== undefined) {
      if (msg.id !== undefined) this.onRequest(msg);
      else this.onNotification(msg);
      return;
    }
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    if (msg.error) waiter.reject(new RpcError(msg.error));
    else waiter.resolve(msg.result);
  }

  failAll(reason) {
    for (const waiter of this.pending.values()) waiter.reject(new TransportClosedError(reason));
    this.pending.clear();
  }
}
