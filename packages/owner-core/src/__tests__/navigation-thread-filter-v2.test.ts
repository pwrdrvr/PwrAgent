import { describe, expect, it } from "vitest";
import type {
  NavigationQueryRequest,
  NavigationSnapshot,
  NavigationThreadFilter,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  passesNavigationThreadFilter,
  wireNavigationThreadFilter,
} from "@pwragent/shared/navigation-thread-filter";
import { projectNavigationQuery } from "../navigation-query-projection";

function makeThread(
  id: string,
  patch: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: `Thread ${id}`,
    titleSource: "derived",
    createdAt: Number(id.replace(/\D/g, "")) || 1,
    updatedAt: Number(id.replace(/\D/g, "")) || 1,
    linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
    inbox: { inInbox: false },
    ...patch,
  };
}

function makeSnapshot(threads: NavigationThreadSummary[]): NavigationSnapshot {
  return {
    backend: "all",
    fetchedAt: 1,
    unchanged: false,
    threads,
    inboxThreadKeys: threads
      .filter((candidate) => candidate.inbox.inInbox)
      .map((candidate) => `${candidate.source}:${candidate.id}`),
    directories: [
      {
        key: "directory:/repo",
        kind: "directory",
        label: "repo",
        path: "/repo",
        threadKeys: threads.map((candidate) => `${candidate.source}:${candidate.id}`),
        needsAttentionCount: threads.filter(
          (candidate) => candidate.threadStatus === "active" || candidate.inbox.inInbox,
        ).length,
      },
    ],
    launchpadDefaults: {
      backend: "codex",
      executionMode: "default",
    },
  };
}

function req(query: NavigationQueryRequest["query"]): NavigationQueryRequest {
  return {
    protocol: 2,
    consumer: "main-sidebar",
    query,
  };
}

describe("navigation-query-projection v2 threadFilter and threadGitStates", () => {
  const sampleThreads: NavigationThreadSummary[] = [
    makeThread("1", {
      threadStatus: "active",
      gitWorkingState: { dirtyFiles: 2, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 0 },
      reactions: ["🚀"],
    }),
    makeThread("2", {
      threadStatus: "idle",
      inbox: { inInbox: true },
      gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 1, unpushedCommits: 3 },
      reactions: ["👀"],
    }),
    makeThread("3", {
      threadStatus: "idle",
      inbox: { inInbox: false },
      gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 2 },
      reactions: ["🚀", "👀"],
    }),
    makeThread("4", {
      threadStatus: "idle",
      inbox: { inInbox: true },
      // Unknown git working state (no gitWorkingState field).
    }),
    makeThread("5", {
      threadStatus: "active",
      // Approval-needed (through approvalRequestThreadKeys) to verify the exclude veto.
      gitWorkingState: { dirtyFiles: 1, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1 },
    }),
    makeThread("6", {
      // Settled threads must not be counted in threadGitStates or matched.
      settledAt: 99,
      gitWorkingState: { dirtyFiles: 4, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 2, unpushedCommits: 5 },
    }),
  ];

  it("counts threadGitStates (uncommitted, unpushed, unknown) excluding settled threads", () => {
    const index = makeSnapshot(sampleThreads);
    const page = projectNavigationQuery({
      index,
      request: req({ kind: "directory-index" }),
    });

    expect(page.counts.threadGitStates).toEqual({
      uncommitted: 3, // threads 1, 2, 5
      unpushed: 3, // threads 2, 3, 5
      unknown: 1, // thread 4
    });
  });

  it("applies v2 tri-state OR within facet, exclude veto, cross-facet AND, and unknown-git rules", () => {
    const index = makeSnapshot(sampleThreads);
    const indexWithApproval = {
      ...index,
      approvalRequestThreadKeys: new Set(["codex:5"]),
    };

    // (active OR review) AND (NOT approval) AND uncommitted
    const filter: NavigationThreadFilter = {
      states: { include: ["active", "review"], exclude: ["approval"] },
      git: { include: ["uncommitted"] },
    };

    const page = projectNavigationQuery({
      index: indexWithApproval,
      request: req({
        kind: "directory",
        directoryKey: "directory:/repo",
        threadFilter: filter,
      }),
    });

    // Thread 1 (active, dirty), Thread 2 (review, untracked); Thread 5 vetoed by approval; Thread 4 unknown git fails include.
    expect(page.entries.map((e) => e.row.id).sort()).toEqual(["1", "2"]);

    // Unknown git thread 4 must pass exclude: ["unpushed"] while threads 2, 3, 5 are excluded.
    const excludeUnpushed = projectNavigationQuery({
      index: indexWithApproval,
      request: req({
        kind: "directory",
        directoryKey: "directory:/repo",
        threadFilter: { git: { exclude: ["unpushed"] } },
      }),
    });
    expect(excludeUnpushed.entries.map((e) => e.row.id).sort()).toEqual(["1", "4"]);
  });

  it("produces identical visible thread sets on v2 owners and v1-downgraded viewers", () => {
    const index = makeSnapshot(sampleThreads);
    const filters: NavigationThreadFilter[] = [
      { states: { include: ["active"] } },
      { states: { include: ["active", "review"] } },
      { states: { include: ["review"] }, git: { include: ["uncommitted"] } },
      { git: { include: ["unpushed"], exclude: ["uncommitted"] } },
      { git: { exclude: ["unpushed"] }, reactions: { include: ["🚀"] } },
    ];

    for (const filter of filters) {
      // V2 owner path
      const v2Page = projectNavigationQuery({
        index,
        request: req({
          kind: "directory",
          directoryKey: "directory:/repo",
          threadFilter: filter,
        }),
      });
      const v2Ids = v2Page.entries.map((e) => e.row.id).sort();

      // V1 owner path: strip to v1 wire shape and apply viewer post-filter if needed
      const wired = wireNavigationThreadFilter(filter, false);
      const v1OwnerPage = projectNavigationQuery({
        index,
        request: req({
          kind: "directory",
          directoryKey: "directory:/repo",
          ...(wired.threadFilter ? { threadFilter: wired.threadFilter } : {}),
        }),
      });
      const v1VisibleIds = v1OwnerPage.entries
        .map((e) => e.row)
        .filter((row) => !row.settledAt)
        .filter((row) => (wired.viewerFilters ? passesNavigationThreadFilter(row, filter) : true))
        .map((row) => row.id)
        .sort();

      expect(v1VisibleIds).toEqual(v2Ids);
    }
  });
});
