import "@testing-library/jest-dom/vitest";
import axe from "axe-core";
import { cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationDirectorySummary, NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { DIRECTORY_FILTER_INDEX_RESOURCE_ID } from "../../../lib/navigation-window-demand";
import { createNavigationPageState } from "../../../lib/navigation-query-state";
import type { NavigationWindowResource } from "../../../lib/navigation-window-queries";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import { FixtureSidebar as Sidebar } from "../../../test/navigation-presentation-fixture";
import { ThreadMetaChips } from "../ThreadMetaChips";
import { useDirectoryThreadFilter } from "../useDirectoryThreadFilter";

// The operator's report: an Antigravity thread sat Held behind a Continuing
// dependency and could only be found by scrolling. Attention's card had no
// Held or Waiting row, a read Held thread had left Attention altogether, no
// row marked a failed turn, and Directories had no filter at all.

const NOW = 1_000_000;
const CODEX = {
  kind: "codex", label: "Codex", available: true, methods: [],
  capabilities: { archiveThread: true },
} as unknown as BackendSummary;

function thread(id: string, directory: string, extra: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id, source: "codex", title: `Thread ${id}`, titleSource: "explicit", createdAt: 10, updatedAt: 10,
    linkedDirectories: [{ id: directory, kind: "local", label: directory, path: `/repos/${directory}` }],
    inbox: { inInbox: false, lastSeenAt: 100 }, threadStatus: "idle", ...extra,
  };
}

function project(name: string, threads: readonly NavigationThreadSummary[]): NavigationDirectorySummary {
  return {
    key: `directory:/repos/${name}`, kind: "directory", label: name, path: `/repos/${name}`,
    threadKeys: threads.filter((row) => row.linkedDirectories[0]?.label === name).map((row) => `codex:${row.id}`),
    needsAttentionCount: 0, latestUpdatedAt: 10,
  };
}

// A read thread held behind a dependency, a pinned held thread, a settled
// held thread (filed away, so never listed), a failed turn, and a quiet one.
const heldRead = thread("held-read", "dormer", { queueHeld: true, dependencyWaiting: true, title: "Dormer PRD" });
const heldPinned = thread("held-pinned", "pwragnt", { queueHeld: true, pinnedRank: "1", title: "Release checklist" });
const heldSettled = thread("held-settled", "pwragnt", { queueHeld: true, settledAt: 50, title: "Filed held" });
const failed = thread("failed", "pwragnt", { lastTurnFailedAt: 200, title: "Wave 4C", inbox: { inInbox: true, lastSeenAt: 100 } });
const quiet = thread("quiet", "riser", { title: "Quiet thread" });
const threads = [heldRead, heldPinned, heldSettled, failed, quiet];
const directories = ["dormer", "pwragnt", "riser"].map((name) => project(name, threads));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderSidebar(props: Partial<ComponentProps<typeof Sidebar>> = {}) {
  return render(
    <Sidebar
      backends={[CODEX]}
      browseMode="directories"
      directories={directories}
      loading={false}
      creatingThread={undefined}
      selectedItemKey={undefined}
      snoozeClockNow={NOW}
      threads={threads}
      onBrowseModeChange={() => undefined}
      onAttentionScopeChange={() => undefined}
      onReactionFilterChange={() => undefined}
      onDirectoryFilterChange={() => undefined}
      onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
      onSelectThread={() => undefined}
      {...props}
    />,
  );
}

describe("Attention card", () => {
  it("offers Held and Waiting rows and keeps a read Held thread in the queue", () => {
    const onAttentionScopeChange = vi.fn();
    renderSidebar({ browseMode: "attention", onAttentionScopeChange });
    const browser = screen.getByRole("region", { name: "Thread browser" });
    // Read and idle, yet listed: its message waits on the operator.
    expect(within(browser).getByText("Dormer PRD")).toBeInTheDocument();
    expect(within(browser).queryByText("Quiet thread")).toBeNull();
    // Filed in Settled, so out of Attention even with a held message.
    expect(within(browser).queryByText("Filed held")).toBeNull();

    const tab = screen.getByRole("tab", { name: /^Attention,/ });
    fireEvent.focus(tab);
    const card = screen.getByRole("tooltip");
    const held = within(card).getByRole("button", { name: /^Held/ });
    expect(held).toHaveTextContent("A message waits for Retry or Delete");
    expect(held).toHaveTextContent("2");
    expect(within(card).getByRole("button", { name: /^Waiting/ })).toHaveTextContent("1");
    expect(within(card).getByRole("button", { name: /^Failed/ })).toHaveTextContent("1");
    fireEvent.click(held);
    expect(onAttentionScopeChange).toHaveBeenLastCalledWith("held");
  });

  it("lists exactly the held members when narrowed to Held", () => {
    renderSidebar({ browseMode: "attention", attentionScope: "held" });
    const browser = screen.getByRole("region", { name: "Thread browser" });
    expect(within(browser).getByText("Dormer PRD")).toBeInTheDocument();
    expect(within(browser).getByText("Release checklist")).toBeInTheDocument();
    expect(within(browser).queryByText("Wave 4C")).toBeNull();
    expect(browser.querySelector(".attention-scope")).toHaveTextContent("Held");
  });
});

describe("Thread rows", () => {
  it("marks an unread turn failure, and drops the mark once the thread is read", () => {
    const { unmount } = renderSidebar({ browseMode: "attention" });
    const row = screen.getByText("Wave 4C").closest(".thread-row-shell") as HTMLElement;
    expect(within(row).getByRole("img", { name: "A turn failed" })).toHaveTextContent("Failed");
    unmount();
    // Read since: the selection opens its project in Directories.
    const read = { ...failed, inbox: { inInbox: false, lastSeenAt: 300 } };
    renderSidebar({ threads: [heldRead, heldPinned, heldSettled, read, quiet], selectedItemKey: "codex:failed" });
    const readRow = screen.getByText("Wave 4C").closest(".thread-row-shell") as HTMLElement;
    expect(within(readRow).queryByRole("img", { name: "A turn failed" })).toBeNull();
  });

  it("marks a held message the owner reports, without this window's queue", () => {
    renderSidebar({ selectedItemKey: "codex:held-read" });
    const row = screen.getByText("Dormer PRD").closest(".thread-row-shell") as HTMLElement;
    expect(within(row).getByRole("img", { name: "A message is held" })).toBeInTheDocument();
  });
});

describe("Directories filter", () => {
  it("offers every state the threads outside Settled are in, from any lens", () => {
    const onDirectoryFilterChange = vi.fn();
    renderSidebar({ browseMode: "inbox", onDirectoryFilterChange });
    const tab = screen.getByRole("tab", { name: "Directories" });
    fireEvent.focus(tab);
    const card = screen.getByRole("tooltip");
    expect(card).toHaveTextContent("Threads grouped by linked Git directory");
    // Held counts the read and the pinned held threads, not the settled one.
    const held = within(card).getByRole("button", { name: /^State Held:/ });
    expect(held).toHaveTextContent("2");
    expect(within(card).getByRole("button", { name: /^State Waiting:/ })).toHaveTextContent("1");
    expect(within(card).queryByRole("button", { name: /^State Question:/ })).toBeNull();
    fireEvent.click(held);
    expect(onDirectoryFilterChange).toHaveBeenLastCalledWith({ states: { include: ["held"] } });
  });

  it("keeps the projects, lists only their matches, and names the filter", async () => {
    const onDirectoryFilterChange = vi.fn();
    renderSidebar({ directoryFilter: { state: "held" }, onDirectoryFilterChange });
    const tab = screen.getByRole("tab", { name: "Directories, showing held" });
    expect(tab).toHaveAttribute("data-directory-filter", "true");
    const browser = screen.getByRole("region", { name: "Thread browser" });
    const strip = screen.getByRole("region", { name: "Active Directories filter" });
    // Two projects match; the quiet project is left out.
    expect(strip).toHaveTextContent("2 threads · 2 projects");
    expect(within(strip).getByRole("button", { name: /^State Held: showing only these/ })).toBeInTheDocument();
    expect(within(browser).getByText("dormer")).toBeInTheDocument();
    expect(within(browser).getByText("pwragnt")).toBeInTheDocument();
    expect(within(browser).queryByText("riser")).toBeNull();
    expect(within(browser).getByText("Dormer PRD")).toBeInTheDocument();
    expect(within(browser).getByText("Release checklist")).toBeInTheDocument();
    expect(within(browser).queryByText("Wave 4C")).toBeNull();
    expect(within(browser).queryByText("Filed held")).toBeNull();
    // No section dividers while a filter is on.
    expect(within(browser).queryByText("Unpinned")).toBeNull();
    expect(within(browser).queryByText("Settled")).toBeNull();

    const results = await axe.run(strip, { runOnly: ["button-name", "aria-prohibited-attr", "aria-allowed-role"] });
    expect(results.violations).toEqual([]);
    // Show All is the keyboard's way back.
    const showAll = within(strip).getByRole("button", { name: "Show All" });
    expect(showAll).not.toHaveAttribute("tabindex", "-1");
    fireEvent.click(showAll);
    expect(onDirectoryFilterChange).toHaveBeenLastCalledWith(undefined);
  });

  it("says when no project has a match, with the way back", () => {
    const onDirectoryFilterChange = vi.fn();
    renderSidebar({ directoryFilter: { state: "question" }, onDirectoryFilterChange });
    const browser = screen.getByRole("region", { name: "Thread browser" });
    expect(within(browser).getByText(/No threads in any project match this filter\./)).toBeInTheDocument();
    fireEvent.click(within(browser).getAllByRole("button", { name: "Show All" }).at(-1)!);
    expect(onDirectoryFilterChange).toHaveBeenLastCalledWith(undefined);
  });

  it("clears both parts from the card's footer", () => {
    const onDirectoryFilterChange = vi.fn();
    renderSidebar({ directoryFilter: { state: "held", reactions: { include: ["🚀"] } }, onDirectoryFilterChange });
    fireEvent.focus(screen.getByRole("tab", { name: "Directories, showing held, emoji 🚀" }));
    const card = screen.getByRole("tooltip");
    fireEvent.click(within(card).getByRole("button", { name: /Show All Directories/ }));
    expect(onDirectoryFilterChange).toHaveBeenLastCalledWith(undefined);
  });
});

describe("Continue After delivery to review", () => {
  // A continuation was admitted but its delivery could not be confirmed:
  // only the operator can retire it, so the read thread stays in Attention.
  const delivery = thread("delivery", "riser", { dependencyReview: true, dependencyWaiting: true, title: "Bring-up continuation" });
  const population = [...threads, delivery];
  const projects = ["dormer", "pwragnt", "riser"].map((name) => project(name, population));

  it("keeps the read thread in Attention behind its own card row", () => {
    const onAttentionScopeChange = vi.fn();
    renderSidebar({ browseMode: "attention", threads: population, directories: projects, onAttentionScopeChange });
    const browser = screen.getByRole("region", { name: "Thread browser" });
    expect(within(browser).getByText("Bring-up continuation")).toBeInTheDocument();
    fireEvent.focus(screen.getByRole("tab", { name: /^Attention,/ }));
    const row = within(screen.getByRole("tooltip")).getByRole("button", { name: /^Delivery to review/ });
    expect(row).toHaveTextContent("Delivery could not be confirmed");
    expect(row).toHaveTextContent("1");
    fireEvent.click(row);
    expect(onAttentionScopeChange).toHaveBeenLastCalledWith("delivery");
  });

  it("filters Directories to it", () => {
    renderSidebar({ threads: population, directories: projects, directoryFilter: { state: "delivery" } });
    const browser = screen.getByRole("region", { name: "Thread browser" });
    const strip = screen.getByRole("region", { name: "Active Directories filter" });
    expect(strip).toHaveTextContent("1 thread · 1 project");
    expect(within(strip).getByRole("button", { name: /^State Delivery to review: showing only these/ })).toBeInTheDocument();
    expect(within(browser).getByText("Bring-up continuation")).toBeInTheDocument();
    expect(within(browser).queryByText("Quiet thread")).toBeNull();
  });
});

describe("Continue After prerequisite held on the operator", () => {
  // A child holds its parent's wait for something only the operator can do:
  // the read, idle parent stays in Attention so the operator sees it.
  const blocked = thread("blocked", "riser", { dependencyBlocked: true, dependencyWaiting: true, title: "CPU analysis" });
  const population = [...threads, blocked];
  const projects = ["dormer", "pwragnt", "riser"].map((name) => project(name, population));

  it("keeps the read thread in Attention behind its own card row", () => {
    const onAttentionScopeChange = vi.fn();
    renderSidebar({ browseMode: "attention", threads: population, directories: projects, onAttentionScopeChange });
    const browser = screen.getByRole("region", { name: "Thread browser" });
    expect(within(browser).getByText("CPU analysis")).toBeInTheDocument();
    fireEvent.focus(screen.getByRole("tab", { name: /^Attention,/ }));
    const row = within(screen.getByRole("tooltip")).getByRole("button", { name: /^Waiting on you/ });
    expect(row).toHaveTextContent("A prerequisite needs you before it can finish");
    expect(row).toHaveTextContent("1");
    fireEvent.click(row);
    expect(onAttentionScopeChange).toHaveBeenLastCalledWith("blocked");
  });

  it("filters Directories to it", () => {
    renderSidebar({ threads: population, directories: projects, directoryFilter: { state: "blocked" } });
    const browser = screen.getByRole("region", { name: "Thread browser" });
    const strip = screen.getByRole("region", { name: "Active Directories filter" });
    expect(strip).toHaveTextContent("1 thread · 1 project");
    expect(within(strip).getByRole("button", { name: /^State Waiting on you: showing only these/ })).toBeInTheDocument();
    expect(within(browser).getByText("CPU analysis")).toBeInTheDocument();
    expect(within(browser).queryByText("Quiet thread")).toBeNull();
  });
});

describe("review fixes", () => {
  it("draws a matching project the window's own list does not hold", () => {
    // The shared index's page held only dormer; the filter's own index also names riser.
    const riserHeld = thread("riser-held", "riser", { queueHeld: true });
    const population = [...threads, riserHeld];
    const owned = ["dormer", "pwragnt", "riser"].map((name) => project(name, population));
    const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", pageSize: 100,
      query: { kind: "directory-index", threadFilter: { state: "held" } } };
    const page = navigationQueryFixture(request, { directories: owned, threads: population }, { now: NOW });
    const resources = new Map<string, NavigationWindowResource>([[DIRECTORY_FILTER_INDEX_RESOURCE_ID,
      { id: DIRECTORY_FILTER_INDEX_RESOURCE_ID, loading: false, state: { ...createNavigationPageState(request), page, stale: false } }]]);
    const dormer: Array<{ key: string; fromRow?: true }> = [{ key: "directory:/repos/dormer" }];
    const { result } = renderHook(() => useDirectoryThreadFilter({
      active: true, filter: { state: "held" }, resources, directories: dormer, fromRow: (row) => ({ key: row.key, fromRow: true as const }),
    }));
    expect(result.current.directories.map((directory) => directory.key)).toEqual(
      ["directory:/repos/dormer", "directory:/repos/pwragnt", "directory:/repos/riser"]);
    // The window's own row wins where it has one.
    expect(result.current.directories[0]).toBe(dormer[0]);
    expect(result.current.directories[2]).toEqual({ key: "directory:/repos/riser", fromRow: true });
    expect(result.current.matches?.total).toBe(3);
  });

  it("keeps an owner-matched read thread that waits on an approval this window cannot see", () => {
    const { result } = renderHook(() => useDirectoryThreadFilter({
      active: true, filter: { state: "review" }, directories: [], fromRow: (row) => row, now: NOW,
    }));
    const awaitingApproval = { ...thread("approval", "riser"), needsInput: true } as NavigationThreadSummary;
    expect(result.current.matcher?.matches(awaitingApproval)).toBe(true);
    expect(result.current.matcher?.matches(thread("plain", "riser"))).toBe(false);
  });

  it("marks a snoozed thread Failed only for a failure since it was snoozed, as its count does", () => {
    const beforeSnooze = thread("snoozed", "riser", { lastTurnFailedAt: 200, snoozedAt: 300, snoozedUntil: NOW + 1_000 });
    const { unmount } = render(<ThreadMetaChips thread={beforeSnooze} snoozeClockNow={NOW} />);
    expect(screen.queryByRole("img", { name: "A turn failed" })).toBeNull();
    unmount();
    render(<ThreadMetaChips thread={{ ...beforeSnooze, lastTurnFailedAt: 400 }} snoozeClockNow={NOW} />);
    expect(screen.getByRole("img", { name: "A turn failed" })).toBeInTheDocument();
  });
});
