import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import fc from "fast-check";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NavigationThreadSummary,
  PrMergeQueueStatus,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import { needsRepoPrefix } from "../../navigation/ThreadRow";
import { ThreadRowPrChip, ThreadRowPrRollupChip } from "../../navigation/ThreadRowPrChips";
import { StarMapThreadCard } from "../../star-map/StarMapThreadCard";
import { DetailsFoldersSection } from "../../thread-detail/context-panels/DetailsFoldersSection";
import { PullRequestLinkChip } from "../PullRequestLinkChip";
import { PullRequestMergeProvider } from "../pull-request-merge-context";
import { TranscriptPrContextProvider } from "../transcript-pr-context";

/**
 * One PR, one chip. The sidebar row, Minimal's single-PR chip, a row of the
 * `+N PRs` list, a transcript link, a Star Map thread card, and the Details
 * panel's folder row all read the same `PrSummary` from the same status
 * registry, so each must draw the same face (dot state, draft
 * bar, conflict, queue badge, org/repo prefix) and open a card with the same
 * actions: Copy URL always, and the merge control wherever the chip's thread
 * has the PR attached and the window can merge.
 *
 * The sidebar row (`ThreadRowPrChip`) is the reference face; every other
 * surface is compared to it.
 */

type Surface = "minimal" | "listRow" | "transcript" | "starMap" | "details";

/** Surfaces whose card opens beside the chip, which the pointer must reach. */
const INLINE_CARD: ReadonlySet<Surface> = new Set(["transcript", "starMap", "details"]);

const THREAD_ID = "thread-a";
const OTHER: PrSummary = {
  provider: "github.com",
  org: "acme",
  repo: "orbit",
  number: 99,
  title: "Other change",
  url: "https://github.com/acme/orbit/pull/99",
  state: "passing",
  checkState: "passing",
  lifecycleState: "open",
  reviewState: "ready_for_review",
};

type Generated = {
  lifecycleState: NonNullable<PrSummary["lifecycleState"]>;
  reviewState: NonNullable<PrSummary["reviewState"]>;
  mergeState: NonNullable<PrSummary["mergeState"]>;
  checkState: NonNullable<PrSummary["checkState"]>;
  checksStillRunning: boolean;
  mergeQueue: PrMergeQueueStatus | undefined;
};

const queue = (state: PrMergeQueueStatus["state"], position?: number): PrMergeQueueStatus => ({
  kind: "merge_queue",
  state,
  ...(position ? { position } : {}),
});

const generated: fc.Arbitrary<Generated> = fc.record({
  lifecycleState: fc.constantFrom("open", "open", "merged", "closed"),
  reviewState: fc.constantFrom("draft", "ready_for_review"),
  mergeState: fc.constantFrom("mergeable", "conflicting", "unknown"),
  checkState: fc.constantFrom("passing", "failing", "pending", "unknown"),
  checksStillRunning: fc.boolean(),
  mergeQueue: fc.constantFrom(
    undefined,
    queue("queued", 2),
    queue("group_checks_running", 1),
    queue("merging"),
    queue("removed"),
  ),
});

function summary(input: Generated): PrSummary {
  return {
    provider: "github.com",
    org: "acme",
    repo: "orbit",
    number: 12,
    title: "Change 12",
    url: "https://github.com/acme/orbit/pull/12",
    baseRefName: "main",
    state: input.checkState,
    checkState: input.checkState,
    lifecycleState: input.lifecycleState,
    reviewState: input.reviewState,
    mergeState: input.mergeState,
    checksStillRunning: input.checksStillRunning,
    allowedMergeMethods: ["squash"],
    ...(input.mergeQueue ? { mergeQueue: input.mergeQueue } : {}),
  };
}

function threadWith(prs: PrSummary[]): NavigationThreadSummary {
  return {
    id: THREAD_ID,
    source: "codex",
    title: "Orbit refactor",
    titleSource: "explicit",
    projectKey: "/fixture/orbit",
    // Its checkout is another repository, so every surface that names a
    // PR's repository by the sidebar's rule names this one's.
    primaryGitRepository: "github.com/acme/hub",
    linkedDirectories: [{ id: "/fixture/orbit", kind: "local", label: "orbit", path: "/fixture/orbit" }],
    inbox: { inInbox: false },
    prs,
  } as unknown as NavigationThreadSummary;
}

function desktopApi(): DesktopApi {
  return {
    readThreadPullRequestMerge: vi.fn(async () => ({ fallback: "squash" as const })),
    mergeThreadPullRequest: vi.fn(async () => ({ summary: "Squash-merged #12" })),
    manageThreadDependencies: vi.fn(async () => ({ dependencies: [], mergeHolds: [] })),
    onAgentEvent: () => () => {},
  } as unknown as DesktopApi;
}

function Providers(props: { children: ReactNode }) {
  return (
    <PullRequestMergeProvider desktopApi={desktopApi()} showNotice={() => {}}>
      {props.children}
    </PullRequestMergeProvider>
  );
}

function renderSurface(surface: Surface | "sidebar", pr: PrSummary): void {
  const urls = [pr.url, OTHER.url].join("\n");
  if (surface === "sidebar") {
    const thread = threadWith([pr]);
    render(
      <Providers>
        <aside className="sidebar">
          <ThreadRowPrChip
            thread={thread}
            pr={pr}
            showRepoPrefix={needsRepoPrefix(thread, pr, [pr])}
            onOpen={() => {}}
          />
        </aside>
      </Providers>,
    );
  } else if (surface === "minimal" || surface === "listRow") {
    const prs = surface === "minimal" ? [pr] : [pr, OTHER];
    render(
      <Providers>
        <aside className="sidebar">
          <ThreadRowPrRollupChip
            thread={threadWith(prs)}
            prs={prs}
            threadTitle="Orbit refactor"
            repoPrefixedUrls={urls}
            onOpen={() => {}}
          />
        </aside>
      </Providers>,
    );
  } else if (surface === "starMap") {
    render(
      <Providers>
        <StarMapThreadCard
          thread={threadWith([pr])}
          cardKey={`local::codex:${THREAD_ID}`}
          baseSlot={{ dx: 0, dy: 0 }}
          width={240}
          stackIndex={1}
          // Merged and closed PRs stay on the card, as the generator makes them.
          cardFields={{
            provider: false,
            branch: false,
            primaryDirectory: false,
            secondaryDirectories: false,
            terminalPullRequests: true,
          }}
          onOpen={() => {}}
        />
      </Providers>,
    );
  } else if (surface === "details") {
    render(
      <Providers>
        <DetailsFoldersSection
          thread={threadWith([pr])}
          showTooltip={() => undefined}
          hideTooltip={() => undefined}
        />
      </Providers>,
    );
  } else {
    render(
      <Providers>
        <main className="transcript">
          <TranscriptPrContextProvider thread={threadWith([pr])}>
            <p>Opened <PullRequestLinkChip pr={pr} /> for review.</p>
          </TranscriptPrContextProvider>
        </main>
      </Providers>,
    );
  }
}

/** The chip element for `pr` on the rendered surface. */
function chipFor(surface: Surface | "sidebar", pr: PrSummary): HTMLElement {
  if (surface === "listRow") {
    const trigger = document.querySelector<HTMLElement>("[data-pr-rollup]")!;
    fireEvent.click(trigger);
    const chips = [...document.querySelectorAll<HTMLElement>(".pr-rollup-popover__chip")];
    const chip = chips.find((element) => element.textContent?.includes(`#${pr.number}`));
    if (!chip) throw new Error(`No list row chip for #${pr.number}`);
    return chip;
  }
  const chip = document.querySelector<HTMLElement>(`[data-pr-url="${pr.url}"]`);
  if (!chip) throw new Error(`No chip for ${pr.url} on ${surface}`);
  // A stacked chip wears its classes on the wrapping pill.
  return chip.closest<HTMLElement>(".pr-chip--stacked") ?? chip;
}

/** What the chip says about the PR, without the classes that only place it. */
function face(chip: HTMLElement) {
  const queueBadge = chip.querySelector<HTMLElement>(".pr-chip__queue");
  return {
    modifiers: [...chip.classList]
      .filter((name) => name.startsWith("pr-chip--") && name !== "pr-chip--stacked")
      .sort(),
    dot: chip.querySelector(".pr-chip__dot") !== null,
    draftBar: chip.querySelector(".pr-chip__draft-bar") !== null,
    queueBadge: queueBadge ? `${queueBadge.className}|${queueBadge.textContent}` : null,
    repo: chip.querySelector(".pr-chip__repo")?.textContent ?? null,
    label: chip.querySelector(".pr-chip__label")?.textContent ?? null,
  };
}

/** Open the PR's card from the surface and read its footer. */
async function cardActions(surface: Surface | "sidebar", pr: PrSummary) {
  if (surface === "listRow") {
    const row = document.querySelector<HTMLElement>(`[data-pr-rollup-url="${pr.url}"]`)!;
    fireEvent.focus(row);
  } else {
    fireEvent.mouseEnter(chipFor(surface, pr).matches("[data-pr-url]")
      ? chipFor(surface, pr)
      : chipFor(surface, pr).querySelector<HTMLElement>("[data-pr-url]")!);
    await act(async () => { vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS); });
  }
  await act(async () => {});
  const card = [...document.querySelectorAll<HTMLElement>(".pr-status-card")].at(-1);
  if (!card) return { card: null, copyUrl: false, merge: false };
  return {
    card,
    copyUrl: [...card.querySelectorAll(".pr-status-card__action")]
      .some((button) => button.textContent === "Copy URL"),
    merge: card.querySelector(".pr-status-card__actions--merge") !== null,
  };
}

async function replay(input: Generated, surface: Surface): Promise<void> {
  const pr = summary(input);
  renderSurface("sidebar", pr);
  const reference = face(chipFor("sidebar", pr));
  const referenceActions = await cardActions("sidebar", pr);
  cleanup();

  renderSurface(surface, pr);
  try {
    expect({ surface, ...face(chipFor(surface, pr)) }).toEqual({ surface, ...reference });
    const actions = await cardActions(surface, pr);
    expect({ surface, copyUrl: actions.copyUrl, merge: actions.merge }).toEqual({
      surface,
      copyUrl: referenceActions.copyUrl,
      merge: referenceActions.merge,
    });
    if (INLINE_CARD.has(surface) && actions.card) {
      // The card is enterable: the pointer leaves the chip for the card and
      // the card stays, so its buttons can be reached.
      fireEvent.mouseLeave(document.querySelector<HTMLElement>(`[data-pr-url="${pr.url}"]`)!);
      act(() => { vi.advanceTimersByTime(100); });
      fireEvent.mouseEnter(actions.card);
      act(() => { vi.advanceTimersByTime(1_000); });
      expect({ surface, cardStays: actions.card.isConnected }).toEqual({ surface, cardStays: true });
    }
  } finally {
    cleanup();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const draftOpen: Generated = {
  lifecycleState: "open",
  reviewState: "draft",
  mergeState: "mergeable",
  checkState: "failing",
  checksStillRunning: false,
  mergeQueue: undefined,
};

describe("PR chip surfaces", () => {
  // The reported case: a draft PR with failing checks. The sidebar chip
  // carried the draft bar; the `+N PRs` list's row chip for the same PR
  // dropped it, though the row's status line said "draft".
  it("draws a draft PR's bar in the +N PRs list as on the sidebar row", async () => {
    await replay(draftOpen, "listRow");
  });

  // The list's row chips were hand-rolled and never drew the queue badge.
  it("draws a queued PR's badge in the +N PRs list as on the sidebar row", async () => {
    await replay({ ...draftOpen, reviewState: "ready_for_review", mergeQueue: queue("queued", 2) }, "listRow");
  });

  // Transcript chips opened a card with no footer: no Copy URL, no merge,
  // and the pointer could not reach the card before it closed.
  it("offers the sidebar card's merge on a transcript chip for an attached PR", async () => {
    await replay({ ...draftOpen, reviewState: "ready_for_review", checkState: "passing" }, "transcript");
  });

  // Star Map cards drew a read-only chip: no CI eye, no stack tag, and a card
  // with no Copy URL or merge.
  it("offers the sidebar card's merge on a Star Map thread card's chip", async () => {
    await replay({ ...draftOpen, reviewState: "ready_for_review", checkState: "passing" }, "starMap");
  });

  // So did the Details panel's folder rows, though every PR there is attached.
  it("offers the sidebar card's merge on a Details folder row's chip", async () => {
    await replay({ ...draftOpen, reviewState: "ready_for_review", checkState: "passing" }, "details");
  });

  it("draws the same face and card actions on every surface", async () => {
    await fc.assert(
      fc.asyncProperty(
        generated,
        fc.constantFrom<Surface>("minimal", "listRow", "transcript", "starMap", "details"),
        replay,
      ),
      { numRuns: 5 },
    );
  });
});
