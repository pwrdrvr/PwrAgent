import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { FactoryProjectAutomation, FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";
import { selectFactoryCoding } from "../factory-selection";
import {
  FACTORY_THREAD_ACTIVE, factoryProjectDispatchHolds, factoryThreadDispatchHold, type DispatchReadinessOwner,
} from "../factory/factory-dispatch-readiness";
import { CLAUDE_SESSION_UNVERIFIED } from "../factory/factory-selection-policy";

const roles = ["investigation", "review", "repair"] as const;
type Role = typeof roles[number];
const account = "a".repeat(64);
/** "closed" is an ordinary completed turn. "retained" is an idle session Claude's own wake keeps open. */
type Session = "closed" | "retained" | "background" | "other-account";
type World = {
  sessions: Session[];
  codexThreads: ("plain" | "provider")[];
  models: Record<Role, string> & { fallback?: string };
  confirmed: boolean;
  codexHeld: boolean;
};
const ids = ["gpt-main", "gpt-other", "opus", "sonnet[1m]", "gpt-mini"];

function world({ sessions, codexThreads, models, confirmed, codexHeld }: World) {
  const claude = new Map(sessions.map((session, i) => ["claude-" + i, session]));
  const live = [...claude.values()].some((session) => session === "retained" || session === "background");
  const backends = [
    { kind: "codex", available: true, account: { accountId: "codex-account", planType: "pro" },
      ...codexHeld ? { quotaHeldUntil: 1_000 } : {},
      capabilities: { startTurn: true, reviewRunner: true },
      launchpadOptions: { models: [{ id: "gpt-main" }, { id: "gpt-other" }, { id: "gpt-mini" }] } },
    // Any live session supplies the summary's account, so a closed thread can sit beside a verified catalog.
    { kind: "claude", available: true, capabilities: { startTurn: true, reviewRunner: true },
      ...live ? { account: { accountId: account, planType: "max" } } : {},
      launchpadOptions: { models: [{ id: "opus" }, { id: "sonnet[1m]" }] } },
  ] as unknown as BackendSummary[];
  const owner = {
    listBackends: async () => ({ backends, fetchedAt: 0 }),
    codexThreadProvider: (id: string) => codexThreads[Number(id.replace("codex-", ""))] === "provider" ? "custom" : undefined,
    factoryClaudeAccount: vi.fn((id: string, model?: string) => {
      const session = claude.get(id);
      if (!session || session === "closed" || model === "sonnet[1m]") return;
      return session === "other-account" ? "b".repeat(64) : account;
    }),
    stackThreadActive: ({ threadId }: { threadId: string }) => claude.get(threadId) === "background",
    factoryReviewerSupported: (kind: string) => kind === "codex",
    factoryUsageWindows: () => [],
  } as unknown as DispatchReadinessOwner;
  const threads = [
    ...sessions.map((_, i) => ({ backend: "claude" as const, threadId: "claude-" + i })),
    ...codexThreads.map((_, i) => ({ backend: "codex" as const, threadId: "codex-" + i })),
  ];
  const automation = {
    models, modelOptions: {}, paused: false, mode: "live", excludedThreadRefs: [], spendUsd: 4, turnMaxUsd: 2, repairAuthority: "auto_push",
  } as unknown as FactoryProjectAutomation;
  const setup = {
    automation, assignment: confirmed ? { workflowId: "pr-late", attestedPlanDigest: "plan" } : { workflowId: "pr-late" },
    plan: { digest: "plan", summaries: [], holds: confirmed ? [] : ["Confirm the current model costs."] },
    eligibleThreadRefs: threads.map(({ backend, threadId }) => `pwragent://thread/${threadId}?backend=${backend}`),
  } as unknown as FactoryProjectSetupSnapshot;
  /** The existing authority, asked to run one model as this role's approved choice. */
  const dispatches = async (thread: typeof threads[number], role: Role, model: string) => {
    const decision = await selectFactoryCoding({
      ...thread, role, projectKey: "directory:/work", threadRef: "ref", planDigest: "plan",
      stepKind: role === "investigation" ? "prompt" : role === "review" ? "review" : "recovery",
      automation: { ...automation, models: { [role]: model } },
    }, owner, () => [], () => 100);
    return decision.effective;
  };
  return { owner, backends, setup, threads, dispatches };
}

const worlds: fc.Arbitrary<World> = fc.record({
  sessions: fc.array(fc.constantFrom<Session>("closed", "retained", "background", "other-account"), { maxLength: 4 }),
  codexThreads: fc.array(fc.constantFrom("plain" as const, "provider" as const), { maxLength: 3 }),
  models: fc.record({
    investigation: fc.constantFrom(...ids), review: fc.constantFrom(...ids), repair: fc.constantFrom(...ids),
    fallback: fc.option(fc.constantFrom(...ids), { nil: undefined }),
  }),
  confirmed: fc.boolean(), codexHeld: fc.boolean(),
});

it("explains exactly what the authority refuses and offers exactly what it would accept", async () => {
  await fc.assert(fc.asyncProperty(worlds, async (state) => {
    const f = world(state);
    for (const thread of f.threads) {
      for (const role of roles) {
        const hold = factoryThreadDispatchHold(f.setup, f.owner, f.backends, 100, thread, role);
        expect(hold === undefined).toBe(await f.dispatches(thread, role, state.models[role]) !== undefined);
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
        const hold = f.owner.stackThreadActive(thread)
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
  models: { investigation: "opus", review: "gpt-main", repair: "opus" },
};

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
  const models = { ...base.models, investigation: "opus", review: "opus", fallback: "gpt-other" };
  const review = (confirmed: boolean) => {
    const f = world({ ...base, sessions: ["retained"], models, confirmed });
    return factoryProjectDispatchHolds(f.setup, f.owner, f.backends, 100)[0]!.alternatives;
  };
  expect(review(true)).toEqual([
    { backend: "codex", model: "gpt-other", approval: "approved_fallback" },
    { backend: "codex", model: "gpt-main", approval: "operator" },
  ]);
  expect(review(false).map((item) => item.approval)).toEqual(["operator", "operator"]);
});

it("inspects the catalog once per cause rather than once per closed thread", () => {
  const visits = (count: number) => {
    const f = world({ ...base, sessions: Array<Session>(count).fill("closed"), models: { investigation: "opus", review: "opus", repair: "opus" } });
    let reads = 0;
    const models = f.backends[0]!.launchpadOptions!.models!.map((model) => new Proxy(model, {
      get: (target, key) => { if (key === "id") reads++; return Reflect.get(target, key); },
    }));
    const backends = [{ ...f.backends[0]!, launchpadOptions: { models } }, f.backends[1]!] as BackendSummary[];
    factoryProjectDispatchHolds(f.setup, f.owner, backends, 100);
    return { reads, session: vi.mocked(f.owner.factoryClaudeAccount).mock.calls.length };
  };
  const one = visits(1);
  const many = visits(400);
  expect(many.reads).toBe(one.reads);
  expect(many.session).toBe(one.session + 399);
});
