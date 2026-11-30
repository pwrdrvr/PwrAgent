import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  navigationThreadInAttentionScope,
  type NavigationThreadSummary,
} from "../contracts/navigation";
import {
  buildThreadSnoozePresets,
  earliestNextSnoozeWakeAt,
  hasSnoozeBreakingTurnFailure,
  isNavigationThreadInAttention,
  isThreadSnoozed,
  isThreadWoken,
  readSetThreadSnoozeRequest,
  snoozedThreadBreaksIntoAttention,
  THREAD_SNOOZE_FEDERATION_CAPABILITY,
  threadSnoozeOffered,
} from "../contracts/thread-snooze";

function makeThread(overrides: Partial<NavigationThreadSummary> = {}): NavigationThreadSummary {
  return {
    id: "t1",
    source: "codex",
    title: "Thread 1",
    titleSource: "derived",
    createdAt: 1_000,
    updatedAt: 2_000,
    threadStatus: "idle",
    linkedDirectories: [],
    inbox: { inInbox: false },
    ...overrides,
  };
}

describe("Thread snooze predicates and wake state", () => {
  it("never marks a thread both actively snoozed and woken at the same time", () => {
    fc.assert(fc.property(
      fc.option(fc.integer({ min: 1, max: 100_000 }), { nil: undefined }),
      fc.option(fc.integer({ min: 1, max: 100_000 }), { nil: undefined }),
      fc.option(fc.integer({ min: 1, max: 100_000 }), { nil: undefined }),
      fc.integer({ min: 0, max: 100_000 }),
      (snoozedUntil, settledAt, lastSeenAt, now) => {
        const thread = makeThread({
          snoozedUntil,
          settledAt,
          inbox: { inInbox: false, ...(lastSeenAt !== undefined ? { lastSeenAt } : {}) },
        });
        const snoozed = isThreadSnoozed(thread, now);
        const woken = isThreadWoken(thread, now);
        expect(snoozed && woken).toBe(false);
        expect(snoozed).toBe(snoozedUntil !== undefined && now < snoozedUntil && settledAt === undefined);
        expect(woken).toBe(
          snoozedUntil !== undefined
          && settledAt === undefined
          && now >= snoozedUntil
          && (lastSeenAt ?? 0) < snoozedUntil,
        );
      },
    ), { numRuns: 100 });
  });

  it("clears the Woke marker once seenAt reaches snoozedUntil", () => {
    fc.assert(fc.property(
      fc.integer({ min: 100, max: 50_000 }),
      fc.integer({ min: 0, max: 50_000 }),
      fc.integer({ min: 0, max: 50_000 }),
      (snoozedUntil, deltaAfterWake, seenOffset) => {
        const now = snoozedUntil + deltaAfterWake;
        const unseen = makeThread({ snoozedUntil, inbox: { inInbox: false, lastSeenAt: snoozedUntil - 1 } });
        const seen = makeThread({ snoozedUntil, inbox: { inInbox: false, lastSeenAt: snoozedUntil + seenOffset } });
        expect(isThreadWoken(unseen, now)).toBe(true);
        expect(isThreadWoken(seen, now)).toBe(false);
      },
    ), { numRuns: 60 });
  });

  it("excludes snoozed threads from Attention except for approvals, questions, and failures since snooze", () => {
    fc.assert(fc.property(
      fc.record({
        active: fc.boolean(),
        unread: fc.boolean(),
        needsInput: fc.boolean(),
        hasOpenQuestion: fc.boolean(),
        snoozedAt: fc.integer({ min: 1_000, max: 5_000 }),
        snoozedDuration: fc.integer({ min: 100, max: 5_000 }),
        lastTurnFailedAt: fc.option(fc.integer({ min: 500, max: 10_000 }), { nil: undefined }),
        lastSeenAt: fc.option(fc.integer({ min: 500, max: 10_000 }), { nil: undefined }),
      }),
      (spec) => {
        const snoozedUntil = spec.snoozedAt + spec.snoozedDuration;
        const now = spec.snoozedAt + Math.floor(spec.snoozedDuration / 2);
        const thread = makeThread({
          threadStatus: spec.active ? "active" : "idle",
          snoozedAt: spec.snoozedAt,
          snoozedUntil,
          lastTurnFailedAt: spec.lastTurnFailedAt,
          hasOpenQuestion: spec.hasOpenQuestion,
          inbox: {
            inInbox: spec.unread,
            ...(spec.lastSeenAt !== undefined ? { lastSeenAt: spec.lastSeenAt } : {}),
          },
        });
        const expectedFailedBreakthrough = spec.lastTurnFailedAt !== undefined
          && spec.lastTurnFailedAt >= spec.snoozedAt
          && spec.lastTurnFailedAt > (spec.lastSeenAt ?? 0);
        expect(hasSnoozeBreakingTurnFailure(thread)).toBe(expectedFailedBreakthrough);
        const expectedBreakthrough = spec.needsInput || spec.hasOpenQuestion || expectedFailedBreakthrough;
        expect(snoozedThreadBreaksIntoAttention(thread, { needsInput: spec.needsInput })).toBe(expectedBreakthrough);
        expect(isNavigationThreadInAttention(thread, { now, needsInput: spec.needsInput })).toBe(expectedBreakthrough);
        if (!expectedBreakthrough) {
          expect(navigationThreadInAttentionScope(thread, "active", { now, needsInput: spec.needsInput })).toBe(false);
          expect(navigationThreadInAttentionScope(thread, "review", { now, needsInput: spec.needsInput })).toBe(false);
        }
        // Once awake, ordinary Attention rules resume.
        const awakeNow = snoozedUntil;
        expect(isNavigationThreadInAttention(thread, { now: awakeNow, needsInput: spec.needsInput }))
          .toBe(spec.active || spec.unread || spec.needsInput);
      },
    ), { numRuns: 100 });
  });

  it("finds the earliest strictly future wake timestamp", () => {
    fc.assert(fc.property(
      fc.array(fc.option(fc.integer({ min: -100, max: 20_000 }), { nil: undefined }), { maxLength: 30 }),
      fc.integer({ min: 0, max: 20_000 }),
      (timestamps, now) => {
        const future = timestamps.filter((value): value is number =>
          typeof value === "number" && Number.isFinite(value) && value > now);
        const expected = future.length ? Math.min(...future) : undefined;
        expect(earliestNextSnoozeWakeAt(timestamps, now)).toBe(expected);
      },
    ), { numRuns: 80 });
  });

  it("builds snooze presets that are always strictly in the future and ordered", () => {
    // Test across hours of the day and days of the week.
    fc.assert(fc.property(
      fc.integer({ min: Date.UTC(2026, 0, 1), max: Date.UTC(2026, 11, 31) }),
      (now) => {
        const presets = buildThreadSnoozePresets(now);
        expect(presets.length).toBeGreaterThanOrEqual(3);
        for (const preset of presets) {
          expect(preset.until).toBeGreaterThan(now);
          expect(preset.label.length).toBeGreaterThan(0);
          expect(preset.detail.length).toBeGreaterThan(0);
        }
        // Tomorrow morning and Next week are always present.
        expect(presets.some((preset) => preset.id === "in-1-hour")).toBe(true);
        expect(presets.some((preset) => preset.id === "tomorrow-morning")).toBe(true);
        expect(presets.some((preset) => preset.id === "next-week")).toBe(true);
      },
    ), { numRuns: 60 });
  });

  it("gates remote snooze behind the shared thread_settle_snooze capability and validates requests", () => {
    const local = makeThread();
    expect(threadSnoozeOffered(local)).toBe(true);
    expect(threadSnoozeOffered(local, false)).toBe(false);
    const remoteWithoutCap = makeThread({
      federation: {
        ref: { backend: "codex", threadId: "t1", target: { scope: "remote", instanceId: "peer-1" } },
        instanceLabel: "Peer 1",
        peerStatus: "connected",
        capabilities: ["thread_navigation"],
      },
    });
    expect(threadSnoozeOffered(remoteWithoutCap)).toBe(false);
    const remoteOnlySettleCap = makeThread({
      federation: {
        ref: { backend: "codex", threadId: "t1", target: { scope: "remote", instanceId: "peer-1" } },
        instanceLabel: "Peer 1",
        peerStatus: "connected",
        capabilities: [THREAD_SNOOZE_FEDERATION_CAPABILITY],
      },
    });
    expect(threadSnoozeOffered(remoteOnlySettleCap)).toBe(false);
    const remoteWithCap = makeThread({
      federation: {
        ref: { backend: "codex", threadId: "t1", target: { scope: "remote", instanceId: "peer-1" } },
        instanceLabel: "Peer 1",
        peerStatus: "connected",
        capabilities: ["thread_navigation", THREAD_SNOOZE_FEDERATION_CAPABILITY],
      },
    });
    expect(threadSnoozeOffered(remoteWithCap)).toBe(true);

    expect(readSetThreadSnoozeRequest({ backend: "codex", threadId: "t1", snoozedUntil: 123_456 }))
      .toEqual({ backend: "codex", threadId: "t1", snoozedUntil: 123_456 });
    expect(readSetThreadSnoozeRequest({ backend: "codex", threadId: "t1", snoozedUntil: null }))
      .toEqual({ backend: "codex", threadId: "t1" });
    expect(readSetThreadSnoozeRequest({ backend: "codex", threadId: "" })).toBeUndefined();
    expect(readSetThreadSnoozeRequest({ backend: "codex", threadId: "t1", snoozedUntil: -5 })).toBeUndefined();
    expect(readSetThreadSnoozeRequest({ backend: "codex", threadId: "t1", snoozedUntil: Number.NaN })).toBeUndefined();
  });
});
