import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  parsePullRequestArtifactUrl,
  type ListPullRequestArtifactsRequest,
  type ListPullRequestArtifactsResponse,
  type PullRequestArtifactListItem,
  type PullRequestArtifactTarget,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import {
  PR_ARTIFACTS_STALE_AFTER_MS,
  PullRequestArtifactsStore,
  pullRequestArtifactsStoreKey,
  resolvePullRequestArtifactItem,
  type PullRequestArtifactsListSnapshot,
} from "../pull-request-artifacts-store";
import {
  createArtifactShelfStore,
  type RegisteredArtifactMention,
} from "../../features/pr-status/pr-artifact-shelf-context";

const MBT_RUNS = Number(process.env.MBT_RUNS ?? 60);

const PR_A: PullRequestArtifactTarget = {
  provider: "github.com",
  org: "pwrdrvr",
  repo: "PwrAgent",
  number: 5517,
  url: "https://github.com/pwrdrvr/PwrAgent/pull/5517",
};

type StoreCmd =
  | { kind: "ensureFetched" }
  | { kind: "refreshOnCardOpen" }
  | { kind: "retry" }
  | { kind: "advanceClock"; deltaMs: number }
  | { kind: "settle"; outcome: "ok" | "signed_out" | "error" | "reject" }
  | { kind: "toggleSyncThrow"; enabled: boolean }
  | { kind: "toggleReentrant"; mode: "none" | "retry" | "refresh" }
  | { kind: "subscribe" }
  | { kind: "unsubscribe" };

const storeCmdArb: fc.Arbitrary<StoreCmd> = fc.oneof(
  fc.constant({ kind: "ensureFetched" as const }),
  fc.constant({ kind: "refreshOnCardOpen" as const }),
  fc.constant({ kind: "retry" as const }),
  fc.record({
    kind: fc.constant("advanceClock" as const),
    deltaMs: fc.constantFrom(0, 1_000, 30_000, PR_ARTIFACTS_STALE_AFTER_MS, PR_ARTIFACTS_STALE_AFTER_MS + 1),
  }),
  fc.record({
    kind: fc.constant("settle" as const),
    outcome: fc.constantFrom("ok" as const, "signed_out" as const, "error" as const, "reject" as const),
  }),
  fc.record({ kind: fc.constant("toggleSyncThrow" as const), enabled: fc.boolean() }),
  fc.record({
    kind: fc.constant("toggleReentrant" as const),
    mode: fc.constantFrom("none" as const, "retry" as const, "refresh" as const),
  }),
  fc.constant({ kind: "subscribe" as const }),
  fc.constant({ kind: "unsubscribe" as const }),
);

async function replayStoreCommands(commands: readonly StoreCmd[]): Promise<void> {
  let now = 10_000;
  let syncThrow = false;
  let reentrantMode: "none" | "retry" | "refresh" = "none";
  let activeCalls = 0;
  let maxConcurrentCalls = 0;
  let totalCalls = 0;

  type PendingCall = {
    resolve: (res: ListPullRequestArtifactsResponse) => void;
    reject: (err: Error) => void;
  };
  let pending: PendingCall | undefined;
  const takePending = (): PendingCall | undefined => {
    const next = pending;
    pending = undefined;
    return next;
  };

  const listArtifacts = (_req: ListPullRequestArtifactsRequest): Promise<ListPullRequestArtifactsResponse> => {
    totalCalls += 1;
    if (syncThrow) {
      throw new Error("sync contextBridge failure");
    }
    activeCalls += 1;
    maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
    expect(activeCalls).toBe(1);
    return new Promise<ListPullRequestArtifactsResponse>((resolve, reject) => {
      pending = {
        resolve: (res) => {
          activeCalls -= 1;
          resolve(res);
        },
        reject: (err) => {
          activeCalls -= 1;
          reject(err);
        },
      };
    });
  };

  const store = new PullRequestArtifactsStore(listArtifacts, () => now);
  const key = pullRequestArtifactsStoreKey(PR_A)!;
  const unsubscribes: Array<() => void> = [];

  // Reference oracle state for single-PR transitions.
  let oracleStatus: PullRequestArtifactsListSnapshot["status"] = "idle";
  let oracleFetchedAt = -1;
  let oracleFetching = false;

  const triggerFetch = () => {
    oracleFetching = true;
    if (syncThrow) {
      // Synchronous throw settles immediately inside startFetch.
      oracleStatus = "error";
      oracleFetchedAt = now;
      oracleFetching = false;
    } else if (oracleStatus !== "ready") {
      oracleStatus = "loading";
    }
  };

  const reentrantListener = () => {
    if (reentrantMode === "retry") {
      store.retry(key, PR_A);
    } else if (reentrantMode === "refresh") {
      store.refreshOnCardOpen(key, PR_A);
    }
  };

  for (const cmd of commands) {
    switch (cmd.kind) {
      case "toggleSyncThrow":
        syncThrow = cmd.enabled;
        break;
      case "toggleReentrant":
        reentrantMode = cmd.mode;
        break;
      case "advanceClock":
        now += cmd.deltaMs;
        break;
      case "subscribe":
        unsubscribes.push(store.subscribe(key, PR_A, reentrantListener));
        break;
      case "unsubscribe": {
        const unsub = unsubscribes.pop();
        unsub?.();
        break;
      }
      case "ensureFetched": {
        const shouldStart = oracleStatus === "idle" && !oracleFetching;
        store.ensureFetched(key, PR_A);
        if (shouldStart) triggerFetch();
        break;
      }
      case "refreshOnCardOpen": {
        const shouldStart = !oracleFetching && (
          oracleStatus === "idle"
          || oracleStatus === "error"
          || oracleStatus === "signed_out"
          || (oracleStatus === "ready" && now - oracleFetchedAt > PR_ARTIFACTS_STALE_AFTER_MS)
        );
        store.refreshOnCardOpen(key, PR_A);
        if (shouldStart) triggerFetch();
        break;
      }
      case "retry": {
        const shouldStart = !oracleFetching;
        store.retry(key, PR_A);
        if (shouldStart) triggerFetch();
        break;
      }
      case "settle": {
        const call = takePending();
        if (!call) break;
        // Disable re-entrant trigger during settle so oracle tracks one clean transition.
        const savedReentrant: "none" | "retry" | "refresh" = reentrantMode;
        reentrantMode = "none";
        if (cmd.outcome === "ok") {
          call.resolve({
            ok: true,
            artifacts: [
              {
                number: 1,
                name: "Report",
                type: "generic",
                url: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts/1",
              },
            ],
            hasMore: false,
            artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
          });
          oracleStatus = "ready";
        } else if (cmd.outcome === "signed_out") {
          call.resolve({ ok: false, code: "unauthenticated", message: "Sign in" });
          oracleStatus = "signed_out";
        } else if (cmd.outcome === "error") {
          call.resolve({ ok: false, code: "rate_limited", message: "Rate limited" });
          oracleStatus = "error";
        } else {
          call.reject(new Error("network failed"));
          oracleStatus = "error";
        }
        oracleFetchedAt = now;
        oracleFetching = false;
        await Promise.resolve();
        await Promise.resolve();
        reentrantMode = savedReentrant;
        break;
      }
    }

    const snap = store.getSnapshot(key);
    expect(snap.status).toBe(oracleStatus);
    if (snap.status === "ready") {
      expect(snap.refreshing).toBe(oracleFetching);
    }
    expect(maxConcurrentCalls).toBeLessThanOrEqual(1);
  }

  // Drain any remaining in-flight promise so retry after settle is verified unstuck.
  const leftover = takePending();
  if (leftover) {
    reentrantMode = "none";
    leftover.resolve({
      ok: true,
      artifacts: [],
      hasMore: false,
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
    });
    await Promise.resolve();
    await Promise.resolve();
  }
  const callsBeforeFinalRetry = totalCalls;
  syncThrow = false;
  reentrantMode = "none";
  store.retry(key, PR_A);
  expect(totalCalls).toBe(callsBeforeFinalRetry + 1);
  const finalCall = takePending();
  if (finalCall) {
    finalCall.resolve({
      ok: true,
      artifacts: [],
      hasMore: false,
      artifactsTabUrl: "https://github.com/pwrdrvr/PwrAgent/pull/5517/artifacts",
    });
    await Promise.resolve();
    await Promise.resolve();
  }
}

describe("PullRequestArtifactsStore stateful MBT and scaling bounds", () => {
  it("pinned: re-entrant retry and stale refreshOnCardOpen from a synchronous subscriber never launch a second concurrent IPC call", async () => {
    await replayStoreCommands([
      { kind: "subscribe" },
      { kind: "toggleReentrant", mode: "retry" },
      { kind: "ensureFetched" },
      { kind: "settle", outcome: "ok" },
      { kind: "advanceClock", deltaMs: PR_ARTIFACTS_STALE_AFTER_MS + 1 },
      { kind: "toggleReentrant", mode: "refresh" },
      { kind: "refreshOnCardOpen" },
      { kind: "settle", outcome: "ok" },
    ]);
  });

  it("pinned: synchronous listArtifacts throw never leaves the PR key stuck in-flight", async () => {
    await replayStoreCommands([
      { kind: "toggleSyncThrow", enabled: true },
      { kind: "ensureFetched" },
      { kind: "toggleSyncThrow", enabled: false },
      { kind: "retry" },
      { kind: "settle", outcome: "ok" },
    ]);
  });

  it("pinned: synchronous throw with a re-entrant retry subscriber never overflows the stack or stays loading", async () => {
    await replayStoreCommands([
      { kind: "ensureFetched" },
      { kind: "toggleReentrant", mode: "retry" },
      { kind: "settle", outcome: "signed_out" },
      { kind: "subscribe" },
      { kind: "toggleSyncThrow", enabled: true },
      { kind: "refreshOnCardOpen" },
    ]);
  });

  it("maintains single-flight deduplication and oracle parity across generated command sequences", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(storeCmdArb, { minLength: 1, maxLength: 30, size: "max" }),
        replayStoreCommands,
      ),
      { numRuns: MBT_RUNS },
    );
  });

  it("bounds cached unsubscribed PR entries via LRU eviction without evicting subscribed entries", async () => {
    const store = new PullRequestArtifactsStore(
      async (req) => ({
        ok: true,
        artifacts: [],
        hasMore: false,
        artifactsTabUrl: `${req.pr.url}/artifacts`,
      }),
      () => 1_000,
      4,
    );

    const pinnedTarget: PullRequestArtifactTarget = {
      provider: "github.com",
      org: "acme",
      repo: "widget",
      number: 1,
      url: "https://github.com/acme/widget/pull/1",
    };
    const pinnedKey = pullRequestArtifactsStoreKey(pinnedTarget)!;
    const unsubPinned = store.subscribe(pinnedKey, pinnedTarget, () => {});
    store.ensureFetched(pinnedKey, pinnedTarget);
    await Promise.resolve();
    await Promise.resolve();

    for (let n = 2; n <= 12; n += 1) {
      const target: PullRequestArtifactTarget = {
        provider: "github.com",
        org: "acme",
        repo: "widget",
        number: n,
        url: `https://github.com/acme/widget/pull/${n}`,
      };
      const k = pullRequestArtifactsStoreKey(target)!;
      store.ensureFetched(k, target);
      await Promise.resolve();
      await Promise.resolve();
    }

    expect(store.cachedEntryCount).toBe(4);
    // Pinned subscribed entry survived eviction.
    expect(store.getSnapshot(pinnedKey).status).toBe("ready");
    // Oldest unsubscribed entry (#2) was evicted.
    const evictedKey = pullRequestArtifactsStoreKey({
      ...pinnedTarget,
      number: 2,
      url: "https://github.com/acme/widget/pull/2",
    })!;
    expect(store.getSnapshot(evictedKey).status).toBe("idle");
    unsubPinned();
  });

  it("indexes snapshot artifacts once so resolving n mentions against m artifacts is O(m + n), not O(n * m)", () => {
    const m = 200;
    const n = 200;
    let elementReads = 0;
    const backing: PullRequestArtifactListItem[] = Array.from({ length: m }, (_, idx) => ({
      number: idx + 1,
      name: `Artifact ${idx + 1}`,
      type: "generic",
      url: `https://github.com/acme/widget/pull/42/artifacts/${idx + 1}`,
    }));
    const countedArtifacts = new Proxy(backing, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && /^\d+$/.test(prop)) {
          elementReads += 1;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const snapshot: PullRequestArtifactsListSnapshot = {
      status: "ready",
      artifacts: countedArtifacts,
      hasMore: false,
      artifactsTabUrl: "https://github.com/acme/widget/pull/42/artifacts",
      fetchedAt: 1_000,
      refreshing: false,
    };

    for (let i = 1; i <= n; i += 1) {
      const resolved = resolvePullRequestArtifactItem(snapshot, i);
      expect(resolved.status).toBe("ready");
    }
    // Single O(m) indexing pass instead of n * m / 2 = ~20,000 linear reads.
    expect(elementReads).toBe(m);
  });
});

type ShelfCmd =
  | { kind: "register"; artifactSlot: number; upperCase: boolean; label: string }
  | { kind: "unregister"; handleIndex: number }
  | { kind: "setLinked"; artifactSlot: number; sourceSlot: number; active: boolean };

const shelfCmdArb: fc.Arbitrary<ShelfCmd> = fc.oneof(
  fc.record({
    kind: fc.constant("register" as const),
    artifactSlot: fc.integer({ min: 0, max: 4 }),
    upperCase: fc.boolean(),
    label: fc.constantFrom("First", "Second", ""),
  }),
  fc.record({
    kind: fc.constant("unregister" as const),
    handleIndex: fc.integer({ min: 0, max: 12 }),
  }),
  fc.record({
    kind: fc.constant("setLinked" as const),
    artifactSlot: fc.integer({ min: 0, max: 4 }),
    sourceSlot: fc.integer({ min: 0, max: 2 }),
    active: fc.boolean(),
  }),
);

function makeFakeElement() {
  const classes = new Set<string>();
  return {
    classes,
    el: {
      classList: {
        add: (cls: string) => classes.add(cls),
        remove: (cls: string) => classes.delete(cls),
        toggle: (cls: string, force?: boolean) => {
          if (force) classes.add(cls);
          else classes.delete(cls);
          return classes.has(cls);
        },
      },
    } as unknown as HTMLElement,
  };
}

function replayShelfCommands(commands: readonly ShelfCmd[]): void {
  const store = createArtifactShelfStore();
  let notifications = 0;
  store.subscribe(() => {
    notifications += 1;
  });

  // Naive reference oracle.
  const oracleEntries: Array<{ id: number; mention: RegisteredArtifactMention; unregister: () => void }> = [];
  let nextOracleId = 1;
  const sources = [{}, {}, {}];
  const oracleLinked = new Map<string, Set<object>>();
  const elements = new Map<string, ReturnType<typeof makeFakeElement>>();

  const slotLink = (slot: number, upperCase: boolean) => {
    const repo = upperCase ? "PwrAgent" : "pwragent";
    const href = slot === 0
      ? `https://github.com/pwrdrvr/${repo}/pull/5517/artifacts`
      : `https://github.com/pwrdrvr/${repo}/pull/5517/artifacts/${slot}`;
    return parsePullRequestArtifactUrl(href)!;
  };

  const oracleMentions = () => {
    const seen = new Set<string>();
    const out: Array<{ key: string; authoredLabel?: string }> = [];
    for (const e of oracleEntries) {
      if (seen.has(e.mention.key)) continue;
      seen.add(e.mention.key);
      out.push({ key: e.mention.key, authoredLabel: e.mention.authoredLabel });
    }
    return out;
  };

  for (const cmd of commands) {
    if (cmd.kind === "register") {
      const link = slotLink(cmd.artifactSlot, cmd.upperCase);
      const label = cmd.label || undefined;
      const beforeMentions = store.getMentions();
      const beforeNotifications = notifications;
      const key = link.kind === "tab"
        ? "github.com/pwrdrvr/pwragent#5517"
        : `github.com/pwrdrvr/pwragent#5517/${link.artifactNumber}`;
      const alreadyPresent = oracleEntries.some((e) => e.mention.key === key);
      const unregister = store.registerMention(link, label);
      oracleEntries.push({
        id: nextOracleId++,
        mention: {
          key,
          prKey: "github.com/pwrdrvr/pwragent#5517",
          link,
          ...(label ? { authoredLabel: label } : {}),
        },
        unregister,
      });
      if (!elements.has(key)) {
        const fake = makeFakeElement();
        store.registerElement(key, fake.el);
        elements.set(key, fake);
      }
      if (alreadyPresent) {
        // Non-first duplicate mount must not notify or replace the cached array.
        expect(notifications).toBe(beforeNotifications);
        expect(store.getMentions()).toBe(beforeMentions);
      } else {
        expect(notifications).toBe(beforeNotifications + 1);
      }
    } else if (cmd.kind === "unregister") {
      if (oracleEntries.length === 0) continue;
      const idx = cmd.handleIndex % oracleEntries.length;
      const target = oracleEntries[idx]!;
      const firstIndexForKey = oracleEntries.findIndex((e) => e.mention.key === target.mention.key);
      const isFirst = firstIndexForKey === idx;
      const beforeMentions = store.getMentions();
      const beforeNotifications = notifications;
      target.unregister();
      oracleEntries.splice(idx, 1);
      if (!isFirst) {
        expect(notifications).toBe(beforeNotifications);
        expect(store.getMentions()).toBe(beforeMentions);
      } else {
        expect(notifications).toBe(beforeNotifications + 1);
      }
    } else {
      const link = slotLink(cmd.artifactSlot, false);
      const key = link.kind === "tab"
        ? "github.com/pwrdrvr/pwragent#5517"
        : `github.com/pwrdrvr/pwragent#5517/${link.artifactNumber}`;
      const src = sources[cmd.sourceSlot]!;
      store.setLinked(key, src, cmd.active);
      let set = oracleLinked.get(key);
      if (cmd.active) {
        if (!set) {
          set = new Set();
          oracleLinked.set(key, set);
        }
        set.add(src);
      } else {
        set?.delete(src);
      }
    }

    expect(
      store.getMentions().map((m) => ({ key: m.key, authoredLabel: m.authoredLabel })),
    ).toEqual(oracleMentions());
    for (const [key, fake] of elements) {
      expect(fake.classes.has("is-linked")).toBe((oracleLinked.get(key)?.size ?? 0) > 0);
    }
  }
}

describe("createArtifactShelfStore stateful MBT and duplicate-churn bounds", () => {
  it("pinned: promotes the second mention to its true position when the first unmounts, without notifying on non-first duplicates", () => {
    replayShelfCommands([
      { kind: "register", artifactSlot: 1, upperCase: false, label: "First" },
      { kind: "register", artifactSlot: 2, upperCase: false, label: "Second" },
      { kind: "register", artifactSlot: 1, upperCase: true, label: "Dup" },
      { kind: "unregister", handleIndex: 0 },
    ]);
  });

  it("matches the first-mention-order and linked-state oracle across generated sequences", () => {
    fc.assert(
      fc.property(
        fc.array(shelfCmdArb, { minLength: 1, maxLength: 35, size: "max" }),
        replayShelfCommands,
      ),
      { numRuns: MBT_RUNS },
    );
  });
});
