import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderConcurrencyScheduler,
  type ProviderConcurrencyWaitEntry,
} from "@pwragent/owner-core/provider-concurrency-scheduler";
import {
  ThreadTurnQueue,
  type ThreadTurnQueueLifecycleEvent,
} from "@pwragent/owner-core/thread-turn-queue";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  parseThreadIdentityKey,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  desktopSettingsPatchToEdits,
  parseDesktopSettingsToml,
} from "../settings/desktop-config";
import { applyTomlEdits } from "../settings/toml-editor";
import { PrAutoDispatchCoordinator } from "../pr-status/pr-auto-dispatch";
import { StateDb } from "../state/state-db";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites } from "../state/sqlite-write-metrics";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) removeTempStateDbDir(dir);
  }
});

function makeConflictPr(number: number, overrides: Partial<PrSummary> = {}): PrSummary {
  const headSha = overrides.headSha ?? `${number}`.padStart(40, "a");
  return {
    provider: "github.com",
    org: "pwrdrvr",
    repo: "PwrAgnt",
    number,
    title: `PR #${number}`,
    url: `https://github.com/pwrdrvr/PwrAgnt/pull/${number}`,
    state: "failing",
    checkState: "passing",
    lifecycleState: "open",
    reviewState: "ready_for_review",
    mergeState: "conflicting",
    headSha,
    commitShas: [headSha],
    baseRefName: "main",
    baseSha: "base-sha-1",
    ...overrides,
  };
}

describe("PWR-261 per-provider concurrency caps & burst holding integration", () => {
  it("gates ThreadTurnQueue idle starts, never blocks steers, prioritizes interactive sends, supports Start now & Cancel, and isolates providers", async () => {
    const startedTurns: Array<{ backend: string; threadId: string; id: string }> = [];
    const steeredTurns: Array<{ backend: string; threadId: string; id: string }> = [];
    const activeThreads = new Set<string>();
    let turnCounter = 0;

    let queue!: ThreadTurnQueue;
    const scheduler = new ProviderConcurrencyScheduler({
      initialPolicies: {
        "acp:antigravity": {
          provider: "acp:antigravity",
          mode: "inherit_policy",
          maxConcurrentTurns: 2,
        },
      },
      onAdmitted: (entries) => {
        for (const entry of entries) {
          const parsed = parseThreadIdentityKey(entry.threadKey);
          if (parsed) queue.drainAdmittedSlot(parsed);
        }
      },
    });

    queue = new ThreadTurnQueue({
      providerConcurrency: scheduler,
      isThreadActive: ({ backend, threadId }) =>
        activeThreads.has(buildThreadIdentityKey(backend, threadId)),
      canSteerThread: ({ backend, threadId }) =>
        activeThreads.has(buildThreadIdentityKey(backend, threadId)),
      steerTurn: async (entry) => {
        steeredTurns.push({
          backend: entry.backend,
          threadId: entry.threadId,
          id: entry.id,
        });
        return {
          backend: entry.backend,
          threadId: entry.threadId,
          turnId: `steer-turn-${++turnCounter}`,
        };
      },
      startTurn: async (entry) => {
        const key = buildThreadIdentityKey(entry.backend, entry.threadId);
        activeThreads.add(key);
        startedTurns.push({
          backend: entry.backend,
          threadId: entry.threadId,
          id: entry.id,
        });
        return {
          backend: entry.backend,
          threadId: entry.threadId,
          turnId: `turn-${++turnCounter}`,
        };
      },
    });

    // Fill Antigravity cap (2/2).
    const r1 = await queue.submit({
      id: "run-1",
      backend: "acp:antigravity",
      threadId: "t1",
      origin: "manual",
      input: [{ type: "text", text: "first" }],
    });
    const r2 = await queue.submit({
      id: "run-2",
      backend: "acp:antigravity",
      threadId: "t2",
      origin: "manual",
      input: [{ type: "text", text: "second" }],
    });
    expect(r1.status).toBe("started");
    expect(r2.status).toBe("started");

    // Steer to already-running t1 is NOT blocked by the 2/2 cap.
    const steerResult = await queue.submitSteer({
      id: "steer-1",
      backend: "acp:antigravity",
      threadId: "t1",
      origin: "manual",
      input: [{ type: "text", text: "steer running thread" }],
    });
    expect(steerResult.status).toBe("queued");
    await new Promise((resolve) => setImmediate(resolve));
    expect(steeredTurns.map((t) => t.id)).toEqual(["steer-1"]);

    // Background review & handoff wakes on idle threads are held.
    const bgReview = await queue.submit({
      id: "bg-review",
      backend: "acp:antigravity",
      threadId: "t3",
      origin: "automation",
      input: [{ type: "text", text: "review wake" }],
    });
    const bgHandoff = await queue.submit({
      id: "bg-handoff",
      backend: "acp:antigravity",
      threadId: "t4",
      origin: "manual",
      messageOrigin: { kind: "agent" },
      input: [{ type: "text", text: "agent handoff" }],
    });
    // Interactive operator send on t5 arrives AFTER background wakes.
    const interactive = await queue.submit({
      id: "human-1",
      backend: "acp:antigravity",
      threadId: "t5",
      origin: "manual",
      input: [{ type: "text", text: "interactive send" }],
    });
    const interactiveOverride = await queue.submit({
      id: "human-override",
      backend: "acp:antigravity",
      threadId: "t6",
      origin: "manual",
      input: [{ type: "text", text: "urgent interactive" }],
    });

    expect(bgReview.status).toBe("queued");
    expect(bgHandoff.status).toBe("queued");
    expect(interactive.status).toBe("queued");
    expect(interactiveOverride.status).toBe("queued");
    expect(interactive.status === "queued" && interactive.entry.concurrencyWait).toEqual({
      provider: "acp:antigravity",
      inFlightCount: 2,
      effectiveCap: 2,
      position: 1,
      tier: "interactive",
      canStartNow: true,
    });

    // Provider isolation: Codex starts immediately while Antigravity is full.
    const codexRes = await queue.submit({
      id: "codex-1",
      backend: "codex",
      threadId: "c1",
      origin: "automation",
      input: [{ type: "text", text: "codex work" }],
    });
    expect(codexRes.status).toBe("started");

    // Explicit "Start now" override on interactiveOverride starts it immediately.
    const overrideRes = await queue.releaseEntryWithDisposition("human-override");
    expect(overrideRes.disposition).toBe("started");
    expect(scheduler.statusForProvider("acp:antigravity").inFlightCount).toBe(3);

    // Cancel bgHandoff removes it from the wait queue.
    queue.cancelEntry("bg-handoff");
    expect(scheduler.waitStateForEntry("bg-handoff")).toBeUndefined();

    // Complete t1, t2, and t6 -> drains human-1 first, then bg-review.
    for (const [threadId, turnId] of [
      ["t1", r1.status === "started" ? r1.turnId : ""],
      ["t2", r2.status === "started" ? r2.turnId : ""],
      ["t6", overrideRes.disposition === "started" ? overrideRes.turnId : ""],
    ] as const) {
      activeThreads.delete(buildThreadIdentityKey("acp:antigravity", threadId));
      await queue.releaseThread({
        backend: "acp:antigravity",
        threadId,
        turnId,
        status: "turn/completed",
      });
    }
    await new Promise((resolve) => setImmediate(resolve));

    const antigravityStarted = startedTurns
      .filter((t) => t.backend === "acp:antigravity")
      .map((t) => t.id);
    expect(antigravityStarted).toEqual([
      "run-1",
      "run-2",
      "human-override",
      "human-1",
      "bg-review",
    ]);
  });

  it("holds PR Auto-fix merge-conflict bursts with 0 SQLite commits and skips stale PRs when a slot opens", async () => {
    const { dbPath, tempDir } = createTempStateDb("pwr261-autofix-");
    tempDirs.push(tempDir);
    const stateDb = StateDb.open(dbPath);
    const store = new SqliteOverlayStore(stateDb);
    const clock = Date.UTC(2026, 11, 1, 10, 0, 0);

    const prsByKey = new Map<string, PrSummary>();
    const dispatchedThreads: string[] = [];
    const admissionListeners = new Set<
      (entries: readonly ProviderConcurrencyWaitEntry[]) => void
    >();

    const scheduler = new ProviderConcurrencyScheduler({
      initialPolicies: {
        "acp:antigravity": {
          provider: "acp:antigravity",
          mode: "inherit_policy",
          maxConcurrentTurns: 2,
        },
      },
      onAdmitted: (entries) => {
        for (const listener of admissionListeners) listener(entries);
      },
    });

    // 2 turns already running on Antigravity (at capacity).
    scheduler.markInFlight("acp:antigravity", "acp:antigravity:busy-1");
    scheduler.markInFlight("acp:antigravity", "acp:antigravity:busy-2");

    // Seed 3 threads with PR Auto-fix enabled and pending merge-conflict wakes.
    for (let i = 1; i <= 3; i++) {
      const pr = makeConflictPr(i);
      const prKey = buildPullRequestStatusKey(pr);
      prsByKey.set(prKey, pr);
      await store.setThreadPrAutoDispatchEnabled({
        backend: "acp:antigravity",
        threadId: `pr-thread-${i}`,
        enabled: true,
      });
    }

    const coordinator = new PrAutoDispatchCoordinator({
      store,
      providerConcurrency: scheduler,
      onProviderConcurrencyAdmitted: (listener) => {
        admissionListeners.add(listener);
        return () => admissionListeners.delete(listener);
      },
      getCurrentPr: (prKey) => prsByKey.get(prKey),
      isPrAttached: () => true,
      now: () => clock,
      registry: {
        submitTurnIfIdle: vi.fn(async ({ threadId }) => {
          dispatchedThreads.push(threadId);
          return { status: "started" as const, turnId: `turn-${threadId}` };
        }),
      },
    });

    // Schedule pending wakes for all 3 PRs.
    for (let i = 1; i <= 3; i++) {
      const pr = prsByKey.get(buildPullRequestStatusKey(makeConflictPr(i)))!;
      await coordinator.handleStatusSnapshot({
        pr,
        threadKeys: [buildThreadIdentityKey("acp:antigravity", `pr-thread-${i}`)],
        observedAt: clock,
        backgroundPollingEnabled: true,
      });
    }

    // Triggering dispatch while at capacity (2/2) holds all 3 wakes with ZERO SQLite commits!
    const { writes: heldWrites } = await measureSqliteWrites(async () => {
      for (let i = 1; i <= 3; i++) {
        const pending = await store.getThreadPrAutoDispatchPending({
          backend: "acp:antigravity",
          threadId: `pr-thread-${i}`,
        });
        expect(pending).toBeDefined();
        await coordinator.sendPendingNow({
          backend: "acp:antigravity",
          threadId: `pr-thread-${i}`,
          fingerprint: pending!.pending.fingerprint,
        });
      }
    });

    expect(heldWrites.commits).toBe(0);
    expect(dispatchedThreads).toEqual([]);
    expect(scheduler.statusForProvider("acp:antigravity")).toEqual({
      inFlightCount: 2,
      queuedCount: 3,
      effectiveCap: 2,
    });

    // While waiting, PR #1 merges!
    const pr1Key = buildPullRequestStatusKey(makeConflictPr(1));
    prsByKey.set(pr1Key, makeConflictPr(1, { lifecycleState: "merged", mergeState: "unknown", state: "merged" }));

    // Release 1 running slot -> PR #1 is admitted, re-evaluates as merged/stale,
    // skips dispatch, and releases its slot immediately so PR #2 starts!
    scheduler.releaseSlot("acp:antigravity", "acp:antigravity:busy-1", "completed");
    await vi.waitFor(() => {
      expect(dispatchedThreads).toEqual(["pr-thread-2"]);
    });

    expect(scheduler.statusForProvider("acp:antigravity")).toEqual({
      inFlightCount: 2,
      queuedCount: 1,
      effectiveCap: 2,
    });

    coordinator.dispose();
    stateDb.close();
  });

  it("round-trips optional max_concurrent_turns in config.toml without clobbering comments or legacy rows", () => {
    const initialToml = [
      "# User comment preserved",
      "[models]",
      "audio_transcription_enabled = true",
      "",
      "[[models.provider_automation_policies]]",
      'provider = "codex"',
      'mode = "require_human_dispatch"',
      "",
    ].join("\n");

    const parsedInitial = parseDesktopSettingsToml(initialToml, "/tmp/config.toml");
    expect(parsedInitial.models?.providerAutomationPolicies?.codex).toEqual({
      provider: "codex",
      mode: "require_human_dispatch",
    });

    const edits = desktopSettingsPatchToEdits({
      models: {
        providerAutomationPolicies: {
          codex: {
            provider: "codex",
            mode: "require_human_dispatch",
            maxConcurrentTurns: 6,
          },
          "acp:antigravity": {
            provider: "acp:antigravity",
            mode: "inherit_policy",
            maxConcurrentTurns: 0,
          },
        },
      },
    });
    const updatedToml = applyTomlEdits(initialToml, edits);

    expect(updatedToml).toContain("# User comment preserved");
    expect(updatedToml).toContain("max_concurrent_turns = 6");
    expect(updatedToml).toContain("max_concurrent_turns = 0");

    const reparsed = parseDesktopSettingsToml(updatedToml, "/tmp/config.toml");
    expect(reparsed.models?.providerAutomationPolicies).toEqual({
      "acp:antigravity": {
        provider: "acp:antigravity",
        mode: "inherit_policy",
        maxConcurrentTurns: 0,
      },
      codex: {
        provider: "codex",
        mode: "require_human_dispatch",
        maxConcurrentTurns: 6,
      },
    });
  });

  it("preserves Antigravity maxConcurrentTurns on config load when automation mode is allow", () => {
    const allowToml = [
      "[acp_agents.antigravity]",
      "automation_restriction_disabled = true",
      "",
      "[acp_agents.antigravity.api_billing_attestation]",
      'acknowledged_at = "2026-11-30T10:00:00.000Z"',
      'confirmed_at = "2026-11-30T10:05:00.000Z"',
      "policy_version = 1",
      "",
      "[[models.provider_automation_policies]]",
      'provider = "acp:antigravity"',
      'mode = "allow"',
      "max_concurrent_turns = 5",
      'attestation_acknowledged_at = "2026-11-30T10:00:00.000Z"',
      'attestation_confirmed_at = "2026-11-30T10:05:00.000Z"',
      "attestation_policy_version = 1",
      "",
    ].join("\n");

    const parsed = parseDesktopSettingsToml(allowToml, "/tmp/config.toml");
    expect(parsed.models?.providerAutomationPolicies?.["acp:antigravity"]).toEqual({
      provider: "acp:antigravity",
      mode: "allow",
      maxConcurrentTurns: 5,
      attestation: {
        acknowledgedAt: "2026-11-30T10:00:00.000Z",
        confirmedAt: "2026-11-30T10:05:00.000Z",
        policyVersion: 1,
      },
    });
  });

  it("does not release an active turn's slot when PR auto-dispatch sees a busy thread, and clears waits/listeners on pause() and close()", async () => {
    const { dbPath, tempDir } = createTempStateDb("pwr261-autofix-busy-");
    tempDirs.push(tempDir);
    const stateDb = StateDb.open(dbPath);
    const store = new SqliteOverlayStore(stateDb);
    const clock = Date.UTC(2026, 11, 1, 10, 0, 0);

    const pr1 = makeConflictPr(101);
    const pr2 = makeConflictPr(102);
    const prsByKey = new Map<string, PrSummary>([
      [buildPullRequestStatusKey(pr1), pr1],
      [buildPullRequestStatusKey(pr2), pr2],
    ]);
    const admissionListeners = new Set<
      (entries: readonly ProviderConcurrencyWaitEntry[]) => void
    >();

    const scheduler = new ProviderConcurrencyScheduler({
      initialPolicies: {
        codex: { provider: "codex", mode: "inherit_policy", maxConcurrentTurns: 1 },
      },
      onAdmitted: (entries) => {
        for (const listener of admissionListeners) listener(entries);
      },
    });

    const t1Key = buildThreadIdentityKey("codex", "busy-thread");
    const t2Key = buildThreadIdentityKey("codex", "waiting-thread");
    // busy-thread already has an active running turn occupying 1/1.
    scheduler.markInFlight("codex", t1Key);

    await store.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId: "busy-thread", enabled: true });
    await store.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId: "waiting-thread", enabled: true });

    const submitTurnIfIdle = vi.fn(async () => ({ status: "busy" as const }));
    const coordinator = new PrAutoDispatchCoordinator({
      store,
      providerConcurrency: scheduler,
      onProviderConcurrencyAdmitted: (listener) => {
        admissionListeners.add(listener);
        return () => admissionListeners.delete(listener);
      },
      getCurrentPr: (prKey) => prsByKey.get(prKey),
      isPrAttached: () => true,
      now: () => clock,
      registry: { submitTurnIfIdle },
    });

    await coordinator.handleStatusSnapshot({
      pr: pr1,
      threadKeys: [t1Key],
      observedAt: clock,
      backgroundPollingEnabled: true,
    });
    const pending1 = await store.getThreadPrAutoDispatchPending({ backend: "codex", threadId: "busy-thread" });
    await coordinator.sendPendingNow({
      backend: "codex",
      threadId: "busy-thread",
      fingerprint: pending1!.pending.fingerprint,
    });

    // Busy thread's active turn MUST still own its concurrency slot!
    expect(submitTurnIfIdle).toHaveBeenCalledTimes(1);
    expect(scheduler.isThreadInFlight("codex", t1Key)).toBe(true);
    expect(scheduler.statusForProvider("codex").inFlightCount).toBe(1);

    // Queue waiting-thread at capacity, then pause() must clear its held wait.
    await coordinator.handleStatusSnapshot({
      pr: pr2,
      threadKeys: [t2Key],
      observedAt: clock,
      backgroundPollingEnabled: true,
    });
    const pending2 = await store.getThreadPrAutoDispatchPending({ backend: "codex", threadId: "waiting-thread" });
    await coordinator.sendPendingNow({
      backend: "codex",
      threadId: "waiting-thread",
      fingerprint: pending2!.pending.fingerprint,
    });
    expect(scheduler.statusForProvider("codex").queuedCount).toBe(1);

    coordinator.pause();
    expect(scheduler.statusForProvider("codex").queuedCount).toBe(0);

    // close() must unsubscribe its admission listener from the registry.
    expect(admissionListeners.size).toBe(1);
    coordinator.close();
    expect(admissionListeners.size).toBe(0);

    stateDb.close();
  });

  it("never leaks pre-allocated slots on pause/quota/dispatch hold and publishes concurrencyWait for follow-ups held in startNext", async () => {
    const lifecycleEvents: ThreadTurnQueueLifecycleEvent[] = [];
    const activeThreads = new Set<string>();
    let quotaHeld = false;
    let dispatchHeld = false;
    let turnCounter = 0;

    let queue!: ThreadTurnQueue;
    const scheduler = new ProviderConcurrencyScheduler({
      initialPolicies: {
        codex: { provider: "codex", mode: "inherit_policy", maxConcurrentTurns: 1 },
      },
      onAdmitted: (entries) => {
        for (const entry of entries) {
          const parsed = parseThreadIdentityKey(entry.threadKey);
          if (parsed) queue.drainAdmittedSlot(parsed);
        }
      },
    });

    queue = new ThreadTurnQueue({
      providerConcurrency: scheduler,
      isQuotaHeld: () => quotaHeld,
      isDispatchHeld: () => dispatchHeld,
      isThreadActive: ({ backend, threadId }) =>
        activeThreads.has(buildThreadIdentityKey(backend, threadId)),
      startTurn: async (entry) => {
        activeThreads.add(buildThreadIdentityKey(entry.backend, entry.threadId));
        return { backend: entry.backend, threadId: entry.threadId, turnId: `turn-${++turnCounter}` };
      },
      onLifecycle: (event) => {
        lifecycleEvents.push(event);
      },
    });

    // 1. Start turn on t1 (1/1) and queue a follow-up on t1 (not yet waiting on concurrency).
    const t1First = await queue.submit({
      id: "t1-1",
      backend: "codex",
      threadId: "t1",
      origin: "manual",
      input: [{ type: "text", text: "first on t1" }],
    });
    expect(t1First.status).toBe("started");
    const t1Followup = await queue.submit({
      id: "t1-2",
      backend: "codex",
      threadId: "t1",
      origin: "manual",
      input: [{ type: "text", text: "follow-up on t1" }],
    });
    expect(t1Followup.status).toBe("queued");
    expect(t1Followup.status === "queued" && t1Followup.entry.concurrencyWait).toBeUndefined();

    // 2. Queue t2 (held at 1/1) and t3 (held at 1/1), then pause t3 -> wait cancelled.
    await queue.submit({
      id: "t2-1",
      backend: "codex",
      threadId: "t2",
      origin: "manual",
      input: [{ type: "text", text: "waiting t2" }],
    });
    await queue.submit({
      id: "t3-1",
      backend: "codex",
      threadId: "t3",
      origin: "manual",
      input: [{ type: "text", text: "waiting t3" }],
    });
    expect(scheduler.statusForProvider("codex").queuedCount).toBe(2);
    await queue.setEntryPaused("t3-1", true);
    expect(scheduler.waitStateForEntry("t3-1")).toBeUndefined();
    expect(scheduler.statusForProvider("codex").queuedCount).toBe(1);

    // 3. Complete t1 -> scheduler admits t2 (1/1); t1's follow-up enters startNext,
    //    hits capacity, updates concurrencyWait, and emits a queued lifecycle event!
    activeThreads.delete(buildThreadIdentityKey("codex", "t1"));
    await queue.releaseThread({
      backend: "codex",
      threadId: "t1",
      turnId: t1First.status === "started" ? t1First.turnId : "",
      status: "turn/completed",
    });
    await new Promise((resolve) => setImmediate(resolve));

    const followupQueuedEvent = lifecycleEvents.find(
      (event) =>
        event.type === "queued"
        && event.entry.id === "t1-2"
        && event.entry.concurrencyWait !== undefined,
    );
    expect(followupQueuedEvent).toBeDefined();
    expect(queue.getQueuedEntries({ backend: "codex", threadId: "t1" })[0]?.concurrencyWait)
      .toMatchObject({ provider: "codex", inFlightCount: 1, effectiveCap: 1, canStartNow: true });

    // 4. startNow while quota-held returns busy without leaking a slot.
    quotaHeld = true;
    const blockedStartNow = await queue.startNow("t1-2");
    expect(blockedStartNow.disposition).toBe("busy");
    expect(scheduler.statusForProvider("codex").inFlightCount).toBe(1);
    quotaHeld = false;

    // 5. Complete t2 while dispatchHeld is true -> t1 is pre-admitted, cannot start,
    //    and releases its pre-admitted slot instead of leaking it permanently!
    dispatchHeld = true;
    activeThreads.delete(buildThreadIdentityKey("codex", "t2"));
    await queue.releaseThread({
      backend: "codex",
      threadId: "t2",
      status: "turn/completed",
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(scheduler.statusForProvider("codex").inFlightCount).toBe(0);
  });

  it("releases concurrency slot and purges waits only when archiveThread succeeds, not when it rejects", async () => {
    const scheduler = new ProviderConcurrencyScheduler({
      initialPolicies: {
        codex: { provider: "codex", mode: "inherit_policy", maxConcurrentTurns: 1 },
      },
    });
    const t1Key = buildThreadIdentityKey("codex", "t1");
    scheduler.markInFlight("codex", t1Key);
    scheduler.requestSlot({
      id: "wait-t1",
      provider: "codex",
      threadKey: t1Key,
      tier: "interactive",
    });

    const coordinator = {
      archiveThread: vi.fn(),
    };
    const registry = Object.create(DesktopBackendRegistry.prototype) as DesktopBackendRegistry;
    Object.assign(registry, {
      codexClient: { isDirectorWorker: () => false },
      threadArchiveCoordinator: coordinator,
      providerConcurrencyScheduler: scheduler,
    });

    // Rejected archive must preserve the active slot.
    coordinator.archiveThread.mockRejectedValueOnce(new Error("dirty worktree"));
    await expect(
      registry.archiveThread({ backend: "codex", threadId: "t1" }),
    ).rejects.toThrow("dirty worktree");
    await new Promise((resolve) => setImmediate(resolve));
    expect(scheduler.isThreadInFlight("codex", t1Key)).toBe(true);

    // Fulfilled archive releases the slot.
    coordinator.archiveThread.mockResolvedValueOnce({ backend: "codex", threadId: "t1" });
    await registry.archiveThread({ backend: "codex", threadId: "t1" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(scheduler.isThreadInFlight("codex", t1Key)).toBe(false);
  });
});
