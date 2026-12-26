import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  ManageThreadDependenciesRequest, ManageThreadDependenciesResponse, ThreadDependency, ThreadDependencyCondition,
} from "@pwragent/shared/contracts/thread-dependencies";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { ThreadLinkContextValue } from "../../../lib/thread-links";
import { AppNoticeToast } from "../../notifications/AppNoticeToast";
import { useOperatorRequests } from "../../operator-requests/useOperatorRequests";
import { ContinueAfterStatus } from "../ContinueAfterStatus";
import { dependencyRequestKeys, dependencyRequestWaits } from "@pwragent/shared/dependency-request-waits";
import { useDependencyRequestNotices } from "../operator-request-waits";
import { useThreadDependencies } from "../useThreadDependencyIndicators";

/*
 * Synthetic owner: the waits of `rail` threads on the `tank-wagon` thread,
 * the operator's stored seen marks, and the events both raise.
 */
const NOTE = "Start a local review of the PR";
const TITLES: Record<string, string> = { tank: "Tank wagon", rail: "Rail", rail2: "Rail siding" };

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function wait(threadId: string, hold?: { note?: string; heldAt: number; operator?: boolean }, condition: Partial<ThreadDependencyCondition> = {}): ThreadDependency {
  const prerequisite: ThreadDependencyCondition = { backend: "codex", threadId: "tank", when: "marked_done", title: "Tank wagon", ...condition };
  return {
    id: `wait-${threadId}`, backend: "codex", threadId, conditions: [prerequisite], mode: "all", onFailure: "notify", status: "waiting",
    createdAt: 1, updatedAt: 1,
    evidence: [{ condition: prerequisite, state: "waiting", reason: "Waiting to be marked done", observedAt: 1,
      ...(hold ? { hold: { note: hold.note ?? NOTE, heldBy: "agent:codex:tank", heldAt: hold.heldAt,
        ...(hold.operator === false ? {} : { blockedOn: "operator" as const }) } } : {}) }],
  };
}

function createOwner(initial: ThreadDependency[], seen: string[] = [], peer: ManageThreadDependenciesResponse["peerActive"] = []) {
  let waits = initial;
  let peerActive = peer;
  const stored = new Set(seen);
  const agentListeners = new Set<(event: AgentEvent) => void>();
  const queueListeners = new Set<(event: { reason: "seen" }) => void>();
  const manage = vi.fn(async (request: ManageThreadDependenciesRequest): Promise<ManageThreadDependenciesResponse> => {
    if (request.action === "active") return { dependencies: waits, ...(peerActive?.length ? { peerActive } : {}) };
    if (request.action === "mark_done") {
      waits = waits.filter((item) => item.id !== request.dependencyId);
      peerActive = peerActive?.filter(({ dependency }) => dependency.id !== request.dependencyId);
      return { dependencies: [] };
    }
    const names = (item: ThreadDependency) => item.conditions.some((entry) => entry.threadId === request.threadId);
    return {
      dependencies: waits.filter((item) => item.threadId === request.threadId),
      dependents: waits.filter(names),
      peerDependents: (peerActive ?? []).filter(({ dependency }) => names(dependency)),
    };
  });
  const api = {
    manageThreadDependencies: manage,
    onAgentEvent: (listener: (event: AgentEvent) => void) => { agentListeners.add(listener); return () => agentListeners.delete(listener); },
    listOperatorRequests: async () => ({ serverRequests: [], questions: [], seenKeys: [...stored] }),
    markOperatorItemsSeen: async ({ keys }: { keys: string[] }) => {
      for (const key of keys) stored.add(key);
      for (const listener of queueListeners) listener({ reason: "seen" });
    },
    onOperatorRequestsChanged: (listener: (event: { reason: "seen" }) => void) => { queueListeners.add(listener); return () => queueListeners.delete(listener); },
  } as unknown as DesktopApi;
  return {
    api, manage, stored,
    set: async (next: ThreadDependency[]) => {
      waits = next;
      await act(async () => {
        for (const listener of agentListeners) {
          listener({ backend: "codex", notification: { method: "thread/dependencies/updated", params: { threadId: "tank", dependencyId: "x" } } });
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
    },
  };
}

const show = vi.fn();
vi.mock("../../../lib/thread-links", async (load) => ({
  ...await load<typeof import("../../../lib/thread-links")>(), useThreadLinks: () => links,
}));
const links = {
  resolve: ({ backend, threadId, instanceId }: { backend: "codex"; threadId: string; instanceId?: string }) =>
    ({ backend, threadId, title: TITLES[threadId] ?? threadId, ...(instanceId ? { instanceId } : {}) }),
  show, localInstanceId: "me", getSnapshot: (link: unknown) => link, subscribe: () => () => undefined,
} as unknown as ThreadLinkContextValue;

const summary = (id: string) => ({ id, source: "codex", title: TITLES[id] }) as unknown as NavigationThreadSummary;

/** The app shell's wiring, reduced: a selected thread, its banner, and the notices. */
function Shell({ api, enabled = true, start = "other" }: { api: DesktopApi; enabled?: boolean; start?: string }) {
  const [selected, setSelected] = useState(start);
  const { requests } = useThreadDependencies(api, "me");
  const queue = useOperatorRequests(api, requests);
  const viewed = queue.waitsByThreadKey.get(`codex:${selected}`);
  const { markSeen } = queue;
  if (viewed?.some((item) => !queue.seenKeys.has(item.key))) queueMicrotask(() => markSeen(viewed.map((item) => item.key)));
  const notices = useDependencyRequestNotices({
    waits: queue.waits, seenKeys: queue.seenKeys, ready: queue.ready, enabled,
    threadTitle: (key) => TITLES[key.split(":")[1]!] ?? key, open: (item) => setSelected(item.threadId), markSeen,
  });
  return (
    <>
      <output data-testid="selected">{selected}</output>
      <output data-testid="waits">{queue.waits.map((item) => `${item.threadId}:${item.detail}`).join("|")}</output>
      {["rail", "tank", "other"].map((id) => <button key={id} type="button" onClick={() => setSelected(id)}>{`Go ${id}`}</button>)}
      <ContinueAfterStatus thread={summary(selected)} api={api} />
      <div data-testid="notices">
        {notices.map((notice) => <AppNoticeToast key={notice.id} notice={notice} onDismiss={() => undefined} />)}
      </div>
    </>
  );
}

const notices = () => screen.getByTestId("notices").querySelectorAll("[data-notice-id]");
const go = async (id: string) => { await act(async () => { fireEvent.click(screen.getByRole("button", { name: `Go ${id}` })); }); };

describe("a request to the operator on the thread that asks", () => {
  it("stands on the prerequisite thread, naming every thread it blocks, and offers no Mark done", async () => {
    const owner = createOwner([wait("rail", { heldAt: 1 }), wait("rail2", { heldAt: 2 })]);
    const onReview = vi.fn();
    render(<ContinueAfterStatus thread={summary("tank")} api={owner.api} onReview={onReview} />);
    expect(await screen.findByText(NOTE)).toBeVisible();
    expect(screen.getByText("This thread is blocking Rail, Rail siding")).toBeVisible();
    expect(screen.queryByRole("button", { name: /mark done/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review…" }));
    expect(onReview).toHaveBeenCalledTimes(1);
    // Acting on the request is not releasing it.
    expect(owner.manage.mock.calls.some(([request]) => request.action === "mark_done")).toBe(false);
  });

  it("shows the waiting thread as blocked, with a link to the request", async () => {
    const owner = createOwner([wait("rail", { heldAt: 1 })]);
    render(<ContinueAfterStatus thread={summary("rail")} api={owner.api} />);
    expect(await screen.findByText("This thread is blocked by Tank wagon")).toBeVisible();
    expect(screen.queryByText(/is blocking/)).toBeNull();
    expect(screen.getByText(NOTE)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Open request" }));
    expect(show).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: "tank" }));
    expect(screen.queryByRole("button", { name: "Review…" })).toBeNull();
  });

  it("gives a thread in the middle of a chain both roles, each with its own request", async () => {
    const own = wait("tank", { heldAt: 1, note: "Pick a release name" }, { threadId: "rail2", title: "Rail siding" });
    const owner = createOwner([wait("rail", { heldAt: 2 }), own]);
    render(<ContinueAfterStatus thread={summary("tank")} api={owner.api} />);
    const blocking = (await screen.findByText("This thread is blocking Rail")).closest("[data-operator-request]");
    const blocked = screen.getByText("This thread is blocked by Rail siding").closest("[data-operator-request]");
    expect(blocking).toHaveTextContent(NOTE);
    expect(blocking).not.toHaveTextContent("Pick a release name");
    expect(blocked).toHaveTextContent("Pick a release name");
    expect(blocked).not.toHaveTextContent(NOTE);
  });

  it("releases only after a confirmation that starts on Cancel", async () => {
    const owner = createOwner([wait("rail", { heldAt: 1 }), wait("rail2", { heldAt: 2 })]);
    render(<ContinueAfterStatus thread={summary("tank")} api={owner.api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Release waits…" }));
    const dialog = screen.getByRole("dialog", { name: "Release 2 waits?" });
    expect(dialog).toHaveTextContent("It does not do what Tank wagon asked you for.");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(owner.manage.mock.calls.some(([request]) => request.action === "mark_done")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Release waits…" }));
    fireEvent.click(screen.getByRole("button", { name: "Release 2 waits" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(owner.manage.mock.calls.filter(([request]) => request.action === "mark_done").map(([request]) => request.threadId)).toEqual(["rail", "rail2"]);
    await waitFor(() => expect(screen.queryByText(NOTE)).toBeNull());
  });

  it("keeps a refused release open with its reason, and does not repeat the one that worked", async () => {
    const owner = createOwner([wait("rail", { heldAt: 1 }), wait("rail2", { heldAt: 2 })]);
    const answer = owner.manage.getMockImplementation()!;
    let refuse = true;
    owner.manage.mockImplementation(async (request) => {
      if (request.action === "mark_done" && request.threadId === "rail2" && refuse) throw new Error("The peer is away.");
      return await answer(request);
    });
    render(<ContinueAfterStatus thread={summary("tank")} api={owner.api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Release waits…" }));
    fireEvent.click(screen.getByRole("button", { name: "Release 2 waits" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Rail siding: The peer is away.");
    refuse = false;
    fireEvent.click(screen.getByRole("button", { name: "Release 2 waits" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(owner.manage.mock.calls.filter(([request]) => request.action === "mark_done").map(([request]) => request.threadId))
      .toEqual(["rail", "rail2", "rail2"]);
  });

  it("stays open while it releases, so a refusal is read", async () => {
    const owner = createOwner([wait("rail", { heldAt: 1 })]);
    const answer = owner.manage.getMockImplementation()!;
    let refuse!: (error: Error) => void;
    owner.manage.mockImplementation(async (request) => request.action === "mark_done"
      ? await new Promise<never>((_resolve, reject) => { refuse = reject; }) : await answer(request));
    render(<ContinueAfterStatus thread={summary("tank")} api={owner.api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Release wait…" }));
    fireEvent.click(screen.getByRole("button", { name: "Release wait" }));
    fireEvent.click(await screen.findByRole("button", { name: "Releasing…" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(owner.manage.mock.calls.filter(([request]) => request.action === "mark_done")).toHaveLength(1);
    await act(async () => { refuse(new Error("The peer is away.")); });
    expect(screen.getByRole("alert")).toHaveTextContent("The peer is away.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("releases a peer's wait on the machine that keeps it", async () => {
    const target = { scope: "remote" as const, instanceId: "me" };
    const owner = createOwner([], [], [{ dependency: wait("rail", { heldAt: 1 }, { target }), owner: { scope: "remote", instanceId: "peer" } }]);
    render(<ContinueAfterStatus thread={summary("tank")} api={owner.api} />);
    fireEvent.click(await screen.findByRole("button", { name: "Release wait…" }));
    fireEvent.click(screen.getByRole("button", { name: "Release wait" }));
    await waitFor(() => expect(owner.manage).toHaveBeenCalledWith(expect.objectContaining({
      action: "mark_done", threadId: "rail", federationTarget: { scope: "remote", instanceId: "peer" } })));
  });
});

describe("the request's notice", () => {
  it("is one per request, stays while other threads are opened, and links to the thread that asks", async () => {
    const owner = createOwner([wait("rail", { heldAt: 1 }), wait("rail2", { heldAt: 2 })]);
    render(<Shell api={owner.api} />);
    await waitFor(() => expect(notices()).toHaveLength(1));
    expect(screen.getByTestId("waits")).toHaveTextContent("tank:blocks 2 threads");
    await go("rail");
    await go("other");
    expect(notices()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Open request" }));
    expect(screen.getByTestId("selected")).toHaveTextContent("tank");
    await waitFor(() => expect(notices()).toHaveLength(0));
    expect(await screen.findByText("This thread is blocking Rail, Rail siding")).toBeVisible();
    // Leaving without acting brings no notice back, and coming back finds the request.
    await go("other");
    expect(notices()).toHaveLength(0);
    await go("tank");
    expect(await screen.findByText(NOTE)).toBeVisible();
    expect(owner.manage.mock.calls.some(([request]) => request.action !== "active" && request.action !== "list")).toBe(false);
  });

  it("closes without touching the request or the wait, through a restart and a waiter that leaves", async () => {
    const both = [wait("rail", { heldAt: 1 }), wait("rail2", { heldAt: 2 })];
    const owner = createOwner(both);
    const first = render(<Shell api={owner.api} />);
    await waitFor(() => expect(notices()).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Hide notice; the request stays in its thread" }));
    await waitFor(() => expect(notices()).toHaveLength(0));
    expect(screen.getByTestId("waits")).toHaveTextContent("tank:blocks 2 threads");
    first.unmount();
    render(<Shell api={owner.api} />);
    await waitFor(() => expect(screen.getByTestId("waits")).toHaveTextContent("tank:blocks 2 threads"));
    expect(notices()).toHaveLength(0);
    // The hold the operator saw first ends; the same request still stands.
    await owner.set([both[1]!]);
    expect(screen.getByTestId("waits")).toHaveTextContent("tank:blocks 1 thread");
    expect(notices()).toHaveLength(0);
    expect(owner.manage.mock.calls.some(([request]) => request.action === "mark_done")).toBe(false);
  });

  it("follows the hold: gone when it ends, back when the thread asks again, silent for a waiter that joins", async () => {
    const owner = createOwner([wait("rail", { heldAt: 1 })]);
    render(<Shell api={owner.api} />);
    await waitFor(() => expect(notices()).toHaveLength(1));
    await owner.set([wait("rail", { heldAt: 5, operator: false })]);
    expect(notices()).toHaveLength(0);
    expect(screen.getByTestId("waits")).toHaveTextContent("");
    await owner.set([wait("rail", { heldAt: 6 })]);
    expect(notices()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Hide notice; the request stays in its thread" }));
    await waitFor(() => expect(notices()).toHaveLength(0));
    await owner.set([wait("rail", { heldAt: 6 }), wait("rail2", { heldAt: 7 })]);
    expect(notices()).toHaveLength(0);
    // Joined while seen, so it alone does not read as new either.
    await owner.set([wait("rail2", { heldAt: 7 })]);
    expect(notices()).toHaveLength(0);
    // Asked again after a new hold replaced it: a new request.
    await owner.set([wait("rail2", { heldAt: 9, note: "Pick a release name" })]);
    expect(notices()).toHaveLength(1);
    expect(screen.getByTestId("notices")).toHaveTextContent("Pick a release name");
  });

  it("says nothing before the seen marks are read, and nothing new when a waiter joins a seen request", () => {
    const asked = (heldAts: number[]) => ({ backend: "codex" as const, threadId: "tank", note: NOTE, heldAt: heldAts[0]!,
      waits: heldAts.map((heldAt) => ({ backend: "codex" as const, threadId: `rail-${heldAt}`, dependencyId: `wait-${heldAt}`, conditionIndex: 0, heldAt })) });
    const seenKeys = new Set(dependencyRequestKeys(asked([1])));
    const count = (heldAts: number[], seen: ReadonlySet<string>, ready: boolean) => renderHook(() => useDependencyRequestNotices({
      waits: dependencyRequestWaits([asked(heldAts)], seen), seenKeys: seen, ready, enabled: true,
      threadTitle: (key) => key, open: () => undefined, markSeen: () => undefined,
    })).result.current.length;
    expect(count([1], new Set(), false)).toBe(0);
    expect(count([1], new Set(), true)).toBe(1);
    expect(count([1, 2], seenKeys, true)).toBe(0);
    expect(count([2], seenKeys, true)).toBe(1);
  });

  it("counts the threads it blocks, not their waits", () => {
    const request = (...threadIds: string[]) => ({ backend: "codex" as const, threadId: "tank", note: NOTE, heldAt: 1,
      waits: threadIds.map((threadId, conditionIndex) => ({ backend: "codex" as const, threadId, dependencyId: `wait-${conditionIndex}`, conditionIndex, heldAt: 1 })) });
    const details = dependencyRequestWaits([request("rail", "rail"), request("rail", "rail2", "rail2")], new Set()).map(({ detail }) => detail);
    expect(details).toEqual(["blocks 1 thread", "blocks 2 threads"]);
  });

  it("is off when the operator turned it off, with the request still listed", async () => {
    const owner = createOwner([wait("rail", { heldAt: 1 })]);
    render(<Shell api={owner.api} enabled={false} />);
    await waitFor(() => expect(screen.getByTestId("waits")).toHaveTextContent("tank:blocks 1 thread"));
    expect(notices()).toHaveLength(0);
  });
});

describe("useThreadDependencies", () => {
  it("leaves out peers' waits until this window's instance is known", async () => {
    const target = { scope: "remote" as const, instanceId: "me" };
    const owner = createOwner([], [], [{ dependency: wait("rail", { heldAt: 1 }, { target }), owner: { scope: "remote", instanceId: "peer" } }]);
    const { result, rerender } = renderHook(({ id }: { id?: string }) => useThreadDependencies(owner.api, id), { initialProps: {} });
    await waitFor(() => expect(result.current.indicators.size).toBe(1));
    expect(result.current.requests).toEqual([]);
    rerender({ id: "me" });
    expect(result.current.requests).toEqual([expect.objectContaining({ threadId: "tank" })]);
    expect(result.current.requests[0]).not.toHaveProperty("instanceId");
  });

  it("names a peer's request about this machine's thread as this machine's", async () => {
    const target = { scope: "remote" as const, instanceId: "me" };
    const owner = createOwner([], [], [{ dependency: wait("rail", { heldAt: 1 }, { target }), owner: { scope: "remote", instanceId: "peer" } }]);
    const { result } = renderHook(() => useThreadDependencies(owner.api, "me"));
    await waitFor(() => expect(result.current.requests).toHaveLength(1));
    expect(result.current.requests[0]!.instanceId).toBeUndefined();
    expect(result.current.requests[0]!.waits[0]!.instanceId).toBe("peer");
  });
});
