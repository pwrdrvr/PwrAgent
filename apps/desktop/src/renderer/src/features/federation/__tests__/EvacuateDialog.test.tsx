import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ThreadEvacuationSnapshot } from "@pwragent/shared/contracts/thread-instance-handoff";
import { _resetKeybindingsStoreForTests } from "../../../lib/keybindings-store";
import { EvacuateDialog, evacuationRowStatus, type EvacuationCandidate } from "../EvacuateDialog";
import { buildEvacuationCandidates, EvacuationHost, EvacuationToast } from "../EvacuationHost";
import { openEvacuation, resetEvacuationUi } from "../evacuation-ui-store";
import type { FindThreadHandoffRepository } from "../SendThreadToMachineDialog";
import type { ThreadHandoffTarget } from "../thread-handoff-targets";

afterEach(() => {
  cleanup();
  resetEvacuationUi();
  _resetKeybindingsStoreForTests();
  delete (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget;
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

  it("folds unavailable machines and handoff options until asked", async () => {
    renderDialog();
    await waitFor(() => expect(screen.getAllByText("PwrAgent")).toHaveLength(2));
    expect(screen.getByRole("radio", { name: "Studio" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("radio", { name: /^old-mbp/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "1 unavailable machine" }));
    expect(screen.getByRole("radio", { name: /^old-mbp/ })).toBeDisabled();

    const options = screen.getByRole("button", { name: /^Handoff options/ });
    expect(options).toHaveAttribute("aria-expanded", "false");
    expect(options).toHaveTextContent("Same agent as each thread · Agent writes the summary");
    expect(screen.queryByRole("radio", { name: "Transcript digest" })).toBeNull();
    fireEvent.click(options);
    expect(screen.getByRole("radio", { name: "Transcript digest" })).toBeInTheDocument();
  });

  it("gives every name that can truncate its full text as a portal tooltip", async () => {
    // A layout search over rendered markup found these clipped with no way
    // to read them: each is one unbroken word from another machine or agent.
    const machine = "buildfarm_macstudio_m4ultra_rack07_internal_example_corp_lan";
    const agent = "acp:enterprise_internal_coding_agent_with_a_very_long_identifier";
    const reason = "Scheduled_action_pending_on_the_nightly_dependency_refresh_automation";
    renderDialog({
      targets: [{ instanceId: "pwr_long", label: machine, availability: "available" }],
      candidates: [
        { key: "long:agent", backend: agent as never, threadId: "a", title: "Agent thread", state: "running", project: PWRAGENT },
        { key: "codex:reason", backend: "codex", threadId: "r", title: "Reason thread", state: "idle", unavailableReason: reason },
      ],
      loadTargetBackends: async () => [{ kind: "acp:long", label: agent, available: true, executionModes: [] }] as never,
    });
    await waitFor(() => expect(screen.getByText("PwrAgent")).toBeInTheDocument());
    expect(screen.getByText(machine)).toHaveAttribute("data-tooltip", machine);
    expect(screen.getByText("Enterprise_internal_coding_agent_with_a_very_long_identifier"))
      .toHaveAttribute("data-tooltip", "Enterprise_internal_coding_agent_with_a_very_long_identifier");
    expect(screen.getByText(reason)).toHaveAttribute("data-tooltip", reason);
    expect(screen.getByText("PwrAgent")).toHaveAttribute("data-tooltip", "PwrAgent\n/Users/me/src/PwrAgnt");
    const move = screen.getByRole("button", { name: `Move 1 Thread to ${machine}` });
    expect(move).toHaveAttribute("data-tooltip", `Move 1 Thread to ${machine}`);
    const summary = "Same agent as each thread · Agent writes the summary";
    expect(screen.getByText(summary)).toHaveAttribute("data-tooltip", summary);
    fireEvent.click(screen.getByRole("button", { name: /^Handoff options/ }));
    await waitFor(() => {
      fireEvent.click(screen.getByRole("combobox", { name: "Continue with" }));
      expect(screen.getByRole("option", { name: agent })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("option", { name: agent }));
    expect(screen.getByRole("combobox", { name: "Continue with" }).querySelector(".select-trigger__value"))
      .toHaveAttribute("data-tooltip", agent);
  });

  it("keeps the title and Open button's full machine name in a finished move", () => {
    const machine = "buildfarm_macstudio_m4ultra_rack07_internal_example_corp_lan";
    renderDialog({
      onOpenResult: vi.fn(),
      snapshot: {
        evacuationId: "e1", targetInstanceId: "pwr_long", targetLabel: machine, phase: "done", quitWhenDone: false, startedAt: 1,
        threads: [{ backend: "codex", threadId: "run", title: "Fix flaky queue test", handoffId: "h1", status: "moved",
          result: { handoffId: "h1", sourceThreadId: "run", instanceId: "pwr_long", backend: "codex", threadId: "moved",
            directoryPath: "/w", sourceArchived: false, warnings: [] } }],
      },
    });
    expect(screen.getByRole("heading", { name: `Moved 1 thread to ${machine}` }))
      .toHaveAttribute("data-tooltip", `Moved 1 thread to ${machine}`);
    expect(screen.getByRole("button", { name: `Open on ${machine}` })).toHaveAttribute("data-tooltip", `Open on ${machine}`);
  });

  it("lists the remaining machines when the last available one leaves", () => {
    // Review: the folded state was seeded at open, so losing the only
    // available machine left an empty list and no disclosure to open it.
    const props = {
      candidates: [{ key: "codex:t", backend: "codex" as const, threadId: "t", title: "Task", state: "running" as const }],
      onStart: vi.fn(), onCancelRun: vi.fn(), onRetryFailed: vi.fn(), onQuit: vi.fn(), onClose: vi.fn(),
    };
    const { rerender } = render(<EvacuateDialog {...props} targets={TARGETS} />);
    expect(screen.queryByRole("radio", { name: /^old-mbp/ })).toBeNull();
    // Studio is revoked: it leaves the targets altogether.
    rerender(<EvacuateDialog {...props} targets={[TARGETS[1]!]} />);
    expect(screen.getByRole("radio", { name: /^old-mbp/ })).toBeDisabled();
  });

  it("warns about the wrap-up only when a chosen thread is running", async () => {
    // Review: the warning moved into the folded options, so moving running
    // threads no longer said their turns would be cut off.
    renderDialog();
    await waitFor(() => expect(screen.getAllByText("PwrAgent")).toHaveLength(2));
    const note = "Running turns get 2 min to wrap up and write their summary.";
    expect(screen.getByRole("button", { name: /^Handoff options/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText(note)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: "Fix flaky queue test" }));
    expect(screen.queryByText(note)).toBeNull();
  });

  it("lists unavailable machines when none can take work", () => {
    renderDialog({ targets: [{ instanceId: "pwr_old", label: "old-mbp", availability: "offline" }] });
    expect(screen.getByRole("radio", { name: /^old-mbp/ })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /unavailable machine/ })).toBeNull();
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
    fireEvent.click(screen.getByRole("button", { name: /^Handoff options/ }));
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

  it("does not re-run findRepository lookups on repeated parent renders while open", async () => {
    let openHandler: ((request: { quitWhenDone?: boolean }) => void) | undefined;
    const findRepo = vi.fn<FindThreadHandoffRepository>(async (_id, project) => ({
      path: `/remote/${project.label}`,
      matchedBy: "origin",
    }));
    const desktopApi = {
      onOpenEvacuation: (listener: (request: { quitWhenDone?: boolean }) => void) => {
        openHandler = listener;
        return () => undefined;
      },
      onThreadEvacuationUpdated: () => () => undefined,
      readThreadEvacuation: async () => null,
      startThreadEvacuation: vi.fn(),
      cancelThreadEvacuation: vi.fn(),
      retryFailedThreadEvacuation: vi.fn(),
      quitApp: vi.fn(),
    };
    const makeThreads = (tick: number) =>
      Array.from({ length: 5 }, (_, index) => ({
        id: `t-${index}`,
        source: "codex" as const,
        title: `Thread ${index} (${tick})`,
        threadStatus: "active" as const,
        linkedDirectories: [{ id: `d-${index}`, kind: "directory" as const, label: `repo-${index}`, path: `/local/repo-${index}` }],
      })) as never[];
    const projectFor = (thread: { linkedDirectories: Array<{ label: string; path: string }> }) => ({
      kind: "directory" as const,
      label: thread.linkedDirectories[0]!.label,
      path: thread.linkedDirectories[0]!.path,
      repositoryKey: `github.com/org/${thread.linkedDirectories[0]!.label}`,
    });

    const { rerender } = render(
      <EvacuationHost
        desktopApi={desktopApi}
        threads={makeThreads(0)}
        projectFor={projectFor as never}
        targets={TARGETS}
        findRepository={findRepo}
        loadTargetBackends={async () => []}
        showThread={vi.fn()}
      />,
    );
    await act(async () => {
      openHandler?.({ quitWhenDone: false });
    });
    for (let tick = 1; tick <= 8; tick += 1) {
      rerender(
        <EvacuationHost
          desktopApi={desktopApi}
          threads={makeThreads(tick)}
          projectFor={projectFor as never}
          targets={TARGETS}
          findRepository={findRepo}
          loadTargetBackends={async () => []}
          showThread={vi.fn()}
        />,
      );
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(findRepo).toHaveBeenCalledTimes(5);
  });

  it("opens one path input when multiple rows share a missing project and applies it to all", async () => {
    const shared = { kind: "directory" as const, label: "SharedRepo", repositoryKey: "github.com/org/shared" };
    const onStart = vi.fn();
    renderDialog({
      candidates: [
        { key: "codex:t1", backend: "codex", threadId: "t1", title: "First", state: "running", project: shared },
        { key: "codex:t2", backend: "codex", threadId: "t2", title: "Second", state: "running", project: shared },
      ],
      findRepository: async () => undefined,
      onStart,
    });
    const chooseButtons = await screen.findAllByRole("button", { name: "Choose path" });
    fireEvent.click(chooseButtons[0]!);
    const inputs = screen.getAllByRole("textbox");
    expect(inputs).toHaveLength(1);
    fireEvent.change(inputs[0]!, { target: { value: "/remote/shared" } });
    fireEvent.blur(inputs[0]!);
    fireEvent.click(screen.getByRole("button", { name: "Move 2 Threads to Studio" }));
    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({
      threads: [
        expect.objectContaining({ threadId: "t1", targetRepositoryPath: "/remote/shared" }),
        expect.objectContaining({ threadId: "t2", targetRepositoryPath: "/remote/shared" }),
      ],
    }));
  });

  it("resets backend and model picks when switching to a target that does not offer them", async () => {
    const onStart = vi.fn();
    const twoTargets: ThreadHandoffTarget[] = [
      { instanceId: "pwr_a", label: "Machine A", shortLabel: "Machine A", availability: "available" },
      { instanceId: "pwr_b", label: "Machine B", shortLabel: "Machine B", availability: "available" },
    ];
    renderDialog({
      candidates: [{ key: "codex:t1", backend: "codex", threadId: "t1", title: "Task", state: "running" }],
      targets: twoTargets,
      loadTargetBackends: async (instanceId) => (
        instanceId === "pwr_a"
          ? [{ kind: "claude", label: "Claude", available: true, executionModes: [], launchpadOptions: { models: [{ id: "opus", label: "Opus", reasoningEfforts: ["high"] }], reasoningEfforts: ["high"] } }]
          : [{ kind: "codex", label: "Codex", available: true, executionModes: [], launchpadOptions: { models: [{ id: "gpt-5", label: "GPT-5", reasoningEfforts: ["medium"] }], reasoningEfforts: ["medium"] } }]
      ) as never,
      onStart,
    });
    fireEvent.click(screen.getByRole("button", { name: /^Handoff options/ }));
    await waitFor(() => {
      fireEvent.click(screen.getByRole("combobox", { name: "Continue with" }));
      expect(screen.getByRole("option", { name: "Claude" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("option", { name: "Claude" }));
    fireEvent.click(screen.getByRole("radio", { name: "Machine B" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Move 1 Thread to Machine B" })).toBeEnabled();
    });
    fireEvent.click(screen.getByRole("button", { name: "Move 1 Thread to Machine B" }));
    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({
      targetInstanceId: "pwr_b",
      defaults: { summaryMode: "agent" },
    }));
  });
});

describe("Move Work selection and minimise", () => {
  it("selects exactly the threads a sidebar selection sent", async () => {
    renderDialog({ initialSelectedKeys: ["codex:idle", "claude:att"] });
    await waitFor(() => expect(screen.getAllByText("PwrAgent")).toHaveLength(2));
    expect(screen.getByRole("checkbox", { name: "Old idea" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("checkbox", { name: "Review stack layer 3" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("checkbox", { name: "Fix flaky queue test" })).toHaveAttribute("aria-checked", "false");
  });

  it("minimises a running move on Escape instead of closing it", () => {
    const running: ThreadEvacuationSnapshot = {
      evacuationId: "e1", targetInstanceId: "pwr_studio", targetLabel: "Studio", phase: "running", quitWhenDone: false, startedAt: 1,
      threads: [{ backend: "codex", threadId: "run", title: "Fix flaky queue test", handoffId: "h1", status: "queued" }],
    };
    const props = renderDialog({ snapshot: running, onMinimise: vi.fn() });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(props.onMinimise).toHaveBeenCalledOnce();
    expect(props.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Run in Background" }));
    expect(props.onMinimise).toHaveBeenCalledTimes(2);
  });

  it("runs in the toast stack with its aggregate, expands back, and returns for a quit countdown", async () => {
    let openHandler: ((request: { quitWhenDone?: boolean }) => void) | undefined;
    let update: ((snapshot: ThreadEvacuationSnapshot) => void) | undefined;
    const snapshot = (phase: ThreadEvacuationSnapshot["phase"], moved: number): ThreadEvacuationSnapshot => ({
      evacuationId: "e1", targetInstanceId: "pwr_studio", targetLabel: "Studio", phase, quitWhenDone: true, startedAt: 1,
      threads: Array.from({ length: 7 }, (_, index) => ({
        backend: "codex" as const, threadId: `t${index}`, title: `Thread ${index}`, handoffId: `h${index}`,
        status: index < moved ? "moved" as const : "queued" as const,
      })),
    });
    const cancelThreadEvacuation = vi.fn(async () => undefined);
    const desktopApi = {
      onOpenEvacuation: (listener: (request: { quitWhenDone?: boolean }) => void) => { openHandler = listener; return () => undefined; },
      onThreadEvacuationUpdated: (listener: (next: ThreadEvacuationSnapshot) => void) => { update = listener; return () => undefined; },
      readThreadEvacuation: async () => snapshot("running", 4),
      startThreadEvacuation: vi.fn(),
      cancelThreadEvacuation,
      retryFailedThreadEvacuation: vi.fn(),
      quitApp: vi.fn(),
    };
    render(
      <>
        <EvacuationHost
          desktopApi={desktopApi}
          threads={[]}
          projectFor={() => undefined}
          targets={TARGETS}
          findRepository={findRepository}
          loadTargetBackends={async () => []}
          showThread={vi.fn()}
        />
        <EvacuationToast desktopApi={desktopApi} />
      </>,
    );
    await act(async () => {
      openHandler?.({ quitWhenDone: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "Moving 7 threads to Studio" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Run in Background" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const card = screen.getByRole("status", { name: "" });
    expect(card).toHaveTextContent("Moving 7 threads to Studio");
    expect(screen.getByRole("progressbar", { name: "Threads moved" })).toHaveAttribute("aria-valuenow", "4");
    expect(screen.getByText("4 of 7 moved")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Cancel Remaining" }));
    expect(cancelThreadEvacuation).toHaveBeenCalledWith({ evacuationId: "e1" });

    fireEvent.click(screen.getByRole("button", { name: "Show progress" }));
    expect(screen.getByRole("heading", { name: "Moving 7 threads to Studio" })).toBeInTheDocument();

    // Minimised again, the run finishes: a run that quits comes back for its countdown.
    fireEvent.click(screen.getByRole("button", { name: "Run in Background" }));
    act(() => update?.(snapshot("done", 7)));
    expect(screen.getByRole("heading", { name: "Moved 7 threads to Studio" })).toBeInTheDocument();
    expect(screen.getByText(/Quitting in/)).toBeInTheDocument();
  });

  it("keeps a finished move without quit as its toast until dismissed", async () => {
    let openHandler: ((request: object) => void) | undefined;
    let update: ((snapshot: ThreadEvacuationSnapshot) => void) | undefined;
    const running: ThreadEvacuationSnapshot = {
      evacuationId: "e2", targetInstanceId: "pwr_studio", targetLabel: "Studio", phase: "running", quitWhenDone: false, startedAt: 1,
      threads: [{ backend: "codex", threadId: "t0", title: "Thread", handoffId: "h", status: "queued" }],
    };
    const desktopApi = {
      onOpenEvacuation: (listener: (request: object) => void) => { openHandler = listener; return () => undefined; },
      onThreadEvacuationUpdated: (listener: (next: ThreadEvacuationSnapshot) => void) => { update = listener; return () => undefined; },
      readThreadEvacuation: async () => running,
      startThreadEvacuation: vi.fn(), cancelThreadEvacuation: vi.fn(), retryFailedThreadEvacuation: vi.fn(), quitApp: vi.fn(),
    };
    render(
      <>
        <EvacuationHost desktopApi={desktopApi} threads={[]} projectFor={() => undefined} targets={TARGETS}
          findRepository={findRepository} loadTargetBackends={async () => []} showThread={vi.fn()} />
        <EvacuationToast desktopApi={desktopApi} />
      </>,
    );
    await act(async () => {
      openHandler?.({});
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Run in Background" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Run in Background" }));
    act(() => update?.({ ...running, phase: "done", threads: [{ ...running.threads[0]!, status: "moved" }] }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByText("Moved 1 thread to Studio")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Moved 1 thread to Studio")).toBeNull();
  });

  it("includes explicitly selected settled threads in buildEvacuationCandidates while omitting unselected ones", () => {
    const threads = [
      { id: "s1", source: "codex", title: "Settled chosen", settledAt: 10, linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
      { id: "s2", source: "codex", title: "Settled other", settledAt: 20, linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
      { id: "a1", source: "codex", title: "Active", linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
    ];
    expect(buildEvacuationCandidates(threads, () => undefined).map((c) => c.threadId)).toEqual(["a1"]);
    expect(buildEvacuationCandidates(threads, () => undefined, undefined, ["codex:s1"]).map((c) => c.threadId)).toEqual(["s1", "a1"]);
  });

  it("does not open Move Work from its shortcut or render toast in a Federation viewer window", () => {
    (window as typeof window & { __pwragentFederationTarget?: unknown }).__pwragentFederationTarget = {
      scope: "remote", instanceId: "pwr_studio",
    };
    _resetKeybindingsStoreForTests({
      filePath: "/k",
      overrides: { "threads.move_work_to_machine": ["Mod+Shift+M"] },
    });
    const readThreadEvacuation = vi.fn(async () => null);
    const desktopApi = {
      onOpenEvacuation: vi.fn(() => () => undefined),
      onThreadEvacuationUpdated: vi.fn(() => () => undefined),
      readThreadEvacuation,
      startThreadEvacuation: vi.fn(),
      cancelThreadEvacuation: vi.fn(),
      retryFailedThreadEvacuation: vi.fn(),
      quitApp: vi.fn(),
    };
    render(
      <>
        <EvacuationHost
          desktopApi={desktopApi}
          threads={[]}
          projectFor={() => undefined}
          targets={TARGETS}
          findRepository={findRepository}
          loadTargetBackends={async () => []}
          showThread={vi.fn()}
        />
        <EvacuationToast desktopApi={desktopApi} />
      </>,
    );
    fireEvent.keyDown(window, { key: "M", metaKey: true, shiftKey: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(desktopApi.onOpenEvacuation).not.toHaveBeenCalled();
    expect(desktopApi.onThreadEvacuationUpdated).not.toHaveBeenCalled();
    expect(readThreadEvacuation).not.toHaveBeenCalled();
  });

  it("does not clobber a newer evacuation snapshot with a late readThreadEvacuation response", async () => {
    let openHandler: ((request: object) => void) | undefined;
    let update: ((snapshot: ThreadEvacuationSnapshot) => void) | undefined;
    let resolveRead!: (snapshot: ThreadEvacuationSnapshot | null) => void;
    const staleRunning: ThreadEvacuationSnapshot = {
      evacuationId: "e-race", targetInstanceId: "pwr_studio", targetLabel: "Studio", phase: "running", quitWhenDone: false, startedAt: 1,
      threads: [{ backend: "codex", threadId: "t0", title: "Thread", handoffId: "h", status: "queued" }],
    };
    const newerDone: ThreadEvacuationSnapshot = {
      ...staleRunning, phase: "done",
      threads: [{ ...staleRunning.threads[0]!, status: "moved" }],
    };
    const desktopApi = {
      onOpenEvacuation: (listener: (request: object) => void) => { openHandler = listener; return () => undefined; },
      onThreadEvacuationUpdated: (listener: (next: ThreadEvacuationSnapshot) => void) => { update = listener; return () => undefined; },
      readThreadEvacuation: () => new Promise<ThreadEvacuationSnapshot | null>((resolve) => { resolveRead = resolve; }),
      startThreadEvacuation: vi.fn(), cancelThreadEvacuation: vi.fn(), retryFailedThreadEvacuation: vi.fn(), quitApp: vi.fn(),
    };
    render(
      <EvacuationHost
        desktopApi={desktopApi}
        threads={[]}
        projectFor={() => undefined}
        targets={TARGETS}
        findRepository={findRepository}
        loadTargetBackends={async () => []}
        showThread={vi.fn()}
      />,
    );
    act(() => openHandler?.({}));
    act(() => update?.(newerDone));
    expect(screen.getByRole("heading", { name: "Moved 1 thread to Studio" })).toBeInTheDocument();
    await act(async () => {
      resolveRead(staleRunning);
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "Moved 1 thread to Studio" })).toBeInTheDocument();
  });

  it("clears a stale start error when closed and reopened from a sidebar selection", async () => {
    const startThreadEvacuation = vi.fn().mockRejectedValueOnce(new Error("Target offline"));
    const desktopApi = {
      onOpenEvacuation: () => () => undefined,
      onThreadEvacuationUpdated: () => () => undefined,
      readThreadEvacuation: async () => null,
      startThreadEvacuation,
      cancelThreadEvacuation: vi.fn(),
      retryFailedThreadEvacuation: vi.fn(),
      quitApp: vi.fn(),
    };
    const threads = [
      { id: "t1", source: "codex", title: "Task 1", threadStatus: "active", linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
    ];
    render(
      <EvacuationHost
        desktopApi={desktopApi}
        threads={threads}
        projectFor={() => undefined}
        targets={TARGETS}
        findRepository={findRepository}
        loadTargetBackends={async () => []}
        showThread={vi.fn()}
      />,
    );
    await act(async () => {
      openEvacuation({ threadKeys: ["codex:t1"] });
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name: "Move 1 Thread to Studio" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Target offline");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => {
      openEvacuation({ threadKeys: ["codex:t1"] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("never regresses a live snapshot when start or retry IPC replies resolve after a broadcast", async () => {
    let resolveStart!: (snapshot: ThreadEvacuationSnapshot) => void;
    let resolveRetry!: (snapshot: ThreadEvacuationSnapshot) => void;
    let update: ((snapshot: ThreadEvacuationSnapshot) => void) | undefined;
    const desktopApi = {
      onOpenEvacuation: () => () => undefined,
      onThreadEvacuationUpdated: (listener: (snapshot: ThreadEvacuationSnapshot) => void) => {
        update = listener;
        return () => undefined;
      },
      readThreadEvacuation: async () => null,
      startThreadEvacuation: vi.fn(() => new Promise<ThreadEvacuationSnapshot>((resolve) => {
        resolveStart = resolve;
      })),
      cancelThreadEvacuation: vi.fn(),
      retryFailedThreadEvacuation: vi.fn(() => new Promise<ThreadEvacuationSnapshot>((resolve) => {
        resolveRetry = resolve;
      })),
      quitApp: vi.fn(),
    };
    const threads = [
      { id: "t1", source: "codex", title: "Task 1", threadStatus: "active", linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
    ];
    render(
      <EvacuationHost
        desktopApi={desktopApi}
        threads={threads}
        projectFor={() => undefined}
        targets={TARGETS}
        findRepository={findRepository}
        loadTargetBackends={async () => []}
        showThread={vi.fn()}
      />,
    );
    await act(async () => {
      openEvacuation({});
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name: "Move 1 Thread to Studio" }));

    const startRunning: ThreadEvacuationSnapshot = {
      evacuationId: "e1", revision: 1, targetInstanceId: "pwr_studio", targetLabel: "Studio", phase: "running",
      quitWhenDone: false, startedAt: 1,
      threads: [{ backend: "codex", threadId: "t1", title: "Task 1", handoffId: "h1", status: "queued" }],
    };
    const startPartial: ThreadEvacuationSnapshot = {
      ...startRunning, revision: 2, phase: "partial",
      threads: [{ backend: "codex", threadId: "t1", title: "Task 1", handoffId: "h1", status: "failed", error: "Network drop" }],
    };
    await act(async () => {
      update?.(startPartial);
      resolveStart(startRunning);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Retry Failed" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry Failed" }));
    const retryRunning: ThreadEvacuationSnapshot = {
      ...startRunning, revision: 3, phase: "running",
      threads: [{ backend: "codex", threadId: "t1", title: "Task 1", handoffId: "h2", status: "queued" }],
    };
    const retryDone: ThreadEvacuationSnapshot = {
      ...startRunning, revision: 4, phase: "done",
      threads: [{ backend: "codex", threadId: "t1", title: "Task 1", handoffId: "h2", status: "moved" }],
    };
    await act(async () => {
      update?.(retryDone);
      resolveRetry(retryRunning);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("heading", { name: "Moved 1 thread to Studio" })).toBeInTheDocument();
  });

  it("refreshes picker defaults when reopened with a new request while already open", async () => {
    const desktopApi = {
      onOpenEvacuation: () => () => undefined,
      onThreadEvacuationUpdated: () => () => undefined,
      readThreadEvacuation: async () => null,
      startThreadEvacuation: vi.fn(),
      cancelThreadEvacuation: vi.fn(),
      retryFailedThreadEvacuation: vi.fn(),
      quitApp: vi.fn(),
    };
    const threads = [
      { id: "t1", source: "codex", title: "Task 1", threadStatus: "active", linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
      { id: "t2", source: "codex", title: "Task 2", threadStatus: "idle", linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
    ];
    render(
      <EvacuationHost
        desktopApi={desktopApi}
        threads={threads}
        projectFor={() => undefined}
        targets={TARGETS}
        findRepository={findRepository}
        loadTargetBackends={async () => []}
        showThread={vi.fn()}
      />,
    );
    await act(async () => {
      openEvacuation({ quitWhenDone: false });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("checkbox", { name: "Quit PwrAgent when every thread has moved" }))
      .toHaveAttribute("aria-checked", "false");

    await act(async () => {
      openEvacuation({ quitWhenDone: true, threadKeys: ["codex:t2"] });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("checkbox", { name: "Quit PwrAgent when every thread has moved" }))
      .toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("checkbox", { name: "Task 2" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("checkbox", { name: "Task 1" })).toHaveAttribute("aria-checked", "false");
  });

  it("shows the toast if the dialog was closed while startThreadEvacuation was in flight", async () => {
    let resolveStart!: (snapshot: ThreadEvacuationSnapshot) => void;
    const desktopApi = {
      onOpenEvacuation: () => () => undefined,
      onThreadEvacuationUpdated: () => () => undefined,
      readThreadEvacuation: async () => null,
      startThreadEvacuation: vi.fn(() => new Promise<ThreadEvacuationSnapshot>((resolve) => {
        resolveStart = resolve;
      })),
      cancelThreadEvacuation: vi.fn(),
      retryFailedThreadEvacuation: vi.fn(),
      quitApp: vi.fn(),
    };
    const threads = [
      { id: "t1", source: "codex", title: "Task 1", threadStatus: "active", linkedDirectories: [], inbox: { inInbox: false, isUnread: false } } as never,
    ];
    render(
      <>
        <EvacuationHost
          desktopApi={desktopApi}
          threads={threads}
          projectFor={() => undefined}
          targets={TARGETS}
          findRepository={findRepository}
          loadTargetBackends={async () => []}
          showThread={vi.fn()}
        />
        <EvacuationToast desktopApi={desktopApi} />
      </>,
    );
    await act(async () => {
      openEvacuation({});
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole("button", { name: "Move 1 Thread to Studio" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => {
      resolveStart({
        evacuationId: "e1", revision: 1, targetInstanceId: "pwr_studio", targetLabel: "Studio", phase: "running",
        quitWhenDone: false, startedAt: 1,
        threads: [{ backend: "codex", threadId: "t1", title: "Task 1", handoffId: "h1", status: "queued" }],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: "Moving 1 thread to Studio" })).toBeInTheDocument();
  });

  it("skips rebuilding candidates on thread updates while a run snapshot is displayed", async () => {
    let projectForCalls = 0;
    let update: ((snapshot: ThreadEvacuationSnapshot) => void) | undefined;
    const desktopApi = {
      onOpenEvacuation: () => () => undefined,
      onThreadEvacuationUpdated: (listener: (snapshot: ThreadEvacuationSnapshot) => void) => {
        update = listener;
        return () => undefined;
      },
      readThreadEvacuation: async () => null,
      startThreadEvacuation: vi.fn(),
      cancelThreadEvacuation: vi.fn(),
      retryFailedThreadEvacuation: vi.fn(),
      quitApp: vi.fn(),
    };
    const threads = Array.from({ length: 50 }, (_, index) => ({
      id: `t${index}`, source: "codex", title: `Task ${index}`, threadStatus: "active",
      linkedDirectories: [], inbox: { inInbox: false, isUnread: false },
    }) as never);
    const projectFor = () => {
      projectForCalls += 1;
      return undefined;
    };
    const { rerender } = render(
      <EvacuationHost
        desktopApi={desktopApi}
        threads={threads}
        projectFor={projectFor}
        targets={TARGETS}
        findRepository={findRepository}
        loadTargetBackends={async () => []}
        showThread={vi.fn()}
      />,
    );
    await act(async () => {
      openEvacuation({});
      update?.({
        evacuationId: "e1", revision: 1, targetInstanceId: "pwr_studio", targetLabel: "Studio", phase: "running",
        quitWhenDone: false, startedAt: 1,
        threads: [{ backend: "codex", threadId: "t0", title: "Task 0", handoffId: "h1", status: "summarizing" }],
      });
      await Promise.resolve();
    });
    const beforeUpdates = projectForCalls;
    for (let step = 0; step < 20; step += 1) {
      rerender(
        <EvacuationHost
          desktopApi={desktopApi}
          threads={[...threads]}
          projectFor={projectFor}
          targets={TARGETS}
          findRepository={findRepository}
          loadTargetBackends={async () => []}
          showThread={vi.fn()}
        />,
      );
    }
    expect(projectForCalls - beforeUpdates).toBe(0);
  });
});
