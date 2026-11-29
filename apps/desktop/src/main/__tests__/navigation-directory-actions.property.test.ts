import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type {
  ArchiveThreadRequest,
  ArchiveThreadResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import { NAVIGATION_LIVE_INDEX_RECONCILED_METHOD } from "@pwragent/shared/navigation-query-events";
import { navigationDirectoryMembershipRevision } from "@pwragent/owner-core/navigation-query-projection";

type OverlayStoreMock = {
  removed: string[];
  seen: Map<string, number>;
  removeDirectoryRegistration: (params: { directoryKey: string; worktreeKeys?: string[]; caseAliasKeys?: string[] }) => Promise<void>;
  markNavigationThreadsSeen: (entries: Array<{ backend: string; threadId: string; seenUpdatedAt: number }>) => number;
};

const mocks = vi.hoisted(() => ({
  loadIndex: vi.fn(),
  publish: vi.fn(),
  listeners: new Set<(event: AgentEvent) => void>(),
  store: undefined as OverlayStoreMock | undefined,
}));

vi.mock("../app-server/navigation-query-source", () => ({
  loadLocalNavigationQueryIndex: mocks.loadIndex,
  loadSidebarNavigationQueryIndex: mocks.loadIndex,
}));
vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => mocks.store,
}));
vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    publishLocalEvent: mocks.publish,
    onEvent: (listener: (event: AgentEvent) => void) => {
      mocks.listeners.add(listener);
      return () => { mocks.listeners.delete(listener); };
    },
  }),
}));

import {
  markLocalNavigationDirectorySeen,
  removeLocalNavigationDirectory,
} from "../app-server/navigation-directory-actions";

const TARGET_KEY = "directory:/eval/pr4384";
const OTHER_KEY = "directory:/pwrdrvr/PwrSuiteLab";
const SIBLING_KEY = "directory:/eval/pr4385";

type DirectoryActionKind = "archive" | "remove-empty" | "mark-seen";

type ConcurrentEventSpec =
  | { kind: "streaming-delta"; scope: "target" | "other" }
  | { kind: "turn-started"; scope: "target" | "other" }
  | { kind: "thread-status"; scope: "target" | "other" }
  | { kind: "thread-name"; scope: "target" | "other" }
  | { kind: "directory-pin"; scope: "target" | "other" }
  | { kind: "thread-pin"; scope: "target" | "other" }
  | { kind: "directory-seen"; scope: "target" | "other" }
  | { kind: "live-index-reconciled" }
  | { kind: "remote-thread-started" }
  | { kind: "remote-thread-archived" }
  | { kind: "other-directory-removed" }
  | { kind: "other-thread-started" }
  | { kind: "other-thread-archived" }
  | { kind: "other-thread-directories-updated" }
  | { kind: "target-thread-started" }
  | { kind: "target-thread-archived" }
  | { kind: "target-thread-directories-updated" }
  | { kind: "target-provider-refreshed" }
  | { kind: "target-directory-removed" };

type Scenario = {
  action: DirectoryActionKind;
  useDisplayedRevision: boolean;
  readLagsBehindMutation: boolean;
  injectOnPostArchiveRecheck: boolean;
  events: ConcurrentEventSpec[];
};

const eventSpecArbitrary: fc.Arbitrary<ConcurrentEventSpec> = fc.oneof(
  fc.record({ kind: fc.constant("streaming-delta" as const), scope: fc.constantFrom("target" as const, "other" as const) }),
  fc.record({ kind: fc.constant("turn-started" as const), scope: fc.constantFrom("target" as const, "other" as const) }),
  fc.record({ kind: fc.constant("thread-status" as const), scope: fc.constantFrom("target" as const, "other" as const) }),
  fc.record({ kind: fc.constant("thread-name" as const), scope: fc.constantFrom("target" as const, "other" as const) }),
  fc.record({ kind: fc.constant("directory-pin" as const), scope: fc.constantFrom("target" as const, "other" as const) }),
  fc.record({ kind: fc.constant("thread-pin" as const), scope: fc.constantFrom("target" as const, "other" as const) }),
  fc.record({ kind: fc.constant("directory-seen" as const), scope: fc.constantFrom("target" as const, "other" as const) }),
  fc.constant({ kind: "live-index-reconciled" as const }),
  fc.constant({ kind: "remote-thread-started" as const }),
  fc.constant({ kind: "remote-thread-archived" as const }),
  fc.constant({ kind: "other-directory-removed" as const }),
  fc.constant({ kind: "other-thread-started" as const }),
  fc.constant({ kind: "other-thread-archived" as const }),
  fc.constant({ kind: "other-thread-directories-updated" as const }),
  fc.constant({ kind: "target-thread-started" as const }),
  fc.constant({ kind: "target-thread-archived" as const }),
  fc.constant({ kind: "target-thread-directories-updated" as const }),
  fc.constant({ kind: "target-provider-refreshed" as const }),
  fc.constant({ kind: "target-directory-removed" as const }),
);

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc.record({
  action: fc.constantFrom("archive" as const, "remove-empty" as const, "mark-seen" as const),
  useDisplayedRevision: fc.boolean(),
  readLagsBehindMutation: fc.boolean(),
  injectOnPostArchiveRecheck: fc.boolean(),
  events: fc.array(eventSpecArbitrary, { minLength: 1, maxLength: 5, size: "max" }),
});

function makeThread(id: string, updatedAt = 10): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: id,
    titleSource: "derived",
    linkedDirectories: [],
    inbox: { inInbox: true },
    updatedAt,
  };
}

function makeDirectory(key: string, label: string, path: string, threadKeys: string[]): NavigationDirectorySummary {
  return { key, kind: "directory", label, path, threadKeys, needsAttentionCount: threadKeys.length };
}

function emitEvent(event: AgentEvent): void {
  for (const listener of [...mocks.listeners]) {
    listener(event);
  }
}

async function replay(scenario: Scenario): Promise<void> {
  mocks.listeners.clear();
  mocks.publish.mockReset();

  const removed: string[] = [];
  const seen = new Map<string, number>();
  mocks.store = {
    removed,
    seen,
    async removeDirectoryRegistration({ directoryKey }) {
      removed.push(directoryKey);
    },
    markNavigationThreadsSeen(entries) {
      let changed = 0;
      for (const entry of entries) {
        const key = `${entry.backend}:${entry.threadId}`;
        if ((seen.get(key) ?? 0) < entry.seenUpdatedAt) {
          seen.set(key, entry.seenUpdatedAt);
          changed += 1;
        }
      }
      return changed;
    },
  };

  // Initial owner state before the action starts.
  const threadsById = new Map<string, NavigationThreadSummary>();
  const dirMembers = new Map<string, Set<string>>([
    [TARGET_KEY, new Set()],
    [OTHER_KEY, new Set(["codex:other-1"])],
    [SIBLING_KEY, new Set(["codex:sibling-1"])],
  ]);
  threadsById.set("other-1", makeThread("other-1", 10));
  threadsById.set("sibling-1", makeThread("sibling-1", 10));

  if (scenario.action !== "remove-empty") {
    threadsById.set("target-1", makeThread("target-1", 10));
    dirMembers.get(TARGET_KEY)!.add("codex:target-1");
  }

  const initialTargetKeys = new Set(dirMembers.get(TARGET_KEY)!);
  const displayedMembershipRevision = scenario.useDisplayedRevision
    ? navigationDirectoryMembershipRevision(TARGET_KEY, initialTargetKeys)
    : undefined;

  const buildSnapshot = () => {
    const directories: NavigationDirectorySummary[] = [];
    for (const [dirKey, members] of dirMembers.entries()) {
      const path = dirKey.replace(/^directory:/, "");
      const label = path.split("/").at(-1) ?? path;
      directories.push(makeDirectory(dirKey, label, path, [...members]));
    }
    return {
      threads: [...threadsById.values()].map((thread) => ({ ...thread })),
      directories,
      coverage: { state: "complete" as const },
    };
  };

  let targetMutated = false;
  let targetThreadStarted = false;
  let targetDirectoryRemoved = false;
  let postArchivePhase = false;
  let injectedOnce = false;
  let nextNewId = 1;

  const applyEvent = (spec: ConcurrentEventSpec): AgentEvent | undefined => {
    switch (spec.kind) {
      case "streaming-delta": {
        const threadId = spec.scope === "target" && initialTargetKeys.size > 0 ? "target-1" : "other-1";
        return { backend: "codex", notification: { method: "item/agentMessage/delta", params: { threadId, itemId: "i1", delta: "hi" } } };
      }
      case "turn-started": {
        const threadId = spec.scope === "target" && initialTargetKeys.size > 0 ? "target-1" : "other-1";
        return { backend: "codex", notification: { method: "turn/started", params: { threadId, turn: { id: "turn-1" } } } };
      }
      case "thread-status": {
        const threadId = spec.scope === "target" && initialTargetKeys.size > 0 ? "target-1" : "other-1";
        return { backend: "codex", notification: { method: "thread/status/changed", params: { threadId, status: { type: "active" } } } };
      }
      case "thread-name": {
        const threadId = spec.scope === "target" && initialTargetKeys.size > 0 ? "target-1" : "other-1";
        return { backend: "codex", notification: { method: "thread/name/updated", params: { threadId, title: "Updated" } } };
      }
      case "directory-pin":
        return { backend: "codex", notification: { method: "directory/pin/removed", params: { directoryKey: spec.scope === "target" ? TARGET_KEY : OTHER_KEY } } };
      case "thread-pin": {
        const threadId = spec.scope === "target" && initialTargetKeys.size > 0 ? "target-1" : "other-1";
        return { backend: "codex", notification: { method: "thread/pin/added", params: { threadId, pinnedRank: "1024" } } };
      }
      case "directory-seen":
        return { backend: "codex", notification: { method: "navigation/directory/seen", params: { directoryKey: spec.scope === "target" ? TARGET_KEY : OTHER_KEY, changedCount: 1 } } };
      case "live-index-reconciled":
        return { backend: "codex", notification: { method: "navigation/invalidated", params: { sourceMethod: NAVIGATION_LIVE_INDEX_RECONCILED_METHOD } } };
      case "remote-thread-started":
        return {
          backend: "codex",
          federationTarget: { scope: "remote", instanceId: "peer-1" },
          notification: { method: "thread/started", params: { thread: { id: "remote-new" } } },
        };
      case "remote-thread-archived":
        return {
          backend: "codex",
          federationTarget: { scope: "remote", instanceId: "peer-1" },
          notification: { method: "thread/archived", params: { threadId: "remote-1" } },
        };
      case "other-directory-removed":
        dirMembers.delete(SIBLING_KEY);
        return { backend: "codex", notification: { method: "navigation/directory/removed", params: { directoryKey: SIBLING_KEY } } };
      case "other-thread-started": {
        const id = `other-new-${nextNewId++}`;
        threadsById.set(id, makeThread(id, 20));
        const members = dirMembers.get(OTHER_KEY) ?? new Set<string>();
        members.add(`codex:${id}`);
        dirMembers.set(OTHER_KEY, members);
        return { backend: "codex", notification: { method: "thread/started", params: { thread: { id } } } };
      }
      case "other-thread-archived": {
        if (!threadsById.has("other-1")) return undefined;
        threadsById.delete("other-1");
        dirMembers.get(OTHER_KEY)?.delete("codex:other-1");
        return { backend: "codex", notification: { method: "thread/archived", params: { threadId: "other-1" } } };
      }
      case "other-thread-directories-updated":
        return { backend: "codex", notification: { method: "navigation/threadDirectories/updated", params: { reason: "selected-thread", threadIds: ["other-1"] } } };
      case "target-thread-started": {
        const id = `target-new-${nextNewId++}`;
        threadsById.set(id, makeThread(id, 20));
        const members = dirMembers.get(TARGET_KEY) ?? new Set<string>();
        members.add(`codex:${id}`);
        dirMembers.set(TARGET_KEY, members);
        targetMutated = true;
        targetThreadStarted = true;
        return { backend: "codex", notification: { method: "thread/started", params: { thread: { id } } } };
      }
      case "target-thread-archived": {
        if (!threadsById.has("target-1")) return undefined;
        threadsById.delete("target-1");
        dirMembers.get(TARGET_KEY)?.delete("codex:target-1");
        targetMutated = true;
        return { backend: "codex", notification: { method: "thread/archived", params: { threadId: "target-1" } } };
      }
      case "target-thread-directories-updated": {
        const id = `target-linked-${nextNewId++}`;
        threadsById.set(id, makeThread(id, 20));
        const members = dirMembers.get(TARGET_KEY) ?? new Set<string>();
        members.add(`codex:${id}`);
        dirMembers.set(TARGET_KEY, members);
        targetMutated = true;
        targetThreadStarted = true;
        return { backend: "codex", notification: { method: "navigation/threadDirectories/updated", params: { reason: "selected-thread", threadIds: ["other-1", id] } } };
      }
      case "target-provider-refreshed": {
        const id = `target-refreshed-${nextNewId++}`;
        threadsById.set(id, makeThread(id, 20));
        const members = dirMembers.get(TARGET_KEY) ?? new Set<string>();
        members.add(`codex:${id}`);
        dirMembers.set(TARGET_KEY, members);
        targetMutated = true;
        targetThreadStarted = true;
        return { backend: "codex", notification: { method: "navigation/providerThreads/refreshed", params: { backend: "codex", failedProviders: 0 } } };
      }
      case "target-directory-removed":
        // A directory registration is only removed once empty.
        if ((dirMembers.get(TARGET_KEY)?.size ?? 0) > 0) return undefined;
        dirMembers.delete(TARGET_KEY);
        targetMutated = true;
        targetDirectoryRemoved = true;
        return { backend: "codex", notification: { method: "navigation/directory/removed", params: { directoryKey: TARGET_KEY } } };
    }
  };

  mocks.loadIndex.mockReset().mockImplementation(async () => {
    const before = buildSnapshot();
    const shouldInjectNow = scenario.action === "archive" && scenario.injectOnPostArchiveRecheck
      ? postArchivePhase
      : true;
    if (shouldInjectNow && !injectedOnce) {
      injectedOnce = true;
      for (const spec of scenario.events) {
        const event = applyEvent(spec);
        if (event) emitEvent(event);
      }
    }
    return scenario.readLagsBehindMutation ? before : buildSnapshot();
  });

  const archivedCalls: ArchiveThreadRequest[] = [];
  const archiveThread = async (req: ArchiveThreadRequest): Promise<ArchiveThreadResponse> => {
    archivedCalls.push(req);
    const backend = req.backend ?? "codex";
    threadsById.delete(req.threadId);
    dirMembers.get(TARGET_KEY)?.delete(`${backend}:${req.threadId}`);
    emitEvent({ backend, notification: { method: "thread/archived", params: { threadId: req.threadId } } });
    postArchivePhase = true;
    return { backend, threadId: req.threadId, archivedAt: 1, cleanup: [] };
  };

  let error: unknown;
  try {
    if (scenario.action === "archive") {
      await removeLocalNavigationDirectory(
        {
          directoryKey: TARGET_KEY,
          archiveThreads: true,
          ...(displayedMembershipRevision !== undefined ? { displayedMembershipRevision } : {}),
        },
        archiveThread,
      );
    } else if (scenario.action === "remove-empty") {
      await removeLocalNavigationDirectory({ directoryKey: TARGET_KEY });
    } else {
      await markLocalNavigationDirectorySeen({
        directoryKey: TARGET_KEY,
        ...(displayedMembershipRevision !== undefined ? { displayedMembershipRevision } : {}),
      });
    }
  } catch (caught) {
    error = caught;
  }

  expect(mocks.listeners.size).toBe(0);

  if (!targetMutated) {
    // Promise: unrelated owner activity MUST NOT abort the directory action.
    expect(error).toBeUndefined();
    if (scenario.action === "archive") {
      expect(archivedCalls).toEqual([{ backend: "codex", threadId: "target-1" }]);
      expect(removed).toEqual([TARGET_KEY]);
    } else if (scenario.action === "remove-empty") {
      expect(removed).toEqual([TARGET_KEY]);
    } else {
      expect(seen.get("codex:target-1")).toBe(10);
      expect(seen.has("codex:other-1")).toBe(false);
    }
    return;
  }

  // Target membership actually mutated during the read.
  if (scenario.action === "remove-empty") {
    if (targetThreadStarted) {
      // Safety: never remove a directory that gained a thread during the check.
      expect(error).toBeInstanceOf(Error);
      expect(removed).toEqual([]);
    }
    return;
  }

  if (scenario.action === "archive") {
    if (scenario.injectOnPostArchiveRecheck) {
      // Target thread was already archived before post-archive events fired.
      expect(archivedCalls).toEqual([{ backend: "codex", threadId: "target-1" }]);
      if (targetThreadStarted) {
        // Safety: never remove a directory that gained a new thread after archiving.
        expect(error).toBeInstanceOf(Error);
        expect(removed).toEqual([]);
      }
      return;
    }
    // Safety: when displayedMembershipRevision is checked (or target was removed/mutated),
    // never archive an unexpected set of threads when membership changed.
    if (scenario.useDisplayedRevision || targetDirectoryRemoved || targetThreadStarted) {
      expect(error).toBeInstanceOf(Error);
      expect(archivedCalls).toEqual([]);
      expect(removed).toEqual([]);
    }
    return;
  }

  // mark-seen: when displayedMembershipRevision is checked (or target was removed/gained a thread),
  // never commit seen watermarks against changed membership.
  if (scenario.useDisplayedRevision || targetDirectoryRemoved || targetThreadStarted) {
    expect(error).toBeInstanceOf(Error);
    expect(seen.size).toBe(0);
  }
}

afterEach(() => {
  mocks.listeners.clear();
});

// Pinned regression: active turn/streaming in an unrelated project (e.g. PwrSuiteLab)
// must not abort archiving another project on the same owner.
it("archives a project while an unrelated project streams turn events", () => replay({
  action: "archive",
  useDisplayedRevision: true,
  readLagsBehindMutation: false,
  injectOnPostArchiveRecheck: false,
  events: [
    { kind: "turn-started", scope: "other" },
    { kind: "streaming-delta", scope: "other" },
    { kind: "thread-status", scope: "other" },
  ],
}));

// Pinned regression: unrelated turn/streaming activity during the post-archive
// empty-directory recheck must not leave the archived project behind.
it("completes post-archive directory removal during unrelated streaming activity", () => replay({
  action: "archive",
  useDisplayedRevision: true,
  readLagsBehindMutation: false,
  injectOnPostArchiveRecheck: true,
  events: [{ kind: "streaming-delta", scope: "other" }],
}));

// Pinned regression: non-membership metadata events (pins, seen, reconciled)
// must not abort archiving, removing, or marking a directory read.
it("ignores non-membership metadata events during directory archive", () => replay({
  action: "archive",
  useDisplayedRevision: false,
  readLagsBehindMutation: false,
  injectOnPostArchiveRecheck: false,
  events: [
    { kind: "thread-pin", scope: "target" },
    { kind: "directory-pin", scope: "other" },
    { kind: "directory-seen", scope: "other" },
    { kind: "live-index-reconciled" },
  ],
}));

// Pinned regression: remote federation events never change local owner membership.
it("ignores remote federation membership events during local directory actions", async () => {
  await replay({
    action: "archive",
    useDisplayedRevision: true,
    readLagsBehindMutation: false,
    injectOnPostArchiveRecheck: false,
    events: [{ kind: "remote-thread-started" }, { kind: "remote-thread-archived" }],
  });
  await replay({
    action: "mark-seen",
    useDisplayedRevision: true,
    readLagsBehindMutation: false,
    injectOnPostArchiveRecheck: false,
    events: [{ kind: "remote-thread-started" }, { kind: "remote-thread-archived" }],
  });
});

// Pinned regression: membership changes in OTHER directories (batch archiving siblings
// or starting/archiving threads in another project) must not abort archiving target.
it("archives a project while unrelated projects start, archive, or remove threads", () => replay({
  action: "archive",
  useDisplayedRevision: true,
  readLagsBehindMutation: false,
  injectOnPostArchiveRecheck: false,
  events: [
    { kind: "other-directory-removed" },
    { kind: "other-thread-archived" },
    { kind: "other-thread-started" },
    { kind: "other-thread-directories-updated" },
  ],
}));

// Pinned safety case: a new thread starting in the TARGET project during a lagging read
// must still reject archiving or removing the target project.
it("rejects archiving or removing a project when a new thread starts in it during a lagging read", async () => {
  await replay({
    action: "archive",
    useDisplayedRevision: true,
    readLagsBehindMutation: true,
    injectOnPostArchiveRecheck: false,
    events: [{ kind: "target-thread-started" }],
  });
  await replay({
    action: "remove-empty",
    useDisplayedRevision: false,
    readLagsBehindMutation: true,
    injectOnPostArchiveRecheck: false,
    events: [{ kind: "target-thread-started" }],
  });
  await replay({
    action: "archive",
    useDisplayedRevision: true,
    readLagsBehindMutation: true,
    injectOnPostArchiveRecheck: true,
    events: [{ kind: "target-thread-started" }],
  });
});

// Pinned safety case: without displayedMembershipRevision, multi-thread (params.threadIds)
// and unscoped (no thread IDs) membership events that land before the first read completes
// must still reject archiving and mark-seen rather than retrying past baselineKeys.
it("rejects unscoped and multi-thread target mutations without displayedMembershipRevision on a non-lagging read", async () => {
  await replay({
    action: "archive",
    useDisplayedRevision: false,
    readLagsBehindMutation: false,
    injectOnPostArchiveRecheck: false,
    events: [{ kind: "target-thread-directories-updated" }],
  });
  await replay({
    action: "archive",
    useDisplayedRevision: false,
    readLagsBehindMutation: false,
    injectOnPostArchiveRecheck: false,
    events: [{ kind: "target-provider-refreshed" }],
  });
  await replay({
    action: "mark-seen",
    useDisplayedRevision: false,
    readLagsBehindMutation: false,
    injectOnPostArchiveRecheck: false,
    events: [{ kind: "target-thread-directories-updated" }],
  });
  await replay({
    action: "mark-seen",
    useDisplayedRevision: false,
    readLagsBehindMutation: false,
    injectOnPostArchiveRecheck: false,
    events: [{ kind: "target-provider-refreshed" }],
  });
});

it("archives, removes, and marks a directory read regardless of unrelated owner activity while guarding real target mutations", async () => {
  await fc.assert(fc.asyncProperty(scenarioArbitrary, replay), {
    numRuns: Number(process.env.MBT_RUNS ?? 25),
  });
});
