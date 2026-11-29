import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationDirectoryView } from "../../../lib/navigation-loaded-rows";
import { buildLocalBranchPickerOptions } from "../BranchPicker";

// The Details rail's branch row lists what a thread's checkout can switch
// to: local branches, with the thread's own branch marked current.

const name = fc.constantFrom("main", "topic/a", "topic/b", "fix", "HEAD", " ", "release/1");

const directory = fc.record({
  branchDetails: fc.array(fc.record({ name, inUse: fc.boolean(), lastCommitAt: fc.nat() }), { maxLength: 6 }),
  baseBranches: fc.array(fc.constantFrom("origin/main", "origin/topic/a"), { maxLength: 2 }),
  defaultBranch: fc.option(name, { nil: undefined }),
}).map((gitStatus) => ({ key: "p", label: "p", path: "/p", gitStatus }) as unknown as NavigationDirectoryView);

describe("buildLocalBranchPickerOptions", () => {
  it("lists each local branch once, never a remote ref, with only the thread's branch current", () => {
    fc.assert(fc.property(fc.option(name, { nil: undefined }), directory, (threadBranch, view) => {
      const options = buildLocalBranchPickerOptions(threadBranch, view);
      const names = options.map((option) => option.name);
      expect(new Set(names).size).toBe(names.length);
      for (const option of options) {
        expect(option.name.trim()).toBe(option.name);
        expect(option.name).not.toBe("HEAD");
        expect(option.name.startsWith("origin/")).toBe(false);
        // The thread's own worktree holds its branch; that is "current", not "in use".
        if (option.current) expect(option.inUse).toBe(false);
      }
      const selectable = threadBranch?.trim() && threadBranch !== "HEAD" ? threadBranch : undefined;
      expect(options.filter((option) => option.current).map((option) => option.name))
        .toEqual(selectable ? [selectable] : []);
    }));
  });

  it("keeps the thread's branch when the directory status has not loaded", () => {
    expect(buildLocalBranchPickerOptions("topic/a", undefined)).toEqual([
      { name: "topic/a", lastCommitAt: undefined, inUse: false, current: true, isDefault: false },
    ]);
  });
});
