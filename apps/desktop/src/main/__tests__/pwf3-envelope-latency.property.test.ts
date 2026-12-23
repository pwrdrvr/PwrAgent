import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { FederationCapability, FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { Session, type Options } from "@pwragent/federation/pwf3-transport/session";
import { EnvelopeLink } from "../federation/pwf3-envelope";

const capabilities: FederationCapability[] = ["thread_navigation", "thread_detail", "turn_control"];

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ format: "der", type: "spki" }).subarray(-32);
  return { id, key, scopes: 8191n, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

const turn = () => new Promise<void>(resolve => setImmediate(resolve));
const envelope = (id: string, size = 0) => ({
  protocolVersion: 1, kind: "notification", id, method: "backend.event",
  sourceInstanceId: "viewer", targetInstanceId: "owner", params: { id, filler: "x".repeat(size) },
}) as unknown as FederationProtocolEnvelope;

// One round delivers everything already on the wire, so rounds count one-way
// network latency and nothing else.
async function network() {
  const viewer = identity("viewer");
  const owner = identity("owner");
  let wire: (() => void)[] = [];
  const received: string[] = [];
  const links = new Map<Session, EnvelopeLink>();
  const closed: unknown[] = [];
  const port = (target: () => Session) => ({
    pause() {}, resume() {}, close(code: unknown) { closed.push(code); },
    write(bytes: Buffer, done: () => void) {
      wire.push(() => target().receive(bytes));
      setImmediate(done);
    },
  });
  const options = (self: typeof viewer, pins: Options["pins"]): Options => ({
    identity: self, features: 256n, scopes: 8191n, receiveScopes: 8191n,
    profiles: new Map([[1, 2], [2, 1]]), now: () => 0, pins,
    ready(session) {
      const link = new EnvelopeLink(session, capabilities, {
        onEnvelope: value => { received.push(value.id); },
      } as ConstructorParameters<typeof EnvelopeLink>[2]);
      links.set(session, link);
      link.client.startReceiving();
    },
    handle: async (frame, signal, session) => {
      if (frame.lane === 2) await links.get(session)!.handle(frame, signal);
    },
  });
  const server: Session = new Session(port(() => client), options(owner, () => [viewer]));
  const client: Session = new Session(port(() => server), options(viewer, () => [owner]), owner);
  async function round() {
    const batch = wire;
    wire = [];
    for (const deliver of batch) deliver();
    // Local work, including carrier write callbacks, takes no network time.
    for (let i = 0; i < 150; i++) await turn();
  }
  for (let i = 0; i < 6; i++) await round();
  expect(links.size).toBe(2);
  return { link: links.get(client)!, client, received, closed, round, close() { client.close(); server.close(); } };
}

it("delivers a burst of compatibility envelopes without one round trip each", async () => {
  const p = await network();
  try {
    const ids = Array.from({ length: 64 }, (_, i) => "event-" + i);
    for (const id of ids) p.link.client.sendEnvelope(envelope(id));
    for (let i = 0; i < 400; i++) await turn();
    let rounds = 0;
    while (p.received.length < ids.length && rounds < 200) {
      await p.round();
      rounds++;
    }
    expect(p.received).toEqual(ids);
    expect(rounds).toBeLessThanOrEqual(2);
  } finally {
    p.close();
  }
});

it("keeps envelope order when bulk traffic exhausts the shared credit", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(fc.tuple(fc.constantFrom(0, 900, 200000, 700000), fc.boolean()), { minLength: 1, maxLength: 12 }),
    async sends => {
      const p = await network();
      try {
        const expected: string[] = [];
        // Stay inside the bulk lane's own 4 MiB queue. Overflowing that closes
        // the session by design and is not the rule under test.
        let bulkSends = 0;
        for (const [index, [size, bulk]] of sends.entries()) {
          if (bulk && bulkSends++ < 5) {
            for (let i = 0; i < 3; i++) {
              p.client.send({ lane: 5, frameType: 2, streamId: 1 + 2 * (index * 3 + i), flags: 0, payload: Buffer.alloc(262144, index) });
            }
          }
          const id = "event-" + index;
          expected.push(id);
          p.link.client.sendEnvelope(envelope(id, size));
        }
        for (let i = 0; i < 100 && p.received.length < expected.length; i++) await p.round();
        expect(p.closed).toEqual([]);
        expect(p.received).toEqual(expected);
      } finally {
        p.close();
      }
    },
  ), { numRuns: 12 });
}, 30000);
