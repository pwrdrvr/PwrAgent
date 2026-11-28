import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useCallback, useReducer } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  HotCpuFinalCaptureFailedEvent,
  HotCpuPostCapEvent,
  HotCpuProfileCapturedEvent,
  HotCpuRearmableCapture,
} from "../../../../../shared/hot-cpu-profile";
import { AppNoticeStack } from "../AppNoticeStack";
import { appNoticeReducer, INITIAL_APP_NOTICE_STATE, type AppNoticeAction } from "../app-notice-state";
import { useHotCpuProfileNotices } from "../useHotCpuProfileNotices";

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
});

const finalAttempt = {
  capturedAt: "2026-11-25T18:00:00.000Z",
  captureLimit: 5,
  profileFilename: "main-hot-0005.cpuprofile",
  sessionDirectoryName: "hot-cpu-example",
  target: "main",
} as const;
const savedCapture = {
  ...finalAttempt,
  profilePath: "/example/main-hot-0005.cpuprofile",
  sessionDirectory: "/example",
  triggerConsecutiveSamples: 3,
  triggerCpuPercent: 68,
  triggerMode: "sustained",
  triggerThresholdPercent: 50,
} as const;

async function mountNotices(
  api: Parameters<typeof useHotCpuProfileNotices>[0],
  onAction?: (action: AppNoticeAction) => void,
) {
  function Harness() {
    const [state, dispatch] = useReducer(appNoticeReducer, INITIAL_APP_NOTICE_STATE);
    const dispatchNotice = useCallback((action: AppNoticeAction) => {
      onAction?.(action);
      dispatch(action);
    }, [dispatch]);
    useHotCpuProfileNotices(api, dispatchNotice);
    return <AppNoticeStack
      durableNotices={state.durable}
      onDismissDurable={(id) => dispatch({ type: "dismiss", id })}
    />;
  }
  const view = render(<Harness />);
  await act(async () => {});
  return view;
}

it.each([
  { button: "Dismiss notice", captures: [savedCapture], tryRearm: true },
  {
    button: "Dismiss all CPU profile notices",
    captures: [savedCapture, { ...finalAttempt, sessionDirectoryName: "hot-cpu-second" }],
    tryRearm: false,
  },
])("restores only unacknowledged offers after $button and reload", async ({ button, captures, tryRearm }) => {
  const listRearmableHotCpuProfiles = vi.fn<() => Promise<HotCpuRearmableCapture[]>>();
  const rearmHotCpuProfile = vi.fn(async () => { throw new Error("Temporary IPC failure"); });
  const api = { listRearmableHotCpuProfiles, rearmHotCpuProfile };
  const onAction = vi.fn<(action: AppNoticeAction) => void>();
  async function mount(offers: HotCpuRearmableCapture[]) {
    listRearmableHotCpuProfiles.mockResolvedValueOnce(offers);
    return mountNotices(api, onAction);
  }

  const firstWindow = await mount(captures);
  const restoreActions = onAction.mock.calls.length;
  if (tryRearm) {
    fireEvent.click(screen.getByRole("button", { name: "Rearm" }));
    await screen.findByText("Could not rearm CPU profiling.");
  }
  onAction.mockClear();
  fireEvent.click(screen.getByRole("button", { name: button }));
  // Neither restoring nor dismissing a batch should rescan the queue per offer.
  expect({ restoreActions, dismissActions: onAction.mock.calls.length }).toEqual({
    restoreActions: 1,
    dismissActions: 1,
  });
  expect(screen.queryByRole("button", { name: "Dismiss notice" })).toBeNull();
  firstWindow.unmount();

  // Main still has the same offers after dismissal, along with an unseen renderer capture.
  const freshCapture = {
    ...finalAttempt,
    profileFilename: "renderer-hot-0005.cpuprofile",
    sessionDirectoryName: "hot-cpu-renderer",
    target: "renderer",
  } as const;
  const reloaded = await mount([...captures, freshCapture]);
  expect(screen.getByText("Renderer CPU profile capture failed")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Previous notice" })).toHaveProperty("disabled", true);
  reloaded.unmount();

  // The same profiler can reach its cap again after Rearm in another window.
  const nextBatch = {
    ...savedCapture,
    profileFilename: "main-hot-0010.cpuprofile",
    profilePath: "/example/main-hot-0010.cpuprofile",
  };
  await mount([nextBatch]);
  expect(screen.getByRole("button", { name: "Rearm" })).toBeTruthy();
  expect(screen.getByText(/Saved main-hot-0010\.cpuprofile/)).toBeTruthy();
});

it("restores an undismissed post-cap warning after the capture toast was dismissed", async () => {
  const warning: HotCpuPostCapEvent = {
    captureCount: 5,
    capturedAt: "2026-11-25T18:01:00.000Z",
    sessionId: "example",
    target: "main",
    rearm: {
      captureLimit: finalAttempt.captureLimit,
      profileFilename: finalAttempt.profileFilename,
      sessionDirectoryName: finalAttempt.sessionDirectoryName,
    },
  };
  let onPostCap: ((event: HotCpuPostCapEvent) => void) | undefined;
  let offer: HotCpuRearmableCapture = savedCapture;
  const api = {
    listRearmableHotCpuProfiles: async () => [offer],
    onHotCpuPostCap: (callback: typeof onPostCap) => { onPostCap = callback; return () => {}; },
    rearmHotCpuProfile: vi.fn(async () => true),
  };
  const first = await mountNotices(api);
  expect(screen.getByText("Main CPU profile captured")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
  offer = { ...savedCapture, postCapWarning: warning };
  act(() => onPostCap?.(warning));
  const warningTitle = "Main process high CPU detected after capture limit";
  expect(screen.getByText(warningTitle)).toBeTruthy();
  first.unmount();

  const reloaded = await mountNotices(api);
  expect(screen.getByText(warningTitle)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Rearm" })).toBeTruthy();
  expect(screen.getByText("1 of 1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
  reloaded.unmount();

  await mountNotices(api);
  expect(screen.queryByRole("button", { name: "Dismiss notice" })).toBeNull();
});

it.each([
  [savedCapture, "Main CPU profile captured"],
  [finalAttempt, "Main CPU profile capture failed"],
] as const)("restores the current Rearm offer on mount (%s)", async (capture, title) => {
  const rearmHotCpuProfile = vi.fn(async () => true);
  const listRearmableHotCpuProfiles = vi.fn(async () => [capture]);
  const dispatch = vi.fn<(action: AppNoticeAction) => void>();
  renderHook(() => useHotCpuProfileNotices({ rearmHotCpuProfile, listRearmableHotCpuProfiles }, dispatch));

  await waitFor(() => expect(dispatch).toHaveBeenCalledOnce());
  const action = dispatch.mock.calls[0][0];
  expect(action).toMatchObject({
    type: "show-durable-batch",
    notices: [{ title, actions: [expect.objectContaining({ label: "Rearm" })] }],
  });
  if (action.type !== "show-durable-batch") throw new Error("Expected a restored capture notice");
  await act(async () => { await action.notices[0]?.actions?.[0].onClick(); });
  expect(rearmHotCpuProfile).toHaveBeenCalledExactlyOnceWith({
    sessionDirectoryName: capture.sessionDirectoryName,
    profileFilename: capture.profileFilename,
  });
});

it("keeps the live offer when the reload snapshot returns late", async () => {
  const snapshot = Promise.withResolvers<HotCpuRearmableCapture[]>();
  let onCaptured: ((event: HotCpuProfileCapturedEvent) => void) | undefined;
  let onFailed: ((event: HotCpuFinalCaptureFailedEvent) => void) | undefined;
  const unsubscribe = vi.fn();
  const api = {
    listRearmableHotCpuProfiles: () => snapshot.promise,
    onHotCpuProfileCaptured: (callback: typeof onCaptured) => { onCaptured = callback; return unsubscribe; },
    onHotCpuFinalCaptureFailed: (callback: typeof onFailed) => { onFailed = callback; return unsubscribe; },
  };
  const dispatch = vi.fn<(action: AppNoticeAction) => void>();
  const { unmount } = renderHook(() => useHotCpuProfileNotices(api, dispatch));
  expect(onCaptured).toBeTypeOf("function");
  expect(onFailed).toBeTypeOf("function");
  act(() => onFailed?.({ ...finalAttempt, profileFilename: "main-hot-0010.cpuprofile" }));
  await act(async () => { snapshot.resolve([savedCapture]); });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    type: "show", notice: expect.objectContaining({ title: "Main CPU profile capture failed" }),
  }));
  unmount();
  expect(unsubscribe).toHaveBeenCalledTimes(2);
});

it("offers the same Rearm on a post-cap notice when the capture notice is gone", async () => {
  let onPostCap: ((event: HotCpuPostCapEvent) => void) | undefined;
  const rearmHotCpuProfile = vi.fn(async () => true);
  const api = {
    rearmHotCpuProfile,
    onHotCpuPostCap: (callback: typeof onPostCap) => { onPostCap = callback; return () => {}; },
  };
  const dispatch = vi.fn<(action: AppNoticeAction) => void>();
  renderHook(() => useHotCpuProfileNotices(api, dispatch));
  const postCap = { captureCount: 5, capturedAt: finalAttempt.capturedAt, sessionId: "session", target: "main" } as const;

  // Without a live offer there is nothing to rearm.
  act(() => onPostCap?.(postCap));
  expect(dispatch.mock.lastCall?.[0]).toMatchObject({ type: "show" });
  const plain = dispatch.mock.lastCall?.[0];
  if (plain?.type !== "show") throw new Error("Expected a post-cap notice");
  expect(plain.notice.actions).toBeUndefined();

  act(() => onPostCap?.({
    ...postCap,
    rearm: {
      captureLimit: 5,
      profileFilename: finalAttempt.profileFilename,
      sessionDirectoryName: finalAttempt.sessionDirectoryName,
    },
  }));
  const action = dispatch.mock.lastCall?.[0];
  if (action?.type !== "show") throw new Error("Expected a post-cap notice");
  expect(action.notice).toMatchObject({
    title: "Main process high CPU detected after capture limit",
    actions: [expect.objectContaining({ label: "Rearm" })],
  });
  await act(async () => { await action.notice.actions?.[0].onClick(); });
  expect(rearmHotCpuProfile).toHaveBeenCalledExactlyOnceWith({
    sessionDirectoryName: finalAttempt.sessionDirectoryName,
    profileFilename: finalAttempt.profileFilename,
  });
  expect(dispatch.mock.lastCall?.[0]).toMatchObject({
    type: "update-durable",
    // Like the capture notice, a rearmed batch no longer claims to be at its limit.
    notice: {
      message: "CPU sampling continues.",
      status: { label: "Rearmed for up to 5 more captures.", state: "success" },
    },
  });
});

it("settles every toast that offers the same Rearm when one of them rearms", async () => {
  let onCaptured: ((event: HotCpuProfileCapturedEvent) => void) | undefined;
  let onPostCap: ((event: HotCpuPostCapEvent) => void) | undefined;
  const rearmHotCpuProfile = vi.fn(async () => true);
  const api = {
    rearmHotCpuProfile,
    onHotCpuProfileCaptured: (callback: typeof onCaptured) => { onCaptured = callback; return () => {}; },
    onHotCpuPostCap: (callback: typeof onPostCap) => { onPostCap = callback; return () => {}; },
  };
  const dispatch = vi.fn<(action: AppNoticeAction) => void>();
  renderHook(() => useHotCpuProfileNotices(api, dispatch));
  act(() => onCaptured?.(savedCapture));
  act(() => onPostCap?.({
    captureCount: 5,
    capturedAt: finalAttempt.capturedAt,
    sessionId: "session",
    target: "main",
    rearm: {
      captureLimit: 5,
      profileFilename: savedCapture.profileFilename,
      sessionDirectoryName: savedCapture.sessionDirectoryName,
    },
  }));
  const shown = dispatch.mock.calls.flatMap(([action]) => action.type === "show" ? [action.notice] : []);
  expect(shown).toHaveLength(2);
  const [capture, postCap] = shown;

  await act(async () => { await postCap.actions?.[0].onClick(); });
  const settled = dispatch.mock.calls.flatMap(([action]) =>
    action.type === "update-durable" && action.notice.status?.state === "success" ? [action.notice] : []);
  // The capture toast no longer offers a Rearm the main process would refuse.
  expect(settled.map((notice) => notice.id).sort()).toEqual([capture.id, postCap.id].sort());
  for (const notice of settled) {
    expect(notice.actions).toBeUndefined();
    expect(notice.status?.label).toBe("Rearmed for up to 5 more captures.");
  }
  expect(rearmHotCpuProfile).toHaveBeenCalledOnce();
});
