import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { buildPullRequestStatusKey, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { compactStackMembership, type StackLayer, type StackSummary } from "@pwragent/shared/stacks/stack-status";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import { ThreadRow } from "../../navigation/ThreadRow";
import { ThreadRowDensityContext } from "../../navigation/thread-row-density";
import { PrChip } from "../../pr-status/PrChip";
import { PrRollupChip } from "../../pr-status/PrRollupChip";
import { PullRequestsPanel } from "../../thread-detail/context-panels/PullRequestsPanel";
import type { PrChipWatch } from "../../pr-watches/useThreadPrWatchIndicators";
import { threadInfoRowFacts } from "../../thread-detail/thread-info";
import { stackHoldForPr } from "../stack-pr-data";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const amberStates = [
  { layer: { health: "parent_merged" }, text: "parent merged · needs sync" },
  { layer: { health: "needs_push" }, text: "needs push" },
  { layer: { health: "held", heldBy: { number: 10, branch: "ledger-1", reason: "needs sync" } },
    text: "merge held · #10 needs sync" },
] as const satisfies readonly { layer: Pick<StackLayer, "health" | "heldBy">; text: string }[];

function fixture(height: number, newestFirst: boolean, amber?: (typeof amberStates)[number], draft = false) {
  const now = Date.now();
  const prs: PrSummary[] = Array.from({ length: height }, (_, index) => ({
    provider: "github.com", org: "example", repo: "ledger", number: 10 + index,
    url: `https://github.com/example/ledger/pull/${10 + index}`,
    title: `Ledger change ${index + 1}`, state: "passing",
    lifecycleState: amber?.layer.health === "parent_merged" && index === height - 2 ? "merged" : "open",
    reviewState: draft && index === height - 1 ? "draft" : "ready_for_review",
    baseRefName: index ? `ledger-${index}` : "main",
    headRefName: `ledger-${index + 1}`,
    createdAt: now - (newestFirst ? index : height - index) * 1_000,
  }));
  const stack: StackSummary = {
    key: "ledger-stack", name: "ledger-1", repository: "github.com:example/ledger", trunk: "main", inferred: true,
    layers: prs.map((pr, index) => ({
      branch: pr.headRefName!, parent: pr.baseRefName!, health: "in_sync", role: "holder",
      pullRequest: { number: pr.number, lifecycleState: pr.lifecycleState },
      thread: { key: "codex:ledger", title: "Ledger stack" },
      ...(index === height - 1 ? amber?.layer : undefined),
    })),
  };
  const stacks = prs.map((_, index) => ({ stack, position: index + 1 }));
  const thread: NavigationThreadSummary = {
    id: "ledger", title: "Ledger stack", titleSource: "explicit", source: "codex",
    inbox: { inInbox: false }, linkedDirectories: [], prs, stacks,
    stackMemberships: stacks.map(({ position }) => compactStackMembership(stack, position)!),
  };
  return { prs, thread };
}

it("draws the stack top first and keeps actionable status in the metadata on all three surfaces", () => {
  const heights = fc.integer({ min: 2, max: 24 });
  const amber = fc.constantFrom(...amberStates);
  fc.assert(fc.property(heights, fc.boolean(), amber, fc.boolean(), (height, newestFirst, warning, draft) => {
    const { prs, thread } = fixture(height, newestFirst, warning, draft);
    const top = prs.at(-1)!;
    const open = vi.fn();
    const detachAll = vi.fn();
    const view = render(
      <>
        <PrChip stackThread={thread} pr={top} onOpen={open} showRepoPrefix={false} showStackTag />
        <PrRollupChip stackThread={thread} prs={prs} onOpen={open} threadTitle={thread.title}
          repoPrefixedUrls="" onDetachAll={detachAll} />
        <PullRequestsPanel thread={thread} />
      </>,
    );
    try {
      fireEvent.click(screen.getByRole("button", { name: /^Stack position/ }));
      const popover = screen.getByRole("dialog", { name: /^Stack for/ });
      const rollupTrigger = screen.getByRole("button", { name: /^\d+ pull requests/ });
      fireEvent.click(rollupTrigger);
      const rollup = screen.getByRole("group", { name: /^Pull requests for/ });
      const rail = view.container.querySelector(".stack-rail-card")!;
      const expected = Array.from({ length: height }, (_, index) => String(height - index)).concat("main");
      for (const surface of [popover, rollup, rail]) {
        const list = surface.querySelector(".stack-display__list")!;
        expect(Array.from(list.children, (row) => row.getAttribute("data-position") ?? row.textContent)).toEqual(expected);
        const meta = [...list.querySelectorAll(".stack-display__status, .pr-rollup-popover__status")];
        expect(meta).toHaveLength(height);
        for (const line of meta) expect(line.textContent?.trim()).not.toMatch(/^·/);
        // The popovers' rows wear the PR's chip, so their position leads.
        const prefix = surface === rail ? `#${top.number}` : `${height}/${height}`;
        expect(meta[0]!.textContent).toBe(`${prefix}${draft ? " · draft" : ""} · ${warning.text}`);
        expect(meta[0]!.querySelector(".stack-display__warning")?.textContent).toBe(warning.text);
        expect(meta[1]!.textContent).toContain(warning.layer.health === "parent_merged"
          ? "merged" : "ready for review · checks passing");
      }
      fireEvent.click(within(rollup).getByRole("button", { name: "Detach all" }));
      expect(detachAll).toHaveBeenCalledWith(prs.toReversed());
    } finally {
      view.unmount();
    }
  }), { numRuns: 25 });
});

function checkMergedLayerDisplay(health: "needs_push" | "needs_restack" | "held", legacy: boolean) {
  const height = 2;
  const { prs, thread } = fixture(height, false, amberStates[1]);
  const bottom = prs[0]!;
  const stack = thread.stacks![0]!.stack;
  stack.layers[0]!.health = health;
  const projected = {
    ...thread,
    stackMemberships: [compactStackMembership(stack, 1)!, ...thread.stackMemberships!.slice(1)],
  };
  const merged: PrSummary = legacy
    ? { ...bottom, lifecycleState: undefined, state: "merged" }
    : { ...bottom, lifecycleState: "merged", mergedAt: Date.now() };
  const open = vi.fn();
  const surfaces = (snapshot: NavigationThreadSummary) => (
    <>
      <PrChip stackThread={snapshot} pr={snapshot.prs![0]!} onOpen={open} showRepoPrefix={false} showStackTag />
      <PrRollupChip stackThread={snapshot} prs={snapshot.prs!} onOpen={open}
        threadTitle={thread.title} repoPrefixedUrls="" />
      <PullRequestsPanel thread={snapshot} />
    </>
  );
  const view = render(surfaces(projected));
  try {
    const tag = screen.getByRole("button", { name: `Stack position 1 of ${height} for #10` });
    if (health !== "held") expect(tag.getAttribute("data-warning")).toBe("true");
    // The registry can publish the merge while both stack projections still
    // carry branch health from when the PR was open. The stack popover and
    // the PR list are both pinned sidebar cards, and pinning one closes the
    // other, so each is opened on the open PR and read after the merge.
    const publishMerge = (): void => view.rerender(surfaces({ ...projected, prs: [merged, ...prs.slice(1)] }));
    const read = (surface: Element) => {
      const lower = surface.querySelector('[data-position="1"]')!;
      return {
        status: lower.querySelector(".stack-display__status, .pr-rollup-popover__status")?.textContent,
        stale: lower.hasAttribute("data-stale"),
        upperWarning: surface.querySelector(`[data-position="${height}"] .stack-display__warning`)?.textContent,
      };
    };
    fireEvent.click(tag);
    publishMerge();
    const fromPopover = read(screen.getByRole("dialog", { name: "Stack for #10" }));
    const fromRail = read(view.container.querySelector(".stack-rail-card")!);
    view.rerender(surfaces(projected));
    fireEvent.click(screen.getByRole("button", { name: /^\d+ pull requests/ }));
    expect(screen.queryByRole("dialog", { name: "Stack for #10" })).toBeNull();
    publishMerge();
    const rollup = screen.getByRole("group", { name: /^Pull requests for/ });
    const fromRollup = read(rollup);
    const reads = [fromPopover, fromRollup, fromRail];
    const mergedLabel = legacy ? "merged" : "merged just now";
    const operation = health === "held" ? " · stack operation in progress" : "";
    expect({
      tagWarning: tag.getAttribute("data-warning"),
      lowerStatuses: reads.map(({ status }) => status),
      lowerStale: reads.map(({ stale }) => stale),
      lowerAccessibleName: within(rollup).getByRole("button", { name: /^Open example\/ledger#10,/ }).getAttribute("aria-label"),
      upperWarnings: reads.map(({ upperWarning }) => upperWarning),
    }).toEqual({
      tagWarning: operation ? "true" : null,
      lowerStatuses: [`1/${height} · ${mergedLabel}${operation}`, `1/${height} · ${mergedLabel}${operation}`, `#10 · ${mergedLabel}${operation}`],
      lowerStale: [false, false, false],
      lowerAccessibleName: `Open example/ledger#10, Ledger change 1 (merged${operation}) in browser`,
      upperWarnings: ["needs push", "needs push", "needs push"],
    });
  } finally {
    view.unmount();
  }
}

it("shows the bottom PR as merged when the stack still says it needs push", () => {
  checkMergedLayerDisplay("needs_push", false);
});

it("clears a merged PR's restack warning and dashed spine for older PR summaries", () => {
  checkMergedLayerDisplay("needs_restack", true);
});

it("shows an active stack operation alongside a merged PR's status", () => {
  checkMergedLayerDisplay("held", false);
});

it("puts stack positions only inside their PR chips, including duplicate memberships", () => {
  fc.assert(fc.property(fc.integer({ min: 2, max: 24 }), fc.boolean(), (height, duplicate) => {
    const { prs, thread } = fixture(height, false);
    // This thread holds the top PR. Repeated membership can arise when two
    // linked clones each supply a stack for the same repository and number.
    const top = prs.at(-1)!;
    const member = thread.stackMemberships!.at(-1)!;
    const view = render(<ThreadRow thread={{
      ...thread, prs: [top],
      stackMemberships: duplicate ? [member, { ...member, key: "other-clone" }] : [member],
    }} onSelectThread={vi.fn()} onOpenContextMenu={vi.fn()} />);
    try {
      const positions = within(view.container).getAllByText(`${height}/${height}`, { exact: true });
      expect(positions).toHaveLength(1);
      expect(positions[0]!.closest(".pr-chip")?.textContent ?? "").toContain(`#${top.number}`);
    } finally {
      view.unmount();
    }
  }), { numRuns: 25 });
});

it("keeps a held lead visible with its warning on the tag", () => {
  const { prs, thread } = fixture(2, false);
  const top = prs[1]!;
  const member = {
    ...thread.stackMemberships![1]!,
    heldBy: { branch: "ledger-1", number: prs[0]!.number, reason: "needs sync" as const },
  };
  const view = render(<ThreadRow thread={{ ...thread, prs: [top], stackMemberships: [member] }}
    onSelectThread={vi.fn()} onOpenContextMenu={vi.fn()} />);
  const tag = screen.getByRole("button", { name: "Stack position 2 of 2 for #11" });
  expect(tag.getAttribute("data-warning")).toBe("true");
  expect(tag.closest(".pr-chip")?.querySelector("[data-pr-url]")?.getAttribute("data-pr-url")).toBe(top.url);
  expect(view.container.querySelector(".stack-position-chip")).toBeNull();
});

it("uses the owner's tagged lead when the preview omits newer held layers", () => {
  const { prs, thread } = fixture(9, false);
  const lead = prs[0]!;
  const stackMemberships = thread.stackMemberships!.slice(0, 8).map((member) => ({
    ...member,
    ...(member.position > 1 ? { heldBy: { number: lead.number, branch: "ledger-1", reason: "CI running" as const } } : {}),
  }));
  render(<ThreadRow thread={{ ...thread, stackMemberships, stackLeadPrKey: buildPullRequestStatusKey(lead) }}
    onSelectThread={vi.fn()} onOpenContextMenu={vi.fn()} />);
  expect(screen.getByRole("button", { name: "Stack position 1 of 9 for #10" })).toBeDefined();
});

it("matches the current PR after an earlier stack layer is removed", () => {
  const { prs, thread } = fixture(3, false);
  const pr = prs[1]!;
  const stack = thread.stacks![0]!.stack;
  render(<PrChip stackThread={{ ...thread, stacks: [{ stack: { ...stack, layers: stack.layers.slice(1) }, position: 1 }] }}
    pr={pr} onOpen={vi.fn()} showRepoPrefix={false} showStackTag />);
  fireEvent.click(screen.getByRole("button", { name: "Stack position 2 of 3 for #11" }));
  const popover = screen.getByRole("dialog", { name: /^Stack for/ });
  expect(within(popover).getByText("This PR").closest("li")?.textContent).toContain("#11");
});

it("draws the bottom PR's base as the trunk for older compact rows", () => {
  const { prs, thread } = fixture(2, false);
  render(<PrRollupChip stackThread={{
    ...thread, stacks: undefined,
    stackMemberships: thread.stackMemberships!.map((member) => ({ ...member, trunk: undefined })),
  }} prs={prs} threadTitle={thread.title} repoPrefixedUrls="" onOpen={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: /^2 pull requests/ }));
  const rollup = screen.getByRole("group", { name: /^Pull requests for/ });
  expect(rollup.querySelector(".stack-display__trunk")?.textContent).toBe("main");
});

// A thread row re-asks for its own card when the pointer moves from a chip
// onto the rest of the row, so every part of a stacked pill (number, stack
// tag, ✕) and the PR rollup must count as one chip that opens its own card.
it("marks every part of a stacked PR pill and the rollup as a chip with its own card", () => {
  const { prs, thread } = fixture(3, false);
  const view = render(
    <>
      <PrChip stackThread={thread} pr={prs.at(-1)!} onOpen={vi.fn()} onDetach={vi.fn()}
        showRepoPrefix={false} showStackTag />
      <PrRollupChip stackThread={thread} prs={prs} onOpen={vi.fn()} threadTitle={thread.title}
        repoPrefixedUrls="" onDetachAll={vi.fn()} />
    </>,
  );
  const pill = view.container.querySelector(".pr-chip--stacked")!;
  const parts = [
    pill.querySelector("[data-pr-chip]"),
    pill.querySelector(".pr-chip__stack"),
    pill.querySelector(".pr-chip__detach"),
    view.container.querySelector("[data-pr-rollup]"),
  ];
  for (const part of parts) {
    expect(part).not.toBeNull();
    expect(part!.closest("[data-hover-card-trigger]")).not.toBeNull();
  }
});

/** Each layer row's chip, and the card resting on the row shows. */
function readLayerChipsAndCards(surface: HTMLElement) {
  return [...surface.querySelectorAll<HTMLElement>(".stack-display__list > [data-position]")].map((row) => {
    fireEvent.mouseEnter(row);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    const card = screen.queryByRole("tooltip");
    return {
      position: row.getAttribute("data-position"),
      chip: row.querySelector(".pr-chip")?.textContent,
      // The chip's state classes, less the class naming the surface it is on.
      state: [...row.querySelector(".pr-chip")?.classList ?? []]
        .filter((name) => name !== "stack-display__chip" && name !== "pr-rollup-popover__chip").sort().join(" "),
      draft: Boolean(row.querySelector(".pr-chip__draft-bar")),
      eye: Boolean(row.querySelector(".pr-chip__watch")),
      card: card?.textContent?.match(/example\/ledger#\d+/)?.[0],
      described: Boolean(card) && row.querySelector("button")?.getAttribute("aria-describedby") === card!.id,
    };
  });
}

// The stack popover and the `+N PRs` list both show a stack's PRs. Each
// layer with a PR wears that PR's chip, in the same state, and resting on it
// shows the PR's card, whichever of the two the operator opened. A layer
// held by a lower one wears no state of its own in either.
it("gives every stack layer the same PR chip and card in the stack popover as in the PR list", () => {
  const ciWatch: PrChipWatch = { ci: { createdAt: 1, notifyOn: ["success", "failure"] } };
  fc.assert(fc.property(fc.integer({ min: 2, max: 6 }), fc.boolean(), fc.boolean(), fc.boolean(), (height, draft, held, watched) => {
    const { prs, thread } = fixture(height, false, held ? amberStates[2] : undefined, draft);
    const top = prs.at(-1)!;
    const expected = prs.toReversed().map((pr, index) => ({
      position: String(pr.number - 9),
      chip: `#${pr.number}`,
      draft: draft && index === 0 && !held,
      eye: watched && index === 0 && !held,
      card: `example/ledger#${pr.number}`,
      described: true,
    }));
    vi.useFakeTimers();
    const stackView = render(<PrChip stackThread={thread} pr={top} onOpen={vi.fn()}
      showRepoPrefix={false} showStackTag {...(watched ? { watch: ciWatch } : {})} />);
    let stackRows: ReturnType<typeof readLayerChipsAndCards>;
    try {
      fireEvent.click(screen.getByRole("button", { name: /^Stack position/ }));
      stackRows = readLayerChipsAndCards(screen.getByRole("dialog", { name: /^Stack for/ }));
      expect(stackRows).toMatchObject(expected);
    } finally {
      stackView.unmount();
    }
    const heldPrUrls = prs.filter((pr) => stackHoldForPr(thread, pr)).map((pr) => pr.url).join("\n") || undefined;
    const listView = render(<PrRollupChip stackThread={thread} prs={prs} onOpen={vi.fn()}
      threadTitle={thread.title} repoPrefixedUrls="" heldPrUrls={heldPrUrls}
      prWatches={watched ? { watches: [], byPrKey: new Map([[buildPullRequestStatusKey(top), ciWatch]]) } : undefined} />);
    try {
      fireEvent.click(screen.getByRole("button", { name: /^\d+ pull requests/ }));
      expect(readLayerChipsAndCards(screen.getByRole("group", { name: /^Pull requests for/ }))).toEqual(stackRows);
    } finally {
      listView.unmount();
      vi.useRealTimers();
    }
  }), { numRuns: 5 });
});

it("keeps the stack popover open for a press in a layer's card", () => {
  const { prs, thread } = fixture(3, false);
  vi.useFakeTimers();
  render(<PrChip stackThread={thread} pr={prs.at(-1)!} onOpen={vi.fn()} showRepoPrefix={false} showStackTag />);
  fireEvent.click(screen.getByRole("button", { name: /^Stack position/ }));
  const popover = screen.getByRole("dialog", { name: /^Stack for/ });
  fireEvent.mouseEnter(popover.querySelector('[data-position="2"]')!);
  act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
  const card = screen.getByRole("tooltip");
  fireEvent.pointerDown(card);
  fireEvent.mouseDown(card);
  expect(screen.getByRole("dialog", { name: /^Stack for/ })).toBe(popover);
  expect(screen.getByRole("tooltip")).toBe(card);

  // A press elsewhere closes both.
  fireEvent.pointerDown(document.body);
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("dialog", { name: /^Stack for/ })).toBeNull();
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("shows the focused layer's card when the keyboard opens the stack, not a click", () => {
  const { prs, thread } = fixture(3, false);
  vi.useFakeTimers();
  render(<PrChip stackThread={thread} pr={prs.at(-1)!} onOpen={vi.fn()} showRepoPrefix={false} showStackTag />);
  const tag = screen.getByRole("button", { name: /^Stack position/ });

  fireEvent.click(tag);
  act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
  const top = screen.getByRole("dialog", { name: /^Stack for/ }).querySelector<HTMLElement>(".stack-display__open")!;
  expect(document.activeElement).toBe(top);
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.keyDown(top, { key: "Escape" });
  expect(screen.queryByRole("dialog", { name: /^Stack for/ })).toBeNull();

  fireEvent.keyDown(tag, { key: "Enter" });
  act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
  expect(screen.getByRole("tooltip").textContent).toContain("example/ledger#12");
  fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
  expect(screen.getByRole("tooltip").textContent).toContain("example/ledger#11");
});

// A layer this thread does not hold still has its place in the stack shown.
it("gives a layer the thread does not hold its stack position on its card", () => {
  const { prs, thread } = fixture(3, false);
  const top = prs.at(-1)!;
  vi.useFakeTimers();
  render(<PrChip stackThread={{ ...thread, prs: [top], stackMemberships: thread.stackMemberships!.slice(-1) }}
    pr={top} onOpen={vi.fn()} showRepoPrefix={false} showStackTag />);
  fireEvent.click(screen.getByRole("button", { name: /^Stack position/ }));
  fireEvent.mouseEnter(screen.getByRole("dialog", { name: /^Stack for/ }).querySelector('[data-position="1"]')!);
  act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
  const card = screen.getByRole("tooltip");
  expect(card.textContent).toContain("example/ledger#10");
  expect(card.textContent).toMatch(/Position\s*1 of 3/);
});

// Draft is the PR's state, not the stack's: the bar sits in the PR's lead so
// it centers under the dot and number, not across the stack tag's divider.
it("draws a stacked draft PR's bar under the PR, not across the stack tag", () => {
  const { prs, thread } = fixture(3, false, undefined, true);
  const view = render(
    <PrChip stackThread={thread} pr={prs.at(-1)!} onOpen={vi.fn()} onDetach={vi.fn()}
      showRepoPrefix={false} showStackTag />,
  );
  const pill = view.container.querySelector(".pr-chip--stacked")!;
  const bars = pill.querySelectorAll(".pr-chip__draft-bar");
  expect(bars).toHaveLength(1);
  expect(bars[0]!.parentElement).toBe(pill.querySelector(".pr-chip__trigger > .pr-chip__lead"));
});

it("keeps a held open PR as the primary PR instead of falling back to a merged PR", () => {
  const { prs, thread } = fixture(2, false);
  const heldOpen = {
    ...prs[1]!,
    number: 5691,
    url: "https://github.com/example/ledger/pull/5691",
    mergeState: "conflicting" as const,
  };
  const mergedNewer: PrSummary = {
    provider: "github.com", org: "example", repo: "ledger", number: 5688,
    url: "https://github.com/example/ledger/pull/5688",
    title: "Earlier merged change", state: "merged", lifecycleState: "merged",
    mergedAt: Date.now() - 2 * 3_600_000,
  };
  const mergedOlder: PrSummary = {
    provider: "github.com", org: "example", repo: "ledger", number: 5682,
    url: "https://github.com/example/ledger/pull/5682",
    title: "Older merged change", state: "merged", lifecycleState: "merged",
    mergedAt: Date.now() - 13 * 3_600_000,
  };
  const member = {
    ...thread.stackMemberships![1]!,
    number: heldOpen.number,
    heldBy: { branch: "ledger-1", number: 5689, reason: "CI running" as const },
  };
  const mixedThread: NavigationThreadSummary = {
    ...thread,
    prs: [mergedOlder, mergedNewer, heldOpen],
    stacks: undefined,
    stackMemberships: [member],
  };

  // Mission Control: primary chip is the held open PR (#5691), overflow chip
  // summarizes the 2 merged PRs behind it, and the popover header says held.
  const view = render(
    <ThreadRow thread={mixedThread} onSelectThread={vi.fn()} onOpenContextMenu={vi.fn()} />,
  );
  const leadChip = view.container.querySelector("[data-pr-url]");
  expect(leadChip?.getAttribute("data-pr-url")).toBe(heldOpen.url);
  const tag = screen.getByRole("button", { name: "Stack position 2 of 2 for #5691" });
  expect(tag.getAttribute("data-warning")).toBe("true");
  const overflow = view.container.querySelector("[data-pr-rollup]")!;
  expect(overflow.classList.contains("pr-chip--merged")).toBe(true);
  fireEvent.click(overflow);
  const popover = screen.getByRole("group", { name: /^Pull requests for/ });
  expect(popover.querySelector(".pr-rollup-popover__summary")?.textContent).toBe("Held by lower stack layers");
  expect(threadInfoRowFacts(mixedThread, { backendLabel: "OpenAI", machine: { label: "Local", local: true } }).pr)
    .toEqual({ pr: heldOpen, more: 2 });
  view.unmount();

  // Minimal density: names the sole open PR without reporting "all merged".
  const minimal = render(
    <ThreadRowDensityContext.Provider value="minimal">
      <ThreadRow thread={mixedThread} onSelectThread={vi.fn()} onOpenContextMenu={vi.fn()} />
    </ThreadRowDensityContext.Provider>,
  );
  const rollup = minimal.container.querySelector(".thread-row__header .thread-row__pr-rollup [data-pr-rollup]")!;
  expect(rollup.textContent).toContain("#5691");
  expect(rollup.textContent).toContain("+2");
  expect(rollup.classList.contains("pr-chip--merged")).toBe(false);
  expect(rollup.getAttribute("aria-label")).not.toContain("all merged");
  expect(rollup.getAttribute("aria-label")).toContain("Held by lower stack layers");
  minimal.unmount();
});

it("does not report all merged on the overflow chip when another held open PR sits behind the lead", () => {
  const { prs, thread } = fixture(3, false);
  const merged: PrSummary = {
    provider: "github.com", org: "example", repo: "ledger", number: 5,
    url: "https://github.com/example/ledger/pull/5",
    title: "Merged base", state: "merged", lifecycleState: "merged",
    mergedAt: Date.now() - 3_600_000,
  };
  const heldTop = { ...prs[2]!, state: "failing" as const, checkState: "failing" as const };
  const heldMid = { ...prs[1]!, state: "failing" as const, checkState: "failing" as const };
  const heldMembers = thread.stackMemberships!.slice(1).map((member) => ({
    ...member,
    heldBy: { branch: "ledger-1", number: prs[0]!.number, reason: "CI running" as const },
  }));
  const mixedThread: NavigationThreadSummary = {
    ...thread,
    prs: [merged, heldMid, heldTop],
    stacks: undefined,
    stackMemberships: heldMembers,
  };

  const view = render(
    <ThreadRow thread={mixedThread} onSelectThread={vi.fn()} onOpenContextMenu={vi.fn()} />,
  );
  expect(view.container.querySelector("[data-pr-url]")?.getAttribute("data-pr-url")).toBe(heldTop.url);
  const overflow = view.container.querySelector("[data-pr-rollup]")!;
  expect(overflow.classList.contains("pr-chip--merged")).toBe(false);
  expect(overflow.classList.contains("pr-chip--failing")).toBe(false);
  expect(overflow.getAttribute("aria-label")).not.toContain("all merged");
  expect(overflow.getAttribute("aria-label")).toContain("Held by lower stack layers");
  view.unmount();
});

it("preserves held state in the popover for layers loaded beyond compact stack previews", () => {
  const { prs, thread } = fixture(10, false);
  const failingPrs = prs.map((pr) => ({
    ...pr,
    state: "failing" as const,
    checkState: "failing" as const,
  }));
  const merged: PrSummary = {
    provider: "github.com", org: "example", repo: "ledger", number: 1,
    url: "https://github.com/example/ledger/pull/1",
    title: "Merged ancestor", state: "merged", lifecycleState: "merged",
    mergedAt: Date.now() - 3_600_000,
  };
  const heldBy = { branch: "ledger-0", number: 9, reason: "CI running" as const };
  const fullStack: StackSummary = {
    ...thread.stacks![0]!.stack,
    layers: thread.stacks![0]!.stack.layers.map((layer) => ({ ...layer, health: "held", heldBy })),
  };
  const fullMemberships = fullStack.layers.map((_, index) => compactStackMembership(fullStack, index + 1)!);
  // Compact preview only carries the first 8 stack memberships; layers 9 and 10
  // are only present once full stack details (`stacks`) are available.
  const compactMemberships = fullMemberships.slice(0, 8);
  const previewHeldUrls = failingPrs.slice(0, 8).map((pr) => pr.url).join("\n");
  const fullThread: NavigationThreadSummary = {
    ...thread,
    prs: [merged, ...failingPrs],
    stackMemberships: compactMemberships,
    stacks: fullStack.layers.map((_, index) => ({ stack: fullStack, position: index + 1 })),
  };

  const view = render(
    <PrRollupChip
      variant="overflow"
      leadPrUrl={failingPrs[9]!.url}
      stackThread={fullThread}
      prs={[merged, ...failingPrs]}
      heldPrUrls={previewHeldUrls}
      threadTitle={fullThread.title}
      repoPrefixedUrls=""
      onOpen={vi.fn()}
    />,
  );
  fireEvent.click(view.container.querySelector("[data-pr-rollup]")!);
  const popover = screen.getByRole("group", { name: /^Pull requests for/ });
  // Popover summary must stay held rather than surfacing layer 9/10 failures.
  expect(popover.querySelector(".pr-rollup-popover__summary")?.textContent).toBe("Held by lower stack layers");
  // Layer 9 (position 9, outside the 8-entry compact preview) must render neutral held chip.
  const layer9Chip = popover.querySelector('[data-position="9"] .pr-rollup-popover__chip')!;
  expect(layer9Chip.classList.contains("pr-chip--failing")).toBe(false);
  // Overflow chip must also treat layer 9 as held once full stacks are known.
  const overflow = view.container.querySelector("[data-pr-rollup]")!;
  expect(overflow.classList.contains("pr-chip--failing")).toBe(false);
  view.unmount();
});
