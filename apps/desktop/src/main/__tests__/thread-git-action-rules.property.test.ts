import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decideBranchSwitch,
  decideCommitAndPush,
  isAcceptableBranchName,
  pickDefaultRemote,
  splitUpstream,
  type BranchSwitchState,
  type CommitPushState,
} from "../app-server/thread-git-action-rules";

// The Details rail's branch picker and Commit & push run Git writes in a
// thread's checkout. These rules decide whether they run and what they push.

const segment = fc.stringMatching(/^[a-z][a-z0-9]{0,5}$/);
const branchName = fc.oneof(
  segment,
  fc.tuple(segment, segment).map(([left, right]) => `${left}/${right}`),
  fc.constantFrom("main", "master", "feature/x"),
);
const remoteName = fc.constantFrom("origin", "fork", "upstream", "fork/team");

const switchState: fc.Arbitrary<BranchSwitchState> = fc.record({
  currentBranch: fc.option(branchName, { nil: undefined }),
  targetExists: fc.boolean(),
  targetCheckedOutAt: fc.option(fc.constant("/elsewhere/wt"), { nil: undefined }),
  dirty: fc.boolean(),
});

describe("decideBranchSwitch", () => {
  it("switches only to another existing, unheld branch from a clean tree", () => {
    fc.assert(fc.property(branchName, switchState, (target, state) => {
      const decision = decideBranchSwitch(target, state);
      if (state.currentBranch === target) {
        expect(decision).toEqual({ kind: "unchanged" });
        return;
      }
      const allowed = state.targetExists && !state.targetCheckedOutAt && !state.dirty;
      expect(decision.kind === "switch").toBe(allowed);
      if (decision.kind === "refuse") {
        // The refusal names the first rule broken, in the order a person fixes them.
        const expected = !state.targetExists ? "unknown_branch"
          : state.targetCheckedOutAt ? "branch_in_use"
            : "dirty";
        expect(decision.reason).toBe(expected);
      }
    }));
  });

  it("never passes an option-like or blank name to Git", () => {
    fc.assert(fc.property(
      fc.oneof(
        branchName.map((name) => `-${name}`),
        branchName.map((name) => ` ${name}`),
        branchName.map((name) => `${name}..x`),
        fc.constantFrom("", " ", "refs/heads/main", "a b"),
      ),
      switchState,
      (target, state) => {
        expect(isAcceptableBranchName(target)).toBe(false);
        const decision = decideBranchSwitch(target, { ...state, targetExists: true, dirty: false });
        expect(decision).toMatchObject({ kind: "refuse", reason: "invalid" });
      },
    ));
  });
});

const commitPushState: fc.Arbitrary<CommitPushState> = fc.record({
  branch: fc.option(branchName, { nil: undefined }),
  upstream: fc.option(fc.record({ remote: remoteName, branch: branchName }), { nil: undefined }),
  remotes: fc.uniqueArray(
    fc.record({ name: remoteName, unpushedCommits: fc.nat({ max: 3 }) }),
    { selector: (remote) => remote.name, maxLength: 3 },
  ),
  changedFiles: fc.nat({ max: 3 }),
  conflictedFiles: fc.oneof({ arbitrary: fc.constant(0), weight: 3 }, { arbitrary: fc.integer({ min: 1, max: 2 }), weight: 1 }),
});
const message = fc.oneof(fc.constantFrom("", "  ", "\n"), fc.constant("fix: thing"));

describe("decideCommitAndPush", () => {
  it("pushes the branch to its own name on a known remote, never to its upstream's name", () => {
    fc.assert(fc.property(commitPushState, message, remoteName, (state, text, remote) => {
      const decision = decideCommitAndPush({ message: text, remote }, state);
      if (decision.kind === "refuse") return;
      expect(state.branch).toBeDefined();
      expect(decision.refspec).toBe(`HEAD:refs/heads/${state.branch}`);
      expect(state.remotes.map((entry) => entry.name)).toContain(decision.remote);
      expect(decision.remote).toBe(remote);
    }));
  });

  it("commits exactly when there are changes, and only with a message", () => {
    fc.assert(fc.property(commitPushState, message, remoteName, (state, text, remote) => {
      const decision = decideCommitAndPush({ message: text, remote }, state);
      const chosen = state.remotes.find((entry) => entry.name === remote);
      const runs = Boolean(state.branch) && Boolean(chosen) && state.conflictedFiles === 0
        && (state.changedFiles > 0 ? text.trim().length > 0 : (chosen?.unpushedCommits ?? 0) > 0);
      expect(decision.kind === "run").toBe(runs);
      if (decision.kind === "run") expect(decision.commit).toBe(state.changedFiles > 0);
    }));
  });

  it("sets the upstream when there is none or it names another branch", () => {
    fc.assert(fc.property(commitPushState, remoteName, (state, remote) => {
      const decision = decideCommitAndPush({ message: "fix: thing", remote }, state);
      if (decision.kind !== "run") return;
      expect(decision.setUpstream).toBe(!state.upstream || state.upstream.branch !== state.branch);
    }));
  });

  it("never stages over unresolved conflicts", () => {
    fc.assert(fc.property(commitPushState, message, remoteName, (state, text, remote) => {
      fc.pre(Boolean(state.branch));
      const conflicted = {
        ...state,
        conflictedFiles: Math.max(1, state.conflictedFiles),
        remotes: [{ name: remote, unpushedCommits: 1 }],
      };
      expect(decideCommitAndPush({ message: text, remote }, conflicted)).toMatchObject({ kind: "refuse", reason: "conflicted" });
    }));
  });

  it("refuses with no remotes, whatever else is true", () => {
    fc.assert(fc.property(commitPushState, message, remoteName, (state, text, remote) => {
      fc.pre(Boolean(state.branch));
      const decision = decideCommitAndPush({ message: text, remote }, { ...state, remotes: [] });
      expect(decision).toMatchObject({ kind: "refuse", reason: "no_remote" });
    }));
  });

  it("a worktree cut from origin/main pushes its own branch and stops tracking main", () => {
    const decision = decideCommitAndPush(
      { message: "", remote: "origin" },
      {
        branch: "feature/x",
        upstream: { remote: "origin", branch: "main" },
        remotes: [{ name: "origin", unpushedCommits: 2 }],
        changedFiles: 0,
        conflictedFiles: 0,
      },
    );
    expect(decision).toEqual({
      kind: "run",
      commit: false,
      remote: "origin",
      refspec: "HEAD:refs/heads/feature/x",
      setUpstream: true,
    });
  });
});

describe("remotes", () => {
  it("splits an upstream at the longest remote that prefixes it", () => {
    fc.assert(fc.property(
      fc.uniqueArray(remoteName, { minLength: 1, maxLength: 4 }),
      branchName,
      (remotes, branch) => {
        const remote = [...remotes].sort((left, right) => right.length - left.length)[0]!;
        expect(splitUpstream(`${remote}/${branch}`, remotes)).toEqual({ remote, branch });
      },
    ));
  });

  it("splits fork/team/x at the remote fork/team, not fork", () => {
    expect(splitUpstream("fork/team/x", ["fork", "fork/team"])).toEqual({ remote: "fork/team", branch: "x" });
  });

  it("selects the upstream's remote, then origin, then the first", () => {
    fc.assert(fc.property(
      fc.uniqueArray(remoteName, { maxLength: 4 }),
      fc.option(remoteName, { nil: undefined }),
      (names, upstreamRemote) => {
        const remotes = names.map((name) => ({ name }));
        const picked = pickDefaultRemote(remotes, upstreamRemote ? { remote: upstreamRemote } : undefined);
        if (names.length === 0) {
          expect(picked).toBeUndefined();
          return;
        }
        const expected = upstreamRemote && names.includes(upstreamRemote) ? upstreamRemote
          : names.includes("origin") ? "origin" : names[0];
        expect(picked).toBe(expected);
      },
    ));
  });
});
