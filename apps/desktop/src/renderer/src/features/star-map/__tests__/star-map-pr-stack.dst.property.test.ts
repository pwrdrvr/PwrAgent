import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { resolveLifecycleState } from "@pwragent/shared/pull-request-rollup";
import type { CompactStackMembership } from "@pwragent/shared/stacks/stack-status";
import {
  indexStackMemberships,
  showsStackTag,
  stackHoldForPr,
  stackMembershipForPr,
} from "../../stacks/stack-pr-data";
import { threadAttentionCategories } from "../attention";
import {
  DEFAULT_STAR_MAP_PREFERENCES,
  isOpenPullRequest,
  visiblePullRequests,
} from "../star-map-preferences";

type SimPr = {
  number: number;
  lifecycle: "open" | "merged" | "closed";
  staleClosedState: boolean;
  held: boolean;
  hasOpenPrFlag?: boolean;
};

type SimOp =
  | { kind: "merge"; pick: number }
  | { kind: "close"; pick: number }
  | { kind: "reopen"; pick: number; staleClosedState: boolean }
  | { kind: "toggleHold"; pick: number }
  | { kind: "attachOpen"; held: boolean }
  | { kind: "detach"; pick: number }
  | { kind: "toggleTerminal" };

const simOpArb: fc.Arbitrary<SimOp> = fc.oneof(
  fc.record({ kind: fc.constant("merge" as const), pick: fc.nat(20) }),
  fc.record({ kind: fc.constant("close" as const), pick: fc.nat(20) }),
  fc.record({ kind: fc.constant("reopen" as const), pick: fc.nat(20), staleClosedState: fc.boolean() }),
  fc.record({ kind: fc.constant("toggleHold" as const), pick: fc.nat(20) }),
  fc.record({ kind: fc.constant("attachOpen" as const), held: fc.boolean() }),
  fc.record({ kind: fc.constant("detach" as const), pick: fc.nat(20) }),
  fc.constant({ kind: "toggleTerminal" as const }),
);

function toPr(spec: SimPr): PrSummary {
  return {
    provider: "github.com",
    org: "example",
    repo: "greenhouse",
    number: spec.number,
    url: `https://github.com/example/greenhouse/pull/${spec.number}`,
    state: spec.lifecycle === "open" ? (spec.staleClosedState ? "closed" : "passing") : spec.lifecycle,
    checkState: "passing",
    lifecycleState: spec.lifecycle,
  };
}

function toMemberships(specs: readonly SimPr[], includeHasOpenPr: boolean): CompactStackMembership[] {
  const hasOpen = specs.some((spec) => spec.lifecycle === "open");
  return specs.map((spec, index) => ({
    key: "stack-1",
    name: "stack-1",
    inferred: false,
    position: index + 1,
    count: Math.max(2, specs.length),
    repository: "github.com:example/greenhouse",
    number: spec.number,
    trunk: "main",
    ...(includeHasOpenPr ? { hasOpenPr: hasOpen } : {}),
    health: spec.held ? "held" : "in_sync",
    ...(spec.held ? { heldBy: { branch: "base", number: 1, reason: "CI running" as const } } : {}),
  }));
}

function dstRunCount(defaultRuns: number): number {
  const raw = process.env.MBT_RUNS;
  if (!raw) return defaultRuns;
  const parsed = Math.trunc(Number(raw));
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : defaultRuns;
}

describe("Star Map PR stack DST invariants", () => {
  it("keeps held and reopened open PRs visible, matches attention, and preserves stack index parity across lagged stack updates", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.boolean(),
        fc.array(
          fc.record({
            lifecycle: fc.constantFrom("open" as const, "merged" as const, "closed" as const),
            staleClosedState: fc.boolean(),
            held: fc.boolean(),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        fc.array(simOpArb, { minLength: 1, maxLength: 16, size: "max" }),
        async (scheduler, includeHasOpenPr, initialSpecs, ops) => {
          let nextNumber = 100;
          let ownerSpecs: SimPr[] = initialSpecs.map((spec) => ({ ...spec, number: nextNumber++ }));
          let terminalPullRequests = false;
          let stackEpoch = 0;

          let thread: NavigationThreadSummary = {
            id: "star-map-thread",
            source: "codex",
            title: "Star Map stack thread",
            titleSource: "explicit",
            inbox: { inInbox: false },
            linkedDirectories: [],
            prs: ownerSpecs.map(toPr),
            stackMemberships: toMemberships(ownerSpecs, includeHasOpenPr),
          };

          const checkInvariants = () => {
            const prs = thread.prs ?? [];
            const fields = { ...DEFAULT_STAR_MAP_PREFERENCES.cardFields, terminalPullRequests };
            const visible = visiblePullRequests(prs, fields);
            const openPrs = prs.filter((pr) => resolveLifecycleState(pr) === "open");

            // Every open PR (held or unheld, even reopened with stale `state`) is visible.
            for (const pr of prs) {
              expect(isOpenPullRequest(pr)).toBe(resolveLifecycleState(pr) === "open");
            }
            expect(visible).toEqual(terminalPullRequests ? prs : openPrs);

            // Attention category "pr" matches open PR presence exactly.
            const categories = threadAttentionCategories(thread);
            expect(categories.includes("pr")).toBe(openPrs.length > 0);

            // Differential oracle: O(1) indexed stack lookup matches direct scans identically.
            const stackIndex = indexStackMemberships(thread);
            for (const pr of prs) {
              const indexed = stackIndex.forPr(pr);
              const direct = stackMembershipForPr(thread, pr);
              expect(indexed).toBe(direct);
              expect(stackIndex.holdForPr(pr)).toBe(stackHoldForPr(thread, pr));
              if (indexed) {
                expect(stackIndex.showsTag(indexed, pr)).toBe(showsStackTag(indexed, pr, thread));
              }
            }
          };

          const scheduleStackRefresh = () => {
            const epoch = ++stackEpoch;
            const snapshot = ownerSpecs.map((spec) => ({ ...spec }));
            void scheduler.schedule(Promise.resolve()).then(() => {
              if (epoch !== stackEpoch) return;
              thread = { ...thread, stackMemberships: toMemberships(snapshot, includeHasOpenPr) };
              checkInvariants();
            });
          };

          checkInvariants();

          for (const op of ops) {
            if (op.kind === "toggleTerminal") {
              terminalPullRequests = !terminalPullRequests;
            } else if (op.kind === "attachOpen") {
              ownerSpecs = [
                ...ownerSpecs,
                { number: nextNumber++, lifecycle: "open", staleClosedState: false, held: op.held },
              ];
              thread = { ...thread, prs: ownerSpecs.map(toPr) };
              scheduleStackRefresh();
            } else if (ownerSpecs.length > 0) {
              const index = op.pick % ownerSpecs.length;
              const target = ownerSpecs[index]!;
              if (op.kind === "merge" && target.lifecycle === "open") {
                const updated: SimPr = { ...target, lifecycle: "merged", staleClosedState: false, held: false };
                ownerSpecs = ownerSpecs.with(index, updated);
                thread = { ...thread, prs: (thread.prs ?? []).map((pr) => (pr.number === target.number ? toPr(updated) : pr)) };
                scheduleStackRefresh();
              } else if (op.kind === "close" && target.lifecycle === "open") {
                const updated: SimPr = { ...target, lifecycle: "closed", staleClosedState: false, held: false };
                ownerSpecs = ownerSpecs.with(index, updated);
                thread = { ...thread, prs: (thread.prs ?? []).map((pr) => (pr.number === target.number ? toPr(updated) : pr)) };
                scheduleStackRefresh();
              } else if (op.kind === "reopen" && target.lifecycle === "closed") {
                const updated: SimPr = { ...target, lifecycle: "open", staleClosedState: op.staleClosedState };
                ownerSpecs = ownerSpecs.with(index, updated);
                thread = { ...thread, prs: (thread.prs ?? []).map((pr) => (pr.number === target.number ? toPr(updated) : pr)) };
                scheduleStackRefresh();
              } else if (op.kind === "toggleHold" && target.lifecycle === "open") {
                ownerSpecs = ownerSpecs.with(index, { ...target, held: !target.held });
                scheduleStackRefresh();
              } else if (op.kind === "detach") {
                ownerSpecs = ownerSpecs.filter((_, idx) => idx !== index);
                thread = { ...thread, prs: ownerSpecs.map(toPr) };
                scheduleStackRefresh();
              }
            }
            checkInvariants();
            if (scheduler.count() > 0) {
              await scheduler.waitOne();
            }
          }

          await scheduler.waitAll();
          checkInvariants();
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });
});

describe("Star Map stack membership scaling probes", () => {
  it("indexes stack memberships and legacy open-stack tag checks in O(P + M) instead of O(P^2 * M)", () => {
    const measure = (size: number) => {
      let membershipReads = 0;
      let prReads = 0;
      const rawPrs: PrSummary[] = Array.from({ length: size }, (_, index) => ({
        provider: "github.com",
        org: "example",
        repo: "greenhouse",
        number: index + 1,
        url: `https://github.com/example/greenhouse/pull/${index + 1}`,
        // All merged except the last layer so legacy `hasOpenPr === undefined`
        // must prove the stack still has an open PR.
        state: index === size - 1 ? "passing" : "merged",
        lifecycleState: index === size - 1 ? "open" : "merged",
      }));
      const rawMemberships: CompactStackMembership[] = rawPrs.map((pr, index) => ({
        key: "stack-legacy",
        name: "stack-legacy",
        inferred: false,
        position: index + 1,
        count: size,
        repository: "github.com:example/greenhouse",
        number: pr.number,
        trunk: "main",
        // Omit `hasOpenPr` to exercise the legacy open-stack check path.
        health: index > 0 ? "held" : "in_sync",
        ...(index > 0 ? { heldBy: { branch: "base", number: 1, reason: "CI running" as const } } : {}),
      }));
      const trackedMemberships = new Proxy(rawMemberships, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) membershipReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const trackedPrs = new Proxy(rawPrs, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) prReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const thread: NavigationThreadSummary = {
        id: "t",
        source: "codex",
        title: "Large legacy stack",
        titleSource: "explicit",
        inbox: { inInbox: false },
        linkedDirectories: [],
        prs: trackedPrs,
        stackMemberships: trackedMemberships,
      };
      const stackIndex = indexStackMemberships(thread);
      const visibleTags = rawPrs.map((pr) => {
        const member = stackIndex.forPr(pr);
        return member ? stackIndex.showsTag(member, pr) : false;
      });
      expect(visibleTags.every(Boolean)).toBe(true);
      return membershipReads + prReads;
    };

    const w16 = measure(16);
    const w32 = measure(32);
    const w64 = measure(64);
    expect(w16).toBeLessThanOrEqual(48);
    expect(w32 / w16).toBeLessThanOrEqual(2.2);
    expect(w64 / w32).toBeLessThanOrEqual(2.2);
  });
});
