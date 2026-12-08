import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BoundaryTripwireError,
  BoundaryTripwireRegistry,
} from "@pwragent/shared/boundary-tripwire";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  NavigationQueryPage,
  NavigationQueryRequest,
  PrLifecycleState,
  PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  navigationDiagnosticTrigger,
  safeNavigationDiagnosticTrigger,
} from "../../../../shared/navigation-diagnostic-cause";
import { rendererBoundaryTripwire } from "../boundary-tripwire";
import type { NavigationLoadedRows, NavigationPresentedThread } from "../navigation-loaded-rows";
import {
  observeNavigationLoadedRowStaleReads,
  observeNavigationPageAcceptance,
  pickNavigationChangedPageTrigger,
  type NavigationPageAcceptanceSnapshot,
} from "../navigation-stale-read-tripwire";
import { NavigationWindowQueries } from "../navigation-window-queries";
import { NavigationWiggleTripwire } from "../navigation-wiggle-tripwire";

function makeRequest(): NavigationQueryRequest {
  return {
    protocol: 2,
    consumer: "main-sidebar",
    pageSize: 10,
    query: { kind: "lens", lens: "inbox" },
  };
}

function makePage(ownerEpoch: string, observation: number, unchanged?: true): NavigationQueryPage {
  return {
    protocol: 2,
    queryKey: "lens:inbox",
    generation: `gen-${observation}`,
    ownerEpoch,
    observation,
    countsRevision: `rev-${observation}`,
    counts: { total: 0, active: 0, unread: 0, review: 0 },
    coverage: { state: "complete" },
    entries: [],
    complete: true,
    ...(unchanged ? { unchanged: true } : {}),
  };
}

function makePr(number: number, lifecycleState: PrLifecycleState): PrSummary {
  return {
    provider: "github.com",
    org: "pwrdrvr",
    repo: "PwrAgent",
    number,
    state: lifecycleState === "merged" ? "merged" : "passing",
    lifecycleState,
    url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
  };
}

function makeRow(params: {
  id: string;
  updatedAt: number;
  ownerInstanceId?: string;
  prs?: PrSummary[];
  title?: string;
}): NavigationPresentedThread {
  return {
    id: params.id,
    ref: {
      backend: "codex",
      threadId: params.id,
      ...(params.ownerInstanceId ? { ownerInstanceId: params.ownerInstanceId } : {}),
    },
    title: params.title ?? `Secret title for ${params.id}`,
    titleSource: "explicit",
    summary: "Summary",
    source: "codex",
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: params.updatedAt,
    ...(params.prs ? { prs: params.prs } : {}),
  };
}

function makeLoadedRows(
  rows: NavigationPresentedThread[],
  ownerInstanceId?: string,
): NavigationLoadedRows {
  return {
    threadRows: new Map(rows.map((row) => [row.id, row])),
    directoryRows: new Map(),
    ...(ownerInstanceId
      ? { federationTarget: { scope: "remote" as const, instanceId: ownerInstanceId } }
      : {}),
  };
}

describe("navigation stale-read tripwire & trigger attribution", () => {
  afterEach(() => {
    rendererBoundaryTripwire.clear();
  });

  it("stamps lastAcceptedTrigger through NavigationWindowQueries across initial load and event-driven refresh with zero tripwires", async () => {
    rendererBoundaryTripwire.clear();
    let observation = 0;
    const getNavigationQueryPage = vi.fn(async () => {
      observation += 1;
      return makePage("epoch-1", observation);
    });
    const controller = new NavigationWindowQueries({
      getNavigationQueryPage,
      releaseNavigationQuery: vi.fn(async () => undefined),
    });

    try {
      await rendererBoundaryTripwire.withStrict(async () => {
        const request = makeRequest();
        controller.setDemand(new Map([["lens", request]]));
        await controller.refresh();
        expect(controller.getSnapshot().resources.get("lens")?.state.page?.observation).toBe(1);
        expect(controller.getSnapshot().resources.get("lens")?.lastAcceptedTrigger).toBe("navigation/refresh");

        const turnCompletedEvent: AgentEvent = {
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: { threadId: "t-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
          },
        };
        controller.invalidate(undefined, [{ scope: "local" }], turnCompletedEvent);
        await controller.refresh(undefined, undefined, true);
        expect(controller.getSnapshot().resources.get("lens")?.state.page?.observation).toBe(2);
        expect(controller.getSnapshot().resources.get("lens")?.lastAcceptedTrigger).toBe("turn/completed");
        expect(rendererBoundaryTripwire.snapshot().total).toBe(0);
      });
    } finally {
      controller.dispose();
    }
  });

  it("rejects NavigationWindowQueries.refresh() with BoundaryTripwireError on same-epoch observation regression without mutating resource state", async () => {
    rendererBoundaryTripwire.clear();
    const pages = [makePage("epoch-1", 5), makePage("epoch-1", 3)];
    const getNavigationQueryPage = vi.fn(async () => pages.shift() ?? makePage("epoch-1", 3));
    const controller = new NavigationWindowQueries({
      getNavigationQueryPage,
      releaseNavigationQuery: vi.fn(async () => undefined),
    });

    try {
      // Non-main-sidebar consumers (e.g. "search") bypass main-sidebar's
      // pre-accept READ_OVERTAKEN discard, exercising acceptState's tripwire
      // gate and NavigationWindowQueries.read() rethrow path directly.
      controller.setDemand(new Map([["lens", { ...makeRequest(), consumer: "search" }]]));
      await controller.refresh();
      expect(controller.getSnapshot().resources.get("lens")?.state.page?.observation).toBe(5);

      await expect(
        rendererBoundaryTripwire.withStrict(async () => {
          await controller.refresh();
        }),
      ).rejects.toBeInstanceOf(BoundaryTripwireError);

      // Byte/proof accounting and resource.value must not advance past the
      // previously accepted page when strict tripwire rejects the transition.
      expect(controller.getSnapshot().resources.get("lens")?.state.page?.observation).toBe(5);
      const snap = rendererBoundaryTripwire.snapshot();
      expect(snap.countsByKind["stale-read-overwrite"]).toBe(1);
      expect(snap.events[0]).toMatchObject({
        kind: "stale-read-overwrite",
        surface: "renderer",
        reason: "stale-page-regression",
        detailCode: "owner-observation",
      });
    } finally {
      controller.dispose();
    }
  });

  it("falls through to sanitized diagnostic.caller when diagnostic.trigger is unallowlisted", async () => {
    rendererBoundaryTripwire.clear();
    let releaseFirstRead!: (page: NavigationQueryPage) => void;
    const firstRead = new Promise<NavigationQueryPage>((resolve) => {
      releaseFirstRead = resolve;
    });
    let callCount = 0;
    const getNavigationQueryPage = vi.fn(async () => {
      callCount += 1;
      if (callCount === 1) return firstRead;
      return makePage("epoch-1", callCount);
    });
    const controller = new NavigationWindowQueries({
      getNavigationQueryPage,
      releaseNavigationQuery: vi.fn(async () => undefined),
    });

    try {
      controller.setDemand(new Map([["lens", makeRequest()]]));
      // First refresh attaches an unallowlisted diagnostic.trigger while the read is pending.
      const pendingFirst = controller.refresh(undefined, undefined, false, "event", "event/thread-start-ended", false, true);
      // Coalesced refresh with an allowlisted caller attaches diagnostic.caller without clearing diagnostic.trigger.
      const pendingSecond = controller.refresh(undefined, undefined, false, "refresh", "action/reply-refresh", false, true);
      releaseFirstRead(makePage("epoch-1", 1));
      await Promise.all([pendingFirst, pendingSecond]);
      expect(controller.getSnapshot().resources.get("lens")?.lastAcceptedTrigger).toBe("action/reply-refresh");
    } finally {
      controller.dispose();
    }
  });

  it("flags acceptedSequence and owner-observation regressions while staying silent on monotonic progressions and epoch changes", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 1, max: 200 }),
        fc.integer({ min: 1, max: 200 }),
        fc.boolean(),
        (prevSeq, nextSeq, prevObs, nextObs, sameEpoch) => {
          const registry = new BoundaryTripwireRegistry();
          const request = makeRequest();
          const previous: NavigationPageAcceptanceSnapshot = {
            state: {
              request,
              pendingSequence: prevSeq,
              acceptedSequence: prevSeq,
              stale: false,
              page: makePage("epoch-1", prevObs),
            },
          };
          const next: NavigationPageAcceptanceSnapshot = {
            state: {
              request,
              pendingSequence: nextSeq,
              acceptedSequence: nextSeq,
              stale: false,
              page: makePage(sameEpoch ? "epoch-1" : "epoch-2", nextObs),
            },
          };

          observeNavigationPageAcceptance(previous, next, registry);
          const snap = registry.snapshot();
          const seqRegressed = nextSeq < prevSeq;
          const obsRegressed = sameEpoch && nextObs < prevObs;
          const expectedCount = (seqRegressed ? 1 : 0) + (obsRegressed ? 1 : 0);

          expect(snap.total).toBe(expectedCount);
          expect(snap.countsByKind["stale-read-overwrite"]).toBe(expectedCount);
          if (seqRegressed) {
            expect(snap.events.some((e) => e.reason === "stale-page-regression" && e.detailCode === "accepted-sequence")).toBe(true);
          }
          if (obsRegressed) {
            expect(snap.events.some((e) => e.reason === "stale-page-regression" && e.detailCode === "owner-observation")).toBe(true);
          }
        },
      ),
      { numRuns: 60 },
    );
  });

  it("ignores restoredFromCache upgrades and unchanged page acknowledgements", () => {
    const registry = new BoundaryTripwireRegistry();
    const request = makeRequest();
    const cached: NavigationPageAcceptanceSnapshot = {
      restoredFromCache: true,
      state: {
        request,
        pendingSequence: 10,
        acceptedSequence: 10,
        stale: false,
        page: makePage("epoch-1", 50),
      },
    };
    const fresh: NavigationPageAcceptanceSnapshot = {
      restoredFromCache: false,
      state: {
        request,
        pendingSequence: 2,
        acceptedSequence: 2,
        stale: false,
        page: makePage("epoch-1", 40),
      },
    };
    observeNavigationPageAcceptance(cached, fresh, registry);
    expect(registry.snapshot().total).toBe(0);

    // Unchanged marker page does not trip observation regression.
    observeNavigationPageAcceptance(
      fresh,
      {
        state: {
          request,
          pendingSequence: 3,
          acceptedSequence: 3,
          stale: false,
          page: makePage("epoch-1", 10, true),
        },
      },
      registry,
    );
    expect(registry.snapshot().total).toBe(0);
  });

  it("catches one-way cache-restore updatedAt rollbacks and merged->open PR regressions without false positives", async () => {
    const registry = new BoundaryTripwireRegistry();

    // 1. Legitimate forward progression + closed -> open PR reopen -> 0 tripwires.
    const prevClean = makeLoadedRows([
      makeRow({ id: "t-1", updatedAt: 2_000, prs: [makePr(10, "closed")] }),
    ]);
    const nextClean = makeLoadedRows([
      makeRow({ id: "t-1", updatedAt: 3_000, prs: [makePr(10, "open")] }),
    ]);
    observeNavigationLoadedRowStaleReads(prevClean, nextClean, { restoredFromCache: true, registry });
    expect(registry.snapshot().total).toBe(0);

    // 2. Owner switch resets comparison -> 0 tripwires.
    const remoteRows = makeLoadedRows(
      [makeRow({ id: "t-1", updatedAt: 1_000, ownerInstanceId: "peer-a", prs: [makePr(10, "open")] })],
      "peer-a",
    );
    observeNavigationLoadedRowStaleReads(nextClean, remoteRows, { restoredFromCache: true, registry });
    expect(registry.snapshot().total).toBe(0);

    // 3. Cache-restore rolling updatedAt backward + merged PR rolling back to open -> fires content-free tripwires.
    const liveRows = makeLoadedRows([
      makeRow({ id: "secret-thread-99", updatedAt: 5_000, prs: [makePr(42, "merged")] }),
    ]);
    const staleCachedRows = makeLoadedRows([
      makeRow({ id: "secret-thread-99", updatedAt: 4_000, prs: [makePr(42, "open")] }),
    ]);
    observeNavigationLoadedRowStaleReads(liveRows, staleCachedRows, {
      restoredFromCache: true,
      trigger: "navigation/refresh",
      registry,
    });
    const snap = registry.snapshot();
    expect(snap.countsByKind["stale-read-overwrite"]).toBe(2);
    expect(snap.events[0]).toMatchObject({
      kind: "stale-read-overwrite",
      surface: "renderer",
      reason: "cache-restore-rollback",
      count: 1,
      detailCode: "updated-at",
    });
    expect(snap.events[1]).toMatchObject({
      kind: "stale-read-overwrite",
      surface: "renderer",
      reason: "cache-restore-rollback",
      count: 1,
      detailCode: "pr-lifecycle",
    });
    expect(JSON.stringify(snap)).not.toContain("secret-thread-99");
    expect(JSON.stringify(snap)).not.toContain("Secret title");

    // 4. thread/rewound suppresses rollback tripwires (even under withStrict),
    // while unallowlisted "thread/rewind" does not suppress them.
    await registry.withStrict(() => {
      observeNavigationLoadedRowStaleReads(liveRows, staleCachedRows, {
        restoredFromCache: true,
        trigger: "thread/rewound",
        registry,
      });
    });

    const regressedOpenRows = makeLoadedRows([
      makeRow({ id: "secret-thread-99", updatedAt: 6_000, prs: [makePr(42, "open")] }),
    ]);
    await expect(
      registry.withStrict(() => {
        observeNavigationLoadedRowStaleReads(liveRows, regressedOpenRows, {
          restoredFromCache: false,
          trigger: "thread/rewind",
          registry,
        });
      }),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);

    // 5. Non-cache merged -> open PR regression throws BoundaryTripwireError under withStrict.
    await expect(
      registry.withStrict(() => {
        observeNavigationLoadedRowStaleReads(liveRows, regressedOpenRows, {
          restoredFromCache: false,
          trigger: "navigation/refresh",
          registry,
        });
      }),
    ).rejects.toBeInstanceOf(BoundaryTripwireError);
  });

  it("allowlists federation/peerStatus/changed and thread/rewound in navigationDiagnosticTrigger", () => {
    expect(safeNavigationDiagnosticTrigger("federation/peerStatus/changed")).toBe("federation/peerStatus/changed");
    expect(safeNavigationDiagnosticTrigger("thread/rewound")).toBe("thread/rewound");
    expect(safeNavigationDiagnosticTrigger("thread/rewind")).toBeUndefined();
    const peerStatusEvent: AgentEvent = {
      backend: "codex",
      notification: {
        method: "federation/peerStatus/changed",
        params: { instanceId: "peer-1", status: "disconnected" },
      },
    };
    expect(navigationDiagnosticTrigger(peerStatusEvent)).toBe("federation/peerStatus/changed");
  });

  it("picks sanitized page triggers and attributes dropTrigger / restoreTrigger in NavigationWiggleTripwire", () => {
    const resources = new Map<string, { lastAcceptedTrigger?: string }>([
      ["directory-index", { lastAcceptedTrigger: "untrusted/arbitrary-payload" }],
      ["lens", { lastAcceptedTrigger: "turn/completed" }],
    ]);
    expect(pickNavigationChangedPageTrigger(["directory-index", "lens"], resources)).toBe("turn/completed");
    expect(pickNavigationChangedPageTrigger(["directory-index"], resources)).toBe("navigation/refresh");
    expect(pickNavigationChangedPageTrigger([], resources)).toBeUndefined();

    // Confirm attributed triggers flow into wiggle events end-to-end.
    let now = 1_000;
    const wiggle = new NavigationWiggleTripwire({ now: () => now, devConsoleLogging: false });
    const withRow = makeLoadedRows([makeRow({ id: "t-1", updatedAt: 1_000 })]);
    const withoutRow = makeLoadedRows([]);
    wiggle.observeLoadedRows(undefined, withRow, "navigation/refresh", "inbox");
    now += 100;
    wiggle.observeLoadedRows(withRow, withoutRow, "turn/completed", "inbox");
    now += 100;
    wiggle.observeLoadedRows(withoutRow, withRow, "navigation/refresh", "inbox");
    const snap = wiggle.snapshot();
    expect(snap.total).toBe(1);
    expect(snap.events[0]).toMatchObject({
      kind: "row",
      pattern: "drop-restore",
      dropTrigger: "turn/completed",
      restoreTrigger: "navigation/refresh",
    });
  });
});
