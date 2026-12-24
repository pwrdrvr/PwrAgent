import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRepoThread } from "@pwragent/shared/factory-delivery-loop";
import { holdAbsentMemberBranches } from "../factory/factory-setup-inventory";

// Thread links carry only well-formed instance ids.
const ids = {
  m2: "pwr_00000000-0000-4000-8000-000000000002",
  m5: "pwr_00000000-0000-4000-8000-000000000005",
  guest: "pwr_00000000-0000-4000-8000-000000000009",
};
type Host = keyof typeof ids;
const BASE = "main";
const branches = ["topic/a", "topic/b", "topic/c", BASE];
const row = fc.record({
  // Local threads, two enrolled machines, and one instance outside the project.
  host: fc.constantFrom<Host | undefined>(undefined, "m2", "m5", "guest"),
  online: fc.boolean(),
  adoptable: fc.boolean(),
  branches: fc.uniqueArray(fc.constantFrom(...branches), { maxLength: 2 }),
  pullRequest: fc.option(fc.record({
    number: fc.integer({ min: 1, max: 4 }), headBranch: fc.option(fc.constantFrom(...branches), { nil: undefined }),
  }), { nil: undefined }),
});

function thread(input: typeof row extends fc.Arbitrary<infer T> ? T : never, index: number): FactoryRepoThread {
  return {
    threadRef: buildThreadUrl({
      backend: "codex", threadId: `019f0000-0000-7000-8000-${String(index).padStart(12, "0")}`,
      ...(input.host ? { instanceId: ids[input.host] } : {}),
    }),
    title: `Thread ${index}`, hostLabel: input.host?.toUpperCase() ?? "This machine",
    status: input.host && !input.online ? "offline" : "idle",
    ...(input.host ? {} : { adoptionAllowed: input.adoptable }),
    branches: input.branches, issueReferences: [],
    pullRequests: input.pullRequest ? [{
      number: input.pullRequest.number, title: "Change", headBranch: input.pullRequest.headBranch,
    }] : [],
  };
}

const heads = (item: FactoryRepoThread) => [
  ...item.branches, ...item.pullRequests.flatMap((pr) => pr.headBranch ?? []),
].filter((branch) => branch !== BASE);

describe("work next to an absent machine", () => {
  it("leaves alone exactly the branches and pull requests an absent member had", () => {
    fc.assert(fc.property(fc.array(row, { maxLength: 8 }), fc.subarray<Host>(["m2", "m5"]), (inputs, members) => {
      const rows = inputs.map(thread);
      const held = holdAbsentMemberBranches(rows, members.map((host) => ids[host]));
      const absent = inputs.map((input, index) => ({ input, item: rows[index]! })).filter(({ input }) => input.host && !input.online);

      // An absent instance outside the shared project still leaves ownership unknown.
      expect(held.unverified).toBe(absent.some(({ input }) => !members.includes(input.host!)));

      const kept = new Set(held.rows.filter((item) => item.adoptionAllowed).map((item) => item.threadRef));
      const theirs = absent.filter(({ input }) => members.includes(input.host!)).map(({ item }) => item);
      for (const item of rows.filter((candidate) => candidate.adoptionAllowed)) {
        const shared = theirs.some((other) => heads(other).some((name) => heads(item).includes(name))
          || other.pullRequests.some((pr) => item.pullRequests.some((mine) => mine.number === pr.number)));
        expect(kept.has(item.threadRef)).toBe(!shared);
      }
      expect(held.rows.map((item) => item.threadRef)).toEqual(rows.map((item) => item.threadRef));
    }), { numRuns: 100 });
  });

  it("does not hold the base branch, which no thread owns", () => {
    const base = { online: false, adoptable: true };
    const { rows, notices } = holdAbsentMemberBranches([
      { ...base, host: undefined, branches: ["main"], pullRequest: undefined },
      { ...base, host: "m5" as const, branches: ["main"], pullRequest: { number: 3, headBranch: "main" } },
    ].map(thread), [ids.m5]);
    expect(rows[0]!.adoptionAllowed).toBe(true);
    expect(notices).toEqual(["M5 is offline. Its branches stay with it: #3."]);
  });

  it("names the absent machine and the branches it holds", () => {
    const base = { online: false, adoptable: true, pullRequest: undefined };
    const { rows, notices, unverified } = holdAbsentMemberBranches([
      { ...base, host: undefined, branches: ["topic/a"] },
      { ...base, host: undefined, branches: ["topic/b"] },
      { ...base, host: "m5" as const, branches: ["topic/a"] },
    ].map(thread), [ids.m2, ids.m5]);
    expect(unverified).toBe(false);
    expect(rows.map((item) => item.adoptionAllowed)).toEqual([false, true, undefined]);
    expect(notices).toEqual(["M5 is offline. Its branches stay with it: topic/a."]);
  });
});
