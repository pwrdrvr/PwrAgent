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

function findMatchingParen(text: string, openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return text.length - 1;
}

function specificityWeight(selector: string): number {
  let stripped = "";
  let extraWeight = 0;
  for (let index = 0; index < selector.length; index += 1) {
    if (selector[index] === ":") {
      const fnMatch = /^:(where|is|not)\(/.exec(selector.slice(index));
      if (fnMatch) {
        const fnName = fnMatch[1]!;
        const openIndex = index + fnMatch[0].length - 1;
        const closeIndex = findMatchingParen(selector, openIndex);
        const inner = selector.slice(openIndex + 1, closeIndex);
        if (fnName === "is" || fnName === "not") {
          const branchWeights = splitTopLevelSelectors(inner).map(specificityWeight);
          extraWeight += branchWeights.length > 0 ? Math.max(...branchWeights) : 0;
        }
        index = closeIndex;
        continue;
      }
    }
    stripped += selector[index];
  }
  const ids = (stripped.match(/#[\w-]+/g) ?? []).length;
  const classes = (stripped.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[\w-]+/g) ?? []).length;
  const elements = (stripped.match(/::[\w-]+|(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length;
  return ids * 100 + classes * 10 + elements + extraWeight;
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
  const simulated = selector
    .replace(/:where\(:focus-visible\)/g, ":where(*)")
    .replace(/:focus-visible/g, "");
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

  it("computes :is() and :not() specificity as the max branch and :where() as zero", () => {
    expect(
      specificityWeight(
        ".transcript-list__items .transcript-activity[data-expanded=\"true\"] > :is(.transcript-activity__header, .transcript-thread-tool__header) :where(:focus-visible)",
      ),
    ).toBe(40);
    expect(
      specificityWeight(
        ".transcript-list__items .transcript-activity[data-expanded=\"true\"]:not(.transcript-activity--warning) > :where(:not(.transcript-activity__header, .transcript-thread-tool__header)) :where(:focus-visible)",
      ),
    ).toBe(40);
    expect(
      specificityWeight(
        ".transcript-list__items .transcript-activity[data-expanded=\"true\"]:not(.transcript-activity--warning) > :is(.transcript-activity__header, .transcript-thread-tool__header) :where(:focus-visible)",
      ),
    ).toBe(50);
  });

  it("clears the sticky header for top-level expanded single-detail and thread-tool activity bodies", () => {
    const singleCommand: AppServerThreadActivityEntry = {
      type: "activity",
      id: "activity-top-single",
      summary: "pnpm test",
      status: "completed",
      details: [
        {
          id: "top-cmd-detail",
          kind: "command",
          label: "pnpm test",
          status: "completed",
          command: {
            displayCommand: "pnpm test",
            output: Array.from({ length: 24 }, (_, index) => `line ${index + 1}`).join("\n"),
            source: "shell",
          },
        },
      ],
    };
    const threadTool: AppServerThreadActivityEntry = {
      type: "activity",
      id: "activity-top-thread-tool",
      summary: "send_message_to_thread",
      status: "completed",
      details: [
        {
          id: "top-thread-tool-detail",
          kind: "command",
          label: "send_message_to_thread",
          status: "completed",
          command: {
            displayCommand: `send_message_to_thread\n${JSON.stringify({
              threadId: "thread-child-1",
              prompt: "See [details](https://example.com/report)",
            })}`,
            rawCommand: "pwragent/send_message_to_thread",
            output: JSON.stringify({ ok: true, threadId: "thread-child-1" }),
            source: "tool",
          },
        },
      ],
    };

    const { container } = render(
      <TranscriptList
        entries={[singleCommand, threadTool]}
        expandedActivityIds={["activity-top-single", "activity-top-thread-tool"]}
        loading={false}
        loadingMore={false}
        threadId="thread-top-activities"
        onLoadOlder={async () => undefined}
      />,
    );

    const singleToggle = screen.getByRole("button", { name: /^pnpm test/ });
    const showMoreButton = screen.getByRole("button", { name: /Show \d+ more lines/ });
    expect(resolveScrollMarginTop(singleToggle, { focusVisible: false })).toBeUndefined();
    expect(resolveScrollMarginTop(showMoreButton, { focusVisible: false })).toBeUndefined();
    expect(resolveScrollMarginTop(singleToggle, { focusVisible: true })).toBe(RING_REACH);
    expect(resolveScrollMarginTop(showMoreButton, { focusVisible: true })).toBe(
      PIN_STEP + BASE_CLEARANCE,
    );

    expect(container.querySelector(".transcript-thread-tool__header")).not.toBeNull();
    expect(container.querySelector(".transcript-thread-tool__body")).not.toBeNull();
    const threadToolToggle = screen.getByRole("button", { name: "Message sent to" });
    const threadToolLink = screen.getByRole("link", { name: "details" });
    expect(resolveScrollMarginTop(threadToolToggle, { focusVisible: false })).toBeUndefined();
    expect(resolveScrollMarginTop(threadToolLink, { focusVisible: false })).toBeUndefined();
    expect(resolveScrollMarginTop(threadToolToggle, { focusVisible: true })).toBe(RING_REACH);
    expect(resolveScrollMarginTop(threadToolLink, { focusVisible: true })).toBe(
      PIN_STEP + BASE_CLEARANCE,
    );
  });

  it("keeps non-sticky warning headers clear of a parent work-phase header and unpadded at top level", () => {
    const user: AppServerThreadMessageEntry = {
      type: "message",
      id: "user-warn",
      role: "user",
      text: "Check warning activity focus clearance.",
      turn: activeTurn,
    };
    const commentary: AppServerThreadMessageEntry = {
      type: "message",
      id: "commentary-warn",
      role: "assistant",
      phase: "commentary",
      text: "Running checks.",
      turn: activeTurn,
    };
    const warningInGroup: AppServerThreadActivityEntry = {
      type: "activity",
      id: "activity-warning-group",
      summary: "2 checks had warnings",
      status: "completed",
      tone: "warning",
      details: [
        {
          id: "warn-detail-1",
          kind: "command",
          label: "pnpm lint:check",
          status: "failed",
          command: {
            displayCommand: "pnpm lint:check",
            output: "warning output",
            source: "shell",
          },
        },
        {
          id: "warn-detail-2",
          kind: "command",
          label: "pnpm verify:check",
          status: "completed",
          command: {
            displayCommand: "pnpm verify:check",
            output: "ok",
            source: "shell",
          },
        },
      ],
      turn: activeTurn,
    };
    const topLevelWarning: AppServerThreadActivityEntry = {
      type: "activity",
      id: "activity-warning-top",
      summary: "Top-level warning",
      status: "failed",
      tone: "warning",
      details: [
        {
          id: "top-warn-detail",
          kind: "command",
          label: "Top-level warning",
          status: "failed",
          command: {
            displayCommand: "exit 1",
            output: Array.from({ length: 24 }, (_, index) => `err ${index + 1}`).join("\n"),
            source: "shell",
          },
        },
      ],
    };

    render(
      <TranscriptList
        activeTurnId={activeTurn.id}
        activeTurnStartedAt={activeTurn.startedAt}
        entries={[topLevelWarning, user, commentary, warningInGroup]}
        expandedActivityIds={["activity-warning-top", "activity-warning-group"]}
        loading={false}
        loadingMore={false}
        threadId="thread-warnings"
        onLoadOlder={async () => undefined}
      />,
    );

    // Warning inside an expanded work group is non-sticky (position: static),
    // so its header and expanded detail row must stay clear of the sticky group header.
    const groupWarningToggle = screen.getByRole("button", { name: "2 checks had warnings" });
    expect(resolveScrollMarginTop(groupWarningToggle, { focusVisible: true })).toBe(
      PIN_STEP + BASE_CLEARANCE,
    );
    const groupWarningDetailToggle = screen.getByRole("button", { name: /pnpm lint:check/ });
    fireEvent.click(groupWarningDetailToggle);
    expect(resolveScrollMarginTop(groupWarningDetailToggle, { focusVisible: true })).toBeGreaterThanOrEqual(
      PIN_STEP + BASE_CLEARANCE,
    );

    // Top-level warning activity is non-sticky and has no sticky ancestor above it.
    const topWarningToggle = screen.getByRole("button", { name: "Top-level warning" });
    expect(resolveScrollMarginTop(topWarningToggle, { focusVisible: true })).toBeUndefined();
  });

  it("marks under-threshold active work groups with data-active so toggle ink matches elapsed-clock groups", () => {
    const freshTurn = {
      id: "turn-fresh",
      status: "in_progress" as const,
      startedAt: Date.now(),
    };
    const entries: AppServerThreadEntry[] = [
      {
        type: "message",
        id: "u-fresh",
        role: "user",
        text: "Run two quick steps.",
        turn: freshTurn,
      },
      {
        type: "activity",
        id: "a-fresh-1",
        summary: "Read file A",
        status: "completed",
        details: [{ id: "d-f-1", kind: "read", label: "Read a.ts" }],
        turn: freshTurn,
      },
      {
        type: "activity",
        id: "a-fresh-2",
        summary: "Read file B",
        status: "completed",
        details: [{ id: "d-f-2", kind: "read", label: "Read b.ts" }],
        turn: freshTurn,
      },
    ];
    const { container } = render(
      <TranscriptList
        activeTurnId={freshTurn.id}
        activeTurnStartedAt={freshTurn.startedAt}
        entries={entries}
        loading={false}
        loadingMore={false}
        threadId="thread-fresh-active"
        onLoadOlder={async () => undefined}
      />,
    );
    const group = container.querySelector<HTMLElement>(".transcript-work-phase-group");
    expect(group).toHaveAttribute("data-expanded", "true");
    expect(group).toHaveAttribute("data-active", "true");
    expect(screen.getByRole("button", { name: "Working · 2 tool updates" })).toBeInTheDocument();
  });
});
