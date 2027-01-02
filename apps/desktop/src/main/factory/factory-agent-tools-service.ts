import { isDreamingBuilderKey } from "@pwragent/shared/automation-savings";
import type { FactoryDeliveryLoopCommand, FactoryDeliveryLoopSnapshot, FactoryWorktreePoolSnapshot } from "@pwragent/shared/factory-delivery-loop";
import { buildPullRequestStatusKey, isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { FACTORY_TODO_FOCUS_UNAVAILABLE } from "@pwragent/shared/contracts/factory-tools";
import type {
  AssessFactoryPrToolArgs,
  ConfigureFactoryProjectWorkflowArgs,
  FactoryMergeMethod,
  FactoryUiCommandInput,
  FocusFactoryItemToolArgs,
  FocusFactoryItemToolData,
  MergeFactoryPrToolArgs,
  PrepareFactoryPrToolArgs,
  PwrAgentFactoryRequest,
  PwrAgentFactoryResponse,
  ReadFactoryPrEvidenceToolArgs,
  ReadFactoryStateToolArgs,
  ReviewFactoryPrToolArgs,
  ScheduleFactoryMergeAfterReadyToolArgs,
} from "@pwragent/shared/contracts/factory-tools";
import type { OperatorFocusSnapshot } from "@pwragent/shared/contracts/star-map-tools";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryPolicy, FactoryPrMergeableState, FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryFleetSnapshot } from "@pwragent/shared/factory-fleet";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import {
  factoryBudgetOutlook, factoryDailyTurnsNote,
  type FactoryCodingBudgetMode, type FactoryDayBudget,
} from "@pwragent/shared/factory-budget";
import type { FactoryBudgetHoldContext } from "@pwragent/shared/factory-budget-hold";
import { sensitiveKind, type FactoryRiskAssessment, type LandingRisk } from "@pwragent/shared/factory-landing-risk";
import {
  classifyFactoryQueueBucket,
  compareFactoryNeedsPriority,
  factoryMergeability,
  hasRecentFactoryCompletion,
  factoryAgentRunActivity,
  factoryRunHasThread,
  factoryRunFilesAtHead,
  factoryUpdateOverlapInput,
  findFactoryBotUpdatesWaitingOnHumanPrs,
  isFactoryBotAuthor,
  classifyFactoryRollback,
  summarizeFactoryBlastRadius,
  type FactoryQueueDecision,
  type FactoryQueueInput,
} from "@pwragent/shared/factory-proof";
import { FACTORY_PROJECT_PAGE_LIMIT } from "@pwragent/shared/factory-projection";
import type {
  FactoryLinkedThreadSummary,
  FactoryProjectOption,
  FactoryChangeSummary,
  FactoryProjectProjection,
  FactoryProjectPullRequest,
  FactoryProjectReadRequest,
} from "@pwragent/shared/factory-projection";
import {
  isValidManagedPrivatePrReview,
  type FactoryPrivatePrReviewRecord,
  type FactoryReviewEvidenceKind,
} from "@pwragent/shared/factory-private-pr-review";
import type { FactoryReviewCoverageSummary } from "@pwragent/shared/factory-review-coverage";
import { evaluateImmediateFactoryMergeGate } from "@pwragent/owner-core/factory-conditional-merge";
import { factoryDayBudget } from "@pwragent/owner-core/factory-day-cost";
import { evaluateSeats, matchAlwaysHumanPaths } from "@pwragent/owner-core/factory-policy";
import { evaluatePrivatePrReviewCoverage } from "@pwragent/owner-core/factory-private-pr-review";
import {
  classifyReviewEvidence,
  evaluateReviewCoverageDeterministic,
  toReviewCoverageSummary,
} from "@pwragent/owner-core/factory-review-coverage";
import type { FactoryAutopilotGuardState } from "@pwragent/owner-core/factory-autopilot-engine";
import {
  activeFactoryHandback,
  allFactoryWorkflows, BUILTIN_PR_LATE_WORKFLOW_ID, FACTORY_OPEN_PR_AUTHORITY_OPERATOR_MESSAGE, factoryItemBudgetHold, factoryLaunchTurnsPerBranch,
  factoryLocalHold, withCurrentFactoryBudgetHold,
  factoryReceiptStaleReason, normalizeWorkflowSteps, raisesFactoryOpenPrAuthority,
  resolveFactoryProjectAutomation, resolvePromptSnippet,
  type FactoryProjectSkill, type FactoryProjectWorkflowAssignment, type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import { defaultFactoryDeliveryLoopConfig, type FactoryDeliveryLoopConfig } from "@pwragent/shared/factory-delivery-loop";
import { resolveEnabledTrackers } from "@pwragent/owner-core/factory-tracker";
import {
  explainProjectDispatch, projectSetupSnapshot, selectFactoryModels, setupRevision, type FactorySetupEnvironment, type FactorySetupOrigin,
} from "./factory-project-setup";
import { factorySettingsRevision, raisesProjectAutomation } from "../settings/factory-project-automation";
import { factoryLaunchBlockingSummary, factoryLaunchFailure } from "./factory-launch-failure";
import { isFactoryProjectTracked } from "./factory-local-authority";
import type { ParsedFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { PwrAgentFactoryHandler } from "../agent-tools/pwragent-factory-agent-tools";
import { FACTORY_PR_PRESET } from "../openai-decisions/factory-pr-assessment";
import { openFindingCount } from "../pr-status/pr-review-offer-coordinator";
import { factoryChangePaths, type GithubPrLiveSnapshot } from "./factory-autopilot-live-pr";
import { factoryFleetAgentView } from "./factory-fleet-agent-view";
import { createFactoryRiskAssessor, type FactoryRiskPorts } from "./factory-risk-assessment";
import type { ConditionalMergeCoordinator } from "./factory-conditional-merge-coordinator";
import type { FactoryPrivatePrReviewStartResponse } from "./factory-private-pr-review";
import { selectFactoryReviewTarget, type FactoryReviewTarget } from "./factory-review-target";
import {
  selectReviewCoverageAnchor,
  type EvaluateFactoryReviewCoverage,
  type ReviewCoverageAnchorDetail,
  type ReviewCoverageThreadRef,
} from "./factory-review-coverage-runtime";
import {
  analyzeFactoryReviewStaleness,
  type FactoryReviewStalenessReport,
  type ReviewDiffReaderPorts,
} from "./factory-review-staleness";

const MAX_LISTED_PRS = 50;
const MAX_LISTED_TODOS = 30;

export interface FactoryDispatchThreadResult {
  mode: "local_thread" | "federated_thread" | "new_worktree";
  threadRef: string;
  backend: string;
  threadId: string;
  instanceId?: string;
  turnId?: string;
  queueEntryId?: string;
}

export type FactoryOwningThreadReviewResult =
  | { status: "started"; reviewThreadId?: string; turnId?: string }
  | { status: "scheduled"; pendingReviewId?: string };

export interface FactoryGithubTrackerStatus {
  enabled: boolean;
  hasGithubOrigin: boolean;
  repository?: string;
  ready: boolean;
}

export interface FactoryProjectSetupPorts {
  readRegisteredPolicy(projectKey: string): Promise<ParsedFactoryPolicy & { directory?: string; origin?: FactorySetupOrigin }>;
  environment?(projectKey: string, origin?: FactorySetupOrigin): Promise<FactorySetupEnvironment>;
  authorizedAgent?(caller: PwrAgentFactoryRequest["context"]["caller"]): Promise<boolean>;
  readLibrary(): FactoryWorkflowLibrarySnapshot;
  saveAssignment(projectKey: string, assignment: FactoryProjectWorkflowAssignment, revision: string, operatorTracking?: undefined, decisionRevision?: string): Promise<FactoryWorkflowLibrarySnapshot>;
  listSkills(projectKey: string, directory?: string): Promise<FactoryProjectSkill[]>;
  inspectWorktreePool?(projectKey: string): Promise<FactoryWorktreePoolSnapshot>;
  worktreePool?(command: Extract<FactoryDeliveryLoopCommand, {
    action: "set_worktree_pool_size" | "purge_worktree_pool";
  }>): Promise<FactoryDeliveryLoopSnapshot>;
  readLoopConfig(projectKey: string): FactoryDeliveryLoopConfig | undefined;
  enroll(args: Extract<ConfigureFactoryProjectWorkflowArgs, { action: "enroll_dry_run" }>): Promise<FactoryDeliveryLoopConfig>;
  setLinearScope?(
    args: Extract<ConfigureFactoryProjectWorkflowArgs, { action: "set_linear_scope" }>,
  ): Promise<FactoryDeliveryLoopConfig>;
  setAtlassianScope?(
    args: Extract<ConfigureFactoryProjectWorkflowArgs, { action: "set_atlassian_scope" }>,
  ): Promise<FactoryDeliveryLoopConfig>;
  adoptCurrentThread?(args: { projectKey: string; threadRef: string; issueKeys: string[] }): Promise<FactoryDeliveryLoopConfig>;
  setItemPlacement?(
    args: Extract<ConfigureFactoryProjectWorkflowArgs, { action: "set_item_placement" }>,
  ): Promise<unknown>;
  linearDiscovery(): "missing" | "untested" | "unsupported" | "ready" | "failed";
  /** Absent, or "missing", keeps Jira out of the setup read entirely. */
  atlassianDiscovery?(): "missing" | "untested" | "unsupported" | "ready" | "failed";
  githubStatus?(projectKey: string): Promise<FactoryGithubTrackerStatus> | FactoryGithubTrackerStatus;
}

export async function handleFactoryProjectSetup(
  ports: FactoryProjectSetupPorts,
  request: PwrAgentFactoryRequest<"read_factory_project_setup" | "configure_factory_project_workflow">,
): Promise<PwrAgentFactoryResponse> {
  const { projectKey } = request.args;
  const project = await ports.readRegisteredPolicy(projectKey);
  const { policy, warnings } = project;
  const route = "Open Factory → Project setup on the owning machine or ask an authorized full-access Agent. Ordinary threads can use setup_discover and setup_request to propose changes. Only the local operator can grant authority.";
  const environment = await ports.environment?.(projectKey, project.origin);
  const authorized = await ports.authorizedAgent?.(request.context.caller) ?? false;
  if (request.operation === "read_factory_project_setup") {
    const library = ports.readLibrary();
    const projectSkills = await ports.listSkills(projectKey, project.directory);
    const discovery = ports.linearDiscovery();
    const atlassianDiscovery = ports.atlassianDiscovery?.() ?? "missing";
    const atlassianConfigured = atlassianDiscovery !== "missing";
    const config = ports.readLoopConfig(projectKey) ?? defaultFactoryDeliveryLoopConfig(projectKey);
    const env: FactorySetupEnvironment = environment ?? {
      owner: { instanceId: "", label: "This machine" }, localOnly: false, config: { workflowLibrary: library },
      ownership: { complete: false, warnings: ["Ownership inventory unavailable."] }, localThreadRefs: [],
      modelPlan: () => ({ digest: "", summaries: [], holds: ["Model identities unavailable."] }),
    };
    // A delivery snapshot would repeat the ownership read and require complete peer evidence.
    let worktreePool: FactoryWorktreePoolSnapshot | undefined;
    let worktreePoolWarning: string | undefined;
    if (ports.inspectWorktreePool && isFactoryProjectTracked(projectKey, env.config)) {
      try {
        worktreePool = await ports.inspectWorktreePool(projectKey);
        if (worktreePool.slots.some((slot) => slot.bytes === undefined)) {
          worktreePoolWarning = "Disk usage is unavailable for one or more local worktree pool slots.";
        }
      } catch {
        worktreePoolWarning = "Local worktree pool inspection is unavailable.";
      }
    }
    const linearTeamKey = config.linearTeamKey === undefined ? policy.intake.linearTeam : config.linearTeamKey;
    const linearProjectId = config.linearProjectId === undefined ? policy.intake.linearProject : config.linearProjectId;
    const enabledTrackers = resolveEnabledTrackers({
      config,
      policy,
      ...(atlassianConfigured ? {} : { available: { atlassian: false } }),
    });
    const redMainEnabled = config.redMainEnabled ?? policy.intake.redMain ?? false;
    const githubLabels = policy.intake.githubLabels;
    const githubStatus = ports.githubStatus
      ? await ports.githubStatus(projectKey)
      : undefined;

    const localEnabled = enabledTrackers.includes("local");
    const githubEnabled = enabledTrackers.includes("github");
    const linearEnabled = enabledTrackers.includes("linear");
    const atlassianEnabled = enabledTrackers.includes("atlassian");
    const atlassianSite = config.atlassianSite === undefined ? policy.intake.atlassianSite : config.atlassianSite ?? undefined;
    const atlassianProjectKey = config.atlassianProjectKey === undefined
      ? policy.intake.atlassianProject
      : config.atlassianProjectKey ?? undefined;
    const atlassianJql = config.atlassianJql === undefined ? policy.intake.atlassianJql : config.atlassianJql ?? undefined;

    const localReady = localEnabled;
    const githubReady = githubEnabled && Boolean(githubStatus?.ready);
    const redMainReady = redMainEnabled && githubEnabled && Boolean(githubStatus?.ready);
    const linearReady = linearEnabled && discovery === "ready" && Boolean(linearTeamKey);
    const atlassianReady = atlassianEnabled
      && atlassianDiscovery === "ready"
      && Boolean(atlassianSite)
      && Boolean(atlassianProjectKey);

    const readySources: Array<"local" | "github" | "red_main" | "linear" | "atlassian"> = [];
    if (localReady) readySources.push("local");
    if (githubReady) readySources.push("github");
    if (redMainReady) readySources.push("red_main");
    if (linearReady) readySources.push("linear");
    if (atlassianReady) readySources.push("atlassian");

    const anyTrackerReady = readySources.length > 0;
    const readyProviders = new Set<"local" | "github" | "linear" | "atlassian">(
      readySources.map((source) => (source === "red_main" ? "github" : source)),
    );
    const primaryProvider = readyProviders.size > 1
      ? (linearReady ? "linear" : "multi")
      : readyProviders.size === 1
        ? [...readyProviders][0]!
        : enabledTrackers.length === 1
          ? enabledTrackers[0]!
          : enabledTrackers.includes("linear")
            ? "linear"
            : (enabledTrackers[0] ?? "none");

    const { ref, commitOid, path, found } = policy.source;
    const snapshot = explainProjectDispatch(env, projectSetupSnapshot(projectKey, {
      ...env, localOnly: environment?.localOnly ?? githubStatus?.hasGithubOrigin === false,
    }, project));
    // The same reading as the cap, divided by what one coding turn reserves.
    const isPrLate = snapshot.workflow.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
      && snapshot.workflow.prMode === "late";
    const turnMaxUsd = isPrLate && snapshot.automation.spendUsd > 0
      ? snapshot.automation.turnMaxUsd
      : undefined;
    const budget = env.costToday && factoryBudgetOutlook(
      factoryDayBudget(env.costToday, snapshot.dailyLimits ?? []),
      turnMaxUsd,
      isPrLate && snapshot.codingBudget ? {
        codingBudgetMode: snapshot.codingBudget.mode,
        codingBudgetHoldReason: snapshot.codingBudget.holdReason,
      } : undefined,
    );
    const turnsNote = factoryDailyTurnsNote(
      snapshot.automation.spendUsd, turnMaxUsd, factoryLaunchTurnsPerBranch(snapshot.workflow),
      isPrLate && snapshot.codingBudget?.effectiveUnlimited ? "unlimited" : "capped",
    );
    return { ok: true, data: {
      ...snapshot,
      ...(budget ? { budget: turnsNote ? { ...budget, turnsNote } : budget } : {}),
      modelChoices: env.modelChoices?.(),
      status: snapshot.ownership.complete && !worktreePoolWarning ? "complete" : "partial",
      setupRoute: { authorizedAgent: authorized, canConfigure: authorized && snapshot.ownership.complete && snapshot.tracked, guidance: route },
      policy: {
        path, ref, commitOid, found, warnings,
        status: /^0+$/.test(commitOid) ? "unresolved" : found ? "present" : "missing",
        autopilot: policy.autopilot,
        preferredBackend: policy.preferredBackend,
        triage: policy.triage,
        intake: policy.intake,
        verify: policy.verify,
        review: policy.review,
        seats: policy.seats,
        riskRouting: policy.riskRouting,
        ...(policy.placement ? { placement: policy.placement } : {}),
        instructions: policy.instructionsMarkdown?.slice(0, 1024),
        repoWorkflows: policy.repoWorkflows?.map((document) => ({ name: document.name, path: document.path })),
      },
      presets: allFactoryWorkflows(library.workflows),
      snippets: library.snippets.filter((snippet) => snippet.scope === "profile" || snippet.scope === projectKey),
      projectSkills,
      deliveryLoop: {
        ...config,
        worktreePoolSize: config.worktreePoolSize ?? policy.worktreePoolSize ?? 0,
        ...(worktreePool ? { worktreePool } : {}),
        ...(worktreePoolWarning ? { worktreePoolWarning } : {}),
        linearTeamKey,
        linearProjectId,
        enabledTrackers,
        redMainEnabled,
        ...(githubLabels ? { githubLabels } : {}),
      },
      tracker: {
        provider: primaryProvider,
        providers: enabledTrackers,
        readySources,
        discovery,
        linearTeamKey,
        linearProjectId,
        ready: anyTrackerReady,
      },
      trackers: {
        enabled: enabledTrackers,
        ready: anyTrackerReady,
        readySources,
        local: {
          enabled: localEnabled,
          ready: localReady,
        },
        github: {
          enabled: githubEnabled,
          forgeEnabled: Boolean(githubStatus?.enabled),
          hasGithubOrigin: Boolean(githubStatus?.hasGithubOrigin),
          ...(githubStatus?.repository ? { repository: githubStatus.repository } : {}),
          ...(githubLabels ? { labels: githubLabels } : {}),
          ready: githubReady,
        },
        redMain: {
          enabled: redMainEnabled,
          ready: redMainReady,
        },
        linear: {
          enabled: linearEnabled,
          discovery,
          linearTeamKey,
          linearProjectId,
          ready: linearReady,
        },
        ...(atlassianConfigured
          ? {
            atlassian: {
              enabled: atlassianEnabled,
              discovery: atlassianDiscovery,
              ...(atlassianSite ? { site: atlassianSite } : {}),
              ...(atlassianProjectKey ? { projectKey: atlassianProjectKey } : {}),
              ...(atlassianJql ? { jql: atlassianJql } : {}),
              ready: atlassianReady,
            },
          }
          : {}),
      },
    } };
  }

  const { configureFactoryProjectWorkflowSchema } = await import("../agent-tools/factory-project-setup-validation");
  const parsed = configureFactoryProjectWorkflowSchema.safeParse(request.args);
  if (!parsed.success) return { ok: false, error: { code: "invalid_arguments", message: parsed.error.message } };
  const args = parsed.data;
  if (!authorized) return { ok: false, error: { code: "policy_blocked", message: route } };
  if (!environment?.ownership.complete || !isFactoryProjectTracked(projectKey, environment.config)) {
    return { ok: false, error: { code: "policy_blocked", message: "Track the local project and verify thread ownership before configuring Factory." } };
  }
  if (args.action === "enroll_dry_run") {
    const deliveryLoop = await ports.enroll(args);
    if (deliveryLoop.mode === "live" && (
      (args.linearTeamKey && args.linearTeamKey !== deliveryLoop.linearTeamKey)
      || (args.linearProjectId && args.linearProjectId !== deliveryLoop.linearProjectId)
    )) {
      return { ok: false, error: { code: "policy_blocked", message: "Change live enrollment from the Factory operator controls." } };
    }
    return { ok: true, data: { projectKey, deliveryLoop } };
  }
  if (args.action === "set_linear_scope") {
    if (!ports.setLinearScope) {
      return { ok: false, error: { code: "provider_unavailable", message: "Linear scope configuration is unavailable." } };
    }
    return { ok: true, data: { projectKey, deliveryLoop: await ports.setLinearScope(args) } };
  }
  if (args.action === "set_atlassian_scope") {
    if (!ports.setAtlassianScope || (ports.atlassianDiscovery?.() ?? "missing") === "missing") {
      return { ok: false, error: { code: "provider_unavailable", message: "Connect Atlassian Rovo MCP before setting a Jira scope." } };
    }
    // Scope only: the runtime keeps enrollment and mode, so a live loop stays live.
    return { ok: true, data: { projectKey, deliveryLoop: await ports.setAtlassianScope(args) } };
  }
  if (args.action === "adopt_current_thread") {
    const caller = request.context?.caller;
    if (!caller || !isAppServerBackendKind(caller.backend) || !ports.adoptCurrentThread) {
      return { ok: false, error: { code: "policy_blocked", message: "Adoption requires an existing thread on the Factory owner." } };
    }
    const threadRef = buildThreadUrl({ backend: caller.backend, threadId: caller.threadId });
    const deliveryLoop = await ports.adoptCurrentThread({ projectKey, threadRef, issueKeys: args.issueKeys });
    return { ok: true, data: { projectKey, threadRef, issueKeys: args.issueKeys, deliveryLoop } };
  }
  if (args.action === "set_worktree_pool_size" || args.action === "purge_worktree_pool") {
    if (!ports.worktreePool) return { ok: false, error: { code: "provider_unavailable", message: "Factory worktree pool is unavailable." } };
    const result = await ports.worktreePool(args);
    return { ok: true, data: { projectKey, worktreePoolSize: result.config.worktreePoolSize ?? 0, worktreePool: result.worktreePool } };
  }
  if (args.action === "set_item_placement") {
    if (!ports.setItemPlacement) {
      return { ok: false, error: { code: "provider_unavailable", message: "Delivery loop item placement is unavailable." } };
    }
    const result = await ports.setItemPlacement(args);
    return { ok: true, data: { projectKey, issueId: args.issueId, placement: result } };
  }

  if (args.action === "set_models") {
    const current = projectSetupSnapshot(projectKey, environment, project);
    if (args.expectedRevision !== current.revision) {
      return { ok: false, error: { code: "policy_blocked", message: "Read current Factory setup before changing models." } };
    }
    let automation;
    try {
      automation = selectFactoryModels(resolveFactoryProjectAutomation(current.assignment), args, environment);
    } catch (error) {
      return { ok: false, error: { code: "invalid_arguments", message: String(error) } };
    }
    const proposed = projectSetupSnapshot(projectKey, environment, project, {
      assignment: { ...current.assignment, automation }, tracked: true,
    });
    if (args.preview) return { ok: true, data: { ...explainProjectDispatch(environment, proposed) } };
    if (args.expectedPlanDigest !== proposed.plan.digest || raisesProjectAutomation(current.assignment, proposed.assignment)) {
      return { ok: false, error: { code: "policy_blocked", message: "Preview the current model plan and supply expectedPlanDigest." } };
    }
    const decision = automation.models.decision;
    await ports.saveAssignment(projectKey, proposed.assignment, factorySettingsRevision(environment.config, projectKey), undefined,
      decision ? environment.decisionRevision?.(decision) : undefined);
    const fresh = await ports.readRegisteredPolicy(projectKey);
    const owner = await ports.environment?.(projectKey, fresh.origin);
    if (!owner?.ownership.complete) {
      return { ok: false, error: { code: "provider_unavailable", message: "Saved. Refresh setup to verify the owner and model choices." } };
    }
    const actual = projectSetupSnapshot(projectKey, owner, fresh);
    return { ok: true, data: { ...actual, verified: actual.plan.digest === proposed.plan.digest
      && actual.owner.instanceId === current.owner.instanceId && actual.tracked } };
  }
  const library = ports.readLibrary();
  const preset = allFactoryWorkflows(library.workflows).find((workflow) => workflow.id === args.workflowId);
  if (!preset) return { ok: false, error: { code: "not_found", message: "Unknown profile workflow preset." } };
  const missing = args.steps?.find((step) => step.snippetId && !resolvePromptSnippet(step.snippetId, projectKey, library.snippets));
  if (missing) return { ok: false, error: { code: "not_found", message: `Unknown prompt snippet for step ${missing.id}.` } };
  const previous = library.assignments[projectKey];
  const revision = setupRevision(projectKey, environment, project);
  if ((args.expectedRevision !== undefined && args.expectedRevision !== revision)
    || (!args.preview && args.expectedRevision === undefined && args.automation)) {
    return { ok: false, error: { code: "policy_blocked", message: "Read Factory setup and supply the current expectedRevision." } };
  }
  let automation = previous?.automation;
  if (args.automation) {
    try {
      // assign_workflow replaces the entire role map. Only set_models patches individual slots.
      const selection = selectFactoryModels({
        ...resolveFactoryProjectAutomation(previous), models: {}, modelOptions: undefined,
      }, args.automation, environment);
      automation = { ...selection, ...args.automation, models: selection.models, modelOptions: selection.modelOptions };
    } catch (error) {
      return { ok: false, error: { code: "invalid_arguments", message: String(error) } };
    }
  }
  const assignment: FactoryProjectWorkflowAssignment = {
    workflowId: preset.id,
    openPrAuthority: args.openPrAuthority ?? previous?.openPrAuthority,
    ...(automation ? { automation } : {}),
    // Keep the operator's approval. A changed model or account drops it below; an Agent cannot supply one.
    ...(previous?.decisionCalls ? { decisionCalls: previous.decisionCalls } : {}),
    ...(args.steps ? { override: { basedOnRevision: preset.revision, steps: normalizeWorkflowSteps(args.steps) } } : {}),
  };
  const proposed = projectSetupSnapshot(projectKey, environment, project, {
    assignment, tracked: true, preserveAutomation: !args.automation,
  });
  if (args.preview) return { ok: true, data: { ...explainProjectDispatch(environment, proposed) } };
  if (raisesProjectAutomation(previous, proposed.assignment)) {
    return { ok: false, error: { code: "policy_blocked", message: route } };
  }
  if (raisesFactoryOpenPrAuthority(projectKey, library, assignment)) {
    return { ok: false, error: { code: "policy_blocked", message: FACTORY_OPEN_PR_AUTHORITY_OPERATOR_MESSAGE } };
  }
  const saved = await ports.saveAssignment(projectKey, proposed.assignment, factorySettingsRevision(environment.config, projectKey));
  return { ok: true, data: { ...projectSetupSnapshot(projectKey, {
    ...environment, config: { ...environment.config, workflowLibrary: saved },
  }, project) } };
}

export interface FactoryAgentToolsDeps extends FactoryRiskPorts {
  assessRisk?: ReturnType<typeof createFactoryRiskAssessor>;
  portfolio?: (request: PwrAgentFactoryRequest<"read_factory_portfolio" | "manage_factory_portfolio">) => Promise<PwrAgentFactoryResponse>;
  projectSetup?: FactoryProjectSetupPorts;
  listProjects: () => Promise<FactoryProjectOption[]>;
  readLocalItems?: (projectKey: string) => Promise<FactoryLocalItem[]>;
  /** Today's cost against the limit in force, and the confirmed maximum one coding turn reserves. Reads only. */
  readBudget?: (projectKey: string) => Promise<{
    budget: FactoryDayBudget;
    turnMaxUsd?: number;
    codingBudgetMode?: FactoryCodingBudgetMode;
    codingBudgetHoldReason?: string;
    /** The saved setup, which says whether a held thread is excluded or its project paused. */
    assignment?: FactoryBudgetHoldContext["assignment"];
  } | undefined>;
  readProject: (request: FactoryProjectReadRequest) => Promise<FactoryProjectProjection>;
  readFocus: () => { focus: OperatorFocusSnapshot; receivedAt: number } | undefined;
  sendUiCommand: (command: FactoryUiCommandInput) => Promise<PwrAgentFactoryResponse<FocusFactoryItemToolData> | undefined>;
  readPolicy: (projectKey: string) => Promise<FactoryPolicy>;
  readGuards: (lookup: {
    projectKey: string;
    repository?: string;
    prUrl?: string;
    threadId?: string;
  }) => Promise<Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">>
    | Pick<FactoryAutopilotGuardState, "handsOff" | "mergeHeld" | "forgeAutomationPaused">;
  listProjectTodos?: (projectKey: string, repositoryKey?: string) => Promise<ThreadTodo[]>;
  listAutopilotRuns?: (projectKey: string) => FactoryRun[];
  /** The machines of one repository: who coordinates, who accepts work and what holds the rest. */
  readFleet?: (repositoryKey: string) => Promise<FactoryFleetSnapshot>;
  readGithubCompare?: (params: {
    repository: string;
    reviewedHeadSha: string;
    currentHeadSha: string;
  }) => Promise<{ files: string[]; truncated?: boolean } | undefined>;
  readThreadReviewsForPr?: (params: {
    repository: string;
    prNumber: number;
    linkedThreads: readonly FactoryLinkedThreadSummary[];
  }) => ThreadReview[];
  readPrivatePrReviewsForPr?: (params: {
    repository: string;
    prNumber: number;
  }) => readonly FactoryPrivatePrReviewRecord[];
  hasLiveReviewForPr?: (params: { repository: string; prNumber: number }) => boolean;
  evaluateReviewCoverage?: EvaluateFactoryReviewCoverage;
  reviewDiffPorts?: ReviewDiffReaderPorts;
  recordAssessedRisk?: (params: {
    projectKey: string;
    runId: string;
    commitOid: string;
    change: FactoryChangeSummary;
    assessment: FactoryRiskAssessment;
    risk: LandingRisk;
    changedFiles: string[];
  }) => Promise<void>;
  dispatchFollowUp: (params: {
    project: FactoryProjectOption;
    repository: string;
    prNumber: number;
    prUrl: string;
    prTitle?: string;
    headSha?: string;
    prompt: string;
    linkedThreads: readonly FactoryLinkedThreadSummary[];
    createIsolatedWorktree?: boolean;
  }) => Promise<FactoryDispatchThreadResult>;
  mergePullRequest: (params: {
    projectKey: string;
    repository: string;
    prNumber: number;
    prUrl: string;
    headOid: string;
    method: FactoryMergeMethod;
  }) => Promise<{ merged: boolean; queued?: boolean; summary: string }>;
  /** Starts a managed review of the PR in its owning thread; never starts a thread. */
  startOwningThreadReview?: (params: {
    target: FactoryReviewTarget;
    repository: string;
    prNumber: number;
    prUrl: string;
  }) => Promise<FactoryOwningThreadReviewResult>;
  /** Starts an isolated, operator-requested private review-only run for an ownerless PR. */
  startPrivatePrReview?: (params: {
    projectKey: string;
    repository: string;
    prNumber: number;
    expectedHeadSha?: string;
  }) => Promise<FactoryPrivatePrReviewStartResponse>;
  conditionalMerge?: ConditionalMergeCoordinator;
  now?: () => number;
}

function normalizeRepoSlug(value: string): string {
  return value.trim().toLowerCase().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
}

function projectRepoSlug(project: FactoryProjectOption): string | undefined {
  return project.origin ? `${project.origin.owner}/${project.origin.repository}` : undefined;
}

function formatSkillToken(skill: string): string {
  const trimmed = skill.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("$") ? trimmed : `$${trimmed}`;
}

export function buildFollowUpPrompt(params: {
  repository: string;
  prNumber: number;
  prUrl: string;
  instructions: string;
  skills?: readonly string[];
}): string {
  const skillTokens = (params.skills ?? []).map(formatSkillToken).filter(Boolean);
  const header = `Factory follow-up for ${params.repository}#${params.prNumber} (${params.prUrl}):`;
  const skillsLine = skillTokens.length > 0 ? `Run skills: ${skillTokens.join(" ")}` : undefined;
  return [header, skillsLine, params.instructions].filter(Boolean).join("\n\n");
}

function laneForPr(pr: FactoryProjectPullRequest): "Needs you" | "Agents working" | "Waiting" | "Intake" {
  const checks = pr.activity?.checks;
  const review = pr.activity?.review;
  const local = pr.localState;
  if (
    checks === "failed"
    || review === "changes_requested"
    || local?.mergeable === "conflicting"
    || local?.managedReview === "open_findings"
  ) {
    return "Needs you";
  }
  if (local?.agentRunning || checks === "pending") {
    return "Agents working";
  }
  if (pr.draft || local?.snoozed) {
    return "Waiting";
  }
  return "Waiting";
}

function resolveProjectFromQuery(
  options: readonly FactoryProjectOption[],
  query: { projectKey?: string; repository?: string },
  focus: OperatorFocusSnapshot | undefined,
): FactoryProjectOption | undefined {
  const projects = options.filter((project) => project.tracked ?? !project.requiresRegistration);
  if (query.projectKey) {
    return projects.find((p) => p.key === query.projectKey);
  }
  if (query.repository) {
    const target = normalizeRepoSlug(query.repository);
    return projects.find((p) => {
      const slug = projectRepoSlug(p)?.toLowerCase();
      return slug === target || p.origin?.repository.toLowerCase() === target || p.label.trim().toLowerCase() === target;
    });
  }
  if (focus?.view === "factory" && focus.factory) {
    if (focus.factory.projectKey) {
      const focused = projects.find((p) => p.key === focus.factory?.projectKey);
      if (focused) return focused;
    }
    if (focus.factory.repository) {
      const target = normalizeRepoSlug(focus.factory.repository);
      const focused = projects.find((p) => projectRepoSlug(p)?.toLowerCase() === target);
      if (focused) return focused;
    }
  }
  return projects.find((p) => Boolean(p.origin)) ?? projects[0];
}

export interface ResolveFactoryPrReviewCoverageInput {
  repository: string;
  prNumber: number;
  projectKey?: string;
  projectDir?: string;
  currentHeadSha?: string;
  baseSha?: string;
  reviews: readonly ThreadReview[];
  privateReviews?: readonly FactoryPrivatePrReviewRecord[];
  run?: FactoryRun;
  githubApprovals?: ReadonlyArray<{ state?: string; commitOid?: string }>;
  linkedThreads?: readonly { threadRef: string; instanceId?: string }[];
  agentRunning?: boolean;
  /** True while a live managed review is currently running on this PR. */
  liveReviewRunning?: boolean;
  /**
   * Optional board-projected local state (`prRow.localState`) when matching the
   * current head. Open findings are always honored as a hard gate; settled
   * state is only used as a fallback when no local or autopilot review records
   * were present to evaluate directly.
   */
  boardLocalState?: {
    headOid?: string;
    managedReview?: "running" | "settled" | "open_findings";
    openReviewFindings?: number;
    reviewCoverage?: FactoryReviewCoverageSummary;
  };
  waitForModel?: boolean;
  waitUntil?: number;
  evaluateReviewCoverage?: EvaluateFactoryReviewCoverage;
}

export interface ResolvedFactoryPrReviewCoverage {
  reviewedHeadSha?: string;
  coversCurrentHead: boolean;
  openBlockers: number;
  coverage?: FactoryReviewCoverageSummary;
  coverageAnchorReviewId?: string;
  settledReviews: Array<{
    id: string;
    status: string;
    headCommit?: string;
    fixedThroughCommit?: string;
    openFindings: number;
    evidenceKind?: FactoryReviewEvidenceKind;
    scope?: "owning_thread" | "private_review_only";
  }>;
  adHocOpinions: Array<{
    id: string;
    status: string;
    headCommit?: string;
    title?: string;
    evidenceKind: "ad_hoc_opinion";
  }>;
  partialReviews: Array<{
    id: string;
    status: string;
    headCommit?: string;
    title?: string;
    evidenceKind: "partial_or_invalid";
  }>;
}

function anchorWithOpenItemGuard(
  review: ThreadReview,
): ReviewCoverageAnchorDetail | undefined {
  const base = selectReviewCoverageAnchor([review]);
  if (!base) return undefined;
  const openItems = review.items.filter((item) => item.status === "open").length;
  if (openItems > 0 && base.openFindings === 0) {
    return { ...base, settled: false, openFindings: openItems };
  }
  return base;
}

function evaluateExactHeadFallback(
  currentHead: string,
  anchor?: ReviewCoverageAnchorDetail,
): FactoryReviewCoverageSummary {
  const result = evaluateReviewCoverageDeterministic({
    mode: "exact_head",
    currentHead,
    ...(anchor ? { anchor } : {}),
  });
  const verdict = result.outcome === "covered" ? "covered" : "needs_review";
  const reasonCode = result.outcome === "ask_model" ? "strict_head_moved" : result.reasonCode;
  const reason = result.outcome === "ask_model"
    ? "Head moved since review; exact-head review is required"
    : result.reason;
  const judgedBy = result.outcome === "ask_model" ? "exact" : result.judgedBy;
  return toReviewCoverageSummary({
    mode: "exact_head",
    verdict,
    reasonCode,
    reason,
    judgedBy,
    currentHead,
    ...(anchor ? { reviewedHead: anchor.fixedThrough ?? anchor.reviewedHead } : {}),
  });
}

function collectLocalReviewThreads(
  linkedThreads: readonly { threadRef: string; instanceId?: string }[] | undefined,
): ReviewCoverageThreadRef[] {
  const threads: ReviewCoverageThreadRef[] = [];
  const seen = new Set<string>();
  for (const linked of linkedThreads ?? []) {
    if (linked.instanceId) continue;
    const parsed = parseThreadUrl(linked.threadRef);
    if (!parsed?.backend || !parsed.threadId) continue;
    const key = `${parsed.backend}:${parsed.threadId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    threads.push({ backend: parsed.backend, threadId: parsed.threadId });
  }
  return threads;
}

/**
 * Evaluates whether a settled independent review covers a PR head using the
 * same anchor selection and coverage runtime as the Factory board and thread
 * PR chips. Without an injected coverage evaluator, fails closed to exact-head
 * verification.
 */
export async function resolveFactoryPrReviewCoverage(
  input: ResolveFactoryPrReviewCoverageInput,
): Promise<ResolvedFactoryPrReviewCoverage> {
  const current = input.currentHeadSha?.trim().toLowerCase() || undefined;
  const baseSha = input.baseSha?.trim().toLowerCase() || undefined;

  const settledReviews: ResolvedFactoryPrReviewCoverage["settledReviews"] = [];
  const adHocOpinions: ResolvedFactoryPrReviewCoverage["adHocOpinions"] = [];
  const partialReviews: ResolvedFactoryPrReviewCoverage["partialReviews"] = [];
  const runnableReviews: ThreadReview[] = [];
  const runnableById = new Map<string, ThreadReview>();
  let openBlockers = 0;
  let exactOpenReview: ThreadReview | undefined;
  let exactHandledReview: ThreadReview | undefined;
  let newestSettledReview: { sha: string; createdAt: number } | undefined;

  for (const review of input.reviews) {
    const headCommit = review.context?.headCommit?.toLowerCase();
    const evidenceKind = classifyReviewEvidence(review);
    if (evidenceKind === "ad_hoc_opinion") {
      // Ad hoc opinions (explicit record_review entries) never count as managed review evidence.
      adHocOpinions.push({
        id: review.id,
        status: review.status,
        ...(headCommit ? { headCommit } : {}),
        ...(review.title ? { title: review.title } : {}),
        evidenceKind: "ad_hoc_opinion",
      });
      continue;
    }
    if (evidenceKind === "partial_or_invalid") {
      partialReviews.push({
        id: review.id,
        status: review.status,
        ...(headCommit ? { headCommit } : {}),
        ...(review.title ? { title: review.title } : {}),
        evidenceKind: "partial_or_invalid",
      });
      if (!review.couldNotRun && review.status !== "dismissed") {
        const openItems = review.items.filter((item) => item.status === "open").length;
        const fixedThrough = review.fixedThroughCommit?.toLowerCase();
        if (openItems > 0 && current && (headCommit === current || fixedThrough === current)) {
          openBlockers += openItems;
        }
      }
      continue;
    }
    runnableReviews.push(review);
    runnableById.set(review.id, review);
    // Dismissing a review intentionally leaves individual findings `open` so
    // reopening restores them; a dismissed review never contributes open blockers.
    const openItems = review.status === "dismissed"
      ? 0
      : review.items.filter((item) => item.status === "open").length;
    const open = Math.max(openFindingCount(review), openItems);
    const fixedThrough = review.fixedThroughCommit?.toLowerCase();
    const effectiveSha = fixedThrough ?? headCommit;
    settledReviews.push({
      id: review.id,
      status: review.status,
      ...(headCommit ? { headCommit } : {}),
      ...(fixedThrough ? { fixedThroughCommit: fixedThrough } : {}),
      openFindings: open,
      evidenceKind: "managed_review",
      scope: "owning_thread",
    });
    if (current && (headCommit === current || fixedThrough === current)) {
      openBlockers += open;
      if (open > 0 && (!exactOpenReview || review.createdAt > exactOpenReview.createdAt)) {
        exactOpenReview = review;
      }
      if (
        open === 0
        && review.status === "handled"
        && (!exactHandledReview || review.createdAt > exactHandledReview.createdAt)
      ) {
        exactHandledReview = review;
      }
    }
    if (
      effectiveSha
      && open === 0
      && review.status === "handled"
      && (!newestSettledReview || review.createdAt > newestSettledReview.createdAt)
    ) {
      newestSettledReview = { sha: effectiveSha, createdAt: review.createdAt };
    }
  }

  const privateRecords = input.privateReviews ?? [];
  for (const record of privateRecords) {
    if (isValidManagedPrivatePrReview(record)) {
      settledReviews.push({
        id: `private-pr-review:${record.id}`,
        status: record.result === "clear" ? "handled" : "open",
        headCommit: record.headOid.toLowerCase(),
        openFindings: record.result === "findings" ? record.findingCount : 0,
        evidenceKind: "managed_review",
        scope: "private_review_only",
      });
    } else if (
      record.result === "inconclusive"
      || record.result === "failed"
      || record.result === "cancelled"
    ) {
      partialReviews.push({
        id: `private-pr-review:${record.id}`,
        status: record.result,
        headCommit: record.headOid.toLowerCase(),
        evidenceKind: "partial_or_invalid",
      });
    }
  }
  const privateCoverage = evaluatePrivatePrReviewCoverage(privateRecords, current);
  if (privateCoverage.openFindings > 0) {
    openBlockers = Math.max(openBlockers, privateCoverage.openFindings);
  }

  const runReviewedHead = input.run?.review.lastReviewedHeadOid?.toLowerCase();
  const runOpenBlockers = input.run?.review.openBlockers ?? 0;
  const runAnchor: ReviewCoverageAnchorDetail | undefined = runReviewedHead
    ? {
        reviewId: input.run!.review.lastReviewId ?? `autopilot-review:${input.run!.id}:${runReviewedHead}`,
        reviewedHead: runReviewedHead,
        settled: input.run!.review.settled && runOpenBlockers === 0,
        openFindings: runOpenBlockers,
        createdAt: input.run!.updatedAt ?? 0,
        findings: [],
      }
    : undefined;
  if (runOpenBlockers > 0) {
    openBlockers = Math.max(openBlockers, runOpenBlockers);
  }

  const boardMatchesHead = Boolean(
    current
    && input.boardLocalState?.headOid?.toLowerCase() === current,
  );
  if (boardMatchesHead && input.boardLocalState?.managedReview === "open_findings") {
    openBlockers = Math.max(openBlockers, input.boardLocalState.openReviewFindings ?? 1);
  }

  const rawLocalAnchor = selectReviewCoverageAnchor(runnableReviews);
  const newestLocalAnchor = rawLocalAnchor
    ? (() => {
        const source = runnableById.get(rawLocalAnchor.reviewId);
        const openItems = source ? source.items.filter((item) => item.status === "open").length : 0;
        return openItems > 0 && rawLocalAnchor.openFindings === 0
          ? { ...rawLocalAnchor, settled: false, openFindings: openItems }
          : rawLocalAnchor;
      })()
    : undefined;

  const exactOpenAnchor = exactOpenReview ? anchorWithOpenItemGuard(exactOpenReview) : undefined;
  const exactHandledAnchor = exactHandledReview ? anchorWithOpenItemGuard(exactHandledReview) : undefined;
  let anchor: ReviewCoverageAnchorDetail | undefined;
  if (exactOpenAnchor) {
    anchor = exactOpenAnchor;
  } else if (runAnchor && runAnchor.openFindings > 0) {
    anchor = runAnchor;
  } else if (exactHandledAnchor) {
    anchor = exactHandledAnchor;
  } else if (newestLocalAnchor && newestLocalAnchor.openFindings > 0) {
    anchor = newestLocalAnchor;
    openBlockers = Math.max(openBlockers, newestLocalAnchor.openFindings);
  } else if (runAnchor && current && runAnchor.reviewedHead === current && runAnchor.settled && runAnchor.openFindings === 0) {
    anchor = runAnchor;
  } else {
    anchor = newestLocalAnchor ?? runAnchor;
  }

  const evaluatedAnchor = openBlockers > 0 && anchor && anchor.openFindings === 0
    ? { ...anchor, settled: false, openFindings: openBlockers }
    : anchor;

  const [owner = "", repo = ""] = input.repository.split("/");
  const prKey = buildPullRequestStatusKey({
    provider: "github.com",
    org: owner,
    repo,
    number: input.prNumber,
  });
  const threads = collectLocalReviewThreads(input.linkedThreads);
  const liveReviewRunning = Boolean(
    input.liveReviewRunning || input.boardLocalState?.managedReview === "running",
  );

  let coverage: FactoryReviewCoverageSummary | undefined;
  if (current && !liveReviewRunning) {
    coverage = input.evaluateReviewCoverage
      ? await input.evaluateReviewCoverage({
          prKey,
          ...(input.projectKey ? { projectKey: input.projectKey } : {}),
          ...(input.projectDir ? { projectDir: input.projectDir } : {}),
          currentHead: current,
          ...(baseSha ? { baseSha } : {}),
          ...(evaluatedAnchor ? { anchor: evaluatedAnchor } : {}),
          agentRunning: Boolean(input.agentRunning),
          threads,
          ...(input.waitForModel !== undefined ? { waitForModel: input.waitForModel } : {}),
          ...(input.waitUntil !== undefined ? { waitUntil: input.waitUntil } : {}),
        }).catch(() => evaluateExactHeadFallback(current, evaluatedAnchor))
      : evaluateExactHeadFallback(current, evaluatedAnchor);
    if (openBlockers > 0 && coverage.reasonCode !== "open_findings") {
      coverage = toReviewCoverageSummary({
        mode: coverage.mode,
        verdict: "needs_review",
        reasonCode: "open_findings",
        reason: `${openBlockers} ${openBlockers === 1 ? "open review finding" : "open review findings"}`,
        judgedBy: "exact",
        currentHead: current,
        ...(coverage.reviewedHead ? { reviewedHead: coverage.reviewedHead } : {}),
      });
    }
  } else if (current && liveReviewRunning && openBlockers > 0) {
    coverage = toReviewCoverageSummary({
      mode: "exact_head",
      verdict: "needs_review",
      reasonCode: "open_findings",
      reason: `${openBlockers} ${openBlockers === 1 ? "open review finding" : "open review findings"}`,
      judgedBy: "exact",
      currentHead: current,
      ...(evaluatedAnchor ? { reviewedHead: evaluatedAnchor.fixedThrough ?? evaluatedAnchor.reviewedHead } : {}),
    });
  }

  let coversCurrentHead = !liveReviewRunning && openBlockers === 0 && coverage?.verdict === "covered";

  if (!liveReviewRunning && openBlockers === 0 && !coversCurrentHead && privateCoverage.coversExactHead && privateCoverage.coverage) {
    coversCurrentHead = true;
    coverage = privateCoverage.coverage;
    if (privateCoverage.record) {
      anchor = {
        reviewId: `private-pr-review:${privateCoverage.record.id}`,
        reviewedHead: privateCoverage.record.headOid.toLowerCase(),
        settled: true,
        openFindings: 0,
        createdAt: privateCoverage.record.updatedAt,
        findings: [],
      };
    }
  } else if (
    !liveReviewRunning
    && !anchor
    && privateCoverage.coverage
    && (!coverage || coverage.reasonCode === "no_review")
  ) {
    coverage = privateCoverage.coverage;
  }

  let githubReviewedHead: string | undefined;
  let githubApprovesExactHead = false;
  for (const gh of input.githubApprovals ?? []) {
    if (gh.state?.toUpperCase() !== "APPROVED" || !gh.commitOid) continue;
    const sha = gh.commitOid.toLowerCase();
    if (!githubReviewedHead) githubReviewedHead = sha;
    if (current && sha === current) {
      githubApprovesExactHead = true;
      githubReviewedHead = current;
    }
  }
  if (!liveReviewRunning && openBlockers === 0 && githubApprovesExactHead) {
    coversCurrentHead = true;
  }

  let boardFallbackReviewedHead: string | undefined;
  const boardCoverageMatchesHead = !input.boardLocalState?.reviewCoverage?.currentHead
    || input.boardLocalState.reviewCoverage.currentHead.toLowerCase() === current;
  if (
    !liveReviewRunning
    && !coversCurrentHead
    && openBlockers === 0
    && input.reviews.length === 0
    && privateRecords.length === 0
    && !runReviewedHead
    && boardMatchesHead
    && input.boardLocalState?.managedReview === "settled"
    && (input.boardLocalState.openReviewFindings ?? 0) === 0
    && input.boardLocalState.reviewCoverage?.verdict !== "needs_review"
    && boardCoverageMatchesHead
  ) {
    coversCurrentHead = true;
    if (input.boardLocalState.reviewCoverage) {
      coverage = input.boardLocalState.reviewCoverage;
    }
    boardFallbackReviewedHead = input.boardLocalState.reviewCoverage?.reviewedHead?.toLowerCase() ?? current;
  }

  const fallbackReviewedHeadSha = newestSettledReview?.sha
    ?? (privateCoverage.coversExactHead ? privateCoverage.record?.headOid.toLowerCase() : undefined)
    ?? (runReviewedHead && input.run!.review.settled && input.run!.review.openBlockers === 0 ? runReviewedHead : undefined)
    ?? githubReviewedHead
    ?? boardFallbackReviewedHead;
  const reviewedHeadSha = anchor?.settled && anchor.openFindings === 0
    ? (current && (anchor.reviewedHead === current || anchor.fixedThrough === current)
        ? current
        : (anchor.fixedThrough ?? anchor.reviewedHead))
    : fallbackReviewedHeadSha;

  return {
    reviewedHeadSha,
    coversCurrentHead,
    openBlockers,
    ...(coverage ? { coverage } : {}),
    ...(anchor ? { coverageAnchorReviewId: anchor.reviewId } : {}),
    settledReviews,
    adHocOpinions,
    partialReviews,
  };
}

export function createFactoryAgentToolsHandler(
  deps: FactoryAgentToolsDeps,
): PwrAgentFactoryHandler {
  const assessRisk = deps.assessRisk ?? createFactoryRiskAssessor(deps);

  async function loadPrProjection(
    project: FactoryProjectOption,
    prNumber: number,
    refresh?: boolean,
  ): Promise<{ projection: FactoryProjectProjection; repository: string; pr?: FactoryProjectPullRequest }> {
    const repoSlug = projectRepoSlug(project);
    if (!project.origin || !repoSlug) {
      throw new Error(`Project "${project.label}" has no GitHub origin configured.`);
    }
    const baseProjection = await deps.readProject({
      projectKey: project.key,
      repository: project.origin.repository,
      refresh: Boolean(refresh),
    });
    const repositoryId = baseProjection.repository.id;
    const fullProjection = repositoryId
      ? await deps.readProject({
          projectKey: project.key,
          repository: project.origin.repository,
          refresh: Boolean(refresh),
          selection: { repositoryId, number: prNumber },
        })
      : baseProjection;
    const pr = fullProjection.pullRequests.find((entry) => entry.number === prNumber);
    return { projection: fullProjection, repository: repoSlug, pr };
  }

  async function buildPrEvidencePayload(
    project: FactoryProjectOption,
    prNumber: number,
    refresh?: boolean,
    options?: { includeStaleness?: boolean; includePatch?: boolean },
  ): Promise<{
    repository: string;
    projection: FactoryProjectProjection;
    pr?: FactoryProjectPullRequest;
    liveSnapshot?: GithubPrLiveSnapshot;
    headSha?: string;
    baseSha?: string;
    staleness?: FactoryReviewStalenessReport;
    reviewCoverage?: FactoryReviewCoverageSummary;
    coverageAnchorReviewId?: string;
    coversCurrentHead: boolean;
    openBlockers: number;
    linkedThreads: FactoryLinkedThreadSummary[];
    run?: FactoryRun;
    policy: FactoryPolicy;
    alwaysHumanMatches: string[];
    sensitivePaths: Array<{ path: string; kind: string }>;
    settledReviews: ResolvedFactoryPrReviewCoverage["settledReviews"];
    adHocOpinions: ResolvedFactoryPrReviewCoverage["adHocOpinions"];
    partialReviews: ResolvedFactoryPrReviewCoverage["partialReviews"];
    privateReviews: readonly FactoryPrivatePrReviewRecord[];
  }> {
    const [{ projection, repository, pr }, policy, liveSnapshot] = await Promise.all([
      loadPrProjection(project, prNumber, refresh),
      deps.readPolicy(project.key),
      deps.readLivePrSnapshot ? deps.readLivePrSnapshot({ repository: projectRepoSlug(project)!, prNumber, includePatch: options?.includePatch }).catch(() => undefined) : Promise.resolve(undefined),
    ]);
    const selected = projection.selected?.kind === "observed" ? projection.selected : undefined;
    const headSha = (liveSnapshot?.headOid ?? pr?.revision?.headOid ?? selected?.evidence.revision?.headOid)?.toLowerCase();
    const baseSha = (liveSnapshot?.baseOid ?? pr?.revision?.baseOid ?? selected?.evidence.revision?.baseOid)?.toLowerCase();
    const linkedThreads = pr?.localState?.threads ?? [];
    const runs = deps.listAutopilotRuns ? deps.listAutopilotRuns(project.key) : [];
    const run = runs.find((candidate) => candidate.prNumber === prNumber);
    const localReviews = deps.readThreadReviewsForPr
      ? deps.readThreadReviewsForPr({ repository, prNumber, linkedThreads })
      : [];
    const privateReviews = deps.readPrivatePrReviewsForPr
      ? deps.readPrivatePrReviewsForPr({ repository, prNumber })
      : [];
    const githubReviewCommits = liveSnapshot?.humanApprovals.map((approval) => ({
      state: "APPROVED",
      commitOid: approval.commitOid,
    })) ?? [];
    const liveReviewRunning = pr?.localState?.managedReview === "running"
      || Boolean(deps.hasLiveReviewForPr?.({ repository, prNumber }));

    const reviewSummary = await resolveFactoryPrReviewCoverage({
      repository,
      prNumber,
      projectKey: project.key,
      projectDir: project.path,
      currentHeadSha: headSha,
      baseSha,
      reviews: localReviews,
      privateReviews,
      run,
      githubApprovals: githubReviewCommits,
      linkedThreads,
      agentRunning: (pr?.localState?.agentRunning ?? false) || liveReviewRunning,
      liveReviewRunning,
      boardLocalState: pr?.localState
        ? {
            headOid: pr.revision?.headOid?.toLowerCase(),
            managedReview: pr.localState.managedReview,
            openReviewFindings: pr.localState.openReviewFindings,
            reviewCoverage: pr.localState.reviewCoverage,
          }
        : undefined,
      evaluateReviewCoverage: deps.evaluateReviewCoverage,
    });

    const staleness = options?.includeStaleness === false
      ? undefined
      : await analyzeFactoryReviewStaleness(
          {
            projectDir: project.path,
            reviewedHeadSha: reviewSummary.reviewedHeadSha,
            currentHeadSha: headSha,
            baseSha,
          },
          {
            ...deps.reviewDiffPorts,
            ...(deps.readGithubCompare
              ? {
                  readGithubCompare: ({ reviewedHeadSha, currentHeadSha }) =>
                    deps.readGithubCompare!({ repository, reviewedHeadSha, currentHeadSha }),
                }
              : {}),
          },
        );

    const changedFilePaths = liveSnapshot ? factoryChangePaths(liveSnapshot)
      : selected?.change?.files.flatMap(({ path, previousPath }) => previousPath ? [previousPath, path] : [path])
        ?? run?.changedFiles ?? [];
    const alwaysHumanMatches = matchAlwaysHumanPaths(changedFilePaths, policy);
    const sensitivePaths = changedFilePaths
      .map((filePath) => ({ path: filePath, kind: sensitiveKind(filePath) }))
      .filter((entry): entry is { path: string; kind: NonNullable<ReturnType<typeof sensitiveKind>> } => Boolean(entry.kind));

    return {
      repository,
      projection,
      pr,
      liveSnapshot,
      headSha,
      baseSha,
      staleness,
      ...(reviewSummary.coverage ? { reviewCoverage: reviewSummary.coverage } : {}),
      ...(reviewSummary.coverageAnchorReviewId ? { coverageAnchorReviewId: reviewSummary.coverageAnchorReviewId } : {}),
      coversCurrentHead: reviewSummary.coversCurrentHead,
      openBlockers: reviewSummary.openBlockers,
      linkedThreads,
      run,
      policy,
      alwaysHumanMatches,
      sensitivePaths,
      settledReviews: reviewSummary.settledReviews,
      adHocOpinions: reviewSummary.adHocOpinions,
      partialReviews: reviewSummary.partialReviews,
      privateReviews,
    };
  }

  async function handleReadState(args: ReadFactoryStateToolArgs, now = Date.now()): Promise<PwrAgentFactoryResponse> {
    const projects = await deps.listProjects();
    const focusEntry = deps.readFocus();
    const focus = focusEntry?.focus;
    const active = resolveProjectFromQuery(projects, args, focus);

    const projectSummaries = projects.map((project) => ({
      projectKey: project.key,
      label: project.label,
      repository: projectRepoSlug(project),
      path: project.path,
      tracked: project.tracked ?? !project.requiresRegistration,
    }));

    if (!active) {
      return {
        ok: true,
        data: {
          projects: projectSummaries,
          focus: focus?.view === "factory" ? focus.factory : undefined,
        },
      };
    }

    const limit = Math.min(args.limit ?? MAX_LISTED_PRS, MAX_LISTED_PRS);
    const fleetKey = args.includeFleet ? active.repositoryKey : undefined;
    const [projection, policy, todos, fleet, locals] = await Promise.all([
      active.origin ? deps.readProject({
        projectKey: active.key,
        repository: active.origin.repository,
        // The tool also lists pinned PRs outside the bounded inventory page.
        limit: Math.min(limit, FACTORY_PROJECT_PAGE_LIMIT),
        refresh: Boolean(args.refresh),
      }) : { pullRequests: [], truncated: false },
      deps.readPolicy(active.key),
      (args.includeTodos !== false || args.includeBacklog !== false) && deps.listProjectTodos
        ? deps.listProjectTodos(active.key, active.repositoryKey).catch(() => [])
        : Promise.resolve([]),
      // The machine view is extra. A failed read must not hide the board.
      fleetKey && deps.readFleet
        ? deps.readFleet(fleetKey).then(
          (snapshot) => factoryFleetAgentView(snapshot, fleetKey, now),
          () => ({ error: "The machines of this project could not be read." }),
        )
        : Promise.resolve(undefined),
      deps.readLocalItems?.(active.key),
    ]);
    // The budget explains holds. It names its limits from the policy just read, and a failed read must not hide the board.
    const budgetRead = await deps.readBudget?.(active.key).catch(() => undefined);
    const budget = budgetRead && factoryBudgetOutlook(
      budgetRead.budget,
      budgetRead.turnMaxUsd,
      budgetRead.codingBudgetMode ? {
        codingBudgetMode: budgetRead.codingBudgetMode,
        codingBudgetHoldReason: budgetRead.codingBudgetHoldReason,
      } : undefined,
    );
    const runs = deps.listAutopilotRuns ? deps.listAutopilotRuns(active.key) : [];
    const runByPr = new Map<number, FactoryRun>();
    for (const run of runs) {
      if (run.prNumber !== undefined && !runByPr.has(run.prNumber)) runByPr.set(run.prNumber, run);
    }
    const waitingOnPrs = findFactoryBotUpdatesWaitingOnHumanPrs(
      projection.pullRequests.map((pr) => factoryUpdateOverlapInput(pr, runByPr.get(pr.number))),
    );

    const lanes: Record<string, Array<Record<string, unknown>>> = {
      "Needs you": [],
      "Agents working": [],
      "Waiting": [],
      "Intake": [],
    };
    const queueReadyToLand: Array<Record<string, unknown>> = [];
    const queueNeedsYou: Array<{
      number?: number; title: string; url?: string; draft?: boolean; headSha?: string; tag: string; reason: string;
      threadRef?: string;
      priority: number; updatedAt: number; isBot: boolean; hasOwningThread: boolean;
    }> = [];
    let queueBackgroundCount = 0;
    let queueCantUndoCount = 0;
    let queueBlockedCount = 0;
    let queueNeedsReviewCount = 0;
    let queueDraftReadyCount = 0;

    for (const pr of projection.pullRequests.slice(0, limit)) {
      const lane = laneForPr(pr);
      const run = runByPr.get(pr.number);
      const prSummary = {
        number: pr.number,
        title: pr.title,
        url: pr.url,
        draft: pr.draft,
        headSha: pr.revision?.headOid,
        baseSha: pr.revision?.baseOid,
        checks: pr.activity?.checks,
        review: pr.activity?.review,
        managedReview: pr.localState?.managedReview,
        ...(pr.localState?.reviewCoverage ? { reviewCoverage: pr.localState.reviewCoverage } : {}),
        openReviewFindings: pr.localState?.openReviewFindings,
        agentRunning: pr.localState?.agentRunning ?? false,
        linkedThreads: pr.localState?.threads ?? [],
        conditionalMergeStatus: run?.conditionalMergeGate?.status,
      };
      lanes[lane]!.push(prSummary);

      const headOid = pr.revision?.headOid ?? run?.headOid;
      const checks: FactoryQueueInput["checks"] = pr.activity?.checks ?? "absent";
      const mergeableState = factoryMergeability(pr);
      const threads = pr.localState?.threads ?? [];
      const ownerOffline = threads.length > 0 && threads.every((t) => t.instanceId && t.peerStatus && t.peerStatus !== "connected");
      const observedFiles = pr.activity?.changedFiles ?? factoryRunFilesAtHead(run, pr.revision?.headOid);
      const filesTruncated = Boolean(pr.activity?.changedFilesTruncated);
      const filesObserved = observedFiles !== undefined && !filesTruncated;
      const changedFiles = observedFiles ?? [];
      const alwaysHumanPatterns = policy.seats.alwaysHuman ?? [];
      const blast = summarizeFactoryBlastRadius({
        changedFiles,
        additions: pr.activity?.size?.additions,
        deletions: pr.activity?.size?.deletions,
        alwaysHumanMatches: matchAlwaysHumanPaths(changedFiles, policy),
        alwaysHumanPatterns,
      });
      const rollback = classifyFactoryRollback({ changedFiles, inventoryKind: pr.activity?.rollbackKind });
      const openFindings = Math.max(
        pr.localState?.managedReview === "open_findings" ? 1 : 0,
        pr.localState?.openReviewFindings ?? 0, run?.review.openBlockers ?? 0,
      );
      const runningTurn = Boolean(
        threads.some((t) => t.running)
        || (pr.localState?.agentRunning && pr.localState.managedReview !== "running")
        || run?.linkedThread?.running || run?.status === "active",
      );
      const managedReviewRunning = pr.localState?.managedReview === "running";
      const awaitingSpec = Boolean(run?.spec.required && !run.spec.approved && run.stage === "spec");
      const awaitingCommit = Boolean(run?.seats && !run.seats.satisfied && run.headOid === run.seats.commitOid);
      const awaitingApproval = awaitingSpec || awaitingCommit;
      const queueEvicted = pr.localState?.mergeQueueState === "unmergeable" || pr.localState?.mergeQueueState === "removed";
      const inMergeQueue = pr.localState?.mergeQueueState === "queued"
        || pr.localState?.mergeQueueState === "group_checks_running"
        || pr.localState?.mergeQueueState === "merging"
        || Boolean(run?.queuedInMergeQueue);
      const postMergeFailure = Boolean(run?.postMerge?.revertCommitOid);
      let decision: FactoryQueueDecision;
      if (inMergeQueue) {
        decision = { bucket: "background", priority: 4, reasonLabel: "in merge queue" };
      } else if (!pr.firstParty) {
        decision = { bucket: "background", priority: 4, reasonLabel: "external PR" };
      } else {
        decision = classifyFactoryQueueBucket({
          lifecycle: pr.lifecycle,
          draft: pr.draft,
          headOid,
          checksHeadOid: headOid && checks !== "absent" ? headOid : undefined,
          checks,
          mergeableState,
          reviewCoverage: pr.localState?.reviewCoverage,
          openFindings,
          runningTurn,
          managedReviewRunning,
          ownerOffline,
          alwaysHumanMatches: blast.alwaysHumanMatches,
          rollbackKind: rollback.kind,
          filesObserved,
          changedFiles,
          changedLines: pr.activity?.size && pr.activity.size.additions + pr.activity.size.deletions,
          reviewDecision: pr.activity?.review,
          riskRouting: policy.riskRouting,
          requireExactHeadReview: policy.review.coverage === "exact_head",
          hasRecentAgentCompletion: hasRecentFactoryCompletion(threads, factoryAgentRunActivity(run), now),
          awaitingApproval,
          postMergeFailure,
          queueEvicted,
          waitingOnPr: waitingOnPrs.get(pr.number),
        });
        if (filesTruncated && decision.bucket === "needs_you" && decision.reasonLabel === "files not inspected") {
          decision = { bucket: "needs_you", priority: 0, reasonKind: "cant_undo", reasonLabel: "large diff (>100 files)" };
        }
      }

      if (decision.bucket === "ready_to_land") {
        queueReadyToLand.push({
          number: pr.number,
          title: pr.title,
          url: pr.url,
          headSha: headOid,
          tag: "ready",
          readyReason: decision.readyReason,
          reason: decision.reasonLabel,
        });
      } else if (decision.bucket === "needs_you") {
        const tag = pr.draft && decision.reasonKind === "needs_review"
          ? "draft_ready"
          : (decision.reasonKind ?? "needs_review");
        if (tag === "cant_undo") queueCantUndoCount += 1;
        else if (tag === "blocked") queueBlockedCount += 1;
        else if (tag === "draft_ready") queueDraftReadyCount += 1;
        else queueNeedsReviewCount += 1;
        queueNeedsYou.push({
          priority: decision.priority,
          updatedAt: Math.max(pr.activity?.updatedAt ?? 0, factoryAgentRunActivity(run) ?? 0, ...threads.map((thread) => thread.updatedAt ?? 0)),
          isBot: isFactoryBotAuthor(pr.activity?.author, pr.activity?.isBot), hasOwningThread: Boolean(threads.length || factoryRunHasThread(run)),
          number: pr.number,
          title: pr.title,
          url: pr.url,
          draft: pr.draft,
          headSha: headOid,
          tag,
          reason: decision.reasonLabel,
        });
      } else {
        queueBackgroundCount += 1;
      }
    }

    const holdContext: FactoryBudgetHoldContext = {
      budget: budgetRead?.budget,
      assignment: budgetRead?.assignment,
      unlimitedCoding: budget?.codingDollarLimitDisabled === true,
      resumeAt: "in the Factory window",
    };
    const prePr: Array<Record<string, unknown>> = [];
    let queueHeldCount = 0;
    for (const local of locals?.slice(0, limit) ?? []) {
      const item = withCurrentFactoryBudgetHold(local, holdContext, now);
      const { disposition } = item;
      const next = disposition.nextStep;
      // A budget-held review repair round intentionally retains `run.running` (giving `next.status === "running"`),
      // so gate on actual active execution rather than `next.status`.
      const activeExecution = item.agentRunning
        || item.review?.status === "running"
        || item.git?.rebaseInProgress === true
        || Boolean(item.run?.running?.manualActionId);
      // An operator asking for status can itself put Commit first. Keep the
      // actual blocking reason, range-bound failure and any unexpired budget note visible independently.
      const blocking = factoryLaunchBlockingSummary(item);
      const failure = factoryLaunchFailure(item);
      const reason = blocking && (item.agentRunning || next?.step.id === blocking.stepId)
        ? blocking.reason
        : failure && (item.agentRunning || next?.step.id === failure.stepId)
          ? failure.reason : disposition.reasonLine;
      const prLateHandback = item.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID ? item.run?.handback : undefined;
      const activeHandback = item.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID ? activeFactoryHandback(item) : undefined;
      const publication = item.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID ? {
        owner: activeHandback ? "thread" as const : "factory" as const,
        state: activeHandback
          ? activeHandback.state
          : prLateHandback?.state === "ended"
            ? "ended" as const
            : prLateHandback?.state === "published"
              ? "published" as const
              : "factory" as const,
        ...(activeHandback ? { handbackId: activeHandback.id, headSha: activeHandback.headOid } : {}),
        ...(!activeHandback && prLateHandback?.state === "ended" && prLateHandback.endReason
          ? { endedBecause: prLateHandback.endReason }
          : {}),
      } : undefined;
      const hold = next ? factoryLocalHold(item.run, now) : undefined;
      const budgetHold = hold && factoryItemBudgetHold(item, holdContext, now);
      if (hold && !activeExecution) queueHeldCount += 1;
      const rerun = next?.stale ? factoryReceiptStaleReason(item.run?.done.findLast((receipt) => receipt.stepId === next.step.id), {
        headOid: item.headOid, baseOid: item.git.baseTipCommit, policyKey: item.policyKey,
      }) : undefined;
      // Only PR Late's coding steps reserve from the daily budget.
      const reserves = next && item.prMode === "late" && item.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
        && (next.step.kind === "prompt" || next.step.kind === "review") ? budget?.nextReservationUsd : undefined;
      const summary = {
        ...(failure && item.agentRunning ? { recovery: { stepId: failure.stepId, waitingForIdle: true, action: failure.operatorAction } } : {}),
        key: item.key, threadRef: item.threadRef, title: item.title, branch: item.branch,
        headSha: item.headOid, reason, agentRunning: item.agentRunning,
        ...(blocking ? { blocking } : {}),
        ...(publication ? { publication } : {}),
        ...(failure ? { failure } : {}),
        // The step that starts next. A hold names the step it refused, which can be a later one.
        ...(next ? { nextStep: {
          id: next.step.id, label: next.step.label, status: next.status,
          ...(next.subLabel ? { detail: next.subLabel } : {}),
          ...(rerun ? { rerunBecause: rerun } : {}),
          ...(reserves !== undefined ? { reservesUsd: reserves } : {}),
        } } : {}),
        ...(hold ? { hold: {
          ...(hold.stepLabel ? { step: hold.stepLabel } : {}),
          until: new Date(hold.until).toISOString(),
          // A budget refusal stored its amounts and advice. Those are history, so the reason says what is true now.
          ...(budgetHold ? {
            reason: budgetHold.summary, budgetState: budgetHold.state,
            ...(budgetHold.now ? { budgetNow: budgetHold.now } : {}),
            recorded: {
              ...(budgetHold.recorded.at !== undefined ? { at: new Date(budgetHold.recorded.at).toISOString() } : {}),
              text: budgetHold.recorded.text,
            },
          } : hold.reason ? { reason: hold.reason } : {}),
        } } : {}),
      };
      const needsYou = disposition.lane === "needs_you";
      lanes[needsYou ? "Needs you" : item.agentRunning ? "Agents working" : "Waiting"]!.push(summary);
      if (!needsYou) {
        prePr.push(summary);
        continue;
      }
      const blocked = disposition.pillKind === "blocked";
      if (blocked) queueBlockedCount += 1;
      else queueNeedsReviewCount += 1;
      queueNeedsYou.push({
        ...summary, tag: blocked ? "blocked" : "needs_review", priority: disposition.reasonRank,
        updatedAt: item.lastActivityAt, isBot: false, hasOwningThread: true,
      });
    }

    const queue = {
      prePr,
      readyToLand: queueReadyToLand,
      needsYou: queueNeedsYou.sort(compareFactoryNeedsPriority),
      backgroundCount: queueBackgroundCount,
      summary: {
        readyCount: queueReadyToLand.length,
        cantUndoCount: queueCantUndoCount,
        blockedCount: queueBlockedCount,
        needsReviewCount: queueNeedsReviewCount,
        draftReadyCount: queueDraftReadyCount,
        backgroundCount: queueBackgroundCount,
        heldCount: queueHeldCount,
      },
    };

    const openTodos = todos.filter((t) => t.status === "open");
    const decisionTodos = args.includeTodos === false
      ? undefined
      : openTodos
          .filter((t) => t.action?.type !== "start_thread")
          .slice(0, MAX_LISTED_TODOS)
          .map((t) => ({
            id: t.id,
            kind: t.kind,
            title: t.title,
            detail: t.detail?.slice(0, 300),
            actionType: t.action?.type,
            instanceId: t.federationTarget?.scope === "remote" ? t.federationTarget.instanceId : undefined,
          }));
    const backlogTodos = args.includeBacklog === false
      ? undefined
      : openTodos
          .filter((t) => t.action?.type === "start_thread" && !isDreamingBuilderKey(t.key))
          .slice(0, MAX_LISTED_TODOS)
          .map((t) => ({
            id: t.id,
            title: t.title,
            detail: t.detail?.slice(0, 300),
            instanceId: t.federationTarget?.scope === "remote" ? t.federationTarget.instanceId : undefined,
          }));

    return {
      ok: true,
      data: {
        projects: projectSummaries,
        activeProject: {
          projectKey: active.key,
          label: active.label,
          repository: projectRepoSlug(active),
          policyMode: policy.autopilot.mode,
          alwaysHumanPaths: policy.seats.alwaysHuman,
        },
        pullRequestCount: projection.pullRequests.length,
        truncated: projection.truncated || projection.pullRequests.length > limit || (locals?.length ?? 0) > limit,
        localItemCount: locals?.length ?? 0,
        ...(budget ? { budget } : {}),
        queue,
        lanes,
        ...(decisionTodos !== undefined ? { todos: decisionTodos } : {}),
        ...(backlogTodos !== undefined ? { backlog: backlogTodos } : {}),
        ...(fleet ? { fleet } : {}),
        focus: focus?.view === "factory" ? focus.factory : undefined,
      },
    };
  }

  async function handleReadPrEvidence(args: ReadFactoryPrEvidenceToolArgs): Promise<PwrAgentFactoryResponse> {
    const projects = await deps.listProjects();
    const focus = deps.readFocus()?.focus;
    const project = resolveProjectFromQuery(projects, args, focus);
    if (!project || !project.origin) {
      return { ok: false, error: { code: "not_found", message: "No registered Factory project with a GitHub origin was found." } };
    }
    const prNumber = args.prNumber ?? (focus?.view === "factory" ? focus.factory?.focusedPr?.number : undefined);
    if (!prNumber) {
      return { ok: false, error: { code: "focus_required", message: "Provide prNumber or focus a pull request in the Factory window." } };
    }

    const built = await buildPrEvidencePayload(project, prNumber, args.refresh, { includePatch: true });
    const { projection, pr, liveSnapshot, staleness } = built;
    const selected = projection.selected?.kind === "observed" ? projection.selected : undefined;
    const ciReceipts = (selected?.evidence.receipts ?? []).filter(
      (receipt) => receipt.kind === "integration" || receipt.kind === "test",
    );

    return {
      ok: true,
      data: {
        projectKey: project.key,
        repository: built.repository,
        pullRequest: {
          number: prNumber,
          title: pr?.title ?? built.run?.title ?? `Pull request #${prNumber}`,
          url: pr?.url ?? `https://github.com/${built.repository}/pull/${prNumber}`,
          lifecycle: liveSnapshot?.lifecycle ?? pr?.lifecycle ?? "open",
          draft: liveSnapshot?.draft ?? pr?.draft ?? false,
          ...((liveSnapshot?.firstParty ?? pr?.firstParty) !== undefined
            ? { firstParty: liveSnapshot?.firstParty ?? pr?.firstParty }
            : {}),
          headSha: built.headSha,
          baseSha: built.baseSha,
          mergeableState: liveSnapshot?.mergeableState ?? pr?.localState?.mergeable ?? built.run?.mergeableState,
          author: pr?.activity?.author,
        },
        checks: {
          rollup: pr?.activity?.checks ?? (selected?.evidence.ci === "passed" || selected?.evidence.ci === "failed" || selected?.evidence.ci === "pending" ? selected.evidence.ci : undefined),
          evidenceCi: selected?.evidence.ci,
          revisionState: selected?.evidence.revisionState,
          contexts: ciReceipts,
        },
        change: liveSnapshot
          ? {
              additions: liveSnapshot.additions,
              deletions: liveSnapshot.deletions,
              changedFiles: liveSnapshot.fileCount,
              visualProof: selected?.change?.visualProof,
              truncated: !liveSnapshot.patchFiles,
              files: liveSnapshot.patchFiles?.map(({ patch: _patch, ...file }) => file)
                ?? liveSnapshot.changedFiles.map((path) => ({ path })),
            }
          : {
              ...selected?.change,
              files: selected?.change?.files ?? [],
              changedFiles: selected?.change?.changedFiles ?? 0,
              truncated: true,
            },
        alwaysHumanMatches: built.alwaysHumanMatches,
        sensitivePaths: built.sensitivePaths,
        reviews: {
          githubDecision: liveSnapshot?.reviewDecision ?? pr?.activity?.review,
          managedReview: pr?.localState?.managedReview,
          openReviewBlockers: built.openBlockers,
          coversCurrentHead: built.coversCurrentHead,
          settledReviews: built.settledReviews,
          ...(built.adHocOpinions.length > 0 ? { adHocOpinions: built.adHocOpinions } : {}),
          ...(built.partialReviews.length > 0 ? { partialReviews: built.partialReviews } : {}),
          ...(built.privateReviews.length > 0
            ? {
                privateReviews: built.privateReviews.map((record) => ({
                  id: record.id,
                  headSha: record.headOid,
                  baseSha: record.baseOid,
                  mergeBaseSha: record.mergeBaseOid,
                  isFork: record.isFork,
                  result: record.result ?? "running",
                  ...(record.modelEvidence ? { modelEvidence: record.modelEvidence } : {}),
                  findingsCount: record.findingCount,
                  updatedAt: record.updatedAt,
                })),
              }
            : {}),
        },
        reviewStaleness: staleness,
        ...(built.reviewCoverage ? { reviewCoverage: built.reviewCoverage } : {}),
        linkedThreads: built.linkedThreads,
        autopilotRun: built.run
          ? {
              runId: built.run.id,
              stage: built.run.stage,
              status: built.run.status,
              seats: built.run.seats,
              conditionalMergeGate: built.run.conditionalMergeGate,
            }
          : undefined,
      },
    };
  }

  async function handleFocusItem(args: FocusFactoryItemToolArgs): Promise<PwrAgentFactoryResponse> {
    if (args.todoId !== undefined) {
      return { ok: false, error: { code: "ui_not_available", message: FACTORY_TODO_FOCUS_UNAVAILABLE } };
    }
    const response = await deps.sendUiCommand({ kind: "focus_item", args });
    if (!response) {
      return {
        ok: false,
        error: {
          code: "factory_not_open",
          message: "The Factory window is not available. Ask the operator to open Factory.",
        },
      };
    }
    if (!response.ok) return response;
    // The renderer acknowledged its drawer. A window switch or a second command
    // can change what read_operator_focus serves before this receipt reaches Voice.
    const focus = deps.readFocus()?.focus;
    const current = focus?.factory;
    const reported = response.data.focus.factory;
    if (focus?.view !== "factory" || !current || !reported || current.mode !== reported.mode
      || current.projectKey !== reported.projectKey || current.repository !== reported.repository
      || current.focusedPr?.number !== reported.focusedPr?.number || current.focusedTodoId !== reported.focusedTodoId) {
      return { ok: false, error: { code: "focus_mismatch", message: "The requested Factory selection is not the current operator focus. Read operator focus again." } };
    }
    return { ok: true, data: { ...response.data, focus } };
  }

  async function handleAssessPr(
    args: AssessFactoryPrToolArgs,
    caller?: { backend: string; threadId: string },
  ): Promise<PwrAgentFactoryResponse> {
    const projects = await deps.listProjects();
    const focus = deps.readFocus()?.focus;
    const project = resolveProjectFromQuery(projects, args, focus);
    if (!project || !project.origin) {
      return { ok: false, error: { code: "not_found", message: "No registered Factory project with a GitHub origin was found." } };
    }
    const prNumber = args.prNumber ?? (focus?.view === "factory" ? focus.factory?.focusedPr?.number : undefined);
    if (!prNumber) {
      return { ok: false, error: { code: "focus_required", message: "Provide prNumber or focus a pull request in the Factory window." } };
    }

    if (!caller || !isAppServerBackendKind(caller.backend)) {
      return { ok: false, error: { code: "policy_blocked", message: "Assessment requires an authorized owner thread." } };
    }
    const built = await buildPrEvidencePayload(project, prNumber, true, { includePatch: true });
    const selected = built.projection.selected?.kind === "observed" ? built.projection.selected : undefined;
    const prUrl = built.pr?.url ?? `https://github.com/${built.repository}/pull/${prNumber}`;
    const gate = built.run?.conditionalMergeGate;
    const reviewedHeadOid = gate?.publication && built.liveSnapshot?.baseOid
      && gate.publishedBaseOid === built.liveSnapshot.baseOid ? gate.reviewedHeadOid : undefined;
    const { assessment, changedFiles, decision } = await assessRisk({
      projectKey: project.key, repository: built.repository, prNumber, prUrl, caller,
      threadRef: buildThreadUrl({ backend: caller.backend, threadId: caller.threadId }),
      policy: built.policy, live: built.liveSnapshot, run: built.run, evidence: selected?.evidence,
      reviewedHeadOid, reviewCoverage: built.reviewCoverage, coverageAnchorReviewId: built.coverageAnchorReviewId,
      settledReviews: built.settledReviews, outcome: args.outcome,
      ready: built.openBlockers === 0 && !built.pr?.localState?.agentRunning
        && built.pr?.localState?.managedReview !== "running" && !deps.hasLiveReviewForPr?.({ repository: built.repository, prNumber })
        && (built.coversCurrentHead || Boolean(reviewedHeadOid && reviewedHeadOid === built.headSha)),
    });
    if (!decision) return { ok: true, data: { repository: built.repository, prNumber, riskAssessment: assessment, held: true, reason: assessment.reason } };
    const { answers, risk, change } = decision;
    const seats = evaluateSeats({
      policy: built.policy, commitOid: assessment.headOid, changedFiles, band: assessment.band,
      score: risk.range.high, jevMissing: false, sensitiveMatches: risk.sensitive,
      approvals: built.liveSnapshot?.humanApprovals ?? [],
    });
    if (built.run && deps.recordAssessedRisk) {
      await deps.recordAssessedRisk({
        projectKey: project.key, runId: built.run.id, commitOid: assessment.headOid,
        change, assessment, risk, changedFiles,
      });
    }
    return {
      ok: true,
      data: {
        preset: FACTORY_PR_PRESET,
        provider: assessment.provider,
        model: assessment.model,
        repository: built.repository,
        prNumber,
        headSha: assessment.headOid,
        baseSha: assessment.baseOid,
        assessment: answers,
        riskAssessment: assessment,
        landingRisk: {
          bandRange: risk.range.bands,
          scoreRange: [risk.range.low, risk.range.high],
          findings: risk.findings,
          sensitive: risk.sensitive,
        },
        seats,
        alwaysHumanMatches: matchAlwaysHumanPaths(changedFiles, built.policy),
        reviewStaleness: built.staleness,
        ...(built.reviewCoverage ? { reviewCoverage: built.reviewCoverage } : {}),
      },
    };
  }

  async function handlePreparePr(args: PrepareFactoryPrToolArgs): Promise<PwrAgentFactoryResponse> {
    const projects = await deps.listProjects();
    const focus = deps.readFocus()?.focus;
    const project = resolveProjectFromQuery(projects, args, focus);
    if (!project || !project.origin) {
      return { ok: false, error: { code: "not_found", message: "No registered Factory project with a GitHub origin was found." } };
    }
    const prNumber = args.prNumber ?? (focus?.view === "factory" ? focus.factory?.focusedPr?.number : undefined);
    if (!prNumber) {
      return { ok: false, error: { code: "focus_required", message: "Provide prNumber or focus a pull request in the Factory window." } };
    }

    const { projection, repository, pr } = await loadPrProjection(project, prNumber, false);
    const prUrl = pr?.url ?? `https://github.com/${repository}/pull/${prNumber}`;
    const prompt = buildFollowUpPrompt({
      repository,
      prNumber,
      prUrl,
      instructions: args.instructions,
      skills: args.skills,
    });
    const dispatched = await deps.dispatchFollowUp({
      project,
      repository,
      prNumber,
      prUrl,
      prTitle: pr?.title,
      headSha: pr?.revision?.headOid ?? (projection.selected?.kind === "observed" ? projection.selected.evidence.revision?.headOid : undefined),
      prompt,
      linkedThreads: pr?.localState?.threads ?? [],
      createIsolatedWorktree: args.createIsolatedWorktree,
    });

    return {
      ok: true,
      data: {
        dispatched: true,
        intent: "follow_up",
        reviewAttributed: false,
        repository,
        prNumber,
        prUrl,
        headSha: pr?.revision?.headOid,
        skills: (args.skills ?? []).map(formatSkillToken).filter(Boolean),
        ...dispatched,
      },
    };
  }

  async function handleReviewPr(args: ReviewFactoryPrToolArgs): Promise<PwrAgentFactoryResponse> {
    if (!deps.startOwningThreadReview && !deps.startPrivatePrReview) {
      return { ok: false, error: { code: "provider_unavailable", message: "Factory reviews require an active owner profile." } };
    }
    const projects = await deps.listProjects();
    const focus = deps.readFocus()?.focus;
    const project = resolveProjectFromQuery(projects, args, focus);
    if (!project || !project.origin) {
      return { ok: false, error: { code: "not_found", message: "No registered Factory project with a GitHub origin was found." } };
    }
    const prNumber = args.prNumber ?? (focus?.view === "factory" ? focus.factory?.focusedPr?.number : undefined);
    if (!prNumber) {
      return { ok: false, error: { code: "focus_required", message: "Provide prNumber or focus a pull request in the Factory window." } };
    }

    const { projection, repository, pr } = await loadPrProjection(project, prNumber, false);
    const currentHead = (
      pr?.revision?.headOid
      ?? (projection.selected?.kind === "observed" ? projection.selected.evidence.revision?.headOid : undefined)
    )?.toLowerCase();
    const prUrl = pr?.url ?? `https://github.com/${repository}/pull/${prNumber}`;
    const receipt = { repository, prNumber, prUrl, ...(currentHead ? { headSha: currentHead } : {}) };
    if (pr?.localState?.managedReview === "running" || deps.hasLiveReviewForPr?.({ repository, prNumber })) {
      return {
        ok: true,
        data: { ...receipt, reviewStarted: false, alreadyRunning: true, summary: `A managed review of PR #${prNumber} is already running.` },
      };
    }

    const selection = selectFactoryReviewTarget(pr?.localState?.threads ?? []);
    if (selection.kind === "unreachable") {
      return {
        ok: false,
        error: {
          code: "provider_unavailable",
          message: `${selection.instanceLabel ?? `The peer that owns PR #${prNumber}`} is ${selection.peerStatus}, so no review was started.`,
        },
      };
    }
    if (selection.kind === "none") {
      let isExternalContributorPr = pr !== undefined && pr.firstParty === false;
      if (
        !isExternalContributorPr
        && args.privateReviewOnly !== true
        && args.privateReviewOnly !== false
        && Boolean(deps.startPrivatePrReview)
        && deps.readLivePrSnapshot
        && (pr === undefined || pr.revision === undefined)
      ) {
        const live = await deps.readLivePrSnapshot({ repository, prNumber }).catch(() => undefined);
        isExternalContributorPr = live?.isCrossRepository === true || live?.firstParty === false;
      }
      const shouldUsePrivateReviewOnly = args.privateReviewOnly === true
        || (args.privateReviewOnly !== false && isExternalContributorPr && Boolean(deps.startPrivatePrReview));
      if (!shouldUsePrivateReviewOnly) {
        if (args.expectedHeadSha && currentHead && currentHead !== args.expectedHeadSha.toLowerCase()) {
          return {
            ok: false,
            error: {
              code: "stale_head",
              message: `Pull request #${prNumber} head moved from ${args.expectedHeadSha.slice(0, 7)} to ${currentHead.slice(0, 7)}. Refresh before starting a review.`,
            },
          };
        }
        return {
          ok: false,
          error: {
            code: "not_found",
            message: `PR #${prNumber} is not attached to a thread on this machine or a connected peer, so no review was started. Attach the PR to the thread that owns it with attach_thread_pull_request, then ask again.`,
          },
        };
      }
      if (!deps.startPrivatePrReview) {
        return {
          ok: false,
          error: {
            code: "provider_unavailable",
            message: "Private PR review requires an active local Factory owner profile.",
          },
        };
      }
      // Defer expectedHeadSha validation to startPrivatePrReview so the check
      // compares against the live GitHub PR head instead of a stale cached projection.
      const privateResult = await deps.startPrivatePrReview({
        projectKey: project.key,
        repository,
        prNumber,
        ...(args.expectedHeadSha ? { expectedHeadSha: args.expectedHeadSha } : {}),
        ...(args.recoverUncertainAttemptId ? { recoverUncertainAttemptId: args.recoverUncertainAttemptId } : {}),
      });
      if (privateResult.status === "stale_head") {
        return {
          ok: false,
          error: { code: "stale_head", message: privateResult.message },
        };
      }
      if (privateResult.status === "held") {
        return {
          ok: false,
          error: { code: "policy_blocked", message: privateResult.reason },
        };
      }
      if (privateResult.status === "uncertain") {
        return {
          ok: false,
          error: {
            code: "policy_blocked",
            message: `PR #${prNumber} has an unconfirmed private review attempt (${privateResult.record.id}), so no duplicate review was started. Pass recoverUncertainAttemptId="${privateResult.record.id}" or abandon that attempt to retry.`,
          },
        };
      }
      const { record } = privateResult;
      const started = privateResult.status === "started";
      return {
        ok: true,
        data: {
          ...receipt,
          headSha: record.headOid,
          baseSha: record.baseOid,
          mergeBaseSha: record.mergeBaseOid,
          intent: "private_pr_review",
          role: "review",
          reviewMode: "private_review_only",
          evidenceKind: "managed_review",
          privateOnly: true,
          repairsEnabled: false,
          githubMutation: "none",
          isFork: record.isFork,
          firstParty: !record.isFork,
          reviewAttemptId: record.id,
          status: privateResult.status,
          reviewStarted: started,
          ...(privateResult.status === "already_running" ? { alreadyRunning: true } : {}),
          ...(privateResult.status === "already_reviewed" ? { alreadyReviewed: true } : {}),
          ...(record.reviewerThreadId ? { reviewThreadId: record.reviewerThreadId } : {}),
          ...(record.turnId ? { turnId: record.turnId } : {}),
          ...(record.result ? { result: record.result } : {}),
          ...(record.modelEvidence ? { modelEvidence: record.modelEvidence } : {}),
        },
      };
    }

    if (args.expectedHeadSha && currentHead && currentHead !== args.expectedHeadSha.toLowerCase()) {
      return {
        ok: false,
        error: {
          code: "stale_head",
          message: `Pull request #${prNumber} head moved from ${args.expectedHeadSha.slice(0, 7)} to ${currentHead.slice(0, 7)}. Refresh before starting a review.`,
        },
      };
    }

    if (args.privateReviewOnly === true) {
      return {
        ok: false,
        error: {
          code: "policy_blocked",
          message: `PR #${prNumber} is already owned by thread ${selection.target.threadRef}. Run review_factory_pr without privateReviewOnly to review it in its owning thread.`,
        },
      };
    }
    if (!deps.startOwningThreadReview) {
      return { ok: false, error: { code: "provider_unavailable", message: "Factory reviews require an active owner profile." } };
    }
    const { target } = selection;
    const started = await deps.startOwningThreadReview({ target, repository, prNumber, prUrl });
    return {
      ok: true,
      data: {
        ...receipt,
        reviewStarted: true,
        ...started,
        threadRef: target.threadRef,
        backend: target.backend,
        threadId: target.threadId,
        ...(target.instanceId ? { instanceId: target.instanceId } : {}),
        ...(target.instanceLabel ? { instanceLabel: target.instanceLabel } : {}),
      },
    };
  }

  async function handleMergePr(args: MergeFactoryPrToolArgs): Promise<PwrAgentFactoryResponse> {
    const focus = deps.readFocus()?.focus;
    const projects = await deps.listProjects();
    const project = resolveProjectFromQuery(projects, { repository: args.repository }, focus);

    if (!project || !project.origin) {
      // Run the focus gate first so missing focus reports focus_required cleanly.
      const precheck = evaluateImmediateFactoryMergeGate({
        args,
        focus,
        livePr: undefined,
        guards: { handsOff: false, mergeHeld: false, forgeAutomationPaused: false },
      });
      if (!precheck.allowed) {
        return { ok: false, error: { code: precheck.code, message: precheck.reason } };
      }
      return { ok: false, error: { code: "not_found", message: `No registered Factory project matched ${args.repository}.` } };
    }

    // Fast focus check before any network read so un-focused / mismatched requests fail immediately.
    const focusCheck = evaluateImmediateFactoryMergeGate({
      args,
      focus,
      livePr: {
        repository: args.repository,
        prNumber: args.prNumber,
        lifecycle: "open",
        draft: false,
        headSha: args.expectedHeadSha,
        checksHeadOid: args.expectedHeadSha,
        mergeableState: "clean",
        checksState: "passed",
        independentReviewCoversHead: true,
        openReviewBlockers: 0,
      },
      guards: { handsOff: false, mergeHeld: false, forgeAutomationPaused: false },
    });
    if (!focusCheck.allowed) {
      return { ok: false, error: { code: focusCheck.code, message: focusCheck.reason } };
    }

    // Read fresh owner & forge evidence before merging; merge gating relies on
    // reviewCoverage rather than staleness diff reports, so skip redundant Git/Compare work.
    const built = await buildPrEvidencePayload(project, args.prNumber, true, { includeStaleness: false });
    const prUrl = built.pr?.url ?? `https://github.com/${built.repository}/pull/${args.prNumber}`;
    const owningThread = built.linkedThreads[0] ? parseThreadUrl(built.linkedThreads[0].threadRef) : undefined;
    const guards = await deps.readGuards({
      projectKey: project.key,
      repository: built.repository,
      prUrl,
      threadId: owningThread?.threadId,
    });

    // Re-read operator focus immediately before the final merge decision so focus changes
    // during GitHub refresh cannot silently merge a PR that is no longer focused on screen.
    const latestFocus = deps.readFocus()?.focus;
    const selectedEvidence = built.projection.selected?.kind === "observed"
      ? built.projection.selected.evidence
      : undefined;
    const selectedHead = selectedEvidence?.revision?.headOid?.toLowerCase();
    const prHead = built.pr?.revision?.headOid?.toLowerCase();
    const selectedEvidenceCi = selectedEvidence?.ci;
    const mapEvidenceCi = (ci: typeof selectedEvidenceCi): "passed" | "failed" | "pending" | "absent" | "conflict" =>
      ci === "passed" ? "passed"
        : ci === "failed" ? "failed"
          : ci === "pending" ? "pending"
            : ci === "conflict" ? "conflict"
              : "absent";

    let checksState: "passed" | "failed" | "pending" | "absent" | "conflict" | undefined;
    let checksHeadOid: string | undefined;
    if (selectedEvidence && selectedHead && selectedHead === args.expectedHeadSha.trim().toLowerCase()) {
      checksState = mapEvidenceCi(selectedEvidenceCi);
      checksHeadOid = selectedHead;
    } else if (built.pr?.activity?.checks && prHead) {
      checksState = built.pr.activity.checks;
      checksHeadOid = prHead;
    } else if (selectedEvidence) {
      checksState = mapEvidenceCi(selectedEvidenceCi);
      checksHeadOid = selectedHead;
    } else {
      checksState = "absent";
    }

    const decision = evaluateImmediateFactoryMergeGate({
      args,
      focus: latestFocus,
      livePr: {
        repository: built.repository,
        prNumber: args.prNumber,
        lifecycle: built.liveSnapshot?.lifecycle ?? built.pr?.lifecycle ?? "open",
        draft: built.liveSnapshot?.draft ?? built.pr?.draft ?? false,
        headSha: built.headSha,
        checksHeadOid,
        mergeableState: (built.liveSnapshot?.mergeableState ?? built.pr?.localState?.mergeable ?? built.run?.mergeableState) as FactoryPrMergeableState | undefined,
        checksState,
        reviewDecision: built.liveSnapshot?.reviewDecision ?? built.pr?.activity?.review,
        independentReviewCoversHead: built.coversCurrentHead,
        openReviewBlockers: built.openBlockers,
      },
      guards,
    });
    if (!decision.allowed) {
      return { ok: false, error: { code: decision.code, message: decision.reason } };
    }

    // Coverage can remain visible during a writer turn. As with assessment
    // and conditional merge, wait for the writer's final evidence.
    if (built.pr?.localState?.agentRunning) {
      return { ok: false, error: { code: "policy_blocked", message: "Wait for the active PR turn to finish before merging." } };
    }
    const merged = await deps.mergePullRequest({
      projectKey: project.key,
      repository: built.repository,
      prNumber: decision.prNumber,
      prUrl,
      headOid: decision.headSha,
      method: decision.method,
    });
    if (merged.queued) {
      return {
        ok: true,
        data: {
          merged: false,
          queued: true,
          repository: built.repository,
          prNumber: decision.prNumber,
          prUrl,
          headSha: decision.headSha,
          method: decision.method,
          summary: merged.summary,
        },
      };
    }
    if (!merged.merged) {
      return {
        ok: false,
        error: {
          code: "policy_blocked",
          message: merged.summary || `GitHub did not complete merge for PR #${decision.prNumber}.`,
        },
      };
    }

    return {
      ok: true,
      data: {
        merged: true,
        queued: false,
        repository: built.repository,
        prNumber: decision.prNumber,
        prUrl,
        headSha: decision.headSha,
        method: decision.method,
        summary: merged.summary,
      },
    };
  }

  async function handleScheduleMergeAfterReady(
    args: ScheduleFactoryMergeAfterReadyToolArgs,
  ): Promise<PwrAgentFactoryResponse> {
    if (!deps.conditionalMerge) {
      return {
        ok: false,
        error: {
          code: "internal_error",
          message: "Durable conditional merge coordinator requires an active Factory owner profile.",
        },
      };
    }

    const projects = await deps.listProjects();
    const focus = deps.readFocus()?.focus;
    const project = resolveProjectFromQuery(projects, args, focus);
    if (!project || !project.origin) {
      return { ok: false, error: { code: "not_found", message: "No registered Factory project with a GitHub origin was found." } };
    }
    const prNumber = args.prNumber ?? (focus?.view === "factory" ? focus.factory?.focusedPr?.number : undefined);
    if (!prNumber) {
      return { ok: false, error: { code: "focus_required", message: "Provide prNumber or focus a pull request in the Factory window." } };
    }

    const { projection, repository, pr } = await loadPrProjection(project, prNumber, false);
    const currentHead = (
      pr?.revision?.headOid
      ?? (projection.selected?.kind === "observed" ? projection.selected.evidence.revision?.headOid : undefined)
    )?.toLowerCase();
    if (args.expectedHeadSha && currentHead && currentHead !== args.expectedHeadSha.toLowerCase()) {
      return {
        ok: false,
        error: {
          code: "stale_head",
          message: `Pull request #${prNumber} head moved from ${args.expectedHeadSha.slice(0, 7)} to ${currentHead.slice(0, 7)}. Refresh before arming conditional merge.`,
        },
      };
    }

    const prUrl = pr?.url ?? `https://github.com/${repository}/pull/${prNumber}`;
    const normalizedSkills = (args.skills ?? []).map(formatSkillToken).filter(Boolean);
    const prompt = buildFollowUpPrompt({
      repository,
      prNumber,
      prUrl,
      instructions: args.instructions,
      skills: normalizedSkills,
    });
    // Pre-read policy before dispatch so armGate has zero async readPolicy window after dispatch.
    const policy = await deps.readPolicy(project.key);
    const dispatched = await deps.dispatchFollowUp({
      project,
      repository,
      prNumber,
      prUrl,
      prTitle: pr?.title,
      headSha: currentHead,
      prompt,
      linkedThreads: pr?.localState?.threads ?? [],
      createIsolatedWorktree: args.createIsolatedWorktree,
    });

    const { gate } = await deps.conditionalMerge.armGate({
      lowRiskOnly: args.lowRiskOnly,
      projectKey: project.key,
      repository,
      repositoryId: projection.repository.id,
      prNumber,
      prUrl,
      prTitle: pr?.title,
      method: args.method ?? "squash",
      requestedSkills: normalizedSkills,
      instructions: args.instructions,
      initialHeadOid: currentHead,
      baseOid: pr?.revision?.baseOid,
      threadRef: dispatched.threadRef,
      threadBackend: dispatched.backend,
      threadId: dispatched.threadId,
      threadInstanceId: dispatched.instanceId,
      turnId: dispatched.turnId,
      queueEntryId: dispatched.queueEntryId,
      policy,
    });

    return {
      ok: true,
      data: {
        scheduled: true,
        ...(gate.lowRiskOnly ? { lowRiskOnly: true } : {}),
        gateId: gate.id,
        status: gate.status,
        repository,
        prNumber,
        prUrl,
        method: gate.method,
        skills: normalizedSkills,
        dispatch: dispatched,
      },
    };
  }

  return async (request: PwrAgentFactoryRequest): Promise<PwrAgentFactoryResponse> => {
    try {
      switch (request.operation) {
        case "read_factory_portfolio":
        case "manage_factory_portfolio":
          if (!deps.portfolio) return { ok: false, error: { code: "provider_unavailable", message: "Factory groups need a local owner." } };
          return await deps.portfolio(request);
        case "read_factory_project_setup":
        case "configure_factory_project_workflow":
          if (!deps.projectSetup) return { ok: false, error: { code: "provider_unavailable", message: "Factory setup requires an active owner profile." } };
          return await handleFactoryProjectSetup(deps.projectSetup, request);
        case "read_factory_state":
          return await handleReadState(request.args, request.context.now);
        case "read_factory_pr_evidence":
          return await handleReadPrEvidence(request.args);
        case "focus_factory_item":
          return await handleFocusItem(request.args);
        case "assess_factory_pr":
          return await handleAssessPr(request.args, request.context?.caller);
        case "prepare_factory_pr":
          return await handlePreparePr(request.args);
        case "merge_factory_pr":
          return await handleMergePr(request.args);
        case "schedule_factory_merge_after_ready":
          return await handleScheduleMergeAfterReady(request.args);
        case "review_factory_pr":
          return await handleReviewPr(request.args);
      }
    } catch (error) {
      return {
        ok: false,
        error: {
          code: "internal_error",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  };
}
