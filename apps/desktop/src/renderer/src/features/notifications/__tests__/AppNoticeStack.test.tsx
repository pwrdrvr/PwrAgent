import "@testing-library/jest-dom/vitest";
import { useReducer, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppNoticeStack } from "../AppNoticeStack";
import type { AppNoticeToastNotice } from "../AppNoticeToast";
import { buildHotCpuCaptureNotice, buildHotCpuPostCapNotice } from "../hot-cpu-profile-notice";
import { buildSpendAlertNotice } from "../spend-alert-notice";
import { appNoticeReducer, INITIAL_APP_NOTICE_STATE } from "../app-notice-state";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("AppNoticeStack", () => {
  it("records queued cards separately from the displayed and dismissed ones", () => {
    const recordToastHistory = vi.fn();
    vi.stubGlobal("pwragent", { recordToastHistory });
    const approval = { id: "operator-approval:fixture-id", title: "Approval", message: "Fixture prompt", autoDismiss: false };
    const warning = { id: "config-file-invalid", title: "Settings", message: "Fixture error", autoDismiss: false };
    const dismiss = vi.fn();
    render(<AppNoticeStack durableNotices={[approval, warning]} onDismissDurable={dismiss} />);
    const observations = () => recordToastHistory.mock.calls.map(([{ category, phase }]) => [category, phase]);

    expect(observations()).toEqual([
      ["approval", "queued"], ["configuration", "queued"], ["approval", "displayed"],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Next notice" }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(observations().slice(3)).toEqual([
      ["configuration", "displayed"], ["configuration", "dismissed"],
    ]);
    expect(dismiss).toHaveBeenCalledWith(warning.id);
    expect(JSON.stringify(recordToastHistory.mock.calls)).not.toContain("Fixture error");
  });

  it.each(["before saving", "while saving"])("isolates a same-slot warning replacement %s", async (timing) => {
    vi.useFakeTimers();
    const save = Promise.withResolvers<boolean>();
    const onSuppress = vi.fn((_id: string) => save.promise);
    const warning = (message: string) => ({
      type: "codex-stream-event" as const,
      threadLabel: "Warning fixture thread",
      notification: { method: "warning", params: { threadId: "thread-1", turnId: "turn-1", message } },
    });
    function Stack() {
      const [state, dispatch] = useReducer(appNoticeReducer, INITIAL_APP_NOTICE_STATE);
      return <>
        <button onClick={() => dispatch(warning("Original warning"))}>Original</button>
        <button onClick={() => dispatch(warning("Replacement warning"))}>Replacement</button>
        <AppNoticeStack
          durableNotices={state.durable}
          onDismissDurable={(id) => dispatch({ type: "dismiss", id })}
          transientNotices={state.transient.map((notice) => ({
            notice,
            onDismiss: () => dispatch({ type: "dismiss-notice", notice }),
          }))}
          onSuppressCodexWarning={onSuppress}
        />
      </>;
    }
    render(<Stack />);
    fireEvent.click(screen.getByRole("button", { name: "Original" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Don't show again" }));
    const warningId = screen.getByRole("status").getAttribute("data-notice-id");
    const saving = timing === "while saving";
    act(() => vi.advanceTimersByTime(saving ? 9_000 : 8_000));
    fireEvent.click(screen.getByRole("button", { name: "Replacement" }));
    await act(async () => save.resolve(true));

    expect(screen.getByRole("status")).toHaveAttribute("data-notice-id", warningId);
    expect(screen.getByText("Replacement warning")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Don't show again" })).not.toBeChecked();
    act(() => vi.advanceTimersByTime(8_999));
    expect(screen.getByText("Replacement warning")).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(screen.queryByText("Replacement warning")).not.toBeInTheDocument();
    expect(onSuppress.mock.calls).toEqual(saving ? [[JSON.stringify(["Original warning", "", "", "", ""])]] : []);
  });

  it("starts both suppression writes when checked warnings expire together", async () => {
    vi.useFakeTimers();
    const firstSave = Promise.withResolvers<boolean>();
    const secondSave = Promise.withResolvers<boolean>();
    const onSuppress = vi.fn((id: string) => id === "first" ? firstSave.promise : secondSave.promise);
    const dismissFirst = vi.fn();
    const dismissSecond = vi.fn();
    render(<AppNoticeStack
      durableNotices={[]}
      onDismissDurable={vi.fn()}
      transientNotices={[
        { notice: { id: "first", title: "Codex warning", message: "First", warningSuppressionId: "first" }, onDismiss: dismissFirst },
        { notice: { id: "second", title: "Codex warning", message: "Second", warningSuppressionId: "second" }, onDismiss: dismissSecond },
      ]}
      onSuppressCodexWarning={onSuppress}
    />);
    for (const checkbox of screen.getAllByRole("checkbox", { name: "Don't show again" })) fireEvent.click(checkbox);
    act(() => vi.advanceTimersByTime(9_000));
    expect(onSuppress.mock.calls).toEqual([["first"], ["second"]]);
    expect(dismissFirst).not.toHaveBeenCalled();
    expect(dismissSecond).not.toHaveBeenCalled();

    await act(async () => secondSave.resolve(true));
    expect(dismissFirst).not.toHaveBeenCalled();
    expect(dismissSecond).toHaveBeenCalledOnce();
    await act(async () => firstSave.resolve(true));
    expect(dismissFirst).toHaveBeenCalledOnce();
  });

  it("keeps a focused Rearm button on its original process until focus leaves the notice", () => {
    const rearmMain = vi.fn();
    const rearmRenderer = vi.fn();
    const main = {
      id: "main", title: "Main CPU profile captured", message: "Capture limit reached",
      revealOnArrival: true, actions: [{ label: "Rearm", onClick: rearmMain }],
    };
    const renderer = {
      ...main, id: "renderer", title: "Renderer CPU profile captured",
      actions: [{ label: "Rearm", onClick: rearmRenderer }],
    };
    const onDismissDurable = () => {};
    const { rerender } = render(<AppNoticeStack durableNotices={[main]} onDismissDurable={onDismissDurable} />);
    const button = screen.getByRole("button", { name: "Rearm" });
    act(() => button.focus());
    rerender(<AppNoticeStack durableNotices={[main, renderer]} onDismissDurable={onDismissDurable} />);

    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(rearmMain).toHaveBeenCalledOnce();
    expect(rearmRenderer).not.toHaveBeenCalled();
    expect(screen.getByText(main.title)).toBeInTheDocument();

    const copy = screen.getByRole("button", { name: "Copy notice" });
    act(() => copy.focus());
    expect(screen.getByText(main.title)).toBeInTheDocument();
    act(() => copy.blur());
    expect(screen.getByText(renderer.title)).toBeInTheDocument();
  });

  it("shows a post-cap CPU notice on arrival and leaves subsequent navigation in the operator's control", () => {
    const capture = { id: "capture", title: "CPU profile captured", message: "Saved", autoDismiss: false };
    const postCap = buildHotCpuPostCapNotice({
      captureCount: 5,
      capturedAt: "2026-11-25T18:00:00.000Z",
      sessionId: "test-session",
      target: "main",
    });
    const onDismissDurable = () => {};
    const { rerender } = render(
      <AppNoticeStack durableNotices={[capture]} onDismissDurable={onDismissDurable} />,
    );
    expect(screen.getByText(capture.title)).toBeInTheDocument();

    rerender(<AppNoticeStack durableNotices={[capture, postCap]} onDismissDurable={onDismissDurable} />);
    expect(screen.getByText("Main CPU high after capture limit")).toBeInTheDocument();
    expect(screen.getByText("Detected")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Previous notice" }));
    rerender(<AppNoticeStack durableNotices={[capture, { ...postCap }]} onDismissDurable={onDismissDurable} />);
    expect(screen.getByText(capture.title)).toBeInTheDocument();
  });

  it("offers Rearm on the final capture and confirms the new capture budget", async () => {
    const event = {
      capturedAt: "2026-11-25T18:00:00.000Z",
      profileFilename: "main-hot-0005.cpuprofile",
      profilePath: "/example/main-hot-0005.cpuprofile",
      sessionDirectory: "/example",
      sessionDirectoryName: "hot-cpu-example",
      target: "main" as const,
      triggerConsecutiveSamples: 3,
      triggerCpuPercent: 68,
      triggerMode: "sustained" as const,
      triggerThresholdPercent: 50,
    };
    const request = Promise.withResolvers<boolean>();
    const rearm = vi.fn(() => request.promise);

    function Harness() {
      const [notice, setNotice] = useState(() => buildHotCpuCaptureNotice(
        { ...event, captureLimit: 5 }, rearm, (updated) => setNotice(updated),
      ));
      return <AppNoticeStack durableNotices={[notice]} onDismissDurable={() => {}} />;
    }

    expect(buildHotCpuCaptureNotice(event, rearm, vi.fn()).actions).toBeUndefined();
    render(<Harness />);
    fireEvent.click(screen.getByRole("button", { name: "Rearm" }));
    expect(rearm).toHaveBeenCalledExactlyOnceWith({
      sessionDirectoryName: event.sessionDirectoryName,
      profileFilename: event.profileFilename,
    });
    expect(screen.getByText("Rearming CPU profiling…")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rearm" })).not.toBeInTheDocument();
    request.resolve(true);
    expect(await screen.findByText("Rearmed for up to 5 more captures.")).toBeInTheDocument();
  });

  it("navigates durable notices in order and dismisses each one independently", async () => {
    const initial: AppNoticeToastNotice[] = [
      { id: "first", title: "First", message: "One", autoDismiss: false },
      { id: "second", title: "Second", message: "Two", autoDismiss: false },
      { id: "third", title: "Third", message: "Three", autoDismiss: false },
    ];

    function Harness() {
      const [notices, setNotices] = useState(initial);
      return (
        <AppNoticeStack
          durableNotices={notices}
          onDismissDurable={(id) => {
            setNotices((current) => current.filter((notice) => notice.id !== id));
          }}
        />
      );
    }

    render(<Harness />);

    expect(screen.getByText("First")).toBeInTheDocument();
    expect(screen.queryByText("Second")).not.toBeInTheDocument();
    expect(screen.getByText("1 of 3")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous notice" }))
      .toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Next notice" }));
    expect(screen.getByText("Second")).toBeInTheDocument();
    expect(screen.getByText("2 of 3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(await screen.findByText("Third")).toBeInTheDocument();
    expect(screen.getByText("2 of 2")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Previous notice" }));
    expect(screen.getByText("First")).toBeInTheDocument();
    expect(screen.queryByText("Second")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(await screen.findByText("Third")).toBeInTheDocument();
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous notice" }))
      .toBeDisabled();
    expect(screen.getByRole("button", { name: "Next notice" }))
      .toBeDisabled();
  });

  it("continues at the active position when a custom dismissal follows a background removal", () => {
    const earlier = { id: "earlier", title: "Earlier notice", message: "One" };
    const next = { id: "next", title: "Next notice", message: "Three" };
    const last = { id: "last", title: "Last notice", message: "Four" };
    const onDismissDurable = vi.fn();
    function Harness({ showEarlier }: { showEarlier: boolean }) {
      const [showCapture, setShowCapture] = useState(true);
      const capture = {
        id: "capture",
        title: "CPU profile captured",
        message: "Two",
        autoDismiss: false,
        revealOnArrival: true,
        onDismiss: () => setShowCapture(false),
      };
      return <AppNoticeStack
        durableNotices={[...(showEarlier ? [earlier] : []), ...(showCapture ? [capture] : []), next, last]}
        onDismissDurable={onDismissDurable}
      />;
    }
    const { rerender } = render(<Harness showEarlier />);
    expect(screen.getByText("2 of 4")).toBeInTheDocument();
    rerender(<Harness showEarlier={false} />);
    expect(screen.getByText("CPU profile captured")).toBeInTheDocument();
    expect(screen.getByText("1 of 3")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(screen.getByText("Next notice")).toBeInTheDocument();
    expect(onDismissDurable).not.toHaveBeenCalled();
  });

  it("dismisses every notice in the active notice group", async () => {
    const costGroup = {
      key: "thread-cost",
      label: "cost notices",
    };
    const initial = [
      {
        autoDismiss: false,
        dismissGroup: costGroup,
        id: "cost-a",
        message: "One",
        title: "Cost A",
      },
      {
        autoDismiss: false,
        dismissGroup: costGroup,
        id: "cost-b",
        message: "Two",
        title: "Cost B",
      },
      {
        autoDismiss: false,
        id: "failure",
        message: "Three",
        title: "Turn failed",
      },
    ] as AppNoticeToastNotice[];

    function Harness() {
      const [notices, setNotices] = useState(initial);
      return (
        <AppNoticeStack
          durableNotices={notices}
          onDismissDurable={(id) => {
            setNotices((current) => current.filter((notice) => notice.id !== id));
          }}
        />
      );
    }

    render(<Harness />);

    fireEvent.click(screen.getByRole("button", {
      name: "Dismiss all cost notices",
    }));

    expect(await screen.findByText("Turn failed")).toBeInTheDocument();
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
    expect(screen.queryByText("Cost A")).not.toBeInTheDocument();
    expect(screen.queryByText("Cost B")).not.toBeInTheDocument();
  });

  it("navigates and dismisses matching thread ids from separate peers independently", async () => {
    const alert = {
      alertId: "spend-alert:thread:codex:thread-a:25000000",
      createdAt: 1_800_000_000_000,
      currency: "USD" as const,
      kind: "thread-spend" as const,
      spendMicros: 31_000_000,
      threadId: "thread-a",
      thresholdMicros: 25_000_000,
    };
    const initial = [
      {
        ...buildSpendAlertNotice({
          alert,
          backend: "codex",
          instanceId: "peer-a",
        }),
        title: "Peer A spend",
      },
      {
        ...buildSpendAlertNotice({
          alert,
          backend: "codex",
          instanceId: "peer-b",
        }),
        title: "Peer B spend",
      },
    ];
    expect(initial[0]?.id).not.toBe(initial[1]?.id);

    function Harness() {
      const [notices, setNotices] = useState(initial);
      return (
        <AppNoticeStack
          durableNotices={notices}
          onDismissDurable={(id) => {
            setNotices((current) => current.filter((notice) => notice.id !== id));
          }}
        />
      );
    }

    render(<Harness />);

    expect(screen.getByText("Peer A spend")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Next notice" }));
    expect(screen.getByText("Peer B spend")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
    expect(await screen.findByText("Peer A spend")).toBeInTheDocument();
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
  });
});
