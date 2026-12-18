import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { pinnedScopes } from "@pwragent/federation/pwf3-crypto/index";
import { ProductionPolicy } from "../federation/pwf3-production-policy";

async function probe(peers: number, sessions: number, changes: number[]) {
  const directory = mkdtempSync(join(tmpdir(), "pwf3-refresh-"));
  const policy = new ProductionPolicy();
  let reads = 0;
  const settings = {
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "safeStorage" as const }),
    getOrCreateFederationIdentityKeyPair: async () => { throw new Error("unused"); },
  };
  const config = policy.build(settings, "host", directory, [], pin => {
    reads++;
    return pin;
  })!;
  const viewers = Array.from({ length: peers }, (_, i) => ({
    id: "viewer-" + i, key: Buffer.alloc(32, i), name: "viewer", scopes: 65n,
  }));
  const expected = viewers.map(peer => peer.scopes);
  const seen: bigint[] = [];
  try {
    for (const viewer of viewers) await config.pairing.enroll(viewer);
    config.subscribePins(() => {
      // As in createRoutes, each live session asks the policy for its current pins.
      for (let i = 0; i < sessions; i++) seen[i] = pinnedScopes(viewers[i % peers], config.pins());
    });
    for (const step of changes) {
      reads = 0;
      const index = step % peers;
      expected[index] &= step % 2 ? 1n : 64n;
      policy.changeGrant(viewers[index].id, expected[index]);
      expect(seen).toEqual(Array.from({ length: sessions }, (_, i) => expected[i % peers]));
    }
    return reads;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// Seed 766 shrank to two sessions reading the same single pin.
it("reads a shared pin once when two sessions refresh", async () => {
  expect(await probe(1, 2, [0])).toBe(1);
});

it("reads each pin once per refresh and sees successive grant reductions", async () => {
  expect(await probe(3, 4, [0, 1, 3])).toBe(3);
});
