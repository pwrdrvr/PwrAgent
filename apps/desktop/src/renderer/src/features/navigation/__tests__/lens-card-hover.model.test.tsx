import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { HOVER_CARD_SWAP_REST_MS } from "../../../lib/hover-card-bridge";
import { HOVER_TRANSITION_GRACE_MS } from "../../../lib/useHoverTransitionGrace";
import { LENS_CARD_HOVER_DELAY_MS } from "../LensCard";
import { Sidebar } from "../Sidebar";

// The lens cards' hover promises, over random pointer, focus and clock
// sequences on the real tabs and the sidebar's real hover-card bridge:
//
// 1. At most one lens card is on screen at a time.
// 2. No flash: a card opens from the pointer only after the pointer has
//    rested on its tab, for the bridge's swap rest when another card was up
//    and for the full open delay when none was.
// 3. A tab the pointer has rested on for the open delay shows its card,
//    unless a click on it or a keyboard focus since the pointer arrived has
//    superseded the rest: both are more recent requests, and the pointer asks
//    again only by entering the tab again.
// 4. With the pointer gone and no keyboard focus on a tab, every card closes
//    once the bridge's grace has run out.
// 5. A card opened from the keyboard stays while its tab holds that focus
//    and the pointer is nowhere else, unless the pointer has since opened
//    another tab's card (a deliberate hover replaces it).

const TABS = ["Attention", "Drafts", "Updated", "Created", "Directories"] as const;
type Tab = number;

type Command =
  | { kind: "enter"; tab: Tab }
  | { kind: "leave" }
  | { kind: "enterCard" }
  | { kind: "leaveCard" }
  | { kind: "focus"; tab: Tab }
  | { kind: "blur" }
  | { kind: "click" }
  | { kind: "wait"; ms: number };

const tab = fc.integer({ min: 0, max: TABS.length - 1 });
const command: fc.Arbitrary<Command> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("enter" as const), tab }) },
  { weight: 3, arbitrary: fc.constant({ kind: "leave" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "enterCard" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "leaveCard" as const }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("focus" as const), tab }) },
  { weight: 1, arbitrary: fc.constant({ kind: "blur" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "click" as const }) },
  // Around each threshold: a pass, the swap rest, the open delay, the grace.
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("wait" as const),
    ms: fc.constantFrom(20, 60, HOVER_CARD_SWAP_REST_MS - 5, HOVER_CARD_SWAP_REST_MS + 5,
      LENS_CARD_HOVER_DELAY_MS - 5, LENS_CARD_HOVER_DELAY_MS + 5, HOVER_TRANSITION_GRACE_MS * 2) }) },
);

const backends = [{
  kind: "codex", label: "Codex app server", available: true, methods: ["thread/start"],
  capabilities: { listThreads: true, createThread: true, resumeThread: true, archiveThread: true, restoreThread: true,
    renameThread: true, readThread: true },
}] as unknown as BackendSummary[];
const thread = {
  id: "thread-1", title: "A thread", titleSource: "explicit" as const, source: "codex" as const,
  updatedAt: 1, createdAt: 1, linkedDirectories: [], inbox: { inInbox: false },
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function shownCards(): string[] {
  return screen.queryAllByRole("tooltip")
    .map((card) => card.querySelector(".attention-card__eyebrow")?.textContent ?? "?");
}

function replay(commands: Command[]): void {
  cleanup();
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
  const tabs = within(screen.getByRole("tablist", { name: "Thread lenses" })).getAllByRole("tab");
  // jsdom matches :focus-visible only on a run's first Tab; keyboard focus is
  // stated on the tab that holds it.
  let keyboardTab: Tab | undefined;
  // Another tab's card opened after the keyboard's.
  let keyboardCardReplaced = false;
  tabs.forEach((element, index) => {
    const matches = element.matches.bind(element);
    vi.spyOn(element, "matches").mockImplementation((selector) =>
      selector === ":focus-visible" ? keyboardTab === index : matches(selector));
  });

  let now = 0;
  // Where the pointer is, and since when.
  // `cardUp`: some card was on screen when the pointer arrived, which is when
  // the bridge picks the swap rest over the full delay.
  let pointer: { on: "tab"; tab: Tab; since: number; superseded: boolean; cardUp: boolean }
    | { on: "card"; tab: Tab } | undefined;
  let leftAt = -Infinity;
  let visible = shownCards();
  const trace: string[] = [];

  const observe = (label: string) => {
    const cards = shownCards();
    trace.push(`${now}ms ${label} → [${cards.join(", ")}]`);
    const context = { trace: trace.slice(-12), cards };
    // 1. One card at a time.
    expect(cards.length, JSON.stringify(context)).toBeLessThanOrEqual(1);
    const card = cards[0];
    if (card !== undefined && card !== visible[0]) {
      const index = TABS.indexOf(card as (typeof TABS)[number]);
      // 2. No flash: a pointer-opened card waited out its rest on its own tab.
      if (keyboardTab !== index) {
        const rested = pointer?.on === "tab" && pointer.tab === index ? now - pointer.since : -1;
        const needed = pointer?.on === "tab" && pointer.cardUp ? HOVER_CARD_SWAP_REST_MS : LENS_CARD_HOVER_DELAY_MS;
        expect({ rested: rested >= needed, ...context }).toEqual({ rested: true, ...context });
      }
    }
    if (card !== undefined && keyboardTab !== undefined && card !== TABS[keyboardTab]) keyboardCardReplaced = true;
    // 3. A tab rested on for the open delay shows its card.
    if (pointer?.on === "tab" && !pointer.superseded && now - pointer.since >= LENS_CARD_HOVER_DELAY_MS) {
      expect({ card, ...context }).toEqual({ card: TABS[pointer.tab], ...context });
    }
    // 4. Pointer gone, no keyboard focus, grace over: nothing open.
    if (pointer === undefined && keyboardTab === undefined && now - leftAt > HOVER_TRANSITION_GRACE_MS) {
      expect({ card, ...context }).toEqual({ card: undefined, ...context });
    }
    // 5. The keyboard's card stays while nothing else claims the pointer.
    if (keyboardTab !== undefined && !keyboardCardReplaced && pointer === undefined
      && now - leftAt > HOVER_TRANSITION_GRACE_MS) {
      expect({ card, ...context }).toEqual({ card: TABS[keyboardTab], ...context });
    }
    visible = cards;
  };

  const leavePointer = () => {
    if (!pointer) return;
    if (pointer.on === "tab") fireEvent.mouseLeave(tabs[pointer.tab]!);
    else {
      const card = screen.queryByRole("tooltip");
      if (card) fireEvent.mouseLeave(card);
    }
    pointer = undefined;
    leftAt = now;
  };

  for (const [step, cmd] of commands.entries()) {
    const label = `${step}:${JSON.stringify(cmd)}`;
    switch (cmd.kind) {
      case "enter":
        leavePointer();
        pointer = { on: "tab", tab: cmd.tab, since: now, superseded: false, cardUp: shownCards().length > 0 };
        fireEvent.mouseEnter(tabs[cmd.tab]!);
        break;
      case "leave":
        leavePointer();
        break;
      case "enterCard": {
        // Only from the card's own tab, across the bridge.
        const card = screen.queryByRole("tooltip");
        if (!card || pointer?.on !== "tab") continue;
        const index = TABS.indexOf(shownCards()[0] as (typeof TABS)[number]);
        if (index !== pointer.tab) continue;
        fireEvent.mouseLeave(tabs[pointer.tab]!);
        fireEvent.mouseEnter(card);
        pointer = { on: "card", tab: index };
        break;
      }
      case "leaveCard":
        if (pointer?.on !== "card") continue;
        leavePointer();
        break;
      case "focus":
        if (keyboardTab !== undefined) fireEvent.blur(tabs[keyboardTab]!);
        keyboardTab = cmd.tab;
        keyboardCardReplaced = false;
        if (pointer?.on === "tab") pointer.superseded = true;
        fireEvent.focus(tabs[cmd.tab]!);
        break;
      case "blur":
        if (keyboardTab === undefined) continue;
        fireEvent.blur(tabs[keyboardTab]!);
        keyboardTab = undefined;
        break;
      case "click":
        if (pointer?.on !== "tab") continue;
        // A click moves focus to the superseded tab, and focus from a click is
        // not :focus-visible.
        if (keyboardTab !== undefined) fireEvent.blur(tabs[keyboardTab]!);
        keyboardTab = undefined;
        fireEvent.click(tabs[pointer.tab]!);
        pointer.superseded = true;
        break;
      case "wait":
        // Sampled every 10 ms to fit the CI budget. A card that opened and
        // closed within one tick would slip between samples; the local search
        // (1,000 runs) sampled every 5 ms.
        for (let elapsed = 0; elapsed < cmd.ms; elapsed += 10) {
          const tick = Math.min(10, cmd.ms - elapsed);
          act(() => vi.advanceTimersByTime(tick));
          now += tick;
          observe(`${label} +${elapsed + tick}`);
        }
        continue;
    }
    observe(label);
  }
}

it("keeps the lens cards' hover promises over random pointer, focus and clock sequences", () => {
  fc.assert(fc.property(fc.array(command, { minLength: 1, maxLength: 24, size: "max" }), (commands) => {
    replay(commands);
  }), { numRuns: 3 });
});

// Shrunk counterexamples from runs against the code before each fix, kept as
// named replays of the same model.

// Blur closed the card, and cancelled a card still waiting out its delay,
// while the pointer rested on the tab; it never reopened.
it("keeps the card of a tab the pointer rests on when keyboard focus leaves it", () => replay([
  { kind: "focus", tab: 0 }, { kind: "enter", tab: 0 }, { kind: "blur" },
  { kind: "wait", ms: 295 }, { kind: "wait", ms: 20 }, { kind: "enter", tab: 0 },
]));

// Leaving the card started the bridge's grace, which closed the card while
// keyboard focus stayed on its tab.
it("keeps the keyboard's card after the pointer leaves the card", () => replay([
  { kind: "focus", tab: 1 }, { kind: "enter", tab: 1 }, { kind: "enterCard" }, { kind: "leave" },
  { kind: "wait", ms: 20 }, { kind: "wait", ms: 295 }, { kind: "leave" },
]));

// Focusing a tab whose card was up in its leave grace did not stop the grace,
// so the keyboard's card closed 300 ms later.
it("keeps a card focused during its leave grace", () => replay([
  { kind: "enter", tab: 1 }, { kind: "wait", ms: 20 }, { kind: "wait", ms: 295 },
  { kind: "enter", tab: 0 }, { kind: "focus", tab: 1 }, { kind: "leave" }, { kind: "wait", ms: 600 },
]));
