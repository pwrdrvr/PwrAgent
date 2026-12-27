import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRepoThread } from "@pwragent/shared/factory-delivery-loop";
import {
  FACTORY_FEDERATION_CAPABILITY,
  FACTORY_PR_LATE_SKILLS,
  type FactoryPeerLocalItemsResponse,
} from "@pwragent/shared/factory-workflow";
import * as registryModule from "../app-server/backend-registry";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { projectPersistedRemotePinForFactory } from "../factory/factory-local-pr-state";
import { indexFactoryOwnershipThreads } from "../factory/factory-local-threads";
import { projectSetupSnapshot } from "../factory/factory-project-setup";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import * as federationRuntimeModule from "../federation/federation-runtime";
import * as leaseModule from "../runtime-lease-manager";
import * as desktopSettingsModule from "../settings/desktop-settings-singleton";
import * as factoryAdmissionStorage from "../storage/factory-admission-storage";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const M4_ID = "pwr_00000000-0000-4000-8000-000000000004";
const M2_ID = "pwr_00000000-0000-4000-8000-000000000002";
const M5_ID = "pwr_00000000-0000-4000-8000-000000000005";
const REPO = "github.com/pwrdrvr/pwragent";
const ORIGIN = { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" };
const PROJECT_DIR = canonicalizeNavigationPath("/Users/harold/github/PwrAgnt");
const PROJECT_KEY = `directory:${PROJECT_DIR}`;
const BASE_SOURCE = { ref: "refs/remotes/origin/main", commitOid: "b".repeat(40), found: false };

function localThread(id: string, gitBranch: string): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: `M4 ${gitBranch}`,
    primaryGitRepository: REPO,
    gitBranch,
    factoryTurnCwd: `/worktrees/${id}`,
    linkedDirectories: [{
      path: PROJECT_DIR,
      worktreePath: `/worktrees/${id}`,
      repositoryKey: REPO,
      gitBranch,
    }],
  } as unknown as NavigationThreadSummary;
}

function pinnedOfflineSummary(
  id: string,
  instanceId: string,
  instanceLabel: string,
  options: { gitBranch?: string; prNumber?: number; prHeadBranch?: string; title?: string; connectedLabel?: string },
): NavigationThreadSummary {
  const summary = {
    id,
    source: "codex",
    title: options.title ?? `Pinned ${id}`,
    primaryGitRepository: REPO,
    ...(options.gitBranch ? { gitBranch: options.gitBranch } : {}),
    linkedDirectories: [{
      path: PROJECT_DIR,
      repositoryKey: REPO,
      ...(options.gitBranch ? { gitBranch: options.gitBranch } : {}),
    }],
    ...(options.prNumber !== undefined ? {
      prs: [{
        provider: "github.com",
        org: "pwrdrvr",
        repo: "PwrAgent",
        number: options.prNumber,
        title: `PR #${options.prNumber}`,
        ...(options.prHeadBranch ? { headRefName: options.prHeadBranch } : {}),
        state: "open",
        lifecycleState: "open",
        url: `https://github.com/pwrdrvr/PwrAgent/pull/${options.prNumber}`,
      }],
    } : {}),
  } as unknown as NavigationThreadSummary;
  return projectPersistedRemotePinForFactory({
    pin: {
      ref: { backend: "codex", threadId: id, target: { scope: "remote", instanceId } },
      summary,
      instanceLabel,
    },
    connectedLabel: options.connectedLabel,
  });
}

function sevenOfflineM5Pins(connectedLabel?: string): NavigationThreadSummary[] {
  return [
    pinnedOfflineSummary("019f0000-0000-7000-8000-000000000501", M5_ID, "M5 Max", { gitBranch: "feat/m5-shared", connectedLabel }),
    pinnedOfflineSummary("019f0000-0000-7000-8000-000000000502", M5_ID, "M5 Max", { gitBranch: "feat/m5-only", connectedLabel }),
    pinnedOfflineSummary("019f0000-0000-7000-8000-000000000503", M5_ID, "M5 Max", {
      gitBranch: "main", prNumber: 5840, prHeadBranch: "feat/m5-pr-5840", title: "Fix PWR-401", connectedLabel,
    }),
    pinnedOfflineSummary("019f0000-0000-7000-8000-000000000504", M5_ID, "M5 Max", { gitBranch: "main", connectedLabel }),
    pinnedOfflineSummary("019f0000-0000-7000-8000-000000000505", M5_ID, "M5 Max", { gitBranch: "HEAD", connectedLabel }),
    pinnedOfflineSummary("019f0000-0000-7000-8000-000000000506", M5_ID, "M5 Max", { connectedLabel }),
    pinnedOfflineSummary("019f0000-0000-7000-8000-000000000507", M5_ID, "M5 Max", {
      gitBranch: "fix/m5-ci", prNumber: 5841, prHeadBranch: "fix/m5-ci", connectedLabel,
    }),
  ];
}

describe("offline peer ownership DST and scaling (pure in-memory)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetAppServerServiceForTests();
  });

  it("DST: preserves scoped branch holds, setup approvals, and fail-closed scope denials across scheduled peer transitions", async () => {
    type PeerState = "offline" | "online_empty" | "online_holds_shared";
    type M2State = "absent" | "complete" | "scope_denied" | "timeout" | "truncated";
    type ProjectMode = "local" | "fleet_member" | "fleet_non_member";

    const localSharedId = "019f0000-0000-7000-8000-000000000401";
    const localMineId = "019f0000-0000-7000-8000-000000000402";
    const localM2SharedId = "019f0000-0000-7000-8000-000000000403";
    const localSharedRef = buildThreadUrl({ backend: "codex", threadId: localSharedId });
    const localMineRef = buildThreadUrl({ backend: "codex", threadId: localMineId });
    const localM2SharedRef = buildThreadUrl({ backend: "codex", threadId: localM2SharedId });
    const codexBackend: BackendSummary = {
      kind: "codex",
      available: true,
      capabilities: { startTurn: true, reviewRunner: true },
      account: { accountId: "m4-codex-account", planType: "pro" },
      launchpadOptions: { models: [{ id: "gpt-5.4" }, { id: "gpt-5.3-codex" }] },
    } as unknown as BackendSummary;

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<ProjectMode>("local", "fleet_member", "fleet_non_member"),
        fc.constantFrom<PeerState>("offline", "online_empty", "online_holds_shared"),
        fc.constantFrom<M2State>("absent", "complete", "scope_denied", "timeout", "truncated"),
        fc.boolean(),
        fc.boolean(),
        async (scheduler, projectMode, m5Initial, m2State, m5FlipsMidApproval, m2HasCachedCollision) => {
          resetAppServerServiceForTests();
          vi.spyOn(factoryAdmissionStorage, "createFactoryLaunchSpendStorage").mockReturnValue({
            used: () => 0,
            charges: () => ({ usedMicros: 0, heldMicros: 0, turnMicrosByThread: new Map() }),
          } as unknown as ReturnType<typeof factoryAdmissionStorage.createFactoryLaunchSpendStorage>);
          vi.spyOn(factoryAdmissionStorage, "createFactoryAutopilotStorage").mockReturnValue({
            listRunsUpdatedSince: () => [],
          } as unknown as ReturnType<typeof factoryAdmissionStorage.createFactoryAutopilotStorage>);
          let m5Online = m5Initial !== "offline";
          let m5LiveThreads: FactoryRepoThread[] = m5Initial === "online_holds_shared"
            ? [{
              threadRef: "pwragent://thread/019f0000-0000-7000-8000-000000000501?backend=codex",
              title: "M5 live",
              hostLabel: "M5 Max",
              status: "idle",
              adoptionAllowed: true,
              branches: ["feat/m5-shared"],
              issueReferences: [],
              pullRequests: [],
            }]
            : [];
          const m5Pins = sevenOfflineM5Pins();
          const m2Pins = m2HasCachedCollision
            ? [pinnedOfflineSummary("019f0000-0000-7000-8000-000000000201", M2_ID, "M2 Max", {
              gitBranch: "feat/m2-shared",
              connectedLabel: m2State !== "absent" ? "M2 Max" : undefined,
            })]
            : [];
          let factoryConfig: import("../settings/factory-project-automation").FactorySetupConfig = {
            tracking: { [PROJECT_KEY]: true },
            projectPolicies: {},
            ...(projectMode !== "local" ? {
              enrollment: {
                managers: [M4_ID],
                grants: [],
                dailySpendUsd: 5,
              },
              fleet: {
                [REPO]: {
                  ownerProjectKey: PROJECT_KEY,
                  workflow: {
                    repositoryKey: REPO,
                    revision: 1,
                    updatedAt: 1,
                    updatedByInstanceId: M4_ID,
                    members: projectMode === "fleet_member" ? [M4_ID, M2_ID, M5_ID] : [M4_ID, M2_ID],
                    grants: [],
                    dailyBudgetUsd: 5,
                  },
                  share: {
                    repositoryKey: REPO,
                    usd: 2.5,
                    ceilingUsd: 5,
                    refineryEpoch: 1,
                    sequence: 1,
                    coordinatorId: M4_ID,
                  },
                },
              },
            } : {}),
            workflowLibrary: {
              workflows: [],
              snippets: [],
              assignments: {
                [PROJECT_KEY]: {
                  workflowId: "pr-late",
                  openPrAuthority: "auto_ready",
                  automation: {
                    mode: "observe",
                    paused: false,
                    excludedThreadRefs: [],
                    repairAuthority: "auto_push",
                    mergeAuthority: "observe",
                    spendUsd: 0,
                    models: {
                      decision: "jev-latest",
                      investigation: "gpt-5.4",
                      review: "gpt-5.4",
                      repair: "gpt-5.4",
                      fallback: "gpt-5.3-codex",
                    },
                  },
                },
              },
            },
          };

          const registry = {
            listBackends: async () => ({ fetchedAt: 1, backends: [codexBackend] }),
            getActiveTurnForThread: () => undefined,
            hasActiveTurn: () => false,
            stackThreadActive: () => false,
            stackThreadActivity: () => () => false,
            factoryUsageWindows: () => [],
            factoryClaudeAccount: () => undefined,
            factoryReviewerSupported: () => true,
            codexThreadProvider: () => undefined,
          } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>;

          vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue(registry);
          vi.spyOn(desktopSettingsModule, "getDesktopConfigStore").mockReturnValue({
            read: (domain: string) => domain === "factory" ? factoryConfig : { instanceLabel: "M4" },
          } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopConfigStore>);
          vi.spyOn(desktopSettingsModule, "getDesktopSettingsService").mockReturnValue({
            readFactoryDecisionBindings: async () => ({ jev: { model: "jev-latest", accountRevision: "rev-jev-1" } }),
            isForgeEnabled: () => true,
          } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopSettingsService>);
          vi.spyOn(leaseModule, "getExistingRuntimeLeaseManager").mockReturnValue({
            snapshot: () => ({ leaseHeld: true }),
          } as unknown as ReturnType<typeof leaseModule.getExistingRuntimeLeaseManager>);

          const localService = appServerService as unknown as {
            resolveCanonicalRepositoryKeyForProject(key: string): Promise<string>;
            readFactoryOwnershipObservation(): Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
            readFactoryCachedPeerOwnershipObservation(): Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
            isPrAutoDispatchAvailable(): boolean;
          };
          vi.spyOn(localService, "resolveCanonicalRepositoryKeyForProject").mockResolvedValue(REPO);
          vi.spyOn(localService, "readFactoryOwnershipObservation").mockResolvedValue(indexFactoryOwnershipThreads([
            localThread(localSharedId, "feat/m5-shared"),
            localThread(localMineId, "feat/m4-work"),
            localThread(localM2SharedId, "feat/m2-shared"),
          ]));
          vi.spyOn(localService, "readFactoryCachedPeerOwnershipObservation").mockImplementation(async () =>
            indexFactoryOwnershipThreads([...m5Pins, ...m2Pins]),
          );
          vi.spyOn(localService, "isPrAutoDispatchAvailable").mockReturnValue(true);

          vi.spyOn(federationRuntimeModule, "getExistingDesktopFederationRuntime").mockReturnValue({
            factoryLocalIdentity: () => ({ instanceId: M4_ID }),
            connectedPeerTargets: () => [
              ...(m2State !== "absent"
                ? [{ capabilities: [FACTORY_FEDERATION_CAPABILITY, "thread_navigation"], target: { instanceId: M2_ID }, label: "M2 Max" }]
                : []),
              ...(m5Online
                ? [{ capabilities: [FACTORY_FEDERATION_CAPABILITY, "thread_navigation"], target: { instanceId: M5_ID }, label: "M5 Max" }]
                : []),
            ],
            remoteBackend: (target: { instanceId: string }) => ({
              readFactoryPeerLocalItems: async (): Promise<FactoryPeerLocalItemsResponse> => {
                await scheduler.schedule(Promise.resolve(), `peer-rpc:${target.instanceId}`);
                if (target.instanceId === M5_ID) {
                  return { items: [], deliveryOwnership: { [REPO]: m5LiveThreads } };
                }
                if (m2State === "scope_denied") {
                  throw Object.assign(new Error("scope denied"), { code: WireErrorCode.ERR_SCOPE_DENIED });
                }
                if (m2State === "timeout") {
                  throw Object.assign(new Error("timeout"), { code: WireErrorCode.ERR_DEADLINE_EXCEEDED });
                }
                if (m2State === "truncated") {
                  return { items: [], truncated: true, deliveryOwnership: { [REPO]: [] } };
                }
                return { items: [], deliveryOwnership: { [REPO]: [] } };
              },
            }),
          } as unknown as ReturnType<typeof federationRuntimeModule.getExistingDesktopFederationRuntime>);

          const readRegisteredPolicy = async () => ({
            directory: PROJECT_DIR,
            origin: ORIGIN,
            ...parseFactoryPolicy(undefined, BASE_SOURCE, factoryConfig.projectPolicies?.[PROJECT_KEY]),
          });

          const reconciler = createFactorySetupReconciler({
            readRegisteredPolicy,
            environment: (key, origin) => appServerService.readFactoryReconciliationEnvironment(key, origin),
            head: async () => "a".repeat(40),
            skills: async () => [...FACTORY_PR_LATE_SKILLS],
            save: async ({ projectKey, assignment, grants }) => {
              const nextPolicies = { ...factoryConfig.projectPolicies };
              if (grants.includes("semi_auto")) {
                nextPolicies[projectKey] = { ...nextPolicies[projectKey], autopilotMode: "semi_auto" };
              }
              const nextAssignment = {
                ...assignment,
                automation: assignment.automation
                  ? { ...assignment.automation, ...(grants.includes("semi_auto") ? { mode: "live" as const } : {}) }
                  : undefined,
              };
              factoryConfig = {
                ...factoryConfig,
                projectPolicies: nextPolicies,
                workflowLibrary: {
                  ...factoryConfig.workflowLibrary!,
                  assignments: { ...factoryConfig.workflowLibrary!.assignments, [projectKey]: nextAssignment },
                },
              };
            },
          });

          const preferences = { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.5, semiAuto: true };
          let planResult: Awaited<ReturnType<typeof reconciler.plan>> | undefined;
          let planSettled = false;
          const planPromise = reconciler.plan(PROJECT_KEY, preferences).then((res) => {
            planResult = res;
          }).finally(() => {
            planSettled = true;
          });
          await drainSchedulerUntil(scheduler, () => planSettled);
          await planPromise;
          const plan = planResult!;

          const expectedVerified = m2State === "absent" || m2State === "complete";
          expect(plan.prerequisites.length === 0).toBe(expectedVerified);
          if (!expectedVerified) {
            expect(plan.prerequisites[0]!.reason).toContain("M2 Max");
            expect(plan.prerequisites[0]!.reason).not.toContain("M5 Max is offline");
          }

          let applySettled = false;
          const flipM5 = scheduler.schedule(Promise.resolve(), "m5-connectivity-flip").then(() => {
            if (!m5FlipsMidApproval) return;
            m5Online = !m5Online;
            m5LiveThreads = [];
          });
          const applyTask = expectedVerified
            ? reconciler.apply(
              plan,
              [...plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
              undefined,
              { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.5 },
            )
            : reconciler.apply(plan, plan.requiredGrants);

          let outcome: Awaited<typeof applyTask> | undefined;
          const work = Promise.all([flipM5, applyTask]).then(([, result]) => {
            outcome = result;
          }).finally(() => {
            applySettled = true;
          });
          await drainSchedulerUntil(scheduler, () => applySettled);
          await work;

          let postEnv: Awaited<ReturnType<typeof appServerService.readFactorySetupEnvironment>> | undefined;
          let envSettled = false;
          const envPromise = appServerService.readFactorySetupEnvironment(PROJECT_KEY, ORIGIN).then((env) => {
            postEnv = env;
          }).finally(() => {
            envSettled = true;
          });
          await drainSchedulerUntil(scheduler, () => envSettled);
          await envPromise;

          if (!expectedVerified) {
            expect(outcome?.status).toBe("partial");
            expect(factoryConfig.workflowLibrary?.assignments[PROJECT_KEY]?.automation?.mode).toBe("observe");
            expect(postEnv!.ownership.complete).toBe(false);
            expect(postEnv!.ownership.warnings.some((w) => w.includes("M2 Max is offline"))).toBe(false);
            if (m2HasCachedCollision) {
              expect(postEnv!.localThreadRefs).not.toContain(localM2SharedRef);
              expect(postEnv!.ownership.heldThreads?.[localM2SharedRef]).toContain("M2 Max");
            }
            return;
          }

          expect(outcome?.status).toBe("applied");

          // Verify automatic scheduler respects scoped holds on live post-approval setup.
          const parsed = await readRegisteredPolicy();
          const liveSetup = projectSetupSnapshot(PROJECT_KEY, postEnv!, parsed);

          expect(liveSetup.ownership.complete).toBe(true);
          for (const [ref, branch] of [
            [localMineRef, "feat/m4-work"],
            [localSharedRef, "feat/m5-shared"],
          ] as const) {
            const auto = automaticFixture();
            auto.setup.projectKey = PROJECT_KEY;
            auto.setup.tracked = true;
            auto.setup.ownership = liveSetup.ownership;
            auto.setup.eligibleThreadRefs = liveSetup.eligibleThreadRefs;
            const current = { ...auto.item(), projectKey: PROJECT_KEY, ownerProjectKey: PROJECT_KEY, threadRef: ref, branch };
            auto.ports.discover = async () => [current];
            const owner = createFactoryAutomaticScheduler(auto.ports);
            owner.request();
            await owner.drain();
            if (ref === localSharedRef && !m5Online) {
              expect(auto.events).toEqual([]);
            } else if (ref === localMineRef) {
              expect(auto.events.length).toBeGreaterThan(0);
            }
          }
        },
      ),
      { numRuns: dstRunCount(24) },
    );
  });

  it("scaling: readFactorySetupEnvironment stays O(R + P) with bounded setup diagnostics across matched sizes", async () => {
    const counts: Array<{ size: number; connectedCalls: number; peerRpcCalls: number; activeProbes: number }> = [];
    for (const size of [16, 32, 64]) {
      resetAppServerServiceForTests();
      let connectedCalls = 0;
      let peerRpcCalls = 0;
      let activeProbes = 0;

      const locals = Array.from({ length: size }, (_, i) =>
        localThread(`019f0000-0000-7000-8000-${String(1000 + i).padStart(12, "0")}`, i % 2 === 0 ? `feat/peer-${i}` : `feat/local-${i}`),
      );
      const offlinePeers = Array.from({ length: size }, (_, i) =>
        pinnedOfflineSummary(
          `019f0000-0000-7000-8000-${String(2000 + i).padStart(12, "0")}`,
          `pwr_00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          `Offline Peer ${i}`,
          { gitBranch: `feat/peer-${i}` },
        ),
      );
      const onlinePeerCount = size / 8;
      const onlinePeers = Array.from({ length: onlinePeerCount }, (_, i) => ({
        capabilities: [FACTORY_FEDERATION_CAPABILITY, "thread_navigation"],
        target: { instanceId: `pwr_00000000-0000-4000-8000-${String(9000 + i).padStart(12, "0")}` },
        label: `Online Peer ${i}`,
      }));

      vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue({
        listBackends: async () => ({ fetchedAt: 1, backends: [] }),
        getActiveTurnForThread: () => {
          activeProbes += 1;
          return undefined;
        },
      } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>);
      vi.spyOn(desktopSettingsModule, "getDesktopConfigStore").mockReturnValue({
        read: () => ({ instanceLabel: "M4" }),
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopConfigStore>);
      vi.spyOn(desktopSettingsModule, "getDesktopSettingsService").mockReturnValue({
        readFactoryDecisionBindings: async () => ({}),
      } as unknown as ReturnType<typeof desktopSettingsModule.getDesktopSettingsService>);
      vi.spyOn(leaseModule, "getExistingRuntimeLeaseManager").mockReturnValue({
        snapshot: () => ({ leaseHeld: true }),
      } as unknown as ReturnType<typeof leaseModule.getExistingRuntimeLeaseManager>);
      vi.spyOn(federationRuntimeModule, "getExistingDesktopFederationRuntime").mockReturnValue({
        factoryLocalIdentity: () => ({ instanceId: M4_ID }),
        connectedPeerTargets: () => {
          connectedCalls += 1;
          return onlinePeers;
        },
        remoteBackend: () => ({
          readFactoryPeerLocalItems: async (): Promise<FactoryPeerLocalItemsResponse> => {
            peerRpcCalls += 1;
            return { items: [], deliveryOwnership: { [REPO]: [] } };
          },
        }),
      } as unknown as ReturnType<typeof federationRuntimeModule.getExistingDesktopFederationRuntime>);

      const localService = appServerService as unknown as {
        resolveCanonicalRepositoryKeyForProject(key: string): Promise<string>;
        readFactoryOwnershipObservation(): Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
        readFactoryCachedPeerOwnershipObservation(): Promise<ReturnType<typeof indexFactoryOwnershipThreads>>;
      };
      vi.spyOn(localService, "resolveCanonicalRepositoryKeyForProject").mockResolvedValue(REPO);
      vi.spyOn(localService, "readFactoryOwnershipObservation").mockResolvedValue(indexFactoryOwnershipThreads(locals));
      vi.spyOn(localService, "readFactoryCachedPeerOwnershipObservation").mockResolvedValue(indexFactoryOwnershipThreads(offlinePeers));

      const env = await appServerService.readFactorySetupEnvironment(PROJECT_KEY, ORIGIN);
      expect(env.ownership.complete).toBe(true);
      // Every colliding local thread (half of locals) is fenced; unrelated half stays eligible.
      expect(env.localThreadRefs).toHaveLength(size / 2);
      // Ordinary setup diagnostics remain strictly bounded regardless of N.
      expect(env.ownership.warnings).toHaveLength(6);
      expect(Object.keys(env.ownership.heldThreads ?? {})).toHaveLength(Math.min(16, size / 2));
      expect(connectedCalls).toBe(2);
      expect(peerRpcCalls).toBe(onlinePeerCount);
      expect(activeProbes).toBe(size);
      counts.push({ size, connectedCalls, peerRpcCalls, activeProbes });
      vi.restoreAllMocks();
    }
    // Verify linear growth across 16 -> 32 -> 64 (2x input -> exactly 2x active probes & peer RPCs, constant connectedCalls).
    expect(counts[1]!.activeProbes / counts[0]!.activeProbes).toBe(2);
    expect(counts[2]!.activeProbes / counts[1]!.activeProbes).toBe(2);
    expect(counts[2]!.peerRpcCalls / counts[1]!.peerRpcCalls).toBe(2);
  });
});
