import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { deriveEnvironmentChoice, type EnvironmentSelection } from "../details-model";
import { createEnvironmentSelectionStore } from "../environment-selection-store";

/**
 * The window's in-flight environment choices, which the composer's Run split
 * and Details › Thread › Environment both read and write. Commands are what
 * the window sees: the operator choosing on the shown thread, the call
 * returning or failing, the thread's runtime changing (its own choice's
 * event, late or early, or another window's), the operator switching
 * threads, and the operator dismissing a failure (or running a command,
 * which moves on from it). Every surface showing a thread settles its
 * choice on render, and reports its latest choice's failure until then.
 */

type ThreadId = "thread-1" | "thread-2";
type EnvironmentId = "env-a" | "env-b" | undefined;

type Call = {
  selection: EnvironmentSelection;
  /** The owner records the choice after setup exits; its event may beat the response. */
  eventDelivered: boolean;
  outcome?: "returned" | "failed";
};

/** What the operator was promised about a thread's choice. */
type Promised =
  | { status: "calling"; environmentId: EnvironmentId }
  | { status: "awaiting"; environmentId: EnvironmentId; previousEnvironmentId: EnvironmentId }
  | { status: "done" };

type Command =
  | { kind: "show"; threadId: ThreadId }
  | { kind: "choose"; environmentId: EnvironmentId }
  | { kind: "return"; index: number }
  | { kind: "fail"; index: number }
  | { kind: "deliver"; index: number }
  | { kind: "otherWindow"; threadId: ThreadId; environmentId: EnvironmentId }
  | { kind: "dismiss" };

const threadIdArb = fc.constantFrom<ThreadId>("thread-1", "thread-2");
const environmentIdArb = fc.constantFrom<EnvironmentId>("env-a", "env-b", undefined);
const commandArb: fc.Arbitrary<Command> = fc.oneof(
  threadIdArb.map((threadId) => ({ kind: "show" as const, threadId })),
  environmentIdArb.map((environmentId) => ({ kind: "choose" as const, environmentId })),
  // An index into the calls made so far, wrapped: every call stays reachable.
  fc.nat().map((index) => ({ kind: "return" as const, index })),
  fc.nat().map((index) => ({ kind: "fail" as const, index })),
  fc.nat().map((index) => ({ kind: "deliver" as const, index })),
  fc.record({ threadId: threadIdArb, environmentId: environmentIdArb })
    .map((command) => ({ kind: "otherWindow" as const, ...command })),
  fc.constant({ kind: "dismiss" as const }),
);

function run(commands: readonly Command[]): void {
  const store = createEnvironmentSelectionStore();
  const runtime: Record<ThreadId, EnvironmentId> = { "thread-1": "env-a", "thread-2": undefined };
  const promised: Record<ThreadId, Promised> = {
    "thread-1": { status: "done" },
    "thread-2": { status: "done" },
  };
  /** The message each thread's surfaces report for its failed choice. */
  const reported: Record<ThreadId, string | undefined> = {
    "thread-1": undefined,
    "thread-2": undefined,
  };
  const calls: Call[] = [];
  let shown: ThreadId = "thread-1";
  const thread = (threadId: ThreadId) => ({ source: "codex" as const, id: threadId });
  const choiceOf = (threadId: ThreadId) => deriveEnvironmentChoice({
    thread: thread(threadId),
    selection: store.get(thread(threadId)),
    runtimeEnvironmentId: runtime[threadId],
  });
  /** Only the latest choice on a thread is the one the operator sees. */
  const latest = (call: Call): boolean => calls.filter((other) =>
    other.selection.threadId === call.selection.threadId).at(-1) === call;

  for (const command of commands) {
    switch (command.kind) {
      case "show":
        shown = command.threadId;
        break;
      case "choose": {
        // Both surfaces hold their controls while a call is out.
        if (choiceOf(shown).busy) break;
        const selection: EnvironmentSelection = {
          backend: "codex",
          threadId: shown,
          environmentId: command.environmentId,
          previousEnvironmentId: runtime[shown],
        };
        store.choose(selection);
        calls.push({ selection, eventDelivered: false });
        reported[shown] = undefined;
        promised[shown] = { status: "calling", environmentId: command.environmentId };
        break;
      }
      case "return":
      case "fail":
      case "deliver": {
        const call = calls.length > 0 ? calls[command.index % calls.length] : undefined;
        if (!call) break;
        const threadId = call.selection.threadId as ThreadId;
        if (command.kind === "deliver") {
          // A failed choice is never recorded.
          if (call.eventDelivered || call.outcome === "failed") break;
          call.eventDelivered = true;
          runtime[threadId] = call.selection.environmentId as EnvironmentId;
          break;
        }
        if (call.outcome) break;
        if (command.kind === "fail") {
          if (call.eventDelivered) break;
          call.outcome = "failed";
          const message = `call ${calls.indexOf(call)} failed`;
          store.fail(call.selection, message);
          if (latest(call)) {
            promised[threadId] = { status: "done" };
            reported[threadId] = message;
          }
          break;
        }
        call.outcome = "returned";
        store.apply(call.selection);
        if (latest(call)) {
          promised[threadId] = {
            status: "awaiting",
            environmentId: call.selection.environmentId as EnvironmentId,
            previousEnvironmentId: call.selection.previousEnvironmentId as EnvironmentId,
          };
        }
        break;
      }
      case "otherWindow":
        runtime[command.threadId] = command.environmentId;
        break;
      case "dismiss":
        store.dismiss(thread(shown));
        reported[shown] = undefined;
        break;
    }

    // The shown thread renders; its surfaces settle what its runtime reports.
    store.settle(thread(shown), runtime[shown]);
    const expected = promised[shown];
    if (
      expected.status === "awaiting"
      && (runtime[shown] === expected.environmentId || runtime[shown] !== expected.previousEnvironmentId)
    ) {
      promised[shown] = { status: "done" };
    }

    const choice = choiceOf(shown);
    const now = promised[shown];
    if (now.status === "calling") {
      expect(choice).toMatchObject({ environmentId: now.environmentId, busy: true });
    } else if (now.status === "awaiting") {
      expect(choice).toMatchObject({ environmentId: now.environmentId, busy: false });
    } else {
      expect(choice).toMatchObject({ environmentId: runtime[shown], busy: false, pending: undefined });
    }
    expect(store.failure(thread(shown))?.message).toBe(reported[shown]);
  }
}

describe("the window's in-flight environment choices", () => {
  it("hold each thread's choice until its runtime catches up, across thread switches", () => {
    fc.assert(fc.property(fc.array(commandArb, { minLength: 4, maxLength: 24, size: "max" }), (commands) => {
      run(commands);
    }));
  });

  // The old composer dropped this one on the switch: the hidden thread's
  // runtime read as "no environment", which is not the one it replaced.
  it("keeps a hidden thread's applied choice to clear its environment", () => {
    run([
      { kind: "choose", environmentId: undefined },
      { kind: "return", index: 0 },
      { kind: "show", threadId: "thread-2" },
      { kind: "show", threadId: "thread-1" },
    ]);
  });

  // Both surfaces read the failure from the thread, so it must outlive a
  // switch away and back, and stay off the other thread.
  it("reports a failed choice on its own thread only, across a switch", () => {
    run([
      { kind: "choose", environmentId: "env-b" },
      { kind: "fail", index: 0 },
      { kind: "show", threadId: "thread-2" },
      { kind: "show", threadId: "thread-1" },
      { kind: "dismiss" },
    ]);
  });

  it("lets go when another window moves the thread on, then shows a move back", () => {
    run([
      { kind: "choose", environmentId: "env-b" },
      { kind: "return", index: 0 },
      { kind: "otherWindow", threadId: "thread-1", environmentId: undefined },
      { kind: "otherWindow", threadId: "thread-1", environmentId: "env-a" },
    ]);
  });
});
