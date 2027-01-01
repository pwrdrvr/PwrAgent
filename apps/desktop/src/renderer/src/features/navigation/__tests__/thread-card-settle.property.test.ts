import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { THREAD_SETTLE_FEDERATION_CAPABILITY } from "@pwragent/shared/contracts/thread-settle";
import { threadSummaryIdentityKey } from "../../../lib/federated-thread-events";
import { countSettleGroup } from "../archive-group-counts";
import { resolveThreadCardSettleButtonState } from "../thread-card-settle";

type PeerStatus = NonNullable<NavigationThreadSummary["federation"]>["peerStatus"];

const BASE_NOW = new Date(2026, 4, 15, 10, 0, 0, 0).getTime();

function makeThread(overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id: "t1",
    title: "Thread 1",
    titleSource: "explicit",
    source: "codex",
    executionMode: "default",
    createdAt: BASE_NOW - 10_000,
    updatedAt: BASE_NOW - 5_000,
    threadStatus: "idle",
    inbox: { inInbox: false, reason: "new-thread" },
    linkedDirectories: [],
    ...overrides,
  };
}

function makePeerThread(
  peerStatus: PeerStatus,
  capabilities: FederationCapability[],
  overrides: Partial<NavigationThreadSummary> = {},
): NavigationThreadSummary {
  return makeThread({
    federation: {
      ref: {
        backend: "codex",
        threadId: "t1",
        target: { scope: "remote", instanceId: "peer-a" },
      },
      instanceLabel: "Peer A",
      peerStatus,
      capabilities,
    },
    ...overrides,
  });
}

describe("resolveThreadCardSettleButtonState (five hover card states)", () => {
  it("maps the five section-08 states directly", () => {
    // 1. now (idle)
    const nowState = resolveThreadCardSettleButtonState(makeThread(), BASE_NOW);
    expect(nowState).toMatchObject({
      kind: "now",
      primaryLabel: "Settle",
      primaryAction: "settle",
      primaryDisabled: false,
      snoozeEnabled: true,
    });

    // 2. active (running, queued, or sub-thread working)
    const activeState = resolveThreadCardSettleButtonState(
      makeThread({ threadStatus: "active" }),
      BASE_NOW,
    );
    expect(activeState).toMatchObject({
      kind: "active",
      primaryLabel: "Settle",
      primaryAction: "settle",
      primaryDisabled: true,
      refusal: "running",
      snoozeEnabled: true,
    });

    const queuedState = resolveThreadCardSettleButtonState(
      makeThread({
        queuedTurns: [
          {
            queueEntryId: "q1",
            origin: "manual",
            displayText: "hi",
            createdAt: BASE_NOW,
            position: 0,
          },
        ],
      }),
      BASE_NOW,
    );
    expect(queuedState).toMatchObject({
      kind: "active",
      primaryLabel: "Settle",
      primaryDisabled: true,
      refusal: "queued",
      snoozeEnabled: true,
    });

    const subWorkingState = resolveThreadCardSettleButtonState(
      makeThread(),
      BASE_NOW,
      { descendants: [makeThread({ id: "c1", threadStatus: "active" })] },
    );
    expect(subWorkingState).toMatchObject({
      kind: "active",
      primaryLabel: "Settle",
      primaryDisabled: true,
      refusal: "subthread-working",
      snoozeEnabled: true,
    });

    // 3. settled
    const settledState = resolveThreadCardSettleButtonState(
      makeThread({ settledAt: BASE_NOW - 60_000 }),
      BASE_NOW,
    );
    expect(settledState).toMatchObject({
      kind: "settled",
      primaryLabel: "Unsettle",
      primaryAction: "unsettle",
      primaryDisabled: false,
      snoozeEnabled: true,
    });

    // 4. snoozed
    const snoozedState = resolveThreadCardSettleButtonState(
      makeThread({ snoozedAt: BASE_NOW - 60_000, snoozedUntil: BASE_NOW + 3_600_000 }),
      BASE_NOW,
    );
    expect(snoozedState).toMatchObject({
      kind: "snoozed",
      primaryLabel: "Wake",
      primaryAction: "wake",
      primaryDisabled: false,
      snoozeEnabled: true,
    });
    expect(snoozedState?.snoozeWakeLabel).toBeTruthy();

    // 5. peer lacking thread_settle_snooze -> no button
    expect(
      resolveThreadCardSettleButtonState(
        makePeerThread("connected", ["thread_navigation"]),
        BASE_NOW,
      ),
    ).toBeUndefined();

    // Disconnected peer even with capability -> no button
    expect(
      resolveThreadCardSettleButtonState(
        makePeerThread("disconnected", ["thread_navigation", THREAD_SETTLE_FEDERATION_CAPABILITY]),
        BASE_NOW,
      ),
    ).toBeUndefined();

    // Peer WITH thread_settle_snooze + thread_navigation -> offered
    expect(
      resolveThreadCardSettleButtonState(
        makePeerThread("connected", ["thread_navigation", THREAD_SETTLE_FEDERATION_CAPABILITY]),
        BASE_NOW,
      ),
    ).toMatchObject({ kind: "now", primaryLabel: "Settle" });

    // Native sub-agent -> no button
    expect(
      resolveThreadCardSettleButtonState(
        makeThread({ codexNativeSubAgent: { parentThreadId: "parent" } }),
        BASE_NOW,
      ),
    ).toBeUndefined();
  });

  it("reports parent + sub-threads count in Settle and Unsettle tooltips whenever a thread has sub-threads", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 0, max: 20 }),
        fc.boolean(),
        fc.boolean(),
        (childCount, extraGrandchildren, exact, settled) => {
          const threadCount = 1 + childCount + extraGrandchildren;
          const state = resolveThreadCardSettleButtonState(
            makeThread(settled ? { settledAt: BASE_NOW - 60_000 } : {}),
            BASE_NOW,
            { group: { childCount, threadCount, exact } },
          );
          const countText = `${exact ? "" : "at least "}${threadCount} threads`;
          expect(state?.primaryTooltip).toBe(
            settled
              ? `Unsettle thread + sub-threads (${countText})`
              : `Settle thread + sub-threads (${countText})`,
          );
        },
      ),
      { numRuns: 100 },
    );

    expect(
      resolveThreadCardSettleButtonState(makeThread(), BASE_NOW, {
        group: { childCount: 0, threadCount: 1, exact: true },
      })?.primaryTooltip,
    ).toBe("Settle thread");
    expect(
      resolveThreadCardSettleButtonState(makeThread({ settledAt: BASE_NOW - 60_000 }), BASE_NOW, {
        group: { childCount: 0, threadCount: 1, exact: true },
      })?.primaryTooltip,
    ).toBe("Move back to Unpinned");
  });

  it("counts only same-owner descendants whose settlement state changes in countSettleGroup", () => {
    const childSpecArb = fc.record({
      remote: fc.boolean(),
      settled: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.array(childSpecArb, { minLength: 0, maxLength: 6 }),
        (settling, specs) => {
          const parent = makeThread({
            id: "root",
            ...(settling ? {} : { settledAt: BASE_NOW - 60_000 }),
          });
          const children = specs.map((spec, index): NavigationThreadSummary => {
            const id = `c-${index}`;
            const base = spec.remote
              ? makePeerThread("connected", ["thread_navigation", THREAD_SETTLE_FEDERATION_CAPABILITY], { id })
              : makeThread({ id });
            return {
              ...base,
              parentThreadId: parent.id,
              ...(spec.settled ? { settledAt: BASE_NOW - 30_000 } : {}),
            };
          });
          const all = [parent, ...children];
          const byKey = new Map(all.map((t) => [threadSummaryIdentityKey(t), t]));
          const counts = countSettleGroup(parent, all, byKey, { settled: settling });
          const expectedChildren = specs.filter((spec) => !spec.remote && (settling ? !spec.settled : spec.settled)).length;
          expect(counts).toEqual({
            childCount: expectedChildren,
            threadCount: 1 + expectedChildren,
            exact: true,
          });
        },
      ),
      { numRuns: 100 },
    );
  });

  it("obeys the state-to-button mapping invariants across arbitrary thread combinations", () => {
    const arb = fc.record({
      isRemote: fc.boolean(),
      peerConnected: fc.boolean(),
      hasSettleCap: fc.boolean(),
      hasNavCap: fc.boolean(),
      isNativeSubAgent: fc.boolean(),
      pinned: fc.boolean(),
      settled: fc.boolean(),
      snoozeOffsetMs: fc.option(fc.integer({ min: -3_600_000, max: 3_600_000 }), { nil: undefined }),
      running: fc.boolean(),
      queued: fc.boolean(),
      childWorking: fc.boolean(),
    });

    fc.assert(
      fc.property(arb, (input) => {
        const capabilities: FederationCapability[] = [
          ...(input.hasNavCap ? (["thread_navigation"] as const) : []),
          ...(input.hasSettleCap ? ([THREAD_SETTLE_FEDERATION_CAPABILITY] as const) : []),
        ];
        const base = input.isRemote
          ? makePeerThread(input.peerConnected ? "connected" : "disconnected", capabilities)
          : makeThread();
        const thread: NavigationThreadSummary = {
          ...base,
          ...(input.isNativeSubAgent ? { codexNativeSubAgent: { parentThreadId: "root" } } : {}),
          ...(input.pinned ? { pinnedRank: "a0" } : {}),
          ...(input.settled ? { settledAt: BASE_NOW - 10_000 } : {}),
          ...(input.snoozeOffsetMs !== undefined
            ? { snoozedAt: BASE_NOW - 5_000, snoozedUntil: BASE_NOW + input.snoozeOffsetMs }
            : {}),
          threadStatus: input.running ? "active" : "idle",
          ...(input.queued
            ? {
                queuedTurns: [
                  {
                    queueEntryId: "q",
                    origin: "manual" as const,
                    displayText: "x",
                    createdAt: BASE_NOW,
                    position: 0,
                  },
                ],
              }
            : {}),
        };
        const descendants = input.childWorking ? [makeThread({ id: "child", threadStatus: "active" })] : [];
        const result = resolveThreadCardSettleButtonState(thread, BASE_NOW, { descendants });

        const shouldOffer = !input.isNativeSubAgent
          && (!input.isRemote || (input.peerConnected && input.hasNavCap && input.hasSettleCap));

        if (!shouldOffer) {
          expect(result).toBeUndefined();
          return;
        }
        expect(result).toBeDefined();
        expect(result!.snoozeEnabled).toBe(true);

        if (input.settled && !input.pinned) {
          expect(result!.kind).toBe("settled");
          expect(result!.primaryLabel).toBe("Unsettle");
          expect(result!.primaryAction).toBe("unsettle");
          expect(result!.primaryDisabled).toBe(false);
        } else if (!input.settled && input.snoozeOffsetMs !== undefined && input.snoozeOffsetMs > 0) {
          expect(result!.kind).toBe("snoozed");
          expect(result!.primaryLabel).toBe("Wake");
          expect(result!.primaryAction).toBe("wake");
          expect(result!.primaryDisabled).toBe(false);
        } else if (input.running || input.queued || input.childWorking) {
          expect(result!.kind).toBe("active");
          expect(result!.primaryLabel).toBe("Settle");
          expect(result!.primaryDisabled).toBe(true);
        } else {
          expect(result!.kind).toBe("now");
          expect(result!.primaryLabel).toBe("Settle");
          expect(result!.primaryAction).toBe("settle");
          expect(result!.primaryDisabled).toBe(false);
        }
      }),
      { numRuns: 100 },
    );
  });
});
