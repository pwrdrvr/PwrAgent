import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import {
  challengeSas, checkPairingHeaders, PairingLimiter, startCpace,
  type Enrollment, type Identity, type sas,
} from "../pwf3-crypto/index";
import { decodeCbor } from "../pwf3/cbor";
import { fields } from "./session";
import { protocol, unwrap } from "./mux";

export interface PairingPolicy {
  hosts: readonly string[];
  name: string;
  ceiling: bigint;
  consumeCode(): string;
  approve(viewer: Enrollment, display: ReturnType<typeof sas>, signal: AbortSignal): Promise<boolean>;
  enroll(viewer: Enrollment): Promise<void>;
}

interface Pending {
  finish(proof: Uint8Array): Promise<void>;
  cancel(): void;
}

export function pairingHttp(identity: Identity, policy: PairingPolicy, now = () => performance.now()) {
  const limiter = new PairingLimiter(now);
  const pending = new Map<string, Pending>();

  const live = new Set<Pending>();
  let closed = false;

  async function route(request: IncomingMessage) {
    const path = request.url;
    checkPairingHeaders(request.headers, policy.hosts);
    if (request.headersDistinct.host?.length !== 1 || Object.keys(request.headers).some(k => k.startsWith("sec-fetch-"))) {
      throw protocol;
    }
    const source = request.socket.remoteAddress ?? "";
    limiter.admit(source);
    if (path === "/v3/fed/pair/info" && request.method === "GET") {
      // Public enrollment inputs. The viewer verifies the CPace proof before pinning.
      return fields(3, ["cpace", "sas"], identity.id, policy.name, identity.key, policy.ceiling);
    }
    if (request.method !== "POST" || request.headers["content-type"] !== "application/cbor"
      || (path !== "/v3/fed/pair/cpace" && path !== "/v3/fed/pair/sas")) throw protocol;
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > 4096) throw protocol;
      chunks.push(chunk);
    }
    const data = unwrap(decodeCbor(Buffer.concat(chunks)));
    if (closed || !(data instanceof Map)) throw protocol;
    // Finish {1: pairId, 2: signature or nonce}. Consume before verifying.
    const id = data.get(1);
    const key = data.get(2);
    if (id instanceof Uint8Array && key instanceof Uint8Array) {
      const token = path + Buffer.from(id).toString("hex");
      const state = pending.get(token);
      if (!state) throw protocol;
      pending.delete(token);
      try {
        await state.finish(key);
        return fields(true);
      } finally {
        state.cancel();
      }
    }
    // Begin {1: viewerId, 2: pk, 3: name, 4: scopes, 5: share/commitment, 6?: sid}.
    const name = data.get(3);
    const scopes = data.get(4);
    const input = data.get(5);
    if (typeof id !== "string" || !id || typeof name !== "string" || !(key instanceof Uint8Array)
      || key.length !== 32 || !(input instanceof Uint8Array) || input.length !== 32
      || typeof scopes !== "number" || !Number.isInteger(scopes) || scopes < 0 || scopes > 8191
      || (BigInt(scopes) & ~policy.ceiling) || live.size >= 4) throw protocol;
    const viewer = { id, key, name, scopes: BigInt(scopes) };
    const host = { id: identity.id, key: identity.key, scopes: policy.ceiling, name: policy.name };
    const expires = now() + 60000;
    const controller = new AbortController();
    let destroy = () => {};
    let finish: Pending["finish"];
    let response: Buffer;
    let pairId: Buffer;
    if (path.endsWith("/sas")) {
      const sas = challengeSas(host, viewer, input);
      pairId = sas.challenge.pairId;
      response = fields(pairId, host.id, host.key, sas.challenge.nonce);
      finish = async proof => {
        if (!await policy.approve(viewer, sas.verify(proof), controller.signal)) throw protocol;
      };
    } else {
      const sid = data.get(6);
      if (!(sid instanceof Uint8Array)) throw protocol;
      const exchange = startCpace("host", identity, policy.consumeCode(), sid, host, viewer, now);
      destroy = exchange.cancel;
      const result = exchange.exchange(input);
      pairId = randomBytes(16);
      response = fields(pairId, exchange.share, result.signature);
      finish = async proof => { result.verify(proof).fill(0); };
    }
    const token = path + pairId.toString("hex");
    const cancel = () => {
      live.delete(state);
      clearTimeout(timer);
      pending.delete(token);
      controller.abort();
      destroy();
    };
    const timer = setTimeout(cancel, 60000);
    const state: Pending = {
      cancel,
      async finish(proof) {
        if (now() >= expires) throw protocol;
        await finish(proof);
        if (controller.signal.aborted || now() >= expires) throw protocol;
        await policy.enroll(viewer);
      },
    };
    pending.set(token, state);
    live.add(state);
    return response;
  }

  return {
    close() {
      closed = true;
      for (const state of live) state.cancel();
    },
    async handle(request: IncomingMessage, response: ServerResponse) {
      response.setHeader("Cache-Control", "no-store");
      try {
        const result = await route(request);
        response.writeHead(200, { "Content-Type": "application/cbor" }).end(result);
      } catch {
        response.writeHead(403).end();
      }
    },
  };
}
