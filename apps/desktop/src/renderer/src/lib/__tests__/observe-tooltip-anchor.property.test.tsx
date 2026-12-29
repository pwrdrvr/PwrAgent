import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { observeTooltipAnchor } from "../observe-tooltip-anchor";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Chromium's layout unit. `borderBoxSize` is a whole number of these. */
const LAYOUT_UNIT = 1 / 64;

type Observers = {
  resize: (inlineSize: number, blockSize: number) => void;
  intersect: (rect: DOMRectReadOnly) => void;
};

function stubNativeObservers(target: Element): Observers {
  let resize: ResizeObserverCallback = () => {};
  let intersect: IntersectionObserverCallback = () => {};
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resize = callback; }
    observe(): void {}
    disconnect(): void {}
  });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: IntersectionObserverCallback) { intersect = callback; }
    observe(): void {}
    disconnect(): void {}
  });
  return {
    resize: (inlineSize, blockSize) => resize([{
      target,
      borderBoxSize: [{ inlineSize, blockSize }],
    } as unknown as ResizeObserverEntry], {} as ResizeObserver),
    intersect: (boundingClientRect) => intersect([{
      target,
      boundingClientRect,
      intersectionRatio: 1,
    } as unknown as IntersectionObserverEntry], {} as IntersectionObserver),
  };
}

// Coordinates as `getBoundingClientRect` reports them on a 2x display: whole
// device pixels' worth of layout units, so steps of 1/128 CSS px.
const coordinate = (min: number, max: number) =>
  fc.integer({ min: min * 128, max: max * 128 }).map((value) => value / 128);

const anchor = fc.record({
  left: coordinate(0, 1000),
  top: coordinate(0, 700),
  width: coordinate(1, 400),
  height: coordinate(1, 60),
}).map(({ left, top, width, height }) => ({
  left, top, right: left + width, bottom: top + height,
}));

/**
 * The rule: while the intersection observer watches the anchor, its initial
 * notification compares the box with the baseline in the baseline's own
 * coordinates, so the resize observer's initial notification carries nothing
 * new and must not cost a geometry read. `borderBoxSize` is quantized to layout
 * units and `getBoundingClientRect` is not, so on a 2x display the same,
 * unchanged box can differ between the two by up to a layout unit.
 *
 * Every later resize notification is a real size change and must still be
 * checked, in exactly one frame.
 */
it("spends no geometry read on the initial native size and checks every later resize", () => {
  fc.assert(
    fc.property(
      anchor,
      fc.constantFrom(Math.floor, Math.round, Math.ceil),
      fc.integer({ min: 1, max: 5 }),
      (baseline, quantize, laterResizes) => {
        const target = document.createElement("button");
        document.body.append(target);
        const observers = stubNativeObservers(target);
        const frames: FrameRequestCallback[] = [];
        vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
          frames.push(callback);
          return frames.length;
        });
        vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
        const check = vi.fn();
        const stop = observeTooltipAnchor(target, baseline, () => null, check);
        try {
          const width = baseline.right - baseline.left;
          const height = baseline.bottom - baseline.top;
          observers.resize(
            quantize(width / LAYOUT_UNIT) * LAYOUT_UNIT,
            quantize(height / LAYOUT_UNIT) * LAYOUT_UNIT,
          );
          observers.intersect({ ...baseline, x: baseline.left, y: baseline.top, width, height,
            toJSON: () => baseline } as DOMRectReadOnly);
          expect(frames).toHaveLength(0);
          expect(check).toHaveBeenCalledTimes(1);
          expect(check.mock.calls[0]![0]).toBeDefined();

          for (let index = 1; index <= laterResizes; index += 1) {
            observers.resize(width + index * LAYOUT_UNIT, height);
            expect(frames).toHaveLength(index);
            frames[index - 1]!(0);
            expect(check).toHaveBeenCalledTimes(1 + index);
            expect(check.mock.calls[index]![0]).toBeUndefined();
          }
        } finally {
          stop();
          target.remove();
          vi.restoreAllMocks();
        }
      },
    ),
    { numRuns: 300 },
  );
});

it("restores mutation-frame fallback when updateBaseline collapses to zero height", async () => {
  // Shrunk DST counterexample: [updateBaseline(height: 0), flushRaf, mutateChild]
  // Dropping IntersectionObserver on a zero-size baseline left `nativeGeometry`
  // true so own-subtree mutations stopped scheduling geometry checks.
  const target = document.createElement("button");
  const child = document.createElement("span");
  child.textContent = "before";
  target.append(child);
  document.body.append(target);

  let ioCount = 0;
  vi.stubGlobal("ResizeObserver", class {
    observe(): void {}
    disconnect(): void {}
  });
  vi.stubGlobal("IntersectionObserver", class {
    constructor() { ioCount += 1; }
    observe(): void {}
    disconnect(): void {}
  });
  let rafSeq = 0;
  const rafs = new Map<number, FrameRequestCallback>();
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    rafSeq += 1;
    rafs.set(rafSeq, cb);
    return rafSeq;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    rafs.delete(id);
  });

  const stop = observeTooltipAnchor(
    target,
    { left: 20, top: 100, right: 120, bottom: 124 },
    () => null,
    () => {},
  );
  try {
    expect(ioCount).toBe(1);
    stop.updateBaseline({ left: 20, top: 0, right: 120, bottom: 0 });
    const batch = [...rafs.values()];
    rafs.clear();
    for (const cb of batch) cb(0);

    const rafBeforeMutation = rafSeq;
    child.textContent = "after";
    await Promise.resolve();
    expect(rafSeq).toBeGreaterThan(rafBeforeMutation);
  } finally {
    stop();
    target.remove();
  }
});

it("still notifies onAncestorChange when target and ancestor mutate in the same batch", async () => {
  const ancestor = document.createElement("div");
  const target = document.createElement("span");
  target.style.display = "inline";
  target.textContent = "before";
  ancestor.append(target);
  document.body.append(ancestor);

  vi.stubGlobal("ResizeObserver", class {
    observe(): void {}
    disconnect(): void {}
  });
  vi.stubGlobal("IntersectionObserver", class {
    observe(): void {}
    disconnect(): void {}
  });

  const onAncestorChange = vi.fn();
  const stop = observeTooltipAnchor(
    target,
    { left: 20, top: 100, right: 120, bottom: 124 },
    () => null,
    () => {},
    onAncestorChange,
  );
  try {
    // Mutate target FIRST (which marks the batch relevant because inline
    // anchors keep `nativeGeometry = false`), then mutate the ancestor in the
    // same microtask so both land in one MutationObserver delivery batch.
    target.textContent = "after";
    ancestor.style.overflowY = "hidden";
    await Promise.resolve();
    expect(onAncestorChange).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    ancestor.remove();
  }
});

it("coalesces updateBaseline re-observes without recreating ResizeObserver or dropping active IO", async () => {
  type Op =
    | { kind: "updateBaseline"; top: number; height: number }
    | { kind: "flushRaf" }
    | { kind: "deliverIntersection"; top: number }
    | { kind: "mutateChild" };

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      kind: fc.constant("updateBaseline" as const),
      top: fc.integer({ min: 0, max: 500 }),
      height: fc.constantFrom(0, 24, 48),
    }),
    fc.constant({ kind: "flushRaf" as const }),
    fc.record({
      kind: fc.constant("deliverIntersection" as const),
      top: fc.integer({ min: 0, max: 500 }),
    }),
    fc.constant({ kind: "mutateChild" as const }),
  );

  await fc.assert(
    fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 24, size: "max" }), async (ops) => {
      const target = document.createElement("button");
      const child = document.createElement("span");
      target.append(child);
      document.body.append(target);

      let resizeConstructions = 0;
      let intersectionConstructions = 0;
      const activeIntersections = new Set<IntersectionObserverCallback>();
      vi.stubGlobal("ResizeObserver", class {
        constructor() { resizeConstructions += 1; }
        observe(): void {}
        disconnect(): void {}
      });
      vi.stubGlobal("IntersectionObserver", class {
        constructor(private readonly cb: IntersectionObserverCallback) {
          intersectionConstructions += 1;
        }
        observe(): void { activeIntersections.add(this.cb); }
        disconnect(): void { activeIntersections.delete(this.cb); }
      });

      let rafSeq = 0;
      const rafs = new Map<number, FrameRequestCallback>();
      vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
        rafSeq += 1;
        rafs.set(rafSeq, cb);
        return rafSeq;
      });
      vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
        rafs.delete(id);
      });

      let checks = 0;
      let currentBaseline = { left: 20, top: 100, right: 120, bottom: 124 };
      let flushes = 0;
      const stop = observeTooltipAnchor(target, currentBaseline, () => null, () => { checks += 1; });
      try {
        for (const [step, op] of ops.entries()) {
          if (op.kind === "updateBaseline") {
            currentBaseline = { left: 20, top: op.top, right: 120, bottom: op.top + op.height };
            stop.updateBaseline(currentBaseline);
            expect(resizeConstructions).toBe(1);
            expect(intersectionConstructions).toBeLessThanOrEqual(1 + flushes);
          } else if (op.kind === "flushRaf") {
            flushes += 1;
            const batch = [...rafs.values()];
            rafs.clear();
            for (const cb of batch) cb(0);
            expect(intersectionConstructions).toBeLessThanOrEqual(1 + flushes);
            expect(activeIntersections.size).toBe(currentBaseline.bottom > currentBaseline.top ? 1 : 0);
          } else if (op.kind === "deliverIntersection") {
            const before = checks;
            const rect = {
              x: 20, y: op.top, left: 20, top: op.top, right: 120, bottom: op.top + 24, width: 100, height: 24,
              toJSON: () => ({}),
            } as DOMRectReadOnly;
            for (const cb of [...activeIntersections]) {
              cb([{ target, boundingClientRect: rect, intersectionRatio: 1 } as unknown as IntersectionObserverEntry], {} as IntersectionObserver);
            }
            if (activeIntersections.size > 0) expect(checks).toBeGreaterThan(before);
          } else {
            const before = rafSeq;
            child.textContent = `m-${step}`;
            await Promise.resolve();
            if (activeIntersections.size === 0 && rafs.size === 0) {
              expect(rafSeq).toBeGreaterThan(before);
            }
          }
        }
      } finally {
        stop();
        target.remove();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      }
    }),
    { numRuns: 50 },
  );
});
