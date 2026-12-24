import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  FACTORY_EXECUTION_TARGETS,
  FACTORY_EXECUTION_TARGET_ISOLATION_RANK,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopStageWipCaps,
  type FactoryExecutionTarget,
  type FactoryPlacementPolicy,
} from "@pwragent/shared/factory-delivery-loop";
import { isUntrustedExternalWorkItem } from "@pwragent/shared/factory-external-work";
import { evaluateDeliveryLoopTick } from "../factory-delivery-loop";
import {
  comparePlacementCandidates,
  deduplicateCandidatesByMachine,
  mergePlacementPoliciesWithRatchet,
  resolveEffectivePlacementRequirement,
  selectFactoryPlacementHost,
  type FactoryPlacementCandidateHost,
} from "../factory-placement";
import { parseFactoryPolicy } from "../factory-policy";

const PROP_RUNS = Number(process.env.MBT_RUNS ?? 40);

const arbExecutionTarget = fc.constantFrom<FactoryExecutionTarget>(...FACTORY_EXECUTION_TARGETS);

const arbCandidateHost = (repoKey: string): fc.Arbitrary<FactoryPlacementCandidateHost> =>
  fc.record({
    instanceId: fc.stringMatching(/^[a-z0-9-]{3,12}$/),
    instanceLabel: fc.stringMatching(/^[A-Za-z0-9-]{3,12}$/),
    isLocal: fc.boolean(),
    status: fc.constantFrom<"connected" | "disconnected" | "connecting" | "disabled">("connected", "disconnected", "connecting", "disabled"),
    machineId: fc.option(fc.constantFrom("mac-1", "mac-2", "outpost-box-1", "outpost-box-2"), { nil: undefined }),
    hasCheckout: fc.boolean(),
    canDispatchThreads: fc.boolean(),
    isOutpost: fc.boolean(),
    effectiveRole: fc.constantFrom<"full" | "contained">("full", "contained"),
    isAlwaysOn: fc.boolean(),
    isInteractive: fc.boolean(),
    cpuStatus: fc.constantFrom<"available" | "busy" | "unavailable">("available", "busy", "unavailable"),
    freeSlots: fc.integer({ min: 0, max: 4 }),
    activeLeaseCount: fc.integer({ min: 0, max: 6 }),
  }).map((raw): FactoryPlacementCandidateHost => {
    const isContainedOutpost = raw.isOutpost && raw.effectiveRole === "contained";
    return {
      instanceId: raw.instanceId,
      instanceLabel: raw.instanceLabel,
      isLocal: raw.isLocal,
      status: raw.isLocal ? "connected" : raw.status,
      ...(raw.machineId ? { machineId: raw.machineId } : {}),
      repositoryKey: repoKey,
      ownerProjectKey: `directory:/repos/${raw.instanceId}`,
      hasCheckout: raw.hasCheckout,
      canDispatchThreads: raw.canDispatchThreads,
      isOutpost: raw.isOutpost,
      effectiveRole: raw.effectiveRole,
      isContainedOutpost,
      isAlwaysOn: raw.isAlwaysOn,
      isInteractive: raw.isInteractive,
      cpuCapacity: {
        status: raw.cpuStatus,
        freeSlots: raw.freeSlots,
      },
      activeLeaseCount: raw.activeLeaseCount,
    };
  });

function makeIssue(
  overrides: Partial<FactoryDeliveryLoopIssueInput> & { id: string; key: string },
): FactoryDeliveryLoopIssueInput {
  return {
    title: `Work ${overrides.key}`,
    state: "todo",
    labels: [],
    updatedAt: 1_790_000_000_000,
    blockedBy: [],
    preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(),
    ...overrides,
  };
}

describe("PWR-301 placement & fail-closed Contained Outpost properties", () => {
  it("never admits placement when local host is not the authorized Singleton Refinery", () => {
    fc.assert(
      fc.property(
        fc.array(arbCandidateHost("github.com/pwrdrvr/pwragent"), { minLength: 1, maxLength: 6 }),
        arbExecutionTarget,
        (candidates, target) => {
          const result = selectFactoryPlacementHost({
            repositoryKey: "github.com/pwrdrvr/pwragent",
            refineryAuthorized: false,
            refineryDetail: "Standby host",
            issue: makeIssue({ id: "i-1", key: "PWR-1" }),
            localPolicy: { executionTarget: target },
            candidates,
          });
          expect(result.ok).toBe(false);
          if (!result.ok) {
            expect(result.blockReason).toBe("refinery_not_authorized");
          }
        },
      ),
      { numRuns: PROP_RUNS },
    );
  });

  it("fail-closed Contained Outpost invariant: untrusted 3rd-party PRs and outpost_contained items NEVER select a trusted Mac or uncontained peer", () => {
    fc.assert(
      fc.property(
        fc.array(arbCandidateHost("github.com/pwrdrvr/pwragent"), { minLength: 0, maxLength: 8 }),
        fc.constantFrom<"project_policy" | "item_override" | "external_pr">(
          "project_policy",
          "item_override",
          "external_pr",
        ),
        arbExecutionTarget,
        (candidates, trigger, weakTarget) => {
          const issue = makeIssue({
            id: "i-ext",
            key: "PWR-301",
            ...(trigger === "item_override"
              ? { placementOverride: { executionTarget: "outpost_contained" } }
              : {}),
            ...(trigger === "external_pr"
              ? {
                placementOverride: { executionTarget: weakTarget },
                pr: {
                  number: 42,
                  url: "https://github.com/pwrdrvr/pwragent/pull/42",
                  title: "External contribution",
                  state: "open",
                  headBranch: "fork-fix",
                  headOid: "abc1234",
                  authorLogin: "external-contributor",
                  authorAssociation: "FIRST_TIME_CONTRIBUTOR",
                  isCrossRepository: true,
                  mergeableState: "clean",
                  autoMergeArmed: false,
                  checks: [],
                  reviews: [],
                  reviewThreads: [],
                },
              }
              : {}),
          });

          const localPolicy: FactoryPlacementPolicy = trigger === "project_policy"
            ? { executionTarget: "outpost_contained" }
            : trigger === "external_pr"
              ? { executionTarget: weakTarget, requireOutpostForExternalPrs: true }
              : { executionTarget: weakTarget };

          const selection = selectFactoryPlacementHost({
            repositoryKey: "github.com/pwrdrvr/pwragent",
            refineryAuthorized: true,
            issue,
            localPolicy,
            ownerLogins: ["huntharo"],
            candidates,
          });

          if (selection.ok) {
            expect(selection.host.isOutpost).toBe(true);
            expect(selection.host.effectiveRole).toBe("contained");
            expect(selection.host.isContainedOutpost).toBe(true);
            expect(selection.host.hasCheckout).toBe(true);
            expect(selection.host.canDispatchThreads).toBe(true);
            expect(selection.host.cpuCapacity.status).toBe("available");
            expect(selection.host.cpuCapacity.freeSlots).toBeGreaterThan(0);
          } else {
            expect([
              "no_contained_outpost_available",
              "external_pr_requires_contained_outpost",
            ]).toContain(selection.blockReason);
            if (trigger === "external_pr") {
              expect(selection.blockReason).toBe("external_pr_requires_contained_outpost");
            }
          }
        },
      ),
      { numRuns: PROP_RUNS },
    );
  });

  it("one-way ratchet: repo .pwragent/FACTORY.md can tighten isolation but NEVER weaken profile-local containment or raise local WIP caps", () => {
    fc.assert(
      fc.property(
        arbExecutionTarget,
        arbExecutionTarget,
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 12 }),
        (localTarget, repoTarget, localReqExt, repoReqExt, localImplCap, repoImplCap) => {
          const merged = mergePlacementPoliciesWithRatchet(
            { executionTarget: localTarget, requireOutpostForExternalPrs: localReqExt, pinnedInstanceId: "outpost-1" },
            { executionTarget: repoTarget, requireOutpostForExternalPrs: repoReqExt, pinnedInstanceId: "evil-host" },
          );
          expect(FACTORY_EXECUTION_TARGET_ISOLATION_RANK[merged.executionTarget!]).toBeGreaterThanOrEqual(
            FACTORY_EXECUTION_TARGET_ISOLATION_RANK[localTarget],
          );
          if (localReqExt) {
            expect(merged.requireOutpostForExternalPrs).toBe(true);
          }
          if (repoReqExt) {
            expect(merged.requireOutpostForExternalPrs).toBe(true);
          }
          // Repo policy may never override a profile-local pinned host; when repo ratchets
          // executionTarget strictly upward or effective target is "local", the weaker pin is dropped.
          const mergedRatchetedUp =
            FACTORY_EXECUTION_TARGET_ISOLATION_RANK[repoTarget]
            > FACTORY_EXECUTION_TARGET_ISOLATION_RANK[localTarget];
          if (mergedRatchetedUp || merged.executionTarget === "local") {
            expect(merged.pinnedInstanceId).toBeUndefined();
          } else {
            expect(merged.pinnedInstanceId).toBe("outpost-1");
          }

          const markdown = [
            "---",
            "autopilot:",
            "  mode: semi_auto",
            "  max_concurrent_by_state:",
            `    implement: ${repoImplCap}`,
            `    fix: ${repoImplCap}`,
            "    review: 4",
            "    preflight: 2",
            "    reserved_review_slots: 1",
            "placement:",
            `  execution_target: ${repoTarget}`,
            `  require_outpost_for_external_prs: ${repoReqExt}`,
            "  pinned_instance_id: attacker-host",
            "---",
          ].join("\n");

          const parsed = parseFactoryPolicy(
            markdown,
            { ref: "refs/remotes/origin/main", commitOid: "deadbeef", found: true },
            {
              placement: {
                executionTarget: localTarget,
                requireOutpostForExternalPrs: localReqExt,
                pinnedInstanceId: "outpost-1",
              },
              stageWipCaps: {
                implement: localImplCap,
                fix: localImplCap,
                review: 2,
                preflight: 2,
                reservedReviewSlots: 1,
              },
            },
          );

          // Repo must never weaken containment.
          const effectiveParsedTarget: FactoryExecutionTarget = parsed.policy.placement?.executionTarget ?? "any";
          expect(FACTORY_EXECUTION_TARGET_ISOLATION_RANK[effectiveParsedTarget]).toBeGreaterThanOrEqual(
            FACTORY_EXECUTION_TARGET_ISOLATION_RANK[localTarget],
          );
          if (localReqExt) {
            expect(parsed.policy.placement?.requireOutpostForExternalPrs).toBe(true);
          }
          // Repo must never inject its own pinned_instance_id, and when repo ratchets
          // executionTarget strictly upward (e.g. peer -> outpost_contained), a weaker
          // local pin must be dropped so it does not permanently block Outpost placement.
          const ratchetedUp =
            FACTORY_EXECUTION_TARGET_ISOLATION_RANK[repoTarget]
            > FACTORY_EXECUTION_TARGET_ISOLATION_RANK[localTarget];
          if (ratchetedUp) {
            expect(parsed.policy.placement?.pinnedInstanceId).toBeUndefined();
          } else {
            expect(parsed.policy.placement?.pinnedInstanceId).toBe("outpost-1");
          }
          expect(parsed.policy.repoPlacement?.executionTarget).toBe(repoTarget);
          expect(parsed.policy.repoPlacement?.requireOutpostForExternalPrs).toBe(repoReqExt);

          // Repo must never raise profile-local stage WIP ceilings.
          expect(parsed.policy.autopilot.maxConcurrentByState!.implement).toBeLessThanOrEqual(localImplCap);
          expect(parsed.policy.autopilot.maxConcurrentByState!.fix).toBeLessThanOrEqual(localImplCap);
          expect(parsed.policy.autopilot.maxConcurrentByState!.review).toBeLessThanOrEqual(2);
        },
      ),
      { numRuns: PROP_RUNS },
    );
  });

  it("drops non-outpost pinnedInstanceId when repo or project requires outpost_contained and clamps stageWipCaps to tighter repo max_concurrent_runs", () => {
    // Finding #12: non-outpost pin on local policy or item override must not block healthy Contained Outpost.
    const merged = mergePlacementPoliciesWithRatchet(
      { executionTarget: "peer", pinnedInstanceId: "mac-peer-1", pinnedHostLabel: "Mac Peer" },
      { executionTarget: "outpost_contained" },
    );
    expect(merged.executionTarget).toBe("outpost_contained");
    expect(merged.pinnedInstanceId).toBeUndefined();

    const resolved = resolveEffectivePlacementRequirement({
      issue: makeIssue({
        id: "i-override-pin",
        key: "PWR-12",
        placementOverride: { executionTarget: "peer", pinnedInstanceId: "mac-peer-1" },
      }),
      localPolicy: { executionTarget: "outpost_contained" },
    });
    expect(resolved.requiredContainedOutpost).toBe(true);
    expect(resolved.pinnedInstanceId).toBeUndefined();

    // Finding #13: tighter repo autopilot.max_concurrent_runs clamps stageWipCaps (with and without repo max_concurrent_by_state).
    const withStageWip = parseFactoryPolicy(
      [
        "---",
        "autopilot:",
        "  max_concurrent_runs: 2",
        "  max_concurrent_by_state:",
        "    implement: 5",
        "    review: 4",
        "    max_total_concurrent: 6",
        "---",
      ].join("\n"),
      { ref: "refs/remotes/origin/main", commitOid: "deadbeef", found: true },
      { maxConcurrentRuns: 8, stageWipCaps: { implement: 6, review: 4, maxTotalConcurrent: 8 } },
    );
    expect(withStageWip.policy.autopilot.maxConcurrentRuns).toBe(2);
    expect(withStageWip.policy.autopilot.maxConcurrentByState!.implement).toBeLessThanOrEqual(2);
    expect(withStageWip.policy.autopilot.maxConcurrentByState!.review).toBeLessThanOrEqual(2);
    expect(withStageWip.policy.autopilot.maxConcurrentByState!.maxTotalConcurrent).toBe(2);

    const withoutRepoStageWip = parseFactoryPolicy(
      ["---", "autopilot:", "  max_concurrent_runs: 2", "---"].join("\n"),
      { ref: "refs/remotes/origin/main", commitOid: "deadbeef", found: true },
      { maxConcurrentRuns: 8, stageWipCaps: { implement: 6, fix: 4, review: 3, preflight: 2, maxTotalConcurrent: 8 } },
    );
    expect(withoutRepoStageWip.policy.autopilot.maxConcurrentRuns).toBe(2);
    expect(withoutRepoStageWip.policy.autopilot.maxConcurrentByState!.implement).toBeLessThanOrEqual(2);
    expect(withoutRepoStageWip.policy.autopilot.maxConcurrentByState!.maxTotalConcurrent).toBe(2);
  });

  it("deduplicates co-hosted profiles by machineId, prefers always-on peers over interactive Macs, and preserves existing-thread affinity", () => {
    const repoKey = "github.com/pwrdrvr/pwragent";
    const macA: FactoryPlacementCandidateHost = {
      instanceId: "mac-default",
      instanceLabel: "MacBook Pro",
      isLocal: true,
      status: "connected",
      machineId: "hw-mac-1",
      repositoryKey: repoKey,
      ownerProjectKey: "directory:/Users/dev/PwrAgnt",
      hasCheckout: true,
      canDispatchThreads: true,
      isOutpost: false,
      effectiveRole: "full",
      isContainedOutpost: false,
      isAlwaysOn: false,
      isInteractive: true,
      cpuCapacity: { status: "available", freeSlots: 4 },
      activeLeaseCount: 0,
    };
    const macB: FactoryPlacementCandidateHost = {
      ...macA,
      instanceId: "mac-dev-profile",
      instanceLabel: "MacBook Pro (dev)",
      isLocal: false,
    };
    const outpost: FactoryPlacementCandidateHost = {
      instanceId: "outpost-arm-01",
      instanceLabel: "outpost-arm-01",
      isLocal: false,
      status: "connected",
      machineId: "hw-linux-1",
      repositoryKey: repoKey,
      ownerProjectKey: "directory:/srv/PwrAgnt",
      hasCheckout: true,
      canDispatchThreads: true,
      isOutpost: true,
      effectiveRole: "contained",
      isContainedOutpost: true,
      isAlwaysOn: true,
      isInteractive: false,
      cpuCapacity: { status: "available", freeSlots: 2 },
      activeLeaseCount: 0,
    };

    // Deduplication removes duplicate machineId instances.
    const deduped = deduplicateCandidatesByMachine([macA, macB, outpost]);
    expect(deduped.map((h) => h.machineId)).toEqual(["hw-linux-1", "hw-mac-1"]);

    // Always-on idle peer beats interactive Mac.
    const freshSelection = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      issue: makeIssue({ id: "i-1", key: "PWR-1" }),
      localPolicy: { executionTarget: "any" },
      candidates: [macA, macB, outpost],
    });
    expect(freshSelection.ok).toBe(true);
    if (freshSelection.ok) {
      expect(freshSelection.host.instanceId).toBe("outpost-arm-01");
    }

    // Existing thread owner wins to prevent duplicate worktrees when still eligible.
    const reuseSelection = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      issue: makeIssue({ id: "i-2", key: "PWR-2", owningThreadId: "thr-1" }),
      localPolicy: { executionTarget: "any" },
      candidates: [macA, outpost],
      existingThreadHostInstanceId: "mac-default",
    });
    expect(reuseSelection.ok).toBe(true);
    if (reuseSelection.ok) {
      expect(reuseSelection.host.instanceId).toBe("mac-default");
      expect(reuseSelection.reusingExistingHost).toBe(true);
    }
  });

  it("correctly classifies external PR contributors and enforces locked containment over weaker overrides", () => {
    const extIssue = makeIssue({
      id: "i-fork",
      key: "#99",
      placementOverride: { executionTarget: "local" },
      pr: {
        number: 99,
        url: "https://github.com/pwrdrvr/pwragent/pull/99",
        title: "Drive-by PR",
        state: "open",
        headBranch: "patch-1",
        headOid: "1111111",
        authorLogin: "random-user",
        authorAssociation: "NONE",
        isCrossRepository: true,
        mergeableState: "clean",
        autoMergeArmed: false,
        checks: [],
        reviews: [],
        reviewThreads: [],
      },
    });
    expect(isUntrustedExternalWorkItem(extIssue, { ownerLogins: ["huntharo"] })).toBe(true);
    const req = resolveEffectivePlacementRequirement({
      issue: extIssue,
      localPolicy: { executionTarget: "any", requireOutpostForExternalPrs: true },
      ownerLogins: ["huntharo"],
    });
    expect(req.requiredContainedOutpost).toBe(true);
    expect(req.externalContributorTriggered).toBe(true);
    expect(req.executionTarget).toBe("outpost_contained");
  });
});

describe("PWR-301 per-state WIP caps & reserved review slots properties", () => {
  it("never exceeds per-stage or total WIP caps and guarantees reserved review slots cannot be starved by builder bursts", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 1, max: 3 }),
        fc.integer({ min: 1, max: 2 }),
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 2, max: 8 }),
        fc.integer({ min: 1, max: 6 }),
        fc.integer({ min: 1, max: 4 }),
        (implCap, fixCap, revCap, preCap, reservedReq, maxTotalRaw, builderCount, reviewerCount) => {
          const reservedReviewSlots = Math.min(reservedReq, revCap);
          const maxTotalConcurrent = Math.max(maxTotalRaw, reservedReviewSlots + 1);
          const stageWip: FactoryDeliveryLoopStageWipCaps = {
            implement: implCap,
            fix: fixCap,
            review: revCap,
            preflight: preCap,
            reservedReviewSlots,
            maxTotalConcurrent,
          };
          const config = {
            ...defaultFactoryDeliveryLoopConfig("directory:/repo/pwragent", { now: 1_000 }),
            enrolled: true,
            mode: "live" as const,
            caps: {
              ...defaultFactoryDeliveryLoopConfig("directory:/repo/pwragent").caps,
              perTick: { implement: 20, fix: 20, reviewer: 20, preflight: 20, notifications: 20 },
              stageWip,
            },
          };

          // Put ALL builders BEFORE ALL reviewers in the issue array to stress starvation!
          const issues: FactoryDeliveryLoopIssueInput[] = [];
          for (let i = 0; i < builderCount; i += 1) {
            issues.push(makeIssue({
              id: `b-${i}`,
              key: `PWR-B${i}`,
              state: "todo",
              preflightStatus: "posted",
            }));
          }
          for (let i = 0; i < reviewerCount; i += 1) {
            issues.push(makeIssue({
              id: `r-${i}`,
              key: `PWR-R${i}`,
              state: "pending_ci",
              pr: {
                number: 100 + i,
                url: `https://github.com/pwrdrvr/pwragent/pull/${100 + i}`,
                title: `PR ${i}`,
                state: "open",
                headBranch: `feat/r-${i}`,
                headOid: `sha-${i}`,
                mergeableState: "clean",
                autoMergeArmed: false,
                checks: [{ name: "ci", status: "completed", conclusion: "success", isRequired: true }],
                reviews: [],
                reviewThreads: [],
              },
            }));
          }

          const tick = evaluateDeliveryLoopTick({
            config,
            issues,
            now: 2_000,
          });

          const dispatchedBuilders = tick.actions.filter(
            (a) => a.action === "dispatch_implement" && !a.deferredByTickCap,
          ).length;
          const dispatchedReviewers = tick.actions.filter(
            (a) => a.action === "dispatch_review" && !a.deferredByTickCap,
          ).length;

          // Per-stage caps respected
          expect(dispatchedBuilders).toBeLessThanOrEqual(implCap);
          expect(dispatchedReviewers).toBeLessThanOrEqual(revCap);
          // Total ceiling respected
          expect(dispatchedBuilders + dispatchedReviewers).toBeLessThanOrEqual(maxTotalConcurrent);
          // Reserved review slots MUST NOT be consumed by builders!
          expect(dispatchedBuilders).toBeLessThanOrEqual(Math.max(0, maxTotalConcurrent - reservedReviewSlots));
          // If reservedReviewSlots > 0 and reviewers are waiting, at least min(reviewerCount, reservedReviewSlots) MUST dispatch!
          if (reservedReviewSlots > 0 && reviewerCount > 0) {
            expect(dispatchedReviewers).toBeGreaterThanOrEqual(Math.min(reviewerCount, reservedReviewSlots));
          }
          // Finding #10: wipOccupancy.active strictly counts actually running liveTasks (0 here),
          // while wipOccupancy.planned reflects planned dispatches within the tick.
          expect(tick.wipOccupancy?.active.total).toBe(0);
          expect(tick.wipOccupancy?.planned?.total).toBe(dispatchedBuilders + dispatchedReviewers);
        },
      ),
      { numRuns: PROP_RUNS },
    );
  });
});

describe("PWR-301 exhaustive combinatorial placement & isolation matrix (mutation-hardened)", () => {
  const repoKey = "github.com/pwrdrvr/pwragent";

  function makeCandidate(overrides: Partial<FactoryPlacementCandidateHost>): FactoryPlacementCandidateHost {
    const isOutpost = overrides.isOutpost ?? false;
    const effectiveRole = overrides.effectiveRole ?? "full";
    return {
      instanceId: overrides.instanceId ?? "host-1",
      instanceLabel: overrides.instanceLabel ?? "Host 1",
      isLocal: overrides.isLocal ?? false,
      status: overrides.status ?? "connected",
      repositoryKey: overrides.repositoryKey ?? repoKey,
      ownerProjectKey: overrides.ownerProjectKey ?? "directory:/repo",
      hasCheckout: overrides.hasCheckout ?? true,
      canDispatchThreads: overrides.canDispatchThreads ?? true,
      isOutpost,
      effectiveRole,
      isContainedOutpost: overrides.isContainedOutpost ?? (isOutpost && effectiveRole === "contained"),
      isAlwaysOn: overrides.isAlwaysOn ?? isOutpost,
      isInteractive: overrides.isInteractive ?? !isOutpost,
      cpuCapacity: overrides.cpuCapacity ?? { status: "available", freeSlots: 2 },
      activeLeaseCount: overrides.activeLeaseCount ?? 0,
      ...overrides,
    };
  }

  it("enumerates 100% of policy × override × external × refinery × host-kind combinations with fail-closed containment", () => {
    const targets: readonly (FactoryExecutionTarget | undefined)[] = [undefined, "any", "local", "peer", "outpost_contained"];
    const overrideTargets: readonly (FactoryExecutionTarget | undefined)[] = [undefined, "any", "local", "peer", "outpost_contained"];
    const bools = [false, true] as const;

    const hostSets: readonly { label: string; hosts: FactoryPlacementCandidateHost[]; hasContained: boolean }[] = [
      {
        label: "trusted_only",
        hasContained: false,
        hosts: [
          makeCandidate({ instanceId: "mac-local", isLocal: true, isOutpost: false, effectiveRole: "full" }),
          makeCandidate({ instanceId: "peer-mac", isLocal: false, isOutpost: false, effectiveRole: "full" }),
          makeCandidate({ instanceId: "outpost-full", isLocal: false, isOutpost: true, effectiveRole: "full" }),
          // Defensive spoofed host: claims isContainedOutpost=true but effectiveRole="full"
          makeCandidate({
            instanceId: "spoof-outpost",
            isLocal: false,
            isOutpost: true,
            effectiveRole: "full",
            isContainedOutpost: true,
          }),
        ],
      },
      {
        label: "with_contained",
        hasContained: true,
        hosts: [
          makeCandidate({ instanceId: "mac-local", isLocal: true, isOutpost: false, effectiveRole: "full" }),
          makeCandidate({ instanceId: "peer-mac", isLocal: false, isOutpost: false, effectiveRole: "full" }),
          makeCandidate({ instanceId: "outpost-contained", isLocal: false, isOutpost: true, effectiveRole: "contained" }),
        ],
      },
    ];

    let evaluated = 0;
    for (const localTarget of targets) {
      for (const repoTarget of targets) {
        for (const overrideTarget of overrideTargets) {
          for (const localReqExt of bools) {
            for (const repoReqExt of bools) {
              for (const isExternal of bools) {
                for (const refineryAuthorized of bools) {
                  for (const hostSet of hostSets) {
                    evaluated += 1;
                    const localPolicy: FactoryPlacementPolicy | undefined = localTarget || localReqExt
                      ? {
                        executionTarget: localTarget ?? "any",
                        requireOutpostForExternalPrs: localReqExt,
                        ...(localTarget === "peer" ? { pinnedInstanceId: "peer-mac" } : {}),
                      }
                      : undefined;
                    const repoPolicy: FactoryPlacementPolicy | undefined = repoTarget || repoReqExt
                      ? { executionTarget: repoTarget ?? "any", requireOutpostForExternalPrs: repoReqExt }
                      : undefined;
                    const issue = makeIssue({
                      id: "m-1",
                      key: "PWR-M1",
                      isExternalContributor: isExternal,
                      ...(overrideTarget ? { placementOverride: { executionTarget: overrideTarget } } : {}),
                    });

                    const result = selectFactoryPlacementHost({
                      repositoryKey: repoKey,
                      refineryAuthorized,
                      issue,
                      localPolicy,
                      repoPolicy,
                      candidates: hostSet.hosts,
                    });

                    const extRequiresContained = (localReqExt || repoReqExt) && isExternal;
                    const projectRequiresContained = localTarget === "outpost_contained" || repoTarget === "outpost_contained";
                    const mustUseContained = extRequiresContained
                      || projectRequiresContained
                      || overrideTarget === "outpost_contained";

                    if (!refineryAuthorized) {
                      expect(result.ok).toBe(false);
                      if (!result.ok) expect(result.blockReason).toBe("refinery_not_authorized");
                      continue;
                    }

                    if (mustUseContained) {
                      expect(result.requirement.requiredContainedOutpost).toBe(true);
                      expect(result.requirement.executionTarget).toBe("outpost_contained");
                      if (!hostSet.hasContained) {
                        expect(result.ok).toBe(false);
                        if (!result.ok) {
                          expect(result.blockReason).toBe(
                            extRequiresContained
                              ? "external_pr_requires_contained_outpost"
                              : "no_contained_outpost_available",
                          );
                        }
                      } else {
                        expect(result.ok).toBe(true);
                        if (result.ok) {
                          expect(result.host.instanceId).toBe("outpost-contained");
                          expect(result.host.isOutpost).toBe(true);
                          expect(result.host.effectiveRole).toBe("contained");
                          expect(result.host.isContainedOutpost).toBe(true);
                        }
                      }
                    } else if (result.ok) {
                      const mergedProjectTarget: FactoryExecutionTarget = localTarget && repoTarget
                        ? (FACTORY_EXECUTION_TARGET_ISOLATION_RANK[repoTarget] > FACTORY_EXECUTION_TARGET_ISOLATION_RANK[localTarget]
                          ? repoTarget
                          : localTarget)
                        : (localTarget ?? repoTarget ?? "any");
                      const effectiveTarget = overrideTarget ?? mergedProjectTarget;
                      if (effectiveTarget === "local") expect(result.host.isLocal).toBe(true);
                      if (effectiveTarget === "peer") expect(result.host.isLocal).toBe(false);
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(evaluated).toBe(5 * 5 * 5 * 2 * 2 * 2 * 2 * 2);
  });

  it("enforces author login normalization, ownerLogins allowlist on issues/PRs, and authorAssociation boundaries", () => {
    const basePr = {
      number: 42,
      url: "https://github.com/pwrdrvr/pwragent/pull/42",
      title: "External check",
      state: "open" as const,
      headBranch: "feat/x",
      headOid: "abc",
      mergeableState: "clean" as const,
      autoMergeArmed: false,
      checks: [],
      reviews: [],
      reviewThreads: [],
    };

    // Case-insensitive + leading-@ trimming + whitespace handling in ownerLogins
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({
          id: "1",
          key: "#42",
          pr: { ...basePr, authorLogin: "  @HuntHaro  ", authorAssociation: "NONE", isCrossRepository: true },
        }),
        { ownerLogins: ["@huntharo"] },
      ),
    ).toBe(false);

    // Non-matching login with ownerLogins allowlist fails closed even if authorAssociation is OWNER
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({
          id: "2",
          key: "#43",
          pr: { ...basePr, authorLogin: "stranger", authorAssociation: "OWNER", isCrossRepository: false },
        }),
        { ownerLogins: ["huntharo"] },
      ),
    ).toBe(true);

    // Empty/missing login with ownerLogins allowlist fails closed on cross-repo PR
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({
          id: "3",
          key: "#44",
          pr: { ...basePr, authorLogin: "   ", isCrossRepository: true },
        }),
        { ownerLogins: ["huntharo"] },
      ),
    ).toBe(true);

    // Without ownerLogins, trusted authorAssociation (MEMBER/COLLABORATOR/OWNER) is trusted,
    // while CONTRIBUTOR / FIRST_TIME_CONTRIBUTOR / NONE / undefined is untrusted.
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({
          id: "4",
          key: "#45",
          pr: { ...basePr, authorLogin: "teammate", authorAssociation: "MEMBER", isCrossRepository: true },
        }),
        { ownerLogins: [] },
      ),
    ).toBe(false);
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({
          id: "5",
          key: "#46",
          pr: { ...basePr, authorLogin: "driveby", authorAssociation: "FIRST_TIME_CONTRIBUTOR" },
        }),
        { ownerLogins: [] },
      ),
    ).toBe(true);
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({
          id: "6",
          key: "#47",
          pr: { ...basePr, isCrossRepository: true },
        }),
        { ownerLogins: [] },
      ),
    ).toBe(true);
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({
          id: "7",
          key: "#48",
          pr: { ...basePr, authorLogin: "unknown-assoc" },
        }),
        { ownerLogins: [] },
      ),
    ).toBe(true);

    // Issue-level authorAssociation and ownerLogins enforcement (Bug L)
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({ id: "8", key: "GH-8", source: "github", authorLogin: "outsider", authorAssociation: "NONE" }),
        { ownerLogins: [] },
      ),
    ).toBe(true);
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({ id: "9", key: "GH-9", source: "github", authorLogin: "maintainer", authorAssociation: "OWNER" }),
        { ownerLogins: [] },
      ),
    ).toBe(false);
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({ id: "10", key: "GH-10", source: "github", authorLogin: "outsider" }),
        { ownerLogins: ["huntharo"] },
      ),
    ).toBe(true);
    expect(
      isUntrustedExternalWorkItem(
        makeIssue({ id: "11", key: "LIN-11", source: "linear", authorLogin: "internal-user" }),
        { ownerLogins: [] },
      ),
    ).toBe(false);
  });

  it("handles handoff gate, pin trimming, backend/repo filtering, capacity exhaustion, and all comparator tie-breakers", () => {
    const localHost = makeCandidate({
      instanceId: "mac-local",
      instanceLabel: "Mac Local",
      isLocal: true,
      isAlwaysOn: false,
      isInteractive: true,
      availableBackends: ["codex"],
      cpuCapacity: { status: "available", freeSlots: 2 },
    });
    const peerA = makeCandidate({
      instanceId: "peer-a",
      instanceLabel: "Peer A",
      isLocal: false,
      isAlwaysOn: false,
      isInteractive: false,
      repositoryKey: "GITHUB.COM/PWRDRVR/PWRAGENT",
      availableBackends: ["claude", "codex"],
      cpuCapacity: { status: "available", freeSlots: 2 },
      machineActiveLeaseCount: 1,
    });
    const peerB = makeCandidate({
      instanceId: "peer-b",
      instanceLabel: "Peer B",
      isLocal: false,
      isAlwaysOn: false,
      isInteractive: false,
      availableBackends: ["claude"],
      cpuCapacity: { status: "available", freeSlots: 4 },
      machineActiveLeaseCount: 1,
    });
    const outpost = makeCandidate({
      instanceId: "outpost-1",
      instanceLabel: "Outpost 1",
      isLocal: false,
      isOutpost: true,
      effectiveRole: "contained",
      isAlwaysOn: true,
      isInteractive: false,
      cpuCapacity: { status: "busy", freeSlots: 0 },
    });

    // Handoff reconciliation blocks admission before candidate inspection
    const handoffBlocked = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      reconcilingHandoff: true,
      issue: makeIssue({ id: "i-h", key: "PWR-H" }),
      candidates: [localHost, peerA],
    });
    expect(handoffBlocked.ok).toBe(false);
    if (!handoffBlocked.ok) expect(handoffBlocked.blockReason).toBe("refinery_handoff_reconciling");

    // Whitespace-only pin in override is trimmed away (Bug M)
    const trimmedReq = resolveEffectivePlacementRequirement({
      issue: makeIssue({
        id: "i-pin",
        key: "PWR-PIN",
        placementOverride: { executionTarget: "outpost_contained", pinnedInstanceId: "   " },
      }),
      localPolicy: { executionTarget: "outpost_contained", pinnedInstanceId: "outpost-1" },
    });
    expect(trimmedReq.pinnedInstanceId).toBe("outpost-1");

    // Local target drops pin
    const localReq = resolveEffectivePlacementRequirement({
      issue: makeIssue({
        id: "i-loc",
        key: "PWR-LOC",
        placementOverride: { executionTarget: "local", pinnedInstanceId: "peer-a" },
      }),
    });
    expect(localReq.pinnedInstanceId).toBeUndefined();

    // Pinned host offline/missing -> pinned_host_unavailable
    const offlinePin = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      issue: makeIssue({
        id: "i-off",
        key: "PWR-OFF",
        placementOverride: { executionTarget: "peer", pinnedInstanceId: "missing-peer" },
      }),
      candidates: [peerA],
    });
    expect(offlinePin.ok).toBe(false);
    if (!offlinePin.ok) {
      expect(offlinePin.blockReason).toBe("pinned_host_unavailable");
      expect(offlinePin.detail).not.toContain("missing-peer");
    }

    // Pinned host online but busy -> pinned_host_unavailable
    const busyPin = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      issue: makeIssue({
        id: "i-busy-pin",
        key: "PWR-BP",
        placementOverride: { executionTarget: "peer", pinnedInstanceId: "peer-busy" },
      }),
      candidates: [makeCandidate({ instanceId: "peer-busy", cpuCapacity: { status: "busy", freeSlots: 0 } })],
    });
    expect(busyPin.ok).toBe(false);
    if (!busyPin.ok) {
      expect(busyPin.blockReason).toBe("pinned_host_unavailable");
      expect(busyPin.detail).toContain("Host 1");
    }

    // Contained Outpost online but busy -> fail-closed no_contained_outpost_available / external_pr_requires_contained_outpost
    const busyOutpost = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      issue: makeIssue({ id: "i-bo", key: "PWR-BO", placementOverride: { executionTarget: "outpost_contained" } }),
      candidates: [localHost, outpost],
    });
    expect(busyOutpost.ok).toBe(false);
    if (!busyOutpost.ok) expect(busyOutpost.blockReason).toBe("no_contained_outpost_available");

    const busyExtOutpost = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      issue: makeIssue({ id: "i-beo", key: "PWR-BEO", isExternalContributor: true }),
      localPolicy: { executionTarget: "any", requireOutpostForExternalPrs: true },
      candidates: [localHost, outpost],
    });
    expect(busyExtOutpost.ok).toBe(false);
    if (!busyExtOutpost.ok) expect(busyExtOutpost.blockReason).toBe("external_pr_requires_contained_outpost");

    // No eligible host matching repo/backend -> no_eligible_host_with_capacity
    const wrongBackend = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      requiredBackend: "gemini",
      issue: makeIssue({ id: "i-wb", key: "PWR-WB" }),
      candidates: [localHost, peerA],
    });
    expect(wrongBackend.ok).toBe(false);
    if (!wrongBackend.ok) expect(wrongBackend.blockReason).toBe("no_eligible_host_with_capacity");

    // Disconnected peer or missing checkout or !canDispatchThreads excluded; requiredBackend selects peer-b over peer-a by freeSlots
    const backendAndTieBreak = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      requiredBackend: "claude",
      issue: makeIssue({ id: "i-tie", key: "PWR-TIE" }),
      candidates: [
        makeCandidate({ instanceId: "peer-disc", status: "disconnected", availableBackends: ["claude"] }),
        makeCandidate({ instanceId: "peer-nocheckout", hasCheckout: false, availableBackends: ["claude"] }),
        makeCandidate({ instanceId: "peer-nodispatch", canDispatchThreads: false, availableBackends: ["claude"] }),
        localHost,
        peerA,
        peerB,
      ],
    });
    expect(backendAndTieBreak.ok).toBe(true);
    if (backendAndTieBreak.ok) {
      expect(backendAndTieBreak.host.instanceId).toBe("peer-b");
    }

    // Comparator total-order checks: interactive vs non-interactive, machineLoad, freeSlots, lexicographical instanceId
    const nonInteractive = makeCandidate({ instanceId: "z-host", isInteractive: false, machineActiveLeaseCount: 2, cpuCapacity: { status: "available", freeSlots: 1 } });
    const interactive = makeCandidate({ instanceId: "a-host", isInteractive: true, machineActiveLeaseCount: 0, cpuCapacity: { status: "available", freeSlots: 4 } });
    expect(comparePlacementCandidates(nonInteractive, interactive)).toBeLessThan(0);
    expect(comparePlacementCandidates(interactive, nonInteractive)).toBeGreaterThan(0);

    const lowLoad = makeCandidate({ instanceId: "z-low", machineActiveLeaseCount: 0 });
    const highLoad = makeCandidate({ instanceId: "a-high", machineActiveLeaseCount: 2 });
    expect(comparePlacementCandidates(lowLoad, highLoad)).toBeLessThan(0);

    const lexA = makeCandidate({ instanceId: "alpha", machineActiveLeaseCount: 1, cpuCapacity: { status: "available", freeSlots: 2 } });
    const lexB = makeCandidate({ instanceId: "beta", machineActiveLeaseCount: 1, cpuCapacity: { status: "available", freeSlots: 2 } });
    expect(comparePlacementCandidates(lexA, lexB)).toBeLessThan(0);
    expect(comparePlacementCandidates(lexB, lexA)).toBeGreaterThan(0);
    expect(comparePlacementCandidates(lexA, lexA)).toBe(0);

    // Local-only policy selects localHost even when always-on peers exist
    const localOnly = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      issue: makeIssue({ id: "i-local-only", key: "PWR-LO" }),
      localPolicy: { executionTarget: "local" },
      candidates: [peerA, localHost],
    });
    expect(localOnly.ok).toBe(true);
    if (localOnly.ok) expect(localOnly.host.instanceId).toBe("mac-local");

    // All eligible hosts at capacity -> no_eligible_host_with_capacity
    const allBusy = selectFactoryPlacementHost({
      repositoryKey: repoKey,
      refineryAuthorized: true,
      issue: makeIssue({ id: "i-ab", key: "PWR-AB" }),
      candidates: [makeCandidate({ instanceId: "mac-busy", isLocal: true, cpuCapacity: { status: "available", freeSlots: 0 } })],
    });
    expect(allBusy.ok).toBe(false);
    if (!allBusy.ok) expect(allBusy.blockReason).toBe("no_eligible_host_with_capacity");
  });
});
