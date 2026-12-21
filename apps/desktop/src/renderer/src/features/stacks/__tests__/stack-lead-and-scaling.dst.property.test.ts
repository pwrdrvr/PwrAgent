import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildPullRequestStatusKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  resolveLifecycleState,
  selectLeadPullRequest,
  selectSignalPullRequests,
} from "@pwragent/shared/pull-request-rollup";
import type { CompactStackMembership } from "@pwragent/shared/stacks/stack-status";
import { createRepoPrefixMatcher, needsRepoPrefix } from "../../pr-status/thread-pr-repository";
import { collectHeldStackPrKeys, resolveThreadLeadPr, stackPrIdentity } from "../stack-pr-data";

type SimPr = {
  number: number;
  lifecycle: "open" | "merged" | "closed";
  held: boolean;
  createdAt: number;
  finishedAt?: number;
  checks: "passing" | "failing" | "pending";
};

type SimOp =
  | { kind: "merge"; pick: number }
  | { kind: "close"; pick: number }
  | { kind: "toggleHold"; pick: number }
  | { kind: "attachOpen"; held: boolean }
  | { kind: "detach"; pick: number };

const simOpArb: fc.Arbitrary<SimOp> = fc.oneof(
  fc.record({ kind: fc.constant("merge" as const), pick: fc.nat(20) }),
  fc.record({ kind: fc.constant("close" as const), pick: fc.nat(20) }),
  fc.record({ kind: fc.constant("toggleHold" as const), pick: fc.nat(20) }),
  fc.record({ kind: fc.constant("attachOpen" as const), held: fc.boolean() }),
  fc.record({ kind: fc.constant("detach" as const), pick: fc.nat(20) }),
);

function toPrSummary(spec: SimPr): PrSummary {
  return {
    provider: "github.com",
    org: "example",
    repo: "ledger",
    number: spec.number,
    url: `https://github.com/example/ledger/pull/${spec.number}`,
    state: spec.lifecycle === "open" ? spec.checks : spec.lifecycle,
    checkState: spec.checks,
    lifecycleState: spec.lifecycle,
    createdAt: spec.createdAt,
    ...(spec.lifecycle === "merged" && spec.finishedAt ? { mergedAt: spec.finishedAt } : {}),
    ...(spec.lifecycle === "closed" && spec.finishedAt ? { closedAt: spec.finishedAt } : {}),
  };
}

function toMemberships(specs: readonly SimPr[]): CompactStackMembership[] {
  return specs.map((spec, index) => ({
    key: "stack-1",
    name: "stack-1",
    inferred: false,
    position: index + 1,
    count: Math.max(2, specs.length),
    repository: "github.com:example/ledger",
    number: spec.number,
    trunk: "main",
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

describe("stack lead and signal DST invariants", () => {
  it("never picks a terminal PR or terminal signal while open PRs exist, even when stack projection lags live merges", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.record({
            lifecycle: fc.constantFrom("open" as const, "merged" as const, "closed" as const),
            held: fc.boolean(),
            checks: fc.constantFrom("passing" as const, "failing" as const, "pending" as const),
          }),
          { minLength: 2, maxLength: 10 },
        ),
        fc.array(simOpArb, { minLength: 1, maxLength: 16, size: "max" }),
        async (scheduler, initialSpecs, ops) => {
          let nextNumber = 100;
          let clock = 1_000;
          let ownerSpecs: SimPr[] = initialSpecs.map((spec, index) => ({
            ...spec,
            number: nextNumber++,
            createdAt: 100 + index,
            finishedAt: spec.lifecycle === "open" ? undefined : 500 + index,
          }));
          let stackEpoch = 0;

          const buildStackFields = (specs: readonly SimPr[]) => {
            const prs = specs.map(toPrSummary);
            const memberships = toMemberships(specs);
            const heldSet = new Set(
              memberships.filter((member) => member.heldBy).map((member) => `${member.repository}#${member.number}`),
            );
            const lead = selectLeadPullRequest(prs, (pr) => heldSet.has(stackPrIdentity(pr)));
            return {
              stackMemberships: memberships,
              stackLeadPrKey: lead ? buildPullRequestStatusKey(lead) : undefined,
            };
          };

          let row: NavigationThreadSummary = {
            id: "thread-1",
            source: "codex",
            title: "Stack thread",
            titleSource: "explicit",
            inbox: { inInbox: false },
            linkedDirectories: [],
            prs: ownerSpecs.map(toPrSummary),
            ...buildStackFields(ownerSpecs),
          };

          const checkInvariants = () => {
            const prs = row.prs ?? [];
            const heldKeys = collectHeldStackPrKeys(row);
            const lead = resolveThreadLeadPr(row, heldKeys);
            const openPrs = prs.filter((pr) => resolveLifecycleState(pr) === "open");
            if (openPrs.length > 0) {
              expect(lead).toBeDefined();
              expect(resolveLifecycleState(lead!)).toBe("open");
              const signal = selectSignalPullRequests(
                prs,
                heldKeys
                  ? (pr) => resolveLifecycleState(pr) === "open" && heldKeys.has(stackPrIdentity(pr))
                  : undefined,
              );
              expect(signal.every((pr) => resolveLifecycleState(pr) === "open")).toBe(true);
            } else if (prs.length > 0) {
              expect(lead).toBeDefined();
            } else {
              expect(lead).toBeUndefined();
            }
          };

          const scheduleStackRefresh = () => {
            const epoch = ++stackEpoch;
            const snapshot = ownerSpecs.map((spec) => ({ ...spec }));
            void scheduler.schedule(Promise.resolve()).then(() => {
              // Drop superseded stack projections as the owner's epoch fencing does.
              if (epoch !== stackEpoch) return;
              row = { ...row, ...buildStackFields(snapshot) };
              checkInvariants();
            });
          };

          checkInvariants();

          for (const op of ops) {
            clock += 10;
            if (op.kind === "attachOpen") {
              ownerSpecs = [
                ...ownerSpecs,
                { number: nextNumber++, lifecycle: "open", held: op.held, createdAt: clock, checks: "passing" },
              ];
              row = { ...row, prs: ownerSpecs.map(toPrSummary) };
              scheduleStackRefresh();
            } else if (ownerSpecs.length > 0) {
              const targetIndex = op.pick % ownerSpecs.length;
              const target = ownerSpecs[targetIndex]!;
              if (op.kind === "merge" && target.lifecycle === "open") {
                const updated: SimPr = { ...target, lifecycle: "merged", held: false, finishedAt: clock };
                ownerSpecs = ownerSpecs.with(targetIndex, updated);
                // Live pullRequest/status/updated arrives immediately, before stack refresh.
                row = {
                  ...row,
                  prs: (row.prs ?? []).map((pr) => (pr.number === target.number ? toPrSummary(updated) : pr)),
                };
                scheduleStackRefresh();
              } else if (op.kind === "close" && target.lifecycle === "open") {
                const updated: SimPr = { ...target, lifecycle: "closed", held: false, finishedAt: clock };
                ownerSpecs = ownerSpecs.with(targetIndex, updated);
                row = {
                  ...row,
                  prs: (row.prs ?? []).map((pr) => (pr.number === target.number ? toPrSummary(updated) : pr)),
                };
                scheduleStackRefresh();
              } else if (op.kind === "toggleHold" && target.lifecycle === "open") {
                ownerSpecs = ownerSpecs.with(targetIndex, { ...target, held: !target.held });
                scheduleStackRefresh();
              } else if (op.kind === "detach") {
                ownerSpecs = ownerSpecs.filter((_, index) => index !== targetIndex);
                row = { ...row, prs: ownerSpecs.map(toPrSummary) };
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

          // After all async stack refreshes settle, renderer lead matches the owner oracle.
          const ownerPrs = ownerSpecs.map(toPrSummary);
          const ownerHeld = new Set(ownerSpecs.filter((spec) => spec.lifecycle === "open" && spec.held).map((spec) => spec.number));
          const expectedLead = selectLeadPullRequest(ownerPrs, (pr) => ownerHeld.has(pr.number));
          expect(resolveThreadLeadPr(row)?.number).toBe(expectedLead?.number);
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("recovers immediately when a live merge turns the owner's stackLeadPrKey terminal while held open PRs remain", () => {
    const prs: PrSummary[] = [
      {
        provider: "github.com", org: "example", repo: "ledger", number: 10,
        url: "https://github.com/example/ledger/pull/10",
        state: "merged", lifecycleState: "merged", createdAt: 100, mergedAt: 500,
      },
      {
        provider: "github.com", org: "example", repo: "ledger", number: 11,
        url: "https://github.com/example/ledger/pull/11",
        state: "failing", lifecycleState: "open", createdAt: 101,
      },
    ];
    const row: NavigationThreadSummary = {
      id: "thread-1", source: "codex", title: "Stack thread", titleSource: "explicit",
      inbox: { inInbox: false }, linkedDirectories: [], prs,
      // Stale owner lead pointing to #10 before stack re-projection arrives.
      stackLeadPrKey: buildPullRequestStatusKey(prs[0]!),
      stackMemberships: [{
        key: "stack-1", name: "stack-1", inferred: false, position: 2, count: 2,
        repository: "github.com:example/ledger", number: 11, trunk: "main", health: "held",
        heldBy: { branch: "base", number: 10, reason: "CI running" },
      }],
    };
    expect(resolveThreadLeadPr(row)?.number).toBe(11);
  });
});

describe("PR row scaling probes", () => {
  it("computes repo prefixes in linear O(N) work across N same-repo PRs on a directory-less thread", () => {
    const measure = (count: number) => {
      let propReads = 0;
      const prs: PrSummary[] = Array.from({ length: count }, (_, index) => {
        const base: PrSummary = {
          provider: "github.com", org: "acme", repo: "orbit", number: index + 1,
          url: `https://github.com/acme/orbit/pull/${index + 1}`, state: "passing", lifecycleState: "open",
        };
        return new Proxy(base, {
          get(target, prop, receiver) {
            if (prop === "org" || prop === "repo") propReads += 1;
            return Reflect.get(target, prop, receiver);
          },
        });
      });
      const thread: NavigationThreadSummary = {
        id: "t", source: "codex", title: "No repo thread", titleSource: "explicit",
        inbox: { inInbox: false }, linkedDirectories: [], prs,
      };
      const matches = createRepoPrefixMatcher(thread, prs);
      const flags = prs.map(matches);
      expect(flags.every((flag) => flag === false)).toBe(true);
      // Differential check against single-PR needsRepoPrefix.
      expect(matches(prs[0]!)).toBe(needsRepoPrefix(thread, prs[0]!, prs));
      return propReads;
    };

    const r20 = measure(20);
    const r40 = measure(40);
    const r80 = measure(80);
    // Linear growth: doubling N roughly doubles reads (<= 2.2x), never ~4x.
    expect(r40 / r20).toBeLessThanOrEqual(2.2);
    expect(r80 / r40).toBeLessThanOrEqual(2.2);
  });

  it("resolves held PR URLs and lead PR in O(P + M) membership scans instead of O(P * M)", () => {
    const measure = (size: number) => {
      let membershipReads = 0;
      const prs: PrSummary[] = Array.from({ length: size }, (_, index) => ({
        provider: "github.com", org: "acme", repo: "orbit", number: index + 1,
        url: `https://github.com/acme/orbit/pull/${index + 1}`,
        state: "passing", lifecycleState: "open", createdAt: index + 1,
      }));
      const rawMemberships: CompactStackMembership[] = prs.map((pr, index) => ({
        key: "s", name: "s", inferred: false, position: index + 1, count: size,
        repository: "github.com:acme/orbit", number: pr.number, trunk: "main",
        health: index > 0 ? "held" : "in_sync",
        ...(index > 0 ? { heldBy: { branch: "base", number: 1, reason: "CI running" as const } } : {}),
      }));
      const trackedMemberships = new Proxy(rawMemberships, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) membershipReads += 1;
          return Reflect.get(target, prop, receiver);
        },
      });
      const thread: NavigationThreadSummary = {
        id: "t", source: "codex", title: "Large stack", titleSource: "explicit",
        inbox: { inInbox: false }, linkedDirectories: [], prs,
        stackMemberships: trackedMemberships,
      };
      const heldKeys = collectHeldStackPrKeys(thread);
      const heldUrls = heldKeys
        ? prs.filter((pr) => resolveLifecycleState(pr) === "open" && heldKeys.has(stackPrIdentity(pr))).map((pr) => pr.url)
        : [];
      const lead = resolveThreadLeadPr(thread, heldKeys);
      expect(heldUrls).toHaveLength(size - 1);
      expect(lead?.number).toBe(1);
      return membershipReads;
    };

    const m16 = measure(16);
    const m32 = measure(32);
    const m64 = measure(64);
    expect(m16).toBeLessThanOrEqual(32);
    expect(m32 / m16).toBeLessThanOrEqual(2.2);
    expect(m64 / m32).toBeLessThanOrEqual(2.2);
  });
});
