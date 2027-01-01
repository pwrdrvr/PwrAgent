import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type {
  NavigationThreadSummary,
  PrSummary,
  ThreadOverlayState,
} from "../contracts/navigation";
import type { AppServerThreadSummary } from "../contracts/normalized-app-server";
import {
  mergeThreadLinkedDirectories,
  serializeNavigationSnapshotForHash,
  materializeNavigationThreads,
} from "../navigation-state";

type HoverCardField = keyof Pick<
  PrSummary,
  | "additions"
  | "deletions"
  | "changedFiles"
  | "commitCount"
  | "createdAt"
  | "mergedAt"
  | "closedAt"
>;

const hoverCardFields: Array<{ field: HoverCardField; value: number }> = [
  { field: "additions", value: 12 },
  { field: "deletions", value: 4 },
  { field: "changedFiles", value: 3 },
  { field: "commitCount", value: 2 },
  { field: "createdAt", value: 1_723_118_400_000 },
  { field: "mergedAt", value: 1_723_204_800_000 },
  { field: "closedAt", value: 1_723_291_200_000 },
];

describe("serializeNavigationSnapshotForHash", () => {
  it.each(hoverCardFields)(
    "changes when PR hover-card field $field changes",
    ({ field, value }) => {
      const baseline = buildHash(pullRequest({ [field]: value }));
      const changed = buildHash(pullRequest({ [field]: value + 1 }));

      expect(changed).not.toBe(baseline);
    },
  );

  it("changes when the Token Miser override changes", () => {
    const thread = navigationThread({ tokenMiserEnabled: false });
    const baseline = serializeNavigationSnapshotForHash({
      backend: "codex",
      threads: [thread],
    });
    const changed = serializeNavigationSnapshotForHash({
      backend: "codex",
      threads: [{ ...thread, tokenMiserEnabled: true }],
    });

    expect(changed).not.toBe(baseline);
  });

  it("changes when the monitor job suggestion override changes", () => {
    const thread = navigationThread({ monitorJobSuggestionsEnabled: false });
    const baseline = serializeNavigationSnapshotForHash({
      backend: "codex",
      threads: [thread],
    });
    const changed = serializeNavigationSnapshotForHash({
      backend: "codex",
      threads: [{ ...thread, monitorJobSuggestionsEnabled: true }],
    });

    expect(changed).not.toBe(baseline);
  });
});

describe("materializeNavigationThreads", () => {
  it("refreshes navigation for queued, failed, retried, and cancelled promotion without granting authority", () => {
    const thread = appServerThread();
    const overlay: ThreadOverlayState = {
      backend: "codex", threadId: thread.id, executionMode: "default", extraLinkedDirectories: [],
    };
    const changes: Array<ThreadOverlayState["queuedAgentChange"]> = [
      { agent: { name: "Fixture manager", instructions: "Fixture instructions" }, requestedAt: 1 },
      { agent: { name: "Fixture manager" }, requestedAt: 1, error: "Fixture refresh failed" },
      { agent: { name: "Fixture manager" }, requestedAt: 2, error: "Fixture refresh failed" },
      undefined,
    ];
    const hashes = changes.map((change) => {
      const threads = materializeNavigationThreads({
        firstSnapshot: false, overlayByThreadKey: { [`codex:${thread.id}`]: { ...overlay, queuedAgentChange: change } },
        previousKnownThreadKeys: [], threads: [thread],
      });
      expect(threads[0]?.agent).toBeUndefined();
      expect(threads[0]?.agentChange).toEqual(change
        ? { enabled: true, requestedAt: change.requestedAt, ...(change.error ? { error: change.error } : {}) }
        : undefined);
      expect(JSON.stringify(threads[0]?.agentChange) ?? "").not.toContain("Fixture instructions");
      return serializeNavigationSnapshotForHash({ backend: "codex", threads });
    });
    expect(new Set(hashes).size).toBe(changes.length);
  });

  it("projects the persisted Token Miser override onto navigation", () => {
    const thread = appServerThread();
    const overlay: ThreadOverlayState = {
      backend: "codex",
      threadId: thread.id,
      executionMode: "default",
      extraLinkedDirectories: [],
      tokenMiserEnabled: true,
    };

    const [materialized] = materializeNavigationThreads({
      firstSnapshot: false,
      overlayByThreadKey: { [`codex:${thread.id}`]: overlay },
      previousKnownThreadKeys: [],
      threads: [thread],
    });

    expect(materialized?.tokenMiserEnabled).toBe(true);
  });

  it("projects an ACP opt-out even when the session has no verified refresh", () => {
    const thread = { ...appServerThread(), source: "acp:grok" } as const;
    const overlay: ThreadOverlayState = {
      backend: thread.source, threadId: thread.id, executionMode: "default", extraLinkedDirectories: [],
    };
    const project = (jobMonitorCreationEnabled: boolean | undefined) => materializeNavigationThreads({
      firstSnapshot: false,
      overlayByThreadKey: { [`acp:grok:${thread.id}`]: { ...overlay, jobMonitorCreationEnabled } },
      previousKnownThreadKeys: [], threads: [thread],
    })[0]?.jobMonitorCreationEnabled;
    expect(project(false)).toBe(false);
    expect(project(true)).toBeUndefined();
    expect(project(undefined)).toBeUndefined();
  });

  it("marks a hibernated checkout and Keep it awake on the row, and both move the hash", () => {
    const thread = {
      ...appServerThread(),
      linkedDirectories: [{ id: "d", kind: "worktree" as const, label: "repo", path: "/repo", worktreePath: "/home/dev/.pwragent/worktrees/a/repo" }],
    };
    const overlay: ThreadOverlayState = {
      backend: "codex", threadId: thread.id, executionMode: "default", extraLinkedDirectories: [],
    };
    const project = (state: ThreadOverlayState) => materializeNavigationThreads({
      firstSnapshot: false, overlayByThreadKey: { [`codex:${thread.id}`]: state }, previousKnownThreadKeys: [], threads: [thread],
    });
    const awake = project(overlay);
    expect(awake[0]).not.toHaveProperty("checkoutHibernated");
    expect(awake[0]).not.toHaveProperty("keepCheckoutAwake");
    const hibernated = project({ ...overlay, worktreeSnapshots: [{
      id: "s", backend: "codex", threadId: thread.id, worktreePath: "/home/dev/.pwragent/worktrees/a/repo", repositoryPath: "/repo",
      snapshotRef: "refs/codex/snapshots/s", snapshotCommit: "c", createdAt: 1, state: "hibernated", ignoredFilesExcluded: true,
    }] });
    expect(hibernated[0]?.checkoutHibernated).toBe(true);
    const keptAwake = project({ ...overlay, keepCheckoutAwake: true });
    expect(keptAwake[0]?.keepCheckoutAwake).toBe(true);
    const hashes = [awake, hibernated, keptAwake].map((threads) => serializeNavigationSnapshotForHash({ backend: "codex", threads }));
    expect(new Set(hashes).size).toBe(3);
  });

  it("projects the persisted monitor job suggestion override onto navigation", () => {
    const thread = appServerThread();
    const overlay: ThreadOverlayState = {
      backend: "codex",
      threadId: thread.id,
      executionMode: "default",
      extraLinkedDirectories: [],
      monitorJobSuggestionsEnabled: true,
    };

    const [materialized] = materializeNavigationThreads({
      firstSnapshot: false,
      overlayByThreadKey: { [`codex:${thread.id}`]: overlay },
      previousKnownThreadKeys: [],
      threads: [thread],
    });

    expect(materialized?.monitorJobSuggestionsEnabled).toBe(true);
  });

  it("keeps a local creator as the parent when the creator's own parent is on a peer", () => {
    // A peer's thread handed off to a local Claude thread, which then handed
    // off a sub-thread of its own. The peer's overlay is not local, so the
    // chain cannot be followed past the creator.
    const overlayByThreadKey: Record<string, ThreadOverlayState> = {
      "claude:creator": {
        backend: "claude",
        threadId: "creator",
        executionMode: "auto",
        extraLinkedDirectories: [],
        parentThreadId: "peer-root",
        parentThreadBackend: "codex",
        parentThreadInstanceId: "peer",
      },
      "claude:handoff": {
        backend: "claude",
        threadId: "handoff",
        executionMode: "auto",
        extraLinkedDirectories: [],
        parentThreadId: "creator",
        parentThreadBackend: "claude",
      },
    };

    const [creator, handoff] = materializeNavigationThreads({
      firstSnapshot: false,
      overlayByThreadKey,
      previousKnownThreadKeys: [],
      threads: [
        { ...appServerThread(), source: "claude", id: "creator" },
        { ...appServerThread(), source: "claude", id: "handoff" },
      ],
    });

    expect(creator).toMatchObject({
      parentThreadId: "peer-root",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "peer",
    });
    // Flattening to the peer's thread without its owner names a local
    // thread that does not exist, and the row falls out of every group.
    expect(handoff).toMatchObject({
      parentThreadId: "creator",
      parentThreadBackend: "claude",
    });
    expect(handoff?.parentThreadInstanceId).toBeUndefined();
  });

  it("names the ancestor's backend when a legacy overlay omitted its own", () => {
    const overlayByThreadKey: Record<string, ThreadOverlayState> = {
      "claude:creator": {
        backend: "claude",
        threadId: "creator",
        executionMode: "auto",
        extraLinkedDirectories: [],
        parentThreadId: "codex-root",
        parentThreadBackend: "codex",
      },
      // Written before overlays recorded the parent's backend.
      "claude:legacy": {
        backend: "claude",
        threadId: "legacy",
        executionMode: "auto",
        extraLinkedDirectories: [],
        parentThreadId: "creator",
      },
    };

    const [legacy] = materializeNavigationThreads({
      firstSnapshot: false,
      overlayByThreadKey,
      previousKnownThreadKeys: [],
      threads: [{ ...appServerThread(), source: "claude", id: "legacy" }],
    });

    expect(legacy).toMatchObject({
      parentThreadId: "codex-root",
      parentThreadBackend: "codex",
    });
  });

  it("never reads a local overlay for a parent that lives on a peer", () => {
    const overlayByThreadKey: Record<string, ThreadOverlayState> = {
      "codex:child": {
        backend: "codex",
        threadId: "child",
        executionMode: "default",
        extraLinkedDirectories: [],
        parentThreadId: "shared-id",
        parentThreadBackend: "codex",
        parentThreadInstanceId: "peer",
      },
      // A local thread that happens to share the peer parent's id.
      "codex:shared-id": {
        backend: "codex",
        threadId: "shared-id",
        executionMode: "default",
        extraLinkedDirectories: [],
        parentThreadId: "local-root",
        parentThreadBackend: "codex",
      },
    };

    const [child] = materializeNavigationThreads({
      firstSnapshot: false,
      overlayByThreadKey,
      previousKnownThreadKeys: [],
      threads: [{ ...appServerThread(), id: "child" }],
    });

    expect(child).toMatchObject({
      parentThreadId: "shared-id",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "peer",
    });
  });

  // Rule: a local directory without an explicit worktreePath is promoted to a
  // worktree only when it sits at a tool-managed worktree root, never when it
  // is a nested directory (such as a fixture repository) inside a worktree.
  it("keeps nested local directories inside tool-managed worktrees as local", () => {
    const segment = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,11}$/);
    fc.assert(fc.property(
      fc.constantFrom(".codex", ".pwragent"),
      segment,
      segment,
      fc.array(segment, { minLength: 1, maxLength: 4 }),
      (toolDir, hash, project, nested) => {
        const worktreeRoot = `/Users/dev/${toolDir}/worktrees/${hash}/${project}`;
        const nestedPath = `${worktreeRoot}/${nested.join("/")}`;

        const [normalizedRoot] = mergeThreadLinkedDirectories([{
          id: worktreeRoot, label: project, path: worktreeRoot, kind: "local",
        }]);
        expect(normalizedRoot).toMatchObject({ kind: "worktree", worktreePath: worktreeRoot });

        const [normalizedNested] = mergeThreadLinkedDirectories([{
          id: nestedPath, label: nested.at(-1)!, path: nestedPath, kind: "local",
        }]);
        expect(normalizedNested?.kind).toBe("local");
        expect(normalizedNested?.worktreePath).toBeUndefined();
      },
    ), { numRuns: 100 });
  });
});

function buildHash(pr: PrSummary): string {
  return serializeNavigationSnapshotForHash({
    backend: "codex",
    threads: [
      {
        source: "codex",
        id: "thread-pr-hover-card",
        title: "Keep PR hover metadata live",
        titleSource: "derived",
        linkedDirectories: [],
        prs: [pr],
        inbox: { inInbox: true, unread: false },
      } as NavigationThreadSummary,
    ],
  });
}

function pullRequest(overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number: 1381,
    org: "pwrdrvr",
    repo: "PwrAgent",
    title: "Show structured PR hover metadata",
    state: "pending",
    url: "https://github.com/pwrdrvr/PwrAgent/pull/1381",
    ...overrides,
  };
}

function appServerThread(): AppServerThreadSummary {
  return {
    source: "codex",
    id: "thread-token-miser-navigation",
    title: "Keep Token Miser state live",
    titleSource: "derived",
    linkedDirectories: [],
  };
}

function navigationThread(
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return {
    ...appServerThread(),
    inbox: { inInbox: true },
    ...overrides,
  };
}
