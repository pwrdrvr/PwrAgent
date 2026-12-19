import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  ProviderConcurrencyScheduler,
  classifyTurnConcurrencyTier,
  type ProviderConcurrencyTier,
  type ProviderConcurrencyWaitEntry,
  type ProviderSlotReleaseReason,
} from "../provider-concurrency-scheduler";

const PROVIDERS: readonly AppServerBackendKind[] = [
  "codex",
  "claude",
  "acp:antigravity",
  "acp:grok",
];

const RELEASE_REASONS: readonly ProviderSlotReleaseReason[] = [
  "completed",
  "failed",
  "cancelled",
  "archived",
  "deleted",
];

type OracleWaitEntry = {
  id: string;
  provider: AppServerBackendKind;
  threadKey: string;
  tier: ProviderConcurrencyTier;
  seq: number;
};

type OracleModel = {
  caps: Map<AppServerBackendKind, number>;
  inFlight: Map<AppServerBackendKind, Set<string>>;
  waiting: Map<AppServerBackendKind, OracleWaitEntry[]>;
  nextSeq: number;
  nextEntryId: number;
  /** Providers where inFlight legitimately exceeded cap via Start now or cap lowering. */
  overCapAllowance: Map<AppServerBackendKind, number>;
};

function createOracle(): OracleModel {
  return {
    caps: new Map(),
    inFlight: new Map(),
    waiting: new Map(),
    nextSeq: 1,
    nextEntryId: 1,
    overCapAllowance: new Map(),
  };
}

function oracleInFlight(model: OracleModel, provider: AppServerBackendKind): Set<string> {
  let set = model.inFlight.get(provider);
  if (!set) {
    set = new Set();
    model.inFlight.set(provider, set);
  }
  return set;
}

function oracleWaiting(model: OracleModel, provider: AppServerBackendKind): OracleWaitEntry[] {
  let list = model.waiting.get(provider);
  if (!list) {
    list = [];
    model.waiting.set(provider, list);
  }
  return list;
}

function oracleDrain(model: OracleModel, provider: AppServerBackendKind): string[] {
  const cap = model.caps.get(provider);
  const inFlight = oracleInFlight(model, provider);
  const queue = oracleWaiting(model, provider);
  const admittedIds: string[] = [];
  const remaining: OracleWaitEntry[] = [];
  for (const entry of queue) {
    const hasCapacity = cap === undefined || inFlight.size < cap;
    if (hasCapacity && !inFlight.has(entry.threadKey)) {
      inFlight.add(entry.threadKey);
      admittedIds.push(entry.id);
    } else {
      remaining.push(entry);
    }
  }
  model.waiting.set(provider, remaining);
  return admittedIds;
}

function assertMatchesOracle(
  model: OracleModel,
  scheduler: ProviderConcurrencyScheduler,
): void {
  for (const provider of PROVIDERS) {
    const status = scheduler.statusForProvider(provider);
    const expectedInFlight = oracleInFlight(model, provider).size;
    const expectedWaiting = oracleWaiting(model, provider);
    const expectedCap = model.caps.get(provider) ?? null;

    expect(status.inFlightCount).toBe(expectedInFlight);
    expect(status.queuedCount).toBe(expectedWaiting.length);
    expect(status.effectiveCap).toBe(expectedCap);

    const actualWaiting = scheduler.listWaitingForProvider(provider);
    expect(actualWaiting.map((e) => e.id)).toEqual(expectedWaiting.map((e) => e.id));

    // Invariant: inFlight never exceeds cap unless explicitly allowed by
    // operator Start now override or a live cap reduction on already-running turns.
    if (expectedCap !== null) {
      const allowedMax = Math.max(
        expectedCap,
        model.overCapAllowance.get(provider) ?? 0,
      );
      expect(status.inFlightCount).toBeLessThanOrEqual(allowedMax);
    }
  }
}

class RequestSlotCmd implements fc.Command<OracleModel, ProviderConcurrencyScheduler> {
  constructor(
    readonly provider: AppServerBackendKind,
    readonly threadIndex: number,
    readonly tier: ProviderConcurrencyTier,
  ) {}

  check(): boolean {
    return true;
  }

  run(model: OracleModel, scheduler: ProviderConcurrencyScheduler): void {
    const threadKey = `${this.provider}:thread-${this.threadIndex}`;
    const entryId = `entry-${model.nextEntryId++}`;
    const inFlight = oracleInFlight(model, this.provider);
    const queue = oracleWaiting(model, this.provider);
    const cap = model.caps.get(this.provider);

    const result = scheduler.requestSlot({
      id: entryId,
      provider: this.provider,
      threadKey,
      tier: this.tier,
    });

    if (inFlight.has(threadKey)) {
      // Steer/send to an already-running thread is NEVER blocked and does not acquire a new slot.
      expect(result.decision).toBe("admitted");
      expect(result.acquired).toBe(false);
    } else if (
      cap === undefined
      || (inFlight.size < cap && !queue.some((entry) => !inFlight.has(entry.threadKey)))
    ) {
      inFlight.add(threadKey);
      expect(result.decision).toBe("admitted");
      expect(result.acquired).toBe(true);
    } else {
      const entry: OracleWaitEntry = {
        id: entryId,
        provider: this.provider,
        threadKey,
        tier: this.tier,
        seq: model.nextSeq++,
      };
      queue.push(entry);
      queue.sort((a, b) => {
        const tierDiff = (a.tier === "interactive" ? 0 : 1) - (b.tier === "interactive" ? 0 : 1);
        return tierDiff !== 0 ? tierDiff : a.seq - b.seq;
      });
      expect(result.decision).toBe("held");
      expect(result.acquired).toBe(false);
      expect(result.waitState?.canStartNow).toBe(this.tier === "interactive");
    }

    assertMatchesOracle(model, scheduler);
  }

  toString(): string {
    return `requestSlot(${this.provider}, t${this.threadIndex}, ${this.tier})`;
  }
}

class ReleaseSlotCmd implements fc.Command<OracleModel, ProviderConcurrencyScheduler> {
  constructor(
    readonly provider: AppServerBackendKind,
    readonly threadIndex: number,
    readonly reason: ProviderSlotReleaseReason,
  ) {}

  check(): boolean {
    return true;
  }

  run(model: OracleModel, scheduler: ProviderConcurrencyScheduler): void {
    const threadKey = `${this.provider}:thread-${this.threadIndex}`;
    const inFlight = oracleInFlight(model, this.provider);
    const queue = oracleWaiting(model, this.provider);

    inFlight.delete(threadKey);
    if (this.reason === "archived" || this.reason === "deleted") {
      model.waiting.set(
        this.provider,
        queue.filter((entry) => entry.threadKey !== threadKey),
      );
    }
    const expectedAdmitted = oracleDrain(model, this.provider);
    // Once inFlight drops to or below cap, clear any prior over-cap allowance.
    const cap = model.caps.get(this.provider);
    if (cap !== undefined && inFlight.size <= cap) {
      model.overCapAllowance.delete(this.provider);
    } else if (cap !== undefined) {
      model.overCapAllowance.set(this.provider, inFlight.size);
    }

    const admitted = scheduler.releaseSlot(this.provider, threadKey, this.reason);
    expect(admitted.map((e) => e.id)).toEqual(expectedAdmitted);
    assertMatchesOracle(model, scheduler);
  }

  toString(): string {
    return `releaseSlot(${this.provider}, t${this.threadIndex}, ${this.reason})`;
  }
}

class SetCapCmd implements fc.Command<OracleModel, ProviderConcurrencyScheduler> {
  constructor(
    readonly provider: AppServerBackendKind,
    readonly cap: number | null,
  ) {}

  check(): boolean {
    return true;
  }

  run(model: OracleModel, scheduler: ProviderConcurrencyScheduler): void {
    const inFlight = oracleInFlight(model, this.provider);
    const previousInFlight = new Set(inFlight);

    if (this.cap === null) {
      model.caps.delete(this.provider);
      model.overCapAllowance.delete(this.provider);
    } else {
      model.caps.set(this.provider, this.cap);
      if (inFlight.size > this.cap) {
        model.overCapAllowance.set(this.provider, inFlight.size);
      } else {
        model.overCapAllowance.delete(this.provider);
      }
    }
    const expectedAdmitted = oracleDrain(model, this.provider);
    const admitted = scheduler.setCap(this.provider, this.cap);

    // Lowering a cap must NEVER kill already in-flight turns.
    for (const threadKey of previousInFlight) {
      expect(scheduler.isThreadInFlight(this.provider, threadKey)).toBe(true);
    }
    expect(admitted.map((e) => e.id)).toEqual(expectedAdmitted);
    assertMatchesOracle(model, scheduler);
  }

  toString(): string {
    return `setCap(${this.provider}, ${this.cap})`;
  }
}

class StartNowCmd implements fc.Command<OracleModel, ProviderConcurrencyScheduler> {
  constructor(readonly provider: AppServerBackendKind) {}

  check(model: Readonly<OracleModel>): boolean {
    return oracleWaiting(model as OracleModel, this.provider).some(
      (entry) => entry.tier === "interactive",
    );
  }

  run(model: OracleModel, scheduler: ProviderConcurrencyScheduler): void {
    const queue = oracleWaiting(model, this.provider);
    const index = queue.findIndex((entry) => entry.tier === "interactive");
    if (index === -1) return;
    const [entry] = queue.splice(index, 1);
    const inFlight = oracleInFlight(model, this.provider);
    inFlight.add(entry!.threadKey);
    const cap = model.caps.get(this.provider);
    if (cap !== undefined && inFlight.size > cap) {
      model.overCapAllowance.set(this.provider, inFlight.size);
    }

    const admitted = scheduler.startNow(entry!.id);
    expect(admitted?.id).toBe(entry!.id);
    expect(scheduler.isThreadInFlight(this.provider, entry!.threadKey)).toBe(true);
    assertMatchesOracle(model, scheduler);
  }

  toString(): string {
    return `startNow(${this.provider})`;
  }
}

class CancelWaitCmd implements fc.Command<OracleModel, ProviderConcurrencyScheduler> {
  constructor(readonly provider: AppServerBackendKind) {}

  check(model: Readonly<OracleModel>): boolean {
    return oracleWaiting(model as OracleModel, this.provider).length > 0;
  }

  run(model: OracleModel, scheduler: ProviderConcurrencyScheduler): void {
    const queue = oracleWaiting(model, this.provider);
    const entry = queue.pop()!;
    scheduler.cancelWait(entry.id);
    assertMatchesOracle(model, scheduler);
  }

  toString(): string {
    return `cancelWait(${this.provider})`;
  }
}

const providerArb = fc.constantFrom<AppServerBackendKind>(...PROVIDERS);
const threadIndexArb = fc.integer({ min: 0, max: 7 });
const tierArb = fc.constantFrom<ProviderConcurrencyTier>("interactive", "background");
const releaseReasonArb = fc.constantFrom<ProviderSlotReleaseReason>(...RELEASE_REASONS);
const capArb = fc.oneof(fc.constant(null), fc.integer({ min: 0, max: 4 }));

const commandArb = fc.commands(
  [
    fc.tuple(providerArb, threadIndexArb, tierArb).map(
      ([provider, threadIndex, tier]) => new RequestSlotCmd(provider, threadIndex, tier),
    ),
    fc.tuple(providerArb, threadIndexArb, releaseReasonArb).map(
      ([provider, threadIndex, reason]) => new ReleaseSlotCmd(provider, threadIndex, reason),
    ),
    fc.tuple(providerArb, capArb).map(
      ([provider, cap]) => new SetCapCmd(provider, cap),
    ),
    providerArb.map((provider) => new StartNowCmd(provider)),
    providerArb.map((provider) => new CancelWaitCmd(provider)),
  ],
  { maxCommands: 45 },
);

describe("ProviderConcurrencyScheduler property & model tests", () => {
  it("matches the reference oracle across arbitrary bursts, steers, overrides, cancels, releases, and live cap edits", () => {
    fc.assert(
      fc.property(commandArb, (commands) => {
        const model = createOracle();
        const scheduler = new ProviderConcurrencyScheduler();
        fc.modelRun(() => ({ model, real: scheduler }), commands);
      }),
      { numRuns: 100 },
    );
  });

  it("holds 8 PR Auto-fix merge-conflict wakes behind 8 running turns, prioritizes interactive sends, and drains deterministically", () => {
    const admittedLog: ProviderConcurrencyWaitEntry[] = [];
    const scheduler = new ProviderConcurrencyScheduler({
      initialPolicies: {
        "acp:antigravity": {
          provider: "acp:antigravity",
          mode: "inherit_policy",
          maxConcurrentTurns: 8,
        },
      },
      onAdmitted: (entries) => {
        admittedLog.push(...entries);
      },
    });

    // 8 threads already running on Antigravity.
    for (let i = 1; i <= 8; i++) {
      const res = scheduler.requestSlot({
        id: `run-${i}`,
        provider: "acp:antigravity",
        threadKey: `acp:antigravity:running-${i}`,
        tier: "interactive",
      });
      expect(res.decision).toBe("admitted");
    }

    // Steer to an already-running thread is never blocked.
    const steerRes = scheduler.requestSlot({
      id: "steer-1",
      provider: "acp:antigravity",
      threadKey: "acp:antigravity:running-1",
      tier: "interactive",
    });
    expect(steerRes.decision).toBe("admitted");
    expect(scheduler.statusForProvider("acp:antigravity").inFlightCount).toBe(8);

    // 8 simultaneous PR Auto-fix merge-conflict wakes arrive.
    for (let i = 1; i <= 8; i++) {
      const res = scheduler.requestSlot({
        id: `autofix-${i}`,
        provider: "acp:antigravity",
        threadKey: `acp:antigravity:pr-${i}`,
        tier: "background",
      });
      expect(res.decision).toBe("held");
      expect(res.waitState?.inFlightCount).toBe(8);
      expect(res.waitState?.effectiveCap).toBe(8);
      expect(res.waitState?.canStartNow).toBe(false);
    }

    // 2 interactive operator sends arrive while the 8 Auto-fix wakes are waiting.
    for (let i = 1; i <= 2; i++) {
      const res = scheduler.requestSlot({
        id: `interactive-${i}`,
        provider: "acp:antigravity",
        threadKey: `acp:antigravity:human-${i}`,
        tier: "interactive",
      });
      expect(res.decision).toBe("held");
      expect(res.waitState?.canStartNow).toBe(true);
      expect(res.waitState?.position).toBe(i);
    }

    // Provider isolation: Codex is unaffected while Antigravity is full.
    const codexRes = scheduler.requestSlot({
      id: "codex-1",
      provider: "codex",
      threadKey: "codex:t1",
      tier: "background",
    });
    expect(codexRes.decision).toBe("admitted");

    expect(scheduler.statusForProvider("acp:antigravity")).toEqual({
      inFlightCount: 8,
      queuedCount: 10,
      effectiveCap: 8,
    });

    // Release the 8 running turns with mixed terminal reasons.
    const reasons: ProviderSlotReleaseReason[] = [
      "completed",
      "failed",
      "cancelled",
      "archived",
      "deleted",
      "completed",
      "completed",
      "completed",
    ];
    for (let i = 1; i <= 8; i++) {
      scheduler.releaseSlot(
        "acp:antigravity",
        `acp:antigravity:running-${i}`,
        reasons[i - 1]!,
      );
      expect(scheduler.statusForProvider("acp:antigravity").inFlightCount).toBe(8);
    }

    // Interactive sends admitted first (FIFO), followed by autofix-1..6 (FIFO).
    expect(admittedLog.map((e) => e.id)).toEqual([
      "interactive-1",
      "interactive-2",
      "autofix-1",
      "autofix-2",
      "autofix-3",
      "autofix-4",
      "autofix-5",
      "autofix-6",
    ]);

    // Release 2 more to drain autofix-7 and autofix-8.
    scheduler.releaseSlot("acp:antigravity", "acp:antigravity:human-1", "completed");
    scheduler.releaseSlot("acp:antigravity", "acp:antigravity:human-2", "completed");
    expect(admittedLog.map((e) => e.id)).toEqual([
      "interactive-1",
      "interactive-2",
      "autofix-1",
      "autofix-2",
      "autofix-3",
      "autofix-4",
      "autofix-5",
      "autofix-6",
      "autofix-7",
      "autofix-8",
    ]);
    expect(scheduler.statusForProvider("acp:antigravity").queuedCount).toBe(0);
  });

  it("binds a pending reservation without draining a waiter or releasing another turn", () => {
    const scheduler = new ProviderConcurrencyScheduler();
    scheduler.setCap("codex", 2);
    scheduler.markInFlight("codex", "other");
    scheduler.markInFlight("codex", "pending");
    expect(scheduler.requestSlot({ provider: "codex", threadKey: "next", id: "q", tier: "interactive" }).decision).toBe("held");
    expect(() => scheduler.markInFlight("codex", "other", "pending")).toThrow(/reservation/);
    scheduler.markInFlight("codex", "worker", "pending");
    scheduler.markInFlight("codex", "worker");
    expect(() => scheduler.markInFlight("codex", "third", "pending")).toThrow(/reservation/);
    expect(scheduler.statusForProvider("codex")).toMatchObject({ inFlightCount: 2, queuedCount: 1 });
    expect(scheduler.releaseSlot("codex", "pending", "failed")).toHaveLength(0);
    expect(scheduler.releaseSlot("codex", "worker", "completed")).toMatchObject([{ id: "q" }]);
    expect(scheduler.isThreadInFlight("codex", "other")).toBe(true);
  });

  it("holds all new turns when cap is 0, allows Start now override, and drains when cap rises", () => {
    const admittedLog: ProviderConcurrencyWaitEntry[] = [];
    const scheduler = new ProviderConcurrencyScheduler({
      initialPolicies: {
        codex: { provider: "codex", mode: "inherit_policy", maxConcurrentTurns: 0 },
      },
      onAdmitted: (entries) => admittedLog.push(...entries),
    });

    const first = scheduler.requestSlot({
      id: "i1",
      provider: "codex",
      threadKey: "codex:t1",
      tier: "interactive",
    });
    const second = scheduler.requestSlot({
      id: "b1",
      provider: "codex",
      threadKey: "codex:t2",
      tier: "background",
    });
    expect(first.decision).toBe("held");
    expect(second.decision).toBe("held");
    expect(scheduler.statusForProvider("codex")).toEqual({
      inFlightCount: 0,
      queuedCount: 2,
      effectiveCap: 0,
    });

    // Explicit Start now override admits i1 even at cap 0.
    const started = scheduler.startNow("i1");
    expect(started?.id).toBe("i1");
    expect(scheduler.statusForProvider("codex")).toEqual({
      inFlightCount: 1,
      queuedCount: 1,
      effectiveCap: 0,
    });

    // Raising cap to 2 via syncCaps immediately drains b1 without killing i1.
    scheduler.syncCaps({
      codex: { provider: "codex", mode: "inherit_policy", maxConcurrentTurns: 2 },
    });
    expect(scheduler.isThreadInFlight("codex", "codex:t1")).toBe(true);
    expect(scheduler.isThreadInFlight("codex", "codex:t2")).toBe(true);
    expect(scheduler.statusForProvider("codex")).toEqual({
      inFlightCount: 2,
      queuedCount: 0,
      effectiveCap: 2,
    });
    expect(admittedLog.map((e) => e.id)).toEqual(["i1", "b1"]);
  });

  it("does not let an ineligible wait-queue head block idle threads from open capacity", () => {
    const scheduler = new ProviderConcurrencyScheduler({
      initialPolicies: {
        codex: { provider: "codex", mode: "inherit_policy", maxConcurrentTurns: 2 },
      },
    });

    // Fill cap with t1 and t2, then queue t3.
    expect(scheduler.requestSlot({ id: "r1", provider: "codex", threadKey: "codex:t1", tier: "interactive" }))
      .toMatchObject({ decision: "admitted", acquired: true });
    expect(scheduler.requestSlot({ id: "r2", provider: "codex", threadKey: "codex:t2", tier: "interactive" }))
      .toMatchObject({ decision: "admitted", acquired: true });
    expect(scheduler.requestSlot({ id: "w3", provider: "codex", threadKey: "codex:t3", tier: "interactive" }))
      .toMatchObject({ decision: "held", acquired: false });

    // Externally mark t3 in-flight while w3 still sits at the head of waitQueue,
    // then release t1 and t2 so capacity is 1/2 (one open slot) while w3 is ineligible.
    scheduler.markInFlight("codex", "codex:t3");
    scheduler.releaseSlot("codex", "codex:t1", "completed");
    scheduler.releaseSlot("codex", "codex:t2", "completed");
    expect(scheduler.statusForProvider("codex")).toEqual({
      inFlightCount: 1,
      queuedCount: 1,
      effectiveCap: 2,
    });

    // A new idle thread t4 MUST be admitted into the open slot instead of blocking behind ineligible w3.
    const t4Res = scheduler.requestSlot({
      id: "r4",
      provider: "codex",
      threadKey: "codex:t4",
      tier: "background",
    });
    expect(t4Res).toMatchObject({ decision: "admitted", acquired: true });
    expect(scheduler.statusForProvider("codex").inFlightCount).toBe(2);

    // Requesting a slot on already-in-flight t3 reuses its slot with acquired: false.
    const steerRes = scheduler.requestSlot({
      id: "steer-t3",
      provider: "codex",
      threadKey: "codex:t3",
      tier: "interactive",
    });
    expect(steerRes).toMatchObject({ decision: "admitted", acquired: false });
  });

  it("classifies interactive vs background turn tiers accurately", () => {
    expect(classifyTurnConcurrencyTier({ origin: "manual" })).toBe("interactive");
    expect(classifyTurnConcurrencyTier({ origin: "messaging" })).toBe("interactive");
    expect(
      classifyTurnConcurrencyTier({
        origin: "automation",
        messageOrigin: { kind: "pwragent", operatorApproved: true },
      }),
    ).toBe("interactive");
    expect(classifyTurnConcurrencyTier({ origin: "automation" })).toBe("background");
    expect(classifyTurnConcurrencyTier({ origin: "scheduled" })).toBe("background");
    expect(
      classifyTurnConcurrencyTier({
        origin: "manual",
        messageOrigin: { kind: "agent" },
      }),
    ).toBe("background");
    expect(
      classifyTurnConcurrencyTier({
        origin: "manual",
        messageOrigin: { kind: "pwragent" },
      }),
    ).toBe("background");
  });
});
