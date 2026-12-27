import { generateKeyPairSync, sign } from "node:crypto";
import { phoneGatewayTag } from "@pwragent/federation/pwr-connect/phone";
import { PhoneRelay } from "@pwragent/federation/pwf3-transport/phone-relay";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { PhoneIngress } from "../../federation/pwrdrvr-connect";

export const computerId = "00000000-0000-4000-8000-000000000001";
export const keyPair = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, raw: publicKey.export({ format: "der", type: "spki" }).subarray(-32) };
};

/** PwrAgent Connect's side: one computer key and the phones approved for it. */
export function phoneGateway() {
  const computer = keyPair();
  const approved: Buffer[] = [];
  const refreshers = new Set<() => void>();
  const sessions: Session[] = [];
  const stopping = new AbortController();
  const relay = new PhoneRelay({
    identity: { id: computerId, key: computer.raw, sign: data => sign(null, data, computer.privateKey) },
    origin: "null", dashboard: true, signal: stopping.signal, async handle() {}, connected: session => { sessions.push(session); },
    local: {
      pins: () => approved.map(key => ({ id: "device-" + key.toString("base64url"), key, scopes: 15n })),
      pairing: () => false, observe() {},
      subscribe(refresh) { refreshers.add(refresh); return () => { refreshers.delete(refresh); }; },
    },
  });
  const ingress: PhoneIngress = {
    tag: phoneGatewayTag(computer.raw), keys: () => approved.map(key => key.toString("base64url")),
    answer: (key, join, signal) => relay.answer(key, join, signal),
  };
  return { computer, approved, ingress, sessions, refresh: () => { for (const run of [...refreshers]) run(); } };
}
