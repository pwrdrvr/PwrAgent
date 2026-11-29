import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createSharedEpochAnimationController,
  type PinnableAnimation,
  type PinnableElement,
} from "../shared-animation-epoch";

const ANIMATION_NAME = "pending-spinner-spin";

type BatchOp = "read" | "write";

type ModelAnimation = PinnableAnimation & {
  readonly kind: "spin" | "other" | "transition";
};

type ModelElement = PinnableElement & {
  id: number;
  connected: boolean;
  isConnected: boolean;
  paired: boolean;
  spin: ModelAnimation | null;
  spinExpectedPinned: boolean;
  spinMountTime: number | null;
  otherAnimation: ModelAnimation;
  otherInitialStart: number;
  transition: ModelAnimation;
  transitionInitialStart: number;
  readCount: number;
};

type ModelState = {
  nextId: number;
  now: number;
  calm: boolean;
  reduced: boolean;
  elements: ModelElement[];
  pendingFlush: (() => void) | null;
  batchOps: BatchOp[];
};

type RealWorld = {
  controller: ReturnType<typeof createSharedEpochAnimationController<ModelElement>>;
};

function makeTrackedAnimation(
  state: ModelState,
  kind: "spin" | "other" | "transition",
  initialStart: number,
  extra: Partial<PinnableAnimation>,
): ModelAnimation {
  let currentStart: CSSNumberish | null = initialStart;
  return {
    kind,
    ...extra,
    get startTime() {
      return currentStart;
    },
    set startTime(next: CSSNumberish | null) {
      if (next === 0 && currentStart !== 0) {
        state.batchOps.push("write");
      }
      currentStart = next;
    },
  };
}

function createModelElement(state: ModelState, paired: boolean, startTime: number): ModelElement {
  const stoppedByReduce = paired && state.reduced;
  const spin = stoppedByReduce
    ? null
    : makeTrackedAnimation(state, "spin", startTime, { animationName: ANIMATION_NAME });
  const otherInitialStart = startTime + 11;
  const transitionInitialStart = startTime + 23;
  const element: ModelElement = {
    id: state.nextId++,
    connected: true,
    get isConnected() {
      return element.connected;
    },
    paired,
    spin,
    spinExpectedPinned: false,
    spinMountTime: stoppedByReduce ? null : startTime,
    otherAnimation: makeTrackedAnimation(state, "other", otherInitialStart, {
      animationName: "calm-motion-spinner-rest",
    }),
    otherInitialStart,
    transition: makeTrackedAnimation(state, "transition", transitionInitialStart, {
      transitionProperty: "border-color",
    }),
    transitionInitialStart,
    readCount: 0,
    getAnimations() {
      state.batchOps.push("read");
      element.readCount++;
      return [
        ...(element.spin ? [element.spin] : []),
        element.otherAnimation,
        element.transition,
      ];
    },
  };
  return element;
}

/**
 * Every read in a flush/repin batch must precede every write. A read after a
 * write triggers an extra forced UpdateLayoutTree in Chromium.
 */
function assertReadsBeforeWrites(ops: readonly BatchOp[]): void {
  let sawWrite = false;
  for (const op of ops) {
    if (op === "write") {
      sawWrite = true;
    } else if (sawWrite) {
      throw new Error(`Read occurred after write in batch: ${ops.join(",")}`);
    }
  }
}

function flushPending(model: ModelState): void {
  const flush = model.pendingFlush;
  if (!flush) {
    return;
  }
  model.pendingFlush = null;
  model.batchOps = [];
  flush();
  assertReadsBeforeWrites(model.batchOps);
  for (const element of model.elements) {
    if (element.connected && element.spin && (!element.paired || !model.calm)) {
      element.spinExpectedPinned = true;
    }
  }
}

function assertSettledInvariants(model: ModelState): void {
  for (const element of model.elements) {
    if (element.paired && model.reduced) {
      expect(element.spin).toBeNull();
    } else {
      expect(element.spin).not.toBeNull();
      if (element.spinExpectedPinned) {
        expect(element.spin!.startTime).toBe(0);
      } else {
        expect(element.spin!.startTime).toBe(element.spinMountTime);
      }
    }
    expect(element.otherAnimation.startTime).toBe(element.otherInitialStart);
    expect(element.transition.startTime).toBe(element.transitionInitialStart);
  }
}

class MountCommand implements fc.Command<ModelState, RealWorld> {
  constructor(
    private readonly paired: boolean,
    private readonly deltaMs: number,
    private readonly scheduleTwice: boolean,
  ) {}
  check(): boolean {
    return true;
  }
  run(model: ModelState, real: RealWorld): void {
    model.now += this.deltaMs;
    const element = createModelElement(model, this.paired, model.now);
    model.elements.push(element);
    real.controller.pin(element);
    if (this.scheduleTwice) {
      real.controller.pin(element);
    }
  }
  toString(): string {
    return `mount(${this.paired ? "paired" : "standalone"}, +${this.deltaMs}ms, dup=${this.scheduleTwice})`;
  }
}

class FlushCommand implements fc.Command<ModelState, RealWorld> {
  check(model: Readonly<ModelState>): boolean {
    return model.pendingFlush !== null;
  }
  run(model: ModelState): void {
    flushPending(model);
    assertSettledInvariants(model);
  }
  toString(): string {
    return "flush()";
  }
}

class UnmountCommand implements fc.Command<ModelState, RealWorld> {
  constructor(private readonly index: number) {}
  check(model: Readonly<ModelState>): boolean {
    return model.elements.length > 0;
  }
  run(model: ModelState): void {
    const slot = this.index % model.elements.length;
    const [removed] = model.elements.splice(slot, 1);
    if (removed) {
      removed.connected = false;
    }
  }
  toString(): string {
    return `unmount(${this.index})`;
  }
}

class RestartAnimationCommand implements fc.Command<ModelState, RealWorld> {
  constructor(
    private readonly index: number,
    private readonly deltaMs: number,
  ) {}
  check(model: Readonly<ModelState>): boolean {
    return model.elements.length > 0;
  }
  run(model: ModelState, real: RealWorld): void {
    const element = model.elements[this.index % model.elements.length]!;
    if (element.paired && model.reduced) {
      return;
    }
    model.now += this.deltaMs;
    if (element.spin) {
      element.spin.startTime = null;
    }
    element.spin = makeTrackedAnimation(model, "spin", model.now, { animationName: ANIMATION_NAME });
    element.spinMountTime = model.now;
    element.spinExpectedPinned = false;
    real.controller.pin(element);
  }
  toString(): string {
    return `restart(${this.index}, +${this.deltaMs}ms)`;
  }
}

class SwitchPairingCommand implements fc.Command<ModelState, RealWorld> {
  constructor(
    private readonly index: number,
    private readonly deltaMs: number,
  ) {}
  check(model: Readonly<ModelState>): boolean {
    return model.elements.length > 0;
  }
  run(model: ModelState, real: RealWorld): void {
    const element = model.elements[this.index % model.elements.length]!;
    model.now += this.deltaMs;
    element.paired = !element.paired;
    if (element.paired && model.reduced) {
      if (element.spin) {
        element.spin.startTime = null;
      }
      element.spin = null;
      element.spinMountTime = null;
      element.spinExpectedPinned = false;
    } else if (!element.spin) {
      element.spin = makeTrackedAnimation(model, "spin", model.now, { animationName: ANIMATION_NAME });
      element.spinMountTime = model.now;
      element.spinExpectedPinned = false;
    }
    real.controller.pin(element);
  }
  toString(): string {
    return `switchPairing(${this.index}, +${this.deltaMs}ms)`;
  }
}

class ToggleCalmCommand implements fc.Command<ModelState, RealWorld> {
  check(): boolean {
    return true;
  }
  run(model: ModelState, real: RealWorld): void {
    model.calm = !model.calm;
    if (!model.calm) {
      model.pendingFlush = null;
      model.batchOps = [];
      real.controller.repinAll();
      assertReadsBeforeWrites(model.batchOps);
      for (const element of model.elements) {
        if (element.spin) {
          element.spinExpectedPinned = true;
        }
      }
      assertSettledInvariants(model);
    }
  }
  toString(): string {
    return "toggleCalm()";
  }
}

class ToggleReducedMotionCommand implements fc.Command<ModelState, RealWorld> {
  constructor(private readonly deltaMs: number) {}
  check(): boolean {
    return true;
  }
  run(model: ModelState, real: RealWorld): void {
    model.now += this.deltaMs;
    model.reduced = !model.reduced;
    for (const element of model.elements) {
      if (!element.paired) {
        continue;
      }
      if (model.reduced) {
        if (element.spin) {
          element.spin.startTime = null;
        }
        element.spin = null;
        element.spinMountTime = null;
        element.spinExpectedPinned = false;
      } else {
        element.spin = makeTrackedAnimation(model, "spin", model.now, { animationName: ANIMATION_NAME });
        element.spinMountTime = model.now;
        element.spinExpectedPinned = false;
      }
    }
    if (!model.reduced) {
      model.pendingFlush = null;
      model.batchOps = [];
      real.controller.repinAll();
      assertReadsBeforeWrites(model.batchOps);
      for (const element of model.elements) {
        if (element.spin && (!element.paired || !model.calm)) {
          element.spinExpectedPinned = true;
        }
      }
      assertSettledInvariants(model);
    }
  }
  toString(): string {
    return `toggleReducedMotion(+${this.deltaMs}ms)`;
  }
}

function makeHarness(initialCalm: boolean, initialReduced: boolean) {
  const model: ModelState = {
    nextId: 1,
    now: 100,
    calm: initialCalm,
    reduced: initialReduced,
    elements: [],
    pendingFlush: null,
    batchOps: [],
  };
  const controller = createSharedEpochAnimationController<ModelElement>(
    {
      selector: ".pending-spinner",
      animationName: ANIMATION_NAME,
      respectsCalmMotion: (element) => element.paired,
    },
    {
      isCalmMotion: () => model.calm,
      queryElements: () => model.elements,
      scheduleFlush: (flush) => {
        model.pendingFlush = flush;
      },
    },
  );
  return { model, controller };
}

describe("createSharedEpochAnimationController model", () => {
  it("batches all getAnimations reads before any startTime write across mounted elements", () => {
    // Regression for interleaved read-write style thrashing (N forced UpdateLayoutTree flushes).
    const { model, controller } = makeHarness(false, false);
    const elements = [
      createModelElement(model, true, 500),
      createModelElement(model, false, 900),
      createModelElement(model, true, 1400),
    ];
    model.elements.push(...elements);
    for (const element of elements) {
      controller.pin(element);
      controller.pin(element); // duplicate scheduling must deduplicate
    }

    flushPending(model);
    expect(model.batchOps).toEqual(["read", "read", "read", "write", "write", "write"]);
    expect(elements.map((element) => element.readCount)).toEqual([1, 1, 1]);
    expect(elements.map((element) => element.spin?.startTime)).toEqual([0, 0, 0]);

    // Re-pinning already-pinned elements does zero reads and zero writes.
    model.batchOps = [];
    controller.repinAll();
    expect(model.batchOps).toEqual([]);
  });

  it("skips disconnected elements that unmount before a scheduled flush runs", () => {
    const { model, controller } = makeHarness(false, false);
    const detached = createModelElement(model, true, 500);
    const live = createModelElement(model, true, 700);
    model.elements.push(detached, live);
    controller.pin(detached);
    controller.pin(live);
    detached.connected = false;

    flushPending(model);
    expect(detached.readCount).toBe(0);
    expect(detached.spin?.startTime).toBe(500);
    expect(live.readCount).toBe(1);
    expect(live.spin?.startTime).toBe(0);
  });

  it("respects Calm motion turned on between mount and microtask flush", () => {
    const { model, controller } = makeHarness(false, false);
    const paired = createModelElement(model, true, 500);
    const standalone = createModelElement(model, false, 700);
    model.elements.push(paired, standalone);
    controller.pin(paired);
    controller.pin(standalone);

    model.calm = true;
    flushPending(model);
    expect(paired.spin?.startTime).toBe(500);
    expect(standalone.spin?.startTime).toBe(0);
  });

  it("keeps every infinite animation pinned to epoch 0 with read-before-write batching across all transitions", () => {
    const commandArb = fc.commands(
      [
        fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 5000 }), fc.boolean()).map(
          ([paired, delta, dup]) => new MountCommand(paired, delta, dup),
        ),
        fc.constant(new FlushCommand()),
        fc.nat(10).map((index) => new UnmountCommand(index)),
        fc.tuple(fc.nat(10), fc.integer({ min: 1, max: 5000 })).map(
          ([index, delta]) => new RestartAnimationCommand(index, delta),
        ),
        fc.tuple(fc.nat(10), fc.integer({ min: 1, max: 5000 })).map(
          ([index, delta]) => new SwitchPairingCommand(index, delta),
        ),
        fc.constant(new ToggleCalmCommand()),
        fc.integer({ min: 1, max: 5000 }).map((delta) => new ToggleReducedMotionCommand(delta)),
      ],
      { maxCommands: 40, size: "max" },
    );

    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), commandArb, (initialCalm, initialReduced, commands) => {
        const { model, controller } = makeHarness(initialCalm, initialReduced);
        fc.modelRun(() => ({ model, real: { controller } }), commands);
        // Drain any remaining scheduled microtask batch and verify final settled state.
        flushPending(model);
        assertSettledInvariants(model);
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 100) },
    );
  });
});
