import { useEffect, useRef } from "react";
import {
  chooseColumnFit,
  columnFitFloor,
  COLUMN_FIT_DRAFT_LINES,
  COLUMN_FIT_SHORT_TRANSCRIPT_LINES,
  NO_COLUMN_FIT,
  sameColumnFit,
  type ColumnFit,
  type ColumnFitFocus,
  type ColumnFitStep,
} from "./thread-column-fit";

const FIT_ATTRIBUTE = "data-column-fit";
const SHORT_ATTRIBUTE = "data-transcript-short";
const MAXIMIZED_ATTRIBUTE = "data-terminal-maximized";
const DRAFT_CAP_PROPERTY = "--composer-draft-fit-max";
const TERMINAL_CAP_PROPERTY = "--thread-terminal-fit-max";

const TRANSCRIPT_SELECTOR = ".transcript-panel";
const TRANSCRIPT_LIST_SELECTOR = ".transcript-list";
const DRAFT_SCROLLER_SELECTOR = ".composer-tiptap-input";
const DRAFT_EDITOR_SELECTOR = ".composer-tiptap-input__editor";
const TERMINAL_SELECTOR = ".thread-terminal-panel:not([hidden])";
// Observe the draft box (`.composer-tiptap-input`) rather than the scrolling
// inner editor so typing new lines inside an already-capped draft does not
// re-run the column fit on every newline.
const OBSERVED_SELECTORS = [
  TRANSCRIPT_SELECTOR,
  ".composer",
  ".composer__attachments",
  DRAFT_SCROLLER_SELECTOR,
  TERMINAL_SELECTOR,
];

/** Transcript line height: the transcript text token at `line-height: 1.6`. */
function transcriptLineHeight(column: HTMLElement): number {
  const size = Number.parseFloat(getComputedStyle(column).getPropertyValue("--transcript-text-size"));
  return (Number.isFinite(size) && size > 0 ? size : 14) * 1.6;
}

/** Five-line draft floor matching `.composer-tiptap-input` in `app.css`. */
function draftMinHeight(column: HTMLElement): number {
  const size = Number.parseFloat(getComputedStyle(column).getPropertyValue("--editor-text-size"));
  const line = Math.floor((Number.isFinite(size) && size > 0 ? size : 14) * 1.6);
  return line * COLUMN_FIT_DRAFT_LINES + 26;
}

/** The height `.composer-tiptap-input` would paint uncapped (bounded by CSS
 *  `min(280px, 34vh)`), read without removing any cap from the DOM. */
function draftPreferredHeight(draftScroller: Element | null, draftEditor: Element | null): number | undefined {
  if (!draftScroller || !draftEditor) return undefined;
  const style = getComputedStyle(draftScroller);
  const borders = (Number.parseFloat(style.borderTopWidth) || 0)
    + (Number.parseFloat(style.borderBottomWidth) || 0);
  const natural = draftEditor.getBoundingClientRect().height + borders;
  const viewportCap = typeof window !== "undefined" && window.innerHeight > 0
    ? window.innerHeight * 0.34
    : 280;
  return Math.min(280, viewportCap, natural);
}

function focusWithin(column: HTMLElement): ColumnFitFocus {
  const active = document.activeElement;
  if (!active || !column.contains(active)) return "other";
  if (active.closest(".thread-terminal-panel")) return "terminal";
  if (active.closest(".composer")) return "composer";
  return "other";
}

/** Sets or clears an attribute, writing only a change: the fit runs on
 *  every resize frame, and an unchanged write still costs a mutation. */
function setAttribute(column: HTMLElement, name: string, value: string | undefined): void {
  if (value === undefined) {
    if (column.hasAttribute(name)) column.removeAttribute(name);
  } else if (column.getAttribute(name) !== value) {
    column.setAttribute(name, value);
  }
}

function setStyleProperty(column: HTMLElement, name: string, value: string): void {
  if (column.style.getPropertyValue(name) === value) return;
  if (value) column.style.setProperty(name, value);
  else column.style.removeProperty(name);
}

function applyFit(column: HTMLElement, fit: ColumnFit, draftMin?: number): void {
  setAttribute(column, FIT_ATTRIBUTE, fit.steps.length ? fit.steps.join(" ") : undefined);
  // When `draftCap` is at or below the five-line floor (including whenever
  // `terminal` is active), app.css's fallback already applies that exact cap,
  // so leaving `--composer-draft-fit-max` unset avoids redundant style writes.
  const draftCapValue = fit.draftCap === undefined
    || fit.steps.includes("terminal")
    || (draftMin !== undefined && fit.draftCap <= draftMin)
    ? ""
    : `${fit.draftCap}px`;
  setStyleProperty(column, DRAFT_CAP_PROPERTY, draftCapValue);
  setStyleProperty(column, TERMINAL_CAP_PROPERTY, fit.terminalCap === undefined ? "" : `${fit.terminalCap}px`);
}

/** The terminal's remembered height, which `ThreadTerminalPanel` puts on its
 *  section as `--integrated-terminal-height`. */
function rememberedHeight(terminal: Element): number | undefined {
  const value = Number.parseFloat((terminal as HTMLElement).style?.getPropertyValue("--integrated-terminal-height") ?? "");
  return Number.isFinite(value) ? value : undefined;
}

function height(element: Element | null): number {
  return element ? element.getBoundingClientRect().height : 0;
}

/**
 * Keeps the thread column's transcript readable beside the thread terminal.
 *
 * It measures `.thread-view__primary` and writes `data-column-fit` (the steps
 * from `thread-column-fit.ts`), `--composer-draft-fit-max`, and
 * `--thread-terminal-fit-max` on it; app.css does the rest. It also marks a
 * short transcript (`data-transcript-short`), terminal or not, so rows pinned
 * over the text stand down when they would cover a large share of it.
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
}): void {
  const fitRef = useRef<ColumnFit>(NO_COLUMN_FIT);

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
      const minDraft = draftMinHeight(column);
      const transcript = column.querySelector(TRANSCRIPT_SELECTOR);
      const transcriptList = column.querySelector<HTMLElement>(TRANSCRIPT_LIST_SELECTOR);
      const draftScroller = column.querySelector<HTMLElement>(DRAFT_SCROLLER_SELECTOR);
      const draftEditor = column.querySelector(DRAFT_EDITOR_SELECTOR);
      const terminal = column.querySelector(TERMINAL_SELECTOR);
      const focus = focusWithin(column);
      const savedDraftScrollTop = draftScroller?.scrollTop;
      const savedTranscriptScrollTop = transcriptList?.scrollTop;
      let applied = fitRef.current;
      let probedDom = false;
      let fit: ColumnFit = NO_COLUMN_FIT;
      // The transcript height each probed fit painted, so the short-transcript
      // check reuses the chosen fit's measurement instead of forcing a layout.
      const painted = new Map<string, number>();
      const key = (candidate: ColumnFit) =>
        `${candidate.steps.join(" ")}|${candidate.draftCap ?? ""}|${candidate.terminalCap ?? ""}`;
      if (terminal && maximized) {
        const steps: ColumnFitStep[] = focus === "composer" ? ["tray", "draft"] : ["tray", "draft", "peek"];
        fit = { steps };
      } else if (terminal && terminalOpen && transcript) {
        const probe = (candidate: ColumnFit) => {
          if (!sameColumnFit(applied, candidate)) {
            applyFit(column, candidate, minDraft);
            applied = candidate;
            probedDom = true;
          }
          const measured = {
            transcript: height(transcript),
            draft: height(draftScroller),
            terminal: height(terminal),
          };
          painted.set(key(candidate), measured.transcript);
          return measured;
        };
        fit = chooseColumnFit({
          probe,
          floor: columnFitFloor(height(column), lineHeight),
          focus,
          current: fitRef.current,
          hysteresis: lineHeight,
          draftMin: minDraft,
          draftPreferred: draftPreferredHeight(draftScroller, draftEditor),
          terminalPreferred: rememberedHeight(terminal),
        });
      }
      if (!sameColumnFit(applied, fit)) {
        applyFit(column, fit, minDraft);
        applied = fit;
      }
      // The peek shows the draft's opening, not wherever the cap had it
      // scrolled; focus scrolls the caret back into view on the way out.
      // Otherwise restore scroll positions that a DOM-mutating probe could
      // have clamped when temporarily lifting a cap.
      if (fit.steps.includes("peek") && !fitRef.current.steps.includes("peek")) {
        if (draftScroller) draftScroller.scrollTop = 0;
      } else if (probedDom) {
        if (draftScroller && savedDraftScrollTop !== undefined && draftScroller.scrollTop !== savedDraftScrollTop) {
          draftScroller.scrollTop = savedDraftScrollTop;
        }
        if (
          transcriptList
          && savedTranscriptScrollTop !== undefined
          && transcriptList.scrollTop !== savedTranscriptScrollTop
        ) {
          transcriptList.scrollTop = savedTranscriptScrollTop;
        }
      }
      fitRef.current = fit;
      setAttribute(column, MAXIMIZED_ATTRIBUTE, terminal && maximized ? "" : undefined);
      const transcriptHeight = painted.get(key(fit)) ?? height(transcript);
      const short = transcript !== null
        && transcriptHeight < COLUMN_FIT_SHORT_TRANSCRIPT_LINES * lineHeight;
      setAttribute(column, SHORT_ATTRIBUTE, short ? "" : undefined);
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
  }, [column]);
}
