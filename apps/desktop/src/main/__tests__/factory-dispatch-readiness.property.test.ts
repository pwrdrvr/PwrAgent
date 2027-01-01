import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FactoryProjectAutomation, FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";
import { selectFactoryCoding } from "../factory-selection";
import {
  FACTORY_THREAD_ACTIVE, factoryProjectDispatchHolds, factoryThreadDispatchHold, type DispatchReadinessOwner,
} from "../factory/factory-dispatch-readiness";
import { CLAUDE_SESSION_UNVERIFIED, factoryCodingAccountRef } from "../factory/factory-selection-policy";

const roles = ["investigation", "review", "repair"] as const;
type Role = typeof roles[number];
const account = "a".repeat(64);
/** "closed" is an ordinary completed turn. "retained" is an idle session Claude's own wake keeps open. */
type Session = "closed" | "retained" | "background" | "other-account"
  /** A first turn is running and Claude has not reported the account yet. */
  | "starting";
type World = {
  sessions: Session[];
  codexThreads: ("plain" | "provider" | "busy")[];
  /** A third provider that also advertises a Codex model ID. Dispatch counts it even while it is unavailable. */
  gemini?: "down" | "up";
  models: Record<Role, string> & { fallback?: string };
  ordered?: boolean;
  confirmed: boolean;
  codexHeld: boolean;
};
const ids = ["gpt-6.3-astra", "gpt-6.2-sol", "opus", "sonnet[1m]", "gpt-mini", "gemini-pro"];

function world({ ordered, sessions, codexThreads, models, confirmed, codexHeld, gemini }: World) {
  const claude = new Map(sessions.map((session, i) => ["claude-" + i, session]));
  const live = [...claude.values()].some((session) => session === "retained" || session === "background");
  const backends = [
    { kind: "codex", available: true, account: { accountId: "codex-account", planType: "pro" },
      ...codexHeld ? { quotaHeldUntil: 1_000 } : {},
      capabilities: { startTurn: true, reviewRunner: true },
      launchpadOptions: { models: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-mini"].map(id => ({ id, supportsReasoning: true, reasoningEfforts: ["high"] })) } },
    // Any live session supplies the summary's account, so a closed thread can sit beside a verified catalog.
    { kind: "claude", available: true, capabilities: { startTurn: true, reviewRunner: true },
      ...live ? { account: { accountId: account, planType: "max" } } : {},
      launchpadOptions: { models: [{ id: "opus" }, { id: "sonnet[1m]" }] } },
    ...gemini ? [{ kind: "acp:gemini", available: gemini === "up", account: { accountId: "gemini-account", planType: "pro" },
      capabilities: { startTurn: true, reviewRunner: true },
      launchpadOptions: { models: [{ id: "gemini-pro" }, { id: "gpt-6.2-sol" }] } }] : [],
  ] as unknown as BackendSummary[];
  const busy = ({ threadId }: { threadId: string }) => ["background", "starting"].includes(claude.get(threadId) ?? "")
    || codexThreads[Number(threadId.replace("codex-", ""))] === "busy";
  /** Each one rebuilds the whole index of running work in the real owner. */
  const activitySnapshot = vi.fn();
  const owner = {
    listBackends: async () => ({ backends, fetchedAt: 0 }),
    codexThreadProvider: (id: string) => codexThreads[Number(id.replace("codex-", ""))] === "provider" ? "custom" : undefined,
    factoryClaudeAccount: vi.fn((id: string, model?: string) => {
      const session = claude.get(id);
      if (!session || session === "closed" || session === "starting" || model === "sonnet[1m]") return;
      return session === "other-account" ? "b".repeat(64) : account;
    }),
    stackThreadActive: (thread: { threadId: string }) => { activitySnapshot(); return busy(thread); },
    stackThreadActivity: () => { activitySnapshot(); return busy; },
    factoryReviewerSupported: (kind: string) => kind !== "claude",
    factoryUsageWindows: () => [],
  } as unknown as DispatchReadinessOwner;
  const threads = [
    ...sessions.map((_, i) => ({ backend: "claude" as const, threadId: "claude-" + i })),
    ...codexThreads.map((_, i) => ({ backend: "codex" as const, threadId: "codex-" + i })),
  ];
  const automation = {
    models, modelOptions: {}, paused: false, mode: "live", excludedThreadRefs: [], spendUsd: 4, turnMaxUsd: 2, repairAuthority: "auto_push",
  } as unknown as FactoryProjectAutomation;
  if (ordered) {
    for (const role of roles) {
      const model = models[role] === "gpt-6.3-astra" ? "opus" : "gpt-6.3-astra";
      const provider = backends[model === "opus" ? 1 : 0]!;
      const accountRef = factoryCodingAccountRef(provider);
      if (accountRef) automation.modelOptions![role] = {
        alternatives: [{ backend: provider.kind, model, accountRef }],
      };
    }
  }
  const setup = {
    automation, assignment: confirmed ? { workflowId: "pr-late", attestedPlanDigest: "plan" } : { workflowId: "pr-late" },
    plan: { digest: "plan", summaries: [], holds: confirmed ? [] : ["Confirm the current model costs."] },
    eligibleThreadRefs: threads.map(({ backend, threadId }) => `pwragent://thread/${threadId}?backend=${backend}`),
  } as unknown as FactoryProjectSetupSnapshot;
  /** Use the full approved order for readiness and a single isolated choice for suggestions. */
  const dispatches = async (thread: typeof threads[number], role: Role, model?: string) => {
    const decision = await selectFactoryCoding({
      ...thread, role, projectKey: "directory:/work", threadRef: "ref", planDigest: "plan",
      stepKind: role === "investigation" ? "prompt" : role === "review" ? "review" : "recovery",
      automation: model ? { ...automation, models: { [role]: model }, modelOptions: {} } : automation,
    }, owner, () => [], () => 100);
    return decision.effective;
  };
  return { owner, backends, setup, threads, dispatches, busy, activitySnapshot };
}

const worlds: fc.Arbitrary<World> = fc.record({
  sessions: fc.array(fc.constantFrom<Session>("closed", "retained", "background", "other-account", "starting"), { maxLength: 4 }),
  codexThreads: fc.array(fc.constantFrom("plain" as const, "provider" as const, "busy" as const), { maxLength: 3 }),
  models: fc.record({
    investigation: fc.constantFrom(...ids), review: fc.constantFrom(...ids), repair: fc.constantFrom(...ids),
    fallback: fc.option(fc.constantFrom(...ids), { nil: undefined }),
  }),
  ordered: fc.boolean(), confirmed: fc.boolean(), codexHeld: fc.boolean(),
  gemini: fc.option(fc.constantFrom("down" as const, "up" as const), { nil: undefined }),
});

it("explains exactly what the authority refuses and offers exactly what it would accept", async () => {
  await fc.assert(fc.asyncProperty(worlds, async (state) => {
    const f = world(state);
    for (const thread of f.threads) {
      for (const role of roles) {
        const hold = factoryThreadDispatchHold(f.setup, f.owner, f.backends, 100, thread, role);
        expect(hold === undefined).toBe(await f.dispatches(thread, role) !== undefined);
        if (!hold) continue;
        const accepted: string[] = [];
        for (const id of ids) {
          if (id !== state.models[role] && await f.dispatches(thread, role, id)) accepted.push(id);
        }
        expect(hold.alternatives.map((item) => item.model).sort()).toEqual(accepted.sort());
        expect(hold.alternativeCount).toBe(accepted.length);
        for (const item of hold.alternatives) {
          expect(item.approval).toBe(state.confirmed && item.model === state.models.fallback ? "approved_fallback" : "operator");
        }
      }
    }
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

it("groups threads without changing what any one of them would be told", () => {
  fc.assert(fc.property(worlds, (state) => {
    const f = world(state);
    const expected = new Map<string, number>();
    for (const thread of f.threads) {
      for (const role of roles) {
        const hold = f.busy(thread)
          ? { model: state.models[role], reason: FACTORY_THREAD_ACTIVE, alternatives: [], alternativeCount: 0 }
          : factoryThreadDispatchHold(f.setup, f.owner, f.backends, 100, thread, role);
        if (!hold) continue;
        const key = JSON.stringify([role, thread.backend, hold]);
        expected.set(key, (expected.get(key) ?? 0) + 1);
      }
    }
    const actual = new Map<string, number>();
    for (const { roles: held, threadBackend, threads, ...hold } of factoryProjectDispatchHolds(f.setup, f.owner, f.backends, 100)) {
      const { model, reason, alternatives, alternativeCount } = hold;
      for (const role of held) {
        const key = JSON.stringify([role, threadBackend, { model, reason, alternatives, alternativeCount }]);
        actual.set(key, (actual.get(key) ?? 0) + threads);
      }
    }
    expect(actual).toEqual(expected);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
});

const base: World = {
  sessions: ["closed"], codexThreads: [], confirmed: true, codexHeld: false,
  models: { investigation: "opus", review: "gpt-6.3-astra", repair: "opus" },
};

it("keeps a pinned Claude investigation eligible through the approved second choice", async () => {
  const f = world({ ...base, sessions: ["retained"], ordered: true, models: { ...base.models, investigation: "gpt-6.3-astra" } });
  const thread = f.threads[0]!;
  expect(await f.dispatches(thread, "investigation", "gpt-6.3-astra")).toBeUndefined();
  expect(await f.dispatches(thread, "investigation")).toMatchObject({ backend: "claude", model: "opus" });
  expect(factoryThreadDispatchHold(f.setup, f.owner, f.backends, 100, thread, "investigation")).toBeUndefined();
});

it("tells an ordinary completed Claude thread apart from one Claude itself keeps open", () => {
  const read = (state: Partial<World>) => {
    const f = world({ ...base, ...state });
    return factoryProjectDispatchHolds(f.setup, f.owner, f.backends, 100);
  };
  // A Claude investigation cannot move to another provider's thread, so there is nothing to offer.
  const closed = { model: "opus", reason: CLAUDE_SESSION_UNVERIFIED, alternatives: [], alternativeCount: 0, roles: ["investigation", "repair"] };
  expect(read({})).toEqual([{ ...closed, threadBackend: "claude", threads: 1 }]);
  expect(read({ sessions: ["retained"] })).toEqual([]);
  // Another thread's verified session never vouches for this one.
  expect(read({ sessions: ["closed", "retained", "closed"] })).toEqual([{ ...closed, threadBackend: "claude", threads: 2 }]);
  expect(read({ sessions: ["background"] })).toEqual([
    expect.objectContaining({ reason: FACTORY_THREAD_ACTIVE, roles: ["investigation", "repair"], threads: 1 }),
    expect.objectContaining({ reason: FACTORY_THREAD_ACTIVE, roles: ["review"], threads: 1 }),
  ]);
  expect(read({ sessions: ["retained", "other-account"] })[0]?.reason).toMatch(/different account/);
  expect(read({ sessions: ["retained"], models: { ...base.models, repair: "sonnet[1m]" } })).toEqual([
    expect.objectContaining({ roles: ["repair"], model: "sonnet[1m]", reason: expect.stringMatching(/context window/),
      alternatives: [{ backend: "claude", model: "opus", approval: "operator" }] }),
  ]);
});

it("offers a Codex reviewer for a Claude review and marks only the confirmed fallback as approved", () => {
  const models = { ...base.models, investigation: "opus", review: "opus", fallback: "gpt-6.2-sol" };
  const review = (confirmed: boolean) => {
    const f = world({ ...base, sessions: ["retained"], models, confirmed });
    return factoryProjectDispatchHolds(f.setup, f.owner, f.backends, 100)[0]!.alternatives;
  };
  expect(review(true)).toEqual([
    { backend: "codex", model: "gpt-6.2-sol", approval: "approved_fallback" },
    { backend: "codex", model: "gpt-6.3-astra", approval: "operator" },
  ]);
  expect(review(false).map((item) => item.approval)).toEqual(["operator", "operator"]);
});

// Dispatch and routing_rule_test refuse a busy thread on every provider, before they look at any session.
it("reports running work on every provider, and never calls a starting Claude session closed", () => {
  const f = world({ ...base, sessions: ["starting"], codexThreads: ["busy", "plain"], models: { investigation: "gpt-6.3-astra", review: "gpt-6.3-astra", repair: "gpt-6.3-astra" } });
  const active = { model: "gpt-6.3-astra", reason: FACTORY_THREAD_ACTIVE, alternatives: [], alternativeCount: 0, roles: [...roles], threads: 1 };
  expect(factoryProjectDispatchHolds(f.setup, f.owner, f.backends, 100)).toEqual([
    { ...active, threadBackend: "claude" }, { ...active, threadBackend: "codex" },
  ]);
});

it.each<Session>(["closed", "retained"])("inspects the catalog and running work once per cause rather than once per %s thread", (session) => {
  const visits = (count: number) => {
    const f = world({ ...base, sessions: Array<Session>(count).fill(session), models: { investigation: "gpt-6.3-astra", review: "gpt-mini", repair: "gpt-6.3-astra" } });
    let reads = 0;
    const backends = f.backends.map((entry) => ({ ...entry, launchpadOptions: { models: entry.launchpadOptions!.models!.map((model) => new Proxy(model, {
      get: (target, key) => { reads++; return Reflect.get(target, key); },
    })) } })) as BackendSummary[];
    factoryProjectDispatchHolds(f.setup, f.owner, backends, 100);
    return { reads, activity: f.activitySnapshot.mock.calls.length, session: vi.mocked(f.owner.factoryClaudeAccount).mock.calls.length };
  };
  const [one, many, more] = [visits(1), visits(200), visits(400)];
  expect(many).toMatchObject({ reads: one.reads, activity: 1 });
  expect(more).toMatchObject({ reads: one.reads, activity: 1 });
  // Identity reads stay linear in threads: one for a closed session, and one more per Claude model for a live one.
  expect(more.session - many.session).toBe(200 * (session === "closed" ? 1 : 3));
});

it("does not recommend a paid alternative to an unlimited subscription route", () => {
  const f = world({
    ...base, sessions: ["retained"], models: { ...base.models, review: "opus", fallback: "gpt-6.3-astra" },
  });
  f.setup.codingBudget = { mode: "unlimited", effectiveUnlimited: false, holdReason: "Paid usage" };
  f.setup.automation.codingBudgetMode = "unlimited";
  delete f.setup.automation.turnMaxUsd;
  f.backends[0]!.account!.type = "apiKey";
  const hold = factoryThreadDispatchHold(f.setup, f.owner, f.backends, 100, f.threads[0]!, "review");
  expect(hold).toMatchObject({ alternatives: [], alternativeCount: 0 });
});
