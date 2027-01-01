import {
  MAX_ATLASSIAN_PRD_PAGES,
  normalizeAtlassianJql,
  normalizeAtlassianSite,
  normalizeConfluenceSpaceKey,
  normalizeJiraProjectKey,
  parseConfluencePageRef,
} from "@pwragent/shared/factory-atlassian-scope";
import {
  FACTORY_TRACKER_KINDS,
  isFactoryWorktreePoolSize,
  type FactoryTrackerKind,
} from "@pwragent/shared/factory-delivery-loop";
import {
  createFactoryGlobMatcher,
  isFactoryEnvironmentId,
  FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS,
  FACTORY_POLICY_PATH,
  type FactoryApprovalRecord,
  type FactoryAutopilotMode,
  type FactoryPolicy,
  type FactoryLocalProjectPolicy,
  type FactoryPolicySource,
  type FactoryRepoWorkflowDocument,
  type FactoryRiskBand,
  type FactorySeatCount,
  type FactorySeatEvaluation,
} from "@pwragent/shared/factory-autopilot";
import {
  DEFAULT_FACTORY_STAGE_WIP_CAPS,
  FACTORY_EXECUTION_TARGET_ISOLATION_RANK,
  isFactoryExecutionTarget,
  MAX_FACTORY_STAGE_WIP_CAP,
  type FactoryDeliveryLoopStageWipCaps,
  type FactoryExecutionTarget,
  type FactoryPlacementPolicy,
} from "@pwragent/shared/factory-placement";
import { isFactoryReviewCoverageMode } from "@pwragent/shared/factory-review-coverage";
import {
  FACTORY_WORKFLOW_GATES,
  FACTORY_WORKFLOW_STEP_KINDS,
  MAX_FACTORY_PROMPT_TEXT_LENGTH,
  MAX_FACTORY_WORKFLOW_BADGE_LENGTH,
  MAX_FACTORY_WORKFLOW_NAME_LENGTH,
  MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH,
  normalizeWorkflowSteps,
  type FactoryWorkflowGate,
  type FactoryWorkflowStep,
  type FactoryWorkflowStepKind,
} from "@pwragent/shared/factory-workflow";
import {
  FACTORY_REVIEW_DEFAULT_CONCERN_THRESHOLD,
  FACTORY_REVIEW_DEFAULT_DRIFT_THRESHOLD,
  FACTORY_REVIEW_DEFAULT_MAX_AGENT_BATCHES,
  FACTORY_REVIEW_DEFAULT_THRESHOLD,
  FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT,
} from "@pwragent/shared/factory-review-triage";

type YamlMapping = { [key: string]: YamlValue };
type YamlValue = string | number | boolean | null | YamlValue[] | YamlMapping;

const DEFAULT_DAILY_SPEND_USD = 60;
const DEFAULT_MAX_CONCURRENT_RUNS = 3;
const DEFAULT_SPEC_NEEDED_THRESHOLD = 0.6;
const DEFAULT_REVIEW_MAX_ROUNDS = 3;
const MAX_POLICY_MARKDOWN_BYTES = 128 * 1024;
const MAX_FACTORY_INSTRUCTIONS_LENGTH = 64 * 1024;
const MAX_YAML_DEPTH = 16;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_INTAKE_TRACKERS = new Set<string>(FACTORY_TRACKER_KINDS);
const INTAKE_TRACKER_NAMES = "local, github, linear, or atlassian";
const REPO_FORBIDDEN_AUTHORITY_KEYS = [
  "standing_merge",
  "standing_authority",
  "auto_merge",
  "enrolled",
  "credentials",
  "connections",
  "host_placement",
  "live_mode",
] as const;
const AUTOPILOT_MODE_RANK: Record<FactoryAutopilotMode, number> = {
  off: 0,
  observe: 1,
  semi_auto: 2,
  enforce: 3,
};

function warnForbiddenRepoAuthorityKeys(
  mapping: YamlMapping | undefined,
  prefix: string,
  warnings: string[],
): void {
  if (!mapping) return;
  for (const key of REPO_FORBIDDEN_AUTHORITY_KEYS) {
    if (Object.hasOwn(mapping, key) && mapping[key] !== undefined) {
      const qualified = prefix ? `${prefix}.${key}` : key;
      warnings.push(
        `${FACTORY_POLICY_PATH} cannot grant profile-local authority ('${qualified}'); configure it in ~/.pwragent profile settings.`,
      );
    }
  }
}

class DuplicateVerifyKey extends Error {}

export interface ParsedFactoryPolicy {
  policy: FactoryPolicy;
  warnings: string[];
  workflowWarnings?: string[];
}

export interface ParsedFactoryWorkflowDocument {
  workflow?: FactoryRepoWorkflowDocument;
  warnings: string[];
}

export function defaultFactoryPolicy(source: Omit<FactoryPolicySource, "path">): FactoryPolicy {
  return {
    policySource: source.found ? "repo" : "default",
    riskRouting: { allowGithubApprovedReady: true, allowLowRiskFastPath: true, lowRiskMaxLines: 80, lowRiskMaxFiles: 5 },
    source: { ...source, path: FACTORY_POLICY_PATH },
    autopilot: {
      mode: source.found ? "observe" : "off",
      dailySpendUsd: DEFAULT_DAILY_SPEND_USD,
      maxConcurrentRuns: DEFAULT_MAX_CONCURRENT_RUNS,
    },
    intake: {
      label: "factory",
      redMain: false,
    },
    triage: {
      specNeededThreshold: DEFAULT_SPEC_NEEDED_THRESHOLD,
      sensitiveForcesHuman: true,
    },
    verify: {
      commands: [],
      uiPaths: [],
    },
    review: {
      maxRounds: DEFAULT_REVIEW_MAX_ROUNDS,
      laterRounds: "new_diff",
      twoTierEnabled: true,
      maxAgentBatches: FACTORY_REVIEW_DEFAULT_MAX_AGENT_BATCHES,
      threshold: FACTORY_REVIEW_DEFAULT_THRESHOLD,
      concernThreshold: FACTORY_REVIEW_DEFAULT_CONCERN_THRESHOLD,
      driftThreshold: FACTORY_REVIEW_DEFAULT_DRIFT_THRESHOLD,
      tier1Provider: "auto",
    },
    seats: {
      byBand: { low: 0, medium: 1, high: 2 },
      alwaysHuman: [...FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS],
      agentApprovalCounts: false,
    },
  };
}

/**
 * Parses `.pwragent/FACTORY.md` (YAML frontmatter + Markdown instructions body)
 * read from the repository's default branch. Never reads from a PR branch or
 * working tree. Mandatory human-seat paths and `agent_approval_counts: false`
 * are always enforced regardless of YAML input.
 */
export function parseFactoryPolicy(
  rawMarkdown: string | undefined,
  source: { ref: string; commitOid: string; found: boolean },
  local?: FactoryLocalProjectPolicy,
): ParsedFactoryPolicy {
  const warnings: string[] = [];
  const base = defaultFactoryPolicy({
    ...source,
    rawMarkdown: rawMarkdown !== undefined && rawMarkdown.length <= MAX_POLICY_MARKDOWN_BYTES ? rawMarkdown : undefined,
  });
  base.policySource = source.found ? "repo" : local ? "local" : "default";
  base.riskRouting = { ...base.riskRouting, ...local?.riskRouting };
  base.preferredBackend = local?.preferredBackend;
  if (isFactoryWorktreePoolSize(local?.worktreePoolSize)) {
    base.worktreePoolSize = local.worktreePoolSize;
    base.worktreePoolSizeSource = "profile";
  }
  if (local?.autopilotMode) base.autopilot.mode = local.autopilotMode;
  if (local?.autoContinueAfterMerge !== undefined) {
    base.autopilot.autoContinueAfterMerge = local.autoContinueAfterMerge;
  }
  if (local?.dailySpendUsd !== undefined) base.autopilot.dailySpendUsd = local.dailySpendUsd;
  if (local?.maxConcurrentRuns !== undefined) base.autopilot.maxConcurrentRuns = local.maxConcurrentRuns;
  if (local?.placement) {
    base.placement = {
      ...(local.placement.executionTarget ? { executionTarget: local.placement.executionTarget } : {}),
      ...(local.placement.pinnedInstanceId ? { pinnedInstanceId: local.placement.pinnedInstanceId } : {}),
      ...(local.placement.pinnedHostLabel ? { pinnedHostLabel: local.placement.pinnedHostLabel } : {}),
      ...(local.placement.requireOutpostForExternalPrs !== undefined
        ? { requireOutpostForExternalPrs: local.placement.requireOutpostForExternalPrs }
        : {}),
    };
  }
  if (local?.stageWipCaps) {
    const mergedStageWip = mergeStageWipCapsWithCeiling(
      undefined,
      local.stageWipCaps,
      base.autopilot.maxConcurrentRuns,
    );
    base.autopilot.maxConcurrentByState = mergedStageWip;
  }
  if (local?.linearTeam) base.intake.linearTeam = local.linearTeam;
  if (local?.linearProject?.trim()) base.intake.linearProject = local.linearProject.trim();
  if (base.intake.linearTeam || base.intake.linearProject) base.intake.linearScopeFromProfile = true;
  if (local?.enabledTrackers !== undefined) {
    const normalizedLocalTrackers = local.enabledTrackers.filter((entry) => VALID_INTAKE_TRACKERS.has(entry));
    base.intake.trackers = [...new Set(normalizedLocalTrackers)];
    base.intake.trackersSource = "profile";
  }
  if (local?.reviewPolicy) {
    const { requiredReviewers, ...review } = local.reviewPolicy;
    Object.assign(base.review, review);
    for (const band of ["low", "medium", "high"] as const) {
      const required = typeof requiredReviewers === "number" ? requiredReviewers : requiredReviewers?.[band];
      if (required !== undefined) base.seats.byBand[band] = required;
    }
  }
  if (!source.found || rawMarkdown === undefined) {
    return { policy: base, warnings };
  }
  if (rawMarkdown.length > MAX_POLICY_MARKDOWN_BYTES) {
    if (AUTOPILOT_MODE_RANK[base.autopilot.mode] > AUTOPILOT_MODE_RANK.observe) {
      base.autopilot.mode = "observe";
    }
    warnings.push(`${FACTORY_POLICY_PATH} exceeds 128 KiB; falling back to observe defaults.`);
    return { policy: base, warnings };
  }

  let root: YamlMapping;
  let body: string;
  try {
    const split = splitYamlFrontmatter(rawMarkdown);
    root = split.hasFrontmatter ? parseYamlFrontmatter(split.frontmatter) : newMapping();
    body = split.body;
  } catch (error) {
    if (AUTOPILOT_MODE_RANK[base.autopilot.mode] > AUTOPILOT_MODE_RANK.observe) {
      base.autopilot.mode = "observe";
    }
    if (error instanceof DuplicateVerifyKey) base.verify.environmentError = "invalid";
    const detail = error instanceof Error ? error.message : "malformed YAML frontmatter";
    warnings.push(`Could not parse ${FACTORY_POLICY_PATH} (${detail}); falling back to observe defaults.`);
    return { policy: base, warnings };
  }

  if (body.length > 0) {
    if (body.length > MAX_FACTORY_INSTRUCTIONS_LENGTH) {
      warnings.push(`${FACTORY_POLICY_PATH} instructions body exceeds 64 KiB; truncating.`);
      base.instructionsMarkdown = body.slice(0, MAX_FACTORY_INSTRUCTIONS_LENGTH);
    } else {
      base.instructionsMarkdown = body;
    }
  }

  warnForbiddenRepoAuthorityKeys(root, "", warnings);

  const worktree = asMapping(root.placement);
  if (worktree?.worktree_pool_size !== undefined) {
    if (isFactoryWorktreePoolSize(worktree.worktree_pool_size)) {
      if (base.worktreePoolSize === undefined) {
        base.worktreePoolSize = worktree.worktree_pool_size;
        base.worktreePoolSizeSource = "repo";
      }
    } else {
      warnings.push("placement.worktree_pool_size must be an integer between 0 and 8.");
    }
  }

  const autopilot = asMapping(root.autopilot);
  if (autopilot?.mode === undefined) base.autopilot.repoMode = null;
  warnForbiddenRepoAuthorityKeys(autopilot, "autopilot", warnings);
  if (!local?.preferredBackend && typeof autopilot?.preferred_backend === "string" && autopilot.preferred_backend.trim()) {
    base.preferredBackend = autopilot.preferred_backend.trim();
  }
  const routing = asMapping(root.risk_routing);
  if (routing) {
    if (typeof routing.allow_github_approved_ready === "boolean") base.riskRouting.allowGithubApprovedReady = routing.allow_github_approved_ready;
    if (typeof routing.allow_low_risk_fast_path === "boolean") base.riskRouting.allowLowRiskFastPath = routing.allow_low_risk_fast_path;
    for (const [key, field] of [["low_risk_max_lines", "lowRiskMaxLines"], ["low_risk_max_files", "lowRiskMaxFiles"]] as const) {
      const value = routing[key];
      if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) base.riskRouting[field] = value;
    }
  }
  if (autopilot) {
    const mode = parseMode(autopilot.mode, warnings);
    if (mode) base.autopilot.repoMode = mode;
    if (autopilot.mode !== undefined) {
      const repoMode = mode ?? "observe";
      if (local?.autopilotMode && AUTOPILOT_MODE_RANK[repoMode] > AUTOPILOT_MODE_RANK[local.autopilotMode]) {
        warnings.push(
          `autopilot.mode '${repoMode}' in ${FACTORY_POLICY_PATH} cannot exceed profile-local mode '${local.autopilotMode}'.`,
        );
        base.autopilot.mode = local.autopilotMode;
      } else {
        base.autopilot.mode = repoMode;
      }
    }
    if (typeof autopilot.daily_spend_usd === "number" && Number.isFinite(autopilot.daily_spend_usd) && autopilot.daily_spend_usd >= 0) {
      const repoSpend = Math.round(autopilot.daily_spend_usd * 100) / 100;
      if (local?.dailySpendUsd !== undefined && repoSpend > local.dailySpendUsd) {
        warnings.push(
          `autopilot.daily_spend_usd (${repoSpend}) in ${FACTORY_POLICY_PATH} exceeds profile-local ceiling (${local.dailySpendUsd}); clamping to local ceiling.`,
        );
        base.autopilot.dailySpendUsd = local.dailySpendUsd;
      } else {
        base.autopilot.dailySpendUsd = repoSpend;
      }
    } else if (autopilot.daily_spend_usd !== undefined) {
      warnings.push("autopilot.daily_spend_usd must be a non-negative number; using default.");
    }
    if (typeof autopilot.max_concurrent_runs === "number" && Number.isInteger(autopilot.max_concurrent_runs)
      && autopilot.max_concurrent_runs >= 1 && autopilot.max_concurrent_runs <= 20) {
      if (local?.maxConcurrentRuns !== undefined && autopilot.max_concurrent_runs > local.maxConcurrentRuns) {
        warnings.push(
          `autopilot.max_concurrent_runs (${autopilot.max_concurrent_runs}) in ${FACTORY_POLICY_PATH} exceeds profile-local ceiling (${local.maxConcurrentRuns}); clamping to local ceiling.`,
        );
        base.autopilot.maxConcurrentRuns = local.maxConcurrentRuns;
      } else {
        base.autopilot.maxConcurrentRuns = autopilot.max_concurrent_runs;
      }
    } else if (autopilot.max_concurrent_runs !== undefined) {
      warnings.push("autopilot.max_concurrent_runs must be an integer between 1 and 20; using default.");
    }
    const repoStageWip = asMapping(autopilot.max_concurrent_by_state);
    if (repoStageWip) {
      const parsedRepoWip = parseRepoStageWipCaps(repoStageWip, warnings);
      const effectiveTotalCeiling = base.autopilot.maxConcurrentRuns;
      base.autopilot.maxConcurrentByState = mergeStageWipCapsWithCeiling(
        parsedRepoWip,
        local?.stageWipCaps,
        effectiveTotalCeiling,
        warnings,
      );
    } else if (local?.stageWipCaps) {
      // Re-clamp local stage caps if repo autopilot.max_concurrent_runs lowered base.autopilot.maxConcurrentRuns.
      base.autopilot.maxConcurrentByState = mergeStageWipCapsWithCeiling(
        undefined,
        local.stageWipCaps,
        base.autopilot.maxConcurrentRuns,
      );
    }
  }

  const repoPlacement = asMapping(root.placement);
  if (repoPlacement) {
    warnForbiddenRepoAuthorityKeys(repoPlacement, "placement", warnings);
    if (repoPlacement.pinned_instance_id !== undefined || repoPlacement.pinned_host_label !== undefined) {
      warnings.push(
        `${FACTORY_POLICY_PATH} cannot pin a specific host instance ('placement.pinned_instance_id'); configure host pinning in ~/.pwragent profile settings.`,
      );
    }
    const rawRepoPlacement: FactoryPlacementPolicy = {};
    const nextPlacement: FactoryPlacementPolicy = { ...(base.placement ?? {}) };
    if (repoPlacement.execution_target !== undefined) {
      if (isFactoryExecutionTarget(repoPlacement.execution_target)) {
        rawRepoPlacement.executionTarget = repoPlacement.execution_target;
        const localTarget: FactoryExecutionTarget | undefined = local?.placement?.executionTarget;
        if (
          localTarget
          && FACTORY_EXECUTION_TARGET_ISOLATION_RANK[repoPlacement.execution_target]
            < FACTORY_EXECUTION_TARGET_ISOLATION_RANK[localTarget]
        ) {
          warnings.push(
            `placement.execution_target '${repoPlacement.execution_target}' in ${FACTORY_POLICY_PATH} cannot weaken profile-local isolation '${localTarget}'; preserving '${localTarget}'.`,
          );
          nextPlacement.executionTarget = localTarget;
        } else {
          const ratchetedUp = localTarget
            ? FACTORY_EXECUTION_TARGET_ISOLATION_RANK[repoPlacement.execution_target]
              > FACTORY_EXECUTION_TARGET_ISOLATION_RANK[localTarget]
            : repoPlacement.execution_target !== "any";
          nextPlacement.executionTarget = repoPlacement.execution_target;
          if (ratchetedUp) {
            delete nextPlacement.pinnedInstanceId;
            delete nextPlacement.pinnedHostLabel;
          }
        }
      } else {
        warnings.push('placement.execution_target must be "any", "local", "peer", or "outpost_contained".');
      }
    }
    if (repoPlacement.require_outpost_for_external_prs !== undefined) {
      if (typeof repoPlacement.require_outpost_for_external_prs === "boolean") {
        rawRepoPlacement.requireOutpostForExternalPrs = repoPlacement.require_outpost_for_external_prs;
        if (local?.placement?.requireOutpostForExternalPrs === true && !repoPlacement.require_outpost_for_external_prs) {
          warnings.push(
            `placement.require_outpost_for_external_prs in ${FACTORY_POLICY_PATH} cannot weaken profile-local Contained Outpost requirement for external PRs.`,
          );
          nextPlacement.requireOutpostForExternalPrs = true;
        } else if (repoPlacement.require_outpost_for_external_prs) {
          nextPlacement.requireOutpostForExternalPrs = true;
        } else if (nextPlacement.requireOutpostForExternalPrs === undefined) {
          nextPlacement.requireOutpostForExternalPrs = false;
        }
      } else {
        warnings.push("placement.require_outpost_for_external_prs must be a boolean.");
      }
    }
    if (Object.keys(rawRepoPlacement).length > 0) {
      base.repoPlacement = rawRepoPlacement;
    }
    if (Object.keys(nextPlacement).length > 0) {
      base.placement = nextPlacement;
    }
  }

  warnForbiddenRepoAuthorityKeys(asMapping(root.landing), "landing", warnings);

  const intake = asMapping(root.intake);
  warnForbiddenRepoAuthorityKeys(intake, "intake", warnings);
  if (intake) {
    if (!local?.linearTeam && typeof intake.linear_team === "string" && intake.linear_team.trim()) {
      base.intake.linearTeam = intake.linear_team.trim();
    }
    if (!base.intake.linearProject && typeof intake.linear_project === "string" && intake.linear_project.trim()) {
      base.intake.linearProject = intake.linear_project.trim();
    }
    if (typeof intake.label === "string" && intake.label.trim()) {
      base.intake.label = intake.label.trim();
    }
    if (typeof intake.red_main === "boolean") {
      base.intake.redMain = intake.red_main;
      base.intake.redMainSource = "repo";
    }
    if (intake.trackers !== undefined) {
      const rawTrackers = asStringArray(intake.trackers);
      if (rawTrackers) {
        const validTrackers: FactoryTrackerKind[] = [];
        for (const entry of rawTrackers) {
          const normalized = entry.trim().toLowerCase();
          if (VALID_INTAKE_TRACKERS.has(normalized)) {
            if (!validTrackers.includes(normalized as FactoryTrackerKind)) {
              validTrackers.push(normalized as FactoryTrackerKind);
            }
          } else {
            warnings.push(`intake.trackers entry '${entry}' is not recognized (expected ${INTAKE_TRACKER_NAMES}).`);
          }
        }
        if ((validTrackers.length > 0 || rawTrackers.length === 0) && local?.enabledTrackers === undefined) {
          base.intake.trackers = validTrackers;
          base.intake.trackersSource = "repo";
        }
      } else {
        warnings.push("intake.trackers must be a list of tracker names (local, github, linear, atlassian).");
      }
    }
    if (intake.github_labels !== undefined) {
      const githubLabels = asStringArray(intake.github_labels);
      if (githubLabels) {
        base.intake.githubLabels = [...new Set(githubLabels.map((entry) => entry.trim()).filter(Boolean))];
      } else {
        warnings.push("intake.github_labels must be a list of label strings.");
      }
    }
    parseRepoAtlassianIntake(intake, base.intake, warnings);
  }

  const triage = asMapping(root.triage);
  if (triage) {
    if (typeof triage.spec_needed_threshold === "number" && Number.isFinite(triage.spec_needed_threshold)
      && triage.spec_needed_threshold >= 0 && triage.spec_needed_threshold <= 1) {
      base.triage.specNeededThreshold = triage.spec_needed_threshold;
    } else if (triage.spec_needed_threshold !== undefined) {
      warnings.push("triage.spec_needed_threshold must be between 0 and 1; using default 0.60.");
    }
    if (typeof triage.sensitive_forces_human === "boolean") {
      base.triage.sensitiveForcesHuman = triage.sensitive_forces_human;
    }
  }

  const verify = asMapping(root.verify);
  if (!verify && root.verify != null) {
    base.verify.environmentError = "invalid";
    warnings.push("Use a mapping for verify with environment and commands as named keys.");
  }
  if (Object.hasOwn(root, "environment") || Object.hasOwn(root, "verify.environment")
    || Object.hasOwn(asMapping(root.autopilot) ?? {}, "environment")) {
    base.verify.environmentError = "invalid";
    warnings.push("Place environment under verify in the Factory policy.");
  }
  if (verify) {
    base.verify.hasVerifyBlock = true;
    if (Object.keys(verify).some(key => key !== "environment" && /^(?:codex[_-]?)?env/i.test(key))) {
      base.verify.environmentError = "invalid";
      warnings.push("Use verify.environment under the verify mapping.");
    }
    if (Object.hasOwn(verify, "environment")) {
      if (isFactoryEnvironmentId(verify.environment)) {
        base.verify.environment = verify.environment;
      } else {
        base.verify.environmentError = "invalid";
        warnings.push("verify.environment must name a file in .codex/environments without the .toml extension.");
      }
    }
    const commands = asStringArray(verify.commands);
    if (commands) base.verify.commands = commands;
    const uiPaths = asStringArray(verify.ui_paths);
    if (uiPaths) base.verify.uiPaths = uiPaths;
  }

  const review = asMapping(root.review);
  if (review) {
    if (typeof review.max_rounds === "number" && Number.isInteger(review.max_rounds) && review.max_rounds >= 0) {
      if (review.max_rounds > DEFAULT_REVIEW_MAX_ROUNDS) {
        warnings.push(`review.max_rounds is capped at ${DEFAULT_REVIEW_MAX_ROUNDS}.`);
      }
      base.review.maxRounds = Math.min(DEFAULT_REVIEW_MAX_ROUNDS, review.max_rounds);
    } else if (review.max_rounds !== undefined) {
      warnings.push("review.max_rounds must be a non-negative integer; using default 3.");
    }
    if (review.later_rounds === "new_diff" || review.later_rounds === "full_diff") {
      base.review.laterRounds = review.later_rounds;
    } else if (review.later_rounds !== undefined) {
      warnings.push('review.later_rounds must be "new_diff" or "full_diff"; using "new_diff".');
    }
    if (isFactoryReviewCoverageMode(review.coverage)) {
      base.review.coverage = review.coverage;
    } else if (review.coverage !== undefined) {
      warnings.push('review.coverage must be "substantial" or "exact_head"; using "substantial".');
    }
    if (typeof review.two_tier_enabled === "boolean") {
      base.review.twoTierEnabled = review.two_tier_enabled;
    } else if (review.two_tier_enabled !== undefined) {
      warnings.push("review.two_tier_enabled must be a boolean; using default true.");
    }
    if (
      typeof review.max_agent_batches === "number"
      && Number.isInteger(review.max_agent_batches)
      && review.max_agent_batches >= 1
    ) {
      if (review.max_agent_batches > FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT) {
        warnings.push(`review.max_agent_batches is capped at ${FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT}.`);
      }
      base.review.maxAgentBatches = Math.min(FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT, review.max_agent_batches);
    } else if (review.max_agent_batches !== undefined) {
      warnings.push(`review.max_agent_batches must be a positive integer; using default ${FACTORY_REVIEW_DEFAULT_MAX_AGENT_BATCHES}.`);
    }
    if (
      typeof review.threshold === "number"
      && Number.isFinite(review.threshold)
      && review.threshold >= 0
      && review.threshold <= 1
    ) {
      base.review.threshold = Math.round(review.threshold * 100) / 100;
    } else if (review.threshold !== undefined) {
      warnings.push(`review.threshold must be between 0 and 1; using default ${FACTORY_REVIEW_DEFAULT_THRESHOLD.toFixed(2)}.`);
    }
    if (
      typeof review.concern_threshold === "number"
      && Number.isFinite(review.concern_threshold)
      && review.concern_threshold >= 0
      && review.concern_threshold <= 1
    ) {
      base.review.concernThreshold = Math.round(review.concern_threshold * 100) / 100;
    } else if (review.concern_threshold !== undefined) {
      warnings.push(`review.concern_threshold must be between 0 and 1; using default ${FACTORY_REVIEW_DEFAULT_CONCERN_THRESHOLD.toFixed(2)}.`);
    }
    if (
      typeof review.drift_threshold === "number"
      && Number.isFinite(review.drift_threshold)
      && review.drift_threshold >= 0
      && review.drift_threshold <= 1
    ) {
      base.review.driftThreshold = Math.round(review.drift_threshold * 100) / 100;
    } else if (review.drift_threshold !== undefined) {
      warnings.push(`review.drift_threshold must be between 0 and 1; using default ${FACTORY_REVIEW_DEFAULT_DRIFT_THRESHOLD.toFixed(2)}.`);
    }
    if (
      review.tier1_provider === "auto"
      || review.tier1_provider === "local_clef"
      || review.tier1_provider === "typesafe_jev"
      || review.tier1_provider === "openai_decisions"
    ) {
      base.review.tier1Provider = review.tier1_provider;
    } else if (review.tier1_provider !== undefined) {
      warnings.push('review.tier1_provider must be "auto", "local_clef", "typesafe_jev", or "openai_decisions"; using "auto".');
    }
  }

  const seats = asMapping(root.seats);
  warnForbiddenRepoAuthorityKeys(seats, "seats", warnings);
  if (seats) {
    const byBand = asMapping(seats.by_band) ?? seats;
    for (const band of ["low", "medium", "high"] as const) {
      const value = byBand[band];
      if (value === 0 || value === 1 || value === 2) {
        base.seats.byBand[band] = value;
      } else if (value !== undefined) {
        warnings.push(`seats.${band} must be 0, 1, or 2; using default.`);
      }
    }
    const extraAlwaysHuman = asStringArray(seats.always_human);
    if (extraAlwaysHuman) {
      const merged = new Set<string>(FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS);
      for (const pattern of extraAlwaysHuman) merged.add(pattern);
      base.seats.alwaysHuman = [...merged];
    }
    if (seats.agent_approval_counts === true) {
      warnings.push("seats.agent_approval_counts is fixed to false and cannot be enabled.");
    }
  }

  const workflow = asMapping(root.workflow);
  if (workflow) {
    const parsedSteps = parseWorkflowSteps(workflow.steps);
    if (parsedSteps.length > 0) {
      base.workflow = {
        ...(typeof workflow.name === "string" && workflow.name.trim()
          ? { name: workflow.name.trim().slice(0, MAX_FACTORY_WORKFLOW_NAME_LENGTH) }
          : {}),
        steps: normalizeWorkflowSteps(parsedSteps),
      };
    }
  }

  return { policy: base, warnings };
}

/**
 * Parses an optional `.pwragent/workflows/<name>.md` document read from the
 * repository's default branch tip.
 */
export function parseFactoryWorkflowMarkdown(
  filePath: string,
  rawMarkdown: string,
): ParsedFactoryWorkflowDocument {
  const warnings: string[] = [];
  if (rawMarkdown.length > MAX_POLICY_MARKDOWN_BYTES) {
    warnings.push(`${filePath} exceeds 128 KiB; skipping workflow document.`);
    return { warnings };
  }
  let root: YamlMapping;
  let body: string;
  try {
    const split = splitYamlFrontmatter(rawMarkdown);
    root = split.hasFrontmatter ? parseYamlFrontmatter(split.frontmatter) : newMapping();
    body = split.body;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "malformed YAML frontmatter";
    warnings.push(`Could not parse ${filePath} (${detail}); skipping workflow document.`);
    return { warnings };
  }

  const stem = filePath.split("/").pop()?.replace(/\.md$/i, "").trim() || "workflow";
  const name = typeof root.name === "string" && root.name.trim()
    ? root.name.trim().slice(0, MAX_FACTORY_WORKFLOW_NAME_LENGTH)
    : stem.slice(0, MAX_FACTORY_WORKFLOW_NAME_LENGTH);
  const description = typeof root.description === "string" && root.description.trim()
    ? root.description.trim().slice(0, 512)
    : undefined;
  const parsedSteps = parseWorkflowSteps(root.steps);
  let instructionsMarkdown: string | undefined;
  if (body.length > 0) {
    if (body.length > MAX_FACTORY_INSTRUCTIONS_LENGTH) {
      warnings.push(`${filePath} instructions body exceeds 64 KiB; truncating.`);
      instructionsMarkdown = body.slice(0, MAX_FACTORY_INSTRUCTIONS_LENGTH);
    } else {
      instructionsMarkdown = body;
    }
  }

  return {
    workflow: {
      path: filePath,
      name,
      ...(description ? { description } : {}),
      ...(parsedSteps.length > 0 ? { steps: normalizeWorkflowSteps(parsedSteps) } : {}),
      ...(instructionsMarkdown ? { instructionsMarkdown } : {}),
    },
    warnings,
  };
}

function parseWorkflowSteps(rawValue: YamlValue | undefined): FactoryWorkflowStep[] {
  const rawSteps = Array.isArray(rawValue) ? rawValue : [];
  const parsedSteps: FactoryWorkflowStep[] = [];
  for (const entry of rawSteps) {
    const table = asMapping(entry);
    if (!table) continue;
    const id = typeof table.id === "string" && table.id.trim() ? table.id.trim().slice(0, 128) : undefined;
    const kind = typeof table.kind === "string"
      && (FACTORY_WORKFLOW_STEP_KINDS as readonly string[]).includes(table.kind)
      ? table.kind as FactoryWorkflowStepKind
      : undefined;
    if (!id || !kind) continue;
    const label = typeof table.label === "string" && table.label.trim()
      ? table.label.trim().slice(0, MAX_FACTORY_WORKFLOW_STEP_LABEL_LENGTH)
      : kind;
    const badge = typeof table.badge === "string" && table.badge.trim()
      ? table.badge.trim().slice(0, MAX_FACTORY_WORKFLOW_BADGE_LENGTH)
      : undefined;
    const rawGate = typeof table.gate === "string"
      && (FACTORY_WORKFLOW_GATES as readonly string[]).includes(table.gate)
      ? table.gate as FactoryWorkflowGate
      : undefined;
    parsedSteps.push({
      id,
      kind,
      label,
      ...(badge ? { badge } : {}),
      gate: kind === "open_pr" ? (rawGate ?? "ask") : (kind === "land_local" ? "ask" : rawGate === "pause" ? "pause" : "auto"),
      enabled: typeof table.enabled === "boolean" ? table.enabled : true,
      ...(table.when === "logic" || table.when === "always" ? { when: table.when } : {}),
      ...(typeof table.text === "string" ? { text: table.text.slice(0, MAX_FACTORY_PROMPT_TEXT_LENGTH) } : {}),
      ...(typeof table.auto_commit_idle_min === "number" && Number.isSafeInteger(table.auto_commit_idle_min)
        && table.auto_commit_idle_min >= 5 && table.auto_commit_idle_min <= 60
        ? { autoCommitIdleMin: table.auto_commit_idle_min } : {}),
      ...(typeof table.resolve_findings === "boolean" ? { resolveFindings: table.resolve_findings } : {}),
      ...(typeof table.fix_rounds === "number" && Number.isSafeInteger(table.fix_rounds)
        && table.fix_rounds >= 1 && table.fix_rounds <= 3
        ? { fixRounds: table.fix_rounds } : {}),
      ...(typeof table.draft === "boolean" ? { draft: table.draft } : {}),
    });
  }
  return parsedSteps;
}

export function matchAlwaysHumanPaths(files: readonly string[], policy: FactoryPolicy): string[] {
  if (files.length === 0) return [];
  const matcher = createFactoryGlobMatcher([
    ...FACTORY_MANDATORY_ALWAYS_HUMAN_PATHS,
    ...policy.seats.alwaysHuman,
  ]);
  const matches: string[] = [];
  for (const file of files) {
    if (matcher(file)) {
      matches.push(file);
    }
  }
  return matches;
}

export interface EvaluateSeatsInput {
  policy: FactoryPolicy;
  commitOid: string;
  changedFiles: readonly string[];
  band?: FactoryRiskBand;
  score?: number;
  jevMissing?: boolean;
  sensitiveMatches?: ReadonlyArray<{ path: string; kind: string }>;
  approvals: readonly FactoryApprovalRecord[];
}

/**
 * Computes required human seats (0, 1, or 2) and whether the current commit's
 * approvals satisfy them.
 *
 * Non-negotiable invariants:
 * - An agent approval NEVER fills a seat.
 * - An approval covers ONLY one commit (`approval.commitOid === input.commitOid`).
 * - Always-human paths (AGENTS.md, CLAUDE.md, skills, workflows, FACTORY.md)
 *   ALWAYS require at least 1 human seat.
 * - Sensitive paths ALWAYS require 2 human seats. Otherwise use the configured band count.
 * - A missing Jev answer uses the configured high count with at least one human.
 */
export function evaluateSeats(input: EvaluateSeatsInput): FactorySeatEvaluation {
  const alwaysHumanMatches = matchAlwaysHumanPaths(input.changedFiles, input.policy);
  const sensitiveMatches = [...(input.sensitiveMatches ?? [])];
  const reasons: string[] = [];

  let required: number;
  if (input.jevMissing || input.band === undefined) {
    const strictSeats = Math.max(input.policy.seats.byBand.high, 1);
    required = strictSeats;
    reasons.push(
      input.jevMissing
        ? `Assessment missing; applying stricter ${strictSeats}-person policy.`
        : `Landing risk band not yet assessed; applying stricter ${strictSeats}-person policy.`,
    );
  } else {
    required = input.policy.seats.byBand[input.band];
    reasons.push(`Landing risk band is ${input.band} (${required} ${required === 1 ? "person" : "people"}).`);
  }

  if (sensitiveMatches.length > 0 && required < 2) {
    required = 2;
  }
  if (sensitiveMatches.length > 0) {
    reasons.push(`Touches sensitive path ${sensitiveMatches[0]!.path} (${sensitiveMatches[0]!.kind}).`);
  }

  if (alwaysHumanMatches.length > 0 && required < 1) {
    required = 1;
  }
  if (alwaysHumanMatches.length > 0) {
    reasons.push(`Touches always-human path ${alwaysHumanMatches[0]!}.`);
  }

  const requiredSeats = Math.min(2, Math.max(0, required)) as FactorySeatCount;

  // Deduplicate human approvals for this exact commit only. Agent approvals never count.
  const countedHumans = new Set<string>();
  const currentHeadApprovals: FactoryApprovalRecord[] = [];
  for (const approval of input.approvals) {
    if (approval.commitOid !== input.commitOid) continue;
    currentHeadApprovals.push(approval);
    if (approval.actorKind === "human") {
      const normalized = approval.actor.trim().toLowerCase();
      if (normalized) countedHumans.add(normalized);
    }
  }

  const filledSeats = countedHumans.size;
  return {
    commitOid: input.commitOid,
    requiredSeats,
    band: input.band,
    score: input.score,
    jevMissing: input.jevMissing,
    alwaysHumanMatches,
    sensitiveMatches,
    approvals: currentHeadApprovals,
    filledSeats,
    satisfied: filledSeats >= requiredSeats,
    reasons,
  };
}

function parseMode(value: YamlValue | undefined, warnings: string[]): FactoryAutopilotMode | undefined {
  if (value === undefined) return undefined;
  if (value === "off" || value === "observe" || value === "semi_auto" || value === "enforce") return value;
  warnings.push('autopilot.mode must be "off", "observe", "semi_auto", or "enforce"; using default.');
  return undefined;
}

function parseRepoStageWipCaps(
  raw: YamlMapping,
  warnings: string[],
): Partial<FactoryDeliveryLoopStageWipCaps> {
  const result: Partial<FactoryDeliveryLoopStageWipCaps> = {};
  const stageFields = [
    ["implement", "implement"],
    ["fix", "fix"],
    ["review", "review"],
    ["preflight", "preflight"],
  ] as const;
  for (const [yamlKey, field] of stageFields) {
    const val = raw[yamlKey];
    if (val === undefined) continue;
    if (typeof val === "number" && Number.isInteger(val) && val >= 1 && val <= MAX_FACTORY_STAGE_WIP_CAP) {
      result[field] = val;
    } else {
      warnings.push(`autopilot.max_concurrent_by_state.${yamlKey} must be an integer between 1 and ${MAX_FACTORY_STAGE_WIP_CAP}.`);
    }
  }
  if (raw.reserved_review_slots !== undefined) {
    const val = raw.reserved_review_slots;
    if (typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= MAX_FACTORY_STAGE_WIP_CAP) {
      result.reservedReviewSlots = val;
    } else {
      warnings.push(`autopilot.max_concurrent_by_state.reserved_review_slots must be an integer between 0 and ${MAX_FACTORY_STAGE_WIP_CAP}.`);
    }
  }
  if (raw.max_total_concurrent !== undefined) {
    const val = raw.max_total_concurrent;
    if (typeof val === "number" && Number.isInteger(val) && val >= 1 && val <= MAX_FACTORY_STAGE_WIP_CAP) {
      result.maxTotalConcurrent = val;
    } else {
      warnings.push(`autopilot.max_concurrent_by_state.max_total_concurrent must be an integer between 1 and ${MAX_FACTORY_STAGE_WIP_CAP}.`);
    }
  }
  return result;
}

function mergeStageWipCapsWithCeiling(
  repo: Partial<FactoryDeliveryLoopStageWipCaps> | undefined,
  local: Partial<FactoryDeliveryLoopStageWipCaps> | undefined,
  totalRunsCeiling: number,
  warnings?: string[],
): FactoryDeliveryLoopStageWipCaps {
  const clampStage = (
    field: "implement" | "fix" | "review" | "preflight",
    defaultValue: number,
  ): number => {
    const localCap = local?.[field];
    const repoCap = repo?.[field];
    const ceiling = Math.min(localCap ?? MAX_FACTORY_STAGE_WIP_CAP, totalRunsCeiling);
    if (repoCap !== undefined) {
      if (repoCap > ceiling) {
        warnings?.push(
          `autopilot.max_concurrent_by_state.${field} (${repoCap}) in ${FACTORY_POLICY_PATH} exceeds profile-local ceiling (${ceiling}); clamping.`,
        );
        return Math.max(1, ceiling);
      }
      return Math.max(1, repoCap);
    }
    if (localCap !== undefined) {
      return Math.max(1, Math.min(localCap, totalRunsCeiling));
    }
    return Math.max(1, Math.min(defaultValue, totalRunsCeiling));
  };

  const implement = clampStage("implement", DEFAULT_FACTORY_STAGE_WIP_CAPS.implement);
  const fix = clampStage("fix", DEFAULT_FACTORY_STAGE_WIP_CAPS.fix);
  const review = clampStage("review", DEFAULT_FACTORY_STAGE_WIP_CAPS.review);
  const preflight = clampStage("preflight", DEFAULT_FACTORY_STAGE_WIP_CAPS.preflight);

  const localTotal = local?.maxTotalConcurrent;
  const effectiveTotalCeiling = localTotal !== undefined
    ? Math.min(localTotal, totalRunsCeiling)
    : totalRunsCeiling;
  let maxTotalConcurrent = effectiveTotalCeiling;
  if (repo?.maxTotalConcurrent !== undefined) {
    if (repo.maxTotalConcurrent > effectiveTotalCeiling) {
      warnings?.push(
        `autopilot.max_concurrent_by_state.max_total_concurrent (${repo.maxTotalConcurrent}) in ${FACTORY_POLICY_PATH} exceeds profile-local ceiling (${effectiveTotalCeiling}); clamping.`,
      );
      maxTotalConcurrent = effectiveTotalCeiling;
    } else {
      maxTotalConcurrent = Math.max(1, repo.maxTotalConcurrent);
    }
  }

  const maxReservable = Math.min(review, maxTotalConcurrent);
  let reservedReviewSlots: number;
  if (local?.reservedReviewSlots !== undefined && repo?.reservedReviewSlots !== undefined) {
    // Profile-local reserved review floor cannot be weakened by repo; also cannot exceed maxReservable.
    reservedReviewSlots = Math.min(
      maxReservable,
      Math.max(local.reservedReviewSlots, repo.reservedReviewSlots),
    );
  } else if (local?.reservedReviewSlots !== undefined) {
    reservedReviewSlots = Math.min(maxReservable, local.reservedReviewSlots);
  } else if (repo?.reservedReviewSlots !== undefined) {
    reservedReviewSlots = Math.min(maxReservable, repo.reservedReviewSlots);
  } else {
    reservedReviewSlots = Math.min(maxReservable, DEFAULT_FACTORY_STAGE_WIP_CAPS.reservedReviewSlots);
  }

  return {
    implement,
    fix,
    review,
    preflight,
    reservedReviewSlots,
    maxTotalConcurrent,
  };
}

/**
 * Jira and Confluence scope from `.pwragent/FACTORY.md` `intake`. Each key is
 * validated by the same shared normalizer the runtime command and agent tool
 * use; an invalid value is dropped with a warning instead of widening scope.
 * An invalid JQL filter also sets `atlassianJqlInvalid`, which stops Jira
 * intake: reading the project without the filter would widen it.
 */
function parseRepoAtlassianIntake(
  intake: YamlMapping,
  target: FactoryPolicy["intake"],
  warnings: string[],
): void {
  if (intake.atlassian_site !== undefined) {
    const site = normalizeAtlassianSite(intake.atlassian_site);
    if (site) {
      target.atlassianSite = site;
    } else {
      warnings.push("intake.atlassian_site must be an Atlassian site such as example.atlassian.net, or a cloud ID.");
    }
  }
  if (intake.atlassian_project !== undefined) {
    const projectKey = normalizeJiraProjectKey(intake.atlassian_project);
    if (projectKey) {
      target.atlassianProject = projectKey;
    } else {
      warnings.push("intake.atlassian_project must be a Jira project key such as PROJ.");
    }
  }
  if (intake.atlassian_jql !== undefined) {
    const jql = normalizeAtlassianJql(intake.atlassian_jql);
    if (jql) {
      target.atlassianJql = jql;
    } else {
      target.atlassianJqlInvalid = true;
      warnings.push(
        "intake.atlassian_jql must be balanced JQL of at most 1000 characters without ORDER BY; Factory sets the order."
          + " Jira intake is paused until it is fixed.",
      );
    }
  }
  if (intake.confluence_space !== undefined) {
    const space = normalizeConfluenceSpaceKey(intake.confluence_space);
    if (space) {
      target.confluenceSpace = space;
    } else {
      warnings.push("intake.confluence_space must be a Confluence space key.");
    }
  }
  if (intake.atlassian_prd_pages !== undefined) {
    const rawPages = asStringArray(intake.atlassian_prd_pages);
    if (!rawPages) {
      warnings.push("intake.atlassian_prd_pages must be a list of Confluence page URLs or page IDs.");
      return;
    }
    const pages: string[] = [];
    for (const entry of rawPages) {
      if (!parseConfluencePageRef(entry)) {
        warnings.push(`intake.atlassian_prd_pages entry '${entry.slice(0, 120)}' is not a Confluence page URL or ID.`);
        continue;
      }
      if (pages.includes(entry)) continue;
      if (pages.length >= MAX_ATLASSIAN_PRD_PAGES) {
        warnings.push(`intake.atlassian_prd_pages lists more than ${MAX_ATLASSIAN_PRD_PAGES} pages; extra pages are ignored.`);
        break;
      }
      pages.push(entry);
    }
    target.atlassianPrdPages = pages;
  }
}

function asMapping(value: YamlValue | undefined): YamlMapping | undefined {
  return value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value)
    ? value
    : undefined;
}

function asStringArray(value: YamlValue | undefined): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim());
}

// --- Strict, null-prototype read-only YAML frontmatter parser for .pwragent/FACTORY.md ---

interface YamlLine {
  lineNumber: number;
  raw: string;
  indent: number;
  hasLeadingTab: boolean;
  content: string;
}

const NUMBER_RE = /^[+-]?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const BLOCK_SCALAR_RE = /^([|>])(?:([+-])([1-9])?|([1-9])([+-])?)?(?:[ \t]+#.*)?$/;

function newMapping(): YamlMapping {
  return Object.create(null) as YamlMapping;
}

function assertSafeKey(key: string, lineNumber: number): string {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new Error(`Forbidden key "${key}" on line ${lineNumber}`);
  }
  return key;
}

function splitYamlFrontmatter(source: string): { hasFrontmatter: boolean; frontmatter: string; body: string } {
  const normalized = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (!/^---[ \t]*$/.test(lines[0] ?? "")) {
    return { hasFrontmatter: false, frontmatter: "", body: normalized.trim() };
  }
  for (let idx = 1; idx < lines.length; idx += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[idx]!)) {
      return {
        hasFrontmatter: true,
        frontmatter: lines.slice(1, idx).join("\n"),
        body: lines.slice(idx + 1).join("\n").trim(),
      };
    }
  }
  throw new Error("Unterminated YAML frontmatter (missing closing ---)");
}

function parseYamlFrontmatter(frontmatter: string): YamlMapping {
  const parser = new FactoryYamlParser(frontmatter);
  return parser.parseRootMapping();
}

class FactoryYamlParser {
  private readonly lines: YamlLine[];
  private cursor = 0;

  constructor(source: string) {
    const rawLines = source.split("\n");
    this.lines = rawLines.map((raw, idx) => {
      const lineNumber = idx + 2; // Line 1 is the opening `---`.
      let indent = 0;
      while (indent < raw.length && raw[indent] === " ") {
        indent += 1;
      }
      const hasLeadingTab = indent < raw.length && raw[indent] === "\t";
      return { lineNumber, raw, indent, hasLeadingTab, content: raw.slice(indent) };
    });
  }

  parseRootMapping(): YamlMapping {
    this.skipEmpty();
    const first = this.peek();
    if (!first) return newMapping();
    this.assertNoTabIndent(first);
    if (first.content.startsWith("{")) {
      const text = this.collectFlowText(first.lineNumber);
      const parsed = parseFlowValue(text, first.lineNumber, 0);
      this.skipEmpty();
      if (this.peek()) {
        throw new Error(`Unexpected trailing content on line ${this.peek()!.lineNumber}`);
      }
      const mapping = asMapping(parsed);
      if (!mapping) throw new Error(`YAML frontmatter root must be a mapping on line ${first.lineNumber}`);
      return mapping;
    }
    if (first.content.startsWith("[") || isSequenceContent(first.content)) {
      throw new Error(`YAML frontmatter root must be a mapping on line ${first.lineNumber}`);
    }
    const result = this.parseBlockMapping(first.indent, 0);
    this.skipEmpty();
    if (this.peek()) {
      this.assertNoTabIndent(this.peek()!);
      throw new Error(`Unexpected indentation on line ${this.peek()!.lineNumber}`);
    }
    return result;
  }

  private assertNoTabIndent(line: YamlLine): void {
    if (line.hasLeadingTab) {
      throw new Error(`Tabs are not allowed for YAML indentation on line ${line.lineNumber}`);
    }
  }

  private parseBlockNode(baseIndent: number, depth: number): YamlValue {
    if (depth > MAX_YAML_DEPTH) {
      throw new Error(`YAML nesting exceeds maximum depth (${MAX_YAML_DEPTH})`);
    }
    const line = this.peek();
    if (!line) return null;
    this.assertNoTabIndent(line);
    if (line.content.startsWith("{") || line.content.startsWith("[")) {
      const text = this.collectFlowText(line.lineNumber);
      return parseFlowValue(text, line.lineNumber, depth + 1);
    }
    if (isSequenceContent(line.content)) {
      return this.parseBlockSequence(baseIndent, depth + 1);
    }
    return this.parseBlockMapping(baseIndent, depth + 1);
  }

  private parseBlockMapping(baseIndent: number, depth: number): YamlMapping {
    if (depth > MAX_YAML_DEPTH) {
      throw new Error(`YAML nesting exceeds maximum depth (${MAX_YAML_DEPTH})`);
    }
    const mapping = newMapping();
    for (;;) {
      this.skipEmpty();
      const line = this.peek();
      if (!line) break;
      if (line.indent < baseIndent) break;
      this.assertNoTabIndent(line);
      if (line.indent > baseIndent) {
        throw new Error(`Unexpected indentation on line ${line.lineNumber}`);
      }
      if (isSequenceContent(line.content)) break;
      const entry = splitMappingLine(line.content, line.lineNumber);
      if (!entry) {
        throw new Error(`Expected "key: value" mapping entry on line ${line.lineNumber}`);
      }
      this.cursor += 1;
      if ((entry.key === "verify" || entry.key === "environment") && Object.hasOwn(mapping, entry.key)) {
        throw new DuplicateVerifyKey("Duplicate " + entry.key + " on line " + line.lineNumber);
      }
      mapping[entry.key] = this.parseMappingValue(entry.valueText, baseIndent, line.lineNumber, depth);
    }
    return mapping;
  }

  private parseMappingValue(
    rawValue: string,
    ownerIndent: number,
    lineNumber: number,
    depth: number,
  ): YamlValue {
    const trimmed = stripInlineComment(rawValue).trim();
    if (trimmed === "") {
      this.skipEmpty();
      const next = this.peek();
      if (!next) return null;
      if (next.indent > ownerIndent) {
        this.assertNoTabIndent(next);
        return this.parseBlockNode(next.indent, depth + 1);
      }
      if (next.indent === ownerIndent && !next.hasLeadingTab && isSequenceContent(next.content)) {
        return this.parseBlockSequence(ownerIndent, depth + 1);
      }
      return null;
    }
    const blockMatch = BLOCK_SCALAR_RE.exec(rawValue.trim());
    if (blockMatch) {
      return this.parseBlockScalar(ownerIndent, blockMatch[1] as "|" | ">", blockMatch[2] ?? blockMatch[5], blockMatch[3] ?? blockMatch[4]);
    }
    if ((trimmed.startsWith("[") && !isBalancedFlow(trimmed)) || (trimmed.startsWith("{") && !isBalancedFlow(trimmed))) {
      const combined = this.collectContinuationFlow(trimmed, lineNumber);
      return parseFlowValue(combined, lineNumber, depth + 1);
    }
    return parseInlineScalarOrFlow(trimmed, lineNumber, depth + 1);
  }

  private parseBlockSequence(baseIndent: number, depth: number): YamlValue[] {
    if (depth > MAX_YAML_DEPTH) {
      throw new Error(`YAML nesting exceeds maximum depth (${MAX_YAML_DEPTH})`);
    }
    const items: YamlValue[] = [];
    for (;;) {
      this.skipEmpty();
      const line = this.peek();
      if (!line) break;
      if (line.indent < baseIndent) break;
      this.assertNoTabIndent(line);
      if (line.indent > baseIndent) {
        throw new Error(`Unexpected indentation on line ${line.lineNumber}`);
      }
      if (!isSequenceContent(line.content)) break;
      this.cursor += 1;
      const restWithSpaces = line.content.slice(1);
      let spaces = 0;
      while (spaces < restWithSpaces.length && restWithSpaces[spaces] === " ") spaces += 1;
      const itemIndent = line.indent + 1 + spaces;
      const afterDash = restWithSpaces.slice(spaces);
      const trimmed = stripInlineComment(afterDash).trim();

      if (trimmed === "") {
        this.skipEmpty();
        const next = this.peek();
        if (next && next.indent > baseIndent) {
          this.assertNoTabIndent(next);
          items.push(this.parseBlockNode(next.indent, depth + 1));
        } else {
          items.push(null);
        }
        continue;
      }

      const blockMatch = BLOCK_SCALAR_RE.exec(afterDash.trim());
      if (blockMatch) {
        items.push(this.parseBlockScalar(baseIndent, blockMatch[1] as "|" | ">", blockMatch[2] ?? blockMatch[5], blockMatch[3] ?? blockMatch[4]));
        continue;
      }

      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        const flowText = isBalancedFlow(trimmed)
          ? trimmed
          : this.collectContinuationFlow(trimmed, line.lineNumber);
        items.push(parseFlowValue(flowText, line.lineNumber, depth + 1));
        continue;
      }

      if (isSequenceContent(afterDash)) {
        // Inline nested sequence item like `- - a`
        const nested = [parseInlineScalarOrFlow(stripInlineComment(afterDash.slice(1)).trim(), line.lineNumber, depth + 1)];
        this.skipEmpty();
        while (this.peek() && !this.peek()!.hasLeadingTab && this.peek()!.indent === itemIndent && isSequenceContent(this.peek()!.content)) {
          nested.push(...this.parseBlockSequence(itemIndent, depth + 1));
        }
        items.push(nested);
        continue;
      }

      const inlineEntry = splitMappingLine(afterDash, line.lineNumber);
      if (inlineEntry) {
        const obj = newMapping();
        obj[inlineEntry.key] = this.parseMappingValue(inlineEntry.valueText, itemIndent, line.lineNumber, depth + 1);
        for (;;) {
          this.skipEmpty();
          const next = this.peek();
          if (!next || next.indent < itemIndent) break;
          this.assertNoTabIndent(next);
          if (next.indent > itemIndent) {
            throw new Error(`Unexpected indentation on line ${next.lineNumber}`);
          }
          if (isSequenceContent(next.content)) break;
          const nextEntry = splitMappingLine(next.content, next.lineNumber);
          if (!nextEntry) {
            throw new Error(`Expected "key: value" mapping entry on line ${next.lineNumber}`);
          }
          this.cursor += 1;
          obj[nextEntry.key] = this.parseMappingValue(nextEntry.valueText, itemIndent, next.lineNumber, depth + 1);
        }
        items.push(obj);
        continue;
      }

      items.push(parseInlineScalarOrFlow(trimmed, line.lineNumber, depth + 1));
    }
    return items;
  }

  private parseBlockScalar(
    ownerIndent: number,
    style: "|" | ">",
    chomp: string | undefined,
    explicitIndent: string | undefined,
  ): string {
    const collected: string[] = [];
    let blockIndent = explicitIndent ? ownerIndent + Number(explicitIndent) : -1;

    while (this.cursor < this.lines.length) {
      const line = this.lines[this.cursor]!;
      const isBlank = line.raw.trim() === "";
      if (isBlank) {
        collected.push("");
        this.cursor += 1;
        continue;
      }
      if (blockIndent < 0) {
        if (line.indent <= ownerIndent) break;
        blockIndent = line.indent;
      } else if (line.indent < blockIndent) {
        break;
      }
      collected.push(line.raw.slice(blockIndent));
      this.cursor += 1;
    }

    let trailingBlanks = 0;
    while (collected.length > 0 && collected[collected.length - 1] === "") {
      collected.pop();
      trailingBlanks += 1;
    }

    let body: string;
    if (style === "|") {
      body = collected.join("\n");
    } else {
      body = foldBlockScalarLines(collected);
    }

    if (chomp === "-") return body;
    if (chomp === "+") {
      return body + "\n".repeat(trailingBlanks + (collected.length > 0 ? 1 : 0));
    }
    return collected.length > 0 ? `${body}\n` : "";
  }

  private collectFlowText(startLine: number): string {
    const first = this.lines[this.cursor]!;
    this.cursor += 1;
    return this.collectContinuationFlow(stripInlineComment(first.content).trim(), startLine);
  }

  private collectContinuationFlow(initial: string, startLine: number): string {
    const parts = [initial];
    const state: FlowBalanceState = { depth: 0, quote: undefined };
    advanceFlowBalance(state, initial);
    while (state.quote !== undefined || state.depth > 0) {
      if (this.cursor >= this.lines.length) {
        throw new Error(`Unterminated flow collection starting on line ${startLine}`);
      }
      const next = this.lines[this.cursor]!;
      this.cursor += 1;
      const chunk = stripInlineComment(next.content).trim();
      if (chunk) {
        parts.push(chunk);
        advanceFlowBalance(state, chunk);
      }
    }
    return parts.join(" ");
  }

  private skipEmpty(): void {
    while (this.cursor < this.lines.length) {
      const line = this.lines[this.cursor]!;
      if (line.raw.trim() === "" || (!line.hasLeadingTab && line.content.startsWith("#"))) {
        this.cursor += 1;
      } else {
        break;
      }
    }
  }

  private peek(): YamlLine | undefined {
    return this.lines[this.cursor];
  }
}

function isMoreIndentedLine(line: string): boolean {
  return line.length > 0 && (line[0] === " " || line[0] === "\t");
}

function foldBlockScalarLines(lines: readonly string[]): string {
  if (lines.length === 0) return "";
  const parts: string[] = [];
  let pendingBlanks = 0;
  let prevNonEmpty: string | undefined;

  for (const current of lines) {
    if (current === "") {
      pendingBlanks += 1;
      continue;
    }
    if (prevNonEmpty === undefined) {
      if (pendingBlanks > 0) parts.push("\n".repeat(pendingBlanks));
    } else {
      const moreIndented = isMoreIndentedLine(prevNonEmpty) || isMoreIndentedLine(current);
      if (pendingBlanks === 0) {
        parts.push(moreIndented ? "\n" : " ");
      } else {
        parts.push("\n".repeat(moreIndented ? pendingBlanks + 1 : pendingBlanks));
      }
    }
    parts.push(current);
    prevNonEmpty = current;
    pendingBlanks = 0;
  }
  return parts.join("");
}

function isSequenceContent(content: string): boolean {
  return content === "-" || content.startsWith("- ");
}

function splitMappingLine(content: string, lineNumber: number): { key: string; valueText: string } | undefined {
  if (content.startsWith("{") || content.startsWith("[")) {
    return undefined;
  }
  if (content.startsWith('"') || content.startsWith("'")) {
    const quote: '"' | "'" = content[0] === '"' ? '"' : "'";
    const end = findClosingQuote(content, 0, quote, lineNumber);
    let idx = end + 1;
    while (idx < content.length && (content[idx] === " " || content[idx] === "\t")) idx += 1;
    if (content[idx] !== ":") return undefined;
    const afterColon = content[idx + 1];
    if (afterColon !== undefined && afterColon !== " " && afterColon !== "\t") return undefined;
    const key = quote === '"'
      ? parseDoubleQuoted(content.slice(0, end + 1), lineNumber)
      : parseSingleQuoted(content.slice(0, end + 1), lineNumber);
    return { key: assertSafeKey(key, lineNumber), valueText: content.slice(idx + 1) };
  }

  let quote: '"' | "'" | undefined;
  let flowDepth = 0;
  for (let idx = 0; idx < content.length; idx += 1) {
    const ch = content[idx]!;
    if (quote === '"') {
      if (ch === "\\") idx += 1;
      else if (ch === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (content[idx + 1] === "'") idx += 1;
        else quote = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "[" || ch === "{") {
      flowDepth += 1;
      continue;
    }
    if (ch === "]" || ch === "}") {
      flowDepth = Math.max(0, flowDepth - 1);
      continue;
    }
    if (flowDepth > 0) continue;
    if (ch === "#" && idx > 0 && (content[idx - 1] === " " || content[idx - 1] === "\t")) {
      return undefined;
    }
    if (ch === ":") {
      const next = content[idx + 1];
      if (next === undefined || next === " " || next === "\t") {
        const key = content.slice(0, idx).trim();
        if (!key) return undefined;
        if (key.startsWith("&") || key.startsWith("*")) {
          throw new Error(`YAML anchors and aliases are not supported on line ${lineNumber}`);
        }
        return { key: assertSafeKey(key, lineNumber), valueText: content.slice(idx + 1) };
      }
    }
  }
  return undefined;
}

function stripInlineComment(text: string): string {
  let quote: '"' | "'" | undefined;
  for (let idx = 0; idx < text.length; idx += 1) {
    const ch = text[idx]!;
    if (quote === '"') {
      if (ch === "\\") {
        idx += 1;
      } else if (ch === '"') {
        quote = undefined;
      }
    } else if (quote === "'") {
      if (ch === "'") {
        if (text[idx + 1] === "'") idx += 1;
        else quote = undefined;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (idx === 0 || text[idx - 1] === " " || text[idx - 1] === "\t")) {
      return text.slice(0, idx);
    }
  }
  return text;
}

interface FlowBalanceState {
  depth: number;
  quote: '"' | "'" | undefined;
}

function advanceFlowBalance(state: FlowBalanceState, text: string): void {
  for (let idx = 0; idx < text.length; idx += 1) {
    const ch = text[idx]!;
    if (state.quote === '"') {
      if (ch === "\\") idx += 1;
      else if (ch === '"') state.quote = undefined;
    } else if (state.quote === "'") {
      if (ch === "'") {
        if (text[idx + 1] === "'") idx += 1;
        else state.quote = undefined;
      }
    } else if (ch === '"' || ch === "'") {
      state.quote = ch;
    } else if (ch === "[" || ch === "{") {
      state.depth += 1;
    } else if (ch === "]" || ch === "}") {
      state.depth -= 1;
    }
  }
}

function isBalancedFlow(text: string): boolean {
  const state: FlowBalanceState = { depth: 0, quote: undefined };
  advanceFlowBalance(state, text);
  return state.quote === undefined && state.depth <= 0;
}

function parseInlineScalarOrFlow(text: string, lineNumber: number, depth: number): YamlValue {
  if (depth > MAX_YAML_DEPTH) {
    throw new Error(`YAML nesting exceeds maximum depth (${MAX_YAML_DEPTH})`);
  }
  if (text.startsWith("&") || text.startsWith("*")) {
    throw new Error(`YAML anchors and aliases are not supported on line ${lineNumber}`);
  }
  if (text.startsWith("[") || text.startsWith("{")) {
    return parseFlowValue(text, lineNumber, depth);
  }
  if (text.startsWith('"')) {
    const end = findClosingQuote(text, 0, '"', lineNumber);
    if (text.slice(end + 1).trim() !== "") {
      throw new Error(`Unexpected trailing characters after quoted string on line ${lineNumber}`);
    }
    return parseDoubleQuoted(text.slice(0, end + 1), lineNumber);
  }
  if (text.startsWith("'")) {
    const end = findClosingQuote(text, 0, "'", lineNumber);
    if (text.slice(end + 1).trim() !== "") {
      throw new Error(`Unexpected trailing characters after quoted string on line ${lineNumber}`);
    }
    return parseSingleQuoted(text.slice(0, end + 1), lineNumber);
  }
  return parsePlainScalar(text, lineNumber);
}

function parseFlowValue(text: string, lineNumber: number, depth: number): YamlValue {
  const parser = new FlowYamlParser(text, lineNumber, depth);
  const value = parser.parseValue();
  parser.skipWs();
  if (!parser.eof()) {
    throw new Error(`Unexpected trailing token in flow collection on line ${lineNumber}`);
  }
  return value;
}

class FlowYamlParser {
  private index = 0;

  constructor(
    private readonly text: string,
    private readonly lineNumber: number,
    private readonly baseDepth: number,
  ) {}

  eof(): boolean {
    return this.index >= this.text.length;
  }

  skipWs(): void {
    while (this.index < this.text.length && /\s/.test(this.text[this.index]!)) this.index += 1;
  }

  parseValue(depth = this.baseDepth): YamlValue {
    if (depth > MAX_YAML_DEPTH) {
      throw new Error(`YAML nesting exceeds maximum depth (${MAX_YAML_DEPTH})`);
    }
    this.skipWs();
    const ch = this.text[this.index];
    if (ch === undefined) throw new Error(`Expected value on line ${this.lineNumber}`);
    if (ch === "[") return this.parseSequence(depth + 1);
    if (ch === "{") return this.parseMapping(depth + 1);
    if (ch === '"') return this.parseDoubleString();
    if (ch === "'") return this.parseSingleString();
    const start = this.index;
    while (this.index < this.text.length && !/[,\]}]/.test(this.text[this.index]!)) {
      this.index += 1;
    }
    const token = this.text.slice(start, this.index).trim();
    if (!token) throw new Error(`Expected value on line ${this.lineNumber}`);
    if (token.startsWith("&") || token.startsWith("*")) {
      throw new Error(`YAML anchors and aliases are not supported on line ${this.lineNumber}`);
    }
    return parsePlainScalar(token, this.lineNumber);
  }

  private parseSequence(depth: number): YamlValue[] {
    this.index += 1;
    const items: YamlValue[] = [];
    for (;;) {
      this.skipWs();
      if (this.text[this.index] === "]") {
        this.index += 1;
        return items;
      }
      items.push(this.parseValue(depth));
      this.skipWs();
      if (this.text[this.index] === ",") {
        this.index += 1;
      } else if (this.text[this.index] !== "]") {
        throw new Error(`Expected , or ] in flow sequence on line ${this.lineNumber}`);
      }
    }
  }

  private parseMapping(depth: number): YamlMapping {
    this.index += 1;
    const obj = newMapping();
    for (;;) {
      this.skipWs();
      if (this.text[this.index] === "}") {
        this.index += 1;
        return obj;
      }
      const key = this.parseFlowKey();
      this.skipWs();
      if (this.text[this.index] !== ":") {
        throw new Error(`Expected : in flow mapping on line ${this.lineNumber}`);
      }
      this.index += 1;
      if ((key === "verify" || key === "environment") && Object.hasOwn(obj, key)) {
        throw new DuplicateVerifyKey("Duplicate " + key + " on line " + this.lineNumber);
      }
      obj[assertSafeKey(key, this.lineNumber)] = this.parseValue(depth);
      this.skipWs();
      if (this.text[this.index] === ",") {
        this.index += 1;
      } else if (this.text[this.index] !== "}") {
        throw new Error(`Expected , or } in flow mapping on line ${this.lineNumber}`);
      }
    }
  }

  private parseFlowKey(): string {
    this.skipWs();
    const ch = this.text[this.index];
    if (ch === '"') return this.parseDoubleString();
    if (ch === "'") return this.parseSingleString();
    const start = this.index;
    while (this.index < this.text.length && !/[:,\]}]/.test(this.text[this.index]!)) {
      this.index += 1;
    }
    const key = this.text.slice(start, this.index).trim();
    if (!key) throw new Error(`Expected key in flow mapping on line ${this.lineNumber}`);
    return key;
  }

  private parseDoubleString(): string {
    const end = findClosingQuote(this.text, this.index, '"', this.lineNumber);
    const out = parseDoubleQuoted(this.text.slice(this.index, end + 1), this.lineNumber);
    this.index = end + 1;
    return out;
  }

  private parseSingleString(): string {
    const end = findClosingQuote(this.text, this.index, "'", this.lineNumber);
    const out = parseSingleQuoted(this.text.slice(this.index, end + 1), this.lineNumber);
    this.index = end + 1;
    return out;
  }
}

function findClosingQuote(text: string, start: number, quote: '"' | "'", lineNumber: number): number {
  for (let idx = start + 1; idx < text.length; idx += 1) {
    const ch = text[idx]!;
    if (quote === '"') {
      if (ch === "\\") {
        idx += 1;
      } else if (ch === '"') {
        return idx;
      }
    } else if (ch === "'") {
      if (text[idx + 1] === "'") {
        idx += 1;
      } else {
        return idx;
      }
    }
  }
  throw new Error(`Unterminated ${quote === '"' ? "double" : "single"}-quoted string on line ${lineNumber}`);
}

function parseDoubleQuoted(quoted: string, lineNumber: number): string {
  let out = "";
  for (let idx = 1; idx < quoted.length - 1; idx += 1) {
    const ch = quoted[idx]!;
    if (ch === "\\") {
      const esc = quoted[idx + 1];
      idx += 1;
      if (esc === '"') out += '"';
      else if (esc === "\\") out += "\\";
      else if (esc === "/") out += "/";
      else if (esc === "n") out += "\n";
      else if (esc === "t") out += "\t";
      else if (esc === "r") out += "\r";
      else if (esc === "u") {
        const hex = quoted.slice(idx + 1, idx + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new Error(`Invalid unicode escape \\u${hex} on line ${lineNumber}`);
        }
        out += String.fromCharCode(Number.parseInt(hex, 16));
        idx += 4;
      } else {
        throw new Error(`Unsupported escape \\${esc ?? ""} on line ${lineNumber}`);
      }
    } else {
      out += ch;
    }
  }
  return out;
}

function parseSingleQuoted(quoted: string, _lineNumber: number): string {
  return quoted.slice(1, -1).replaceAll("''", "'");
}

function parsePlainScalar(token: string, lineNumber: number): YamlValue {
  if (/:(?:[ \t]|$)/.test(token)) {
    throw new Error(`Unquoted scalar containing ": " must be quoted on line ${lineNumber}`);
  }
  if (token === "true" || token === "True" || token === "TRUE") return true;
  if (token === "false" || token === "False" || token === "FALSE") return false;
  if (token === "null" || token === "Null" || token === "NULL" || token === "~") return null;
  if (NUMBER_RE.test(token)) {
    const parsed = Number(token);
    if (Number.isFinite(parsed)) return parsed;
  }
  return token;
}
