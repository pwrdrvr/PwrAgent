import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { HOVER_CARD_SWAP_REST_MS } from "../../../lib/hover-card-bridge";
import { HOVER_TRANSITION_GRACE_MS } from "../../../lib/useHoverTransitionGrace";
import { LENS_CARD_HOVER_DELAY_MS } from "../LensCard";
import { Sidebar } from "../Sidebar";

// Five cards sit side by side under the lens switch. The promise, measured
// here on the real tabs and the sidebar's real hover-card bridge:
//
// - A pointer passing over the switch (on its way to the list or the
//   masthead) opens no card: the first card waits LENS_CARD_HOVER_DELAY_MS.
// - With a card up, moving to the next tab and stopping swaps to its card
//   after the bridge's swap rest, and a pass over the other tabs swaps
//   nothing on the way, so a sweep never flashes a card per tab.
//
// "Dwell" is how long the pointer is over one tab. Crossing a ~54px tab at
// an ordinary sweep takes 20-60ms; a deliberate move to the next tab rests
// there well past 150ms.

const backends: BackendSummary[] = [{
  kind: "codex",
  label: "Codex app server",
  available: true,
  methods: ["thread/start"],
  capabilities: {
    listThreads: true, createThread: true, resumeThread: true, archiveThread: true, restoreThread: true,
    renameThread: true, readThread: true,
  },
} as BackendSummary];

const thread = {
  id: "thread-1", title: "A thread", titleSource: "explicit" as const, source: "codex" as const,
  updatedAt: 1, createdAt: 1, linkedDirectories: [], inbox: { inInbox: false },
};

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function renderSwitch() {
  vi.useFakeTimers();
  render(
    <Sidebar
      backends={backends}
      browseMode="inbox"
      directories={[]}
      inboxThreads={[thread]}
      loading={false}
      creatingThread={undefined}
      threads={[thread]}
      onBrowseModeChange={() => undefined}
      onAttentionScopeChange={() => undefined}
      onReactionFilterChange={() => undefined}
      onCreateThread={async () => undefined}
      onOpenLaunchpad={async () => undefined}
      onSelectThread={() => undefined}
    />,
  );
  const tablist = screen.getByRole("tablist", { name: "Thread lenses" });
  return within(tablist).getAllByRole("tab");
}

/** The card on screen now, by its lens name. */
function shownCard(): string | undefined {
  return screen.queryByRole("tooltip")?.querySelector(".attention-card__eyebrow")?.textContent ?? undefined;
}

/**
 * Moves the pointer over `tabs` in order, `dwellMs` on each, and optionally
 * rests on the last one. Returns every card that painted, in order: a card
 * that came and went between two samples still shows, since cards only
 * appear when a timer fires and the clock advances 5ms at a time.
 */
function pass(tabs: HTMLElement[], dwellMs: number, options: { restMs?: number; leave?: boolean } = {}): string[] {
  const painted: string[] = [];
  const sample = () => {
    const card = shownCard();
    if (card !== undefined && painted.at(-1) !== card) painted.push(card);
  };
  const wait = (ms: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += 5) {
      act(() => vi.advanceTimersByTime(Math.min(5, ms - elapsed)));
      sample();
    }
  };
  tabs.forEach((tab, index) => {
    fireEvent.mouseEnter(tab);
    sample();
    wait(index === tabs.length - 1 && options.restMs !== undefined ? options.restMs : dwellMs);
    if (index < tabs.length - 1 || options.leave) {
      fireEvent.mouseLeave(tab);
      sample();
    }
  });
  return painted;
}

it("opens no card while the pointer passes over the switch", () => {
  const tabs = renderSwitch();
  for (const dwellMs of [20, 60, 150, LENS_CARD_HOVER_DELAY_MS - 10]) {
    expect({ dwellMs, painted: pass(tabs, dwellMs, { leave: true }) }).toEqual({ dwellMs, painted: [] });
    expect(shownCard()).toBeUndefined();
  }
});

it("opens the first card once the pointer rests on its tab", () => {
  const [, , updated] = renderSwitch();
  fireEvent.mouseEnter(updated!);
  act(() => vi.advanceTimersByTime(LENS_CARD_HOVER_DELAY_MS - 1));
  expect(shownCard()).toBeUndefined();
  act(() => vi.advanceTimersByTime(1));
  expect(shownCard()).toBe("Updated");
});

it("swaps to the next tab's card once the pointer rests there", () => {
  const tabs = renderSwitch();
  const [, drafts, updated, created] = tabs;
  expect(pass([updated!], 0, { restMs: LENS_CARD_HOVER_DELAY_MS })).toEqual(["Updated"]);
  // Moving to the neighbour: Updated's card stays until the rest is over,
  // and the two never paint together.
  fireEvent.mouseLeave(updated!);
  fireEvent.mouseEnter(created!);
  act(() => vi.advanceTimersByTime(HOVER_CARD_SWAP_REST_MS - 1));
  expect(shownCard()).toBe("Updated");
  act(() => vi.advanceTimersByTime(1));
  expect(screen.getAllByRole("tooltip")).toHaveLength(1);
  expect(shownCard()).toBe("Created");
  // And back the other way.
  expect(pass([created!, drafts!], 0, { restMs: HOVER_CARD_SWAP_REST_MS })).toEqual(["Created", "Drafts"]);
});

it("swaps nothing while a card is up and the pointer sweeps the other tabs", () => {
  const tabs = renderSwitch();
  const [attention] = tabs;
  expect(pass([attention!], 0, { restMs: LENS_CARD_HOVER_DELAY_MS })).toEqual(["Attention"]);
  fireEvent.mouseLeave(attention!);
  for (const dwellMs of [20, 60, HOVER_CARD_SWAP_REST_MS - 10]) {
    // Sweeping right to the last tab and stopping there. Attention's card
    // holds for the bridge's grace and then closes; no tab passed over
    // paints a card; the tab the pointer stops on does, within the first
    // card's delay.
    const painted = pass(tabs.slice(1), dwellMs, { restMs: LENS_CARD_HOVER_DELAY_MS });
    expect({ dwellMs, painted: painted.filter((card) => card !== "Attention") })
      .toEqual({ dwellMs, painted: ["Directories"] });
    // Back to Attention for the next sweep.
    fireEvent.mouseLeave(tabs.at(-1)!);
    expect(pass([attention!], 0, { restMs: LENS_CARD_HOVER_DELAY_MS }).at(-1)).toBe("Attention");
    fireEvent.mouseLeave(attention!);
  }
});

it("keeps a card opened from the keyboard while the pointer passes over its tab", () => {
  const [, , updated] = renderSwitch();
  // jsdom matches :focus-visible only on a run's first Tab, so the keyboard
  // focus is stated on the tab itself.
  const matches = updated!.matches.bind(updated!);
  const keyboard = vi.spyOn(updated!, "matches").mockImplementation((selector) =>
    selector === ":focus-visible" || matches(selector));
  fireEvent.focus(updated!);
  expect(shownCard()).toBe("Updated");
  fireEvent.mouseEnter(updated!);
  fireEvent.mouseLeave(updated!);
  act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
  expect(shownCard()).toBe("Updated");
  // Focus from a click is not :focus-visible: leaving closes the card.
  keyboard.mockRestore();
  fireEvent.mouseEnter(updated!);
  fireEvent.mouseLeave(updated!);
  act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
  expect(shownCard()).toBeUndefined();
});
