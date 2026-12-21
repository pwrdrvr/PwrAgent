import { createHash, webcrypto } from "node:crypto";
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../desktop-api";
import { useNavigationSelectedDetail } from "../useNavigationSelectedDetail";

const ref = { backend: "codex" as const, threadId: "selected" };
function detail(revision: string, active = false): NavigationSelectedDetailResponse {
  return { protocol: 2, ref, revision, readiness: "ready", identity: "present", thread: {
    source: "codex", id: ref.threadId, title: "Selected", titleSource: "explicit", linkedDirectories: [],
    inbox: { inInbox: true }, threadStatus: active ? "active" : "idle",
  } };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it.each(["thread/dependencies/updated", "thread/scheduledAction/updated"])("refreshes a peer's wakes for %s without refreshing local detail", async (method) => {
  let listener: ((event: AgentEvent) => void) | undefined;
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>().mockResolvedValue(detail("initial"));
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const target = { scope: "remote" as const, instanceId: "owner" };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref, federationTarget: target }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  const notify = (threadId: string) => listener!({ backend: "codex", federationTarget: target, notification: {
    method, params: method === "thread/scheduledAction/updated" ? { action: { threadId } } : { threadId },
  } } as AgentEvent);
  act(() => notify("unrelated"));
  expect(read).toHaveBeenCalledTimes(1);
  act(() => notify(ref.threadId));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  unmount();
  read.mockClear();
  const local = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(local.result.current.state?.readiness).toBe("ready"));
  act(() => listener!({ backend: "codex", notification: { method,
    params: method === "thread/scheduledAction/updated" ? { action: { threadId: ref.threadId } } : { threadId: ref.threadId },
  } } as unknown as AgentEvent));
  expect(read).toHaveBeenCalledTimes(1);
  local.unmount();
});

it("keeps composer configuration ready while independent history pages load", async () => {
  const collection = deferred<NavigationSelectedDetailResponse>();
  const configured = { ...detail("config"), collections: [{ name: "subAgents" as const, count: 1, revision: "history" }] };
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce(configured).mockReturnValueOnce(collection.promise);
  const release = vi.fn(async () => undefined);
  const api: DesktopApi = { getNavigationSelectedDetail: read, releaseNavigationQuery: release };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(result.current.state?.readiness).toBe("ready");
  expect(result.current.state?.collectionReadiness).toBe("loading");
  expect(read.mock.calls[1]?.[1]).not.toBe(read.mock.calls[0]?.[1]);
  await act(async () => collection.resolve({ protocol: 2, ref, identity: "present", readiness: "ready", revision: "history",
    collectionPage: { name: "subAgents", revision: "history", complete: true,
      values: { subAgents: [{ monitorId: "old", task: "Completed task", status: "success", createdAt: 1, updatedAt: 1 }] } } }));
  await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("ready"));
  expect(result.current.state?.detail?.thread?.subAgents?.[0]?.monitorId).toBe("old");
  expect(result.current.state?.readiness).toBe("ready");
  unmount();
});

it("forgets completed history and partial pages when the same selection becomes an archived link", async () => {
  const selected = { ...ref, ownerInstanceId: "peer" };
  const active: NavigationSelectedDetailResponse = { ...detail("active"), ref: selected, collections: [
    { name: "subAgents", revision: "agents", count: 1 },
    { name: "subthreadOrder", revision: "order", count: 2 },
  ] };
  const link: NavigationSelectedDetailResponse = { ...detail("link"), ref: selected, identity: "archived" };
  const agents: NavigationSelectedDetailResponse = { ...active, collectionPage: {
    name: "subAgents", revision: "agents", complete: true,
    values: { subAgents: [{ monitorId: "old", task: "History", status: "success", createdAt: 1, updatedAt: 1 }] },
  } };
  const first: NavigationSelectedDetailResponse = { ...active, collectionPage: {
    name: "subthreadOrder", revision: "order", complete: false, nextCursor: "next", values: { subthreadOrder: ["first"] },
  } };
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce(active).mockResolvedValueOnce(agents).mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error("Interrupted page")).mockResolvedValueOnce(link)
    .mockResolvedValueOnce(active).mockResolvedValueOnce(agents).mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ ...active, collectionPage: {
      name: "subthreadOrder", revision: "order", complete: true, values: { subthreadOrder: ["second"] },
    } });
  const api: DesktopApi = { getNavigationSelectedDetail: read };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref: selected }));
  await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("failed"));
  expect(result.current.state?.detail?.thread?.subAgents?.[0].monitorId).toBe("old");
  await act(() => result.current.refresh());
  expect(result.current.state?.detail?.identity).toBe("archived");
  expect(result.current.state?.detail?.thread?.subAgents).toBeUndefined();
  expect(result.current.state?.collectionError).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(5);
  // The owner can reuse the same revisions after restoring the thread.
  await act(() => result.current.refresh());
  expect(read.mock.calls.slice(6).map(([query]) => query.collection)).toEqual([
    { name: "subAgents" }, { name: "subthreadOrder" }, { name: "subthreadOrder", cursor: "next" },
  ]);
  expect(result.current.state?.detail?.thread?.subthreadOrder).toEqual(["first", "second"]);
  unmount();
});

it("keeps current action controls while logs load and drops the previous history on refresh", async () => {
  const run = { runId: "dev-1", actionId: "dev", actionName: "Dev", command: "pnpm dev", status: "started" as const, startedAt: 1 };
  const configured = detail("running");
  configured.thread!.codexEnvironmentRuntime = { executionTarget: "local", actionRuns: [run] };
  configured.collections = [{ name: "environmentActionRuns", count: 1, revision: "logs" }];
  const cleared = detail("cleared");
  cleared.thread!.codexEnvironmentRuntime = { executionTarget: "local", actionRuns: [] };
  const logs = deferred<NavigationSelectedDetailResponse>();
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce(configured).mockReturnValueOnce(logs.promise).mockResolvedValueOnce(cleared);
  const api: DesktopApi = { getNavigationSelectedDetail: read };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  const runtime = () => result.current.state?.detail?.thread?.codexEnvironmentRuntime;
  await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("loading"));
  expect(result.current.state?.readiness).toBe("ready");
  expect(runtime()?.actionRuns).toEqual([run]);
  const withOutput = { ...run, output: "ready" };
  await act(async () => logs.resolve({ ...detail("logs"), collectionPage: { name: "environmentActionRuns",
    revision: "logs", complete: true, values: { environmentActionRuns: [withOutput] } } }));
  await waitFor(() => expect(runtime()?.actionRuns).toEqual([withOutput]));
  await act(() => result.current.refresh());
  expect(runtime()?.actionRuns).toEqual([]);
  unmount();
});

it.each([false, true])("keeps selected configuration ready through unrelated sidebar enrichment (peer: %s)", async (remote) => {
  let listener: ((event: AgentEvent) => void) | undefined;
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>().mockResolvedValue(detail("initial"));
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => {}; } };
  const target = remote ? { scope: "remote" as const, instanceId: "owner" } : undefined;
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref, federationTarget: target }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  const notice = (threadId: string): AgentEvent => {
    const rows = [{ backend: "codex" as const, threadId }];
    return { backend: "codex", federationTarget: target,
      notification: remote ? { method: "navigation/invalidated", params: {
        sourceMethod: "navigation/sidebarEnrichment/updated", sidebarEnrichmentRows: rows,
      } } : { method: "navigation/sidebarEnrichment/updated", params: { sidebarEnrichmentRows: rows } } };
  };
  act(() => listener!(notice("another-thread")));
  expect(result.current.state?.readiness).toBe("ready");
  expect(read).toHaveBeenCalledOnce();
  act(() => listener!(notice(ref.threadId)));
  expect(result.current.state?.readiness).toBe("loading");
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  unmount();
});

it("revalidates exact workspace configuration after an owner handoff event", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce({ ...detail("local"), workspaceDirectories: [{ key: "repo", path: "/repo", label: "Repo" }] })
    .mockResolvedValue({ ...detail("worktree"), workspaceDirectories: [{ key: "worktree", path: "/repo/worktree", label: "Repo" }] });
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  expect(read.mock.calls[0]?.[0].includeWorkspaceConfiguration).toBe(true);
  act(() => listener!({ backend: "codex", notification: {
    method: "navigation/threadDirectories/updated", params: { reason: "selected-thread", threadIds: [ref.threadId] },
  } }));
  expect(result.current.state?.readiness).toBe("loading");
  await waitFor(() => expect(result.current.state?.detail?.revision).toBe("worktree"));
  expect(result.current.state?.detail?.workspaceDirectories?.[0]?.path).toBe("/repo/worktree");
  expect(read.mock.calls[1]?.[0].knownRevision).toBe("local");
  unmount();
});

it("fences a late selected-detail response at canonical event admission", async () => {
  const old = deferred<NavigationSelectedDetailResponse>();
  const fresh = deferred<NavigationSelectedDetailResponse>();
  let listener: ((event: AgentEvent) => void) | undefined;
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce(detail("initial")).mockReturnValueOnce(old.promise).mockReturnValue(fresh.promise);
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  let pending!: Promise<void>;
  act(() => { pending = result.current.refresh(); });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  act(() => listener!({ backend: "codex", notification: { method: "thread/status/changed", params: { threadId: ref.threadId, status: { type: "active" } } } }));
  expect(result.current.state?.detail?.thread?.threadStatus).toBe("active");
  expect(result.current.state?.readiness).toBe("loading");
  await act(async () => { old.resolve(detail("late-idle")); await pending; });
  expect(result.current.state?.detail?.thread?.threadStatus).toBe("active");
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  expect(read.mock.calls[2]?.[0].knownRevision).toBe("initial");
  await act(async () => { fresh.resolve(detail("canonical", true)); });
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  expect(result.current.state?.detail?.revision).toBe("canonical");
  unmount();
});

it("does not invalidate a same-id selection for another owner's event", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>().mockResolvedValue(detail("local"));
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  act(() => listener!({ backend: "codex", federationTarget: { scope: "remote", instanceId: "peer" },
    notification: { method: "thread/status/changed", params: { threadId: ref.threadId, status: { type: "active" } } } }));
  expect(result.current.state?.readiness).toBe("ready");
  expect(result.current.state?.detail?.thread?.threadStatus).toBe("idle");
  expect(read).toHaveBeenCalledTimes(1);
  unmount();
});


it("disables remote actions on disconnect and coalesces duplicate reconnect notifications", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  const target = { scope: "remote" as const, instanceId: "peer" };
  const remoteRef = { ...ref, ownerInstanceId: "peer" };
  const remoteDetail = { ...detail("remote"), ref: remoteRef, thread: { ...detail("remote").thread!,
    federation: { ref: { backend: ref.backend, threadId: ref.threadId, target }, instanceLabel: "Peer", peerStatus: "connected" as const } } };
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>().mockResolvedValue(remoteDetail);
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref: remoteRef, federationTarget: target }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  const notify = (status: "connected" | "disconnected") => listener!({ backend: "codex", federationTarget: target,
    notification: { method: "federation/peerStatus/changed", params: { instanceId: "peer", status } } });
  act(() => notify("disconnected"));
  expect(result.current.state?.readiness).toBe("failed");
  expect(result.current.state?.detail?.thread?.federation?.peerStatus).toBe("disconnected");
  await act(() => result.current.refresh());
  expect(read).toHaveBeenCalledTimes(1);
  act(() => { notify("connected"); notify("connected"); });
  expect(result.current.state?.readiness).toBe("loading");
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  expect(read.mock.calls[1]?.[0].knownRevision).toBeUndefined();
  unmount();
});

it("does not read hidden detail and revalidates when the window becomes visible", async () => {
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>().mockResolvedValue(detail("visible"));
  const api: DesktopApi = { getNavigationSelectedDetail: read };
  const { result, rerender, unmount } = renderHook(({ enabled }) => useNavigationSelectedDetail({ desktopApi: api, ref, enabled }),
    { initialProps: { enabled: false } });
  expect(read).not.toHaveBeenCalled();
  rerender({ enabled: true });
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  rerender({ enabled: false });
  expect(result.current.state?.readiness).toBe("loading");
  await act(() => result.current.refresh());
  expect(read).toHaveBeenCalledTimes(1);
  rerender({ enabled: true });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(read.mock.calls[1]?.[0].knownRevision).toBe("visible");
  unmount();
});

it("applies working-directory events to exact detail and fences an older read", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  const initial = detail("initial");
  initial.thread!.projectKey = "/repo";
  initial.thread!.linkedDirectories = [{ id: "directory:/repo", kind: "local", label: "repo", path: "/repo" }];
  const old = deferred<NavigationSelectedDetailResponse>();
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce(initial).mockReturnValue(old.promise);
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  let pending!: Promise<void>;
  act(() => { pending = result.current.refresh(); });
  const notify = (worktreePath: string, fetchedAt: number, owner?: string) => listener!({ backend: "codex",
    ...(owner ? { federationTarget: { scope: "remote" as const, instanceId: owner } } : {}),
    notification: { method: "navigation/threadGitWorkingState/updated", params: {
      worktreePath, fetchedAt, gitWorkingState: { dirtyFiles: 3, dirtyAdditions: 12, dirtyDeletions: 4, untrackedFiles: 1, unpushedCommits: 2 },
    } } });
  act(() => { notify("/unrelated", 10); notify("/repo", 10, "peer"); });
  expect(result.current.state?.detail?.thread?.gitWorkingState).toBeUndefined();
  act(() => notify("/repo", 20));
  expect(result.current.state?.detail?.thread?.gitWorkingState?.dirtyFiles).toBe(3);
  expect(result.current.state?.detail?.thread?.gitWorkingStateFetchedAt).toBe(20);
  act(() => notify("/repo", 10));
  expect(result.current.state?.detail?.thread?.gitWorkingStateFetchedAt).toBe(20);
  await act(async () => { old.resolve(initial); await pending; });
  expect(result.current.state?.detail?.thread?.gitWorkingStateFetchedAt).toBe(20);
  expect(result.current.state?.readiness).toBe("loading");
  unmount();
});

it("invalidates exact configuration at binding-change admission without requiring a row event", async () => {
  const old = deferred<NavigationSelectedDetailResponse>();
  let changed!: () => void;
  const unsubscribe = vi.fn();
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce(detail("initial")).mockReturnValueOnce(old.promise).mockResolvedValue(detail("bindings-current"));
  const api: DesktopApi = { getNavigationSelectedDetail: read,
    onMessagingBindingsChanged: (callback) => { changed = () => callback({ at: 1 }); return unsubscribe; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  let pending!: Promise<void>;
  act(() => { pending = result.current.refresh(); });
  act(() => { changed(); changed(); });
  expect(result.current.state?.readiness).toBe("loading");
  await act(async () => { old.resolve(detail("obsolete-bindings")); await pending; });
  expect(result.current.state?.detail?.revision).toBe("initial");
  await waitFor(() => expect(result.current.state?.detail?.revision).toBe("bindings-current"));
  expect(read).toHaveBeenCalledTimes(3);
  expect(read.mock.calls[2]?.[0].knownRevision).toBe("initial");
  unmount();
  expect(unsubscribe).toHaveBeenCalledOnce();
});

it("replaces a cancelled exact read after an owner-wide provider invalidation", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  let reject!: (error: Error) => void;
  const old = new Promise<NavigationSelectedDetailResponse>((_resolve, failed) => { reject = failed; });
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockReturnValueOnce(old).mockResolvedValue(detail("fresh-owner"));
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  act(() => listener!({ backend: "codex", notification: { method: "navigation/invalidated", params: {} } } as AgentEvent));
  await act(async () => reject(new Error("Navigation read cancelled")));
  expect(result.current.state?.readiness).toBe("loading");
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  expect(result.current.state?.detail?.revision).toBe("fresh-owner");
  expect(read).toHaveBeenCalledTimes(2);
  unmount();
});


it("retains live Token Miser subagents while the authoritative collection refresh is pending", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  const refreshed = deferred<NavigationSelectedDetailResponse>();
  const gate = { monitorId: "system:token-miser:live", parentTurnId: "active-turn", task: "Gate",
    status: "success" as const, createdAt: 1, updatedAt: 2,
    tokenMiserAccounting: { baselineParentCostMicros: 100, baselineParentTokens: 10,
      currency: "USD" as const, gateCostMicros: 1, gateModel: "gpt-5.6-luna", gateTotalTokens: 1,
      originalModel: "gpt-6-astra", revealedParentCostMicros: 10, revealedParentTokens: 1, savingsMicros: 89 } };
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce({ ...detail("initial", true), collections: [{ name: "subAgents", count: 0, revision: "empty" }] })
    .mockResolvedValueOnce({ ...detail("fresh", true), collections: [{ name: "subAgents", count: 1, revision: "live" }] })
    .mockReturnValue(refreshed.promise);
  const api: DesktopApi = { getNavigationSelectedDetail: read,
    onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("ready"));
  act(() => listener!({ backend: "codex", notification: { method: "thread/subAgents/updated",
    params: { threadId: ref.threadId, subAgents: [gate] } } }));
  expect(result.current.state?.detail?.thread?.subAgents).toEqual([gate]);
  // Dispatch precedes React's commit. Observe the pending collection state,
  // not just the mock call, before checking the retained live subagents.
  await waitFor(() => {
    expect(result.current.state?.collectionReadiness).toBe("loading");
    expect(read).toHaveBeenCalledTimes(3);
    expect(result.current.state?.detail?.thread?.subAgents).toEqual([gate]);
  });
  await act(async () => refreshed.resolve({ ...detail("fresh", true), collectionPage: {
    name: "subAgents", revision: "live", complete: true, values: { subAgents: [gate] },
  } }));
  await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("ready"));
  expect(result.current.state?.detail?.thread?.subAgents).toEqual([gate]);
  unmount();
});

it("refreshes the remote composer on a dismissal and retains loaded history", async () => {
  let listener!: (event: AgentEvent) => void;
  const target = { scope: "remote" as const, instanceId: "owner" };
  const failed = { monitorId: "failed", task: "Deploy", status: "failure" as const, createdAt: 1, updatedAt: 2 };
  const collections = [{ name: "subAgents" as const, count: 1, revision: "history" }];
  const initial = detail("initial");
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce({ ...initial, collections, thread: { ...initial.thread!, activeSubAgents: [failed] } })
    .mockResolvedValueOnce({ ...initial, collectionPage: { name: "subAgents", revision: "history",
      complete: true, values: { subAgents: [failed] } } })
    .mockResolvedValue({ ...initial, revision: "dismissed", collections, thread: { ...initial.thread!, activeSubAgents: [] } });
  const api: DesktopApi = { getNavigationSelectedDetail: read,
    onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const view = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref, federationTarget: target }));
  try {
    await waitFor(() => expect(view.result.current.state?.detail?.thread?.subAgents).toEqual([failed]));
    act(() => listener({ backend: "codex", federationTarget: target,
      notification: { method: "thread/subAgentFailures/dismissed", params: { threadId: ref.threadId } } }));
    await waitFor(() => expect(view.result.current.state?.detail?.thread?.activeSubAgents).toEqual([]));
    expect(view.result.current.state?.detail?.thread?.subAgents).toEqual([failed]);
    expect(read).toHaveBeenCalledTimes(3);
  } finally { view.unmount(); }
});

it("revalidates a canonical baseline without trusting event-patched configuration", async () => {
  let listener!: (event: AgentEvent) => void;
  const confirmation = deferred<NavigationSelectedDetailResponse>();
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce(detail("canonical-idle")).mockReturnValueOnce(confirmation.promise);
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => {}; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  act(() => listener({ backend: "codex", notification: { method: "thread/status/changed", params: { threadId: ref.threadId, status: { type: "active" } } } }));
  expect(result.current.state?.readiness).toBe("loading");
  expect(result.current.state?.detail?.thread?.threadStatus).toBe("active");
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(read.mock.calls[1]?.[0].knownRevision).toBe("canonical-idle");
  await act(async () => confirmation.resolve({ protocol: 2, ref, revision: "canonical-idle", unchanged: true, identity: "present", readiness: "ready" }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  expect(result.current.state?.detail?.thread?.threadStatus).toBe("idle");
  unmount();
});

it("reuses live environment output across unchanged configuration while a history page is pending", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const run = { runId: "1", actionId: "dev", actionName: "Dev", command: "dev", startedAt: 1, status: "started" as const };
  const runs = [{ ...run, output: "live log" }];
  const revision = createHash("sha256").update(JSON.stringify({ ref, name: "environmentActionRuns", values: runs })).digest("base64url");
  const pending = deferred<NavigationSelectedDetailResponse>();
  const initial = detail("config");
  initial.thread!.codexEnvironmentRuntime = { executionTarget: "local", actionRuns: [run] };
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce(initial).mockResolvedValueOnce({ ...initial, thread: undefined, unchanged: true, collections: [
      { name: "turnFailureLog", count: 1, revision: "history" }, { name: "environmentActionRuns", count: 1, revision },
    ] }).mockReturnValue(pending.promise);
  let listener!: (event: AgentEvent) => void;
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => {}; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  try {
    await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
    act(() => listener({ backend: ref.backend, notification: { method: "thread/codexEnvironment/updated",
      params: { threadId: ref.threadId, codexEnvironmentRuntime: { executionTarget: "local", actionRuns: runs } } } }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    expect(result.current.state?.detail?.thread?.codexEnvironmentRuntime?.actionRuns).toEqual(runs);
    await act(async () => pending.resolve({ ...initial, collectionPage: {
      name: "turnFailureLog", revision: "history", complete: true, values: { turnFailureLog: [] },
    } }));
    await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("ready"));
    expect(read).toHaveBeenCalledTimes(3);
  } finally { unmount(); vi.unstubAllGlobals(); }
});

it("sizes each newly paged action log once regardless of the number of earlier pages", async () => {
  for (const count of [2, 4, 8]) {
    let visits = 0;
    const ids = Array.from({ length: count }, (_, i) => String(i));
    const configured = detail("config");
    configured.thread!.codexEnvironmentRuntime = { executionTarget: "local" };
    configured.collections = [{ name: "environmentActionRuns", count, revision: "history" }];
    const read: NonNullable<DesktopApi["getNavigationSelectedDetail"]> = async ({ collection }) => {
      if (!collection) return configured;
      const i = Number(collection.cursor ?? 0);
      const run = { runId: ids[i]!, actionId: "dev", actionName: "Dev", command: "dev", startedAt: i, status: "exited" as const,
        get output() { visits++; return "log"; } };
      return { ...configured, collectionPage: { name: "environmentActionRuns", revision: "history", complete: i + 1 === count,
        nextCursor: i + 1 < count ? String(i + 1) : undefined, values: { environmentActionRuns: [run] } } };
    };
    const api: DesktopApi = { getNavigationSelectedDetail: read };
    const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
    await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("ready"));
    expect(result.current.state?.detail?.thread?.codexEnvironmentRuntime?.actionRuns?.map((run) => run.runId)).toEqual(ids);
    expect.soft(visits, `${count} pages`).toBe(count);
    unmount();
  }
});

it.each([0, 1])("matches the JSON retention budget with other collections and %i extra bytes", async (extra) => {
  const runs = [{ runId: "1", actionId: "dev", actionName: "Dev", command: "dev", startedAt: 1,
    status: "exited" as const, output: "🌱\n" }];
  const rows = Array<string>(256).fill("x".repeat(32_000));
  rows.push("");
  const remaining = 8 * 1024 * 1024 - Buffer.byteLength(JSON.stringify({ environmentActionRuns: runs, subthreadOrder: rows }));
  rows[rows.length - 1] = "x".repeat(remaining + extra);
  const configured = detail("config");
  configured.thread!.codexEnvironmentRuntime = { executionTarget: "local" };
  configured.collections = [{ name: "environmentActionRuns", count: 1, revision: "logs" },
    { name: "subthreadOrder", count: rows.length, revision: "rows" }];
  const read: NonNullable<DesktopApi["getNavigationSelectedDetail"]> = async ({ collection }) => {
    if (!collection) return configured;
    if (collection.name === "environmentActionRuns") return { ...configured, collectionPage: {
      name: collection.name, revision: "logs", complete: true, values: { environmentActionRuns: runs },
    } };
    const offset = Number(collection.cursor ?? 0);
    const batch = rows.slice(offset, offset + 8);
    const next = offset + batch.length;
    return { ...configured, collectionPage: { name: "subthreadOrder", revision: "rows", complete: next === rows.length,
      nextCursor: next < rows.length ? String(next) : undefined, values: { subthreadOrder: batch } } };
  };
  const api: DesktopApi = { getNavigationSelectedDetail: read };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.collectionReadiness).toBe(extra ? "failed" : "ready"));
  expect(result.current.state?.detail?.thread?.subthreadOrder?.length).toBe(extra ? undefined : rows.length);
  expect(result.current.state?.detail?.thread?.codexEnvironmentRuntime?.actionRuns).toEqual(runs);
  unmount();
});

it("loads action output even if an earlier history collection fails", async () => {
  const initial = detail("config");
  initial.thread!.codexEnvironmentRuntime = { executionTarget: "local" };
  const runs = [{ runId: "1", actionId: "dev", actionName: "Dev", command: "dev", startedAt: 1, status: "exited" as const, output: "done" }];
  initial.collections = [{ name: "turnFailureLog", count: 1, revision: "history" }, { name: "environmentActionRuns", count: 1, revision: "logs" }];
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>().mockResolvedValueOnce(initial)
    .mockRejectedValueOnce(new Error("oversized failure record")).mockResolvedValueOnce({ ...initial, collectionPage: {
      name: "environmentActionRuns", revision: "logs", complete: true, values: { environmentActionRuns: runs },
    } });
  const api: DesktopApi = { getNavigationSelectedDetail: read };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.collectionError).toContain("oversized failure record"));
  expect(result.current.state?.readiness).toBe("ready");
  expect(result.current.state?.detail?.thread?.codexEnvironmentRuntime?.actionRuns).toEqual(runs);
  unmount();
});

it("uses a streamed remote collection when it matches the owner's content revision", async () => {
  vi.stubGlobal("crypto", webcrypto);
  let listener!: (event: AgentEvent) => void;
  const target = { scope: "remote" as const, instanceId: "owner" };
  const remoteRef = { ...ref, ownerInstanceId: "owner" };
  const subAgents = [{ monitorId: "monitor", task: "Historical task ".repeat(2000), status: "success" as const, createdAt: 1, updatedAt: 1 }];
  const revision = createHash("sha256").update(JSON.stringify({ ref, name: "subAgents", values: subAgents })).digest("base64url");
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce({ ...detail("initial"), ref: remoteRef })
    .mockResolvedValue({ ...detail("next"), ref: remoteRef, collections: [{ name: "subAgents", count: 1, revision }] });
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => {}; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref: remoteRef, federationTarget: target }));
  try {
    await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
    act(() => listener({ backend: "codex", federationTarget: target, notification: {
      method: "thread/subAgents/updated", params: { threadId: ref.threadId, subAgents },
    } }));
    await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("ready"));
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls.every(([request]) => !request.collection)).toBe(true);
    expect(result.current.state?.detail?.thread?.subAgents).toEqual(subAgents);
  } finally { unmount(); vi.unstubAllGlobals(); }
});

it("retains a completed history page across a configuration invalidation", async () => {
  let listener!: (event: AgentEvent) => void;
  const page = deferred<NavigationSelectedDetailResponse>();
  const configured = { ...detail("config"), collections: [{ name: "subAgents" as const, count: 2, revision: "history" }] };
  const subAgents = [0, 1].map((index) => ({ monitorId: `m-${index}`, task: "Old task", status: "success" as const, createdAt: index, updatedAt: index }));
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>().mockImplementation(async (request) => {
    if (!request.collection) return configured;
    if (!request.collection.cursor) return page.promise;
    return { ...detail("history"), collectionPage: { name: "subAgents", revision: "history", complete: true, values: { subAgents: subAgents.slice(1) } } };
  });
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => {}; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  act(() => listener({ backend: "codex", notification: { method: "navigation/invalidated", params: { sourceMethod: "provider/threads/updated" } } }));
  await act(async () => page.resolve({ ...detail("history"), collectionPage: { name: "subAgents", revision: "history", complete: false, nextCursor: "page-2", values: { subAgents: subAgents.slice(0, 1) } } }));
  await waitFor(() => expect(result.current.state?.collectionReadiness).toBe("ready"));
  expect(read.mock.calls.filter(([request]) => request.collection)).toHaveLength(2);
  expect(result.current.state?.detail?.thread?.subAgents).toEqual(subAgents);
  unmount();
});

it("does not fetch sub-agent history when the transcript requests only its required collections", async () => {
  let listener!: (event: AgentEvent) => void;
  const activeSubAgents = [{ monitorId: "live", task: "Watch build", status: "running" as const, createdAt: 1, updatedAt: 1 }];
  const configured = { ...detail("config"), thread: { ...detail("config").thread!, activeSubAgents },
    collections: [{ name: "subAgents" as const, count: 10000, revision: "history" }] };
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>().mockResolvedValue(configured);
  const api: DesktopApi = { getNavigationSelectedDetail: read,
    onAgentEvent: (callback) => { listener = callback; return () => {}; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref, collections: ["turnFailureLog"] }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("ready"));
  expect(read).toHaveBeenCalledTimes(1);
  expect(result.current.state?.detail?.thread?.subAgents).toBeUndefined();
  expect(result.current.state?.detail?.thread?.activeSubAgents).toEqual(activeSubAgents);
  read.mockResolvedValue({ ...configured, revision: "completed", thread: { ...configured.thread, activeSubAgents: [] } });
  act(() => listener({ backend: "codex", notification: { method: "thread/subAgents/updated", params: { threadId: ref.threadId } } }));
  await waitFor(() => expect(result.current.state?.detail?.thread?.activeSubAgents).toEqual([]));
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls.every(([request]) => !request.collection)).toBe(true);
  unmount();
});

it("re-reads owner-projected PR watches when a watch changes", async () => {
  let listener: ((event: AgentEvent) => void) | undefined;
  const watch = {
    watchId: "watch-ci", backend: "codex" as const, threadId: ref.threadId, prKey: "github.com/pwrdrvr/pwragent#1",
    prUrl: "https://github.com/pwrdrvr/PwrAgent/pull/1", prNumber: 1, headSha: "a".repeat(40),
    notifyOn: ["success" as const], createdAt: 1, failureHandledByAutoFix: false,
  };
  const watching = detail("watching");
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockResolvedValueOnce({ ...watching, thread: { ...watching.thread!, activePrWatches: [watch] } })
    .mockResolvedValue({ ...detail("stopped"), thread: { ...detail("stopped").thread!, activePrWatches: [] } });
  const api: DesktopApi = { getNavigationSelectedDetail: read, onAgentEvent: (callback) => { listener = callback; return () => undefined; } };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.detail?.thread?.activePrWatches).toHaveLength(1));
  act(() => listener!({ backend: "codex", notification: {
    method: "thread/prWatches/updated", params: { backend: "codex", threadId: ref.threadId, prKey: watch.prKey },
  } }));
  await waitFor(() => expect(result.current.state?.detail?.revision).toBe("stopped"));
  expect(result.current.state?.detail?.thread?.activePrWatches).toEqual([]);
  unmount();
});

it("fails cleanly without unhandled rejections when getNavigationSelectedDetail is unavailable", async () => {
  const api: DesktopApi = {};
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(result.current.state?.readiness).toBe("failed"));
  expect(result.current.state?.error).toContain("missing selected-thread detail support");
  await expect(act(() => result.current.refresh())).resolves.toBeUndefined();
  expect(result.current.state?.readiness).toBe("failed");
  unmount();
});

it("keeps selected-detail reads single-flight and reruns once when marked dirty in flight", async () => {
  const first = deferred<NavigationSelectedDetailResponse>();
  const second = deferred<NavigationSelectedDetailResponse>();
  const read = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const api: DesktopApi = { getNavigationSelectedDetail: read };
  const { result, unmount } = renderHook(() => useNavigationSelectedDetail({ desktopApi: api, ref }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));

  let joined!: Promise<void>;
  act(() => {
    joined = result.current.refresh();
  });
  expect(read).toHaveBeenCalledTimes(1);

  await act(async () => {
    first.resolve(detail("rev-1"));
    await joined;
  });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));

  await act(async () => {
    second.resolve(detail("rev-2"));
    await second.promise;
  });
  await waitFor(() => expect(result.current.state?.detail?.revision).toBe("rev-2"));
  unmount();
});
