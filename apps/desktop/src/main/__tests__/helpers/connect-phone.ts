import { generateKeyPairSync, sign } from "node:crypto";
import { vi } from "vitest";
import { phoneOptions } from "@pwragent/federation/pwf3-transport/connect-host";
import type { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { openViewer } from "../../../../../../packages/federation/relay/viewer";
import type { ConnectReads } from "../../federation/connect-reads";
import type { Pwf3IdentityKeyStore } from "../../federation/pwf3-identity-key-store";

/** One phone identity, reusable across connections. */
export function phoneIdentity() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { key, privateKey, id: "device-" + key.toString("base64url") };
}

type Gateway = { id: string; identity: ReturnType<typeof Pwf3IdentityKeyStore.fromPem>; connectBridge: ConnectBridge };

export interface PhoneTransport {
  deliver(direction: "up" | "down", bytes: Uint8Array, receive: (bytes: Uint8Array) => void): void;
  now?: () => number;
}

/** The shipped phone client over the shipped verified ingress. */
export async function connectPhone(gateway: Gateway, reads: ConnectReads, scopes: bigint, user = phoneIdentity(), verified = true,
  version?: number | { connect?: number; git: number }, transport?: PhoneTransport) {
  const abort = new AbortController();
  const pin = { id: user.id, key: user.key, scopes };
  const changed = vi.fn(), closed = vi.fn();
  const bound = Promise.withResolvers<void>();
  const socket = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3", bufferedAmount: 0,
    close() { session.close(); },
    send(bytes: Uint8Array) {
      const receive = (data: Uint8Array) => session.receive(Buffer.from(data));
      if (transport) transport.deliver("up", bytes, receive);
      else queueMicrotask(() => receive(bytes));
    },
  });
  const options = phoneOptions({
    identity: gateway.identity, origin: "null", signal: abort.signal, dashboard: true,
    handle: reads.handle, closed: reads.closed, historyWindow: reads.historyWindow, services: reads.services,
    connected(session) { gateway.connectBridge.phone(session); bound.resolve(); },
    local: { pins: () => [pin], pairing: () => false, observe() {}, subscribe: () => () => {} },
  }, () => [pin], verified);
  // Limit the actual handshake to the revisions shared with an older build.
  const connect = typeof version === "number" ? version : version?.connect;
  if (connect) options.profiles = new Map(options.profiles).set(13, connect);
  if (typeof version === "object") options.profiles = new Map(options.profiles).set(5, version.git);
  if (transport?.now) options.now = transport.now;
  const session: Session = new Session({
    pause() {}, resume() {},
    close() { socket.dispatchEvent(new Event("close")); },
    write(bytes: Buffer, done: () => void) {
      const receive = (data: Uint8Array) => {
        socket.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(data).buffer }));
        done();
      };
      if (transport) transport.deliver("down", bytes, receive);
      else queueMicrotask(() => receive(bytes));
    },
  }, options);
  const viewer = await openViewer({
    id: gateway.id, label: "Gateway", key: Buffer.from(gateway.identity.key).toString("base64url"),
    hostname: "gateway.example.com", protocol: 3, provisioned: true,
  }, {
    socket, key: user.key,
    sign: async data => sign(null, Buffer.from(data), user.privateKey),
  }, abort.signal, changed, closed);
  // The phone is ready before the gateway has read its role frame.
  await bound.promise;
  return { viewer, session, socket, changed, closed, user, pin, close: () => abort.abort() };
}
