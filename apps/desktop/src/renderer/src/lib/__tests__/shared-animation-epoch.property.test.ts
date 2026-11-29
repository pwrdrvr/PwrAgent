import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createSharedEpochAnimationController,
  type PinnableAnimation,
  type PinnableElement,
} from "../shared-animation-epoch";

const ANIMATION_NAME = "pending-spinner-spin";

type ModelElement = PinnableElement & {
  id: number;
  paired: boolean;
  spin: PinnableAnimation | null;
  spinExpectedPinned: boolean;
  spinMountTime: number | null;
  otherAnimation: PinnableAnimation;
  otherInitialStart: number;
  transition: PinnableAnimation;
  transitionInitialStart: number;
};

type ModelState = {
  nextId: number;
  now: number;
  calm: boolean;
  reduced: boolean;
  elements: ModelElement[];
};

type RealWorld = {
  controller: ReturnType<typeof createSharedEpochAnimationController<ModelElement>>;
};

function createModelElement(state: ModelState, paired: boolean, startTime: number): ModelElement {
  const stoppedByReduce = paired && state.reduced;
  const spin: PinnableAnimation | null = stoppedByReduce
    ? null
    : { animationName: ANIMATION_NAME, startTime };
  const otherInitialStart = startTime + 11;
  const transitionInitialStart = startTime + 23;
  const element: ModelElement = {
    id: state.nextId++,
    paired,
    spin,
    spinExpectedPinned: !stoppedByReduce && (!paired || !state.calm),
    spinMountTime: stoppedByReduce ? null : startTime,
    otherAnimation: { animationName: "calm-motion-spinner-rest", startTime: otherInitialStart },
    otherInitialStart,
    transition: { transitionProperty: "border-color", startTime: transitionInitialStart },
    transitionInitialStart,
    getAnimations() {
      return [
        ...(element.spin ? [element.spin] : []),
        element.otherAnimation,
        element.transition,
      ];
    },
  };
  return element;
}

function assertInvariants(model: ModelState): void {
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
  ) {}
  check(): boolean {
    return true;
  }
  run(model: ModelState, real: RealWorld): void {
    model.now += this.deltaMs;
    const element = createModelElement(model, this.paired, model.now);
    model.elements.push(element);
    real.controller.pin(element);
    assertInvariants(model);
  }
  toString(): string {
    return `mount(${this.paired ? "paired" : "standalone"}, +${this.deltaMs}ms)`;
  }
}

class UnmountCommand implements fc.Command<ModelState, RealWorld> {
  constructor(private readonly index: number) {}
  check(model: Readonly<ModelState>): boolean {
    return model.elements.length > 0;
  }
  run(model: ModelState): void {
    const slot = this.index % model.elements.length;
    model.elements.splice(slot, 1);
    assertInvariants(model);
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
    element.spin = { animationName: ANIMATION_NAME, startTime: model.now };
    element.spinMountTime = model.now;
    element.spinExpectedPinned = !element.paired || !model.calm;
    real.controller.pin(element);
    assertInvariants(model);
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
      element.spin = { animationName: ANIMATION_NAME, startTime: model.now };
      element.spinMountTime = model.now;
      element.spinExpectedPinned = !element.paired || !model.calm;
    } else if (!element.paired) {
      element.spinExpectedPinned = true;
    }
    real.controller.pin(element);
    assertInvariants(model);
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
      for (const element of model.elements) {
        if (element.spin) {
          element.spinExpectedPinned = true;
        }
      }
      real.controller.repinAll();
    }
    assertInvariants(model);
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
        element.spin = { animationName: ANIMATION_NAME, startTime: model.now };
        element.spinMountTime = model.now;
        element.spinExpectedPinned = !model.calm;
      }
    }
    real.controller.repinAll();
    assertInvariants(model);
  }
  toString(): string {
    return `toggleReducedMotion(+${this.deltaMs}ms)`;
  }
}

describe("createSharedEpochAnimationController model", () => {
  it("keeps every infinite animation pinned to epoch 0 across mounts, restarts, pairing changes, and motion flips", () => {
    const commandArb = fc.commands(
      [
        fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 5000 })).map(
          ([paired, delta]) => new MountCommand(paired, delta),
        ),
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
      { maxCommands: 40 },
    );

    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), commandArb, (initialCalm, initialReduced, commands) => {
        const model: ModelState = {
          nextId: 1,
          now: 100,
          calm: initialCalm,
          reduced: initialReduced,
          elements: [],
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
          },
        );
        fc.modelRun(() => ({ model, real: { controller } }), commands);
      }),
    );
  });
});
