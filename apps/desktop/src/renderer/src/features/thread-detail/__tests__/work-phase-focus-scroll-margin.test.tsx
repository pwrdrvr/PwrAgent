import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { appStyleRules } from "../../../styles/__tests__/css-style-rules";
import { TranscriptList } from "../TranscriptList";

/*
 * Tab focus and Find-in-thread (`scrollIntoView`) inside an expanded
 * "Working for ..." or "Worked for ..." group must clear the sticky header
 * stack above each target, while leaving the sticky group header's own toggle
 * out of its own `--transcript-pin-group` step so focusing a stuck header does
 * not jump-scroll the transcript (matching #4743's directory-divider rule).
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

function resolveScrollMarginTop(element: HTMLElement): number | undefined {
  let winner: { weight: number; order: number; expression: string } | undefined;
  for (const rule of pinRules) {
    const match = /scroll-margin-top:\s*([^;]+);/.exec(rule.body);
    if (!match?.[1]) {
      continue;
    }
    for (const selector of rule.selectors) {
      if (!element.matches(selector)) {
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

describe("work-phase sticky header focus and Find-in-thread scroll-margin", () => {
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
    return [user, commentary, activity];
  }

  it("clears the sticky header stack for Tab focus and Find targets while exempting pinned headers from their own pin step", () => {
    const now = 1_000 + 5 * 60_000;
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

    // 1. The sticky group header's own toggle must NOT carry `--transcript-pin-group`
    //    or the 22px fade margin, so focusing it while pinned at top: 0 (12px pad)
    //    does not jump-scroll the transcript.
    const groupToggle = screen.getByRole("button", { name: /^Working for / });
    expect(resolveScrollMarginTop(groupToggle)).toBe(5);

    // 2. Find-in-thread text anchor (non-focusable paragraph inside commentary)
    //    must clear `--transcript-pin-group + 22px`.
    const commentaryText = screen.getByText(/Inspecting the transcript rules/);
    expect(resolveScrollMarginTop(commentaryText)).toBe(PIN_STEP + BASE_CLEARANCE);

    // 3. The nested expanded activity's header toggle sits under the group header,
    //    so it clears `--transcript-pin-group` (1 step), NOT itself (2 steps).
    const activityToggle = screen.getByRole("button", { name: "Ran 2 commands" });
    expect(resolveScrollMarginTop(activityToggle)).toBe(PIN_STEP + BASE_CLEARANCE);

    // 4. Controls inside the expanded activity's details sit under BOTH group + activity
    //    sticky headers, so they clear `2 * PIN_STEP + BASE_CLEARANCE`.
    const detailToggle = screen.getByRole("button", { name: /pnpm lint:oxlint/ });
    expect(resolveScrollMarginTop(detailToggle)).toBe(PIN_STEP * 2 + BASE_CLEARANCE);
    expect(now).toBeGreaterThan(activeTurn.startedAt);
  });

  it("removes sticky pin state and content scroll-margin when the group is collapsed", () => {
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
    expect(resolveScrollMarginTop(groupToggle)).toBeUndefined();
    expect(screen.queryByText(/Inspecting the transcript rules/)).not.toBeInTheDocument();
  });
});
