import fc from "fast-check";
import { expect, it } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { PrStatusRegistry } from "../pr-status/pr-status-registry";

it("indexes current candidates across pushes, retargets, removal and reload", () => {
  fc.assert(fc.property(fc.array(fc.tuple(fc.integer({ min: 1, max: 4 }),
    fc.constantFrom("push", "rename", "delete", "clear")), { minLength: 8, maxLength: 30 }), (events) => {
    const registry = new PrStatusRegistry();
    const expected = new Map<string, PrSummary>();
    const base: PrSummary = {
      provider: "github.com", org: "Test", repo: "fixture", url: "https://github.com/Test/fixture/pull/1",
      number: 1, lifecycleState: "open", state: "passing", checkState: "passing", baseRefName: "topic",
    };
    for (const [number, event] of events) {
      const key = String(number);
      if (event === "clear") {
        registry.clear();
        expected.clear();
      } else if (event === "delete") {
        registry.delete(key);
        expected.delete(key);
      } else {
        const pr = { ...base, number, org: number === 4 ? "another" : "test",
          headSha: event === "push" ? "abc" : "def", headRefName: event === "rename" ? "new" : "topic" };
        registry.set(key, { pr, fetchedAt: 1 });
        expected.set(key, pr);
      }
      const values = [...expected.values()];
      expect(new Set(registry.atHead("abc"))).toEqual(new Set(values.filter((pr) => pr.headSha === "abc")));
      expect(new Set(registry.baseCandidates(base))).toEqual(new Set(values.filter((pr) =>
        pr.org === "test" && pr.headRefName === "topic")));
    }
  }), { numRuns: 10 });
});
