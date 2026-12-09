import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DataTooltipLayer } from "../DataTooltipLayer";

/**
 * A model of the declarative tooltip layer over a plain target and two
 * clipped-only ones (`data-tooltip-if-clipped`). The rules it holds:
 *
 * - A shown tooltip belongs to the target under the pointer or to the one
 *   holding keyboard focus, never to one the pointer has left.
 * - Pointing at an eligible target shows its tooltip. A plain target is
 *   always eligible; a clipped-only one is eligible while its text is cut.
 * - Leaving a target falls back to the keyboard-focused target if that one
 *   is eligible, and otherwise shows nothing.
 */

type TargetId = "plain" | "fits" | "cut";
const TARGETS: readonly TargetId[] = ["plain", "fits", "cut"];

type Command =
  | { kind: "hover"; target: TargetId | null }
  | { kind: "focus"; target: TargetId | null }
  | { kind: "clip"; target: "fits" | "cut"; clipped: boolean }
  | { kind: "rewrite"; target: TargetId };

const target = fc.constantFrom<TargetId>(...TARGETS);
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("hover" as const), target: fc.option(target, { nil: null }) }),
  fc.record({ kind: fc.constant("focus" as const), target: fc.option(target, { nil: null }) }),
  fc.record({
    kind: fc.constant("clip" as const),
    target: fc.constantFrom<"fits" | "cut">("fits", "cut"),
    clipped: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("rewrite" as const), target }),
);

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function pointer(type: "pointerover" | "pointerout", node: Element, relatedTarget: Element | null): void {
  act(() => {
    node.dispatchEvent(new MouseEvent(type, { bubbles: true, relatedTarget }));
  });
}

async function replay(commands: readonly Command[]): Promise<void> {
  const clipped: Record<TargetId, boolean> = { plain: false, fits: false, cut: true };
  const texts: Record<TargetId, string> = { plain: "plain 0", fits: "fits 0", cut: "cut 0" };
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
    const id = this.closest<HTMLElement>("[data-testid]")?.dataset.testid as TargetId | undefined;
    return id && this.hasAttribute("data-tooltip-clip") && clipped[id] ? 240 : 120;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(120);
  // jsdom's `:focus-visible` tracks only the first Tab of a run: every focus
  // this model makes is a keyboard focus.
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
    if (selector === ":focus-visible") return this === document.activeElement && this !== document.body;
    return matches.call(this, selector);
  });

  render(
    <>
      <DataTooltipLayer />
      {TARGETS.map((id) => (
        <button
          key={id}
          type="button"
          data-testid={id}
          className="tooltip-target"
          data-tooltip={texts[id]}
          {...(id === "plain" ? {} : { "data-tooltip-if-clipped": "", "data-tooltip-clip": "" })}
        >
          {id}
        </button>
      ))}
    </>,
  );
  const element = (id: TargetId): HTMLElement => screen.getByTestId(id);
  let hovered: TargetId | null = null;
  let focused: TargetId | null = null;
  const eligible = (id: TargetId | null): id is TargetId => id !== null && (id === "plain" || clipped[id]);
  const shownTarget = (): TargetId | null => {
    const text = screen.queryByRole("tooltip")?.textContent ?? null;
    if (text === null) return null;
    const owner = TARGETS.find((id) => texts[id] === text);
    if (!owner) throw new Error(`Tooltip shows text no target holds: ${text}`);
    return owner;
  };

  for (const [step, cmd] of commands.entries()) {
    const label = `${step}: ${JSON.stringify(cmd)}`;
    if (cmd.kind === "hover") {
      const from = hovered ? element(hovered) : document.body;
      const to = cmd.target ? element(cmd.target) : document.body;
      if (from === to) continue;
      const left = hovered;
      const leftWasShown = left !== null && shownTarget() === left;
      pointer("pointerout", from, to);
      pointer("pointerover", to, from);
      hovered = cmd.target;
      if (eligible(hovered)) {
        expect({ label, shown: shownTarget() }).toEqual({ label, shown: hovered });
      } else if (hovered === null && leftWasShown) {
        // Back on nothing from the shown tooltip's target: the focused
        // target's tooltip, if it may show. Leaving a target that showed
        // nothing re-opens nothing: the layer weighs eligibility on events,
        // and a clip that changed with no event in between is out of scope.
        const fallback = eligible(focused) ? focused : null;
        expect({ label, shown: shownTarget() }).toEqual({ label, shown: fallback });
      }
    } else if (cmd.kind === "focus") {
      act(() => {
        if (cmd.target) element(cmd.target).focus();
        else (document.activeElement as HTMLElement | null)?.blur();
      });
      focused = cmd.target;
    } else if (cmd.kind === "clip") {
      clipped[cmd.target] = cmd.clipped;
    } else {
      texts[cmd.target] = `${cmd.target} ${step + 1}`;
      act(() => {
        element(cmd.target).setAttribute("data-tooltip", texts[cmd.target]);
      });
      // The layer follows a rewrite through a MutationObserver.
      await act(async () => {});
    }
    const shown = shownTarget();
    if (shown !== null) {
      expect({ label, shown, held: shown === hovered || shown === focused })
        .toEqual({ label, shown, held: true });
    }
  }
}

describe("DataTooltipLayer model", () => {
  // Shrunk counterexample: keyboard focus rests on a clipped-only target whose
  // text fits. Leaving a hovered plain target fell back to "restore the focused
  // tooltip", which opened nothing, and the plain tooltip stayed up with the
  // pointer gone.
  it("closes a left tooltip when the focused fallback may not show", async () => {
    await replay([
      { kind: "focus", target: "fits" },
      { kind: "hover", target: "plain" },
      { kind: "hover", target: null },
    ]);
  });

  it("falls back to an eligible focused target when the pointer leaves", async () => {
    await replay([
      { kind: "focus", target: "cut" },
      { kind: "hover", target: "plain" },
      { kind: "hover", target: null },
    ]);
  });

  it("shows only the tooltips the pointer or keyboard holds", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 24, size: "max" }), async (commands) => {
        try {
          await replay(commands);
        } finally {
          cleanup();
          vi.restoreAllMocks();
        }
      }),
      { numRuns: 5 },
    );
  });
});
