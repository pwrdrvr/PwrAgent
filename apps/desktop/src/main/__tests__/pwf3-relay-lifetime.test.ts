import { getEventListeners } from "node:events";
import { expect, it } from "vitest";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { StreamRelay } from "../federation/pwf3-stream-relay";

// Model a slow next hop. The upstream RPC signal is independent of a Lane 4
// reset. Every retired stream must release its setup even without a reply.
type Step = "open" | "reset" | "cancel" | "reply" | "close";

async function replay(steps: Step[], tcp: boolean) {
  const inbound = new AbortController();
  const outbound = new AbortController();
  let serial = 0;
  let id = 0;
  let rpc = 0;
  let caller = new AbortController();
  let expected = false;
  const outstanding = new Set<number>();
  const setup: Promise<boolean>[] = [];
  const leg = (peer: string, signal: AbortSignal) => ({
    peer, signal, features: 384n, profiles: new Map([[10, 1], [11, 1]]), scopes: 192n, streamSignal: () => signal,
    send() {}, discardQueuedRealtime() {}, retireRelayStream() {}, allocateRpcId: () => ++serial,
    request(value: number, _method: string, _ms: number, _params: unknown, aborted: AbortSignal) {
      rpc = value;
      outstanding.add(value);
      aborted.addEventListener("abort", () => outstanding.delete(value), { once: true });
    },
  }) as unknown as Session;
  const from = leg("A", inbound.signal);
  const next = leg("D", outbound.signal);
  const relay = new StreamRelay({
    routing: { local: "C", next: () => "D", revoked: () => false, source: () => ["remote_pty", "service_forward_v2"] },
    direct: peer => peer === "A" ? from : next, full: () => true, upstream: () => true, clear() {},
  });
  const data = { lane: 4, frameType: tcp ? 5 : 6, flags: 0, payload: Buffer.alloc(0) } as const;
  try {
    for (const step of steps) {
      if (step === "open" && !expected) {
        id += 2;
        caller = new AbortController();
        expected = true;
        setup.push(relay.handle(from, { lane: 2, flags: 0, frameType: 1, streamId: id,
          payload: encodeCbor(tuple(tcp ? "relay.tcp" : "relay.pty", 5000, tuple(0x40000000 + id),
            undefined, tuple("D", ["B", "A"], tcp ? 128 : 64))) }, caller.signal));
      } else if (step === "reset" && id) {
        await relay.forward(from, { ...data, streamId: 0x40000000 + id });
        expected = false;
      } else if (step === "cancel" && expected) {
        caller.abort();
        expected = false;
      } else if (step === "reply" && expected) {
        outstanding.delete(rpc);
        await relay.handle(next, { lane: 2, flags: 0, frameType: 2, streamId: rpc, payload: fields(tuple(0x40000000 + id)) }, outbound.signal);
        await relay.forward(from, { ...data, streamId: 0x40000000 + id });
        expected = false;
      } else if (step === "close") {
        outbound.abort();
        outstanding.clear();
        expected = false;
      }
      await Promise.resolve();
      expect(outstanding.size).toBe(Number(expected));
      if (!expected) expect(getEventListeners(outbound.signal, "abort")).toHaveLength(0);
      if (outbound.signal.aborted) break;
    }
  } finally {
    outbound.abort();
    inbound.abort();
    await Promise.all(setup);
  }
}

it("cancels pending PTY setup on reset before the next hop replies", () => replay(["open", "reset"], false));
it("releases pending TCP setup across repeated close and replacement", () =>
  replay(["open", "reply", "open", "reset", "reset", "open", "cancel", "open", "close"], true));
