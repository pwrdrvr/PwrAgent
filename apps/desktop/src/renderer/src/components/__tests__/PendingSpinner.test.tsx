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

  it("pins spinners to one document-timeline epoch with no runtime clock", () => {
    const animations = [
      { animationName: "pending-spinner-spin", startTime: 975 },
      { animationName: "pending-spinner-spin", startTime: 2275 },
    ];
    let animationIndex = 0;
    const getAnimations = vi.fn(() => [animations[animationIndex++]]);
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

    expect(document.querySelectorAll(".pending-spinner")).toHaveLength(2);
    expect(getAnimations).toHaveBeenCalledTimes(2);
    expect(animations.map((animation) => animation.startTime)).toEqual([0, 0]);
    expect(requestAnimationFrameSpy).not.toHaveBeenCalled();
    expect(setTimeoutSpy).not.toHaveBeenCalled();
  });

  it.each([false, true])("re-pins a restarted CSS animation (initial start dispatched: %s)", (initialStartDispatched) => {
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
    expect(animation.startTime).toBe(0);

    const eventName = "AnimationEvent" in window ? "animationstart" : "webkitAnimationStart";
    const startAnimation = () => fireEvent(ring, Object.assign(new Event(eventName, { bubbles: true }), {
      animationName: "pending-spinner-spin",
    }));
    if (initialStartDispatched) {
      startAnimation();
    }
    expect(getAnimations).toHaveBeenCalledTimes(1);

    // Chromium cancels and recreates CSS animations on insertBefore or display:none.
    animation.startTime = null;
    animation = { animationName: "pending-spinner-spin", startTime: 900 };
    startAnimation();

    expect(animation.startTime).toBe(0);
    expect(getAnimations).toHaveBeenCalledTimes(2);

    const iterationEventName = "AnimationEvent" in window ? "animationiteration" : "webkitAnimationIteration";
    for (let iteration = 0; iteration < 10; iteration++) {
      fireEvent(ring, new Event(iterationEventName, { bubbles: true }));
    }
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

    expect(pairedAnimation.startTime).toBe(975);
    expect(standaloneAnimation.startTime).toBe(0);

    delete document.documentElement.dataset.motion;
    await Promise.resolve();
    expect(pairedAnimation.startTime).toBe(0);
    expect(standaloneAnimation.startTime).toBe(0);
  });

  it("re-pins a paired ring when prefers-reduced-motion turns back off", () => {
    let animation: { animationName: string; startTime: number | null } | null = null;
    const listeners: (() => void)[] = [];
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({
        matches: true,
        addEventListener: (_event: string, listener: () => void) => listeners.push(listener),
      })),
    });
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: vi.fn(() => (animation ? [animation] : [])),
    });

    render(<PendingSpinner pairing="paired" size="sm" />);
    expect(listeners).toHaveLength(1);

    // Turning Reduce Motion off builds a new animation on the moment of the flip.
    animation = { animationName: "pending-spinner-spin", startTime: 1285 };
    for (const listener of listeners) {
      listener();
    }
    expect(animation.startTime).toBe(0);
  });

  it("pins a paired ring immediately if its pairing changes to standalone under Calm motion", () => {
    const animation = { animationName: "pending-spinner-spin", startTime: 975 };
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: vi.fn(() => [animation]),
    });
    document.documentElement.dataset.motion = "calm";

    const { rerender } = render(<PendingSpinner pairing="paired" size="sm" />);
    expect(animation.startTime).toBe(975);

    rerender(
      <PendingSpinner
        pairing="standalone"
        size="sm"
        standaloneReason="Label collapsed while busy."
      />,
    );
    expect(animation.startTime).toBe(0);
  });

  it("ignores unrelated animations and transitions on the spinner element", () => {
    const spin = { animationName: "pending-spinner-spin", startTime: 975 };
    const rest = { animationName: "calm-motion-spinner-rest", startTime: 975 };
    const transition = { transitionProperty: "border-color", startTime: 975 };
    Object.defineProperty(HTMLElement.prototype, "getAnimations", {
      configurable: true,
      value: vi.fn(() => [spin, rest, transition]),
    });

    render(<PendingSpinner pairing="paired" size="sm" />);
    expect(spin.startTime).toBe(0);
    expect(rest.startTime).toBe(975);
    expect(transition.startTime).toBe(975);
  });
});
