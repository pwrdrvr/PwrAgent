import fc from "fast-check";
import { expect, it } from "vitest";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import { setupReceiptKey, setupSettled } from "../setup-receipts";

const proposal: SetupProposal = {
  id: "setup", version: 1, origin: { backend: "codex", threadId: "origin" }, agent: null, createdAt: 0, expiresAt: 900_000,
  authority: "one-shot", approvedGrants: [], status: "blocked",
  plan: { instanceId: "local", projectKey: "directory:/fixture", repositoryKey: "github.com/a/b", revision: "r", head: "abc",
    requiredGrants: [], prerequisites: [], changes: [] },
};

it("never collapses or hides a request that still needs the operator", () => {
  const statuses: SetupProposal["status"][] = [
    "pending", "applying", "applied", "partial", "denied", "stale", "expired", "failed", "blocked",
  ];
  const item = fc.record({
    version: fc.integer({ min: 1, max: 3 }), status: fc.constantFrom(...statuses), closed: fc.boolean(),
    deliveryFailed: fc.boolean(), bootstrapUncertain: fc.boolean(),
  }).map(({ closed, ...rest }): SetupProposal => ({ ...proposal, ...rest, ...(closed ? { closedAt: 200 } : {}) }));
  fc.assert(fc.property(item, item, (first, next) => {
    // Oracle: finished means nothing is left to decide, retry or refresh into effect.
    const finished = ["denied", "applied", "expired"].includes(first.status)
      || first.status === "partial" && first.closedAt !== undefined;
    expect(setupSettled(first)).toBe(finished);
    const shown = (p: SetupProposal) => [p.version, p.status, p.closedAt, p.deliveryFailed, p.bootstrapUncertain].join();
    expect(setupReceiptKey(first) === setupReceiptKey(next)).toBe(shown(first) === shown(next));
  }), { numRuns: 100 });
});
