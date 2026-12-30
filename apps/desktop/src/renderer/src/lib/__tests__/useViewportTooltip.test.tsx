import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOVER_TRANSITION_GRACE_MS } from "../useHoverTransitionGrace";
import {
  TOOLTIP_BOUNDS_HEIGHT_PROPERTY,
  TOOLTIP_HOVER_DELAY_MS,
  useViewportTooltip,
} from "../useViewportTooltip";
import { anchorRectsMatch, observeTooltipAnchor } from "../observe-tooltip-anchor";
import {
  beginNativeDragInteraction,
  endNativeDragInteraction,
} from "../native-drag-interaction";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  // jsdom has no Web Animations API; only a test that stubbed one leaves this
  // behind, and it must not reach the next one.
  Reflect.deleteProperty(HTMLElement.prototype, "getAnimations");
  stubbedAnimations.length = 0;
});

/** An enterable card whose owner never closes it on leave, as a pinned one. */
function PinnedCardFixture() {
  const tooltip = useViewportTooltip({
    className: "pinned-card",
    interactive: { onPointerEnter: () => {}, onPointerLeave: () => {} },
  });
  return (
    <div data-testid="lane">
      <button type="button" onClick={(event) => tooltip.show(event.currentTarget, "Stack")}>
        Stack
      </button>
      {tooltip.tooltipNode}
    </div>
  );
}

/** An enterable card with a menu it opened beside itself, as the thread card's ⋮. */
function CardWithMenuFixture() {
  const menu = useRef<HTMLDivElement>(null);
  const tooltip = useViewportTooltip({
    className: "menu-card",
    interactive: {
      onPointerEnter: () => {},
      onPointerLeave: () => {},
      getNestedSurface: () => menu.current,
    },
  });
  return (
    <div>
      <div data-testid="lane">
        <button type="button" onClick={(event) => tooltip.show(event.currentTarget, "Thread card")}>
          Row
        </button>
      </div>
      <div ref={menu} role="menu">
        <button type="button" role="menuitem">Rename Thread</button>
      </div>
      {tooltip.tooltipNode}
    </div>
  );
}

function TooltipFixture() {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });

  return (
    <div>
      <div data-testid="sidebar-scroll-region">
        <button
          type="button"
          onMouseEnter={(event) =>
            tooltip.show(event.currentTarget, "Branch details")
          }
        >
          agent/keep-tooltip-open
        </button>
      </div>
      <div data-testid="transcript-scroll-region" />
      {tooltip.tooltipNode}
    </div>
  );
}

function DelayedTooltipFixture() {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });

  return (
    <div>
      <div data-testid="sidebar-scroll-region">
        <button
          type="button"
          aria-describedby={tooltip.visible ? tooltip.tooltipId : undefined}
          onMouseEnter={(event) =>
            tooltip.showAfterDelay(event.currentTarget, "Branch details")
          }
          onMouseLeave={tooltip.hide}
        >
          agent/delay-tooltip
        </button>
      </div>
      {tooltip.tooltipNode}
    </div>
  );
}

function HorizontallyBoundedTooltipFixture() {
  const tooltip = useViewportTooltip({
    className: "viewport-tooltip",
    getHorizontalBounds: (target) => {
      const bounds = target.closest<HTMLElement>("[data-tooltip-bounds]");
      if (!bounds) {
        return undefined;
      }
      const { left, right } = bounds.getBoundingClientRect();
      return { left, right };
    },
  });

  return (
    <div data-tooltip-bounds>
      <button
        type="button"
        onMouseEnter={(event) =>
          tooltip.show(event.currentTarget, "Thread options")
        }
      >
        Thread options
      </button>
      {tooltip.tooltipNode}
    </div>
  );
}

function BesideTooltipFixture(props: { content?: string; useTargetAnchor?: boolean; bridge?: boolean }) {
  const tooltip = useViewportTooltip({
    className: "pr-status-card",
    placement: "beside",
    getAnchorRect: props.useTargetAnchor ? undefined : (target) =>
      target.parentElement!.getBoundingClientRect(),
    interactive: props.bridge
      ? { bridge: true, onPointerEnter: () => {}, onPointerLeave: () => {} }
      : undefined,
  });
  const update = tooltip.update;
  useEffect(() => {
    update(props.content ?? "Row details");
  }, [props.content, update]);
  return (
    <div data-testid="list-anchor" data-anchor-top={160}>
      <button onFocus={(event) => tooltip.show(event.currentTarget, props.content ?? "Row details")}>
        Row
      </button>
      {tooltip.tooltipNode}
    </div>
  );
}

function AnchorLifecycleFixture(props: {
  anchorKey?: string;
  anchorLabel?: string;
  anchorStatus?: string;
  anchorTop?: number;
  showAnchor?: boolean;
  tooltipContent?: string;
  unrelatedLabel?: string;
}) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const tooltipContent = props.tooltipContent ?? "Branch details";
  const updateTooltip = tooltip.update;

  useEffect(() => {
    updateTooltip(tooltipContent);
  }, [tooltipContent, updateTooltip]);

  return (
    <div>
      <div data-testid="anchor-layout" data-anchor-top={props.anchorTop ?? 80}>
        {props.showAnchor === false ? null : (
          <button
            key={props.anchorKey ?? "anchor"}
            aria-label={`Branch status: ${props.anchorStatus ?? "pending"}`}
            className={`branch-status--${props.anchorStatus ?? "pending"}`}
            type="button"
            onMouseEnter={(event) =>
              tooltip.show(event.currentTarget, tooltipContent)
            }
            onMouseLeave={tooltip.hide}
          >
            {props.anchorLabel ?? "agent/lifecycle-tooltip"}
          </button>
        )}
      </div>
      <div data-testid="unrelated-update">{props.unrelatedLabel ?? "Idle"}</div>
      {tooltip.tooltipNode}
    </div>
  );
}

/** Anchor fixed in place, bounding surface moved by `boundsLeft`. */
function BoundedAnchorFixture(props: { boundsLeft: number }) {
  const tooltip = useViewportTooltip({
    className: "viewport-tooltip",
    getHorizontalBounds: (target) => {
      const bounds = target.closest<HTMLElement>("[data-tooltip-bounds]");
      if (!bounds) {
        return undefined;
      }
      const { left, right } = bounds.getBoundingClientRect();
      return { left, right };
    },
  });

  return (
    <div
      data-anchor-top={80}
      data-bounds-left={props.boundsLeft}
      data-tooltip-bounds
    >
      <button
        type="button"
        onMouseEnter={(event) =>
          tooltip.show(event.currentTarget, "Branch details")
        }
      >
        agent/bounded-tooltip
      </button>
      {tooltip.tooltipNode}
    </div>
  );
}

function rectangle(rect: Partial<DOMRect>): DOMRect {
  const x = rect.x ?? rect.left ?? 0;
  const y = rect.y ?? rect.top ?? 0;
  const width = rect.width ?? 0;
  const height = rect.height ?? 0;
  return {
    bottom: rect.bottom ?? y + height,
    height,
    left: rect.left ?? x,
    right: rect.right ?? x + width,
    top: rect.top ?? y,
    width,
    x,
    y,
    toJSON: () => undefined,
  };
}

/** Anchor rectangles driven by the fixture's `data-anchor-top`. */
function mockAnchorRectangleFromLayout(): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function getBoundingClientRect(this: HTMLElement) {
      if (this.getAttribute("role") === "tooltip") {
        return rectangle({ width: 240, height: 40 });
      }
      if (this.tagName === "BUTTON") {
        const top = Number(
          this.closest("[data-anchor-top]")?.getAttribute("data-anchor-top"),
        );
        return rectangle({ left: 20, top, width: 160, height: 26 });
      }
      return rectangle({});
    },
  );
  vi.stubGlobal("innerWidth", 1200);
  vi.stubGlobal("innerHeight", 800);
}

type StubbedAnimation = {
  /** Stop reporting as running, without resolving `finished` yet. */
  stop: () => void;
  /** Resolve `finished`, releasing the settle callback. */
  settle: () => void;
  /** Both, in the order a real animation ends. */
  finish: () => void;
};

/**
 * A running animation on the anchor's ancestor, in the shape
 * `Element.getAnimations` returns for a CSS animation. jsdom implements no Web
 * Animations API, so the hook sees nothing unless a test says so.
 *
 * `keyframes` decides whether the hook should treat it as motion at all, and
 * `pseudoElement` whether it can move the anchor's box.
 */
const stubbedAnimations: unknown[] = [];

function stubAncestorAnimation(options?: {
  activeDuration?: number;
  keyframes?: Record<string, unknown>[];
  pseudoElement?: string | null;
}): StubbedAnimation {
  let settle = (): void => undefined;
  const finished = new Promise<void>((resolve) => {
    settle = resolve;
  });
  let playState = "running";
  stubbedAnimations.push({
    effect: {
      getComputedTiming: () => ({ activeDuration: options?.activeDuration ?? 220 }),
      getKeyframes: () =>
        options?.keyframes ?? [{ offset: 0, transform: "translateX(12px)" }],
      pseudoElement: options?.pseudoElement ?? null,
    },
    finished,
    get playState() {
      return playState;
    },
  });
  Object.defineProperty(HTMLElement.prototype, "getAnimations", {
    configurable: true,
    value: function getAnimations(this: HTMLElement) {
      return this.hasAttribute("data-anchor-top") ? [...stubbedAnimations] : [];
    },
  });
  const stop = (): void => {
    playState = "finished";
  };
  return {
    stop,
    settle,
    finish: () => {
      stop();
      settle();
    },
  };
}

describe("useViewportTooltip", () => {
  it("closes a pinned card once the grace ends after the pointer leaves it, if its anchor moved while held", () => {
    vi.useFakeTimers();
    render(<PinnedCardFixture />);
    fireEvent.click(screen.getByRole("button", { name: "Stack" }));
    const card = screen.getByRole("tooltip");
    fireEvent.mouseEnter(card);
    fireEvent.scroll(screen.getByTestId("lane"));
    expect(screen.getByRole("tooltip")).toBe(card);

    fireEvent.mouseLeave(card);
    act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS - 1));
    expect(screen.getByRole("tooltip")).toBe(card);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  // Found in review: focus in the thread card's ⋮ menu, outside the card, did
  // not hold it, so the list moving under it closed the card and its menu.
  it("holds a card while focus is in the menu it opened beside itself", () => {
    render(<CardWithMenuFixture />);
    fireEvent.click(screen.getByRole("button", { name: "Row" }));
    const card = screen.getByRole("tooltip");
    const item = screen.getByRole("menuitem", { name: "Rename Thread" });
    fireEvent.mouseOver(item);
    act(() => item.focus());
    fireEvent.scroll(screen.getByTestId("lane"));
    expect(screen.getByRole("tooltip")).toBe(card);
  });

  it("lets the list close a card whose menu does not hold focus", () => {
    render(<CardWithMenuFixture />);
    fireEvent.click(screen.getByRole("button", { name: "Row" }));
    fireEvent.mouseOver(screen.getByRole("menuitem", { name: "Rename Thread" }));
    fireEvent.scroll(screen.getByTestId("lane"));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("keeps a pinned card the pointer leaves when its anchor never moved", () => {
    vi.useFakeTimers();
    render(<PinnedCardFixture />);
    fireEvent.click(screen.getByRole("button", { name: "Stack" }));
    const card = screen.getByRole("tooltip");
    fireEvent.mouseEnter(card);
    fireEvent.mouseLeave(card);
    act(() => vi.advanceTimersByTime(HOVER_TRANSITION_GRACE_MS * 2));
    expect(screen.getByRole("tooltip")).toBe(card);
  });

  it.each(["pointer", "focus"] as const)(
    "reads a trigger held by %s once per scroll and follows it while visible",
    (heldBy) => {
      mockAnchorRectangleFromLayout();
      render(<PinnedCardFixture />);
      const anchor = screen.getByRole("button", { name: "Stack" });
      const lane = screen.getByTestId("lane");
      lane.style.overflowY = "hidden";
      let anchorTop = 80;
      let laneBottom = 200;
      const readAnchor = vi.fn(() =>
        rectangle({ left: 20, top: anchorTop, width: 160, height: 26 }),
      );
      anchor.getBoundingClientRect = readAnchor;
      lane.getBoundingClientRect = () => rectangle({ width: 300, height: laneBottom });
      fireEvent.click(anchor);
      if (heldBy === "focus") {
        act(() => anchor.focus());
      } else {
        fireEvent.mouseMove(anchor, { clientX: 50, clientY: 95 });
      }
      const card = screen.getByRole("tooltip");
      const initialTop = Number.parseFloat(card.style.top);

      readAnchor.mockClear();
      fireEvent.scroll(lane);
      expect(readAnchor).toHaveBeenCalledTimes(1);
      expect(card.style.top).toBe(`${initialTop}px`);

      readAnchor.mockClear();
      anchorTop += 4;
      fireEvent.scroll(lane);
      expect(readAnchor).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("tooltip")).toBe(card);
      expect(card.style.top).toBe(`${initialTop + 4}px`);

      readAnchor.mockClear();
      laneBottom = anchorTop;
      fireEvent.scroll(lane);
      expect(readAnchor).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    },
  );

  it("keeps a tooltip open when an unrelated pane scrolls", () => {
    render(<TooltipFixture />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");

    fireEvent.scroll(screen.getByTestId("transcript-scroll-region"));

    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");
  });

  it("closes a tooltip when the scroll moves its anchor", () => {
    render(<TooltipFixture />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    fireEvent.scroll(screen.getByTestId("sidebar-scroll-region"));

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("cancels a pending tooltip when the window loses focus", () => {
    vi.useFakeTimers();
    render(<DelayedTooltipFixture />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    fireEvent.blur(window);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  // A row's delayed card started under a sidebar drag crashed the whole
  // sidebar: the drag subscription's hide cleared the anchor it then observed.
  it("starts no delayed tooltip during a sidebar drag", () => {
    vi.useFakeTimers();
    render(<DelayedTooltipFixture />);

    try {
      act(() => beginNativeDragInteraction());
      fireEvent.mouseEnter(screen.getByRole("button"));
      act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    } finally {
      act(() => endNativeDragInteraction());
    }

    fireEvent.mouseLeave(screen.getByRole("button"));
    fireEvent.mouseEnter(screen.getByRole("button"));
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");
  });

  it("shows a delayed tooltip when its accessibility relationship is added", async () => {
    vi.useFakeTimers();
    render(<DelayedTooltipFixture />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    await act(async () => {
      vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS);
      await Promise.resolve();
    });

    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");
    expect(screen.getByRole("button")).toHaveAttribute(
      "aria-describedby",
      screen.getByRole("tooltip").id,
    );
  });

  it("cancels a pending tooltip when scrolling moves its anchor", () => {
    vi.useFakeTimers();
    render(<DelayedTooltipFixture />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    fireEvent.scroll(screen.getByTestId("sidebar-scroll-region"));
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS));

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("keeps a portal tooltip within a local horizontal boundary", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function getBoundingClientRect(this: HTMLElement) {
        if (this.hasAttribute("data-tooltip-bounds")) {
          return rectangle({ left: 408, right: 708, top: 400, height: 400 });
        }
        if (this.getAttribute("role") === "tooltip") {
          return rectangle({ width: 100, height: 40 });
        }
        if (this.tagName === "BUTTON") {
          return rectangle({ left: 408, top: 600, width: 28, height: 26 });
        }
        return rectangle({});
      },
    );
    vi.stubGlobal("innerWidth", 1200);
    vi.stubGlobal("innerHeight", 800);

    render(<HorizontallyBoundedTooltipFixture />);

    fireEvent.mouseEnter(screen.getByRole("button"));

    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveStyle({ left: "408px" });
    });
  });

  it("closes a tooltip when a refresh removes its anchor", async () => {
    const { rerender } = render(<AnchorLifecycleFixture />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");

    rerender(<AnchorLifecycleFixture showAnchor={false} />);

    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
  });

  it("closes a tooltip when React replaces its anchor", async () => {
    const { rerender } = render(<AnchorLifecycleFixture anchorKey="first" />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    rerender(<AnchorLifecycleFixture anchorKey="second" />);

    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
  });

  it("closes a tooltip when its connected anchor moves", async () => {
    mockAnchorRectangleFromLayout();
    const { rerender } = render(<AnchorLifecycleFixture anchorTop={80} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    rerender(<AnchorLifecycleFixture anchorTop={180} />);

    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
  });

  it("keeps a tooltip open while an animation moves its anchor", async () => {
    // The context rail's panel plays a 220ms `translateX(12px) -> 0` on mount,
    // so a tooltip opened during it measured coordinates the anchor was about
    // to leave. Every later mutation read that as a move and tore the portal
    // down mid-assertion — the `context-rail-linked-directory-tooltips` flake.
    mockAnchorRectangleFromLayout();
    stubAncestorAnimation();
    const { rerender } = render(<AnchorLifecycleFixture anchorTop={80} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    rerender(<AnchorLifecycleFixture anchorTop={180} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");
  });

  it("re-anchors a tooltip when the animation that moved it finishes", async () => {
    mockAnchorRectangleFromLayout();
    const animation = stubAncestorAnimation();
    const { rerender } = render(<AnchorLifecycleFixture anchorTop={80} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    // Placed against the anchor's position at the moment it opened.
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveStyle({ top: "30px" });
    });

    rerender(<AnchorLifecycleFixture anchorTop={180} />);
    await act(async () => {
      animation.finish();
      await Promise.resolve();
    });

    // Settled geometry, not the position it was opened at.
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveStyle({ top: "130px" });
    });
  });

  it("closes a tooltip that moves once its animation has finished", async () => {
    // Re-baselining must not leave an anchor permanently undismissable: after
    // the motion stops, an ordinary relocation closes the tooltip as before.
    mockAnchorRectangleFromLayout();
    const animation = stubAncestorAnimation();
    const { rerender } = render(<AnchorLifecycleFixture anchorTop={80} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    await act(async () => {
      animation.finish();
      await Promise.resolve();
    });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    rerender(<AnchorLifecycleFixture anchorTop={280} />);

    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
  });

  it("closes a tooltip when only paint properties are animating", async () => {
    // `.pr-chip` transitions `background`/`border-color` on hover and is itself
    // a tooltip anchor, so a repaint must not suspend the dismissal rule.
    mockAnchorRectangleFromLayout();
    stubAncestorAnimation({
      keyframes: [{ backgroundColor: "red", offset: 0, opacity: 0 }],
    });
    const { rerender } = render(<AnchorLifecycleFixture anchorTop={80} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    rerender(<AnchorLifecycleFixture anchorTop={180} />);

    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
  });

  it("closes a tooltip when the animation is on a pseudo-element", async () => {
    // app.css transitions eleven `::before`/`::after` rules. A pseudo-element
    // lays out nothing beneath its host, so none of them move an anchor.
    mockAnchorRectangleFromLayout();
    stubAncestorAnimation({ pseudoElement: "::after" });
    const { rerender } = render(<AnchorLifecycleFixture anchorTop={80} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    rerender(<AnchorLifecycleFixture anchorTop={180} />);

    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
  });

  it("closes a tooltip when the anchor is endlessly animating", async () => {
    // Six `infinite` animations run in app.css. One never resolves `finished`,
    // so treating it as motion would disable dismissal for the tooltip's life.
    mockAnchorRectangleFromLayout();
    stubAncestorAnimation({ activeDuration: Number.POSITIVE_INFINITY });
    const { rerender } = render(<AnchorLifecycleFixture anchorTop={80} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    rerender(<AnchorLifecycleFixture anchorTop={180} />);

    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
  });

  it("keeps a tooltip open between the animation ending and the re-anchor", async () => {
    // The gap `anchorSettlingRef` exists for: `playState` flips to finished
    // while a mutation callback is still queued, so the live animation check
    // reports nothing and the baseline is still the in-flight rectangle.
    mockAnchorRectangleFromLayout();
    const animation = stubAncestorAnimation();
    const { rerender } = render(<AnchorLifecycleFixture anchorTop={80} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    animation.stop();
    rerender(<AnchorLifecycleFixture anchorTop={180} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");

    await act(async () => {
      animation.settle();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveStyle({ top: "130px" });
    });
  });

  it("re-measures horizontal bounds when the animation finishes", async () => {
    // The bounds come from `getHorizontalBounds` at the same instant as the
    // anchor rectangle, so they are measured off the same moving layout and go
    // stale for exactly as long. `Composer.tsx` is the caller that supplies
    // them, and they drive both the clamp and the tooltip's max width.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function getBoundingClientRect(this: HTMLElement) {
        if (this.getAttribute("role") === "tooltip") {
          return rectangle({ width: 100, height: 40 });
        }
        if (this.hasAttribute("data-tooltip-bounds")) {
          const left = Number(this.getAttribute("data-bounds-left"));
          return rectangle({ left, top: 40, width: 300, height: 400 });
        }
        if (this.tagName === "BUTTON") {
          return rectangle({ left: 408, top: 80, width: 28, height: 26 });
        }
        return rectangle({});
      },
    );
    vi.stubGlobal("innerWidth", 1200);
    vi.stubGlobal("innerHeight", 800);
    const animation = stubAncestorAnimation();
    const { rerender } = render(<BoundedAnchorFixture boundsLeft={408} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveStyle({ left: "408px" });
    });

    rerender(<BoundedAnchorFixture boundsLeft={200} />);
    await act(async () => {
      animation.finish();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveStyle({ left: "372px" });
    });
  });

  it("waits for motion that starts before the first animation ends", async () => {
    // The settle callback only ever waited on the animations that existed when
    // the tooltip opened. Anything that starts before those finish leaves the
    // anchor just as unsettled, so re-anchoring then picks another rectangle
    // the anchor is about to leave.
    mockAnchorRectangleFromLayout();
    const first = stubAncestorAnimation();
    const { rerender } = render(<AnchorLifecycleFixture anchorTop={80} />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveStyle({ top: "30px" });
    });

    const second = stubAncestorAnimation();
    rerender(<AnchorLifecycleFixture anchorTop={180} />);
    await act(async () => {
      first.finish();
      await Promise.resolve();
    });

    // Still moving: hold the position rather than anchor to a passing rect.
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "30px" });

    await act(async () => {
      second.finish();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveStyle({ top: "130px" });
    });
  });

  it("keeps a tooltip open through unrelated DOM updates", async () => {
    const { rerender } = render(<AnchorLifecycleFixture unrelatedLabel="Idle" />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    rerender(<AnchorLifecycleFixture unrelatedLabel="Streaming" />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");
  });

  it("keeps a live tooltip open when its anchor attributes and card content update", async () => {
    const { rerender } = render(
      <AnchorLifecycleFixture
        anchorStatus="pending"
        tooltipContent="Checks pending"
      />,
    );

    fireEvent.mouseEnter(screen.getByRole("button"));
    rerender(
      <AnchorLifecycleFixture
        anchorStatus="success"
        tooltipContent="Checks passed"
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveTextContent("Checks passed");
    });
    expect(screen.getByRole("button")).toHaveAccessibleName(
      "Branch status: success",
    );
    expect(screen.getByRole("button")).toHaveClass("branch-status--success");
  });

  it("closes a tooltip on Escape", () => {
    render(<AnchorLifecycleFixture />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("closes a tooltip when the operator clicks elsewhere", () => {
    render(<AnchorLifecycleFixture />);

    fireEvent.mouseEnter(screen.getByRole("button"));
    fireEvent.pointerDown(screen.getByTestId("unrelated-update"));

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("places the tooltip below its target when above would overlap the app shell boundary", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function getBoundingClientRect(this: HTMLElement) {
        if (this.classList.contains("app-shell")) {
          return rectangle({ top: 40, width: 1200, height: 760 });
        }
        if (this.getAttribute("role") === "tooltip") {
          return rectangle({ width: 300, height: 60 });
        }
        if (this.tagName === "BUTTON") {
          return rectangle({ left: 20, top: 82, width: 72, height: 26 });
        }
        return rectangle({});
      },
    );

    vi.stubGlobal("innerWidth", 1200);
    vi.stubGlobal("innerHeight", 800);

    render(
      <div className="app-shell">
        <TooltipFixture />
      </div>,
    );

    fireEvent.mouseEnter(screen.getByRole("button"));

    await waitFor(() => {
      expect(screen.getByRole("tooltip")).toHaveStyle({ top: "118px" });
    });
  });

  describe("macOS stoplight gutter", () => {
    // `titleBarStyle: "hiddenInset"` reserves the traffic lights INSIDE the
    // renderer, so `.app-shell` starts at 0 and the shell-boundary clamp lets a
    // tooltip park on top of the close/minimize/zoom buttons and the wordmark
    // beside them. Whichever strip carries the 80px reservation is the real
    // floor.
    function mockStoplightLayout(gutterClass: string) {
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function getBoundingClientRect(this: HTMLElement) {
        if (this.classList.contains("app-shell")) {
          return rectangle({ top: 0, width: 1200, height: 800 });
        }
        if (this.classList.contains(gutterClass)) {
          return rectangle({ top: 0, width: 320, height: 46 });
        }
        if (this.getAttribute("role") === "tooltip") {
          // Short enough that "above the target" lands at y=26 — inside the
          // bare 12px viewport padding, but ON the 46px stoplight strip. That
          // gap is what each case below measures.
          return rectangle({ width: 264, height: 60 });
        }
        if (this.tagName === "BUTTON") {
          return rectangle({ left: 20, top: 96, width: 72, height: 26 });
        }
        return rectangle({});
      });
      vi.stubGlobal("innerWidth", 1200);
      vi.stubGlobal("innerHeight", 800);
    }

    afterEach(() => {
      delete document.documentElement.dataset.platform;
      delete document.documentElement.dataset.fullscreen;
    });

    it("keeps clear of the sidebar masthead, which the app shell does not fence off", async () => {
      document.documentElement.dataset.platform = "darwin";
      mockStoplightLayout("sidebar__masthead");

      render(
        <div className="app-shell">
          <header className="sidebar__masthead" />
          <TooltipFixture />
        </div>,
      );

      fireEvent.mouseEnter(screen.getByRole("button"));

      await waitFor(() => {
        // Above would be 96 − 60 − 10 = 26, which is on the strip. It flips
        // below the 26px-tall target instead of covering the traffic lights.
        expect(screen.getByRole("tooltip")).toHaveStyle({ top: "132px" });
      });
    });

    it("keeps clear of the thread header's cluster when the sidebar is hidden", async () => {
      // `.sidebar` goes `display: none` in that layout, so its masthead
      // measures zero and reserves nothing — the relocated cluster in the
      // thread header holds the stoplight room instead. Reading only the
      // sidebar's strip would put tooltips back on the traffic lights after a
      // single toggle.
      document.documentElement.dataset.platform = "darwin";
      mockStoplightLayout("thread-header__masthead");

      render(
        <div className="app-shell" data-sidebar-hidden="true">
          <header className="sidebar__masthead" />
          <div className="thread-header__masthead" />
          <TooltipFixture />
        </div>,
      );

      fireEvent.mouseEnter(screen.getByRole("button"));

      await waitFor(() => {
        expect(screen.getByRole("tooltip")).toHaveStyle({ top: "132px" });
      });
    });

    it("does not reserve a gutter in fullscreen, where the stoplights are gone", async () => {
      // app.css drops the 80px reservation under `[data-fullscreen="true"]`
      // for the same reason. Flooring anyway would flip a tooltip that had
      // room above onto the content it points at.
      document.documentElement.dataset.platform = "darwin";
      document.documentElement.dataset.fullscreen = "true";
      mockStoplightLayout("sidebar__masthead");

      render(
        <div className="app-shell">
          <header className="sidebar__masthead" />
          <TooltipFixture />
        </div>,
      );

      fireEvent.mouseEnter(screen.getByRole("button"));

      await waitFor(() => {
        // No gutter reserved, so y=26 is free and the tooltip keeps its
        // preferred side rather than being flipped onto the content.
        expect(screen.getByRole("tooltip")).toHaveStyle({ top: "26px" });
      });
    });

    it("does not reserve a gutter off macOS, where no buttons sit in the renderer", async () => {
      document.documentElement.dataset.platform = "linux";
      mockStoplightLayout("sidebar__masthead");

      render(
        <div className="app-shell">
          <header className="sidebar__masthead" />
          <TooltipFixture />
        </div>,
      );

      fireEvent.mouseEnter(screen.getByRole("button"));

      await waitFor(() => {
        expect(screen.getByRole("tooltip")).toHaveStyle({ top: "26px" });
      });
    });
  });
});

function PointerTooltipFixture() {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  return (
    <div>
      <div
        data-testid="large-target"
        onMouseMove={(event) => {
          const point = { x: event.clientX, y: event.clientY };
          if (!tooltip.movePointer(point)) {
            tooltip.showAtPointer(event.currentTarget, point, "Click here");
          }
        }}
      />
      <button type="button" onMouseEnter={(event) => tooltip.show(event.currentTarget, "Edge tooltip")}>
        edge
      </button>
      {tooltip.tooltipNode}
    </div>
  );
}

describe("beside viewport tooltips", () => {
  const list = { top: 100, right: 356, bottom: 260, left: 16 };

  function mockPlacement(options: {
    anchor?: typeof list;
    rowTop?: number;
    viewportWidth?: number;
    viewportHeight?: number;
    cardHeight?: number;
    shellTop?: number;
  } = {}) {
    vi.stubGlobal("innerWidth", options.viewportWidth ?? 1200);
    vi.stubGlobal("innerHeight", options.viewportHeight ?? 900);
    return vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "list-anchor") return rectangle(options.anchor ?? list);
      if (this.classList.contains("app-shell")) return rectangle({ top: options.shellTop ?? 0 });
      if (this.tagName === "BUTTON") return rectangle({ top: options.rowTop ?? 160, left: 32, width: 300, height: 32 });
      if (this.getAttribute("role") === "tooltip") {
        return rectangle({
          left: Number.parseFloat(this.style.left) || 0,
          top: Number.parseFloat(this.style.top) || 0,
          width: 272,
          height: options.cardHeight ?? 300,
        });
      }
      return rectangle({});
    });
  }

  it("sits right of the anchor, level with the target", () => {
    mockPlacement();
    render(<BesideTooltipFixture />);
    fireEvent.focus(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "160px", left: "366px" });
  });

  it("uses the target rectangle when no separate anchor is supplied", () => {
    mockPlacement();
    render(<BesideTooltipFixture useTargetAnchor />);
    fireEvent.focus(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "160px", left: "342px" });
  });

  it("flips left when the window has no room on the right", () => {
    mockPlacement({ anchor: { top: 100, right: 1180, bottom: 260, left: 840 } });
    render(<BesideTooltipFixture />);
    fireEvent.focus(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "160px", left: "558px" });
  });

  it("keeps the card on screen when the target is near the bottom", () => {
    mockPlacement({ rowTop: 800 });
    render(<BesideTooltipFixture />);
    fireEvent.focus(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "588px", left: "366px" });
  });

  it.each([
    { anchor: list, viewportHeight: 900, top: 270, left: 16 },
    { anchor: { top: 500, right: 356, bottom: 700, left: 16 }, viewportHeight: 900, top: 190, left: 16 },
    { anchor: list, viewportHeight: 400, top: 88, left: 12 },
  ])("falls below, above, then clamps when neither side fits ($top)", (example) => {
    mockPlacement({ ...example, viewportWidth: 600 });
    render(<BesideTooltipFixture />);
    fireEvent.focus(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: `${example.top}px`, left: `${example.left}px` });
  });

  it("keeps the card below the app shell boundary even in a short window", () => {
    mockPlacement({ rowTop: 0, viewportHeight: 250, shellTop: 40 });
    const shell = document.createElement("div");
    shell.className = "app-shell";
    document.body.appendChild(shell);
    try {
      render(<BesideTooltipFixture />);
      fireEvent.focus(screen.getByRole("button"));
      expect(screen.getByRole("tooltip")).toHaveStyle({ top: "52px" });
    } finally {
      shell.remove();
    }
  });

  it("re-reads both rectangles when the target's ancestor finishes moving", async () => {
    const geometry = { anchor: { ...list }, rowTop: 160 };
    mockPlacement(geometry);
    const animation = stubAncestorAnimation();
    render(<BesideTooltipFixture />);
    fireEvent.focus(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "160px", left: "366px" });
    geometry.anchor.right += 40;
    geometry.rowTop += 40;
    await act(async () => {
      animation.finish();
      await Promise.resolve();
    });
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "200px", left: "406px" });
  });

  it("re-measures the card after its content changes", () => {
    mockPlacement({ rowTop: 800 });
    const { rerender } = render(<BesideTooltipFixture />);
    fireEvent.focus(screen.getByRole("button"));
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "588px" });
    mockPlacement({ rowTop: 800, cardHeight: 400 });
    rerender(<BesideTooltipFixture content="Larger card" />);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Larger card");
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "488px" });
  });

  it("shares the card and list measurements between placement and the hover bridge", () => {
    const geometry = { anchor: { ...list, top: 680, bottom: 820 }, rowTop: 750, cardHeight: 120 };
    const read = mockPlacement(geometry);
    const { rerender } = render(<BesideTooltipFixture bridge />);
    fireEvent.focus(screen.getByRole("button"));
    const card = screen.getByRole("tooltip");
    const bridge = card.querySelector(".tooltip-hover-bridge");
    const listAnchor = screen.getByTestId("list-anchor");
    expect(bridge).toHaveStyle({ display: "block", left: "-10px", top: "-70px", width: "10px", height: "190px" });

    // The content changes without moving the card. Placement and the bridge
    // use the same layout, so each box needs a single read.
    read.mockClear();
    rerender(<BesideTooltipFixture bridge content="Updated row details" />);
    expect(card).toHaveTextContent("Updated row details");
    expect(read.mock.contexts.filter((element) => element === card)).toHaveLength(1);
    expect(read.mock.contexts.filter((element) => element === listAnchor)).toHaveLength(1);
    expect(bridge).toHaveStyle({ left: "-10px", top: "-70px", width: "10px", height: "190px" });

    // A height change moves the card up to clear the viewport edge. The bridge
    // must reflect the new rendered position before the operator can cross it.
    read.mockClear();
    geometry.cardHeight = 220;
    rerender(<BesideTooltipFixture bridge content="Expanded row details" />);
    expect(card).toHaveStyle({ left: "366px", top: "668px" });
    expect(read.mock.contexts.filter((element) => element === card)).toHaveLength(2);
    expect(read.mock.contexts.filter((element) => element === listAnchor)).toHaveLength(2);
    expect(bridge).toHaveStyle({ display: "block", left: "-10px", top: "0px", width: "10px", height: "220px" });
  });
});

// A card told to keep an element in place puts it back at the same screen
// position after its content changes, wherever the window lets it: the card's
// new top is the kept top less the element's new offset, clamped to the window
// like any other placement. A card above or below its target (a transcript
// PR chip's) also keeps its column: placed afresh, a card grown by the merge
// confirmation flipped beside its chip, out from under the pointer, and closed.
describe.each([
  { placement: "beside" as const },
  { placement: "above-below" as const },
])("$placement cards that keep an element in place", ({ placement }) => {
  const PADDING = 12;
  const VIEWPORT = 900;

  function KeepFixture(props: { generation: number; keepTop?: number }) {
    const tooltip = useViewportTooltip(placement === "beside"
      ? {
        className: "pr-status-card",
        placement: "beside",
        getAnchorRect: (target) => target.parentElement!.getBoundingClientRect(),
      }
      : { className: "pr-status-card", placement });
    const update = tooltip.update;
    const { generation, keepTop } = props;
    useEffect(() => {
      if (generation === 0) return;
      const element = document.querySelector<HTMLElement>("[data-testid='kept-row']");
      update(
        <div data-testid="kept-row">Merge row {generation}</div>,
        element && keepTop !== undefined ? { keep: { element, top: keepTop } } : undefined,
      );
    }, [generation, keepTop, update]);
    return (
      <div data-testid="list-anchor">
        <button onFocus={(event) => tooltip.show(event.currentTarget, <div data-testid="kept-row">Merge row</div>)}>
          Row
        </button>
        {tooltip.tooltipNode}
      </div>
    );
  }

  it("keeps the element where it was unless the window edge forbids it", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 860 }),
        fc.integer({ min: 120, max: 600 }),
        fc.integer({ min: -100, max: 200 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (rowTop, firstHeight, growth, firstPlace, secondPlace) => {
          cleanup();
          vi.restoreAllMocks();
          const geometry = { height: firstHeight, offset: Math.floor(firstPlace * (firstHeight - 30)) };
          vi.stubGlobal("innerWidth", 1200);
          vi.stubGlobal("innerHeight", VIEWPORT);
          vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
            if (this.dataset.testid === "list-anchor") return rectangle({ top: 100, right: 356, bottom: 260, left: 16 });
            if (this.tagName === "BUTTON") return rectangle({ top: rowTop, left: 32, width: 300, height: 32 });
            const card = this.closest<HTMLElement>("[role='tooltip']");
            const cardTop = card ? Number.parseFloat(card.style.top) || 0 : 0;
            if (this.getAttribute("role") === "tooltip") return rectangle({ top: cardTop, width: 272, height: geometry.height });
            if (this.dataset.testid === "kept-row") return rectangle({ top: cardTop + geometry.offset, width: 240, height: 28 });
            return rectangle({});
          });
          const { rerender } = render(<KeepFixture generation={0} />);
          fireEvent.focus(screen.getByRole("button"));
          const keptTop = screen.getByTestId("kept-row").getBoundingClientRect().top;
          const firstLeft = screen.getByRole("tooltip").style.left;
          // The content changes: the card grows or shrinks, the row moves inside it.
          geometry.height = Math.max(60, firstHeight + growth);
          geometry.offset = Math.floor(secondPlace * (geometry.height - 30));
          rerender(<KeepFixture generation={1} keepTop={keptTop} />);
          const maxTop = Math.max(PADDING, VIEWPORT - PADDING - geometry.height);
          const expectedTop = Math.max(PADDING, Math.min(keptTop - geometry.offset, maxTop));
          expect(Number.parseFloat(screen.getByRole("tooltip").style.top)).toBe(expectedTop);
          if (expectedTop === keptTop - geometry.offset) {
            expect(screen.getByTestId("kept-row").getBoundingClientRect().top).toBe(keptTop);
          }
          if (placement === "above-below") {
            expect(screen.getByRole("tooltip").style.left).toBe(firstLeft);
          }
        },
      ),
      // A rendered tooltip is a heavy fixture: a few random runs plus named
      // cases. The first is the counterexample the old placement failed on.
      {
        numRuns: 5,
        examples: [
          [13, 120, 0, 0, 0.011111111111111112],
          // Low in the window: the card grows up around the kept row.
          [800, 400, 40, 0.8, 0.85],
          // Room on both sides: the card moves up by what grew above the row.
          [300, 300, 40, 0.8, 0.9],
          // Near the top: the window's top edge stops the card.
          [20, 300, 60, 0.5, 0.7],
          // A transcript chip low in the window, its card above it with little
          // room to spare: the confirmation grows it, and placed afresh it
          // went beside the chip.
          [700, 600, 100, 0.95, 0.8075],
          // The counterexample the inline card's fresh placement failed on: the
          // row slid 1px inside the card, and the card stayed put around it.
          [0, 120, 0, 0, 0.011111111111111112],
        ],
      },
    );
  });
});

describe("pointer-anchored viewport tooltips", () => {
  function sizeTooltip(width: number, height: number) {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("viewport-tooltip")
        ? new DOMRect(0, 0, width, height)
        : new DOMRect(0, 0, 900, 600);
    });
  }

  it("sits beside the cursor and follows it, flipping above near the bottom", async () => {
    vi.stubGlobal("innerWidth", 1000);
    vi.stubGlobal("innerHeight", 700);
    sizeTooltip(120, 24);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    render(<PointerTooltipFixture />);
    const target = screen.getByTestId("large-target");

    fireEvent.mouseMove(target, { clientX: 300, clientY: 200 });
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Click here");
    expect(tooltip.style.left).toBe("312px");
    expect(tooltip.style.top).toBe("220px");

    // Moves batch into one write per frame.
    fireEvent.mouseMove(target, { clientX: 500, clientY: 300 });
    fireEvent.mouseMove(target, { clientX: 520, clientY: 680 });
    expect(frames).toHaveLength(1);
    act(() => frames.shift()?.(0));
    expect(tooltip.style.left).toBe("532px");
    // 680 + 20 + 24 would cross the bottom edge, so it goes above the cursor.
    expect(tooltip.style.top).toBe(`${680 - 10 - 24}px`);

    // Near the right edge it flips to the cursor's left, off the pointer.
    fireEvent.mouseMove(target, { clientX: 950, clientY: 100 });
    act(() => frames.shift()?.(0));
    expect(tooltip.style.left).toBe(`${950 - 12 - 120}px`);
  });

  it("stops following once an ordinary tooltip replaces it", async () => {
    sizeTooltip(120, 24);
    render(<PointerTooltipFixture />);
    fireEvent.mouseMove(screen.getByTestId("large-target"), { clientX: 300, clientY: 200 });
    await screen.findByRole("tooltip");

    fireEvent.mouseEnter(screen.getByRole("button", { name: "edge" }));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Edge tooltip");
    // The next move over the large target starts its own tooltip again.
    fireEvent.mouseMove(screen.getByTestId("large-target"), { clientX: 310, clientY: 210 });
    expect(screen.getByRole("tooltip")).toHaveTextContent("Click here");
  });
});


describe("tooltip observation budgets", () => {
  async function deliverMutations() {
    await act(async () => { await Promise.resolve(); });
  }

  it("does no observer, anchor geometry or scheduled work for 100 unrelated streaming deliveries", async () => {
    const NativeMutationObserver = MutationObserver;
    let deliveries = 0;
    vi.stubGlobal("MutationObserver", class extends NativeMutationObserver {
      constructor(callback: MutationCallback) {
        super((records, observer) => { deliveries += 1; callback(records, observer); });
      }
    });
    mockAnchorRectangleFromLayout();
    render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    await deliverMutations();
    const geometry = vi.fn(anchor.getBoundingClientRect.bind(anchor));
    anchor.getBoundingClientRect = geometry;
    const frame = vi.spyOn(window, "requestAnimationFrame");
    const stream = screen.getByTestId("unrelated-update");
    deliveries = 0;
    for (let index = 0; index < 100; index += 1) {
      stream.textContent = `Stream chunk ${index}`;
      stream.setAttribute("data-sequence", String(index));
      await deliverMutations();
    }
    expect(deliveries).toBe(0);
    expect(geometry).toHaveBeenCalledTimes(0);
    expect(frame).toHaveBeenCalledTimes(0);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");
  });

  /** Native geometry observers that stay silent unless a test notifies them. */
  function stubNativeGeometryObservers() {
    const resizeCallbacks: ResizeObserverCallback[] = [];
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: ResizeObserverCallback) { resizeCallbacks.push(callback); }
      observe(): void {}
      disconnect(): void {}
    });
    vi.stubGlobal("IntersectionObserver", class {
      observe(): void {}
      disconnect(): void {}
    });
    return { resizeCallbacks };
  }

  /** Run each requested frame once the current delivery has settled. */
  function runFramesAfterDelivery() {
    const frames: FrameRequestCallback[] = [];
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    const drain = () => {
      act(() => {
        for (const frame of frames.splice(0)) frame(0);
      });
    };
    return { request, drain };
  }

  it("does no anchor geometry or scheduled work for 100 updates inside its own anchor", async () => {
    stubNativeGeometryObservers();
    mockAnchorRectangleFromLayout();
    const { rerender } = render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    await deliverMutations();
    const geometry = vi.fn(anchor.getBoundingClientRect.bind(anchor));
    anchor.getBoundingClientRect = geometry;
    const { request, drain } = runFramesAfterDelivery();
    const marker = document.createElement("span");
    for (let index = 0; index < 100; index += 1) {
      // A live meter: its text, its label and its class change per token.
      rerender(
        <AnchorLifecycleFixture
          anchorLabel={`${index}% context used`}
          anchorStatus={index % 2 === 0 ? "streaming" : "pending"}
        />,
      );
      anchor.append(marker);
      await deliverMutations();
      marker.remove();
      await deliverMutations();
      drain();
    }
    expect(screen.getByRole("button")).toBe(anchor);
    expect(anchor).toHaveTextContent("99% context used");
    expect(geometry).toHaveBeenCalledTimes(0);
    expect(request).toHaveBeenCalledTimes(0);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");
  });

  it("still checks an anchor resize reported while its content streams", async () => {
    const { resizeCallbacks } = stubNativeGeometryObservers();
    mockAnchorRectangleFromLayout();
    const { rerender } = render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    await deliverMutations();
    const geometry = vi.fn(() => rectangle({ left: 20, top: 80, width: 200, height: 26 }));
    anchor.getBoundingClientRect = geometry;
    const { request, drain } = runFramesAfterDelivery();
    // The native observer's initial notification, for the box on entry. It
    // costs no geometry read; the size change below does.
    act(() => {
      for (const callback of resizeCallbacks) {
        callback([{
          target: anchor,
          borderBoxSize: [{ inlineSize: 160, blockSize: 26 }],
        } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
    });
    expect(request).toHaveBeenCalledTimes(0);
    rerender(<AnchorLifecycleFixture anchorLabel="A much longer streamed label" />);
    await deliverMutations();
    expect(request).toHaveBeenCalledTimes(0);
    act(() => {
      for (const callback of resizeCallbacks) {
        callback([{
          target: anchor,
          borderBoxSize: [{ inlineSize: 200, blockSize: 26 }],
        } as unknown as ResizeObserverEntry], {} as ResizeObserver);
      }
    });
    expect(request).toHaveBeenCalledTimes(1);
    drain();
    expect(geometry).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("still checks geometry in a frame when an ancestor's attributes change", async () => {
    stubNativeGeometryObservers();
    mockAnchorRectangleFromLayout();
    render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    await deliverMutations();
    const { request, drain } = runFramesAfterDelivery();
    screen.getByTestId("anchor-layout").dataset.anchorTop = "180";
    await deliverMutations();
    expect(request).toHaveBeenCalledTimes(1);
    drain();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("closes synchronously when an anchor update removes it, without a frame", async () => {
    stubNativeGeometryObservers();
    mockAnchorRectangleFromLayout();
    const { rerender } = render(<AnchorLifecycleFixture />);
    fireEvent.mouseEnter(screen.getByRole("button"));
    await deliverMutations();
    const { request } = runFramesAfterDelivery();
    rerender(<AnchorLifecycleFixture showAnchor={false} />);
    await deliverMutations();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(request).toHaveBeenCalledTimes(0);
  });

  it("falls back to a frame for an inline anchor, which ResizeObserver cannot measure", async () => {
    stubNativeGeometryObservers();
    mockAnchorRectangleFromLayout();
    const { rerender } = render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    anchor.style.display = "inline";
    fireEvent.mouseEnter(anchor);
    await deliverMutations();
    const { request } = runFramesAfterDelivery();
    rerender(<AnchorLifecycleFixture anchorLabel="Streamed label" />);
    await deliverMutations();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("falls back to a frame for anchor content updates without native geometry observers", async () => {
    mockAnchorRectangleFromLayout();
    const { rerender } = render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    await deliverMutations();
    const geometry = vi.fn(anchor.getBoundingClientRect.bind(anchor));
    anchor.getBoundingClientRect = geometry;
    const { request, drain } = runFramesAfterDelivery();
    rerender(<AnchorLifecycleFixture anchorLabel="Streamed label" />);
    await deliverMutations();
    expect(request).toHaveBeenCalledTimes(1);
    drain();
    expect(geometry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");
  });

  it("coalesces relevant mutations before a frame and cancels the owned frame on unmount", async () => {
    mockAnchorRectangleFromLayout();
    const { unmount } = render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    await deliverMutations();
    const geometry = vi.fn(anchor.getBoundingClientRect.bind(anchor));
    anchor.getBoundingClientRect = geometry;
    const frames: FrameRequestCallback[] = [];
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return 42;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    for (let index = 0; index < 100; index += 1) {
      anchor.setAttribute("data-sequence", String(index));
      await deliverMutations();
    }
    expect(geometry).toHaveBeenCalledTimes(0);
    expect(frame).toHaveBeenCalledTimes(1);
    act(() => { frames[0]!(0); });
    expect(geometry).toHaveBeenCalledTimes(1);
    anchor.setAttribute("data-sequence", "next");
    await deliverMutations();
    unmount();
    expect(cancel).toHaveBeenCalledWith(42);
    act(() => { frames[1]!(0); });
    expect(geometry).toHaveBeenCalledTimes(1);
  });

  it("invalidates animation completion when the same anchor is reopened", async () => {
    mockAnchorRectangleFromLayout();
    const animation = stubAncestorAnimation();
    render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    fireEvent.mouseLeave(anchor);
    fireEvent.mouseEnter(anchor);
    await deliverMutations();
    const geometry = vi.fn(anchor.getBoundingClientRect.bind(anchor));
    anchor.getBoundingClientRect = geometry;
    await act(async () => { animation.finish(); await Promise.resolve(); });
    expect(geometry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Branch details");
  });

  it("ignores animation completion after unmount", async () => {
    mockAnchorRectangleFromLayout();
    const animation = stubAncestorAnimation();
    const { unmount } = render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    const geometry = vi.fn(anchor.getBoundingClientRect.bind(anchor));
    anchor.getBoundingClientRect = geometry;
    unmount();
    await act(async () => { animation.finish(); await Promise.resolve(); });
    expect(geometry).toHaveBeenCalledTimes(0);
  });

  it("transfers observation when a connected anchor is reparented without moving", async () => {
    mockAnchorRectangleFromLayout();
    render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    const parent = document.createElement("div");
    parent.dataset.anchorTop = "80";
    screen.getByTestId("unrelated-update").append(parent);
    parent.append(anchor);
    await deliverMutations();
    await waitFor(() => expect(screen.getByRole("tooltip")).toBeInTheDocument());
    parent.dataset.anchorTop = "180";
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
  });

  it("checks a native anchor resize once in the owned frame and disconnects on hide", async () => {
    let notify = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      target?: Element;
      constructor(callback: (entries: ResizeObserverEntry[]) => void) {
        notify = () => callback([{
          target: this.target!,
          borderBoxSize: [{ inlineSize: 160 + 1 / 64, blockSize: 26 }],
        } as unknown as ResizeObserverEntry]);
      }
      observe(target: Element) { this.target = target; }
      disconnect = disconnect;
    });
    mockAnchorRectangleFromLayout();
    render(<AnchorLifecycleFixture />);
    const anchor = screen.getByRole("button");
    fireEvent.mouseEnter(anchor);
    await deliverMutations();
    const geometry = vi.fn(() => rectangle({ left: 20, top: 80, width: 160 + 1 / 64, height: 26 }));
    anchor.getBoundingClientRect = geometry;
    let frame: FrameRequestCallback = () => {};
    const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frame = callback;
      return 42;
    });
    for (let index = 0; index < 100; index += 1) notify();
    expect(request).toHaveBeenCalledTimes(1);
    expect(geometry).toHaveBeenCalledTimes(0);
    act(() => frame(0));
    expect(geometry).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([0, 1e-13])("does not schedule geometry for an unchanged native size with roundoff %s", async (roundoff) => {
    let notify = () => {};
    vi.stubGlobal("ResizeObserver", class {
      target?: Element;
      constructor(private callback: (entries: ResizeObserverEntry[]) => void) {
        notify = () => this.callback([{
          target: this.target!,
          borderBoxSize: [{ inlineSize: 160 + roundoff, blockSize: 26 + roundoff }],
        } as unknown as ResizeObserverEntry]);
      }
      observe(target: Element) { this.target = target; }
      disconnect = vi.fn();
    });
    mockAnchorRectangleFromLayout();
    render(<AnchorLifecycleFixture />);
    fireEvent.mouseEnter(screen.getByRole("button"));
    await deliverMutations();
    const request = vi.spyOn(window, "requestAnimationFrame");
    notify();
    expect(request).toHaveBeenCalledTimes(0);
  });

  it("never observes the body subtree for attributes, text or child mutations", async () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    render(<AnchorLifecycleFixture />);
    fireEvent.mouseEnter(screen.getByRole("button"));
    await deliverMutations();
    expect(observe.mock.calls.some(([element, options]) =>
      element === document.body && options?.subtree,
    )).toBe(false);
  });
});

describe("observeTooltipAnchor native geometry", () => {
  const baseline = { top: 100, right: 300, bottom: 140, left: 200 };

  function rect(values: typeof baseline): DOMRectReadOnly {
    return { ...values, x: values.left, y: values.top,
      width: values.right - values.left, height: values.bottom - values.top,
      toJSON: () => values } as DOMRectReadOnly;
  }

  it("checks the newest intersection entry when a delivery batches several", () => {
    const callbacks: IntersectionObserverCallback[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: IntersectionObserverCallback) { callbacks.push(callback); }
      observe(): void {}
      disconnect(): void {}
    });
    const target = document.createElement("button");
    document.body.append(target);
    const check = vi.fn();
    const stop = observeTooltipAnchor(target, baseline, () => null, check);
    const moved = rect({ top: 160, right: 300, bottom: 200, left: 200 });
    const entry = (boundingClientRect: DOMRectReadOnly, intersectionRatio: number) =>
      ({ target, boundingClientRect, intersectionRatio }) as unknown as IntersectionObserverEntry;
    // The initial notification and a later move arrive in one delivery.
    callbacks[0]!([entry(rect(baseline), 1), entry(moved, 0)], {} as IntersectionObserver);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(moved);
    stop();
    target.remove();
  });

  it("checks the live chip when a WebSocket observation arrives after the QUIC tooltip refresh", () => {
    const callbacks: IntersectionObserverCallback[] = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: IntersectionObserverCallback) { callbacks.push(callback); }
      observe(): void {}
      disconnect(): void {}
    });
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => frames.push(callback));
    const target = document.createElement("span");
    document.body.append(target);
    const refreshed = { ...baseline, right: 270 };
    let live = rect(refreshed);
    const relocated: boolean[] = [];
    const stop = observeTooltipAnchor(target, baseline, () => null, (observed = live) => {
      relocated.push(!anchorRectsMatch(observed, refreshed));
    });
    const deliverOldBox = () => callbacks[0]!([{
      target, boundingClientRect: rect(baseline), intersectionRatio: 0.9,
    } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
    try {
      stop.updateBaseline(refreshed);
      deliverOldBox();
      expect(relocated).toEqual([false]);
      // A real move before the next frame still dismisses the tooltip.
      live = rect(baseline);
      deliverOldBox();
      expect(relocated).toEqual([false, true]);
      frames[0]!(0);
      deliverOldBox();
      expect(relocated).toEqual([false, true]);
      expect(callbacks).toHaveLength(2);
    } finally {
      stop();
      target.remove();
    }
  });

  it("ignores floating-point roundoff and still detects a 1/64-pixel move", () => {
    expect(anchorRectsMatch({ ...baseline, top: 100 + 1e-13 }, baseline)).toBe(true);
    expect(anchorRectsMatch({ ...baseline, left: 200 + 1 / 64 }, baseline)).toBe(false);
  });

  it("exposes available vertical viewport bounds height below the macOS masthead gutter", () => {
    const previousInnerHeight = window.innerHeight;
    const previousPlatform = document.documentElement.dataset.platform;
    const masthead = document.createElement("div");
    masthead.className = "sidebar__masthead";
    masthead.getBoundingClientRect = () => new DOMRect(0, 0, 320, 44);
    document.body.append(masthead);
    try {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 460 });
      document.documentElement.dataset.platform = "darwin";
      function Fixture() {
        const tooltip = useViewportTooltip({
          className: "pr-status-card sidebar-thread-card",
          placement: "beside",
        });
        return (
          <>
            <button
              type="button"
              onFocus={(event) => tooltip.show(event.currentTarget, "Details")}
            >
              Trigger
            </button>
            {tooltip.tooltipNode}
          </>
        );
      }
      render(<Fixture />);
      const trigger = screen.getByRole("button", { name: "Trigger" });
      trigger.getBoundingClientRect = () => new DOMRect(12, 160, 280, 32);
      fireEvent.focus(trigger);
      const shown = screen.getByRole("tooltip");
      // 460px viewport - 12px bottom padding - 44px macOS masthead gutter = 404px
      expect(shown.style.getPropertyValue(TOOLTIP_BOUNDS_HEIGHT_PROPERTY)).toBe("404px");
    } finally {
      masthead.remove();
      Object.defineProperty(window, "innerHeight", { configurable: true, value: previousInnerHeight });
      if (previousPlatform === undefined) delete document.documentElement.dataset.platform;
      else document.documentElement.dataset.platform = previousPlatform;
    }
  });

  it("mounts no anchor observers and causes no owner re-renders while a hover delay waits or cancels on scroll", () => {
    vi.useFakeTimers();
    let resizeConstructions = 0;
    let intersectionConstructions = 0;
    vi.stubGlobal("ResizeObserver", class {
      constructor() { resizeConstructions += 1; }
      observe(): void {}
      disconnect(): void {}
    });
    vi.stubGlobal("IntersectionObserver", class {
      constructor() { intersectionConstructions += 1; }
      observe(): void {}
      disconnect(): void {}
    });
    let renders = 0;
    function DelayProbe() {
      renders += 1;
      const tooltip = useViewportTooltip({
        className: "pr-status-card",
        interactive: { onPointerEnter: () => {}, onPointerLeave: () => {} },
      });
      return (
        <div data-testid="lane">
          <button
            type="button"
            onMouseEnter={(event) => tooltip.showAfterDelay(event.currentTarget, "Row card")}
          >
            Row
          </button>
          {tooltip.tooltipNode}
        </div>
      );
    }
    render(<DelayProbe />);
    const lane = screen.getByTestId("lane");
    const button = screen.getByRole("button", { name: "Row" });
    let top = 120;
    button.getBoundingClientRect = () => rectangle({ left: 20, top, width: 160, height: 32 });
    lane.getBoundingClientRect = () => rectangle({ width: 300, height: 400 });

    const rendersAfterMount = renders;
    fireEvent.mouseMove(button, { clientX: 60, clientY: 130 });
    fireEvent.mouseEnter(button);
    // Scroll moves the button out from under the stationary pointer, cancelling the delay.
    top = 40;
    fireEvent.scroll(lane);
    act(() => vi.advanceTimersByTime(TOOLTIP_HOVER_DELAY_MS * 2));

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(renders).toBe(rendersAfterMount);
    expect(resizeConstructions).toBe(0);
    expect(intersectionConstructions).toBe(0);
  });

  it("follows a held trigger across scroll steps without re-rendering its owner or recreating observers", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("pointer" as const, "focus" as const),
        fc.array(fc.integer({ min: 1, max: 6 }), { minLength: 2, maxLength: 6 }),
        (heldBy, deltas) => {
          mockAnchorRectangleFromLayout();
          let resizeConstructions = 0;
          let resizeDisconnects = 0;
          vi.stubGlobal("ResizeObserver", class {
            constructor() { resizeConstructions += 1; }
            observe(): void {}
            disconnect(): void { resizeDisconnects += 1; }
          });
          vi.stubGlobal("IntersectionObserver", class {
            observe(): void {}
            disconnect(): void {}
          });
          let renders = 0;
          function FollowProbe() {
            renders += 1;
            const tooltip = useViewportTooltip({
              className: "pinned-card",
              interactive: { onPointerEnter: () => {}, onPointerLeave: () => {} },
            });
            return (
              <div data-testid="lane">
                <button
                  type="button"
                  onClick={(event) => tooltip.show(event.currentTarget, "Stack")}
                >
                  Stack
                </button>
                {tooltip.tooltipNode}
              </div>
            );
          }
          render(<FollowProbe />);
          try {
            const lane = screen.getByTestId("lane");
            const anchor = screen.getByRole("button", { name: "Stack" });
            lane.style.overflowY = "hidden";
            let anchorTop = 100;
            anchor.getBoundingClientRect = () => rectangle({ left: 20, top: anchorTop, width: 160, height: 60 });
            lane.getBoundingClientRect = () => rectangle({ width: 300, height: 400 });

            fireEvent.click(anchor);
            if (heldBy === "focus") {
              act(() => anchor.focus());
            } else {
              fireEvent.mouseMove(anchor, { clientX: 50, clientY: 155 });
            }
            const card = screen.getByRole("tooltip");
            const initialTop = Number.parseFloat(card.style.top);
            const rendersBeforeScroll = renders;
            const resizesBeforeScroll = resizeConstructions;
            const disconnectsBeforeScroll = resizeDisconnects;

            let moved = 0;
            for (const delta of deltas) {
              moved += delta;
              anchorTop = 100 + moved;
              fireEvent.scroll(lane);
              expect(card.style.top).toBe(`${initialTop + moved}px`);
            }

            expect(renders).toBe(rendersBeforeScroll);
            expect(resizeConstructions).toBe(resizesBeforeScroll);
            expect(resizeDisconnects).toBe(disconnectsBeforeScroll);
          } finally {
            cleanup();
            vi.restoreAllMocks();
            vi.unstubAllGlobals();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("caches clipping ancestors across scrolls and invalidates on ancestor overflow change", async () => {
    mockAnchorRectangleFromLayout();
    let computedStyleCalls = 0;
    const origGetComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
      computedStyleCalls += 1;
      return origGetComputedStyle(el);
    });

    function DeepLaneFixture() {
      const tooltip = useViewportTooltip({
        className: "pinned-card",
        interactive: { onPointerEnter: () => {}, onPointerLeave: () => {} },
      });
      return (
        <div data-testid="lane" style={{ overflowY: "auto" }}>
          <div data-testid="inner-clip">
            <div>
              <div>
                <div>
                  <button
                    type="button"
                    onClick={(event) => tooltip.show(event.currentTarget, "Stack")}
                  >
                    Stack
                  </button>
                </div>
              </div>
            </div>
          </div>
          {tooltip.tooltipNode}
        </div>
      );
    }

    render(<DeepLaneFixture />);
    const lane = screen.getByTestId("lane");
    const innerClip = screen.getByTestId("inner-clip");
    const anchor = screen.getByRole("button", { name: "Stack" });
    let anchorTop = 120;
    anchor.getBoundingClientRect = () => rectangle({ left: 20, top: anchorTop, width: 140, height: 32 });
    lane.getBoundingClientRect = () => rectangle({ width: 300, height: 600 });
    innerClip.getBoundingClientRect = () => rectangle({ left: 0, top: 0, width: 300, height: 100 });

    fireEvent.click(anchor);
    act(() => anchor.focus());
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    // First scroll populates the clipping-ancestor cache; the next 39 scrolls
    // make zero additional `getComputedStyle` calls (O(1) per scroll).
    computedStyleCalls = 0;
    anchorTop = 122;
    fireEvent.scroll(lane);
    const callsAfterFirstScroll = computedStyleCalls;
    expect(callsAfterFirstScroll).toBeGreaterThan(0);

    for (let step = 2; step <= 40; step += 1) {
      anchorTop = 120 + step * 2;
      fireEvent.scroll(lane);
    }
    expect(computedStyleCalls).toBe(callsAfterFirstScroll);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    // Mutating an ancestor's overflow style invalidates the cache so a newly
    // clipping ancestor hides the out-of-bounds anchor on the next scroll.
    act(() => {
      innerClip.style.overflowY = "hidden";
    });
    await act(async () => {});
    anchorTop = 210;
    fireEvent.scroll(lane);
    expect(computedStyleCalls).toBeGreaterThan(callsAfterFirstScroll);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("places a tooltip without looping when getBoundingClientRect omits right and bottom", () => {
    render(<TooltipFixture />);
    const button = screen.getByRole("button");
    button.getBoundingClientRect = () => ({ left: 40, top: 80, width: 120, height: 28 } as DOMRect);

    fireEvent.mouseEnter(button);
    const tooltip = screen.getByRole("tooltip");
    expect(Number.isFinite(Number.parseFloat(tooltip.style.left))).toBe(true);
    expect(Number.isFinite(Number.parseFloat(tooltip.style.top))).toBe(true);
  });
});
