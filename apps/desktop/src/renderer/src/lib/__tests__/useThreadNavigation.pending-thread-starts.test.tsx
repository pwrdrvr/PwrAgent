import { useMemo } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerPendingThreadStart } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { act, renderHook, waitFor } from "../../test/phase-probes";
import { useComposerDraftStore } from "../../features/composer/useComposerDraftStore";
import { navigationOwnerApiFixture, type NavigationOwnerFixtureApi as DesktopApi } from "../../test/navigation-owner-api-fixture";
import { navigationQueryFixture } from "../../test/navigation-query-fixture";
import { useThreadNavigation as useRealThreadNavigation } from "../useThreadNavigation";
import { LANDED_START_COLLECTION_GRACE_MS } from "../../features/navigation/pending-thread-starts";

/**
 * The hook's side of a pending start: it draws only this machine's starts,
 * hands a landed start over to its thread's row after a read, and drops a
 * refused start at once.
 */

function useThreadNavigation(api: DesktopApi) {
  const composerDraftStore = useComposerDraftStore();
  const ownerApi = useMemo(() => navigationOwnerApiFixture(api, () => undefined), [api]);
  return useRealThreadNavigation(ownerApi, { composerDraftStore });
}

const start: AppServerPendingThreadStart = {
  startId: "thread-todo:card-1:run-1",
  title: "Fix the flaky export test",
  submittedAt: 1_000,
  backend: "codex",
  workMode: "worktree",
  cwd: "/repo/project",
  directoryKey: "directory:/repo/project",
  directoryLabel: "project",
  parentThreadId: "parent",
  parentThreadBackend: "codex",
  progressThread: { backend: "codex", threadId: "parent" },
};

function report(phase: "starting" | "landed" | "ended", patch: Partial<AgentEvent> = {}, createdThreadId?: string): AgentEvent {
  return {
    backend: "codex",
    notification: {
      method: "thread/start/pending",
      params: { start, phase, ...(createdThreadId ? { createdThreadId } : {}) },
    },
    ...patch,
  } as AgentEvent;
}

function mount(getNavigationQueryPage?: DesktopApi["getNavigationQueryPage"]) {
  let emit: ((event: AgentEvent) => void) | undefined;
  const readPopulation = vi.fn(async () => ({
    backend: "all" as const,
    fetchedAt: Date.now(),
    unchanged: false,
    inboxThreadKeys: [],
    threads: [],
    directories: [],
    launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
  }));
  const api: DesktopApi = {
    getNavigationQueryPage,
    readPopulation,
    onAgentEvent: (callback) => {
      emit = callback;
      return () => undefined;
    },
  };
  const hook = renderHook(() => useThreadNavigation(api));
  return { ...hook, readPopulation, emit: (event: AgentEvent) => act(() => { emit?.(event); }) };
}

afterEach(() => {
  delete (window as unknown as { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget;
});

function row(id: string, threadStatus: "active" | "idle"): NavigationThreadSummary {
  return { id, title: id, source: "codex", titleSource: "explicit", threadStatus, linkedDirectories: [],
    inbox: { inInbox: false } };
}

describe("useThreadNavigation pending thread starts", () => {
  it("keeps a first start while Directories is displayed over an Inbox page that already has it", async () => {
    const child = row("child", "active");
    let indexed = false;
    const { result, emit } = mount(async (request) => navigationQueryFixture(request, { directories: [],
      threads: request.query.kind === "directory-index" && !indexed ? [] : [child],
    }));
    await act(async () => { result.current.setBrowseMode("inbox"); await result.current.refresh(); });
    await waitFor(() => expect(result.current.pagedNavigation.resources.get("lens")?.state.page?.entries[0]?.row.id).toBe("child"));
    expect(result.current.browseMode).toBe("directories");

    emit(report("starting"));
    await act(async () => { emit(report("ended", {}, "child")); await result.current.refresh(); });
    expect(result.current.pendingThreadStartRows[0]).toMatchObject({ threadKey: "codex:child" });

    indexed = true;
    await act(async () => { await result.current.refresh(); });
    await waitFor(() => expect(result.current.browseMode).toBe("inbox"));
    expect(result.current.pendingThreadStartRows).toEqual([]);
  });

  it("reads a completed background start by identity when Active omits it", async () => {
    const active = row("still-working", "active");
    const child = row("child", "idle");
    const { result, emit } = mount(async (request) => navigationQueryFixture(request, { directories: [],
      threads: request.query.kind === "lens" ? [active] : [active, child],
    }));
    await act(async () => { result.current.setAttentionScope("active"); await result.current.refresh(); });
    await waitFor(() => expect(result.current.attentionScope).toBe("active"));
    emit(report("starting"));
    await act(async () => { emit(report("ended", {}, "child")); await result.current.refresh(); });

    await waitFor(() => expect(result.current.threads.find((thread) => thread.id === "child")?.threadStatus).toBe("idle"));
    expect(result.current.pagedNavigation.resources.get("attention-starts:0")?.state.request.query).toMatchObject({
      kind: "exact", identities: [{ backend: "codex", threadId: "child" }],
    });
    expect(result.current.pendingThreadStartRows[0]).toMatchObject({ threadKey: "codex:child", awaitingCollection: true });
  });

  it("holds the starting row across a successful read that omits the thread", async () => {
    const { result, emit, readPopulation } = mount();
    await waitFor(() => expect(result.current.loading).toBe(false));

    emit(report("starting"));
    expect(result.current.pendingThreadStartRows).toEqual([expect.objectContaining({
      title: "Fix the flaky export test",
      parentThreadKey: "codex:parent",
    })]);
    const selectionKey = result.current.pendingThreadStartRows[0]!.selectionKey;
    expect(result.current.pendingThreadStartTarget(selectionKey)).toEqual({ backend: "codex", threadId: "parent" });

    emit(report("landed", {}, "child"));
    expect(result.current.pendingThreadStartRows[0]).toMatchObject({ threadKey: "codex:child" });
    expect(result.current.pendingThreadStartTarget(selectionKey)).toEqual({ backend: "codex", threadId: "child" });

    emit(report("ended", {}, "child"));
    await act(async () => { await result.current.refresh(); });
    expect(readPopulation).toHaveBeenCalled();
    expect(result.current.pendingThreadStartRows[0]).toMatchObject({ threadKey: "codex:child" });
    // A late repeat of the start's reports never draws it again.
    emit(report("starting"));
    expect(result.current.pendingThreadStartRows[0]).toMatchObject({ threadKey: "codex:child" });
  });

  it("retires a landed start whose thread never reaches the displayed list", async () => {
    // The thread lands where this view draws nothing, such as a project's
    // collapsed Unpinned section, so no collection read ever admits it. The
    // owner finished the start, so the row must not stay Starting.
    const { result, emit } = mount();
    await waitFor(() => expect(result.current.loading).toBe(false));
    emit(report("starting"));
    emit(report("landed", {}, "child"));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      await act(async () => {
        emit(report("ended", {}, "child"));
        await result.current.refresh();
      });
      expect(result.current.pendingThreadStartRows[0]).toMatchObject({ threadKey: "codex:child", awaitingCollection: true });

      act(() => { vi.advanceTimersByTime(LANDED_START_COLLECTION_GRACE_MS - 1); });
      expect(result.current.pendingThreadStartRows).toHaveLength(1);
      act(() => { vi.advanceTimersByTime(1); });
      expect(result.current.pendingThreadStartRows).toEqual([]);
      // A late repeat of its reports never draws it again.
      emit(report("landed", {}, "child"));
      expect(result.current.pendingThreadStartRows).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a start the owner is still preparing however long it takes", async () => {
    const { result, emit } = mount();
    await waitFor(() => expect(result.current.loading).toBe(false));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      emit(report("starting"));
      emit(report("landed", {}, "child"));
      act(() => { vi.advanceTimersByTime(10 * LANDED_START_COLLECTION_GRACE_MS); });
      expect(result.current.pendingThreadStartRows).toEqual([expect.objectContaining({ threadKey: "codex:child" })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a refused start as soon as it ends", async () => {
    const { result, emit } = mount();
    await waitFor(() => expect(result.current.loading).toBe(false));

    emit(report("starting"));
    expect(result.current.pendingThreadStartRows).toHaveLength(1);
    emit(report("ended"));
    expect(result.current.pendingThreadStartRows).toEqual([]);
  });

  it("drops an ended starting row on archive even if its collection never admitted it", async () => {
    const { result, emit } = mount();
    await waitFor(() => expect(result.current.loading).toBe(false));
    emit(report("starting"));
    await act(async () => {
      emit(report("ended", {}, "child"));
      await result.current.refresh();
    });
    expect(result.current.pendingThreadStartRows[0]).toMatchObject({ threadKey: "codex:child" });

    emit({ backend: "codex", notification: { method: "thread/archived", params: { threadId: "child" } } });
    expect(result.current.pendingThreadStartRows).toEqual([]);
    emit(report("landed", {}, "child"));
    expect(result.current.pendingThreadStartRows).toEqual([]);
  });

  it("retires an ended sub-thread start when its parent stays collapsed with no children query", async () => {
    const parent: NavigationThreadSummary = {
      ...row("parent", "idle"),
      linkedDirectories: [{ id: "directory:/repo/project", kind: "local", label: "project", path: "/repo/project" }],
      subthreadsCollapsed: true,
    };
    const child: NavigationThreadSummary = {
      ...row("child", "idle"),
      parentThreadId: "parent",
      parentThreadBackend: "codex",
      linkedDirectories: [{ id: "directory:/repo/project", kind: "local", label: "project", path: "/repo/project" }],
    };
    const { result, emit } = mount(async (request) => navigationQueryFixture(request, {
      directories: [{ key: "directory:/repo/project", kind: "directory", label: "project", path: "/repo/project" }],
      threads: [parent, child],
    }));
    await act(async () => { result.current.setBrowseMode("directories"); await result.current.refresh(); });
    await waitFor(() => expect(result.current.threads.find((thread) => thread.id === "parent")?.subthreadsCollapsed).toBe(true));

    emit(report("starting"));
    expect(result.current.pendingThreadStartRows).toHaveLength(1);

    await act(async () => {
      emit(report("ended", {}, "child"));
      await result.current.refresh();
    });
    await waitFor(() => expect(result.current.pendingThreadStartRows).toEqual([]));
  });

  it("ignores a peer's start, and every start in a window showing a peer", async () => {
    const peer = { scope: "remote" as const, instanceId: "peer" };
    const { result, emit } = mount();
    await waitFor(() => expect(result.current.loading).toBe(false));

    emit(report("starting", { federationTarget: peer }));
    expect(result.current.pendingThreadStartRows).toEqual([]);

    (window as unknown as { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget = peer;
    emit(report("starting"));
    expect(result.current.pendingThreadStartRows).toEqual([]);
  });
});
