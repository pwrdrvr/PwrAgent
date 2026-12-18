import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";
import type { NavigationPresentedThread } from "../navigation-loaded-rows";
import {
  NavigationOptimisticOverlay,
  type NavigationFenceResourceState,
  type NavigationReadWatermarkEntry,
  type NavigationThreadFieldName,
  type NavigationThreadFieldPatch,
} from "../navigation-optimistic-overlay";

async function drainSchedulerUntil(
  scheduler: fc.Scheduler,
  done: () => boolean,
  maxSteps = 400,
): Promise<void> {
  for (let step = 0; step < maxSteps && !done(); step += 1) {
    if (scheduler.count() > 0) {
      await scheduler.waitOne();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (!done()) {
    throw new Error(`DST scheduler timed out draining tasks after ${maxSteps} steps`);
  }
}

function dstRunCount(defaultRuns: number): number {
  const raw = process.env.MBT_RUNS;
  if (!raw) return defaultRuns;
  const count = Math.trunc(Number(raw));
  return Number.isFinite(count) && count >= 1 ? count : defaultRuns;
}

const LENS_REQ: NavigationQueryRequest = {
  protocol: 2,
  consumer: "main-sidebar",
  inventory: "viewer",
  query: { kind: "lens", lens: "recents" },
};

const DIR_REQ: NavigationQueryRequest = {
  protocol: 2,
  consumer: "main-sidebar",
  inventory: "viewer",
  query: { kind: "directory", directoryKey: "dir-1", roots: "unpinned" },
};

const CHILDREN_REQ: NavigationQueryRequest = {
  protocol: 2,
  consumer: "main-sidebar",
  inventory: "viewer",
  query: { kind: "children", parent: { backend: "codex", threadId: "p1" } },
};

function makeRow(overrides: Partial<NavigationPresentedThread> = {}): NavigationPresentedThread {
  return {
    source: "codex",
    id: "t1",
    title: "Thread 1",
    titleSource: "derived",
    linkedDirectories: [],
    updatedAt: 5_000,
    createdAt: 1_000,
    inbox: { inInbox: true, lastSeenAt: 2_000, lastSeenUpdatedAt: 2_000 },
    reactions: [],
    ...overrides,
  } as NavigationPresentedThread;
}

function makeResource(
  request: NavigationQueryRequest,
  sequence: number,
  options: { loading?: boolean; stale?: boolean; restoredFromCache?: boolean; hasPage?: boolean } = {},
): NavigationFenceResourceState {
  return {
    loading: options.loading ?? false,
    restoredFromCache: options.restoredFromCache ?? false,
    state: {
      request,
      page: options.hasPage === false ? undefined : { seq: sequence },
      pendingSequence: sequence,
      acceptedSequence: sequence,
      stale: options.stale ?? false,
    },
  };
}

type OverlayOp =
  | { kind: "optimistic"; field: "pin" | "parent" | "subthreadsCollapsed"; value: string; outcome: "settle" | "abort"; passTokenOnAbort: boolean }
  | { kind: "event"; field: "pin" | "parent" | "subthreadsCollapsed"; value: string }
  | { kind: "pageLand"; resourceId: "lens" | "directory:d1" | "children:p1"; bumpSeq: boolean; stale: boolean };

function makePatch(field: "pin" | "parent" | "subthreadsCollapsed", value: string): NavigationThreadFieldPatch {
  if (field === "pin") {
    return { field: "pin", pinnedRank: value === "none" ? undefined : value };
  }
  if (field === "parent") {
    return {
      field: "parent",
      parentThreadId: value === "none" ? undefined : value,
      parentThreadBackend: value === "none" ? undefined : "codex",
      parentThreadInstanceId: undefined,
    };
  }
  return { field: "subthreadsCollapsed", collapsed: value === "a" };
}

function readRowField(row: NavigationPresentedThread, field: "pin" | "parent" | "subthreadsCollapsed"): string {
  if (field === "pin") return row.pinnedRank ?? "none";
  if (field === "parent") return row.parentThreadId ?? "none";
  return row.subthreadsCollapsed ? "a" : "b";
}

function patchValue(patch: NavigationThreadFieldPatch): string {
  if (patch.field === "pin") return patch.pinnedRank ?? "none";
  if (patch.field === "parent") return patch.parentThreadId ?? "none";
  if (patch.field === "subthreadsCollapsed") return patch.collapsed ? "a" : "b";
  return "";
}

const overlayOpArb: fc.Arbitrary<OverlayOp> = fc.oneof(
  fc.record({
    kind: fc.constant("optimistic" as const),
    field: fc.constantFrom("pin" as const, "parent" as const, "subthreadsCollapsed" as const),
    value: fc.constantFrom("a", "b", "none"),
    outcome: fc.constantFrom("settle" as const, "abort" as const),
    passTokenOnAbort: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("event" as const),
    field: fc.constantFrom("pin" as const, "parent" as const, "subthreadsCollapsed" as const),
    value: fc.constantFrom("a", "b", "none"),
  }),
  fc.record({
    kind: fc.constant("pageLand" as const),
    resourceId: fc.constantFrom("lens" as const, "directory:d1" as const, "children:p1" as const),
    bumpSeq: fc.boolean(),
    stale: fc.boolean(),
  }),
);

describe("NavigationOptimisticOverlay DST", () => {
  it("matches an in-flight stack + settled-fallback oracle and retires cleanly across arbitrary async mutation and page interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(overlayOpArb, { minLength: 4, maxLength: 20 }),
        async (scheduler, ops) => {
          const overlay = new NavigationOptimisticOverlay();
          const threadKey = "codex:t1";

          const resourceSeq = new Map<string, number>([
            ["lens", 1],
            ["directory:d1", 1],
            ["children:p1", 1],
          ]);
          const resourceReqs = new Map<string, NavigationQueryRequest>([
            ["lens", LENS_REQ],
            ["directory:d1", DIR_REQ],
            ["children:p1", CHILDREN_REQ],
          ]);
          const resourceStates = new Map<string, NavigationFenceResourceState>([
            ["lens", makeResource(LENS_REQ, 1)],
            ["directory:d1", makeResource(DIR_REQ, 1)],
            ["children:p1", makeResource(CHILDREN_REQ, 1)],
          ]);

          const snapshotReads = (): Map<string, NavigationReadWatermarkEntry> =>
            new Map(
              [...resourceSeq.entries()].map(([id, seq]) => [
                id,
                { request: resourceReqs.get(id)!, sequence: seq },
              ]),
            );

          // Reference oracle per field: ordered in-flight stack + token-ordered settled snapshot.
          type FieldOracle = {
            inFlight: Array<{ token: number; patch: NavigationThreadFieldPatch }>;
            settled?: { token: number; patch: NavigationThreadFieldPatch };
            tokenlessPopped: Set<number>;
          };
          const oracle = new Map<NavigationThreadFieldName, FieldOracle>();
          const getOracle = (field: NavigationThreadFieldName): FieldOracle => {
            let state = oracle.get(field);
            if (!state) {
              state = { inFlight: [], tokenlessPopped: new Set() };
              oracle.set(field, state);
            }
            return state;
          };
          let eventTokenClock = 0;

          const invariantErrors: string[] = [];
          let pendingOps = 0;
          const opPromises: Promise<void>[] = [];

          for (let i = 0; i < ops.length; i += 1) {
            const op = ops[i]!;
            pendingOps += 1;
            const run = scheduler
              .schedule(Promise.resolve(), `op:${i}:${op.kind}`)
              .then(async () => {
                if (op.kind === "optimistic") {
                  const patch = makePatch(op.field, op.value);
                  const readsAtStart = snapshotReads();
                  const token = overlay.beginOptimistic(threadKey, patch, readsAtStart);
                  eventTokenClock = Math.max(eventTokenClock, token);
                  const state = getOracle(op.field);
                  state.inFlight.push({ token, patch });

                  // Pause the IPC round trip under fc.scheduler so other mutations/pages interleave!
                  await scheduler.schedule(Promise.resolve(), `ipc:${i}:${op.outcome}`);

                  if (op.outcome === "settle") {
                    const readsAtEnd = snapshotReads();
                    const idx = state.inFlight.findIndex((entry) => entry.token === token);
                    let matched = false;
                    if (idx >= 0) {
                      state.inFlight.splice(idx, 1);
                      matched = true;
                    } else if (state.tokenlessPopped.has(token) && state.inFlight.length > 0) {
                      state.tokenlessPopped.delete(token);
                      const shifted = state.inFlight.shift()!;
                      state.tokenlessPopped.add(shifted.token);
                      matched = true;
                    }
                    if (state.inFlight.length === 0) state.tokenlessPopped.clear();
                    const highestInFlight = state.inFlight.at(-1)?.token ?? 0;
                    const highestSettled = state.settled?.token ?? 0;
                    const expectedIsLatest = matched
                      ? token >= highestInFlight && token >= highestSettled
                      : state.inFlight.length === 0 && token >= highestSettled;
                    if (matched || (state.inFlight.length === 0 && token >= highestSettled)) {
                      if (!state.settled || token >= state.settled.token) {
                        state.settled = { token, patch };
                      }
                    }
                    const actualIsLatest = overlay.settleOptimistic(threadKey, patch, readsAtEnd, token);
                    if (actualIsLatest !== expectedIsLatest) {
                      invariantErrors.push(`settleOptimistic(${op.field}, ${token}): expected ${expectedIsLatest}, got ${actualIsLatest}`);
                    }
                  } else {
                    if (op.passTokenOnAbort) {
                      const idx = state.inFlight.findIndex((entry) => entry.token === token);
                      if (idx >= 0) {
                        state.inFlight.splice(idx, 1);
                      } else if (state.tokenlessPopped.has(token) && state.inFlight.length > 0) {
                        state.tokenlessPopped.delete(token);
                        const shifted = state.inFlight.shift()!;
                        state.tokenlessPopped.add(shifted.token);
                      }
                      overlay.abortOptimistic(threadKey, op.field, token);
                    } else {
                      const shifted = state.inFlight.shift();
                      if (shifted && state.inFlight.length > 0) {
                        state.tokenlessPopped.add(shifted.token);
                      }
                      overlay.abortOptimistic(threadKey, op.field);
                    }
                    if (state.inFlight.length === 0) state.tokenlessPopped.clear();
                  }
                  // Verify active in-flight expectation on a stale incoming row.
                  const topInFlight = state.inFlight.at(-1);
                  const expectedActive = topInFlight && (!state.settled || topInFlight.token > state.settled.token)
                    ? topInFlight.patch
                    : state.settled?.patch;
                  if (expectedActive && state.inFlight.length > 0) {
                    const staleRow = makeRow({
                      pinnedRank: "stale-pin",
                      parentThreadId: "stale-parent",
                      subthreadsCollapsed: false,
                    });
                    const applied = overlay.applyToIncomingRow(
                      threadKey,
                      staleRow,
                      "lens",
                      makeResource(LENS_REQ, 1, { stale: true }),
                    );
                    const actualField = readRowField(applied, op.field);
                    const expectedField = patchValue(expectedActive);
                    if (actualField !== expectedField) {
                      invariantErrors.push(`inFlight(${op.field}): expected ${expectedField}, got ${actualField}`);
                    }
                  }
                  return;
                }

                if (op.kind === "event") {
                  const patch = makePatch(op.field, op.value);
                  const state = getOracle(op.field);
                  const reads = snapshotReads();
                  const admitted = overlay.recordEventPatch(threadKey, patch, reads);
                  if (state.inFlight.length === 0) {
                    eventTokenClock += 1;
                    state.settled = { token: eventTokenClock, patch };
                  } else {
                    const highestInFlight = state.inFlight.at(-1)!.token;
                    if (!state.settled || state.settled.token <= highestInFlight) {
                      state.settled = { token: state.settled?.token ?? 0, patch };
                    }
                  }
                  if (admitted !== (state.inFlight.length === 0)) {
                    invariantErrors.push(`recordEventPatch(${op.field}): admitted=${admitted} with inFlight=${state.inFlight.length}`);
                  }
                  return;
                }

                // pageLand
                const nextSeq = op.bumpSeq ? (resourceSeq.get(op.resourceId) ?? 1) + 1 : (resourceSeq.get(op.resourceId) ?? 1);
                resourceSeq.set(op.resourceId, nextSeq);
                const nextResource = makeResource(resourceReqs.get(op.resourceId)!, nextSeq, {
                  stale: op.stale,
                });
                resourceStates.set(op.resourceId, nextResource);
                const changed = new Set([op.resourceId]);
                const applier = overlay.captureFoldApplier(resourceStates, changed);
                const sampleRow = makeRow({ pinnedRank: "server", parentThreadId: "server", subthreadsCollapsed: false });
                const firstFold = applier ? applier(threadKey, sampleRow, op.resourceId) : sampleRow;

                overlay.reconcileAcceptedResources(resourceStates, changed, new Set(resourceStates.keys()));

                // Pure fold applier invariant (React StrictMode double invocation):
                // calling `applier` AFTER `reconcileAcceptedResources` must produce the exact same row.
                const secondFold = applier ? applier(threadKey, sampleRow, op.resourceId) : sampleRow;
                if (JSON.stringify(secondFold) !== JSON.stringify(firstFold)) {
                  invariantErrors.push(`captureFoldApplier not pure across reconcile on ${op.resourceId}`);
                }
              })
              .finally(() => {
                pendingOps -= 1;
              });
            opPromises.push(run);
          }

          await drainSchedulerUntil(scheduler, () => pendingOps === 0 && scheduler.count() === 0, 500);
          await Promise.allSettled(opPromises);
          expect(invariantErrors).toEqual([]);

          // Advance every active resource strictly past all watermarks with fresh non-stale pages -> all fences must retire!
          const allIds = new Set<string>();
          for (const [id, req] of resourceReqs) {
            const freshSeq = (resourceSeq.get(id) ?? 1) + 1;
            resourceSeq.set(id, freshSeq);
            resourceStates.set(id, makeResource(req, freshSeq, { stale: false, loading: false }));
            allIds.add(id);
          }
          overlay.reconcileAcceptedResources(resourceStates, allIds, allIds);
          expect(overlay.activeFenceCount()).toBe(0);
          expect(overlay.hasActiveFences()).toBe(false);
          expect(overlay.retainedMoveFencedKeys().size).toBe(0);
        },
      ),
      { numRuns: dstRunCount(40) },
    );
  });

  it("restores Click 1's settled fence when overlapping Click 2 aborts, so stale pages cannot roll back Click 1", () => {
    const overlay = new NavigationOptimisticOverlay();
    const key = "codex:t1";
    const readsAt1 = new Map([["lens", { request: LENS_REQ, sequence: 1 }]]);
    const readsAt2 = new Map([["lens", { request: LENS_REQ, sequence: 2 }]]);

    const token1 = overlay.beginOptimistic(
      key,
      { field: "parent", parentThreadId: "pA", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
      readsAt1,
    );
    const token2 = overlay.beginOptimistic(
      key,
      { field: "parent", parentThreadId: "pB", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
      readsAt2,
    );

    // Click 1 succeeds while Click 2 is still in flight -> superseded (returns false).
    expect(
      overlay.settleOptimistic(
        key,
        { field: "parent", parentThreadId: "pA", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
        readsAt2,
        token1,
      ),
    ).toBe(false);

    // Click 2 fails -> abortOptimistic must restore Click 1's settled "pA" fence instead of deleting the fence.
    overlay.abortOptimistic(key, "parent", token2);

    const stalePageRow = makeRow({ parentThreadId: undefined });
    const patched = overlay.applyToIncomingRow(key, stalePageRow, "lens", makeResource(LENS_REQ, 2));
    expect(patched.parentThreadId).toBe("pA");
  });

  it("reverts active patch to Click 1 when overlapping Click 2 aborts while Click 1 is still in flight", () => {
    const overlay = new NavigationOptimisticOverlay();
    const key = "codex:t1";
    const reads = new Map([["lens", { request: LENS_REQ, sequence: 1 }]]);

    overlay.beginOptimistic(
      key,
      { field: "parent", parentThreadId: "pA", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
      reads,
    );
    const token2 = overlay.beginOptimistic(
      key,
      { field: "parent", parentThreadId: "pB", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
      reads,
    );

    overlay.abortOptimistic(key, "parent", token2);

    const patched = overlay.applyToIncomingRow(key, makeRow({ parentThreadId: undefined }), "lens", makeResource(LENS_REQ, 1));
    expect(patched.parentThreadId).toBe("pA");
  });

  it("restores a prior canonical recordEventPatch fence when a subsequent optimistic write aborts", () => {
    const overlay = new NavigationOptimisticOverlay();
    const key = "codex:t1";
    const reads = new Map([["lens", { request: LENS_REQ, sequence: 5 }]]);

    overlay.recordEventPatch(key, { field: "pin", pinnedRank: "0001" }, reads);
    const token = overlay.beginOptimistic(key, { field: "pin", pinnedRank: undefined }, reads);
    overlay.abortOptimistic(key, "pin", token);

    const staleRow = makeRow({ pinnedRank: undefined });
    const patched = overlay.applyToIncomingRow(key, staleRow, "lens", makeResource(LENS_REQ, 5));
    expect(patched.pinnedRank).toBe("0001");
  });

  it("ignores stale settleOptimistic(abortedToken) so an already-aborted write cannot decrement a newer in-flight write", () => {
    const overlay = new NavigationOptimisticOverlay();
    const key = "codex:t1";
    const reads = new Map([["lens", { request: LENS_REQ, sequence: 1 }]]);

    const token1 = overlay.beginOptimistic(key, { field: "subthreadsCollapsed", collapsed: true }, reads);
    overlay.abortOptimistic(key, "subthreadsCollapsed", token1);

    const token2 = overlay.beginOptimistic(key, { field: "subthreadsCollapsed", collapsed: false }, reads);
    // Late duplicate settlement for already-aborted token1 must return false and preserve token2's in-flight hold.
    expect(overlay.settleOptimistic(key, { field: "subthreadsCollapsed", collapsed: true }, reads, token1)).toBe(false);

    // Because token2 is still in flight, even a newer page seq=2 must remain fenced to token2's `collapsed: false`.
    const patched = overlay.applyToIncomingRow(
      key,
      makeRow({ subthreadsCollapsed: true }),
      "lens",
      makeResource(LENS_REQ, 2),
    );
    expect(patched.subthreadsCollapsed).toBe(false);
    expect(overlay.settleOptimistic(key, { field: "subthreadsCollapsed", collapsed: false }, reads, token2)).toBe(true);
  });

  it("strips stale snoozedAt when patching snooze without snoozedAt and never clamps seen lastSeenAt up to a future snoozedUntil", () => {
    const overlay = new NavigationOptimisticOverlay();
    const key = "codex:t1";
    const reads = new Map([["lens", { request: LENS_REQ, sequence: 1 }]]);

    // 1. Snooze patch with snoozedUntil=50_000 and snoozedAt=undefined must strip stale snoozedAt=10_000.
    overlay.recordEventPatch(key, { field: "snooze", snoozedUntil: 50_000, snoozedAt: undefined }, reads);
    const snoozedPatched = overlay.applyToIncomingRow(
      key,
      makeRow({ snoozedUntil: 30_000, snoozedAt: 10_000 }),
      "lens",
      makeResource(LENS_REQ, 1),
    );
    expect(snoozedPatched.snoozedUntil).toBe(50_000);
    expect(snoozedPatched.snoozedAt).toBeUndefined();

    // 2. Seen patch with explicit lastSeenAt=20_000 on an actively snoozed row (snoozedUntil=50_000 in the future)
    // must keep lastSeenAt=20_000 instead of clamping it to the future 50_000.
    overlay.recordEventPatch(key, { field: "seen", inInbox: false, seenUpdatedAt: 5_000, lastSeenAt: 20_000 }, reads);
    const seenPatched = overlay.applyToIncomingRow(
      key,
      makeRow({ updatedAt: 5_000, snoozedUntil: 50_000, snoozedAt: 10_000, inbox: { inInbox: true, lastSeenAt: 15_000 } }),
      "lens",
      makeResource(LENS_REQ, 1),
    );
    expect(seenPatched.inbox.inInbox).toBe(false);
    expect(seenPatched.inbox.lastSeenAt).toBe(20_000);
  });

  it("prefers evicting settled fences over active in-flight optimistic writes at MAX_FENCED_THREADS", () => {
    const overlay = new NavigationOptimisticOverlay();
    const reads = new Map([["lens", { request: LENS_REQ, sequence: 1 }]]);

    // First entry is an active in-flight optimistic write.
    overlay.beginOptimistic("codex:in-flight", { field: "pin", pinnedRank: "0001" }, reads);
    // Fill past MAX_FENCED_THREADS (1024) with settled event patches.
    for (let i = 0; i < 1_050; i += 1) {
      overlay.recordEventPatch(`codex:settled-${i}`, { field: "pin", pinnedRank: `r-${i}` }, reads);
    }

    // The active in-flight optimistic write must NOT have been evicted!
    const patched = overlay.applyToIncomingRow(
      "codex:in-flight",
      makeRow({ id: "in-flight", pinnedRank: undefined }),
      "lens",
      makeResource(LENS_REQ, 2),
    );
    expect(patched.pinnedRank).toBe("0001");
  });

  it("keeps Click 2 active and rejects stale Click 1 when Click 2 settles before Click 1 (out-of-order IPC)", () => {
    const overlay = new NavigationOptimisticOverlay();
    const key = "codex:t1";
    const reads = new Map([["lens", { request: LENS_REQ, sequence: 1 }]]);

    const token1 = overlay.beginOptimistic(key, { field: "pin", pinnedRank: "0001" }, reads);
    const token2 = overlay.beginOptimistic(key, { field: "pin", pinnedRank: undefined }, reads);

    // Click 2 settles first while Click 1 is still in flight.
    expect(overlay.settleOptimistic(key, { field: "pin", pinnedRank: undefined }, reads, token2)).toBe(true);
    const duringClick1 = overlay.applyToIncomingRow(
      key,
      makeRow({ pinnedRank: "stale-pin" }),
      "lens",
      makeResource(LENS_REQ, 1, { stale: true }),
    );
    expect(duringClick1.pinnedRank).toBeUndefined();

    // Older Click 1 settles second: it must NOT supersede Click 2 or overwrite the settled overlay.
    expect(overlay.settleOptimistic(key, { field: "pin", pinnedRank: "0001" }, reads, token1)).toBe(false);
    const afterClick1 = overlay.applyToIncomingRow(
      key,
      makeRow({ pinnedRank: "stale-pin" }),
      "lens",
      makeResource(LENS_REQ, 1),
    );
    expect(afterClick1.pinnedRank).toBeUndefined();

    // Once a strictly newer fresh page lands, the fence retires cleanly.
    const resources = new Map([["lens", makeResource(LENS_REQ, 2)]]);
    overlay.reconcileAcceptedResources(resources, new Set(["lens"]), new Set(["lens"]));
    expect(overlay.activeFenceCount()).toBe(0);
  });

  it("retires cleanly without leaking an open fence when a tokenless abort overlaps a tokenized settle or abort", () => {
    const overlay = new NavigationOptimisticOverlay();
    const key = "codex:t1";
    const reads = new Map([["lens", { request: LENS_REQ, sequence: 1 }]]);

    // Case 1: tokenless abort overlaps a tokenized settle.
    overlay.beginOptimistic(key, { field: "pin", pinnedRank: "0001" }, reads);
    const token2 = overlay.beginOptimistic(key, { field: "pin", pinnedRank: "0002" }, reads);
    overlay.abortOptimistic(key, "pin");
    expect(overlay.settleOptimistic(key, { field: "pin", pinnedRank: "0002" }, reads, token2)).toBe(true);

    const resources = new Map([["lens", makeResource(LENS_REQ, 2)]]);
    overlay.reconcileAcceptedResources(resources, new Set(["lens"]), new Set(["lens"]));
    expect(overlay.activeFenceCount()).toBe(0);

    // Case 2: tokenless abort overlaps a tokenized abort.
    overlay.beginOptimistic(key, { field: "parent", parentThreadId: "p1", parentThreadBackend: "codex", parentThreadInstanceId: undefined }, reads);
    const parentToken2 = overlay.beginOptimistic(
      key,
      { field: "parent", parentThreadId: "p2", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
      reads,
    );
    overlay.abortOptimistic(key, "parent");
    overlay.abortOptimistic(key, "parent", parentToken2);
    expect(overlay.activeFenceCount()).toBe(0);

    // Case 3: 3-write chained shift when tokenless abort removes oldest while middle write is the aborted one.
    const tA = overlay.beginOptimistic(key, { field: "pin", pinnedRank: "0001" }, reads);
    overlay.beginOptimistic(key, { field: "pin", pinnedRank: "0002" }, reads); // aborted tokenlessly
    const tC = overlay.beginOptimistic(key, { field: "pin", pinnedRank: "0003" }, reads);
    overlay.abortOptimistic(key, "pin"); // shifts tA into tokenlessPoppedTokens, keeping tC active
    expect(overlay.settleOptimistic(key, { field: "pin", pinnedRank: "0003" }, reads, tC)).toBe(true);
    expect(overlay.settleOptimistic(key, { field: "pin", pinnedRank: "0001" }, reads, tA)).toBe(false);
    overlay.reconcileAcceptedResources(resources, new Set(["lens"]), new Set(["lens"]));
    expect(overlay.activeFenceCount()).toBe(0);

    // Case 4: older tokenless abort overlapping two newer tokenized writes preserves the newest active patch
    // and keeps the middle settle superseded while the newest write is still in flight.
    overlay.beginOptimistic(
      key,
      { field: "parent", parentThreadId: undefined, parentThreadBackend: undefined, parentThreadInstanceId: undefined },
      reads,
    ); // t1: tokenless
    const t2 = overlay.beginOptimistic(
      key,
      { field: "parent", parentThreadId: "pA", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
      reads,
    );
    const t3 = overlay.beginOptimistic(
      key,
      { field: "parent", parentThreadId: "pB", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
      reads,
    );
    overlay.abortOptimistic(key, "parent"); // t1 aborts tokenlessly
    const duringInFlight = overlay.applyToIncomingRow(
      key,
      makeRow({ parentThreadId: "stale" }),
      "lens",
      makeResource(LENS_REQ, 2),
    );
    expect(duringInFlight.parentThreadId).toBe("pB");
    expect(
      overlay.settleOptimistic(
        key,
        { field: "parent", parentThreadId: "pA", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
        reads,
        t2,
      ),
    ).toBe(false);
    const afterT2Settle = overlay.applyToIncomingRow(
      key,
      makeRow({ parentThreadId: "stale" }),
      "lens",
      makeResource(LENS_REQ, 2),
    );
    expect(afterT2Settle.parentThreadId).toBe("pB");
    expect(
      overlay.settleOptimistic(
        key,
        { field: "parent", parentThreadId: "pB", parentThreadBackend: "codex", parentThreadInstanceId: undefined },
        reads,
        t3,
      ),
    ).toBe(true);
    overlay.reconcileAcceptedResources(resources, new Set(["lens"]), new Set(["lens"]));
    expect(overlay.activeFenceCount()).toBe(0);
  });

  it("merges read watermarks monotonically without regressing sequences or dropping prior active resources", () => {
    const overlay = new NavigationOptimisticOverlay();
    const key = "codex:t1";

    // Earlier event fences "lens" at seq 5 and "dir" at seq 2.
    overlay.recordEventPatch(
      key,
      { field: "pin", pinnedRank: "0001" },
      new Map([
        ["lens", { request: LENS_REQ, sequence: 5 }],
        ["dir", { request: DIR_REQ, sequence: 2 }],
      ]),
    );

    // Subsequent event passes a lower seq (3) for the same "lens" request and omits "dir".
    overlay.recordEventPatch(
      key,
      { field: "pin", pinnedRank: "0002" },
      new Map([["lens", { request: LENS_REQ, sequence: 3 }]]),
    );

    // "lens" must stay fenced through seq 5 (NOT regressed to seq 3!).
    const lensSeq4 = overlay.applyToIncomingRow(
      key,
      makeRow({ pinnedRank: undefined }),
      "lens",
      makeResource(LENS_REQ, 4),
    );
    expect(lensSeq4.pinnedRank).toBe("0002");

    const lensSeq5 = overlay.applyToIncomingRow(
      key,
      makeRow({ pinnedRank: undefined }),
      "lens",
      makeResource(LENS_REQ, 5),
    );
    expect(lensSeq5.pinnedRank).toBe("0002");

    // "dir" must STILL be fenced at seq 2 (NOT dropped when omitted by the second patch!).
    const dirSeq2 = overlay.applyToIncomingRow(
      key,
      makeRow({ pinnedRank: undefined }),
      "dir",
      makeResource(DIR_REQ, 2),
    );
    expect(dirSeq2.pinnedRank).toBe("0002");

    // Advancing "lens" to seq 6 and "dir" to seq 3 retires the fence cleanly.
    const resources = new Map([
      ["lens", makeResource(LENS_REQ, 6)],
      ["dir", makeResource(DIR_REQ, 3)],
    ]);
    overlay.reconcileAcceptedResources(resources, new Set(["lens", "dir"]), new Set(["lens", "dir"]));
    expect(overlay.activeFenceCount()).toBe(0);
  });
});
