import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  factorySentStepIndex,
  readFactoryHandoffs,
  rememberFactoryBriefHandoff,
  rememberFactoryHandoff,
} from "../factory-handoffs";
import {
  backendCanStartReview,
  factoryPrActionPrompt,
  factoryPrNextAction,
  type FactoryBackendReviewCatalogs,
  type FactoryBackendReviewTarget,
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
      const next = factoryPrNextAction(state);
      expect(next.type === "status" || next.action === "merge").toBe(true);
    }));
  });

  it("offers a direct merge action for every open ready-to-land PR with a known head when direct merge is enabled", () => {
    fc.assert(fc.property(idleAttachedArb, (idle) => {
      const state: FactoryPrState = {
        ...idle,
        open: true,
        headOid: "a".repeat(40),
        ci: "passed",
        failingChecks: [],
        conflicting: false,
        review: "settled",
        readyToLand: true,
        inMergeQueue: false,
        canMerge: true,
      } as FactoryPrState;
      const next = factoryPrNextAction(state);
      expect(next.type).toBe("dispatch");
      expect(next.type === "dispatch" && next.action).toBe("merge");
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

function makeBackendSummary(kind: AppServerBackendKind, startReview?: boolean): BackendSummary {
  return {
    kind,
    label: kind,
    available: true,
    methods: [],
    executionModes: [],
    capabilities: {
      listThreads: true,
      createThread: true,
      resumeThread: true,
      renameThread: true,
      readThread: true,
      startTurn: true,
      ...(startReview === undefined ? {} : { startReview }),
      interruptTurn: true,
      steerTurn: true,
      transcriptPagination: true,
      toolUse: true,
      approvalRequests: true,
      multiDirectoryThreads: true,
    },
  };
}

const NON_CODEX_BACKENDS = ["claude", "acp:kimi", "acp:antigravity", "acp:grok"] as const;
const FEDERATION_TARGETS: readonly (FederationTarget | undefined)[] = [
  undefined,
  { scope: "local" },
  { scope: "remote", instanceId: "peer-studio" },
  { scope: "remote", instanceId: "peer-linux" },
];

describe("backendCanStartReview", () => {
  const nonCodexArb = fc.constantFrom<AppServerBackendKind>(...NON_CODEX_BACKENDS);
  const targetScopeArb = fc.constantFrom(...FEDERATION_TARGETS);
  const startReviewFlagArb = fc.constantFrom<boolean | undefined>(true, false, undefined);

  it("never gives start_review to a backend without review support on its owning instance", () => {
    fc.assert(fc.property(
      stateArb,
      nonCodexArb,
      targetScopeArb,
      fc.constantFrom<false | undefined>(false, undefined),
      fc.boolean(),
      fc.boolean(),
      (state, backend, federationTarget, ownerFlag, ownerLoaded, otherInstanceSupports) => {
        const target: FactoryBackendReviewTarget = {
          backend,
          ...(federationTarget ? { federationTarget } : {}),
        };
        const remoteId = federationTarget?.scope === "remote" ? federationTarget.instanceId : undefined;
        const ownerSummaries = ownerLoaded ? [makeBackendSummary(backend, ownerFlag)] : undefined;
        const otherSummaries = [makeBackendSummary(backend, otherInstanceSupports)];
        const remote = new Map<string, readonly BackendSummary[]>();
        if (remoteId) {
          if (ownerSummaries) remote.set(remoteId, ownerSummaries);
          remote.set(remoteId === "peer-studio" ? "peer-linux" : "peer-studio", otherSummaries);
        } else {
          remote.set("peer-studio", otherSummaries);
        }
        const catalogs: FactoryBackendReviewCatalogs = {
          ...(remoteId ? { local: otherSummaries } : ownerSummaries ? { local: ownerSummaries } : {}),
          remote,
        };
        const canStartReview = backendCanStartReview(target, catalogs);
        expect(canStartReview).toBe(false);
        const next = factoryPrNextAction({
          ...state,
          thread: state.thread.kind === "attached"
            ? { ...state.thread, canStartReview }
            : { kind: "attached", turnRunning: false, offline: false, canMessage: true, canStartReview },
        });
        expect(next.type === "dispatch" && next.action === "start_review").toBe(false);
      },
    ));
  });

  it("always gives Codex start_review on a green, unreviewed PR with an idle thread, even while loading", () => {
    fc.assert(fc.property(
      idleAttachedArb,
      targetScopeArb,
      fc.boolean(),
      (idle, federationTarget, loaded) => {
        const target: FactoryBackendReviewTarget = {
          backend: "codex",
          ...(federationTarget ? { federationTarget } : {}),
        };
        const catalogs: FactoryBackendReviewCatalogs | undefined = loaded
          ? { local: [], remote: new Map() }
          : undefined;
        const canStartReview = backendCanStartReview(target, catalogs);
        expect(canStartReview).toBe(true);
        const state: FactoryPrState = {
          ...idle,
          ci: "passed",
          failingChecks: [],
          review: "missing",
          conflicting: false,
          readyToLand: false,
          thread: { kind: "attached", turnRunning: false, offline: false, canMessage: true, canStartReview },
        };
        expect(factoryPrNextAction(state)).toEqual({
          type: "dispatch",
          action: "start_review",
          label: "Start managed review",
        });
      },
    ));
  });

  it("offers start_review for a non-Codex backend iff its owning instance loaded capabilities.startReview === true", () => {
    fc.assert(fc.property(
      idleAttachedArb,
      nonCodexArb,
      targetScopeArb,
      fc.boolean(),
      startReviewFlagArb,
      startReviewFlagArb,
      (idle, backend, federationTarget, ownerLoaded, localFlag, remoteFlag) => {
        const target: FactoryBackendReviewTarget = {
          backend,
          ...(federationTarget ? { federationTarget } : {}),
        };
        const remoteId = federationTarget?.scope === "remote" ? federationTarget.instanceId : undefined;
        const remote = new Map<string, readonly BackendSummary[]>();
        if (remoteId && ownerLoaded) {
          remote.set(remoteId, [makeBackendSummary(backend, remoteFlag)]);
        }
        const catalogs: FactoryBackendReviewCatalogs = {
          ...(!remoteId && !ownerLoaded ? {} : { local: [makeBackendSummary(backend, localFlag)] }),
          remote,
        };
        const expected = ownerLoaded && (remoteId ? remoteFlag === true : localFlag === true);
        const canStartReview = backendCanStartReview(target, catalogs);
        expect(canStartReview).toBe(expected);
        const next = factoryPrNextAction({
          ...idle,
          ci: "passed",
          failingChecks: [],
          review: "missing",
          conflicting: false,
          readyToLand: false,
          thread: { kind: "attached", turnRunning: false, offline: false, canMessage: true, canStartReview },
        });
        expect(next).toEqual(
          expected
            ? { type: "dispatch", action: "start_review", label: "Start managed review" }
            : { type: "status", status: "unavailable", label: "Start managed review from its thread" },
        );
      },
    ));
  });

  it("blocks Kimi ACP threads and still-loading catalogs while allowing Codex and review-capable peers", () => {
    const greenUnreviewed: Omit<FactoryPrState, "thread"> = {
      open: true,
      headOid: "c".repeat(40),
      ci: "passed",
      failingChecks: [],
      conflicting: false,
      review: "missing",
      inMergeQueue: false,
      readyToLand: false,
    };
    const nextFor = (target: FactoryBackendReviewTarget, catalogs?: FactoryBackendReviewCatalogs) =>
      factoryPrNextAction({
        ...greenUnreviewed,
        thread: {
          kind: "attached",
          turnRunning: false,
          offline: false,
          canMessage: true,
          canStartReview: backendCanStartReview(target, catalogs),
        },
      });

    // Kimi without review support: status only, no start_review.
    expect(nextFor(
      { backend: "acp:kimi" },
      { local: [makeBackendSummary("acp:kimi", false)] },
    )).toEqual({ type: "status", status: "unavailable", label: "Start managed review from its thread" });

    // Non-Codex while capabilities are still loading: status only, no start_review.
    expect(nextFor({ backend: "claude" }, { local: undefined, remote: new Map() }))
      .toEqual({ type: "status", status: "unavailable", label: "Start managed review from its thread" });

    // Remote peer capability does not inherit local machine's capability.
    expect(nextFor(
      { backend: "acp:kimi", federationTarget: { scope: "remote", instanceId: "peer-studio" } },
      {
        local: [makeBackendSummary("acp:kimi", true)],
        remote: new Map([["peer-studio", [makeBackendSummary("acp:kimi", false)]]]),
      },
    )).toEqual({ type: "status", status: "unavailable", label: "Start managed review from its thread" });

    // Remote peer with review support gets start_review even when local does not.
    expect(nextFor(
      { backend: "claude", federationTarget: { scope: "remote", instanceId: "peer-studio" } },
      {
        local: [makeBackendSummary("claude", false)],
        remote: new Map([["peer-studio", [makeBackendSummary("claude", true)]]]),
      },
    )).toEqual({ type: "dispatch", action: "start_review", label: "Start managed review" });

    // Codex gets start_review immediately, local or remote.
    expect(nextFor({ backend: "codex" }))
      .toEqual({ type: "dispatch", action: "start_review", label: "Start managed review" });
    expect(nextFor({ backend: "codex", federationTarget: { scope: "remote", instanceId: "peer-studio" } }))
      .toEqual({ type: "dispatch", action: "start_review", label: "Start managed review" });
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
    vi.restoreAllMocks();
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

  // The same PR as GitHub, a pasted link or a check page spells it.
  const PR_SPELLINGS = [
    PR,
    "https://github.com/Northwind-Labs/aster/pull/736/",
    `${PR}#discussion_r1`,
    `${PR}?tab=checks`,
  ];
  const PROJECT_KEYS = [undefined, "directory:/aster", "directory:/private/var/aster"];
  const HEADS = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];

  type Op =
    | { kind: "send"; action: FactoryPrActionKind; spelling: number; project: number; clockStep: number }
    | { kind: "send_failed"; spelling: number; project: number; clockStep: number }
    | { kind: "other_pr"; action: FactoryPrActionKind; clockStep: number }
    | { kind: "brief"; clockStep: number }
    | { kind: "push"; head: number };

  // The wall clock can step back (an NTP correction), so each write moves it either way.
  const clockStep = fc.integer({ min: -5, max: 5 });
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({
      kind: fc.constant("send" as const), action: fc.constantFrom(...ACTIONS),
      spelling: fc.nat(PR_SPELLINGS.length - 1), project: fc.nat(PROJECT_KEYS.length - 1), clockStep,
    }),
    fc.record({
      kind: fc.constant("send_failed" as const),
      spelling: fc.nat(PR_SPELLINGS.length - 1), project: fc.nat(PROJECT_KEYS.length - 1), clockStep,
    }),
    fc.record({ kind: fc.constant("other_pr" as const), action: fc.constantFrom(...ACTIONS), clockStep }),
    fc.record({ kind: fc.constant("brief" as const), clockStep }),
    fc.record({ kind: fc.constant("push" as const), head: fc.nat(HEADS.length - 1) }),
  );

  /** Replays the operations; after each, every spelling of the PR reads the last step sent at the current head. */
  async function replay(ops: readonly Op[]) {
    installMemoryStorage();
    let clock = 1_790_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    // Model: the last step written for the PR, and the head it was sent for.
    let model: { head: string; action?: FactoryPrActionKind } | undefined;
    let head = HEADS[0]!;
    for (const [step, op] of ops.entries()) {
      if ("clockStep" in op) clock += op.clockStep;
      if (op.kind === "send") {
        await rememberFactoryHandoff(PROJECT_KEYS[op.project], { url: PR_SPELLINGS[op.spelling]!, number: 736 },
          "pwragent://thread/t1?backend=codex", { delivery: "started", headOid: head, action: op.action });
        model = { head, action: op.action };
      } else if (op.kind === "send_failed") {
        // A first turn that never started is not a sent step.
        await rememberFactoryHandoff(PROJECT_KEYS[op.project], { url: PR_SPELLINGS[op.spelling]!, number: 736 },
          "pwragent://thread/t1?backend=codex", { delivery: "attention" });
        model = { head };
      } else if (op.kind === "other_pr") {
        await rememberFactoryHandoff("directory:/aster", { url: `${PR.slice(0, -3)}737`, number: 737 },
          "pwragent://thread/t2?backend=codex", { delivery: "started", headOid: head, action: op.action });
      } else if (op.kind === "brief") {
        await rememberFactoryBriefHandoff("directory:/aster", "Brief", "pwragent://thread/t3?backend=codex");
      } else {
        head = HEADS[op.head]!;
      }
      // A drawer or panel mounting now reads the history fresh.
      const lookup = factorySentStepIndex(readFactoryHandoffs());
      const expected = model && model.head === head ? model.action : undefined;
      for (const spelling of PR_SPELLINGS) {
        expect({ step, spelling, sent: lookup(spelling, head) }).toEqual({ step, spelling, sent: expected });
      }
    }
  }

  // Shrunk from the model: the newest write lost to an older one stamped later by a clock that stepped back,
  // so the drawer offered "Start managed review" again right after starting one.
  it("trusts the newest write over a later timestamp", () => replay([
    { kind: "send_failed", spelling: 0, project: 0, clockStep: 0 },
    { kind: "send", action: "start_review", spelling: 0, project: 1, clockStep: -1 },
  ]));

  it("survive a remount for the same head and reset when the head changes", async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 16, size: "max" }), replay), {
      numRuns: Number(process.env.MBT_RUNS ?? 40),
    });
  });

  it("an index serves every PR in a panel with one pass over the history", () => {
    // Pre-fix, the Prepare panel rescanned the whole history once per PR on every render (P × H URL reads).
    const H = 100;
    const P = 200;
    let reads = 0;
    const handoffs = Array.from({ length: H }, (_, i) => new Proxy({
      kind: "pr" as const, projectKey: "directory:/aster", prUrl: `${PR.slice(0, -3)}${i + 1}`, number: i + 1,
      title: `PR ${i + 1}`, threadRef: "pwragent://thread/t?backend=codex", acceptedAt: 1, headOid: "a".repeat(40),
      action: "fix_ci" as const,
    }, {
      get(target, prop, receiver) {
        if (prop === "prUrl") reads += 1;
        return Reflect.get(target, prop, receiver);
      },
    }));
    const lookup = factorySentStepIndex(handoffs);
    for (let i = 0; i < P; i += 1) lookup(`${PR.slice(0, -3)}${i + 1}`, "a".repeat(40));
    expect(reads).toBeLessThanOrEqual(H);
  });
});
