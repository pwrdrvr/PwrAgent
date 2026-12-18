import { act, render, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  buildPullRequestStatusKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ThreadPullRequestWatchSummary } from "@pwragent/shared/contracts/thread-tools";
import type { DesktopApi } from "../../../lib/desktop-api";
import { StarMapScreen } from "../StarMapScreen";

/**
 * A PR watch or Continue After update changes one thread. The map lists both
 * so its cards' PR chips match the sidebar's, but the list belongs to the
 * chips: an update must not re-render the map itself (thousands of lines of
 * layout, culling and snapshot work) or every card's chip.
 */

const { screenRenders, chipRenders } = vi.hoisted(() => ({
  screenRenders: { count: 0 },
  chipRenders: { count: 0 },
}));

// Called once per StarMapScreen render, and nowhere else.
vi.mock("../useStarMapForeground", () => ({
  useStarMapForeground: () => {
    screenRenders.count++;
    return true;
  },
}));

// Called once per PrChip render.
vi.mock("../../pr-status/pr-chip-state", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../pr-status/pr-chip-state")>();
  return {
    ...actual,
    prChipModifierClasses: (...args: Parameters<typeof actual.prChipModifierClasses>) => {
      chipRenders.count++;
      return actual.prChipModifierClasses(...args);
    },
  };
});

const HEALTH = {
  enabled: false, role: "client" as const, status: "disabled" as const, instanceId: "pwr_local",
  localCelestialIcon: "sun" as const, localLabel: "Studio", localProfileName: "default", peers: [],
};

function prFor(index: number): PrSummary {
  return {
    provider: "github.com", org: "acme", repo: "orbit", number: 100 + index,
    url: `https://github.com/acme/orbit/pull/${100 + index}`,
    state: "pending", checkState: "pending", lifecycleState: "open", reviewState: "ready_for_review",
  };
}

function threadFor(index: number): NavigationThreadSummary {
  return {
    id: `t${index}`, title: `Thread ${index}`, titleSource: "generated", source: "codex",
    linkedDirectories: [], inbox: { inInbox: false }, updatedAt: 100, prs: [prFor(index)],
  } as unknown as NavigationThreadSummary;
}

function watchFor(index: number): ThreadPullRequestWatchSummary {
  const pr = prFor(index);
  return {
    watchId: `watch-${index}`, backend: "codex", threadId: `t${index}`,
    prKey: buildPullRequestStatusKey(pr), prUrl: pr.url, prNumber: pr.number,
    headSha: "0123456789abcdef0123456789abcdef01234567", notifyOn: ["success", "failure"],
    createdAt: 1, failureHandledByAutoFix: false, kind: "checks",
  };
}

type Listener = (event: { notification: { method: string }; federationTarget?: unknown }) => void;

/** Renders `cards` cards, then lands one watch on thread 0 and counts renders. */
async function measure(cards: number, method: "thread/prWatches/updated" | "thread/dependencies/updated") {
  const listeners = new Set<Listener>();
  let watches: ThreadPullRequestWatchSummary[] = [];
  let dependencies: unknown[] = [];
  const desktopApi = {
    readFederationHealth: async () => ({ health: HEALTH }),
    onAgentEvent: (listener: Listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    readStarMapArrangement: async () => ({ entries: [] }),
    setStarMapCardPosition: async () => undefined,
    manageThreadPrWatches: async () => ({ ok: true, active: watches }),
    manageThreadDependencies: async () => ({ dependencies, mergeHolds: [] }),
  } as unknown as DesktopApi;
  render(
    <StarMapScreen
      desktopApi={desktopApi}
      localThreads={Array.from({ length: cards }, (_, index) => threadFor(index))}
      sessionKeys={{}}
      localInstanceLabel="Studio"
      onOpenLocalThread={() => undefined}
      onFocusLocalInstance={() => undefined}
    />,
  );
  await waitFor(() => expect(document.querySelectorAll("[data-pr-url]").length).toBeGreaterThan(0));
  // Let mount-time reads and layout settle.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });

  screenRenders.count = 0;
  chipRenders.count = 0;
  if (method === "thread/prWatches/updated") {
    watches = [watchFor(0)];
  } else {
    const pr = prFor(0);
    const condition = { backend: "codex", threadId: "t0", when: "merge_build", prUrl: pr.url };
    dependencies = [{
      id: "wait-0", backend: "codex", threadId: "t0", mode: "all", onFailure: "notify", status: "waiting",
      wakeOn: "failure", automatic: true, conditions: [condition],
      evidence: [{ condition, state: "waiting", reason: "Waiting for PR merge", observedAt: 1, prUrl: pr.url }],
      createdAt: 1, updatedAt: 1,
    }];
  }
  for (const listener of listeners) listener({ notification: { method } });
  // Past the hooks' refresh debounce, then the read.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
  const landed = method === "thread/prWatches/updated"
    ? document.querySelectorAll(".pr-chip__watch").length
    : -1;
  return { screen: screenRenders.count, chips: chipRenders.count, landed, mounted: document.querySelectorAll("[data-pr-url]").length };
}

describe("Star Map PR watch updates", () => {
  // Measured with 10, 20 and 40 cards (8 mounted in jsdom): before the lists
  // moved into StarMapPrWatchProviders, each update rendered StarMapScreen
  // twice at every size; now it renders only the one chip it changed.
  it("re-renders only the changed chip when a PR watch lands", async () => {
    expect(await measure(10, "thread/prWatches/updated")).toMatchObject({ screen: 0, chips: 1, landed: 1 });
  });

  it("re-renders only the changed chip when a merge build wait lands", async () => {
    expect(await measure(10, "thread/dependencies/updated")).toMatchObject({ screen: 0, chips: 1 });
  });
});
