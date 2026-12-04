import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  factoryActionSentForHead,
  readFactoryHandoffs,
  rememberFactoryHandoff,
} from "../factory-handoffs";
import {
  factoryPrActionPrompt,
  factoryPrNextAction,
  type FactoryPrActionKind,
  type FactoryPrState,
  type FactoryPrThreadState,
} from "../factory-pr-next-action";

/**
 * The rules in `factory-pr-next-action.ts`, as Harold hit them on a live PR:
 * a thread mid-turn was offered the same orange button again, an attached,
 * green PR with no feedback got a wall of text asking it to attach itself,
 * address feedback, rerun passing checks and run Decisions, and closing the
 * hover card forgot what had been sent.
 */

const PR = "https://github.com/northwind-labs/Aster/pull/736";
const CHECK_NAMES = ["unit", "lint", "e2e-macos", "typecheck"] as const;
const PROMPT_ACTIONS = ["fix_ci", "rebase", "fix_findings", "check_ci", "start_thread"] as const;
const ACTIONS: readonly FactoryPrActionKind[] = ["start_review", ...PROMPT_ACTIONS];

const threadArb: fc.Arbitrary<FactoryPrThreadState> = fc.oneof(
  fc.record({
    kind: fc.constant("attached" as const),
    turnRunning: fc.boolean(),
    offline: fc.boolean(),
    canMessage: fc.boolean(),
    canStartReview: fc.boolean(),
  }),
  fc.record({ kind: fc.constant("none" as const), canStartThread: fc.boolean() }),
);

/** States the board can produce: the ready verdict implies green checks, a settled review and no conflict. */
const stateArb: fc.Arbitrary<FactoryPrState> = fc.record({
  open: fc.boolean(),
  headOid: fc.option(fc.constantFrom("a".repeat(40), "b".repeat(40)), { nil: undefined }),
  baseRef: fc.option(fc.constantFrom("main", "release/2.0"), { nil: undefined }),
  ci: fc.constantFrom("passed" as const, "failed" as const, "pending" as const, "unknown" as const),
  failing: fc.subarray([...CHECK_NAMES]),
  conflicting: fc.boolean(),
  review: fc.constantFrom("settled" as const, "missing" as const, "running" as const, "open_findings" as const, "unknown" as const),
  openFindings: fc.integer({ min: 1, max: 5 }),
  inMergeQueue: fc.boolean(),
  boardReady: fc.boolean(),
  thread: threadArb,
  agentRunning: fc.boolean(),
  sentForHead: fc.option(fc.constantFrom(...ACTIONS), { nil: undefined }),
}).map(({ failing, boardReady, openFindings, agentRunning, sentForHead, ...rest }) => ({
  ...rest,
  failingChecks: rest.ci === "failed" ? failing : [],
  ...(rest.review === "open_findings" ? { openFindings } : {}),
  readyToLand: boardReady && rest.ci === "passed" && rest.review === "settled" && !rest.conflicting,
  ...(agentRunning ? { agentRunning } : {}),
  ...(sentForHead ? { sentForHead } : {}),
}));

/** The same states, narrowed to an open PR whose attached thread is idle and can take any step. */
const idleAttachedArb: fc.Arbitrary<FactoryPrState> = stateArb.map(({ sentForHead: _sent, agentRunning: _agent, ...state }) => ({
  ...state,
  open: true,
  inMergeQueue: false,
  review: state.review === "running" ? "missing" : state.review,
  thread: { kind: "attached", turnRunning: false, offline: false, canMessage: true, canStartReview: true },
}));

describe("factoryPrNextAction", () => {
  it("never offers a step while a turn, an agent or a managed review is running", () => {
    fc.assert(fc.property(stateArb, (state) => {
      fc.pre((state.thread.kind === "attached" && state.thread.turnRunning) || state.agentRunning === true || state.review === "running");
      const next = factoryPrNextAction(state);
      expect(next.type).toBe("status");
      if (state.open && !(state.thread.kind === "attached" && state.thread.offline)) {
        expect(next.type === "status" && next.live).toBe(true);
        expect(next.label).toMatch(/running/i);
      }
    }));
  });

  it("never offers preparation for a PR that is ready to land", () => {
    fc.assert(fc.property(stateArb, (state) => {
      fc.pre(state.readyToLand || (state.ci === "passed" && state.review === "settled" && !state.conflicting));
      expect(factoryPrNextAction(state).type).toBe("status");
    }));
  });

  it("starts PwrAgent's own review for a green, unreviewed PR whose idle thread can run one", () => {
    fc.assert(fc.property(idleAttachedArb, (idle) => {
      const state: FactoryPrState = { ...idle, ci: "passed", failingChecks: [], review: "missing", conflicting: false, readyToLand: false };
      expect(factoryPrNextAction(state)).toEqual({ type: "dispatch", action: "start_review", label: "Start managed review" });
    }));
  });

  it("offers one step per unmet gate, in order: conflicts, failing checks, findings, review", () => {
    fc.assert(fc.property(idleAttachedArb, (state) => {
      const next = factoryPrNextAction(state);
      const expected: FactoryPrActionKind | undefined = state.conflicting ? "rebase"
        : state.ci === "failed" ? "fix_ci"
          : state.review === "open_findings" ? "fix_findings"
            : state.readyToLand || (state.ci === "passed" && state.review === "settled") ? undefined
              : state.ci === "pending" ? undefined
                : state.ci === "unknown" ? "check_ci"
                  : state.review === "missing" ? "start_review" : undefined;
      expect(next.type === "dispatch" ? next.action : undefined).toBe(expected);
    }));
  });

  it("says to choose a thread, and offers nothing, when several threads own the PR", () => {
    fc.assert(fc.property(idleAttachedArb, (idle) => {
      const state: FactoryPrState = {
        ...idle,
        thread: { kind: "attached", turnRunning: false, offline: false, canMessage: false, canStartReview: false, ownerAmbiguous: true },
      };
      const next = factoryPrNextAction(state);
      expect(next.type).toBe("status");
      if (next.type === "status" && next.status === "unavailable") expect(next.label).toMatch(/ · choose its thread$/);
    }));
  });

  it("never offers a step again once it was sent for the current head", () => {
    fc.assert(fc.property(stateArb, (state) => {
      const { sentForHead: _sent, ...unsent } = state;
      const first = factoryPrNextAction(unsent);
      fc.pre(first.type === "dispatch");
      const again = factoryPrNextAction({ ...unsent, sentForHead: first.type === "dispatch" ? first.action : undefined });
      expect(again.type).toBe("status");
      expect(again.type === "status" && again.status).toBe("sent");
    }));
  });
});

describe("factoryPrActionPrompt", () => {
  const feedbackArb = fc.option(fc.constantFrom("", "   ", "Cover the retry path", "Keep the API stable"), { nil: undefined });

  it("never asks an attached thread to attach the PR, and never asks for Decisions or a merge card", () => {
    fc.assert(fc.property(stateArb, fc.constantFrom(...PROMPT_ACTIONS), feedbackArb, (state, action, feedback) => {
      const prompt = factoryPrActionPrompt(action, PR, state, feedback);
      expect(prompt).not.toMatch(/decisions_invoke|factory_pr_review_v1|merge_pull_request|add_todo/);
      if (action !== "start_thread") expect(prompt).not.toMatch(/attach_thread_pull_request/);
      expect(prompt).toContain("Leave the merge to me.");
    }));
  });

  it("mentions a note only when the operator typed one", () => {
    fc.assert(fc.property(stateArb, fc.constantFrom(...PROMPT_ACTIONS), feedbackArb, (state, action, feedback) => {
      const prompt = factoryPrActionPrompt(action, PR, state, feedback);
      if (!feedback?.trim()) {
        expect(prompt).not.toMatch(/feedback|My note/i);
      } else {
        expect(prompt).toContain(`My note: ${feedback.trim()}`);
      }
    }));
  });

  it("names only the failing checks, and never asks for checks that already passed", () => {
    fc.assert(fc.property(stateArb, fc.constantFrom(...PROMPT_ACTIONS), (state, action) => {
      const prompt = factoryPrActionPrompt(action, PR, state);
      for (const name of CHECK_NAMES) {
        if (!state.failingChecks.includes(name)) expect(prompt).not.toContain(name);
      }
      if (state.ci === "passed" && action === "start_thread") {
        expect(prompt).not.toMatch(/failing checks|check results|When the checks pass/);
      }
    }));
  });

  it("asks a new thread only for what the PR is missing", () => {
    fc.assert(fc.property(stateArb, (state) => {
      const prompt = factoryPrActionPrompt("start_thread", PR, state);
      expect(prompt.includes("Rebase onto")).toBe(state.conflicting);
      expect(prompt.includes("Fix the failing checks")).toBe(state.ci === "failed");
      expect(prompt.includes("Read the check results")).toBe(state.ci === "unknown");
      expect(prompt.includes("open on the PR")).toBe(state.review === "open_findings");
      expect(prompt.includes("start_review")).toBe(state.review === "missing" || state.review === "unknown");
    }));
  });

  it("Harold's PwrGit#736: an attached, green PR with a review card gets a native review, not a macro", () => {
    const state: FactoryPrState = {
      open: true,
      headOid: "c".repeat(40),
      ci: "passed",
      failingChecks: [],
      conflicting: false,
      review: "missing",
      inMergeQueue: false,
      readyToLand: false,
      thread: { kind: "attached", turnRunning: false, offline: false, canMessage: true, canStartReview: true },
    };
    expect(factoryPrNextAction(state)).toEqual({ type: "dispatch", action: "start_review", label: "Start managed review" });
    // Mid-turn after sending: live status, no button.
    expect(factoryPrNextAction({ ...state, thread: { ...state.thread, turnRunning: true } as FactoryPrThreadState }))
      .toEqual({ type: "status", status: "turn_running", label: "Turn running in thread…", live: true });
  });
});

describe("persisted handoffs", () => {
  const savedWindow = (globalThis as { window?: unknown }).window;
  afterEach(() => {
    (globalThis as { window?: unknown }).window = savedWindow;
  });

  function installMemoryStorage() {
    const store = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
        removeItem: (key: string) => { store.delete(key); },
        clear: () => { store.clear(); },
      },
      dispatchEvent: () => true,
    };
  }

  type Op =
    | { kind: "send"; action: FactoryPrActionKind; projectKey?: string }
    | { kind: "send_failed"; projectKey?: string }
    | { kind: "remount" }
    | { kind: "push"; head: string };

  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      kind: fc.constant("send" as const),
      action: fc.constantFrom(...ACTIONS),
      projectKey: fc.option(fc.constantFrom("directory:/aster", "directory:/private/var/aster"), { nil: undefined }),
    }),
    fc.record({
      kind: fc.constant("send_failed" as const),
      projectKey: fc.option(fc.constant("directory:/aster"), { nil: undefined }),
    }),
    fc.constant({ kind: "remount" as const }),
    fc.record({ kind: fc.constant("push" as const), head: fc.constantFrom("a".repeat(40), "b".repeat(40), "c".repeat(40)) }),
  );

  it("survive a remount for the same head and reset when the head changes", async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), async (ops) => {
      installMemoryStorage();
      // Model: the last step sent for the PR, and the head it was sent for.
      let model: { head: string; action?: FactoryPrActionKind } | undefined;
      let head = "a".repeat(40);
      // What a drawer that mounted now would read.
      let mounted = readFactoryHandoffs();
      const pr = { url: PR, number: 736, title: "Fix the thing" };
      for (const op of ops) {
        if (op.kind === "send") {
          await rememberFactoryHandoff(op.projectKey, pr, "pwragent://thread/t1?backend=codex", {
            delivery: "started", headOid: head, action: op.action,
          });
          model = { head, action: op.action };
        } else if (op.kind === "send_failed") {
          // A first turn that never started is not a sent step.
          await rememberFactoryHandoff(op.projectKey, pr, "pwragent://thread/t1?backend=codex", { delivery: "attention" });
          model = { head };
        } else if (op.kind === "remount") {
          mounted = readFactoryHandoffs();
        } else {
          head = op.head;
        }
        if (op.kind !== "push") mounted = readFactoryHandoffs();
        const expected = model && model.head === head ? model.action : undefined;
        expect(factoryActionSentForHead(mounted, PR, head)).toBe(expected);
      }
    }));
  });
});
