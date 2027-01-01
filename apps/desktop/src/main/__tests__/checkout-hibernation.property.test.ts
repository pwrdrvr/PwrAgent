import { describe, expect, it } from "vitest";
import fc from "fast-check";
import {
  CHECKOUT_HIBERNATION_CLAUDE_MAX_IDLE_DAYS,
  CHECKOUT_HIBERNATION_SNAPSHOT_MB_CHOICES,
  normalizeCheckoutHibernationPolicy,
  type DesktopCheckoutHibernationPolicy,
} from "@pwragent/shared/checkout-hibernation-policy";
import {
  type AppServerThreadSummary,
  type WorktreeSnapshotSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type ThreadOverlayState } from "@pwragent/shared/contracts/navigation";
import {
  hibernationKeepReason,
  resolveSharedHibernationCoOwners,
  SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
} from "../app-server/checkout-hibernation";
import { CheckoutPathOwners } from "../app-server/checkout-path-owners";
import { archiveCandidateKeepReason, type ThreadArchiveCandidate } from "../app-server/thread-archive-sweeper";

/**
 * Model test. `eligible` below states checkout eligibility as one predicate,
 * independently of the conversation's archived state and apart from the
 * implementation's ordered keep reasons. Every generated candidate must get
 * the same yes/no from both, and pinning must never change the answer.
 */

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 6);
const ROOTS = {
  pwragent: "/Users/fixture/.pwragent/worktrees/abc/repo",
  pwragentProfile: "/Users/fixture/.pwragent/profiles/dev/worktrees/abc/repo",
  codex: "/Users/fixture/.codex/worktrees/abc/repo",
  inRepo: "/Users/fixture/repo/.worktrees/abc/repo",
} as const;

/** Each blocker is rare, so a run reaches the eligible corner often enough
 * to exercise every single rule on its own. */
const rarely = fc.oneof({ weight: 12, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) });
const usually = <T>(common: T, ...others: T[]) =>
  fc.oneof({ weight: 6, arbitrary: fc.constant(common) }, { weight: 1, arbitrary: fc.constantFrom(...others) });

const scenario = fc.record({
  enabled: usually(true, false),
  idleDays: fc.integer({ min: 1, max: 60 }),
  source: fc.constantFrom("codex", "codex", "claude", "acp:kimi"),
  root: usually<keyof typeof ROOTS | "none">("pwragent", "pwragentProfile", "codex", "inRepo", "none"),
  external: rarely,
  archived: usually("no", "provider", "tombstone", "retention"),
  pinned: fc.constantFrom("no", "provider", "rank"),
  agent: rarely,
  mergeHeld: rarely,
  pendingWork: rarely,
  prWatch: rarely,
  scheduled: rarely,
  remote: rarely,
  activeSubAgent: rarely,
  unreadable: rarely,
  threadStatus: usually<AppServerThreadSummary["threadStatus"] | undefined>("notLoaded", "idle", "active", undefined),
  idleFor: fc.integer({ min: 0, max: 90 * DAY }),
  /** How long ago the operator settled the thread, if they did. */
  settledFor: fc.oneof(
    { weight: 3, arbitrary: fc.constant(undefined) },
    { weight: 1, arbitrary: fc.constantFrom(0, SETTLED_CHECKOUT_HIBERNATION_GRACE_MS - 1, SETTLED_CHECKOUT_HIBERNATION_GRACE_MS) },
    { weight: 1, arbitrary: fc.integer({ min: 0, max: 10 * DAY }) },
  ),
  viewedAgo: fc.integer({ min: 0, max: 10 * DAY }),
  snapshot: usually("none", "hibernated", "archivedPending", "archivedRestored", "restored"),
  keepAwake: rarely,
  busy: rarely,
  sharedPath: rarely,
});

type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

function build(input: Scenario): { candidate: ThreadArchiveCandidate; policy: DesktopCheckoutHibernationPolicy } {
  const worktreePath = input.root === "none" ? undefined : ROOTS[input.root];
  const updatedAt = NOW - input.idleFor;
  const snapshot = (state: WorktreeSnapshotSummary["state"], restoredAt?: number): WorktreeSnapshotSummary => ({
    id: "s", backend: "codex", threadId: "t", worktreePath: worktreePath ?? "/elsewhere", repositoryPath: "/Users/fixture/repo",
    snapshotRef: "refs/pwragent/snapshots/s", snapshotCommit: "c", createdAt: 1, state, ignoredFilesExcluded: true,
    ...(restoredAt !== undefined ? { restoredAt } : {}),
  });
  const snapshots = {
    none: [],
    hibernated: [snapshot("hibernated")],
    archivedPending: [snapshot("archived")],
    // An old archive whose restore finished long ago does not count as activity now.
    archivedRestored: [snapshot("archived", 1)],
    restored: [snapshot("restored", 1)],
  }[input.snapshot];
  const thread: AppServerThreadSummary = {
    id: "t", source: input.source as AppServerThreadSummary["source"], title: "Fixture", titleSource: "explicit",
    linkedDirectories: worktreePath ? [{ id: "d", kind: "worktree", label: "repo", path: "/Users/fixture/repo", worktreePath,
      ...(input.external ? { worktreeOwnership: "external" as const } : {}) }] : [],
    // Provider cwd and the resolved linked checkout describe the same workspace.
    projectKey: worktreePath,
    updatedAt,
    threadStatus: input.threadStatus,
    ...(input.pinned === "provider" ? { isPinned: true } : {}),
    ...(input.archived === "provider" ? { archivedAt: 1 } : {}),
    ...(input.remote ? { codexEnvironmentRuntime: { executionTarget: "remote" } as AppServerThreadSummary["codexEnvironmentRuntime"] } : {}),
  };
  const overlay: ThreadOverlayState = {
    lastSeenAt: NOW - input.viewedAgo,
    worktreeSnapshots: snapshots,
    ...(input.settledFor !== undefined ? { settledAt: NOW - input.settledFor } : {}),
    ...(input.pinned === "rank" ? { pinnedRank: 1 } : {}),
    ...(input.keepAwake ? { keepCheckoutAwake: true } : {}),
    ...(input.archived === "tombstone" ? { archiveTombstonedAt: 1 } : {}),
    ...(input.archived === "retention" ? { archiveRetentionStartedAt: 1 } : {}),
    ...(input.agent ? { agent: {} as ThreadOverlayState["agent"] } : {}),
    ...(input.pendingWork ? { prAutoDispatchPending: {} as ThreadOverlayState["prAutoDispatchPending"] } : {}),
    ...(input.scheduled ? { scheduledStart: { state: "scheduled" } as ThreadOverlayState["scheduledStart"] } : {}),
  } as ThreadOverlayState;
  return {
    candidate: { thread, overlay, activeSubAgent: input.activeSubAgent, activePrWatch: input.prWatch, mergeHeld: input.mergeHeld, unreadable: input.unreadable },
    policy: { enabled: input.enabled, idleDays: input.idleDays, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send" },
  };
}

/** The design, as one predicate. */
function eligible(input: Scenario): boolean {
  const idleDays = input.idleFor / DAY;
  return input.enabled
    // Keep it awake exempts the thread until the operator turns it off.
    && !input.keepAwake
    && !input.unreadable
    // Agent, merge hold, pending work, PR watch, schedule, remote execution, active.
    && !input.agent && !input.mergeHeld && !input.pendingWork && !input.prWatch && !input.scheduled && !input.remote
    && !input.activeSubAgent
    && (input.threadStatus === "idle" || input.threadStatus === "notLoaded")
    // A resolved linked checkout, independently of path or provider.
    && input.root !== "none" && !input.external
    && input.snapshot !== "hibernated" && input.snapshot !== "archivedPending"
    && !(input.archived === "no" && input.source === "claude" && idleDays > 30)
    // Settle files the thread away: once Undo's grace has passed, its
    // checkout no longer waits out the idle window.
    && (idleDays >= input.idleDays
      || (input.settledFor !== undefined && input.settledFor >= SETTLED_CHECKOUT_HIBERNATION_GRACE_MS))
    && !input.busy && !input.sharedPath;
}

describe("checkout hibernation keep rules", () => {
  it("uses the idle window and protections, not archived status, for archived checkout cleanup", () => {
    fc.assert(fc.property(fc.constantFrom("provider", "tombstone", "retention"),
      fc.constantFrom("codex", "claude", "acp:kimi"), fc.integer({ min: 1, max: 60 }), (archived, source, idleDays) => {
        const { candidate, policy } = build({ enabled: true, idleDays, source, root: "pwragent", external: false,
          archived, pinned: "no", agent: false, mergeHeld: false, pendingWork: false, prWatch: false, scheduled: false,
          remote: false, activeSubAgent: false, unreadable: false, threadStatus: "notLoaded", idleFor: (idleDays + 1) * DAY,
          viewedAgo: 0, settledFor: undefined, snapshot: "none", keepAwake: false, busy: false, sharedPath: false });
        const context = { busy: false, sharedPath: false };
        expect(hibernationKeepReason(candidate, NOW, policy, context)).toBeUndefined();
        candidate.thread.updatedAt = NOW - (idleDays - 1) * DAY;
        expect(hibernationKeepReason(candidate, NOW, policy, context)).toBe("Recently active");
        candidate.thread.updatedAt = NOW - (idleDays + 1) * DAY;
        candidate.activePrWatch = true;
        expect(hibernationKeepReason(candidate, NOW, policy, context)).toBe("Watching a PR");
        candidate.activePrWatch = false;
        expect(hibernationKeepReason(candidate, NOW, policy, { ...context, sharedPath: true })).toBe("Shared with another thread");
      }));
  });

  it("does not turn inspection of an idle thread into checkout work, while real work and restores still protect it", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 0, max: DAY - 1 }), (idleDays, viewedAgo) => {
      const old = NOW - (idleDays + 1) * DAY;
      const candidate: ThreadArchiveCandidate = { thread: {
        id: "inspection", title: "Inspect a watched checkout", titleSource: "explicit", source: "codex", threadStatus: "idle", updatedAt: old,
        linkedDirectories: [{ id: "repo", label: "repo", kind: "worktree", path: "/fixture/repo", worktreePath: "/fixture/worktree" }],
      }, overlay: { backend: "codex", threadId: "inspection", extraLinkedDirectories: [], lastSeenAt: NOW - viewedAgo } };
      const policy = normalizeCheckoutHibernationPolicy({ enabled: true, idleDays });
      const context = { busy: false, sharedPath: false };
      // Viewing is still relevant when archiving the conversation itself.
      expect(archiveCandidateKeepReason(candidate, NOW, { mode: "age", inactivityDays: idleDays, keepPerProject: 1, retentionDays: 30 }))
        .toBe("Recently active");
      expect(hibernationKeepReason(candidate, NOW, policy, context)).toBeUndefined();
      candidate.thread.updatedAt = NOW;
      expect(hibernationKeepReason(candidate, NOW, policy, context)).toBe("Recently active");
      candidate.thread.updatedAt = old;
      candidate.overlay!.archiveRestoredAt = NOW;
      expect(hibernationKeepReason(candidate, NOW, policy, context)).toBe("Recently active");
      delete candidate.overlay!.archiveRestoredAt;
      expect(hibernationKeepReason(candidate, NOW, policy, { busy: true, sharedPath: false })).toBe("Busy");
      candidate.activePrWatch = true;
      expect(hibernationKeepReason(candidate, NOW, policy, context)).toBe("Watching a PR");
      candidate.activePrWatch = false;
      expect(hibernationKeepReason(candidate, NOW, policy, context)).toBeUndefined();
    }));
  });

  it("hibernates a settled thread's checkout once Undo's grace has passed, however recent its last turn", () => {
    // The shrunk counterexample from the model below, against pre-fix code.
    const input: Scenario = { enabled: true, idleDays: 1, source: "codex", root: "pwragent", external: false, archived: "no",
      pinned: "no", agent: false, mergeHeld: false, pendingWork: false, prWatch: false, scheduled: false, remote: false,
      activeSubAgent: false, unreadable: false, threadStatus: "notLoaded", idleFor: 0,
      settledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS, viewedAgo: 0, snapshot: "none", keepAwake: false, busy: false, sharedPath: false };
    const context = { busy: false, sharedPath: false };
    const settled = build(input);
    expect(hibernationKeepReason(settled.candidate, NOW, settled.policy, context)).toBeUndefined();
    const justSettled = build({ ...input, settledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS - 1 });
    expect(hibernationKeepReason(justSettled.candidate, NOW, justSettled.policy, context)).toBe("Recently active");
    // Keep it awake and the other protections still win.
    const kept = build({ ...input, keepAwake: true });
    expect(hibernationKeepReason(kept.candidate, NOW, kept.policy, context)).toBe("Kept awake");
    expect(hibernationKeepReason(settled.candidate, NOW, settled.policy, { busy: true, sharedPath: false })).toBe("Busy");
  });

  it("agree with the design for every candidate, pinned or not", () => {
    fc.assert(fc.property(scenario, (input) => {
      const { candidate, policy } = build(input);
      const reason = hibernationKeepReason(candidate, NOW, policy, { busy: input.busy, sharedPath: input.sharedPath });
      expect(reason === undefined).toBe(eligible(input));
      // Pinned threads may hibernate: a pin never changes the answer.
      const unpinned = build({ ...input, pinned: "no" });
      expect(hibernationKeepReason(unpinned.candidate, NOW, unpinned.policy, { busy: input.busy, sharedPath: input.sharedPath }))
        .toBe(reason);
    }), { numRuns: 5000 });
  });

  it("treats a checkout under Codex's worktree root like one under PwrAgent's", () => {
    fc.assert(fc.property(scenario, (input) => {
      const codex = build({ ...input, root: "codex" });
      const pwragent = build({ ...input, root: "pwragent" });
      const options = { busy: input.busy, sharedPath: input.sharedPath };
      expect(hibernationKeepReason(codex.candidate, NOW, codex.policy, options))
        .toBe(hibernationKeepReason(pwragent.candidate, NOW, pwragent.policy, options));
    }), { numRuns: 2000 });
  });

  it("applies the same protections to an owned checkout outside tool roots", () => {
    fc.assert(fc.property(scenario, (input) => {
      const arbitrary = build({ ...input, root: "inRepo" });
      const managed = build({ ...input, root: "pwragent" });
      const context = { busy: input.busy, sharedPath: input.sharedPath };
      expect(hibernationKeepReason(arbitrary.candidate, NOW, arbitrary.policy, context))
        .toBe(hibernationKeepReason(managed.candidate, NOW, managed.policy, context));
    }));
  });

  it("allows shared-checkout hibernation iff the whole non-archived group is settled past grace and unprotected", () => {
    const coOwnerArb = fc.record({
      source: fc.constantFrom("codex" as const, "claude" as const, "acp:kimi" as const),
      settledFor: fc.oneof(
        { weight: 2, arbitrary: fc.constant(undefined) },
        { weight: 1, arbitrary: fc.constantFrom(SETTLED_CHECKOUT_HIBERNATION_GRACE_MS - 1, SETTLED_CHECKOUT_HIBERNATION_GRACE_MS) },
        { weight: 2, arbitrary: fc.constant(2 * SETTLED_CHECKOUT_HIBERNATION_GRACE_MS) },
      ),
      nativeChildOfRoot: rarely,
      pinned: rarely,
      keepAwake: rarely,
      busy: rarely,
      prWatch: rarely,
      activeSubAgent: rarely,
      mergeHeld: rarely,
      unreadable: rarely,
      externalVeto: rarely,
      archivedPending: rarely,
      codexChatsDir: rarely,
      activity: fc.constantFrom("recent" as const, "claudeExpired" as const, "unknown" as const),
      threadStatus: usually<AppServerThreadSummary["threadStatus"]>("notLoaded", "idle", "active"),
    });
    const groupArb = fc.record({
      worktreePath: fc.constantFrom(ROOTS.pwragent, ROOTS.codex),
      rootSettledFor: fc.oneof(
        { weight: 1, arbitrary: fc.constant(undefined) },
        { weight: 1, arbitrary: fc.constant(SETTLED_CHECKOUT_HIBERNATION_GRACE_MS - 1) },
        { weight: 3, arbitrary: fc.constant(SETTLED_CHECKOUT_HIBERNATION_GRACE_MS) },
      ),
      rootPinned: rarely,
      coOwners: fc.array(coOwnerArb, { minLength: 1, maxLength: 4 }),
    });

    fc.assert(fc.property(groupArb, (input) => {
      const { worktreePath } = input;
      const root: ThreadArchiveCandidate = {
        thread: {
          id: "root",
          source: "codex",
          title: "Root",
          titleSource: "explicit",
          projectKey: worktreePath,
          updatedAt: NOW - 10 * DAY,
          threadStatus: "notLoaded",
          linkedDirectories: [{ id: "wt", kind: "worktree", label: "repo", path: "/Users/fixture/repo", worktreePath }],
          ...(input.rootPinned ? { isPinned: true } : {}),
        },
        overlay: {
          backend: "codex",
          threadId: "root",
          executionMode: "default",
          extraLinkedDirectories: [],
          ...(input.rootSettledFor !== undefined ? { settledAt: NOW - input.rootSettledFor } : {}),
        },
      };
      const busyKeys = new Set<string>();
      const others: ThreadArchiveCandidate[] = input.coOwners.map((spec, index) => {
        const id = `co-${index}`;
        const source = spec.nativeChildOfRoot ? "codex" : spec.source;
        if (spec.busy) busyKeys.add(`${source}:${id}`);
        const updatedAt = spec.activity === "unknown"
          ? undefined
          : spec.activity === "claudeExpired"
            ? NOW - (CHECKOUT_HIBERNATION_CLAUDE_MAX_IDLE_DAYS + 1) * DAY
            : NOW - 10 * DAY;
        return {
          thread: {
            id,
            source,
            title: `Co ${index}`,
            titleSource: "explicit",
            projectKey: worktreePath,
            ...(updatedAt !== undefined ? { updatedAt } : {}),
            threadStatus: spec.threadStatus,
            linkedDirectories: [{
              id: "wt",
              kind: source === "claude" ? "local" : "worktree",
              label: "repo",
              path: source === "claude" ? worktreePath : "/Users/fixture/repo",
              ...(source === "claude" ? {} : { worktreePath }),
              ...(spec.externalVeto ? { worktreeOwnership: "external" as const } : {}),
            }],
            ...(spec.nativeChildOfRoot ? { codexNativeSubAgent: { parentThreadId: "root" } } : {}),
            ...(spec.pinned ? { isPinned: true } : {}),
          },
          overlay: {
            backend: source,
            threadId: id,
            executionMode: "default",
            extraLinkedDirectories: spec.codexChatsDir
              ? [{ id: "chats", kind: "local", label: "chats", path: "/Users/fixture/.codex/chats/chat-1" }]
              : [],
            ...(spec.settledFor !== undefined ? { settledAt: NOW - spec.settledFor } : {}),
            ...(spec.keepAwake ? { keepCheckoutAwake: true } : {}),
            ...(spec.archivedPending ? {
              worktreeSnapshots: [{
                id: "arch",
                backend: source,
                threadId: id,
                worktreePath,
                repositoryPath: "/Users/fixture/repo",
                snapshotRef: "refs/pwragent/snapshots/arch",
                snapshotCommit: "c",
                createdAt: 1,
                state: "archived" as const,
                ignoredFilesExcluded: true,
              }],
            } : {}),
          },
          activePrWatch: spec.prWatch,
          activeSubAgent: spec.activeSubAgent,
          mergeHeld: spec.mergeHeld,
          unreadable: spec.unreadable,
        };
      });

      const all = [root, ...others];
      const owners = new CheckoutPathOwners<ThreadArchiveCandidate>(all);
      const result = resolveSharedHibernationCoOwners(
        root,
        worktreePath,
        owners,
        NOW,
        (candidate) => busyKeys.has(`${candidate.thread.source}:${candidate.thread.id}`),
      );
      const rootSettled = !input.rootPinned
        && input.rootSettledFor !== undefined
        && input.rootSettledFor >= SETTLED_CHECKOUT_HIBERNATION_GRACE_MS;
      const expectedAllowed = rootSettled && input.coOwners.every((spec) => {
        const source = spec.nativeChildOfRoot ? "codex" : spec.source;
        const ownSettled = !spec.pinned && (
          (spec.settledFor !== undefined && spec.settledFor >= SETTLED_CHECKOUT_HIBERNATION_GRACE_MS)
          || spec.nativeChildOfRoot
        );
        return ownSettled
          && !spec.keepAwake
          && !spec.busy
          && !spec.prWatch
          && !spec.activeSubAgent
          && !spec.mergeHeld
          && !spec.unreadable
          && !spec.externalVeto
          && !spec.archivedPending
          && !spec.codexChatsDir
          && spec.activity !== "unknown"
          && !(source === "claude" && spec.activity === "claudeExpired")
          && (spec.threadStatus === "idle" || spec.threadStatus === "notLoaded");
      });

      expect(result.shared).toBe(!expectedAllowed);
      expect(result.coOwners).toHaveLength(expectedAllowed ? others.length : 0);
    }), {
      examples: [
        // Regression: Claude co-owner on Codex worktree root with activeSubAgent / active status / Codex chats dir must block.
        [{
          worktreePath: ROOTS.codex,
          rootSettledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
          rootPinned: false,
          coOwners: [{
            source: "claude" as const, settledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
            nativeChildOfRoot: false, pinned: false, keepAwake: false, busy: false, prWatch: false,
            activeSubAgent: true, mergeHeld: false, unreadable: false, externalVeto: false,
            archivedPending: false, codexChatsDir: false, activity: "recent" as const, threadStatus: "notLoaded" as const,
          }],
        }],
        [{
          worktreePath: ROOTS.codex,
          rootSettledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
          rootPinned: false,
          coOwners: [{
            source: "claude" as const, settledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
            nativeChildOfRoot: false, pinned: false, keepAwake: false, busy: false, prWatch: false,
            activeSubAgent: false, mergeHeld: false, unreadable: false, externalVeto: false,
            archivedPending: false, codexChatsDir: false, activity: "recent" as const, threadStatus: "active" as const,
          }],
        }],
        // Regression: expired Claude co-owner (>30d) and unknown-activity co-owner must block shared hibernation.
        [{
          worktreePath: ROOTS.pwragent,
          rootSettledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
          rootPinned: false,
          coOwners: [{
            source: "claude" as const, settledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
            nativeChildOfRoot: false, pinned: false, keepAwake: false, busy: false, prWatch: false,
            activeSubAgent: false, mergeHeld: false, unreadable: false, externalVeto: false,
            archivedPending: false, codexChatsDir: false, activity: "claudeExpired" as const, threadStatus: "notLoaded" as const,
          }],
        }],
        [{
          worktreePath: ROOTS.pwragent,
          rootSettledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
          rootPinned: false,
          coOwners: [{
            source: "codex" as const, settledFor: SETTLED_CHECKOUT_HIBERNATION_GRACE_MS,
            nativeChildOfRoot: false, pinned: false, keepAwake: false, busy: false, prWatch: false,
            activeSubAgent: false, mergeHeld: false, unreadable: false, externalVeto: false,
            archivedPending: false, codexChatsDir: false, activity: "unknown" as const, threadStatus: "notLoaded" as const,
          }],
        }],
      ],
    });
  });
});

describe("checkout hibernation policy normalization", () => {
  const anything = fc.oneof(fc.double(), fc.integer({ min: -10, max: 10_000 }), fc.constant(undefined), fc.constant(Number.NaN));
  const value = fc.record({
    enabled: fc.option(fc.boolean(), { nil: undefined }),
    idleDays: anything,
    maxSnapshotMb: anything,
    removeRebuildableOutput: fc.option(fc.boolean(), { nil: undefined }),
    restoreOn: fc.constantFrom("send", "open", "later", undefined),
  });

  it("keeps every field in range, and is on unless set off", () => {
    fc.assert(fc.property(value, (raw) => {
      const policy = normalizeCheckoutHibernationPolicy(raw as Partial<DesktopCheckoutHibernationPolicy>);
      expect(Number.isInteger(policy.idleDays)).toBe(true);
      expect(policy.idleDays).toBeGreaterThanOrEqual(1);
      expect(policy.idleDays).toBeLessThanOrEqual(3650);
      expect(CHECKOUT_HIBERNATION_SNAPSHOT_MB_CHOICES).toContain(policy.maxSnapshotMb);
      expect(["send", "open"]).toContain(policy.restoreOn);
      // Hibernation is the automatic way to reclaim disk: on by default,
      // upgrades included, and only an explicit `false` turns it off.
      expect(policy.enabled).toBe(raw.enabled !== false);
      expect(policy.removeRebuildableOutput).toBe(true);
      // Normalizing again changes nothing.
      expect(normalizeCheckoutHibernationPolicy(policy)).toEqual(policy);
    }), { numRuns: 1000 });
  });

  it("defaults to on, 7 days, 100 MB, rebuildable output removed, restore on send", () => {
    expect(normalizeCheckoutHibernationPolicy()).toEqual({
      enabled: true, idleDays: 7, maxSnapshotMb: 100, removeRebuildableOutput: true, restoreOn: "send",
    });
  });
});
