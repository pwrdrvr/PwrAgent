import { act, renderHook, waitFor } from "../../test/phase-probes";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
  NavigationQueryPage,
  NavigationRow,
  NavigationSelectedDetailResponse,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { NavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import type { DesktopApi } from "../desktop-api";
import { useThreadNavigation } from "../useThreadNavigation";

// The All Machines window lists rows its own fan-out merged, so a clicked
// remote row is never one of this hook's loaded rows. Selecting it must show
// that thread at once and keep the main window's resume state untouched.

const counts = { total: 1, active: 0, unread: 0, review: 0 };
const row = (id: string): NavigationRow => ({ id, source: "codex", title: id, titleSource: "fallback",
  ref: { backend: "codex", threadId: id }, rowRevision: "r", linkedDirectories: [], inbox: { inInbox: false },
  ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "unknown" });

const remoteSummary: NavigationThreadSummary = {
  id: "remote-1", source: "codex", title: "Fix the peer build", titleSource: "explicit",
  linkedDirectories: [], inbox: { inInbox: false },
  federation: {
    ref: { backend: "codex", threadId: "remote-1", target: { scope: "remote", instanceId: "peer-a" } },
    instanceLabel: "Studio",
    peerStatus: "connected",
  },
};
const remoteKey = "remote:peer-a:codex:remote-1";

function api(detail: NonNullable<DesktopApi["getNavigationSelectedDetail"]>, extra: Partial<DesktopApi> = {}): DesktopApi {
  const read = vi.fn<NonNullable<DesktopApi["getNavigationQueryPage"]>>(async (request): Promise<NavigationQueryPage> => {
    const entries = request.query.kind === "lens" && request.query.roots !== "pinned" ? [row("local-1")] : [];
    return { protocol: 2, queryKey: JSON.stringify(request.query), generation: "g", ownerEpoch: "owner", countsRevision: "r",
      coverage: { state: "complete" }, counts, entries: entries.map((entry) => ({ row: entry, placement: { kind: "root" }, orderKey: entry.id })),
      directories: [], complete: true };
  });
  return { getNavigationQueryPage: read, getNavigationSelectedDetail: detail,
    releaseNavigationQuery: async () => undefined, onAgentEvent: () => () => undefined, ...extra };
}

beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(() => {
  vi.restoreAllMocks();
  delete (window as { __pwragentAllMachinesWindow?: unknown }).__pwragentAllMachinesWindow;
  delete (window as { __pwragentNavigationPreferences?: unknown }).__pwragentNavigationPreferences;
});

it("shows a selected All Machines row before its owner answers, then the owner's answer", async () => {
  const answer = Promise.withResolvers<NavigationSelectedDetailResponse>();
  const detail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>((request) =>
    request.ref.threadId === "remote-1" ? answer.promise
    : Promise.resolve({ protocol: 2, ref: request.ref, revision: "d", readiness: "ready", identity: "present", thread: row(request.ref.threadId) }));
  const desktopApi = api(detail);
  const { result } = renderHook(() => useThreadNavigation(desktopApi));
  await waitFor(() => expect(result.current.threads.length).toBeGreaterThan(0));

  act(() => result.current.selectThread(remoteSummary));
  expect(result.current.selectedThreadKey).toBe(remoteKey);
  expect(result.current.selectedThread).toMatchObject({ id: "remote-1", title: "Fix the peer build" });
  expect(result.current.selectedThread?.federation?.ref.target).toEqual({ scope: "remote", instanceId: "peer-a" });
  await waitFor(() => expect(detail.mock.calls.map(([request]) => request)).toContainEqual(expect.objectContaining({
    ref: expect.objectContaining({ threadId: "remote-1", ownerInstanceId: "peer-a" }),
    federationTarget: { scope: "remote", instanceId: "peer-a" },
  })));

  await act(async () => {
    answer.resolve({ protocol: 2, ref: { backend: "codex", threadId: "remote-1", ownerInstanceId: "peer-a" }, revision: "d",
      readiness: "ready", identity: "present", thread: { ...remoteSummary, title: "Fix the peer build (owner)" } });
  });
  await waitFor(() => expect(result.current.selectedThread?.title).toBe("Fix the peer build (owner)"));
  expect(result.current.selectedThreadKey).toBe(remoteKey);
});

it("retires the selected row when its owner answers that the thread is gone", async () => {
  const detail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) =>
    request.ref.threadId === "remote-1"
      ? { protocol: 2, ref: request.ref, revision: "d", readiness: "ready", identity: "deleted" }
      : { protocol: 2, ref: request.ref, revision: "d", readiness: "ready", identity: "present", thread: row(request.ref.threadId) });
  const desktopApi = api(detail);
  const { result } = renderHook(() => useThreadNavigation(desktopApi));
  await waitFor(() => expect(result.current.threads.length).toBeGreaterThan(0));
  act(() => result.current.selectThread(remoteSummary));
  await waitFor(() => expect(detail.mock.calls.map(([request]) => request.ref.threadId)).toContain("remote-1"));
  await waitFor(() => expect(result.current.selectedThread).toBeUndefined());
});

it.each([
  { window: "main", allMachines: false },
  { window: "All Machines", allMachines: true },
])("the $window window's selection writes the profile resume state only from the main window", async ({ allMachines }) => {
  if (allMachines) Object.defineProperty(window, "__pwragentAllMachinesWindow", { configurable: true, value: true });
  const resumeState: NavigationResumeState = { version: 1, selection: null,
    expandedByKey: {}, unpinnedExpandedByKey: {}, loadedRowsByQuery: {} };
  Object.defineProperty(window, "__pwragentNavigationPreferences", { configurable: true, value: { browseMode: "inbox", resumeState } });
  const setNavigationResumeState = vi.fn(async (_state: NavigationResumeState) => undefined);
  const detail = vi.fn<NonNullable<DesktopApi["getNavigationSelectedDetail"]>>(async (request) => (
    { protocol: 2, ref: request.ref, revision: "d", readiness: "ready", identity: "present", thread: row(request.ref.threadId) }));
  const desktopApi = api(detail, { setNavigationResumeState });
  const { result } = renderHook(() => useThreadNavigation(desktopApi));
  await waitFor(() => expect(result.current.threads.length).toBeGreaterThan(0));
  act(() => result.current.selectThread(remoteSummary));
  await waitFor(() => expect(detail).toHaveBeenCalled());
  if (allMachines) {
    expect(setNavigationResumeState).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(setNavigationResumeState).toHaveBeenCalledWith(expect.objectContaining({
      selection: expect.objectContaining({ threadId: "remote-1", ownerInstanceId: "peer-a" }),
    })));
  }
});
