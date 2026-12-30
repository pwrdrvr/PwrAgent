import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadDependency } from "@pwragent/shared/contracts/thread-dependencies";
import type { DesktopApi } from "../../../lib/desktop-api";
import { ThreadMetaChips } from "../../navigation/ThreadMetaChips";
import {
  ThreadDependencyIndicatorsContext,
  summarizeThreadDependencies,
  threadDependencyIndicatorKey,
  useThreadDependencyIndicators,
  type ThreadDependencyIndicator,
} from "../useThreadDependencyIndicators";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const waiting: ThreadDependency = {
  id: "waiting-1", backend: "codex", threadId: "consumer", status: "waiting",
  conditions: [
    { backend: "codex", threadId: "schema", when: "pr_attached", title: "Split settings schema" },
    { backend: "codex", threadId: "schema", when: "pr_merged", title: "Split settings schema" },
  ],
  evidence: [
    { condition: { backend: "codex", threadId: "schema", when: "pr_attached" }, state: "satisfied", reason: "PR attached", observedAt: 2 },
    { condition: { backend: "codex", threadId: "schema", when: "pr_merged" }, state: "waiting", reason: "Waiting for merge", observedAt: 2 },
  ],
  mode: "all", onFailure: "notify", createdAt: 1, updatedAt: 2,
};
const thread: NavigationThreadSummary = {
  id: "consumer", source: "codex", title: "Retarget docs branch", titleSource: "explicit",
  linkedDirectories: [], inbox: { inInbox: false },
};

describe("summarizeThreadDependencies", () => {
  it("says the merge is held while a holding registration waits, and names a subject", () => {
    const held: ThreadDependency = {
      ...waiting, holdMerge: true,
      conditions: [{ backend: "codex", threadId: "", when: "marked_done", subject: "Windows validation" }],
      evidence: [],
    };
    const indicator = summarizeThreadDependencies([held]).get("codex:consumer");
    expect(indicator).toMatchObject({ count: 1, mergeHeld: true, label: "Merge held" });
    expect(indicator?.tooltip).toBe("Continue after:\n○ Windows validation is marked done\nMerging waits.");
    // A delivered registration no longer holds anything.
    expect(summarizeThreadDependencies([{ ...held, status: "delivered" }]).size).toBe(0);
  });

  it("names a CI run and the outcomes that wake it", () => {
    const run: ThreadDependency = {
      ...waiting, evidence: [],
      conditions: [{ backend: "codex", threadId: "", when: "ci_run", title: "Release run 8841207733",
        ciRun: { url: "https://github.com/example/app/actions/runs/8841207733", on: ["approval_gate", "finished"] } }],
    };
    expect(summarizeThreadDependencies([run]).get("codex:consumer")?.tooltip)
      .toBe("Continue after:\n○ Release run 8841207733 reaches an approval gate or finishes");
  });

  it("files a peer's registrations under its owner, apart from a local thread with the same id", () => {
    const indicators = summarizeThreadDependencies([waiting], [{ dependency: { ...waiting, holdMerge: true }, owner: { scope: "remote", instanceId: "laptop" } }]);
    expect(indicators.get(threadDependencyIndicatorKey("codex", "consumer"))).toMatchObject({ mergeHeld: false, label: "1 of 2" });
    expect(indicators.get(threadDependencyIndicatorKey("codex", "consumer", "laptop"))).toMatchObject({ mergeHeld: true, label: "Merge held" });
  });

  it("shows one registration's progress and names every prerequisite in the tooltip", () => {
    const indicator = summarizeThreadDependencies([waiting]).get("codex:consumer");
    expect(indicator).toEqual({
      count: 1,
      alert: false,
      mergeHeld: false,
      label: "1 of 2",
      tooltip: "Continue after all of:\n✓ Split settings schema has a reviewable PR\n○ Split settings schema is merged",
      // The thread card's row: the first prerequisite, then how many more.
      card: { after: true, lead: "Split settings schema", more: 1 },
    });
  });

  it("labels each single-registration state, and counts several", () => {
    const one = (patch: Partial<ThreadDependency>) =>
      summarizeThreadDependencies([{ ...waiting, ...patch }]).get("codex:consumer")?.label;
    expect(one({ mode: "any" })).toBe("Any of 2");
    expect(one({ conditions: [waiting.conditions[0]!], evidence: [] })).toBe("Waiting");
    expect(one({ status: "ready", outcome: "success" })).toBe("Ready");
    // A failed prerequisite resumes only to report it; the chip must not read as success.
    expect(one({
      status: "ready", outcome: "failure",
      evidence: [{ ...waiting.evidence[1]!, state: "failed", reason: "PR closed without merging" }],
    })).toBe("Failed");
    expect(one({
      status: "ready", outcome: "failure", onFailure: "wait",
      evidence: [{ ...waiting.evidence[1]!, state: "failed", reason: "CI failed" }],
    })).toBe("CI repair");
    expect(one({ status: "dispatching" })).toBe("Continuing");
    expect(summarizeThreadDependencies([waiting, { ...waiting, id: "waiting-2", createdAt: 3 }]).get("codex:consumer"))
      // The card leads with the earliest wait's first prerequisite and counts
      // the rest across both; the chip's label already counts registrations.
      .toMatchObject({ count: 2, label: "2 waiting", card: { after: true, lead: "Split settings schema", more: 3 } });
  });

  it("says in the tooltip when a registration reminds the operator instead of resuming", () => {
    const tooltip = summarizeThreadDependencies([{ ...waiting, deliver: "operator" }]).get("codex:consumer")!.tooltip;
    expect(tooltip).toBe("Continue after all of:\n✓ Split settings schema has a reviewable PR\n○ Split settings schema is merged\nThen reminds you.");
    expect(summarizeThreadDependencies([waiting]).get("codex:consumer")!.tooltip).not.toContain("reminds you");
  });

  it("says Blocked while a prerequisite is held on the operator, below an uncertain delivery", () => {
    const condition = { backend: "codex" as const, threadId: "sidebar-fix", when: "marked_done" as const, title: "Sidebar fix" };
    const blocked: ThreadDependency = {
      ...waiting, id: "blocked", conditions: [condition], holdMerge: true,
      evidence: [{ condition, state: "waiting", reason: "Waiting to be marked done", observedAt: 2,
        hold: { note: "Waiting for an operator-started review", blockedOn: "operator", heldBy: "agent:codex:sidebar-fix", heldAt: 2 } }],
    };
    const quiet: ThreadDependency = { ...blocked, id: "quiet", threadId: "other",
      evidence: [{ ...blocked.evidence[0]!, hold: { note: "Waiting for CI", heldBy: "agent:codex:sidebar-fix", heldAt: 2 } }] };
    const indicators = summarizeThreadDependencies([blocked, quiet]);
    // Over Merge held, which only informs.
    expect(indicators.get("codex:consumer")).toMatchObject({ label: "Blocked", alert: false });
    expect(indicators.get("codex:consumer")!.tooltip).toContain("Sidebar fix is waiting on you: Waiting for an operator-started review");
    // Something that is no thread has no row of its own to ask on.
    const subject = { ...condition, threadId: "", subject: "Vendor reply" };
    expect(summarizeThreadDependencies([{ ...blocked, conditions: [subject],
      evidence: [{ ...blocked.evidence[0]!, condition: subject }] }]).get("codex:consumer")!.label).toBe("Waiting on you");
    expect(indicators.get("codex:other")!.label).toBe("Merge held");
    const withDelivery = summarizeThreadDependencies([blocked,
      { ...waiting, id: "uncertain", status: "dispatching", error: "Delivery was interrupted", createdAt: 3 }]);
    expect(withDelivery.get("codex:consumer")!.label).toBe("Check delivery");
  });

  it("raises an uncertain delivery over every other state and leaves finished ones out", () => {
    const indicators = summarizeThreadDependencies([
      waiting,
      { ...waiting, id: "uncertain", status: "dispatching", error: "Delivery was interrupted", createdAt: 3 },
      { ...waiting, id: "done", threadId: "finished", status: "delivered" },
      { ...waiting, id: "gone", threadId: "cancelled", status: "cancelled" },
    ]);
    expect(indicators.get("codex:consumer")).toMatchObject({
      count: 2,
      alert: true,
      label: "Check delivery",
      card: { after: false, lead: "Delivery needs review", more: 0 },
    });
    expect(indicators.get("codex:consumer")!.tooltip).toBe([
      "2 active waits · 1 need delivery review.\nA continuation may have started, but delivery was not confirmed.",
      "1 × Delivery was interrupted",
      "Open Continue After to review it.",
    ].join("\n\n"));
    expect(indicators.has("codex:finished")).toBe(false);
    expect(indicators.has("codex:cancelled")).toBe(false);
  });

  it("bounds the preview independently of registration count, prerequisite count, and title length", () => {
    fc.assert(fc.property(
      fc.integer({ min: 3, max: 32 }), fc.integer({ min: 4, max: 16 }), fc.string({ minLength: 100, maxLength: 200 }),
      (count, prerequisiteCount, title) => {
        const registrations = Array.from({ length: count }, (_, index): ThreadDependency => ({
          ...waiting, id: `wait-${index}`,
          conditions: Array.from({ length: prerequisiteCount }, () => ({ ...waiting.conditions[0]!, title })),
        }));
        const indicator = summarizeThreadDependencies(registrations).get("codex:consumer")!;
        expect(indicator.label).toBe(`${count} waiting`);
        expect(indicator.tooltip).toContain(`${count} active waits.`);
        expect(indicator.tooltip).toContain(`+${count - 2} more registrations`);
        expect(indicator.tooltip).toContain(`+${prerequisiteCount - 3} more prerequisites`);
        expect(indicator.tooltip.length).toBeLessThan(1800);
        expect(indicator.count).toBe(count);
      },
    ));
  });

  it("names each delivery review's cause once, clipped, whatever the claims and errors", () => {
    fc.assert(fc.property(
      fc.array(fc.integer({ min: 0, max: 7 }), { minLength: 1, maxLength: 32, size: "max" }),
      fc.integer({ min: 0, max: 4 }),
      fc.string({ minLength: 0, maxLength: 400 }),
      (errorIndexes, ordinary, detail) => {
        const errorFor = (index: number) => `Continuation delivery needs review: provider error ${index} ${detail}`;
        const reviews = errorIndexes.map((errorIndex, index): ThreadDependency => ({
          ...waiting, id: `claim-${index}`, status: "dispatching", error: errorFor(errorIndex), createdAt: index,
        }));
        const waits = Array.from({ length: ordinary }, (_, index): ThreadDependency => ({ ...waiting, id: `wait-${index}`, createdAt: 100 + index }));
        const indicator = summarizeThreadDependencies([...waits, ...reviews]).get("codex:consumer")!;
        const reviewCount = reviews.length;
        const distinct = new Set(errorIndexes).size;
        expect(indicator.label).toBe(reviewCount > 1 ? `Check delivery · ${reviewCount}` : "Check delivery");
        expect(indicator.tooltip.split("\n")[0]).toBe(ordinary
          ? `${reviewCount + ordinary} active waits · ${reviewCount} need delivery review.`
          : reviewCount === 1 ? "1 delivery needs review." : `${reviewCount} deliveries need review.`);
        const causes = indicator.tooltip.split("\n").filter((line) => /^\d+ × /.test(line));
        // At most three causes, each one clipped line, and every claim counted once.
        expect(causes).toHaveLength(Math.min(distinct, 3));
        expect(causes.every((line) => line.length <= 130 && !line.includes("Continuation delivery needs review"))).toBe(true);
        const shown = causes.reduce((total, line) => total + Number(line.split(" × ")[0]), 0);
        const rest = indicator.tooltip.match(/^\+(\d+) more with (\d+) other errors?$/m);
        expect(shown + Number(rest?.[1] ?? 0)).toBe(reviewCount);
        expect(Number(rest?.[2] ?? 0)).toBe(Math.max(0, distinct - 3));
        // Ordinary waits are not previewed while reviews exist.
        expect(indicator.tooltip).not.toContain("Registration ");
        expect(indicator.tooltip.length).toBeLessThan(800);
      },
    ));
  });
});

describe("useThreadDependencyIndicators", () => {
  function Probe(props: { api: DesktopApi }) {
    const indicators = useThreadDependencyIndicators(props.api);
    return <output>{indicators.get("codex:consumer")?.label ?? "none"}</output>;
  }

  it("lists active registrations once, then refreshes once per burst of updates", async () => {
    vi.useFakeTimers();
    let listener: ((event: AgentEvent) => void) | undefined;
    let current: ThreadDependency[] = [waiting];
    const manage = vi.fn(async () => ({ dependencies: current }));
    const api = {
      manageThreadDependencies: manage,
      onAgentEvent: (callback: (event: AgentEvent) => void) => { listener = callback; return () => { listener = undefined; }; },
    } as unknown as DesktopApi;
    render(<Probe api={api} />);
    await act(async () => {});
    expect(manage).toHaveBeenCalledWith({ action: "active" });
    expect(screen.getByRole("status")).toHaveTextContent("1 of 2");

    current = [];
    const update = { backend: "codex", notification: { method: "thread/dependencies/updated", params: { threadId: "consumer", dependencyId: "waiting-1" } } } as AgentEvent;
    act(() => {
      listener!(update);
      listener!(update);
      listener!({ backend: "codex", notification: { method: "turn/started", params: {} } } as unknown as AgentEvent);
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(manage).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status")).toHaveTextContent("none");
  });

  it("keeps the same list when an update changes no chip", async () => {
    vi.useFakeTimers();
    let listener: ((event: AgentEvent) => void) | undefined;
    const seen: unknown[] = [];
    function Identity(props: { api: DesktopApi }) {
      const indicators = useThreadDependencyIndicators(props.api);
      if (seen.at(-1) !== indicators) seen.push(indicators);
      return null;
    }
    const manage = vi.fn(async () => ({ dependencies: [{ ...waiting, updatedAt: manage.mock.calls.length }] }));
    const api = {
      manageThreadDependencies: manage,
      onAgentEvent: (callback: (event: AgentEvent) => void) => { listener = callback; return () => undefined; },
    } as unknown as DesktopApi;
    render(<Identity api={api} />);
    await act(async () => {});
    expect(seen).toHaveLength(2);
    act(() => listener!({ backend: "codex", notification: { method: "thread/dependencies/updated", params: { threadId: "consumer", dependencyId: "waiting-1" } } } as AgentEvent));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(manage).toHaveBeenCalledTimes(2);
    expect(seen).toHaveLength(2);
  });

  it("keeps the last list when a refresh fails", async () => {
    vi.useFakeTimers();
    let listener: ((event: AgentEvent) => void) | undefined;
    const manage = vi.fn()
      .mockResolvedValueOnce({ dependencies: [waiting] })
      .mockRejectedValueOnce(new Error("offline"));
    const api = {
      manageThreadDependencies: manage,
      onAgentEvent: (callback: (event: AgentEvent) => void) => { listener = callback; return () => undefined; },
    } as unknown as DesktopApi;
    render(<Probe api={api} />);
    await act(async () => {});
    act(() => listener!({ backend: "codex", notification: { method: "thread/dependencies/updated", params: { threadId: "consumer", dependencyId: "waiting-1" } } } as AgentEvent));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(manage).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status")).toHaveTextContent("1 of 2");
  });

  it("refreshes on federated dependency invalidations, stream resets, and peer reconnects, including after an initial failure", async () => {
    vi.useFakeTimers();
    let listener: ((event: AgentEvent) => void) | undefined;
    const cpuWait: ThreadDependency = {
      ...waiting,
      id: "cpu-wait-1",
      conditions: [{ backend: "codex", threadId: "", when: "resource_checkout", resourceCheckout: { resourceId: "machine-cpu", requestKey: "req-1" } }],
      evidence: [],
    };
    let current: ThreadDependency[] = [];
    const manage = vi.fn()
      .mockRejectedValueOnce(new Error("transient connect failure"))
      .mockImplementation(async () => ({ dependencies: current }));
    const api = {
      manageThreadDependencies: manage,
      onAgentEvent: (callback: (event: AgentEvent) => void) => { listener = callback; return () => { listener = undefined; }; },
    } as unknown as DesktopApi;
    render(<Probe api={api} />);
    await act(async () => {});
    expect(screen.getByRole("status")).toHaveTextContent("none");

    // A PWFv3 / federated invalidation recovers after an initial failure and renders Waiting.
    current = [cpuWait];
    act(() => listener!({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "owner_m2" },
      notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/dependencies/updated" } },
    } as AgentEvent));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(manage).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status")).toHaveTextContent("Waiting");

    // Unrelated navigation invalidations, per-thread PWFv3 transcript stream
    // installs (federation/eventStream/changed), and non-connected peer
    // statuses must never trigger a refresh (prevents O(clicks * peers) storms).
    act(() => {
      listener!({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "owner_m2" },
        notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/name/updated", threadId: "consumer" } },
      } as AgentEvent);
      listener!({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "owner_m2" },
        notification: { method: "federation/peerStatus/changed", params: { instanceId: "owner_m2", status: "disconnected" } },
      } as AgentEvent);
      for (let click = 0; click < 20; click++) {
        listener!({
          backend: "codex",
          federationTarget: { scope: "remote", instanceId: "owner_m2" },
          notification: { method: "federation/eventStream/changed", params: { instanceId: "owner_m2", epoch: `switch-${click}` } },
        } as AgentEvent);
      }
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(manage).toHaveBeenCalledTimes(2);

    // Peer reconnect refreshes and updates the chip.
    current = [];
    act(() => listener!({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "owner_m2" },
      notification: { method: "federation/peerStatus/changed", params: { instanceId: "owner_m2", status: "connected" } },
    } as AgentEvent));
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(manage).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("status")).toHaveTextContent("none");
  });
});

describe("sidebar dependency chip", () => {
  const indicator: ThreadDependencyIndicator = {
    count: 1,
    alert: false,
    label: "1 of 2",
    tooltip: "Continue after all of:",
    mergeHeld: false,
    card: { after: true, lead: "Producer", more: 1 },
  };

  function renderChips(value: { indicator?: ThreadDependencyIndicator; open?: (thread: NavigationThreadSummary) => void }, subject = thread) {
    const onRowClick = vi.fn();
    render(
      <ThreadDependencyIndicatorsContext.Provider value={{
        byThreadKey: new Map(value.indicator ? [["codex:consumer", value.indicator]] : []),
        ...(value.open ? { open: value.open } : {}),
      }}>
        <div onClick={onRowClick}>
          <ThreadMetaChips thread={subject} />
        </div>
      </ThreadDependencyIndicatorsContext.Provider>,
    );
    return { onRowClick };
  }

  it("opens Continue After from the chip without selecting the row", () => {
    const open = vi.fn();
    const { onRowClick } = renderChips({ indicator, open });
    const chip = screen.getByRole("button", { name: "Continue after: 1 of 2" });
    expect(chip).toHaveTextContent("1 of 2");
    expect(chip).not.toHaveClass("is-alert");
    fireEvent.click(chip);
    expect(open).toHaveBeenCalledWith(thread);
    expect(onRowClick).not.toHaveBeenCalled();
    fireEvent.keyDown(chip, { key: "Enter" });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("is a plain marker where no dialog can open, and red only for an uncertain delivery", () => {
    renderChips({ indicator: { ...indicator, alert: true, label: "Check delivery" } });
    const chip = screen.getByRole("img", { name: "Continue after: Check delivery" });
    expect(chip).toHaveClass("is-alert");
    expect(chip).not.toHaveAttribute("tabindex");
  });

  it("draws nothing for a thread without registrations, nor a local thread's chip on a peer's row", () => {
    renderChips({ indicator }, {
      ...thread,
      federation: {
        ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "consumer" },
        instanceLabel: "Laptop", peerStatus: "connected", capabilities: [],
      },
    } as NavigationThreadSummary);
    expect(screen.queryByRole("img", { name: /Continue after/ })).toBeNull();
    cleanup();
    renderChips({});
    expect(screen.queryByRole("img", { name: /Continue after/ })).toBeNull();
  });

  it("draws a peer's row from the registrations its owner keeps", () => {
    render(
      <ThreadDependencyIndicatorsContext.Provider value={{
        byThreadKey: new Map([[threadDependencyIndicatorKey("codex", "consumer", "peer"), { ...indicator, mergeHeld: true, label: "Merge held" }]]),
      }}>
        <ThreadMetaChips thread={{
          ...thread,
          federation: {
            ref: { backend: "codex", target: { scope: "remote", instanceId: "peer" }, threadId: "consumer" },
            instanceLabel: "Laptop", peerStatus: "connected", capabilities: [],
          },
        } as NavigationThreadSummary} />
      </ThreadDependencyIndicatorsContext.Provider>,
    );
    expect(screen.getByRole("img", { name: "Continue after: Merge held" })).toBeInTheDocument();
  });
});
