// Minimal bidirectional JSON-RPC peer over a JSONL stream (Codex app-server and ACP).
import type { Writable } from 'node:stream';
import type { Json } from './contract.mts';
import { writeJson } from './proc.mts';

export const METHOD_NOT_FOUND = -32601;

export type RpcId = number | string;

export interface RpcErrorBody {
  code: number;
  message: string;
  data?: unknown;
}

export class RpcError extends Error {
  readonly rpc: RpcErrorBody;

  constructor(error: RpcErrorBody) {
    super(error?.message ?? 'JSON-RPC error');
    this.rpc = error;
  }
}

/** The agent's stdio closed with requests still pending; the process exit, not the protocol, explains why. */
export class TransportClosedError extends Error {}

export interface PeerOptions {
  /** Include `"jsonrpc":"2.0"` (ACP) or omit it (Codex app-server). */
  header: boolean;
  onRequest: (msg: { id: RpcId; method: string; params: Json }) => void;
  onNotification: (msg: { method: string; params: Json }) => void;
}

interface Waiter {
  resolve: (result: Json) => void;
  reject: (err: Error) => void;
}

export class JsonRpcPeer {
  readonly #stdin: Writable;
  readonly #options: PeerOptions;
  readonly #pending = new Map<RpcId, Waiter>();
  #nextId = 1;

  constructor(stdin: Writable, options: PeerOptions) {
    this.#stdin = stdin;
    this.#options = options;
  }

  #send(msg: object): void {
    writeJson(this.#stdin, this.#options.header ? { jsonrpc: '2.0', ...msg } : msg);
  }

  request(method: string, params: object): Promise<Json> {
    const id = this.#nextId++;
    return new Promise((resolveReq, rejectReq) => {
      this.#pending.set(id, { resolve: resolveReq, reject: rejectReq });
      this.#send({ id, method, params });
    });
  }

  notify(method: string, params?: object): void {
    this.#send(params === undefined ? { method } : { method, params });
  }

  respond(id: RpcId, result: unknown): void {
    this.#send({ id, result });
  }

  respondError(id: RpcId, code: number, message: string): void {
    this.#send({ id, error: { code, message } });
  }

  handle(msg: Json): void {
    if (msg.method !== undefined) {
      if (msg.id !== undefined) this.#options.onRequest(msg);
      else this.#options.onNotification(msg);
      return;
    }
    const waiter = this.#pending.get(msg.id);
    if (!waiter) return;
    this.#pending.delete(msg.id);
    if (msg.error) waiter.reject(new RpcError(msg.error));
    else waiter.resolve(msg.result);
  }

  failAll(reason: string): void {
    for (const waiter of this.#pending.values()) waiter.reject(new TransportClosedError(reason));
    this.#pending.clear();
  }
}
