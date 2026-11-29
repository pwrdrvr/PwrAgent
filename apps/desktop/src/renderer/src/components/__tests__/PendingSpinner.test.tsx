import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cssRuleBodies } from "../../styles/__tests__/css-rule-body";
import { reducedMotionPairedRingSelectors } from "../../styles/__tests__/css-style-rules";
import { PendingSpinner } from "../PendingSpinner";

const originalGetAnimationsDescriptor = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "getAnimations",
);
const originalMatchMediaDescriptor = Object.getOwnPropertyDescriptor(
  window,
  "matchMedia",
);

function restoreAnimationGlobals(): void {
  if (originalGetAnimationsDescriptor) {
    Object.defineProperty(HTMLElement.prototype, "getAnimations", originalGetAnimationsDescriptor);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "getAnimations");
  }
  if (originalMatchMediaDescriptor) {
    Object.defineProperty(window, "matchMedia", originalMatchMediaDescriptor);
  } else {
    Reflect.deleteProperty(window, "matchMedia");
  }
  delete document.documentElement.dataset.motion;
}

/**
 * The busy ring's reduced-motion decision lives in its `pairing` prop. These
 * tests hold the prop to what `app.css` does with it: a paired ring matches
 * the selector the reduce rule stops, and a standalone ring does not.
 */
describe("PendingSpinner", () => {
  const pairedRing = reducedMotionPairedRingSelectors.join(", ");

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    restoreAnimationGlobals();
  });

  it("stops a paired ring under reduced motion", () => {
    expect(reducedMotionPairedRingSelectors.length).toBeGreaterThan(0);
    const { container } = render(<PendingSpinner pairing="paired" size="sm" />);
    const ring = container.querySelector(".pending-spinner");
    expect(ring?.matches(pairedRing)).toBe(true);
    expect(ring).toHaveClass("pending-spinner--sm");
    expect(ring).toHaveAttribute("aria-hidden", "true");
  });

  it("keeps a standalone ring spinning and renders no reason text", () => {
    const { container } = render(
      <PendingSpinner pairing="standalone" standaloneReason="Only signal on a bare button." />,
    );
    const ring = container.querySelector(".pending-spinner");
    expect(ring?.matches(pairedRing)).toBe(false);
    expect(ring).toHaveAttribute("aria-hidden", "true");
    // The reason is for the call site and review, not for the operator.
    expect(container.textContent).toBe("");
    expect(ring?.className).toBe("pending-spinner");
  });

  it("makes the reduced-motion decision a required prop", () => {
    // `pnpm typecheck` holds these: a ring must say how it pairs, a standalone
    // ring must say why, and a paired ring takes no reason.
    // @ts-expect-error `pairing` is required.
    const undecided = <PendingSpinner size="sm" />;
    // @ts-expect-error a standalone ring needs `standaloneReason`.
    const unexplained = <PendingSpinner pairing="standalone" />;
    // @ts-expect-error a paired ring takes no `standaloneReason`.
    const contradicted = <PendingSpinner pairing="paired" standaloneReason="Spins." />;
    expect([undecided, unexplained, contradicted]).toHaveLength(3);
  });

  it("draws the large ring for a preview tile", () => {
    const { container } = render(<PendingSpinner pairing="paired" size="lg" />);
    expect(container.querySelector(".pending-spinner")).toHaveClass("pending-spinner--lg");
  });

  it("emits only size classes that app.css defines", () => {
    // The component builds the size class from a template, so a renamed
    // modifier in app.css would leave every ring at the default size.
    for (const size of ["sm", "lg"] as const) {
      const { container } = render(<PendingSpinner pairing="paired" size={size} />);
      const sizeClass = [...(container.querySelector(".pending-spinner")?.classList ?? [])]
        .find((name) => name === `pending-spinner--${size}`);
      expect(sizeClass).toBeDefined();
      expect(cssRuleBodies(`.${sizeClass}`).join("")).toMatch(/width:/);
    }
  });

  it("declares inline-block display so rings stay transformable and GPU-composited in non-flex parents", () => {
    expect(cssRuleBodies(".pending-spinner").join("")).toMatch(/display:\s*inline-block;/);
  });

  it("pins spinners to one document-timeline epoch in a read-before-write batch with no runtime clock", async () => {
    const ops: string[] = [];
    const makeAnim = (initial: number) => {
      let value: number | null = initial;
      return {
        animationName: "pending-spinner-spin",
        get startTime() {
          return value;
        },
        set startTime(next: number | null) {
          ops.push("write");
          value = next;
        },
      };
    };
    const animations = [makeAnim(975), makeAnim(2275)];
    let animationIndex = 0;
    const getAnimations = vi.fn(() => {
      ops.push("read");
      return [animations[animationIndex++]];
    });
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: getAnimations,
    });
    const requestAnimationFrameSpy = vi.spyOn(window, "requestAnimationFrame");
    const setTimeoutSpy = vi.spyOn(window, "setTimeout");

    render(
      <>
        <PendingSpinner pairing="paired" size="sm" />
        <PendingSpinner pairing="standalone" standaloneReason="Only signal on a bare button." />
      </>,
    );
    await Promise.resolve();

    expect(document.querySelectorAll(".pending-spinner")).toHaveLength(2);
    expect(getAnimations).toHaveBeenCalledTimes(2);
    expect(ops).toEqual(["read", "read", "write", "write"]);
    expect(animations.map((animation) => animation.startTime)).toEqual([0, 0]);
    expect(requestAnimationFrameSpy).not.toHaveBeenCalled();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it("does not re-query animations across repeated parent re-renders", async () => {
    const animation = { animationName: "pending-spinner-spin", startTime: 975 };
    const getAnimations = vi.fn(() => [animation]);
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: getAnimations,
    });

    function Parent({ tick }: { tick: number }) {
      return (
        <div data-tick={tick}>
          <PendingSpinner pairing="paired" size="sm" />
        </div>
      );
    }

    const { rerender } = render(<Parent tick={0} />);
    await Promise.resolve();
    expect(animation.startTime).toBe(0);
    expect(getAnimations).toHaveBeenCalledTimes(1);

    for (let tick = 1; tick <= 25; tick++) {
      rerender(<Parent tick={tick} />);
    }
    await Promise.resolve();
    expect(getAnimations).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("re-pins a restarted CSS animation (initial start dispatched: %s)", async (initialStartDispatched) => {
    let animation: { animationName: string; startTime: number | null } = {
      animationName: "pending-spinner-spin",
      startTime: 975,
    };
    const getAnimations = vi.fn(() => [animation]);
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: getAnimations,
    });
    const { container } = render(<PendingSpinner pairing="paired" size="sm" />);
    const ring = container.querySelector(".pending-spinner")!;
    await Promise.resolve();
    expect(animation.startTime).toBe(0);

    const eventName = "AnimationEvent" in window ? "animationstart" : "webkitAnimationStart";
    const startAnimation = () => fireEvent(ring, Object.assign(new Event(eventName, { bubbles: true }), {
      animationName: "pending-spinner-spin",
    }));
    if (initialStartDispatched) {
      startAnimation();
      await Promise.resolve();
    }
    expect(getAnimations).toHaveBeenCalledTimes(1);

    // Chromium cancels and recreates CSS animations on insertBefore or display:none.
    animation.startTime = null;
    animation = { animationName: "pending-spinner-spin", startTime: 900 };
    startAnimation();
    await Promise.resolve();

    expect(animation.startTime).toBe(0);
    expect(getAnimations).toHaveBeenCalledTimes(2);

    const iterationEventName = "AnimationEvent" in window ? "animationiteration" : "webkitAnimationIteration";
    for (let iteration = 0; iteration < 10; iteration++) {
      fireEvent(ring, new Event(iterationEventName, { bubbles: true }));
    }
    await Promise.resolve();
    expect(getAnimations).toHaveBeenCalledTimes(2);
  });

  it("keeps paired rings on their own start under Calm motion, pins standalone rings, and re-pins paired rings when Calm turns off", async () => {
    const pairedAnimation = { animationName: "pending-spinner-spin", startTime: 975 };
    const standaloneAnimation = { animationName: "pending-spinner-spin", startTime: 2275 };
    const getAnimations = vi.fn(function (this: Element) {
      return [
        this.classList.contains("pending-spinner--paired")
          ? pairedAnimation
          : standaloneAnimation,
      ];
    });
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: getAnimations,
    });
    document.documentElement.dataset.motion = "calm";

    render(
      <>
        <PendingSpinner pairing="paired" size="sm" />
        <PendingSpinner pairing="standalone" standaloneReason="Only signal on a bare button." />
      </>,
    );
    await Promise.resolve();

    expect(pairedAnimation.startTime).toBe(975);
    expect(standaloneAnimation.startTime).toBe(0);

    delete document.documentElement.dataset.motion;
    await Promise.resolve();
    expect(pairedAnimation.startTime).toBe(0);
    expect(standaloneAnimation.startTime).toBe(0);
  });

  it("skips work when prefers-reduced-motion turns on, and re-pins paired rings when it turns back off", async () => {
    let animation: { animationName: string; startTime: number | null } | null = null;
    const listeners: (() => void)[] = [];
    const mediaQuery = {
      matches: true,
      addEventListener: (_event: string, listener: () => void) => listeners.push(listener),
    };
    const getAnimations = vi.fn(() => (animation ? [animation] : []));
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => mediaQuery),
    });
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: getAnimations,
    });

    render(<PendingSpinner pairing="paired" size="sm" />);
    await Promise.resolve();
    expect(listeners).toHaveLength(1);
    const readsAfterMount = getAnimations.mock.calls.length;

    // Turning Reduce Motion ON cancels animations; no repin scan is needed.
    mediaQuery.matches = true;
    for (const listener of listeners) {
      listener();
    }
    expect(getAnimations).toHaveBeenCalledTimes(readsAfterMount);

    // Turning Reduce Motion off builds a new animation on the moment of the flip.
    mediaQuery.matches = false;
    animation = { animationName: "pending-spinner-spin", startTime: 1285 };
    for (const listener of listeners) {
      listener();
    }
    expect(animation.startTime).toBe(0);
  });

  it("pins a paired ring immediately if its pairing changes to standalone under Calm motion", async () => {
    const animation = { animationName: "pending-spinner-spin", startTime: 975 };
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: vi.fn(() => [animation]),
    });
    document.documentElement.dataset.motion = "calm";

    const { rerender } = render(<PendingSpinner pairing="paired" size="sm" />);
    await Promise.resolve();
    expect(animation.startTime).toBe(975);

    rerender(
      <PendingSpinner
        pairing="standalone"
        size="sm"
        standaloneReason="Label collapsed while busy."
      />,
    );
    await Promise.resolve();
    expect(animation.startTime).toBe(0);
  });

  it("ignores unrelated animations and transitions on the spinner element", async () => {
    const spin = { animationName: "pending-spinner-spin", startTime: 975 };
    const rest = { animationName: "calm-motion-spinner-rest", startTime: 975 };
    const transition = { transitionProperty: "border-color", startTime: 975 };
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: vi.fn(() => [spin, rest, transition]),
    });

    render(<PendingSpinner pairing="paired" size="sm" />);
    await Promise.resolve();
    expect(spin.startTime).toBe(0);
    expect(rest.startTime).toBe(975);
    expect(transition.startTime).toBe(975);
  });
});
