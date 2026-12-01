import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ProviderConcurrencyScheduler,
  type ProviderConcurrencyWaitEntry,
} from "@pwragent/owner-core/provider-concurrency-scheduler";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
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
          if (parsed) queue.scheduleThreadDrain(parsed);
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
});
