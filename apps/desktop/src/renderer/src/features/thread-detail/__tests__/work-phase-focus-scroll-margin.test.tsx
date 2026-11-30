import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { appStyleRules } from "../../../styles/__tests__/css-style-rules";
import { TranscriptList } from "../TranscriptList";

/*
 * Keyboard Tab focus (`:focus-visible`) inside an expanded "Working for ..."
 * or "Worked for ..." group must clear the sticky header stack above each
 * target, while:
 * 1. Resting / pointer-clicked controls carry NO `scroll-margin-top`, so
 *    clicking a collapsed disclosure resting directly beneath a pinned header
 *    does not jump-scroll it away from the pointer.
 * 2. Each pinned disclosure header (group, activity, detail row) stays out of
 *    its own pin step and uses only the 5px focus-ring reach above its sticky
 *    offset so keyboard-focusing a stuck header does not jump-scroll the
 *    transcript (matching #4743).
 *
 * jsdom has no layout, so the oracle is the sticky header stack each element's
 * DOM position puts above it, checked against the real `app.css` rules.
 */

afterEach(cleanup);

const PIN_STEP = Number(
  /--transcript-pin-step:\s*(\d+)px;/.exec(
    appStyleRules.find((rule) =>
      rule.atRules.length === 0
      && rule.selectors.includes(".transcript-list__items")
      && /--transcript-pin-step:/.test(rule.body),
    )?.body ?? "",
  )?.[1],
);
const BASE_CLEARANCE = 22;
const RING_REACH = 5;

type ScrollMarginRule = {
  selectors: string[];
  body: string;
  order: number;
};

function splitTopLevelSelectors(selectorList: string): string[] {
  const result: string[] = [];
  let start = 0;
  let depth = 0;
  for (let index = 0; index < selectorList.length; index += 1) {
    const ch = selectorList[index];
    if (ch === "(" || ch === "[") {
      depth += 1;
    } else if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      result.push(selectorList.slice(start, index).trim());
      start = index + 1;
    }
  }
  const tail = selectorList.slice(start).trim();
  if (tail) {
    result.push(tail);
  }
  return result;
}

const pinRules: ScrollMarginRule[] = appStyleRules
  .map((rule, order) => ({
    selectors: splitTopLevelSelectors(rule.selectors.join(", ")),
    body: rule.body,
    order,
  }))
  .filter((rule) =>
    /--transcript-pin-(?:group|activity|detail)|scroll-margin-top/.test(rule.body)
    && rule.selectors.some((selector) =>
      selector.includes("transcript-work-phase-group")
      || selector.includes("transcript-activity"),
    ),
  );

function specificityWeight(selector: string): number {
  const withoutWhere = selector.replace(/:where\([^)]*\)/g, "");
  const classes = (withoutWhere.match(/\.[\w-]+|\[[^\]]+\]|:(?!is\b|not\b|where\b)[\w-]+/g) ?? []).length;
  const elements = (withoutWhere.match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length;
  return classes * 10 + elements;
}

function resolvePinVar(element: HTMLElement, varName: string): number {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    for (const rule of pinRules) {
      if (!rule.body.includes(`${varName}:`)) {
        continue;
      }
      if (rule.selectors.some((selector) => node!.matches(selector))) {
        return PIN_STEP;
      }
    }
  }
  return 0;
}

function selectorMatchesElement(
  element: HTMLElement,
  selector: string,
  focusVisible: boolean,
): boolean {
  if (!selector.includes(":focus-visible")) {
    return element.matches(selector);
  }
  if (!focusVisible) {
    return false;
  }
  const simulated = selector.replace(/:where\(:focus-visible\)/g, ":where(*)").replace(/:focus-visible/g, "*");
  return element.matches(simulated);
}

function resolveScrollMarginTop(
  element: HTMLElement,
  options: { focusVisible: boolean },
): number | undefined {
  let winner: { weight: number; order: number; expression: string } | undefined;
  for (const rule of pinRules) {
    const match = /scroll-margin-top:\s*([^;]+);/.exec(rule.body);
    if (!match?.[1]) {
      continue;
    }
    for (const selector of rule.selectors) {
      if (!selectorMatchesElement(element, selector, options.focusVisible)) {
        continue;
      }
      const weight = specificityWeight(selector);
      if (
        !winner
        || weight > winner.weight
        || (weight === winner.weight && rule.order > winner.order)
      ) {
        winner = { weight, order: rule.order, expression: match[1] };
      }
    }
  }
  if (!winner) {
    return undefined;
  }
  const resolved = winner.expression
    .replace(/var\((--transcript-pin-(?:group|activity|detail)),\s*0px\)/g, (_, name: string) =>
      String(resolvePinVar(element, name)),
    )
    .replace(/calc\(/g, "(")
    .replace(/px/g, "");
  expect(resolved).toMatch(/^[\d\s+().]+$/);
  return Number(new Function(`return (${resolved});`)());
}

describe("work-phase sticky header focus scroll-margin", () => {
  const activeTurn = {
    id: "turn-sticky",
    status: "in_progress" as const,
    startedAt: 1_000,
  };

  function buildActiveTranscript(): AppServerThreadEntry[] {
    const user: AppServerThreadMessageEntry = {
      type: "message",
      id: "user-1",
      role: "user",
      text: "Check the sticky header clearance.",
      turn: activeTurn,
    };
    const commentary: AppServerThreadMessageEntry = {
      type: "message",
      id: "commentary-1",
      role: "assistant",
      phase: "commentary",
      text: "Inspecting the transcript rules and running tests.",
      turn: activeTurn,
    };
    const collapsedActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "activity-collapsed",
      summary: "Ran 1 command",
      status: "completed",
      details: [
        {
          id: "detail-collapsed",
          kind: "command",
          label: "pnpm lint:boundaries",
          status: "completed",
          command: {
            displayCommand: "pnpm lint:boundaries",
            output: "ok",
            source: "shell",
          },
        },
      ],
      turn: activeTurn,
    };
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "activity-multi",
      summary: "Ran 2 commands",
      status: "completed",
      details: [
        {
          id: "detail-1",
          kind: "command",
          label: "pnpm lint:oxlint",
          status: "completed",
          command: {
            displayCommand: "pnpm lint:oxlint",
            output: "Found 0 errors.",
            source: "shell",
          },
        },
        {
          id: "detail-2",
          kind: "command",
          label: "pnpm typecheck",
          status: "completed",
          command: {
            displayCommand: "pnpm typecheck",
            output: "Done.",
            source: "shell",
          },
        },
      ],
      turn: activeTurn,
    };
    return [user, commentary, collapsedActivity, activity];
  }

  it("clears the sticky stack on Tab focus, exempts pinned headers, and leaves pointer clicks unshifted", () => {
    const entries = buildActiveTranscript();
    const { container } = render(
      <TranscriptList
        activeTurnId={activeTurn.id}
        activeTurnStartedAt={activeTurn.startedAt}
        entries={entries}
        expandedActivityIds={["activity-multi"]}
        loading={false}
        loadingMore={false}
        threadId="thread-sticky"
        onLoadOlder={async () => undefined}
      />,
    );
    expect(PIN_STEP).toBeGreaterThanOrEqual(24);

    // Active group is expanded by default, with data-expanded="true" and data-active="true".
    const group = container.querySelector<HTMLElement>(".transcript-work-phase-group");
    expect(group).toHaveAttribute("data-expanded", "true");
    expect(group).toHaveAttribute("data-active", "true");

    const groupToggle = screen.getByRole("button", { name: /^Working for / });
    const collapsedToggle = screen.getByRole("button", { name: /pnpm lint:boundaries/ });
    const activityToggle = screen.getByRole("button", { name: "Ran 2 commands" });
    const detailToggle = screen.getByRole("button", { name: /pnpm lint:oxlint/ });

    // Pointer-clicked / resting controls must NOT carry scroll-margin-top so
    // re-opening a just-collapsed row resting right under a pinned header stays in place.
    for (const control of [groupToggle, collapsedToggle, activityToggle, detailToggle]) {
      expect(resolveScrollMarginTop(control, { focusVisible: false })).toBeUndefined();
    }

    // 1. Pinned group header's own toggle uses only ring reach (5px <= 12px top pad).
    expect(resolveScrollMarginTop(groupToggle, { focusVisible: true })).toBe(RING_REACH);

    // 2. A collapsed disclosure inside the expanded group clears the group header + base clearance.
    expect(resolveScrollMarginTop(collapsedToggle, { focusVisible: true })).toBe(
      PIN_STEP + BASE_CLEARANCE,
    );

    // 3. The expanded activity's pinned header clears the group pin + 5px ring reach
    //    (staying <= its 12 + PIN_STEP pinned top so focusing it never jump-scrolls).
    expect(resolveScrollMarginTop(activityToggle, { focusVisible: true })).toBe(
      PIN_STEP + RING_REACH,
    );

    // 4. A collapsed detail toggle inside the expanded activity clears BOTH group + activity pins.
    expect(resolveScrollMarginTop(detailToggle, { focusVisible: true })).toBe(
      PIN_STEP * 2 + BASE_CLEARANCE,
    );

    // 5. Once that detail row is expanded and pinned, its own toggle drops to 2 * PIN_STEP + 5px.
    fireEvent.click(detailToggle);
    expect(resolveScrollMarginTop(detailToggle, { focusVisible: true })).toBe(
      PIN_STEP * 2 + RING_REACH,
    );
  });

  it("removes sticky pin state and focus scroll-margin when the group is collapsed", () => {
    const entries = buildActiveTranscript();
    const { container } = render(
      <TranscriptList
        activeTurnId={activeTurn.id}
        activeTurnStartedAt={activeTurn.startedAt}
        entries={entries}
        expandedWorkPhaseGroupIds={[`work:${activeTurn.id}:active:collapsed`]}
        loading={false}
        loadingMore={false}
        threadId="thread-sticky"
        onLoadOlder={async () => undefined}
      />,
    );

    const group = container.querySelector<HTMLElement>(".transcript-work-phase-group");
    expect(group).not.toHaveAttribute("data-expanded");
    const groupToggle = screen.getByRole("button", { name: /^Working for / });
    expect(groupToggle).toHaveAttribute("aria-expanded", "false");
    expect(resolveScrollMarginTop(groupToggle, { focusVisible: true })).toBeUndefined();
    expect(screen.queryByText(/Inspecting the transcript rules/)).not.toBeInTheDocument();
  });
});
