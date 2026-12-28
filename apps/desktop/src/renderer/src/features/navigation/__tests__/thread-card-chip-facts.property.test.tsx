import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopAppearanceDensity } from "@pwragent/shared/contracts/settings";
import type { ThreadQueuedMessageState } from "../../../lib/useThreadQueuedMessageIndicators";
import {
  ThreadDependencyIndicatorsContext,
  type ThreadDependencyIndicator,
} from "../../thread-dependencies/useThreadDependencyIndicators";
import { ThreadInfoCard } from "../../thread-detail/ThreadInfoCard";
import {
  threadCheckIn,
  threadInfoFacts,
  threadInfoMarkFacts,
  threadInfoRowFacts,
} from "../../thread-detail/thread-info";
import { ThreadRow } from "../ThreadRow";
import { ThreadRowDensityContext } from "../thread-row-density";
import { formatRelativeTime } from "../thread-time";

// The sidebar row's card took over its chips' tooltips: a chip under the
// pointer marks its card row instead (`data-card-fact`). The rule, for every
// mark a row can show:
//   1. it opens no tooltip of its own on pointer hover, native or portal;
//   2. the card row it names exists in the card for the same state;
//   3. a card row for a row mark exists only while that mark shows.
// Continue After, the queued / held / scheduled message, the draft, Snooze,
// the lock and the `>_` mark broke rule 1 before the card had their rows.

const NOW = Date.parse("2026-12-10T15:00:00Z");
const HOUR = 60 * 60 * 1000;
const KEY = "codex:thread-card-marks";

/** Card rows that answer for a row mark (not the folder/branch/Git facts). */
const MARK_FACTS = ["continueAfter", "queue", "checkIn", "draft", "woke", "lock", "moved"] as const;

const MARKS = [
  ".thread-row__chip",
  ".thread-row__lock",
  ".thread-row__moved",
  ".thread-row__agent-command",
  ".thread-row__title-draft",
  ".thread-row__title-check-in",
].join(", ");

type MarkState = {
  queue?: ThreadQueuedMessageState;
  checkIn?: "timed" | "untimed" | "recurring";
  draft: boolean;
  dependency: boolean;
  snooze?: "snoozed" | "woke";
  lockNote?: string;
  moved: boolean;
  approval: boolean;
  input: boolean;
  command: boolean;
  density: DesktopAppearanceDensity;
};

const dependency: ThreadDependencyIndicator = {
  count: 1,
  label: "0 of 3",
  alert: false,
  tooltip: "Continue after all of:\n○ Fix telemetry finishes its turn",
  mergeHeld: false,
  card: { after: true, lead: "Fix telemetry", more: 2 },
};

function threadFor(state: MarkState): NavigationThreadSummary {
  return {
    id: "thread-card-marks",
    title: "Trading system audit",
    titleSource: "explicit",
    source: "codex",
    linkedDirectories: [],
    updatedAt: NOW - HOUR,
    threadStatus: "idle",
    inbox: { inInbox: false, lastSeenAt: NOW - 3 * HOUR },
    ...(state.snooze === "snoozed" ? { snoozedUntil: NOW + 2 * HOUR } : {}),
    ...(state.snooze === "woke" ? { snoozedUntil: NOW - HOUR } : {}),
    ...(state.checkIn
      ? {
          scheduledReturn: {
            ...(state.checkIn === "timed" ? { at: NOW + HOUR } : {}),
            recurring: state.checkIn === "recurring",
            waiting: true,
          },
        }
      : {}),
    ...(state.command ? { hasAgentCommands: true } : {}),
    ...(state.lockNote !== undefined || state.moved
      ? {
          lock: {
            lockedAt: NOW - HOUR,
            source: state.moved ? "handoff" : "operator",
            ...(state.lockNote ? { note: state.lockNote } : {}),
            ...(state.moved
              ? {
                  continuation: {
                    instanceId: "peer-m5",
                    backend: "codex",
                    threadId: "moved-thread",
                    handoffId: "handoff-1",
                    instanceLabel: "M5 Max",
                  },
                }
              : {}),
          },
        }
      : {}),
  } as NavigationThreadSummary;
}

function renderRowAndCard(state: MarkState) {
  const thread = threadFor(state);
  const row = render(
    <ThreadRowDensityContext.Provider value={state.density}>
      <ThreadDependencyIndicatorsContext.Provider
        value={{
          byThreadKey: new Map(state.dependency ? [[KEY, dependency]] : []),
          open: vi.fn(),
        }}
      >
        <ThreadRow
          thread={thread}
          onSelectThread={vi.fn()}
          onOpenContextMenu={vi.fn()}
          snoozeClockNow={NOW}
          hasUnsentDraft={state.draft}
          queuedMessageThreadKeys={state.queue ? { [KEY]: state.queue } : {}}
          approvalRequestThreadKeys={state.approval ? { [KEY]: true } : {}}
          inputRequestThreadKeys={state.input ? { [KEY]: true } : {}}
        />
      </ThreadDependencyIndicatorsContext.Provider>
    </ThreadRowDensityContext.Provider>,
  );
  // The card as the sidebar host builds it for the same state.
  const facts = {
    ...threadInfoRowFacts(thread, {
      backendLabel: "Codex",
      machine: { label: "M5 Max", local: true },
      queue: state.queue,
      draft: state.draft,
      commandRunning: state.command,
    }),
    ...threadInfoMarkFacts(thread, {
      dependency: state.dependency ? dependency : undefined, checkIn: threadCheckIn(thread, NOW), now: NOW,
    }),
  };
  const card = render(
    <ThreadInfoCard
      link={{ backend: "codex", threadId: thread.id, title: thread.title }}
      label={thread.title}
      info={{ facts: threadInfoFacts(thread), factsState: "ready", cost: { state: "idle" } }}
      now={NOW}
      row={facts}
      onManageContinueAfter={vi.fn()}
    />,
  );
  return { row: row.container, card: card.container };
}

function checkRule(state: MarkState): void {
  const { row, card } = renderRowAndCard(state);
  try {
    const marks = [...row.querySelectorAll<HTMLElement>(MARKS)];
    for (const mark of marks) {
      // Rule 1: the pointer gets the card, never a tooltip of the mark's own.
      expect(mark, mark.className).not.toHaveAttribute("title");
      expect(mark, mark.className).not.toHaveAttribute("data-tooltip");
      fireEvent.mouseEnter(mark);
      fireEvent.mouseOver(mark);
      expect(screen.queryByRole("tooltip"), mark.className).toBeNull();
      fireEvent.mouseLeave(mark);
    }
    const named = new Set(marks.map((mark) => mark.dataset.cardFact).filter(Boolean));
    const cardFacts = new Set(
      [...card.querySelectorAll<HTMLElement>("[data-fact]")].map((element) => element.dataset.fact),
    );
    expect(named.has("checkIn")).toBe(state.checkIn !== undefined);
    // The time lane always says when the thread last changed, whatever it waits for.
    expect(row.querySelector(".thread-row__time")).toHaveTextContent(formatRelativeTime(NOW - HOUR));
    // Rule 2: every named card row is there.
    for (const fact of named) expect(cardFacts, `card row for ${fact}`).toContain(fact);
    // Rule 3: a mark's card row shows only with its mark.
    for (const fact of MARK_FACTS) {
      expect(cardFacts.has(fact), `card row ${fact}`).toBe(named.has(fact));
    }
  } finally {
    cleanup();
  }
}

const everything: Omit<MarkState, "queue" | "snooze" | "density"> = {
  checkIn: "timed",
  draft: true,
  dependency: true,
  lockNote: "Waiting on the audit fixes",
  moved: true,
  approval: true,
  input: true,
  command: true,
};

afterEach(cleanup);

describe("thread row marks and the row's card", () => {
  it.each([
    ["held", "woke", "mission-control"],
    ["scheduled", "snoozed", "minimal"],
    ["queued", undefined, "compact"],
  ] as const)("hands every mark to the card (%s message, %s, %s)", (queue, snooze, density) => {
    checkRule({ ...everything, queue, snooze, density });
  });

  // The property's shrunk counterexample on the old rows: the fallback
  // "Input needed" chip alone, whose native `title` repeated its label.
  it("keeps a lone Input needed chip silent", () => {
    checkRule({
      draft: false,
      dependency: false,
      moved: false,
      approval: false,
      input: true,
      command: false,
      density: "mission-control",
    });
  });

  it("holds for any mix of marks", () => {
    fc.assert(
      fc.property(
        fc.record({
          queue: fc.constantFrom(undefined, "held", "scheduled", "queued"),
          checkIn: fc.constantFrom(undefined, "timed", "untimed", "recurring"),
          draft: fc.boolean(),
          dependency: fc.boolean(),
          snooze: fc.constantFrom(undefined, "snoozed", "woke"),
          lockNote: fc.constantFrom(undefined, "", "Waiting on the audit fixes"),
          moved: fc.boolean(),
          approval: fc.boolean(),
          input: fc.boolean(),
          command: fc.boolean(),
          density: fc.constantFrom("mission-control", "compact", "minimal"),
        }),
        (state) => checkRule(state as MarkState),
      ),
      { numRuns: 5 },
    );
  });
});
