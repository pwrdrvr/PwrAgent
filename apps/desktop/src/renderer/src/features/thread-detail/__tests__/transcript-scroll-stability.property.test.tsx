import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { recordTranscriptAppend } from "../../../lib/transcript-append";
import { TranscriptList } from "../TranscriptList";
import { useTranscriptWindow } from "../useTranscriptWindow";

const FLEX_GAP = 8;
const PADDING_TOP = 12;
const PADDING_BOTTOM = 10;

type ScrollMethod = "wheel" | "overlayScrollbarDrag" | "keyPageUpOnChild";

type Command =
  | { kind: "scrollUp"; method: ScrollMethod; fraction: number; settle: boolean }
  | { kind: "concurrentAppendAndScrollUp"; method: ScrollMethod; fraction: number; height: number }
  | { kind: "appendMessage"; height: number; newTurn: boolean; recorded: boolean; role: "user" | "assistant" }
  | { kind: "appendToolUpdate" }
  | { kind: "streamPending"; height: number }
  | { kind: "commitPending" }
  | { kind: "togglePendingStatus" }
  | { kind: "completeActiveTurn" }
  | { kind: "flushResizeObserver" }
  | { kind: "flushRaf" };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("scrollUp" as const),
    method: fc.constantFrom<ScrollMethod>("wheel", "overlayScrollbarDrag", "keyPageUpOnChild"),
    fraction: fc.integer({ min: 0, max: 92 }).map((v) => v / 100),
    settle: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("concurrentAppendAndScrollUp" as const),
    method: fc.constantFrom<ScrollMethod>("wheel", "overlayScrollbarDrag", "keyPageUpOnChild"),
    fraction: fc.integer({ min: 0, max: 90 }).map((v) => v / 100),
    height: fc.constantFrom(80, 200, 320),
  }),
  fc.record({
    kind: fc.constant("appendMessage" as const),
    height: fc.constantFrom(44, 120, 240, 360),
    newTurn: fc.boolean(),
    recorded: fc.boolean(),
    role: fc.constantFrom<"user" | "assistant">("user", "assistant"),
  }),
  fc.constant({ kind: "appendToolUpdate" as const }),
  fc.record({
    kind: fc.constant("streamPending" as const),
    height: fc.constantFrom(60, 140, 280),
  }),
  fc.constant({ kind: "commitPending" as const }),
  fc.constant({ kind: "togglePendingStatus" as const }),
  fc.constant({ kind: "completeActiveTurn" as const }),
  fc.constant({ kind: "flushResizeObserver" as const }),
  fc.constant({ kind: "flushRaf" as const }),
);

type Scenario = {
  useWindow: boolean;
  initialCount: number;
  viewportHeight: number;
  commands: readonly Command[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  useWindow: fc.boolean(),
  initialCount: fc.constantFrom(18, 24, 30, 42, 60),
  viewportHeight: fc.constantFrom(320, 480),
  commands: fc.array(commandArb, { minLength: 4, maxLength: 24, size: "max" }),
});

function WindowedTranscript({
  entries,
  activeTurnId,
  activeTurnStartedAt,
  pendingAssistantMessage,
  pendingStatusText,
  threadId,
}: {
  entries: readonly AppServerThreadEntry[];
  activeTurnId?: string;
  activeTurnStartedAt?: number;
  pendingAssistantMessage?: AppServerThreadMessageEntry;
  pendingStatusText?: string;
  threadId: string;
}) {
  const win = useTranscriptWindow({
    entries,
    onLoadOlder: async () => undefined,
    threadKey: threadId,
  });
  return (
    <TranscriptList
      entries={win.visibleEntries}
      pagination={win.visiblePagination}
      prependAnchorId={win.contiguousStartEntry?.id}
      activeTurnId={activeTurnId}
      activeTurnStartedAt={activeTurnStartedAt}
      pendingAssistantMessage={pendingAssistantMessage}
      pendingStatusText={pendingStatusText}
      loading={false}
      loadingMore={false}
      threadId={threadId}
      onLoadOlder={win.loadOlder}
    />
  );
}

function replay(scenario: Scenario): void {
  const rowHeights = new Map<string, number>();
  let nextEntryId = 0;
  let turnCounter = 1;
  let activeTurnId: string | undefined = "turn-active-0";
  const activeTurnStartedAt = Date.now() - 120_000;
  let pendingStatusText: string | undefined = "Working";
  let pendingAssistantMessage: AppServerThreadMessageEntry | undefined;

  const makeEntry = (
    height: number,
    kind: "message" | "activity",
    turnId?: string,
    role?: "user" | "assistant",
  ): AppServerThreadEntry => {
    const id = `entry-${nextEntryId++}`;
    rowHeights.set(id, height);
    if (kind === "activity") {
      return {
        type: "activity",
        id,
        summary: `Tool call ${id}`,
        status: "completed",
        details: [{ id: `d-${id}`, kind: "read", label: `Read ${id}` }],
        ...(turnId ? { turn: { id: turnId, status: turnId === activeTurnId ? "in_progress" : "completed" } } : {}),
      };
    }
    return {
      type: "message",
      id,
      role: role ?? (nextEntryId % 3 === 0 ? "user" : "assistant"),
      text: `Message ${id}`,
      ...(turnId ? { turn: { id: turnId, status: turnId === activeTurnId ? "in_progress" : "completed" } } : {}),
    };
  };

  let entries: AppServerThreadEntry[] = Array.from({ length: scenario.initialCount }, (_, i) => {
    const h = [48, 160, 280, 92, 340][i % 5]!;
    return makeEntry(h, "message", `turn-init-${Math.floor(i / 2)}`);
  });

  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextFrameId++;
    frames.set(id, cb);
    return id;
  });
  const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });

  type ObserverInstance = {
    callback: ResizeObserverCallback;
    targets: Set<Element>;
  };
  const observers: ObserverInstance[] = [];
  class GeometryResizeObserver implements ResizeObserver {
    private readonly instance: ObserverInstance;
    constructor(callback: ResizeObserverCallback) {
      this.instance = { callback, targets: new Set() };
      observers.push(this.instance);
    }
    observe(target: Element): void {
      this.instance.targets.add(target);
    }
    unobserve(target: Element): void {
      this.instance.targets.delete(target);
    }
    disconnect(): void {
      this.instance.targets.clear();
      const idx = observers.indexOf(this.instance);
      if (idx >= 0) observers.splice(idx, 1);
    }
  }
  vi.stubGlobal("ResizeObserver", GeometryResizeObserver);

  const clientHeight = scenario.viewportHeight;
  let scrollTop = 0;

  const heightOfChild = (child: HTMLElement): number => {
    if (child.dataset.spacerStart !== undefined) {
      return Number.parseFloat(child.style.height) || 0;
    }
    if (child.classList.contains("transcript-list__pending-item")) {
      return 28;
    }
    const entryId = child.dataset.entryId;
    if (entryId) {
      return rowHeights.get(entryId) ?? 120;
    }
    // Work phase group or composite row: height depends on whether expanded.
    const expanded = child.querySelector(".transcript-work-phase-group[data-expanded='true']");
    if (expanded) {
      const items = expanded.querySelectorAll(".transcript-work-phase-group__content > *").length;
      return 44 + Math.max(1, items) * 52;
    }
    return 44;
  };

  const computeLayout = (scroller: HTMLElement) => {
    const content = scroller.querySelector<HTMLElement>(".transcript-list__content");
    const tops = new Map<Element, { top: number; height: number }>();
    if (!content) {
      return { contentHeight: 0, scrollHeight: PADDING_TOP + PADDING_BOTTOM, tops };
    }
    let y = PADDING_TOP;
    const children = [...content.children] as HTMLElement[];
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      const h = heightOfChild(child);
      if (i > 0) y += FLEX_GAP;
      tops.set(child, { top: y, height: h });
      if (child.firstElementChild) {
        tops.set(child.firstElementChild, { top: y, height: h });
      }
      y += h;
    }
    const contentHeight = Math.max(0, y - PADDING_TOP);
    const scrollHeight = y + PADDING_BOTTOM;
    return { contentHeight, scrollHeight, tops };
  };

  let scrollerEl: HTMLElement | null = null;
  const origGetBoundingClientRect = Element.prototype.getBoundingClientRect;
  const rectSpy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (!scrollerEl) return origGetBoundingClientRect.call(this);
    if (this === scrollerEl) {
      return new DOMRect(0, 0, 600, clientHeight);
    }
    if (scrollerEl.contains(this)) {
      const layout = computeLayout(scrollerEl);
      if (this.classList.contains("transcript-list__content")) {
        return new DOMRect(0, PADDING_TOP - scrollTop, 600, layout.contentHeight);
      }
      const direct = layout.tops.get(this);
      if (direct) {
        return new DOMRect(0, direct.top - scrollTop, 600, direct.height);
      }
      const item = this.closest(".transcript-list__item");
      const itemBox = item ? layout.tops.get(item) : undefined;
      if (itemBox) {
        return new DOMRect(0, itemBox.top - scrollTop, 600, itemBox.height);
      }
    }
    return origGetBoundingClientRect.call(this);
  });

  const maxScroll = () => {
    if (!scrollerEl) return 0;
    return Math.max(0, computeLayout(scrollerEl).scrollHeight - clientHeight);
  };
  const clampScroll = (v: number) => Math.max(0, Math.min(v, maxScroll()));

  const renderTree = () =>
    scenario.useWindow ? (
      <WindowedTranscript
        entries={entries}
        activeTurnId={activeTurnId}
        activeTurnStartedAt={activeTurnStartedAt}
        pendingAssistantMessage={pendingAssistantMessage}
        pendingStatusText={pendingStatusText}
        threadId="scroll-mbt-thread"
      />
    ) : (
      <TranscriptList
        entries={entries}
        activeTurnId={activeTurnId}
        activeTurnStartedAt={activeTurnStartedAt}
        pendingAssistantMessage={pendingAssistantMessage}
        pendingStatusText={pendingStatusText}
        loading={false}
        loadingMore={false}
        threadId="scroll-mbt-thread"
        onLoadOlder={async () => undefined}
      />
    );

  const attachScrollerProps = (el: HTMLElement) => {
    scrollerEl = el;
    Object.defineProperty(el, "clientHeight", { configurable: true, get: () => clientHeight });
    Object.defineProperty(el, "clientWidth", { configurable: true, get: () => 600 });
    Object.defineProperty(el, "scrollHeight", {
      configurable: true,
      get: () => computeLayout(el).scrollHeight,
    });
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => {
        scrollTop = clampScroll(scrollTop);
        return scrollTop;
      },
      set: (value: number) => {
        scrollTop = clampScroll(value);
      },
    });
  };

  const view = render(renderTree());
  try {
    const getScroller = () => view.container.querySelector<HTMLElement>(".transcript-list__items")!;
    attachScrollerProps(getScroller());

    const flushResize = () => {
      if (!scrollerEl) return;
      const layout = computeLayout(scrollerEl);
      const snapshot = [...observers];
      act(() => {
        for (const obs of snapshot) {
          const delivered: ResizeObserverEntry[] = [];
          for (const target of obs.targets) {
            if (!target.isConnected) continue;
            let blockSize = 0;
            if (target === scrollerEl) {
              blockSize = clientHeight;
            } else if (target.classList.contains("transcript-list__content")) {
              blockSize = layout.contentHeight;
            } else {
              blockSize = layout.tops.get(target)?.height ?? 0;
            }
            const border = [{ inlineSize: 600, blockSize }];
            delivered.push({
              target,
              contentRect: new DOMRect(0, 0, 600, blockSize),
              borderBoxSize: border,
              contentBoxSize: border,
              devicePixelContentBoxSize: border,
            } as unknown as ResizeObserverEntry);
          }
          if (delivered.length > 0) {
            obs.callback(delivered, {} as ResizeObserver);
          }
        }
      });
    };

    const flushRaf = () => {
      const pending = [...frames.entries()];
      frames.clear();
      act(() => {
        for (const [, cb] of pending) cb(16);
      });
    };

    // Initial settle at bottom.
    scrollTop = maxScroll();
    fireEvent.scroll(scrollerEl!);
    flushResize();
    flushRaf();
    flushResize();

    let expectedGlued = true;
    let readingTarget: { entryId: string; screenTop: number; scrollTop: number } | undefined;

    const captureVisibleReadingTarget = (): typeof readingTarget => {
      const scroller = getScroller();
      const scrollerTop = scroller.getBoundingClientRect().top;
      const items = [...scroller.querySelectorAll<HTMLElement>(".transcript-list__item[data-entry-id]")];
      for (const item of items) {
        const rect = item.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > scrollerTop + 20 && rect.top < scrollerTop + clientHeight - 20) {
          return {
            entryId: item.dataset.entryId!,
            screenTop: rect.top - scrollerTop,
            scrollTop: scroller.scrollTop,
          };
        }
      }
      return undefined;
    };

    const assertReadingPositionHeld = (stepLabel: string, allowScrollTopDelta = false) => {
      if (!readingTarget) return;
      const scroller = getScroller();
      const target = scroller.querySelector<HTMLElement>(
        `.transcript-list__item[data-entry-id="${readingTarget.entryId}"]`,
      );
      expect(
        target,
        `${stepLabel}: reading row ${readingTarget.entryId} was evicted or unmounted while scrolled up`,
      ).not.toBeNull();
      const actualTop = target!.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      expect(
        Math.abs(actualTop - readingTarget.screenTop),
        `${stepLabel}: reading row ${readingTarget.entryId} shifted on screen (before=${readingTarget.screenTop}, after=${actualTop}, scrollTopBefore=${readingTarget.scrollTop}, scrollTopAfter=${scroller.scrollTop})`,
      ).toBeLessThan(1.5);
      if (!allowScrollTopDelta) {
        expect(
          Math.abs(scroller.scrollTop - readingTarget.scrollTop),
          `${stepLabel}: scrollTop moved during bottom append (before=${readingTarget.scrollTop}, after=${scroller.scrollTop})`,
        ).toBeLessThan(1.5);
      }
    };

    for (const [step, cmd] of scenario.commands.entries()) {
      const scroller = getScroller();
      switch (cmd.kind) {
        case "scrollUp": {
          const max = maxScroll();
          if (max < 80) continue;
          const targetTop = Math.floor(max * cmd.fraction);
          if (max - targetTop < 40) continue;

          if (cmd.method === "wheel") {
            fireEvent.wheel(scroller, { deltaY: -40 });
          } else if (cmd.method === "overlayScrollbarDrag") {
            // macOS overlay scrollbar sits inside clientWidth (rightmost ~12px).
            fireEvent.pointerDown(scroller, { clientX: 594, clientY: 100 });
          } else {
            const child = scroller.querySelector<HTMLElement>("button, article") ?? scroller;
            fireEvent.keyDown(child, { key: "PageUp" });
          }
          scrollTop = clampScroll(targetTop);
          fireEvent.scroll(scroller);
          expectedGlued = false;
          if (cmd.settle) {
            // Let the virtual window mount and settle at the reader's new position.
            flushRaf();
            flushResize();
            flushRaf();
            flushResize();
          }
          // Re-read the reading target (must stay still from here on!).
          readingTarget = captureVisibleReadingTarget();
          break;
        }
        case "concurrentAppendAndScrollUp": {
          // Simulate an active thread growing scrollHeight (unobserved by
          // TranscriptList's ResizeObserver/snapshot yet) right as the reader
          // drags the scrollbar or presses PageUp on a child button.
          const next = makeEntry(cmd.height, "message", activeTurnId);
          entries = recordTranscriptAppend(entries, [...entries, next]);
          act(() => view.rerender(renderTree()));
          // Grow the appended row before the user's scroll event fires so
          // syncScrollState sees `resized === true` on the scroll event.
          rowHeights.set(next.id, cmd.height + 160);
          const max = maxScroll();
          if (max < 80) continue;
          const targetTop = Math.floor(max * cmd.fraction);
          if (max - targetTop < 40) continue;

          if (cmd.method === "wheel") {
            fireEvent.wheel(scroller, { deltaY: -40 });
          } else if (cmd.method === "overlayScrollbarDrag") {
            fireEvent.pointerDown(scroller, { clientX: 594, clientY: 100 });
          } else {
            const child = scroller.querySelector<HTMLElement>("button, article") ?? scroller;
            fireEvent.keyDown(child, { key: "PageUp" });
          }
          scrollTop = clampScroll(targetTop);
          fireEvent.scroll(scroller);
          expectedGlued = false;
          expect(
            scroller.scrollTop,
            `step ${step} (concurrentAppendAndScrollUp via ${cmd.method}): snapped back to bottom`,
          ).toBeLessThan(max - 10);
          flushRaf();
          flushResize();
          flushRaf();
          flushResize();
          expect(
            scroller.scrollTop,
            `step ${step} (concurrentAppendAndScrollUp via ${cmd.method}, settled): snapped back to bottom`,
          ).toBeLessThan(max - 10);
          readingTarget = captureVisibleReadingTarget();
          break;
        }
        case "appendMessage": {
          if (cmd.newTurn) {
            activeTurnId = `turn-active-${turnCounter++}`;
          }
          const next = makeEntry(cmd.height, "message", activeTurnId, cmd.role);
          const nextList = [...entries, next];
          entries = cmd.recorded ? recordTranscriptAppend(entries, nextList) : nextList;
          act(() => view.rerender(renderTree()));
          assertReadingPositionHeld(`step ${step} (appendMessage, post-render)`);
          flushResize();
          assertReadingPositionHeld(`step ${step} (appendMessage, post-RO)`);
          flushRaf();
          assertReadingPositionHeld(`step ${step} (appendMessage, post-RAF)`);
          break;
        }
        case "appendToolUpdate": {
          activeTurnId ??= `turn-active-${turnCounter++}`;
          const next = makeEntry(48, "activity", activeTurnId);
          entries = recordTranscriptAppend(entries, [...entries, next]);
          act(() => view.rerender(renderTree()));
          assertReadingPositionHeld(`step ${step} (appendToolUpdate, post-render)`);
          flushResize();
          assertReadingPositionHeld(`step ${step} (appendToolUpdate, post-RO)`);
          flushRaf();
          assertReadingPositionHeld(`step ${step} (appendToolUpdate, post-RAF)`);
          break;
        }
        case "streamPending": {
          activeTurnId ??= `turn-active-${turnCounter++}`;
          const id = pendingAssistantMessage?.id ?? `pending-${nextEntryId++}`;
          rowHeights.set(id, cmd.height);
          pendingAssistantMessage = {
            type: "message",
            id,
            role: "assistant",
            text: `${pendingAssistantMessage?.text ?? "Streaming"} chunk`,
            turn: { id: activeTurnId, status: "in_progress" },
          };
          act(() => view.rerender(renderTree()));
          assertReadingPositionHeld(`step ${step} (streamPending, post-render)`);
          flushResize();
          assertReadingPositionHeld(`step ${step} (streamPending, post-RO)`);
          break;
        }
        case "commitPending": {
          if (!pendingAssistantMessage) continue;
          const committed: AppServerThreadMessageEntry = {
            ...pendingAssistantMessage,
            id: `committed-${nextEntryId++}`,
          };
          rowHeights.set(committed.id, rowHeights.get(pendingAssistantMessage.id) ?? 120);
          pendingAssistantMessage = undefined;
          entries = recordTranscriptAppend(entries, [...entries, committed]);
          act(() => view.rerender(renderTree()));
          assertReadingPositionHeld(`step ${step} (commitPending, post-render)`);
          flushResize();
          assertReadingPositionHeld(`step ${step} (commitPending, post-RO)`);
          break;
        }
        case "togglePendingStatus": {
          pendingStatusText = pendingStatusText ? undefined : "Thinking";
          act(() => view.rerender(renderTree()));
          assertReadingPositionHeld(`step ${step} (togglePendingStatus, post-render)`);
          flushResize();
          assertReadingPositionHeld(`step ${step} (togglePendingStatus, post-RO)`);
          break;
        }
        case "completeActiveTurn": {
          if (!activeTurnId) continue;
          const finishedId = activeTurnId;
          activeTurnId = undefined;
          entries = entries.map((e) =>
            e.turn?.id === finishedId
              ? { ...e, turn: { ...e.turn, status: "completed" } }
              : e,
          );
          const beforeMax = maxScroll();
          act(() => view.rerender(renderTree()));
          const afterMax = maxScroll();
          // Only if shrinking below viewport physically clamped scrollTop may the
          // visual reading line move. Collapsing an active work-phase group above
          // readingTarget legitimately adjusts scrollTop via readingAnchor so
          // screenTop stays stationary.
          if (expectedGlued) {
            // Still glued to bottom.
          } else if (readingTarget && readingTarget.scrollTop <= Math.min(beforeMax, afterMax)) {
            assertReadingPositionHeld(`step ${step} (completeActiveTurn, post-render)`, true);
            readingTarget = { ...readingTarget, scrollTop: scroller.scrollTop };
          } else {
            readingTarget = captureVisibleReadingTarget();
          }
          break;
        }
        case "flushResizeObserver": {
          flushResize();
          assertReadingPositionHeld(`step ${step} (flushResizeObserver)`);
          break;
        }
        case "flushRaf": {
          flushRaf();
          assertReadingPositionHeld(`step ${step} (flushRaf)`);
          break;
        }
      }
    }
  } finally {
    cleanup();
    rectSpy.mockRestore();
    rafSpy.mockRestore();
    cafSpy.mockRestore();
    vi.unstubAllGlobals();
  }
}

describe("Transcript scroll stability when scrolled up during active appends", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("does not evict or shift visible rows when useTranscriptWindow exceeds limit during active appends", () => {
    replay({
      useWindow: true,
      initialCount: 42,
      viewportHeight: 320,
      commands: [
        { kind: "scrollUp", method: "wheel", fraction: 0.05, settle: true },
        { kind: "appendMessage", height: 240, newTurn: false, recorded: true, role: "assistant" },
        { kind: "appendMessage", height: 240, newTurn: false, recorded: false, role: "user" },
        { kind: "appendMessage", height: 240, newTurn: false, recorded: true, role: "assistant" },
        { kind: "appendMessage", height: 240, newTurn: false, recorded: true, role: "assistant" },
      ],
    });
  });

  it("does not jump when crossing the virtualization threshold (24 -> 25 rows) while scrolled up", () => {
    replay({
      useWindow: false,
      initialCount: 24,
      viewportHeight: 320,
      commands: [
        { kind: "scrollUp", method: "wheel", fraction: 0.1, settle: true },
        { kind: "appendMessage", height: 240, newTurn: false, recorded: true, role: "assistant" },
        { kind: "flushRaf" },
        { kind: "flushResizeObserver" },
        { kind: "appendMessage", height: 120, newTurn: false, recorded: true, role: "assistant" },
      ],
    });
  });

  it("stays scrolled up when scrolling with a macOS overlay scrollbar or focused-child PageUp during concurrent appends", () => {
    for (const method of ["overlayScrollbarDrag", "keyPageUpOnChild"] as const) {
      replay({
        useWindow: false,
        initialCount: 30,
        viewportHeight: 320,
        commands: [
          { kind: "concurrentAppendAndScrollUp", method, fraction: 0.3, height: 160 },
          { kind: "appendMessage", height: 240, newTurn: false, recorded: true, role: "assistant" },
          { kind: "flushResizeObserver" },
          { kind: "flushRaf" },
        ],
      });
    }
  });

  // Shrunk MBT counterexample (seed -1826899935): scrolling into unmeasured top
  // rows immediately followed by a bottom append before ResizeObserver delivers
  // must not unmount those unmeasured rows into estimated 88px spacers.
  it("does not shift scrollTop when an append lands before ResizeObserver measures newly mounted rows", () => {
    replay({
      useWindow: false,
      initialCount: 60,
      viewportHeight: 320,
      commands: [
        { kind: "concurrentAppendAndScrollUp", method: "wheel", fraction: 0.12, height: 320 },
        { kind: "scrollUp", method: "wheel", fraction: 0, settle: false },
        { kind: "appendMessage", height: 44, newTurn: false, recorded: true, role: "assistant" },
        { kind: "flushResizeObserver" },
        { kind: "flushRaf" },
      ],
    });
  });

  // Shrunk MBT counterexample (seed -1852606359): the first streamed chunk
  // rebuilt the transcript rows and dropped the mounted window. The new window
  // mounted a row above the reader whose measured 48px replaced its 88px
  // estimate, so the reading anchor moved scrollTop 32px. It fails at
  // streamPending; the later commands are kept as shrunk.
  it("holds scrollTop when the first streamed chunk lands after concurrent append-and-scroll steps", () => {
    replay({
      useWindow: false,
      initialCount: 30,
      viewportHeight: 320,
      commands: [
        { kind: "concurrentAppendAndScrollUp", method: "wheel", fraction: 0.12, height: 80 },
        { kind: "concurrentAppendAndScrollUp", method: "wheel", fraction: 0.06, height: 80 },
        { kind: "flushRaf" },
        { kind: "streamPending", height: 60 },
        { kind: "appendToolUpdate" },
        { kind: "scrollUp", method: "wheel", fraction: 0, settle: false },
      ],
    });
  });

  // Shrunk MBT counterexample (seed -1699226320), same cause through
  // useTranscriptWindow: after the first streamed chunk rebuilt the rows,
  // measured heights replaced estimates above the reader and moved scrollTop
  // 272px.
  it("holds scrollTop when the first streamed chunk rebuilds the windowed rows", () => {
    replay({
      useWindow: true,
      initialCount: 60,
      viewportHeight: 320,
      commands: [
        { kind: "concurrentAppendAndScrollUp", method: "wheel", fraction: 0.63, height: 320 },
        { kind: "scrollUp", method: "wheel", fraction: 0.61, settle: false },
        { kind: "streamPending", height: 60 },
      ],
    });
  });

  // Scaling audit: live appends through useTranscriptWindow + TranscriptList
  // above DEFAULT_RENDERED_TRANSCRIPT_ENTRY_LIMIT must remain O(1) per append
  // (no revisiting settled history) and keep mounted DOM nodes bounded.
  it.each([100, 200, 400])("keeps live appends above the window limit O(1) per append at n=%i", (n) => {
    let settledVisits = 0;
    let entries: AppServerThreadEntry[] = Array.from({ length: n }, (_, i) => ({
      type: "message" as const,
      role: "assistant" as const,
      text: `History ${i}`,
      get id() {
        // Track reads on entries already visible inside the initial tail window
        // (excluding the very first visible entry read by scroll snapshots).
        if (i > n - 35 && i < n - 10) settledVisits += 1;
        return `hist-${i}`;
      },
    }));
    const view = render(
      <WindowedTranscript entries={entries} threadId={`scale-${n}`} />,
    );
    try {
      settledVisits = 0;
      const appends = 30;
      for (let k = 0; k < appends; k++) {
        entries = recordTranscriptAppend(entries, [
          ...entries,
          { type: "message", id: `live-${k}`, role: "assistant", text: `Live ${k}` },
        ]);
        act(() => {
          view.rerender(<WindowedTranscript entries={entries} threadId={`scale-${n}`} />);
        });
      }
      expect(settledVisits).toBe(0);
      expect(view.container.querySelectorAll("[data-entry-id]").length).toBeLessThan(40);
    } finally {
      view.unmount();
    }
  });

  it("holds reading position across generated scroll and active-append sequences", () => {
    fc.assert(fc.property(scenarioArb, replay), {
      numRuns: 5,
    });
  });
});
