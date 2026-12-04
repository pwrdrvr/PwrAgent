import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { TranscriptList } from "../TranscriptList";
import { detachTranscriptBottomGlue } from "../transcript-scroll-fit";

type TargetKind = "panel" | "scroller" | "message";

type Command =
  | { kind: "detachJump"; targetKind: TargetKind; targetOffset: number; concurrentGrowth: number; growthAboveOldAnchor: boolean; delayed: boolean }
  | { kind: "layoutGrow"; delta: number; anchorShift: number; notifyResize: boolean }
  | { kind: "streamAppend"; delta: number }
  | { kind: "flushResizeObserver" }
  | { kind: "flushRaf" }
  | { kind: "wheelUp"; targetOffset: number }
  | { kind: "scrollToBottom" }
  | { kind: "pressEnd" }
  | { kind: "reglue" }
  | { kind: "keyboardPageUp"; distance: number; settledPercent: number }
  | { kind: "clickJump" }
  | { kind: "residualTick"; percent: number }
  | { kind: "readerInput" }
  | { kind: "viewportResize"; nextClientHeight: number; notifyResize: boolean }
  | { kind: "toggleLoading" };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("detachJump" as const),
    targetKind: fc.constantFrom<TargetKind>("panel", "scroller", "message"),
    targetOffset: fc.integer({ min: 0, max: 200 }),
    concurrentGrowth: fc.integer({ min: 0, max: 160 }),
    growthAboveOldAnchor: fc.boolean(),
    delayed: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("layoutGrow" as const),
    delta: fc.integer({ min: 8, max: 120 }),
    anchorShift: fc.integer({ min: 0, max: 80 }),
    notifyResize: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("streamAppend" as const),
    delta: fc.integer({ min: 20, max: 100 }),
  }),
  fc.constant({ kind: "flushResizeObserver" as const }),
  fc.constant({ kind: "flushRaf" as const }),
  fc.record({
    kind: fc.constant("wheelUp" as const),
    targetOffset: fc.integer({ min: 0, max: 200 }),
  }),
  fc.constant({ kind: "scrollToBottom" as const }),
  fc.constant({ kind: "pressEnd" as const }),
  fc.constant({ kind: "reglue" as const }),
  fc.record({
    kind: fc.constant("viewportResize" as const),
    nextClientHeight: fc.constantFrom(160, 200, 240, 300),
    notifyResize: fc.boolean(),
  }),
  fc.constant({ kind: "toggleLoading" as const }),
  fc.record({
    kind: fc.constant("keyboardPageUp" as const),
    distance: fc.integer({ min: 40, max: 220 }),
    settledPercent: fc.integer({ min: 0, max: 99 }),
  }),
  fc.constant({ kind: "clickJump" as const }),
  fc.record({
    kind: fc.constant("residualTick" as const),
    percent: fc.integer({ min: 1, max: 100 }),
  }),
  fc.constant({ kind: "readerInput" as const }),
);

type Scenario = {
  commands: readonly Command[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  commands: fc.array(commandArb, { minLength: 1, maxLength: 20, size: "max" }),
});

function replay(scenario: Scenario): void {
  let scrollHeight = 720;
  let clientHeight = 240;
  let scrollTop = 0;
  let reglueRequestKey = 0;
  let loading = false;
  let entryCounter = 3;
  let entries: AppServerThreadEntry[] = [
    { type: "message", id: "msg-1", role: "user", text: "First prompt" },
    { type: "message", id: "msg-2", role: "assistant", text: "Middle reply" },
    { type: "message", id: "msg-3", role: "assistant", text: "Latest reply" },
  ];
  let extraHeightBeforeMsg2 = 0;

  const maxScroll = () => Math.max(scrollHeight - clientHeight, 0);
  const clampScroll = (value: number) => Math.max(0, Math.min(value, maxScroll()));

  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  const resizeCallbacks: ResizeObserverCallback[] = [];
  const onViewportChange = vi.fn();

  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    const id = nextFrameId++;
    frames.set(id, callback);
    return id;
  });
  const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  class MockResizeObserver {
    private readonly callback: ResizeObserverCallback;
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback;
      resizeCallbacks.push(callback);
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {
      const idx = resizeCallbacks.indexOf(this.callback);
      if (idx >= 0) resizeCallbacks.splice(idx, 1);
    }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);

  const renderTree = () => (
    <section className="transcript-panel">
      <TranscriptList
        entries={loading ? [] : entries}
        loading={loading}
        loadingMore={false}
        reglueRequestKey={reglueRequestKey}
        threadId="mbt-thread"
        onLoadOlder={async () => undefined}
        onViewportChange={onViewportChange}
      />
    </section>
  );

  const view = render(renderTree());
  try {
    const panel = view.container.querySelector<HTMLElement>(".transcript-panel")!;

    const attachGeometry = (list: HTMLElement) => {
      Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
      Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
      Object.defineProperty(list, "scrollTop", {
        configurable: true,
        get: () => scrollTop,
        set: (value: number) => {
          scrollTop = clampScroll(value);
        },
      });
      list.getBoundingClientRect = () => new DOMRect(0, 0, 600, clientHeight);
      const items = [...list.querySelectorAll<HTMLElement>(".transcript-list__item")];
      items.forEach((item, index) => {
        const box = item.firstElementChild as HTMLElement | null;
        if (!box) return;
        box.getBoundingClientRect = () => {
          const baseTop = index * 120 + (index >= 1 ? extraHeightBeforeMsg2 : 0);
          return new DOMRect(0, baseTop - scrollTop, 600, 100);
        };
      });
    };

    const getList = () => view.container.querySelector<HTMLElement>(".transcript-list__items");

    let list = getList()!;
    attachGeometry(list);
    scrollTop = maxScroll();
    fireEvent.scroll(list);

    let expectedGlued = true;
    let pendingDelayedJumpTop: number | undefined;
    let lastKnownScrollTop = scrollTop;
    let geometryUnobserved = false;
    // An explicit request for the latest message holds the bottom until the
    // reader's next input, or until two frames pass without a re-pin.
    // Chromium does not cancel a keyboard smooth scroll when scrollTop is
    // assigned: it shifts the animation by the jump and keeps delivering the
    // gesture's remaining upward movement afterwards, once per frame.
    let heldAtLatest = false;
    let holdQuietFrames = 0;
    let repinnedSinceFrame = false;
    const holdLatest = () => {
      heldAtLatest = true;
      holdQuietFrames = 0;
      repinnedSinceFrame = false;
    };
    let gestureResidual = 0;
    const jumpButton = () =>
      view.container.querySelector<HTMLElement>("button[aria-label='Jump to latest message']");

    const flushRaf = () => {
      if (heldAtLatest) {
        holdQuietFrames = repinnedSinceFrame ? 0 : holdQuietFrames + 1;
        repinnedSinceFrame = false;
        if (holdQuietFrames >= 2) heldAtLatest = false;
      }
      const pending = [...frames.entries()];
      frames.clear();
      act(() => {
        for (const [, callback] of pending) {
          callback(0);
        }
      });
    };

    const flushResize = () => {
      const callbacks = [...resizeCallbacks];
      act(() => {
        for (const callback of callbacks) {
          callback([], {} as ResizeObserver);
        }
      });
      geometryUnobserved = false;
    };

    const pickTarget = (kind: TargetKind): Element => {
      if (kind === "panel") return panel;
      const liveList = getList();
      if (!liveList || kind === "scroller") return liveList ?? panel;
      return liveList.querySelector("[data-entry-id]") ?? liveList;
    };

    const completeDelayedJump = () => {
      if (pendingDelayedJumpTop === undefined) return;
      const liveList = getList();
      if (!liveList) {
        pendingDelayedJumpTop = undefined;
        return;
      }
      const target = clampScroll(pendingDelayedJumpTop);
      pendingDelayedJumpTop = undefined;
      scrollTop = target;
      fireEvent.scroll(liveList);
      lastKnownScrollTop = scrollTop;
    };

    for (const [step, cmd] of scenario.commands.entries()) {
      if (loading && cmd.kind !== "toggleLoading") {
        continue;
      }
      list = getList()!;

      switch (cmd.kind) {
        case "toggleLoading": {
          pendingDelayedJumpTop = undefined;
          loading = !loading;
          view.rerender(renderTree());
          if (!loading) {
            list = getList()!;
            attachGeometry(list);
            // Reloading from empty state restores the saved viewport for this threadId.
            // If previously glued, TranscriptList scrolls to bottom; otherwise it restores scrollTop.
            if (expectedGlued) {
              scrollTop = maxScroll();
            }
            // The list measured itself before this geometry was attached, so
            // its next scroll event sees a resize.
            geometryUnobserved = true;
            lastKnownScrollTop = scrollTop;
          }
          break;
        }
        case "detachJump": {
          const upperBound = Math.max(0, maxScroll() - 20);
          const targetTop = Math.min(cmd.targetOffset, upperBound);
          if (targetTop >= maxScroll() - 2) {
            continue;
          }
          detachTranscriptBottomGlue(pickTarget(cmd.targetKind));
          expectedGlued = false;
          heldAtLatest = false;
          expect(frames.size, `step ${step}: detachJump cancelled RAF`).toBe(0);

          if (cmd.delayed) {
            if (cmd.concurrentGrowth > 0) {
              scrollHeight += cmd.concurrentGrowth;
              if (cmd.growthAboveOldAnchor) {
                extraHeightBeforeMsg2 += cmd.concurrentGrowth;
              }
            }
            pendingDelayedJumpTop = targetTop;
          } else {
            if (cmd.concurrentGrowth > 0) {
              scrollHeight += cmd.concurrentGrowth;
              if (cmd.growthAboveOldAnchor) {
                extraHeightBeforeMsg2 += cmd.concurrentGrowth;
              }
            }
            scrollTop = clampScroll(targetTop);
            fireEvent.scroll(list);
            lastKnownScrollTop = scrollTop;
            expect(scrollTop, `step ${step}: detachJump stayed at target`).toBe(targetTop);
          }
          break;
        }
        case "layoutGrow": {
          scrollHeight += cmd.delta;
          geometryUnobserved = true;
          if (cmd.anchorShift > 0) {
            scrollTop = clampScroll(scrollTop - Math.min(cmd.anchorShift, cmd.delta));
            fireEvent.scroll(list);
            geometryUnobserved = false;
          }
          if (cmd.notifyResize) {
            flushResize();
          }
          if (expectedGlued && !geometryUnobserved) {
            expect(scrollTop, `step ${step}: glued stays pinned on layoutGrow`).toBe(maxScroll());
          }
          if (!expectedGlued) {
            expect(scrollTop, `step ${step}: unglued never snaps to bottom on layoutGrow`)
              .not.toBe(maxScroll());
          }
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "streamAppend": {
          entryCounter += 1;
          entries = [
            ...entries,
            {
              type: "message",
              id: `msg-${entryCounter}`,
              role: "assistant",
              text: `Streamed reply ${entryCounter}`,
            },
          ];
          scrollHeight += cmd.delta;
          geometryUnobserved = false;
          view.rerender(renderTree());
          attachGeometry(list);
          if (expectedGlued) {
            expect(scrollTop, `step ${step}: glued follows streamAppend`).toBe(maxScroll());
          } else {
            expect(scrollTop, `step ${step}: unglued ignores streamAppend`).toBe(lastKnownScrollTop);
          }
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "flushResizeObserver": {
          flushResize();
          if (expectedGlued) {
            expect(scrollTop, `step ${step}: glued stays pinned on RO`).toBe(maxScroll());
          }
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "flushRaf": {
          flushRaf();
          completeDelayedJump();
          if (expectedGlued && !geometryUnobserved) {
            expect(scrollTop, `step ${step}: glued stays pinned on RAF`).toBe(maxScroll());
          } else if (!expectedGlued && pendingDelayedJumpTop === undefined) {
            expect(scrollTop, `step ${step}: unglued stays away from bottom on RAF`)
              .toBe(lastKnownScrollTop);
          }
          break;
        }
        case "wheelUp": {
          const upperBound = Math.max(0, maxScroll() - 20);
          const targetTop = Math.min(cmd.targetOffset, upperBound);
          if (targetTop >= maxScroll() - 2) {
            continue;
          }
          pendingDelayedJumpTop = undefined;
          fireEvent.wheel(list, { deltaY: -10 });
          expectedGlued = false;
          heldAtLatest = false;
          expect(frames.size, `step ${step}: wheelUp cancelled RAF`).toBe(0);
          scrollTop = targetTop;
          fireEvent.scroll(list);
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "scrollToBottom": {
          pendingDelayedJumpTop = undefined;
          flushResize();
          if (scrollTop < maxScroll()) {
            scrollTop = maxScroll();
            fireEvent.scroll(list);
            expectedGlued = true;
          }
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "pressEnd": {
          pendingDelayedJumpTop = undefined;
          fireEvent.keyDown(list, { key: "End" });
          expectedGlued = true;
          holdLatest();
          geometryUnobserved = false;
          expect(scrollTop, `step ${step}: End scrolls to bottom`).toBe(maxScroll());
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "reglue": {
          pendingDelayedJumpTop = undefined;
          reglueRequestKey += 1;
          view.rerender(renderTree());
          expectedGlued = true;
          holdLatest();
          geometryUnobserved = false;
          expect(scrollTop, `step ${step}: reglue scrolls to bottom`).toBe(maxScroll());
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "keyboardPageUp": {
          pendingDelayedJumpTop = undefined;
          fireEvent.keyDown(list, { key: "PageUp" });
          expectedGlued = false;
          heldAtLatest = false;
          const moved = Math.min(
            Math.floor(cmd.distance * cmd.settledPercent / 100),
            scrollTop,
          );
          gestureResidual += cmd.distance - moved;
          if (moved > 0) {
            scrollTop -= moved;
            fireEvent.scroll(list);
          }
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "clickJump": {
          const button = jumpButton();
          if (!button) {
            continue;
          }
          pendingDelayedJumpTop = undefined;
          fireEvent.pointerDown(button);
          fireEvent.click(button);
          expectedGlued = true;
          holdLatest();
          geometryUnobserved = false;
          expect(scrollTop, `step ${step}: jump reaches the bottom`).toBe(maxScroll());
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "residualTick": {
          if (gestureResidual <= 0) {
            continue;
          }
          // Browser-delivered remainder of an earlier gesture: no input event.
          const delta = Math.max(1, Math.ceil(gestureResidual * cmd.percent / 100));
          gestureResidual -= delta;
          const before = scrollTop;
          scrollTop = clampScroll(scrollTop - delta);
          if (scrollTop === before) {
            continue;
          }
          // Judge from the position the browser moved to, not from what the
          // scroll handler left behind.
          const residualTop = scrollTop;
          fireEvent.scroll(list);
          if (heldAtLatest) {
            repinnedSinceFrame = true;
            expect(scrollTop, `step ${step}: a held jump stays at the bottom`).toBe(maxScroll());
            expect(jumpButton(), `step ${step}: a held jump hides Jump to latest`).toBeNull();
          } else if (!geometryUnobserved) {
            expect(scrollTop, `step ${step}: an unheld transcript keeps the residual scroll`)
              .toBe(residualTop);
            if (expectedGlued) {
              // Unrequested upward movement releases ordinary glue once it
              // leaves the bottom-rounding band.
              expectedGlued = maxScroll() - residualTop <= 1;
            }
          }
          geometryUnobserved = false;
          lastKnownScrollTop = scrollTop;
          break;
        }
        case "readerInput": {
          // A keystroke outside the transcript ends the hold, not the glue.
          fireEvent.keyDown(panel, { key: "Shift" });
          heldAtLatest = false;
          break;
        }
        case "viewportResize": {
          const prevScrollTop = scrollTop;
          clientHeight = cmd.nextClientHeight;
          geometryUnobserved = true;
          const clamped = clampScroll(scrollTop);
          if (clamped !== prevScrollTop) {
            scrollTop = clamped;
            fireEvent.scroll(list);
            geometryUnobserved = false;
          }
          if (cmd.notifyResize) {
            flushResize();
          }
          if (expectedGlued && !geometryUnobserved) {
            expect(scrollTop, `step ${step}: glued stays at bottom on viewportResize`).toBe(maxScroll());
          }
          lastKnownScrollTop = scrollTop;
          break;
        }
      }
    }

    if (loading) {
      loading = false;
      view.rerender(renderTree());
      list = getList()!;
      attachGeometry(list);
    }

    completeDelayedJump();
    flushRaf();
    flushResize();

    if (expectedGlued) {
      expect(scrollTop, "final: glued at bottom").toBe(maxScroll());
    }

    view.unmount();
    expect(onViewportChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ isGluedToBottom: expectedGlued }),
    );
  } finally {
    cleanup();
    rafSpy.mockRestore();
    cafSpy.mockRestore();
    vi.unstubAllGlobals();
  }
}

describe("TranscriptList bottom-glue state machine model", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("keeps a programmatic jump unglued when content grows and ResizeObserver/RAF flush in the same turn", () => {
    replay({
      commands: [
        { kind: "detachJump", targetKind: "message", targetOffset: 40, concurrentGrowth: 120, growthAboveOldAnchor: false, delayed: false },
        { kind: "flushResizeObserver" },
        { kind: "flushRaf" },
        { kind: "streamAppend", delta: 60 },
      ],
    });
  });

  it("keeps a delayed smooth programmatic jump unglued across intervening layout growth and RAF flush", () => {
    replay({
      commands: [
        { kind: "detachJump", targetKind: "panel", targetOffset: 60, concurrentGrowth: 80, growthAboveOldAnchor: false, delayed: true },
        { kind: "layoutGrow", delta: 40, anchorShift: 0, notifyResize: true },
        { kind: "flushRaf" },
        { kind: "streamAppend", delta: 50 },
      ],
    });
  });

  // Shrunk MBT counterexample: a second jump upward while content above the
  // previous reading anchor grows must not let the stale anchor shift scrollTop.
  it("clears the previous reading anchor before an upward programmatic jump with concurrent growth", () => {
    replay({
      commands: [
        { kind: "detachJump", targetKind: "panel", targetOffset: 69, concurrentGrowth: 0, growthAboveOldAnchor: false, delayed: false },
        { kind: "detachJump", targetKind: "panel", targetOffset: 0, concurrentGrowth: 1, growthAboveOldAnchor: true, delayed: false },
        { kind: "reglue" },
      ],
    });
  });

  // Shrunk MBT counterexample: detaching bottom-glue before a scroll event
  // arrives must update savedViewportsRef so reloading/unmounting keeps it unglued.
  it("persists detached bottom-glue in savedViewports across a loading transition before scroll fires", () => {
    replay({
      commands: [
        { kind: "detachJump", targetKind: "panel", targetOffset: 0, concurrentGrowth: 0, growthAboveOldAnchor: false, delayed: true },
        { kind: "toggleLoading" },
        { kind: "scrollToBottom" },
      ],
    });
  });

  // CI run 47246130850: PageUp, then Jump to latest before the keyboard
  // animation finished. The animation's last upward ticks arrived after the
  // jump and released the glue, leaving the button up near the bottom.
  it("keeps Jump to latest held when an earlier keyboard scroll finishes after the jump", () => {
    replay({
      commands: [
        { kind: "keyboardPageUp", distance: 200, settledPercent: 90 },
        { kind: "clickJump" },
        { kind: "residualTick", percent: 100 },
        { kind: "flushRaf" },
        { kind: "streamAppend", delta: 60 },
      ],
    });
  });

  // Shrunk MBT counterexample: a reglue after sending holds the bottom the
  // same way, even against a 1px remainder of the earlier keyboard scroll.
  it("keeps a reglue held when an earlier keyboard scroll finishes after it", () => {
    replay({
      commands: [
        { kind: "keyboardPageUp", distance: 40, settledPercent: 0 },
        { kind: "reglue" },
        { kind: "residualTick", percent: 1 },
      ],
    });
  });

  // Scrolls that arrive without DOM input (assistive technology, for one)
  // must take effect once the jump has settled or the reader has acted.
  it.each([
    ["two quiet frames", { kind: "flushRaf" as const }, { kind: "flushRaf" as const }],
    ["reader input", { kind: "readerInput" as const }, { kind: "flushResizeObserver" as const }],
  ])("ends the jump hold after %s", (_label, first, second) => {
    replay({
      commands: [
        { kind: "keyboardPageUp", distance: 200, settledPercent: 50 },
        { kind: "clickJump" },
        first,
        second,
        { kind: "residualTick", percent: 100 },
        { kind: "streamAppend", delta: 60 },
      ],
    });
  });

  it("matches the bottom-glue oracle across generated scroll, resize, detach, and stream sequences", () => {
    fc.assert(fc.property(scenarioArb, replay), {
      numRuns: 5,
    });
  });
});
