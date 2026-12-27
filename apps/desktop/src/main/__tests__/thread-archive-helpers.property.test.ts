import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  archivedWorktreeKeptReasons,
  formatActiveWorktreeBlockerReason,
} from "../app-server/thread-archive-helpers";

describe("formatActiveWorktreeBlockerReason", () => {
  const threadId = fc.stringMatching(/^[a-zA-Z0-9_-]{1,16}$/);

  it("never claims active usage when only unknown-workspace threads block cleanup, and includes every blocker id", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(threadId, { maxLength: 5 }),
        fc.uniqueArray(threadId, { maxLength: 5 }),
        (confirmed, unknown) => {
          fc.pre(confirmed.length > 0 || unknown.length > 0);
          const reason = formatActiveWorktreeBlockerReason(confirmed, unknown);
          for (const id of [...confirmed, ...unknown]) {
            expect(reason).toContain(id);
          }
          if (confirmed.length === 0) {
            expect(reason).not.toContain("still used by");
            expect(reason).toContain("unknown workspace");
            expect(reason.startsWith(
              unknown.length === 1
                ? "Worktree kept because another active thread has an unknown workspace: "
                : "Worktree kept because other active threads have unknown workspaces: ",
            )).toBe(true);
          } else {
            expect(reason.startsWith(
              confirmed.length === 1
                ? "Worktree is still used by another active thread: "
                : "Worktree is still used by other active threads: ",
            )).toBe(true);
            if (unknown.length === 0) {
              expect(reason).not.toContain("unknown workspace");
            } else {
              expect(reason).toContain(
                unknown.length === 1
                  ? "; another active thread has an unknown workspace: "
                  : "; other active threads have unknown workspaces: ",
              );
            }
          }
        },
      ),
    );
  });

  it("buckets unknown-workspace kept reasons separately from confirmed active-thread usage in both cleanup and protectedWorktreeDetails", () => {
    const reasons = archivedWorktreeKeptReasons({
      archivedThreads: 5,
      discoveredWorktrees: 5,
      missingWorktrees: 0,
      protectedWorktrees: 3,
      protectedWorktreeDetails: [
        {
          worktreePath: "/contrived/p-unknown",
          externallyManaged: false,
          unknownWorkspaceOnly: true,
          activeThreads: [{ backend: "acp:fixture", threadId: "linked-acp" }],
        },
        {
          worktreePath: "/contrived/p-confirmed",
          externallyManaged: false,
          activeThreads: [{ backend: "codex", threadId: "active-2", projectKey: "/contrived/p-confirmed" }],
        },
        {
          worktreePath: "/contrived/p-external",
          externallyManaged: true,
          activeThreads: [],
        },
      ],
      candidates: [],
      cleanup: [
        {
          worktreePath: "/contrived/a",
          removedWorktree: false,
          deletedBranch: false,
          skippedReason: formatActiveWorktreeBlockerReason([], ["linked-acp"]),
        },
        {
          worktreePath: "/contrived/b",
          removedWorktree: false,
          deletedBranch: false,
          skippedReason: formatActiveWorktreeBlockerReason([], ["linked-acp", "other-acp"]),
        },
        {
          worktreePath: "/contrived/c",
          removedWorktree: false,
          deletedBranch: false,
          skippedReason: formatActiveWorktreeBlockerReason(["active-1"], []),
        },
      ],
      emptyContainerCandidates: [],
      containerCleanup: [],
    });
    expect(reasons).toEqual({
      "Active thread has unknown workspace": 3,
      "Used by an active thread": 2,
      "Externally managed": 1,
    });
  });
});
