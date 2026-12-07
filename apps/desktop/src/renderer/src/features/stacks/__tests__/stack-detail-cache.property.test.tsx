import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { compactStackMembership, type StackSummary } from "@pwragent/shared/stacks/stack-status";
import type { DesktopApi } from "../../../lib/desktop-api";
import { PrChip } from "../../pr-status/PrChip";
import { PrRollupChip } from "../../pr-status/PrRollupChip";
import { StackNavigationContext } from "../StackBody";
import { resetStackDetailCacheForTests, STACK_DETAIL_FRESH_MS, STACK_DETAIL_USABLE_MS } from "../stack-detail-cache";
import { useSelectedStackDetails } from "../useSelectedStackDetails";

type Read = NonNullable<DesktopApi["getNavigationSelectedDetail"]>;

beforeEach(resetStackDetailCacheForTests);
afterEach(() => {
  cleanup();
  delete (window as Window & { pwragent?: unknown }).pwragent;
});

/** One stack whose layers each belong to their own thread, as the owner projects it. */
function fixture(height: number) {
  const prs: PrSummary[] = Array.from({ length: height }, (_, index) => ({
    provider: "github.com", org: "example", repo: "ledger", number: 40 + index,
    url: `https://github.com/example/ledger/pull/${40 + index}`,
    title: `Ledger change ${index + 1}`, state: "passing", lifecycleState: "open",
    baseRefName: index ? `ledger-${index}` : "main", headRefName: `ledger-${index + 1}`,
  }));
  const stack: StackSummary = {
    key: "ledger-stack", name: "ledger-1", repository: "github.com:example/ledger", trunk: "main", inferred: true,
    layers: prs.map((pr, index) => ({
      branch: pr.headRefName!, parent: pr.baseRefName!, health: "in_sync", role: "holder",
      pullRequest: { number: pr.number, lifecycleState: "open" },
      thread: { key: `codex:layer-${index + 1}`, title: `Layer ${index + 1}` },
    })),
  };
  const thread = (position: number, detailRevision: string): NavigationThreadSummary => ({
    id: `layer-${position}`, title: `Layer ${position}`, titleSource: "explicit", source: "codex",
    inbox: { inInbox: false }, prs: [prs[position - 1]!],
    linkedDirectories: [{ id: "work", kind: "local", label: "Ledger", path: "/example/ledger" }],
    stackMemberships: [{ ...compactStackMembership(stack, position)!, detailRevision }],
  });
  return { prs, stack, thread };
}

/** The owner's selected-detail read: every layer of the one stack, on one page. */
function installOwner(stack: StackSummary) {
  const read = vi.fn<Read>(async ({ ref }) => ({
    protocol: 2, ref, revision: "stack-revision", readiness: "ready", identity: "present",
    collectionPage: {
      name: "stackLayers", revision: "stack-revision", complete: true,
      values: { stackLayers: stack.layers.map((layer, index) => ({
        stackKey: stack.key, position: index + 1, layer,
        ...(index === 0 ? { stack: { key: stack.key, name: stack.name, trunk: stack.trunk,
          repository: stack.repository, inferred: stack.inferred } } : {}),
      })) },
    },
  }));
  (window as Window & { pwragent?: Partial<DesktopApi> }).pwragent = { getNavigationSelectedDetail: read };
  return read;
}

function openStack(thread: NavigationThreadSummary, pr: PrSummary, hoverFirst: boolean) {
  const view = render(<PrChip stackThread={thread} pr={pr} onOpen={vi.fn()} showRepoPrefix={false} showStackTag />);
  const tag = screen.getByRole("button", { name: /^Stack position/ });
  if (hoverFirst) fireEvent.mouseEnter(tag);
  fireEvent.click(tag);
  const popover = screen.getByRole("dialog", { name: /^Stack for/ });
  const loadedRows = () => popover.querySelectorAll(".stack-display__layer:not([data-placeholder])").length;
  return { view, popover, loadedRows };
}

type MergeDelivery = "stack detail" | "navigation row";

async function checkMergeDelivery(first: MergeDelivery) {
  const { prs, stack, thread } = fixture(2);
  const lower = stack.layers[0]!;
  lower.health = "needs_push";
  const merged: PrSummary = { ...prs[0]!, lifecycleState: "merged" };
  let lowerRow = thread(1, "open");
  let upperRow = thread(2, "open");
  installOwner(stack);
  const open = vi.fn();
  const viewForRows = () => (
    <StackNavigationContext.Provider value={{
      findThread: (_owner, key) => key === "codex:layer-1" ? lowerRow : undefined,
      openThread: open,
    }}>
      <PrChip stackThread={upperRow} pr={prs[1]!} onOpen={open} showRepoPrefix={false} showStackTag />
    </StackNavigationContext.Provider>
  );
  const view = render(viewForRows());
  async function check(step: string, isMerged: boolean) {
    await act(async () => {});
    const layer = screen.getByRole("dialog", { name: "Stack for #41" }).querySelector('[data-position="1"]');
    expect({
      step,
      chip: layer?.querySelector(".pr-chip")?.textContent,
      status: layer?.querySelector(".stack-display__status")?.textContent,
      warning: layer?.querySelector(".stack-display__warning")?.textContent,
    }).toEqual({
      step,
      chip: "#40",
      status: isMerged ? "1/2 · merged" : "1/2 · needs push",
      warning: isMerged ? undefined : "needs push",
    });
  }
  try {
    fireEvent.click(screen.getByRole("button", { name: /^Stack position/ }));
    await check("before merge", false);

    // Both snapshots belong to one owner. Either read can expose the merge
    // while the other still shows the same PR as open.
    const second = first === "stack detail" ? "navigation row" : "stack detail";
    for (const delivery of [first, second]) {
      if (delivery === "stack detail") {
        stack.layers[0] = { ...lower, pullRequest: { number: merged.number, lifecycleState: "merged" } };
        upperRow = thread(2, "merged");
      } else {
        lowerRow = { ...thread(1, "merged"), prs: [merged] };
      }
      view.rerender(viewForRows());
      await check(delivery, true);
    }
  } finally {
    view.unmount();
  }
}

it("keeps the navigation row's merge visible while the stack detail still reports open", async () => {
  await checkMergeDelivery("navigation row");
});

it("keeps a fresh stack detail's merge visible while the layer's navigation row still reports open", async () => {
  await checkMergeDelivery("stack detail");
});

it("shows a cached stack detail's merge in a grouped rollup without reading again", async () => {
  const { prs, stack, thread } = fixture(2);
  const lower = stack.layers[0]!;
  lower.health = "needs_push";
  const lowerRow = thread(1, "r1");
  const upperRow = thread(2, "r1");
  stack.layers[0] = { ...lower, pullRequest: { number: prs[0]!.number, lifecycleState: "merged" } };
  const read = installOwner(stack);
  const stackPopover = openStack(upperRow, prs[1]!, false);
  await act(async () => {});
  const lowerLayer = within(stackPopover.popover).getByText("1/2 · merged", { exact: true }).closest("li");
  expect(lowerLayer?.querySelector(".pr-chip")?.textContent).toBe("#40");
  stackPopover.view.unmount();

  const rollupThread = {
    ...upperRow, prs, stackMemberships: [...lowerRow.stackMemberships!, ...upperRow.stackMemberships!],
  };
  render(<PrRollupChip stackThread={rollupThread} prs={prs} onOpen={vi.fn()}
    threadTitle={rollupThread.title} repoPrefixedUrls="" />);
  fireEvent.click(screen.getByRole("button", { name: /^2 pull requests/ }));
  const rollup = screen.getByRole("group", { name: /^Pull requests for/ });
  const row = within(rollup).getByRole("button", { name: /^Open example\/ledger#40,/ });
  expect({ status: row.querySelector(".pr-rollup-popover__status")?.textContent, name: row.getAttribute("aria-label") })
    .toEqual({ status: "1/2 · merged", name: "Open example/ledger#40, Ledger change 1 (merged) in browser" });
  expect(read).toHaveBeenCalledTimes(1);
});

it("opens a stack another member already loaded at the same revision with every layer and no new read", async () => {
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 2, max: 8 }).chain((height) => fc.tuple(
      fc.constant(height),
      fc.integer({ min: 1, max: height }),
      fc.integer({ min: 1, max: height }),
      fc.boolean(),
    )),
    async ([height, first, second, hoverFirst]) => {
      // A failed run leaves its views mounted; shrinking must start clean.
      cleanup();
      resetStackDetailCacheForTests();
      const { prs, stack, thread } = fixture(height);
      const read = installOwner(stack);

      // The first member reads once, even when the hover prefetch and the
      // popover both want the rows.
      const opened = openStack(thread(first, "r1"), prs[first - 1]!, hoverFirst);
      await act(async () => {});
      expect(opened.loadedRows()).toBe(height);
      expect(read).toHaveBeenCalledTimes(1);
      opened.view.unmount();

      // Every member at that revision, including the first again, draws the
      // whole stack on its first frame: no loading state that grows later.
      for (const position of [second, first]) {
        const again = openStack(thread(position, "r1"), prs[position - 1]!, false);
        expect(again.loadedRows()).toBe(height);
        expect(again.popover.querySelector("[data-placeholder]")).toBeNull();
        again.view.unmount();
      }
      expect(read).toHaveBeenCalledTimes(1);

      // A new revision means the stack changed: read it again.
      const changed = openStack(thread(second, "r2"), prs[second - 1]!, false);
      expect(changed.loadedRows()).toBe(0);
      await act(async () => {});
      expect(changed.loadedRows()).toBe(height);
      expect(read).toHaveBeenCalledTimes(2);
      changed.view.unmount();
    },
  ), { numRuns: 20 });
});

it("holds one row per layer while loading, so the popover does not grow when the rows arrive", async () => {
  const { prs, stack, thread } = fixture(3);
  let finish: () => void = () => {};
  const gate = new Promise<void>((resolve) => { finish = resolve; });
  const read = installOwner(stack);
  const answer = read.getMockImplementation()!;
  read.mockImplementation(async (request) => {
    await gate;
    return await answer(request);
  });
  const { popover, loadedRows } = openStack(thread(1, "r1"), prs[0]!, false);
  const placeholders = [...popover.querySelectorAll(".stack-display__layer[data-placeholder]")];
  expect(placeholders.map((row) => row.querySelector(".stack-display__position")?.textContent)).toEqual(["3/3", "2/3", "1/3"]);
  expect(placeholders.at(-1)).toHaveProperty("dataset.current", "true");
  expect(screen.getByRole("status").textContent).toBe("Loading stack…");
  await act(async () => { finish(); });
  expect(loadedRows()).toBe(3);
  expect(popover.querySelector("[data-placeholder]")).toBeNull();
});

it("draws an aging copy at once, reads it again behind it, and stops drawing it once it is too old", async () => {
  const { prs, stack, thread } = fixture(3);
  const read = installOwner(stack);
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const titles = (popover: HTMLElement) => [...popover.querySelectorAll(".stack-display__layer:not([data-placeholder]) .stack-display__title")]
    .map((title) => title.textContent);
  try {
    const first = openStack(thread(1, "r1"), prs[0]!, false);
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(1);
    first.view.unmount();

    // Git moved with no new revision on the rows. Past the fresh window the
    // copy still draws whole on the first frame, and is read again behind it.
    now += STACK_DETAIL_FRESH_MS + 1;
    stack.layers[2] = { ...stack.layers[2]!, branch: "ledger-3-rebased" };
    const aging = openStack(thread(2, "r1"), prs[1]!, false);
    expect(titles(aging.popover)).toEqual(["ledger-3", "Ledger change 2", "ledger-1"]);
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(2);
    expect(titles(aging.popover)).toEqual(["ledger-3-rebased", "Ledger change 2", "ledger-1"]);
    aging.view.unmount();

    // That read is fresh for every member of the stack.
    const fresh = openStack(thread(3, "r1"), prs[2]!, false);
    expect(titles(fresh.popover)).toEqual(["Ledger change 3", "ledger-2", "ledger-1"]);
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(2);
    fresh.view.unmount();

    // Too old to draw at all.
    now += STACK_DETAIL_USABLE_MS + 1;
    const expired = openStack(thread(1, "r1"), prs[0]!, false);
    expect(expired.loadedRows()).toBe(0);
    await act(async () => {});
    expect(expired.loadedRows()).toBe(3);
    expect(read).toHaveBeenCalledTimes(3);
  } finally {
    clock.mockRestore();
  }
});

it("trusts a re-read that no longer has the stack over the aging copy", async () => {
  const { prs, stack, thread } = fixture(3);
  installOwner(stack);
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const first = openStack(thread(1, "r1"), prs[0]!, false);
    await act(async () => {});
    first.view.unmount();
    // The stack was dissolved before the rows saw a new revision.
    const row = thread(2, "r1");
    now += STACK_DETAIL_FRESH_MS + 1;
    stack.layers.length = 0;
    const reopened = openStack(row, prs[1]!, false);
    expect(reopened.loadedRows()).toBe(3);
    await act(async () => {});
    expect(reopened.loadedRows()).toBe(0);
    expect(screen.getByRole("status").textContent).toBe("Stack details unavailable");
  } finally {
    clock.mockRestore();
  }
});

it("re-reads an aging copy when a reader mounts, not whenever a mounted reader renders", async () => {
  const { stack, thread } = fixture(3);
  const read = installOwner(stack);
  const api = (window as Window & { pwragent?: Partial<DesktopApi> }).pwragent as DesktopApi;
  function Reader({ row }: { row: NavigationThreadSummary; tick: number }) {
    const { stacks } = useSelectedStackDetails({ thread: row, desktopApi: api, allowLegacyLookup: false });
    return <span data-testid="layers">{stacks?.[0]?.layers.length ?? "none"}</span>;
  }
  let now = Date.now();
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    const row = thread(1, "r1");
    const view = render(<Reader row={row} tick={0} />);
    await act(async () => {});
    expect(screen.getByTestId("layers").textContent).toBe("3");
    expect(read).toHaveBeenCalledTimes(1);
    // An unrelated render after the copy aged must not read again.
    now += STACK_DETAIL_FRESH_MS + 1;
    view.rerender(<Reader row={row} tick={1} />);
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(1);
    view.unmount();
    // A reader that mounts with an aging copy draws it and reads it again.
    render(<Reader row={row} tick={2} />);
    expect(screen.getByTestId("layers").textContent).toBe("3");
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});
