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
  currentBranch: fc.option(name, { nil: undefined }),
}).map((gitStatus) => ({ key: "p", label: "p", path: "/p", gitStatus }) as unknown as NavigationDirectoryView);

describe("buildLocalBranchPickerOptions", () => {
  it("lists each local branch once, never a remote ref, with only the thread's branch current", () => {
    fc.assert(fc.property(fc.option(name, { nil: undefined }), directory, (threadBranch, view) => {
      const options = buildLocalBranchPickerOptions(threadBranch, view);
      const names = options.map((option) => option.name);
      expect(new Set(names).size).toBe(names.length);
      const detached = threadBranch === "HEAD";
      for (const option of options) {
        expect(option.name.trim()).toBe(option.name);
        // HEAD appears only as the detached checkout's own pinned row.
        if (option.name === "HEAD") expect(option).toMatchObject({ pinned: true, current: true, label: "Detached HEAD" });
        expect(option.name.startsWith("origin/")).toBe(false);
        // The thread's own worktree holds its branch; that is "current", not "in use".
        if (option.current) expect(option.inUse ?? false).toBe(false);
      }
      expect(names.includes("HEAD")).toBe(detached);
      const selectable = threadBranch?.trim() ? threadBranch : undefined;
      expect(options.filter((option) => option.current).map((option) => option.name))
        .toEqual(selectable ? [selectable] : []);
    }));
  });

  it("marks the project checkout's branch in use for a thread on another branch", () => {
    fc.assert(fc.property(fc.option(name, { nil: undefined }), directory, (threadBranch, view) => {
      const checkedOut = view.gitStatus?.currentBranch?.trim();
      fc.pre(Boolean(checkedOut) && checkedOut !== "HEAD" && checkedOut !== threadBranch);
      const option = buildLocalBranchPickerOptions(threadBranch, view).find((entry) => entry.name === checkedOut);
      if (option) expect(option.inUse).toBe(true);
    }));
  });

  it("keeps the thread's branch when the directory status has not loaded", () => {
    expect(buildLocalBranchPickerOptions("topic/a", undefined)).toEqual([
      { name: "topic/a", lastCommitAt: undefined, inUse: false, current: true, isDefault: false },
    ]);
  });
});
