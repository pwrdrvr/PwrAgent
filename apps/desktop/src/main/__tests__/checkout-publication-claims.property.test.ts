import type { CheckoutDomainRecord, CheckoutStore } from "@pwragent/owner-core/resource-checkout-storage";
import fc from "fast-check";
import { expect, it } from "vitest";
import type { ExternalBinding } from "../resource-checkouts/checkout-configuration";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";

const key = "gpu:m5-max-metal";

function binding(owner: string, resourceId: string): ExternalBinding {
  return {
    authorityInstanceId: owner, authorityMachineId: owner,
    definition: { resourceId, canonicalKey: resourceId, authorityId: `checkout:${owner}:${resourceId}`, epoch: 1,
      displayName: resourceId, kindLabel: "GPU", scope: "federation", capacity: 1, counted: false,
      publication: "published", revision: 2, updatedAt: 2, maxHoldMs: 14_400_000 },
  };
}

function store(): CheckoutStore & { close(): void } {
  const records = new Map<string, CheckoutDomainRecord>();
  const read = (id: string) => records.get(id);
  const list = () => [...records.values()];
  const receipt = () => undefined;
  return {
    read, readAll: list, receipt, close() {},
    change: (apply) => apply({ read, list, receipt, save: (row) => records.set(row.definition.resourceId, row),
      recordReceipt() { throw new Error("Unexpected checkout action"); } }),
  };
}

type Step = "timeout" | "refresh" | "discover" | "join";

async function replay({ claimed = false, steps = [], peers = 1, rows = 0, warm = false, legacy = false }: {
  claimed?: boolean; steps?: Step[]; peers?: number; rows?: number; warm?: boolean; legacy?: boolean;
}) {
  const roster = new Map<string, "connected">();
  const owners = new Map<string, DesktopResourceCheckoutService>();
  const gate = Promise.withResolvers<void>();
  const work = { calls: 0, projected: 0 };
  const viewer = (id: string) => ({ instanceId: id, machineId: id, instanceLabel: id, profile: "test" });
  let timeout = false;
  let join = false;
  const local = new DesktopResourceCheckoutService({
    viewer: viewer("local"), bindings: [], now: () => 1, warn() {}, openExternalStore: store,
    readBindings: () => {
      // The roster changes after the last response, at the final operator consent check.
      if (join) roster.set("late", "connected");
      return [binding("local", key)];
    },
    checkoutPeers: () => roster,
    requestPeer: async <T>(id: string, value: unknown) => {
      const request = value as { publicationKey?: string; offset: number };
      if (timeout && !request.publicationKey) throw new Error("Background poll timed out");
      const reply = owners.get(id)!.receivePeer("local", legacy ? { operation: "catalog", offset: request.offset } : value);
      work.calls++;
      work.projected += (reply as { views: unknown[] }).views.length;
      if (request.publicationKey) await gate.promise;
      return reply as T;
    },
  });
  try {
    for (let i = 0; i < peers; i++) {
      const id = `owner-${i}`;
      roster.set(id, "connected");
      const bindings = Array.from({ length: rows }, (_, n) => binding(id, `lab:${id}-${n}`));
      if (claimed && i === 0) bindings.push(binding(id, key));
      owners.set(id, new DesktopResourceCheckoutService({
        viewer: viewer(id), bindings, externalStore: store(), now: () => 1, warn() {},
        checkoutPeers: () => new Map([["local", "connected"]]),
        requestPeer: async () => { throw new Error("Unexpected request"); },
      }));
    }
    if (warm) await local.refreshPeers();
    work.calls = work.projected = 0;
    const pending = local.publishDefinition(key, 2);
    for (const step of steps) {
      if (step === "join") join = true;
      else if (step === "discover") await local.discover(local.threadActor("codex", "render"));
      else {
        timeout = step === "timeout";
        await local.refreshPeers();
        timeout = false;
      }
    }
    gate.resolve();
    const result = await pending;
    // Only a complete check against the current membership can admit a new authority.
    expect(result).toMatchObject(join ? { outcome: "rejected", reason: "authority_unreachable" }
      : claimed ? { outcome: "rejected", reason: "conflict" } : { outcome: "accepted" });
    const published = local.receivePeer("owner-0", { operation: "catalog", offset: 0 }) as { views: unknown[] };
    expect(published.views).toHaveLength(join || claimed ? 0 : 1);
    if (warm) expect(local.read().resources.filter(row => row.resourceId.startsWith("lab:"))).toHaveLength(peers * rows);
    return work;
  } finally {
    gate.resolve();
    await local.close();
    for (const owner of owners.values()) await owner.close();
  }
}

it("keeps a positive claim when a newer background poll times out", async () => {
  await replay({ claimed: true, steps: ["timeout"] });
});

it("requires a fresh check if a new member joins before installation", async () => {
  await replay({ steps: ["join"] });
});

it("checks one key per owner without projecting unrelated rows or dropping warm routes", async () => {
  expect(await replay({ peers: 2, rows: 9, warm: true })).toEqual({ calls: 2, projected: 0 });
});

it("still finds a claim on the second page of an older owner's catalog", async () => {
  expect(await replay({ claimed: true, rows: 4, legacy: true })).toEqual({ calls: 2, projected: 5 });
});

it("publishes only with a stable roster and no competing authority across concurrent reads", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(fc.constantFrom<Step>("timeout", "refresh", "discover", "join"),
    { maxLength: 8, size: "max" }), async (claimed, steps) => {
    await replay({ claimed, steps });
  }), { numRuns: 5 });
});
