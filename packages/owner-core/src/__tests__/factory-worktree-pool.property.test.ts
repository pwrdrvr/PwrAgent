import fc from "fast-check";
import { expect, it } from "vitest";
import { parseFactoryPolicy } from "../factory-policy";
import {
  changeFactoryWorktreePoolSlot,
  type FactoryWorktreePoolChange,
  type FactoryWorktreePoolSlot,
} from "../factory-worktree-pool";

const transitions: Array<[FactoryWorktreePoolSlot["state"], FactoryWorktreePoolChange["state"], boolean]> = [
  ["idle", "idle", false],
  ["idle", "leased", false],
  ["idle", "resetting", true],
  ["idle", "dirty_quarantined", false],
  ["leased", "idle", false],
  ["leased", "leased", true],
  ["leased", "resetting", true],
  ["leased", "dirty_quarantined", true],
  ["resetting", "idle", true],
  ["resetting", "leased", false],
  ["resetting", "resetting", false],
  ["resetting", "dirty_quarantined", true],
  ["dirty_quarantined", "idle", false],
  ["dirty_quarantined", "leased", false],
  ["dirty_quarantined", "resetting", true],
  ["dirty_quarantined", "dirty_quarantined", false],
];

it.each(transitions)("admits only valid %s → %s storage transitions", (before, after, valid) => {
  const slot = { projectKey: "repo", path: "/slot", state: before, revision: 1 };
  const change: FactoryWorktreePoolChange = after === "leased"
    ? { state: after, checkoutIdentity: "identity", threadId: "builder" }
    : { state: after };
  const result = changeFactoryWorktreePoolSlot(slot, change);
  expect(Boolean(result)).toBe(valid);
  if (result) expect(result.revision).toBe(2);
});

it("never imports a repository pool size outside 0–8 and lets the profile disable it", () => {
  fc.assert(fc.property(fc.oneof(fc.integer({ min: -8, max: 16 }), fc.constantFrom(1.5, "3", null)), (value) => {
    const raw = `---\nplacement:\n  worktree_pool_size: ${JSON.stringify(value)}\n---\n`;
    const source = { ref: "refs/heads/main", commitOid: "abc", found: true };
    const expected = typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 8
      ? value : undefined;
    expect(parseFactoryPolicy(raw, source).policy.worktreePoolSize).toBe(expected);
    expect(parseFactoryPolicy(raw, source, { worktreePoolSize: 0 }).policy.worktreePoolSize).toBe(0);
  }), { numRuns: 20 });
});
