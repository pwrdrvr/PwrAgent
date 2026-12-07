import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadEvacuationSnapshot } from "@pwragent/shared/contracts/thread-instance-handoff";
import { EvacuateDialog, evacuationRowStatus, type EvacuationCandidate } from "../EvacuateDialog";
import { buildEvacuationCandidates, EvacuationHost } from "../EvacuationHost";
import type { FindThreadHandoffRepository } from "../SendThreadToMachineDialog";
import type { ThreadHandoffTarget } from "../thread-handoff-targets";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const TARGETS: ThreadHandoffTarget[] = [
  { instanceId: "pwr_studio", label: "studio-mac", shortLabel: "Studio", availability: "available" },
  { instanceId: "pwr_old", label: "old-mbp", availability: "needs-update" },
];

const PWRAGENT = { kind: "directory" as const, label: "PwrAgent", repositoryKey: "github.com/pwrdrvr/pwragent" };
const SPIKE = { kind: "directory" as const, label: "spike", path: "/src/spike" };

const CANDIDATES: EvacuationCandidate[] = [
  { key: "codex:idle", backend: "codex", threadId: "idle", title: "Old idea", state: "idle" },
  { key: "codex:run", backend: "codex", threadId: "run", title: "Fix flaky queue test", state: "running", project: PWRAGENT },
  { key: "claude:att", backend: "claude", threadId: "att", title: "Review stack layer 3", state: "attention", project: PWRAGENT },
  { key: "acp:grok:spike", backend: "acp:grok", threadId: "spike", title: "Spike: tart labs", state: "unread", project: SPIKE },
  { key: "codex:locked", backend: "codex", threadId: "locked", title: "Nightly monitor", state: "idle", unavailableReason: "Locked" },
];

const findRepository: FindThreadHandoffRepository = async (_instanceId, project) =>
  project.label === "PwrAgent" ? { path: "/Users/me/src/PwrAgnt", matchedBy: "origin" } : undefined;

function renderDialog(overrides: Partial<Parameters<typeof EvacuateDialog>[0]> = {}) {
  const props = {
    candidates: CANDIDATES,
    targets: TARGETS,
    findRepository,
    onStart: vi.fn(),
    onCancelRun: vi.fn(),
    onRetryFailed: vi.fn(),
    onQuit: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  render(<EvacuateDialog {...props} />);
  return props;
}

describe("EvacuateDialog", () => {
  it("selects active work by default and moves threads whose repository it found", async () => {
    const props = renderDialog({ initialQuitWhenDone: true });
    await waitFor(() => expect(screen.getAllByText("PwrAgent")).toHaveLength(2));
    // Running and Attention are selected; idle is not; the unread Grok thread
    // has no repository on Studio, so it waits for a path.
    expect(screen.getByRole("checkbox", { name: "Fix flaky queue test" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("checkbox", { name: "Old idea" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("checkbox", { name: "Spike: tart labs" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByText("Locked")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: "Nightly monitor" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Quit PwrAgent when every thread has moved" })).toHaveAttribute("aria-checked", "true");

    fireEvent.click(screen.getByRole("button", { name: "Move 2 Threads and Quit" }));
    expect(props.onStart).toHaveBeenCalledWith({
      targetInstanceId: "pwr_studio",
      targetLabel: "Studio",
      quitWhenDone: true,
      defaults: { summaryMode: "agent" },
      threads: [
        { backend: "codex", threadId: "run", title: "Fix flaky queue test", targetRepositoryPath: "/Users/me/src/PwrAgnt" },
        { backend: "claude", threadId: "att", title: "Review stack layer 3", targetRepositoryPath: "/Users/me/src/PwrAgnt" },
      ],
    });
  });

  it("takes a typed path for a project the receiver lacks", async () => {
    const props = renderDialog();
    await waitFor(() => expect(screen.getByRole("button", { name: "Choose path" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Choose path" }));
    const pathInput = screen.getByRole("textbox", { name: "Repository path on Studio for spike" });
    fireEvent.change(pathInput, { target: { value: "/w/spike" } });
    fireEvent.blur(pathInput);
    // After blur, an Edit path button lets the operator inspect, change, or clear the typed path.
    fireEvent.click(screen.getByRole("button", { name: "Edit path" }));
    const reopenedInput = screen.getByRole("textbox", { name: "Repository path on Studio for spike" });
    expect(reopenedInput).toHaveValue("/w/spike");
    fireEvent.change(reopenedInput, { target: { value: "/w/spike-fixed" } });
    fireEvent.blur(reopenedInput);
    // Unread threads are selected by default; a path is all it was missing.
    expect(screen.getByRole("checkbox", { name: "Spike: tart labs" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("radio", { name: "Transcript digest" }));
    fireEvent.click(screen.getByRole("button", { name: "Move 3 Threads to Studio" }));
    expect(props.onStart).toHaveBeenCalledWith(expect.objectContaining({
      defaults: { summaryMode: "digest" },
      threads: expect.arrayContaining([
        { backend: "acp:grok", threadId: "spike", title: "Spike: tart labs", targetRepositoryPath: "/w/spike-fixed" },
      ]),
    }));
  });

  it("lets a cleared typed path return to Choose path", async () => {
    renderDialog();
    await waitFor(() => expect(screen.getByRole("button", { name: "Choose path" })).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Choose path" }));
    const input = screen.getByRole("textbox", { name: "Repository path on Studio for spike" });
    fireEvent.change(input, { target: { value: "/w/typo" } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole("button", { name: "Edit path" }));
    const edit = screen.getByRole("textbox", { name: "Repository path on Studio for spike" });
    fireEvent.change(edit, { target: { value: "" } });
    fireEvent.blur(edit);
    expect(screen.getByRole("button", { name: "Choose path" })).toBeInTheDocument();
  });

  it("explains why it cannot start with nothing selected", () => {
    renderDialog({ candidates: [CANDIDATES[0]!] });
    expect(screen.getByRole("status")).toHaveTextContent("Select at least one thread.");
    expect(screen.getByRole("button", { name: "Move 0 Threads to Studio" })).toBeDisabled();
  });

  const run = (overrides: Partial<ThreadEvacuationSnapshot> = {}): ThreadEvacuationSnapshot => ({
    evacuationId: "e1", targetInstanceId: "pwr_studio", targetLabel: "Studio", phase: "running", quitWhenDone: true, startedAt: 1,
    threads: [
      { backend: "codex", threadId: "run", title: "Fix flaky queue test", handoffId: "h1", status: "moved",
        result: { handoffId: "h1", sourceThreadId: "run", instanceId: "pwr_studio", backend: "codex", threadId: "n1", directoryPath: "/w", sourceArchived: false, sourceLocked: true, warnings: [] } },
      { backend: "claude", threadId: "att", title: "Review stack layer 3", handoffId: "h2", status: "transferring",
        progress: { handoffId: "h2", sourceThreadId: "att", phase: "send", bytesSent: 44, bytesTotal: 100, link: "connected", cancelable: true, transport: "resumable" } },
    ],
    ...overrides,
  });

  it("shows a running move's aggregate and each thread's status in words", () => {
    const props = renderDialog({ snapshot: run() });
    const bar = screen.getByRole("progressbar", { name: "Threads moved" });
    expect(bar).toHaveAttribute("aria-valuenow", "1");
    expect(bar).toHaveAttribute("aria-valuemax", "2");
    expect(screen.getByText("Sending 44%")).toBeInTheDocument();
    expect(screen.getByText("Quits when every thread has moved.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel Remaining" }));
    expect(props.onCancelRun).toHaveBeenCalledWith("e1");
  });

  it("offers Retry Failed and Quit Anyway after a partial move, and never quits on its own", () => {
    vi.useFakeTimers();
    const snapshot = run({ phase: "partial" });
    snapshot.threads[1] = { ...snapshot.threads[1]!, status: "failed", error: "Studio can't reach commit 3f9a1c2.", progress: undefined };
    const props = renderDialog({ snapshot });
    expect(screen.getByText("Studio can't reach commit 3f9a1c2.")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(props.onQuit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry Failed" }));
    expect(props.onRetryFailed).toHaveBeenCalledWith("e1");
    fireEvent.click(screen.getByRole("button", { name: "Quit Anyway" }));
    expect(props.onQuit).toHaveBeenCalledOnce();
  });

  it("quits after a short countdown once everything moved, unless asked to stay open", () => {
    vi.useFakeTimers();
    const done = run({ phase: "done" });
    done.threads[1] = { ...done.threads[1]!, status: "moved", progress: undefined };
    const props = renderDialog({ snapshot: done });
    expect(screen.getByText("Quitting in 5 s")).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(props.onQuit).toHaveBeenCalledOnce();

    cleanup();
    const stay = renderDialog({ snapshot: done });
    fireEvent.click(screen.getByRole("button", { name: "Stay Open" }));
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(stay.onQuit).not.toHaveBeenCalled();
  });
});

describe("evacuationRowStatus", () => {
  it.each([
    [{ status: "summarizing", progress: { summarize: "wrap_up" } }, "Wrapping up"],
    [{ status: "summarizing" }, "Summarizing"],
    [{ status: "transferring", progress: { phase: "package" } }, "Packaging"],
    [{ status: "transferring", progress: { phase: "send", link: "waiting" } }, "Waiting for the connection"],
    [{ status: "transferring", progress: { phase: "import" } }, "Opening"],
    [{ status: "transferring", progress: { phase: "lock" } }, "Locking here"],
    [{ status: "queued" }, "Queued"],
  ] as const)("%o reads %s", (thread, text) => {
    expect(evacuationRowStatus({ backend: "codex", threadId: "t", handoffId: "h", ...thread } as never)).toBe(text);
  });
});

describe("EvacuationHost", () => {
  it("does not restore a finished run or auto-quit when reopened after Close", async () => {
    vi.useFakeTimers();
    let openHandler: ((request: { quitWhenDone?: boolean }) => void) | undefined;
    const finished: ThreadEvacuationSnapshot = {
      evacuationId: "e-done", targetInstanceId: "pwr_studio", targetLabel: "Studio", phase: "done", quitWhenDone: true, startedAt: 1,
      threads: [
        { backend: "codex", threadId: "run", title: "Fix flaky queue test", handoffId: "h1", status: "moved",
          result: { handoffId: "h1", sourceThreadId: "run", instanceId: "pwr_studio", backend: "codex", threadId: "n1", directoryPath: "/w", sourceArchived: false, sourceLocked: true, warnings: [] } },
      ],
    };
    const quitApp = vi.fn();
    render(
      <EvacuationHost
        desktopApi={{
          onOpenEvacuation: (listener) => { openHandler = listener; return () => undefined; },
          onThreadEvacuationUpdated: () => () => undefined,
          readThreadEvacuation: async () => finished,
          startThreadEvacuation: vi.fn(),
          cancelThreadEvacuation: vi.fn(),
          retryFailedThreadEvacuation: vi.fn(),
          quitApp,
        }}
        threads={[]}
        projectFor={() => undefined}
        targets={TARGETS}
        findRepository={findRepository}
        loadTargetBackends={async () => []}
        showThread={vi.fn()}
      />,
    );
    act(() => openHandler?.({}));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "Move Work to Another Machine" })).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(quitApp).not.toHaveBeenCalled();
  });

  it("marks threads with scheduled actions unavailable in buildEvacuationCandidates", () => {
    const candidates = buildEvacuationCandidates(
      [
        { id: "t1", source: "codex", title: "Has scheduled", linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
        { id: "t2", source: "claude", title: "Scheduled start", linkedDirectories: [], scheduledStart: { scheduledFor: 100, state: "scheduled" }, inbox: { inInbox: false, isUnread: false } } as never,
        { id: "t3", source: "codex", title: "Plain idle", linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
      ],
      () => undefined,
      { "codex:t1": "scheduled" },
    );
    expect(candidates.map((c) => [c.threadId, c.unavailableReason])).toEqual([
      ["t1", "Scheduled actions"],
      ["t2", "Scheduled actions"],
      ["t3", undefined],
    ]);
  });
});
