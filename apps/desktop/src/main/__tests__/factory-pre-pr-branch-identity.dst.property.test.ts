import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  type FactoryLocalItem,
  type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import { collectFactoryLocalItems, type FactoryLocalItemsPorts } from "../factory/factory-local-threads";
import {
  factoryHandbackEnrollmentDigest,
  reconcileActivePublicationHandbacks,
} from "../factory/factory-publication-handback";
import { guardFactoryLaunchCreatePullRequest } from "../factory-launch-ingress";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const PROJECT_KEY = "directory:/src/project";
const WORKTREE = "/worktrees/agy/project";
const BASE_OID = "1".repeat(40);
const REPOSITORY = { provider: "github", host: "github.com", owner: "example", repo: "project" } as const;
const CANONICAL_KEY = "github.com/example/project";

type CheckoutState = {
  kind: "branch" | "detached" | "unborn" | "broken";
  branch: string;
  headOid: string;
  dirty: boolean;
  ahead: number;
  behind: number;
};

type SummaryDrift = {
  observedGitBranch?: string;
  gitBranch?: string;
  dirGitBranch?: string;
  cachedDirty: number;
  cachedAhead: number;
  cachedHeadOid?: string;
};

function makeFakeGit(getState: () => CheckoutState) {
  return async (_cwd: string, args: string[]) => {
    const s = getState();
    if (s.kind === "broken") throw new Error("git failed");
    if (args.includes("status")) {
      const dirtyRow = s.dirty ? "1 .M N... 100644 100644 100644 a a file.ts\0" : "";
      if (s.kind === "unborn") {
        return `# branch.oid (initial)\0# branch.head ${s.branch}\0${dirtyRow}`;
      }
      const headLine = s.kind === "detached" ? "# branch.head (detached)" : `# branch.head ${s.branch}`;
      return `# branch.oid ${s.headOid}\0${headLine}\0${dirtyRow}`;
    }
    if (args[0] === "rev-parse") return BASE_OID;
    if (args[0] === "rev-list") return `${s.behind}\t${s.ahead}`;
    return "";
  };
}

function makeSummaryThread(drift: SummaryDrift, id = "agy-1"): NavigationThreadSummary {
  return {
    id,
    source: "acp:antigravity",
    title: "ACP branch identity thread",
    titleSource: "explicit",
    projectKey: WORKTREE,
    updatedAt: 100,
    threadStatus: "idle",
    inbox: { inInbox: false },
    ...(drift.observedGitBranch !== undefined ? { observedGitBranch: drift.observedGitBranch } : {}),
    ...(drift.gitBranch !== undefined ? { gitBranch: drift.gitBranch } : {}),
    linkedDirectories: [{
      id: "/src/project",
      kind: "worktree",
      label: "project",
      path: "/src/project",
      worktreePath: WORKTREE,
      ...(drift.dirGitBranch !== undefined ? { gitBranch: drift.dirGitBranch } : {}),
    }],
    gitWorkingState: {
      dirtyFiles: drift.cachedDirty,
      dirtyAdditions: 0,
      dirtyDeletions: 0,
      untrackedFiles: 0,
      unpushedCommits: drift.cachedAhead,
      baseBranch: "main",
      baseTipCommit: BASE_OID,
      ...(drift.cachedHeadOid ? { headCommit: drift.cachedHeadOid } : {}),
      baseAheadCommitCount: drift.cachedAhead,
      baseBehindCommitCount: 0,
      isBehindBase: false,
    },
  };
}

describe("pre-PR local branch identity MBT, DST, and scaling invariants", () => {
  it("resolves ground-truth local Git branch, detachment, head, and cleanliness regardless of absent/stale ACP summaries or PR input", async () => {
    const branchArb = fc.constantFrom("feat/alpha", "feat/beta", "main");
    const headArb = fc.constantFrom("a".repeat(40), "b".repeat(40), "c".repeat(40));
    const optBranchArb = fc.option(fc.constantFrom("feat/alpha", "feat/beta", "feat/stale", "HEAD", "main"), { nil: undefined });

    const checkoutArb: fc.Arbitrary<CheckoutState> = fc.record({
      kind: fc.constantFrom("branch", "detached", "unborn", "broken"),
      branch: branchArb,
      headOid: headArb,
      dirty: fc.boolean(),
      ahead: fc.constantFrom(0, 1, 7),
      behind: fc.constantFrom(0, 9),
    });
    const driftArb: fc.Arbitrary<SummaryDrift> = fc.record({
      observedGitBranch: optBranchArb,
      gitBranch: optBranchArb,
      dirGitBranch: optBranchArb,
      cachedDirty: fc.constantFrom(0, 3),
      cachedAhead: fc.constantFrom(0, 5),
      cachedHeadOid: fc.option(fc.constantFrom("9".repeat(40), "a".repeat(40)), { nil: undefined }),
    });
    const prHeadInputArb = fc.constantFrom("feat/alpha", "feat/beta", "feat/stale", "main", "HEAD");

    await fc.assert(
      fc.asyncProperty(checkoutArb, driftArb, prHeadInputArb, async (checkout, drift, prHeadInput) => {
        const fixture = automaticFixture("ask", PROJECT_KEY);
        const threadRef = buildThreadUrl({ backend: "acp:antigravity", threadId: "agy-1" });
        const config = {
          tracking: { [PROJECT_KEY]: true },
          projectPolicies: { [PROJECT_KEY]: { autopilotMode: "semi_auto" as const } },
          workflowLibrary: fixture.library,
        };
        const ports: FactoryLocalItemsPorts = {
          listThreads: () => [makeSummaryThread(drift)],
          hasActiveTurn: () => false,
          isLiveReviewRunning: () => false,
          iterateThreadReviews: () => [],
          readWorkflowRun: () => undefined,
          readDeliveryBaseBranch: () => "main",
          readDeliveryRemoteName: () => "origin",
          readWorkflowLibrary: () => fixture.library,
          readProjectAutopilotMode: () => "semi_auto",
          projectLabel: () => "project",
          git: makeFakeGit(() => checkout),
          now: () => 100,
        };

        const items = await collectFactoryLocalItems(ports, [PROJECT_KEY]);
        const isCleanZeroAhead = (checkout.kind === "branch" || checkout.kind === "detached")
          && !checkout.dirty
          && checkout.ahead === 0;
        if (isCleanZeroAhead) {
          expect(items).toHaveLength(0);
          return;
        }
        expect(items).toHaveLength(1);
        const item = items[0]!;

        // Ground-truth oracle assertions: NEVER trust stale/absent ACP summary fields.
        if (checkout.kind === "branch") {
          expect(item.branch).toBe(checkout.branch);
          expect(item.detached).toBe(false);
          expect(item.headOid).toBe(checkout.headOid);
          expect(item.git.dirtyFiles + item.git.untrackedFiles > 0).toBe(checkout.dirty);
        } else if (checkout.kind === "detached") {
          expect(item.branch).toBeUndefined();
          expect(item.detached).toBe(true);
          expect(item.headOid).toBe(checkout.headOid);
          expect(item.git.dirtyFiles + item.git.untrackedFiles > 0).toBe(checkout.dirty);
        } else {
          // unborn or broken checkout must fail closed: no branch, detached=true, no headOid.
          expect(item.branch).toBeUndefined();
          expect(item.detached).toBe(true);
          expect(item.headOid).toBeUndefined();
        }

        // Ingress must NEVER trust PR input `head` when real checkout is detached, dirty, on base, or on another branch.
        const shouldAdmitOffer =
          checkout.kind === "branch"
          && !checkout.dirty
          && checkout.branch !== "main"
          && prHeadInput === checkout.branch;
        const ingressCall = guardFactoryLaunchCreatePullRequest(
          config,
          { repository: REPOSITORY, head: prHeadInput, backend: "acp:antigravity", threadId: "agy-1" },
          async () => CANONICAL_KEY,
          async () => items,
          { base: "main" },
        );
        if (shouldAdmitOffer) {
          await expect(ingressCall).resolves.toMatchObject({ branch: checkout.branch, headOid: checkout.headOid, threadRef });
        } else {
          await expect(ingressCall).rejects.toMatchObject({ code: "forbidden" });
        }
      }),
      { numRuns: dstRunCount(25) },
    );
  });

  it("DST: preserves handback and branch-identity fences across arbitrary async interleavings of branch move, detach, and reconcile", async () => {
    type Op =
      | { kind: "move_head"; headOid: string }
      | { kind: "detach" }
      | { kind: "switch_branch"; branch: string }
      | { kind: "dirty"; dirty: boolean }
      | { kind: "reconcile" }
      | { kind: "try_create"; head: string };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ kind: fc.constant("move_head" as const), headOid: fc.constantFrom("b".repeat(40), "c".repeat(40)) }),
      fc.constant({ kind: "detach" as const }),
      fc.record({ kind: fc.constant("switch_branch" as const), branch: fc.constantFrom("feat/alpha", "feat/other") }),
      fc.record({ kind: fc.constant("dirty" as const), dirty: fc.boolean() }),
      fc.constant({ kind: "reconcile" as const }),
      fc.record({ kind: fc.constant("try_create" as const), head: fc.constantFrom("feat/alpha", "feat/other") }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 3, maxLength: 10, size: "max" }),
        async (scheduler, ops) => {
          const clock = createSimulatedClock(1_790_000_000_000);
          const fixture = automaticFixture("ask", PROJECT_KEY);
          const backend = "acp:antigravity" as const;
          const threadId = "agy-dst";
          const threadRef = buildThreadUrl({ backend, threadId });
          fixture.setup.eligibleThreadRefs = [threadRef];
          const config = {
            tracking: { [PROJECT_KEY]: true },
            projectPolicies: { [PROJECT_KEY]: { autopilotMode: "semi_auto" as const } },
            workflowLibrary: fixture.library,
          };

          const checkout: CheckoutState = {
            kind: "branch",
            branch: "feat/alpha",
            headOid: "a".repeat(40),
            dirty: false,
            ahead: 3,
            behind: 1,
          };
          const initialHead = checkout.headOid;
          const initialBranch = checkout.branch;

          const readItems = (): Promise<FactoryLocalItem[]> =>
            collectFactoryLocalItems({
              listThreads: () => [makeSummaryThread({ cachedDirty: 0, cachedAhead: 0 }, threadId)],
              hasActiveTurn: () => false,
              isLiveReviewRunning: () => false,
              iterateThreadReviews: () => [],
              readWorkflowRun: () => fixture.ports.store.get(backend, threadId),
              readDeliveryBaseBranch: () => "main",
              readDeliveryRemoteName: () => "origin",
              readWorkflowLibrary: () => fixture.library,
              readProjectAutopilotMode: () => "semi_auto",
              projectLabel: () => "project",
              git: (cwd, args) => scheduler.schedule(Promise.resolve().then(() => makeFakeGit(() => checkout)(cwd, args))),
              now: () => clock.now(),
            }, [PROJECT_KEY]);

          // Confirm handback on clean initial branch (feat/alpha @ aaaa...).
          const initialItem = (await drainAndResolve(scheduler, readItems()))[0]!;
          expect(initialItem.branch).toBe(initialBranch);
          expect(initialItem.headOid).toBe(initialHead);
          const seededRun: FactoryWorkflowRun = {
            backend,
            threadId,
            workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
            done: [],
            resumedGates: [],
            updatedAt: clock.now(),
            handback: {
              id: "hb-1",
              state: "active",
              projectKey: PROJECT_KEY,
              backend,
              threadId,
              threadRef,
              worktreePath: WORKTREE,
              branch: initialBranch,
              headOid: initialHead,
              baseBranch: "main",
              baseOid: BASE_OID,
              policyKey: initialItem.policyKey!,
              enrollment: factoryHandbackEnrollmentDigest(PROJECT_KEY, config, threadRef),
              blocking: { source: "denied", stepId: "investigate", stepLabel: "Investigate", reason: "Blocked", headOid: initialHead, recoverable: true },
              steps: [],
              confirmedAt: clock.now(),
            },
          };
          fixture.ports.store.compareAndSet(undefined, seededRun);

          const createResults: Array<{ admitted: boolean; snapshot: CheckoutState; requestedHead: string }> = [];
          let everDrifted = false;
          let everEnded = false;
          let done = false;
          const driver = (async () => {
            for (const op of ops) {
              clock.advance(5);
              if (op.kind === "move_head") {
                checkout.headOid = op.headOid;
                if (checkout.headOid !== initialHead) everDrifted = true;
              } else if (op.kind === "detach") {
                checkout.kind = "detached";
                everDrifted = true;
              } else if (op.kind === "switch_branch") {
                checkout.kind = "branch";
                checkout.branch = op.branch;
                if (checkout.branch !== initialBranch) everDrifted = true;
              } else if (op.kind === "dirty") {
                checkout.dirty = op.dirty;
              } else if (op.kind === "reconcile") {
                await reconcileActivePublicationHandbacks({
                  store: {
                    ...fixture.ports.store,
                    listWithHandback: () => {
                      const r = fixture.ports.store.get(backend, threadId);
                      return r?.handback ? [r] : [];
                    },
                  },
                  readConfig: () => config,
                  readCheckout: async () => {
                    const current = (await readItems())[0];
                    if (!current) return undefined;
                    return {
                      worktreePath: current.worktreePath,
                      branch: current.branch,
                      detached: current.detached,
                      headOid: current.headOid,
                      baseBranch: current.baseBranch,
                      policyKey: current.policyKey,
                    };
                  },
                  now: () => clock.now(),
                });
                const stateAfter = fixture.ports.store.get(backend, threadId)?.handback?.state;
                if (everEnded) expect(stateAfter).toBe("ended");
                if (stateAfter === "ended") everEnded = true;
              } else {
                const snap = { ...checkout };
                try {
                  const admitted = await guardFactoryLaunchCreatePullRequest(
                    config,
                    { repository: REPOSITORY, head: op.head, backend, threadId },
                    async () => CANONICAL_KEY,
                    readItems,
                    { base: "main" },
                  );
                  createResults.push({ admitted: Boolean(admitted), snapshot: snap, requestedHead: op.head });
                } catch {
                  createResults.push({ admitted: false, snapshot: snap, requestedHead: op.head });
                }
              }
            }
            done = true;
          })();

          await drainSchedulerUntil(scheduler, () => done);
          await driver;

          // Universal DST invariant: any admitted create MUST have matched a clean, attached branch with requestedHead === branch.
          for (const outcome of createResults) {
            if (!outcome.admitted) continue;
            expect(outcome.snapshot.kind).toBe("branch");
            expect(outcome.snapshot.dirty).toBe(false);
            expect(outcome.requestedHead).toBe(outcome.snapshot.branch);
          }

          // After a final reconcile, if live checkout drifted from the handback (detached, branch changed, or head moved),
          // the handback MUST NOT remain active.
          const finalDone = { value: false };
          const reconcilePromise = reconcileActivePublicationHandbacks({
            store: {
              ...fixture.ports.store,
              listWithHandback: () => {
                const r = fixture.ports.store.get(backend, threadId);
                return r?.handback ? [r] : [];
              },
            },
            readConfig: () => config,
            readCheckout: async () => {
              const current = (await readItems())[0];
              if (!current) return undefined;
              return {
                worktreePath: current.worktreePath,
                branch: current.branch,
                detached: current.detached,
                headOid: current.headOid,
                baseBranch: current.baseBranch,
                policyKey: current.policyKey,
              };
            },
            now: () => clock.now(),
          }).finally(() => { finalDone.value = true; });
          await drainSchedulerUntil(scheduler, () => finalDone.value);
          await reconcilePromise;

          const driftedNow = checkout.kind !== "branch" || checkout.branch !== initialBranch || checkout.headOid !== initialHead;
          const handbackState = fixture.ports.store.get(backend, threadId)?.handback?.state;
          if (driftedNow || everEnded) {
            expect(handbackState).toBe("ended");
          } else if (!everDrifted) {
            expect(handbackState).toBe("active");
          }
        },
      ),
      { numRuns: dstRunCount(10) },
    );
  });

  it("scaling: Git checkout and base reads scale strictly O(unique local worktrees), invariant to shared-path fanout and remote peers", async () => {
    for (const uniqueWorktrees of [4, 8, 16]) {
      for (const threadsPerWorktree of [1, 2, 4]) {
        const statusCalls: string[] = [];
        const revParseCalls: string[] = [];
        const revListCalls: string[] = [];
        const git = vi.fn(async (cwd: string, args: string[]) => {
          if (args.includes("status")) {
            statusCalls.push(cwd);
            const idx = Number(cwd.match(/wt-(\d+)/)?.[1] ?? 0);
            return `# branch.oid ${String(idx).padStart(40, "a")}\0# branch.head feat/wt-${idx}\0`;
          }
          if (args[0] === "rev-parse") {
            revParseCalls.push(cwd);
            return BASE_OID;
          }
          if (args[0] === "rev-list") {
            revListCalls.push(cwd);
            return "2\t3";
          }
          return "";
        });

        const threads: NavigationThreadSummary[] = [];
        for (let w = 0; w < uniqueWorktrees; w += 1) {
          for (let k = 0; k < threadsPerWorktree; k += 1) {
            const wt = k % 2 === 0 ? `/worktrees/wt-${w}` : `/worktrees/wt-${w}/`;
            threads.push({
              id: `local-${w}-${k}`,
              source: "acp:antigravity",
              title: `Local ${w}-${k}`,
              titleSource: "explicit",
              projectKey: wt,
              updatedAt: 100,
              threadStatus: "idle",
              inbox: { inInbox: false },
              linkedDirectories: [{
                id: "/src/project",
                kind: "worktree",
                label: "project",
                path: "/src/project",
                worktreePath: wt,
              }],
            });
          }
        }
        // Add remote peers that must NEVER trigger local Git reads.
        for (let r = 0; r < uniqueWorktrees; r += 1) {
          threads.push({
            id: `remote-${r}`,
            source: "acp:antigravity",
            title: `Remote ${r}`,
            titleSource: "explicit",
            projectKey: PROJECT_KEY,
            updatedAt: 100,
            threadStatus: "idle",
            inbox: { inInbox: false },
            linkedDirectories: [{
              id: "/src/project",
              kind: "worktree",
              label: "project",
              path: "/src/project",
              worktreePath: `/remote/wt-${r}`,
              gitBranch: `feat/remote-${r}`,
            }],
            gitWorkingState: {
              dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1,
              baseBranch: "main", baseTipCommit: BASE_OID, baseAheadCommitCount: 1, baseBehindCommitCount: 0,
            },
            federation: {
              ref: { target: { scope: "remote", instanceId: "peer-m4" }, backend: "acp:antigravity", threadId: `remote-${r}` },
              instanceLabel: "M4 Mini",
              peerStatus: "connected",
            },
          });
        }

        const fixture = automaticFixture("ask", PROJECT_KEY);
        const items = await collectFactoryLocalItems({
          listThreads: () => threads,
          hasActiveTurn: () => false,
          isLiveReviewRunning: () => false,
          iterateThreadReviews: () => [],
          readWorkflowRun: () => undefined,
          readDeliveryBaseBranch: () => "main",
          readDeliveryRemoteName: () => "origin",
          readWorkflowLibrary: () => fixture.library,
          readProjectAutopilotMode: () => "semi_auto",
          projectLabel: () => "project",
          git,
          now: () => 100,
        }, [PROJECT_KEY]);

        expect(items).toHaveLength(uniqueWorktrees * threadsPerWorktree + uniqueWorktrees);
        expect(statusCalls).toHaveLength(uniqueWorktrees);
        expect(revParseCalls).toHaveLength(uniqueWorktrees);
        expect(revListCalls).toHaveLength(uniqueWorktrees);
        expect(statusCalls.some((p) => p.includes("/remote/"))).toBe(false);
      }
    }
  });
});

async function drainAndResolve<T>(scheduler: fc.Scheduler, promise: Promise<T>): Promise<T> {
  let settled = false;
  let value!: T;
  let error: unknown;
  let hasError = false;
  promise.then(
    (v) => { value = v; settled = true; },
    (e) => { error = e; hasError = true; settled = true; },
  );
  await drainSchedulerUntil(scheduler, () => settled);
  if (hasError) throw error;
  return value;
}
