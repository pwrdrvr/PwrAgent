import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decideBranchSwitch,
  decideCommitAndPush,
  isAcceptableBranchName,
  pickDefaultRemote,
  parseBranchUpstream,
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
  remoteNames: fc.uniqueArray(remoteName, { maxLength: 3 }),
  hasUnpushedCommits: fc.boolean(),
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
      expect(state.remoteNames).toContain(decision.remote);
      expect(decision.remote).toBe(remote);
    }));
  });

  it("commits exactly when there are changes, and only with a message", () => {
    fc.assert(fc.property(commitPushState, message, remoteName, (state, text, remote) => {
      const decision = decideCommitAndPush({ message: text, remote }, state);
      const runs = Boolean(state.branch) && state.remoteNames.includes(remote) && state.conflictedFiles === 0
        && (state.changedFiles > 0 ? text.trim().length > 0 : state.hasUnpushedCommits);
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
        remoteNames: [remote],
      };
      expect(decideCommitAndPush({ message: text, remote }, conflicted)).toMatchObject({ kind: "refuse", reason: "conflicted" });
    }));
  });

  it("refuses with no remotes, whatever else is true", () => {
    fc.assert(fc.property(commitPushState, message, remoteName, (state, text, remote) => {
      fc.pre(Boolean(state.branch));
      const decision = decideCommitAndPush({ message: text, remote }, { ...state, remoteNames: [] });
      expect(decision).toMatchObject({ kind: "refuse", reason: "no_remote" });
    }));
  });

  it("a worktree cut from origin/main pushes its own branch and stops tracking main", () => {
    const decision = decideCommitAndPush(
      { message: "", remote: "origin" },
      {
        branch: "feature/x",
        upstream: { remote: "origin", branch: "main" },
        remoteNames: ["origin"],
        hasUnpushedCommits: true,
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
  it("preserves the remote and source branch Git reports even when their names overlap", () => {
    const ref = "refs/heads/topic";
    fc.assert(fc.property(
      fc.constantFrom("fork", "fork/team"),
      branchName,
      (remote, branch) => {
        const source = `team/${branch}`;
        const row = `${ref}\t${remote}\trefs/heads/${source}`;
        expect(parseBranchUpstream(row, ref, ["fork", "fork/team"])).toEqual({ remote, branch: source });
      },
    ));
  });

  it("ignores a descendant ref, local upstream or non-branch source", () => {
    const ref = "refs/heads/topic";
    expect(parseBranchUpstream(`${ref}/other\tfork\trefs/heads/main`, ref, ["fork"])).toBeUndefined();
    expect(parseBranchUpstream(`${ref}\t.\trefs/heads/main`, ref, ["fork"])).toBeUndefined();
    expect(parseBranchUpstream(`${ref}\tfork\trefs/tags/main`, ref, ["fork"])).toBeUndefined();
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
