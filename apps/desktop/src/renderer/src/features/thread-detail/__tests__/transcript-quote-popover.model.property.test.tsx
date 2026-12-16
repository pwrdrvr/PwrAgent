import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QUOTE_POPOVER_SCROLL_SETTLE_MS, TranscriptQuotePopover } from "../TranscriptQuotePopover";

// The Quote button's promise, as a model the real component must match after
// every operator action:
//
// - It never shows while a pointer drag is selecting text.
// - Otherwise, once things settle, it shows exactly when the selection lies
//   in one answer and the operator has not dismissed that selection.
// - A scroll hides it; it returns when the scroll settles, if still due.
// - Leaving the window hides it; coming back shows it again if still due.
// - Escape dismisses the selection on show until the selection changes.

type Selection = "a" | "b" | "outside" | "none";
type Command =
  | { kind: "down" }
  | { kind: "up" }
  | { kind: "select"; selection: Selection }
  | { kind: "scroll" }
  | { kind: "wait" }
  | { kind: "blur" }
  | { kind: "focus" }
  | { kind: "escape" };

const FRAME_MS = 16;
const WAIT_MS = QUOTE_POPOVER_SCROLL_SETTLE_MS + 40;
const LINE = { top: 300, bottom: 320, left: 120, right: 360, width: 240, height: 20, x: 120, y: 300 };

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"],
  });
  Range.prototype.getClientRects = function getClientRects() {
    return [LINE] as unknown as DOMRectList;
  };
});

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  vi.useRealTimers();
});

function Transcript() {
  const paneRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <div ref={paneRef} className="transcript-list__items" data-testid="pane" tabIndex={0}>
        <article className="transcript-message transcript-message--user">
          <div className="transcript-message__text"><p data-testid="user">Why does it fail?</p></div>
        </article>
        <article className="transcript-message transcript-message--assistant">
          <div className="transcript-message__text">
            <p data-testid="first">The server resets the connection first.</p>
          </div>
        </article>
      </div>
      <TranscriptQuotePopover scrollContainerRef={paneRef} onQuote={() => undefined} />
    </>
  );
}

function textOf(testId: string): Text {
  return screen.getByTestId(testId).firstChild as Text;
}

function applySelection(selection: Selection): void {
  const current = document.getSelection()!;
  current.removeAllRanges();
  if (selection === "none") return;
  const range = document.createRange();
  if (selection === "a") {
    range.setStart(textOf("first"), 0);
    range.setEnd(textOf("first"), 10);
  } else if (selection === "b") {
    range.setStart(textOf("first"), 4);
    range.setEnd(textOf("first"), 20);
  } else {
    range.setStart(textOf("user"), 0);
    range.setEnd(textOf("first"), 8);
  }
  current.addRange(range);
}

type Model = {
  selection: Selection;
  dragging: boolean;
  dismissed?: Selection;
  open: boolean;
  settleAt?: number;
  now: number;
};

function quotable(selection: Selection): boolean {
  return selection === "a" || selection === "b";
}

/** What the button should do on looking at the selection again. */
function evaluate(model: Model): void {
  if (!quotable(model.selection)) {
    model.dismissed = undefined;
    model.open = false;
    return;
  }
  if (model.dismissed === model.selection) return;
  model.dismissed = undefined;
  model.open = true;
}

function advance(model: Model, ms: number): void {
  model.now += ms;
  if (model.settleAt !== undefined && model.now >= model.settleAt) {
    model.settleAt = undefined;
    // Never while a drag is selecting: the drag's end looks again.
    if (!model.dragging) evaluate(model);
  }
}

function step(model: Model, cmd: Command): void {
  switch (cmd.kind) {
    case "down":
      model.dragging = true;
      model.dismissed = undefined;
      model.open = false;
      break;
    case "up":
      if (model.dragging) {
        model.dragging = false;
        evaluate(model);
      }
      break;
    case "select":
      model.selection = cmd.selection;
      if (!model.dragging) evaluate(model);
      break;
    case "scroll":
      model.open = false;
      model.settleAt = model.now + QUOTE_POPOVER_SCROLL_SETTLE_MS;
      break;
    case "wait":
      break;
    case "blur":
      model.open = false;
      model.dragging = false;
      model.settleAt = undefined;
      break;
    case "focus":
      if (!model.dragging) evaluate(model);
      break;
    case "escape":
      if (model.open) {
        model.dismissed = model.selection;
        model.open = false;
      }
      break;
  }
  advance(model, cmd.kind === "wait" ? WAIT_MS : FRAME_MS);
}

function perform(pane: HTMLElement, cmd: Command): void {
  act(() => {
    switch (cmd.kind) {
      case "down":
        fireEvent.pointerDown(pane, { button: 0 });
        break;
      case "up":
        fireEvent.pointerUp(document);
        break;
      case "select":
        applySelection(cmd.selection);
        document.dispatchEvent(new Event("selectionchange"));
        break;
      case "scroll":
        fireEvent.scroll(pane);
        break;
      case "wait":
        break;
      case "blur":
        window.dispatchEvent(new Event("blur"));
        break;
      case "focus":
        window.dispatchEvent(new Event("focus"));
        break;
      case "escape":
        fireEvent.keyDown(document.body, { key: "Escape" });
        break;
    }
  });
  act(() => {
    vi.advanceTimersByTime(cmd.kind === "wait" ? WAIT_MS : FRAME_MS);
  });
}

function replay(commands: Command[]): void {
  render(<Transcript />);
  const pane = screen.getByTestId("pane");
  pane.getBoundingClientRect = () => ({
    top: 0, bottom: 700, left: 0, right: 800, width: 800, height: 700, x: 0, y: 0, toJSON: () => ({}),
  });
  const popover = document.querySelector<HTMLElement>(".transcript-quote-popover")!;
  const model: Model = { selection: "none", dragging: false, open: false, now: 0 };
  try {
    for (const [index, cmd] of commands.entries()) {
      perform(pane, cmd);
      step(model, cmd);
      expect({ index, cmd, open: popover.dataset.open === "true" }).toEqual({ index, cmd, open: model.open });
    }
  } finally {
    cleanup();
    document.getSelection()?.removeAllRanges();
  }
}

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.constant({ kind: "down" as const }),
  fc.constant({ kind: "up" as const }),
  fc.record({
    kind: fc.constant("select" as const),
    selection: fc.constantFrom<Selection>("a", "b", "outside", "none"),
  }),
  fc.constant({ kind: "scroll" as const }),
  fc.constant({ kind: "wait" as const }),
  fc.constant({ kind: "blur" as const }),
  fc.constant({ kind: "focus" as const }),
  fc.constant({ kind: "escape" as const }),
);

describe("TranscriptQuotePopover lifecycle model", () => {
  // Shrunk counterexample: dragging a selection past the pane's edge scrolls
  // it; the scroll's settle timer showed the button under the pointer while
  // the drag was still selecting.
  it("stays hidden through a scroll that settles mid-drag", () => {
    replay([
      { kind: "select", selection: "a" },
      { kind: "down" },
      { kind: "select", selection: "b" },
      { kind: "scroll" },
      { kind: "wait" },
    ]);
  });

  // Shrunk counterexample: leaving the window hid the button, and coming back
  // to the same selection never showed it again.
  it("shows the button again when the window regains focus", () => {
    replay([
      { kind: "select", selection: "a" },
      { kind: "blur" },
      { kind: "focus" },
    ]);
  });

  it("matches the model for any sequence of operator actions", () => {
    fc.assert(
      fc.property(fc.array(command, { minLength: 1, maxLength: 14, size: "max" }), replay),
      { numRuns: 5 },
    );
  });
});
