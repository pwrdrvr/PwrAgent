import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  chooseColumnFit,
  columnFitFloor,
  COLUMN_FIT_SHORT_TRANSCRIPT_LINES,
  NO_COLUMN_FIT,
  sameColumnFit,
  type ColumnFit,
  type ColumnFitFocus,
  type ColumnFitStep,
} from "./thread-column-fit";

/** Whether the column folded the draft to its peek. */
export type ThreadColumnFitState = { peek: boolean };

export const ThreadColumnFitContext = createContext<ThreadColumnFitState>({ peek: false });

export function useThreadColumnFitState(): ThreadColumnFitState {
  return useContext(ThreadColumnFitContext);
}

const FIT_ATTRIBUTE = "data-column-fit";
const SHORT_ATTRIBUTE = "data-transcript-short";
const MAXIMIZED_ATTRIBUTE = "data-terminal-maximized";
const TERMINAL_CAP_PROPERTY = "--thread-terminal-fit-max";

const TRANSCRIPT_SELECTOR = ".transcript-panel";
const TERMINAL_SELECTOR = ".thread-terminal-panel:not([hidden])";
const OBSERVED_SELECTORS = [
  TRANSCRIPT_SELECTOR,
  ".composer",
  ".composer__attachments",
  ".composer-tiptap-input__editor",
  TERMINAL_SELECTOR,
];

/** Transcript line height: the transcript text token at `line-height: 1.6`. */
function transcriptLineHeight(column: HTMLElement): number {
  const size = Number.parseFloat(getComputedStyle(column).getPropertyValue("--transcript-text-size"));
  return (Number.isFinite(size) && size > 0 ? size : 14) * 1.6;
}

function focusWithin(column: HTMLElement): ColumnFitFocus {
  const active = document.activeElement;
  if (!active || !column.contains(active)) return "other";
  if (active.closest(".thread-terminal-panel")) return "terminal";
  if (active.closest(".composer")) return "composer";
  return "other";
}

function applyFit(column: HTMLElement, fit: ColumnFit): void {
  if (fit.steps.length) column.setAttribute(FIT_ATTRIBUTE, fit.steps.join(" "));
  else column.removeAttribute(FIT_ATTRIBUTE);
  if (fit.terminalCap !== undefined) {
    column.style.setProperty(TERMINAL_CAP_PROPERTY, `${fit.terminalCap}px`);
  } else {
    column.style.removeProperty(TERMINAL_CAP_PROPERTY);
  }
}

function height(element: Element | null): number {
  return element ? element.getBoundingClientRect().height : 0;
}

/**
 * Keeps the thread column's transcript readable beside the thread terminal.
 *
 * It measures `.thread-view__primary` and writes `data-column-fit` (the steps
 * from `thread-column-fit.ts`) and `--thread-terminal-fit-max` on it; app.css
 * does the rest. It also marks a short transcript (`data-transcript-short`),
 * terminal or not, so rows pinned over the text stand down when they would
 * cover a large share of it.
 *
 * Work runs once per animation frame, scheduled by ResizeObserver and focus
 * changes, never inside the observer's callback: the fit resizes observed
 * elements, and doing that in the callback would raise "ResizeObserver loop"
 * errors into renderer error reporting. A focus change lands in the frame
 * that paints it, so the draft folds and unfolds without a flash; a resize is
 * fitted one frame later.
 */
export function useThreadColumnFit(column: HTMLElement | null, {
  terminalOpen,
  maximized,
  layoutKey,
}: {
  terminalOpen: boolean;
  maximized: boolean;
  /** Changes when the column's parts remount (another thread, another composer). */
  layoutKey?: string;
}): ThreadColumnFitState {
  const [peek, setPeek] = useState(false);
  const fitRef = useRef<ColumnFit>(NO_COLUMN_FIT);
  // The fit runs every frame something resizes; only a change of fold is
  // worth a React update (and an update outside it is an unowned render).
  const peekRef = useRef(false);
  const updatePeek = (next: boolean) => {
    if (peekRef.current === next) return;
    peekRef.current = next;
    setPeek(next);
  };

  useEffect(() => {
    if (!column) return;
    let frame = 0;
    let disposed = false;
    const observed = new Set<Element>();
    const observer = typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(() => schedule());

    const syncObserved = () => {
      if (!observer) return;
      const next = new Set<Element>([column]);
      for (const selector of OBSERVED_SELECTORS) {
        for (const element of column.querySelectorAll(selector)) next.add(element);
      }
      for (const element of observed) {
        if (!next.has(element)) {
          observer.unobserve(element);
          observed.delete(element);
        }
      }
      for (const element of next) {
        if (!observed.has(element)) {
          observer.observe(element);
          observed.add(element);
        }
      }
    };

    const run = () => {
      frame = 0;
      if (disposed) return;
      syncObserved();
      const lineHeight = transcriptLineHeight(column);
      const transcript = column.querySelector(TRANSCRIPT_SELECTOR);
      const terminal = column.querySelector(TERMINAL_SELECTOR);
      const focus = focusWithin(column);
      let fit: ColumnFit = NO_COLUMN_FIT;
      if (terminal && maximized) {
        const steps: ColumnFitStep[] = focus === "composer" ? ["tray", "draft"] : ["tray", "draft", "peek"];
        fit = { steps };
      } else if (terminal && terminalOpen && transcript) {
        const probe = (candidate: ColumnFit) => {
          applyFit(column, candidate);
          return { transcript: height(transcript), terminal: height(terminal) };
        };
        fit = chooseColumnFit({
          probe,
          floor: columnFitFloor(height(column), lineHeight),
          focus,
          current: fitRef.current,
          hysteresis: lineHeight,
        });
      }
      applyFit(column, fit);
      fitRef.current = fit;
      if (terminal && maximized) column.setAttribute(MAXIMIZED_ATTRIBUTE, "");
      else column.removeAttribute(MAXIMIZED_ATTRIBUTE);
      const short = transcript !== null
        && height(transcript) < COLUMN_FIT_SHORT_TRANSCRIPT_LINES * lineHeight;
      if (short) column.setAttribute(SHORT_ATTRIBUTE, "");
      else column.removeAttribute(SHORT_ATTRIBUTE);
      updatePeek(fit.steps.includes("peek"));
    };

    function schedule() {
      if (frame || disposed) return;
      frame = requestAnimationFrame(run);
    }

    // A focus change is fitted in the frame that paints it (rAF runs before
    // paint), so the draft folds or unfolds without a flash.
    document.addEventListener("focusin", schedule);
    document.addEventListener("focusout", schedule);
    schedule();
    return () => {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
      observer?.disconnect();
      document.removeEventListener("focusin", schedule);
      document.removeEventListener("focusout", schedule);
    };
  }, [column, terminalOpen, maximized, layoutKey]);

  // Leaving the thread view (or closing the terminal) puts everything back.
  useEffect(() => () => {
    if (!column) return;
    if (!sameColumnFit(fitRef.current, NO_COLUMN_FIT)) applyFit(column, NO_COLUMN_FIT);
    fitRef.current = NO_COLUMN_FIT;
    column.removeAttribute(MAXIMIZED_ATTRIBUTE);
    column.removeAttribute(SHORT_ATTRIBUTE);
    updatePeek(false);
  }, [column]);

  return useMemo(() => ({ peek }), [peek]);
}
