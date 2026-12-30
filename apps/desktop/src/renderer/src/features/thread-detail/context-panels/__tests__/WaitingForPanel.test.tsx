import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  ThreadPendingWake,
  ThreadPendingWakeEnded,
  ThreadPendingWakesResponse,
} from "@pwragent/shared/contracts/thread-pending-wakes";
import type {
  ThreadPendingWakesController,
  ThreadPendingWakesState,
} from "../../../thread-pending-wakes/useThreadPendingWakes";
import type { ResourceCheckoutsSnapshot } from "@pwragent/shared/contracts/resource-checkouts";
import { buildPreviewSnapshot } from "../../../resources/preview/resource-checkouts-preview";
import { WaitingForPanel } from "../WaitingForPanel";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

// Local noon, so formatted times stay on one day in every timezone.
const NOW = new Date(2026, 10, 1, 16, 0).getTime();
const at = (hour: number, minute = 0): number => new Date(2026, 10, 1, hour, minute).getTime();

const thread: NavigationThreadSummary = {
  id: "waiting",
  title: "Release sandboxes when a PR closes",
  titleSource: "explicit",
  source: "claude",
  linkedDirectories: [],
  inbox: { inInbox: false },
};

const WAKES: ThreadPendingWake[] = [
  {
    kind: "scheduled_action", key: "scheduled_action:a1", actionId: "a1", actionKind: "turn", status: "scheduled",
    displayText: "Rebase on main and re-run shard 2.", createdAt: at(13, 12), wakesAt: at(16, 30),
    createdBy: "operator", durable: true, stop: "cancel",
  },
  {
    kind: "pr_watch", key: "pr_watch:w1", durable: true, stop: "stop", createdBy: "agent", createdAt: at(15, 3),
    watch: {
      watchId: "w1", backend: "claude", threadId: "waiting", prKey: "github/acme/widgets#3174",
      prUrl: "https://github.com/acme/widgets/pull/3174", prNumber: 3174, headSha: "abc", runAttempt: 2,
      notifyOn: ["success", "failure"], createdAt: at(15, 3), failureHandledByAutoFix: false,
    },
  },
  {
    kind: "pr_auto_fix", key: "pr_auto_fix:github/acme/widgets#3174", prKey: "github/acme/widgets#3174",
    prNumber: 3174, state: "active", durable: true, stop: "turn_off",
  },
  {
    kind: "dependency", key: "dependency:d1", durable: true, stop: "cancel", createdAt: at(14, 10),
    dependency: {
      id: "d1", mode: "all", onFailure: "notify", status: "waiting",
      continuation: "Pick up the lease changes, rebase, and confirm the tests pass.",
      conditions: [
        { backend: "codex", threadId: "lease", when: "turn_completed", title: "Sandbox lease cleanup" },
        { backend: "codex", threadId: "mcp", when: "ci_passed", title: "Remote MCP access" },
      ],
      evidence: [{
        condition: { backend: "codex", threadId: "lease", when: "turn_completed", title: "Sandbox lease cleanup" },
        state: "satisfied", reason: "Turn completed", observedAt: at(14, 31),
      }],
    },
  },
  {
    kind: "monitor", key: "monitor:m1", monitorId: "m1", task: "Staging deploy reports healthy",
    monitorBackend: "claude", model: "Haiku", pollIntervalSeconds: 120, lastActivityAt: NOW - 40_000,
    createdAt: at(14, 44), createdBy: "agent", durable: false, stop: "stop",
  },
  {
    kind: "backend_task", key: "backend_task:t1", durable: false, stop: "stop", createdBy: "agent", createdAt: NOW - 6 * 60_000,
    task: { itemId: "tool-1", processId: "t1", command: "pnpm test:desktop-e2e --shard 2/4", cwd: "/repo", background: true, startedAt: NOW - 6 * 60_000 },
  },
];

/** Claude's own /loop wake-up and session cron. */
const CLAUDE_WAKES: ThreadPendingWake[] = [
  {
    kind: "backend_wake", key: "backend_wake:c1", createdAt: at(15, 50), wakesAt: at(16, 40), createdBy: "agent", durable: false,
    wake: {
      id: "c1", origin: "loop_wakeup", schedule: "40 16 1 11 *", recurring: false, prompt: "<<autonomous-loop-dynamic>>",
      reason: "The deploy takes about forty minutes.", nextFireAt: at(16, 40), createdAt: at(15, 50),
    },
  },
  {
    kind: "backend_wake", key: "backend_wake:c2", createdAt: at(15, 0), createdBy: "agent", durable: false,
    wake: {
      id: "c2", origin: "cron", schedule: "*/5 * * * *", humanSchedule: "Every 5 minutes", recurring: true,
      prompt: "Check CI on #3174", createdAt: at(15, 0),
    },
  },
];

const ENDED: ThreadPendingWakeEnded[] = [
  { key: "pr_watch:old", kind: "pr_watch", endedAt: at(14, 58), summary: "PR watch woke the thread", detail: "#3174 CI failed" },
];

function controller(
  state: ThreadPendingWakesState,
  stop: (key: string) => Promise<ThreadPendingWakesResponse> = async () => ({ ok: true, stopped: true }),
  ended: (key: string) => void = () => {},
  rearmFollowUps: () => Promise<ThreadPendingWakesResponse> = async () => ({ ok: true, rearmed: true }),
  rearmMonitorWakes: () => Promise<ThreadPendingWakesResponse> = async () => ({ ok: true, rearmed: true }),
): ThreadPendingWakesController {
  return { state, stop, ended, rearmFollowUps, rearmMonitorWakes };
}

const ready = (wakes = WAKES, ended = ENDED, peer = false, followUpsSuspended = false): ThreadPendingWakesState =>
  ({ status: "ready", wakes, ended, incomplete: false, peer, ...(followUpsSuspended ? { followUpsSuspended } : {}) });

describe("WaitingForPanel", () => {
  it("does not claim nothing can wake the thread when sources are incomplete", () => {
    render(<WaitingForPanel thread={thread} controller={controller({ status: "ready", wakes: [], ended: [], incomplete: true, peer: false })} now={NOW} />);
    expect(screen.queryByText("Nothing will wake this thread.")).not.toBeInTheDocument();
    expect(screen.getByText("Could not confirm everything this thread is waiting for.")).toBeInTheDocument();
  });

  it("groups every pending wake, soonest first, with its count", () => {
    render(<WaitingForPanel thread={thread} controller={controller(ready())} now={NOW} />);

    expect(screen.getByRole("heading", { name: "Waiting for" })).toBeInTheDocument();
    expect(screen.getByText("6")).toHaveClass("waiting-for-panel__count");
    const groups = screen.getAllByRole("group").map((group) => group.getAttribute("aria-label"));
    expect(groups).toEqual(["Scheduled", "Pull requests", "Other threads", "Running"]);
    const prs = screen.getByRole("group", { name: "Pull requests" });
    expect(within(prs).getByText("#3174")).toBeInTheDocument();
    expect(within(prs).getByRole("button", { name: "Waiting for CI · attempt 2" })).toBeInTheDocument();
    expect(within(prs).getByText("On pass or fail. Agent, 3:03 PM.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue after 2 threads finish" })).toBeInTheDocument();
    const running = screen.getByRole("group", { name: "Running" });
    expect(within(running).getByText(/Checks every 2 min\. Last check 40s ago\./)).toBeInTheDocument();
    expect(within(running).getByText(/Claude continues when it ends\. Running 6 min\./)).toBeInTheDocument();
    // Memory-only wakes say they end with the app.
    expect(within(running).getAllByText(/Ends if PwrAgent quits\./)).toHaveLength(2);
  });

  it("attributes live timers to Antigravity and leaves cancellation with the provider", () => {
    const timer: ThreadPendingWake = {
      kind: "backend_wake", key: "backend_wake:timer", wakesAt: at(16, 40), createdBy: "agent", durable: false,
      wake: { id: "timer", origin: "antigravity_schedule", schedule: "", recurring: false, prompt: "Check build" },
    };
    render(<WaitingForPanel thread={thread} controller={controller(ready([timer]))} now={NOW} />);
    const group = within(screen.getByRole("group", { name: "Scheduled" }));
    expect(group.getByRole("button", { name: "Antigravity check-in around 4:40 PM" })).toBeInTheDocument();
    expect(group.getByText(/Ask Antigravity to cancel/)).toBeInTheDocument();
    expect(group.queryByText(/Claude/)).toBeNull();
  });

  it("lists Claude's own wake-ups under Scheduled, says only Claude can cancel them, and offers no stop", () => {
    render(<WaitingForPanel thread={thread} controller={controller(ready([WAKES[0]!, ...CLAUDE_WAKES]))} now={NOW} />);

    const scheduled = screen.getByRole("group", { name: "Scheduled" });
    expect(within(scheduled).getByRole("button", { name: "Claude loop at 4:40 PM" })).toBeInTheDocument();
    expect(within(scheduled).getByRole("button", { name: "Claude repeats every 5 minutes" })).toBeInTheDocument();
    // The autonomous loop's sentinel is not words to quote.
    expect(within(scheduled).getByText("“Continue the autonomous loop”")).toBeInTheDocument();
    expect(within(scheduled).getByText("“Check CI on #3174”")).toBeInTheDocument();
    expect(within(scheduled).getAllByText(/Claude scheduled this itself\. Ask Claude to cancel it\./)).toHaveLength(2);
    expect(within(scheduled).getAllByText(/Ends if PwrAgent quits or Claude restarts\./)).toHaveLength(2);
    // Only the scheduled message has a stop of its own.
    expect(within(scheduled).getAllByRole("button", { name: /^(Stop|Cancel)/ })).toHaveLength(1);

    fireEvent.click(within(scheduled).getByRole("button", { name: "Claude loop at 4:40 PM" }));
    expect(within(scheduled).getByText("The deploy takes about forty minutes.")).toBeInTheDocument();
    expect(within(scheduled).getByText("40 16 1 11 *")).toHaveClass("waiting-for-panel__mono");
  });

  it("names the peer whose quit ends Claude's wake-up", () => {
    render(<WaitingForPanel thread={thread} controller={controller(ready(CLAUDE_WAKES, [], true))} ownerLabel="studio-mac" now={NOW} />);
    expect(screen.getAllByText(/Ends if studio-mac quits or Claude restarts\./)).toHaveLength(2);
    expect(screen.queryByText(/Stop them there\./)).not.toBeInTheDocument();
  });

  describe("agent follow-ups", () => {
    const followUp = (overrides: Partial<Extract<ThreadPendingWake, { kind: "scheduled_action" }>> = {}): ThreadPendingWake => ({
      kind: "scheduled_action", key: "scheduled_action:f1", actionId: "f1", actionKind: "turn", status: "scheduled",
      displayText: "Check the canary error rate and roll back if it is above 2%.",
      createdAt: at(15, 30), wakesAt: at(17, 30), createdBy: "agent", durable: true, stop: "cancel",
      ...overrides,
    });

    it("names a follow-up, says the agent set it, and lets the operator cancel it", async () => {
      const stop = vi.fn(async (): Promise<ThreadPendingWakesResponse> => ({ ok: true, stopped: true }));
      render(<WaitingForPanel thread={thread} controller={controller(ready([followUp()], []), stop)} now={NOW} />);

      const scheduled = screen.getByRole("group", { name: "Scheduled" });
      expect(within(scheduled).getByRole("button", { name: "Follow-up at 5:30 PM" })).toBeInTheDocument();
      expect(within(scheduled).getByText(/Set by the agent, 3:30 PM\./)).toBeInTheDocument();
      expect(screen.queryByText("Agent follow-ups suspended")).not.toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Cancel: Follow-up at 5:30 PM" }));
      });
      expect(stop).toHaveBeenCalledWith("scheduled_action:f1");
    });

    it("keeps calling the operator's own scheduled message a message", () => {
      render(<WaitingForPanel thread={thread} controller={controller(ready([followUp({ createdBy: "operator" })], []))} now={NOW} />);
      expect(screen.getByRole("button", { name: "Message at 5:30 PM" })).toBeInTheDocument();
      expect(screen.getByText(/You, 3:30 PM\./)).toBeInTheDocument();
    });

    it("says loop protection suspended follow-ups and rearms them for the local operator", async () => {
      const rearm = vi.fn(async (): Promise<ThreadPendingWakesResponse> => ({ ok: true, rearmed: true }));
      const wakes = [followUp({ wakesAt: at(15, 45), followUpSuspended: true })];
      render(<WaitingForPanel thread={thread} controller={controller(ready(wakes, []), undefined, undefined, rearm)} now={NOW}
        onSendScheduledNow={async () => {}} />);

      const notice = screen.getByRole("note");
      expect(within(notice).getByText("Agent follow-ups suspended")).toBeInTheDocument();
      expect(within(notice).getByText(/woke this thread 12 times in 24 hours/)).toBeInTheDocument();
      expect(screen.getByText(/Suspended by loop protection\./)).toBeInTheDocument();
      // Send Now would be refused, so it is not offered. Cancel still is.
      expect(screen.queryByRole("button", { name: "Send Now" })).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Cancel: Follow-up due now" })).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(within(notice).getByRole("button", { name: "Rearm follow-ups" }));
      });
      expect(rearm).toHaveBeenCalledTimes(1);
    });

    it("offers a viewer of a peer's thread no rearm, and names where to do it", () => {
      const wakes = [followUp({ followUpSuspended: true })];
      render(<WaitingForPanel thread={thread} ownerLabel="Mac Mini" controller={controller(ready(wakes, [], true))} now={NOW} />);

      expect(screen.getByText("Agent follow-ups suspended")).toBeInTheDocument();
      expect(screen.getByText(/Rearm on Mac Mini\./)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Rearm follow-ups" })).not.toBeInTheDocument();
    });

    it("keeps the notice and Rearm after the operator cancelled every waiting follow-up", async () => {
      const rearm = vi.fn(async (): Promise<ThreadPendingWakesResponse> => ({ ok: true, rearmed: true }));
      render(<WaitingForPanel thread={thread} now={NOW}
        controller={controller(ready([], [], false, true), undefined, undefined, rearm)} />);

      const notice = screen.getByRole("note");
      expect(within(notice).getByText("Agent follow-ups suspended")).toBeInTheDocument();
      expect(screen.getByText("Nothing will wake this thread.")).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(within(notice).getByRole("button", { name: "Rearm follow-ups" }));
      });
      expect(rearm).toHaveBeenCalledTimes(1);
    });

    it("shows a peer viewer the notice with no waiting follow-up, and no rearm", () => {
      render(<WaitingForPanel thread={thread} ownerLabel="Mac Mini" now={NOW}
        controller={controller(ready([], [], true, true))} />);

      expect(screen.getByText("Agent follow-ups suspended")).toBeInTheDocument();
      expect(screen.getByText(/Rearm on Mac Mini\./)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Rearm follow-ups" })).not.toBeInTheDocument();
    });
  });

  it.each([false, true])("shows one Job Monitor protection card with rearm on the owner only (peer %s)", async (peer) => {
    const rearm = vi.fn(async (): Promise<ThreadPendingWakesResponse> => ({ ok: true, rearmed: true }));
    render(<WaitingForPanel thread={thread} ownerLabel="Mac Mini" now={NOW} controller={controller({
      status: "ready", wakes: [], ended: [], incomplete: false, peer, monitorWakesSuspended: true,
    }, undefined, undefined, undefined, rearm)} />);
    const card = screen.getByRole("note");
    expect(within(card).getByText("Job Monitors suspended")).toBeInTheDocument();
    const button = within(card).queryByRole("button", { name: "Rearm monitor wakes" });
    if (peer) {
      expect(button).not.toBeInTheDocument();
      expect(within(card).getByText(/Rearm on Mac Mini\./)).toBeInTheDocument();
    } else {
      await act(async () => { fireEvent.click(button!); });
      expect(rearm).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["codex", "acp:grok"] as const)("keeps the owner-local monitor cancellable with creation off on %s", async (source) => {
    const monitor = WAKES.find((wake) => wake.kind === "monitor")!;
    const onTurnOnJobMonitors = vi.fn(async () => undefined);
    const stop = vi.fn(async (): Promise<ThreadPendingWakesResponse> => ({ ok: true, stopped: true }));
    render(<WaitingForPanel thread={{ ...thread, source, jobMonitorCreationEnabled: false }}
      controller={controller(ready([monitor], []), stop)} now={NOW} onTurnOnJobMonitors={onTurnOnJobMonitors} />);
    expect(screen.getByText("New Job Monitors off")).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Cancel: Monitor: Staging deploy reports healthy" })); });
    expect(stop).toHaveBeenCalledExactlyOnceWith(monitor.key);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Turn on Job Monitors" })); });
    expect(onTurnOnJobMonitors).toHaveBeenCalledOnce();
  });

  it("omits monitor creation from the empty-state instructions while Job Monitors is off", () => {
    render(<WaitingForPanel thread={{ ...thread, source: "codex", jobMonitorCreationEnabled: false }}
      controller={controller(ready([], []))} now={NOW} />);
    expect(screen.getByText("The agent can still delegate work and use Continue After.")).toBeInTheDocument();
    expect(screen.getByText(/Ask the agent to watch CI or wait for another thread/)).toBeInTheDocument();
    expect(screen.queryByText(/or start a monitor/)).not.toBeInTheDocument();
  });

  it.each([false, true])("uses the owner-routed Turn on action when supplied to a peer panel (%s)", async (supported) => {
    const onTurnOnJobMonitors = vi.fn(async () => undefined);
    render(<WaitingForPanel thread={{ ...thread, source: "codex", jobMonitorCreationEnabled: false }}
      controller={controller(ready([], [], true))} ownerLabel="Mac Mini" now={NOW}
      onTurnOnJobMonitors={supported ? onTurnOnJobMonitors : undefined} />);
    const action = screen.queryByRole("button", { name: "Turn on Job Monitors" });
    if (supported) {
      expect(action).toBeInTheDocument();
      await act(async () => { fireEvent.click(action!); });
      expect(onTurnOnJobMonitors).toHaveBeenCalledOnce();
    } else {
      expect(action).not.toBeInTheDocument();
    }
  });

  it("shows a suppressed monitor after rearm with Cancel and zero pending wakes", () => {
    const monitor = WAKES.find((wake) => wake.kind === "monitor")!;
    render(<WaitingForPanel thread={thread} controller={controller(ready([{ ...monitor, wakeSuppressed: true }], []))} now={NOW} />);
    expect(screen.getByText("Nothing will wake this thread.")).toBeInTheDocument();
    expect(screen.getByText(/Automatic wake suppressed for this monitor/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel: Monitor: Staging deploy reports healthy" })).toBeInTheDocument();
  });

  it("stops a wake through its source and shows why a stop failed", async () => {
    const stop = vi.fn(async (key: string): Promise<ThreadPendingWakesResponse> => key === "monitor:m1"
      ? { ok: false, error: { code: "failed", message: "Sub-agent is already completing." } }
      : { ok: true, stopped: true });
    render(<WaitingForPanel thread={thread} controller={controller(ready(), stop)} now={NOW} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Stop: Waiting for CI · attempt 2" }));
    });
    expect(stop).toHaveBeenCalledWith("pr_watch:w1");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel: Monitor: Staging deploy reports healthy" }));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Sub-agent is already completing.");
  });

  it("turns Auto-fix off and sends a scheduled message now through their own paths", async () => {
    const stop = vi.fn();
    const turnOff = vi.fn(async () => {});
    const sendNow = vi.fn(async () => {});
    render(
      <WaitingForPanel thread={thread} controller={controller(ready(), stop)} now={NOW}
        onTurnOffAutoFix={turnOff} onSendScheduledNow={sendNow} />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn Off: Auto-fix" }));
      fireEvent.click(screen.getByRole("button", { name: "Send Now" }));
    });
    expect(turnOff).toHaveBeenCalledTimes(1);
    expect(sendNow).toHaveBeenCalledWith("a1");
    expect(stop).not.toHaveBeenCalled();
  });

  it("opens a dependency in place to show each condition and the message it sends", () => {
    const openContinueAfter = vi.fn();
    render(<WaitingForPanel thread={thread} controller={controller(ready())} now={NOW} onOpenContinueAfter={openContinueAfter} />);

    const title = screen.getByRole("button", { name: "Continue after 2 threads finish" });
    expect(title).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(title);
    expect(title).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/Sandbox lease cleanup finishes its turn · 2:31 PM/)).toHaveClass("is-met");
    expect(screen.getByText("Remote MCP access passes CI")).not.toHaveClass("is-met");
    expect(screen.getByText("Then the agent is told:")).toBeInTheDocument();
    expect(screen.getByText("Pick up the lease changes, rebase, and confirm the tests pass.")).toBeInTheDocument();
    // A short continuation is shown whole, with nothing to expand.
    expect(screen.queryByRole("button", { name: "Show all" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open in Continue After…" }));
    expect(openContinueAfter).toHaveBeenCalledTimes(1);
  });

  it("shows the stored terminal PR outcome while the parent waits for admission", () => {
    const condition = { backend: "codex", threadId: "child", title: "Investigation", when: "pr_terminal" } as const;
    const wait: ThreadPendingWake = {
      kind: "dependency", key: "dependency:end", durable: true, stop: "cancel", createdAt: NOW,
      dependency: { id: "end", mode: "all", onFailure: "notify", status: "ready", conditions: [condition],
        evidence: [{ condition, state: "satisfied", reason: "PR merged", observedAt: NOW }] },
    };
    render(<WaitingForPanel thread={thread} controller={controller(ready([wait]))} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: /^Continue after Investigation/ }));
    expect(screen.getByText(/ · PR merged · /)).toBeInTheDocument();
  });

  it("groups a CI run wait apart from thread waits and shows its latest check", () => {
    const condition = { backend: "codex" as const, threadId: "", when: "ci_run" as const, title: "Release run 8841207733",
      ciRun: { url: "https://github.com/example/app/actions/runs/8841207733", on: ["approval_gate" as const, "job_failed" as const] } };
    const run: ThreadPendingWake = {
      kind: "dependency", key: "dependency:run", durable: true, stop: "cancel", createdAt: at(15, 56), createdBy: "agent",
      dependency: {
        id: "run", mode: "all", onFailure: "notify", status: "waiting", conditions: [condition],
        evidence: [{ condition, state: "waiting", reason: "Waiting for run 8841207733", observedAt: at(15, 56),
          ciRun: { runId: 8841207733, status: "waiting", checkedAt: at(15, 58), gates: [{ environment: "macos-notarize", reviewers: [] }] } }],
      },
    };
    render(<WaitingForPanel thread={thread} controller={controller(ready([WAKES[3]!, run]))} now={NOW} />);
    const runs = screen.getByRole("group", { name: "CI runs" });
    const title = within(runs).getByRole("button", { name: "Continue after Release run 8841207733 reaches an approval gate or has a failed job" });
    expect(screen.getByRole("group", { name: "Other threads" })).not.toContainElement(title);
    fireEvent.click(title);
    expect(within(runs).getByText(/Waiting for approval: macos-notarize · checked 3:58 PM/)).toBeInTheDocument();
  });

  it("links a running task to the tab that owns it", () => {
    const showTab = vi.fn();
    render(<WaitingForPanel thread={thread} controller={controller(ready())} now={NOW} onShowTab={showTab} />);
    fireEvent.click(screen.getByRole("button", { name: "pnpm test:desktop-e2e --shard 2/4" }));
    fireEvent.click(screen.getByRole("button", { name: "Show in Jobs" }));
    expect(showTab).toHaveBeenCalledWith("actions");
  });

  it("lists recently ended wakes on request", () => {
    render(<WaitingForPanel thread={thread} controller={controller(ready())} now={NOW} />);
    const toggle = screen.getByRole("button", { name: "Recently ended (1)" });
    expect(screen.queryByText("PR watch woke the thread")).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(screen.getByText("PR watch woke the thread")).toHaveTextContent("PR watch woke the thread · #3174 CI failed");
  });

  it("says nothing will wake the thread, and how to ask for a wake", () => {
    render(<WaitingForPanel thread={thread} controller={controller(ready([], []))} now={NOW} />);
    expect(screen.getByText("Nothing will wake this thread.")).toBeInTheDocument();
    expect(screen.queryByText("0")).not.toBeInTheDocument();
  });

  it("shows a stack hold only while the layer queue is held", () => {
    const showTab = vi.fn();
    const state = controller(ready([], []));
    const { rerender } = render(<WaitingForPanel thread={{ ...thread, stackMemberships: [{
      key: "sample", name: "Example stack", inferred: false, position: 2, count: 3, health: "held",
    }] }} controller={state} now={NOW} onShowTab={showTab} />);
    expect(screen.getByRole("note")).toHaveTextContent("Held for a stack operation");
    expect(screen.queryByText("Nothing will wake this thread.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View stack" }));
    expect(showTab).toHaveBeenCalledWith("prs");
    rerender(<WaitingForPanel thread={thread} controller={state} now={NOW} onShowTab={showTab} />);
    expect(screen.queryByText("Held for a stack operation")).not.toBeInTheDocument();
  });

  it("lists Auto-fix on a merged PR as idle, uncounted, and still turnable off", async () => {
    const merged: ThreadPendingWake = {
      kind: "pr_auto_fix", key: "pr_auto_fix:github/acme/widgets#3204", prKey: "github/acme/widgets#3204",
      prNumber: 3204, state: "active", prEnded: "merged", durable: true, stop: "turn_off",
    };
    const turnOff = vi.fn(async () => {});
    render(<WaitingForPanel thread={thread} controller={controller(ready([merged], []))} now={NOW} onTurnOffAutoFix={turnOff} />);

    expect(screen.getByText("Nothing will wake this thread.")).toBeInTheDocument();
    expect(document.querySelector(".waiting-for-panel__count")).toBeNull();
    expect(screen.getByText("#3204 · merged")).toBeInTheDocument();
    const title = screen.getByRole("button", { name: "Auto-fix idle" });
    expect(title.closest(".waiting-for-panel__row")).toHaveClass("is-idle");
    expect(screen.getByText(/On, but #3204 merged, so there is nothing to repair/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Turn Off: Auto-fix idle" }));
    });
    expect(turnOff).toHaveBeenCalledTimes(1);
  });

  it("gives the project's reason instead of promising a repair turn it holds", () => {
    const held: ThreadPendingWake = {
      kind: "pr_auto_fix", key: "pr_auto_fix:github/acme/widgets#3204", prKey: "github/acme/widgets#3204",
      prNumber: 3204, state: "active", hold: "PR Late recovery held in observe mode.", durable: true, stop: "turn_off",
    };
    render(<WaitingForPanel thread={thread} controller={controller(ready([held], []))} now={NOW} onTurnOffAutoFix={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Auto-fix held" })).toBeInTheDocument();
    expect(screen.getByText("PR Late recovery held in observe mode.")).toBeInTheDocument();
    expect(screen.queryByText("Starts a repair turn when a new push fails CI.")).toBeNull();
  });

  it("counts only live wakes and lists an ended PR after the open ones", () => {
    const closed: ThreadPendingWake = {
      kind: "pr_auto_fix", key: "pr_auto_fix:github/acme/widgets#3100", prKey: "github/acme/widgets#3100",
      prNumber: 3100, state: "active", prEnded: "closed", durable: true, stop: "turn_off",
    };
    const live = WAKES.filter((wake) => wake.kind === "pr_watch" || wake.kind === "pr_auto_fix");
    render(<WaitingForPanel thread={thread} controller={controller(ready([closed, ...live], []))} now={NOW} />);

    expect(document.querySelector(".waiting-for-panel__count")).toHaveTextContent("2");
    expect(screen.queryByText("Nothing will wake this thread.")).not.toBeInTheDocument();
    const asides = [...document.querySelectorAll(".waiting-for-panel__eyebrow-aside")].map((node) => node.textContent);
    expect(asides).toEqual(["#3174", "#3100 · closed"]);
  });

  it("shows no false empty list when the owner sends none", () => {
    render(<WaitingForPanel thread={thread} controller={controller({ status: "unknown" })} ownerLabel="studio-mac" now={NOW} />);
    expect(screen.getByText("studio-mac does not share what will wake this thread.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing will wake this thread.")).not.toBeInTheDocument();
  });

  it("on a peer's thread, stops only what the owner accepts from a viewer", () => {
    const peerThread: NavigationThreadSummary = {
      ...thread,
      federation: {
        instanceId: "studio", instanceLabel: "studio-mac", capabilities: ["turn_control"],
        ref: { backend: "claude", threadId: "waiting", target: { scope: "remote", instanceId: "studio" } },
      } as NavigationThreadSummary["federation"],
    };
    render(
      <WaitingForPanel thread={peerThread} controller={controller(ready(WAKES, [], true))} ownerLabel="studio-mac" now={NOW}
        onTurnOffAutoFix={vi.fn()} onSendScheduledNow={vi.fn()} />,
    );
    // turn_control: the owner stops monitors and background tasks.
    const cancelMonitor = screen.getByRole("button", { name: "Cancel: Monitor: Staging deploy reports healthy" });
    expect(screen.getByRole("button", { name: "Stop: pnpm test:desktop-e2e --shard 2/4" })).toBeInTheDocument();
    // No PR watch control, no scheduled actions, and dependencies stay local.
    expect(screen.queryByRole("button", { name: /^Stop: Waiting for CI/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /^Cancel:/ })).toEqual([cancelMonitor]);
    expect(screen.queryByRole("button", { name: /^Turn Off:/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Send Now" })).not.toBeInTheDocument();
    expect(screen.getByText("Some of these run on studio-mac. Stop them there.")).toBeInTheDocument();
    expect(screen.getAllByText(/Ends if studio-mac quits\./)).toHaveLength(2);
    // A peer's history stays on the owner.
    expect(screen.queryByRole("button", { name: /Recently ended/ })).not.toBeInTheDocument();
  });

  describe("held wakes", () => {
    const LOCKED = { kind: "thread_locked" as const, note: "Parked for the release" };
    const PAUSED = { kind: "project_paused" as const, projectLabel: "widgets", directoryKey: "directory:/repo/widgets" };
    const lockHeld: ThreadPendingWake = {
      kind: "held_message", key: "held_message:thread-turn:1", entryId: "thread-turn:1", source: "operator",
      displayText: "Rebase on main.", createdAt: at(15, 30), createdBy: "operator", durable: false, stop: "discard",
      held: LOCKED,
    };
    const pauseHeld: ThreadPendingWake = {
      kind: "held_message", key: "held_message:dependency:d9", entryId: "dependency:d9", source: "dependency",
      displayText: "Continue After: Lease cleanup finished", createdAt: at(15, 40), createdBy: "agent", durable: true,
      stop: "discard", held: PAUSED,
    };

    it("says a lock holds the thread, unlocks it, and discards what it holds", async () => {
      const stop = vi.fn(async (): Promise<ThreadPendingWakesResponse> => ({ ok: true, stopped: true }));
      const unlock = vi.fn(async () => {});
      const locked: NavigationThreadSummary = {
        ...thread,
        lock: { lockedAt: at(15), note: "Parked for the release", source: "operator" },
      };
      render(
        <WaitingForPanel thread={locked} now={NOW} onUnlockThread={unlock} onSendHeldNow={vi.fn()}
          controller={controller(ready([lockHeld, { ...WAKES[1]!, held: LOCKED }], []), stop)} />,
      );

      expect(screen.getByRole("note")).toHaveTextContent("This thread is locked: Parked for the release");
      const heldGroup = screen.getByRole("group", { name: "Held" });
      expect(within(heldGroup).getByText(/Held while this thread is locked; unlocking sends it\./)).toBeInTheDocument();
      expect(within(heldGroup).getByText(/Ends if PwrAgent quits\./)).toBeInTheDocument();
      // A lock refuses a release, so only Discard and Unlock are offered.
      expect(within(heldGroup).queryByRole("button", { name: /^Send Now/ })).not.toBeInTheDocument();
      const prs = screen.getByRole("group", { name: "Pull requests" });
      expect(within(prs).getByText(/Held while this thread is locked\./)).toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Discard: Your queued message: Rebase on main." }));
      });
      expect(stop).toHaveBeenCalledWith("held_message:thread-turn:1");
      await act(async () => {
        fireEvent.click(within(screen.getByRole("note")).getByRole("button", { name: "Unlock" }));
      });
      expect(unlock).toHaveBeenCalledTimes(1);
    });

    it("says Claude's own task runs on and its wake's turn waits while locked", () => {
      const locked: NavigationThreadSummary = {
        ...thread,
        lock: { lockedAt: at(15), source: "operator" },
      };
      const claudeTask = WAKES.find((wake) => wake.kind === "backend_task")!;
      render(
        <WaitingForPanel thread={locked} now={NOW} onUnlockThread={vi.fn()}
          controller={controller(ready([{ ...CLAUDE_WAKES[0]!, held: LOCKED }, { ...claudeTask, held: LOCKED }], []), vi.fn())} />,
      );
      expect(screen.getByRole("note")).toHaveTextContent("Nothing starts a turn until it is unlocked.");
      const scheduled = screen.getByRole("group", { name: "Scheduled" });
      expect(within(scheduled).getByText("If it fires while this thread is locked, Claude's turn waits until it is unlocked."))
        .toBeInTheDocument();
      const running = screen.getByRole("group", { name: "Running" });
      expect(within(running).getByText("It keeps running. Claude's answer waits until the thread is unlocked."))
        .toBeInTheDocument();
    });

    it("sends a paused project's held wake-up through the project, and says what the pause holds", async () => {
      const sendHeld = vi.fn(async () => {});
      const ended = vi.fn();
      render(
        <WaitingForPanel thread={thread} now={NOW} onSendHeldNow={sendHeld}
          controller={controller(ready([pauseHeld, { ...WAKES[1]!, held: { ...PAUSED, discardsWakeups: true } }, { ...WAKES[3]!, held: { ...PAUSED, discardsWakeups: true } }], []), undefined, ended)} />,
      );

      expect(screen.getByRole("note")).toHaveTextContent("widgets is paused.");
      expect(screen.getByRole("note")).toHaveTextContent("Continue After results are held");
      expect(screen.getByText(/Held while widgets is paused\. Send it now, or resume the project\./)).toBeInTheDocument();
      expect(screen.getByText(/Waits while widgets is paused\./)).toBeInTheDocument();
      expect(screen.getByText(/Dropped if it ends while widgets is paused\./)).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send Now: Continue After result: Continue After: Lease cleanup finished" }));
      });
      expect(sendHeld).toHaveBeenCalledWith(pauseHeld);
      expect(ended).toHaveBeenCalledWith(pauseHeld.key);
    });

    it("discards a peer's held message with turn control, and sends it only with the project's release too", () => {
      const peerThread = (capabilities: string[]): NavigationThreadSummary => ({
        ...thread,
        federation: {
          instanceId: "studio", instanceLabel: "studio-mac", capabilities,
          ref: { backend: "claude", threadId: "waiting", target: { scope: "remote", instanceId: "studio" } },
        } as NavigationThreadSummary["federation"],
      });
      const { rerender } = render(
        <WaitingForPanel thread={peerThread([])} now={NOW} ownerLabel="studio-mac"
          controller={controller(ready([pauseHeld], [], true))} onSendHeldNow={vi.fn()} />,
      );
      expect(screen.queryByRole("button", { name: /^Discard/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^Send Now/ })).not.toBeInTheDocument();
      rerender(
        <WaitingForPanel thread={peerThread(["turn_control"])} now={NOW} ownerLabel="studio-mac"
          controller={controller(ready([pauseHeld], [], true))} onSendHeldNow={vi.fn()} />,
      );
      expect(screen.getByRole("button", { name: /^Discard/ })).toBeInTheDocument();
      // Without the owner's project release, the row says how it goes instead.
      expect(screen.queryByRole("button", { name: /^Send Now/ })).not.toBeInTheDocument();
      expect(screen.getByText(/Held while widgets is paused\. Resuming the project sends it\./)).toBeInTheDocument();
      rerender(
        <WaitingForPanel thread={peerThread(["turn_control", "project_forge_automation"])} now={NOW} ownerLabel="studio-mac"
          controller={controller(ready([pauseHeld], [], true))} onSendHeldNow={vi.fn()} />,
      );
      expect(screen.getByRole("button", { name: /^Send Now/ })).toBeInTheDocument();
    });

    it("leaves out a kind this window cannot draw", () => {
      const future = { ...WAKES[0]!, kind: "something_new", key: "something_new:1" } as unknown as ThreadPendingWake;
      render(<WaitingForPanel thread={thread} now={NOW} controller={controller(ready([future, WAKES[4]!], []))} />);
      expect(screen.getByText("1")).toHaveClass("waiting-for-panel__count");
      expect(screen.getAllByRole("group").map((group) => group.getAttribute("aria-label"))).toEqual(["Running"]);
    });
  });
});

describe("WaitingForPanel resource waits", () => {
  const CPU = "res-compute";
  const LONG = "CPU checkout granted. In /work/tree: run `pnpm exec vitest run --project desktop-main apps/desktop/src/main/__tests__/one.test.ts apps/desktop/src/main/__tests__/two.test.ts`, then lint, then release the checkout and push if green.";
  const resourceWake: ThreadPendingWake = {
    kind: "dependency", key: "dependency:cpu", durable: true, stop: "cancel", createdAt: at(15, 35), createdBy: "agent",
    dependency: {
      id: "cpu", mode: "all", onFailure: "notify", status: "waiting", continuation: LONG,
      conditions: [{ backend: "claude", threadId: "waiting", when: "resource_checkout", resourceCheckout: { resourceId: CPU, requestKey: "rk-1" } }],
      evidence: [],
    },
  };

  /**
   * The preview's compute pool, set to first in, first out: 4 slots, 3 held,
   * a 2-slot head, then this thread asking for 1.
   */
  function snapshot(): ResourceCheckoutsSnapshot {
    const base = buildPreviewSnapshot(NOW);
    return {
      ...base,
      resources: base.resources.map((resource) => resource.resourceId !== CPU ? resource : {
        ...resource,
        policy: { ...resource.policy, queueOrder: "fifo" },
        queue: [
          ...resource.queue,
          {
            queueEntryId: "q-mine", position: resource.queue.length + 1,
            requester: { kind: "thread", thread: { backend: "claude", threadId: "waiting", title: thread.title } },
            purpose: "Focused tests", requestedAt: NOW - 5 * 60_000, units: 1, eligibility: { eligible: true }, viewerOwns: false,
          },
        ],
      }),
    };
  }

  it("names the resource, the thread's place, why it waits, and links to Resources", async () => {
    const openResource = vi.fn();
    const read = vi.fn(async () => snapshot());
    render(
      <WaitingForPanel
        thread={thread}
        controller={controller(ready([resourceWake]))}
        now={NOW}
        readResourceCheckouts={read}
        onOpenResource={openResource}
      />,
    );

    const title = await screen.findByRole("button", { name: "Continue after a machine compute checkout is granted" });
    fireEvent.click(title);
    const card = screen.getByTestId("resource-wait-card");
    expect(within(card).getByText("studio-m4 compute")).toBeInTheDocument();
    expect(within(card).getByText("#2 of 2 in line, 1 ahead")).toBeInTheDocument();
    // One slot is free and this request needs one: only first in, first out holds it.
    expect(within(card).getByText(/Would fit now \(1 of 1 free\), but waits for #1:/)).toHaveClass("is-warning");
    expect(within(card).getByText(/Held 26m of 1h expected · 34m left/)).toBeInTheDocument();
    expect(within(card).getByText("Partly enforced")).toBeInTheDocument();
    expect(within(card).getByText("Every profile on this machine")).toBeInTheDocument();

    fireEvent.click(within(card).getByRole("button", { name: "Open in Resources…" }));
    expect(openResource).toHaveBeenCalledWith(CPU);
  });

  it("shows a thread that holds slots and queues for more as waiting, with what it holds", async () => {
    const holdsOne = (): ResourceCheckoutsSnapshot => {
      const base = snapshot();
      return {
        ...base,
        resources: base.resources.map((resource) => resource.resourceId !== CPU ? resource : {
          ...resource,
          allocations: [...resource.allocations, {
            ...resource.allocations[0]!,
            allocationId: "alloc-mine",
            holder: { kind: "thread", thread: { backend: "claude", threadId: "waiting", title: thread.title } },
            units: 1,
          }],
        }),
      };
    };
    render(
      <WaitingForPanel
        thread={thread}
        controller={controller(ready([resourceWake]))}
        now={NOW}
        readResourceCheckouts={async () => holdsOne()}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Continue after a machine compute checkout is granted" }));
    const card = screen.getByTestId("resource-wait-card");
    expect(await within(card).findByText("#2 of 2 in line, 1 ahead")).toBeInTheDocument();
    expect(within(card).queryByText("Granted. This thread holds it now.")).not.toBeInTheDocument();
    expect(within(card).getByTestId("resource-wait-also-holds")).toHaveTextContent("This thread already holds 1 CPU slot.");
  });

  it("starts a long continuation at three lines and opens it on request", () => {
    render(<WaitingForPanel thread={thread} controller={controller(ready([resourceWake]))} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue after a resource checkout is granted" }));

    const body = screen.getByText(LONG);
    expect(body).toHaveClass("is-clamped");
    const toggle = screen.getByRole("button", { name: "Show all" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(body).not.toHaveClass("is-clamped");
    expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
  });

  it("does not read checkouts when no resource wait is listed", () => {
    const read = vi.fn(async () => snapshot());
    render(<WaitingForPanel thread={thread} controller={controller(ready())} now={NOW} readResourceCheckouts={read} />);
    expect(read).not.toHaveBeenCalled();
  });

  it("says where the queue is when this window cannot read it", () => {
    render(<WaitingForPanel thread={thread} controller={controller(ready([resourceWake]))} now={NOW} />);
    fireEvent.click(screen.getByRole("button", { name: "Continue after a resource checkout is granted" }));
    expect(screen.getByText("The resource queue is on the thread's owner.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open in Resources…" })).not.toBeInTheDocument();
  });
});
