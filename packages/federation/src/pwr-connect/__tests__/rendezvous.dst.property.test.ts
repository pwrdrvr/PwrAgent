import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Device, Join, Session } from "../contract";
import { ConnectError } from "../errors";
import { ConnectRendezvous, findPeer, type RendezvousLink } from "../rendezvous";

const device = (deviceId: string, identity: string, more: Partial<Device> = {}) => ({
  deviceId, identity: { publicKey: identity, signature: "" }, roles: ["host"], online: true, self: false,
  lastSeenAt: 0, ...more,
}) as Device;
const identityOf = (entry: Device) => entry.identity?.publicKey;

class Link implements RendezvousLink {
  open = true;
  private settle!: () => void;
  ended = new Promise<void>(resolve => { this.settle = resolve; });
  close() {
    this.open = false;
    this.settle();
  }
}

describe("Connect rendezvous", () => {
  it("picks only the device that the pinned identity vouches for", () => {
    const pinned = device("old", "pin", { online: false, lastSeenAt: 9 });
    const found = [
      device("stranger", "other"), pinned, device("viewer", "pin", { roles: ["viewer"] }),
      device("me", "pin", { self: true }), device("bare", "pin", { identity: null }),
    ];
    expect(findPeer({ identityOf }, found, "pin")).toBe(pinned);
    const again = device("new", "pin", { lastSeenAt: 1 });
    expect(findPeer({ identityOf }, [...found, again], "pin")).toBe(again);
    expect(findPeer({ identityOf }, found, "unknown")).toBeUndefined();
  });

  it("opens a link only for a trusted offer, once, and leaves nothing open", async () => {
    const offer = fc.record({
      id: fc.constantFrom("a", "b", "c"), identity: fc.constantFrom("pin", "other", undefined),
      asks: fc.boolean(),
    });
    const step = fc.oneof(
      offer.map(value => ({ kind: "offer" as const, ...value })),
      fc.constantFrom("a", "b", "c").map(id => ({ kind: "ended" as const, id })),
    );
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(step, { maxLength: 12 }), async (s, steps) => {
      const accepted: string[] = [];
      const links: Link[] = [];
      const trustedIds = new Set<string>();
      const over = new Set<string>();
      const identities = new Map<string, string | undefined>();
      const later = <T>(value: T, label: string) => s.schedule(Promise.resolve(value), label);
      const rendezvous = new ConnectRendezvous<Link>({
        presence: { offer: async () => { throw new ConnectError("offline"); } },
        trusted: identity => identity === "pin",
        api: {
          identityOf, localTime: at => at, devices: async () => [],
          accept: id => {
            accepted.push(id);
            return later({} as Session, "accept");
          },
          decline: () => later(undefined, "decline"),
          end: async () => undefined,
          join: async id => {
            await later(undefined, "join");
            if (over.has(id)) throw new ConnectError("session_state", { status: 409 });
            return { expiresAt: Date.now() + 1000 } as Join;
          },
        },
        answer: async (_join, signal) => {
          await later(undefined, "answer");
          signal.throwIfAborted();
          const link = new Link();
          links.push(link);
          return link;
        },
      });
      const running: Promise<void>[] = [];
      for (const item of steps) {
        if (item.kind === "ended") {
          // The service never offers an ended session again.
          over.add(item.id);
          rendezvous.ended(item.id);
          continue;
        }
        if (over.has(item.id)) continue;
        // One session has one peer. A repeated offer says the same again.
        if (!identities.has(item.id)) {
          identities.set(item.id, item.identity);
          if (item.identity === "pin") trustedIds.add(item.id);
        }
        const identity = identities.get(item.id);
        running.push(rendezvous.offered({
          id: item.id, role: "host", requested: ["federation"],
          peer: device("d", identity ?? "", identity ? {} : { identity: null }),
        } as Session));
        if (item.asks && s.count()) await s.waitOne();
      }
      await s.waitIdle();
      await Promise.all(running);
      expect(accepted.every(id => trustedIds.has(id))).toBe(true);
      expect(new Set(accepted).size).toBe(accepted.length);
      // An ended session has no link, and every other trusted one has exactly one.
      expect(links.filter(link => link.open)).toHaveLength([...trustedIds].filter(id => !over.has(id)).length);
      rendezvous.close();
      expect(links.some(link => link.open)).toBe(false);
    }), { numRuns: 100 });
  });

  it("gives a session back when its link cannot be opened", async () => {
    const ended: string[] = [];
    const rendezvous = new ConnectRendezvous<Link>({
      presence: { offer: async () => ({ id: "s1" }) as Session }, trusted: () => false,
      answer: async () => new Link(),
      api: {
        identityOf, localTime: at => at, devices: async () => [device("host", "pin")],
        accept: async () => ({}) as Session, decline: async () => undefined,
        end: async id => { ended.push(id); }, join: async () => ({ expiresAt: Date.now() + 1000 }) as Join,
      },
    });
    const { signal } = new AbortController();
    await expect(rendezvous.dial("pin", async () => { throw new Error("no path"); }, signal)).rejects.toThrow("no path");
    expect(ended).toEqual(["s1"]);
    await expect(rendezvous.dial("stranger", async () => new Link(), signal)).rejects.toMatchObject({ code: "peer_unknown" });
    const link = await rendezvous.dial("pin", async () => new Link(), signal);
    link.close();
    await expect.poll(() => ended).toEqual(["s1", "s1"]);
  });
});
