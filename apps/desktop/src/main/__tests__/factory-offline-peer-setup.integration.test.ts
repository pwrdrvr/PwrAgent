import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { projectFactoryDeliveryOwnership } from "@pwragent/owner-core/factory-delivery-ownership";
import { factoryFleetSpendLimit } from "@pwragent/owner-core/factory-fleet";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryRepoThread,
} from "@pwragent/shared/factory-delivery-loop";
import {
  FACTORY_FEDERATION_CAPABILITY,
  FACTORY_PR_LATE_SKILLS,
  type FactoryPeerLocalItemsResponse,
} from "@pwragent/shared/factory-workflow";
import { offeredSetupGrants } from "@pwragent/shared/setup-proposal";
import * as registryModule from "../app-server/backend-registry";
import { appServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { factoryRuleOperation } from "../factory-routing";
import { handleFactoryProjectSetup, type FactoryProjectSetupPorts } from "../factory/factory-agent-tools-service";
import * as factoryBranchEvidence from "../factory/factory-branch-evidence";
import { factoryLaunchAuthority } from "../factory/factory-launch-authority";
import * as factoryLocalDelivery from "../factory/factory-local-delivery";
import { projectPersistedRemotePinForFactory } from "../factory/factory-local-pr-state";
import { indexFactoryOwnershipThreads } from "../factory/factory-local-threads";
import { projectSetupSnapshot } from "../factory/factory-project-setup";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import * as federationRuntimeModule from "../federation/federation-runtime";
import * as leaseModule from "../runtime-lease-manager";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import * as desktopSettingsModule from "../settings/desktop-settings-singleton";
import { factoryDecisionBinding } from "../settings/factory-project-automation";
import * as appStateModule from "../state/app-state";
import { StateDb } from "../state/state-db";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { TurnRoutingStore } from "../storage/turn-routing-storage";
import { TurnRoutingService } from "../turn-routing";
import { createTempStateDb } from "./sqlite-test-utils";

const M4_ID = "pwr_00000000-0000-4000-8000-000000000004";
const M2_ID = "pwr_00000000-0000-4000-8000-000000000002";
const M5_ID = "pwr_00000000-0000-4000-8000-000000000005";
const REPO = "github.com/pwrdrvr/pwragent";
const ORIGIN = { host: "github.com", owner: "pwrdrvr", repo: "PwrAgent" };
const PROJECT_DIR = canonicalizeNavigationPath("/Users/harold/github/PwrAgnt");
const PROJECT_KEY = `directory:${PROJECT_DIR}`;
const BASE_SOURCE = { ref: "refs/remotes/origin/main", commitOid: "b".repeat(40), found: false };

const BASE_TOML = `[models.decision]
jev_api_key_id = "ak_jevm4account"
jev_model = "jev-latest"

[[api_keys.keys]]
id = "ak_jevm4account"
provider = "typesafe"
name = "M4 Jev"
fingerprint = "m4-jev"
value_sha256_prefix = "abcdef12"
allowed_features = ["decision_jev"]
created_at = "2026-01-01"
updated_at = "2026-01-01"

[[factory.projects]]
project_key = "${PROJECT_KEY}"
tracked = true
workflow = "pr-late"
open_pr_authority = "auto_ready"
automation_mode = "observe"
automation_paused = false
excluded_thread_refs = []
repair_authority = "auto_push"
merge_authority = "observe"
automation_spend_usd = 0
decision_model = "jev-latest"
investigation_model = "gpt-5.4"
review_model = "gpt-5.4"
repair_model = "gpt-5.4"
fallback_model = "gpt-5.3-codex"
`;

function localThread(id: string, gitBranch: string, prNumber?: number): NavigationThreadSummary {
  return {
    id,
    source: "codex",
    title: `M4 ${gitBranch}`,
    primaryGitRepository: REPO,
    gitBranch,
    factoryTurnCwd: `/worktrees/${id}`,
    linkedDirectories: [{
      path: PROJECT_KEY.slice("directory:".length),
      worktreePath: `/worktrees/${id}`,
      repositoryKey: REPO,
      gitBranch,
    }],
    ...(prNumber !== undefined ? {
      prs: [{
        provider: "github.com",
        org: "pwrdrvr",
        repo: "PwrAgent",
        number: prNumber,
        title: `PR #${prNumber}`,
        headRefName: gitBranch,
        state: "open",
        lifecycleState: "open",
        url: `https://github.com/pwrdrvr/PwrAgent/pull/${prNumber}`,
      }],
    } : {}),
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
      path: "/Users/harold/github/PwrAgnt",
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

async function createIntegratedHarness(options: {
  extraToml?: string;
  m2Outcome?: "absent" | "complete" | "scope_denied" | "timeout" | "disconnected";
  m5Online?: boolean;
  m5Pins?: NavigationThreadSummary[];
  localThreads?: NavigationThreadSummary[];
  extraRemoteThreads?: NavigationThreadSummary[];
} = {}) {
  resetAppServerServiceForTests();
  const { tempDir, dbPath } = createTempStateDb("factory-offline-peer-");
  const configPath = path.join(tempDir, "config.toml");
  const db = StateDb.open(dbPath);
  vi.spyOn(appStateModule, "getAppStateDb").mockReturnValue(db);
  await writeFile(configPath, BASE_TOML + (options.extraToml ?? ""));
  const configStore = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
  const routingStore = new TurnRoutingStore(db);

  const localSharedId = "019f0000-0000-7000-8000-000000000401";
  const localMineId = "019f0000-0000-7000-8000-000000000402";
  const localPrHeldId = "019f0000-0000-7000-8000-000000000403";
  const localSharedRef = buildThreadUrl({ backend: "codex", threadId: localSharedId });
  const localMineRef = buildThreadUrl({ backend: "codex", threadId: localMineId });
  const localPrHeldRef = buildThreadUrl({ backend: "codex", threadId: localPrHeldId });

  const state = {
    m2Outcome: options.m2Outcome ?? "absent",
    extraPeers: [] as Array<{ target: { instanceId: string }; label: string; capabilities: string[] }>,
    inventoryCalls: [] as string[],
    m5Online: options.m5Online ?? false,
    m5LiveThreads: [] as FactoryRepoThread[],
    localThreads: options.localThreads ?? [
      localThread(localSharedId, "feat/m5-shared"),
      localThread(localMineId, "feat/m4-work"),
      localThread(localPrHeldId, "feat/m4-pr-dup", 5840),
    ],
    m5Pins: options.m5Pins ?? sevenOfflineM5Pins(),
    extraRemoteThreads: options.extraRemoteThreads ?? [],
  };

  const codexBackend: BackendSummary = {
    kind: "codex",
    available: true,
    capabilities: { startTurn: true, reviewRunner: true },
    account: { accountId: "m4-codex-account", planType: "pro" },
    launchpadOptions: {
      models: [{ id: "gpt-5.4" }, { id: "gpt-5.3-codex" }],
    },
  } as unknown as BackendSummary;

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
  vi.spyOn(desktopSettingsModule, "getDesktopConfigStore").mockReturnValue(configStore);
  vi.spyOn(desktopSettingsModule, "getDesktopSettingsService").mockReturnValue({
    readFactoryDecisionBindings: async () => {
      const jev = factoryDecisionBinding(false, configStore.read("models"), configStore.read("apiKeys").keys);
      return jev ? { jev } : {};
    },
    isForgeEnabled: () => true,
    saveFactoryProjectSetup: async (
      req: { projectKey: string; assignment: NonNullable<Parameters<DesktopConfigStore["write"]>[0]["factory"]>["projectWorkflow"] extends { assignment: infer A } | undefined ? A : never },
      expectedFactoryRevision: string,
      operatorTracking?: boolean,
      expectedDecisionRevision?: string,
      operatorGrants?: readonly import("@pwragent/shared/setup-proposal").FactorySetupGrant[],
      fleetScope?: import("../settings/factory-project-automation").FactorySetupFleetScope,
    ) => {
      const written = await configStore.write(
        { factory: { projectWorkflow: { projectKey: req.projectKey, assignment: req.assignment } } },
        ["factory"],
        { expectedFactoryRevision, operatorTracking, expectedDecisionRevision, operatorGrants, fleetScope },
      );
      return written.values.factory.workflowLibrary!;
    },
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
  vi.spyOn(localService, "readFactoryOwnershipObservation").mockImplementation(async () =>
    indexFactoryOwnershipThreads(state.localThreads),
  );
  vi.spyOn(localService, "readFactoryCachedPeerOwnershipObservation").mockImplementation(async () =>
    indexFactoryOwnershipThreads([...state.m5Pins, ...state.extraRemoteThreads]),
  );
  vi.spyOn(localService, "isPrAutoDispatchAvailable").mockReturnValue(true);

  vi.spyOn(federationRuntimeModule, "getExistingDesktopFederationRuntime").mockReturnValue({
    factoryLocalIdentity: () => ({ instanceId: M4_ID }),
    connectedPeerTargets: () => [
      ...state.extraPeers,
      ...(state.m2Outcome !== "absent"
        ? [{ capabilities: [FACTORY_FEDERATION_CAPABILITY, "thread_navigation"], target: { instanceId: M2_ID }, label: "M2 Max" }]
        : []),
      ...(state.m5Online
        ? [{ capabilities: [FACTORY_FEDERATION_CAPABILITY, "thread_navigation"], target: { instanceId: M5_ID }, label: "M5 Max" }]
        : []),
    ],
    remoteBackend: (target: { instanceId: string }) => ({
      readFactoryPeerLocalItems: async (): Promise<FactoryPeerLocalItemsResponse> => {
        state.inventoryCalls.push(target.instanceId);
        if (target.instanceId === M5_ID) {
          return { items: [], deliveryOwnership: { [REPO]: state.m5LiveThreads } };
        }
        if (state.m2Outcome === "scope_denied") {
          throw Object.assign(new Error("scope denied"), { code: WireErrorCode.ERR_SCOPE_DENIED });
        }
        if (state.m2Outcome === "timeout") {
          throw Object.assign(new Error("timeout"), { code: WireErrorCode.ERR_DEADLINE_EXCEEDED });
        }
        if (state.m2Outcome === "disconnected") {
          throw Object.assign(new Error("disconnected"), { code: WireErrorCode.ERR_PEER_DISCONNECTED });
        }
        return { items: [], deliveryOwnership: { [REPO]: [] } };
      },
    }),
  } as unknown as ReturnType<typeof federationRuntimeModule.getExistingDesktopFederationRuntime>);

  const readRegisteredPolicy = async () => ({
    directory: PROJECT_KEY.slice("directory:".length),
    origin: ORIGIN,
    ...parseFactoryPolicy(undefined, BASE_SOURCE, configStore.read("factory").projectPolicies?.[PROJECT_KEY]),
  });

  const reconciler = createFactorySetupReconciler({
    readRegisteredPolicy,
    environment: (key, origin) => appServerService.readFactoryReconciliationEnvironment(key, origin),
    head: async () => "a".repeat(40),
    skills: async () => [...FACTORY_PR_LATE_SKILLS],
    save: async ({ projectKey, assignment, revision, decisionRevision, grants, preserveTracking, fleetScope }) => {
      await appServerService.saveFactorySetupAssignment(
        projectKey, assignment, revision, preserveTracking, decisionRevision, grants, fleetScope,
      );
    },
  });

  const readSetup = async (key: string) => {
    const parsed = await readRegisteredPolicy();
    const env = await appServerService.readFactorySetupEnvironment(key, parsed.origin);
    return projectSetupSnapshot(key, env, parsed);
  };

  const setupPorts: FactoryProjectSetupPorts = {
    readRegisteredPolicy,
    environment: (key, origin) => appServerService.readFactorySetupEnvironment(key, origin),
    authorizedAgent: async () => true,
    readLibrary: () => configStore.read("factory").workflowLibrary ?? { workflows: [], snippets: [], assignments: {} },
    saveAssignment: (key, assignment, revision, _tracking, decisionRevision) =>
      appServerService.saveFactorySetupAssignment(key, assignment, revision, undefined, decisionRevision),
    listSkills: async () => [],
    readLoopConfig: () => undefined,
    linearDiscovery: () => "missing",
    enroll: async () => defaultFactoryDeliveryLoopConfig(PROJECT_KEY),
  };

  const routing = new TurnRoutingService(routingStore, undefined, async () => undefined, () => false);
  routing.factory = { registry, readSetup, now: () => 1_700_000_000_000 };

  return {
    state,
    configStore,
    reconciler,
    readSetup,
    setupPorts,
    routing,
    localSharedRef,
    localMineRef,
    localPrHeldRef,
    async close() {
      configStore.dispose();
      db.close();
      vi.restoreAllMocks();
      resetAppServerServiceForTests();
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

describe("offline peer ownership across setup, reconciliation, routing, and dispatch", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetAppServerServiceForTests();
  });

  it("M4 1.6.41 repro: offline M5 with seven pinned summaries allows $5 Jev/semi-auto setup, readback, and routing while holding M5 branches/PRs", async () => {
    const harness = await createIntegratedHarness({ m2Outcome: "absent", m5Online: false });
    try {
      // 1. read_factory_project_setup succeeds with ownership.complete=true and names M5's held work.
      const readBefore = await handleFactoryProjectSetup(harness.setupPorts, {
        operation: "read_factory_project_setup",
        args: { projectKey: PROJECT_KEY },
        context: {},
      });
      expect(readBefore.ok).toBe(true);
      if (readBefore.ok) {
        expect(readBefore.data).toMatchObject({
          status: "complete",
          ownership: {
            complete: true,
            warnings: [expect.stringContaining("M5 Max is offline")],
            heldThreads: {
              [harness.localSharedRef]: expect.stringContaining("M5 Max"),
              [harness.localPrHeldRef]: expect.stringContaining("#5840"),
            },
          },
          setupRoute: { canConfigure: true },
          eligibleThreadRefs: [harness.localMineRef],
        });
      }

      // 2. setup_discover ($5 daily, Jev, semi-auto) is NOT blocked by offline M5.
      const preferences = { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.5, semiAuto: true };
      const plan = await harness.reconciler.plan(PROJECT_KEY, preferences);
      expect(plan.prerequisites).toEqual([]);
      expect(offeredSetupGrants(plan)).toEqual(
        expect.arrayContaining(["daily_spend", "decision_calls", "coding_turns"]),
      );

      // 3. Operator approval & readback succeed without widening auto_merge_low.
      const applied = await harness.reconciler.apply(
        plan,
        [...plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
        undefined,
        { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.5 },
      );
      expect(applied.status).toBe("applied");
      expect(applied.remaining).toEqual([]);
      const readback = Object.fromEntries(applied.readback.map(({ setting, value }) => [setting, value]));
      expect(readback).toMatchObject({
        effectiveMode: "semi_auto",
        automationMode: "live",
        effectiveSpendUsd: 5,
        effectiveTurnMaxUsd: 0.5,
        effectiveJevMaxUsd: 0.03,
        mergeAuthority: "observe",
        eligibleThreads: 1,
        ownerVerified: true,
      });

      // 4. routing_rule_list and routing_rule_test work on M4's own eligible thread and hold M5's branches/PRs with clear diagnostics.
      const listed = await factoryRuleOperation(harness.routing, "routing_rule_list", { projectKey: PROJECT_KEY }, async () => true);
      expect(listed).toMatchObject({ projectKey: PROJECT_KEY });

      const eligiblePreview = await factoryRuleOperation(harness.routing, "routing_rule_test", {
        projectKey: PROJECT_KEY,
        threadRef: harness.localMineRef,
        context: { backend: "codex", role: "investigation", stepKind: "prompt" },
      }, async () => true);
      expect(eligiblePreview).toMatchObject({ effective: { backend: "codex", model: "gpt-5.4" } });

      const heldBranchPreview = await factoryRuleOperation(harness.routing, "routing_rule_test", {
        projectKey: PROJECT_KEY,
        threadRef: harness.localSharedRef,
        context: { backend: "codex", role: "investigation", stepKind: "prompt" },
      }, async () => true);
      expect(heldBranchPreview).toEqual({
        source: "held",
        diagnostics: ["Held while M5 Max is offline (feat/m5-shared stays with M5 Max)."],
      });

      const heldPrPreview = await factoryRuleOperation(harness.routing, "routing_rule_test", {
        projectKey: PROJECT_KEY,
        threadRef: harness.localPrHeldRef,
        context: { backend: "codex", role: "investigation", stepKind: "prompt" },
      }, async () => true);
      expect(heldPrPreview).toEqual({
        source: "held",
        diagnostics: ["Held while M5 Max is offline (#5840 stays with M5 Max)."],
      });

      // Prototype keys and backend mismatches never leak non-strings or peer-offline messages.
      for (const protoKey of ["toString", "constructor", "__proto__"]) {
        const protoPreview = await factoryRuleOperation(harness.routing, "routing_rule_test", {
          projectKey: PROJECT_KEY,
          threadRef: protoKey,
          context: { backend: "codex", role: "investigation", stepKind: "prompt" },
        }, async () => true);
        expect(protoPreview).toEqual({
          source: "held",
          diagnostics: ["Thread excluded or unavailable on this owner."],
        });
      }
      const wrongBackendPreview = await factoryRuleOperation(harness.routing, "routing_rule_test", {
        projectKey: PROJECT_KEY,
        threadRef: harness.localSharedRef,
        context: { backend: "claude", role: "investigation", stepKind: "prompt" },
      }, async () => true);
      expect(wrongBackendPreview).toEqual({
        source: "held",
        diagnostics: ["Thread excluded or unavailable on this owner."],
      });

      // 5. Launch authority allows M4's own unrelated thread and refuses M5's held threads.
      const authority = factoryLaunchAuthority({
        readSetup: harness.readSetup,
        leaseHeld: () => true,
        primaryRepository: async () => "pwrdrvr/PwrAgent",
        store: {
          used: () => 0,
          reserve: () => true,
          settle: () => undefined,
          release: () => undefined,
        } as unknown as Parameters<typeof factoryLaunchAuthority>[0]["store"],
      });
      expect(await authority.readAutomation(PROJECT_KEY, harness.localMineRef)).toMatchObject({
        mode: "live", spendUsd: 5, mergeAuthority: "observe",
      });
      expect(await authority.readAutomation(PROJECT_KEY, harness.localSharedRef)).toBeUndefined();
      expect(await authority.readAutomation(PROJECT_KEY, harness.localPrHeldRef)).toBeUndefined();

      // 6. Delivery loop ownership STILL fences issues matching M5's offline threads and never auto-adopts them.
      const deliveryThreads = await appServerService.readFactoryDeliveryRepoThreads(PROJECT_KEY, "M4");
      const issues: FactoryDeliveryLoopIssueInput[] = [
        {
          id: "pwr-401",
          key: "PWR-401",
          title: "Issue owned by offline M5 pin",
          state: "todo",
          labels: [],
          updatedAt: 1,
          blockedBy: [],
          branchName: "feat/m5-shared",
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
        {
          id: "pwr-402",
          key: "PWR-402",
          title: "Unrelated local issue",
          state: "todo",
          labels: [],
          updatedAt: 1,
          blockedBy: [],
          branchName: "feat/fresh-work",
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
        },
      ];
      const ownership = projectFactoryDeliveryOwnership({
        issues,
        threads: deliveryThreads,
        openPullRequests: [],
        trackUnownedInProgress: true,
      });
      expect(ownership.holds.get("pwr-401")?.kind).toBe("external_thread");
      expect(ownership.holds.get("pwr-402")).toBeUndefined();
      for (const external of ownership.threads) {
        if (external.threadRef === harness.localSharedRef || external.status === "offline") {
          expect(external.adoptableIssueKeys).not.toContain("PWR-401");
        }
      }

      // Already-adopted local thread overlapping an offline peer reports external_thread (not checkout drift).
      const adoptedOverlap = projectFactoryDeliveryOwnership({
        issues: [{
          id: "pwr-403",
          key: "PWR-403",
          title: "Adopted issue overlapping offline M5 branch",
          state: "in_progress",
          labels: [],
          updatedAt: 1,
          blockedBy: [],
          branchName: "feat/m5-shared",
          adoptedThread: true,
          owningThreadId: harness.localSharedRef,
          owningWorktreePath: `/worktrees/019f0000-0000-7000-8000-000000000401`,
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
        }],
        threads: deliveryThreads,
        openPullRequests: [],
        trackUnownedInProgress: true,
      });
      expect(adoptedOverlap.holds.get("pwr-403")).toMatchObject({
        kind: "external_thread",
        threadRef: buildThreadUrl({ backend: "codex", threadId: "019f0000-0000-7000-8000-000000000501", instanceId: M5_ID }),
      });
    } finally {
      await harness.close();
    }
  });

  it("preserves shared fleet budget fences and allows owner-local setup when offline non-member M5 has pins", async () => {
    const fleetToml = `
[factory.enrollment]
daily_spend_usd = 5

[[factory.fleet]]
repository_key = "${REPO}"
project_key = "${PROJECT_KEY}"
revision = 1
updated_at = 1
updated_by = "${M4_ID}"
members = ["${M4_ID}", "${M2_ID}"]
daily_budget_usd = 5
share_coordinator = "${M4_ID}"
share_epoch = 1
share_sequence = 1
share_ceiling_usd = 5
share_usd = 2.5
`;
    const harness = await createIntegratedHarness({
      extraToml: fleetToml,
      m2Outcome: "complete",
      m5Online: false,
    });
    try {
      expect(factoryFleetSpendLimit(harness.configStore.read("factory"), {
        projectKey: PROJECT_KEY, repositoryKey: REPO,
      }, M4_ID)).toBe(2.5);

      const plan = await harness.reconciler.plan(PROJECT_KEY, {
        dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.5, semiAuto: true,
      });
      expect(plan.prerequisites).toEqual([]);
      expect(plan.spending?.limits).toContainEqual({ source: "fleet", usd: 2.5 });

      const applied = await harness.reconciler.apply(
        plan,
        [...plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
        undefined,
        { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.5 },
      );
      expect(applied.status).toBe("applied");
      const readback = Object.fromEntries(applied.readback.map(({ setting, value }) => [setting, value]));
      // Effective spend stays bounded by M4's $2.50 shared fleet share, never widened to $5.
      expect(readback.effectiveSpendUsd).toBe(2.5);

      const readAfter = await handleFactoryProjectSetup(harness.setupPorts, {
        operation: "read_factory_project_setup",
        args: { projectKey: PROJECT_KEY },
        context: {},
      });
      expect(readAfter.ok).toBe(true);
      if (readAfter.ok) {
        expect(readAfter.data).toMatchObject({
          ownership: {
            complete: true,
            warnings: [expect.stringContaining("M5 Max is offline (not in this shared project)")],
          },
        });
      }
    } finally {
      await harness.close();
    }
  });

  it("checks only eligible peers and keeps cached ownership until a capable reconnect answers", async () => {
    const harness = await createIntegratedHarness({ m2Outcome: "complete" });
    const { state, readSetup, localMineRef, localSharedRef, localPrHeldRef } = harness;
    try {
      state.extraPeers = [
        { target: { instanceId: "viewer" }, label: "Viewer", capabilities: ["thread_navigation"] },
        { target: { instanceId: "guest" }, label: "Guest", capabilities: ["unrelated_capability"] },
      ];
      const offline = await readSetup(PROJECT_KEY);
      expect(state.inventoryCalls).toEqual([M2_ID]);
      expect(offline.ownership.complete).toBe(true);
      expect(offline.eligibleThreadRefs).toEqual([localMineRef]);
      expect(offline.ownership.warnings).toEqual([
        expect.stringContaining("M5 Max is offline"),
        expect.stringContaining("1 of 3 connected peers"),
      ]);
      const notice = offline.ownership.warnings[1]!;
      expect(notice).toContain("Viewer (missing factory_federation_v1)");
      expect(notice).toContain("Guest (missing factory_federation_v1 and thread_navigation)");
      expect(notice).not.toContain("unrelated_capability");

      // A connected pin is not an authoritative empty inventory.
      state.extraPeers = [{ target: { instanceId: M5_ID }, label: "M5 Max", capabilities: [FACTORY_FEDERATION_CAPABILITY] }];
      state.m5Pins = sevenOfflineM5Pins("M5 Max");
      const partial = await readSetup(PROJECT_KEY);
      expect(state.inventoryCalls).toEqual([M2_ID, M2_ID]);
      expect(partial.ownership.complete).toBe(true);
      expect(partial.ownership.warnings).toEqual([expect.stringContaining("M5 Max (missing thread_navigation)")]);
      expect(partial.eligibleThreadRefs).toEqual([localMineRef]);
      expect(partial.ownership.heldThreads?.[localSharedRef]).toContain("M5 Max");
      expect(partial.ownership.heldThreads?.[localPrHeldRef]).toContain("#5840");

      state.m2Outcome = "scope_denied";
      const denied = await readSetup(PROJECT_KEY);
      expect(denied.ownership.complete).toBe(false);
      expect(denied.ownership.blockingWarningCount).toBe(1);
      expect(denied.ownership.warnings).toEqual([
        expect.stringContaining("ERR_SCOPE_DENIED"), ...partial.ownership.warnings,
      ]);

      state.extraPeers = [];
      state.m2Outcome = "complete";
      state.m5Online = true;
      const live = await readSetup(PROJECT_KEY);
      expect(state.inventoryCalls).toEqual([M2_ID, M2_ID, M2_ID, M2_ID, M5_ID]);
      expect(live.ownership).toEqual({ complete: true, warnings: [] });
      expect(live.eligibleThreadRefs).toEqual(expect.arrayContaining([localMineRef, localSharedRef, localPrHeldRef]));
    } finally {
      await harness.close();
    }
  });

  it("bounds skipped peer diagnostics independently of connection order and label length", async () => {
    const harness = await createIntegratedHarness({ m5Pins: [] });
    try {
      harness.state.extraPeers = Array.from({ length: 100 }, (_, index) => ({
        target: { instanceId: String(index) }, label: `Peer ${index}\n${"x".repeat(500)}`, capabilities: [],
      }));
      const { ownership } = await harness.readSetup(PROJECT_KEY);
      expect(ownership.complete).toBe(true);
      expect(ownership.warnings).toEqual([expect.stringContaining("0 of 100 connected peers")]);
      expect(ownership.warnings[0]).toContain("95 more");
      expect(ownership.warnings[0]).not.toMatch(/\n|x{80}/);
      expect(ownership.warnings[0]!.length).toBeLessThan(800);
      harness.state.extraPeers.reverse();
      expect((await harness.readSetup(PROJECT_KEY)).ownership).toEqual(ownership);
      expect(harness.state.inventoryCalls).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it("combined M2 connected ERR_SCOPE_DENIED + M5 offline keeps blockingWarningCount focused on M2 while holding M5 branches", async () => {
    const harness = await createIntegratedHarness({ m2Outcome: "scope_denied", m5Online: false });
    try {
      const plan = await harness.reconciler.plan(PROJECT_KEY, {
        dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.5, semiAuto: true,
      });
      expect(plan.prerequisites.length).toBeGreaterThan(0);
      const reason = plan.prerequisites[0]!.reason;
      // Blocking hold names M2's ERR_SCOPE_DENIED and does NOT blame offline M5's notice.
      expect(reason).toContain("M2 Max");
      expect(reason).toContain("ERR_SCOPE_DENIED");
      expect(reason).not.toContain("M5 Max is offline");
      expect(plan.spending?.holds.some((hold) => hold.reason === reason)).toBe(true);

      // Routing rechecks authorization and reports M2's ERR_SCOPE_DENIED (not M5's offline notice).
      await expect(factoryRuleOperation(harness.routing, "routing_rule_test", {
        projectKey: PROJECT_KEY,
        threadRef: harness.localMineRef,
        context: { backend: "codex", role: "investigation", stepKind: "prompt" },
      }, async () => false)).rejects.toThrow("Routing access denied.");

      await expect(factoryRuleOperation(harness.routing, "routing_rule_test", {
        projectKey: PROJECT_KEY,
        threadRef: harness.localMineRef,
        context: { backend: "codex", role: "investigation", stepKind: "prompt" },
      }, async () => true)).rejects.toThrow(/Factory routing requires verified ownership\..*M2 Max.*ERR_SCOPE_DENIED/);

      // Once M2 recovers while M5 remains offline, setup and routing immediately unblock for unrelated work,
      // while M5's branches remain held.
      harness.state.m2Outcome = "complete";
      const recoveredPlan = await harness.reconciler.plan(PROJECT_KEY, {
        dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.5, semiAuto: true,
      });
      expect(recoveredPlan.prerequisites).toEqual([]);
      const setupAfter = await harness.readSetup(PROJECT_KEY);
      expect(setupAfter.ownership.complete).toBe(true);
      expect(setupAfter.eligibleThreadRefs).toEqual([harness.localMineRef]);
      expect(setupAfter.ownership.heldThreads?.[harness.localSharedRef]).toContain("M5 Max");
    } finally {
      await harness.close();
    }
  });

  it("confirmFactoryLaunch blocks a local branch held by an offline non-member peer even if the peer went offline after setup read", async () => {
    resetAppServerServiceForTests();
    const localId = "019f0000-0000-7000-8000-000000000401";
    const localRef = buildThreadUrl({ backend: "codex", threadId: localId });
    const headOid = "a".repeat(40);
    const worktreePath = "/worktrees/m4-shared";
    const service = appServerService as unknown as {
      resolveFactoryProject(key: string): Promise<{ path: string; origin: typeof ORIGIN & { remoteName?: string } }>;
      readFactoryDeliveryRepoThreads(key: string, label: string): Promise<FactoryRepoThread[]>;
      readDependencyPrerequisiteActivity(): Promise<{ working: boolean; latestStatus: string }>;
      confirmFactoryLaunch(
        item: Record<string, unknown>,
        selected: { step: { id: string; kind: string; label: string; gate: string }; resume: boolean; reconcileOnly: boolean },
      ): Promise<unknown>;
    };
    const registry = {
      isThreadLocked: async () => false,
      resolveThreadWorkspaceCwd: async () => worktreePath,
      reviewsInProgress: () => [],
    } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>;
    vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue(registry);
    vi.spyOn(service, "resolveFactoryProject").mockResolvedValue({ path: PROJECT_KEY.slice("directory:".length), origin: ORIGIN });
    vi.spyOn(service, "readDependencyPrerequisiteActivity").mockResolvedValue({ working: false, latestStatus: "completed" });
    vi.spyOn(factoryBranchEvidence, "readFactoryDeliveryRemote").mockResolvedValue(ORIGIN);
    vi.spyOn(factoryLocalDelivery, "localDeliveryGit").mockResolvedValue(headOid);

    vi.spyOn(service, "readFactoryDeliveryRepoThreads").mockResolvedValue([
      {
        threadRef: localRef,
        title: "Local",
        hostLabel: "M4",
        status: "idle",
        adoptionAllowed: true,
        worktreePath,
        branches: ["feat/m5-shared"],
        issueReferences: [],
        pullRequests: [],
      },
      {
        threadRef: buildThreadUrl({ backend: "codex", threadId: "019f0000-0000-7000-8000-000000000501", instanceId: M5_ID }),
        title: "M5 offline",
        hostLabel: "M5 Max",
        status: "offline",
        adoptionAllowed: false,
        branches: ["feat/m5-shared"],
        issueReferences: [],
        pullRequests: [],
      },
    ]);

    await expect(service.confirmFactoryLaunch(
      {
        projectKey: PROJECT_KEY,
        backend: "codex",
        threadId: localId,
        threadRef: localRef,
        worktreePath,
        branch: "feat/m5-shared",
        baseBranch: "main",
        headOid,
        git: { baseTipCommit: "b".repeat(40), dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: 1, dirtyAdditions: 0, dirtyDeletions: 0 },
      },
      { step: { id: "review", kind: "review", label: "Review", gate: "auto" }, resume: false, reconcileOnly: false },
    )).rejects.toThrow("Factory could not confirm a single idle owner on the intended branch.");
  });

  it("confirmFactoryLaunch still blocks L1 when competing local checkout L2 is held by an offline peer on a separate PR", async () => {
    const l1Id = "019f0000-0000-7000-8000-000000000411";
    const l2Id = "019f0000-0000-7000-8000-000000000412";
    const l1Ref = buildThreadUrl({ backend: "codex", threadId: l1Id });
    const l2Ref = buildThreadUrl({ backend: "codex", threadId: l2Id });
    const headOid = "a".repeat(40);
    const harness = await createIntegratedHarness({
      m2Outcome: "absent",
      m5Online: false,
      localThreads: [
        localThread(l1Id, "feat/shared"),
        localThread(l2Id, "feat/shared", 99),
      ],
      m5Pins: [
        pinnedOfflineSummary("019f0000-0000-7000-8000-000000000599", M5_ID, "M5 Max", {
          gitBranch: "feat/other-m5", prNumber: 99, prHeadBranch: "feat/other-m5",
        }),
      ],
    });
    try {
      const service = appServerService as unknown as {
        resolveFactoryProject(key: string): Promise<{ path: string; origin: typeof ORIGIN & { remoteName?: string } }>;
        readDependencyPrerequisiteActivity(): Promise<{ working: boolean; latestStatus: string }>;
        confirmFactoryLaunch(
          item: Record<string, unknown>,
          selected: { step: { id: string; kind: string; label: string; gate: string }; resume: boolean; reconcileOnly: boolean },
        ): Promise<unknown>;
      };
      const baseRegistry = registryModule.getDesktopBackendRegistry();
      vi.spyOn(registryModule, "getDesktopBackendRegistry").mockReturnValue({
        ...baseRegistry,
        isThreadLocked: async () => false,
        resolveThreadWorkspaceCwd: async (_backend: string, threadId: string) => `/worktrees/${threadId}`,
        reviewsInProgress: () => [],
      } as unknown as ReturnType<typeof registryModule.getDesktopBackendRegistry>);
      vi.spyOn(service, "resolveFactoryProject").mockResolvedValue({ path: PROJECT_DIR, origin: ORIGIN });
      vi.spyOn(service, "readDependencyPrerequisiteActivity").mockResolvedValue({ working: false, latestStatus: "completed" });
      vi.spyOn(factoryBranchEvidence, "readFactoryDeliveryRemote").mockResolvedValue(ORIGIN);
      vi.spyOn(factoryLocalDelivery, "localDeliveryGit").mockResolvedValue(headOid);

      // L1 must NOT bypass otherPublisher just because L2 is held by offline M5 on PR #99.
      await expect(service.confirmFactoryLaunch(
        {
          projectKey: PROJECT_KEY,
          backend: "codex",
          threadId: l1Id,
          threadRef: l1Ref,
          worktreePath: `/worktrees/${l1Id}`,
          branch: "feat/shared",
          baseBranch: "main",
          headOid,
          git: { baseTipCommit: "b".repeat(40), dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: 1, dirtyAdditions: 0, dirtyDeletions: 0 },
        },
        { step: { id: "review", kind: "review", label: "Review", gate: "auto" }, resume: false, reconcileOnly: false },
      )).rejects.toThrow("Factory could not confirm a single idle owner on the intended branch.");

      // L2 itself is also refused because offline M5 holds PR #99 (offlineHoldReason set).
      await expect(service.confirmFactoryLaunch(
        {
          projectKey: PROJECT_KEY,
          backend: "codex",
          threadId: l2Id,
          threadRef: l2Ref,
          worktreePath: `/worktrees/${l2Id}`,
          branch: "feat/shared",
          baseBranch: "main",
          headOid,
          git: { baseTipCommit: "b".repeat(40), dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: 1, dirtyAdditions: 0, dirtyDeletions: 0 },
        },
        { step: { id: "review", kind: "review", label: "Review", gate: "auto" }, resume: false, reconcileOnly: false },
      )).rejects.toThrow("Factory could not confirm a single idle owner on the intended branch.");
    } finally {
      await harness.close();
    }
  });
});
