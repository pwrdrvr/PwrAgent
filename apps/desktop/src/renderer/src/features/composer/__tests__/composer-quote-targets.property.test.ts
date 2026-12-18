import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  readComposerQuoteTarget,
  registerComposerQuoteTarget,
  type ComposerQuoteTarget,
} from "../composer-quote-targets";

// Composers mount and unmount in any order, a React effect cleanup can run
// twice under StrictMode, and one target function can be registered under a
// thread more than once. The promise: a thread's quotes go to the newest
// registration still in place, and an unregister removes that one
// registration, never another.

type Command =
  | { kind: "register"; key: string; target: number }
  | { kind: "unregister"; handle: number }
  | { kind: "read"; key: string };

const KEYS = ["codex:a", "codex:b"];
const command: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("register" as const),
    key: fc.constantFrom(...KEYS),
    target: fc.integer({ min: 0, max: 2 }),
  }),
  fc.record({ kind: fc.constant("unregister" as const), handle: fc.integer({ min: 0, max: 7 }) }),
  fc.record({ kind: fc.constant("read" as const), key: fc.constantFrom(...KEYS) }),
);

function replay(commands: Command[]): void {
  const targets: ComposerQuoteTarget[] = [() => true, () => true, () => true];
  const handles: Array<() => void> = [];
  const model: Array<{ handle: number; key: string; target: number }> = [];
  try {
    for (const [step, cmd] of commands.entries()) {
      if (cmd.kind === "register") {
        handles.push(registerComposerQuoteTarget(cmd.key, targets[cmd.target]));
        model.push({ handle: handles.length - 1, key: cmd.key, target: cmd.target });
      } else if (cmd.kind === "unregister") {
        const unregister = handles[cmd.handle];
        if (!unregister) continue;
        unregister();
        const at = model.findIndex((entry) => entry.handle === cmd.handle);
        if (at !== -1) model.splice(at, 1);
      }
      for (const key of KEYS) {
        const expected = model.filter((entry) => entry.key === key).at(-1);
        expect({ step, key, target: readComposerQuoteTarget(key) }).toEqual({
          step,
          key,
          target: expected ? targets[expected.target] : undefined,
        });
      }
    }
  } finally {
    for (const unregister of handles) unregister();
  }
}

describe("composer quote target registry model", () => {
  // Shrunk counterexample: one target function registered twice for a thread
  // (a composer re-registering before its old cleanup ran); removing one
  // registration removed both.
  it("keeps the second registration of the same target after the first leaves", () => {
    replay([
      { kind: "register", key: "codex:a", target: 0 },
      { kind: "register", key: "codex:a", target: 0 },
      { kind: "unregister", handle: 0 },
    ]);
  });

  // Shrunk counterexample: an unregister run twice (StrictMode cleanup) took
  // out a later registration of the same target.
  it("ignores an unregister that already ran", () => {
    replay([
      { kind: "register", key: "codex:a", target: 0 },
      { kind: "unregister", handle: 0 },
      { kind: "register", key: "codex:a", target: 0 },
      { kind: "unregister", handle: 0 },
    ]);
  });

  it("routes every read to the newest registration still in place", () => {
    fc.assert(
      fc.property(fc.array(command, { minLength: 1, maxLength: 16, size: "max" }), replay),
    );
  });
});
