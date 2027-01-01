import { buildThreadComposerScopeKey } from "../../features/composer/useComposerDraftStore";
import { navigationQueryFixture } from "../../test/navigation-query-fixture";
import { threadSummaryIdentityKey } from "../federated-thread-events";
import "@testing-library/jest-dom/vitest";
import { act, render, renderHook, screen, waitFor } from "../../test/phase-probes";
import { StrictMode } from "react";
import { DirectoriesList } from "../../features/navigation/DirectoriesList";
import { buildPullRequestStatusKey } from "@pwragent/shared/contracts/navigation";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { shortenDerivedThreadTitle } from "@pwragent/shared/thread-titles";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerThreadTitleSource,
  HandoffThreadWorkspaceResponse,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopProviderModelDefaults } from "@pwragent/shared/contracts/settings";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type {
  NavigationLaunchpadDefaults,
  NavigationLaunchpadDraft,
  NavigationSnapshot,
  NavigationThreadSummary,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type { NavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import { useMemo } from "react";
import { useComposerDraftStore } from "../../features/composer/useComposerDraftStore";
import { useComposerProjectFolders } from "../../features/composer/useComposerProjectFolders";
import { getLaunchpadComposerDestination } from "../../features/composer/launchpad-composer-handoff";
import { buildLaunchpadComposerScopeKey, getLaunchpadScopeStorageKey } from "../../features/composer/launchpad-composer-scope";
import { navigationOwnerApiFixture, type NavigationOwnerFixtureApi as DesktopApi } from "../../test/navigation-owner-api-fixture";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  beginNativeDragInteraction,
  endNativeDragInteraction,
} from "../native-drag-interaction";
import { useThreadNavigation as useRealThreadNavigation } from "../useThreadNavigation";
import { LANDED_START_COLLECTION_GRACE_MS } from "../../features/navigation/pending-thread-starts";
import { useThreadQueuedMessageIndicators } from "../useThreadQueuedMessageIndicators";
import type { ThreadActionErrorKind } from "../../features/notifications/thread-action-error-notice";
function useThreadNavigation(api?: DesktopApi, options?: Parameters<typeof useRealThreadNavigation>[1]) {
  const localStore = useComposerDraftStore();
  const composerDraftStore = options?.composerDraftStore ?? localStore;
  const ownerApi = useMemo(() => api ? navigationOwnerApiFixture(api, (launchpads) => {
    for (const launchpad of launchpads) {
      // Where main's draft index keeps it: a peer's draft names its owner.
      const scope = buildLaunchpadComposerScopeKey(launchpad.directoryKey);
      if (!composerDraftStore.get(scope)) composerDraftStore.set(scope, { draft: launchpad.prompt,
        imageAttachments: launchpad.imageAttachments ?? [], fileAttachments: launchpad.fileAttachments ?? [], skillTokens: [] });
    }
  }) : undefined, [api, composerDraftStore]);
  return useRealThreadNavigation(ownerApi, { ...options, composerDraftStore });
}

function actionDetailApi(...threads: NavigationThreadSummary[]): Pick<DesktopApi, "getNavigationSelectedDetail"> {
  return { getNavigationSelectedDetail: vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) => {
    const thread = threads.find((candidate) => candidate.id === request.ref.threadId && candidate.source === request.ref.backend);
    return { protocol: 2, ref: request.ref, revision: "fixture-detail", readiness: "ready", identity: thread ? "present" : "unresolved", thread,
      ...(request.includeWorkspaceConfiguration ? { workspaceDirectories: thread?.linkedDirectories.map((directory) => ({
        key: directory.id, label: directory.label, path: directory.path,
      })) ?? [] } : {}) };
  }) };
}

/**
 * Create / rename / archive failures leave the hook through
 * `onThreadActionError` instead of a returned string — they render as
 * durable toasts now, not as a static slot in the sidebar. The hook
 * republishes the slot on every change, including the clear that each new
 * attempt performs, so the LAST call for a kind is the current state.
 */
function latestThreadActionError(
  onThreadActionError: ReturnType<typeof vi.fn>,
  kind: ThreadActionErrorKind,
): string | undefined {
  const calls = onThreadActionError.mock.calls.filter(
    ([event]) => event?.kind === kind,
  );
  return calls.at(-1)?.[0]?.message;
}

/**
 * One ACP thread whose title provenance the caller chooses. The rename path
 * only reveals what it recorded when the row starts as something other than
 * the source under test, so these deliberately start at `fallback`.
 */
function acpTitleSnapshot(
  title: string,
  titleSource: AppServerThreadTitleSource,
  updatedAt: number,
): NavigationSnapshot {
  return {
    backend: "all",
    fetchedAt: updatedAt,
    unchanged: false,
    inboxThreadKeys: ["acp:kimi:thread-1"],
    threads: [
      {
        id: "thread-1",
        title,
        titleSource,
        source: "acp:kimi",
        linkedDirectories: [],
        inbox: { inInbox: true, reason: "new-thread" },
        updatedAt,
      },
    ],
    directories: [],
    launchpadDefaults: {
      backend: "codex",
      executionMode: "default",
    },
  };
}

function acpFallbackTitleSnapshot(
  title: string,
  updatedAt: number,
): NavigationSnapshot {
  return acpTitleSnapshot(title, "fallback", updatedAt);
}

function acpDerivedTitleSnapshot(
  title: string,
  updatedAt: number,
): NavigationSnapshot {
  return acpTitleSnapshot(title, "derived", updatedAt);
}

describe("useThreadNavigation", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });

  afterEach(() => {
    endNativeDragInteraction();
    delete (window as unknown as {
      __pwragentNavigationPreferences?: unknown;
    }).__pwragentNavigationPreferences;
    delete (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget;
    delete (window as unknown as {
      __pwragentFederationLabel?: unknown;
    }).__pwragentFederationLabel;
    vi.restoreAllMocks();
  });

  it("does not synchronously access browser storage during navigation startup", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const removeItem = vi.spyOn(Storage.prototype, "removeItem");
    const snapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      providerRefresh: { state: "checking" },
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => snapshot),
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });

    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
  });

  it("gates workspace actions until selected detail reflects a committed handoff", async () => {
    const thread: NavigationThreadSummary = {
      id: "thread-handoff",
      title: "Handoff thread",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [{ id: "repo", kind: "local", label: "Repo", path: "/repo" }],
      inbox: { inInbox: true, reason: "new-thread" },
      updatedAt: 1,
    };
    const snapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: ["codex:thread-handoff"],
      threads: [thread],
      directories: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    };
    let blockRefresh = false;
    let releaseRefresh: () => void = () => undefined;
    let signalRefresh: () => void = () => undefined;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    const refreshStarted = new Promise<void>((resolve) => { signalRefresh = resolve; });
    let blockDetail = false;
    let releaseDetail: () => void = () => undefined;
    let signalDetail: () => void = () => undefined;
    const detailGate = new Promise<void>((resolve) => { releaseDetail = resolve; });
    const detailStarted = new Promise<void>((resolve) => { signalDetail = resolve; });
    const getNavigationQueryPage: NonNullable<DesktopApi["getNavigationQueryPage"]> = async (request) => {
      if (blockRefresh) {
        signalRefresh();
        await refreshGate;
      }
      return { ...navigationQueryFixture(request, snapshot), coverage: { state: "complete" } };
    };
    const response: HandoffThreadWorkspaceResponse = {
      backend: "codex",
      threadId: thread.id,
      direction: "local-to-worktree",
      strategy: "detached-changes",
      workMode: "worktree",
      repositoryPath: "/repo",
      targetPath: "/worktree",
      linkedDirectory: {
        id: "worktree", kind: "worktree", label: "Worktree", path: "/repo", worktreePath: "/worktree",
      },
      warnings: [],
      completedAt: 2,
    };
    let detailThread = thread;
    const handoffThreadWorkspace = vi.fn<NonNullable<DesktopApi["handoffThreadWorkspace"]>>(async () => {
      detailThread = { ...thread, linkedDirectories: [response.linkedDirectory] };
      blockDetail = true;
      return response;
    });
    const getNavigationSelectedDetail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) => {
      if (blockDetail) {
        signalDetail();
        await detailGate;
      }
      return {
        protocol: 2, ref: request.ref, revision: detailThread.linkedDirectories[0]?.id ?? "none",
        readiness: "ready", identity: "present", thread: detailThread,
        workspaceDirectories: [],
      };
    });
    const desktopApi: DesktopApi = {
      readPopulation: async () => snapshot,
      getNavigationQueryPage,
      getNavigationSelectedDetail,
      handoffThreadWorkspace,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(1));
    act(() => result.current.selectThread(result.current.threads[0]!));
    await waitFor(() => expect(result.current.selectedThreadConfigurationReady).toBe(true));

    blockRefresh = true;
    let handoffSettled = false;
    let handoffPromise: Promise<void> | undefined;
    try {
      await act(async () => {
        handoffPromise = result.current.handoffThreadWorkspace(thread, {
          direction: "local-to-worktree",
        }).then(() => { handoffSettled = true; });
        await refreshStarted;
        await detailStarted;
        await handoffPromise;
      });
      expect(handoffSettled).toBe(true);
      expect(handoffThreadWorkspace).toHaveBeenCalledOnce();
      await waitFor(() => expect(result.current.selectedWorkspaceHandoffPending).toBe(true));
      expect(result.current.selectedThreadConfigurationReady).toBe(false);
      // The thread's detail is still loaded: only the handoff is pending, so
      // the composer keeps drawing its configuration-bound controls.
      expect(result.current.selectedThreadDetailReady).toBe(true);
      expect(result.current.selectedThread?.linkedDirectories[0]?.path).toBe("/repo");
      await act(async () => { releaseDetail(); });
      await waitFor(() => expect(result.current.selectedWorkspaceHandoffPending).toBe(false));
      expect(result.current.selectedThreadConfigurationReady).toBe(true);
      expect(result.current.selectedThread?.linkedDirectories[0]?.worktreePath).toBe("/worktree");
    } finally {
      await act(async () => {
        releaseDetail();
        releaseRefresh();
        await handoffPromise;
      });
    }
  });

  it("restores a local launchpad by its history key when its checkout has no project row", async () => {
    const directoryKey = "directory:/worktrees/topic";
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const launchpad = { ...defaults, directoryKey, directoryKind: "directory" as const,
      directoryLabel: "topic", directoryPath: "/worktrees/topic", workMode: "local" as const,
      createdAt: 1, updatedAt: 1 };
    const api: DesktopApi = {
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: [], threads: [], directories: [], launchpadDefaults: defaults }),
      getNavigationLaunchpadConfig: async (request) => ({ protocol: 2, revision: "config",
        directoryKey: request.directoryKey, defaults, launchpad: request.directoryKey === directoryKey ? launchpad : undefined }),
    };
    const { result } = renderHook(() => {
      const draftStore = useComposerDraftStore();
      const navigation = useThreadNavigation(api, { composerDraftStore: draftStore });
      return { draftStore, navigation };
    });
    act(() => {
      result.current.draftStore.set(buildLaunchpadComposerScopeKey(directoryKey), { draft: "Unsent worktree draft",
        imageAttachments: [], fileAttachments: [], skillTokens: [] });
      result.current.navigation.selectDirectoryLaunchpad(directoryKey);
    });
    await waitFor(() => expect(result.current.navigation.selectedLaunchpad).toMatchObject({ directoryKey,
      directoryPath: "/worktrees/topic", prompt: "Unsent worktree draft" }));
    expect(result.current.navigation.directories).toHaveLength(0);
  });

  it("exposes a failed launchpad configuration read and reloads the selected project", async () => {
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const projects = ["first", "second"].map((name) => ({
      key: `directory:/repo/${name}`, kind: "directory" as const, label: name, path: `/repo/${name}`,
      threadKeys: [], needsAttentionCount: 0,
      launchpad: { ...defaults, directoryKey: `directory:/repo/${name}`, directoryKind: "directory" as const,
        directoryLabel: name, directoryPath: `/repo/${name}`, prompt: "", workMode: "local" as const,
        createdAt: 1, updatedAt: 1 },
    }));
    let firstReads = 0;
    const read = vi.fn<NonNullable<DesktopApi["getNavigationLaunchpadConfig"]>>(async (request) => {
      if (request.directoryKey === projects[0]!.key && ++firstReads === 2) throw new Error("Navigation read cancelled");
      const project = projects.find((candidate) => candidate.key === request.directoryKey);
      return { protocol: 2, revision: "config", directoryKey: request.directoryKey, defaults, launchpad: project?.launchpad };
    });
    const api: DesktopApi = {
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: [], threads: [], directories: projects, launchpadDefaults: defaults }),
      getNavigationLaunchpadConfig: read,
    };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(result.current.directories).toHaveLength(2));
    act(() => result.current.selectDirectoryLaunchpad(projects[0]!.key));
    await waitFor(() => expect(result.current.selectedLaunchpadConfigurationReady).toBe(true));
    act(() => result.current.selectDirectoryLaunchpad(projects[1]!.key));
    await waitFor(() => expect(result.current.selectedLaunchpadConfigurationReady).toBe(true));
    act(() => result.current.selectDirectoryLaunchpad(projects[0]!.key));
    await waitFor(() => expect(result.current.selectedLaunchpadConfigurationError).toBe("Navigation read cancelled"));
    expect(result.current.selectedLaunchpadConfigurationReady).toBe(false);
    await act(async () => result.current.refreshSelectedLaunchpadConfiguration());
    expect(result.current.selectedLaunchpadConfigurationReady).toBe(true);
    expect(result.current.selectedLaunchpadConfigurationError).toBeUndefined();
    expect(read.mock.calls.at(-1)?.[0].directoryKey).toBe(projects[0]!.key);
  });

  it.each(["inbox", "directories"] as const)("loads navigation before a visible window gains focus (%s)", async (browseMode) => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    (window as unknown as { __pwragentNavigationPreferences: { browseMode: string } })
      .__pwragentNavigationPreferences = { browseMode };
    const snapshot = acpTitleSnapshot("Background startup", "explicit", 1);
    snapshot.directories = [{
      key: "directory:/fixture/project", kind: "directory", label: "Fixture project",
      path: "/fixture/project", threadKeys: [], needsAttentionCount: 0,
    }];
    const getNavigationLaunchpadConfig = vi.fn<NonNullable<DesktopApi["getNavigationLaunchpadConfig"]>>(async () => ({
      protocol: 2, revision: "startup-config", defaults: snapshot.launchpadDefaults,
    }));
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => snapshot),
      getNavigationLaunchpadConfig,
      ...actionDetailApi({ ...snapshot.threads[0]!, model: "owner-model" }),
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
      expect(result.current.directories[0]?.label).toBe("Fixture project");
      if (browseMode === "inbox") {
        expect(result.current.threads[0]?.title).toBe("Background startup");
        expect(result.current.selectedThreadConfigurationReady).toBe(true);
        expect(result.current.selectedThread?.model).toBe("owner-model");
      }
    });
    expect(getNavigationLaunchpadConfig).toHaveBeenCalled();
    expect(document.hasFocus()).toBe(false);
  });

  function createDeferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
  } {
    let resolve: (value: T) => void = () => undefined;
    let reject: (error: unknown) => void = () => undefined;
    const promise = new Promise<T>((promiseResolve, promiseReject) => {
      resolve = promiseResolve;
      reject = promiseReject;
    });

    return { promise, resolve, reject };
  }

  it("rejects a pre-move navigation page after the owner accepts a dropped pin rank", async () => {
    const buildSnapshot = (title: string): NavigationSnapshot => ({
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title,
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          inbox: { inInbox: true },
          updatedAt: 1,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    });
    const deferredDelta = createDeferred<
      Awaited<
        ReturnType<NonNullable<DesktopApi["readPopulationTransport"]>>
      >
    >();
    const readPopulation = vi.fn(async () => buildSnapshot("Initial"));
    const readPopulationTransport = vi
      .fn<NonNullable<DesktopApi["readPopulationTransport"]>>()
      .mockResolvedValueOnce({
        kind: "full",
        revision: "revision-1",
        snapshot: buildSnapshot("Initial"),
      })
      .mockReturnValueOnce(deferredDelta.promise);
    const reorderThreadPins = vi.fn<
      NonNullable<DesktopApi["reorderThreadPins"]>
    >(async () => ({
      pinnedRanks: { "codex:thread-1": "1024" },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      readPopulationTransport,
      onAgentEvent: () => () => undefined,
      reorderThreadPins,
    };
    // One lens page. This owner serves every read after the move from its
    // cached pre-move population, which never learns the accepted rank. With
    // the Pinned group's second page, the fence's post-move re-read lands
    // before the final assertion and reports that stale owner state; a real
    // owner answers it with the rank. The guard under test, rejecting the
    // pre-move page during the drag, does not depend on the lens shape.
    const { result } = renderHook(() => useThreadNavigation(desktopApi, { pinnedThreadsOnTop: false }));

    await waitFor(() => {
      expect(result.current.threads[0]?.title).toBe("Initial");
    });

    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refresh();
    });
    await waitFor(() => {
      expect(readPopulationTransport).toHaveBeenCalledTimes(2);
    });

    beginNativeDragInteraction();
    await act(async () => {
      await result.current.reorderThreadPins([], { key: "codex:thread-1", direction: "up" });
    });
    expect(result.current.threads[0]?.pinnedRank).toBe("1024");

    act(() => {
      deferredDelta.resolve({
        kind: "delta",
        baseRevision: "revision-1",
        revision: "revision-2",
        fetchedAt: 2,
        removedThreadKeys: [],
        upsertedThreads: buildSnapshot("Updated during drag").threads,
        removedDirectoryKeys: [],
        upsertedDirectories: [],
      });
    });
    await Promise.resolve();
    expect(result.current.threads[0]?.title).toBe("Initial");
    expect(result.current.threads[0]?.pinnedRank).toBe("1024");

    await act(async () => {
      endNativeDragInteraction();
      await refresh;
    });
    expect(result.current.threads[0]).toMatchObject({
      title: "Initial",
      pinnedRank: "1024",
    });
    expect(readPopulation).not.toHaveBeenCalled();
  });

  it("does not let a late launchpad update replace a directory label with its internal key", async () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgnt";
    const defaults: NavigationLaunchpadDefaults = {
      backend: "codex",
      executionMode: "default",
    };
    const malformedLaunchpad: NavigationLaunchpadDraft = {
      directoryKey,
      directoryKind: "directory",
      directoryLabel: directoryKey,
      directoryPath: "/Users/fixture-user/github/PwrAgnt",
      backend: "codex",
      executionMode: "default",
      prompt: "Late composer update",
      workMode: "worktree",
      createdAt: 1,
      updatedAt: 2,
    };
    const readPopulation = vi.fn(async (): Promise<NavigationSnapshot> => ({
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "PwrAgnt",
          path: "/Users/fixture-user/github/PwrAgnt",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: defaults,
    }));
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: malformedLaunchpad,
      defaults,
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories[0]?.label).toBe("PwrAgnt");
    });

    await act(async () => {
      await result.current.updateDirectoryLaunchpad(directoryKey, {
        prompt: "Late composer update",
      });
    });

    expect(result.current.directories[0]).toMatchObject({
      label: "PwrAgnt",
      launchpad: {
        directoryLabel: "PwrAgnt",
      },
    });
  });

  it.each([false, true])("keeps runtime thread status current across refreshes and lifecycle events (explicit local: %s)", async (explicitLocal) => {
    let threadStatus: "active" | "idle" = "active";
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          ...(explicitLocal ? { federation: { instanceLabel: "Local", ref: { backend: "codex" as const,
            target: { scope: "local" as const }, threadId: "thread-1" } } } : {}),
          title: "Surviving HMR turn",
          titleSource: "explicit" as const,
          source: "codex" as const,
          threadStatus,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.threadStatus).toBe("active");
    });

    threadStatus = "idle";
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.threads[0]?.threadStatus).toBe("idle");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: {
            threadId: "thread-1",
            status: { type: "active" },
          },
        },
      });
    });
    expect(result.current.threads[0]?.threadStatus).toBe("active");

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/status/changed",
          params: {
            threadId: "thread-1",
            status: { type: "idle" },
          },
        },
      });
    });
    expect(result.current.threads[0]?.threadStatus).toBe("idle");
  });

  it.each([true, false])("fences an in-flight peer page before canonical refresh (remote window: %s)", async (remoteWindow) => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "instance-m2-max",
    };
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = remoteWindow ? federationTarget : undefined;
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const snapshot = (threadStatus: "active" | "idle"): NavigationSnapshot => ({
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["acp:kimi:session-1"],
      threads: [
        {
          id: "session-1",
          title: "Remote Kimi thread",
          titleSource: "explicit",
          source: "acp:kimi",
          threadStatus,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread",
          },
          federation: {
            ref: {
              backend: "acp:kimi",
              target: federationTarget,
              threadId: "session-1",
            },
            instanceLabel: "M2 Max",
            peerStatus: "connected",
            capabilities: ["thread_navigation"],
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
      federationTarget: remoteWindow ? federationTarget : undefined,
    });
    const staleRefresh = createDeferred<NavigationSnapshot>();
    const canonicalRefresh = createDeferred<NavigationSnapshot>();
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce(snapshot("idle"))
      .mockReturnValueOnce(staleRefresh.promise)
      .mockReturnValueOnce(canonicalRefresh.promise);
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.threadStatus).toBe("idle");
    });
    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refresh();
    });
    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
    });

    act(() => {
      agentEventHandler?.({
        backend: "acp:kimi",
        federationTarget,
        notification: {
          method: "thread/status/changed",
          params: {
            threadId: "session-1",
            status: { type: "active" },
          },
        },
      });
    });
    expect(result.current.threads[0]?.threadStatus).toBe("active");

    await act(async () => {
      staleRefresh.resolve(snapshot("idle"));
    });
    await waitFor(() => expect(readPopulation).toHaveBeenCalledTimes(3));
    expect(result.current.threads[0]?.threadStatus).toBe("active");

    await act(async () => {
      canonicalRefresh.resolve(snapshot("idle"));
      await refresh;
    });
    expect(result.current.threads[0]?.threadStatus).toBe("idle");
  });

  it("keeps a thread unread while it stays selected, across a lens switch", async () => {
    // Reading a thread never changes it while the operator is on it: it keeps
    // its cookie, its counts and its place in Attention or a filtered list.
    // Only leaving it, replying, or Mark Read writes the read.
    const markThreadSeen = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      seenAt: Date.now(),
      seenUpdatedAt: 1_000,
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "updated-since-seen" as const,
            lastSeenUpdatedAt: 900,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });

    act(() => {
      result.current.setBrowseMode("attention");
    });
    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });

    // Nothing should ever arrive; give the effects a full flush to be sure
    // this is a real "never" and not a race the assertion outran.
    await act(async () => {
      await Promise.resolve();
    });
    expect(markThreadSeen).not.toHaveBeenCalled();
    expect(result.current.threads[0]?.inbox.inInbox).toBe(true);

    // Same thread still selected; only the lens changed.
    act(() => {
      result.current.setBrowseMode("inbox");
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(markThreadSeen).not.toHaveBeenCalled();
    expect(result.current.threads[0]?.inbox.inInbox).toBe(true);

    // Replying clears it at once, while it is still selected.
    await act(async () => {
      await result.current.markThreadsSeen([result.current.threads[0]!]);
    });
    expect(markThreadSeen).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      seenUpdatedAt: 1_000,
    });
    await waitFor(() => {
      expect(result.current.threads[0]?.inbox.inInbox).toBe(false);
    });
  });

  it("marks an Attention thread seen once the operator leaves it", async () => {
    // Attention follows the same rule as every other lens: clicking through
    // the queue empties it, one departure at a time.
    const markThreadSeen = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      seenAt: Date.now(),
      seenUpdatedAt: 1_000,
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1", "codex:thread-2"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "updated-since-seen" as const,
            lastSeenUpdatedAt: 900,
          },
          updatedAt: 1_000,
        },
        {
          id: "thread-2",
          title: "Second thread",
          titleSource: "explicit" as const,
          summary: "Second thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "updated-since-seen" as const,
            lastSeenUpdatedAt: 700,
          },
          updatedAt: 800,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });

    act(() => {
      result.current.setBrowseMode("attention");
    });
    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(markThreadSeen).not.toHaveBeenCalled();

    act(() => {
      result.current.selectThread(
        result.current.threads.find((thread) => thread.id === "thread-2")!,
      );
    });

    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        seenUpdatedAt: 1_000,
      });
    });
    expect(markThreadSeen).toHaveBeenCalledTimes(1);
    // Read, it may also leave the lens's page once that refreshes; either
    // way it is no longer an unread member.
    await waitFor(() => {
      expect(
        result.current.threads.some((thread) => thread.id === "thread-1" && thread.inbox.inInbox),
      ).toBe(false);
    });
  });

  it("clears a directory attention count once the operator leaves the read thread", async () => {
    const markThreadSeen = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      seenAt: Date.now(),
      seenUpdatedAt: 1_000,
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [
            {
              id: "dir-1",
              label: "PwrAgent",
              path: "/Users/fixture-user/pwrdrvr/PwrAgent",
              kind: "local" as const,
            },
          ],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const,
          },
          updatedAt: 1_000,
        },
        {
          id: "thread-2",
          title: "Second thread",
          titleSource: "explicit" as const,
          summary: "Second thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 800,
        },
      ],
      directories: [
        {
          key: "directory:/Users/fixture-user/pwrdrvr/PwrAgent",
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/pwrdrvr/PwrAgent",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 1,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });

    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(markThreadSeen).not.toHaveBeenCalled();
    expect(result.current.directories[0]?.counts?.unread).toBe(1);

    act(() => {
      result.current.selectThread(
        result.current.threads.find((thread) => thread.id === "thread-2")!,
      );
    });

    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-1",
        seenUpdatedAt: 1_000,
      });
    });

    await waitFor(() => {
      expect(
        result.current.threads.find((thread) => thread.id === "thread-1")?.inbox.inInbox,
      ).toBe(false);
      expect(result.current.directories[0]?.counts?.unread).toBe(0);
    });
  });

  it("marks each unread thread in a selected directory batch seen once", async () => {
    const markThreadSeen = vi.fn(async (
      request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0],
    ) => ({
      backend: request.backend ?? "codex",
      threadId: request.threadId,
      seenAt: Date.now(),
      seenUpdatedAt: request.seenUpdatedAt,
    }));
    const firstThread = {
      id: "thread-directory-first",
      title: "First unread thread",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [],
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      updatedAt: 1_000,
    };
    const sharedThread = {
      ...firstThread,
      id: "thread-directory-shared",
      title: "Shared unread thread",
      updatedAt: 2_000,
    };
    const lastThread = {
      ...firstThread,
      id: "thread-directory-last",
      title: "Last unread thread",
      updatedAt: 3_000,
    };
    const alreadyReadThread = {
      ...firstThread,
      id: "thread-directory-read",
      title: "Already read thread",
      inbox: {
        inInbox: false,
      },
      updatedAt: 4_000,
    };
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [
        `codex:${firstThread.id}`,
        `codex:${sharedThread.id}`,
        `codex:${lastThread.id}`,
      ],
      threads: [firstThread, sharedThread, lastThread, alreadyReadThread],
      directories: [
        {
          key: "directory:/tmp/first",
          kind: "directory" as const,
          label: "First directory",
          path: "/tmp/first",
          threadKeys: [
            `codex:${firstThread.id}`,
            `codex:${sharedThread.id}`,
          ],
          needsAttentionCount: 2,
        },
        {
          key: "directory:/tmp/last",
          kind: "directory" as const,
          label: "Last directory",
          path: "/tmp/last",
          threadKeys: [
            `codex:${sharedThread.id}`,
            `codex:${lastThread.id}`,
            `codex:${alreadyReadThread.id}`,
          ],
          needsAttentionCount: 2,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(4);
    });

    await act(async () => {
      await result.current.markThreadsSeen([
        result.current.threads[0]!,
        result.current.threads[1]!,
        result.current.threads[1]!,
        result.current.threads[2]!,
        result.current.threads[3]!,
      ]);
    });

    expect(markThreadSeen).toHaveBeenCalledTimes(3);
    expect(markThreadSeen).toHaveBeenCalledWith({
      backend: "codex",
      threadId: firstThread.id,
      seenUpdatedAt: firstThread.updatedAt,
    });
    expect(markThreadSeen).toHaveBeenCalledWith({
      backend: "codex",
      threadId: sharedThread.id,
      seenUpdatedAt: sharedThread.updatedAt,
    });
    expect(markThreadSeen).toHaveBeenCalledWith({
      backend: "codex",
      threadId: lastThread.id,
      seenUpdatedAt: lastThread.updatedAt,
    });

    await waitFor(() => {
      expect(
        result.current.threads.map((thread) => thread.inbox.inInbox),
      ).toEqual([false, false, false, false]);
      expect(result.current.threads.filter((thread) => thread.inbox.inInbox).map(threadSummaryIdentityKey)).toEqual([]);
      expect(
        result.current.directories.map((directory) => directory.counts?.unread),
      ).toEqual([0, 0]);
    });
  });

  it("routes an explicit Attention read batch to each owner and retains a rejected remote mark", async () => {
    const local: NavigationThreadSummary = {
      id: "shared-thread", title: "Local thread", titleSource: "explicit", source: "codex",
      executionMode: "default", linkedDirectories: [], updatedAt: 1_000, inbox: { inInbox: true },
    };
    // Every owner can independently have the same provider thread ID.
    const remote = (instanceId: string, updatedAt: number): NavigationThreadSummary => ({
      ...local, title: instanceId, updatedAt,
      federation: { instanceLabel: instanceId, peerStatus: "connected", capabilities: ["thread_navigation"],
        ref: { backend: "codex", threadId: local.id, target: { scope: "remote", instanceId } } },
    });
    const threads = [local, remote("peer-a", 2_000), remote("peer-b", 3_000)];
    const markThreadSeen = vi.fn(async (
      request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0],
    ) => {
      if (request.federationTarget?.scope === "remote" && request.federationTarget.instanceId === "peer-b") {
        throw new Error("Peer disconnected before accepting the mark");
      }
      return { backend: request.backend ?? "codex", threadId: request.threadId,
        seenAt: 4_000, seenUpdatedAt: request.seenUpdatedAt };
    });
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => ({
        backend: "all" as const, fetchedAt: 4_000, unchanged: false, threads, directories: [],
        inboxThreadKeys: threads.map(threadSummaryIdentityKey),
        launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
      })),
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => { expect(result.current.threads).toHaveLength(3); });
    act(() => { result.current.setBrowseMode("attention"); });
    await waitFor(() => {
      expect(result.current.threads.map(threadSummaryIdentityKey).sort())
        .toEqual(threads.map(threadSummaryIdentityKey).sort());
    });

    await act(async () => {
      await result.current.markThreadsSeen([...threads, ...threads]);
    });

    expect(markThreadSeen).toHaveBeenCalledTimes(3);
    for (const thread of threads) {
      expect(markThreadSeen).toHaveBeenCalledWith({
        backend: thread.source, threadId: thread.id, seenUpdatedAt: thread.updatedAt,
        ...(thread.federation ? { federationTarget: thread.federation.ref.target } : {}),
      });
    }
    const unreadByOwner = new Map(result.current.threads.map((thread) =>
      [threadSummaryIdentityKey(thread), thread.inbox.inInbox]));
    expect(threads.map((thread) => unreadByOwner.get(threadSummaryIdentityKey(thread))))
      .toEqual([false, false, true]);
  });

  it("refreshes selected thread directory git status on demand", async () => {
    const refreshDirectoryGitStatuses = vi.fn(async () => ({ scheduledCount: 1 }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [{ id: "directory:/repo/app", kind: "local" as const, label: "app", path: "/repo/app" }],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [
        {
          key: "directory:/repo/app",
          kind: "directory" as const,
          label: "app",
          path: "/repo/app",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      refreshDirectoryGitStatuses,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(1);
    });

    expect(refreshDirectoryGitStatuses).not.toHaveBeenCalled();

    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });

    await waitFor(() => {
      expect(refreshDirectoryGitStatuses).toHaveBeenCalledWith({
        directoryKeys: ["directory:/repo/app"],
        federationTarget: { scope: "local" },
        force: true,
      });
    });
  });

  it("keeps a selected unread marker until another item is selected", async () => {
    const markThreadSeen = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-unread",
      seenAt: Date.now(),
      seenUpdatedAt: 2_000,
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-unread"],
      threads: [
        {
          id: "thread-unread",
          title: "Unread thread",
          titleSource: "explicit" as const,
          summary: "Unread thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "updated-since-seen" as const,
            lastSeenUpdatedAt: 1_000,
          },
          updatedAt: 2_000,
        },
        {
          id: "thread-read",
          title: "Read thread",
          titleSource: "explicit" as const,
          summary: "Read thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_500,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.inboxThreads.map((thread) => thread.id)).toEqual([
        "thread-unread",
        "thread-read",
      ]);
    });

    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });

    await act(async () => {
      await Promise.resolve();
    });
    // Nothing is written while the operator reads it.
    expect(markThreadSeen).not.toHaveBeenCalled();
    expect(result.current.inboxThreads.map((thread) => thread.id)).toEqual([
      "thread-unread",
      "thread-read",
    ]);
    expect(result.current.threads[0]?.inbox.inInbox).toBe(true);

    act(() => {
      result.current.selectThread(result.current.threads[1]!);
    });

    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-unread",
        seenUpdatedAt: 2_000,
      });
    });
    expect(markThreadSeen).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(result.current.threads[0]?.inbox.inInbox).toBe(false);
    });
  });

  it("releases retained remote unread state without clearing a local collision", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const markThreadSeen = vi.fn(
      async (
        request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0],
      ) => ({
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        seenAt: Date.now(),
        seenUpdatedAt: request.seenUpdatedAt,
      }),
    );
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["remote:remote-instance:codex:shared-thread"],
      threads: [
        {
          id: "shared-thread",
          title: "Local collision",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          updatedAt: 1_500,
        },
        {
          id: "shared-thread",
          title: "Remote unread collision",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          federation: {
            instanceLabel: "Remote Mac",
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "shared-thread",
            },
          },
          inbox: {
            inInbox: true,
            reason: "updated-since-seen" as const,
            lastSeenUpdatedAt: 1_000,
          },
          updatedAt: 2_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(2);
    });
    act(() => {
      result.current.selectThread(
        result.current.threads.find((thread) => thread.federation)!,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(markThreadSeen).not.toHaveBeenCalled();
    expect(result.current.threads.find((thread) => thread.federation)?.inbox.inInbox)
      .toBe(true);

    act(() => {
      result.current.selectThread(
        result.current.threads.find((thread) => !thread.federation)!,
      );
    });
    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledWith({
        backend: "codex",
        federationTarget,
        threadId: "shared-thread",
        seenUpdatedAt: 2_000,
      });
    });
    await waitFor(() => {
      expect(result.current.threads.find(
        (thread) => thread.federation,
      )?.inbox.inInbox).toBe(false);
    });
    expect(result.current.threads.find((thread) => !thread.federation)?.inbox.inInbox)
      .toBe(false);
    expect(result.current.threads.filter((thread) => thread.inbox.inInbox).map(threadSummaryIdentityKey)).toEqual([]);
  });

  it("marks a remote read thread unread until the user returns to it", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const markThreadSeen = vi.fn(
      async (
        request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0],
      ) => ({
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        seenAt: Date.now(),
        seenUpdatedAt: request.seenUpdatedAt,
      }),
    );
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-read",
          title: "Read thread",
          titleSource: "explicit" as const,
          summary: "Read thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          federation: {
            instanceLabel: "Remote Mac",
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "thread-read",
            },
          },
          inbox: {
            inInbox: false,
            lastSeenUpdatedAt: 2_000,
          },
          updatedAt: 2_000,
        },
        {
          id: "thread-other",
          title: "Other thread",
          titleSource: "explicit" as const,
          summary: "Other thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
            lastSeenUpdatedAt: 1_500,
          },
          updatedAt: 1_500,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(2);
    });

    await act(async () => {
      await result.current.markThreadUnread(result.current.threads[0]!);
    });

    expect(markThreadSeen).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget,
      threadId: "thread-read",
      seenUpdatedAt: 1_999,
    });
    expect(result.current.threads[0]?.inbox).toMatchObject({
      inInbox: true,
      reason: "updated-since-seen",
      lastSeenUpdatedAt: 1_999,
    });
    expect(result.current.threads.filter((thread) => thread.inbox.inInbox).map(threadSummaryIdentityKey)).toEqual([
      "remote:remote-instance:codex:thread-read",
    ]);

    act(() => {
      result.current.selectThread(result.current.threads[1]!);
    });
    await act(async () => {
      await Promise.resolve();
    });
    // Opening an already-read thread writes nothing.
    expect(markThreadSeen).toHaveBeenCalledTimes(1);
    expect(result.current.threads[0]?.inbox.inInbox).toBe(true);

    // Returning to it holds it unread while the operator is on it...
    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(markThreadSeen).toHaveBeenCalledTimes(1);
    expect(result.current.threads[0]?.inbox.inInbox).toBe(true);

    // ...and leaving it again reads it.
    act(() => {
      result.current.selectThread(result.current.threads[1]!);
    });
    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledWith({
        backend: "codex",
        federationTarget,
        threadId: "thread-read",
        seenUpdatedAt: 2_000,
      });
    });
  });

  it.each([false, true])("reads the refreshed revision of the selected thread once it is left (stale detail: %s)", async (withStaleDetail) => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const markThreadSeen = vi.fn(
      async (
        request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0]
      ) => ({
        backend: request.backend,
        threadId: request.threadId,
        seenAt: Date.now(),
        seenUpdatedAt: request.seenUpdatedAt,
      })
    );
    let refreshed = false;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: refreshed ? ["codex:thread-read"] : [],
      threads: [
        {
          id: "thread-read",
          title: "Read thread",
          titleSource: "explicit" as const,
          summary: "Read thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: refreshed
            ? {
                inInbox: true,
                reason: "updated-since-seen" as const,
                lastSeenUpdatedAt: 1_000,
              }
            : {
                inInbox: false,
                lastSeenUpdatedAt: 1_000,
              },
          updatedAt: refreshed ? 2_000 : 1_000,
        },
        {
          id: "thread-other",
          title: "Other thread",
          titleSource: "explicit" as const,
          summary: "Other thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 900,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const initialThread = (await readPopulation()).threads[0]!;
    const getNavigationSelectedDetail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) => ({
      protocol: 2,
      ref: request.ref,
      revision: "initial",
      readiness: "ready",
      identity: "present",
      thread: initialThread,
      workspaceDirectories: [],
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      ...(withStaleDetail ? { getNavigationSelectedDetail } : {}),
      markThreadSeen,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-read");
    });

    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });

    if (withStaleDetail) {
      await waitFor(() => {
        expect(result.current.selectedThreadConfigurationReady).toBe(true);
        expect(getNavigationSelectedDetail).toHaveBeenCalled();
      });
    }

    refreshed = true;
    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-other",
              turnId: "turn-other",
              turn: {
                id: "turn-other",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.threads[0]?.inbox.inInbox).toBe(true);
    });
    if (withStaleDetail) {
      // An unrelated event refreshes the sidebar without changing selected detail.
      expect(result.current.selectedThread?.updatedAt).toBe(1_000);
    }
    // Still on the thread: nothing is written.
    expect(markThreadSeen).not.toHaveBeenCalled();

    act(() => {
      result.current.selectThread(
        result.current.threads.find((thread) => thread.id === "thread-other")!,
      );
    });
    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-read",
        seenUpdatedAt: 2_000,
      });
      expect(
        result.current.threads.find((thread) => thread.id === "thread-read")?.inbox.inInbox,
      ).toBe(false);
    });
    expect(markThreadSeen).toHaveBeenCalledTimes(1);
  });

  it("contains a failed remote seen write and retries it when the thread is left again", async () => {
    const federationTarget: FederationRemoteTarget = {
      scope: "remote",
      instanceId: "remote-owner",
    };
    const markThreadSeen = vi
      .fn<NonNullable<DesktopApi["markThreadSeen"]>>()
      .mockRejectedValueOnce(new Error("Federation peer is not connected"))
      .mockResolvedValueOnce({
        backend: "codex",
        threadId: "remote-thread",
        seenAt: 2_000,
        seenUpdatedAt: 1_000,
      });
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:remote-thread"],
      threads: [{
        id: "remote-thread",
        title: "Remote thread",
        titleSource: "explicit" as const,
        summary: "Remote thread summary",
        source: "codex" as const,
        linkedDirectories: [],
        inbox: {
          inInbox: true,
          reason: "updated-since-seen" as const,
          lastSeenUpdatedAt: 900,
        },
        updatedAt: 1_000,
        federation: {
          ref: {
            backend: "codex" as const,
            target: federationTarget,
            threadId: "remote-thread",
          },
          instanceLabel: "Remote owner",
          peerStatus: "connected" as const,
        },
      }, {
        id: "local-thread",
        title: "Local thread",
        titleSource: "explicit" as const,
        summary: "Local thread summary",
        source: "codex" as const,
        linkedDirectories: [],
        inbox: { inInbox: false },
        updatedAt: 500,
      }],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("remote-thread");
    });

    const remote = () => result.current.threads.find((thread) => thread.id === "remote-thread")!;
    const local = () => result.current.threads.find((thread) => thread.id === "local-thread")!;
    act(() => {
      result.current.selectThread(remote());
    });
    act(() => {
      result.current.selectThread(local());
    });
    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledTimes(1);
    });
    expect(remote().inbox.inInbox).toBe(true);

    act(() => {
      result.current.selectThread(remote());
    });
    act(() => {
      result.current.selectThread(local());
    });
    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledTimes(2);
    });
    expect(markThreadSeen).toHaveBeenLastCalledWith({
      backend: "codex",
      federationTarget,
      threadId: "remote-thread",
      seenUpdatedAt: 1_000,
    });
  });

  it("clears a left thread's unread update once its delayed seen write resolves", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const delayedSeen = createDeferred<{
      backend: "codex";
      threadId: string;
      seenAt: number;
      seenUpdatedAt?: number;
    }>();
    const markThreadSeen = vi.fn(
      (
        request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0]
      ) => {
        const response = {
          backend: request.backend,
          threadId: request.threadId,
          seenAt: Date.now(),
          seenUpdatedAt: request.seenUpdatedAt,
        } as const;

        return request.seenUpdatedAt === 2_000
          ? delayedSeen.promise
          : Promise.resolve(response);
      }
    );
    let refreshed = false;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: refreshed ? ["codex:thread-read"] : [],
      threads: [
        {
          id: "thread-read",
          title: "Read thread",
          titleSource: "explicit" as const,
          summary: "Read thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: refreshed
            ? {
                inInbox: true,
                reason: "updated-since-seen" as const,
                lastSeenUpdatedAt: 1_000,
              }
            : {
                inInbox: false,
                lastSeenUpdatedAt: 1_000,
              },
          updatedAt: refreshed ? 2_000 : 1_000,
        },
        {
          id: "thread-other",
          title: "Other thread",
          titleSource: "explicit" as const,
          summary: "Other thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 900,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi), {
      wrapper: StrictMode,
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-read");
    });

    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });

    refreshed = true;
    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-other",
              turnId: "turn-other",
              turn: {
                id: "turn-other",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.threads[0]?.inbox.inInbox).toBe(true);
    });
    expect(markThreadSeen).not.toHaveBeenCalled();

    act(() => {
      result.current.selectThread(result.current.threads[1]!);
    });
    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-read",
        seenUpdatedAt: 2_000,
      });
    });
    // The write is still in flight, so the owner still has it unread.
    expect(result.current.threads[0]?.inbox.inInbox).toBe(true);

    await act(async () => {
      delayedSeen.resolve({
        backend: "codex",
        threadId: "thread-read",
        seenAt: Date.now(),
        seenUpdatedAt: 2_000,
      });
      await delayedSeen.promise;
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-other");
      expect(result.current.threads[0]?.inbox.inInbox).toBe(false);
    });
  });

  function departureFixtureThreads(phase: "unread" | "readElsewhere") {
    return [
      {
        id: "thread-a",
        title: "Thread A",
        titleSource: "explicit" as const,
        summary: "Thread A summary",
        source: "codex" as const,
        linkedDirectories: [],
        inbox: phase === "unread"
          ? { inInbox: true, reason: "updated-since-seen" as const, lastSeenUpdatedAt: 900 }
          : { inInbox: false, lastSeenUpdatedAt: 2_000 },
        updatedAt: phase === "unread" ? 1_000 : 2_000,
      },
      {
        id: "thread-b",
        title: "Thread B",
        titleSource: "explicit" as const,
        summary: "Thread B summary",
        source: "codex" as const,
        linkedDirectories: [],
        inbox: { inInbox: false, lastSeenUpdatedAt: 500 },
        updatedAt: 500,
      },
    ];
  }

  it("does not move back a watermark another reader advanced while the thread was open", async () => {
    let phase: "unread" | "readElsewhere" = "unread";
    const markThreadSeen = vi.fn(
      async (request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0]) => ({
        backend: request.backend,
        threadId: request.threadId,
        seenAt: Date.now(),
        seenUpdatedAt: request.seenUpdatedAt,
      })
    );
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: phase === "unread" ? ["codex:thread-a"] : [],
      threads: departureFixtureThreads(phase),
      directories: [],
      launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.threads).toHaveLength(2);
    });
    const byId = (id: string) => result.current.threads.find((thread) => thread.id === id)!;
    act(() => {
      result.current.selectThread(byId("thread-a"));
    });

    // Another window reads it at a newer revision while it stays open here.
    phase = "readElsewhere";
    await act(() => result.current.refresh());
    await waitFor(() => {
      expect(byId("thread-a").inbox.inInbox).toBe(false);
    });

    act(() => {
      result.current.selectThread(byId("thread-b"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    // Writing the revision retained on open (1_000) would set the owner's
    // watermark back below 2_000 and make the thread unread again.
    expect(markThreadSeen).not.toHaveBeenCalled();
  });

  it("does not read a thread the operator marked unread when leaving during that write", async () => {
    const unreadWrite = createDeferred<{
      backend: "codex";
      threadId: string;
      seenAt: number;
      seenUpdatedAt?: number;
    }>();
    const markThreadSeen = vi.fn(
      (request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0]) =>
        request.seenUpdatedAt === 999
          ? unreadWrite.promise
          : Promise.resolve({
              backend: "codex" as const,
              threadId: request.threadId,
              seenAt: Date.now(),
              seenUpdatedAt: request.seenUpdatedAt,
            })
    );
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-a"],
      threads: departureFixtureThreads("unread"),
      directories: [],
      launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.threads).toHaveLength(2);
    });
    const byId = (id: string) => result.current.threads.find((thread) => thread.id === id)!;
    act(() => {
      result.current.selectThread(byId("thread-a"));
    });

    let unreadRequest!: Promise<void>;
    act(() => {
      unreadRequest = result.current.markThreadUnread(byId("thread-a"));
    });
    // Leave while the unread write is still in flight.
    act(() => {
      result.current.selectThread(byId("thread-b"));
    });
    await act(async () => {
      unreadWrite.resolve({ backend: "codex", threadId: "thread-a", seenAt: Date.now(), seenUpdatedAt: 999 });
      await unreadRequest;
    });

    expect(markThreadSeen).toHaveBeenCalledTimes(1);
    expect(markThreadSeen).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-a",
      seenUpdatedAt: 999,
    });
  });

  it.each(["visible", "hidden"] as const)("refreshes only visible rows without marking unseen activity read while unfocused (%s)", async (visibility) => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const markThreadSeen = vi.fn(
      async (
        request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0]
      ) => ({
        backend: request.backend,
        threadId: request.threadId,
        seenAt: Date.now(),
        seenUpdatedAt: request.seenUpdatedAt,
      })
    );
    let refreshed = false;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: refreshed ? ["codex:thread-read"] : [],
      threads: [
        {
          id: "thread-read",
          title: "Read thread",
          titleSource: "explicit" as const,
          summary: "Read thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: refreshed
            ? {
                inInbox: true,
                reason: "updated-since-seen" as const,
                lastSeenUpdatedAt: 1_000,
              }
            : {
                inInbox: false,
                lastSeenUpdatedAt: 1_000,
              },
          updatedAt: refreshed ? 2_000 : 1_000,
        },
        {
          id: "thread-other",
          title: "Other thread",
          titleSource: "explicit" as const,
          summary: "Other thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 900,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-read");
    });

    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });

    vi.mocked(document.hasFocus).mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility);
    act(() => {
      window.dispatchEvent(new Event("blur"));
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const readsBeforeBackgroundEvent = readPopulation.mock.calls.length;
    refreshed = true;
    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-other",
              turnId: "turn-other",
              turn: {
                id: "turn-other",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await act(() => result.current.refresh());
    if (visibility === "visible") {
      expect(readPopulation.mock.calls.length).toBeGreaterThan(readsBeforeBackgroundEvent);
      expect(result.current.threads[0]?.inbox.inInbox).toBe(true);
    } else {
      expect(readPopulation).toHaveBeenCalledTimes(readsBeforeBackgroundEvent);
      expect(result.current.threads[0]?.inbox.inInbox).toBe(false);
    }
    // Leaving later does not read activity that arrived in the background.
    act(() => {
      result.current.selectThread(
        result.current.threads.find((thread) => thread.id === "thread-other")!,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(markThreadSeen).not.toHaveBeenCalled();
  });

  it("keeps selected refreshes unread while the thread view is hidden", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const markThreadSeen = vi.fn(
      async (
        request: Parameters<NonNullable<DesktopApi["markThreadSeen"]>>[0]
      ) => ({
        backend: request.backend,
        threadId: request.threadId,
        seenAt: Date.now(),
        seenUpdatedAt: request.seenUpdatedAt,
      })
    );
    let refreshed = false;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: refreshed ? ["codex:thread-read"] : [],
      threads: [
        {
          id: "thread-read",
          title: "Read thread",
          titleSource: "explicit" as const,
          summary: "Read thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: refreshed
            ? {
                inInbox: true,
                reason: "updated-since-seen" as const,
                lastSeenUpdatedAt: 1_000,
              }
            : {
                inInbox: false,
                lastSeenUpdatedAt: 1_000,
              },
          updatedAt: refreshed ? 2_000 : 1_000,
        },
        {
          id: "thread-other",
          title: "Other thread",
          titleSource: "explicit" as const,
          summary: "Other thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 900,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { rerender, result } = renderHook(
      ({ threadViewVisible }: { threadViewVisible: boolean }) =>
        useThreadNavigation(desktopApi, { threadViewVisible }),
      {
        initialProps: {
          threadViewVisible: true,
        },
      }
    );

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-read");
    });

    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });

    rerender({ threadViewVisible: false });

    refreshed = true;
    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-other",
              turnId: "turn-other",
              turn: {
                id: "turn-other",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.threads[0]?.inbox.inInbox).toBe(true);
    });
    expect(markThreadSeen).not.toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-read",
      seenUpdatedAt: 2_000,
    });

    rerender({ threadViewVisible: true });
    await act(async () => {
      await Promise.resolve();
    });
    // Shown again, the thread holds the new revision but stays unread while
    // the operator is on it.
    expect(markThreadSeen).not.toHaveBeenCalled();
    expect(result.current.threads[0]?.inbox.inInbox).toBe(true);

    act(() => {
      result.current.selectThread(
        result.current.threads.find((thread) => thread.id === "thread-other")!,
      );
    });
    await waitFor(() => {
      expect(markThreadSeen).toHaveBeenCalledWith({
        backend: "codex",
        threadId: "thread-read",
        seenUpdatedAt: 2_000,
      });
    });
  });

  it("orders recent threads by creation time without changing inbox order", async () => {
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "updated-newer",
          title: "Updated newer",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          createdAt: 1_000,
          updatedAt: 9_000,
        },
        {
          id: "created-newer",
          title: "Created newer",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          createdAt: 2_000,
          updatedAt: 2_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.inboxThreads.map((thread) => thread.id)).toEqual([
        "updated-newer",
        "created-newer",
      ]);
      expect(result.current.recentThreads.map((thread) => thread.id)).toEqual([
        "created-newer",
        "updated-newer",
      ]);
    });
  });

  it("coalesces transcript-affecting notifications into one navigation refresh", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen: vi.fn(async () => ({
        backend: "codex",
        threadId: "thread-1",
        seenAt: Date.now(),
      })),
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });

    expect(readPopulation).toHaveBeenCalledTimes(1);

    const refreshNotifications: AgentEvent["notification"][] = [
      {
        method: "navigation/providerThreads/refreshed",
        params: {
          failedProviders: 0,
        },
      },
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          turn: {
            id: "turn-1",
            status: "completed",
            output: [],
          },
        },
      },
      {
        method: "turn/failed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          turn: {
            id: "turn-1",
            status: "failed",
            error: {
              message: "Turn failed",
            },
          },
        },
      },
      {
        method: "turn/cancelled",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          turn: {
            id: "turn-1",
            status: "cancelled",
          },
        },
      },
      {
        method: "thread/questionnaireActivity/updated",
        params: {
          threadId: "thread-1",
          requestId: "request-1",
        },
      },
    ];

    await act(async () => {
      for (const notification of refreshNotifications) {
        for (const listener of listeners) {
          listener({
            backend: "codex",
            notification,
          });
        }
      }
    });

    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
    });
  });

  it("refreshes bounded owner resources on focus by default", async () => {
    let focusListener: (() => void) | undefined;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onWindowFocus: (callback) => {
        focusListener = callback;
        return () => {
          focusListener = undefined;
        };
      },
    };

    const { result, unmount } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });

    act(() => {
      focusListener?.();
    });

    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
    });

    // A second focus after completion must not wait for a throttle interval.
    act(() => {
      focusListener?.();
    });

    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(3);
    });

    unmount();
  });

  it("applies streamed directory git status updates without refreshing the snapshot", async () => {
    const listeners = new Set<(event: any) => void>();
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [
        {
          key: "directory:/repo/app",
          kind: "directory" as const,
          label: "app",
          path: "/repo/app",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 1,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories[0]?.key).toBe("directory:/repo/app");
    });
    expect(result.current.directories[0]?.gitStatus).toBeUndefined();

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "navigation/directoryGitStatus/updated",
            params: {
              directoryKey: "directory:/repo/app",
              gitStatus: {
                currentBranch: "main",
                upstreamBranch: "origin/main",
                ahead: 0,
                behind: 0,
                syncState: "in-sync",
              },
              fetchedAt: Date.now(),
            },
          },
        });
      }
    });

    expect(readPopulation).toHaveBeenCalledTimes(1);
    expect(result.current.directories[0]?.gitStatus).toMatchObject({
      currentBranch: "main",
      syncState: "in-sync",
    });
  });

  it("applies streamed thread working-state updates without refreshing the snapshot", async () => {
    const listeners = new Set<(event: any) => void>();
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [
            {
              id: "directory:/repo/wt",
              kind: "worktree" as const,
              label: "wt",
              path: "/repo",
              worktreePath: "/repo/wt",
            },
          ],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.id).toBe("thread-1");
    });
    expect(result.current.threads[0]?.gitWorkingState).toBeUndefined();

    const gitWorkingState = {
      dirtyFiles: 3,
      dirtyAdditions: 12,
      dirtyDeletions: 4,
      untrackedFiles: 1,
      unpushedCommits: 2,
    };
    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "navigation/threadGitWorkingState/updated",
            params: {
              worktreePath: "/repo/wt",
              gitWorkingState,
              fetchedAt: 1000,
            },
          },
        });
      }
    });

    // Patched in place — no extra snapshot fetch.
    expect(readPopulation).toHaveBeenCalledTimes(1);
    expect(result.current.threads[0]?.gitWorkingState).toMatchObject({
      dirtyFiles: 3,
      unpushedCommits: 2,
    });
    expect(result.current.threads[0]?.gitWorkingStateFetchedAt).toBe(1000);

    // An amend/rebase can replace commit metadata without changing any aggregate
    // counts. The fetched-at token must still advance so detail panels reload.
    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "navigation/threadGitWorkingState/updated",
            params: {
              worktreePath: "/repo/wt",
              gitWorkingState,
              fetchedAt: 2000,
            },
          },
        });
      }
    });
    expect(result.current.threads[0]?.gitWorkingStateFetchedAt).toBe(2000);

    // A clean probe (null) clears the chips.
    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "navigation/threadGitWorkingState/updated",
            params: {
              worktreePath: "/repo/wt",
              gitWorkingState: null,
              fetchedAt: Date.now(),
            },
          },
        });
      }
    });

    expect(readPopulation).toHaveBeenCalledTimes(1);
    expect(result.current.threads[0]?.gitWorkingState).toBeUndefined();
  });

  it("does not move selection to another thread when refresh temporarily drops the selected thread", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    let includeSelectedThread = true;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
        ...(includeSelectedThread
          ? [
              {
                id: "thread-2",
                title: "Clicked thread",
                titleSource: "explicit" as const,
                summary: "Clicked thread summary",
                source: "codex" as const,
                linkedDirectories: [],
                inbox: {
                  inInbox: false,
                },
                updatedAt: 2_000,
              },
            ]
          : []),
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });

    act(() => {
      result.current.selectThread(result.current.threads.find((thread) => thread.id === "thread-2")!);
    });

    expect(result.current.selectedThread?.id).toBe("thread-2");

    includeSelectedThread = false;

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
    });

    expect(result.current.selectedItemKey).toBe("codex:thread-2");
    expect(result.current.selectedThread?.id).not.toBe("thread-1");
  });

  it("keeps an archived thread hidden when the post-archive refresh is stale", async () => {
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-archived"],
      threads: [
        {
          id: "thread-archived",
          title: "Archived thread",
          titleSource: "explicit" as const,
          summary: "This thread is archived before the backend list catches up",
          source: "codex" as const,
          linkedDirectories: [
            {
              id: "dir-1",
              label: "PwrAgent",
              path: "/Users/fixture-user/github/PwrAgent",
              kind: "local" as const,
            },
          ],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const,
          },
          updatedAt: 2_000,
        },
        {
          id: "thread-remaining",
          title: "Remaining thread",
          titleSource: "explicit" as const,
          summary: "This thread stays in navigation",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [
        {
          key: "directory:/Users/fixture-user/github/PwrAgent",
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: ["codex:thread-archived"],
          needsAttentionCount: 1,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const archiveThread = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-archived",
      archivedAt: 3_000,
      cleanup: [],
      cleanupPending: true,
    }));
    let listener: ((event: AgentEvent) => unknown) | undefined;

    const logRendererDiagnostic = vi.fn(async () => {});
    const desktopApi: DesktopApi = {
      archiveThread,
      readPopulation,
      logRendererDiagnostic,
      onAgentEvent: (onEvent) => { listener = onEvent; return () => undefined; },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads.map((thread) => thread.id)).toEqual([
        "thread-archived",
        "thread-remaining",
      ]);
    });

    await act(async () => {
      await result.current.archiveThread(result.current.threads[0]!);
    });

    expect(archiveThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-archived",
      backgroundCleanup: true,
    });
    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
    });
    expect(result.current.threads.map((thread) => thread.id)).toEqual([
      "thread-remaining",
    ]);
    expect(result.current.inboxThreads.map((thread) => thread.id)).toEqual([
      "thread-remaining",
    ]);
    expect(result.current.directories[0]?.counts?.total).toBe(0);
    expect(result.current.directories[0]?.counts?.unread).toBe(0);
    await act(async () => {
      for (let index = 0; index < 130; index += 1) {
        listener?.({ backend: "codex", notification: {
          method: "thread/archiveCleanup/completed",
          params: { threadId: `thread-archived-${index}`, archivedAt: 3000, cleanup: [{
            removedWorktree: false, deletedBranch: false,
            skippedReason: "Worktree is still used by another active thread: sibling.",
          }] },
        } });
      }
    });
    expect(result.current.archiveThreadNotice).toBeUndefined();
    expect(readPopulation).toHaveBeenCalledTimes(2);
    expect(logRendererDiagnostic).toHaveBeenCalledTimes(130);
    expect(logRendererDiagnostic).toHaveBeenLastCalledWith({
      level: "info", message: "archive cleanup completion received",
      details: expect.objectContaining({ backend: "codex", threadId: "thread-archived-129", archivedAt: 3000,
        receivedAt: expect.any(Number), archiveAgeMs: expect.any(Number), noticeRaised: false, failed: false }),
    });
  });

  it("archives a remote thread through its owning federation target", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 1_000,
      unchanged: false,
      inboxThreadKeys: ["codex:thread-remote"],
      threads: [
        {
          id: "thread-remote",
          title: "Remote thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
          federation: {
            instanceLabel: "Remote Mac",
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "thread-remote",
            },
          },
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const archiveThread = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-remote",
      archivedAt: 2_000,
      cleanup: [],
    }));
    const removeRemoteThreadPin = vi.fn(async () => ({ removed: true }));
    const desktopApi: DesktopApi = {
      archiveThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
      removeRemoteThreadPin,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.id).toBe("thread-remote");
    });
    await act(async () => {
      await result.current.archiveThread(result.current.threads[0]!);
    });

    expect(archiveThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-remote",
      federationTarget,
      captureViewerMount: true,
    });
    expect(removeRemoteThreadPin).toHaveBeenCalledWith({
      ref: {
        backend: "codex",
        target: federationTarget,
        threadId: "thread-remote",
      },
    });
  });

  it("keeps a colliding local row visible while suppressing a remote archive", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const remoteKey = "remote:remote-instance:codex:shared-thread";
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:shared-thread", remoteKey],
      threads: [
        {
          id: "shared-thread",
          title: "Local collision",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
        },
        {
          id: "shared-thread",
          title: "Remote collision",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
          federation: {
            instanceLabel: "Remote Mac",
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "shared-thread",
            },
          },
        },
      ],
      directories: [{
        key: "directory:/repo",
        kind: "directory" as const,
        label: "Repo",
        path: "/repo",
        threadKeys: ["codex:shared-thread", remoteKey],
        needsAttentionCount: 2,
      }],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const archiveThread = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "shared-thread",
      archivedAt: 2_000,
      cleanup: [],
    }));
    const desktopApi: DesktopApi = {
      archiveThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
      removeRemoteThreadPin: vi.fn(async () => ({ removed: true })),
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(2);
    });
    const remoteThread = result.current.threads.find(
      (thread) => thread.federation,
    )!;
    await act(async () => {
      await result.current.archiveThread(remoteThread);
    });

    expect(result.current.threads.map((thread) => thread.title)).toEqual([
      "Local collision",
    ]);
    expect(result.current.threads.filter((thread) => thread.inbox.inInbox).map(threadSummaryIdentityKey)).toEqual([
      "codex:shared-thread",
    ]);
    expect(result.current.directories[0]?.counts?.total).toBe(1);
  });

  it.each([
    ["thread/modelSettings/updated", { model: "remote-model", reasoningEffort: "high", serviceTier: "fast", fastMode: true }],
    ["thread/executionMode/updated", { executionMode: "full-access" }],
    ["thread/executionMode/queued", { queuedExecutionMode: "full-access", queuedAt: 100 }],
    ["thread/acpRuntime/updated", { acpRuntime: { currentModeId: "remote-mode" } }],
    ["thread/codexEnvironment/updated", { codexEnvironmentRuntime: { environmentName: "Remote environment" } }],
  ])("scopes composer state event %s to its owner with colliding IDs", async (method, patch) => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    const local = { id: "collision", title: "Local", titleSource: "explicit" as const, source: "codex" as const, linkedDirectories: [], inbox: { inInbox: false } };
    const remote = { ...local, title: "Remote", federation: { instanceLabel: "Owner", ref: { backend: "codex" as const, threadId: "collision", target } } };
    const listeners = new Set<(event: AgentEvent) => void>();
    const readPopulation = vi.fn(async () => ({ backend: "all" as const, fetchedAt: 1_000, unchanged: false, inboxThreadKeys: [], threads: [local, remote], directories: [], launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const } }));
    const desktopApi: DesktopApi = { readPopulation, onAgentEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(2));
    const before = result.current.threads.find((thread) => !thread.federation)!;
    await act(async () => {
      for (const listener of listeners) listener({ backend: "codex", federationTarget: target, notification: { method, params: { threadId: "collision", ...patch } } } as AgentEvent);
    });
    const changed = result.current.threads.find((thread) => thread.federation)!;
    if ("queuedAt" in patch) {
      expect(changed).toMatchObject({ queuedExecutionMode: "full-access", queuedExecutionModeAt: 100 });
      await act(async () => {
        for (const listener of listeners) listener({ backend: "codex", federationTarget: target, notification: { method: "thread/executionMode/queueCleared", params: { threadId: "collision", reason: "cancelled" } } });
      });
      expect(result.current.threads.find((thread) => thread.federation)?.queuedExecutionMode).toBeUndefined();
    } else {
      expect(changed).toMatchObject(patch);
    }
    expect(result.current.threads.find((thread) => !thread.federation)).toEqual(before);
  });

  it.each(["model", "acp", "grok-permissions"] as const)("scopes optimistic %s settings and the RPC to the owner", async (control) => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    const source = control === "model" ? "codex" as const
      : control === "acp" ? "acp:gemini" as const : "acp:grok" as const;
    const local = { id: "collision", title: "Local", titleSource: "explicit" as const, source, linkedDirectories: [], inbox: { inInbox: false } };
    const remote = { ...local, title: "Remote",
      ...(control === "grok-permissions" ? { acpRuntime: { currentModeId: "plan", configValues: { permission_mode: "default" } } } : {}), federation: { instanceLabel: "Owner", ref: { backend: source, threadId: "collision", target } } };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const change = vi.fn(async (request) => { await pending; return { ...request, updatedAt: 1 }; });
    const readPopulation = vi.fn(async () => ({ backend: "all" as const, fetchedAt: 1_000, unchanged: false, inboxThreadKeys: [], threads: [local, remote], directories: [], launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const } }));
    const desktopApi: DesktopApi = { readPopulation, setThreadModelSettings: change, setAcpSessionRuntimeOption: change, onAgentEvent: () => () => undefined };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(2));
    const before = result.current.threads.find((thread) => !thread.federation);
    let operation!: Promise<void>;
    try {
      await act(async () => {
        operation = control === "model"
          ? result.current.setThreadModelSettings(remote, { model: "owner-model", fastMode: true })
          : result.current.setAcpSessionRuntimeOption(remote, { source: "configOption", optionId: control === "grok-permissions" ? "permission_mode" : "mode", value: "owner-mode" });
      });
      await waitFor(() => expect(change).toHaveBeenCalledWith(expect.objectContaining({ backend: source, threadId: "collision", federationTarget: target })));
      expect(result.current.threads.find((thread) => !thread.federation)).toEqual(before);
      expect(result.current.threads.find((thread) => thread.federation)).toMatchObject(control === "model"
        ? { model: "owner-model", fastMode: true }
        : control === "grok-permissions"
          ? { acpRuntime: { currentModeId: "plan", configValues: { permission_mode: "owner-mode" } } }
          : { acpRuntime: { configValues: { mode: "owner-mode" } } });
    } finally {
      await act(async () => { finish(); await operation; });
    }
  });

  it("updates only the owning thread when Agent designation changes with colliding IDs", async () => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    const local = { id: "collision", title: "Local", titleSource: "explicit" as const, source: "codex" as const, linkedDirectories: [], inbox: { inInbox: false } };
    const remote = { ...local, title: "Remote", federation: { instanceLabel: "Owner", ref: { backend: "codex" as const, threadId: "collision", target } } };
    const agent = { name: "Manager", instructionLineCount: 0, instructionsTooLong: false, updatedAt: 1 };
    const setThreadAgent = vi.fn(async (request) => ({ backend: "codex" as const, threadId: request.threadId, agent: request.agent ? agent : undefined }));
    const readPopulation = vi.fn(async () => ({ backend: "all" as const, fetchedAt: 1_000, unchanged: false, inboxThreadKeys: [], threads: [local, remote], directories: [], launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const } }));
    const desktopApi: DesktopApi = { readPopulation, setThreadAgent, onAgentEvent: () => () => undefined };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(2));
    await act(async () => { await result.current.setThreadAgent(remote, { name: "Manager" }); });
    expect(setThreadAgent).toHaveBeenLastCalledWith({ backend: "codex", threadId: "collision", agent: { name: "Manager" }, federationTarget: target });
    expect(result.current.threads.find((thread) => !thread.federation)?.agent).toBeUndefined();
    expect(result.current.threads.find((thread) => thread.federation)?.agent).toEqual(agent);
    await act(async () => { await result.current.setThreadAgent(local, { name: "Manager" }); });
    await act(async () => { await result.current.setThreadAgent(remote, null); });
    expect(setThreadAgent).toHaveBeenLastCalledWith({ backend: "codex", threadId: "collision", agent: null, federationTarget: target });
    expect(result.current.threads.find((thread) => !thread.federation)?.agent).toEqual(agent);
    expect(result.current.threads.find((thread) => thread.federation)?.agent).toBeUndefined();
  });

  it("keeps queued Agent authority separate and limits the pending status to its owner", async () => {
    const target = { scope: "remote" as const, instanceId: "owner" };
    const local = { id: "collision", title: "Local", titleSource: "explicit" as const, source: "codex" as const, linkedDirectories: [], inbox: { inInbox: false } };
    const remote = { ...local, title: "Remote", federation: { instanceLabel: "Owner", ref: { backend: "codex" as const, threadId: "collision", target } } };
    const agentChange = { enabled: true };
    const setThreadAgent = vi.fn(async () => ({ backend: "codex" as const, threadId: "collision", agentChange }));
    const readPopulation = vi.fn(async () => ({ backend: "all" as const, fetchedAt: 1_000, unchanged: false, inboxThreadKeys: [], threads: [local, remote], directories: [], launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const } }));
    const desktopApi: DesktopApi = { readPopulation, setThreadAgent, onAgentEvent: () => () => undefined };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(2));
    await act(async () => { await result.current.setThreadAgent(remote, { name: "Fixture manager" }); });
    expect(result.current.threads.find((thread) => !thread.federation)?.agentChange).toBeUndefined();
    expect(result.current.threads.find((thread) => thread.federation)?.agentChange).toEqual(agentChange);
    expect(result.current.threads.every((thread) => !thread.agent)).toBe(true);
  });

  it("pins a main-window remote row through the viewer-owned local pin API", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const remoteRef = {
      backend: "codex" as const,
      target: federationTarget,
      threadId: "thread-remote",
    };
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 1_000,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-remote",
          title: "Local collision",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
        },
        {
          id: "thread-remote",
          title: "Remote thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          federation: {
            instanceLabel: "Remote Mac",
            ref: remoteRef,
          },
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const setThreadPin = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-remote",
      pinnedRank: "1024",
    }));
    const setRemoteThreadLocalPin = vi.fn(async () => ({
      ref: remoteRef,
      pinnedRank: "1024",
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      setThreadPin,
      setRemoteThreadLocalPin,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(2);
    });
    const remoteThread = result.current.threads.find(
      (thread) => thread.federation,
    )!;
    await act(async () => {
      await result.current.setThreadPin(remoteThread, true);
    });

    // Main window, remote row: the rank is VIEWER-owned — the owner-routing
    // setThreadPin API must not be touched.
    expect(setRemoteThreadLocalPin).toHaveBeenCalledWith({
      ref: remoteRef,
      pinned: true,
    });
    expect(setThreadPin).not.toHaveBeenCalled();
    expect(result.current.threads.find((thread) => !thread.federation)?.pinnedRank)
      .toBeUndefined();
    expect(result.current.threads.find((thread) => thread.federation)?.pinnedRank)
      .toBe("1024");
  });

  it("pins through the owner in a remote-viewer window", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    (window as typeof window & {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 1_000,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-remote",
          title: "Remote thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          federation: {
            instanceLabel: "Remote Mac",
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "thread-remote",
            },
          },
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const setThreadPin = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-remote",
      pinnedRank: "1024",
    }));
    const setRemoteThreadLocalPin = vi.fn(async () => ({
      ref: {
        backend: "codex" as const,
        target: federationTarget,
        threadId: "thread-remote",
      },
      pinnedRank: "1024",
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      setThreadPin,
      setRemoteThreadLocalPin,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.id).toBe("thread-remote");
    });
    await act(async () => {
      await result.current.setThreadPin(result.current.threads[0]!, true);
    });

    // Remote-viewer window: operating the OWNER's pinned section is
    // intended, so the owner-routing API carries the federation target.
    expect(setThreadPin).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-remote",
      federationTarget,
      pinned: true,
    });
    expect(setRemoteThreadLocalPin).not.toHaveBeenCalled();
  });

  it("adds reactions through the owner in a remote-viewer window", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    (window as typeof window & {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: 1_000,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-remote",
          title: "Remote thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          reactions: ["✋"],
          inbox: { inInbox: false },
          federation: {
            instanceLabel: "Remote Mac",
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "thread-remote",
            },
          },
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const setThreadReaction = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-remote",
      reactions: ["✋", "👀"],
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      setThreadReaction,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.reactions).toEqual(["✋"]);
    });
    await act(async () => {
      await result.current.setThreadReaction(
        result.current.threads[0]!,
        "👀",
        true,
      );
    });

    expect(setThreadReaction).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget,
      threadId: "thread-remote",
      emoji: "👀",
      present: true,
    });
    expect(result.current.threads[0]?.reactions).toEqual(["✋", "👀"]);
  });

  it("serializes rapid multi-select reaction toggles and preserves newer pending toggles across stale responses and notifications", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    let ownerReactions: string[] = [];
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "Multi-select thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
          updatedAt: 1_000,
          reactions: ownerReactions,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const deferreds: {
      request: Parameters<NonNullable<DesktopApi["setThreadReaction"]>>[0];
      resolve: (value: { backend: "codex"; threadId: string; reactions: string[] }) => void;
    }[] = [];
    const setThreadReaction = vi.fn(
      (request: Parameters<NonNullable<DesktopApi["setThreadReaction"]>>[0]) =>
        new Promise<{ backend: "codex"; threadId: string; reactions: string[] }>(
          (resolve) => {
            deferreds.push({
              request,
              resolve: (response) => {
                ownerReactions = response.reactions;
                resolve(response);
              },
            });
          },
        ),
    );
    const desktopApi: DesktopApi = {
      readPopulation,
      setThreadReaction,
      onAgentEvent: (handler) => {
        agentEventHandler = handler;
        return () => {
          agentEventHandler = undefined;
        };
      },
    };
    const refreshTasks = new Set<() => void>();
    const { result } = renderHook(() => useThreadNavigation(desktopApi, {
      scheduleNavigationRefresh: (task) => {
        refreshTasks.add(task);
        return () => { refreshTasks.delete(task); };
      },
    }));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(1);
    });

    const initialThread = result.current.threads[0]!;
    let firstPromise!: Promise<void>;
    let secondPromise!: Promise<void>;
    let thirdPromise!: Promise<void>;

    // Fire three rapid toggles against the same stale thread snapshot before
    // the first IPC returns: +👍, +🚀, -👍.
    act(() => {
      firstPromise = result.current.setThreadReaction(initialThread, "👍", true);
      secondPromise = result.current.setThreadReaction(initialThread, "🚀", true);
      thirdPromise = result.current.setThreadReaction(initialThread, "👍", false);
    });

    // Optimistic updates compose from live state rather than clobbering each other.
    expect(result.current.threads[0]?.reactions).toEqual(["🚀"]);
    // Only the first request is in flight until it completes (per-thread serialization).
    expect(setThreadReaction).toHaveBeenCalledTimes(1);
    expect(deferreds[0]?.request.emoji).toBe("👍");
    expect(deferreds[0]?.request.present).toBe(true);

    // Stale notification from the first mutation must not snap 👍 back on or drop 🚀.
    act(() => {
      ownerReactions = ["👍"];
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/reactions/updated",
          params: {
            threadId: "thread-1",
            reactions: ownerReactions,
          },
        },
      } as never);
    });
    expect(result.current.threads[0]?.reactions).toEqual(["🚀"]);

    // First response settles with ["👍"]; queued toggles (+🚀, -👍) stay applied
    // and the second request now starts.
    await act(async () => {
      deferreds[0]!.resolve({
        backend: "codex",
        threadId: "thread-1",
        reactions: ["👍"],
      });
      await firstPromise;
    });
    expect(result.current.threads[0]?.reactions).toEqual(["🚀"]);
    expect(setThreadReaction).toHaveBeenCalledTimes(2);
    expect(deferreds[1]?.request.emoji).toBe("🚀");
    expect(deferreds[1]?.request.present).toBe(true);

    // Second response settles with ["👍", "🚀"]; pending -👍 stays applied and
    // the third request starts.
    await act(async () => {
      deferreds[1]!.resolve({
        backend: "codex",
        threadId: "thread-1",
        reactions: ["👍", "🚀"],
      });
      await secondPromise;
    });
    expect(result.current.threads[0]?.reactions).toEqual(["🚀"]);
    expect(setThreadReaction).toHaveBeenCalledTimes(3);
    expect(deferreds[2]?.request.emoji).toBe("👍");
    expect(deferreds[2]?.request.present).toBe(false);

    // Third response settles cleanly with ["🚀"].
    await act(async () => {
      deferreds[2]!.resolve({
        backend: "codex",
        threadId: "thread-1",
        reactions: ["🚀"],
      });
      await thirdPromise;
    });
    expect(result.current.threads[0]?.reactions).toEqual(["🚀"]);

    // Run the refresh queued by the first notification only after all writes
    // have settled. The owner page must now include those committed writes.
    expect(refreshTasks.size).toBe(1);
    const [refresh] = refreshTasks;
    refreshTasks.clear();
    const readsBeforeRefresh = readPopulation.mock.calls.length;
    await act(async () => {
      refresh!();
    });
    expect(readPopulation.mock.calls.length).toBeGreaterThan(readsBeforeRefresh);
    expect(result.current.refreshing).toBe(false);
    expect(result.current.threads[0]?.reactions).toEqual(["🚀"]);
  });

  it("marks a remote snapshot unavailable and refreshes it after reconnect", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const listeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    let title = "Before disconnect";
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      federationTarget,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-remote"],
      threads: [
        {
          id: "thread-remote",
          title,
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.title).toBe("Before disconnect");
    });
    expect(result.current.federationTarget).toEqual(federationTarget);

    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          federationTarget,
          notification: {
            method: "federation/peerStatus/changed",
            params: {
              instanceId: "remote-instance",
              status: "disconnected",
              unavailableReason: "Federation gateway connection closed.",
            },
          },
        });
      }
    });

    expect(result.current.error).toBe("Federation gateway connection closed.");
    expect(result.current.selectedThread?.title).toBe("Before disconnect");

    title = "After reconnect";
    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          federationTarget,
          notification: {
            method: "federation/peerStatus/changed",
            params: {
              instanceId: "remote-instance",
              status: "connected",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
      expect(result.current.selectedThread?.title).toBe("After reconnect");
      expect(result.current.error).toBeUndefined();
    });
    expect(result.current.federationTarget).toEqual(federationTarget);
  });

  it("reconciles a status-only remote thread change after reconnect", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const listeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    let peerStatus: "connected" | "disconnected" = "connected";
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      federationTarget,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-remote"],
      threads: [
        {
          id: "thread-remote",
          title: "Unchanged remote title",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
          federation: {
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "thread-remote",
            },
            instanceLabel: "Remote fixture",
            peerStatus,
          },
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.federation?.peerStatus).toBe(
        "connected",
      );
    });

    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          federationTarget,
          notification: {
            method: "federation/peerStatus/changed",
            params: {
              instanceId: "remote-instance",
              status: "disconnected",
              unavailableReason: "Federation gateway connection closed.",
            },
          },
        });
      }
    });

    expect(result.current.selectedThread?.federation?.peerStatus).toBe(
      "disconnected",
    );
    await act(async () => {
      await result.current.refresh();
    });
    expect(readPopulation).toHaveBeenCalledTimes(1);

    peerStatus = "connected";
    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          federationTarget,
          notification: {
            method: "federation/peerStatus/changed",
            params: {
              instanceId: "remote-instance",
              status: "connected",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
      expect(result.current.selectedThread?.federation?.peerStatus).toBe(
        "connected",
      );
      expect(result.current.error).toBeUndefined();
    });
  });

  it("keeps a mounted remote thread dimmed until reconnect restamps its capabilities", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const listeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    // What the main process stamps on each read: an owner that is away
    // grants nothing it can act on, as `heldOfflineThread` stamps it.
    let peerStatus: "connected" | "disconnected" = "connected";
    let capabilities: Array<"thread_navigation" | "turn_control"> = [
      "thread_navigation",
      "turn_control",
    ];
    let readGate: Promise<void> = Promise.resolve();
    const readPopulation = vi.fn(async () => {
      await readGate;
      return {
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: ["codex:thread-local", "codex:thread-remote"],
        threads: [
          {
            id: "thread-local",
            title: "Local thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: { inInbox: true },
          },
          {
            id: "thread-remote",
            title: "Mounted remote thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: { inInbox: true },
            federation: {
              ref: {
                backend: "codex" as const,
                target: federationTarget,
                threadId: "thread-remote",
              },
              instanceLabel: "Remote fixture",
              peerStatus,
              capabilities: [...capabilities],
            },
          },
        ],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      };
    });
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };
    const emitPeerStatus = (
      status: "connected" | "disconnected",
      unavailableReason?: string,
    ): void => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          federationTarget,
          notification: {
            method: "federation/peerStatus/changed",
            params: {
              instanceId: "remote-instance",
              status,
              ...(unavailableReason ? { unavailableReason } : {}),
            },
          },
        });
      }
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[1]?.federation?.peerStatus).toBe(
        "connected",
      );
    });

    act(() => {
      emitPeerStatus("disconnected", "Federation gateway connection closed.");
    });

    expect(result.current.threads[0]?.federation).toBeUndefined();
    expect(result.current.threads[1]?.federation?.peerStatus).toBe(
      "disconnected",
    );
    // A mounted peer going away must not turn the otherwise-local main
    // window into a global navigation error surface.
    expect(result.current.error).toBeUndefined();

    // A read while the owner is away serves the held row.
    peerStatus = "disconnected";
    capabilities = [];
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.threads[1]?.federation).toMatchObject({
      peerStatus: "disconnected",
      capabilities: [],
    });

    // The owner returns. Hold the reconnect read open to observe the rows
    // before the main process restamps them.
    let releaseRead!: () => void;
    readGate = new Promise((resolve) => {
      releaseRead = resolve;
    });
    peerStatus = "connected";
    capabilities = ["thread_navigation", "turn_control"];
    act(() => {
      emitPeerStatus("connected");
    });

    // The event carries no capabilities. Undimming the row now would show
    // it ready while its menu still withholds Rename and Mark Unread.
    expect(result.current.threads[1]?.federation).toMatchObject({
      peerStatus: "disconnected",
      capabilities: [],
    });

    await act(async () => {
      releaseRead();
    });
    await waitFor(() => {
      expect(result.current.threads[1]?.federation).toMatchObject({
        peerStatus: "connected",
        capabilities: ["thread_navigation", "turn_control"],
      });
    });
  });

  it("recovers bounded remote reads after its route reconnects", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const listeners = new Set<(event: AgentEvent) => void>();
    const snapshot = {
      backend: "all" as const,
      federationTarget,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-remote"],
      threads: [
        {
          id: "thread-remote",
          title: "Recovered remotely",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    const readPopulation = vi.fn()
      .mockRejectedValueOnce(new Error("Unexpected server response: 502"))
      .mockResolvedValue(snapshot);
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.error).toBe("Unexpected server response: 502");
    });
    for (const status of ["disconnected", "connected"] as const) {
      await act(async () => {
        for (const listener of listeners) listener({ backend: "codex", federationTarget,
          notification: { method: "federation/peerStatus/changed", params: { instanceId: federationTarget.instanceId, status } } });
      });
    }
    await waitFor(() => {
      expect(result.current.selectedThread?.title).toBe("Recovered remotely");
      expect(result.current.error).toBeUndefined();
    });
    expect(readPopulation).toHaveBeenCalledTimes(2);
  });

  it("surfaces archive worktree cleanup failures returned by the desktop bridge", async () => {
    let archived = false;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: archived
        ? []
        : [
            {
              id: "thread-archived",
              title: "Archive me",
              titleSource: "explicit" as const,
              summary: "This thread has a worktree",
              source: "codex" as const,
              linkedDirectories: [
                {
                  id: "directory:/repo/app",
                  label: "app",
                  path: "/repo/app",
                  kind: "worktree" as const,
                  worktreePath: "/repo/.worktrees/archive-me",
                },
              ],
              inbox: {
                inInbox: false,
              },
              updatedAt: 1_000,
            },
          ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const archiveThread = vi.fn(async () => {
      archived = true;
      return {
        backend: "codex" as const,
        threadId: "thread-archived",
        archivedAt: 3_000,
        cleanup: [
          {
            worktreePath: "/repo/.worktrees/archive-me",
            removedWorktree: false,
            deletedBranch: false,
            error: "Worktree is not registered with Git",
          },
        ],
      };
    });

    const desktopApi: DesktopApi = {
      archiveThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const onThreadActionError = vi.fn();
    const { result } = renderHook(() =>
      useThreadNavigation(desktopApi, { onThreadActionError }),
    );

    await waitFor(() => {
      expect(result.current.threads.map((thread) => thread.id)).toEqual([
        "thread-archived",
      ]);
    });

    await act(async () => {
      await result.current.archiveThread(result.current.threads[0]!);
    });

    expect(latestThreadActionError(onThreadActionError, "archive-thread")).toBeUndefined();
    expect(result.current.archiveThreadNotice).toMatchObject({
      title: "Worktree cleanup skipped",
      message: "Thread archived. The worktree cleanup did not complete.",
      threadLink: { threadId: "thread-archived" },
      facts: expect.arrayContaining([{ label: "Worktree 1", value: "/repo/.worktrees/archive-me\nWorktree is not registered with Git" }]),
    });
  });

  it("surfaces archive cleanup metadata lookup skips without requiring a worktree path", async () => {
    let archived = false;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: archived
        ? []
        : [
            {
              id: "thread-archived",
              title: "Archive me",
              titleSource: "explicit" as const,
              summary: "Archive remains available without cleanup metadata",
              source: "codex" as const,
              linkedDirectories: [],
              inbox: {
                inInbox: false,
              },
              updatedAt: 1_000,
            },
          ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const archiveThread = vi.fn(async () => {
      archived = true;
      return {
        backend: "codex" as const,
        threadId: "thread-archived",
        archivedAt: 3_000,
        cleanup: [
          {
            removedWorktree: false,
            deletedBranch: false,
            skippedReason:
              "Unable to load thread metadata for archive cleanup: thread list unavailable",
          },
        ],
      };
    });

    const desktopApi: DesktopApi = {
      archiveThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const onThreadActionError = vi.fn();
    const { result } = renderHook(() =>
      useThreadNavigation(desktopApi, { onThreadActionError }),
    );

    await waitFor(() => {
      expect(result.current.threads.map((thread) => thread.id)).toEqual([
        "thread-archived",
      ]);
    });

    await act(async () => {
      await result.current.archiveThread(result.current.threads[0]!);
    });

    expect(latestThreadActionError(onThreadActionError, "archive-thread")).toBeUndefined();
    expect(result.current.archiveThreadNotice).toMatchObject({
      title: "Worktree cleanup skipped",
      message: "Thread archived. The worktree cleanup did not complete.",
      facts: expect.arrayContaining([{ label: "Cleanup 1", value: "Unable to load thread metadata for archive cleanup: thread list unavailable" }]),
    });
  });

  it("keeps expected shared-worktree results silent while surfacing cleanup failures", async () => {
    let archived = false;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: archived
        ? []
        : [
            {
              id: "thread-archived",
              title: "Archive me",
              titleSource: "explicit" as const,
              source: "codex" as const,
              linkedDirectories: [],
              inbox: { inInbox: false },
              updatedAt: 1_000,
            },
          ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const archiveThread = vi.fn(async () => {
      archived = true;
      return {
        backend: "codex" as const,
        threadId: "thread-archived",
        archivedAt: 3_000,
        cleanup: [
          {
            worktreePath: "/repo/.worktrees/shared",
            removedWorktree: false,
            deletedBranch: false,
            skippedReason: "Worktree is still used by another active thread: thread-parent.",
          },
        ],
      };
    });

    const desktopApi: DesktopApi = {
      archiveThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const onThreadActionError = vi.fn();
    const { result } = renderHook(() =>
      useThreadNavigation(desktopApi, { onThreadActionError }),
    );

    await waitFor(() => {
      expect(result.current.threads.map((thread) => thread.id)).toEqual([
        "thread-archived",
      ]);
    });

    await act(async () => {
      await result.current.archiveThread(result.current.threads[0]!);
    });

    expect(latestThreadActionError(onThreadActionError, "archive-thread")).toBeUndefined();
    expect(result.current.archiveThreadNotice).toBeUndefined();

    archiveThread.mockImplementationOnce(async () => ({
      backend: "codex" as const, threadId: "thread-archived", archivedAt: 3_000,
      cleanup: [
        { worktreePath: "/repo/.worktrees/shared", removedWorktree: false, deletedBranch: false,
          skippedReason: "Worktree is still used by another active thread: thread-parent." },
        { worktreePath: "/repo/.worktrees/failed", removedWorktree: false, deletedBranch: false,
          skippedReason: "Snapshot creation failed." },
      ],
    }));
    await act(async () => {
      await result.current.archiveThread({ id: "thread-archived", source: "codex", title: "Archive me", titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false } });
    });
    expect(result.current.archiveThreadNotice).toMatchObject({
      title: "Worktree cleanup skipped",
      facts: expect.arrayContaining([{ label: "Worktree 1", value: "/repo/.worktrees/failed\nSnapshot creation failed." }]),
    });

    act(() => {
      result.current.dismissArchiveThreadNotice();
    });
    expect(result.current.archiveThreadNotice).toBeUndefined();
  });

  it("keeps a nested tray intact until the owner publishes promoted children", async () => {
    let archived = false;
    let releaseArchive!: () => void;
    const archiveGate = new Promise<void>((resolve) => { releaseArchive = resolve; });
    let releaseOwnerPage!: () => void;
    const ownerPageGate = new Promise<void>((resolve) => { releaseOwnerPage = resolve; });
    let ownerReadStarted = false;
    const listeners = new Set<(event: AgentEvent) => void>();
    const rows: NavigationThreadSummary[] = ["root", "before", "parent", "survivor", "after"].map((id, index) => ({
      id, source: "codex", title: id, titleSource: "explicit", linkedDirectories: [],
      inbox: { inInbox: false }, createdAt: index, updatedAt: index,
      ...(id === "root" ? { subthreadOrder: ["before", "parent", "after"] }
        : { parentThreadId: id === "survivor" ? "parent" : "root", parentThreadBackend: "codex" }),
    }));
    const readPopulation = vi.fn(async (): Promise<NavigationSnapshot> => {
      if (archived) {
        ownerReadStarted = true;
        await ownerPageGate;
      }
      return {
        backend: "all", fetchedAt: Date.now(), unchanged: false, inboxThreadKeys: [], directories: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" },
        threads: archived ? rows.filter((row) => row.id !== "parent").map((row) => row.id === "root"
          ? { ...row, subthreadOrder: ["before", "survivor", "after"] }
          : row.id === "survivor" ? { ...row, parentThreadId: "root" } : row) : rows,
      };
    });
    const archiveThread = vi.fn(async () => {
      await archiveGate;
      archived = true;
      return { backend: "codex" as const, threadId: "parent", archivedAt: 1000, cleanup: [] };
    });
    const api: DesktopApi = { readPopulation, archiveThread, onAgentEvent: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    } };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => {
      expect(result.current.threads).toHaveLength(5);
      expect([...result.current.pagedNavigation.resources.values()].some(({ state }) =>
        state.request.query.kind === "children" && state.request.query.parent.threadId === "root")).toBe(true);
    });
    let operation!: ReturnType<typeof result.current.archiveThread>;
    act(() => { operation = result.current.archiveThread(result.current.threads.find((row) => row.id === "parent")!); });
    expect(result.current.threads.map((row) => row.id)).toContain("parent");
    expect(result.current.threads.find((row) => row.id === "survivor")?.parentThreadId).toBe("parent");
    act(() => { releaseArchive(); });
    await waitFor(() => expect(ownerReadStarted).toBe(true));
    act(() => {
      for (const listener of listeners) listener({ backend: "codex",
        notification: { method: "thread/archived", params: { threadId: "parent" } } });
    });
    expect(result.current.threads.map((row) => row.id)).toContain("parent");
    expect(result.current.threads.find((row) => row.id === "survivor")?.parentThreadId).toBe("parent");
    await act(async () => { releaseOwnerPage(); await operation; });
    await waitFor(() => {
      expect(result.current.threads.map((row) => row.id)).not.toContain("parent");
      expect(result.current.threads.find((row) => row.id === "survivor")?.parentThreadId).toBe("root");
    });
  });

  it("archives sub-threads before the parent when archiving a group", async () => {
    const archivedThreadIds = new Set<string>();
    const parentThread = {
      id: "thread-parent",
      title: "Parent thread",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [],
      inbox: { inInbox: false },
      updatedAt: 1_000,
    };
    const childThread = {
      id: "thread-child",
      title: "Child thread",
      titleSource: "explicit" as const,
      parentThreadId: "thread-parent",
      source: "codex" as const,
      linkedDirectories: [],
      inbox: { inInbox: false },
      updatedAt: 2_000,
    };
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [parentThread, childThread].filter(
        (thread) => !archivedThreadIds.has(thread.id),
      ),
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const archiveThread = vi.fn(async (request: { threadId: string }) => {
      archivedThreadIds.add(request.threadId);
      return {
        backend: "codex" as const,
        threadId: request.threadId,
        archivedAt: 3_000,
        cleanup: [],
      };
    });

    const desktopApi: DesktopApi = {
      archiveThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads.map((thread) => thread.id).sort()).toEqual([
        "thread-child",
        "thread-parent",
      ]);
    });

    await act(async () => {
      await result.current.archiveThread(result.current.threads.find((thread) => thread.id === "thread-parent")!, {
        includeSubthreads: true,
      });
    });

    expect(archiveThread.mock.calls.map(([request]) => request.threadId)).toEqual([
      "thread-child",
      "thread-parent",
    ]);
    await waitFor(() => {
      expect(result.current.threads).toEqual([]);
    });
  });

  it("forks a child as a child of the card it was spawned from", async () => {
    const worktree = {
      id: "wt",
      label: "Repo",
      path: "/repo",
      worktreePath: "/wt/repo",
      kind: "worktree" as const,
    };
    const rootThread = {
      id: "thread-root",
      title: "Root thread",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [worktree],
      inbox: { inInbox: false },
      updatedAt: 1_000,
      createdAt: 1_000,
      subthreadOrder: ["thread-a", "thread-b"],
    };
    const childA = {
      id: "thread-a",
      title: "Child A",
      titleSource: "explicit" as const,
      parentThreadId: "thread-root",
      source: "codex" as const,
      linkedDirectories: [worktree],
      inbox: { inInbox: false },
      updatedAt: 2_000,
      createdAt: 2_000,
    };
    const childB = { ...childA, id: "thread-b", title: "Child B", createdAt: 3_000 };

    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [rootThread, childA, childB],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const forkThread = vi.fn(
      async (request: { parentThreadId?: string; sourceThreadId: string }) => ({
        backend: "codex" as const,
        sourceThreadId: request.sourceThreadId,
        threadId: "thread-fork",
        executionMode: "default" as const,
        workMode: "local" as const,
      }),
    );
    const updateSubthreadOrder = vi.fn(
      async (request: {
        backend?: string;
        parentThreadId: string;
        threadIds?: string[];
      }) => ({
        backend: "codex" as const,
        parentThreadId: request.parentThreadId,
        threadIds: ["thread-a", "thread-fork", "thread-b"],
      }),
    );

    const desktopApi: DesktopApi = {
      ...actionDetailApi(childA, childB, rootThread),
      readPopulation,
      forkThread,
      updateSubthreadOrder,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads.map((thread) => thread.id)).toContain("thread-root");
    });

    const sourceChild = childA;
    await act(async () => {
      await result.current.forkThread(sourceChild, "same-worktree");
    });

    // The fork's parent is the card it was spawned from. This used to record
    // the group *root* instead, which made the fork a sibling of its own
    // source — and left it parentless whenever that root was a peer's thread.
    expect(forkThread).toHaveBeenCalledTimes(1);
    expect(forkThread.mock.calls[0]![0]).toMatchObject({
      parentThreadId: "thread-a",
      sourceThreadId: "thread-a",
    });

    // The new thread opens its source's own tray, directly below that card.
    expect(updateSubthreadOrder).toHaveBeenCalledTimes(1);
    expect(updateSubthreadOrder.mock.calls[0]![0]).toMatchObject({
      parentThreadId: "thread-a",
      insertAfter: { threadId: "thread-fork", sourceThreadId: "thread-a" },
    });
    // A fork from the tip names no turn; Fork from here names the reply's.
    expect(forkThread.mock.calls[0]![0]).not.toHaveProperty("lastTurnId");
    expect(result.current.selectedItemKey).toContain("thread-fork");

    await act(async () => {
      await result.current.forkThread(sourceChild, "same-worktree", { lastTurnId: "turn-7" });
    });
    expect(forkThread).toHaveBeenCalledTimes(2);
    expect(forkThread.mock.calls[1]![0]).toMatchObject({
      sourceThreadId: "thread-a",
      lastTurnId: "turn-7",
    });
    expect(forkThread.mock.calls[1]![0]).not.toHaveProperty("beforeTurnId");
  });

  it("parents a locally created child to its local card, not the remote root", async () => {
    const rootTarget = {
      scope: "remote" as const,
      instanceId: "root-owner",
    };
    const worktree = {
      id: "wt",
      label: "Repo",
      path: "/repo",
      worktreePath: "/wt/repo",
      kind: "worktree" as const,
    };
    const remoteRoot: NavigationThreadSummary = {
      id: "thread-root",
      title: "Remote root",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [worktree],
      inbox: { inInbox: false },
      subthreadOrder: ["thread-local-child"],
      federation: {
        capabilities: ["thread_navigation", "thread_grouping"],
        ref: {
          backend: "codex",
          target: rootTarget,
          threadId: "thread-root",
        },
        instanceLabel: "Root Mac",
      },
    };
    const localChild: NavigationThreadSummary = {
      ...remoteRoot,
      id: "thread-local-child",
      title: "Local child",
      parentThreadId: "thread-root",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "root-owner",
      federation: undefined,
    };
    const directoryKey =
      "subthread:codex:thread-local-child:same-worktree";
    const launchpad = {
      directoryKey,
      directoryKind: "directory" as const,
      directoryLabel: "Repo",
      directoryPath: "/wt/repo",
      workMode: "local" as const,
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "",
      createdAt: 1,
      updatedAt: 1,
    };
    // Both mocks name the fields the assertions read, so an absent
    // `parentThreadInstanceId` is checkable rather than an `any`.
    type ParentLinkRequest = {
      parentThreadId?: string;
      parentThreadInstanceId?: string;
    };
    const ensureDirectoryLaunchpad = vi.fn(async (_request: ParentLinkRequest) => ({
      launchpad,
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const updateDirectoryLaunchpad = vi.fn(async (request) => ({
      launchpad: { ...launchpad, ...request.patch, updatedAt: 2 },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const forkThread = vi.fn(async (_request: ParentLinkRequest) => ({
      backend: "codex" as const,
      sourceThreadId: "thread-local-child",
      threadId: "thread-fork",
      executionMode: "default" as const,
      workMode: "local" as const,
    }));
    const updateSubthreadOrder = vi.fn(async (request) => ({
      backend: "codex" as const,
      parentThreadId: request.parentThreadId,
      threadIds: request.threadIds,
    }));
    const desktopApi: DesktopApi = {
      ...actionDetailApi(localChild, remoteRoot),
      ensureDirectoryLaunchpad,
      forkThread,
      readPopulation: vi.fn(async () => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [remoteRoot, localChild],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })),
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
      updateSubthreadOrder,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(2));

    await act(async () => {
      await result.current.createSubthread(localChild, "same-worktree");
    });
    // `localChild` lives on this instance, so the new thread's parent link is
    // instance-local. Walking to the remote root instead used to record the
    // grandparent's owner as the parent's instance, which made the child a
    // sibling of its own source and stranded it when that root was a peer's.
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        federationTarget: undefined,
        parentThreadId: "thread-local-child",
      }),
    );
    expect(
      ensureDirectoryLaunchpad.mock.calls[0]![0],
    ).not.toHaveProperty("parentThreadInstanceId");
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: expect.objectContaining({
          federationTarget: undefined,
          parentThreadId: "thread-local-child",
          parentThreadInstanceId: undefined,
        }),
      }),
    );

    await act(async () => {
      await result.current.forkThread(localChild, "same-worktree");
    });
    expect(forkThread).toHaveBeenCalledWith(
      expect.objectContaining({
        federationTarget: undefined,
        parentThreadId: "thread-local-child",
      }),
    );
    expect(forkThread.mock.calls[0]![0]).not.toHaveProperty(
      "parentThreadInstanceId",
    );
    // The order write follows the parent, so it stays local too. It used to be
    // sent to `rootTarget` — the peer that owns the grandparent.
    expect(updateSubthreadOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        federationTarget: undefined,
        parentThreadId: "thread-local-child",
      }),
    );
  });

  it("does not route grouping mutations to a legacy remote peer", async () => {
    const target = {
      scope: "remote" as const,
      instanceId: "legacy-owner",
    };
    const remoteParent: NavigationThreadSummary = {
      id: "thread-root",
      title: "Legacy remote root",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: false },
      subthreadOrder: ["thread-a", "thread-b"],
      subthreadsCollapsed: false,
      federation: {
        capabilities: ["thread_navigation"],
        instanceLabel: "Legacy Mac",
        ref: {
          backend: "codex",
          target,
          threadId: "thread-root",
        },
      },
    };
    const updateSubthreadOrder = vi.fn();
    const setSubthreadsCollapsed = vi.fn();
    const desktopApi = {
      readPopulation: vi.fn(async () => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [remoteParent],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })),
      onAgentEvent: () => () => undefined,
      updateSubthreadOrder,
      setSubthreadsCollapsed,
    } as unknown as DesktopApi;
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(1));

    await act(async () => {
      await result.current.updateSubthreadOrder(remoteParent, {
        threadId: "thread-b", anchorThreadId: "thread-a", placement: "before",
      });
      await result.current.setSubthreadsCollapsed(remoteParent, true);
    });

    expect(updateSubthreadOrder).not.toHaveBeenCalled();
    expect(setSubthreadsCollapsed).not.toHaveBeenCalled();
    expect(result.current.threads[0]).toMatchObject({
      subthreadsCollapsed: false,
    });
    expect(result.current.threads[0]?.subthreadOrder).toBeUndefined();
    await waitFor(() => expect(result.current.selectedThread?.subthreadOrder).toEqual(["thread-a", "thread-b"]));
  });

  it("pins unlinked siblings together immediately above their pinned parent", async () => {
    const pinnedBefore = {
      id: "thread-before",
      title: "Pinned before",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [],
      inbox: { inInbox: false },
      pinnedRank: "1024",
    };
    const parent = {
      ...pinnedBefore,
      id: "thread-parent",
      title: "Pinned parent",
      pinnedRank: "2048",
      subthreadOrder: ["thread-child-a", "thread-child-b"],
      federation: {
        ref: {
          backend: "codex" as const,
          target: { scope: "remote" as const, instanceId: "parent-owner" },
          threadId: "thread-parent",
        },
        instanceLabel: "Parent Mac",
      },
    };
    const childA = {
      ...pinnedBefore,
      id: "thread-child-a",
      title: "Child A",
      pinnedRank: undefined,
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex" as const,
      parentThreadInstanceId: "parent-owner",
    };
    const childB = { ...childA, id: "thread-child-b", title: "Child B" };
    const snapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [pinnedBefore, parent, childA, childB],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    const setThreadParent = vi.fn(async (request: { threadId: string }) => ({
      backend: "codex" as const,
      threadId: request.threadId,
    }));
    const reorderThreadPins = vi.fn(async () => ({
      pinnedRanks: {
        "codex:thread-before": "1024",
        "codex:thread-child-a": "2048",
        "codex:thread-child-b": "3072",
        "codex:thread-parent": "4096",
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => snapshot),
      onAgentEvent: () => () => undefined,
      reorderThreadPins,
      setThreadParent,
      setThreadPin: async (request) => ({ backend: "codex", threadId: request.threadId, pinnedRank: "10000" }),
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(4));

    await act(async () => {
      await result.current.unlinkThreads([childB, childA]);
    });

    expect(setThreadParent.mock.calls.map(([request]) => request)).toEqual([
      { backend: "codex", federationTarget: { scope: "local" }, threadId: "thread-child-a",
        expectedParent: { backend: "codex", threadId: "thread-parent", instanceId: "parent-owner" } },
      { backend: "codex", federationTarget: { scope: "local" }, threadId: "thread-child-b",
        expectedParent: { backend: "codex", threadId: "thread-parent", instanceId: "parent-owner" } },
    ]);
    expect(reorderThreadPins.mock.calls).toEqual([
      [{ federationTarget: { scope: "local" }, move: { key: "codex:thread-child-a",
        anchorKey: "remote:parent-owner:codex:thread-parent", placement: "before" } }],
      [{ federationTarget: { scope: "local" }, move: { key: "codex:thread-child-b",
        anchorKey: "remote:parent-owner:codex:thread-parent", placement: "before" } }],
    ]);
  });

  it("routes remote-child unlinking to its owner", async () => {
    const remoteTarget = {
      scope: "remote" as const,
      instanceId: "child-owner",
    };
    const parent = {
      id: "thread-parent",
      title: "Local parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [],
      inbox: { inInbox: false },
      pinnedRank: "1024",
    };
    const child: NavigationThreadSummary = {
      ...parent,
      id: "thread-child",
      title: "Remote child",
      pinnedRank: undefined,
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "viewer",
      federation: {
        ref: {
          backend: "codex",
          target: remoteTarget,
          threadId: "thread-child",
        },
        instanceLabel: "Child Mac",
        derivedFromMountedParent: true,
      },
    };
    const snapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [parent, child],
      directories: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    };
    const setThreadParent = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-child",
    }));
    const addRemoteThreadPin = vi.fn(async () => ({
      pin: {
        ref: child.federation!.ref,
        instanceLabel: "Child Mac",
        pinnedVia: "explicit" as const,
        addedAt: Date.now(),
      },
    }));
    const reorderThreadPins = vi.fn(async () => ({ pinnedRanks: {} }));
    const desktopApi: DesktopApi = {
      addRemoteThreadPin,
      readFederationHealth: async () => ({ health: { enabled: true, role: "client", status: "connected", instanceId: "viewer", peers: [] } }),
      setThreadPin: async (request) => ({ backend: "codex", threadId: request.threadId, pinnedRank: "2048" }),
      setRemoteThreadLocalPin: async () => ({ ref: child.federation!.ref, pinnedRank: "2048" }),
      readPopulation: vi.fn(async () => snapshot),
      onAgentEvent: () => () => undefined,
      reorderThreadPins,
      setThreadParent,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(2));

    await act(async () => {
      await result.current.unlinkThreads([child]);
    });

    expect(setThreadParent).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: remoteTarget,
      threadId: "thread-child",
      expectedParent: { backend: "codex", threadId: "thread-parent", instanceId: "viewer" },
    });
    expect(addRemoteThreadPin).toHaveBeenCalledWith({
      ref: child.federation?.ref,
      instanceLabel: "Child Mac",
      summary: child,
    });
    expect(addRemoteThreadPin.mock.invocationCallOrder[0]).toBeLessThan(
      setThreadParent.mock.invocationCallOrder[0]!,
    );
    expect(reorderThreadPins).toHaveBeenCalledWith({
      federationTarget: { scope: "local" },
      move: { key: "remote:child-owner:codex:thread-child", anchorKey: "codex:thread-parent", placement: "before" },
    });
  });

  it("names this machine as the parent's owner when a peer's thread moves under a local thread", async () => {
    const remoteTarget = { scope: "remote" as const, instanceId: "windows-peer" };
    const parent: NavigationThreadSummary = {
      id: "thread-root",
      title: "Root",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: false },
    };
    const peerThread: NavigationThreadSummary = {
      ...parent,
      id: "thread-peer",
      title: "Windows E2E",
      parentThreadId: "thread-other",
      parentThreadBackend: "claude",
      parentThreadInstanceId: "viewer",
      federation: {
        ref: { backend: "codex", target: remoteTarget, threadId: "thread-peer" },
        instanceLabel: "Win PC / dev",
        capabilities: ["thread_grouping"],
      },
    };
    const snapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [parent, peerThread],
      directories: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    };
    const setThreadParent = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-peer",
      parentThreadId: "thread-root",
      parentThreadBackend: "codex" as const,
      parentThreadInstanceId: "viewer",
    }));
    const desktopApi: DesktopApi = {
      readFederationHealth: async () => ({ health: { enabled: true, role: "client", status: "connected", instanceId: "viewer", peers: [] } }),
      readPopulation: vi.fn(async () => snapshot),
      onAgentEvent: () => () => undefined,
      setThreadParent,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(2));

    let saved: boolean | undefined;
    await act(async () => {
      saved = await result.current.setThreadParent(peerThread, "thread-root", "codex", true);
    });

    expect(saved).toBe(true);
    expect(setThreadParent).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: remoteTarget,
      threadId: "thread-peer",
      parentThreadId: "thread-root",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "viewer",
    });
  });

  describe("sidebar grouping failures", () => {
    // These actions start from a sidebar row or its context menu, often with
    // the launchpad or a different thread open. Their failures must reach the
    // notice stack, not the model-settings slot only ThreadView renders.
    const parent: NavigationThreadSummary = {
      id: "thread-parent",
      title: "Parent",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: false },
    };
    const child: NavigationThreadSummary = {
      ...parent,
      id: "thread-child",
      title: "Child",
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex",
    };
    const directory = {
      key: "directory:/repo",
      kind: "directory" as const,
      label: "Repo",
      path: "/repo",
      threadKeys: [],
      needsAttentionCount: 0,
      directoryThreadsCollapsed: false,
    };
    const snapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [parent, child],
      directories: [directory],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    };

    it("publishes an unlink failure and clears it when a retry succeeds", async () => {
      const setThreadParent = vi.fn()
        .mockRejectedValueOnce(new Error("Thread parent changed. Refresh and try again."))
        .mockResolvedValue({ backend: "codex", threadId: "thread-child" });
      const desktopApi: DesktopApi = {
        readPopulation: vi.fn(async () => snapshot),
        onAgentEvent: () => () => undefined,
        setThreadParent,
      };
      const onThreadActionError = vi.fn();
      const { result } = renderHook(() =>
        useThreadNavigation(desktopApi, { onThreadActionError }),
      );
      await waitFor(() => expect(result.current.threads).toHaveLength(2));

      await act(async () => {
        await result.current.unlinkThreads([child]);
      });

      expect(latestThreadActionError(onThreadActionError, "unlink-thread")).toBe(
        "Thread parent changed. Refresh and try again.",
      );
      expect(result.current.setThreadModelSettingsError).toBeUndefined();

      await act(async () => {
        await result.current.unlinkThreads([child]);
      });

      expect(setThreadParent).toHaveBeenCalledTimes(2);
      expect(latestThreadActionError(onThreadActionError, "unlink-thread")).toBeUndefined();
    });

    it("publishes a single-thread parent change failure as an unlink failure", async () => {
      const desktopApi: DesktopApi = {
        readPopulation: vi.fn(async () => snapshot),
        onAgentEvent: () => () => undefined,
        setThreadParent: vi.fn(async () => {
          throw new Error("Parent pin placement is not ready");
        }),
      };
      const onThreadActionError = vi.fn();
      const { result } = renderHook(() =>
        useThreadNavigation(desktopApi, { onThreadActionError }),
      );
      await waitFor(() => expect(result.current.threads).toHaveLength(2));

      await act(async () => {
        await result.current.setThreadParent(child, undefined);
      });

      expect(latestThreadActionError(onThreadActionError, "unlink-thread")).toBe(
        "Parent pin placement is not ready",
      );
    });

    it("keeps a bulk pin failure when a later pin in the batch succeeds", async () => {
      const desktopApi: DesktopApi = {
        readPopulation: vi.fn(async () => snapshot),
        onAgentEvent: () => () => undefined,
        setThreadPin: vi.fn(async (request) => {
          if (request.threadId === "thread-parent") throw new Error("Pin store is busy");
          return { backend: "codex" as const, threadId: request.threadId, pinnedRank: "1024" };
        }),
      };
      const onThreadActionError = vi.fn();
      const { result } = renderHook(() =>
        useThreadNavigation(desktopApi, { onThreadActionError }),
      );
      await waitFor(() => expect(result.current.threads).toHaveLength(2));

      await act(async () => {
        await result.current.setThreadPin(parent, true);
        await result.current.setThreadPin(child, true);
      });

      expect(latestThreadActionError(onThreadActionError, "update-pin")).toBe("Pin store is busy");
    });

    it("publishes a pin reorder without a destination instead of a model-settings error", async () => {
      const reorderThreadPins = vi.fn(async () => ({ pinnedRanks: {} }));
      const desktopApi: DesktopApi = {
        readPopulation: vi.fn(async () => snapshot),
        onAgentEvent: () => () => undefined,
        reorderThreadPins,
      };
      const onThreadActionError = vi.fn();
      const { result } = renderHook(() =>
        useThreadNavigation(desktopApi, { onThreadActionError }),
      );
      await waitFor(() => expect(result.current.threads).toHaveLength(2));

      await act(async () => {
        await result.current.reorderThreadPins([]);
      });

      expect(reorderThreadPins).not.toHaveBeenCalled();
      expect(latestThreadActionError(onThreadActionError, "reorder-sidebar")).toBe(
        "A pin move requires an owner-relative destination. Refresh the list and try again.",
      );
      expect(result.current.setThreadModelSettingsError).toBeUndefined();
    });

    it("publishes a failed sub-thread reorder", async () => {
      const desktopApi: DesktopApi = {
        readPopulation: vi.fn(async () => snapshot),
        onAgentEvent: () => () => undefined,
        updateSubthreadOrder: vi.fn(async () => {
          throw new Error("Sub-thread order changed");
        }),
      };
      const onThreadActionError = vi.fn();
      const { result } = renderHook(() =>
        useThreadNavigation(desktopApi, { onThreadActionError }),
      );
      await waitFor(() => expect(result.current.threads).toHaveLength(2));

      await act(async () => {
        await result.current.updateSubthreadOrder(parent, { threadId: "thread-child", anchorThreadId: "thread-other", placement: "before" });
      });

      expect(latestThreadActionError(onThreadActionError, "reorder-sidebar")).toBe(
        "Sub-thread order changed",
      );
    });

    it("publishes a directory collapse save failure instead of a model-settings error", async () => {
      const desktopApi: DesktopApi = {
        readPopulation: vi.fn(async () => snapshot),
        onAgentEvent: () => () => undefined,
        setDirectoryThreadsCollapsed: vi.fn(async () => {
          throw new Error("Config is read-only");
        }),
      };
      const onThreadActionError = vi.fn();
      const { result } = renderHook(() =>
        useThreadNavigation(desktopApi, { onThreadActionError }),
      );
      await waitFor(() => expect(result.current.threads).toHaveLength(2));

      await act(async () => {
        await result.current.setDirectoryThreadsCollapsed(directory, true);
      });

      expect(latestThreadActionError(onThreadActionError, "save-collapsed")).toBe(
        "Config is read-only",
      );
      expect(result.current.setThreadModelSettingsError).toBeUndefined();
    });
  });

  it("restores focus to the selected thread when archive fails", async () => {
    const navigationSnapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-archived",
          title: "Archive target",
          titleSource: "explicit" as const,
          summary: "This thread should regain focus when archive fails",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 2_000,
        },
        {
          id: "thread-fallback",
          title: "Fallback thread",
          titleSource: "explicit" as const,
          summary: "This thread is selected optimistically during archive",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    const readPopulation = vi.fn(async () => navigationSnapshot);
    const archiveThread = vi.fn(async () => {
      throw new Error("Archive failed");
    });

    const desktopApi: DesktopApi = {
      archiveThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const onThreadActionError = vi.fn();
    const { result } = renderHook(() =>
      useThreadNavigation(desktopApi, { onThreadActionError }),
    );

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-archived");
    });

    await act(async () => {
      await result.current.archiveThread(result.current.threads.find((thread) => thread.id === "thread-archived")!);
    });

    expect(latestThreadActionError(onThreadActionError, "archive-thread")).toBe("Archive failed");
    expect(result.current.threads.map((thread) => thread.id).sort()).toEqual([
      "thread-archived",
      "thread-fallback",
    ]);
    expect(result.current.selectedThread?.id).toBe("thread-archived");
  });

  it("renames a thread and refreshes navigation with the explicit title", async () => {
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = {
      scope: "remote",
      instanceId: "remote-instance",
    };
    let threadTitle = "First thread";
    const renameThread = vi.fn(async ({ name }: { name: string }) => {
      threadTitle = name;
      return {
        backend: "codex" as const,
        threadId: "thread-1",
        renamedAt: Date.now(),
      };
    });
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: threadTitle,
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen: vi.fn(async () => ({
        backend: "codex",
        threadId: "thread-1",
        seenAt: Date.now(),
      })),
      renameThread,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.title).toBe("First thread");
    });

    await act(async () => {
      await result.current.renameThread(result.current.threads[0]!, "  Renamed thread  ");
    });

    expect(renameThread).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: {
        scope: "remote",
        instanceId: "remote-instance",
      },
      threadId: "thread-1",
      name: "Renamed thread",
    });
    await waitFor(() => {
      expect(result.current.selectedThread?.title).toBe("Renamed thread");
      expect(result.current.selectedThread?.titleSource).toBe("explicit");
    });
  });

  it("retires a name observation after a snapshot acknowledges it", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const snapshot = (title: string, updatedAt: number): NavigationSnapshot => ({
      backend: "all",
      fetchedAt: updatedAt,
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title,
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "new-thread" },
          updatedAt,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    });
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce(snapshot("Initial title", 1_000))
      .mockResolvedValueOnce(snapshot("Generated title", 2_000))
      .mockResolvedValueOnce(snapshot("Newer remote title", 3_000));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.title).toBe("Initial title");
    });
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "thread/name/updated",
          params: {
            threadId: "thread-1",
            threadName: "Generated title",
          },
        },
      });
    });
    expect(result.current.threads[0]?.title).toBe("Generated title");

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.threads[0]?.title).toBe("Generated title");

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.threads[0]?.title).toBe("Newer remote title");
  });

  it.each([
    // The agent named its own session. Stamping `explicit` here is what made
    // the placeholder-title paths skip a generated title.
    ["a stated provenance", "derived", "derived"],
    // A Codex or federated rename can carry none, and the default has to stay
    // what this assumed before the field existed.
    ["no provenance", undefined, "explicit"],
    // Federation forwards a peer's params verbatim, so this recorder reads
    // another instance's JSON and a peer on a different build can send
    // anything. An unrecognized value must not reach the row: no snapshot row
    // could ever report it back, and the observation retires by comparing the
    // two — it would re-pin this title on every refresh for the life of the
    // hook, which is the failure this provenance exists to remove.
    ["an unrecognized provenance", "generated", "explicit"],
  ])("records %s on a rename notification", async (_label, stated, expected) => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const readPopulation = vi
      .fn()
      .mockResolvedValue(acpFallbackTitleSnapshot("Untitled thread", 1_000));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.title).toBe("Untitled thread");
    });
    act(() => {
      agentEventHandler?.({
        backend: "acp:kimi",
        notification: {
          method: "thread/name/updated",
          params: {
            threadId: "thread-1",
            threadName: "Investigate the flaky handshake test",
            ...(stated !== undefined ? { titleSource: stated } : {}),
          },
        },
      } as never);
    });

    expect(result.current.threads[0]?.title).toBe(
      "Investigate the flaky handshake test",
    );
    expect(result.current.threads[0]?.titleSource).toBe(expected);
  });

  it("retires a derived name observation after a snapshot acknowledges it", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce(acpFallbackTitleSnapshot("Untitled thread", 1_000))
      .mockResolvedValueOnce(
        acpDerivedTitleSnapshot("Investigate the flaky handshake test", 2_000),
      )
      .mockResolvedValueOnce(
        acpDerivedTitleSnapshot("Newer remote title", 3_000),
      );
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.title).toBe("Untitled thread");
    });
    act(() => {
      agentEventHandler?.({
        backend: "acp:kimi",
        notification: {
          method: "thread/name/updated",
          params: {
            threadId: "thread-1",
            threadName: "Investigate the flaky handshake test",
            titleSource: "derived",
          },
        },
      });
    });

    // The snapshot catches up and agrees, which is what retires the pending
    // observation. Comparing it against a hardcoded `explicit` never matches a
    // derived row, so the observation would be re-applied on every refresh and
    // pin the title forever.
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.threads[0]?.title).toBe(
      "Investigate the flaky handshake test",
    );

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.threads[0]?.title).toBe("Newer remote title");
  });

  it("patches thread activity immediately when a rewind notification arrives", async () => {
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const navigationSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1_000,
      unchanged: false,
      inboxThreadKeys: ["acp:grok:grok-thread"],
      threads: [{
        id: "grok-thread",
        title: "Breakfast poem",
        titleSource: "explicit",
        source: "acp:grok",
        linkedDirectories: [],
        inbox: { inInbox: true, reason: "new-thread" },
        threadStatus: "active",
        updatedAt: 1_000,
      }],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => navigationSnapshot),
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.threads).toHaveLength(1);
    });

    act(() => {
      agentEventHandler?.({
        backend: "acp:grok",
        notification: {
          method: "thread/rewound",
          params: {
            threadId: "grok-thread",
            targetPromptIndex: 0,
            updatedAt: 2_000,
          },
        },
      });
    });

    expect(result.current.threads[0]).toMatchObject({
      id: "grok-thread",
      threadStatus: "idle",
      updatedAt: 2_000,
    });
  });

  it.each(["native", "mounted"])("isolates observed names for same-id threads owned by different peers in %s navigation", async (surface) => {
    const firstTarget = {
      scope: "remote" as const,
      instanceId: "first-owner",
    };
    const secondTarget = {
      scope: "remote" as const,
      instanceId: "second-owner",
    };
    if (surface === "native") (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = firstTarget;
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const navigationSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1_000,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "shared-session-id",
          title: "First owner title",
          titleSource: "explicit",
          source: "acp:kimi",
          linkedDirectories: [],
          inbox: { inInbox: false },
          federation: {
            ref: {
              backend: "acp:kimi",
              target: firstTarget,
              threadId: "shared-session-id",
            },
            instanceLabel: "First Owner",
          },
          updatedAt: 1_000,
        },
        {
          id: "shared-session-id",
          title: "Second owner title",
          titleSource: "explicit",
          source: "acp:kimi",
          linkedDirectories: [],
          inbox: { inInbox: false },
          federation: {
            ref: {
              backend: "acp:kimi",
              target: secondTarget,
              threadId: "shared-session-id",
            },
            instanceLabel: "Second Owner",
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const readPopulation = vi.fn(async () => navigationSnapshot);
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    const titlesByOwner = (): Record<string, string> => Object.fromEntries(
      result.current.threads.map((thread) => [
        thread.federation?.ref.target.scope === "remote"
          ? thread.federation.ref.target.instanceId
          : "local",
        thread.title,
      ]),
    );

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(2);
    });
    act(() => {
      agentEventHandler?.({
        backend: "acp:kimi",
        federationTarget: firstTarget,
        notification: {
          method: "thread/name/updated",
          params: {
            threadId: "shared-session-id",
            threadName: "Renamed first owner",
          },
        },
      });
    });
    expect(titlesByOwner()).toEqual({
      "first-owner": "Renamed first owner",
      "second-owner": "Second owner title",
    });

    await act(async () => {
      await result.current.refresh();
    });
    expect(titlesByOwner()).toEqual({
      "first-owner": "Renamed first owner",
      "second-owner": "Second owner title",
    });

    // Once the owner acknowledges the observation, a later authoritative
    // baseline may carry another name without being pinned to the old event.
    navigationSnapshot.threads[0] = { ...navigationSnapshot.threads[0]!, title: "Renamed first owner" };
    await act(() => result.current.refresh());
    navigationSnapshot.threads[0] = { ...navigationSnapshot.threads[0]!, title: "Later owner name" };
    await act(() => result.current.refresh());
    expect(titlesByOwner()).toEqual({ "first-owner": "Later owner name", "second-owner": "Second owner title" });
  });

  it.each([
    ["local", "started"],
    ["remote", "started"],
    ["local", "cancelled"],
    ["remote", "cancelled"],
    ["local", "failed"],
    ["remote", "failed"],
  ] as const)("keeps an eager generated name and reconciles a %s scheduled start after it is %s", async (scope, outcome) => {
    const federationTarget = scope === "remote" ? {
      scope: "remote" as const,
      instanceId: "scheduled-thread-owner",
    } : undefined;
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const directoryKey = "directory:/Users/fixture-user/github/PwrSuiteLab";
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const initialSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1_000,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "PwrSuiteLab",
          path: "/Users/fixture-user/github/PwrSuiteLab",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory",
            directoryLabel: "PwrSuiteLab",
            directoryPath: "/Users/fixture-user/github/PwrSuiteLab",
            backend: "codex",
            executionMode: "full-access",
            prompt: "Update all Tart VMs to macOS 26.6.1",
            workMode: "local",
            createdAt: 1,
            updatedAt: 2,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
      federationTarget,
    };
    const scheduledFor = Date.now() + 60 * 60 * 1_000;
    const staleHydratedSnapshot: NavigationSnapshot = {
      ...initialSnapshot,
      fetchedAt: 2_000,
      inboxThreadKeys: ["codex:thread-scheduled"],
      threads: [
        {
          id: "thread-scheduled",
          title: "Untitled thread",
          titleSource: "fallback",
          source: "codex",
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "new-thread" },
          federation: federationTarget ? {
            ref: {
              backend: "codex",
              target: federationTarget,
              threadId: "thread-scheduled",
            },
            instanceLabel: "Scheduled Thread Owner",
          } : undefined,
          scheduledStart: {
            actionId: "scheduled-action:1",
            scheduledFor,
            state: "scheduled",
          },
          updatedAt: 2_000,
        },
      ],
      directories: [
        {
          ...initialSnapshot.directories[0]!,
          threadKeys: ["codex:thread-scheduled"],
          launchpad: undefined,
        },
      ],
    };
    let ownerSnapshot = staleHydratedSnapshot;
    const readPopulation = vi.fn(async () => ownerSnapshot)
      .mockResolvedValueOnce(initialSnapshot);
    const materializeDirectoryLaunchpad: NonNullable<
      DesktopApi["materializeDirectoryLaunchpad"]
    > = vi.fn(async () => {
      agentEventHandler?.({
        backend: "codex",
        federationTarget,
        notification: {
          method: "thread/name/updated",
          params: {
            threadId: "thread-scheduled",
            threadName: "Update Tart VMs to macOS 26.6.1",
          },
        },
      });
      return {
        backend: "codex" as const,
        threadId: "thread-scheduled",
        executionMode: "full-access" as const,
        workMode: "local" as const,
        scheduledAction: {
          id: "scheduled-action:1",
          backend: "codex" as const,
          threadId: "thread-scheduled",
          kind: "turn" as const,
          origin: "desktop" as const,
          status: "scheduled" as const,
          scheduledFor,
          displayText: "Update all Tart VMs to macOS 26.6.1",
          createdAt: 1_000,
          updatedAt: 1_000,
        },
      };
    });
    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: (callback) => {
        agentEventHandler = callback;
        return () => undefined;
      },
    };
    const { result } = renderHook(() => {
      const composerDraftStore = useComposerDraftStore();
      const navigation = useThreadNavigation(desktopApi, { composerDraftStore });
      const indicators = useThreadQueuedMessageIndicators({
        composerDraftStore,
        threads: navigation.threads,
      });
      return { ...navigation, indicators };
    });

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.directoryKey).toBe(directoryKey);
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(
        directoryKey,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        scheduledFor,
      );
    });

    expect(result.current.selectedThread).toMatchObject({
      id: "thread-scheduled",
      title: "Update Tart VMs to macOS 26.6.1",
      titleSource: "explicit",
      scheduledStart: {
        scheduledFor,
        state: "scheduled",
      },
    });
    const scheduledThread = staleHydratedSnapshot.threads[0]!;
    const threadKey = threadSummaryIdentityKey(scheduledThread);
    expect(result.current.threads.find((thread) => threadSummaryIdentityKey(thread) === threadKey)?.scheduledStart)
      .toEqual(scheduledThread.scheduledStart);
    expect(result.current.indicators).toEqual({ [threadKey]: "scheduled" });

    const terminalStart = outcome === "started" ? undefined : {
      ...scheduledThread.scheduledStart!,
      state: outcome,
    };
    ownerSnapshot = {
      ...staleHydratedSnapshot,
      fetchedAt: 3_000,
      threads: [{
        ...scheduledThread,
        scheduledStart: terminalStart,
        threadStatus: outcome === "started" ? "active" : "idle",
        updatedAt: 3_000,
      }],
    };
    // No lifecycle event: a fresh owner read must retire the optimistic flag.
    await act(() => result.current.refresh());
    await waitFor(() => {
      expect(result.current.threads.find((thread) => threadSummaryIdentityKey(thread) === threadKey)?.scheduledStart)
        .toEqual(terminalStart);
      expect(result.current.selectedThread?.scheduledStart).toEqual(terminalStart);
      expect(result.current.selectedThread?.title).toBe("Update Tart VMs to macOS 26.6.1");
      expect(result.current.indicators).toEqual({});
    });

    if (outcome === "started") {
      ownerSnapshot = {
        ...ownerSnapshot,
        fetchedAt: 4_000,
        threads: [{ ...ownerSnapshot.threads[0]!, threadStatus: "idle", updatedAt: 4_000 }],
      };
      await act(() => result.current.refresh());
      await waitFor(() => {
        expect(result.current.selectedThread?.threadStatus).toBe("idle");
        expect(result.current.selectedThread?.scheduledStart).toBeUndefined();
        expect(result.current.threads.find((thread) => threadSummaryIdentityKey(thread) === threadKey)?.scheduledStart)
          .toBeUndefined();
        expect(result.current.indicators).toEqual({});
      });
    }
  });

  it("clears submitted remote input while preserving the viewer environment", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const directoryKey = "directory:/remote/PwrAgent";
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/remote/PwrAgent",
      backend: "codex",
      executionMode: "default",
      prompt: "Submitted remotely",
      workMode: "local",
      createdAt: 1,
      updatedAt: 2,
    };
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const initialSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "PwrAgent",
          path: "/remote/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad,
        },
      ],
      launchpadDefaults: defaults,
    };
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValue({
        ...initialSnapshot,
        inboxThreadKeys: ["codex:remote-thread-new"],
        threads: [
          {
            id: "remote-thread-new",
            title: "Submitted remotely",
            titleSource: "derived" as const,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: { inInbox: true, reason: "new-thread" as const },
            updatedAt: 3,
          },
        ],
        directories: [
          {
            ...initialSnapshot.directories[0]!,
            threadKeys: ["codex:remote-thread-new"],
            launchpad: undefined,
          },
        ],
      });
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "remote-thread-new",
      executionMode: "default" as const,
      workMode: "local" as const,
    }));
    const resetDirectoryLaunchpad = vi.fn(async () => ({
      directoryKey,
      defaults,
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      resetDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result: { current: composerDraftStore } } = renderHook(useComposerDraftStore);
    const { result } = renderHook(() => useThreadNavigation(desktopApi, { composerDraftStore }));

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.prompt).toBe("Submitted remotely");
    });

    const editable = buildLaunchpadComposerScopeKey(directoryKey, federationTarget);
    act(() => {
      getLaunchpadComposerDestination(composerDraftStore, editable).submitting = true;
      composerDraftStore.pushDraft(editable, { draft: "Previous draft", imageAttachments: [], skillTokens: [] });
      composerDraftStore.set(editable, { draft: "Follow-up", imageAttachments: [], skillTokens: [] });
    });
    const onMaterialized = vi.fn();
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.materializeDirectoryLaunchpad(
        directoryKey, undefined, undefined, undefined, undefined, undefined, undefined, onMaterialized,
      );
    });
    const starting = result.current.pendingLaunchpadCreations[0]?.composerScopeKey;
    expect(starting).toMatch(/^launchpad:starting:/);
    expect(getLaunchpadScopeStorageKey(starting!)).toBe(getLaunchpadScopeStorageKey(editable));
    expect(composerDraftStore.get(editable)?.draft).toBe("Previous draft");
    expect(composerDraftStore.get(starting!)?.draft).toBe("Follow-up");
    await act(async () => { await pending; });
    expect(onMaterialized).toHaveBeenCalledWith(expect.objectContaining({ id: "remote-thread-new" }), starting);
    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({ federationTarget }),
    );
    // The viewer's copy is cleared under its owner, apart from its own draft.
    expect(resetDirectoryLaunchpad).toHaveBeenCalledWith({
      federationTarget,
      directoryKey,
      preserveEnvironment: true,
    });
    expect(result.current.selectedLaunchpad).toBeUndefined();
  });

  it.each(["stay", "navigate", "reset-failure", "pin-failure"])("publishes a remote thread before viewer persistence completes: %s", async (scenario) => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const workspace = {
      key: "workspace:new-thread",
      kind: "workspace" as const,
      label: "Workspaces",
      threadKeys: [],
      needsAttentionCount: 0,
    };
    const project = {
      key: "directory:/remote/PwrAgent",
      kind: "directory" as const,
      label: "PwrAgent",
      path: "/remote/PwrAgent",
      threadKeys: [],
      needsAttentionCount: 0,
    };
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const remoteSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 2,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [workspace, project],
      launchpadDefaults: defaults,
      federationTarget,
    };
    const localSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: defaults,
    };
    const readPopulation: NonNullable<DesktopApi["readPopulation"]> = vi.fn(
      async (request) => request?.federationTarget ? remoteSnapshot : localSnapshot,
    );
    const ensureDirectoryLaunchpad: NonNullable<
      DesktopApi["ensureDirectoryLaunchpad"]
    > = vi.fn(async (request) => ({
      launchpad: {
        directoryKey: request.directoryKey,
        directoryKind: request.directoryKind,
        directoryLabel: request.directoryLabel,
        directoryPath: request.directoryPath,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "Start a remote thread",
        workMode: "local" as const,
        federationTarget: request.federationTarget,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults,
    }));
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "remote-thread-new",
      executionMode: "default" as const,
      workMode: "local" as const,
    }));
    let releaseReset!: () => void;
    let releasePin!: () => void;
    const resetGate = new Promise<void>((resolve) => { releaseReset = resolve; });
    const pinGate = new Promise<void>((resolve) => { releasePin = resolve; });
    const resetDirectoryLaunchpad = vi.fn(async () => {
      await resetGate;
      if (scenario === "reset-failure") throw new Error("draft reset failed");
      return { directoryKey: project.key, defaults };
    });
    const addRemoteThreadPin = vi.fn(async (request: Parameters<
      NonNullable<DesktopApi["addRemoteThreadPin"]>
    >[0]) => {
      await pinGate;
      if (scenario === "pin-failure") throw new Error("pin write failed");
      return { pin: {
        ref: request.ref,
        instanceLabel: request.instanceLabel ?? federationTarget.instanceId,
        pinnedVia: "explicit" as const,
        addedAt: 1,
      } };
    });
    const desktopApi: DesktopApi = {
      addRemoteThreadPin,
      ensureDirectoryLaunchpad,
      readPopulation,
      getNavigationQueryPage: async (request) => navigationQueryFixture(request, request.federationTarget ? remoteSnapshot : localSnapshot),
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
      resetDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.openFederatedWorkspaceLaunchpad(federationTarget);
    });

    expect(result.current.selectedLaunchpad).toMatchObject({
      directoryKey: workspace.key,
      federationTarget,
    });
    expect(result.current.launchpadDirectories).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: project.key, label: project.label, path: project.path }),
    ]));

    await act(async () => {
      await result.current.openFederatedDirectoryLaunchpad(federationTarget, project);
    });
    expect(result.current.selectedLaunchpad).toMatchObject({
      directoryKey: project.key,
      federationTarget,
    });

    let materializing!: Promise<void>;
    act(() => { materializing = result.current.materializeDirectoryLaunchpad(project.key); });
    const starting = result.current.pendingLaunchpadCreations[0]?.composerScopeKey;
    expect(starting).toMatch(/^launchpad:starting:/);
    expect(getLaunchpadScopeStorageKey(starting!)).toBe(
      getLaunchpadScopeStorageKey(buildLaunchpadComposerScopeKey(project.key, federationTarget)),
    );
    await waitFor(() => expect(resetDirectoryLaunchpad).toHaveBeenCalled());
    expect(result.current.selectedThread?.id).toBe("remote-thread-new");
    expect(addRemoteThreadPin).not.toHaveBeenCalled();
    await act(async () => { releaseReset(); });
    await waitFor(() => expect(addRemoteThreadPin).toHaveBeenCalled());
    expect(result.current.selectedThread?.id).toBe("remote-thread-new");
    if (scenario === "navigate") {
      await act(async () => { await result.current.openFederatedWorkspaceLaunchpad(federationTarget); });
    }
    await act(async () => { releasePin(); await materializing; });

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        directoryKey: project.key,
        federationTarget,
      }),
    );
    expect(addRemoteThreadPin).toHaveBeenCalledWith(expect.objectContaining({
      ref: {
        backend: "codex",
        target: federationTarget,
        threadId: "remote-thread-new",
      },
    }));
    if (scenario === "navigate") {
      expect(result.current.selectedLaunchpad?.directoryKey).toBe(workspace.key);
      return;
    }
    if (scenario === "reset-failure") expect(result.current.launchpadError).toContain("draft reset failed");
    if (scenario === "pin-failure") expect(result.current.launchpadError).toContain("pin write failed");
    expect(result.current.selectedThread).toMatchObject({
      id: "remote-thread-new",
      federation: {
        ref: {
          target: federationTarget,
        },
      },
    });
  });

  it("opens a newly registered federated project before the owner's directory pages arrive", async () => {
    const target = { scope: "remote" as const, instanceId: "studio" };
    const project = { directoryKey: "directory:/remote/new-project", directoryLabel: "New project", directoryPath: "/remote/new-project" };
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const inventory = Promise.withResolvers<void>();
    const getNavigationQueryPage = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (request) => {
      if (request.federationTarget?.scope === "remote") await inventory.promise;
      return navigationQueryFixture(request, {});
    });
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: {
        ...request, backend: "codex", executionMode: "default", prompt: "", workMode: "local", createdAt: 1, updatedAt: 2,
      },
      defaults,
    }));
    const api: DesktopApi = { ensureDirectoryLaunchpad, getNavigationQueryPage, onAgentEvent: () => () => undefined };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(result.current.loading).toBe(false));
    try {
      await act(async () => { void result.current.openRegisteredFederatedProject(target, project); });
      expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({ ...project, federationTarget: target }));
      expect(result.current.selectedLaunchpad?.directoryKey).toBe(project.directoryKey);
    } finally {
      await act(async () => inventory.resolve());
    }
  });

  it("brings back an offline peer's composer from its last session, and only while it lives", async () => {
    const studio = { scope: "remote" as const, instanceId: "studio" };
    const tower = { scope: "remote" as const, instanceId: "tower" };
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const workspace = {
      key: "workspace:new-thread", kind: "workspace" as const, label: "Workspaces",
      threadKeys: [], needsAttentionCount: 0,
    };
    const project = {
      key: "directory:/remote/ProjectA", kind: "directory" as const, label: "ProjectA",
      path: "/remote/ProjectA", threadKeys: [], needsAttentionCount: 0,
    };
    const snapshot = (federationTarget?: FederationRemoteTarget): NavigationSnapshot => ({
      backend: "all", fetchedAt: 1, unchanged: false, inboxThreadKeys: [], threads: [],
      directories: federationTarget ? [workspace, project] : [], launchpadDefaults: defaults,
      ...(federationTarget ? { federationTarget } : {}),
    });
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: {
        directoryKey: request.directoryKey, directoryKind: request.directoryKind,
        directoryLabel: request.directoryLabel, directoryPath: request.directoryPath,
        backend: "codex", executionMode: "default", prompt: "", workMode: "local",
        federationTarget: request.federationTarget, createdAt: 1, updatedAt: 2,
      },
      defaults,
    }));
    const resetDirectoryLaunchpad = vi.fn(async () => ({ directoryKey: project.key, defaults }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      resetDirectoryLaunchpad,
      readPopulation: async (request) => snapshot(
        request?.federationTarget?.scope === "remote" ? request.federationTarget : undefined,
      ),
      getNavigationQueryPage: async (request) => navigationQueryFixture(
        request,
        snapshot(request.federationTarget?.scope === "remote" ? request.federationTarget : undefined),
      ),
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.openFederatedDirectoryLaunchpad(studio, project);
    });
    await act(async () => {
      await result.current.openFederatedWorkspaceLaunchpad(tower);
    });
    expect(result.current.selectedLaunchpad?.federationTarget).toEqual(tower);

    // Studio went offline: Back restores its session without asking it.
    ensureDirectoryLaunchpad.mockClear();
    await act(async () => {
      await result.current.restoreFederatedLaunchpad(studio, project.key, {
        offline: true, targetLabel: "Studio Mac",
      });
    });
    expect(ensureDirectoryLaunchpad).not.toHaveBeenCalled();
    expect(result.current.selectedLaunchpad).toMatchObject({
      directoryKey: project.key, federationTarget: studio,
    });

    // A discarded session is over; Back must not resurrect it.
    act(() => {
      result.current.discardLaunchpad(project.key);
    });
    await waitFor(() => expect(result.current.selectedLaunchpad).toBeUndefined());
    await act(async () => {
      await result.current.restoreFederatedLaunchpad(studio, project.key, {
        offline: true, targetLabel: "Studio Mac",
      });
    });
    expect(result.current.selectedLaunchpad).toBeUndefined();
    expect(result.current.launchpadError).toBe("Studio Mac is offline. Try again when it reconnects.");
  });

  it("keeps the newest remote launchpad request selected", async () => {
    const firstTarget = { scope: "remote" as const, instanceId: "first-owner" };
    const secondTarget = { scope: "remote" as const, instanceId: "second-owner" };
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const firstEnsure = createDeferred<{
      defaults: NavigationLaunchpadDefaults;
      launchpad: NavigationLaunchpadDraft;
    }>();
    const secondEnsure = createDeferred<{
      defaults: NavigationLaunchpadDefaults;
      launchpad: NavigationLaunchpadDraft;
    }>();
    const makeSnapshot = (target: FederationRemoteTarget): NavigationSnapshot => ({
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [{
        key: "workspace:new-thread",
        kind: "workspace",
        label: "Workspaces",
        threadKeys: [],
        needsAttentionCount: 0,
      }],
      launchpadDefaults: defaults,
      federationTarget: target,
    });
    const launchpadResponse = (target: FederationRemoteTarget) => ({
      launchpad: {
        directoryKey: "workspace:new-thread",
        directoryKind: "workspace" as const,
        directoryLabel: "Workspaces",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: target.instanceId,
        workMode: "local" as const,
        federationTarget: target,
        createdAt: 1,
        updatedAt: 1,
      },
      defaults,
    });
    const readPopulation: NonNullable<DesktopApi["readPopulation"]> = vi.fn(
      async (request) => {
        const target = request?.federationTarget;
        if (!target || target.scope !== "remote") {
          return {
            backend: "all" as const,
            fetchedAt: 1,
            unchanged: false,
            inboxThreadKeys: [],
            threads: [],
            directories: [],
            launchpadDefaults: defaults,
          };
        }
        return makeSnapshot(target);
      },
    );
    const ensureDirectoryLaunchpad: NonNullable<
      DesktopApi["ensureDirectoryLaunchpad"]
    > = vi.fn((request) => request.federationTarget?.scope === "remote"
      && request.federationTarget.instanceId === firstTarget.instanceId
      ? firstEnsure.promise
      : secondEnsure.promise);
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.loading).toBe(false));

    act(() => {
      void result.current.openFederatedWorkspaceLaunchpad(firstTarget);
    });
    await waitFor(() => expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({ federationTarget: firstTarget }),
    ));

    act(() => {
      void result.current.openFederatedWorkspaceLaunchpad(secondTarget);
    });
    await waitFor(() => expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({ federationTarget: secondTarget }),
    ));

    await act(async () => {
      secondEnsure.resolve(launchpadResponse(secondTarget));
      await secondEnsure.promise;
    });
    expect(result.current.selectedLaunchpad).toMatchObject({
      federationTarget: secondTarget,
      prompt: secondTarget.instanceId,
    });

    await act(async () => {
      firstEnsure.resolve(launchpadResponse(firstTarget));
      await firstEnsure.promise;
    });
    expect(result.current.selectedLaunchpad).toMatchObject({
      federationTarget: secondTarget,
      prompt: secondTarget.instanceId,
    });
  });

  it("scopes a remote optimistic thread before its owner snapshot arrives", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
      __pwragentFederationLabel?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    (window as unknown as {
      __pwragentFederationLabel?: unknown;
    }).__pwragentFederationLabel = "Harold-MBP-M2-Max";
    const directoryKey = "directory:/remote/PwrAgent";
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/remote/PwrAgent",
      backend: "codex",
      executionMode: "default",
      prompt: "Start remotely",
      workMode: "local",
      createdAt: 1,
      updatedAt: 2,
    };
    const snapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [{
        key: directoryKey,
        kind: "directory",
        label: "PwrAgent",
        path: "/remote/PwrAgent",
        threadKeys: [],
        needsAttentionCount: 0,
        launchpad,
      }],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => snapshot),
      materializeDirectoryLaunchpad: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "remote-thread-new",
        turnId: "remote-turn-new",
        executionMode: "default" as const,
        workMode: "local" as const,
      })),
      resetDirectoryLaunchpad: vi.fn(async () => ({
        directoryKey,
        defaults: snapshot.launchpadDefaults,
      })),
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.prompt).toBe("Start remotely");
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(directoryKey);
    });

    expect(result.current.threads[0]?.federation).toEqual({
      ref: {
        backend: "codex",
        target: federationTarget,
        threadId: "remote-thread-new",
      },
      instanceLabel: "Harold-MBP-M2-Max",
    });
  });

  it("shows a newly materialized detached worktree thread as HEAD before the backend snapshot catches up", async () => {
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: "directory:/Users/fixture-user/github/PwrAgent",
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          // A saved collapsed preference is latent when the directory
          // has no pinned threads, so it must not auto-pin by itself.
          directoryThreadsCollapsed: true,
          launchpad: {
            directoryKey: "directory:/Users/fixture-user/github/PwrAgent",
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "codex" as const,
            executionMode: "default" as const,
            agent: {
              name: "PwrAgent Agent",
              instructions: "Manage PwrAgent threads.",
            },
            prompt: "",
            workMode: "worktree" as const,
            branchName: "main",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const creation = createDeferred<Awaited<ReturnType<NonNullable<DesktopApi["materializeDirectoryLaunchpad"]>>>>();
    const materializeDirectoryLaunchpad = vi.fn(() => creation.promise);
    const setThreadPin: NonNullable<DesktopApi["setThreadPin"]> = vi.fn(
      async (request) => ({
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        pinnedRank: request.pinnedRank ?? undefined,
      }),
    );

    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
      setThreadPin,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories[0]?.launchpad?.directoryKey).toBe(
        "directory:/Users/fixture-user/github/PwrAgent"
      );
    });

    const onMaterialized = vi.fn((thread: NavigationThreadSummary) => {
      expect(thread.id).toBe("thread-new");
      expect(result.current.selectedThread).toBeUndefined();
    });
    let pending: Promise<void>;
    act(() => {
      pending = result.current.materializeDirectoryLaunchpad(
        "directory:/Users/fixture-user/github/PwrAgent",
        undefined, undefined, undefined, undefined, undefined, undefined,
        onMaterialized,
      );
    });
    expect(result.current.pendingLaunchpadCreations).toHaveLength(1);
    act(() => result.current.selectPendingLaunchpad(result.current.pendingLaunchpadCreations[0]!.selectionKey));
    expect(result.current.selectedLaunchpad?.directoryLabel).toBe("PwrAgent");
    await act(async () => {
      creation.resolve({
        backend: "codex", threadId: "thread-new", executionMode: "default", workMode: "worktree",
      });
      await pending;
    });
    expect(onMaterialized).toHaveBeenCalledTimes(1);
    expect(result.current.pendingLaunchpadCreations).toEqual([]);

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith({
      releaseLaunchpadOnSubmit: true,
      codexEnvironmentSetupProgressKey: expect.stringMatching(/^starting-launchpad:/),
        operationId: expect.any(String),
        submittedAt: expect.any(Number),
      directoryKey: "directory:/Users/fixture-user/github/PwrAgent",
      launchpad: expect.objectContaining({
        directoryKey: "directory:/Users/fixture-user/github/PwrAgent",
        agent: {
          name: "PwrAgent Agent",
          instructions: "Manage PwrAgent threads.",
        },
      }),
      input: undefined,
      collaborationMode: undefined,
      reviewTarget: undefined,
    });
    expect(result.current.selectedThread?.id).toBe("thread-new");
    expect(result.current.selectedThread?.title).toBe("PwrAgent Agent");
    expect(result.current.selectedThread?.agent).toMatchObject({
      name: "PwrAgent Agent",
      instructionLineCount: 1,
      instructionsTooLong: false,
    });
    expect(result.current.selectedThread?.gitBranch).toBe("HEAD");
    expect(result.current.selectedThread?.observedGitBranch).toBe("HEAD");
    // The optimistic selected card cannot mint authoritative owner counts.
    expect(result.current.directories[0]?.counts?.total).toBe(0);
    expect(result.current.directories[0]?.counts?.unread).toBe(0);
    expect(setThreadPin).not.toHaveBeenCalled();
  });

  it.each([false, true])("unpins an auto-pinned materialized thread with hydrated owner row=%s", async (hydrated) => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const existingPinnedThread = {
      id: "thread-pinned",
      title: "Pinned thread",
      titleSource: "explicit" as const,
      source: "codex" as const,
      linkedDirectories: [],
      inbox: { inInbox: true },
      executionMode: "default" as const,
      updatedAt: 1,
      pinnedRank: "1024",
    };
    const readPopulation = vi.fn(async (): Promise<NavigationSnapshot> => ({
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-pinned"],
      threads: [existingPinnedThread],
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: ["codex:thread-pinned"],
          needsAttentionCount: 0,
          directoryThreadsCollapsed: true,
          launchpad: {
            directoryKey,
            directoryKind: "directory",
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "codex",
            executionMode: "default",
            prompt: "",
            workMode: "worktree",
            branchName: "main",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    }));
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-new",
      executionMode: "default" as const,
      workMode: "worktree" as const,
      pinnedRank: "2048",
    }));
    const setThreadPin: NonNullable<DesktopApi["setThreadPin"]> = vi.fn(
      async (request) => ({
        backend: request.backend ?? "codex",
        threadId: request.threadId,
        pinnedRank: request.pinnedRank ?? undefined,
      }),
    );
    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
      setThreadPin,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories[0]?.directoryThreadsCollapsed).toBe(true);
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(directoryKey);
    });

    expect(setThreadPin).not.toHaveBeenCalled();
    expect(result.current.selectedThread).toMatchObject({
      id: "thread-new",
      pinnedRank: "2048",
    });
    if (hydrated) {
      const population = await readPopulation();
      readPopulation.mockResolvedValue({ ...population,
        threads: [...population.threads, { ...existingPinnedThread, id: "thread-new", pinnedRank: "2048" }],
        inboxThreadKeys: [...population.inboxThreadKeys, "codex:thread-new"],
        directories: population.directories.map((directory) => ({ ...directory,
          threadKeys: [...directory.threadKeys, "codex:thread-new"] })),
      });
      await act(() => result.current.refresh());
    }
    await act(() => result.current.setThreadPin(result.current.threads.find((thread) => thread.id === "thread-new")!, false));
    expect(result.current.threads.find((thread) => thread.id === "thread-new")).toMatchObject({
      id: "thread-new",
      pinnedRank: undefined,
    });
  });

  it("carries the started review turn from launchpad materialization", async () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const readPopulation = vi.fn(async (): Promise<NavigationSnapshot> => ({
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory",
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "codex",
            executionMode: "default",
            prompt: "/review main",
            workMode: "worktree",
            branchName: "main",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    }));
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-review",
      executionMode: "default" as const,
      workMode: "worktree" as const,
      turnId: "turn-review",
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories[0]?.launchpad?.prompt).toBe("/review main");
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(
        directoryKey,
        undefined,
        undefined,
        { type: "baseBranch", branch: "main" }
      );
    });

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith({
      releaseLaunchpadOnSubmit: true,
      codexEnvironmentSetupProgressKey: expect.stringMatching(/^starting-launchpad:/),
        operationId: expect.any(String),
        submittedAt: expect.any(Number),
      directoryKey,
      launchpad: expect.objectContaining({
        prompt: "/review main",
      }),
      input: undefined,
      collaborationMode: undefined,
      reviewTarget: { type: "baseBranch", branch: "main" },
    });
    expect(result.current.selectedThread).toMatchObject({
      id: "thread-review",
      optimisticActiveTurn: {
        id: "turn-review",
        statusText: "Reviewing",
        reviewDisplayText: "Review changes against main",
      },
    });
    expect(result.current.selectedThread?.optimisticUserMessage).toBeUndefined();
  });

  it.each([true, false])("records the settings a new thread started with, only once it starts (starts: %s)", async (starts) => {
    const directoryKey = "directory:/Users/fixture-user/github/Atlas";
    const readPopulation = vi.fn(async (): Promise<NavigationSnapshot> => ({
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "Atlas",
          path: "/Users/fixture-user/github/Atlas",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory",
            directoryLabel: "Atlas",
            directoryPath: "/Users/fixture-user/github/Atlas",
            backend: "claude",
            model: "opus",
            reasoningEffort: "high",
            // Speed is Codex's; a stale flag on another provider is not recorded.
            fastMode: true,
            executionMode: "default",
            prompt: "Cache the key lookup",
            workMode: "local",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    }));
    const materializeDirectoryLaunchpad = vi.fn(async () => {
      if (!starts) throw new Error("Claude is not connected.");
      return { backend: "claude" as const, threadId: "thread-new", executionMode: "default" as const, workMode: "local" as const };
    });
    const recordModelSettingsRecent = vi.fn(async () => undefined);
    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      recordModelSettingsRecent,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.directories[0]?.launchpad?.prompt).toBe("Cache the key lookup");
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(directoryKey).catch(() => undefined);
    });

    if (starts) {
      expect(recordModelSettingsRecent).toHaveBeenCalledTimes(1);
      expect(recordModelSettingsRecent).toHaveBeenCalledWith(expect.objectContaining({
        scope: "composer",
        recent: { backend: "claude", model: "opus", reasoningEffort: "high" },
      }));
    } else {
      expect(recordModelSettingsRecent).not.toHaveBeenCalled();
    }
  });

  it("keeps launchpad review turn metadata when hydration races materialization", async () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const initialSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1_000,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory",
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "codex",
            executionMode: "default",
            prompt: "/review main",
            workMode: "worktree",
            branchName: "main",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const hydratedSnapshot: NavigationSnapshot = {
      ...initialSnapshot,
      fetchedAt: 1_100,
      inboxThreadKeys: ["codex:thread-review"],
      threads: [
        {
          id: "thread-review",
          title: "Untitled thread",
          titleSource: "fallback",
          source: "codex",
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread",
          },
          updatedAt: 1_050,
        },
      ],
    };
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValueOnce(hydratedSnapshot)
      .mockResolvedValue(hydratedSnapshot);
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-review",
      executionMode: "default" as const,
      workMode: "worktree" as const,
      turnId: "turn-review",
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories[0]?.launchpad?.prompt).toBe("/review main");
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(
        directoryKey,
        undefined,
        undefined,
        { type: "baseBranch", branch: "main" }
      );
    });

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.selectedThread).toMatchObject({
      id: "thread-review",
      title: "/review main",
      optimisticActiveTurn: {
        id: "turn-review",
        statusText: "Reviewing",
      },
    });
  });

  it("rejects materialize failures after recording the launchpad error", async () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "acp:gemini" as const,
            executionMode: "default" as const,
            prompt: "Investigate Gemini",
            workMode: "worktree" as const,
            branchName: "main",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "acp:gemini" as const,
        executionMode: "default" as const,
      },
    }));
    const materializeDirectoryLaunchpad = vi.fn(async () => {
      throw new Error("spawn gemini ENOENT");
    });

    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.directoryKey).toBe(directoryKey);
    });

    await act(async () => {
      await expect(
        result.current.materializeDirectoryLaunchpad(directoryKey)
      ).rejects.toThrow("spawn gemini ENOENT");
    });

    expect(result.current.launchpadError).toBe("spawn gemini ENOENT");
    expect(result.current.selectedLaunchpad?.directoryKey).toBe(directoryKey);
    expect(result.current.selectedThread).toBeUndefined();
  });

  it("keeps the materialized thread selected when the post-create refresh fails", async () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const initialSnapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "acp:gemini" as const,
            executionMode: "default" as const,
            prompt: "Investigate Gemini",
            workMode: "worktree" as const,
            branchName: "main",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "acp:gemini" as const,
        executionMode: "default" as const,
      },
    };
    let snapshotCalls = 0;
    const readPopulation = vi.fn(async () => {
      snapshotCalls += 1;
      if (snapshotCalls > 1) {
        throw new Error("refresh failed");
      }
      return initialSnapshot;
    });
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "acp:gemini" as const,
      threadId: "thread-new",
      executionMode: "default" as const,
      workMode: "worktree" as const,
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.directoryKey).toBe(directoryKey);
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(directoryKey);
    });

    expect(result.current.launchpadError).toBeUndefined();
    expect(result.current.error).toBe("refresh failed");
    expect(result.current.selectedThread?.id).toBe("thread-new");
    expect(result.current.selectedThread?.source).toBe("acp:gemini");
    expect(result.current.selectedLaunchpad).toBeUndefined();
  });

  it("keeps a launchpad prompt-derived title when the hydrated thread only has a fallback id title", async () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const threadId = "019df3a2-75b2-73d1-a273-5f94ac425966";
    const prompt =
      "What went wrong with Discord? Investigate the adapter path and explain the failure";
    const initialSnapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt,
            workMode: "worktree" as const,
            branchName: "main",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValueOnce({
        ...initialSnapshot,
        inboxThreadKeys: [`codex:${threadId}`],
        threads: [
          {
            id: threadId,
            title: threadId,
            titleSource: "fallback" as const,
            summary: undefined,
            source: "codex" as const,
            linkedDirectories: [
              {
                id: directoryKey,
                label: "PwrAgent",
                path: "/Users/fixture-user/github/PwrAgent",
                kind: "worktree" as const,
              },
            ],
            gitBranch: "HEAD",
            observedGitBranch: "HEAD",
            inbox: {
              inInbox: true,
              reason: "new-thread" as const,
            },
            updatedAt: 2,
          },
        ],
        directories: [
          {
            ...initialSnapshot.directories[0]!,
            threadKeys: [`codex:${threadId}`],
            needsAttentionCount: 1,
            launchpad: undefined,
          },
        ],
      });
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId,
      executionMode: "default" as const,
      workMode: "worktree" as const,
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories[0]?.launchpad?.prompt).toBe(prompt);
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(directoryKey);
    });

    expect(result.current.selectedThread?.id).toBe(threadId);
    expect(result.current.selectedThread?.title).toBe(shortenDerivedThreadTitle(prompt));
    expect(result.current.selectedThread?.titleSource).toBe("derived");
    expect(result.current.selectedThread?.title).not.toBe(threadId);
  });

  it("keeps launchpad input on an environment setup failure thread", async () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const threadId = "thread-env-failure";
    const input = [{ type: "text" as const, text: "Fix the failed setup" }];
    const initialSnapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "codex" as const,
            executionMode: "full-access" as const,
            prompt: "Fix the failed setup",
            workMode: "worktree" as const,
            branchName: "main",
            model: "gpt-5.5",
            reasoningEffort: "high",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValueOnce({
        ...initialSnapshot,
        inboxThreadKeys: [`codex:${threadId}`],
        threads: [
          {
            id: threadId,
            title: "Untitled thread",
            titleSource: "fallback" as const,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: { inInbox: true, reason: "new-thread" as const },
            updatedAt: 2,
            codexEnvironmentRuntime: {
              environmentId: "environment",
              environmentName: "PwrAgent",
              executionTarget: "local" as const,
              setupStatus: "failed" as const,
            },
          },
        ],
        directories: [
          {
            ...initialSnapshot.directories[0]!,
            threadKeys: [`codex:${threadId}`],
            launchpad: undefined,
          },
        ],
      });
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId,
      executionMode: "full-access" as const,
      workMode: "worktree" as const,
      codexEnvironmentStartupFailure: {
        message: "setup failed",
        phase: "setup" as const,
        worktreeCleanupAvailable: true,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories[0]?.launchpad?.prompt).toBe(
        "Fix the failed setup"
      );
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(directoryKey, input);
    });

    expect(result.current.selectedThread?.id).toBe(threadId);
    expect(result.current.selectedThread?.optimisticUserMessage?.text).toBe(
      "Fix the failed setup"
    );
  });

  it("preserves failed setup input when another launchpad starts a thread", async () => {
    const directoryKey = "directory:/repo";
    const runtime = {
      environmentId: "environment",
      environmentName: "Fixture",
      executionTarget: "local" as const,
      setupStatus: "failed" as const,
      setupOutput: "Setup exited with code 1",
    };
    const failedThread: NavigationThreadSummary = {
      id: "failed-setup",
      source: "codex",
      title: "Untitled thread",
      titleSource: "fallback",
      linkedDirectories: [],
      inbox: { inInbox: true, reason: "new-thread" },
      updatedAt: 2,
      codexEnvironmentRuntime: runtime,
    };
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "repo",
      directoryPath: "/repo",
      backend: "codex",
      executionMode: "default",
      workMode: "local",
      prompt: "Original unsent prompt",
      createdAt: 1,
      updatedAt: 1,
    };
    const snapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [{
        key: directoryKey,
        kind: "directory",
        label: "repo",
        path: "/repo",
        threadKeys: [],
        needsAttentionCount: 0,
        launchpad,
      }],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
    };
    const materializeDirectoryLaunchpad = vi.fn()
      .mockImplementationOnce(async () => {
        snapshot.threads = [failedThread];
        snapshot.directories[0]!.threadKeys = ["codex:failed-setup"];
        return {
          backend: "codex",
          threadId: failedThread.id,
          executionMode: "default",
          workMode: "local",
          codexEnvironmentRuntime: runtime,
          codexEnvironmentStartupFailure: {
            message: "setup failed",
            phase: "setup",
            worktreeCleanupAvailable: false,
          },
        };
      })
      .mockResolvedValueOnce({
        backend: "codex",
        threadId: "second-thread",
        executionMode: "default",
        workMode: "local",
        turnId: "second-turn",
      });
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => snapshot),
      ensureDirectoryLaunchpad: vi.fn(async () => ({
        launchpad,
        defaults: snapshot.launchpadDefaults!,
      })),
      ...actionDetailApi(failedThread),
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.directories).toHaveLength(1));
    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(directoryKey, [
        { type: "text", text: "Original unsent prompt" },
        { type: "image", url: "data:image/png;base64,fixture" },
      ]);
    });
    const originalInput = result.current.selectedThread?.optimisticUserMessage;
    expect(originalInput?.text).toBe("Original unsent prompt");

    // Composing the next launchpad and navigating back already worked.
    await act(async () => {
      await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
    });
    act(() => result.current.selectThread(failedThread));
    await waitFor(() => expect(result.current.selectedThread?.optimisticUserMessage).toEqual(originalInput));
    await act(async () => {
      await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
    });
    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(directoryKey, [
        { type: "text", text: "Start the second thread" },
      ]);
    });
    expect(result.current.selectedThread?.id).toBe("second-thread");

    // Starting it must not steal the first thread's recovery input, including
    // its attachments, when authoritative detail replaces the selected row.
    act(() => result.current.selectThread(failedThread));
    await waitFor(() => expect(result.current.selectedThread?.id).toBe(failedThread.id));
    expect(result.current.selectedThread?.optimisticUserMessage).toEqual(originalInput);
    expect(result.current.selectedThread?.codexEnvironmentRuntime).toEqual(runtime);
    expect(result.current.selectedThread?.optimisticActiveTurn).toBeUndefined();
  });

  it.each([false, true])("keeps the accepted thread selected without optimistic input after a start failure (profile write: %s)", async (profileWriteFailed) => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const threadId = "thread-turn-failed";
    const input = [{ type: "text" as const, text: "Fix the model setting" }];
    const initialSnapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: "Fix the model setting",
            workMode: "local" as const,
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    const readPopulation = vi.fn().mockResolvedValue(initialSnapshot);
    const message = profileWriteFailed ? "The thread was created, but its skill profile could not be saved." : "invalid model";
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId,
      executionMode: "default" as const,
      workMode: "local" as const,
      ...(profileWriteFailed ? { codexSkillProfilePersistenceFailure: { message } } : {}),
      turnStartFailure: {
        message,
        phase: "turn" as const,
      },
    }));

    const markThreadSeen = vi.fn().mockResolvedValue(undefined);
    const desktopApi: DesktopApi = {
      markThreadSeen,
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const onThreadActionError = vi.fn();
    const { result } = renderHook(() => useThreadNavigation(desktopApi, { onThreadActionError }));

    await waitFor(() => {
      expect(result.current.directories[0]?.launchpad?.prompt).toBe(
        "Fix the model setting"
      );
    });

    await act(async () => {
      const launch = result.current.materializeDirectoryLaunchpad(directoryKey, input);
      await expect(launch).rejects.toMatchObject({ message, composerScopeKey: buildThreadComposerScopeKey("codex", threadId) });
    });

    expect(markThreadSeen).not.toHaveBeenCalledWith(expect.objectContaining({ threadId }));
    expect(result.current.selectedThread?.id).toBe(threadId);
    expect(result.current.selectedThread?.optimisticUserMessage).toBeUndefined();
    if (profileWriteFailed) {
      expect(onThreadActionError).toHaveBeenCalledWith({ kind: "save-skill-profile", message });
    } else {
      expect(result.current.launchpadError).toBe(message);
    }
  });

  it("does not let a materialized thread refresh override a newer user thread selection", async () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const refreshedSnapshot = createDeferred<Awaited<ReturnType<NonNullable<DesktopApi["readPopulation"]>>>>();
    const initialSnapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-existing",
          title: "Existing thread",
          titleSource: "explicit" as const,
          summary: "Existing thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [
        {
          key: directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: ["codex:thread-existing"],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: "Start the focus regression thread",
            workMode: "worktree" as const,
            branchName: "main",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce(initialSnapshot)
      .mockImplementationOnce(async () => await refreshedSnapshot.promise);
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-new",
      executionMode: "default" as const,
      workMode: "worktree" as const,
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-existing");
    });

    let materializePromise: Promise<void> | undefined;
    act(() => {
      materializePromise = result.current.materializeDirectoryLaunchpad(directoryKey);
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-new");
    });

    act(() => {
      result.current.selectThread(
        result.current.threads.find((thread) => thread.id === "thread-existing")!,
      );
    });
    expect(result.current.selectedThread?.id).toBe("thread-existing");

    await act(async () => {
      refreshedSnapshot.resolve({
        ...initialSnapshot,
        threads: [
          {
            id: "thread-new",
            title: "Fresh focus thread",
            titleSource: "derived" as const,
            summary: undefined,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: {
              inInbox: true,
              reason: "new-thread" as const,
            },
            updatedAt: 2_000,
          },
          ...initialSnapshot.threads,
        ],
        directories: [
          {
            ...initialSnapshot.directories[0]!,
            launchpad: undefined,
            threadKeys: ["codex:thread-new", "codex:thread-existing"],
            needsAttentionCount: 1,
          },
        ],
      });
      await materializePromise;
    });

    expect(result.current.selectedThread?.id).toBe("thread-existing");
  });

  it("does not let a pending materialized thread override a newer user thread selection", async () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/fixture-user/github/PwrAgent",
      backend: "codex",
      executionMode: "default",
      prompt: "Start the pending focus thread",
      workMode: "worktree",
      branchName: "main",
      createdAt: 1,
      updatedAt: 1,
    };
    const defaults: NavigationLaunchpadDefaults = {
      backend: "codex",
      executionMode: "default",
    };
    const materializeResponse = createDeferred<{
      backend: "codex";
      threadId: string;
      executionMode: "default";
      workMode: "worktree";
    }>();
    const initialSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-existing",
          title: "Existing thread",
          titleSource: "explicit",
          summary: "Existing thread summary",
          source: "codex",
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
        {
          id: "thread-stay-put",
          title: "Stay put thread",
          titleSource: "explicit",
          summary: "Thread selected while the launchpad is starting",
          source: "codex",
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 900,
        },
      ],
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: ["codex:thread-existing", "codex:thread-stay-put"],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: defaults,
    };
    const readPopulation = vi.fn(async () => initialSnapshot);
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad,
      defaults,
    }));
    const materializeDirectoryLaunchpad = vi.fn(
      async () => await materializeResponse.promise
    );

    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-existing");
    });

    await act(async () => {
      await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
    });

    expect(result.current.selectedLaunchpad?.directoryKey).toBe(directoryKey);

    let materializePromise: Promise<void> | undefined;
    act(() => {
      materializePromise = result.current.materializeDirectoryLaunchpad(directoryKey);
    });

    await waitFor(() => {
      expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith({
        releaseLaunchpadOnSubmit: true,
        codexEnvironmentSetupProgressKey: expect.stringMatching(/^starting-launchpad:/),
        operationId: expect.any(String),
        submittedAt: expect.any(Number),
        directoryKey,
        launchpad: expect.objectContaining({
          directoryKey,
        }),
        input: undefined,
        collaborationMode: undefined,
        reviewTarget: undefined,
      });
    });

    act(() => {
      result.current.selectThread(
        result.current.threads.find((thread) => thread.id === "thread-stay-put")!,
      );
    });
    expect(result.current.selectedThread?.id).toBe("thread-stay-put");

    await act(async () => {
      materializeResponse.resolve({
        backend: "codex",
        threadId: "thread-new",
        executionMode: "default",
        workMode: "worktree",
      });
      await materializePromise;
    });

    expect(result.current.threads.map((thread) => thread.id)).toContain("thread-new");
    expect(result.current.selectedThread?.id).toBe("thread-stay-put");
  });

  describe("a launchpad whose thread is starting", () => {
    const directoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const defaults: NavigationLaunchpadDefaults = {
      backend: "codex",
      executionMode: "default",
    };
    const buildLaunchpad = (prompt: string): NavigationLaunchpadDraft => ({
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/fixture-user/github/PwrAgent",
      backend: "codex",
      executionMode: "default",
      prompt,
      workMode: "worktree",
      branchName: "main",
      createdAt: 1,
      updatedAt: 1,
    });
    type MaterializeResponse = {
      backend: "codex";
      threadId: string;
      executionMode: "default";
      workMode: "worktree";
    };
    const renderStartingLaunchpad = () => {
      const snapshot: NavigationSnapshot = {
        backend: "all",
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [
          {
            id: "thread-existing",
            title: "Existing thread",
            titleSource: "explicit",
            summary: "Existing thread summary",
            source: "codex",
            linkedDirectories: [],
            inbox: { inInbox: false },
            updatedAt: 1_000,
          },
        ],
        directories: [
          {
            key: directoryKey,
            kind: "directory",
            label: "PwrAgent",
            path: "/Users/fixture-user/github/PwrAgent",
            threadKeys: ["codex:thread-existing"],
            needsAttentionCount: 0,
          },
        ],
        launchpadDefaults: defaults,
      };
      const prompts = ["Set up the first thread", "Set up the second thread"];
      const ensureDirectoryLaunchpad = vi.fn(async () => ({
        launchpad: buildLaunchpad(prompts.shift() ?? "Another thread"),
        defaults,
      }));
      const materializations: Array<ReturnType<typeof createDeferred<MaterializeResponse>>> = [];
      const materializeDirectoryLaunchpad = vi.fn(async () => {
        const deferred = createDeferred<MaterializeResponse>();
        materializations.push(deferred);
        return await deferred.promise;
      });
      const readPopulation = vi.fn(async () => snapshot);
      const desktopApi: DesktopApi = {
        ensureDirectoryLaunchpad,
        readPopulation,
        materializeDirectoryLaunchpad,
        onAgentEvent: () => () => undefined,
      };
      const rendered = renderHook(() => useThreadNavigation(desktopApi));
      return { ...rendered, materializations, materializeDirectoryLaunchpad, readPopulation, snapshot };
    };

    it("uses every submitted text part for the starting title", async () => {
      const { result, materializations } = renderStartingLaunchpad();
      await waitFor(() => expect(result.current.selectedThread?.id).toBe("thread-existing"));
      await act(async () => {
        await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
      });

      let start: Promise<void> | undefined;
      act(() => {
        start = result.current.materializeDirectoryLaunchpad(directoryKey, [
          { type: "text", text: "-" },
          { type: "text", text: "Prepare dependency updates" },
        ]);
      });
      await waitFor(() => expect(materializations).toHaveLength(1));
      expect(result.current.pendingLaunchpadCreations[0]?.title).toBe("-\n\nPrepare dependency updates");

      await act(async () => {
        materializations[0]!.resolve({ backend: "codex", threadId: "created", executionMode: "default", workMode: "worktree" });
        await start;
      });
    });

    it("frees the directory's launchpad for another thread", async () => {
      const { result, materializations, materializeDirectoryLaunchpad, readPopulation, snapshot } =
        renderStartingLaunchpad();
      await waitFor(() => {
        expect(result.current.selectedThread?.id).toBe("thread-existing");
      });
      await act(async () => {
        await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
      });

      let firstStart: Promise<void> | undefined;
      act(() => {
        firstStart = result.current.materializeDirectoryLaunchpad(directoryKey);
      });
      await waitFor(() => expect(materializations).toHaveLength(1));

      const [first] = result.current.pendingLaunchpadCreations;
      expect(first).toMatchObject({
        directoryKey,
        directoryLabel: "PwrAgent",
        composerScopeKey: expect.stringMatching(/^launchpad:starting:.+:directory:/),
      });
      expect(first!.selectionKey).toMatch(/^starting-launchpad:/);
      // The submitted message is what the operator is looking at…
      expect(result.current.selectedItemKey).toBe(first!.selectionKey);
      expect(result.current.selectedLaunchpad?.prompt).toBe("Set up the first thread");
      expect(result.current.selectedThread).toBeUndefined();
      // …and the directory holds no draft, so its launchpad button is not marked.
      expect(result.current.directories[0]!.launchpad?.prompt ?? "").toBe("");

      await act(async () => {
        await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
      });
      expect(result.current.selectedItemKey).toBe(`launchpad:${directoryKey}`);
      expect(result.current.pendingLaunchpadCreations).toHaveLength(1);

      let secondStart: Promise<void> | undefined;
      act(() => {
        secondStart = result.current.materializeDirectoryLaunchpad(directoryKey);
      });
      await waitFor(() => expect(materializations).toHaveLength(2));
      const [, second] = result.current.pendingLaunchpadCreations;
      expect(second!.selectionKey).not.toBe(first!.selectionKey);
      expect(second!.composerScopeKey).not.toBe(first!.composerScopeKey);
      expect(second!.setupProgressKey).not.toBe(first!.setupProgressKey);
      expect(materializeDirectoryLaunchpad).toHaveBeenLastCalledWith(expect.objectContaining({
        releaseLaunchpadOnSubmit: true,
        codexEnvironmentSetupProgressKey: second!.setupProgressKey,
      }));

      await act(async () => {
        materializations[0]!.resolve({
          backend: "codex",
          threadId: "thread-first",
          executionMode: "default",
          workMode: "worktree",
        });
        await firstStart;
      });
      // The first thread lands in the list without pulling the operator off
      // the second one, which is still starting.
      expect(result.current.threads.map((thread) => thread.id)).toContain("thread-first");
      expect(result.current.selectedItemKey).toBe(second!.selectionKey);
      expect(result.current.pendingLaunchpadCreations.map((creation) => creation.selectionKey))
        .toEqual([second!.selectionKey]);
      expect(result.current.sidebarLaunchpadCreations).toEqual([
        expect.objectContaining({ selectionKey: first!.selectionKey, threadKey: "codex:thread-first" }),
        expect.objectContaining({ selectionKey: second!.selectionKey }),
      ]);

      await act(async () => {
        materializations[1]!.resolve({
          backend: "codex",
          threadId: "thread-second",
          executionMode: "default",
          workMode: "worktree",
        });
        await secondStart;
      });
      expect(result.current.selectedThread?.id).toBe("thread-second");
      expect(result.current.pendingLaunchpadCreations).toEqual([]);
      expect(result.current.sidebarLaunchpadCreations.map((creation) => creation.threadKey))
        .toEqual(["codex:thread-first", "codex:thread-second"]);
      await act(async () => {
        result.current.selectPendingLaunchpad(first!.selectionKey);
        await result.current.refresh();
      });
      expect(result.current.selectedItemKey).toBe("codex:thread-first");

      const firstPublished = {
        ...snapshot.threads[0]!, id: "thread-first", title: "Set up the first thread",
        linkedDirectories: [{ id: directoryKey, kind: "local" as const, label: "PwrAgent", path: snapshot.directories[0]!.path! }],
      };
      readPopulation.mockResolvedValue({ ...snapshot, threads: [...snapshot.threads, firstPublished],
        directories: [{ ...snapshot.directories[0]!, threadKeys: ["codex:thread-existing", "codex:thread-first"] }],
      });
      await act(async () => { await result.current.refresh(); });
      await waitFor(() => expect(result.current.sidebarLaunchpadCreations.map((creation) => creation.threadKey))
        .toEqual(["codex:thread-second"]));
    });

    it("stops holding a landed launchpad row whose thread never reaches the list", async () => {
      // The owner files the new thread where this view draws nothing, so no
      // collection admits it; the row must not stay Starting.
      const { result, materializations } = renderStartingLaunchpad();
      await waitFor(() => expect(result.current.selectedThread?.id).toBe("thread-existing"));
      await act(async () => {
        await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
      });
      let start: Promise<void> | undefined;
      act(() => {
        start = result.current.materializeDirectoryLaunchpad(directoryKey);
      });
      await waitFor(() => expect(materializations).toHaveLength(1));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        await act(async () => {
          materializations[0]!.resolve({ backend: "codex", threadId: "thread-hidden", executionMode: "default", workMode: "worktree" });
          await start;
        });
        expect(result.current.sidebarLaunchpadCreations).toEqual([
          expect.objectContaining({ threadKey: "codex:thread-hidden" }),
        ]);
        act(() => { vi.advanceTimersByTime(LANDED_START_COLLECTION_GRACE_MS - 1); });
        expect(result.current.sidebarLaunchpadCreations).toHaveLength(1);
        act(() => { vi.advanceTimersByTime(1); });
        expect(result.current.sidebarLaunchpadCreations).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("returns to the directory's launchpad when no thread could be created", async () => {
      const { result, materializations } = renderStartingLaunchpad();
      await waitFor(() => {
        expect(result.current.selectedThread?.id).toBe("thread-existing");
      });
      await act(async () => {
        await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
      });

      let start: Promise<void> | undefined;
      act(() => {
        start = result.current.materializeDirectoryLaunchpad(directoryKey);
      });
      await waitFor(() => expect(materializations).toHaveLength(1));
      expect(result.current.selectedItemKey).toMatch(/^starting-launchpad:/);

      await act(async () => {
        materializations[0]!.reject(new Error("branch already exists"));
        await expect(start).rejects.toThrow("branch already exists");
      });
      expect(result.current.selectedItemKey).toBe(`launchpad:${directoryKey}`);
      expect(result.current.selectedLaunchpad).toMatchObject({
        directoryKey,
        prompt: "Set up the first thread",
      });
      expect(result.current.pendingLaunchpadCreations).toEqual([]);
      expect(result.current.launchpadError).toBe("branch already exists");
    });
  });

  it("does not let an older launchpad completion replace a newer optimistic selection", async () => {
    const firstDirectoryKey = "directory:/Users/fixture-user/github/PwrAgent";
    const secondDirectoryKey = "directory:/Users/fixture-user/github/OtherApp";
    const defaults: NavigationLaunchpadDefaults = {
      backend: "codex",
      executionMode: "default",
    };
    const firstMaterialize = createDeferred<{
      backend: "codex";
      threadId: string;
      executionMode: "default";
      workMode: "worktree";
    }>();
    const secondMaterialize = createDeferred<{
      backend: "codex";
      threadId: string;
      executionMode: "default";
      workMode: "worktree";
    }>();
    const launchpadsByDirectory = new Map<string, NavigationLaunchpadDraft>(
      [firstDirectoryKey, secondDirectoryKey].map((directoryKey) => [
        directoryKey,
        {
          directoryKey,
          directoryKind: "directory",
          directoryLabel: directoryKey === firstDirectoryKey ? "PwrAgent" : "OtherApp",
          directoryPath:
            directoryKey === firstDirectoryKey
              ? "/Users/fixture-user/github/PwrAgent"
              : "/Users/fixture-user/github/OtherApp",
          backend: "codex",
          executionMode: "default",
          prompt:
            directoryKey === firstDirectoryKey
              ? "Start the older pending launchpad"
              : "Start the newer optimistic launchpad",
          workMode: "worktree",
          branchName: "main",
          createdAt: 1,
          updatedAt: 1,
        },
      ])
    );
    const initialSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: firstDirectoryKey,
          kind: "directory",
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
        },
        {
          key: secondDirectoryKey,
          kind: "directory",
          label: "OtherApp",
          path: "/Users/fixture-user/github/OtherApp",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: defaults,
    };
    const readPopulation = vi.fn(async () => initialSnapshot);
    const ensureDirectoryLaunchpad = vi.fn(
      async ({ directoryKey }: { directoryKey: string }) => ({
        launchpad: launchpadsByDirectory.get(directoryKey)!,
        defaults,
      })
    );
    const materializeDirectoryLaunchpad = vi.fn(
      async ({ directoryKey }: { directoryKey: string }) =>
        await (directoryKey === firstDirectoryKey
          ? firstMaterialize.promise
          : secondMaterialize.promise)
    );

    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories).toHaveLength(2);
    });

    await act(async () => {
      await result.current.openDirectoryLaunchpad(
        result.current.directories.find(
          (directory) => directory.key === firstDirectoryKey,
        )!,
      );
    });

    let firstMaterializePromise: Promise<void> | undefined;
    act(() => {
      firstMaterializePromise =
        result.current.materializeDirectoryLaunchpad(firstDirectoryKey);
    });

    await waitFor(() => {
      expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith({
        releaseLaunchpadOnSubmit: true,
        codexEnvironmentSetupProgressKey: expect.stringMatching(/^starting-launchpad:/),
        operationId: expect.any(String),
        submittedAt: expect.any(Number),
        directoryKey: firstDirectoryKey,
        launchpad: expect.objectContaining({
          directoryKey: firstDirectoryKey,
        }),
        input: undefined,
        collaborationMode: undefined,
        reviewTarget: undefined,
      });
    });

    await act(async () => {
      await result.current.openDirectoryLaunchpad(
        result.current.directories.find(
          (directory) => directory.key === secondDirectoryKey,
        )!,
      );
    });

    let secondMaterializePromise: Promise<void> | undefined;
    act(() => {
      secondMaterializePromise =
        result.current.materializeDirectoryLaunchpad(secondDirectoryKey);
    });

    await act(async () => {
      secondMaterialize.resolve({
        backend: "codex",
        threadId: "thread-newer",
        executionMode: "default",
        workMode: "worktree",
      });
      await secondMaterializePromise;
    });

    expect(result.current.selectedThread?.id).toBe("thread-newer");

    await act(async () => {
      firstMaterialize.resolve({
        backend: "codex",
        threadId: "thread-older",
        executionMode: "default",
        workMode: "worktree",
      });
      await firstMaterializePromise;
    });

    expect(result.current.selectedThread?.id).toBe("thread-newer");
    expect(result.current.threads.map((thread) => thread.id)).toContain(
      "thread-newer"
    );
  });

  it("does not keep a directory launchpad selected when a thread in that directory is selected", async () => {
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-1",
          title: "Existing thread",
          titleSource: "explicit" as const,
          summary: "Thread summary",
          source: "codex" as const,
          linkedDirectories: [
            {
              id: "launchpad:directory:/Users/fixture-user/github/PwrAgent",
              label: "PwrAgent",
              path: "/Users/fixture-user/github/PwrAgent",
              kind: "local" as const,
            },
          ],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [
        {
          key: "directory:/Users/fixture-user/github/PwrAgent",
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey: "directory:/Users/fixture-user/github/PwrAgent",
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/fixture-user/github/PwrAgent",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: "",
            workMode: "worktree" as const,
            branchName: "main",
            createdAt: 1,
            updatedAt: 1,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "directory:/Users/fixture-user/github/PwrAgent",
      directoryKind: "directory" as const,
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/fixture-user/github/PwrAgent",
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "",
      workMode: "worktree" as const,
      branchName: "main",
      createdAt: 1,
      updatedAt: 1,
    };
    const desktopApi: DesktopApi = {
      readPopulation,
      ensureDirectoryLaunchpad: vi.fn(async () => ({
        launchpad,
        defaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })),
      markThreadSeen: vi.fn(async () => ({
        backend: "codex",
        threadId: "thread-1",
        seenAt: Date.now(),
      })),
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });
    expect(result.current.selectedLaunchpad).toBeUndefined();

    await act(async () => {
      await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
    });

    expect(result.current.selectedLaunchpad?.directoryKey).toBe(
      "directory:/Users/fixture-user/github/PwrAgent"
    );

    await act(async () => {
      result.current.selectThread(result.current.threads[0]!);
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });
    expect(result.current.selectedLaunchpad).toBeUndefined();
    // An already-read thread has nothing to write.
    expect(desktopApi.markThreadSeen).not.toHaveBeenCalled();
  });

  it("keeps newer launchpad edits when an older update response resolves later", async () => {
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "directory:/Users/fixture-user/github/PwrAgent",
      directoryKind: "directory" as const,
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/fixture-user/github/PwrAgent",
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "",
      workMode: "local" as const,
      branchName: "main",
      createdAt: 1,
      updatedAt: 1,
    };
    const olderUpdate = createDeferred<{
      defaults: typeof defaults;
      launchpad: typeof launchpad;
    }>();
    const newerUpdate = createDeferred<{
      defaults: typeof defaults;
      launchpad: typeof launchpad;
    }>();
    const updateDirectoryLaunchpad = vi
      .fn()
      .mockReturnValueOnce(olderUpdate.promise)
      .mockReturnValueOnce(newerUpdate.promise);
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: "directory:/Users/fixture-user/github/PwrAgent",
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad,
        },
      ],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.directoryKey).toBe(
        "directory:/Users/fixture-user/github/PwrAgent"
      );
    });

    let firstUpdate: Promise<void> | undefined;
    let secondUpdate: Promise<void> | undefined;
    act(() => {
      firstUpdate = result.current.updateDirectoryLaunchpad(
        "directory:/Users/fixture-user/github/PwrAgent",
        { prompt: "older prompt" },
      );
      secondUpdate = result.current.updateDirectoryLaunchpad(
        "directory:/Users/fixture-user/github/PwrAgent",
        { prompt: "newer prompt" },
      );
    });

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.prompt).toBe("newer prompt");
    });

    await act(async () => {
      newerUpdate.resolve({
        defaults,
        launchpad: {
          ...launchpad,
          prompt: "newer prompt",
          updatedAt: 3,
        },
      });
      await secondUpdate!;
    });
    expect(result.current.selectedLaunchpad?.prompt).toBe("newer prompt");

    await act(async () => {
      olderUpdate.resolve({
        defaults,
        launchpad: {
          ...launchpad,
          prompt: "older prompt",
          updatedAt: 2,
        },
      });
      await firstUpdate!;
    });

    expect(result.current.selectedLaunchpad?.prompt).toBe("newer prompt");
  });

  it("atomically restores remembered reasoning when a launchpad model changes", async () => {
    const defaults: NavigationLaunchpadDefaults = {
      backend: "codex",
      executionMode: "default",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
    };
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "directory:/Users/fixture-user/github/PwrAgent",
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/fixture-user/github/PwrAgent",
      backend: "codex",
      executionMode: "default",
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
      providerSettings: {
        codex: {
          model: "gpt-5.6-sol",
          reasoningEffort: "high",
          reasoningEffortsByModel: {
            "gpt-5.6-sol": "high",
            "gpt-5.6-terra": "medium",
          },
        },
      },
      prompt: "",
      workMode: "local",
      branchName: "main",
      createdAt: 1,
      updatedAt: 1,
    };
    const terraUpdate = createDeferred<{
      defaults: NavigationLaunchpadDefaults;
      launchpad: NavigationLaunchpadDraft;
    }>();
    const solUpdate = createDeferred<{
      defaults: NavigationLaunchpadDefaults;
      launchpad: NavigationLaunchpadDraft;
    }>();
    const updateDirectoryLaunchpad = vi
      .fn()
      .mockReturnValueOnce(terraUpdate.promise)
      .mockReturnValueOnce(solUpdate.promise);
    const terraResponse = {
      defaults: {
        ...defaults,
        model: "gpt-5.6-terra",
        reasoningEffort: "medium",
      },
      launchpad: {
        ...launchpad,
        model: "gpt-5.6-terra",
        reasoningEffort: "medium",
        providerSettings: {
          codex: {
            ...launchpad.providerSettings?.codex,
            model: "gpt-5.6-terra",
            reasoningEffort: "medium",
          },
        },
        updatedAt: 2,
      },
    } satisfies {
      defaults: NavigationLaunchpadDefaults;
      launchpad: NavigationLaunchpadDraft;
    };
    const solResponse = {
      defaults,
      launchpad: {
        ...launchpad,
        updatedAt: 3,
      },
    } satisfies {
      defaults: NavigationLaunchpadDefaults;
      launchpad: NavigationLaunchpadDraft;
    };
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: launchpad.directoryKey,
          kind: "directory" as const,
          label: launchpad.directoryLabel,
          path: launchpad.directoryPath,
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad,
        },
      ],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.reasoningEffort).toBe("high");
    });

    let firstUpdate: Promise<void> | undefined;
    act(() => {
      firstUpdate = result.current.updateDirectoryLaunchpad(
        launchpad.directoryKey,
        { model: "gpt-5.6-terra" },
        { stickySettingsChanged: true },
      );
    });

    expect(result.current.selectedLaunchpad).toMatchObject({
      model: "gpt-5.6-terra",
      reasoningEffort: "medium",
    });

    await act(async () => {
      terraUpdate.resolve(terraResponse);
      await firstUpdate;
    });

    let secondUpdate: Promise<void> | undefined;
    act(() => {
      secondUpdate = result.current.updateDirectoryLaunchpad(
        launchpad.directoryKey,
        { model: "gpt-5.6-sol" },
        { stickySettingsChanged: true },
      );
    });

    expect(result.current.selectedLaunchpad).toMatchObject({
      model: "gpt-5.6-sol",
      reasoningEffort: "high",
    });

    await act(async () => {
      solUpdate.resolve(solResponse);
      await secondUpdate;
    });
  });

  it.each([
    { model: "gpt-6.1-sol", reasoningEffort: "low" },
    { model: "gpt-6-sol", reasoningEffort: "low" },
    { model: undefined, reasoningEffort: undefined },
  ])("reconciles open drafts before submitting after defaults change to $model/$reasoningEffort", async (selection) => {
    const defaults: NavigationLaunchpadDefaults = { backend: "codex", executionMode: "full-access" };
    const launchpad: NavigationLaunchpadDraft = {
      ...defaults, directoryKey: "directory:/fixture", directoryKind: "directory", directoryLabel: "Fixture",
      directoryPath: "/fixture", model: "gpt-6-sol", reasoningEffort: "high", workMode: "worktree",
      prompt: "unsent draft", editorDocument: { type: "doc", content: [] },
      fileAttachments: [{ id: "file", label: "fixture.txt", path: "/fixture.txt" }],
      imageAttachments: [{ id: "image", name: "fixture.png", size: 10, type: "image/png", url: "data:image/png;base64,AA==" }],
      fastMode: true, codexEnvironmentId: "fixture-environment", mcpConnectionIds: ["fixture-connection"],
      createdAt: 1, updatedAt: 1,
    };
    const inactive: NavigationLaunchpadDraft = {
      ...launchpad, directoryKey: "directory:/inactive", backend: "acp:kimi", model: "kimi-k3",
      providerSettings: { codex: { model: "gpt-6-sol", reasoningEffort: "high", fastMode: true } },
    };
    const remote: NavigationLaunchpadDraft = {
      ...launchpad, directoryKey: "directory:/remote", federationTarget: { scope: "remote", instanceId: "peer" },
    };
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const, threadId: "created-thread", executionMode: "full-access" as const, workMode: "worktree" as const,
    }));
    const api: DesktopApi = {
      readPopulation: vi.fn(async (): Promise<NavigationSnapshot> => ({
        backend: "all", fetchedAt: 1, unchanged: false, threads: [], inboxThreadKeys: [],
        directories: [launchpad, inactive, remote].map((draft) => ({
          key: draft.directoryKey, kind: "directory" as const, label: "Fixture", path: draft.directoryPath,
          threadKeys: [], needsAttentionCount: 0, launchpad: draft,
        })), launchpadDefaults: defaults,
      })),
      ensureDirectoryLaunchpad: vi.fn(async (request) => ({
        launchpad: [launchpad, inactive, remote].find((draft) => draft.directoryKey === request.directoryKey)!, defaults,
      })),
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };
    const before: Record<string, DesktopProviderModelDefaults> = {
      codex: { model: "gpt-6-sol", reasoningEffortsByModel: { "gpt-6-sol": "high" } },
    };
    const after: Record<string, DesktopProviderModelDefaults> = selection.model
      ? { codex: { model: selection.model, reasoningEffortsByModel: { [selection.model]: selection.reasoningEffort! } } }
      : {};
    const { result, rerender } = renderHook((props) => useThreadNavigation(api, props), {
      initialProps: { providerModelDefaults: before, threadViewVisible: true },
    });
    await waitFor(() => expect(result.current.directories).toHaveLength(3));
    await act(async () => { await result.current.openDirectoryLaunchpad(result.current.directories.find((directory) => directory.key === remote.directoryKey)!); });
    await act(async () => { await result.current.openDirectoryLaunchpad(result.current.directories.find((directory) => directory.key === inactive.directoryKey)!); });
    await act(async () => { await result.current.openDirectoryLaunchpad(result.current.directories.find((directory) => directory.key === launchpad.directoryKey)!); });
    expect(result.current.selectedLaunchpad).toMatchObject({ model: "gpt-6-sol", reasoningEffort: "high" });
    rerender({ providerModelDefaults: after, threadViewVisible: false });
    rerender({ providerModelDefaults: after, threadViewVisible: true });
    await waitFor(() => expect(result.current.selectedLaunchpad).toMatchObject({
      ...launchpad, ...selection, editorDocument: launchpad.editorDocument,
    }));
    const parked = result.current.directories.find((directory) => directory.key === inactive.directoryKey)!.launchpad!;
    expect(parked).toMatchObject({ model: "kimi-k3", prompt: "unsent draft", fileAttachments: launchpad.fileAttachments });
    expect(parked.providerSettings?.codex).toMatchObject(selection);
    expect(result.current.directories.find((directory) => directory.key === remote.directoryKey)?.launchpad).toMatchObject({ model: "gpt-6-sol", reasoningEffort: "high" });
    await act(async () => { await result.current.materializeDirectoryLaunchpad(launchpad.directoryKey); });
    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      launchpad: expect.objectContaining({ ...launchpad, ...selection }),
    }));
  });

  it("keeps deliberate draft choices on the first Settings snapshot and unrelated refreshes", async () => {
    const defaults: NavigationLaunchpadDefaults = { backend: "codex", executionMode: "default" };
    const launchpad: NavigationLaunchpadDraft = {
      ...defaults, directoryKey: "directory:/fixture", directoryKind: "directory", directoryLabel: "Fixture",
      model: "custom-model", reasoningEffort: "high", workMode: "local", prompt: "draft", createdAt: 1, updatedAt: 1,
    };
    const api: DesktopApi = {
      readPopulation: vi.fn(async (): Promise<NavigationSnapshot> => ({
        backend: "all", fetchedAt: 1, unchanged: false, threads: [], inboxThreadKeys: [],
        directories: [{ key: launchpad.directoryKey, kind: "directory", label: "Fixture",
          threadKeys: [], needsAttentionCount: 0, launchpad }], launchpadDefaults: defaults,
      })),
      ensureDirectoryLaunchpad: vi.fn(async () => ({ launchpad, defaults })),
      onAgentEvent: () => () => undefined,
    };
    const { result, rerender } = renderHook((props) => useThreadNavigation(api, props), {
      initialProps: { providerModelDefaults: undefined as Record<string, DesktopProviderModelDefaults> | undefined },
    });
    await waitFor(() => expect(result.current.directories).toHaveLength(1));
    await act(async () => { await result.current.openDirectoryLaunchpad(result.current.directories[0]!); });
    const providerModelDefaults = { codex: { model: "gpt-6.1-sol", reasoningEffortsByModel: { "gpt-6.1-sol": "low" } } };
    rerender({ providerModelDefaults });
    rerender({ providerModelDefaults: structuredClone(providerModelDefaults) });
    expect(result.current.selectedLaunchpad).toMatchObject({ model: "custom-model", reasoningEffort: "high", prompt: "draft" });
  });

  it("applies a changed provider access default to open drafts and keeps their models", async () => {
    const defaults: NavigationLaunchpadDefaults = { backend: "claude", executionMode: "auto" };
    const launchpad: NavigationLaunchpadDraft = {
      ...defaults, directoryKey: "directory:/fixture", directoryKind: "directory", directoryLabel: "Fixture",
      model: "opus", workMode: "local", prompt: "draft", createdAt: 1, updatedAt: 1,
    };
    const api: DesktopApi = {
      readPopulation: vi.fn(async (): Promise<NavigationSnapshot> => ({
        backend: "all", fetchedAt: 1, unchanged: false, threads: [], inboxThreadKeys: [],
        directories: [{ key: launchpad.directoryKey, kind: "directory", label: "Fixture",
          threadKeys: [], needsAttentionCount: 0, launchpad }], launchpadDefaults: defaults,
      })),
      ensureDirectoryLaunchpad: vi.fn(async () => ({ launchpad, defaults })),
      onAgentEvent: () => () => undefined,
    };
    const { result, rerender } = renderHook((props) => useThreadNavigation(api, props), {
      initialProps: { providerModelDefaults: {} as Record<string, DesktopProviderModelDefaults> },
    });
    await waitFor(() => expect(result.current.directories).toHaveLength(1));
    await act(async () => { await result.current.openDirectoryLaunchpad(result.current.directories[0]!); });
    expect(result.current.selectedLaunchpad).toMatchObject({ executionMode: "auto" });
    rerender({ providerModelDefaults: {
      claude: { reasoningEffortsByModel: {}, executionMode: "full-access" },
    } });
    await waitFor(() => expect(result.current.selectedLaunchpad).toMatchObject({
      executionMode: "full-access", model: "opus", prompt: "draft",
    }));
  });

  it("keeps launchpad environment controls stable after prompt-only update responses", async () => {
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "directory:/Users/fixture-user/github/PwrAgent",
      directoryKind: "directory" as const,
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/fixture-user/github/PwrAgent",
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "",
      workMode: "local" as const,
      branchName: "main",
      codexEnvironmentId: "environment",
      codexEnvironmentExecutionTarget: "local" as const,
      codexEnvironmentOptions: [
        {
          id: "environment",
          name: "PwrAgnt",
          sourcePath: "/Users/fixture-user/github/PwrAgent/.codex/environments/environment.toml",
          setupScript: "pnpm install",
          actions: [
            {
              id: "dev",
              name: "Dev",
              command: "pnpm dev",
            },
          ],
        },
      ],
      createdAt: 1,
      updatedAt: 1,
    };
    const promptUpdate = createDeferred<{
      defaults: typeof defaults;
      launchpad: typeof launchpad;
    }>();
    const updateDirectoryLaunchpad = vi.fn().mockReturnValueOnce(promptUpdate.promise);
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: launchpad.directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad,
        },
      ],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.codexEnvironmentId).toBe("environment");
    });

    let update: Promise<void> | undefined;
    act(() => {
      update = result.current.updateDirectoryLaunchpad(launchpad.directoryKey, {
        prompt: "typing",
      });
    });

    await act(async () => {
      promptUpdate.resolve({
        defaults,
        launchpad: {
          ...launchpad,
          prompt: "typing",
          codexEnvironmentId: undefined,
          codexEnvironmentExecutionTarget: undefined,
          codexEnvironmentOptions: [],
          updatedAt: 2,
        },
      });
      await update!;
    });

    expect(result.current.selectedLaunchpad).toMatchObject({
      prompt: "typing",
      codexEnvironmentId: "environment",
      codexEnvironmentExecutionTarget: "local",
      codexEnvironmentOptions: [
        expect.objectContaining({
          id: "environment",
          name: "PwrAgnt",
        }),
      ],
    });
  });

  it("keeps owner environment metadata after remote viewer environment updates", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "owner-instance",
    };
    (window as unknown as {
      __pwragentFederationTarget?: typeof federationTarget;
    }).__pwragentFederationTarget = federationTarget;
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "directory:/owner-only/PwrAgent",
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/owner-only/PwrAgent",
      backend: "codex",
      executionMode: "default",
      prompt: "",
      workMode: "local",
      codexEnvironmentOptions: [
        {
          id: "environment",
          name: "PwrAgent",
          sourcePath: "/owner-only/PwrAgent/.codex/environments/environment.toml",
          setupScript: "pnpm install",
          actions: [],
        },
      ],
      createdAt: 1,
      updatedAt: 1,
    };
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      defaults,
      launchpad: {
        ...launchpad,
        codexEnvironmentId: undefined,
        codexEnvironmentExecutionTarget: undefined,
        codexEnvironmentOptions: [],
        updatedAt: 2,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        federationTarget,
        inboxThreadKeys: [],
        threads: [],
        directories: [
          {
            key: launchpad.directoryKey,
            kind: "directory" as const,
            label: launchpad.directoryLabel,
            path: launchpad.directoryPath,
            threadKeys: [],
            needsAttentionCount: 0,
            launchpad,
          },
        ],
        launchpadDefaults: defaults,
      })),
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.directoryKey).toBe(
        launchpad.directoryKey,
      );
    });

    await act(async () => {
      await result.current.updateDirectoryLaunchpad(launchpad.directoryKey, {
        codexEnvironmentId: "environment",
        codexEnvironmentExecutionTarget: "local",
      });
    });

    expect(result.current.selectedLaunchpad).toMatchObject({
      codexEnvironmentId: "environment",
      codexEnvironmentExecutionTarget: "local",
      codexEnvironmentOptions: [
        expect.objectContaining({
          id: "environment",
          name: "PwrAgent",
        }),
      ],
    });
  });

  it("keeps the owner's environments when editing a pinned peer's draft in the main window", async () => {
    const federationTarget = { scope: "remote" as const, instanceId: "remote-instance" };
    const project = {
      key: "directory:/Users/fixture/src/PwrAgent",
      kind: "directory" as const,
      label: "PwrAgent",
      path: "/Users/fixture/src/PwrAgent",
      threadKeys: [],
      needsAttentionCount: 0,
    };
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const snapshot = (target?: typeof federationTarget): NavigationSnapshot => ({
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: target ? [project] : [],
      launchpadDefaults: defaults,
      ...(target ? { federationTarget: target } : {}),
    });
    const ownerEnvironment = {
      id: "environment",
      name: "Owner environment",
      sourcePath: "/Users/fixture/src/PwrAgent/.codex/environments/environment.toml",
      actions: [],
    };
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: project.key,
      directoryKind: "directory",
      directoryLabel: project.label,
      directoryPath: project.path,
      backend: "codex",
      executionMode: "default",
      prompt: "",
      workMode: "local",
      federationTarget,
      codexEnvironmentOptions: [ownerEnvironment],
      syncedOwnerSettingsKey: "m2-owner-key",
      createdAt: 1,
      updatedAt: 1,
    };
    // This machine stores the draft and reads none of the peer's folders.
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      defaults,
      launchpad: {
        ...launchpad,
        federationTarget: undefined,
        codexEnvironmentId: "environment",
        codexEnvironmentOptions: undefined,
        updatedAt: 2,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async (request) => snapshot(request?.federationTarget as typeof federationTarget | undefined)),
      getNavigationQueryPage: async (request) => navigationQueryFixture(request,
        snapshot(request.federationTarget as typeof federationTarget | undefined)),
      ensureDirectoryLaunchpad: vi.fn(async () => ({ launchpad, defaults })),
      updateDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await act(async () => {
      await result.current.openFederatedDirectoryLaunchpad(federationTarget, project);
    });
    await act(async () => {
      await result.current.updateDirectoryLaunchpad(project.key, {
        codexEnvironmentId: "environment",
        codexEnvironmentExecutionTarget: "local",
      });
    });

    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        federationTarget,
        directoryKey: project.key,
        patch: expect.objectContaining({ syncedOwnerSettingsKey: "m2-owner-key" }),
      }),
    );
    expect(result.current.selectedLaunchpad).toMatchObject({
      federationTarget,
      codexEnvironmentId: "environment",
      codexEnvironmentOptions: [expect.objectContaining({ name: "Owner environment" })],
    });

    // Saves for the same key that belong to another owner leave the open
    // peer's draft alone.
    updateDirectoryLaunchpad.mockClear();
    const otherPeer = { scope: "remote" as const, instanceId: "other-instance" };
    await act(async () => {
      await result.current.updateDirectoryLaunchpad(
        project.key,
        { prompt: "for the other peer" },
        { owner: otherPeer },
      );
    });
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith({
      federationTarget: otherPeer,
      directoryKey: project.key,
      patch: { prompt: "for the other peer", draftEditId: expect.any(String) },
      stickySettingsChanged: undefined,
    });
    await act(async () => {
      await result.current.updateDirectoryLaunchpad(
        project.key,
        { prompt: "for this machine" },
        { owner: { scope: "local" } },
      );
    });
    expect(updateDirectoryLaunchpad).toHaveBeenLastCalledWith({
      directoryKey: project.key,
      patch: { prompt: "for this machine", draftEditId: expect.any(String) },
      stickySettingsChanged: undefined,
    });
    expect(result.current.selectedLaunchpad).toMatchObject({
      federationTarget,
      prompt: "",
    });
  });

  it("keeps launchpad updates stable across remote viewer rerenders", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "owner-instance",
    };
    (window as unknown as {
      __pwragentFederationTarget?: typeof federationTarget;
    }).__pwragentFederationTarget = federationTarget;
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        federationTarget,
        inboxThreadKeys: [],
        threads: [],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })),
      onAgentEvent: () => () => undefined,
    };

    const { result, rerender } = renderHook(() =>
      useThreadNavigation(desktopApi)
    );

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    const initialUpdateDirectoryLaunchpad =
      result.current.updateDirectoryLaunchpad;

    rerender();

    expect(result.current.updateDirectoryLaunchpad).toBe(
      initialUpdateDirectoryLaunchpad,
    );
  });

  it("keeps server-confirmed settingsTouchedAt after sticky launchpad updates", async () => {
    const defaults: NavigationLaunchpadDefaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "directory:/Users/fixture-user/github/PwrAgent",
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/fixture-user/github/PwrAgent",
      backend: "codex",
      executionMode: "default",
      prompt: "",
      workMode: "local",
      branchName: "main",
      createdAt: 1,
      updatedAt: 1,
    };
    const stickyUpdate = createDeferred<{
      defaults: typeof defaults;
      launchpad: NavigationLaunchpadDraft;
    }>();
    const updateDirectoryLaunchpad = vi.fn().mockReturnValueOnce(stickyUpdate.promise);
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: launchpad.directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/fixture-user/github/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad,
        },
      ],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.workMode).toBe("local");
    });

    let update: Promise<void> | undefined;
    act(() => {
      update = result.current.updateDirectoryLaunchpad(
        launchpad.directoryKey,
        {
          workMode: "worktree",
        },
        { stickySettingsChanged: true },
      );
    });

    const draftEditId = updateDirectoryLaunchpad.mock.calls[0][0].patch.draftEditId;
    expect(result.current.selectedLaunchpad?.draftEditId).toBe(draftEditId);

    await act(async () => {
      stickyUpdate.resolve({
        defaults: {
          ...defaults,
          workMode: "worktree",
        },
        launchpad: {
          ...launchpad,
          workMode: "worktree",
          draftEditId,
          settingsTouchedAt: 123_456,
          updatedAt: 2,
        },
      });
      await update!;
    });

    expect(result.current.selectedLaunchpad).toMatchObject({
      workMode: "worktree",
      settingsTouchedAt: 123_456,
    });
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: launchpad.directoryKey,
      patch: {
        workMode: "worktree",
        draftEditId: expect.any(String),
      },
      stickySettingsChanged: true,
    });
  });

  it.each(["default", "auto", "full-access"] as const)(
    "preserves saved %s access when opening a new-thread launchpad",
    async (executionMode) => {
      let launchpad: NavigationLaunchpadDraft = {
        directoryKey: "workspace:new-thread",
        directoryKind: "workspace",
        directoryLabel: "Workspaces",
        backend: "codex",
        executionMode,
        prompt: "",
        workMode: "local",
        createdAt: 1,
        updatedAt: 2,
      };
      const defaults: NavigationLaunchpadDefaults = { backend: "codex", executionMode: "default" };
      const ensureDirectoryLaunchpad = vi.fn(async () => ({ launchpad, defaults }));
      const updateDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>(async ({ patch }) => {
        launchpad = { ...launchpad, ...patch };
        return { launchpad, defaults };
      });
      const desktopApi: DesktopApi = {
        ensureDirectoryLaunchpad,
        updateDirectoryLaunchpad,
        readPopulation: async () => ({
          backend: "all",
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: [],
          threads: [],
          directories: [],
          launchpadDefaults: defaults,
        }),
        onAgentEvent: () => () => undefined,
      };
      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loaded).toBe(true));

      await act(async () => { await result.current.createThread(); });

      expect(result.current.selectedLaunchpad?.executionMode).toBe(executionMode);
      expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();

      // An explicit caller override still applies, including "default".
      const override = executionMode === "default" ? "auto" : "default";
      await act(async () => { await result.current.createThread(undefined, override); });
      expect(result.current.selectedLaunchpad?.executionMode).toBe(override);
      expect(updateDirectoryLaunchpad).toHaveBeenCalledWith({
        directoryKey: launchpad.directoryKey,
        patch: { executionMode: override },
      });
    },
  );

  it("opens masthead new-thread drafts inside the Workspaces directory", async () => {
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "workspace:/Users/test/.pwragent/projects",
        directoryKind: "workspace" as const,
        directoryLabel: "Workspaces",
        directoryPath: "/Users/test/.pwragent/projects",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: "workspace:/Users/test/.pwragent/projects",
          kind: "workspace" as const,
          label: "Workspaces",
          path: "/Users/test/.pwragent/projects",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories[0]?.label).toBe("Workspaces");
    });

    await act(async () => {
      await result.current.createThread();
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "workspace:/Users/test/.pwragent/projects",
      directoryKind: "workspace",
      directoryLabel: "Scratch",
      directoryPath: "/Users/test/.pwragent/projects",
      preferredBackend: undefined,
    });
    expect(result.current.selectedItemKey).toBe(
      "launchpad:workspace:/Users/test/.pwragent/projects"
    );
    expect(result.current.selectedDirectory?.label).toBe("Workspaces");
    expect(result.current.selectedLaunchpad?.directoryKind).toBe("workspace");
    expect(result.current.directories.map((directory) => directory.label)).toEqual([
      "Workspaces",
    ]);
    expect(result.current.directories.some((directory) => directory.kind === "unlinked")).toBe(
      false
    );
  });

  it("publishes a create failure to the notice stack and clears it on retry", async () => {
    // Regression: `Desktop backend registry is closed` pinned itself in the
    // sidebar masthead with no dismiss, no timeout, and a permanent layout
    // cost. It is a durable toast now, and the retry that clears the hook's
    // slot has to take the toast down with it.
    let attempt = 0;
    const ensureDirectoryLaunchpad = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("Desktop backend registry is closed");
      }
      return {
        launchpad: {
          directoryKey: "workspace:/Users/test/.pwragent/projects",
          directoryKind: "workspace" as const,
          directoryLabel: "Workspaces",
          directoryPath: "/Users/test/.pwragent/projects",
          backend: "codex" as const,
          executionMode: "default" as const,
          prompt: "",
          workMode: "local" as const,
          createdAt: 1,
          updatedAt: 2,
        },
        defaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      };
    });
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: "workspace:/Users/test/.pwragent/projects",
          kind: "workspace" as const,
          label: "Workspaces",
          path: "/Users/test/.pwragent/projects",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const onThreadActionError = vi.fn();
    const { result } = renderHook(() =>
      useThreadNavigation(desktopApi, { onThreadActionError }),
    );

    await waitFor(() => {
      expect(result.current.directories[0]?.label).toBe("Workspaces");
    });

    await act(async () => {
      await result.current.createThread();
    });

    await waitFor(() => {
      expect(latestThreadActionError(onThreadActionError, "create-thread")).toBe(
        "Desktop backend registry is closed",
      );
    });

    await act(async () => {
      await result.current.createThread();
    });

    await waitFor(() => {
      expect(
        latestThreadActionError(onThreadActionError, "create-thread"),
      ).toBeUndefined();
    });
  });

  it("opens masthead new-thread drafts while the initial navigation snapshot is loading", async () => {
    const initialSnapshot = createDeferred<NavigationSnapshot>();
    const emptySnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey: "workspace:new-thread",
      directoryKind: "workspace",
      directoryLabel: "Workspaces",
      backend: "codex",
      executionMode: "default",
      prompt: "",
      workMode: "local",
      createdAt: 1,
      updatedAt: 2,
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad,
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi
      .fn()
      .mockReturnValueOnce(initialSnapshot.promise)
      .mockResolvedValue(emptySnapshot);
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    let create!: Promise<void>;
    act(() => {
      create = result.current.createThread();
    });

    await waitFor(() => {
      expect(ensureDirectoryLaunchpad).toHaveBeenCalled();
    });

    await act(async () => {
      initialSnapshot.resolve(emptySnapshot);
      await create;
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "workspace:new-thread",
      directoryKind: "workspace",
      directoryLabel: "Scratch",
      directoryPath: undefined,
      preferredBackend: undefined,
    });
    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.directoryKey).toBe(
        "workspace:new-thread"
      );
      expect(result.current.selectedDirectory?.kind).toBe("workspace");
    });
  });

  it("rebases a loading fallback launchpad without duplicating it or losing viewer input", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "owner-mini",
    };
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const initialSnapshot = createDeferred<NavigationSnapshot>();
    const workspaceKey = "workspace:/Users/test/.pwragent/profiles/default/projects";
    const canonicalSnapshot: NavigationSnapshot = {
      backend: "all",
      federationTarget,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [{ id: "scratch-thread", source: "codex", title: "Scratch thread", titleSource: "explicit",
        linkedDirectories: [], inbox: { inInbox: true } }],
      directories: [{
        key: workspaceKey,
        kind: "workspace",
        label: "Workspaces",
        path: "/Users/test/.pwragent/profiles/default/projects",
        threadKeys: ["codex:scratch-thread"],
        needsAttentionCount: 1,
        pinnedRank: "6144",
        launchpad: {
          directoryKey: workspaceKey,
          directoryKind: "workspace",
          directoryLabel: "Workspaces",
          directoryPath: "/Users/test/.pwragent/profiles/default/projects",
          backend: "codex",
          executionMode: "default",
          model: "owner-model",
          prompt: "Owner snapshot draft",
          workMode: "local",
          createdAt: 1,
          updatedAt: 1,
        },
      }],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const fallbackLaunchpad: NavigationLaunchpadDraft = {
      directoryKey: "workspace:new-thread",
      directoryKind: "workspace",
      directoryLabel: "Workspaces",
      backend: "codex",
      executionMode: "default",
      model: "viewer-model",
      prompt: "Viewer unsent draft",
      workMode: "local",
      createdAt: 1,
      updatedAt: 2,
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: fallbackLaunchpad,
      defaults: canonicalSnapshot.launchpadDefaults,
    }));
    const readPopulation = vi
      .fn()
      .mockReturnValueOnce(initialSnapshot.promise)
      .mockResolvedValue(canonicalSnapshot);
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    let create!: Promise<void>;
    act(() => {
      create = result.current.createThread(undefined, "default", {
        forceWorkspace: true,
      });
    });

    await waitFor(() => {
      expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
        federationTarget,
        directoryKey: "workspace:new-thread",
        directoryKind: "workspace",
        directoryLabel: "Scratch",
        directoryPath: undefined,
        preferredBackend: undefined,
      });
    });

    await act(async () => {
      initialSnapshot.resolve(canonicalSnapshot);
      await create;
    });

    await waitFor(() => {
      expect(result.current.directories).toHaveLength(1);
      expect(result.current.directories[0]).toMatchObject({
        key: workspaceKey,
        path: "/Users/test/.pwragent/profiles/default/projects",
        counts: { total: 1, unread: 1 },
        pinnedRank: "6144",
        launchpad: {
          directoryKey: workspaceKey,
          directoryPath: "/Users/test/.pwragent/profiles/default/projects",
          model: "viewer-model",
          prompt: "Viewer unsent draft",
        },
      });
      expect(result.current.selectedItemKey).toBe(`launchpad:${workspaceKey}`);
      expect(result.current.selectedDirectory?.key).toBe(workspaceKey);
    });
  });

  it("creates a new thread in the selected thread's project directory", async () => {
    const directoryKey = "directory:/Users/test/PwrAgent";
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey,
        directoryKind: "directory" as const,
        directoryLabel: "PwrAgent",
        directoryPath: "/Users/test/PwrAgent",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "Project thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [
            {
              id: "linked-dir-1",
              label: "PwrAgent",
              path: "/Users/test/PwrAgent",
              kind: "local" as const,
            },
          ],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [
        {
          key: directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/test/PwrAgent",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 0,
        },
        {
          key: "workspace:/Users/test/.pwragent/projects",
          kind: "workspace" as const,
          label: "Workspaces",
          path: "/Users/test/.pwragent/projects",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(1);
    });

    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });

    await act(async () => {
      await result.current.createThread();
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/test/PwrAgent",
      preferredBackend: undefined,
    });
    expect(result.current.selectedItemKey).toBe(`launchpad:${directoryKey}`);
    expect(result.current.selectedDirectory?.key).toBe(directoryKey);
    expect(result.current.selectedLaunchpad?.directoryKey).toBe(directoryKey);
  });

  it("does not let a same-key viewer launchpad replace remote branch authority", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "owner-one",
    };
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const directoryKey = "directory:/shared/PwrAgent";
    const ownerGitStatus = {
      currentBranch: "owner/main",
      branches: ["owner/main", "owner/release"],
      branchDetails: [
        { name: "owner/main", lastCommitAt: 200 },
        { name: "owner/release", lastCommitAt: 100 },
      ],
      baseBranches: ["owner/main", "owner/release", "origin/release"],
      baseBranchDetails: [
        { name: "origin/release", lastCommitAt: 90 },
      ],
      syncState: "in-sync" as const,
    };
    const snapshot: NavigationSnapshot = {
      backend: "all",
      federationTarget,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:remote-thread"],
      threads: [{
        id: "remote-thread",
        title: "Remote work",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [{ id: directoryKey, label: "Owner PwrAgent", kind: "local", path: "/shared/PwrAgent" }],
        projectKey: "/shared/PwrAgent",
        inbox: { inInbox: true },
        updatedAt: 1,
      }],
      directories: [{
        key: directoryKey,
        kind: "directory",
        label: "Owner PwrAgent",
        path: "/shared/PwrAgent",
        threadKeys: ["codex:remote-thread"],
        needsAttentionCount: 0,
        gitStatus: ownerGitStatus,
      }],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey,
        directoryKind: "directory" as const,
        directoryLabel: "Viewer PwrAgent",
        directoryPath: "/shared/PwrAgent",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "viewer-persisted draft",
        workMode: "local" as const,
        branchName: "viewer/local-only",
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: snapshot.launchpadDefaults,
      gitStatus: ownerGitStatus,
    }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation: vi.fn(async () => snapshot),
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("remote-thread");
    });
    await act(async () => {
      await result.current.createThread();
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      federationTarget,
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "Owner PwrAgent",
      directoryPath: "/shared/PwrAgent",
      gitStatus: ownerGitStatus,
      currentBranch: "owner/main",
      preferredBackend: undefined,
    });
    expect(result.current.selectedDirectory?.label).toBe("Owner PwrAgent");
    expect(result.current.selectedDirectory?.gitStatus).toEqual(ownerGitStatus);
    expect(result.current.selectedLaunchpad).toMatchObject({
      prompt: "viewer-persisted draft",
      directoryLabel: "Owner PwrAgent",
      branchName: "owner/main",
    });

    ensureDirectoryLaunchpad.mockResolvedValueOnce({
      launchpad: {
        directoryKey,
        directoryKind: "directory" as const,
        directoryLabel: "Viewer PwrAgent",
        directoryPath: "/shared/PwrAgent",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "remote base draft",
        workMode: "local" as const,
        branchName: "origin/release",
        createdAt: 1,
        updatedAt: 3,
      },
      defaults: snapshot.launchpadDefaults,
      gitStatus: ownerGitStatus,
    });
    await act(async () => {
      await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
    });
    expect(result.current.selectedLaunchpad).toMatchObject({
      prompt: "remote base draft",
      branchName: "origin/release",
    });
  });

  it("forces a directory-less workspace draft even when a directory is in context", async () => {
    const directoryKey = "directory:/Users/test/PwrAgent";
    const workspaceKey = "workspace:/Users/test/.pwragent/projects";
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: workspaceKey,
        directoryKind: "workspace" as const,
        directoryLabel: "Workspaces",
        directoryPath: "/Users/test/.pwragent/projects",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "Project thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [
            {
              id: "linked-dir-1",
              label: "PwrAgent",
              path: "/Users/test/PwrAgent",
              kind: "local" as const,
            },
          ],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [
        {
          key: directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/test/PwrAgent",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 0,
        },
        {
          key: workspaceKey,
          kind: "workspace" as const,
          label: "Workspaces",
          path: "/Users/test/.pwragent/projects",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(1);
    });

    // Select a thread bound to a real directory — the default createThread()
    // path would target that directory, and the flyout label reflects it.
    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });
    expect(result.current.newThreadDirectoryLabel).toBe("PwrAgent");

    await act(async () => {
      await result.current.createThread(undefined, "default", {
        forceWorkspace: true,
      });
    });

    // forceWorkspace must bypass the selected directory and land on workspace.
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: workspaceKey,
      directoryKind: "workspace",
      directoryLabel: "Scratch",
      directoryPath: "/Users/test/.pwragent/projects",
      preferredBackend: undefined,
    });
    expect(result.current.selectedLaunchpad?.directoryKind).toBe("workspace");
  });

  it("openWorkspaceLaunchpad synthesizes a workspace target when the snapshot has none", async () => {
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "workspace:new-thread",
        directoryKind: "workspace" as const,
        directoryLabel: "Workspaces",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalled();
    });

    await act(async () => {
      await result.current.openWorkspaceLaunchpad();
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "workspace:new-thread",
      directoryKind: "workspace",
      directoryLabel: "Scratch",
      directoryPath: undefined,
      currentBranch: undefined,
      preferredBackend: undefined,
    });
    expect(result.current.selectedItemKey).toBe("launchpad:workspace:new-thread");
    expect(result.current.selectedDirectory?.counts).toEqual({
      total: 0,
      active: 0,
      activeRemote: 0,
      pinned: 0,
      unread: 0,
      review: 0,
    });

    render(
      <DirectoriesList
        directories={result.current.directories}
        threads={result.current.threads}
        selectedItemKey={result.current.selectedItemKey}
        onOpenLaunchpad={async () => undefined}
        onOpenThreadContextMenu={() => undefined}
        onSelectThread={() => undefined}
      />,
    );
    expect(screen.getByText("No threads in this directory yet.")).toBeInTheDocument();
    expect(screen.queryByText("Loading directory counts…")).not.toBeInTheDocument();
  });

  it("reuses the selected directory launchpad context for new threads", async () => {
    const directoryKey = "directory:/Users/test/PwrAgent";
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey,
        directoryKind: "directory" as const,
        directoryLabel: "PwrAgent",
        directoryPath: "/Users/test/PwrAgent",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 3,
        updatedAt: 4,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory" as const,
          label: "PwrAgent",
          path: "/Users/test/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory" as const,
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/test/PwrAgent",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: "Existing draft",
            workMode: "local" as const,
            createdAt: 1,
            updatedAt: 2,
          },
        },
        {
          key: "workspace:/Users/test/.pwragent/projects",
          kind: "workspace" as const,
          label: "Workspaces",
          path: "/Users/test/.pwragent/projects",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.directories).toHaveLength(2);
    });

    await act(async () => {
      await result.current.openDirectoryLaunchpad(result.current.directories[0]!);
      await result.current.createThread();
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "PwrAgent",
      directoryPath: "/Users/test/PwrAgent",
      preferredBackend: undefined,
    });
    expect(result.current.selectedItemKey).toBe(`launchpad:${directoryKey}`);
  });

  it("falls back to the workspace launchpad when the selected thread has no concrete project directory", async () => {
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "workspace:/Users/test/.pwragent/projects",
        directoryKind: "workspace" as const,
        directoryLabel: "Workspaces",
        directoryPath: "/Users/test/.pwragent/projects",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "Unlinked thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: false,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [
        {
          key: "workspace:/Users/test/.pwragent/projects",
          kind: "workspace" as const,
          label: "Workspaces",
          path: "/Users/test/.pwragent/projects",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(1);
    });

    act(() => {
      result.current.selectThread(result.current.threads[0]!);
    });

    await act(async () => {
      await result.current.createThread();
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "workspace:/Users/test/.pwragent/projects",
      directoryKind: "workspace",
      directoryLabel: "Scratch",
      directoryPath: "/Users/test/.pwragent/projects",
      preferredBackend: undefined,
    });
    expect(result.current.selectedLaunchpad?.directoryKey).toBe(
      "workspace:/Users/test/.pwragent/projects"
    );
  });

  it("clears removed owner launchpad configuration while preserving the viewer draft", async () => {
    const directoryKey = "directory:/Users/test/PwrAgent";
    const snapshotWithLaunchpad: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "PwrAgent",
          path: "/Users/test/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey,
            directoryKind: "directory",
            directoryLabel: "PwrAgent",
            directoryPath: "/Users/test/PwrAgent",
            backend: "codex",
            executionMode: "default",
            prompt: "Build the feature",
            workMode: "worktree",
            createdAt: 1,
            updatedAt: 2,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const snapshotWithoutLaunchpad: NavigationSnapshot = {
      ...snapshotWithLaunchpad,
      fetchedAt: snapshotWithLaunchpad.fetchedAt + 1,
      directories: [
        {
          key: directoryKey,
          kind: "directory",
          label: "PwrAgent",
          path: "/Users/test/PwrAgent",
          threadKeys: [],
          needsAttentionCount: 0,
        },
      ],
    };
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce(snapshotWithLaunchpad)
      .mockResolvedValueOnce(snapshotWithoutLaunchpad);
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    let draftStore!: ReturnType<typeof useComposerDraftStore>;
    const { result } = renderHook(() => {
      draftStore = useComposerDraftStore();
      return useThreadNavigation(desktopApi, { composerDraftStore: draftStore });
    });

    await waitFor(() => {
      expect(result.current.directories[0]?.launchpad?.prompt).toBe(
        "Build the feature"
      );
    });

    await act(async () => {
      await result.current.refresh();
    });

    await waitFor(() => {
      expect(result.current.directories[0]?.launchpad).toBeUndefined();
      expect(result.current.selectedLaunchpad).toBeUndefined();
      expect(draftStore.get(`launchpad:${directoryKey}`)?.draft).toBe("Build the feature");
    });
  });

  it("does not fabricate a git workspace relationship for directory-less Workspace threads", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      executionMode: "default" as const,
      workMode: "local" as const,
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: "workspace:/Users/test/.pwragent/projects",
          kind: "workspace" as const,
          label: "Workspaces",
          path: "/Users/test/.pwragent/projects",
          threadKeys: [],
          needsAttentionCount: 0,
          launchpad: {
            directoryKey: "workspace:/Users/test/.pwragent/projects",
            directoryKind: "workspace" as const,
            directoryLabel: "Workspaces",
            directoryPath: "/Users/test/.pwragent/projects",
            backend: "codex" as const,
            executionMode: "default" as const,
            prompt: "Create an Agent",
            workMode: "local" as const,
            createdAt: 1,
            updatedAt: 2,
          },
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      materializeDirectoryLaunchpad,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedLaunchpad?.directoryKind).toBe("workspace");
    });

    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(
        "workspace:/Users/test/.pwragent/projects",
      );
    });

    expect(result.current.selectedThread).toMatchObject({
      id: "thread-1",
      linkedDirectories: [],
    });
  });

  it.each([
    [undefined, false],
    [{ currentBranch: "main", worktreeCreationAvailable: false }, false],
    [{ currentBranch: "main", worktreeCreationAvailable: true }, true],
  ] as const)("reads worktree availability from the primary directory on the owner (%j)", async (gitStatus, expected) => {
    const parent: NavigationThreadSummary = {
      id: "availability", title: "Research", titleSource: "explicit", source: "codex",
      projectKey: "/scratch/research", gitBranch: "stale-branch",
      linkedDirectories: [
        { id: "primary", label: "Research", path: "/scratch/research", kind: "local" },
        { id: "secondary", label: "Repo", path: "/repo", worktreePath: "/repo/worktree", kind: "worktree" },
      ], inbox: { inInbox: true },
      federation: { instanceLabel: "Owner", ref: { backend: "codex", threadId: "availability",
        target: { scope: "remote", instanceId: "owner" } } },
    };
    const getNavigationSelectedDetail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) => ({
      protocol: 2, ref: request.ref, readiness: "ready", identity: "present", revision: "owner", thread: parent,
      workspaceDirectories: [
        { key: "primary", label: "Research", path: "/scratch/research", gitStatus },
        { key: "secondary", label: "Repo", path: "/repo", gitStatus: { currentBranch: "main", worktreeCreationAvailable: true } },
      ],
    }));
    const api: DesktopApi = { getNavigationSelectedDetail, onAgentEvent: () => () => undefined };
    const { result } = renderHook(() => useThreadNavigation(api));
    await act(async () => {
      await expect(result.current.readThreadWorktreeAvailability(parent)).resolves.toEqual({ available: expected, thread: parent });
    });
    expect(getNavigationSelectedDetail).toHaveBeenCalledWith(expect.objectContaining({
      federationTarget: { scope: "remote", instanceId: "owner" }, includeWorkspaceConfiguration: true,
    }));
  });

  it.each(["local", "new-workspace"] as const)("uses the requested %s directory for workspace children and forks", async (mode) => {
    const parent: NavigationThreadSummary = {
      id: "workspace-parent", title: "Research", titleSource: "explicit", source: "codex", executionMode: "default",
      projectKey: "/scratch/research", gitBranch: "stale", observedGitBranch: "stale", linkedDirectories: [
        { id: "scratch", label: "Research", path: "/scratch/research", kind: "local" },
      ], inbox: { inInbox: true },
    };
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: { ...request, ...defaults, prompt: "", workMode: "local", createdAt: 1, updatedAt: 1 },
      defaults,
    }));
    const forkThread = vi.fn<NonNullable<DesktopApi["forkThread"]>>(async () => ({
      backend: "codex", sourceThreadId: parent.id, threadId: "fork", executionMode: "default", workMode: "local",
      linkedDirectory: { id: "fresh", label: "Fresh", path: "/scratch/fresh", kind: "local" },
    }));
    const api: DesktopApi = {
      ...actionDetailApi(parent), ensureDirectoryLaunchpad, forkThread,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: ["codex:workspace-parent"], threads: [parent], directories: [], launchpadDefaults: defaults }),
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(result.current.threads).toHaveLength(1));
    await act(async () => { await result.current.createSubthread(parent, mode); });
    const directoryKind = mode === "new-workspace" ? "workspace" : "directory";
    const directoryPath = mode === "new-workspace" ? undefined : "/scratch/research";
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      directoryKey: `subthread:codex:workspace-parent:${mode}`,
      directoryKind, directoryPath, parentThreadId: parent.id,
    }));
    expect(result.current.selectedLaunchpad).toMatchObject({ directoryKind, workMode: "local", parentThreadId: parent.id });
    expect(result.current.selectedLaunchpad?.directoryPath).toBe(directoryPath);
    await act(async () => { await result.current.forkThread(parent, mode); });
    expect(forkThread).toHaveBeenCalledWith(expect.objectContaining({
      directoryKind, directoryPath, sourceThreadId: parent.id, parentThreadId: parent.id, workMode: "local",
    }));
    if (mode === "new-workspace") {
      expect(result.current.selectedThread?.gitBranch).toBeUndefined();
      expect(result.current.selectedThread?.observedGitBranch).toBeUndefined();
    }
  });

  it("starts a new-workspace sub-thread on a peer and links it back to this machine's parent", async () => {
    const parent: NavigationThreadSummary = {
      id: "workspace-parent", title: "Research", titleSource: "explicit", source: "codex", executionMode: "default",
      projectKey: "/scratch/research", linkedDirectories: [
        { id: "scratch", label: "Research", path: "/scratch/research", kind: "local" },
      ], inbox: { inInbox: true },
    };
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: { ...request, ...defaults, prompt: "", workMode: "local", createdAt: 1, updatedAt: 1 },
      defaults,
    }));
    const updateDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: {
        ...defaults, prompt: "", workMode: "local", createdAt: 1, updatedAt: 2,
        directoryKey: request.directoryKey, directoryKind: "workspace", directoryLabel: "New Workspace",
        ...request.patch,
      },
      defaults,
    }));
    const api: DesktopApi = {
      ...actionDetailApi(parent), ensureDirectoryLaunchpad, updateDirectoryLaunchpad,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: ["codex:workspace-parent"], threads: [parent], directories: [], launchpadDefaults: defaults }),
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(api, { localFederationInstanceId: "harbor" }));
    await waitFor(() => expect(result.current.threads).toHaveLength(1));

    await act(async () => {
      await result.current.createSubthread(parent, "new-workspace", { instanceId: "studio" });
    });

    const studio = { scope: "remote", instanceId: "studio" };
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      federationTarget: studio, directoryKind: "workspace", parentThreadId: parent.id,
    }));
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      patch: expect.objectContaining({ federationTarget: studio, parentThreadInstanceId: "harbor" }),
    }));
    expect(result.current.selectedLaunchpad).toMatchObject({
      directoryKey: "subthread:codex:workspace-parent:new-workspace:studio",
      federationTarget: studio, parentThreadId: parent.id, parentThreadInstanceId: "harbor",
    });

    const directoryKey = result.current.selectedLaunchpad!.directoryKey;
    await act(async () => {
      await result.current.updateDirectoryLaunchpad(directoryKey, { model: "peer-model", reasoningEffort: "high" },
        { stickySettingsChanged: true, explicitModelSelection: true });
    });
    expect(updateDirectoryLaunchpad).toHaveBeenLastCalledWith(expect.objectContaining({
      directoryKey, federationTarget: studio, explicitModelSelection: true,
    }));
    expect(result.current.selectedLaunchpad?.pendingModelPreference).toEqual({
      provider: "codex", model: "peer-model", reasoningEffort: "high",
    });

    // A second machine opens its own composer; the first machine's stays.
    await act(async () => {
      await result.current.createSubthread(parent, "new-workspace", { instanceId: "attic" });
    });
    expect(result.current.selectedLaunchpad).toMatchObject({
      directoryKey: "subthread:codex:workspace-parent:new-workspace:attic",
      federationTarget: { scope: "remote", instanceId: "attic" }, parentThreadInstanceId: "harbor",
    });
    expect(result.current.directories.map((directory) => directory.key)).toEqual(expect.arrayContaining([
      "subthread:codex:workspace-parent:new-workspace:studio",
      "subthread:codex:workspace-parent:new-workspace:attic",
    ]));

    // Picking the parent's own machine is the plain new workspace: no link.
    ensureDirectoryLaunchpad.mockClear();
    await act(async () => {
      await result.current.createSubthread(parent, "new-workspace", {});
    });
    expect(ensureDirectoryLaunchpad.mock.calls[0]?.[0]).toMatchObject({
      directoryKey: "subthread:codex:workspace-parent:new-workspace",
    });
    expect(ensureDirectoryLaunchpad.mock.calls[0]?.[0].federationTarget).toBeUndefined();
    expect(result.current.selectedLaunchpad?.parentThreadInstanceId).toBeUndefined();
  });

  it("orders a sub-thread started on a peer under this machine's parent here, after pinning it", async () => {
    const parent: NavigationThreadSummary = {
      id: "workspace-parent", title: "Research", titleSource: "explicit", source: "codex", executionMode: "default",
      projectKey: "/scratch/research", linkedDirectories: [
        { id: "scratch", label: "Research", path: "/scratch/research", kind: "local" },
      ], inbox: { inInbox: true },
    };
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: { ...request, ...defaults, prompt: "Check the Windows build", workMode: "local", createdAt: 1, updatedAt: 1 },
      defaults,
    }));
    const updateDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: {
        ...defaults, prompt: "Check the Windows build", workMode: "local", createdAt: 1, updatedAt: 2,
        directoryKey: request.directoryKey, directoryKind: "workspace", directoryLabel: "New Workspace",
        ...request.patch,
      },
      defaults,
    }));
    const materializeDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["materializeDirectoryLaunchpad"]>>(async () => ({
      backend: "codex", threadId: "peer-child", executionMode: "default", workMode: "local",
    }));
    const addRemoteThreadPin = vi.fn<NonNullable<DesktopApi["addRemoteThreadPin"]>>(async (request) => ({
      pin: { ref: request.ref, instanceLabel: "studio", pinnedVia: "explicit", addedAt: 1 },
    }));
    const updateSubthreadOrder = vi.fn<NonNullable<DesktopApi["updateSubthreadOrder"]>>(async (request) => ({
      backend: "codex", parentThreadId: request.parentThreadId,
    }));
    const api: DesktopApi = {
      ...actionDetailApi(parent), ensureDirectoryLaunchpad, updateDirectoryLaunchpad, materializeDirectoryLaunchpad,
      addRemoteThreadPin, updateSubthreadOrder,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: ["codex:workspace-parent"], threads: [parent], directories: [], launchpadDefaults: defaults }),
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(api, { localFederationInstanceId: "harbor" }));
    await waitFor(() => expect(result.current.threads).toHaveLength(1));

    await act(async () => {
      await result.current.createSubthread(parent, "new-workspace", { instanceId: "studio" });
    });
    const directoryKey = result.current.selectedLaunchpad!.directoryKey;
    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(directoryKey);
    });

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      federationTarget: { scope: "remote", instanceId: "studio" },
      parentThreadId: parent.id, parentThreadInstanceId: "harbor",
    }));
    // The parent is this machine's, so its order is written here, not sent
    // to "harbor" over federation, and only after the pin that places the
    // new child in this machine's group.
    expect(updateSubthreadOrder).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: undefined,
      parentThreadId: parent.id,
      insertAfter: { threadId: "peer-child", sourceThreadId: parent.id },
    });
    expect(addRemoteThreadPin.mock.invocationCallOrder[0]).toBeLessThan(
      updateSubthreadOrder.mock.invocationCallOrder[0]!,
    );
  });

  it("takes the peer's provider for a sub-thread when the peer cannot run the parent's", async () => {
    const parent: NavigationThreadSummary = {
      id: "claude-parent", title: "Research", titleSource: "explicit", source: "claude", executionMode: "full-access",
      projectKey: "/scratch/research", linkedDirectories: [
        { id: "scratch", label: "Research", path: "/scratch/research", kind: "local" },
      ], inbox: { inInbox: true },
    };
    // This machine stores the draft, even for a peer, and it can run Claude.
    const defaults = { backend: "claude" as const, executionMode: "auto" as const, model: "opus" };
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: { ...request, ...defaults, prompt: "", workMode: "local", createdAt: 1, updatedAt: 1 },
      defaults,
      // The peer has no Claude sign-in and would start the thread on Codex.
      ...(request.federationTarget ? { preferredBackendFallback: "codex" as const } : {}),
    }));
    const updateDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>(async (request) => {
      const switched = request.patch.backend !== undefined && request.patch.backend !== defaults.backend;
      return {
        launchpad: {
          ...defaults, prompt: "", workMode: "local", createdAt: 1, updatedAt: 2,
          directoryKey: request.directoryKey, directoryKind: "workspace", directoryLabel: "New Workspace",
          ...request.patch,
          // A provider switch drops the other provider's model.
          ...(switched ? { model: undefined } : {}),
        },
        defaults,
      };
    });
    const api: DesktopApi = {
      ...actionDetailApi(parent), ensureDirectoryLaunchpad, updateDirectoryLaunchpad,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: ["claude:claude-parent"], threads: [parent], directories: [], launchpadDefaults: defaults }),
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(api, { localFederationInstanceId: "harbor" }));
    await waitFor(() => expect(result.current.threads).toHaveLength(1));

    await act(async () => {
      await result.current.createSubthread(parent, "new-workspace", { instanceId: "studio" });
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      federationTarget: { scope: "remote", instanceId: "studio" }, preferredBackend: "claude",
    }));
    const peerPatch = updateDirectoryLaunchpad.mock.calls.at(-1)?.[0].patch;
    expect(peerPatch).toMatchObject({ backend: "codex" });
    expect(peerPatch).not.toHaveProperty("executionMode");
    expect(result.current.selectedLaunchpad).toMatchObject({
      directoryKey: "subthread:claude:claude-parent:new-workspace:studio",
      backend: "codex", parentThreadBackend: "claude", parentThreadInstanceId: "harbor",
    });
    expect(result.current.selectedLaunchpad?.model).toBeUndefined();

    // Where the parent's provider runs, the child still inherits it and the
    // parent's access.
    await act(async () => {
      await result.current.createSubthread(parent, "new-workspace", {});
    });
    expect(updateDirectoryLaunchpad.mock.calls.at(-1)?.[0].patch).toMatchObject({
      backend: "claude", executionMode: "full-access",
    });
    expect(result.current.selectedLaunchpad).toMatchObject({
      directoryKey: "subthread:claude:claude-parent:new-workspace",
      backend: "claude", model: "opus", executionMode: "full-access",
    });
  });

  it("keeps the peer's provider for a top-level draft in a remote window", async () => {
    const studio = { scope: "remote" as const, instanceId: "studio" };
    (window as typeof window & {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = studio;
    // This machine's sticky default is Claude; the peer has no Claude
    // sign-in, so main resolved the stored draft to the peer's Codex.
    const defaults = { backend: "claude" as const, executionMode: "auto" as const, model: "opus" };
    const workspace = {
      key: "workspace:/Users/fixture/.pwragent/projects", kind: "workspace" as const,
      label: "Workspaces", path: "/Users/fixture/.pwragent/projects", threadKeys: [], needsAttentionCount: 0,
    };
    const project = {
      key: "directory:/Users/fixture/src/app", kind: "directory" as const, label: "app",
      path: "/Users/fixture/src/app", threadKeys: [], needsAttentionCount: 0,
    };
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: {
        directoryKey: request.directoryKey, directoryKind: request.directoryKind,
        directoryLabel: request.directoryLabel, directoryPath: request.directoryPath,
        backend: "codex", executionMode: "auto", prompt: "", workMode: "local", createdAt: 1, updatedAt: 1,
      },
      defaults,
    }));
    const updateDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>();
    const api: DesktopApi = {
      ensureDirectoryLaunchpad, updateDirectoryLaunchpad,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: [], threads: [], directories: [workspace, project], launchpadDefaults: defaults }),
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(result.current.directories).toHaveLength(2));

    await act(async () => {
      await result.current.createThread();
    });
    expect(ensureDirectoryLaunchpad).toHaveBeenLastCalledWith(expect.objectContaining({
      federationTarget: studio, directoryKey: workspace.key, preferredBackend: undefined,
    }));
    expect(result.current.selectedLaunchpad).toMatchObject({ directoryKey: workspace.key, backend: "codex" });
    expect(result.current.selectedLaunchpad?.model).toBeUndefined();

    await act(async () => {
      await result.current.openFederatedDirectoryLaunchpad(studio, project);
    });
    expect(ensureDirectoryLaunchpad).toHaveBeenLastCalledWith(expect.objectContaining({
      federationTarget: studio, directoryKey: project.key,
    }));
    expect(result.current.selectedLaunchpad).toMatchObject({
      directoryKey: project.key, federationTarget: studio, backend: "codex",
    });
    expect(result.current.selectedLaunchpad?.model).toBeUndefined();
    // Nothing puts this machine's provider back on the draft.
    expect(updateDirectoryLaunchpad).not.toHaveBeenCalled();
  });

  it("starts a new-worktree sub-thread on a peer from the peer's checkout and a branch it has", async () => {
    const parent: NavigationThreadSummary = {
      id: "worktree-parent", title: "Tighten retries", titleSource: "explicit", source: "codex", executionMode: "default",
      projectKey: "/repo/app/.worktrees/parent", gitBranch: "feature/retries", primaryGitRepository: "example.test/acme/app",
      linkedDirectories: [{
        id: "/repo/app", label: "app", path: "/repo/app", worktreePath: "/repo/app/.worktrees/parent", kind: "worktree",
      }],
      inbox: { inInbox: true },
    };
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    // The peer's clone has another folder name, and a decoy shares the
    // parent's name but clones a different origin.
    const peerCheckout = {
      key: "/Users/fixture/src/acme-app", kind: "directory" as const, label: "acme-app",
      path: "/Users/fixture/src/acme-app", repositoryKey: "example.test/acme/app",
      gitStatus: { currentBranch: "main", defaultBranch: "main" },
    };
    const decoy = {
      key: "/Users/fixture/src/app", kind: "directory" as const, label: "app",
      path: "/Users/fixture/src/app", repositoryKey: "example.test/other/app",
      gitStatus: { currentBranch: "feature/retries" },
    };
    const peerDirectories = [decoy, peerCheckout];
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: { ...request, ...defaults, prompt: "", workMode: "local", createdAt: 1, updatedAt: 1 },
      defaults,
    }));
    const updateDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>(async (request) => ({
      launchpad: {
        ...defaults, prompt: "", workMode: "local", createdAt: 1, updatedAt: 2,
        directoryKey: request.directoryKey, directoryKind: "directory", directoryLabel: "acme-app",
        ...request.patch,
      },
      defaults,
    }));
    const onThreadActionError = vi.fn();
    const api: DesktopApi = {
      ...actionDetailApi(parent), ensureDirectoryLaunchpad, updateDirectoryLaunchpad,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: ["codex:worktree-parent"], threads: [parent], directories: [], launchpadDefaults: defaults }),
      getNavigationQueryPage: async (request) => navigationQueryFixture(
        request,
        request.federationTarget ? { directories: peerDirectories } : { threads: [parent] },
      ),
      releaseNavigationQuery: async () => undefined,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(api, {
      localFederationInstanceId: "harbor", onThreadActionError,
    }));
    await waitFor(() => expect(result.current.threads).toHaveLength(1));

    const project = { kind: "directory" as const, label: "app", path: "/repo/app", repositoryKey: "example.test/acme/app" };
    // The parent's branch is not on the peer, so the menu offers the peer's.
    await expect(result.current.readSubthreadWorktreeBase("studio", project, "feature/retries"))
      .resolves.toEqual({ available: true, baseBranch: "main" });

    // A checkout that moved after the menu read it is reported, not followed.
    await act(async () => {
      await result.current.createSubthread(parent, "new-worktree", { instanceId: "studio", baseBranch: "develop" });
    });
    expect(ensureDirectoryLaunchpad).not.toHaveBeenCalled();
    expect(latestThreadActionError(onThreadActionError, "create-thread")).toBe(
      "acme-app on that machine would now start from main, not develop. Choose the machine again to start from main.",
    );

    await act(async () => {
      await result.current.createSubthread(parent, "new-worktree", { instanceId: "studio", baseBranch: "main" });
    });
    const studio = { scope: "remote", instanceId: "studio" };
    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      federationTarget: studio,
      directoryKey: "subthread:codex:worktree-parent:new-worktree:studio",
      directoryKind: "directory",
      directoryLabel: "acme-app",
      directoryPath: "/Users/fixture/src/acme-app",
      gitStatusSourcePath: "/Users/fixture/src/acme-app",
      gitStatus: peerCheckout.gitStatus,
      currentBranch: "main",
      parentThreadId: parent.id,
    }));
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith(expect.objectContaining({
      patch: expect.objectContaining({
        federationTarget: studio, workMode: "worktree", branchName: "main",
        directoryPath: "/Users/fixture/src/acme-app", parentThreadInstanceId: "harbor",
      }),
    }));
    expect(result.current.selectedLaunchpad).toMatchObject({
      federationTarget: studio, workMode: "worktree", branchName: "main",
      parentThreadId: parent.id, parentThreadInstanceId: "harbor",
    });

    // On the parent's own machine the worktree starts from the parent's
    // checkout and branch, and the child needs no instance link.
    ensureDirectoryLaunchpad.mockClear();
    await act(async () => {
      await result.current.createSubthread(parent, "new-worktree", { baseBranch: "feature/retries" });
    });
    expect(ensureDirectoryLaunchpad.mock.calls[0]?.[0]).toMatchObject({
      directoryKey: "subthread:codex:worktree-parent:new-worktree",
      directoryPath: "/repo/app",
      currentBranch: "feature/retries",
    });
    expect(ensureDirectoryLaunchpad.mock.calls[0]?.[0].federationTarget).toBeUndefined();
    expect(result.current.selectedLaunchpad?.parentThreadInstanceId).toBeUndefined();
  });

  it("refuses a new-worktree sub-thread on a peer without the parent's project", async () => {
    const parent: NavigationThreadSummary = {
      id: "worktree-parent", title: "Tighten retries", titleSource: "explicit", source: "codex", executionMode: "default",
      projectKey: "/repo/app", gitBranch: "main", primaryGitRepository: "example.test/acme/app",
      linkedDirectories: [{ id: "/repo/app", label: "app", path: "/repo/app", kind: "local" }],
      inbox: { inInbox: true },
    };
    const defaults = { backend: "codex" as const, executionMode: "default" as const };
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>();
    const onThreadActionError = vi.fn();
    const api: DesktopApi = {
      ...actionDetailApi(parent), ensureDirectoryLaunchpad,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false,
        inboxThreadKeys: ["codex:worktree-parent"], threads: [parent], directories: [], launchpadDefaults: defaults }),
      // Same folder name, different origin: not the parent's project.
      getNavigationQueryPage: async (request) => navigationQueryFixture(request, request.federationTarget
        ? { directories: [{ key: "/src/app", kind: "directory", label: "app", path: "/src/app", repositoryKey: "example.test/other/app" }] }
        : { threads: [parent] }),
      releaseNavigationQuery: async () => undefined,
      onAgentEvent: () => () => undefined,
    };
    const { result } = renderHook(() => useThreadNavigation(api, {
      localFederationInstanceId: "harbor", onThreadActionError,
    }));
    await waitFor(() => expect(result.current.threads).toHaveLength(1));

    await expect(result.current.readSubthreadWorktreeBase(
      "studio",
      { kind: "directory", label: "app", path: "/repo/app", repositoryKey: "example.test/acme/app" },
      "main",
    )).resolves.toBeUndefined();
    await act(async () => {
      await result.current.createSubthread(parent, "new-worktree", { instanceId: "studio" });
    });
    expect(ensureDirectoryLaunchpad).not.toHaveBeenCalled();
    expect(latestThreadActionError(onThreadActionError, "create-thread")).toBe(
      "That machine has no project named app.",
    );
  });

  it("forks a parent thread through the desktop bridge and selects the optimistic fork", async () => {
    const parentThread = {
      id: "thread-parent",
      title: "Implement grouped threads",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      model: "gpt-5.5",
      serviceTier: "fast",
      fastMode: true,
      gitBranch: "feature/parent",
      observedGitBranch: "feature/parent",
      codexEnvironmentRuntime: {
        environmentId: "pwragent",
        environmentName: "PwrAgent",
        executionTarget: "local" as const,
        cwd: "/repo/app/.worktrees/parent/app",
        shellEnvironment: {
          PATH: "/Users/fixture-user/.nvm/versions/node/v24.14.1/bin:/usr/bin",
        },
      },
      messagingBindings: [
        {
          bindingId: "binding-parent",
          platform: "telegram" as const,
          conversationTitle: "Parent DM",
        },
      ],
      prs: [
        {
          provider: "github.com",
          number: 123,
          org: "pwrdrvr",
          repo: "PwrAgent",
          state: "passing" as const,
          url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
        },
      ],
      reactions: ["👀"],
      linkedDirectories: [
        {
          id: "/repo/app",
          label: "app",
          path: "/repo/app",
          worktreePath: "/repo/app/.worktrees/parent/app",
          kind: "worktree" as const,
        },
      ],
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const forkThread = vi.fn(async () => ({
      backend: "codex" as const,
      sourceThreadId: "thread-parent",
      threadId: "thread-fork",
      executionMode: "default" as const,
      workMode: "worktree" as const,
      linkedDirectory: {
        id: "/repo/app",
        label: "app",
        path: "/repo/app",
        worktreePath: "/repo/app/.worktrees/thread-fork/app",
        kind: "worktree" as const,
      },
      codexEnvironmentRuntime: {
        environmentId: "pwragent",
        environmentName: "PwrAgent",
        executionTarget: "local" as const,
        cwd: "/repo/app/.worktrees/thread-fork/app",
        shellEnvironment: {
          PATH: "/Users/fixture-user/.nvm/versions/node/v24.14.1/bin:/usr/bin",
        },
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ...actionDetailApi(parentThread),
      forkThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.forkThread(parentThread, "new-worktree");
    });

    expect(forkThread).toHaveBeenCalledWith({
      backend: "codex",
      federationTarget: undefined,
      sourceThreadId: "thread-parent",
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex",
      executionMode: "default",
      directoryKind: "directory",
      directoryLabel: "app",
      directoryPath: "/repo/app/.worktrees/parent/app",
      branchName: "feature/parent",
      workMode: "worktree",
      model: "gpt-5.5",
      reasoningEffort: undefined,
      serviceTier: "fast",
      fastMode: true,
    });
    expect(result.current.selectedThread).toMatchObject({
      id: "thread-fork",
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex",
      gitBranch: "HEAD",
      observedGitBranch: "HEAD",
      linkedDirectories: [
        {
          kind: "worktree",
          worktreePath: "/repo/app/.worktrees/thread-fork/app",
        },
      ],
      codexEnvironmentRuntime: {
        environmentId: "pwragent",
        environmentName: "PwrAgent",
        cwd: "/repo/app/.worktrees/thread-fork/app",
      },
    });
    expect(result.current.selectedThread?.messagingBindings).toBeUndefined();
    expect(result.current.selectedThread?.prs).toBeUndefined();
    expect(result.current.selectedThread?.reactions).toBeUndefined();
  });

  it("surfaces pending environment setup while forking into a new worktree", async () => {
    const parentThread = {
      id: "thread-parent",
      title: "Parent thread",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      codexEnvironmentRuntime: {
        environmentId: "pwragent",
        environmentName: "PwrAgent",
        executionTarget: "local" as const,
        cwd: "/repo/app",
        setupCommand: "pnpm install",
      },
      linkedDirectories: [
        {
          id: "/repo/app",
          label: "app",
          path: "/repo/app",
          kind: "local" as const,
        },
      ],
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const forkDeferred = createDeferred<{
      backend: "codex";
      sourceThreadId: string;
      threadId: string;
      executionMode: "default";
      workMode: "worktree";
    }>();
    const forkThread = vi.fn(() => forkDeferred.promise);
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ...actionDetailApi(parentThread),
      forkThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    let forkPromise: Promise<boolean> | undefined;
    await act(async () => {
      forkPromise = result.current.forkThread(parentThread, "new-worktree");
    });

    expect(result.current.creatingThread?.pendingForkEnvironmentSetup).toMatchObject({
      backend: "codex",
      command: "pnpm install",
      directoryKey: "fork:codex:thread-parent:new-worktree",
      directoryLabel: "app",
      environmentId: "pwragent",
      environmentName: "PwrAgent",
    });
    expect(forkThread).toHaveBeenCalledWith(
      expect.objectContaining({
        codexEnvironmentSetupProgressKey: "fork:codex:thread-parent:new-worktree",
        workMode: "worktree",
      }),
    );

    await act(async () => {
      forkDeferred.resolve({
        backend: "codex",
        sourceThreadId: "thread-parent",
        threadId: "thread-fork",
        executionMode: "default",
        workMode: "worktree",
      });
      await forkPromise;
    });

    expect(result.current.creatingThread).toBeUndefined();
  });

  it("forks detached worktree parents from the parent worktree path", async () => {
    const parentThread = {
      id: "thread-parent",
      title: "Detached parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      observedGitBranch: "HEAD",
      linkedDirectories: [
        {
          id: "/repo/app/.worktrees/parent/app",
          label: "app",
          path: "/repo/app",
          worktreePath: "/repo/app/.worktrees/parent/app",
          kind: "worktree" as const,
        },
      ],
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const forkThread = vi.fn(async () => ({
      backend: "codex" as const,
      sourceThreadId: "thread-parent",
      threadId: "thread-fork",
      executionMode: "default" as const,
      workMode: "worktree" as const,
      linkedDirectory: {
        id: "/repo/app/.worktrees/thread-fork/app",
        label: "app",
        path: "/repo/app",
        worktreePath: "/repo/app/.worktrees/thread-fork/app",
        kind: "worktree" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ...actionDetailApi(parentThread),
      forkThread,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.forkThread(parentThread, "new-worktree");
    });

    expect(forkThread).toHaveBeenCalledWith(
      expect.not.objectContaining({
        branchName: expect.any(String),
      }),
    );
    expect(forkThread).toHaveBeenCalledWith(
      expect.objectContaining({
        directoryPath: "/repo/app/.worktrees/parent/app",
        workMode: "worktree",
      }),
    );
  });

  it("opens local sub-thread launchpads against the parent's local checkout", async () => {
    const parentThread = {
      id: "thread-parent",
      title: "Local parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        {
          id: "/repo/app",
          label: "app",
          path: "/repo/app",
          kind: "local" as const,
        },
      ],
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "subthread:codex:thread-parent:local",
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: "/repo/app",
        workMode: "local" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "subthread:codex:thread-parent:local",
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: "/repo/app",
        workMode: "local" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ...actionDetailApi(parentThread),
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.createSubthread(parentThread, "local");
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "subthread:codex:thread-parent:local",
      directoryKind: "directory",
      directoryLabel: "app",
      directoryPath: "/repo/app",
      gitStatusSourcePath: "/repo/app",
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex",
      parentThreadTitle: "Local parent",
      preferredBackend: "codex",
    });
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "subthread:codex:thread-parent:local",
      patch: {
        backend: "codex",
        executionMode: "default",
        workMode: "local",
        directoryLabel: "app",
        directoryPath: "/repo/app",
        parentThreadId: "thread-parent",
        parentThreadBackend: "codex",
        parentThreadTitle: "Local parent",
      },
    });
    expect(result.current.selectedLaunchpad?.directoryKey).toBe(
      "subthread:codex:thread-parent:local",
    );
    expect(result.current.selectedLaunchpad).toMatchObject({
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex",
      parentThreadTitle: "Local parent",
    });
  });

  it("deletes the persisted overlay row when a sub-thread launchpad is cancelled", async () => {
    const parentThread = {
      id: "thread-parent",
      title: "Local parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        {
          id: "/repo/app",
          label: "app",
          path: "/repo/app",
          kind: "local" as const,
        },
      ],
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const launchpad = {
      directoryKey: "subthread:codex:thread-parent:local",
      directoryKind: "directory" as const,
      directoryLabel: "app",
      directoryPath: "/repo/app",
      workMode: "local" as const,
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "",
      createdAt: 1,
      updatedAt: 1,
    };
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => ({ launchpad, defaults }));
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: { ...launchpad, updatedAt: 2 },
      defaults,
    }));
    const resetDirectoryLaunchpad = vi.fn(async () => ({
      directoryKey: "subthread:codex:thread-parent:local",
      defaults,
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      ...actionDetailApi(parentThread),
      ensureDirectoryLaunchpad,
      updateDirectoryLaunchpad,
      resetDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.createSubthread(parentThread, "local");
    });
    expect(result.current.selectedLaunchpad?.directoryKey).toBe(
      "subthread:codex:thread-parent:local",
    );

    let restoredSourceThread = false;
    await act(async () => {
      restoredSourceThread = result.current.discardLaunchpad(
        "subthread:codex:thread-parent:local",
      );
    });

    // A sub-thread launchpad has no registeredAt, so cancel drops the whole
    // overlay row instead of leaving a phantom directory behind.
    expect(resetDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "subthread:codex:thread-parent:local",
    });
    expect(restoredSourceThread).toBe(true);
    expect(result.current.selectedLaunchpad).toBeUndefined();
  });

  describe("a sub-thread launchpad's draft row", () => {
    const directoryKey = "subthread:codex:thread-parent:local";
    const parentThread = {
      id: "thread-parent",
      title: "Local parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        { id: "/repo/app", label: "app", path: "/repo/app", kind: "local" as const },
      ],
      inbox: { inInbox: true, reason: "new-thread" as const },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const launchpad: NavigationLaunchpadDraft = {
      directoryKey,
      directoryKind: "directory",
      directoryLabel: "app",
      directoryPath: "/repo/app",
      workMode: "local",
      backend: "codex",
      executionMode: "default",
      prompt: "",
      createdAt: 1,
      updatedAt: 1,
    };
    const defaults = { backend: "codex" as const, executionMode: "default" as const };

    function renderSubthreadLaunchpad() {
      let stored = launchpad;
      const updateDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["updateDirectoryLaunchpad"]>>(
        async (request) => {
          // Main's own merge: a key sent as undefined clears the field.
          stored = { ...stored, ...request.patch, updatedAt: stored.updatedAt + 1 };
          return { launchpad: stored, defaults };
        },
      );
      const materializeDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["materializeDirectoryLaunchpad"]>>(
        async () => ({
          backend: "codex",
          threadId: "thread-new",
          executionMode: "default",
          workMode: "local",
        }),
      );
      const desktopApi: DesktopApi = {
        ...actionDetailApi(parentThread),
        ensureDirectoryLaunchpad: vi.fn(async () => ({ launchpad, defaults })),
        updateDirectoryLaunchpad,
        materializeDirectoryLaunchpad,
        resetDirectoryLaunchpad: vi.fn(async () => ({ directoryKey, defaults })),
        readPopulation: vi.fn(async () => ({
          backend: "all" as const,
          fetchedAt: Date.now(),
          unchanged: false,
          inboxThreadKeys: ["codex:thread-parent"],
          threads: [parentThread],
          directories: [],
          launchpadDefaults: defaults,
        })),
        onAgentEvent: () => () => undefined,
      };
      const rendered = renderHook(() => useThreadNavigation(desktopApi));
      return { ...rendered, updateDirectoryLaunchpad, materializeDirectoryLaunchpad };
    }

    // Selecting reads the thread's detail and launchpad configuration. Let
    // those land inside act before asserting, not after the test ends.
    async function selectAndSettle(
      result: ReturnType<typeof renderSubthreadLaunchpad>["result"],
      thread: typeof parentThread,
    ) {
      await act(async () => {
        result.current.selectThread(thread);
      });
      await waitFor(() => expect(result.current.selectedThread?.id).toBe(thread.id));
    }

    it("files under its parent and outlives navigating away", async () => {
      const { result } = renderSubthreadLaunchpad();
      await waitFor(() => expect(result.current.selectedThread?.id).toBe("thread-parent"));

      await act(async () => {
        await result.current.createSubthread(parentThread, "local");
      });

      expect(result.current.subthreadLaunchpadDrafts).toEqual([
        expect.objectContaining({
          kind: "subthread-draft",
          selectionKey: `launchpad:${directoryKey}`,
          directoryKey,
          parentThreadKey: "codex:thread-parent",
          sourceThreadKey: "codex:thread-parent",
          parentThreadTitle: "Local parent",
        }),
      ]);
      expect(result.current.selectedItemKey).toBe(`launchpad:${directoryKey}`);
      // The draft row marks where the sub-thread goes; the parent is not
      // filled as the composer's source on top of it.
      expect(result.current.composerSourceThreadKey).toBeUndefined();

      await selectAndSettle(result, parentThread);
      expect(result.current.selectedItemKey).toBe("codex:thread-parent");
      expect(result.current.subthreadLaunchpadDrafts).toHaveLength(1);
    });

    it("detaches into an ordinary launchpad that keeps its draft and settings", async () => {
      const { result, updateDirectoryLaunchpad } = renderSubthreadLaunchpad();
      await waitFor(() => expect(result.current.selectedThread?.id).toBe("thread-parent"));
      await act(async () => {
        await result.current.createSubthread(parentThread, "local");
      });
      await act(async () => {
        await result.current.updateDirectoryLaunchpad(directoryKey, { prompt: "Keep this draft" });
      });

      await act(async () => {
        result.current.detachSubthreadLaunchpad(directoryKey);
      });

      const { draftEditId, ...patch } = updateDirectoryLaunchpad.mock.calls.at(-1)![0].patch;
      expect(draftEditId).toEqual(expect.any(String));
      expect(Object.keys(patch).sort()).toEqual([
        "parentThreadBackend",
        "parentThreadId",
        "parentThreadInstanceId",
        "parentThreadTitle",
      ]);
      expect(Object.values(patch)).toEqual([undefined, undefined, undefined, undefined]);
      expect(result.current.subthreadLaunchpadDrafts).toEqual([]);
      expect(result.current.selectedItemKey).toBe(`launchpad:${directoryKey}`);
      expect(result.current.selectedLaunchpad).toMatchObject({
        directoryKey,
        prompt: "Keep this draft",
        workMode: "local",
        backend: "codex",
      });
      expect(result.current.selectedLaunchpad?.parentThreadId).toBeUndefined();
      expect(result.current.selectedLaunchpad?.parentThreadTitle).toBeUndefined();
      expect(result.current.selectedLaunchpad?.sourceThreadId).toBeUndefined();
    });

    it("starts a detached launchpad's thread with no parent, though its key names one", async () => {
      const { result, materializeDirectoryLaunchpad } = renderSubthreadLaunchpad();
      await waitFor(() => expect(result.current.selectedThread?.id).toBe("thread-parent"));
      await act(async () => {
        await result.current.createSubthread(parentThread, "local");
      });
      await act(async () => {
        result.current.detachSubthreadLaunchpad(directoryKey);
      });

      await act(async () => {
        await result.current.materializeDirectoryLaunchpad(directoryKey, [
          { type: "text", text: "Ordinary thread" },
        ]);
      });

      expect(materializeDirectoryLaunchpad).toHaveBeenCalledTimes(1);
      expect(materializeDirectoryLaunchpad.mock.calls[0]![0]).not.toHaveProperty("parentThreadId");
      expect(materializeDirectoryLaunchpad.mock.calls[0]![0].launchpad?.parentThreadId).toBeUndefined();
    });

    it("leaves the selection alone when it is discarded from its row", async () => {
      const { result } = renderSubthreadLaunchpad();
      await waitFor(() => expect(result.current.selectedThread?.id).toBe("thread-parent"));
      await act(async () => {
        await result.current.createSubthread(parentThread, "local");
      });
      await selectAndSettle(result, parentThread);

      await act(async () => {
        result.current.discardLaunchpad(directoryKey);
      });

      expect(result.current.subthreadLaunchpadDrafts).toEqual([]);
      expect(result.current.selectedItemKey).toBe("codex:thread-parent");
    });
  });

  it("returns to the source thread when a sub-thread launchpad is cancelled after a refresh", async () => {
    const parentThread = {
      id: "thread-parent",
      title: "Local parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        {
          id: "/repo/app",
          label: "app",
          path: "/repo/app",
          kind: "local" as const,
        },
      ],
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const launchpad = {
      directoryKey: "subthread:codex:thread-parent:local",
      directoryKind: "directory" as const,
      directoryLabel: "app",
      directoryPath: "/repo/app",
      workMode: "local" as const,
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "",
      createdAt: 1,
      updatedAt: 1,
    };
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => ({ launchpad, defaults }));
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: { ...launchpad, updatedAt: 2 },
      defaults,
    }));
    const resetDirectoryLaunchpad = vi.fn(async () => ({
      directoryKey: "subthread:codex:thread-parent:local",
      defaults,
    }));
    // The main-process snapshot deliberately omits sub-thread launchpads, so a
    // refresh while the composer is open wipes the row from state.response —
    // it survives only in localLaunchpads.
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      ...actionDetailApi(parentThread),
      ensureDirectoryLaunchpad,
      updateDirectoryLaunchpad,
      resetDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.createSubthread(parentThread, "local");
    });

    // Authoritative refresh lands while the sub-thread composer is still open.
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.selectedLaunchpad?.directoryKey).toBe(
      "subthread:codex:thread-parent:local",
    );

    let restoredSourceThread = false;
    await act(async () => {
      restoredSourceThread = result.current.discardLaunchpad(
        "subthread:codex:thread-parent:local",
      );
    });

    // Cancel must still resolve the launchpad (from localLaunchpads via the
    // merged memo) so it deletes the overlay row AND returns the user to the
    // card they composed from, rather than clearing selection entirely.
    expect(resetDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "subthread:codex:thread-parent:local",
    });
    expect(restoredSourceThread).toBe(true);
    expect(result.current.selectedItemKey).toBe("codex:thread-parent");
  });

  it("keeps a registered directory but clears its message when its launchpad is cancelled", async () => {
    const registeredLaunchpad = {
      directoryKey: "directory:/repo/app",
      directoryKind: "directory" as const,
      directoryLabel: "app",
      directoryPath: "/repo/app",
      workMode: "local" as const,
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "leftover draft",
      registeredAt: 1_500,
      settingsTouchedAt: 1_600,
      createdAt: 1,
      updatedAt: 2,
    };
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: { ...registeredLaunchpad, prompt: "", updatedAt: 3 },
      defaults,
    }));
    const resetDirectoryLaunchpad = vi.fn(async () => ({
      directoryKey: "directory:/repo/app",
      defaults,
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: "directory:/repo/app",
          kind: "directory" as const,
          label: "app",
          path: "/repo/app",
          threadKeys: [],
          needsAttentionCount: 0,
          latestUpdatedAt: 2,
          launchpad: registeredLaunchpad,
        },
      ],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      updateDirectoryLaunchpad,
      resetDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(
        result.current.directories.some(
          (directory) => directory.key === "directory:/repo/app",
        ),
      ).toBe(true);
    });

    let restoredSourceThread = true;
    await act(async () => {
      restoredSourceThread = result.current.discardLaunchpad(
        "directory:/repo/app",
      );
    });

    // Registered directory: keep the row, wipe only the composed message.
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "directory:/repo/app",
      patch: { prompt: "", imageAttachments: [], editorDocument: undefined },
    });
    expect(resetDirectoryLaunchpad).not.toHaveBeenCalled();
    expect(restoredSourceThread).toBe(false);
    expect(
      result.current.directories.some(
        (directory) => directory.key === "directory:/repo/app",
      ),
    ).toBe(true);
  });

  it("publishes a masthead add-directory rejection to the notice stack", async () => {
    // "Add project directory" lives in the sidebar / title-bar menu, and
    // `pickDirectoryError`'s only inline surface is the launchpad composer's
    // project picker — not mounted behind that menu. A rejected path
    // would otherwise fail silently.
    const pickDirectoryFromDisk = vi.fn(async () => ({
      canceled: false as const,
      path: "/Users/test/file.txt",
    }));
    const registerDirectoryFromDisk = vi.fn(async () => ({
      ok: false as const,
      reason: "not-a-directory" as const,
      message: "/Users/test/file.txt is not a folder.",
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      pickDirectoryFromDisk,
      registerDirectoryFromDisk,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const onThreadActionError = vi.fn();
    const { result } = renderHook(() =>
      useThreadNavigation(desktopApi, { onThreadActionError }),
    );

    await waitFor(() => {
      expect(result.current.loaded).toBe(true);
    });

    await act(async () => {
      await result.current.addProjectDirectory();
    });

    expect(latestThreadActionError(onThreadActionError, "add-directory")).toBe(
      "/Users/test/file.txt is not a folder.",
    );

    // A later cancel clears the slot, so the notice comes down on its own.
    pickDirectoryFromDisk.mockResolvedValueOnce({
      canceled: true,
    } as unknown as Awaited<ReturnType<typeof pickDirectoryFromDisk>>);
    await act(async () => {
      await result.current.addProjectDirectory();
    });

    expect(
      latestThreadActionError(onThreadActionError, "add-directory"),
    ).toBeUndefined();
  });

  it("publishes a launchpad discard failure to the notice stack", async () => {
    // `discardLaunchpad` drops the selection before it persists the discard,
    // so the launchpad composer that renders `launchpadError` is already
    // unmounted when the persistence call rejects. Routing it there would
    // show the operator nothing while the cancelled draft rehydrates on the
    // next open.
    const registeredLaunchpad = {
      directoryKey: "directory:/repo/app",
      directoryKind: "directory" as const,
      directoryLabel: "app",
      directoryPath: "/repo/app",
      workMode: "local" as const,
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "leftover draft",
      registeredAt: 1_500,
      settingsTouchedAt: 1_600,
      createdAt: 1,
      updatedAt: 2,
    };
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const updateDirectoryLaunchpad = vi.fn(async () => {
      throw new Error("Launchpad overlay is read-only");
    });
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: "directory:/repo/app",
          kind: "directory" as const,
          label: "app",
          path: "/repo/app",
          threadKeys: [],
          needsAttentionCount: 0,
          latestUpdatedAt: 2,
          launchpad: registeredLaunchpad,
        },
      ],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      updateDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const onThreadActionError = vi.fn();
    const { result } = renderHook(() =>
      useThreadNavigation(desktopApi, { onThreadActionError }),
    );

    await waitFor(() => {
      expect(
        result.current.directories.some(
          (directory) => directory.key === "directory:/repo/app",
        ),
      ).toBe(true);
    });

    await act(async () => {
      result.current.discardLaunchpad("directory:/repo/app");
    });

    await waitFor(() => {
      expect(
        latestThreadActionError(onThreadActionError, "discard-launchpad"),
      ).toBe("Launchpad overlay is read-only");
    });
    // The launchpad's own inline surface stays empty — one surface per error.
    expect(result.current.launchpadError).toBeUndefined();
  });

  it("archives projects by owner membership and reports partial failures", async () => {
    const removeNavigationDirectory = vi.fn(async ({ directoryKey }: { directoryKey: string }) => {
      if (directoryKey === "directory:/failed") throw new Error("Thread is still running");
      return { directoryKey };
    });
    const desktopApi: DesktopApi = { removeNavigationDirectory, readPopulation: vi.fn(async () => ({
      backend: "all" as const, fetchedAt: 1, unchanged: false, inboxThreadKeys: [], threads: [],
      directories: [], launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
    })), onAgentEvent: () => () => undefined };
    const onThreadActionError = vi.fn();
    const { result } = renderHook(() => useThreadNavigation(desktopApi, { onThreadActionError }));
    await act(async () => {
      await result.current.archiveDirectories(["directory:/first", "directory:/failed", "directory:/last", "directory:/first"]);
    });
    expect(removeNavigationDirectory.mock.calls.map(([request]) => request.directoryKey))
      .toEqual(["directory:/first", "directory:/failed", "directory:/last"]);
    expect(removeNavigationDirectory).toHaveBeenCalledWith({ directoryKey: "directory:/last", archiveThreads: true, federationTarget: undefined });
    expect(latestThreadActionError(onThreadActionError, "archive-thread")).toContain("/failed: Thread is still running");
  });

  it("sends the displayed project membership revision with Archive and Mark Read", async () => {
    const directoryKey = "directory:/shown";
    const directory = { key: directoryKey, kind: "directory" as const, label: "Shown", path: "/shown", threadKeys: [], needsAttentionCount: 0 };
    const markNavigationDirectorySeen = vi.fn(async () => ({ directoryKey, changedCount: 0 }));
    const removeNavigationDirectory = vi.fn(async () => ({ directoryKey, registrationRetained: true as const }));
    const api: DesktopApi = { markNavigationDirectorySeen, removeNavigationDirectory,
      getNavigationQueryPage: async (request) => {
        const page = navigationQueryFixture(request, { directories: [directory], threads: [] });
        return { ...page, directories: page.directories?.map((row) => ({ ...row, ownerMembershipRevision: "shown-revision" })) };
      },
    };
    const { result } = renderHook(() => useRealThreadNavigation(api));
    await waitFor(() => expect(result.current.directories[0]?.ownerMembershipRevision).toBe("shown-revision"));
    await act(async () => {
      await result.current.markDirectoriesSeen([directoryKey]);
      await result.current.archiveDirectories([directoryKey]);
    });
    expect(markNavigationDirectorySeen).toHaveBeenCalledWith(expect.objectContaining({ directoryKey, displayedMembershipRevision: "shown-revision" }));
    expect(removeNavigationDirectory).toHaveBeenCalledWith(expect.objectContaining({
      directoryKey, archiveThreads: true, displayedMembershipRevision: "shown-revision",
    }));
  });

  it("removes an empty registered directory and deletes its overlay row", async () => {
    const registeredLaunchpad = {
      directoryKey: "directory:/repo/app",
      directoryKind: "directory" as const,
      directoryLabel: "app",
      directoryPath: "/repo/app",
      workMode: "local" as const,
      backend: "codex" as const,
      executionMode: "default" as const,
      prompt: "",
      registeredAt: 1_500,
      createdAt: 1,
      updatedAt: 2,
    };
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const removeNavigationDirectory = vi.fn(async () => ({
      directoryKey: "directory:/repo/app",
      defaults,
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [
        {
          key: "directory:/repo/app",
          kind: "directory" as const,
          label: "app",
          path: "/repo/app",
          threadKeys: [],
          needsAttentionCount: 0,
          latestUpdatedAt: 2,
          launchpad: registeredLaunchpad,
        },
      ],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      removeNavigationDirectory,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(
        result.current.directories.some(
          (directory) => directory.key === "directory:/repo/app",
        ),
      ).toBe(true);
    });

    await act(async () => {
      await result.current.removeDirectory("directory:/repo/app");
    });

    // The empty row is pruned immediately and its overlay row is deleted so it
    // can't reappear on the next snapshot.
    expect(removeNavigationDirectory).toHaveBeenCalledWith({
      directoryKey: "directory:/repo/app",
      federationTarget: undefined,
    });
    expect(
      result.current.directories.some(
        (directory) => directory.key === "directory:/repo/app",
      ),
    ).toBe(false);
  });

  it("refuses to remove a directory that still has threads", async () => {
    const thread = {
      id: "thread-1",
      title: "Live work",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        { id: "/repo/app", label: "app", path: "/repo/app", kind: "local" as const },
      ],
      inbox: { inInbox: false },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const defaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };
    const removeNavigationDirectory = vi.fn(async () => {
      throw new Error("This directory contains threads.");
    });
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [thread],
      directories: [
        {
          key: "directory:/repo/app",
          kind: "directory" as const,
          label: "app",
          path: "/repo/app",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 0,
          latestUpdatedAt: 2,
        },
      ],
      launchpadDefaults: defaults,
    }));
    const desktopApi: DesktopApi = {
      removeNavigationDirectory,
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(
        result.current.directories.some(
          (directory) => directory.key === "directory:/repo/app",
        ),
      ).toBe(true);
    });

    await act(async () => {
      await result.current.removeDirectory("directory:/repo/app");
    });

    // Deleting the overlay row would strip the directory's registration and
    // sticky settings while its threads kept the row on screen.
    expect(removeNavigationDirectory).toHaveBeenCalled();
    expect(
      result.current.directories.some(
        (directory) => directory.key === "directory:/repo/app",
      ),
    ).toBe(true);
  });

  it("opens new-worktree sub-thread launchpads with stable worktree mode", async () => {
    const parentThread = {
      id: "thread-parent",
      title: "Worktree parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        {
          id: "/repo/app",
          label: "app",
          path: "/repo/app",
          worktreePath: "/repo/app/.worktrees/parent/app",
          kind: "worktree" as const,
        },
      ],
      gitBranch: "feature/parent",
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "subthread:codex:thread-parent:new-worktree",
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: "/repo/app",
        workMode: "local" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        branchName: "main",
        createdAt: 1,
        updatedAt: 1,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "subthread:codex:thread-parent:new-worktree",
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: "/repo/app",
        workMode: "worktree" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        branchName: "main",
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ...actionDetailApi(parentThread),
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.createSubthread(parentThread, "new-worktree");
    });

    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "subthread:codex:thread-parent:new-worktree",
      patch: expect.objectContaining({
        workMode: "worktree",
        directoryPath: "/repo/app",
        branchName: "feature/parent",
        parentThreadId: "thread-parent",
      }),
    });
    expect(result.current.selectedLaunchpad).toMatchObject({
      directoryKey: "subthread:codex:thread-parent:new-worktree",
      workMode: "worktree",
      parentThreadId: "thread-parent",
      parentThreadTitle: "Worktree parent",
    });
  });

  it("inherits repo git status for new-worktree sub-thread branch pickers", async () => {
    const repoPath = "/repo/app";
    const parentWorktreePath = "/repo/app/.worktrees/parent/app";
    const parentThread = {
      id: "thread-parent",
      title: "Worktree parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        {
          id: parentWorktreePath,
          label: "app",
          path: repoPath,
          worktreePath: parentWorktreePath,
          kind: "worktree" as const,
        },
      ],
      gitBranch: "feature/parent",
      observedGitBranch: "feature/parent",
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "subthread:codex:thread-parent:new-worktree",
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: parentWorktreePath,
        workMode: "local" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "subthread:codex:thread-parent:new-worktree",
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: parentWorktreePath,
        workMode: "worktree" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        branchName: "feature/parent",
        parentThreadId: "thread-parent",
        parentThreadTitle: "Worktree parent",
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const gitStatus = {
      currentBranch: "feature/parent",
      defaultBranch: "develop",
      branches: ["feature/parent", "develop", "release"],
      baseBranches: [
        "feature/parent",
        "develop",
        "origin/develop",
        "release",
      ],
      syncState: "untracked" as const,
    };
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [
        {
          key: `directory:${repoPath}`,
          kind: "directory" as const,
          label: "app",
          path: repoPath,
          threadKeys: ["codex:thread-parent"],
          needsAttentionCount: 0,
          gitStatus,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.createSubthread(parentThread, "new-worktree");
    });

    expect(result.current.selectedDirectory?.key).toBe(
      "subthread:codex:thread-parent:new-worktree",
    );
    expect(result.current.selectedDirectory?.gitStatus).toMatchObject({
      currentBranch: "feature/parent",
      defaultBranch: "develop",
      baseBranches: expect.arrayContaining(["develop", "origin/develop"]),
    });
    expect(result.current.selectedDirectory?.counts).toBeUndefined();
  });

  it("uses the live repository to materialize a new-worktree sub-thread from a missing parent worktree", async () => {
    const repoPath = "/repo/app";
    const parentWorktreePath = "/repo/app/.worktrees/missing-parent/app";
    const directoryKey = "subthread:codex:thread-parent:new-worktree";
    const parentThread = {
      id: "thread-parent",
      title: "Worktree parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        {
          id: parentWorktreePath,
          label: "app",
          path: repoPath,
          worktreePath: parentWorktreePath,
          kind: "worktree" as const,
        },
      ],
      gitBranch: "deleted-remote-branch",
      observedGitBranch: "deleted-remote-branch",
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const gitStatus = {
      currentBranch: "main",
      defaultBranch: "main",
      branches: ["main", "release"],
      baseBranches: ["main", "origin/main", "release", "origin/release"],
      syncState: "in-sync" as const,
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey,
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: parentWorktreePath,
        workMode: "local" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
      gitStatus,
    }));
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey,
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: repoPath,
        workMode: "worktree" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        branchName: "deleted-remote-branch",
        parentThreadId: "thread-parent",
        parentThreadTitle: "Worktree parent",
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation: async () => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: ["codex:thread-parent"],
        threads: [parentThread],
        directories: [
          {
            key: `directory:${repoPath}`,
            kind: "directory" as const,
            label: "app",
            path: repoPath,
            threadKeys: ["codex:thread-parent"],
            needsAttentionCount: 0,
          },
        ],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      }),
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.createSubthread(parentThread, "new-worktree");
    });

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith(
      expect.objectContaining({
        directoryKey,
        directoryPath: repoPath,
        gitStatusSourcePath: repoPath,
      }),
    );
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey,
      patch: expect.objectContaining({
        directoryPath: repoPath,
        workMode: "worktree",
      }),
    });
    expect(result.current.selectedLaunchpad?.directoryPath).toBe(repoPath);
    expect(result.current.selectedDirectory?.gitStatus).toEqual(gitStatus);
  });

  it("keeps launchpad git status streamed before the sub-thread directory exists", async () => {
    const repoPath = "/repo/app";
    const parentWorktreePath = "/repo/app/.worktrees/parent/app";
    const directoryKey = "subthread:codex:thread-parent:new-worktree";
    type AgentEvent = Parameters<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >[0];
    const listeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const parentThread = {
      id: "thread-parent",
      title: "Worktree parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        {
          id: parentWorktreePath,
          label: "app",
          path: repoPath,
          worktreePath: parentWorktreePath,
          kind: "worktree" as const,
        },
      ],
      gitBranch: "feature/parent",
      observedGitBranch: "feature/parent",
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const gitStatus = {
      currentBranch: "feature/parent",
      defaultBranch: "develop",
      baseBranches: [
        "feature/parent",
        "develop",
        "origin/develop",
        "release",
      ],
      syncState: "untracked" as const,
    };
    const ensureDirectoryLaunchpad = vi.fn(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "navigation/directoryGitStatus/updated",
            params: {
              directoryKey,
              gitStatus,
              fetchedAt: Date.now(),
            },
          },
        } as unknown as AgentEvent);
      }
      return {
        launchpad: {
          directoryKey,
          directoryKind: "directory" as const,
          directoryLabel: "app",
          directoryPath: parentWorktreePath,
          workMode: "local" as const,
          backend: "codex" as const,
          executionMode: "default" as const,
          prompt: "",
          createdAt: 1,
          updatedAt: 1,
        },
        defaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      };
    });
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey,
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: parentWorktreePath,
        workMode: "worktree" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        branchName: "feature/parent",
        parentThreadId: "thread-parent",
        parentThreadTitle: "Worktree parent",
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [
        {
          key: `directory:${repoPath}`,
          kind: "directory" as const,
          label: "app",
          path: repoPath,
          threadKeys: ["codex:thread-parent"],
          needsAttentionCount: 0,
        },
      ],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
      updateDirectoryLaunchpad,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.createSubthread(parentThread, "new-worktree");
    });

    expect(result.current.selectedDirectory?.key).toBe(directoryKey);
    expect(result.current.selectedDirectory?.gitStatus).toMatchObject({
      currentBranch: "feature/parent",
      defaultBranch: "develop",
      baseBranches: expect.arrayContaining(["develop", "origin/develop"]),
    });
  });

  it.each(["feature/parent", "HEAD"])("creates same-worktree subthreads with the worktree branch %s before hydration", async (currentBranch) => {
    const parentThread = {
      id: "thread-parent",
      title: "Worktree parent",
      titleSource: "explicit" as const,
      source: "codex" as const,
      executionMode: "default" as const,
      linkedDirectories: [
        {
          id: "/repo/app",
          label: "app",
          path: "/repo/app",
          worktreePath: "/repo/app/.worktrees/parent/app",
          kind: "worktree" as const,
        },
      ],
      gitBranch: "feature/parent",
      observedGitBranch: currentBranch,
      inbox: {
        inInbox: true,
        reason: "new-thread" as const,
      },
      createdAt: 1_000,
      updatedAt: 2_000,
    };
    const ensureDirectoryLaunchpad = vi.fn<NonNullable<DesktopApi["ensureDirectoryLaunchpad"]>>(async (request) => ({
      // Model the owner reading status from the requested checkout. The main
      // repository and the parent's worktree deliberately have different HEADs.
      gitStatus: {
        currentBranch: request.gitStatusSourcePath === "/repo/app/.worktrees/parent/app"
          ? currentBranch
          : "main",
      },
      launchpad: {
        directoryKey: "subthread:codex:thread-parent:same-worktree",
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: "/repo/app/.worktrees/parent/app",
        workMode: "local" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const updateDirectoryLaunchpad = vi.fn(async () => ({
      launchpad: {
        directoryKey: "subthread:codex:thread-parent:same-worktree",
        directoryKind: "directory" as const,
        directoryLabel: "app",
        directoryPath: "/repo/app/.worktrees/parent/app",
        workMode: "local" as const,
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        branchName: currentBranch,
        parentThreadId: "thread-parent",
        parentThreadTitle: "Worktree parent",
        createdAt: 1,
        updatedAt: 2,
      },
      defaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-parent"],
      threads: [parentThread],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      ...actionDetailApi(parentThread),
      ensureDirectoryLaunchpad,
      readPopulation,
      onAgentEvent: () => () => undefined,
      updateDirectoryLaunchpad,
      materializeDirectoryLaunchpad: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-child",
        executionMode: "default" as const,
        workMode: "local" as const,
      })),
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-parent");
    });

    await act(async () => {
      await result.current.createSubthread(parentThread, "same-worktree");
    });

    expect(result.current.selectedLaunchpad?.workMode).toBe("local");
    const onMaterialized = vi.fn();
    await act(async () => {
      await result.current.materializeDirectoryLaunchpad(
        "subthread:codex:thread-parent:same-worktree",
        undefined, undefined, undefined, undefined, undefined, undefined,
        onMaterialized,
      );
    });

    expect(result.current.selectedThread).toMatchObject({
      id: "thread-child",
      gitBranch: currentBranch,
      parentThreadId: "thread-parent",
      linkedDirectories: [expect.objectContaining({
        path: "/repo/app/.worktrees/parent/app",
      })],
    });
    expect(onMaterialized).toHaveBeenCalledWith(expect.objectContaining({
      id: "thread-child",
      gitBranch: currentBranch,
    }), expect.stringMatching(/^launchpad:starting:/));

    expect(ensureDirectoryLaunchpad).toHaveBeenCalledWith({
      federationTarget: undefined,
      directoryKey: "subthread:codex:thread-parent:same-worktree",
      directoryKind: "directory",
      directoryLabel: "app",
      directoryPath: "/repo/app/.worktrees/parent/app",
      gitStatusSourcePath: "/repo/app/.worktrees/parent/app",
      currentBranch,
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex",
      parentThreadTitle: "Worktree parent",
      preferredBackend: "codex",
    });
    expect(updateDirectoryLaunchpad).toHaveBeenCalledWith({
      directoryKey: "subthread:codex:thread-parent:same-worktree",
      patch: expect.objectContaining({
        workMode: "local",
        directoryPath: "/repo/app/.worktrees/parent/app",
        branchName: currentBranch,
        parentThreadId: "thread-parent",
        parentThreadBackend: "codex",
      }),
    });
  });

  it("refreshes the selected thread when only the observed branch changes", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    let navigationCallCount = 0;
    const readPopulation = vi.fn(async () => {
      navigationCallCount += 1;
      return {
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [
          {
            id: "thread-1",
            title: "Detached branch naming",
            titleSource: "explicit" as const,
            summary: "Test branch chip refresh",
            source: "codex" as const,
            gitBranch: navigationCallCount === 1 ? undefined : "fix/branch-pill",
            observedGitBranch:
              navigationCallCount === 1 ? undefined : "fix/branch-pill",
            linkedDirectories: [],
            inbox: {
              inInbox: false,
            },
            updatedAt: 1_000,
          },
        ],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      };
    });

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });
    expect(result.current.selectedThread?.gitBranch).toBeUndefined();

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.gitBranch).toBe("fix/branch-pill");
      expect(result.current.selectedThread?.observedGitBranch).toBe(
        "fix/branch-pill"
      );
    });
  });

  it("refreshes the selected thread when only reactions change", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    let navigationCallCount = 0;
    const readPopulation = vi.fn(async () => {
      navigationCallCount += 1;
      return {
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [
          {
            id: "019e0755-ac96-7be2-a94d-78a6912eccb6",
            title: "Emoji sync regression",
            titleSource: "explicit" as const,
            summary: "The thread whose reactions were disappearing.",
            source: "codex" as const,
            linkedDirectories: [],
            inbox: {
              inInbox: false,
            },
            reactions: navigationCallCount === 1 ? [] : ["👀", "🚀"],
            updatedAt: 1_000,
          },
        ],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      };
    });

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe(
        "019e0755-ac96-7be2-a94d-78a6912eccb6"
      );
    });
    expect(result.current.selectedThread?.reactions).toEqual([]);

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "019e0755-ac96-7be2-a94d-78a6912eccb6",
              turnId: "turn-1",
              turn: {
                id: "turn-1",
                status: "completed",
                output: [],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.reactions).toEqual(["👀", "🚀"]);
    });
  });

  it("refreshes the selected thread when review sub-agents change", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    let navigationCallCount = 0;
    const readPopulation = vi.fn(async () => {
      navigationCallCount += 1;
      return {
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [
          {
            id: "thread-review",
            title: "Review thread",
            titleSource: "explicit" as const,
            summary: "A thread that started a review.",
            source: "codex" as const,
            linkedDirectories: [],
            inbox: {
              inInbox: false,
            },
            subAgents:
              navigationCallCount === 1
                ? []
                : [
                    {
                      monitorId: "review:turn-review-1",
                      task: "Review changes against main",
                      status: "running" as const,
                      createdAt: 1_000,
                      updatedAt: 1_000,
                      monitorThreadId: "thread-review",
                      monitorTurnId: "turn-review-1",
                    },
                  ],
            updatedAt: 1_000,
          },
        ],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      };
    });

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-review");
    });
    expect(result.current.selectedThread?.subAgents).toEqual([]);

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/subAgents/updated",
            params: {
              threadId: "thread-review",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.subAgents).toEqual([
        expect.objectContaining({
          monitorId: "review:turn-review-1",
          task: "Review changes against main",
          status: "running",
        }),
      ]);
    });
  });

  it("applies live Token Miser sub-agents without waiting for navigation refresh", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "thread-miser",
          title: "Token Miser thread",
          titleSource: "explicit" as const,
          summary: "A running thread with gated output.",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          subAgents: [],
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-miser");
    });

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/subAgents/updated",
            params: {
              threadId: "thread-miser",
              subAgents: [
                {
                  agentName: "Token Miser",
                  createdAt: 2_000,
                  monitorId: "system:token-miser:gate-live",
                  status: "success",
                  task: "Gate Bash output",
                  updatedAt: 2_000,
                },
              ],
            },
          },
        });
      }
    });

    expect(result.current.selectedThread?.subAgents).toEqual([
      expect.objectContaining({
        monitorId: "system:token-miser:gate-live",
      }),
    ]);
    expect(readPopulation).toHaveBeenCalledTimes(1);
  });

  it("restores backend state and surfaces errors when rename fails", async () => {
    const renameThread = vi.fn(async () => {
      throw new Error("rename failed");
    });
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          summary: "First thread summary",
          source: "codex" as const,
          linkedDirectories: [],
          inbox: {
            inInbox: true,
            reason: "new-thread" as const,
          },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      markThreadSeen: vi.fn(async () => ({
        backend: "codex",
        threadId: "thread-1",
        seenAt: Date.now(),
      })),
      renameThread,
      onAgentEvent: () => () => undefined,
    };

    const onThreadActionError = vi.fn();
    const { result } = renderHook(() =>
      useThreadNavigation(desktopApi, { onThreadActionError }),
    );

    await waitFor(() => {
      expect(result.current.selectedThread?.title).toBe("First thread");
    });

    await act(async () => {
      await result.current.renameThread(result.current.threads[0]!, "Broken rename");
    });

    await waitFor(() => {
      expect(latestThreadActionError(onThreadActionError, "rename-thread")).toBe("rename failed");
      expect(result.current.selectedThread?.title).toBe("First thread");
    });
  });

  it("patches the snapshot for thread/executionMode/updated without refetching", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          executionMode: "default" as const,
          inbox: { inInbox: true, reason: "new-thread" as const },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.executionMode).toBe("default");
    });
    expect(readPopulation).toHaveBeenCalledTimes(1);

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/executionMode/updated",
            params: {
              threadId: "thread-1",
              executionMode: "full-access",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.executionMode).toBe("full-access");
    });
    // Push-driven patch is immediate; an additional snapshot refresh
    // follows so the persisted permissionTransitionLog (which the
    // registry just appended an `applied` entry to) reaches the
    // renderer for transcript rendering.
    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
    });
  });

  it.each(["title", "explicit-attachment"])("applies pull request %s notification payloads before unchanged refreshes", async (change) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const listeners = new Set<(event: AgentEvent) => void>();
    const initialPr: PrSummary = {
      provider: "github.com",
      number: 123,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/123",
    };
    const updatedPr: PrSummary = {
      ...initialPr,
      ...(change === "explicit-attachment"
        ? { explicitlyAttached: true as const }
        : { title: "Preserve PR title updates" }),
    };
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: ["codex:thread-1"],
        threads: [
          {
            id: "thread-1",
            title: "First thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            prs: [initialPr],
            inbox: { inInbox: true, reason: "new-thread" as const },
            updatedAt: 1_000,
          },
        ],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })
      .mockResolvedValue({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: true,
        inboxThreadKeys: ["codex:thread-1"],
        threads: [],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      });

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.selectedThreadConfigurationReady).toBe(true);
    expect(result.current.selectedThread?.prs).toEqual([initialPr]);

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/pullRequests/updated",
            params: {
              threadId: "thread-1",
              prs: [updatedPr],
            },
          },
        });
      }
    });

    expect(result.current.selectedThread?.prs).toEqual([updatedPr]);
    // The event patches immediately; both the zero-delay page refresh and
    // the 250ms selected-detail refresh still belong to this test.
    expect(readPopulation).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(readPopulation).toHaveBeenCalledTimes(2);
    expect(result.current.selectedThreadConfigurationReady).toBe(true);
    expect(result.current.selectedThread?.prs).toEqual([updatedPr]);
  });

  it("fans out pull request status updates to every visible matching PR key", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const listeners = new Set<(event: AgentEvent) => void>();
    const initialPr: PrSummary = {
      provider: "github.com",
      number: 255,
      org: "ExampleOrg",
      repo: "ExampleApp",
      state: "passing",
      checkState: "passing",
      lifecycleState: "open",
      reviewState: "draft",
      mergeState: "mergeable",
      url: "https://github.com/ExampleOrg/ExampleApp/pull/255",
    };
    const updatedPr: PrSummary = {
      ...initialPr,
      lifecycleState: "merged",
      reviewState: "ready_for_review",
      mergeState: "unknown",
    };
    const unrelatedPr: PrSummary = {
      ...initialPr,
      number: 256,
      url: "https://github.com/ExampleOrg/ExampleApp/pull/256",
    };
    const readPopulation = vi
      .fn()
      .mockResolvedValueOnce({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: ["codex:thread-1", "grok:thread-2"],
        threads: [
          {
            id: "thread-1",
            title: "First thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            prs: [{ ...initialPr, explicitlyAttached: true }],
            inbox: { inInbox: true, reason: "new-thread" as const },
            updatedAt: 1_000,
          },
          {
            id: "thread-2",
            title: "Second thread",
            titleSource: "explicit" as const,
            source: "acp:grok" as const,
            linkedDirectories: [],
            prs: [{ ...initialPr }],
            inbox: { inInbox: true, reason: "new-thread" as const },
            updatedAt: 2_000,
          },
          {
            id: "thread-3",
            title: "Unrelated thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            prs: [unrelatedPr],
            inbox: { inInbox: true, reason: "new-thread" as const },
            updatedAt: 3_000,
          },
        ],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })
      .mockResolvedValue({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: true,
        inboxThreadKeys: ["codex:thread-1", "grok:thread-2"],
        threads: [],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      });

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    // Row presence precedes the independent selected-detail read. Finish
    // bootstrap before measuring which PRs the event dispatcher visits.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.threads).toHaveLength(3);
    expect(result.current.selectedThreadConfigurationReady).toBe(true);

    const provider = Object.getOwnPropertyDescriptor(unrelatedPr, "provider")!;
    Object.defineProperty(unrelatedPr, "provider", {
      configurable: true,
      get: () => {
        throw new Error("unrelated PR should not be scanned during status fanout");
      },
    });

    try {
      await act(async () => {
        for (const listener of listeners) {
          listener({
            backend: "codex",
            notification: {
              method: "pullRequest/status/updated",
              params: {
                prKey: buildPullRequestStatusKey(updatedPr),
                pr: updatedPr,
              },
            },
          });
        }
      });

      expect(result.current.threads.find((thread) => thread.id === "thread-1")?.prs)
        .toEqual([{ ...updatedPr, explicitlyAttached: true }]);
      expect(result.current.threads.find((thread) => thread.id === "thread-2")?.prs)
        .toEqual([updatedPr]);
      expect(result.current.threads.find((thread) => thread.id === "thread-3")?.prs?.[0])
        .toBe(unrelatedPr);
    } finally {
      // Canonical detail reads may inspect their own PRs. Only the status
      // dispatch above promises not to scan unrelated chips.
      Object.defineProperty(unrelatedPr, "provider", provider);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(result.current.selectedThreadConfigurationReady).toBe(true);
    expect(readPopulation).toHaveBeenCalledTimes(1);
  });

  it("patches the snapshot for thread/executionMode/queued and queueCleared", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    let navigationSnapshot: NavigationSnapshot = {
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "Queued thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          executionMode: "default" as const,
          inbox: { inInbox: true, reason: "new-thread" as const },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    };
    const readPopulation = vi.fn(async () => navigationSnapshot);

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.executionMode).toBe("default");
    });

    navigationSnapshot = {
      ...navigationSnapshot,
      threads: [
        {
          ...navigationSnapshot.threads[0]!,
          queuedExecutionMode: "full-access" as const,
          queuedExecutionModeAt: 5_000,
          permissionTransitionLog: [
            {
              id: "permission-transition-1",
              fromExecutionMode: "default" as const,
              toExecutionMode: "full-access" as const,
              status: "queued" as const,
              occurredAt: 5_000,
              queueId: "queue-1",
            },
          ],
        },
      ],
    };

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/executionMode/queued",
            params: {
              threadId: "thread-1",
              queuedExecutionMode: "full-access",
              queuedAt: 5_000,
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.queuedExecutionMode).toBe(
        "full-access",
      );
      expect(result.current.selectedThread?.queuedExecutionModeAt).toBe(5_000);
      // Applied mode is unchanged while queued.
      expect(result.current.selectedThread?.executionMode).toBe("default");
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.permissionTransitionLog).toEqual([
        {
          id: "permission-transition-1",
          fromExecutionMode: "default",
          toExecutionMode: "full-access",
          status: "queued",
          occurredAt: 5_000,
          queueId: "queue-1",
        },
      ]);
    });

    navigationSnapshot = {
      ...navigationSnapshot,
      threads: [
        {
          ...navigationSnapshot.threads[0]!,
          queuedExecutionMode: undefined,
          queuedExecutionModeAt: undefined,
        },
      ],
    };

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/executionMode/queueCleared",
            params: {
              threadId: "thread-1",
              reason: "cancelled",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.queuedExecutionMode).toBeUndefined();
      expect(
        result.current.selectedThread?.queuedExecutionModeAt,
      ).toBeUndefined();
    });
  });

  it("patches exact selected configuration for thread/modelSettings/updated", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          model: "gpt-5",
          reasoningEffort: "low",
          fastMode: false,
          inbox: { inInbox: true, reason: "new-thread" as const },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.model).toBe("gpt-5");
    });

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/modelSettings/updated",
            params: {
              threadId: "thread-1",
              model: "gpt-5.5",
              reasoningEffort: "high",
              fastMode: true,
              cyberAccessProgram: "daybreakBlue",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.model).toBe("gpt-5.5");
      expect(result.current.selectedThread?.reasoningEffort).toBe("high");
      expect(result.current.selectedThread?.fastMode).toBe(true);
    });

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/modelSettings/updated",
            params: {
              threadId: "thread-1",
              fastMode: false,
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.model).toBe("gpt-5.5");
      expect(result.current.selectedThread?.reasoningEffort).toBe("high");
      expect(result.current.selectedThread?.fastMode).toBe(false);
    });
    expect(result.current.selectedThread?.cyberAccessProgram).toBe("daybreakBlue");
    await act(async () => {
      for (const listener of listeners) listener({
        backend: "codex",
        notification: { method: "thread/modelSettings/updated", params: { threadId: "thread-1", cyberAccessProgram: null } },
      });
    });
    expect(result.current.selectedThread?.cyberAccessProgram).toBeUndefined();
    // Push-driven patch — no full snapshot re-fetch.
  });

  it("persists and patches the per-thread PR auto-dispatch preference", async () => {
    const listeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [{
        id: "thread-1",
        title: "First thread",
        titleSource: "explicit" as const,
        source: "codex" as const,
        linkedDirectories: [],
        prAutoDispatchEnabled: false,
        inbox: { inInbox: true, reason: "new-thread" as const },
        updatedAt: 1_000,
      }],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const setThreadPrAutoDispatch = vi.fn(
      async (
        request: Parameters<
          NonNullable<DesktopApi["setThreadPrAutoDispatch"]>
        >[0],
      ) => {
        // The owner publishes the canonical preference before acknowledging it.
        for (const listener of listeners) listener({
          backend: request.backend,
          federationTarget: request.federationTarget,
          notification: { method: "thread/prAutoDispatch/updated", params: {
            threadId: request.threadId, enabled: request.enabled,
          } },
        });
        return request;
      },
    );
    const cancelThreadPrAutoDispatch = vi.fn(
      async (
        request: Parameters<
          NonNullable<DesktopApi["cancelThreadPrAutoDispatch"]>
        >[0],
      ) => ({ ...request, cancelled: true }),
    );
    const sendThreadPrAutoDispatchNow = vi.fn(
      async (
        request: Parameters<
          NonNullable<DesktopApi["sendThreadPrAutoDispatchNow"]>
        >[0],
      ) => ({ ...request, accepted: true }),
    );
    const desktopApi: DesktopApi = {
      cancelThreadPrAutoDispatch,
      readPopulation,
      sendThreadPrAutoDispatchNow,
      setThreadPrAutoDispatch,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.prAutoDispatchEnabled).toBe(false);
    });
    await act(async () => {
      await result.current.setThreadPrAutoDispatch(
        result.current.selectedThread!,
        true,
      );
    });
    expect(setThreadPrAutoDispatch).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      enabled: true,
    });
    expect(result.current.selectedThread?.prAutoDispatchEnabled).toBe(true);

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/prAutoDispatch/updated",
            params: { threadId: "thread-1", enabled: false },
          },
        });
      }
    });
    await waitFor(() => {
      expect(result.current.selectedThread?.prAutoDispatchEnabled).toBe(false);
    });

    const pending = {
      fingerprint: "fingerprint-1",
      prKey: "github.com/pwrdrvr/PwrAgent#1105",
      prNumber: 1105,
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/1105",
      headSha: "a".repeat(40),
      eventKinds: ["ci-failure" as const],
      createdAt: 1_000,
      scheduledAt: 31_000,
    };
    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/prAutoDispatch/pendingUpdated",
            params: { threadId: "thread-1", pending },
          },
        });
      }
    });
    expect(result.current.selectedThread?.prAutoDispatchPending).toEqual(pending);
    await act(async () => {
      await result.current.sendThreadPrAutoDispatchNow(
        result.current.selectedThread!,
        pending.fingerprint,
      );
      await result.current.cancelThreadPrAutoDispatch(
        result.current.selectedThread!,
        pending.fingerprint,
      );
    });
    expect(sendThreadPrAutoDispatchNow).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
    });
    expect(cancelThreadPrAutoDispatch).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
    });

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/prAutoDispatch/pendingUpdated",
            params: { threadId: "thread-1", pending: null },
          },
        });
      }
    });
    expect(result.current.selectedThread?.prAutoDispatchPending).toBeUndefined();
  });

  it("applies PR auto-dispatch events to the matching mounted remote thread", async () => {
    const firstOwner = {
      scope: "remote" as const,
      instanceId: "first-owner",
    };
    const secondOwner = {
      scope: "remote" as const,
      instanceId: "second-owner",
    };
    const listeners = new Set<
      Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
    >();
    const pending = (fingerprint: string) => ({
      fingerprint,
      prKey: "github.com/pwrdrvr/PwrAgent#1105",
      prNumber: 1105,
      prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/1105",
      headSha: "a".repeat(40),
      eventKinds: ["ci-failure" as const],
      createdAt: 1_000,
      scheduledAt: 31_000,
    });
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [
        {
          id: "shared-thread-id",
          title: "Local thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          prAutoDispatchEnabled: true,
          prAutoDispatchPending: pending("local-pending"),
          inbox: { inInbox: false },
        },
        {
          id: "shared-thread-id",
          title: "First remote thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          prAutoDispatchEnabled: true,
          prAutoDispatchPending: pending("first-owner-pending"),
          inbox: { inInbox: false },
          federation: {
            instanceLabel: "First owner",
            ref: {
              backend: "codex" as const,
              target: firstOwner,
              threadId: "shared-thread-id",
            },
          },
        },
        {
          id: "shared-thread-id",
          title: "Second remote thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          prAutoDispatchEnabled: true,
          prAutoDispatchPending: pending("second-owner-pending"),
          inbox: { inInbox: false },
          federation: {
            instanceLabel: "Second owner",
            ref: {
              backend: "codex" as const,
              target: secondOwner,
              threadId: "shared-thread-id",
            },
          },
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => listeners.delete(callback);
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads).toHaveLength(3);
    });

    act(() => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          federationTarget: firstOwner,
          notification: {
            method: "thread/prAutoDispatch/updated",
            params: { threadId: "shared-thread-id", enabled: false },
          },
        });
        listener({
          backend: "codex",
          federationTarget: firstOwner,
          notification: {
            method: "thread/prAutoDispatch/pendingUpdated",
            params: { threadId: "shared-thread-id", pending: null },
          },
        });
      }
    });

    const localThread = result.current.threads.find(
      (thread) => !thread.federation,
    );
    const firstRemoteThread = result.current.threads.find(
      (thread) =>
        thread.federation?.ref.target.scope === "remote"
        && thread.federation.ref.target.instanceId === "first-owner",
    );
    const secondRemoteThread = result.current.threads.find(
      (thread) =>
        thread.federation?.ref.target.scope === "remote"
        && thread.federation.ref.target.instanceId === "second-owner",
    );
    expect(firstRemoteThread?.prAutoDispatchEnabled).toBe(false);
    expect(firstRemoteThread?.prAutoDispatchPending).toBeUndefined();
    expect(localThread?.prAutoDispatchEnabled).toBe(true);
    // Owner rows carry each thread's own pending repair.
    expect(localThread?.prAutoDispatchPending?.fingerprint).toBe("local-pending");
    expect(secondRemoteThread?.prAutoDispatchEnabled).toBe(true);
    expect(secondRemoteThread?.prAutoDispatchPending?.fingerprint).toBe("second-owner-pending");
    // Pending dispatch configuration is independently resolved for selection,
    // and an event for the first owner must not clear either other owner.
    act(() => result.current.selectThread(localThread!));
    await waitFor(() => {
      expect(result.current.selectedThread?.prAutoDispatchPending?.fingerprint).toBe("local-pending");
    });
    act(() => result.current.selectThread(secondRemoteThread!));
    await waitFor(() => {
      expect(result.current.selectedThread?.prAutoDispatchPending?.fingerprint).toBe("second-owner-pending");
    });
  });

  it("reconciles a primary workspace repository resolved after an earlier refresh", async () => {
    const snapshotState: { primaryGitRepository?: string } = {};
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [{
        id: "thread-1",
        title: "First thread",
        titleSource: "explicit" as const,
        source: "codex" as const,
        linkedDirectories: [],
        ...(snapshotState.primaryGitRepository
          ? { primaryGitRepository: snapshotState.primaryGitRepository }
          : {}),
        inbox: { inInbox: true, reason: "new-thread" as const },
        // Remote resolution can change without the app-server thread record.
        updatedAt: 1_000,
      }],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });
    expect(result.current.selectedThread?.primaryGitRepository).toBeUndefined();

    snapshotState.primaryGitRepository = "github.com/pwrdrvr/pwragent";
    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.selectedThread?.primaryGitRepository).toBe(
      "github.com/pwrdrvr/pwragent",
    );
  });

  it("preserves the current thread model when patching non-model settings", async () => {
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          model: "gpt-5.6-sol",
          reasoningEffort: "medium",
          fastMode: false,
          inbox: { inInbox: true, reason: "new-thread" as const },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const setThreadModelSettings = vi.fn(
      async (
        request: Parameters<
          NonNullable<DesktopApi["setThreadModelSettings"]>
        >[0],
      ) => request,
    );

    const desktopApi: DesktopApi = {
      ...actionDetailApi({ id: "thread-1", source: "codex", title: "First thread", titleSource: "explicit", linkedDirectories: [],
        model: "gpt-5.6-sol", reasoningEffort: "medium", fastMode: false, inbox: { inInbox: true, reason: "new-thread" }, updatedAt: 1000 }),
      readPopulation,
      onAgentEvent: () => () => undefined,
      setThreadModelSettings,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.model).toBe("gpt-5.6-sol");
    });

    await act(async () => {
      await result.current.setThreadModelSettings(result.current.selectedThread!, {
        reasoningEffort: "ultra",
      });
    });

    expect(setThreadModelSettings).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      model: "gpt-5.6-sol",
      reasoningEffort: "ultra",
    });

    await act(async () => {
      await result.current.setThreadModelSettings(result.current.selectedThread!, { cyberAccessProgram: undefined });
    });
    expect(JSON.parse(JSON.stringify(setThreadModelSettings.mock.calls.at(-1)?.[0]))).toEqual({
      backend: "codex", threadId: "thread-1", resetCyberAccess: true,
    });
  });

  it("patches the snapshot for thread/codexEnvironment/updated without refetching", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true, reason: "new-thread" as const },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });
    expect(result.current.selectedThread?.codexEnvironmentRuntime).toBeUndefined();
    expect(readPopulation).toHaveBeenCalledTimes(1);

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/codexEnvironment/updated",
            params: {
              threadId: "thread-1",
              codexEnvironmentRuntime: {
                environmentId: "environment",
                environmentName: "Fixture Env",
                executionTarget: "local",
                cwd: "/repo/app",
                setupCommand: "pnpm install",
                actions: [
                  {
                    id: "dev",
                    name: "Dev",
                    command: "pnpm dev",
                  },
                ],
              },
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(
        result.current.selectedThread?.codexEnvironmentRuntime?.environmentId,
      ).toBe("environment");
      expect(
        result.current.selectedThread?.codexEnvironmentRuntime?.environmentName,
      ).toBe("Fixture Env");
    });
    // Push-driven patch — no full snapshot re-fetch.
    expect(readPopulation).toHaveBeenCalledTimes(1);
  });

  it("refreshes the snapshot when thread directory metadata is repaired", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    let navigationSnapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: ["codex:thread-1"],
      threads: [
        {
          id: "thread-1",
          title: "First thread",
          titleSource: "explicit",
          source: "codex",
          linkedDirectories: [
            {
              id: "/Users/example/.codex/worktrees/wt1/ProjectA",
              label: "ProjectA",
              path: "/Users/example/.codex/worktrees/wt1/ProjectA",
              kind: "local",
            },
          ],
          inbox: { inInbox: true, reason: "new-thread" },
          updatedAt: 1_000,
        },
      ],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const readPopulation = vi.fn(async () => navigationSnapshot);
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (callback) => {
        listeners.add(callback);
        return () => {
          listeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });
    expect(readPopulation).toHaveBeenCalledTimes(1);

    navigationSnapshot = {
      ...navigationSnapshot,
      directories: [
        {
          key: "directory:/Users/example/ProjectA",
          kind: "directory",
          label: "ProjectA",
          path: "/Users/example/ProjectA",
          threadKeys: ["codex:thread-1"],
          needsAttentionCount: 0,
        },
      ],
    };

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "navigation/threadDirectories/updated",
            params: {
              reason: "selected-thread",
              threadIds: ["thread-1"],
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
      expect(result.current.directories[0]?.label).toBe("ProjectA");
    });
  });

  it("removes a revoked messaging binding from the thread row after onMessagingBindingsChanged fires", async () => {
    const bindingsListeners = new Set<(event: { at: number }) => void>();
    let navigationCallCount = 0;
    const readPopulation = vi.fn(async () => {
      navigationCallCount += 1;
      const messagingBindings =
        navigationCallCount === 1
          ? [
              {
                bindingId: "binding:telegram:topic:-1003841603622:5642:codex:thread-1",
                platform: "telegram" as const,
                conversationKind: "topic" as const,
                conversationTitle: "Knock Knock Rock",
                parentTitle: "PwrDrvr",
              },
              {
                bindingId: "binding:discord:channel:1480554271907905731:1501244021886943405:codex:thread-1",
                platform: "discord" as const,
                conversationKind: "channel" as const,
                conversationTitle: "knock-knock-rock",
                parentTitle: "PwrDrvr",
              },
            ]
          : [
              {
                bindingId: "binding:discord:channel:1480554271907905731:1501244021886943405:codex:thread-1",
                platform: "discord" as const,
                conversationKind: "channel" as const,
                conversationTitle: "knock-knock-rock",
                parentTitle: "PwrDrvr",
              },
            ];
      return {
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [
          {
            id: "thread-1",
            title: "Knock Knock Rock",
            titleSource: "explicit" as const,
            summary: "A thread that's bound to two messaging platforms.",
            source: "codex" as const,
            linkedDirectories: [],
            inbox: {
              inInbox: false,
            },
            // The reconciler bug we're regression-testing: this updatedAt
            // does NOT change between fetches, because the messaging
            // store mutates only the binding row, not the thread row.
            // Without `messagingBindings` in `threadSummariesEqual`, the
            // reconciler decides "nothing changed" and reuses the
            // previous thread reference (with stale bindings).
            updatedAt: 1_000,
            messagingBindings,
          },
        ],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      };
    });

    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      onMessagingBindingsChanged: (callback: (event: { at: number }) => void) => {
        bindingsListeners.add(callback);
        return () => {
          bindingsListeners.delete(callback);
        };
      },
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });
    expect(result.current.selectedThread?.messagingBindings).toHaveLength(2);

    // Simulate the bus event the runtime fans out after a UI-originated
    // unbind: backend revokes the binding, fires onMessagingBindingsChanged,
    // and the renderer refetches. The next snapshot has only one binding.
    await act(async () => {
      for (const listener of bindingsListeners) {
        listener({ at: Date.now() });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.messagingBindings).toHaveLength(1);
    });
    expect(
      result.current.selectedThread?.messagingBindings?.[0]?.platform,
    ).toBe("discord");
  });

  it("reconciles a Token Miser override when the backend thread timestamp is unchanged", async () => {
    let navigationCallCount = 0;
    const readPopulation = vi.fn(async () => {
      navigationCallCount += 1;
      return {
        backend: "all" as const,
        fetchedAt: 1_000 + navigationCallCount,
        unchanged: false,
        inboxThreadKeys: [],
        threads: [
          {
            id: "thread-1",
            title: "Control thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: { inInbox: false },
            updatedAt: 1_000,
            ...(navigationCallCount > 1
              ? { tokenMiserEnabled: false }
              : {}),
          },
        ],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      };
    });
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.selectedThread?.id).toBe("thread-1");
    });
    expect(result.current.selectedThread?.tokenMiserEnabled).toBeUndefined();

    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.selectedThread?.tokenMiserEnabled).toBe(false);
  });

  it("reconciles queued turns when the backend thread timestamp is unchanged", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    let navigationCallCount = 0;
    const readPopulation = vi.fn(async () => {
      navigationCallCount += 1;
      return {
        backend: "all" as const,
        fetchedAt: 1_000 + navigationCallCount,
        unchanged: false,
        inboxThreadKeys: [],
        threads: [
          {
            id: "thread-1",
            title: "Queued thread",
            titleSource: "explicit" as const,
            source: "codex" as const,
            linkedDirectories: [],
            inbox: { inInbox: false },
            updatedAt: 1_000,
            queuedTurns: navigationCallCount === 1
              ? undefined
              : [
                  {
                    queueEntryId: "queue-1",
                    origin: "manual" as const,
                    displayText: "Queued reply",
                    createdAt: 1_000,
                    position: 0,
                  },
                ],
          },
        ],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      };
    });
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => expect(result.current.selectedThread?.id).toBe("thread-1"));
    expect(result.current.selectedThread?.queuedTurns).toBeUndefined();

    await act(async () => {
      for (const listener of listeners) {
        listener({
          backend: "codex",
          notification: {
            method: "thread/turnQueue/updated",
            params: {
              threadId: "thread-1",
              queueEntryId: "queue-1",
              queueEntryCreatedAt: 1_000,
              origin: "manual",
              status: "queued",
            },
          },
        });
      }
    });

    await waitFor(() => {
      expect(result.current.selectedThread?.queuedTurns?.[0]?.queueEntryId).toBe(
        "queue-1",
      );
    });
  });

  it("keeps the public refresh callback stable across navigation renders", async () => {
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    const initialRefresh = result.current.refresh;

    act(() => {
      result.current.setBrowseMode("directories");
    });

    expect(result.current.refresh).toBe(initialRefresh);
  });

  it.each(["inbox", "recents", "attention", "drafts", "directories"] as const)("restores %s and a saved chat before its first page loads", async (browseMode) => {
    const selection = { backend: "codex" as const, threadId: "off-page" };
    const resumeState: NavigationResumeState = { version: 1, selection,
      expandedByKey: { open: true, closed: false }, unpinnedExpandedByKey: { open: false }, loadedRowsByQuery: {} };
    Object.defineProperty(window, "__pwragentNavigationPreferences", { configurable: true, value: { browseMode, resumeState } });
    const setNavigationResumeState = vi.fn(async () => undefined);
    const api: DesktopApi = { setNavigationResumeState };
    const { result } = renderHook(() => useThreadNavigation(api, { enabled: false }));
    expect(result.current.browseMode).toBe(browseMode);
    expect(result.current.selectedThreadKey).toBe("codex:off-page");
    expect(result.current.directoryDisclosure.expandedByKey).toEqual(resumeState.expandedByKey);
    expect(result.current.directoryDisclosure.unpinnedExpandedByKey).toEqual(resumeState.unpinnedExpandedByKey);
    expect(result.current.directoryDisclosure.previousSelectedItemKeyRef.current).toBe("codex:off-page");
    expect(setNavigationResumeState).not.toHaveBeenCalled();
  });

  it("does no resume serialization or persistence on unrelated renders", () => {
    const resumeState: NavigationResumeState = { version: 1, selection: null,
      expandedByKey: { project: true }, unpinnedExpandedByKey: {}, loadedRowsByQuery: { lens: 210 } };
    Object.defineProperty(window, "__pwragentNavigationPreferences", { configurable: true, value: { resumeState } });
    const setNavigationResumeState = vi.fn(async () => undefined);
    const api: DesktopApi = { setNavigationResumeState };
    const { rerender } = renderHook(() => useThreadNavigation(api, { enabled: false }));
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      for (let index = 0; index < 20; index += 1) rerender();
      const snapshots = stringify.mock.calls.filter(([value]) => value && typeof value === "object"
        && "version" in value && "loadedRowsByQuery" in value);
      expect(snapshots).toHaveLength(0);
      expect(setNavigationResumeState).not.toHaveBeenCalled();
    } finally { stringify.mockRestore(); }
  });

  it("restores a deliberate empty selection and saves only changed navigation", async () => {
    const resumeState: NavigationResumeState = { version: 1, selection: null,
      expandedByKey: {}, unpinnedExpandedByKey: {}, loadedRowsByQuery: {} };
    Object.defineProperty(window, "__pwragentNavigationPreferences", { configurable: true, value: { browseMode: "inbox", resumeState } });
    const thread: NavigationThreadSummary = { id: "available", source: "codex", title: "Available", titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false } };
    const setNavigationResumeState = vi.fn(async () => undefined);
    const api: DesktopApi = { setNavigationResumeState,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false, threads: [thread], directories: [], inboxThreadKeys: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" } }) };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.selectedThreadKey).toBeUndefined();
    expect(setNavigationResumeState).not.toHaveBeenCalled();
    act(() => result.current.directoryDisclosure.setExpandedByKey({ project: true }));
    await waitFor(() => expect(setNavigationResumeState).toHaveBeenCalledTimes(1));
    await act(async () => { await result.current.refresh(); });
    expect(setNavigationResumeState).toHaveBeenCalledTimes(1);
    expect(setNavigationResumeState).toHaveBeenCalledWith({ ...resumeState, expandedByKey: { project: true } });
  });

  it("bounds resume saves before IPC and skips equivalent optional metadata", async () => {
    const resumeState: NavigationResumeState = { version: 1, selection: null,
      expandedByKey: {}, unpinnedExpandedByKey: {}, loadedRowsByQuery: {} };
    Object.defineProperty(window, "__pwragentNavigationPreferences", { configurable: true, value: { resumeState } });
    const setNavigationResumeState = vi.fn(async (_state: NavigationResumeState) => undefined);
    const api: DesktopApi = { setNavigationResumeState,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false, threads: [], directories: [], inboxThreadKeys: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" } }) };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    const expanded = Object.fromEntries(Array.from({ length: 1000 }, (_, index) => [`project-${index}-${"x".repeat(60)}`, false]));
    act(() => result.current.directoryDisclosure.setExpandedByKey(expanded));
    await waitFor(() => expect(setNavigationResumeState).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(setNavigationResumeState.mock.lastCall?.[0]).length).toBeLessThanOrEqual(12 * 1024);
    act(() => result.current.directoryDisclosure.setExpandedByKey(Object.fromEntries(Object.entries(expanded).reverse())));
    expect(setNavigationResumeState).toHaveBeenCalledTimes(1);
  });

  it("keeps navigation usable after a resume save fails and retries on the next change", async () => {
    const resumeState: NavigationResumeState = { version: 1, selection: null,
      expandedByKey: {}, unpinnedExpandedByKey: {}, loadedRowsByQuery: {} };
    Object.defineProperty(window, "__pwragentNavigationPreferences", { configurable: true, value: { resumeState } });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const setNavigationResumeState = vi.fn(async (_state: NavigationResumeState) => undefined)
      .mockRejectedValueOnce(new Error("Storage unavailable"));
    const api: DesktopApi = { setNavigationResumeState,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false, threads: [], directories: [], inboxThreadKeys: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" } }) };
    const { result, rerender } = renderHook(() => useThreadNavigation(api));
    try {
      await waitFor(() => expect(result.current.loaded).toBe(true));
      act(() => result.current.directoryDisclosure.setExpandedByKey({ project: true }));
      await waitFor(() => expect(warning).toHaveBeenCalledWith("Saving navigation state failed.", expect.any(Error)));
      rerender();
      expect(setNavigationResumeState).toHaveBeenCalledTimes(1);
      expect(result.current.directoryDisclosure.expandedByKey.project).toBe(true);
      act(() => result.current.directoryDisclosure.setExpandedByKey({ project: false }));
      await waitFor(() => expect(setNavigationResumeState).toHaveBeenCalledTimes(2));
      expect(setNavigationResumeState.mock.lastCall?.[0].expandedByKey.project).toBe(false);
    } finally { warning.mockRestore(); }
  });

  it.each([
    { identity: "unresolved", checking: true }, { identity: "unresolved", checking: false },
    { identity: "archived", checking: false }, { identity: "deleted", checking: false },
  ] as const)("handles an exact restored selection reported as $identity while checking=$checking", async ({ identity, checking }) => {
    const selection = { backend: "codex" as const, threadId: "saved" };
    const resumeState: NavigationResumeState = { version: 1, selection, expandedByKey: {}, unpinnedExpandedByKey: {}, loadedRowsByQuery: {} };
    Object.defineProperty(window, "__pwragentNavigationPreferences", { configurable: true, value: { browseMode: "inbox", resumeState } });
    const getNavigationSelectedDetail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) => ({
      protocol: 2, ref: request.ref, revision: "current", readiness: "ready", identity,
    }));
    const api: DesktopApi = { getNavigationSelectedDetail,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false, threads: [], directories: [], inboxThreadKeys: [],
        ...(checking ? { providerRefresh: { state: "checking" as const } } : {}),
        launchpadDefaults: { backend: "codex", executionMode: "default" } }) };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    if (checking) expect(result.current.selectedThreadKey).toBe("codex:saved");
    else await waitFor(() => expect(result.current.selectedThreadKey).toBeUndefined());
  });

  it("does not let a late saved-thread response undo a new selection", async () => {
    const saved = { backend: "codex" as const, threadId: "saved" };
    const resumeState: NavigationResumeState = { version: 1, selection: saved,
      expandedByKey: {}, unpinnedExpandedByKey: {}, loadedRowsByQuery: {} };
    Object.defineProperty(window, "__pwragentNavigationPreferences", { configurable: true, value: { resumeState } });
    type Detail = Awaited<ReturnType<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>>;
    let finish!: (detail: Detail) => void;
    const pending = new Promise<Detail>((resolve) => { finish = resolve; });
    const thread: NavigationThreadSummary = { id: "new", source: "codex", title: "New", titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false } };
    const getNavigationSelectedDetail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) => request.ref.threadId === "saved" ? pending
      : { protocol: 2, ref: request.ref, revision: "new", readiness: "ready", identity: "present", thread });
    const setNavigationResumeState = vi.fn(async (_state: NavigationResumeState) => undefined);
    const api: DesktopApi = { getNavigationSelectedDetail, setNavigationResumeState,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false, threads: [thread], directories: [], inboxThreadKeys: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" } }) };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(getNavigationSelectedDetail).toHaveBeenCalled());
    act(() => result.current.selectThread(thread));
    await act(async () => { finish({ protocol: 2, ref: saved, revision: "late", readiness: "ready", identity: "deleted" }); });
    expect(result.current.selectedThreadKey).toBe("codex:new");
    await waitFor(() => expect(setNavigationResumeState.mock.lastCall?.[0].selection).toEqual({ backend: "codex", threadId: "new" }));
  });

  it("keeps dedicated peer windows from reading or overwriting the main session", async () => {
    Object.defineProperty(window, "__pwragentFederationTarget", { configurable: true, value: { scope: "remote", instanceId: "peer" } });
    Object.defineProperty(window, "__pwragentNavigationPreferences", { configurable: true, value: {
      resumeState: { version: 1, selection: { backend: "codex", threadId: "local" },
        expandedByKey: { local: true }, unpinnedExpandedByKey: {}, loadedRowsByQuery: {} },
    } });
    const setNavigationResumeState = vi.fn(async () => undefined);
    const api: DesktopApi = { setNavigationResumeState,
      readPopulation: async () => ({ backend: "all", fetchedAt: 1, unchanged: false, threads: [], directories: [], inboxThreadKeys: [],
        launchpadDefaults: { backend: "codex", executionMode: "default" } }) };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.selectedThreadKey).toBeUndefined();
    expect(result.current.directoryDisclosure.expandedByKey).toEqual({});
    act(() => result.current.directoryDisclosure.setExpandedByKey({ peer: true }));
    expect(setNavigationResumeState).not.toHaveBeenCalled();
  });

  it("initializes browse mode from bridged navigation preferences", async () => {
    Object.defineProperty(window, "__pwragentNavigationPreferences", {
      configurable: true,
      value: { browseMode: "recents" },
    });
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    expect(result.current.browseMode).toBe("recents");
    await waitFor(() => expect(result.current.loaded).toBe(true));
  });

  it("persists browse mode changes through the desktop bridge", async () => {
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const setNavigationBrowseMode = vi.fn(async (request) => request);
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      setNavigationBrowseMode,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => expect(result.current.loaded).toBe(true));

    act(() => {
      result.current.setBrowseMode("directories");
    });

    expect(result.current.browseMode).toBe("directories");
    expect(setNavigationBrowseMode).toHaveBeenCalledWith({
      browseMode: "directories",
    });
  });

  it("persists the lens once when Attention is narrowed, not per scope pick", async () => {
    const snapshot: NavigationSnapshot = {
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex",
        executionMode: "default",
      },
    };
    const setNavigationBrowseMode = vi.fn(async (request) => request);
    const desktopApi: DesktopApi = {
      readPopulation: async () => snapshot,
      onAgentEvent: () => () => undefined,
      setNavigationBrowseMode,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.loaded).toBe(true));
    setNavigationBrowseMode.mockClear();

    await act(async () => {
      result.current.setAttentionScope("review");
    });
    await act(async () => {
      result.current.setAttentionScope("active");
    });
    await act(async () => {
      result.current.setAttentionScope(undefined);
    });

    // The lens is a state.db meta write; only the move onto Attention is one.
    expect(setNavigationBrowseMode).toHaveBeenCalledTimes(1);
    expect(setNavigationBrowseMode).toHaveBeenCalledWith({ browseMode: "attention" });
  });

  it("starts the Pinned group from its bridged state and writes only changes", async () => {
    Object.defineProperty(window, "__pwragentNavigationPreferences", {
      configurable: true,
      value: { browseMode: "recents", pinnedGroupCollapsed: true },
    });
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const setPinnedGroupCollapsed = vi.fn(async (request: { collapsed: boolean }) => request);
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      setPinnedGroupCollapsed,
    };

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    // Closed on the first render: the group never paints open and then shuts.
    expect(result.current.pinnedGroupCollapsed).toBe(true);
    await waitFor(() => expect(result.current.loaded).toBe(true));

    // The state it already has is not a change, so nothing is written.
    act(() => result.current.setPinnedGroupCollapsed(true));
    expect(setPinnedGroupCollapsed).not.toHaveBeenCalled();
    act(() => result.current.setPinnedGroupCollapsed(false));
    act(() => result.current.setPinnedGroupCollapsed(false));
    expect(result.current.pinnedGroupCollapsed).toBe(false);
    expect(setPinnedGroupCollapsed).toHaveBeenCalledExactlyOnceWith({ collapsed: false });
  });

  it("asks for the Pinned group from the bridged pin setting until the settings snapshot answers", async () => {
    Object.defineProperty(window, "__pwragentNavigationPreferences", {
      configurable: true,
      value: { browseMode: "inbox", pinnedThreadsOnTop: false },
    });
    const desktopApi: DesktopApi = {
      readPopulation: vi.fn(async () => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })),
      onAgentEvent: () => () => undefined,
    };

    const { result, rerender } = renderHook(
      ({ pinnedThreadsOnTop }: { pinnedThreadsOnTop?: boolean }) =>
        useThreadNavigation(desktopApi, { pinnedThreadsOnTop }),
      { initialProps: {} },
    );
    // Before the snapshot, the window's hint decides: one plain Inbox page.
    expect(result.current.pinnedThreadsOnTop).toBe(false);
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.pagedNavigation.resources.has("lens-pins")).toBe(false);

    rerender({ pinnedThreadsOnTop: true });
    expect(result.current.pinnedThreadsOnTop).toBe(true);
    await waitFor(() => expect(result.current.pagedNavigation.resources.has("lens-pins")).toBe(true));
  });

  describe("when the owner index holds no threads", () => {
    const emptyPopulation = (overrides: Partial<NavigationSnapshot> = {}): NavigationSnapshot => ({
      backend: "all",
      fetchedAt: 1,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [],
      launchpadDefaults: { backend: "codex", executionMode: "default" },
      ...overrides,
    });

    it("shows Directories and disables the thread lenses without saving the lens", async () => {
      Object.defineProperty(window, "__pwragentNavigationPreferences", {
        configurable: true,
        value: { browseMode: "inbox" },
      });
      const setNavigationBrowseMode = vi.fn(async (request) => request);
      const desktopApi: DesktopApi = {
        readPopulation: vi.fn(async () => emptyPopulation()),
        onAgentEvent: () => () => undefined,
        setNavigationBrowseMode,
      };

      const { result } = renderHook(() => useThreadNavigation(desktopApi));

      await waitFor(() => expect(result.current.browseMode).toBe("directories"));
      expect(result.current.threadLensesEmpty).toBe(true);
      expect(setNavigationBrowseMode).not.toHaveBeenCalled();
    });

    it("keeps the saved lens while providers are still checking", async () => {
      Object.defineProperty(window, "__pwragentNavigationPreferences", {
        configurable: true,
        value: { browseMode: "recents" },
      });
      const desktopApi: DesktopApi = {
        readPopulation: vi.fn(async () => emptyPopulation({ providerRefresh: { state: "checking" } })),
        onAgentEvent: () => () => undefined,
      };

      const { result } = renderHook(() => useThreadNavigation(desktopApi));

      await waitFor(() => expect(result.current.loaded).toBe(true));
      expect(result.current.browseMode).toBe("recents");
      expect(result.current.threadLensesEmpty).toBe(false);
    });

    it("returns to the saved lens once the first thread lands", async () => {
      Object.defineProperty(window, "__pwragentNavigationPreferences", {
        configurable: true,
        value: { browseMode: "recents" },
      });
      const thread: NavigationThreadSummary = {
        id: "first-thread",
        title: "First thread",
        titleSource: "explicit",
        source: "codex",
        linkedDirectories: [],
        inbox: { inInbox: true, reason: "new-thread" },
        updatedAt: 2,
      };
      let population = emptyPopulation();
      const desktopApi: DesktopApi = {
        readPopulation: vi.fn(async () => population),
        onAgentEvent: () => () => undefined,
      };

      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.browseMode).toBe("directories"));

      population = emptyPopulation({ fetchedAt: 2, inboxThreadKeys: ["codex:first-thread"], threads: [thread] });
      await act(async () => {
        await result.current.refresh();
      });

      await waitFor(() => expect(result.current.browseMode).toBe("recents"));
      expect(result.current.threadLensesEmpty).toBe(false);
    });
  });

  it("persists and optimistically applies the Unpinned disclosure", async () => {
    const directory = {
      key: "directory:/Users/me/repos/PwrAgent",
      kind: "directory" as const,
      label: "PwrAgent",
      path: "/Users/me/repos/PwrAgent",
      threadKeys: [],
      needsAttentionCount: 0,
    };
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [directory],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    const setDirectoryThreadsCollapsed: NonNullable<
      DesktopApi["setDirectoryThreadsCollapsed"]
    > = vi.fn(async (request) => ({
      directoryKey: request.directoryKey,
      collapsed: request.collapsed,
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: () => () => undefined,
      setDirectoryThreadsCollapsed,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await result.current.setDirectoryThreadsCollapsed(directory, true);
    });

    expect(setDirectoryThreadsCollapsed).toHaveBeenCalledWith({
      directoryKey: directory.key,
      collapsed: true,
    });
    expect(result.current.directories[0]?.directoryThreadsCollapsed).toBe(true);
  });

  it("keeps a remote viewer's Unpinned disclosure independent of the owner", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    (window as unknown as {
      __pwragentFederationTarget?: unknown;
    }).__pwragentFederationTarget = federationTarget;
    const directory = {
      key: "directory:/Users/remote/repos/PwrAgent",
      kind: "directory" as const,
      label: "PwrAgent",
      path: "/Users/remote/repos/PwrAgent",
      threadKeys: [],
      needsAttentionCount: 0,
      directoryThreadsCollapsed: false,
    };
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      federationTarget,
      unchanged: false,
      inboxThreadKeys: [],
      threads: [],
      directories: [directory],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
    }));
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const setDirectoryThreadsCollapsed: NonNullable<
      DesktopApi["setDirectoryThreadsCollapsed"]
    > = vi.fn(async (request) => ({
      directoryKey: request.directoryKey,
      collapsed: request.collapsed,
    }));
    const desktopApi: DesktopApi = {
      readPopulation,
      onAgentEvent: (handler) => {
        agentEventHandler = handler;
        return () => undefined;
      },
      setDirectoryThreadsCollapsed,
    };
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await result.current.setDirectoryThreadsCollapsed(directory, true);
    });

    expect(setDirectoryThreadsCollapsed).toHaveBeenCalledWith({
      directoryKey: directory.key,
      collapsed: true,
      federationTarget,
    });

    act(() => {
      agentEventHandler?.({
        backend: "codex",
        federationTarget,
        notification: {
          method: "directory/threadsCollapsed/updated",
          params: {
            directoryKey: directory.key,
            collapsed: false,
          },
        },
      });
    });
    expect(result.current.directories[0]?.directoryThreadsCollapsed).toBe(true);

    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.directories[0]?.directoryThreadsCollapsed).toBe(true);
  });

  it("applies a PR status update that changes only its labels, keeping the thread's own intent", async () => {
    // A label can make a PR hands-off, so the card and panel must see it.
    const buildPr = (overrides: Record<string, unknown>) => ({
      number: 4127,
      provider: "github" as const,
      org: "canvas-org",
      repo: "canvas",
      title: "Fix the stroke cache",
      url: "https://github.com/canvas-org/canvas/pull/4127",
      state: "open" as const,
      lifecycleState: "open" as const,
      ...overrides,
    });
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const desktopApi = {
      readPopulation: vi.fn(async () => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        directories: [],
        launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
        threads: [{
          id: "thread-labels",
          title: "Stroke cache",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
          prs: [buildPr({ labels: ["bug"], autoFixOff: true })],
        }],
      })),
      onAgentEvent: (callback: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]) => {
        agentEventHandler = callback;
        return () => {
          agentEventHandler = undefined;
        };
      },
    } as unknown as DesktopApi;

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.threads).toHaveLength(1);
    });

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        notification: {
          method: "pullRequest/status/updated",
          params: {
            prKey: "github/canvas-org/canvas#4127",
            pr: buildPr({ labels: ["bug", "takeover:in-progress"] }),
          },
        },
      } as never);
    });

    await waitFor(() => {
      expect(result.current.threads[0]?.prs?.[0]?.labels).toEqual(["bug", "takeover:in-progress"]);
    });
    expect(result.current.threads[0]?.prs?.[0]?.autoFixOff).toBe(true);
  });

  it("publishes a complete empty PR list for a row whose page omitted attachments", async () => {
    const listeners = new Set<(event: AgentEvent) => void>();
    const api: DesktopApi = {
      readPopulation: vi.fn(async (): Promise<NavigationSnapshot> => ({
        backend: "all", fetchedAt: Date.now(), unchanged: false, inboxThreadKeys: [], directories: [],
        threads: [{ id: "thread-without-preview", title: "Thread", titleSource: "explicit", source: "codex",
          linkedDirectories: [], inbox: { inInbox: true } }],
        launchpadDefaults: { backend: "codex", executionMode: "default" },
      })),
      onAgentEvent: (listener) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
    const { result } = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(result.current.threads).toHaveLength(1));
    expect(result.current.threads[0]?.prs).toBeUndefined();
    act(() => {
      for (const listener of listeners) listener({ backend: "codex", notification: {
        method: "thread/pullRequests/updated", params: { threadId: "thread-without-preview", prs: [] },
      } });
    });
    expect(result.current.threads[0]?.prs).toEqual([]);
  });

  it("applies a peer's PR events to its pinned rows without touching local threads", async () => {
    // A pinned remote row is the only place a peer's PR chip is shown,
    // and the main window has no federation target, so these events do
    // not match its window target. They still have to land — scoped to
    // the peer that sent them.
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    const buildPr = (overrides: Record<string, unknown>) => ({
      number: 1270,
      provider: "github" as const,
      org: "pwrdrvr",
      repo: "PwrAgent",
      title: "canonical PR status",
      url: "https://github.com/pwrdrvr/PwrAgent/pull/1270",
      state: "open" as const,
      lifecycleState: "open" as const,
      ...overrides,
    });
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    // Both threads deliberately share an id: only the federation origin
    // distinguishes them.
    let remotePrs = [buildPr({})];
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
      threads: [
        {
          id: "shared-thread-id",
          title: "Local thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
          prs: [buildPr({ number: 999, url: "https://github.com/pwrdrvr/PwrAgent/pull/999" })],
        },
        {
          id: "shared-thread-id",
          title: "Pinned remote thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
          federation: {
            instanceLabel: "Remote Mac",
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "shared-thread-id",
            },
          },
          prs: remotePrs,
        },
      ],
    }));
    const desktopApi = {
      readPopulation,
      onAgentEvent: (
        callback: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0],
      ) => {
        agentEventHandler = callback;
        return () => {
          agentEventHandler = undefined;
        };
      },
    } as unknown as DesktopApi;

    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.threads).toHaveLength(2);
    });

    await act(async () => {
      remotePrs = [buildPr({ state: "merged", lifecycleState: "merged" })];
      agentEventHandler?.({
        backend: "codex",
        federationTarget,
        notification: {
          method: "pullRequest/status/updated",
          params: {
            prKey: "github/pwrdrvr/pwragent#1270",
            pr: buildPr({ state: "merged", lifecycleState: "merged" }),
          },
        },
      } as never);
    });

    await waitFor(() => {
      expect(result.current.threads[1]?.prs?.[0]?.lifecycleState).toBe("merged");
    });
    // The local thread carries a different PR and is untouched.
    expect(result.current.threads[0]?.prs?.[0]?.number).toBe(999);

    // A peer's attachment-list event must not rewrite the local thread
    // that shares its id.
    await act(async () => {
      remotePrs = [buildPr({ number: 4242 })];
      agentEventHandler?.({
        backend: "codex",
        federationTarget,
        notification: {
          method: "thread/pullRequests/updated",
          params: {
            threadId: "shared-thread-id",
            prs: [buildPr({ number: 4242 })],
          },
        },
      } as never);
    });

    await waitFor(() => {
      expect(result.current.threads[1]?.prs?.[0]?.number).toBe(4242);
    });
    expect(result.current.threads[0]?.prs?.[0]?.number).toBe(999);
  });

  it("applies a peer's reaction event only to its pinned row", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
      threads: [
        {
          id: "shared-thread-id",
          title: "Local thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
          reactions: ["🏠"],
        },
        {
          id: "shared-thread-id",
          title: "Pinned remote thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: true },
          reactions: ["✋"],
          federation: {
            instanceLabel: "Remote Mac",
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "shared-thread-id",
            },
          },
        },
      ],
    }));
    const desktopApi = {
      readPopulation,
      onAgentEvent: (
        callback: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0],
      ) => {
        agentEventHandler = callback;
        return () => {
          agentEventHandler = undefined;
        };
      },
    } as unknown as DesktopApi;
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => {
      expect(result.current.threads).toHaveLength(2);
    });

    await act(async () => {
      agentEventHandler?.({
        backend: "codex",
        federationTarget,
        notification: {
          method: "thread/reactions/updated",
          params: {
            threadId: "shared-thread-id",
            reactions: ["✋", "👀"],
          },
        },
      } as never);
    });

    expect(result.current.threads[0]?.reactions).toEqual(["🏠"]);
    expect(result.current.threads[1]?.reactions).toEqual(["✋", "👀"]);
  });

  it("refreshes pinned remote summaries when a peer turn completes", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    let updatedAt = 1_000;
    const readPopulation = vi.fn(async () => ({
      backend: "all" as const,
      fetchedAt: Date.now(),
      unchanged: false,
      inboxThreadKeys: [],
      directories: [],
      launchpadDefaults: {
        backend: "codex" as const,
        executionMode: "default" as const,
      },
      threads: [
        {
          id: "remote-thread",
          title: "Pinned remote thread",
          titleSource: "explicit" as const,
          source: "codex" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          updatedAt,
          federation: {
            instanceLabel: "Remote Mac",
            ref: {
              backend: "codex" as const,
              target: federationTarget,
              threadId: "remote-thread",
            },
          },
        },
      ],
    }));
    const desktopApi = {
      readPopulation,
      onAgentEvent: (
        callback: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0],
      ) => {
        agentEventHandler = callback;
        return () => {
          agentEventHandler = undefined;
        };
      },
    } as unknown as DesktopApi;
    const { result } = renderHook(() => useThreadNavigation(desktopApi));

    await waitFor(() => {
      expect(result.current.threads[0]?.updatedAt).toBe(1_000);
    });

    updatedAt = 2_000;
    act(() => {
      agentEventHandler?.({
        backend: "codex",
        federationTarget,
        notification: {
          method: "turn/completed",
          params: {
            threadId: "remote-thread",
            turnId: "remote-turn",
            turn: {
              id: "remote-turn",
              status: "completed",
              output: [{ type: "text", text: "Remote final answer." }],
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(readPopulation).toHaveBeenCalledTimes(2);
      expect(result.current.threads[0]?.updatedAt).toBe(2_000);
    });
  });

  it("applies remote relationship events only to mounted rows from that peer", async () => {
    const federationTarget = {
      scope: "remote" as const,
      instanceId: "remote-instance",
    };
    let agentEventHandler:
      | Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]
      | undefined;
    const localParent: NavigationThreadSummary = {
      id: "shared-parent",
      title: "Local parent",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [],
      inbox: { inInbox: false },
      subthreadOrder: ["local-child"],
      subthreadsCollapsed: false,
    };
    const remoteParent: NavigationThreadSummary = {
      ...localParent,
      title: "Remote parent",
      federation: {
        capabilities: ["thread_navigation", "thread_grouping"],
        instanceLabel: "Remote Mac",
        ref: {
          backend: "codex",
          target: federationTarget,
          threadId: localParent.id,
        },
      },
    };
    const localChild: NavigationThreadSummary = {
      ...localParent,
      id: "shared-child",
      title: "Local child",
      subthreadOrder: undefined,
      subthreadsCollapsed: undefined,
    };
    const remoteChild: NavigationThreadSummary = {
      ...localChild,
      title: "Remote child",
      federation: {
        capabilities: ["thread_navigation", "thread_grouping"],
        instanceLabel: "Remote Mac",
        ref: {
          backend: "codex",
          target: federationTarget,
          threadId: localChild.id,
        },
      },
    };
    const desktopApi = {
      readPopulation: vi.fn(async () => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [localParent, remoteParent, localChild, remoteChild],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })),
      onAgentEvent: (
        callback: Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0],
      ) => {
        agentEventHandler = callback;
        return () => {
          agentEventHandler = undefined;
        };
      },
    } as unknown as DesktopApi;
    const { result } = renderHook(() => useThreadNavigation(desktopApi));
    await waitFor(() => expect(result.current.threads).toHaveLength(4));

    act(() => {
      remoteParent.subthreadOrder = ["remote-child"];
      remoteParent.subthreadsCollapsed = true;
      remoteChild.parentThreadId = "shared-parent";
      remoteChild.parentThreadBackend = "codex";
      agentEventHandler?.({
        backend: "codex",
        federationTarget,
        notification: {
          method: "thread/subthreadOrder/updated",
          params: {
            parentThreadId: "shared-parent",
            threadIds: ["remote-child"],
          },
        },
      } as never);
      agentEventHandler?.({
        backend: "codex",
        federationTarget,
        notification: {
          method: "thread/subthreadsCollapsed/updated",
          params: {
            parentThreadId: "shared-parent",
            collapsed: true,
          },
        },
      } as never);
      agentEventHandler?.({
        backend: "codex",
        federationTarget,
        notification: {
          method: "thread/parent/set",
          params: {
            threadId: "shared-child",
            parentThreadId: "shared-parent",
            parentThreadBackend: "codex",
          },
        },
      } as never);
    });

    const localRows = result.current.threads.filter((thread) => !thread.federation);
    const remoteRows = result.current.threads.filter((thread) => thread.federation);
    expect(localRows.find((thread) => thread.id === "shared-parent")).toMatchObject({
      subthreadsCollapsed: false,
    });
    expect(localRows.find((thread) => thread.id === "shared-parent")?.subthreadOrder).toBeUndefined();
    expect(localRows.find((thread) => thread.id === "shared-child")?.parentThreadId).toBeUndefined();
    expect(remoteRows.find((thread) => thread.id === "shared-parent")).toMatchObject({
      subthreadsCollapsed: true,
    });
    expect(remoteRows.find((thread) => thread.id === "shared-parent")?.subthreadOrder).toBeUndefined();
    expect(remoteRows.find((thread) => thread.id === "shared-child"))
      .toMatchObject({
        parentThreadId: "shared-parent",
        parentThreadBackend: "codex",
      });
    act(() => result.current.selectThread(localRows.find((thread) => thread.id === "shared-parent")!));
    await waitFor(() => expect(result.current.selectedThread?.subthreadOrder).toEqual(["local-child"]));
    act(() => result.current.selectThread(remoteRows.find((thread) => thread.id === "shared-parent")!));
    await waitFor(() => expect(result.current.selectedThread?.subthreadOrder).toEqual(["remote-child"]));

  });

  describe("pickAndRegisterDirectory (issue #223)", () => {
    const launchpadDefaults = {
      backend: "codex" as const,
      executionMode: "default" as const,
    };

    function buildSnapshot(
      directories: NavigationSnapshot["directories"] = [],
    ): NavigationSnapshot {
      return {
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [],
        directories,
        launchpadDefaults,
      };
    }

    function buildPickedLaunchpad(
      patch: Partial<NavigationLaunchpadDraft> = {},
    ): NavigationLaunchpadDraft {
      return {
        directoryKey: "directory:/Users/me/repos/PwrAgent",
        directoryKind: "directory" as const,
        directoryLabel: "PwrAgent",
        directoryPath: "/Users/me/repos/PwrAgent",
        backend: "codex" as const,
        executionMode: "default" as const,
        prompt: "",
        workMode: "local" as const,
        createdAt: 1,
        updatedAt: 1,
        ...patch,
      };
    }

    function buildBaseDesktopApi(
      overrides: Partial<DesktopApi> = {},
    ): DesktopApi {
      return {
        readPopulation: vi.fn(async () => buildSnapshot()),
        onAgentEvent: () => () => undefined,
        ...overrides,
      };
    }

    function renderPickerWithNotices(desktopApi: DesktopApi) {
      const onShowNotice = vi.fn();
      const { result } = renderHook(() => {
        const navigation = useThreadNavigation(desktopApi);
        useComposerProjectFolders({ directory: navigation.selectedDirectory,
          launchpad: navigation.selectedDirectory?.launchpad, onShowNotice }, true);
        return navigation;
      });
      return { result, onShowNotice };
    }

    it("keeps newly registered directories sorted by label", async () => {
      const pickDirectoryFromDisk = vi.fn(async () => ({
        canceled: false as const,
        path: "/Users/me/repos/kube-manifests",
      }));
      const registerDirectoryFromDisk = vi.fn(async () => ({
        ok: true as const,
        directoryPath: "/Users/me/repos/kube-manifests",
        directoryKey: "directory:/Users/me/repos/kube-manifests",
        directoryLabel: "kube-manifests",
        currentBranch: "main",
        launchpad: {
          directoryKey: "directory:/Users/me/repos/kube-manifests",
          directoryKind: "directory" as const,
          directoryLabel: "kube-manifests",
          directoryPath: "/Users/me/repos/kube-manifests",
          backend: "codex" as const,
          executionMode: "default" as const,
          prompt: "",
          workMode: "local" as const,
          createdAt: 1,
          updatedAt: 1,
        },
        defaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      }));
      const readPopulation = vi.fn(async () => ({
        backend: "all" as const,
        fetchedAt: Date.now(),
        unchanged: false,
        inboxThreadKeys: [],
        threads: [],
        directories: [
          {
            key: "directory:/Users/me/repos/web-app",
            kind: "directory" as const,
            label: "web-app",
            path: "/Users/me/repos/web-app",
            threadKeys: [],
            needsAttentionCount: 0,
          },
          {
            key: "directory:/Users/me/repos/infra",
            kind: "directory" as const,
            label: "infra",
            path: "/Users/me/repos/infra",
            threadKeys: [],
            needsAttentionCount: 0,
          },
        ],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      }));

      const desktopApi = buildBaseDesktopApi({
        readPopulation,
        pickDirectoryFromDisk,
        registerDirectoryFromDisk,
      });

      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));

      await act(async () => {
        await result.current.pickAndRegisterDirectory();
      });

      expect(result.current.directories.map((directory) => directory.label)).toEqual([
        "infra",
        "kube-manifests",
        "web-app",
      ]);
      expect(result.current.selectedItemKey).toBe(
        "launchpad:directory:/Users/me/repos/kube-manifests",
      );
    });

    it("seeds the launchpad and focuses it on a successful pick", async () => {
      const pickDirectoryFromDisk = vi.fn(async () => ({
        canceled: false as const,
        path: "/Users/me/repos/PwrAgent",
      }));
      const registerDirectoryFromDisk = vi.fn(async () => ({
        ok: true as const,
        directoryPath: "/Users/me/repos/PwrAgent",
        directoryKey: "directory:/Users/me/repos/PwrAgent",
        directoryLabel: "PwrAgent",
        currentBranch: "main",
        launchpad: {
          directoryKey: "directory:/Users/me/repos/PwrAgent",
          directoryKind: "directory" as const,
          directoryLabel: "PwrAgent",
          directoryPath: "/Users/me/repos/PwrAgent",
          backend: "codex" as const,
          executionMode: "default" as const,
          prompt: "",
          workMode: "local" as const,
          createdAt: 1,
          updatedAt: 1,
        },
        defaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      }));

      const desktopApi = buildBaseDesktopApi({
        pickDirectoryFromDisk,
        registerDirectoryFromDisk,
      });

      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));

      await act(async () => {
        await result.current.pickAndRegisterDirectory();
      });

      expect(pickDirectoryFromDisk).toHaveBeenCalledOnce();
      expect(registerDirectoryFromDisk).toHaveBeenCalledExactlyOnceWith({
        path: "/Users/me/repos/PwrAgent",
        preferredBackend: undefined,
      });
      expect(result.current.pickDirectoryError).toBeUndefined();
      expect(result.current.pickingDirectory).toBe(false);
      expect(result.current.selectedItemKey).toBe(
        "launchpad:directory:/Users/me/repos/PwrAgent",
      );
    });

    it("force-refreshes git status for a newly picked directory", async () => {
      const launchpad = buildPickedLaunchpad();
      const pickDirectoryFromDisk = vi.fn(async () => ({
        canceled: false as const,
        path: "/Users/me/repos/PwrAgent",
      }));
      const registerDirectoryFromDisk = vi.fn(async () => ({
        ok: true as const,
        directoryPath: "/Users/me/repos/PwrAgent",
        directoryKey: launchpad.directoryKey,
        directoryLabel: "PwrAgent",
        currentBranch: "main",
        launchpad,
        defaults: launchpadDefaults,
      }));
      const readPopulation = vi
        .fn()
        .mockResolvedValueOnce(buildSnapshot())
        .mockResolvedValueOnce(
          buildSnapshot([
            {
              key: launchpad.directoryKey,
              kind: "directory" as const,
              label: "PwrAgent",
              path: "/Users/me/repos/PwrAgent",
              threadKeys: [],
              needsAttentionCount: 0,
              launchpad,
            },
          ]),
        );
      const refreshDirectoryGitStatuses = vi.fn(async () => ({
        scheduledCount: 1,
      }));
      const desktopApi = buildBaseDesktopApi({
        readPopulation,
        pickDirectoryFromDisk,
        registerDirectoryFromDisk,
        refreshDirectoryGitStatuses,
      });

      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));

      await act(async () => {
        await result.current.pickAndRegisterDirectory();
      });

      expect(refreshDirectoryGitStatuses).toHaveBeenCalledExactlyOnceWith({
        directoryKeys: [launchpad.directoryKey],
        force: true,
      });
    });

    it.each([true, false])("clears a missing status after registration (status returned: %s)", async (statusReturned) => {
      const launchpad = buildPickedLaunchpad();
      const stale = {
        key: launchpad.directoryKey,
        kind: "directory" as const,
        label: launchpad.directoryLabel,
        path: launchpad.directoryPath,
        threadKeys: [],
        needsAttentionCount: 0,
        gitStatus: { syncState: "status-unavailable" as const, directoryMissing: true },
      };
      const fresh = { syncState: "untracked" as const, currentBranch: "main" };
      const desktopApi = buildBaseDesktopApi({
        readPopulation: vi.fn()
          .mockResolvedValueOnce(buildSnapshot([stale]))
          .mockResolvedValue(buildSnapshot([{ ...stale, gitStatus: fresh }])),
        pickDirectoryFromDisk: vi.fn(async () => ({ canceled: false as const, path: launchpad.directoryPath! })),
        registerDirectoryFromDisk: vi.fn(async () => ({
          ok: true as const,
          directoryPath: launchpad.directoryPath!,
          directoryKey: launchpad.directoryKey,
          directoryLabel: launchpad.directoryLabel,
          launchpad,
          defaults: launchpadDefaults,
          ...(statusReturned ? { gitStatus: fresh } : {}),
        })),
      });
      const { result, onShowNotice } = renderPickerWithNotices(desktopApi);
      await waitFor(() => expect(result.current.loading).toBe(false));
      await act(async () => { await result.current.pickAndRegisterDirectory(); });
      expect(onShowNotice).not.toHaveBeenCalled();
      expect(result.current.selectedDirectory?.gitStatus).toEqual(fresh);
    });

    it("shows the registration status while the navigation refresh is pending", async () => {
      const launchpad = buildPickedLaunchpad();
      const missing = {
        key: launchpad.directoryKey,
        kind: "directory" as const,
        label: launchpad.directoryLabel,
        path: launchpad.directoryPath,
        threadKeys: [],
        needsAttentionCount: 0,
        gitStatus: { syncState: "status-unavailable" as const, directoryMissing: true },
      };
      const fresh = { syncState: "untracked" as const, currentBranch: "main" };
      const refreshSnapshot = createDeferred<NavigationSnapshot>();
      const listeners = new Set<Parameters<NonNullable<DesktopApi["onAgentEvent"]>>[0]>();
      const desktopApi = buildBaseDesktopApi({
        onAgentEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        readPopulation: vi.fn().mockResolvedValueOnce(buildSnapshot([missing]))
          .mockReturnValue(refreshSnapshot.promise),
        pickDirectoryFromDisk: vi.fn(async () => ({ canceled: false as const, path: launchpad.directoryPath! })),
        registerDirectoryFromDisk: vi.fn(async () => ({
          ok: true as const,
          directoryPath: launchpad.directoryPath!,
          directoryKey: launchpad.directoryKey,
          directoryLabel: launchpad.directoryLabel,
          launchpad,
          defaults: launchpadDefaults,
          gitStatus: fresh,
        })),
      });
      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));
      let picked: Promise<string | undefined> | undefined;
      act(() => { picked = result.current.pickAndRegisterDirectory(); });
      await waitFor(() => expect(result.current.selectedDirectory?.gitStatus).toEqual(fresh));
      const laterStatus = { syncState: "untracked" as const, currentBranch: "feature" };
      act(() => {
        for (const listener of listeners) {
          listener({
            backend: "codex",
            notification: {
              method: "navigation/directoryGitStatus/updated",
              params: { directoryKey: launchpad.directoryKey, gitStatus: laterStatus, fetchedAt: Date.now() },
            },
          });
        }
      });
      await waitFor(() => expect(result.current.selectedDirectory?.gitStatus).toEqual(laterStatus));
      await act(async () => {
        refreshSnapshot.resolve(buildSnapshot([{ ...missing, gitStatus: fresh }]));
        await picked;
      });
      expect(result.current.selectedDirectory?.gitStatus).toEqual(laterStatus);
    });

    it("lets a later launchpad read report a real deletion without an intervening matching page", async () => {
      const launchpad = buildPickedLaunchpad();
      const healthy = { currentBranch: "main", branches: ["main", "feature"], syncState: "untracked" as const };
      const missing = { syncState: "status-unavailable" as const, directoryMissing: true };
      const summary = { currentBranch: "main", syncState: "untracked" as const };
      const row = { key: launchpad.directoryKey, kind: "directory" as const, label: launchpad.directoryLabel,
        path: launchpad.directoryPath, threadKeys: [], needsAttentionCount: 0 };
      let deleted = false;
      let cacheTime = 10;
      const desktopApi = buildBaseDesktopApi({
        getNavigationQueryPage: async (request) => navigationQueryFixture(request, buildSnapshot([
          { ...row, gitStatus: summary, gitStatusFetchedAt: cacheTime },
          { ...row, key: "directory:/other", label: "Other", path: "/other", latestUpdatedAt: deleted ? cacheTime : 0 },
        ])),
        getNavigationLaunchpadConfig: async ({ directoryKey }) => ({ protocol: 2, directoryKey, revision: String(deleted),
          defaults: launchpadDefaults, directoryGitStatus: deleted ? missing : summary, gitStatusFetchedAt: deleted ? 20 : 10 }),
        pickDirectoryFromDisk: async () => ({ canceled: false, path: launchpad.directoryPath! }),
        registerDirectoryFromDisk: async () => ({ ok: true, directoryPath: launchpad.directoryPath!,
          directoryKey: launchpad.directoryKey, directoryLabel: launchpad.directoryLabel,
          launchpad, defaults: launchpadDefaults, gitStatus: healthy }),
      });
      const { result, onShowNotice } = renderPickerWithNotices(desktopApi);
      await waitFor(() => expect(result.current.loading).toBe(false));
      await act(async () => { await result.current.pickAndRegisterDirectory(); });
      expect(result.current.selectedDirectory?.gitStatus).toEqual(healthy);
      expect(onShowNotice).not.toHaveBeenCalled();
      deleted = true;
      await act(() => result.current.refreshSelectedLaunchpadConfiguration());
      expect(result.current.selectedDirectory?.gitStatus).toEqual(missing);
      // The index re-read is newer, but its cached Git sample still predates the deletion.
      await act(() => result.current.pagedNavigation.refresh());
      expect(result.current.directories.find((item) => item.key === "directory:/other")?.latestUpdatedAt).toBe(10);
      expect(result.current.selectedDirectory?.gitStatus).toEqual(missing);
      expect(onShowNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "Folder not found" }));
      cacheTime = 30;
      // A full refresh can start the cached read first but receive a newer
      // sample than the configuration call. The sample time still wins.
      await act(() => result.current.refresh());
      expect(result.current.directories.find((item) => item.key === "directory:/other")?.latestUpdatedAt).toBe(30);
      expect(result.current.selectedDirectory?.gitStatus).toEqual(summary);
    });

    it("visits checkout aliases once per projection when many picked folders have detailed status", async () => {
      const size = 32;
      const picks = 8;
      let aliasReads = 0;
      let serializations = 0;
      let branchReads = 0;
      const inventories = new Map<string, string[]>();
      let revision = 0;
      let index = 0;
      const folders = Array.from({ length: size }, (_, i) => {
        const path = `/repos/folder-${i}`;
        const aliases = [path];
        Object.defineProperty(aliases, 0, { get: () => { aliasReads++; return path; } });
        return { key: `directory:${path}`, kind: "directory" as const, label: `folder-${i}`, path,
          threadKeys: [], needsAttentionCount: 0, checkoutPaths: aliases, gitStatus: { currentBranch: "main" } };
      });
      const desktopApi = buildBaseDesktopApi({
        readPopulation: async () => buildSnapshot(folders.map((row, i) => ({ ...row, latestUpdatedAt: i === picks ? revision : 0 }))),
        pickDirectoryFromDisk: async () => ({ canceled: false, path: folders[index]!.path }),
        registerDirectoryFromDisk: async () => {
          const row = folders[index++]!;
          const launchpad = buildPickedLaunchpad({ directoryKey: row.key, directoryLabel: row.label, directoryPath: row.path });
          const gitStatus = { currentBranch: "main", branches: ["main", "feature"] };
          Object.defineProperty(gitStatus.branches, "toJSON", { value: () => { serializations++; return gitStatus.branches; } });
          Object.defineProperty(gitStatus.branches, 1, { get: () => { branchReads++; return "feature"; } });
          inventories.set(row.key, gitStatus.branches);
          return { ok: true, directoryPath: row.path, directoryKey: row.key, directoryLabel: row.label,
            launchpad, defaults: launchpadDefaults, gitStatus };
        },
      });
      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.directories).toHaveLength(size));
      for (let pick = 0; pick < picks; pick++) {
        await act(async () => { await result.current.pickAndRegisterDirectory(); });
      }
      function verifyInventories() {
        expect(inventories.size).toBe(picks);
        for (const [key, branches] of inventories) {
          expect(result.current.directories.find((row) => row.key === key)?.gitStatus?.branches).toBe(branches);
        }
      }
      verifyInventories();
      aliasReads = serializations = branchReads = 0;
      revision++;
      await act(() => result.current.refresh());
      expect(result.current.directories.find((row) => row.key === folders[picks]!.key)?.latestUpdatedAt).toBe(revision);
      expect(aliasReads).toBeLessThanOrEqual(size * 3);
      expect.soft(serializations).toBe(0);
      expect(branchReads).toBe(0);
      verifyInventories();
    });

    it("keeps the validated status through stale configuration and respects a newer selection", async () => {
      const launchpad = buildPickedLaunchpad();
      const healthy = { currentBranch: "main", syncState: "untracked" as const };
      const missing = { syncState: "status-unavailable" as const, directoryMissing: true };
      const other = { key: "directory:/other", kind: "directory" as const, label: "other",
        path: "/other", threadKeys: [], needsAttentionCount: 0 };
      const page = buildSnapshot([other, { ...other, key: launchpad.directoryKey, path: launchpad.directoryPath,
        label: launchpad.directoryLabel, gitStatus: missing }]);
      const refresh = createDeferred<NavigationSnapshot>();
      const desktopApi = buildBaseDesktopApi({
        readPopulation: vi.fn().mockResolvedValueOnce(page).mockReturnValue(refresh.promise),
        getNavigationLaunchpadConfig: async ({ directoryKey }) => ({ protocol: 2, directoryKey, revision: "old",
          defaults: launchpadDefaults, directoryGitStatus: missing }),
        pickDirectoryFromDisk: async () => ({ canceled: false, path: launchpad.directoryPath! }),
        registerDirectoryFromDisk: async () => ({ ok: true, directoryPath: launchpad.directoryPath!,
          directoryKey: launchpad.directoryKey, directoryLabel: launchpad.directoryLabel,
          launchpad, defaults: launchpadDefaults, gitStatus: healthy }),
      });
      const { result, onShowNotice } = renderPickerWithNotices(desktopApi);
      await waitFor(() => expect(result.current.loading).toBe(false));
      let pick: Promise<string | undefined> | undefined;
      await act(async () => { pick = result.current.pickAndRegisterDirectory(); });
      expect(result.current.selectedDirectory?.gitStatus).toEqual(healthy);
      expect(onShowNotice).not.toHaveBeenCalled();
      act(() => result.current.selectDirectoryLaunchpad(other.key));
      await act(async () => { refresh.resolve(page); await pick; });
      expect(result.current.selectedItemKey).toBe(`launchpad:${other.key}`);
      expect(result.current.directories.find((row) => row.key === launchpad.directoryKey)?.gitStatus).toEqual(healthy);
    });

    it("keeps a history launchpad's inventory when its index row arrives after configuration", async () => {
      const launchpad = buildPickedLaunchpad();
      const detailed = { currentBranch: "main", branches: ["main", "feature"] };
      let indexed = false;
      const other = { key: "directory:/other", kind: "directory" as const, label: "Other",
        path: "/other", threadKeys: [], needsAttentionCount: 0 };
      const desktopApi = buildBaseDesktopApi({
        getNavigationQueryPage: async (request) => navigationQueryFixture(request, buildSnapshot(indexed ? [other, {
          key: launchpad.directoryKey, kind: "directory", path: launchpad.directoryPath,
          label: launchpad.directoryLabel, threadKeys: [], needsAttentionCount: 0, gitStatus: { currentBranch: "main" },
        }] : [other])),
        getNavigationLaunchpadConfig: async ({ directoryKey }) => ({ protocol: 2, directoryKey, revision: "config",
          defaults: launchpadDefaults, launchpad: directoryKey ? launchpad : undefined, directoryGitStatus: detailed }),
      });
      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.directories).toHaveLength(1));
      act(() => result.current.selectDirectoryLaunchpad(launchpad.directoryKey));
      await waitFor(() => expect(result.current.selectedDirectory?.gitStatus).toEqual(detailed));
      expect(result.current.directories).toHaveLength(1);
      indexed = true;
      await act(() => result.current.pagedNavigation.refresh());
      expect(result.current.directories.find((item) => item.key === launchpad.directoryKey)?.gitStatus).toEqual(detailed);
      expect(result.current.selectedDirectory?.gitStatus).toEqual(detailed);
    });

    it.each([
      { picker: "pickAndRegisterDirectory", indexed: true, eventAt: 11 },
      { picker: "pickAndRegisterDirectory", indexed: false, eventAt: 11 },
      { picker: "pickDirectoryForReference", indexed: true, eventAt: 11 },
      { picker: "pickDirectoryForReference", indexed: false, eventAt: 11 },
      { picker: "pickDirectoryForReference", indexed: false, eventAt: 9 },
    ] as const)("uses the newest owner sample before $picker replies (indexed=$indexed, event=$eventAt)", async ({
      picker, indexed, eventAt,
    }) => {
      const launchpad = buildPickedLaunchpad();
      const row = { key: launchpad.directoryKey, kind: "directory" as const, label: launchpad.directoryLabel,
        path: launchpad.directoryPath, threadKeys: [], needsAttentionCount: 0 };
      const registered = { currentBranch: "main", branches: ["main"] };
      const live = { currentBranch: "topic", branches: ["main", "topic"] };
      const release = createDeferred<void>();
      const listeners = new Set<(event: AgentEvent) => void>();
      const register = vi.fn(async () => {
        await release.promise;
        return { ok: true as const, directoryPath: launchpad.directoryPath!, directoryKey: row.key,
          directoryLabel: row.label, launchpad, defaults: launchpadDefaults, gitStatus: registered, gitStatusFetchedAt: 10 };
      });
      const desktopApi = buildBaseDesktopApi({
        readPopulation: async () => buildSnapshot(indexed ? [row] : []),
        onAgentEvent: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        pickDirectoryFromDisk: async () => ({ canceled: false, path: launchpad.directoryPath! }),
        registerDirectoryFromDisk: register,
      });
      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));
      let pick: Promise<unknown> | undefined;
      await act(async () => { pick = result.current[picker](); });
      expect(register).toHaveBeenCalledOnce();
      act(() => {
        for (const listener of listeners) listener({ backend: "codex",
          notification: { method: "navigation/directoryGitStatus/updated",
            params: { directoryKey: row.key, gitStatus: live, fetchedAt: eventAt } } });
      });
      await act(async () => { release.resolve(); await pick; });
      expect(result.current.directories.find((item) => item.key === row.key)?.gitStatus)
        .toEqual(eventAt > 10 ? live : registered);
    });

    it("does not overwrite launchpad edits when the picker refresh is stale", async () => {
      const launchpad = buildPickedLaunchpad();
      const refreshSnapshot = createDeferred<NavigationSnapshot>();
      const pickDirectoryFromDisk = vi.fn(async () => ({
        canceled: false as const,
        path: "/Users/me/repos/PwrAgent",
      }));
      const registerDirectoryFromDisk = vi.fn(async () => ({
        ok: true as const,
        directoryPath: "/Users/me/repos/PwrAgent",
        directoryKey: launchpad.directoryKey,
        directoryLabel: "PwrAgent",
        currentBranch: "main",
        launchpad,
        defaults: launchpadDefaults,
      }));
      const readPopulation = vi
        .fn()
        .mockResolvedValueOnce(buildSnapshot())
        .mockReturnValueOnce(refreshSnapshot.promise);
      const updateDirectoryLaunchpad = vi.fn(async () => ({
        launchpad: buildPickedLaunchpad({
          prompt: "Edited before refresh completes",
          updatedAt: 2,
        }),
        defaults: launchpadDefaults,
      }));
      const desktopApi = buildBaseDesktopApi({
        readPopulation,
        pickDirectoryFromDisk,
        registerDirectoryFromDisk,
        refreshDirectoryGitStatuses: vi.fn(async () => ({ scheduledCount: 1 })),
        updateDirectoryLaunchpad,
      });

      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));

      let pick!: ReturnType<typeof result.current.pickAndRegisterDirectory>;
      act(() => {
        pick = result.current.pickAndRegisterDirectory();
      });

      await waitFor(() => {
        expect(result.current.selectedLaunchpad?.directoryKey).toBe(
          launchpad.directoryKey,
        );
      });

      await act(async () => {
        await result.current.updateDirectoryLaunchpad(launchpad.directoryKey, {
          prompt: "Edited before refresh completes",
        });
      });

      await waitFor(() => {
        expect(result.current.selectedLaunchpad?.prompt).toBe(
          "Edited before refresh completes",
        );
      });

      await act(async () => {
        refreshSnapshot.resolve(buildSnapshot());
        await pick;
      });

      expect(result.current.selectedLaunchpad?.prompt).toBe(
        "Edited before refresh completes",
      );
    });

    it("is silent when the user cancels the OS dialog", async () => {
      const pickDirectoryFromDisk = vi.fn(async () => ({
        canceled: true as const,
      }));
      const registerDirectoryFromDisk = vi.fn();
      const desktopApi = buildBaseDesktopApi({
        pickDirectoryFromDisk,
        registerDirectoryFromDisk,
      });

      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));

      await act(async () => {
        await result.current.pickAndRegisterDirectory();
      });

      expect(registerDirectoryFromDisk).not.toHaveBeenCalled();
      expect(result.current.pickDirectoryError).toBeUndefined();
    });

    it("surfaces an inline error when the chosen path is a file", async () => {
      const pickDirectoryFromDisk = vi.fn(async () => ({
        canceled: false as const,
        path: "/tmp/file.txt",
      }));
      const registerDirectoryFromDisk = vi.fn(async () => ({
        ok: false as const,
        reason: "not-a-directory" as const,
        message: "/tmp/file.txt is not a folder.",
      }));
      const desktopApi = buildBaseDesktopApi({
        pickDirectoryFromDisk,
        registerDirectoryFromDisk,
      });

      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));

      await act(async () => {
        await result.current.pickAndRegisterDirectory();
      });

      expect(result.current.pickDirectoryError).toContain("not a folder");
      expect(result.current.selectedItemKey).toBeUndefined();

      // clearPickDirectoryError resets the inline error state.
      act(() => {
        result.current.clearPickDirectoryError();
      });
      expect(result.current.pickDirectoryError).toBeUndefined();
    });

    it("pickDirectoryForReference registers the pick without navigating and returns it", async () => {
      const launchpad = buildPickedLaunchpad();
      const pickDirectoryFromDisk = vi.fn(async () => ({
        canceled: false as const,
        path: "/Users/me/repos/PwrAgent",
      }));
      const registerDirectoryFromDisk = vi.fn(async () => ({
        ok: true as const,
        directoryPath: "/Users/me/repos/PwrAgent",
        directoryKey: launchpad.directoryKey,
        directoryLabel: "PwrAgent",
        currentBranch: "main",
        launchpad,
        defaults: launchpadDefaults,
      }));
      const desktopApi = buildBaseDesktopApi({
        pickDirectoryFromDisk,
        registerDirectoryFromDisk,
      });

      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));

      let picked: { label: string; path: string } | undefined;
      await act(async () => {
        picked = await result.current.pickDirectoryForReference();
      });

      expect(picked).toEqual({
        label: "PwrAgent",
        path: "/Users/me/repos/PwrAgent",
      });
      expect(registerDirectoryFromDisk).toHaveBeenCalledExactlyOnceWith({
        path: "/Users/me/repos/PwrAgent",
      });
      // The tracked set learns the directory, but nothing navigates.
      expect(
        result.current.directories.map((directory) => directory.label),
      ).toContain("PwrAgent");
      expect(result.current.selectedItemKey).toBeUndefined();
      expect(result.current.pickDirectoryError).toBeUndefined();
      expect(result.current.pickingDirectory).toBe(false);
    });

    it.each([false, true])("addProjectDirectory selects the registered repo's composer and reveals the Directories lens (metadata failure: %s)", async (metadataFailure) => {
      const launchpad = buildPickedLaunchpad({ registeredAt: 1_500 });
      const readPopulation = vi.fn(async () => buildSnapshot());
      const desktopApi = buildBaseDesktopApi({
        readPopulation,
        pickDirectoryFromDisk: vi.fn(async () => ({
          canceled: false as const,
          path: "/Users/me/repos/PwrAgent",
        })),
        registerDirectoryFromDisk: vi.fn(async () => ({
          ok: true as const,
          directoryPath: "/Users/me/repos/PwrAgent",
          directoryKey: launchpad.directoryKey,
          directoryLabel: "PwrAgent",
          currentBranch: "main",
          launchpad,
          defaults: launchpadDefaults,
        })),
        refreshDirectoryGitStatuses: vi.fn(async () => {
          if (metadataFailure) throw new Error("Git metadata unavailable");
          return { scheduledCount: 1 };
        }),
      });

      const onThreadActionError = vi.fn();
      const { result } = renderHook(() => useThreadNavigation(desktopApi, { onThreadActionError }));
      await waitFor(() => expect(result.current.loading).toBe(false));

      await act(async () => {
        await result.current.addProjectDirectory();
      });

      expect(result.current.browseMode).toBe("directories");
      expect(readPopulation).toHaveBeenCalledTimes(2);
      expect(result.current.selectedItemKey).toBe(`launchpad:${launchpad.directoryKey}`);
      expect(result.current.selectedLaunchpad).toMatchObject(launchpad);
      expect(result.current.selectedDirectory?.key).toBe(launchpad.directoryKey);
      expect(result.current.pickDirectoryError).toBeUndefined();
      expect(latestThreadActionError(onThreadActionError, "add-directory"))
        .toBeUndefined();
      expect(result.current.directories).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            key: launchpad.directoryKey,
            label: "PwrAgent",
            launchpad: expect.objectContaining({
              registeredAt: launchpad.registeredAt,
            }),
          }),
        ]),
      );

      // Another selected thread and a refreshed index must not remove the
      // newly registered, threadless directory from the renderer's list.
      const unrelatedThread: NavigationThreadSummary = {
        id: "unrelated", source: "codex", title: "Thread in another directory", titleSource: "explicit",
        linkedDirectories: [{ id: "other", kind: "local", label: "Other", path: "/repos/other" }],
        inbox: { inInbox: false },
      };
      readPopulation.mockResolvedValue({ ...buildSnapshot(), threads: [unrelatedThread] });
      act(() => result.current.selectThread(unrelatedThread));
      await act(async () => result.current.refresh());
      expect(result.current.selectedThread?.id).toBe(unrelatedThread.id);
      expect(result.current.directories.map((directory) => directory.key))
        .toContain(launchpad.directoryKey);
    });

    it("pickDirectoryForReference surfaces validation failures and resolves undefined", async () => {
      const pickDirectoryFromDisk = vi.fn(async () => ({
        canceled: false as const,
        path: "/tmp/file.txt",
      }));
      const registerDirectoryFromDisk = vi.fn(async () => ({
        ok: false as const,
        reason: "not-a-directory" as const,
        message: "/tmp/file.txt is not a folder.",
      }));
      const desktopApi = buildBaseDesktopApi({
        pickDirectoryFromDisk,
        registerDirectoryFromDisk,
      });

      const { result } = renderHook(() => useThreadNavigation(desktopApi));
      await waitFor(() => expect(result.current.loading).toBe(false));

      let picked: { label: string; path: string } | undefined;
      await act(async () => {
        picked = await result.current.pickDirectoryForReference();
      });

      expect(picked).toBeUndefined();
      expect(result.current.pickDirectoryError).toContain("not a folder");
      expect(result.current.selectedItemKey).toBeUndefined();
    });
  });
});

describe("mounted PR selection continuity", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });
  afterEach(() => vi.restoreAllMocks());
  it("retains owner PRs while selected owner context loads and accepts later removals", async () => {
    const target = { scope: "remote" as const, instanceId: "peer" };
    const mount: NavigationThreadSummary = {
      id: "mounted", source: "codex", title: "Mounted release", titleSource: "explicit",
      linkedDirectories: [], inbox: { inInbox: false }, pinnedRank: "1",
      federation: { ref: { backend: "codex", threadId: "mounted", target }, instanceLabel: "Peer", peerStatus: "connected" },
    };
    let prs: PrSummary[] = [884, 874, 1722].map((number) => ({
      number, provider: "github", org: "fixture", repo: "project", title: `PR ${number}`,
      url: `https://github.com/fixture/project/pull/${number}`, state: "merged",
    }));
    let resolveContext!: () => void;
    const pendingContext = new Promise<void>((resolve) => { resolveContext = resolve; });
    const readPage = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (request) => {
      if (request.federationTarget?.scope === "remote" && request.query.kind === "exact" && request.query.includeAncestry) {
        await pendingContext;
      }
      return navigationQueryFixture(request, {
        threads: [{ ...mount, id: "local", federation: undefined, updatedAt: 2 },
          { ...mount, ...(request.federationTarget?.scope === "remote" ? { prs } : {}) }],
      });
    });
    const api = { getNavigationQueryPage: readPage, ...actionDetailApi(mount) };
    const hook = renderHook(() => useRealThreadNavigation(api));
    act(() => hook.result.current.setBrowseMode("inbox"));
    await waitFor(() => expect(hook.result.current.threads.find((thread) => thread.id === "mounted")?.prs).toHaveLength(3));
    act(() => hook.result.current.selectThread(hook.result.current.threads.find((thread) => thread.id === "mounted")!));
    await waitFor(() => expect(readPage.mock.calls.some(([request]) =>
      request.federationTarget?.scope === "remote" && request.query.kind === "exact" && request.query.includeAncestry)).toBe(true));
    // Let the viewer mount response land while the owner context is still pending.
    await act(async () => {});
    expect(hook.result.current.threads.find((thread) => thread.id === "mounted")?.prs).toHaveLength(3);
    await act(async () => resolveContext());
    expect(hook.result.current.threads.find((thread) => thread.id === "mounted")?.prs).toHaveLength(3);
    prs = [];
    await act(() => hook.result.current.refresh());
    expect(hook.result.current.threads.find((thread) => thread.id === "mounted")?.prs).toEqual([]);
  });
});

describe("main selected detail authority", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });
  afterEach(() => vi.restoreAllMocks());
  it.each(["/repo/FixtureRepo", "C:\\repo\\FixtureRepo", "C:/repo/FixtureRepo/"])(
    "preserves selected workspace branch choices across path representations (%s)",
    async (workspacePath) => {
      const directoryPath = canonicalizeNavigationPath(workspacePath);
      const thread: NavigationThreadSummary = {
        id: "handoff", source: "codex", title: "Handoff", titleSource: "explicit",
        linkedDirectories: [{ id: "fixture-repo", kind: "local", label: "FixtureRepo", path: workspacePath }],
        inbox: { inInbox: false }, updatedAt: 1,
      };
      const gitStatus = {
        currentBranch: "feature/handoff", branches: ["feature/handoff", "main", "release"],
        handoffBranches: ["main", "release"], syncState: "untracked" as const,
      };
      const api: DesktopApi = {
        readPopulation: async () => ({
          backend: "all", fetchedAt: 1, unchanged: false, inboxThreadKeys: [], threads: [thread],
          launchpadDefaults: { backend: "codex", executionMode: "default" },
          directories: [{ key: `directory:${directoryPath}`, kind: "directory", path: directoryPath,
            label: "FixtureRepo", threadKeys: ["codex:handoff"], needsAttentionCount: 0 }],
        }),
        getNavigationSelectedDetail: async (request) => ({
          protocol: 2, ref: request.ref, revision: "workspace", readiness: "ready", identity: "present", thread,
          workspaceDirectories: [
            { key: "other", path: `${workspacePath}-other`, label: "Other", gitStatus: { currentBranch: "unrelated" } },
            { key: "fixture-repo", path: workspacePath, label: "FixtureRepo", gitStatus },
          ],
        }),
      };
      const { result } = renderHook(() => useThreadNavigation(api));
      await waitFor(() => expect(result.current.selectedThreadConfigurationReady).toBe(true));
      expect(result.current.selectedDirectory?.path).toBe(directoryPath);
      expect(result.current.selectedDirectory?.gitStatus).toEqual(gitStatus);
    },
  );

  it.each(["secondary-first", "primary-first", "primary-missing"])(
    "selects the primary project for a multi-directory thread (%s)",
    async (order) => {
      const primary = {
        id: "primary", label: "PwrGit", path: "/repo/PwrGit",
        worktreePath: "/Users/test/.codex/worktrees/example/PwrGit",
        kind: "worktree" as const,
      };
      const secondary = {
        id: "secondary", label: "PwrAgnt", path: "/repo/PwrAgnt", kind: "local" as const,
      };
      const thread: NavigationThreadSummary = {
        id: "multi-project", source: "codex", title: "Multi-project thread",
        titleSource: "explicit", linkedDirectories: [primary, secondary],
        inbox: { inInbox: true }, updatedAt: 1,
      };
      const links = order === "primary-missing" ? [secondary]
        : order === "primary-first" ? [primary, secondary] : [secondary, primary];
      const api: DesktopApi = {
        ...actionDetailApi(thread),
        readPopulation: vi.fn(async () => ({
          backend: "all" as const, fetchedAt: 1, unchanged: false,
          inboxThreadKeys: ["codex:multi-project"], threads: [thread],
          launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
          directories: links.map((directory) => ({
            key: `directory:${directory.path}`, kind: "directory" as const,
            label: directory.label, path: directory.path,
            threadKeys: ["codex:multi-project"], needsAttentionCount: 0,
          })),
        })),
      };
      const { result } = renderHook(() => useThreadNavigation(api));
      await waitFor(() => expect(result.current.selectedThreadConfigurationReady).toBe(true));
      expect(result.current.selectedDirectory?.label).toBe(
        order === "primary-missing" ? undefined : "PwrGit",
      );
    },
  );

  it("opens an archived local thread absent from active rows without restoring it or authorizing its composer", async () => {
    const snapshot = acpTitleSnapshot("Active row", "explicit", 1);
    const archived = { ...snapshot.threads[0]!, id: "archived-search-result", archivedAt: 123, title: "Archived example" };
    const restoreThread = vi.fn();
    const detailApi = actionDetailApi(...snapshot.threads, archived);
    const api = {
      readPopulation: vi.fn(async () => snapshot),
      getNavigationSelectedDetail: async (...args: Parameters<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>) => {
        const response = await detailApi.getNavigationSelectedDetail!(...args);
        return response.thread?.id === archived.id ? { ...response, identity: "archived" as const } : response;
      },
      restoreThread,
    } as unknown as DesktopApi;
    const hook = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    await act(() => hook.result.current.showThread({ backend: archived.source, threadId: archived.id }));
    await waitFor(() => expect(hook.result.current.selectedThread?.id).toBe(archived.id));
    expect(hook.result.current.selectedThread?.archivedAt).toBe(123);
    expect(hook.result.current.selectedThreadConfigurationReady).toBe(false);
    // The archived card replaces the composer; archival is not a transcript error.
    expect(hook.result.current.selectedThreadArchived).toBe(true);
    expect(hook.result.current.selectedThreadConfigurationError).toBeUndefined();
    expect(hook.result.current.threads.some((row) => row.id === archived.id)).toBe(false);
    expect(restoreThread).not.toHaveBeenCalled();
  });

  it("keeps an off-page peer selection and hydrates configuration independently of row refresh", async () => {
    const snapshot = acpTitleSnapshot("Loaded row", "explicit", 1);
    const thread = { ...snapshot.threads[0]!, id: "off-page", model: "owner-model" };
    const target = { scope: "remote" as const, instanceId: "peer" };
    let resolveDetail!: (value: Awaited<ReturnType<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>>) => void;
    const pending = new Promise<Awaited<ReturnType<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>>>((resolve) => { resolveDetail = resolve; });
    const readDetail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) => {
      if (request.ref.threadId === "off-page") return pending;
      return { protocol: 2, ref: request.ref, revision: "loaded", readiness: "ready", identity: "present", thread: snapshot.threads[0] };
    });
    const api = {
      readPopulation: vi.fn(async () => snapshot), getNavigationSelectedDetail: readDetail,
    } as unknown as DesktopApi;
    const hook = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    await act(() => hook.result.current.showThread({ backend: "acp:kimi", threadId: "off-page", federationTarget: target }));
    expect(hook.result.current.selectedThreadKey).toBe("remote:peer:acp:kimi:off-page");
    expect(hook.result.current.selectedThreadConfigurationReady).toBe(false);
    expect(readDetail).toHaveBeenLastCalledWith(expect.objectContaining({
      ref: { backend: "acp:kimi", threadId: "off-page", ownerInstanceId: "peer" }, federationTarget: target,
    }), expect.stringMatching(/^selected-detail:/));
    await act(async () => resolveDetail({
      protocol: 2, ref: { backend: "acp:kimi", threadId: "off-page", ownerInstanceId: "peer" },
      revision: "exact", readiness: "ready", identity: "present", thread,
    }));
    expect(hook.result.current.selectedThreadConfigurationReady).toBe(true);
    expect(hook.result.current.selectedThread?.model).toBe("owner-model");
    await act(() => hook.result.current.refresh());
    expect(hook.result.current.threads.some((row) => row.id === "off-page")).toBe(false);
    expect(hook.result.current.selectedThread?.id).toBe("off-page");
    expect(hook.result.current.selectedThreadKey).toBe("remote:peer:acp:kimi:off-page");
  });

  it("archives sequential descendant-first batches in order and skips ancestors when a descendant fails", async () => {
    const parent: NavigationThreadSummary = {
      id: "settled-parent",
      source: "codex",
      title: "Settled parent",
      titleSource: "explicit",
      executionMode: "default",
      createdAt: 1_000,
      updatedAt: 2_000,
      settledAt: 2_000,
      threadStatus: "idle",
      inbox: { inInbox: false, reason: "new-thread" },
      linkedDirectories: [{ id: "dir-alpha", label: "alpha", path: "/projects/alpha", kind: "local" }],
    };
    const child: NavigationThreadSummary = {
      ...parent,
      id: "settled-child",
      title: "Settled child",
      settledAt: undefined,
      parentThreadId: parent.id,
      parentThreadBackend: parent.source,
    };
    const independent: NavigationThreadSummary = {
      ...parent,
      id: "settled-other",
      title: "Independent settled thread",
    };

    const readPopulation = vi.fn(async () => ({
      backends: [],
      threads: [parent, child, independent],
      directories: [{
        key: "directory:/projects/alpha",
        kind: "directory" as const,
        label: "alpha",
        path: "/projects/alpha",
        threadKeys: ["codex:settled-parent", "codex:settled-child", "codex:settled-other"],
        needsAttentionCount: 0,
        latestUpdatedAt: 2_000,
      }],
      launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
    }));

    const calls: string[] = [];
    const archiveThread = vi.fn(async (input: { backend: string; threadId: string }) => {
      calls.push(input.threadId);
      if (input.threadId === child.id) {
        throw new Error("Child started working");
      }
      return {
        backend: "codex" as const,
        threadId: input.threadId,
        archivedAt: 5_000,
        cleanup: [],
        cleanupPending: false,
      };
    });

    const api = {
      archiveThread,
      readPopulation,
      logRendererDiagnostic: vi.fn(async () => undefined),
    } as unknown as DesktopApi;

    const hook = renderHook(() => useThreadNavigation(api));
    await waitFor(() => expect(hook.result.current.loaded).toBe(true));
    const readsBefore = readPopulation.mock.calls.length;

    let archivedRefs: Awaited<ReturnType<typeof hook.result.current.archiveThreads>> = [];
    await act(async () => {
      archivedRefs = await hook.result.current.archiveThreads(
        [child, parent, independent],
        {
          includeSubthreads: false,
          sequential: true,
          prerequisiteKeysByThreadKey: new Map([["codex:settled-parent", ["codex:settled-child"]]]),
        },
      );
    });

    // Child failed -> parent was never archived (stays settled with its child); independent still archived.
    expect(calls).toEqual(["settled-child", "settled-other"]);
    expect(archivedRefs.map((ref) => ref.threadId)).toEqual(["settled-other"]);
    // All sequential archives coalesced into a single navigation refresh.
    expect(readPopulation.mock.calls.length - readsBefore).toBe(1);
  });
});
