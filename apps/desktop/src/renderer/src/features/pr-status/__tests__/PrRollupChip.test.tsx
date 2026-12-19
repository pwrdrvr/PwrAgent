import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPullRequestStatusKey,
  type NavigationSelectedDetailRequest,
  type NavigationSelectedDetailResponse,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import { HOVER_TRANSITION_GRACE_MS } from "../../../lib/useHoverTransitionGrace";
import { PrRollupChip } from "../PrRollupChip";
import { PrChip } from "../PrChip";
import { summarizeThreadPrWatches } from "../../pr-watches/useThreadPrWatchIndicators";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function pr(number: number, overrides: Partial<PrSummary> = {}): PrSummary {
  return {
    provider: "github.com",
    number,
    org: "acme",
    repo: "orbit",
    title: `Change ${number}`,
    url: `https://github.com/acme/orbit/pull/${number}`,
    state: "passing",
    checkState: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "mergeable",
    ...overrides,
  };
}

const passing = pr(10);
const failing = pr(11, { checkState: "failing", state: "failing" });
const merged = pr(12, { lifecycleState: "merged", state: "merged" });

function renderRollup(prs: PrSummary[], onRowClick = vi.fn()) {
  const onOpen = vi.fn();
  const view = render(
    // The row's own click handler: the chip must not reach it.
    <div onClick={onRowClick}>
      <PrRollupChip
        prs={prs}
        repoPrefixedUrls=""
        threadTitle="Orbit refactor"
        onOpen={onOpen}
      />
    </div>,
  );
  return { ...view, onOpen, onRowClick };
}

function focusRollupRow() {
  const { container } = renderRollup([passing, failing]);
  const trigger = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
  fireEvent.click(trigger);
  const list = screen.getByRole("group");
  const row = within(list).getByRole("button", { name: /^Open acme\/orbit#11\b/ });
  act(() => row.focus());
  return { trigger, list, card: screen.getByRole("tooltip") };
}

describe("PrRollupChip", () => {
  it("covers only the gap outside the list when keyboard focus opens the card", () => {
    const cases = [[300, 30], [380, 65]] as const;
    for (const [width, chipWidth] of cases) {
      const listRight = 24 + width;
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("pr-rollup-popover")) return new DOMRect(24, 80, width, 200);
        if (this.classList.contains("pr-rollup-popover__row")) return new DOMRect(24, 120, width - chipWidth, 40);
        if (this.classList.contains("pr-status-card")) return new DOMRect(listRight + 10, 120, 272, 120);
        return new DOMRect(24, 60, 75, 20);
      });
      const { card } = focusRollupRow();
      const bridge = card.querySelector<HTMLElement>(".tooltip-hover-bridge")!;
      expect(bridge.style.width).toBe("10px");
      expect(bridge.style.left).toBe("-10px");
      cleanup();
      vi.restoreAllMocks();
    }
  });

  it("returns focus to the rollup trigger on Escape from a card button", () => {
    const { trigger, list, card } = focusRollupRow();
    const action = card.querySelector("button")!;
    act(() => action.focus());
    expect(action).toHaveFocus();
    fireEvent.keyDown(action, { key: "Escape" });
    expect(list).not.toBeInTheDocument();
    expect(card).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it.each([
    ["above", new DOMRect(24, 10, 272, 60), true],
    ["below", new DOMRect(24, 290, 272, 60), true],
    ["beside", new DOMRect(334, 110, 272, 60), true],
    ["overlapping", new DOMRect(24, 250, 272, 60), false],
  ] as const)("keeps the card reachable when it sits %s the list", (_placement, box, reachable) => {
    vi.useFakeTimers();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("pr-rollup-popover")) return new DOMRect(24, 80, 300, 200);
      if (this.classList.contains("pr-status-card")) return box;
      return new DOMRect(24, 120, 200, 40);
    });
    const { list, card } = focusRollupRow();
    fireEvent.mouseLeave(list);
    if (!reachable) {
      expect(card).not.toBeInTheDocument();
      return;
    }
    act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS - 1));
    expect(card).toBeInTheDocument();
    fireEvent.mouseEnter(card);
    act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS));
    expect(card).toBeInTheDocument();
  });

  it("offers the same footer as a standalone sidebar chip for every PR in the list", () => {
    fc.assert(fc.property(fc.shuffledSubarray([passing, failing, merged], {
      minLength: 2,
      maxLength: 3,
    }), fc.boolean(), (prs, overflow) => {
      const target = prs.at(-1)!;
      const onDetach = vi.fn();
      const onOpen = vi.fn();
      const { container } = render(
        <>
          <PrChip pr={target} showRepoPrefix={false} onOpen={onOpen} onDetach={onDetach} cardActions />
          <PrRollupChip prs={prs} repoPrefixedUrls="" threadTitle="Orbit refactor"
            onOpen={onOpen} onDetach={onDetach} variant={overflow ? "overflow" : "rollup"} />
        </>,
      );
      try {
        const footer = (card: HTMLElement) => [...card.querySelectorAll(".pr-status-card__action")]
          .map((button) => button.textContent);
        const lead = container.querySelector<HTMLElement>("[data-pr-chip]")!;
        fireEvent.focus(lead);
        const expected = footer(screen.getByRole("tooltip"));
        expect(expected).toEqual(["Copy URL", "Detach"]);
        fireEvent.blur(lead);
        const trigger = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
        fireEvent.click(trigger);
        const row = within(screen.getByRole("group")).getByRole("button", {
          name: new RegExp(`^Open acme/orbit#${target.number}\\b`),
        });
        fireEvent.focus(row);
        const card = screen.getByRole("tooltip");
        expect(footer(card)).toEqual(expected);
        fireEvent.pointerDown(card);
        expect(trigger).toHaveAttribute("aria-expanded", "true");
        fireEvent.click(card.querySelector<HTMLElement>(".pr-status-card__action--detach")!);
        expect(onDetach).toHaveBeenCalledExactlyOnceWith(target);
      } finally {
        cleanup();
      }
    }), { numRuns: 16 });
  });

  it("renders a lone PR as the ordinary chip", () => {
    const { container } = renderRollup([failing]);
    expect(container.querySelector("[data-pr-chip]")).toHaveTextContent("#11");
    expect(container.querySelector("[data-pr-rollup]")).toBeNull();
  });

  it("wears the least ready PR's state and names the count", () => {
    const { container } = renderRollup([passing, merged, failing]);
    const chip = container.querySelector("[data-pr-rollup]")!;
    expect(chip).toHaveTextContent("3 PRs");
    expect(chip).toHaveClass("pr-chip", "pr-chip--failing");
    expect(chip).toHaveAttribute(
      "aria-label",
      "3 pull requests, ready for review · checks failing",
    );
    expect(chip).toHaveAttribute("aria-expanded", "false");
  });

  it("names the only open PR and counts the finished ones", () => {
    const closed = pr(13, { lifecycleState: "closed", state: "closed" });
    const { container } = renderRollup([merged, failing, closed]);
    const chip = container.querySelector("[data-pr-rollup]")!;
    expect(chip.querySelector(".pr-chip__lead")).toHaveTextContent("#11");
    expect(chip.querySelector(".pr-chip__more")).toHaveTextContent("+2");
    expect(chip).toHaveClass("pr-chip--failing");
    expect(chip).toHaveAttribute(
      "aria-label",
      "3 pull requests, #11 open, ready for review · checks failing",
    );
  });

  it("keeps the draft bar under the lead PR", () => {
    const draft = pr(14, { reviewState: "draft" });
    const { container } = renderRollup([draft, merged]);
    expect(container.querySelector(".pr-chip__lead .pr-chip__draft-bar")).not.toBeNull();
  });

  it("uses the lead PR's repository prefix when it needs one", () => {
    render(
      <PrRollupChip
        prs={[failing, merged]}
        repoPrefixedUrls={failing.url}
        threadTitle="Orbit refactor"
        onOpen={vi.fn()}
      />,
    );
    expect(document.querySelector(".pr-chip__lead")).toHaveTextContent("acme/orbit#11");
    // The number is its own run: a draft bar centers under it, not the name.
    expect(document.querySelector(".pr-chip__lead .pr-chip__number")).toHaveTextContent(/^#11$/);
  });

  it("opens a list of every PR, least ready first, without selecting the row", () => {
    const { container, onOpen, onRowClick } = renderRollup([passing, merged, failing]);
    const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
    fireEvent.click(chip);
    expect(onRowClick).not.toHaveBeenCalled();
    expect(chip).toHaveAttribute("aria-expanded", "true");

    const list = screen.getByRole("group", { name: "Pull requests for Orbit refactor" });
    const rows = within(list).getAllByRole("button");
    expect(rows.map((row) => row.closest("li")!.textContent)).toEqual([
      "Change 11ready for review · checks failing#11",
      "Change 10ready for review · checks passing#10",
      "Change 12merged#12",
    ]);

    fireEvent.click(rows[1]!);
    expect(onOpen).toHaveBeenCalledWith(passing.url);
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("opens the 19th attachment and only offers Detach all with the complete list", async () => {
    const closed = Array.from({ length: 18 }, (_, index) =>
      pr(3969 + index, { lifecycleState: "closed", state: "closed" }));
    const attached = pr(4004);
    const getNavigationSelectedDetail = vi.fn(async (request: NavigationSelectedDetailRequest): Promise<NavigationSelectedDetailResponse> => ({
      protocol: 2,
      ref: request.ref,
      revision: "attached",
      readiness: "ready",
      identity: "present",
      collectionPage: request.collection?.cursor
        ? { name: "prs", revision: "attached", complete: true, values: { prs: [...closed.slice(16), attached] } }
        : { name: "prs", revision: "attached", complete: false, nextCursor: "next", values: { prs: closed.slice(0, 16) } },
    }));
    const onAgentEvent = vi.fn<NonNullable<DesktopApi["onAgentEvent"]>>();
    vi.stubGlobal("pwragent", { getNavigationSelectedDetail, onAgentEvent });
    const onOpen = vi.fn();
    const onDetachAll = vi.fn();
    const { container } = render(
      <PrRollupChip
        variant="overflow"
        prs={closed.slice(0, 16)}
        attachmentThread={{ id: "thread", source: "codex", prsTruncated: true, prCount: 19 }}
        repoPrefixedUrls=""
        threadTitle="Orbit refactor"
        onOpen={onOpen}
        onDetachAll={onDetachAll}
      />,
    );
    const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
    expect(getNavigationSelectedDetail).not.toHaveBeenCalled();
    fireEvent.click(chip);
    expect(screen.queryByRole("button", { name: "Detach all" })).toBeNull();
    const extra = await screen.findByRole("button", { name: /^Open acme\/orbit#4004/ });
    expect(getNavigationSelectedDetail.mock.calls.map(([request]) => request.collection?.cursor)).toEqual([undefined, "next"]);
    expect(chip).toHaveTextContent("+18 PRs");
    expect(screen.getByText("19 pull requests")).toBeInTheDocument();
    act(() => onAgentEvent.mock.lastCall?.[0]({
      backend: "codex",
      notification: {
        method: "pullRequest/status/updated",
        params: { prKey: buildPullRequestStatusKey(attached), pr: { ...attached, state: "failing", checkState: "failing" } },
      },
    }));
    expect(extra).toHaveAccessibleName(/checks failing/);
    fireEvent.click(extra);
    expect(onOpen).toHaveBeenCalledWith(attached.url);
    fireEvent.click(chip);
    await waitFor(() => expect(screen.getByRole("button", { name: "Detach all" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Detach all" }));
    expect(onDetachAll).toHaveBeenCalledWith(expect.arrayContaining([...closed, attached]));
    expect(onDetachAll.mock.calls[0]?.[0]).toHaveLength(19);
  });

  /**
   * Rule: each popover row leads with the time its stack sorts by, so a long
   * open status cannot cut it off and a merged stack whose older PR merged
   * last does not read as an ascending number sort. A plain merged or closed
   * status is replaced by the time, which already says it; a merge queue's
   * account of the merge stays.
   */
  it("leads each row with the time its stack sorts by", () => {
    const now = Date.UTC(2026, 10, 19, 16, 30);
    vi.useFakeTimers({ now });
    const hour = 3_600_000;
    const { container } = renderRollup([
      pr(20, { createdAt: now - 2 * hour }),
      pr(21, { lifecycleState: "merged", state: "merged", mergedAt: now - 17 * hour }),
      pr(22, { lifecycleState: "merged", state: "merged", mergedAt: now - 15 * hour }),
      pr(23, { lifecycleState: "closed", state: "closed", closedAt: now - 20 * hour }),
      pr(24, {
        lifecycleState: "merged", state: "merged", mergedAt: now - 30 * hour,
        mergeQueue: { kind: "merge_queue", state: "merged_by_queue" } as PrSummary["mergeQueue"],
      }),
    ]);
    fireEvent.click(container.querySelector<HTMLElement>("[data-pr-rollup]")!);
    const list = screen.getByRole("group", { name: "Pull requests for Orbit refactor" });
    const statuses = [...list.querySelectorAll(".pr-rollup-popover__status")]
      .map((status) => status.textContent);
    expect(statuses.slice(0, 4)).toEqual([
      "opened 2h ago · ready for review · checks passing",
      "merged 15h ago",
      "merged 17h ago",
      "closed 20h ago",
    ]);
    expect(statuses[4]).toMatch(/^merged 1d ago · \S/);
    expect(statuses[4]).not.toBe("merged 1d ago");
  });

  it("draws the eye on the chip and on each watched PR's row", () => {
    const prWatches = summarizeThreadPrWatches([{
      watchId: "watch-ci",
      backend: "codex",
      threadId: "orbit",
      prKey: "github.com/acme/orbit#11",
      prUrl: failing.url,
      prNumber: 11,
      headSha: "abc1234",
      notifyOn: ["success", "failure"],
      createdAt: 1,
      failureHandledByAutoFix: false,
      kind: "checks",
    }]).get("codex:orbit");
    const { container } = render(
      <PrRollupChip
        prs={[passing, merged, failing]}
        repoPrefixedUrls=""
        threadTitle="Orbit refactor"
        prWatches={prWatches}
        onOpen={vi.fn()}
      />,
    );
    const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
    expect(chip.querySelector(".pr-chip__watch")).not.toBeNull();
    expect(chip).toHaveAttribute(
      "aria-label",
      "3 pull requests, ready for review · checks failing, waiting for CI",
    );
    fireEvent.click(chip);
    const rows = within(screen.getByRole("group", { name: "Pull requests for Orbit refactor" }))
      .getAllByRole("button");
    expect(rows[0]).toHaveAccessibleName(/^Open acme\/orbit#11, Change 11 .* in browser, waiting for CI$/);
    expect(rows[0]!.closest("li")!.querySelector(".pr-chip__watch")).not.toBeNull();
    expect(rows[1]!.closest("li")!.querySelector(".pr-chip__watch")).toBeNull();
    cleanup();

    // A lone PR is the ordinary chip, which draws the same eye.
    const lone = render(
      <PrRollupChip
        prs={[failing]}
        repoPrefixedUrls=""
        threadTitle="Orbit refactor"
        prWatches={prWatches}
        onOpen={vi.fn()}
      />,
    );
    expect(lone.container.querySelector("[data-pr-chip] .pr-chip__watch")).not.toBeNull();
  });

  it("adds the behind count to the row of the PR on the thread's branch", () => {
    const onHoverStart = vi.fn();
    const onHoverEnd = vi.fn();
    const { container } = render(
      <PrRollupChip
        prs={[passing, failing]}
        repoPrefixedUrls=""
        threadTitle="Orbit refactor"
        branchDrift={{ prKey: buildPullRequestStatusKey(failing), baseBranch: "main", behind: 4, ahead: 2 }}
        onHoverStart={onHoverStart}
        onHoverEnd={onHoverEnd}
        onOpen={vi.fn()}
      />,
    );
    const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
    // The row's Git prefetch: this chip sits outside the chips line.
    fireEvent.mouseEnter(chip.parentElement!);
    expect(onHoverStart).toHaveBeenCalledTimes(1);
    fireEvent.mouseLeave(chip.parentElement!);
    expect(onHoverEnd).toHaveBeenCalledTimes(1);

    fireEvent.click(chip);
    const rows = within(screen.getByRole("group")).getAllByRole("button");
    expect(rows.map((row) => row.closest("li")!.textContent)).toEqual([
      "Change 11ready for review · checks failing · 4 behind main#11",
      "Change 10ready for review · checks passing#10",
    ]);
    expect(rows[0]).toHaveAccessibleName(
      "Open acme/orbit#11, Change 11 (ready for review · checks failing · 4 behind main) in browser",
    );
  });

  it("shows each attached PR's own behind count in the rollup", () => {
    const branchDrifts = new Map([
      [buildPullRequestStatusKey(failing), {
        prKey: buildPullRequestStatusKey(failing), baseBranch: "main", behind: 4, ahead: 2,
      }],
      [buildPullRequestStatusKey(passing), {
        prKey: buildPullRequestStatusKey(passing), baseBranch: "release", behind: 7, ahead: 1,
      }],
    ]);
    const { container } = render(
      <PrRollupChip prs={[passing, failing]} repoPrefixedUrls="" threadTitle="Orbit refactor"
        branchDrifts={branchDrifts} onOpen={vi.fn()} />,
    );
    fireEvent.click(container.querySelector<HTMLElement>("[data-pr-rollup]")!);
    const statuses = [...screen.getByRole("group").querySelectorAll(".pr-rollup-popover__status")]
      .map((status) => status.textContent);
    expect(statuses).toEqual([
      "ready for review · checks failing · 4 behind main",
      "ready for review · checks passing · 7 behind release",
    ]);
  });

  it("shows a row's PR card beside the list on hover, and swaps it between rows", () => {
    vi.useFakeTimers();
    const { container } = renderRollup([passing, merged, failing]);
    fireEvent.click(container.querySelector<HTMLElement>("[data-pr-rollup]")!);
    const list = screen.getByRole("group");
    const rows = within(list).getAllByRole("button");

    // The first card waits out the tooltip delay.
    fireEvent.mouseEnter(rows[0]!);
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    const card = screen.getByRole("tooltip");
    expect(card).toHaveClass("pr-status-card");
    expect(card).toHaveTextContent("Change 11");
    expect(card).toHaveTextContent("acme/orbit#11");
    expect(rows[0]).toHaveAttribute("aria-describedby", card.id);

    // Another row swaps the card at once.
    fireEvent.mouseEnter(rows[2]!);
    expect(screen.getByRole("tooltip")).toHaveTextContent("acme/orbit#12");
    expect(rows[0]).not.toHaveAttribute("aria-describedby");
    expect(rows[2]).toHaveAttribute("aria-describedby", card.id);

    fireEvent.mouseLeave(list);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows a focused row's card at once, with the branch drift for its PR", () => {
    const { container } = render(
      <PrRollupChip
        prs={[passing, failing]}
        repoPrefixedUrls=""
        threadTitle="Orbit refactor"
        branchDrift={{ prKey: buildPullRequestStatusKey(failing), baseBranch: "main", behind: 4, ahead: 2 }}
        onOpen={vi.fn()}
      />,
    );
    fireEvent.keyDown(container.querySelector<HTMLElement>("[data-pr-rollup]")!, { key: "Enter" });
    const rows = within(screen.getByRole("group")).getAllByRole("button");
    fireEvent.focus(rows[0]!);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Behind main4 commits");
    fireEvent.blur(rows[0]!);
    fireEvent.focus(rows[1]!);
    expect(screen.getByRole("tooltip")).not.toHaveTextContent("Local branch");

    fireEvent.keyDown(rows[1]!, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("cancels the first card when the pointer leaves or the list scrolls", () => {
    vi.useFakeTimers();
    const { container } = renderRollup([passing, failing]);
    fireEvent.click(container.querySelector<HTMLElement>("[data-pr-rollup]")!);
    const list = screen.getByRole("group");
    const row = within(list).getAllByRole("button")[0]!;
    fireEvent.mouseEnter(row);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS - 1));
    expect(screen.queryByRole("tooltip")).toBeNull();
    fireEvent.mouseLeave(list);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(row).not.toHaveAttribute("aria-describedby");

    fireEvent.mouseEnter(row);
    fireEvent.scroll(within(list).getByRole("list"));
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.mouseEnter(row);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    fireEvent.scroll(within(list).getByRole("list"));
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(row).not.toHaveAttribute("aria-describedby");
  });

  it("cancels a pending card when the list closes", () => {
    vi.useFakeTimers();
    const { container } = renderRollup([passing, failing]);
    const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
    fireEvent.click(chip);
    fireEvent.mouseEnter(within(screen.getByRole("group")).getAllByRole("button")[0]!);
    fireEvent.click(chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("updates an open card from live PR and branch drift data", () => {
    const props = {
      prs: [passing, failing],
      repoPrefixedUrls: "",
      threadTitle: "Orbit refactor",
      branchDrift: { prKey: buildPullRequestStatusKey(failing), baseBranch: "main", behind: 4, ahead: 2 },
      onOpen: vi.fn(),
    };
    const { container, rerender } = render(<PrRollupChip {...props} />);
    fireEvent.click(container.querySelector<HTMLElement>("[data-pr-rollup]")!);
    const row = within(screen.getByRole("group")).getAllByRole("button")[0]!;
    fireEvent.focus(row);
    const cardId = screen.getByRole("tooltip").id;
    rerender(<PrRollupChip {...props}
      prs={[passing, { ...failing, title: "Updated change" }]}
      branchDrift={{ ...props.branchDrift, behind: 6 }}
    />);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Updated change");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Behind main6 commits");
    expect(row).toHaveAttribute("aria-describedby", cardId);
  });

  it("peeks on hover and closes after the pointer leaves both chip and list", () => {
    vi.useFakeTimers();
    const { container } = renderRollup([passing, failing]);
    const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
    fireEvent.mouseEnter(chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    const list = screen.getByRole("group");

    // Crossing from the chip into the list keeps it open.
    fireEvent.mouseLeave(chip);
    fireEvent.mouseEnter(list);
    act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS));
    expect(screen.getByRole("group")).toBeInTheDocument();

    fireEvent.mouseLeave(list);
    act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS));
    expect(screen.queryByRole("group")).toBeNull();
  });

  describe("in the sidebar", () => {
    // A 300px sidebar, the chip near its right edge, and the list where the
    // sidebar's cards open: 10px past its edge, level with the chip.
    function mockSidebarLayout(): void {
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(340);
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("sidebar")) return new DOMRect(0, 0, 300, 900);
        if (this.hasAttribute("data-pr-rollup")) return new DOMRect(200, 400, 60, 20);
        if (this.classList.contains("pr-rollup-popover")) return new DOMRect(310, 400, 340, 200);
        return new DOMRect(0, 380, 300, 56);
      });
    }

    function renderInSidebar() {
      return render(
        <aside className="sidebar">
          <PrRollupChip prs={[passing, merged, failing]} repoPrefixedUrls="" threadTitle="Orbit refactor" onOpen={vi.fn()} />
        </aside>,
      );
    }

    // The operator's report: the list opened below its chip, over the rows,
    // where the thread's card beside the sidebar stayed up with it.
    it("opens beside the sidebar, level with its chip, as the sidebar's other cards do", () => {
      vi.useFakeTimers();
      mockSidebarLayout();
      const { container } = renderInSidebar();
      fireEvent.mouseEnter(container.querySelector<HTMLElement>("[data-pr-rollup]")!);
      act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
      const list = screen.getByRole("group");
      expect(list.style.left).toBe("310px");
      expect(list.style.top).toBe("400px");
      // The rows' chips sit on the side the pointer comes from.
      expect(list).toHaveClass("pr-rollup-popover--chips-left");
      // A strip fills the 10px gap from the sidebar's edge, as the sidebar's
      // other cards draw it, so the way in crosses nothing else.
      const strip = list.querySelector<HTMLElement>(":scope > .tooltip-hover-bridge")!;
      expect(strip).not.toBeNull();
      expect(strip).toHaveAttribute("aria-hidden", "true");
      expect([strip.style.left, strip.style.width, strip.style.top, strip.style.height])
        .toEqual(["-10px", "10px", "-400px", "900px"]);
    });

    // The list beside the sidebar is a row's width from its chip. A pointer
    // still heading for it keeps it, however long the way takes, as the
    // sidebar's other cards do; a flat grace lost it on a slow hand.
    it("keeps the list while the pointer heads for it across the row", () => {
      vi.useFakeTimers();
      mockSidebarLayout();
      const { container } = renderInSidebar();
      const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
      fireEvent.mouseEnter(chip);
      act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
      const row = container.querySelector<HTMLElement>(".sidebar")!;
      fireEvent.mouseMove(chip, { clientX: 258, clientY: 410 });
      fireEvent.mouseLeave(chip);
      // 2px a frame, from the chip's edge to the list's: well past the grace.
      let elapsed = 0;
      for (let x = 260; x < 310; x += 2) {
        fireEvent.mouseMove(row, { clientX: x, clientY: 410 + (x - 260) / 5 });
        act(() => vi.advanceTimersByTime(16));
        elapsed += 16;
      }
      expect(elapsed).toBeGreaterThan(HOVER_TRANSITION_GRACE_MS);
      const list = screen.getByRole("group");
      fireEvent.mouseEnter(list);
      act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
      expect(screen.getByRole("group")).toBeInTheDocument();

      // A row's PR chip in the list still opens that PR's card beside the list.
      const rowChip = list.querySelector<HTMLElement>(".pr-rollup-popover__item")!;
      fireEvent.mouseEnter(rowChip, { clientX: 330, clientY: 420 });
      act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
      expect(screen.getByRole("tooltip")).toHaveClass("pr-status-card");
      expect(screen.getByRole("group")).toBeInTheDocument();

      // Once the pointer leaves for somewhere else, the list goes.
      fireEvent.mouseLeave(list);
      act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS));
      expect(screen.queryByRole("group")).toBeNull();
    });
  });

  /*
   * The held-card rules the sidebar's other cards keep
   * (`renderer-implementation-notes.md`), for the list beside the sidebar:
   *
   *   A scroll that moves the chip leaves a held list (pointer in it or its
   *   row card, or focus inside) in place, and the list closes once the
   *   operator lets go, pinned or not. A list whose chip the pointer still
   *   rests on follows the chip. Any other closes.
   *
   * Found on the pre-fix code: every sidebar scroll closed the list, even
   * under a pointer resting on one of its rows.
   */
  describe("when a sidebar scroll moves its chip", () => {
    let chipTop = 400;
    function mockMovingChip(): void {
      chipTop = 400;
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(340);
      vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(200);
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains("sidebar")) return new DOMRect(0, 0, 300, 700);
        if (this.hasAttribute("data-pr-rollup")) return new DOMRect(200, chipTop, 60, 20);
        if (this.classList.contains("pr-rollup-popover")) return new DOMRect(310, 400, 340, 200);
        if (this.classList.contains("pr-status-card")) return new DOMRect(660, 400, 272, 300);
        return new DOMRect(0, 380, 300, 56);
      });
    }

    function openList(pinned: boolean) {
      const view = render(
        <aside className="sidebar">
          <PrRollupChip prs={[passing, merged, failing]} repoPrefixedUrls="" threadTitle="Orbit refactor" onOpen={vi.fn()} />
        </aside>,
      );
      const chip = view.container.querySelector<HTMLElement>("[data-pr-rollup]")!;
      if (pinned) {
        fireEvent.click(chip);
      } else {
        fireEvent.mouseEnter(chip);
        act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
      }
      return { chip, sidebar: view.container.querySelector<HTMLElement>(".sidebar")!, list: screen.getByRole("group") };
    }

    // Focus holds only a pinned list: a hovered one closes once the pointer
    // leaves it, wherever focus is.
    const cases = [
      ["pointer", false], ["pointer", true],
      ["row card", false], ["row card", true],
      ["focus", true],
    ] as const;
    it.each(cases)(
      "keeps a list held by its %s (pinned: %s) in place, then closes it on letting go",
      (hold, pinned) => {
        vi.useFakeTimers();
        mockMovingChip();
        const { chip, sidebar, list } = openList(pinned);
        const row = within(list).getAllByRole("button")[0]!;
        fireEvent.mouseLeave(chip);
        fireEvent.mouseEnter(list);
        if (hold === "row card") {
          fireEvent.mouseEnter(row.closest("li")!, { clientX: 330, clientY: 420 });
          act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
          fireEvent.mouseLeave(list);
          fireEvent.mouseEnter(screen.getByRole("tooltip"));
        } else if (hold === "focus") {
          act(() => row.focus());
          fireEvent.mouseLeave(list);
          act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
        }
        const placed = { top: list.style.top, left: list.style.left };

        chipTop = 340;
        fireEvent.scroll(sidebar);
        act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
        expect(screen.getByRole("group")).toBe(list);
        expect({ top: list.style.top, left: list.style.left }).toEqual(placed);

        if (hold === "pointer") fireEvent.mouseLeave(list);
        else if (hold === "row card") fireEvent.mouseLeave(screen.getByRole("tooltip"));
        else act(() => row.blur());
        act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS));
        expect(screen.queryByRole("group")).toBeNull();
      },
    );

    // Found in review: back on the chip of a list a scroll left behind, the
    // list stayed where the chip had been, and still closed on letting go.
    it("rejoins its chip when the pointer comes back to it", () => {
      vi.useFakeTimers();
      mockMovingChip();
      const { chip, sidebar, list } = openList(true);
      fireEvent.mouseEnter(list);
      chipTop = 340;
      fireEvent.scroll(sidebar);
      expect(list.style.top).toBe("400px");
      fireEvent.mouseLeave(list);
      fireEvent.mouseEnter(chip);
      expect(list.style.top).toBe("340px");
      fireEvent.mouseLeave(chip);
      fireEvent.mouseEnter(list);
      fireEvent.mouseLeave(list);
      act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
      // A pinned list beside its chip again holds its place.
      expect(screen.getByRole("group")).toBe(list);
    });

    it.each([false, true])("follows the chip under a resting pointer (pinned: %s)", (pinned) => {
      vi.useFakeTimers();
      mockMovingChip();
      const { chip, sidebar, list } = openList(pinned);
      fireEvent.mouseMove(chip, { clientX: 230, clientY: 410 });
      // The chip moves 8px up, still under the pointer.
      chipTop = 392;
      fireEvent.scroll(sidebar);
      expect(screen.getByRole("group")).toBe(list);
      expect(list.style.top).toBe("392px");
    });

    it.each([false, true])("closes when nothing holds it (pinned: %s)", (pinned) => {
      vi.useFakeTimers();
      mockMovingChip();
      const { sidebar } = openList(pinned);
      fireEvent.mouseMove(document.body, { clientX: 900, clientY: 650 });
      chipTop = 340;
      fireEvent.scroll(sidebar);
      expect(screen.queryByRole("group")).toBeNull();
    });
  });

  it("keeps the hovered list mounted when a transcript update scrolls another pane", () => {
    vi.useFakeTimers();
    const props = {
      prs: [passing, failing],
      repoPrefixedUrls: "",
      threadTitle: "Orbit refactor",
      onOpen: vi.fn(),
    };
    const scene = (update: number) => (
      <div>
        <aside><PrRollupChip {...props} prs={props.prs.map((pr) => ({ ...pr }))} /></aside>
        <main data-testid="transcript">Streamed update {update}</main>
      </div>
    );
    const { container, rerender } = render(scene(0));
    const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
    fireEvent.mouseEnter(chip);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    const list = screen.getByRole("group");

    rerender(scene(1));
    expect(screen.getByRole("group")).toBe(list);
    fireEvent.scroll(screen.getByTestId("transcript"));
    expect(screen.getByRole("group")).toBe(list);
    expect(chip).toHaveAttribute("aria-expanded", "true");

    // Scrolling the chip's own pane still invalidates its fixed placement.
    fireEvent.scroll(container.querySelector("aside")!);
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("opens from the keyboard, moves with the arrows, and closes on Escape", () => {
    vi.useFakeTimers();
    const { container } = renderRollup([passing, failing, merged]);
    const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
    chip.focus();
    fireEvent.keyDown(chip, { key: "Enter" });
    act(() => vi.advanceTimersToNextFrame());
    const rows = within(screen.getByRole("group")).getAllByRole("button");
    expect(rows[0]).toHaveFocus();

    fireEvent.keyDown(rows[0]!, { key: "ArrowUp" });
    expect(rows[2]).toHaveFocus();

    fireEvent.keyDown(rows[2]!, { key: "Escape" });
    expect(screen.queryByRole("group")).toBeNull();
    expect(chip).toHaveFocus();
  });

  it("hands focus back to the chip when Tab leaves the list", () => {
    vi.useFakeTimers();
    const { container } = renderRollup([passing, failing]);
    const chip = container.querySelector<HTMLElement>("[data-pr-rollup]")!;
    chip.focus();
    fireEvent.keyDown(chip, { key: "Enter" });
    act(() => vi.advanceTimersToNextFrame());
    const rows = within(screen.getByRole("group")).getAllByRole("button");

    // Tab continues from the chip, not from <body> after the list unmounts.
    const tab = fireEvent.keyDown(rows[1]!, { key: "Tab" });
    expect(tab).toBe(true);
    expect(screen.queryByRole("group")).toBeNull();
    expect(chip).toHaveFocus();

    fireEvent.keyDown(chip, { key: "Enter" });
    act(() => vi.advanceTimersToNextFrame());
    const first = within(screen.getByRole("group")).getAllByRole("button")[0]!;
    // Shift+Tab stops on the chip itself.
    expect(fireEvent.keyDown(first, { key: "Tab", shiftKey: true })).toBe(false);
    expect(chip).toHaveFocus();
  });
});
