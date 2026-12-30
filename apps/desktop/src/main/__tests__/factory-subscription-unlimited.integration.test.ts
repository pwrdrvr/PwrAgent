import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFactoryCost } from "@pwragent/owner-core/factory-day-cost";
import { defaultFactoryPolicy, parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  deriveLocalPrePrPlan,
  disposeLocalThread,
  FACTORY_PR_LATE_SKILLS,
  FactoryDailyLimitReached,
  factoryDailyLimitReason,
  resolveEffectiveProjectWorkflow,
  resolveFactoryProjectAutomation,
  type FactoryLocalItem,
  type FactoryProjectSetupSnapshot,
  type FactoryProjectWorkflowAssignment,
} from "@pwragent/shared/factory-workflow";
import type { FactorySetupGrant, FactorySpendingApproval, SetupProposal } from "@pwragent/shared/setup-proposal";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { setupTools } from "../agent-tools/pwragent-setup-tools";
import { createFactoryAutomaticScheduler, type FactoryAutomaticSchedulerPorts, type FactoryLaunchInput } from "../factory-automatic-scheduler";
import { createFactoryLaunchRecovery } from "../factory-launch-recovery";
import { createFactoryAgentToolsHandler, handleFactoryProjectSetup } from "../factory/factory-agent-tools-service";
import { factoryLaunchAuthority } from "../factory/factory-launch-authority";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { resolveFactoryLaunchPlan } from "../factory/factory-local-threads";
import {
  factoryModelPlan,
  factorySetupModelCatalog,
  operatorProjectSetup,
  projectSetupSnapshot,
  type FactorySetupEnvironment,
} from "../factory/factory-project-setup";
import { codingTargets, type CodingOwner } from "../factory/factory-selection-policy";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { factoryDecisionBinding, raisesProjectAutomation } from "../settings/factory-project-automation";
import { StateDb } from "../state/state-db";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { createSimulatedClock } from "./helpers/dst-kit";
import { fixture as recoveryFixture } from "./helpers/factory-recovery";
import { caller, fixture as proposalFixture, project as projectKey } from "./helpers/setup-proposal-fixture";
import { createTempStateDb, openInMemoryStateDb } from "./sqlite-test-utils";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 28, 0, 5);
const headOid = "a".repeat(40);
const baseOid = (day: number) => day.toString(16).padStart(40, "b");
const directory = projectKey.slice("directory:".length);
const threadId = "pwr-1044";
const threadRef = buildThreadUrl({ backend: "codex", threadId });
const late = BUILTIN_FACTORY_WORKFLOWS.find((workflow) => workflow.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanups.splice(0)) await close();
});

const jevToml = `[models.decision]
jev_api_key_id = "ak_jevfixture"
jev_model = "jev-latest"

[[api_keys.keys]]
id = "ak_jevfixture"
provider = "typesafe"
name = "Jev Fixture"
fingerprint = "fixture"
value_sha256_prefix = "abcdef12"
allowed_features = ["decision_jev"]
created_at = "2026-01-01"
updated_at = "2026-01-01"
`;

function projectToml(extra = "") {
  return `${jevToml}
[[factory.projects]]
project_key = ${JSON.stringify(projectKey)}
tracked = true
workflow = "pr-late"
open_pr_authority = "ask"
automation_mode = "observe"
automation_paused = false
excluded_thread_refs = []
repair_authority = "ask"
merge_authority = "observe"
automation_spend_usd = 0
decision_model = "jev-latest"
${extra}`;
}

function codexSubBackend(extra: Partial<BackendSummary> = {}): BackendSummary {
  return {
    kind: "codex",
    available: true,
    account: { type: "chatgpt", accountId: "codex-sub-acct", planType: "pro" },
    rateLimits: [{ name: "Weekly", usedPercent: 20 }],
    launchpadOptions: {
      models: ["gpt-5.4", "gpt-5.4-backup"].map((id) => ({
        id, supportsReasoning: true, reasoningEfforts: ["high", "medium"], contextWindow: 200_000,
      })),
    },
    ...extra,
  } as BackendSummary;
}

function claudeSubBackend(extra: Partial<BackendSummary> = {}): BackendSummary {
  return {
    kind: "claude",
    available: true,
    account: { accountId: "claude-sub-acct", planType: "max_5x" },
    claudeExtraUsage: { enabled: false },
    rateLimits: [{ name: "Weekly", usedPercent: 20 }],
    claude: { authMethod: "claude-account", authStatus: "signed-in" },
    launchpadOptions: {
      models: ["claude-opus-4-6"].map((id) => ({ id, contextWindow: 200_000 })),
    },
    ...extra,
  } as BackendSummary;
}

/**
 * Real scheduler + real SQLite workflow run store + real SQLite launch spend store + virtual UTC clock.
 * Models the exact 1.6.47 scenario: $500 setup, PwrAgent $60 default, $35 per-turn max, and daily base moves.
 */
function createMovedBaseSimulation(options: {
  codingBudgetMode: "capped" | "unlimited";
  turnMaxUsd?: number;
  setupUsd?: number;
  explicitLimitUsd?: number;
  explicitLimitSource?: "repository" | "machine" | "fleet";
  settleInvestigateUsd?: number;
  paused?: boolean;
}) {
  const db = openInMemoryStateDb();
  cleanups.push(() => db.close());
  const clock = createSimulatedClock(T0);
  const runStore = new SqliteFactoryWorkflowRunStore(db);
  const spendStore = new SqliteFactoryLaunchSpendStore(db);
  let currentBase = baseOid(1);
  let currentMode = options.codingBudgetMode;
  let currentTurnMax = options.turnMaxUsd;
  let currentSetupUsd = options.setupUsd ?? 500;
  let currentExplicitLimitUsd = options.explicitLimitUsd;
  let currentExplicitSource = options.explicitLimitSource;
  let currentPaused = options.paused ?? false;

  const effectiveLimit = () => {
    const limits: { source: "setup" | "repository" | "machine" | "fleet" | "default"; usd: number }[] = [
      { source: "setup", usd: currentSetupUsd },
    ];
    if (currentExplicitLimitUsd !== undefined && currentExplicitSource) {
      limits.push({ source: currentExplicitSource, usd: currentExplicitLimitUsd });
    } else {
      limits.push({ source: "default", usd: 60 });
    }
    return limits.reduce((best, item) => (item.usd < best.usd ? item : best));
  };

  const isEffectiveUnlimited = () =>
    currentMode === "unlimited" && !currentPaused && currentSetupUsd > 0 && currentExplicitLimitUsd === undefined;

  const buildSetup = (): FactoryProjectSetupSnapshot => {
    const limit = effectiveLimit();
    const automation = {
      ...resolveFactoryProjectAutomation(),
      mode: "live" as const,
      paused: currentPaused,
      spendUsd: limit.usd,
      ...(currentTurnMax !== undefined ? { turnMaxUsd: currentTurnMax } : {}),
      ...(currentMode === "unlimited" ? { codingBudgetMode: "unlimited" as const } : {}),
      models: { investigation: "gpt-5.4", review: "gpt-5.4", repair: "gpt-5.4", decision: "jev-latest" },
    };
    const assignment: FactoryProjectWorkflowAssignment = {
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      openPrAuthority: "ask",
      attestedPlanDigest: "plan-1",
      automation,
    };
    const workflow = resolveEffectiveProjectWorkflow(projectKey, { workflows: [], snippets: [], assignments: { [projectKey]: assignment } });
    return {
      projectKey,
      tracked: true,
      revision: "r1",
      openPrAuthority: "ask",
      automation,
      assignment,
      owner: { instanceId: "local", label: "Local" },
      eligibleThreadRefs: [threadRef],
      ownership: { complete: true, warnings: [] },
      plan: { digest: "plan-1", holds: [], summaries: ["Codex · gpt-5.4"] },
      localPolicy: { autopilotMode: "semi_auto" },
      effectiveMode: "semi_auto",
      workflow,
      profileWorkflow: workflow,
      preview: [],
      codingBudget: {
        mode: currentMode,
        effectiveUnlimited: isEffectiveUnlimited(),
        ...(currentExplicitLimitUsd !== undefined && currentMode === "unlimited"
          ? { holdReason: `Explicit ${currentExplicitSource} daily limit ($${currentExplicitLimitUsd.toFixed(2)}) cannot be bypassed.` }
          : {}),
      },
    };
  };

  const ledger = factoryLaunchSpend(
    spendStore,
    async () => {
      const limit = effectiveLimit();
      return {
        spendUsd: limit.usd,
        planDigest: "plan-1",
        limitSource: limit.source,
        unlimitedCoding: isEffectiveUnlimited(),
      };
    },
    () => clock.now(),
    () => currentExplicitLimitUsd ?? currentSetupUsd,
    undefined,
    () => currentExplicitLimitUsd,
  );

  const startedSteps: { day: number; stepId: string; baseOid: string }[] = [];
  const refusals: { day: number; stepId: string; reason: string }[] = [];
  let currentThreadId = threadId;

  const discoverItem = (): FactoryLocalItem => {
    const setup = buildSetup();
    const run = runStore.get("codex", currentThreadId);
    const { policyKey, steps } = resolveFactoryLaunchPlan(
      projectKey, directory, "pwr-1044", "origin/main",
      { workflows: [], snippets: [], assignments: { [projectKey]: setup.assignment } },
      setup.workflow,
    );
    const git = {
      baseTipCommit: currentBase,
      dirtyFiles: 0,
      untrackedFiles: 0,
      dirtyDeletions: 0,
      dirtyAdditions: 0,
      unpushedCommits: 1,
      baseAheadCommitCount: 1,
      baseBehindCommitCount: 0,
    };
    const review = { status: "none" as const, open: 0, rounds: 0 };
    const { plan, badges } = deriveLocalPrePrPlan(
      { workflowId: BUILTIN_PR_LATE_WORKFLOW_ID, policyKey, branchReady: true, headOid, agentRunning: false, git, review },
      steps,
      run,
    );
    return {
      key: `thread:codex:${currentThreadId}`,
      backend: "codex",
      threadId: currentThreadId,
      threadRef: buildThreadUrl({ backend: "codex", threadId: currentThreadId }),
      projectKey,
      ownerProjectKey: projectKey,
      projectLabel: "Orchard",
      title: "PWR-1044",
      detached: false,
      branch: "pwr-1044",
      baseBranch: "origin/main",
      worktreePath: directory,
      headOid,
      agentRunning: false,
      lastActivityAt: clock.now(),
      git,
      review,
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      workflowName: late.name,
      policyKey,
      prMode: "late",
      plan,
      badges,
      run,
      disposition: disposeLocalThread({
        plan, autopilotMode: "semi_auto", headOid, agentRunning: false, now: clock.now(), run,
      }),
    };
  };

  const ports: FactoryAutomaticSchedulerPorts = {
    discover: async () => [discoverItem()],
    store: {
      get: (backend, id) => runStore.get(backend, id),
      compareAndSet: (expected, next) => runStore.compareAndSet(expected, next),
    },
    ready: () => true,
    confirm: async () => {},
    now: () => clock.now(),
    failed: () => {},
    owner: {
      readSetup: async () => buildSetup(),
      onTerminal: () => {},
      advance: async (input: FactoryLaunchInput) => {
        await input.authorize();
        if (input.step.kind === "prompt" || input.step.kind === "review") {
          const unlimitedCoding = input.codingBudget?.effectiveUnlimited === true;
          const maxUsd = unlimitedCoding ? 0 : (input.automation.turnMaxUsd ?? 0);
          try {
            const settle = await ledger.reserveSpend({
              projectKey: input.projectKey,
              threadRef: input.item.threadRef,
              claimId: input.claimId,
              planDigest: input.planDigest,
              maxUsd,
              kind: input.step.kind === "review" ? "review" : "investigation",
              unlimitedCoding,
            });
            startedSteps.push({
              day: Math.floor((clock.now() - T0) / DAY) + 1,
              stepId: input.step.id,
              baseOid: input.baseOid,
            });
            // In production coding turns never report a verified marginal charge unless explicitly settled.
            if (!unlimitedCoding && input.step.id === "investigate" && options.settleInvestigateUsd !== undefined) {
              await settle(options.settleInvestigateUsd);
            }
          } catch (error) {
            if (error instanceof FactoryDailyLimitReached) {
              const reason = factoryDailyLimitReason(error, ", then resume");
              refusals.push({ day: Math.floor((clock.now() - T0) / DAY) + 1, stepId: input.step.id, reason });
              return { status: "deferred", reason, until: error.until };
            }
            throw error;
          }
          return {
            status: "completed",
            evidence: {
              stepId: input.step.id,
              headOid: input.headOid,
              baseOid: input.baseOid,
              policyKey: input.policyKey,
              at: clock.now(),
              turnId: `${input.step.id}-${startedSteps.length}`,
              ...(input.step.kind === "review" ? { reviewId: `rev-${startedSteps.length}`, reviewedHeadOid: input.headOid } : {}),
            },
          };
        }
        // Stop cleanly after review (rebase/verify/open_pr not part of the budget loop).
        return { status: "blocked", reason: "Post-review stop" };
      },
    },
  };

  const scheduler = createFactoryAutomaticScheduler(ports);
  return {
    clock,
    scheduler,
    async tick() {
      scheduler.request();
      await scheduler.drain();
    },
    spendStore,
    runStore,
    ledger,
    startedSteps,
    refusals,
    setBase(next: string) { currentBase = next; },
    setMode(next: "capped" | "unlimited", turnMaxUsd?: number) {
      currentMode = next;
      currentTurnMax = turnMaxUsd;
    },
    setExplicitLimit(usd: number | undefined, source?: "repository" | "machine" | "fleet") {
      currentExplicitLimitUsd = usd;
      currentExplicitSource = source;
    },
    setPaused(next: boolean) { currentPaused = next; },
    setSetupUsd(usd: number) { currentSetupUsd = usd; },
    setThread(id: string) { currentThreadId = id; },
    todayCost: () => readFactoryCost({
      listRunsUpdatedSince: () => [],
      readLaunchCharges: (p, fromDay, toDay) => spendStore.charges(p, fromDay, toDay),
    }, projectKey, clock.now()),
  };
}

/** Real config.toml + SQLite + SetupProposalService + Reconciler + Authority + Setup/Factory tools. */
async function createFullStackHarness(initialBackends: BackendSummary[] = [codexSubBackend()]) {
  const { tempDir, dbPath } = createTempStateDb("factory-sub-unlimited-");
  const configPath = path.join(tempDir, "config.toml");
  await writeFile(configPath, projectToml());
  let db = StateDb.open(dbPath);
  let store!: DesktopConfigStore;
  let backends = initialBackends;
  let repoPolicyMarkdown: string | undefined;
  let fleetLimitUsd: number | undefined;
  let now = Date.now();

  const binding = () => factoryDecisionBinding(false, store.read("models"), store.read("apiKeys").keys);
  const readRegisteredPolicy = async () => ({
    directory,
    origin: { host: "github.com", owner: "owner", repo: "repo" },
    ...parseFactoryPolicy(
      repoPolicyMarkdown,
      { ref: "origin/main", commitOid: baseOid(1), found: repoPolicyMarkdown !== undefined, ...(repoPolicyMarkdown ? { rawMarkdown: repoPolicyMarkdown } : {}) },
      store.read("factory").projectPolicies?.[projectKey],
    ),
  });
  const cost = () => readFactoryCost({
    listRunsUpdatedSince: () => [],
    readLaunchCharges: (key, from, to) => new SqliteFactoryLaunchSpendStore(db).charges(key, from, to),
  }, projectKey, now);

  const environment = async (): Promise<FactorySetupEnvironment> => {
    const baseConfig = store.read("factory");
    const config = fleetLimitUsd === undefined ? baseConfig : {
      ...baseConfig,
      fleet: {
        "github.com/owner/repo": {
          ownerProjectKey: projectKey,
          workflow: {
            repositoryKey: "github.com/owner/repo",
            revision: 1,
            updatedAt: 1,
            updatedByInstanceId: "local",
            members: ["local"],
            grants: [],
            dailyBudgetUsd: fleetLimitUsd,
          },
          share: {
            repositoryKey: "github.com/owner/repo",
            usd: fleetLimitUsd,
            ceilingUsd: fleetLimitUsd,
            refineryEpoch: 1,
            sequence: 1,
            coordinatorId: "local",
          },
        },
      },
    };
    return {
      owner: { instanceId: "local", label: "Local owner" },
      ownership: { complete: true, warnings: [] },
      localOnly: false,
      localThreadRefs: [threadRef],
      config,
      githubEnabled: true,
      recoveryEnabled: true,
      repositoryKey: "github.com/owner/repo",
      ...factorySetupModelCatalog(backends, [binding()]),
      jevModel: binding()?.model,
      decisionRevision: () => binding()?.accountRevision,
      costToday: cost(),
    };
  };

  const snapshot = async () => projectSetupSnapshot(projectKey, await environment(), await readRegisteredPolicy());

  let proposals!: ReturnType<typeof createSetupProposalService>;
  let authority!: ReturnType<typeof factoryLaunchAuthority>;
  let setupToolDefs!: ReturnType<typeof setupTools>;
  let factoryToolsHandler!: ReturnType<typeof createFactoryAgentToolsHandler>;

  function connect() {
    store = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
    const engine = createFactorySetupReconciler({
      readRegisteredPolicy,
      environment,
      head: async () => headOid,
      skills: async () => [...FACTORY_PR_LATE_SKILLS],
      async save({ assignment, revision, grants, decisionRevision, preserveTracking, fleetScope }) {
        await store.write({ factory: { projectWorkflow: { projectKey, assignment } } }, ["factory"], {
          expectedFactoryRevision: revision,
          fleetScope,
          operatorGrants: grants,
          expectedDecisionRevision: decisionRevision,
          operatorTracking: preserveTracking,
        });
      },
    });
    const { ports } = proposalFixture(new SetupProposalStore(db));
    proposals = createSetupProposalService({ ...ports, plan: engine.plan, apply: engine.apply });
    authority = factoryLaunchAuthority({
      readSetup: snapshot,
      leaseHeld: () => true,
      primaryRepository: async () => "owner/repo",
      store: new SqliteFactoryLaunchSpendStore(db),
      currentExplicitLimitUsd: () => {
        const machineUsd = store.read("factory").projectPolicies?.[projectKey]?.dailySpendUsd;
        const repoUsd = repoPolicyMarkdown
          ? parseFactoryPolicy(repoPolicyMarkdown, { ref: "origin/main", commitOid: baseOid(1), found: true }).policy.autopilot.dailySpendUsd
          : undefined;
        const explicit = [machineUsd, repoUsd, fleetLimitUsd].filter((value): value is number => value !== undefined && Number.isFinite(value));
        return explicit.length > 0 ? Math.min(...explicit) : undefined;
      },
    });
    setupToolDefs = setupTools({
      requester: proposals.requester,
      readThread: () => ({ linkedDirectories: [{ id: "dir-1", label: "Orchard", kind: "worktree", path: directory }] }),
    });
    factoryToolsHandler = createFactoryAgentToolsHandler({
      listProjects: async () => [{ key: projectKey, path: directory, label: "Orchard" }],
      readProject: async () => { throw new Error("No remote"); },
      readLocalItems: async () => [],
      readBudget: async () => {
        const snap = await snapshot();
        const spend = cost();
        return {
          budget: { ...spend, limitUsd: snap.automation.spendUsd, remainingUsd: Math.max(0, snap.automation.spendUsd - spend.usedUsd), limits: snap.dailyLimits ?? [] },
          turnMaxUsd: snap.automation.turnMaxUsd,
          codingBudgetMode: snap.codingBudget?.mode,
          codingBudgetHoldReason: snap.codingBudget?.holdReason,
        };
      },
      readPolicy: async () => defaultFactoryPolicy({ ref: "origin/main", commitOid: baseOid(1), found: false }),
      readFocus: () => undefined,
      sendUiCommand: vi.fn(),
      readGuards: vi.fn(),
      resolveDecisionAuthority: vi.fn(),
      invokeFactoryAssessment: vi.fn(),
      dispatchFollowUp: vi.fn(),
      mergePullRequest: vi.fn(),
    });
  }
  connect();

  let turn = 0;
  const h = {
    snapshot,
    cost,
    authority: () => authority,
    store: () => store,
    setBackends(next: BackendSummary[]) { backends = next; },
    setRepoPolicy(markdown: string | undefined) { repoPolicyMarkdown = markdown; },
    setFleetLimit(usd: number | undefined) { fleetLimitUsd = usd; },
    setMachineLimit: async (usd: number | undefined) => {
      if (usd !== undefined) {
        await store.write({ factory: { projectPolicy: { projectKey, patch: { dailySpendUsd: usd } } } }, ["factory"]);
        return;
      }
      const raw = await (await import("node:fs/promises")).readFile(configPath, "utf8");
      store.dispose();
      await writeFile(configPath, raw.replace(/^daily_spend_usd\s*=.*\n?/m, ""));
      connect();
    },
    advanceDay() { now += DAY; },
    discover: async (preferences?: Record<string, unknown>) => {
      const tool = setupToolDefs.find((entry) => entry.name === "setup_discover")!;
      const res = await tool.dispatch({ projectKey, ...(preferences ? { preferences } : {}) }, { ...caller, turnId: `t-${++turn}`, transport: "mcp" });
      if (!res.ok) throw new Error(res.message);
      return res.data;
    },
    request: async (preferences: Record<string, unknown>) => {
      const tool = setupToolDefs.find((entry) => entry.name === "setup_request")!;
      const res = await tool.dispatch({ projectKey, preferences }, { ...caller, turnId: `t-${++turn}`, transport: "mcp" });
      if (!res.ok) throw new Error(res.message);
      return res.data as SetupProposal;
    },
    status: async (proposalId: string) => {
      const tool = setupToolDefs.find((entry) => entry.name === "setup_status")!;
      const res = await tool.dispatch({ proposalId }, { ...caller, turnId: `t-${++turn}`, transport: "mcp" });
      if (!res.ok) throw new Error(res.message);
      return res.data as SetupProposal;
    },
    approve: (p: SetupProposal, grants: FactorySetupGrant[], spending?: FactorySpendingApproval) =>
      proposals.operator.decide({ action: "approve", id: p.id, version: p.version, grants, spending }),
    readFactoryState: () => factoryToolsHandler({ operation: "read_factory_state", args: { projectKey }, context: { now } }),
    readFactoryProjectSetup: () => handleFactoryProjectSetup({
      readRegisteredPolicy,
      environment,
      listSkills: async () => [],
      readLoopConfig: () => undefined,
      linearDiscovery: () => "missing",
      enroll: async () => { throw new Error("unused"); },
      readLibrary: () => store.read("factory").workflowLibrary!,
      authorizedAgent: async () => true,
      saveAssignment: async (key, assignment, expectedFactoryRevision, _tracking, expectedDecisionRevision) =>
        (await store.write({ factory: { projectWorkflow: { projectKey: key, assignment } } }, ["factory"], {
          expectedFactoryRevision, expectedDecisionRevision,
        })).values.factory.workflowLibrary!,
    }, { operation: "read_factory_project_setup", args: { projectKey }, context: { now } }),
    operatorSave: async (
      change: Partial<FactoryProjectWorkflowAssignment>,
      options: { reattestCosts?: boolean } = {},
    ) => {
      const current = await snapshot();
      return operatorProjectSetup({
        readRegisteredPolicy,
        environment,
        async saveAssignment(key, next, expectedRevision, operatorTracking, expectedDecisionRevision) {
          await store.write({ factory: { projectWorkflow: { projectKey: key, assignment: next } } }, ["factory"], {
            expectedFactoryRevision: expectedRevision, operatorTracking, expectedDecisionRevision,
          });
          return store.read("factory").workflowLibrary!;
        },
      }, {
        projectKey,
        action: "save",
        tracked: true,
        expectedRevision: current.revision,
        expectedPlanDigest: current.plan.digest,
        reattestCosts: options.reattestCosts,
        assignment: { ...current.assignment, ...change },
      });
    },
    restart() {
      store.dispose();
      db.close();
      db = StateDb.open(dbPath);
      connect();
    },
    toml: async () => (await import("node:fs/promises")).readFile(configPath, "utf8"),
  };

  cleanups.push(async () => {
    store.dispose();
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  });
  return h;
}

describe("moved-base loop reproduction and $35 unverified hold vs $5 settled charge", () => {
  it("reproduces the 1.6.47 daily moved-base loop in capped mode: 3 days, 3 investigations, 0 reviews", async () => {
    const sim = createMovedBaseSimulation({ codingBudgetMode: "capped", turnMaxUsd: 35, setupUsd: 500 });
    for (let day = 1; day <= 3; day++) {
      sim.setBase(baseOid(day));
      await sim.tick();
      await sim.tick();
      expect(sim.todayCost()).toMatchObject({ spentUsd: 0, heldUsd: 35, usedUsd: 35 });
      sim.clock.advance(DAY);
    }
    expect(sim.startedSteps.map((step) => step.stepId)).toEqual(["investigate", "investigate", "investigate"]);
    expect(sim.refusals).toHaveLength(3);
    expect(sim.refusals.every((item) => item.stepId === "review" && item.reason.includes("$25.00 left of $60.00"))).toBe(true);
  });

  it("shows why a settled $5 charge admits /review on Day 1 whereas an unverified $35 reservation holds it", async () => {
    const sim = createMovedBaseSimulation({ codingBudgetMode: "capped", turnMaxUsd: 35, setupUsd: 500, settleInvestigateUsd: 5 });
    await sim.tick();
    await sim.tick();
    expect(sim.startedSteps.map((step) => step.stepId)).toEqual(["investigate", "review"]);
    expect(sim.refusals).toEqual([]);
    expect(sim.todayCost()).toMatchObject({ spentUsd: 5, heldUsd: 35, usedUsd: 40 });
  });

  it("breaks the loop through the $60 default cap in subscription unlimited mode without turnMaxUsd while preserving review freshness and non-dollar ceilings", async () => {
    const sim = createMovedBaseSimulation({ codingBudgetMode: "unlimited", setupUsd: 500 });
    // Day 1: both investigate and review finish through the $60 default cap with $0 coding reservation.
    await sim.tick();
    await sim.tick();
    expect(sim.startedSteps).toEqual([
      { day: 1, stepId: "investigate", baseOid: baseOid(1) },
      { day: 1, stepId: "review", baseOid: baseOid(1) },
    ]);
    expect(sim.refusals).toEqual([]);
    expect(sim.todayCost()).toMatchObject({ spentUsd: 0, heldUsd: 0, usedUsd: 0 });

    // Base moves on Day 2: stale receipts are NOT reused; investigate re-runs for base2 and review finishes the same day.
    sim.clock.advance(DAY);
    sim.setBase(baseOid(2));
    await sim.tick();
    await sim.tick();
    expect(sim.startedSteps).toEqual([
      { day: 1, stepId: "investigate", baseOid: baseOid(1) },
      { day: 1, stepId: "review", baseOid: baseOid(1) },
      { day: 2, stepId: "investigate", baseOid: baseOid(2) },
      { day: 2, stepId: "review", baseOid: baseOid(2) },
    ]);

    // Non-dollar request ceilings still apply on unlimited coding turns (8 coding turns/thread/day, 24 threads/project/day).
    const thread = buildThreadUrl({ backend: "codex", threadId: "ceiling-thread" });
    for (let i = 1; i <= 8; i++) {
      await sim.ledger.reserveSpend({
        projectKey, threadRef: thread, claimId: `turn-${i}`, planDigest: "plan-1", maxUsd: 0, kind: "investigation", unlimitedCoding: true,
      });
    }
    await expect(sim.ledger.reserveSpend({
      projectKey, threadRef: thread, claimId: "turn-9", planDigest: "plan-1", maxUsd: 0, kind: "investigation", unlimitedCoding: true,
    })).rejects.toThrow(/daily turn limit/i);

    sim.clock.advance(DAY);
    for (let t = 1; t <= 24; t++) {
      await sim.ledger.reserveSpend({
        projectKey, threadRef: buildThreadUrl({ backend: "codex", threadId: `th-${t}` }),
        claimId: `th-claim-${t}`, planDigest: "plan-1", maxUsd: 0, kind: "investigation", unlimitedCoding: true,
      });
    }
    await expect(sim.ledger.reserveSpend({
      projectKey, threadRef: buildThreadUrl({ backend: "codex", threadId: "th-25" }),
      claimId: "th-claim-25", planDigest: "plan-1", maxUsd: 0, kind: "investigation", unlimitedCoding: true,
    })).rejects.toThrow(/daily thread limit/i);
  });
});

describe("full-stack parity: discovery, grouped approval, readback, restart, reversibility, and guards", () => {
  it("never silently opts in existing projects, approves unlimited coding end-to-end, persists across restart, keeps decisions metered, and reverses cleanly", async () => {
    const h = await createFullStackHarness([codexSubBackend(), claudeSubBackend()]);

    // Existing project starts capped, never silently unlimited (and fails closed until coding models are selected).
    const initial = await h.snapshot();
    expect(initial.codingBudget).toMatchObject({ mode: "capped", effectiveUnlimited: false });
    expect(initial.plan.subscriptionCoding?.eligible).toBeFalsy();
    expect(initial.automation.codingBudgetMode).toBeUndefined();

    // Agent cannot bypass operator approval to enable unlimited coding.
    expect(raisesProjectAutomation(initial.assignment, {
      ...initial.assignment,
      automation: { ...initial.automation, codingBudgetMode: "unlimited" },
    })).toBe(true);

    // Privileged chat discovery + grouped proposal with unlimited coding and $5/day metered limit for Jev.
    const beforeSetup = await h.readFactoryProjectSetup();
    expect(beforeSetup.ok).toBe(true);
    const choices = (beforeSetup.ok ? beforeSetup.data : {}) as {
      modelChoices: { coding: { backend: string; model: string; accountRef: string }[]; decision: { model: string; accountRef: string }[] };
    };
    const codexRef = choices.modelChoices.coding.find((entry) => entry.backend === "codex")!.accountRef;
    const claudeRef = choices.modelChoices.coding.find((entry) => entry.backend === "claude")!.accountRef;
    const decisionRef = choices.modelChoices.decision[0]!.accountRef;
    const prefs = {
      semiAuto: true, dailyUsd: 5, decisionMaxUsd: 0.03, codingBudgetMode: "unlimited",
      models: { decision: "jev-latest", investigation: "claude-opus-4-6", review: "gpt-5.4", repair: "claude-opus-4-6", fallback: "gpt-5.4-backup" },
      modelOptions: {
        decision: { accountRef: decisionRef },
        investigation: { accountRef: claudeRef },
        review: { accountRef: codexRef },
        repair: { accountRef: claudeRef },
        fallback: { accountRef: codexRef },
      },
    };
    const discovered = await h.discover(prefs) as { plan: SetupProposal["plan"] };
    expect(discovered.plan.spending?.codingTurns).toMatchObject({
      unlimitedEligible: true,
      subscriptionPlans: expect.arrayContaining([
        expect.stringContaining("claude / claude-opus-4-6 · max_5x"),
        expect.stringContaining("codex / gpt-5.4 · pro"),
      ]),
    });
    const requested = await h.request(prefs);
    expect(requested.plan.spending?.codingTurns).toMatchObject({
      unlimitedEligible: true,
      subscriptionPlans: expect.arrayContaining([
        expect.stringContaining("claude / claude-opus-4-6 · max_5x"),
        expect.stringContaining("codex / gpt-5.4 · pro"),
      ]),
    });

    // Reject combining unlimited with an invented turnMaxUsd.
    await expect(h.approve(
      requested,
      ["semi_auto", "model_plan", "daily_spend", "decision_calls", "coding_turns"],
      { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 35, codingBudgetMode: "unlimited" },
    )).rejects.toThrow(/does not use a per-turn dollar maximum/);

    // Approve grouped proposal cleanly with NO turnMaxUsd.
    const approved = await h.approve(
      requested,
      [...requested.plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
      { dailyUsd: 5, decisionMaxUsd: 0.03, codingBudgetMode: "unlimited" },
    );
    expect(approved.outcome?.remaining).toEqual([]);
    expect(approved.status).toBe("applied");
    const readback = new Map(approved.outcome!.readback.map((entry) => [entry.setting, entry.value]));
    expect(readback.get("codingBudgetMode")).toBe("unlimited");
    expect(readback.get("codingDollarLimitDisabled")).toBe(true);
    expect(readback.get("turnMaxUsd")).toBeNull();

    // Effective readback agrees across setup_status, read_factory_project_setup, read_factory_state, and config.toml.
    const status = await h.status(approved.id);
    expect(status.status).toBe("applied");
    const projectSetup = await h.readFactoryProjectSetup();
    expect(projectSetup.ok).toBe(true);
    expect(projectSetup.ok && projectSetup.data).toMatchObject({
      codingBudget: { mode: "unlimited", effectiveUnlimited: true },
      budget: { codingBudgetMode: "unlimited", codingDollarLimitDisabled: true },
    });
    const factoryState = await h.readFactoryState();
    expect(factoryState.ok).toBe(true);
    expect(factoryState.ok && (factoryState.data as { budget: Record<string, unknown> }).budget).toMatchObject({
      codingBudgetMode: "unlimited",
      codingDollarLimitDisabled: true,
      limitUsd: 5,
      chargedUsd: 0,
      heldUsd: 0,
    });
    const toml = await h.toml();
    expect(toml).toContain('coding_budget_mode = "unlimited"');
    expect(toml).not.toContain("turn_max_usd");

    // Survives full restart and authorizes unlimited coding turns while keeping metered decision calls dollar-capped.
    h.restart();
    const afterRestart = await h.authority().readAutomation(projectKey, threadRef);
    expect(afterRestart).toMatchObject({
      codingBudgetMode: "unlimited",
      unlimitedCoding: true,
      spendUsd: 5,
    });

    // Coding turn succeeds with $0 dollar reservation.
    await h.authority().reserveSpend({
      projectKey, threadRef, claimId: "coding-1", planDigest: afterRestart!.planDigest,
      maxUsd: 0, kind: "investigation", unlimitedCoding: true,
    });
    expect(h.cost().usedUsd).toBe(0);

    // Metered decision call NEVER bypasses dollar limits and rejects unlimitedCoding: true.
    await expect(h.authority().reserveSpend({
      projectKey, threadRef, claimId: "decision-bad", planDigest: afterRestart!.planDigest,
      maxUsd: 0.03, kind: "decision", unlimitedCoding: true,
    })).rejects.toThrow(/Decision calls cannot disable/);
    await h.authority().reserveSpend({
      projectKey, threadRef, claimId: "decision-1", planDigest: afterRestart!.planDigest,
      maxUsd: 4, kind: "decision",
    });
    await expect(h.authority().reserveSpend({
      projectKey, threadRef, claimId: "decision-2", planDigest: afterRestart!.planDigest,
      maxUsd: 2, kind: "decision",
    })).rejects.toBeInstanceOf(FactoryDailyLimitReached);

    // Reversible: switching back to capped restores turn_max_usd and removes coding_budget_mode from config.toml.
    await h.operatorSave({
      automation: {
        ...(await h.snapshot()).automation,
        codingBudgetMode: undefined,
        turnMaxUsd: 35,
      },
    }, { reattestCosts: true });
    const revertedToml = await h.toml();
    expect(revertedToml).not.toContain("coding_budget_mode");
    expect(revertedToml).toContain("turn_max_usd = 35");
    expect((await h.snapshot()).codingBudget).toMatchObject({ mode: "capped", effectiveUnlimited: false });
  });

  it("blocks explicit higher-level limits (repository, machine, fleet), paused/zero, mixed ineligible providers, paid overages, and model changes", async () => {
    const h = await createFullStackHarness([codexSubBackend()]);
    // Approve unlimited coding first.
    const beforeSetup = await h.readFactoryProjectSetup();
    const choices = (beforeSetup.ok ? beforeSetup.data : {}) as {
      modelChoices: { coding: { backend: string; accountRef: string }[]; decision: { accountRef: string }[] };
    };
    const codexRef = choices.modelChoices.coding.find((entry) => entry.backend === "codex")!.accountRef;
    const decisionRef = choices.modelChoices.decision[0]!.accountRef;
    const requested = await h.request({
      semiAuto: true, dailyUsd: 5, decisionMaxUsd: 0.03, codingBudgetMode: "unlimited",
      models: { decision: "jev-latest", investigation: "gpt-5.4", review: "gpt-5.4", repair: "gpt-5.4" },
      modelOptions: {
        decision: { accountRef: decisionRef },
        investigation: { accountRef: codexRef },
        review: { accountRef: codexRef },
        repair: { accountRef: codexRef },
      },
    });
    await h.approve(
      requested,
      [...requested.plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
      { dailyUsd: 5, decisionMaxUsd: 0.03, codingBudgetMode: "unlimited" },
    );
    const planDigest = (await h.authority().readAutomation(projectKey, threadRef))!.planDigest;

    // 1. Explicit machine daily limit added AFTER approval immediately blocks live unlimited dispatch!
    await h.setMachineLimit(40);
    expect((await h.snapshot()).codingBudget).toMatchObject({
      mode: "unlimited", effectiveUnlimited: false, holdReason: expect.stringContaining("this machine"),
    });
    expect(await h.authority().readAutomation(projectKey, threadRef)).toBeUndefined();
    await expect(h.authority().reserveSpend({
      projectKey, threadRef, claimId: "blocked-machine", planDigest, maxUsd: 0, kind: "investigation", unlimitedCoding: true,
    })).rejects.toThrow(/Factory spending is paused|Subscription unlimited coding is not authorized|Explicit higher-level daily limit/);
    await h.setMachineLimit(undefined);

    // 2. Explicit repository policy limit blocks unlimited coding.
    h.setRepoPolicy("---\nautopilot:\n  daily_spend_usd: 80\n---\n");
    expect((await h.snapshot()).codingBudget).toMatchObject({
      mode: "unlimited", effectiveUnlimited: false, holdReason: expect.stringContaining("repository policy"),
    });
    h.setRepoPolicy(undefined);

    // 3. Explicit fleet limit blocks unlimited coding.
    h.setFleetLimit(100);
    expect((await h.snapshot()).codingBudget).toMatchObject({
      mode: "unlimited", effectiveUnlimited: false, holdReason: expect.stringContaining("fleet share"),
    });
    h.setFleetLimit(undefined);

    // 4. Paused and spendUsd === 0 keep their exact halt meaning.
    await h.operatorSave({ automation: { ...(await h.snapshot()).automation, paused: true } });
    expect((await h.snapshot()).codingBudget).toMatchObject({ mode: "unlimited", effectiveUnlimited: false });
    await h.operatorSave({ automation: { ...(await h.snapshot()).automation, paused: false, spendUsd: 0 } });
    expect((await h.snapshot()).codingBudget).toMatchObject({ mode: "unlimited", effectiveUnlimited: false });
    await h.operatorSave({ automation: { ...(await h.snapshot()).automation, spendUsd: 5 } });
    expect((await h.snapshot()).codingBudget).toMatchObject({ mode: "unlimited", effectiveUnlimited: true });

    // 5. Account switches to API key or exhausted quota with paid overage -> immediately ineligible & live selection refuses!
    const apiKeyCodex = codexSubBackend({ account: { type: "apiKey", accountId: "api-acct", planType: "pro" } });
    h.setBackends([apiKeyCodex]);
    expect((await h.snapshot()).codingBudget).toMatchObject({
      mode: "unlimited", effectiveUnlimited: false,
      holdReason: expect.stringContaining("Cannot verify a unique provider, account and plan"),
    });
    expect(factoryModelPlan(
      { investigation: "gpt-5.4", review: "gpt-5.4", repair: "gpt-5.4" },
      [apiKeyCodex],
    ).subscriptionCoding).toMatchObject({
      eligible: false,
      reason: expect.stringContaining("API-key"),
    });

    const overageCodex = codexSubBackend({
      capabilities: { startTurn: true, reviewRunner: true } as BackendSummary["capabilities"],
      rateLimits: [
        { name: "5-hour", usedPercent: 100 },
        { name: "Extra usage", limitId: "extra_usage", usedPercent: 5 },
      ],
    });
    const fakeOwner: CodingOwner = {
      listBackends: async () => ({ backends: [overageCodex], fetchedAt: 0 }),
      factoryClaudeAccount: () => undefined,
      factoryReviewerSupported: () => true,
      codexThreadProvider: () => undefined,
      factoryUsageWindows: () => [],
    };
    const selection = codingTargets({
      projectKey, role: "investigation", stepKind: "prompt", backend: "codex", threadId, threadRef,
      automation: { ...(await h.snapshot()).automation, mode: "live", paused: false, spendUsd: 5, turnMaxUsd: undefined },
      planDigest, unlimitedCoding: true,
    }, fakeOwner, [overageCodex], Date.now())();
    expect(selection).toContain("Paid extra usage or overage may be billed");

    // 6. Mixed provider with OpenCode fallback fails closed for the entire coding plan.
    const openCode = {
      kind: "acp:opencode", available: true,
      account: { type: "provider", accountId: "oc", planType: "pro" },
      launchpadOptions: { models: [{ id: "opencode-model" }] },
    } as unknown as BackendSummary;
    const mixedPlan = factoryModelPlan(
      { investigation: "gpt-5.4", review: "gpt-5.4", repair: "gpt-5.4", fallback: "opencode-model" },
      [codexSubBackend(), openCode],
    );
    expect(mixedPlan.subscriptionCoding).toMatchObject({ eligible: false, reason: expect.stringContaining("OpenCode") });

    // 7. Changing a model invalidates attestedPlanDigest and blocks unlimited until re-confirmed.
    h.setBackends([codexSubBackend()]);
    expect((await h.snapshot()).codingBudget?.effectiveUnlimited).toBe(true);
    await h.operatorSave({
      automation: {
        ...(await h.snapshot()).automation,
        models: { ...(await h.snapshot()).automation.models, review: "gpt-5.4-backup" },
      },
    });
    expect((await h.snapshot()).codingBudget).toMatchObject({
      mode: "capped", effectiveUnlimited: false,
    });
  });

  it("wakes a held recovery record when switching to unlimited coding while keeping Jev classification metered", async () => {
    const db = openInMemoryStateDb();
    cleanups.push(() => db.close());
    const f = recoveryFixture();
    f.set("regression");
    Object.assign(f.automation, { spendUsd: 60, turnMaxUsd: 35, codingBudgetMode: "capped", unlimitedCoding: false });
    let now = T0;
    f.deps.now = () => now;
    const store = new SqliteFactoryLaunchSpendStore(db);
    const ledger = factoryLaunchSpend(store, async () => f.automation, () => now);
    f.deps.reserveSpend = (request) => ledger.reserveSpend(request);
    f.deps.classify = async ({ event, automation, claimId, reserved, authorize: ready }) => {
      await ready();
      await ledger.reserveSpend({
        projectKey: event.projectKey, threadRef: event.threadRef, claimId, planDigest: automation.planDigest,
        maxUsd: 0.1, kind: "decision",
      });
      reserved("jev-test", 0.1);
      return { answers: [{ choice: "regression" }] };
    };
    // Pre-reserve $35 so capped repair ($35) cannot fit in $60.
    await ledger.reserveSpend({
      projectKey: f.event.projectKey, threadRef: f.event.threadRef, claimId: "earlier-investigate",
      planDigest: f.automation.planDigest, maxUsd: 35, kind: "investigation",
    });
    const engine = createFactoryLaunchRecovery(f.deps);
    const held = await engine.handle(f.event);
    expect(held).toMatchObject({ phase: "held" });
    expect(engine.resumable(f.event.pr, f.event.projectKey)).toBe(false);

    // Operator enables subscription unlimited coding: recovery immediately becomes resumable and completes repair!
    Object.assign(f.automation, { codingBudgetMode: "unlimited", unlimitedCoding: true, turnMaxUsd: undefined });
    expect(engine.resumable(f.event.pr, f.event.projectKey)).toBe(true);
    const resumed = await engine.handle(f.event);
    expect(resumed).toMatchObject({ phase: "published" });
    // Jev classifier remained metered ($0.10 reserved), while unlimited repair added $0 to dollar spend.
    const day = Math.floor(now / DAY);
    const charges = store.charges(f.event.projectKey, day, day);
    expect(charges.usedMicros / 1e6).toBeCloseTo(35.1, 6);
  });
});

describe("property invariants over real scheduler and SQLite ledger", () => {
  it("enforces dollar caps in capped/explicit-limit modes, admits subscription coding in unlimited mode, and never bypasses decision caps", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("capped" as const, "unlimited" as const),
      fc.option(fc.constantFrom(20, 40, 80), { nil: undefined }),
      fc.array(fc.boolean(), { minLength: 2, maxLength: 4 }),
      async (mode, explicitLimitUsd, baseMoves) => {
        const sim = createMovedBaseSimulation({
          codingBudgetMode: mode,
          turnMaxUsd: mode === "capped" ? 35 : undefined,
          setupUsd: 500,
          explicitLimitUsd,
          explicitLimitSource: explicitLimitUsd === undefined ? undefined : "machine",
        });
        let baseIndex = 1;
        for (const moved of baseMoves) {
          if (moved) {
            baseIndex += 1;
            sim.setBase(baseOid(baseIndex));
          }
          await sim.tick();
          await sim.tick();
          const dayCost = sim.todayCost();
          const effectiveCap = explicitLimitUsd ?? 60;
          // Invariant 1: Dollar spend never exceeds the active cap.
          expect(dayCost.usedUsd).toBeLessThanOrEqual(effectiveCap + 1e-6);
          // Invariant 2: Active unlimited coding with no explicit higher-level limit never refuses for dollars
          // and completes investigate + review in the same UTC day even when base moves.
          if (mode === "unlimited" && explicitLimitUsd === undefined) {
            expect(sim.refusals).toEqual([]);
            expect(dayCost.usedUsd).toBe(0);
            expect(sim.startedSteps.filter((step) => step.baseOid === baseOid(baseIndex)).map((step) => step.stepId))
              .toEqual(["investigate", "review"]);
          }
          // Invariant 3: Decision calls NEVER bypass the dollar cap regardless of coding budget mode.
          await expect(sim.ledger.reserveSpend({
            projectKey, threadRef, claimId: `dec-bad-${baseIndex}`, planDigest: "plan-1",
            maxUsd: 1, kind: "decision", unlimitedCoding: true,
          })).rejects.toThrow(/Decision calls cannot disable/);
          sim.clock.advance(DAY);
        }
      },
    ), { numRuns: 5 });
  });
});
