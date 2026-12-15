import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { listReflogCheckoutBranches } from "../app-server/git-workspace-handoff-service";

describe("reflog checkout branches", () => {
  // Oracle: HEAD's states, newest first, each once. Other reflog entries add nothing.
  it("lists every state HEAD was checked out on, newest first", () => {
    const state = fc.constantFrom("main", "feature/a", "fix-b", "HEAD", "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b");
    const noise = fc.constantFrom("commit: work", "reset: moving to HEAD~1", "rebase (finish): returning to refs/heads/main", "pull: Fast-forward");
    fc.assert(fc.property(
      fc.array(state, { minLength: 1, maxLength: 12 }),
      fc.array(fc.tuple(fc.nat(12), noise), { maxLength: 4 }),
      (states, noiseAt) => {
        const lines: string[] = [];
        for (let i = states.length - 1; i >= 1; i--) lines.push(`checkout: moving from ${states[i - 1]} to ${states[i]}`);
        for (const [at, text] of noiseAt) lines.splice(Math.min(at, lines.length), 0, text);
        const seen = states.length > 1 ? [...states].reverse().filter((name) => name !== "HEAD") : [];
        expect(listReflogCheckoutBranches(lines.join("\n"))).toEqual([...new Set(seen)]);
      },
    ));
  });
});

