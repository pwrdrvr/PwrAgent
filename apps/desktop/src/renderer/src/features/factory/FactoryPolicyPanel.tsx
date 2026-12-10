import { FactoryWarmWorktreePool } from "./FactoryWarmWorktreePool";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { MaterializeDirectoryLaunchpadResponse } from "@pwragent/shared/contracts/agent";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { formatGitBranchRef } from "@pwragent/shared/git-branch-ref";
import type {
  FactoryAutopilotProjectSnapshot,
  FactoryLocalProjectPolicy,
} from "@pwragent/shared/factory-autopilot";
import {
  DEFAULT_FACTORY_STAGE_WIP_CAPS,
  type FactoryDeliveryLoopCommand,
  type FactoryDeliveryLoopSnapshot,
  type FactoryDeliveryLoopStageWipCaps,
  type FactoryPlacementPolicy,
} from "@pwragent/shared/factory-delivery-loop";
import {
  deriveFactoryAuthoritySummary,
  deriveFactoryLandingGates,
  resolveFactoryRefineryDescriptor,
  type FactoryHostRef,
} from "@pwragent/shared/factory-guided-setup";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type {
  FactoryFederationRepositoryPolicySummary,
  FactoryPeerConfigurableAutopilotMode,
  FactoryRefineryMode,
  FactoryViewerSetPeerAutopilotModeRequest,
  FactoryViewerSetRefineryHostRequest,
} from "@pwragent/shared/factory-refinery";
import {
  factoryOpenPrAuthority,
  FACTORY_OPEN_PR_AUTHORITY_LABELS,
  withProjectOpenPrAuthority,
  resolveEffectiveProjectWorkflow,
  resolveStepPromptText,
  type FactoryProjectSkill,
  type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import {
  FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT,
  formatFactoryReviewPolicyYaml,
  resolveEffectiveReviewPolicy,
  type FactoryReviewPolicyConfig,
  type FactoryReviewTier1ProviderPreference,
} from "@pwragent/shared/factory-review-triage";
import { Select, type SelectOption } from "../../components/Select";
import { OutpostHostPolicy, OutpostHostPolicyRead } from "../../components/OutpostHostPolicy";
import { FactoryPrImportControl } from "./FactoryRemotePrs";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import { useFederationHealth } from "../../lib/useFederationHealth";
import { OUTPOST_HOST_POLICY_CAPABILITY } from "@pwragent/shared/contracts/federation";
import { openExternalUrl } from "../../lib/open-external-url";
import { formatRelativeTime } from "../navigation/thread-time";
import { useUnsavedSettingsChanges } from "../settings/UnsavedSettingsChanges";
import { useSettingsDraft } from "../settings/useSettingsDraft";
import { rememberFactoryPolicyHandoff } from "./factory-handoffs";
import { factoryTaskStarter } from "./factory-start-task";
import { FactoryWorkflowLibraryView, FactoryWorkflowSection } from "./FactoryWorkflowEditor";
import { FactoryAuthoritySummary, FactoryGateSummary } from "./FactoryAuthoritySummary";
import { FactoryOpenPrAuthorityField } from "./FactoryOpenPrAuthorityField";
import {
  PlacementIsolationSection,
  toPlacementHostUiOptions,
  type PlacementHostUiOption,
} from "./FactoryPlacementControls";
import { formatFactoryError } from "./prepare-for-merge";

const TIER1_PROVIDER_OPTIONS: readonly SelectOption<FactoryReviewTier1ProviderPreference>[] = [
  {
    value: "auto",
    label: "Auto (Local Clef -> TypeSafe Jev -> OpenAI)",
    description: "Uses the fastest available decision provider with automatic fallback.",
  },
  {
    value: "local_clef",
    label: "Local Clef",
    description: "On-device small model for low-latency hunk tagging and batch scoring.",
  },
  {
    value: "typesafe_jev",
    label: "TypeSafe Jev",
    description: "Hosted small-model decision endpoint for fast batch scoring.",
  },
  {
    value: "openai_decisions",
    label: "OpenAI Decisions",
    description: "Fast hosted OpenAI decision model for Tier-1 triage.",
  },
];

const LATER_ROUNDS_OPTIONS: readonly SelectOption<"new_diff" | "full_diff">[] = [
  {
    value: "new_diff",
    label: "Delta since last reviewed head (new_diff)",
    description: "Scopes re-reviews to lastReviewedHead..head when ancestor; falls back to full diff on rebase.",
  },
  {
    value: "full_diff",
    label: "Full PR diff every round (full_diff)",
    description: "Always runs Tier-1 triage against the complete pull request diff.",
  },
];

export function reviewPolicyPrPrompt(options: {
  projectLabel: string;
  defaultBranch: string;
  policyFound: boolean;
  reviewYaml: string;
}): string {
  const snippet = options.reviewYaml.trim();
  const editInstruction = options.policyFound
    ? [
      "Update the `review:` section in the YAML frontmatter of `.pwragent/FACTORY.md` to match this configuration, preserving all other frontmatter keys, comments, and Markdown instructions:",
      "```yaml",
      snippet,
      "```",
    ].join("\n")
    : [
      "Create `.pwragent/FACTORY.md` with this YAML frontmatter `review:` configuration:",
      "```markdown",
      "---",
      snippet,
      "---",
      "```",
    ].join("\n");
  return [
    `Open a small pull request targeting \`${options.defaultBranch}\` in ${options.projectLabel} to update Factory two-tier review triage policy. Leave the final merge to me.`,
    `Verify this isolated worktree is based on the latest \`${options.defaultBranch}\`. Create a dedicated branch (for example \`chore/factory-review-policy\`).`,
    editInstruction,
    "Keep the diff limited to `.pwragent/FACTORY.md`. Commit the change, push the branch, open a pull request targeting the default branch, and attach the PR to this thread with `attach_thread_pull_request`.",
    "Protected `always_human` paths continue to enforce full independent review regardless of Tier-1 thresholds.",
  ].join("\n\n");
}

function stepUnit(value: number, delta: number, min = 0.1, max = 0.95): number {
  const next = Math.round((value + delta) * 100) / 100;
  return Math.max(min, Math.min(max, next));
}

const SEMI_AUTO_SNIPPET = `---
autopilot:
  mode: semi_auto
  daily_spend_usd: 60
  max_concurrent_runs: 3
---
`;

export function semiAutoPolicyPrPrompt(options: {
  projectLabel: string;
  defaultBranch: string;
  policyFound: boolean;
  starterMarkdown?: string;
}): string {
  const snippet = (options.starterMarkdown ?? SEMI_AUTO_SNIPPET).trim();
  const editInstruction = options.policyFound
    ? `Update \`.pwragent/FACTORY.md\` YAML frontmatter to set \`mode: semi_auto\` under \`autopilot:\`, preserving existing frontmatter settings and Markdown instructions.`
    : [
      "Create `.pwragent/FACTORY.md` with this starter configuration:",
      "```markdown",
      snippet,
      "```",
    ].join("\n");
  return [
    `Open a small pull request targeting \`${options.defaultBranch}\` in ${options.projectLabel} to enable Factory semi-auto autopilot policy. Leave the final merge to me.`,
    `Verify this isolated worktree is based on the latest \`${options.defaultBranch}\`. Create a dedicated branch (for example \`chore/factory-semi-auto-policy\`).`,
    editInstruction,
    "Keep the diff limited to `.pwragent/FACTORY.md`. Commit the change, push the branch, open a pull request targeting the default branch, and attach the PR to this thread with `attach_thread_pull_request`.",
    "Run any lightweight repository validation checks if applicable, obtain independent managed review if required, and wait for CI using durable waits. Check `get_thread_status` (`prAutomation.reviewReadiness`) and `list_todos` before raising cards: if PwrAgent already raised an open `merge_pull_request` offer for the PR head, do not duplicate it. Otherwise, once ready, raise one `add_todo` with a stable key and `action.type=merge_pull_request` for the opened PR URL (omit unchecked items so the merge action is unblocked), or a keyed blocker to-do if you need my input — never merge automatically. Mention that fetching the default branch and refreshing Factory after merge activates `semi_auto`.",
  ].join("\n\n");
}

const AUTOPILOT_MODE_HELP: Record<"off" | "observe" | "semi_auto", string> = {
  off: "Factory only shows proof. Nothing runs without you.",
  observe: "Agents propose fixes and reviews in the Observe ledger. Nothing is pushed.",
  semi_auto: "Agents fix CI, start reviews and push to their own branches. Merging always stays with you.",
};

type ReviewPolicyPreset = "every" | "risky" | "github";

const REVIEW_POLICY_PRESET_OPTIONS: readonly SelectOption<ReviewPolicyPreset>[] = [
  { value: "every", label: "Managed review on every PR" },
  { value: "risky", label: "Managed review unless low-risk" },
  { value: "github", label: "GitHub approval only" },
];

function defaultBackendOptions(localMachineLabel?: string): SelectOption<string>[] {
  const host = localMachineLabel?.trim() || "this machine";
  return [
    { value: "codex", label: `Codex · ${host}` },
    { value: "claude", label: `Claude Code · ${host}` },
  ];
}

function inferReviewPolicyPreset(snapshot: FactoryAutopilotProjectSnapshot): ReviewPolicyPreset {
  if (snapshot.policy.review.maxRounds === 0) return "github";
  const routing = snapshot.policy.riskRouting;
  if (routing?.allowLowRiskFastPath === false) return "every";
  return "risky";
}

export function formatFactoryProjectMarkdownExport(
  snapshot: FactoryAutopilotProjectSnapshot,
  workflowContext?: {
    projectKey: string;
    library?: FactoryWorkflowLibrarySnapshot;
    localOnly?: boolean;
  },
): string {
  const { policy } = snapshot;
  const lines = [
    "---",
    "autopilot:",
    `  mode: ${policy.autopilot.mode}`,
    `  daily_spend_usd: ${policy.autopilot.dailySpendUsd}`,
    `  max_concurrent_runs: ${policy.autopilot.maxConcurrentRuns}`,
  ];
  if (policy.preferredBackend?.trim()) {
    lines.push(`  preferred_backend: ${JSON.stringify(policy.preferredBackend.trim())}`);
  }
  lines.push(
    "review:",
    `  max_rounds: ${policy.review.maxRounds}`,
  );
  if (policy.riskRouting) {
    lines.push(
      "risk_routing:",
      `  allow_low_risk_fast_path: ${policy.riskRouting.allowLowRiskFastPath !== false}`,
      `  allow_github_approved_ready: ${policy.riskRouting.allowGithubApprovedReady !== false}`,
    );
  }
  if (policy.intake.linearTeam) {
    lines.push("intake:", `  linear_team: ${JSON.stringify(policy.intake.linearTeam)}`);
  }
  if (policy.verify.commands?.length) {
    lines.push("verify:", "  commands:", ...policy.verify.commands.map((command) => `    - ${JSON.stringify(command)}`));
  }
  if (workflowContext?.library) {
    const resolved = resolveEffectiveProjectWorkflow(
      workflowContext.projectKey,
      workflowContext.library,
      policy.workflow,
      workflowContext.localOnly,
    );
    lines.push(
      "workflow:",
      `  name: ${JSON.stringify(resolved.workflowName)}`,
      "  steps:",
    );
    for (const step of resolved.steps) {
      lines.push(
        `    - id: ${JSON.stringify(step.id)}`,
        `      kind: ${JSON.stringify(step.kind)}`,
        `      label: ${JSON.stringify(step.label)}`,
        `      gate: ${JSON.stringify(step.kind === "open_pr" ? factoryOpenPrAuthority(step) : step.gate)}`,
      );
      if (step.badge?.trim()) lines.push(`      badge: ${JSON.stringify(step.badge.trim())}`);
      if (step.enabled === false) lines.push("      enabled: false");
      if (step.kind === "prompt") {
        if (step.when) lines.push(`      when: ${JSON.stringify(step.when)}`);
        const text = resolveStepPromptText(step, workflowContext.projectKey, workflowContext.library.snippets).text;
        lines.push(`      text: ${JSON.stringify(text)}`);
      }
      if (step.kind === "commit" && typeof step.autoCommitIdleMin === "number") {
        lines.push(`      auto_commit_idle_min: ${step.autoCommitIdleMin}`);
      }
      if (step.kind === "review") {
        if (step.resolveFindings !== undefined) lines.push(`      resolve_findings: ${step.resolveFindings}`);
        if (typeof step.fixRounds === "number") lines.push(`      fix_rounds: ${step.fixRounds}`);
      }
      if (step.kind === "open_pr" && step.draft !== undefined) {
        lines.push(`      draft: ${step.draft}`);
      }
    }
  }
  lines.push("---");
  if (policy.instructionsMarkdown?.trim()) {
    lines.push("", policy.instructionsMarkdown.trim());
  }
  return `${lines.join("\n")}\n`;
}

export function FactoryLocalAutopilotPanel(props: {
  projects: readonly FactoryProjectOption[];
  selectedProject: FactoryProjectOption;
  selectedPrNumber?: number;
  snapshot?: FactoryAutopilotProjectSnapshot;
  busy?: boolean;
  error?: string;
  localMachineLabel?: string;
  backendOptions?: readonly SelectOption<string>[];
  onSelectProject: (projectKey: string) => void;
  onUpdateLocalPolicy: (projectKey: string, patch: FactoryLocalProjectPolicy) => Promise<unknown> | void;
  onOpenBacklog: () => void;
  workflowLibrary?: FactoryWorkflowLibrarySnapshot;
  onSaveWorkflowLibrary?: (next: FactoryWorkflowLibrarySnapshot) => Promise<unknown> | void;
  projectSkills?: readonly FactoryProjectSkill[];
  configuredHarnesses?: readonly string[];
  federationPolicySummary?: FactoryFederationRepositoryPolicySummary;
  federationPolicyBusy?: boolean;
  desktopApi?: DesktopApi;
  deliveryLoopSnapshot?: FactoryDeliveryLoopSnapshot;
  onSetPeerAutopilotMode?: (request: FactoryViewerSetPeerAutopilotModeRequest) => Promise<unknown> | void;
  onSetRefineryHost?: (request: FactoryViewerSetRefineryHostRequest) => Promise<void> | void;
  onReconnectPeer?: (hostId: string) => void;
  onDeliveryLoopCommand?: (command: FactoryDeliveryLoopCommand) => Promise<unknown> | void;
}) {
  const {
    projects,
    selectedProject,
    selectedPrNumber,
    snapshot,
    busy,
    error,
    localMachineLabel,
    onSelectProject,
    onUpdateLocalPolicy,
    onOpenBacklog,
    workflowLibrary,
    onSaveWorkflowLibrary,
    projectSkills = [],
    configuredHarnesses = [],
    federationPolicySummary,
    federationPolicyBusy,
    deliveryLoopSnapshot,
    onSetPeerAutopilotMode,
    onSetRefineryHost,
    onReconnectPeer,
    onDeliveryLoopCommand,
  } = props;
  const projectSelectId = useId();
  const reviewPolicySelectId = useId();
  const backendSelectId = useId();
  const refinerySelectId = useId();
  const [showLedger, setShowLedger] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [activeNavSection, setActiveNavSection] = useState("mode");
  const modeDisabledReasonId = useId();

  const projectOptions = useMemo<SelectOption<string>[]>(
    () => projects.map((project) => ({ value: project.key, label: project.label })),
    [projects],
  );

  const backendOptions = useMemo<SelectOption<string>[]>(() => {
    const base = props.backendOptions && props.backendOptions.length > 0
      ? [...props.backendOptions]
      : defaultBackendOptions(localMachineLabel);
    const current = snapshot?.policy.preferredBackend;
    if (current && !base.some((option) => option.value === current)) {
      base.push({ value: current, label: current });
    }
    return base;
  }, [localMachineLabel, props.backendOptions, snapshot?.policy.preferredBackend]);

  const rawMode = snapshot?.policy.autopilot.mode;
  const effectiveMode: "off" | "observe" | "semi_auto" = rawMode === "observe"
    ? "observe"
    : rawMode === "semi_auto" || rawMode === "enforce"
      ? "semi_auto"
      : "off";
  const allowLowRisk = snapshot?.policy.riskRouting?.allowLowRiskFastPath !== false;
  const allowGithubApproved = snapshot?.policy.riskRouting?.allowGithubApprovedReady !== false;
  const autoContinueAfterMerge = snapshot?.policy.autopilot.autoContinueAfterMerge === true;
  const reviewPreset: ReviewPolicyPreset = snapshot ? inferReviewPolicyPreset(snapshot) : "risky";
  const preferredBackend = snapshot?.policy.preferredBackend || backendOptions[0]?.value || "codex";
  const policySource = snapshot?.policySource
    ?? snapshot?.policy.policySource
    ?? (snapshot?.repoPolicyFound || snapshot?.policy.source.found ? "repo" : "local");
  const isRepoOverride = policySource === "repo" || Boolean(snapshot?.repoPolicyFound) || Boolean(snapshot?.policy.source.found);
  const isRemoteOnly = Boolean(selectedProject.remoteOnly);
  const controlsDisabled = Boolean(busy || isRepoOverride || isRemoteOnly);

  const refinerySelectOptions = useMemo<SelectOption<string>[]>(() => {
    const opts: SelectOption<string>[] = [
      {
        value: "auto",
        label: "Auto-elect (singleton when all peers connected)",
        description: "Deterministically elects one always-on or lowest-ID eligible host when all peers with this repo are online.",
      },
    ];
    for (const host of federationPolicySummary?.hosts ?? []) {
      if (!host.hasCheckout && !host.isLocal) continue;
      if (host.isLocal && isRemoteOnly) continue;
      const suffix = host.isLocal
        ? "this machine"
        : host.status === "connected"
          ? "connected"
          : host.status;
      opts.push({
        value: `pin:${host.instanceId}`,
        label: `Pin to ${host.instanceLabel} (${suffix})`,
        description: host.isAlwaysOn
          ? "Always-on host — keeps Refinery active even when interactive machines sleep."
          : "Only this pinned machine executes autonomous merges and unowned-PR triage.",
      });
    }
    const pinnedId = federationPolicySummary?.assignment?.mode === "pinned"
      ? federationPolicySummary.assignment.hostInstanceId
      : undefined;
    if (pinnedId && !opts.some((opt) => opt.value === `pin:${pinnedId}`)) {
      const label = federationPolicySummary?.assignment?.hostLabel ?? pinnedId;
      opts.push({
        value: `pin:${pinnedId}`,
        label: `Pin to ${label} (offline)`,
      });
    }
    opts.push({
      value: "disabled",
      label: "Disabled (no autonomous merges)",
      description: "No host runs repo-level autonomous merges or unowned-PR triage.",
    });
    return opts;
  }, [federationPolicySummary, isRemoteOnly]);

  const currentRefinerySelectValue = useMemo(() => {
    const mode = federationPolicySummary?.assignment?.mode ?? federationPolicySummary?.authority.mode ?? "auto";
    if (mode === "disabled") return "disabled";
    if (mode === "pinned" && federationPolicySummary?.assignment?.hostInstanceId) {
      return `pin:${federationPolicySummary.assignment.hostInstanceId}`;
    }
    return "auto";
  }, [federationPolicySummary]);

  const peerPolicyHosts = useMemo(
    () => (federationPolicySummary?.hosts ?? []).filter(
      (host) => !host.isLocal && (host.hasCheckout || host.status !== "connected" || !host.supportsRemotePolicy),
    ),
    [federationPolicySummary],
  );
  const { health: federationHealth } = useFederationHealth({
    desktopApi: props.desktopApi,
    enabled: peerPolicyHosts.length > 0 && Boolean(props.desktopApi?.readOutpostHostPolicy),
  });
  const livePolicyPeers = useMemo(() => new Map(federationHealth?.peers.map(peer => [peer.id, peer])), [federationHealth]);
  const showFederationControls = Boolean(
    federationPolicySummary
    && (isRemoteOnly || peerPolicyHosts.length > 0 || (federationPolicySummary.hosts.length > 1)),
  );

  const localHostRef = useMemo<FactoryHostRef>(() => ({
    hostId: "local",
    label: localMachineLabel || "This Mac",
    local: true,
    online: true,
  }), [localMachineLabel]);

  const remoteOwnerRef = useMemo<FactoryHostRef | undefined>(() => {
    if (!isRemoteOnly) return undefined;
    const remoteHost = federationPolicySummary?.hosts.find((h) => !h.isLocal && h.hasCheckout)
      ?? federationPolicySummary?.hosts.find((h) => !h.isLocal);
    if (remoteHost) {
      return {
        hostId: remoteHost.instanceId,
        label: remoteHost.instanceLabel,
        local: false,
        online: remoteHost.status === "connected",
      };
    }
    const projectPeer = selectedProject.peers?.[0];
    return {
      hostId: projectPeer?.instanceId ?? "remote",
      label: projectPeer?.instanceLabel ?? "Remote peer",
      local: false,
      online: Boolean(projectPeer),
    };
  }, [federationPolicySummary?.hosts, isRemoteOnly, selectedProject.peers]);

  const openPrPolicy = useMemo(() => {
    if (isRemoteOnly || !selectedProject.origin || !workflowLibrary) return undefined;
    const profile = resolveEffectiveProjectWorkflow(selectedProject.key, workflowLibrary);
    const effective = resolveEffectiveProjectWorkflow(selectedProject.key, workflowLibrary, snapshot?.policy.workflow);
    return {
      profile: factoryOpenPrAuthority(profile.steps.find((step) => step.kind === "open_pr")),
      effective: factoryOpenPrAuthority(effective.steps.find((step) => step.kind === "open_pr")),
    };
  }, [isRemoteOnly, selectedProject, snapshot?.policy.workflow, workflowLibrary]);

  const authoritySummary = useMemo(() => deriveFactoryAuthoritySummary({
    projectKey: selectedProject.key,
    localHost: localHostRef,
    remoteOwner: remoteOwnerRef,
    autopilotMode: rawMode ?? "off",
    openPrAuthority: openPrPolicy?.effective,
    deliveryLoop: deliveryLoopSnapshot && deliveryLoopSnapshot.projectKey === selectedProject.key
      ? {
        enrolled: deliveryLoopSnapshot.config.enrolled,
        live: deliveryLoopSnapshot.config.mode === "live",
        wipCap: deliveryLoopSnapshot.config.caps.perTick.implement,
        lastEvaluatedAt: deliveryLoopSnapshot.lastTick?.evaluatedAt,
      }
      : undefined,
    federationPolicy: federationPolicySummary,
    now: Date.now(),
  }), [deliveryLoopSnapshot, federationPolicySummary, localHostRef, openPrPolicy?.effective, rawMode, remoteOwnerRef, selectedProject.key]);

  const landingGates = useMemo(() => {
    const refineryDesc = resolveFactoryRefineryDescriptor(federationPolicySummary, remoteOwnerRef ?? localHostRef);
    const managedReviewEnabled = (snapshot?.policy.review.maxRounds ?? 3) > 0;
    const requiredApprovals = allowGithubApproved ? 1 : 0;
    return deriveFactoryLandingGates({
      requiredCheckCount: deliveryLoopSnapshot?.config.requiredChecks.length || undefined,
      managedReviewEnabled,
      requiredHumanApprovals: requiredApprovals,
      policySource: isRepoOverride ? "factory-md" : "defaults",
      refinery: {
        enabled: refineryDesc.enabled,
        hostLabel: refineryDesc.hostLabel,
        online: refineryDesc.healthy,
      },
    });
  }, [allowGithubApproved, deliveryLoopSnapshot?.config.requiredChecks.length, federationPolicySummary, isRepoOverride, localHostRef, remoteOwnerRef, snapshot?.policy.review.maxRounds]);

  const handleAuthorityAction = (actionId: string) => {
    if (actionId === "review_plan") {
      onOpenBacklog();
    } else if (actionId === "reconnect_owner" && remoteOwnerRef) {
      onReconnectPeer?.(remoteOwnerRef.hostId);
    } else if (actionId === "move_refinery_local" && federationPolicySummary && onSetRefineryHost) {
      const localEntry = federationPolicySummary.hosts.find((h) => h.isLocal);
      if (localEntry) {
        void onSetRefineryHost({
          repositoryKey: federationPolicySummary.repositoryKey,
          mode: "pinned",
          hostInstanceId: localEntry.instanceId,
          hostLabel: localEntry.instanceLabel,
        });
      }
    }
  };

  const scrollToSection = (sectionId: string) => {
    setActiveNavSection(sectionId);
    const target = document.getElementById(`factory-ap-sec-${sectionId}`);
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const placementUiHosts = useMemo<PlacementHostUiOption[]>(() => {
    if (deliveryLoopSnapshot?.placementHosts && deliveryLoopSnapshot.placementHosts.length > 0) {
      return toPlacementHostUiOptions(deliveryLoopSnapshot.placementHosts);
    }
    if (federationPolicySummary?.hosts && federationPolicySummary.hosts.length > 0) {
      return federationPolicySummary.hosts.map((host) => {
        const isContained = Boolean(host.isContainedOutpost || (host.isOutpost && host.effectiveRole === "contained"));
        const online = host.isLocal || host.status === "connected";
        return {
          instanceId: host.instanceId,
          label: host.instanceLabel,
          kind: isContained ? "outpost" : host.isLocal ? "local" : "peer",
          state: online ? "online" : "offline",
          slotsFree: online ? 2 : 0,
          slotsTotal: 2,
        };
      });
    }
    return [];
  }, [deliveryLoopSnapshot?.placementHosts, federationPolicySummary?.hosts]);

  const effectivePlacementPolicy = useMemo<FactoryPlacementPolicy>(() => {
    const fromLoop = deliveryLoopSnapshot?.config.placement;
    const fromPolicy = snapshot?.policy.placement;
    const repoEnforced = snapshot?.policy.repoPlacement?.requireOutpostForExternalPrs === true;
    const hasLoopPin = fromLoop !== undefined && ("executionTarget" in fromLoop || "pinnedInstanceId" in fromLoop);
    const pinnedInstanceId = hasLoopPin ? fromLoop.pinnedInstanceId : fromPolicy?.pinnedInstanceId;
    const pinnedHostLabel = hasLoopPin ? fromLoop.pinnedHostLabel : fromPolicy?.pinnedHostLabel;
    return {
      executionTarget: fromLoop?.executionTarget ?? fromPolicy?.executionTarget ?? "any",
      ...(pinnedInstanceId ? { pinnedInstanceId } : {}),
      ...(pinnedHostLabel ? { pinnedHostLabel } : {}),
      requireOutpostForExternalPrs: repoEnforced || Boolean(
        fromLoop?.requireOutpostForExternalPrs ?? fromPolicy?.requireOutpostForExternalPrs,
      ),
    };
  }, [deliveryLoopSnapshot?.config.placement, snapshot?.policy.placement, snapshot?.policy.repoPlacement]);

  const placementRequirementSource: "profile" | "repo" =
    snapshot?.policy.repoPlacement?.requireOutpostForExternalPrs === true
      ? "repo"
      : "profile";

  const waitingOutpostStats = useMemo(() => {
    let waitingCount = 0;
    let waitingExternalCount = 0;
    for (const item of deliveryLoopSnapshot?.issues ?? []) {
      if (
        item.placementBlockedReason === "external_pr_requires_contained_outpost"
        || item.placementBlockedReason === "no_contained_outpost_available"
      ) {
        waitingCount += 1;
        if (item.placementBlockedReason === "external_pr_requires_contained_outpost" || item.isExternalContributor) {
          waitingExternalCount += 1;
        }
      }
    }
    return { waitingCount, waitingExternalCount };
  }, [deliveryLoopSnapshot?.issues]);

  const effectiveStageCaps = useMemo<FactoryDeliveryLoopStageWipCaps>(() => {
    const source = deliveryLoopSnapshot?.config.caps.stageWip
      ?? snapshot?.policy.autopilot.maxConcurrentByState;
    return {
      implement: source?.implement ?? DEFAULT_FACTORY_STAGE_WIP_CAPS.implement,
      fix: source?.fix ?? DEFAULT_FACTORY_STAGE_WIP_CAPS.fix,
      review: source?.review ?? DEFAULT_FACTORY_STAGE_WIP_CAPS.review,
      preflight: source?.preflight ?? DEFAULT_FACTORY_STAGE_WIP_CAPS.preflight,
      reservedReviewSlots: source?.reservedReviewSlots ?? DEFAULT_FACTORY_STAGE_WIP_CAPS.reservedReviewSlots,
      ...(source?.maxTotalConcurrent !== undefined
        ? { maxTotalConcurrent: source.maxTotalConcurrent }
        : DEFAULT_FACTORY_STAGE_WIP_CAPS.maxTotalConcurrent !== undefined
          ? { maxTotalConcurrent: DEFAULT_FACTORY_STAGE_WIP_CAPS.maxTotalConcurrent }
          : {}),
    };
  }, [deliveryLoopSnapshot?.config.caps.stageWip, snapshot?.policy.autopilot.maxConcurrentByState]);

  const stageCapCeilings = useMemo(() => ({
    implement: Math.max(8, effectiveStageCaps.implement),
    fix: Math.max(8, effectiveStageCaps.fix),
    review: Math.max(8, effectiveStageCaps.review),
    preflight: Math.max(4, effectiveStageCaps.preflight),
    reservedReviewSlots: Math.max(effectiveStageCaps.reservedReviewSlots, Math.min(4, effectiveStageCaps.review)),
    total: Math.max(
      16,
      effectiveStageCaps.maxTotalConcurrent ?? 0,
      effectiveStageCaps.implement
        + effectiveStageCaps.fix
        + effectiveStageCaps.review
        + effectiveStageCaps.preflight,
    ),
  }), [effectiveStageCaps]);

  const applyPatch = (patch: FactoryLocalProjectPolicy): Promise<unknown> | void =>
    onUpdateLocalPolicy(selectedProject.key, patch);

  if (libraryOpen && workflowLibrary && onSaveWorkflowLibrary) {
    return (
      <div className="factory-ap-local" data-testid="factory-workflow-library-wrap">
        {error ? <p className="factory-banner factory-ap-error" role="alert">{error}</p> : null}
        <FactoryWorkflowLibraryView
          project={selectedProject}
          projects={projects}
          library={workflowLibrary}
          skills={projectSkills}
          configuredHarnesses={configuredHarnesses}
          onSaveLibrary={async (next) => {
            await onSaveWorkflowLibrary(next);
          }}
          onBack={() => setLibraryOpen(false)}
        />
      </div>
    );
  }

  return (
    <div className="factory-ap-local" data-testid="factory-local-autopilot">
      {error ? <p className="factory-banner factory-ap-error" role="alert">{error}</p> : null}

      <FactoryAuthoritySummary
        summary={authoritySummary}
        onAction={(actionId) => handleAuthorityAction(actionId)}
      />

      <FactoryGateSummary gates={landingGates} />

      <nav className="factory-ap-sectionnav" aria-label="Autopilot sections">
        {([
          ["mode", "Mode"],
          ["workflow", "Workflow"],
          ["review", "Review"],
          ["intake", "Intake"],
          ["backend", "Backend"],
          ...(showFederationControls ? [["peers", "Peers"], ["refinery", "Refinery"]] as const : []),
          ["ledger", "Ledger"],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            aria-current={activeNavSection === id ? "true" : undefined}
            onClick={() => scrollToSection(id)}
          >
            {label}
          </button>
        ))}
      </nav>

      <div className="factory-ap-field">
        <div className="factory-ap-field__head">
          <label htmlFor={projectSelectId}>Project</label>
          <span
            className="factory-ap-source-pill"
            data-source={isRemoteOnly ? "remote" : isRepoOverride ? "repo" : "local"}
            data-testid="factory-policy-source"
          >
            {isRemoteOnly ? "Remote peer" : isRepoOverride ? "Repo .pwragent/FACTORY.md" : "Profile"}
          </span>
        </div>
        <Select
          id={projectSelectId}
          aria-label="Autopilot project"
          value={selectedProject.key}
          options={projectOptions}
          disabled={projectOptions.length <= 1}
          onChange={onSelectProject}
        />
        <div className="factory-ap-help">
          {selectedPrNumber !== undefined
            ? `Defaults to the selected PR’s project (#${selectedPrNumber}).`
            : "Applies to this project in your local profile."}
        </div>
      </div>

      <div id="factory-ap-sec-intake">
        <FactoryPrImportControl
          value={snapshot?.prImport ?? "linked"}
          disabled={Boolean(busy) || !snapshot}
          onChange={(prImport) => applyPatch({ prImport })}
        />
      </div>

      {isRepoOverride ? (
        <p className="factory-ap-override-note" role="status">
          {rawMode === "enforce"
            ? <>Repo policy sets <code>mode: enforce</code> in <code>.pwragent/FACTORY.md</code>. Edit that file in the repository to change these settings.</>
            : <>Team override in <code>.pwragent/FACTORY.md</code> takes precedence over local profile settings. Edit that file in the repository to change these controls.</>}
        </p>
      ) : null}

      <div id="factory-ap-sec-mode" className="factory-ap-field">
        <span className="factory-ap-field__label">Mode</span>
        <div
          className="factory-segmented factory-segmented--wide"
          role="radiogroup"
          aria-label="Autopilot mode"
          aria-disabled={isRemoteOnly ? "true" : undefined}
          aria-describedby={isRemoteOnly ? modeDisabledReasonId : undefined}
        >
          {([
            ["off", "Off"],
            ["observe", "Observe"],
            ["semi_auto", "Semi-auto"],
          ] as const).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={effectiveMode === value}
              disabled={controlsDisabled}
              onClick={() => applyPatch({ autopilotMode: value })}
            >
              {label}
            </button>
          ))}
        </div>
        <div id={modeDisabledReasonId} className="factory-ap-help">
          {isRemoteOnly
            ? `Disabled while owned by ${remoteOwnerRef?.label ?? "a remote peer"}. ${remoteOwnerRef?.online ? "Configure peer policy below." : "Changes apply on its next heartbeat."}`
            : rawMode === "enforce"
              ? "Enforce mode is active via .pwragent/FACTORY.md."
              : AUTOPILOT_MODE_HELP[effectiveMode]}
        </div>
      </div>

      {effectiveMode === "semi_auto" || autoContinueAfterMerge ? (
        <div className="factory-ap-toggle">
          <button
            type="button"
            className="factory-switch"
            role="switch"
            aria-checked={autoContinueAfterMerge}
            aria-label="Auto-continue multi-PR threads after merge"
            data-testid="factory-auto-continue-toggle"
            disabled={Boolean(busy)}
            onClick={() => applyPatch({ autoContinueAfterMerge: !autoContinueAfterMerge })}
          />
          <div>
            <div className="factory-ap-toggle__title">Auto-continue multi-PR threads after merge</div>
            <div className="factory-ap-help">
              Automatically send the next chunk to a thread (local or federated) when its PR merges and unchecked plan steps or a continuation loop remain.
            </div>
          </div>
        </div>
      ) : null}

      {workflowLibrary && onSaveWorkflowLibrary ? (
        <div id="factory-ap-sec-workflow">
          {openPrPolicy && (
            <div className="factory-ap-field">
              <span className="factory-ap-field__label">Open PR</span>
              <FactoryOpenPrAuthorityField value={openPrPolicy.profile} disabled={busy}
                onChange={(authority) => { void onSaveWorkflowLibrary(withProjectOpenPrAuthority(workflowLibrary, selectedProject.key, authority)); }} />
              {openPrPolicy.effective !== openPrPolicy.profile && <span className="factory-ap-help">
                Repo policy sets the effective authority to {FACTORY_OPEN_PR_AUTHORITY_LABELS[openPrPolicy.effective]}.
              </span>}
            </div>
          )}
          <FactoryWorkflowSection
            project={selectedProject}
            projects={projects}
            library={workflowLibrary}
            repoWorkflow={snapshot?.policy.workflow}
            skills={projectSkills}
            configuredHarnesses={configuredHarnesses}
            disabled={Boolean(busy)}
            onSaveLibrary={async (next) => {
              await onSaveWorkflowLibrary(next);
            }}
            onOpenLibrary={() => setLibraryOpen(true)}
          />
        </div>
      ) : null}

      <div id="factory-ap-sec-review" className="factory-ap-field">
        <label htmlFor={reviewPolicySelectId}>Review policy</label>
        <Select
          id={reviewPolicySelectId}
          aria-label="Review policy"
          value={reviewPreset}
          options={REVIEW_POLICY_PRESET_OPTIONS}
          disabled={controlsDisabled}
          onChange={(nextPreset) => {
            const positiveRounds = snapshot?.policy.review.maxRounds && snapshot.policy.review.maxRounds > 0
              ? snapshot.policy.review.maxRounds
              : 3;
            if (nextPreset === "every") {
              applyPatch({
                riskRouting: {
                  allowLowRiskFastPath: false,
                  allowGithubApprovedReady: allowGithubApproved,
                },
                reviewPolicy: { maxRounds: positiveRounds },
              });
            } else if (nextPreset === "github") {
              applyPatch({
                riskRouting: {
                  allowLowRiskFastPath: allowLowRisk,
                  allowGithubApprovedReady: true,
                },
                reviewPolicy: { maxRounds: 0 },
              });
            } else {
              applyPatch({
                riskRouting: {
                  allowLowRiskFastPath: true,
                  allowGithubApprovedReady: allowGithubApproved,
                },
                reviewPolicy: { maxRounds: positiveRounds },
              });
            }
          }}
        />
      </div>

      <div className="factory-ap-toggle">
        <button
          type="button"
          className="factory-switch"
          role="switch"
          aria-checked={allowLowRisk}
          aria-label="Low-risk fast path"
          disabled={controlsDisabled}
          onClick={() => applyPatch({
            riskRouting: {
              allowLowRiskFastPath: !allowLowRisk,
              allowGithubApprovedReady: allowGithubApproved,
            },
          })}
        />
        <div>
          <div className="factory-ap-toggle__title">Low-risk fast path</div>
          <div className="factory-ap-help">
            Docs- or tests-only PRs with green CI go straight to Ready to land.
          </div>
        </div>
      </div>

      <div className="factory-ap-toggle">
        <button
          type="button"
          className="factory-switch"
          role="switch"
          aria-checked={allowGithubApproved}
          aria-label="Allow GitHub approvals"
          disabled={controlsDisabled}
          onClick={() => applyPatch({
            riskRouting: {
              allowLowRiskFastPath: allowLowRisk,
              allowGithubApprovedReady: !allowGithubApproved,
            },
          })}
        />
        <div>
          <div className="factory-ap-toggle__title">Allow GitHub approvals</div>
          <div className="factory-ap-help">
            PRs approved on GitHub at the current head route directly to Ready to land.
          </div>
        </div>
      </div>

      <div id="factory-ap-sec-backend" className="factory-ap-field">
        <label htmlFor={backendSelectId}>Backend</label>
        <Select
          id={backendSelectId}
          aria-label="Backend"
          value={preferredBackend}
          options={backendOptions}
          disabled={controlsDisabled}
          onChange={(nextBackend) => applyPatch({ preferredBackend: nextBackend })}
        />
      </div>

      {!isRemoteOnly ? (
        <PlacementIsolationSection
          policy={effectivePlacementPolicy}
          hosts={placementUiHosts}
          requirementSource={placementRequirementSource}
          waitingCount={waitingOutpostStats.waitingCount}
          waitingExternalCount={waitingOutpostStats.waitingExternalCount}
          caps={effectiveStageCaps}
          ceilings={stageCapCeilings}
          disabled={Boolean(busy)}
          onUpdatePlacement={(nextPlacement) => {
            const runLoopUpdate = () => {
              if (onDeliveryLoopCommand && deliveryLoopSnapshot?.projectKey === selectedProject.key) {
                void onDeliveryLoopCommand({
                  action: "set_placement_policy",
                  projectKey: selectedProject.key,
                  placement: nextPlacement,
                });
              }
            };
            const patchResult = applyPatch({ placement: nextPlacement });
            if (patchResult && typeof patchResult.then === "function") {
              void patchResult.then(runLoopUpdate, runLoopUpdate);
            } else {
              runLoopUpdate();
            }
          }}
          onUpdateStageCaps={(nextCaps) => {
            const runLoopUpdate = () => {
              if (onDeliveryLoopCommand && deliveryLoopSnapshot?.projectKey === selectedProject.key) {
                void onDeliveryLoopCommand({
                  action: "update_caps",
                  projectKey: selectedProject.key,
                  caps: { stageWip: nextCaps },
                });
              }
            };
            const patchResult = applyPatch({ stageWipCaps: nextCaps });
            if (patchResult && typeof patchResult.then === "function") {
              void patchResult.then(runLoopUpdate, runLoopUpdate);
            } else {
              runLoopUpdate();
            }
          }}
          worktreePool={onDeliveryLoopCommand && deliveryLoopSnapshot?.projectKey === selectedProject.key && deliveryLoopSnapshot.worktreePool ? (
            <FactoryWarmWorktreePool
              key={selectedProject.key}
              size={deliveryLoopSnapshot.config.worktreePoolSize ?? 0}
              slots={deliveryLoopSnapshot.worktreePool?.slots ?? []}
              cleanupWarning={deliveryLoopSnapshot.worktreePool.cleanupWarning}
              busy={Boolean(busy)}
              repoDefault={deliveryLoopSnapshot.configSources?.worktreePoolSize === "repo"}
              onChange={(worktreePoolSize) => onDeliveryLoopCommand({
                action: "set_worktree_pool_size", projectKey: selectedProject.key, worktreePoolSize,
              })}
              onMeasure={() => onDeliveryLoopCommand({
                action: "snapshot", projectKey: selectedProject.key, inspectWorktreePool: true,
              })}
              onPurge={() => onDeliveryLoopCommand({
                action: "purge_worktree_pool", projectKey: selectedProject.key,
              })}
            />
          ) : undefined}
          onShowWaiting={onOpenBacklog}
        />
      ) : null}

      {effectiveMode !== "off" && snapshot ? (
        <div className="factory-ap-field">
          <span className="factory-ap-field__label">Daily budget</span>
          <div className="factory-ap-help factory-num">
            ${snapshot.dailySpendCapUsd.toFixed(0)} per day · Today ${snapshot.todaySpendUsd.toFixed(2)}
          </div>
        </div>
      ) : null}

      {showFederationControls && federationPolicySummary ? (
        <>
          {peerPolicyHosts.length > 0 ? (
            <div id="factory-ap-sec-peers" className="factory-ap-field" data-testid="factory-peer-semi-auto-section">
              <div className="factory-ap-field__head">
                <span className="factory-ap-field__label">Connected peers · Semi-auto</span>
              </div>
              <div className="factory-ap-help">
                Each machine runs Semi-auto only for its own locally owned threads.
              </div>
              <div className="factory-ap-federation-list">
                {peerPolicyHosts.map((host) => {
                  const hostMode: FactoryPeerConfigurableAutopilotMode =
                    host.effectiveMode === "observe"
                      ? "observe"
                      : host.effectiveMode === "semi_auto" || host.effectiveMode === "enforce"
                        ? "semi_auto"
                        : "off";
                  const hostDisabled = Boolean(
                    busy
                    || federationPolicyBusy
                    || host.repoPolicyFound
                    || !host.canTogglePolicy
                    || !onSetPeerAutopilotMode,
                  );
                  const statusText = host.status !== "connected"
                    ? host.status
                    : !host.supportsRemotePolicy
                      ? "Update required"
                      : host.repoPolicyFound
                        ? "Repo policy"
                        : !host.canTogglePolicy
                          ? "Read-only"
                          : "Connected";
                  const livePeer = livePolicyPeers.get(host.instanceId);
                  const connected = livePeer?.status === "connected";
                  const supportsHostPolicy = livePeer?.capabilities.includes(OUTPOST_HOST_POLICY_CAPABILITY) === true;
                  return (
                    <div
                      key={host.instanceId}
                      className="factory-ap-federation-row"
                      data-testid={`factory-peer-policy-${host.instanceId}`}
                    >
                      <div className="factory-ap-federation-row__head">
                        <span className="factory-ap-federation-row__host">{host.instanceLabel}</span>
                        <span className="factory-ap-federation-row__meta">{statusText}</span>
                      </div>
                      {livePeer && livePeer.status !== "revoked" && props.desktopApi?.readOutpostHostPolicy ? (
                        <OutpostHostPolicyRead instanceId={host.instanceId} connected={connected} supported={supportsHostPolicy}
                          connectedAt={livePeer.lastConnectedAt} role={livePeer.permissionRole}
                          viewerRole={federationHealth?.memberContainment?.effectiveRole} read={props.desktopApi.readOutpostHostPolicy}>
                          {({ policy, authorized, reportedAt }) => policy ? <OutpostHostPolicy label={host.instanceLabel} policy={policy}
                            connected={connected} supported={supportsHostPolicy} authorized={authorized} reportedAt={reportedAt} /> : null}
                        </OutpostHostPolicyRead>
                      ) : null}
                      <div
                        className="factory-segmented factory-segmented--wide"
                        role="radiogroup"
                        aria-label={`Autopilot mode on ${host.instanceLabel}`}
                        title={host.repoPolicyFound ? "Mode is governed by .pwragent/FACTORY.md on this machine." : undefined}
                      >
                        {([
                          ["off", "Off"],
                          ["observe", "Observe"],
                          ["semi_auto", "Semi-auto"],
                        ] as const).map(([value, label]) => (
                          <button
                            key={value}
                            type="button"
                            role="radio"
                            aria-checked={hostMode === value}
                            disabled={hostDisabled}
                            onClick={() => {
                              void onSetPeerAutopilotMode?.({
                                instanceId: host.instanceId,
                                repositoryKey: federationPolicySummary.repositoryKey,
                                mode: value,
                                ...(host.ownerProjectKey ? { ownerProjectKey: host.ownerProjectKey } : {}),
                              });
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div id="factory-ap-sec-refinery" className="factory-ap-field" data-testid="factory-refinery-section">
            <div className="factory-ap-field__head">
              <label htmlFor={refinerySelectId}>Singleton Refinery host</label>
              <span
                className="factory-ap-source-pill"
                data-role={federationPolicySummary.authority.role}
                data-testid="factory-refinery-role-pill"
              >
                {federationPolicySummary.authority.role === "primary"
                  ? "Primary"
                  : federationPolicySummary.authority.role === "disabled"
                    ? "Disabled"
                    : "Standby"}
                {federationPolicySummary.authority.epoch > 0
                  ? ` · epoch ${federationPolicySummary.authority.epoch}`
                  : ""}
              </span>
            </div>
            <Select
              id={refinerySelectId}
              aria-label="Singleton Refinery host"
              value={currentRefinerySelectValue}
              options={refinerySelectOptions}
              disabled={Boolean(busy || federationPolicyBusy || !onSetRefineryHost)}
              onChange={(nextValue) => {
                if (!onSetRefineryHost) return;
                if (nextValue === "auto" || nextValue === "disabled") {
                  void onSetRefineryHost({
                    repositoryKey: federationPolicySummary.repositoryKey,
                    mode: nextValue as FactoryRefineryMode,
                  });
                  return;
                }
                if (nextValue.startsWith("pin:")) {
                  const hostInstanceId = nextValue.slice("pin:".length);
                  const matchedHost = federationPolicySummary.hosts.find((host) => host.instanceId === hostInstanceId);
                  void onSetRefineryHost({
                    repositoryKey: federationPolicySummary.repositoryKey,
                    mode: "pinned",
                    hostInstanceId,
                    ...(matchedHost ? { hostLabel: matchedHost.instanceLabel } : {}),
                  });
                }
              }}
            />
            <div className="factory-ap-help" data-testid="factory-refinery-detail">
              {federationPolicySummary.authority.detail}
            </div>
          </div>
        </>
      ) : null}

      <div className="factory-ap-field">
        <span className="factory-ap-field__label">Delivery loop</span>
        <div className="factory-ap-help factory-ap-inline-action">
          <span>Intake sources (to-dos, GitHub Issues, red-main CI, Linear) and WIP live in</span>
          <button
            type="button"
            className="button button--ghost factory-btn--sm"
            onClick={onOpenBacklog}
          >
            Backlog
          </button>
        </div>
      </div>

      {snapshot ? (
        <div id="factory-ap-sec-ledger" className="factory-ap-ledger-wrap">
          <button
            type="button"
            className="button button--ghost factory-btn--sm"
            aria-expanded={showLedger}
            onClick={() => setShowLedger((open) => !open)}
          >
            {showLedger ? "Hide Observe ledger" : `Observe ledger (${snapshot.observeEntries.length})`}
          </button>
          {showLedger ? (
            <div className="factory-ap-ledger-body">
              <dl className="factory-kv">
                <dt>Window</dt><dd className="factory-num">{snapshot.observeSummary.windowDays} days</dd>
                <dt>Merged</dt><dd className="factory-num">{snapshot.observeSummary.mergedCount}</dd>
                <dt>Reverted</dt><dd className="factory-num">{snapshot.observeSummary.revertedCount}</dd>
              </dl>
              {snapshot.observeSummary.rows.length > 0 ? (
                <ul className="factory-gate-list">
                  {snapshot.observeSummary.rows.map((row) => (
                    <li key={row.step}>
                      <span>{row.label}</span>
                      <span className="factory-context factory-num">
                        {row.agreedPercent !== undefined ? `${row.agreedPercent}%` : row.wouldHaveSummary}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {snapshot.observeEntries.length === 0 ? (
                <p className="factory-ap-help">No observe ledger entries recorded yet.</p>
              ) : (
                <ul className="factory-gate-list">
                  {snapshot.observeEntries.slice(0, 12).map((entry) => (
                    <li key={entry.id}>
                      <span>
                        {entry.prNumber !== undefined ? <strong>#{entry.prNumber}</strong> : null}
                        {entry.prNumber !== undefined ? " · " : null}
                        {entry.wouldHaveAction}: {entry.wouldHaveDetail}
                      </span>
                      <span className="factory-context">
                        {entry.agreed === true ? "Agreed" : entry.agreed === false ? "Diverged" : "Pending"}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function FactoryPolicyPanel(props: {
  snapshot: FactoryAutopilotProjectSnapshot;
  origin?: { owner: string; repository: string };
  project?: FactoryProjectOption;
  api?: DesktopApi;
  embedded?: boolean;
  onSaveReviewPolicy?: (next: FactoryReviewPolicyConfig) => Promise<void> | void;
  onOpenDecisions?: () => void;
  onBack?: () => void;
}) {
  const { policy, policyWarnings, observeSummary, observeEntries } = props.snapshot;
  const projectKey = props.snapshot.projectKey;
  const [prevProjectKey, setPrevProjectKey] = useState(projectKey);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [createdThread, setCreatedThread] = useState<MaterializeDirectoryLaunchpadResponse>();
  const [sent, setSent] = useState(false);

  const savedReviewPolicy = useMemo<FactoryReviewPolicyConfig>(
    () => resolveEffectiveReviewPolicy(policy.review),
    [
      policy.review.maxRounds,
      policy.review.laterRounds,
      policy.review.twoTierEnabled,
      policy.review.maxAgentBatches,
      policy.review.threshold,
      policy.review.concernThreshold,
      policy.review.driftThreshold,
      policy.review.tier1Provider,
    ],
  );
  const reviewDraft = useSettingsDraft(savedReviewPolicy);
  const [reviewCopied, setReviewCopied] = useState(false);
  const [reviewSaving, setReviewSaving] = useState(false);
  const [reviewSavedMessage, setReviewSavedMessage] = useState("");
  const [reviewError, setReviewError] = useState("");
  const reviewSubmittingRef = useRef(false);
  const reviewCopyTimerRef = useRef<number | undefined>(undefined);
  const tier1SelectId = useId();
  const laterRoundsSelectId = useId();
  const twoTierSwitchId = useId();

  const submittingRef = useRef(false);
  const requestSeqRef = useRef(0);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const activeProjectKeyRef = useRef(projectKey);
  activeProjectKeyRef.current = projectKey;
  const mountedRef = useRef(true);
  useEffect(() => () => {
    mountedRef.current = false;
    window.clearTimeout(copyTimerRef.current);
    window.clearTimeout(reviewCopyTimerRef.current);
  }, []);

  if (prevProjectKey !== projectKey) {
    setPrevProjectKey(projectKey);
    setCopied(false);
    setBusy(false);
    setError("");
    setCreatedThread(undefined);
    setSent(false);
    setReviewCopied(false);
    setReviewSaving(false);
    setReviewSavedMessage("");
    setReviewError("");
    reviewDraft.discard();
    submittingRef.current = false;
    reviewSubmittingRef.current = false;
    requestSeqRef.current += 1;
    window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = undefined;
    window.clearTimeout(reviewCopyTimerRef.current);
    reviewCopyTimerRef.current = undefined;
  }

  const shortOid = policy.source.commitOid.slice(0, 7);
  const branch = policy.source.ref.replace(/^refs\/(?:remotes\/origin|heads)\//, "");
  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  const path = props.origin && `https://github.com/${encodeURIComponent(props.origin.owner)}/${encodeURIComponent(props.origin.repository)}`;
  const setupUrl = path && (policy.source.found
    ? `${path}/edit/${encodedBranch}/.pwragent/FACTORY.md`
    : `${path}/new/${encodedBranch}?${new URLSearchParams({
      filename: ".pwragent/FACTORY.md",
      value: SEMI_AUTO_SNIPPET,
    })}`);

  const canStartInApp = Boolean(
    props.project
    && props.api?.materializeDirectoryLaunchpad
    && props.api.getNavigationLaunchpadConfig,
  );
  const reviewYamlSnippet = useMemo(
    () => formatFactoryReviewPolicyYaml(reviewDraft.values),
    [reviewDraft.values],
  );
  const reviewGithubUrl = path && (policy.source.found
    ? `${path}/edit/${encodedBranch}/.pwragent/FACTORY.md`
    : `${path}/new/${encodedBranch}?${new URLSearchParams({
      filename: ".pwragent/FACTORY.md",
      value: `---\n${reviewYamlSnippet}\n---\n`,
    })}`);

  async function saveReviewPolicy(): Promise<boolean> {
    if (reviewSubmittingRef.current) return false;
    reviewSubmittingRef.current = true;
    const requestedProjectKey = projectKey;
    setReviewSaving(true);
    setReviewError("");
    setReviewSavedMessage("");
    try {
      const nextPolicy = resolveEffectiveReviewPolicy(reviewDraft.values);
      if (props.onSaveReviewPolicy) {
        await props.onSaveReviewPolicy(nextPolicy);
        if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
          reviewDraft.discard();
          setReviewSavedMessage("Saved review policy changes.");
        }
        return true;
      }
      if (canStartInApp && props.project && props.api) {
        const text = reviewPolicyPrPrompt({
          projectLabel: props.project.label,
          defaultBranch: branch,
          policyFound: policy.source.found,
          reviewYaml: formatFactoryReviewPolicyYaml(nextPolicy),
        });
        const start = await factoryTaskStarter(props.api, props.project);
        if (!mountedRef.current || activeProjectKeyRef.current !== requestedProjectKey) return false;
        const result = await start(text, true);
        const failure = result.turnStartFailure
          ?? result.codexEnvironmentStartupFailure
          ?? result.codexSkillProfilePersistenceFailure;
        if (failure) {
          void rememberFactoryPolicyHandoff(
            props.project.key,
            "Update .pwragent/FACTORY.md review policy",
            buildThreadUrl(result),
            "attention",
          );
          throw new Error(failure.message);
        }
        void rememberFactoryPolicyHandoff(
          props.project.key,
          "Update .pwragent/FACTORY.md review policy",
          buildThreadUrl(result),
          "new_worktree",
        );
        if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
          reviewDraft.discard();
          setReviewSavedMessage("Started review policy PR thread in an isolated worktree.");
        }
        return true;
      }
      await copyText(`${formatFactoryReviewPolicyYaml(nextPolicy)}\n`);
      if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
        reviewDraft.discard();
        setReviewSavedMessage("Copied review YAML block to commit to .pwragent/FACTORY.md.");
      }
      return true;
    } catch (cause) {
      if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
        setReviewError(formatFactoryError(cause, "Could not save review policy."));
      }
      return false;
    } finally {
      if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
        reviewSubmittingRef.current = false;
        setReviewSaving(false);
      }
    }
  }

  useUnsavedSettingsChanges(
    reviewDraft.dirty
      ? {
        label: "Review policy",
        save: saveReviewPolicy,
        discard: () => {
          reviewDraft.discard();
          setReviewError("");
          setReviewSavedMessage("");
        },
      }
      : undefined,
  );
  const showSemiAutoSetup = (policy.autopilot.mode === "off" || policy.autopilot.mode === "observe")
    && (canStartInApp || Boolean(setupUrl));
  const envFailure = Boolean(
    createdThread?.codexEnvironmentStartupFailure || createdThread?.codexSkillProfilePersistenceFailure,
  );
  const canRetryCreatedThread = Boolean(createdThread && !sent && !envFailure && props.api?.submitThreadReply);

  async function startPolicyPrInApp() {
    const project = props.project;
    const api = props.api;
    if (submittingRef.current || envFailure || !project || !api?.materializeDirectoryLaunchpad || !api.getNavigationLaunchpadConfig) return;
    submittingRef.current = true;
    const requestedProjectKey = projectKey;
    const seq = ++requestSeqRef.current;
    const isCurrent = () => mountedRef.current
      && activeProjectKeyRef.current === requestedProjectKey
      && requestSeqRef.current === seq;
    const handoffTitle = policy.source.found
      ? "Update .pwragent/FACTORY.md to semi_auto"
      : "Add .pwragent/FACTORY.md (semi_auto)";
    setBusy(true);
    setError("");
    try {
      const text = semiAutoPolicyPrPrompt({
        projectLabel: project.label,
        defaultBranch: branch,
        policyFound: policy.source.found,
      });
      let activeThread = createdThread;
      if (activeThread) {
        if (!api.submitThreadReply) throw new Error("Thread submission is unavailable.");
        await api.submitThreadReply({
          backend: activeThread.backend,
          threadId: activeThread.threadId,
          input: [{ type: "text", text }],
        });
      } else {
        const start = await factoryTaskStarter(api, project);
        if (!isCurrent()) return;
        const result = await start(text, true);
        activeThread = result;
        if (isCurrent()) setCreatedThread(result);
        const failure = result.turnStartFailure
          ?? result.codexEnvironmentStartupFailure
          ?? result.codexSkillProfilePersistenceFailure;
        if (failure) {
          void rememberFactoryPolicyHandoff(project.key, handoffTitle, buildThreadUrl(result), "attention");
          throw new Error(failure.message);
        }
      }
      void rememberFactoryPolicyHandoff(project.key, handoffTitle, buildThreadUrl(activeThread), "new_worktree");
      if (isCurrent()) setSent(true);
    } catch (cause) {
      if (isCurrent()) {
        setError(formatFactoryError(cause, "Could not start the semi-auto policy PR thread."));
      }
    } finally {
      if (isCurrent()) {
        submittingRef.current = false;
        setBusy(false);
      }
    }
  }

  return (
    <section
      className={props.embedded ? "factory-policy-panel factory-policy-panel--embedded" : "factory-policy-panel"}
      aria-label="Policy and observe ledger"
    >
      <div className="factory-policy-header">
        <div>
          {!props.embedded ? <h2>Autopilot policy &amp; observe ledger</h2> : null}
          <p className="factory-context">
            Read from default branch <code>{formatGitBranchRef(policy.source.ref)}</code> @ <code>{shortOid}</code>
            {policy.source.found ? " · .pwragent/FACTORY.md" : " · defaults (no .pwragent/FACTORY.md on default branch)"}
          </p>
        </div>
        {!props.embedded && props.onBack ? (
          <button className="button button--secondary" type="button" onClick={props.onBack}>
            Back to board
          </button>
        ) : null}
      </div>

      {policyWarnings.length ? (
        <div className="factory-policy-warnings" role="alert">
          <strong>Policy warnings</strong>
          <ul>
            {policyWarnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        </div>
      ) : null}

      <div className="factory-policy-grid">
        <article className="factory-policy-card" aria-label="Default branch policy">
          <h3>.pwragent/FACTORY.md</h3>
          <dl className="factory-revisions">
            <div><dt>Mode</dt><dd><code>{policy.autopilot.mode}</code></dd></div>
            <div><dt>Daily spend cap</dt><dd><code>${policy.autopilot.dailySpendUsd.toFixed(2)}</code></dd></div>
            <div><dt>Max concurrent</dt><dd><code>{policy.autopilot.maxConcurrentRuns}</code></dd></div>
            <div><dt>Review cap</dt><dd><code>{policy.review.maxRounds} rounds · {policy.review.laterRounds}</code></dd></div>
            <div>
              <dt>Two-tier triage</dt>
              <dd>
                <code>
                  {savedReviewPolicy.twoTierEnabled
                    ? `enabled · max ${savedReviewPolicy.maxAgentBatches} batches · ≥ ${savedReviewPolicy.threshold.toFixed(2)}`
                    : "disabled (full agent review)"}
                </code>
              </dd>
            </div>
            <div>
              <dt>Seats by risk</dt>
              <dd>
                <code>low={policy.seats.byBand.low}, medium={policy.seats.byBand.medium}, high={policy.seats.byBand.high}</code>
              </dd>
            </div>
            <div>
              <dt>Agent approval</dt>
              <dd><code>false</code> (fixed — agent approval never fills a human seat)</dd>
            </div>
          </dl>
          {showSemiAutoSetup ? (
            <div className="factory-policy-setup">
              <h4>Set up semi-auto</h4>
              <p className="factory-context">
                You can prepare pull requests manually in any mode. In <code>semi_auto</code>, Factory queues guided walkthroughs and tracks human approval seats within your daily spend cap — merges still wait for your explicit click.
              </p>
              <p className="factory-context">
                {canStartInApp
                  ? <>Start an isolated worktree PR to {policy.source.found ? "set" : "add"} <code>mode: semi_auto</code> in <code>.pwragent/FACTORY.md</code> targeting <code>{branch}</code>, or edit it directly on GitHub.</>
                  : <>Commit <code>mode: semi_auto</code> under <code>autopilot:</code> in <code>.pwragent/FACTORY.md</code> on <code>{branch}</code>, then fetch the default branch in this checkout and refresh Factory.</>}
              </p>
              <pre className="factory-policy-pre">{SEMI_AUTO_SNIPPET.trim()}</pre>
              <div className="factory-actions">
                {canStartInApp ? (
                  sent ? (
                    <span className="factory-card-pill" data-tone="success" role="status">
                      Started semi-auto policy PR thread in a worktree.
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="button button--primary"
                      disabled={busy || envFailure || (Boolean(createdThread) && !canRetryCreatedThread)}
                      onClick={() => void startPolicyPrInApp()}
                    >
                      {busy
                        ? "Starting worktree PR…"
                        : canRetryCreatedThread
                          ? "Retry starting turn"
                          : policy.source.found
                            ? "Update policy via worktree PR"
                            : "Start semi-auto PR in worktree"}
                    </button>
                  )
                ) : null}
                {createdThread && props.api?.openFactoryThread ? (
                  <button
                    type="button"
                    className={sent ? "button button--primary" : "button button--secondary"}
                    onClick={() => {
                      const requestedProjectKey = projectKey;
                      void props.api!.openFactoryThread!(buildThreadUrl(createdThread)).catch((cause: unknown) => {
                        if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
                          setError(formatFactoryError(cause, "Could not open policy PR thread."));
                        }
                      });
                    }}
                  >
                    Open PR thread
                  </button>
                ) : null}
                {sent && props.onOpenDecisions ? (
                  <button type="button" className="button button--secondary" onClick={props.onOpenDecisions}>
                    View Project to-dos
                  </button>
                ) : null}
                {setupUrl ? (
                  <button
                    type="button"
                    className={canStartInApp ? "button button--secondary" : "button button--primary"}
                    onClick={() => openExternalUrl(setupUrl)}
                  >
                    {policy.source.found ? "Edit policy on GitHub" : "Create semi-auto policy on GitHub"}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="button button--secondary"
                  onClick={() => {
                    const requestedProjectKey = projectKey;
                    void copyText(SEMI_AUTO_SNIPPET).then(() => {
                      if (!mountedRef.current || activeProjectKeyRef.current !== requestedProjectKey) return;
                      window.clearTimeout(copyTimerRef.current);
                      setCopied(true);
                      copyTimerRef.current = window.setTimeout(() => {
                        copyTimerRef.current = undefined;
                        if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
                          setCopied(false);
                        }
                      }, 1_500);
                    }).catch(() => {});
                  }}
                >
                  {copied ? "Copied FACTORY.md" : "Copy FACTORY.md"}
                </button>
              </div>
              {error ? <p role="alert" className="factory-warning">{error}</p> : null}
            </div>
          ) : null}
          <div className="factory-policy-subsection">
            <h4>Always-human paths</h4>
            <ul className="factory-sensitive">
              {policy.seats.alwaysHuman.map((pattern) => <li key={pattern}>{pattern}</li>)}
            </ul>
          </div>
          {policy.source.rawMarkdown ? (
            <details className="factory-revisions-fold">
              <summary>Raw FACTORY.md</summary>
              <pre className="factory-policy-pre">{policy.source.rawMarkdown}</pre>
            </details>
          ) : null}
        </article>

        <article className="factory-policy-card factory-review-policy-card" aria-label="Review policy">
          <div className="factory-review-policy-head">
            <div>
              <h3>Review policy</h3>
              <p className="factory-context">
                Configure <code>.pwragent/FACTORY.md</code> <code>review</code> two-tier cheap-first triage and commit-delta re-reviews.
              </p>
            </div>
            {reviewDraft.dirty ? (
              <span className="factory-review-policy-dirty" role="status">
                Unsaved edits
              </span>
            ) : null}
          </div>

          <div className="factory-review-policy-form">
            <div className="factory-review-policy-row">
              <div className="factory-review-policy-row__label">
                <label htmlFor={twoTierSwitchId}>Two-tier hunk triage</label>
                <span className="factory-review-policy-row__help">
                  Run fast Tier-1 hunk gating before dispatching Tier-2 coding-agent reviews.
                </span>
              </div>
              <div className="factory-review-policy-row__control">
                <button
                  id={twoTierSwitchId}
                  type="button"
                  role="switch"
                  aria-checked={reviewDraft.values.twoTierEnabled}
                  className="factory-review-policy-switch"
                  onClick={() => {
                    setReviewSavedMessage("");
                    reviewDraft.set("twoTierEnabled", !reviewDraft.values.twoTierEnabled);
                  }}
                >
                  <span className="factory-review-policy-switch__thumb" aria-hidden="true" />
                  <span>{reviewDraft.values.twoTierEnabled ? "Enabled" : "Disabled"}</span>
                </button>
              </div>
            </div>

            <div className="factory-review-policy-row">
              <div className="factory-review-policy-row__label">
                <label htmlFor={tier1SelectId}>Tier-1 provider</label>
                <span className="factory-review-policy-row__help">
                  Small model used for claim extraction, hunk tagging, and batch scoring.
                </span>
              </div>
              <div className="factory-review-policy-row__control factory-review-policy-select">
                <Select
                  id={tier1SelectId}
                  value={reviewDraft.values.tier1Provider}
                  options={TIER1_PROVIDER_OPTIONS}
                  onChange={(value) => {
                    setReviewSavedMessage("");
                    reviewDraft.set("tier1Provider", value);
                  }}
                />
              </div>
            </div>

            <div className="factory-review-policy-row">
              <div className="factory-review-policy-row__label">
                <label htmlFor={laterRoundsSelectId}>Re-review scope</label>
                <span className="factory-review-policy-row__help">
                  Force-pushes and rebases where the last reviewed head is not an ancestor always fall back to full diff.
                </span>
              </div>
              <div className="factory-review-policy-row__control factory-review-policy-select">
                <Select
                  id={laterRoundsSelectId}
                  value={reviewDraft.values.laterRounds}
                  options={LATER_ROUNDS_OPTIONS}
                  onChange={(value) => {
                    setReviewSavedMessage("");
                    reviewDraft.set("laterRounds", value);
                  }}
                />
              </div>
            </div>

            <div className="factory-review-policy-row">
              <div className="factory-review-policy-row__label">
                <span>Max Tier-2 agent batches</span>
                <span className="factory-review-policy-row__help">
                  Caps parallel deep-review turns per commit (1–{FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT}, max 3 findings per batch).
                </span>
              </div>
              <div className="factory-review-policy-row__control">
                <span className="factory-review-policy-stepper" role="group" aria-label="Max Tier-2 agent batches">
                  <button
                    type="button"
                    aria-label="Decrease max Tier-2 agent batches"
                    disabled={reviewDraft.values.maxAgentBatches <= 1}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set("maxAgentBatches", Math.max(1, reviewDraft.values.maxAgentBatches - 1));
                    }}
                  >
                    −
                  </button>
                  <span className="factory-num">{reviewDraft.values.maxAgentBatches}</span>
                  <button
                    type="button"
                    aria-label="Increase max Tier-2 agent batches"
                    disabled={reviewDraft.values.maxAgentBatches >= FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set(
                        "maxAgentBatches",
                        Math.min(FACTORY_REVIEW_MAX_AGENT_BATCHES_LIMIT, reviewDraft.values.maxAgentBatches + 1),
                      );
                    }}
                  >
                    +
                  </button>
                </span>
              </div>
            </div>

            <div className="factory-review-policy-row">
              <div className="factory-review-policy-row__label">
                <span>Flag threshold</span>
                <span className="factory-review-policy-row__help">
                  Minimum Tier-1 batch score (0.10–0.95) required to route a batch to Tier-2 agent review.
                </span>
              </div>
              <div className="factory-review-policy-row__control">
                <span className="factory-review-policy-stepper" role="group" aria-label="Flag threshold">
                  <button
                    type="button"
                    aria-label="Decrease flag threshold"
                    disabled={reviewDraft.values.threshold <= 0.1}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set("threshold", stepUnit(reviewDraft.values.threshold, -0.05));
                    }}
                  >
                    −
                  </button>
                  <span className="factory-num">{reviewDraft.values.threshold.toFixed(2)}</span>
                  <button
                    type="button"
                    aria-label="Increase flag threshold"
                    disabled={reviewDraft.values.threshold >= 0.95}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set("threshold", stepUnit(reviewDraft.values.threshold, 0.05));
                    }}
                  >
                    +
                  </button>
                </span>
              </div>
            </div>

            <div className="factory-review-policy-row">
              <div className="factory-review-policy-row__label">
                <span>Concern / drift thresholds</span>
                <span className="factory-review-policy-row__help">
                  Sub-score thresholds for technical concern and claim-to-diff drift.
                </span>
              </div>
              <div className="factory-review-policy-row__control factory-review-policy-pair">
                <span className="factory-review-policy-stepper" role="group" aria-label="Concern threshold">
                  <button
                    type="button"
                    aria-label="Decrease concern threshold"
                    disabled={reviewDraft.values.concernThreshold <= 0.1}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set("concernThreshold", stepUnit(reviewDraft.values.concernThreshold, -0.05));
                    }}
                  >
                    −
                  </button>
                  <span className="factory-num" title="Concern threshold">
                    {reviewDraft.values.concernThreshold.toFixed(2)}
                  </span>
                  <button
                    type="button"
                    aria-label="Increase concern threshold"
                    disabled={reviewDraft.values.concernThreshold >= 0.95}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set("concernThreshold", stepUnit(reviewDraft.values.concernThreshold, 0.05));
                    }}
                  >
                    +
                  </button>
                </span>
                <span className="factory-review-policy-stepper" role="group" aria-label="Drift threshold">
                  <button
                    type="button"
                    aria-label="Decrease drift threshold"
                    disabled={reviewDraft.values.driftThreshold <= 0.1}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set("driftThreshold", stepUnit(reviewDraft.values.driftThreshold, -0.05));
                    }}
                  >
                    −
                  </button>
                  <span className="factory-num" title="Drift threshold">
                    {reviewDraft.values.driftThreshold.toFixed(2)}
                  </span>
                  <button
                    type="button"
                    aria-label="Increase drift threshold"
                    disabled={reviewDraft.values.driftThreshold >= 0.95}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set("driftThreshold", stepUnit(reviewDraft.values.driftThreshold, 0.05));
                    }}
                  >
                    +
                  </button>
                </span>
              </div>
            </div>

            <div className="factory-review-policy-row">
              <div className="factory-review-policy-row__label">
                <span>Max review rounds</span>
                <span className="factory-review-policy-row__help">
                  Maximum automated review rounds per pull request (1–3).
                </span>
              </div>
              <div className="factory-review-policy-row__control">
                <span className="factory-review-policy-stepper" role="group" aria-label="Max review rounds">
                  <button
                    type="button"
                    aria-label="Decrease max review rounds"
                    disabled={reviewDraft.values.maxRounds <= 1}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set("maxRounds", Math.max(1, reviewDraft.values.maxRounds - 1));
                    }}
                  >
                    −
                  </button>
                  <span className="factory-num">{reviewDraft.values.maxRounds}</span>
                  <button
                    type="button"
                    aria-label="Increase max review rounds"
                    disabled={reviewDraft.values.maxRounds >= 3}
                    onClick={() => {
                      setReviewSavedMessage("");
                      reviewDraft.set("maxRounds", Math.min(3, reviewDraft.values.maxRounds + 1));
                    }}
                  >
                    +
                  </button>
                </span>
              </div>
            </div>
          </div>

          <p className="factory-context">
            Protected <code>always_human</code> paths always enforce full independent review and are never skipped at Tier 1.
          </p>

          <pre className="factory-policy-pre">{reviewYamlSnippet}</pre>

          <div className="factory-actions factory-review-policy-actions">
            <button
              type="button"
              className="button button--primary"
              disabled={!reviewDraft.dirty || reviewSaving}
              onClick={() => void saveReviewPolicy()}
            >
              {reviewSaving
                ? "Saving…"
                : props.onSaveReviewPolicy
                  ? "Save review policy"
                  : canStartInApp
                    ? "Save via worktree PR"
                    : "Save review YAML"}
            </button>
            <button
              type="button"
              className="button button--secondary"
              disabled={!reviewDraft.dirty || reviewSaving}
              onClick={() => {
                reviewDraft.discard();
                setReviewError("");
                setReviewSavedMessage("");
              }}
            >
              Discard
            </button>
            {reviewGithubUrl ? (
              <button
                type="button"
                className="button button--secondary"
                onClick={() => openExternalUrl(reviewGithubUrl)}
              >
                Edit on GitHub
              </button>
            ) : null}
            <button
              type="button"
              className="button button--secondary"
              onClick={() => {
                const requestedProjectKey = projectKey;
                void copyText(`${reviewYamlSnippet}\n`).then(() => {
                  if (!mountedRef.current || activeProjectKeyRef.current !== requestedProjectKey) return;
                  window.clearTimeout(reviewCopyTimerRef.current);
                  setReviewCopied(true);
                  reviewCopyTimerRef.current = window.setTimeout(() => {
                    reviewCopyTimerRef.current = undefined;
                    if (mountedRef.current && activeProjectKeyRef.current === requestedProjectKey) {
                      setReviewCopied(false);
                    }
                  }, 1_500);
                }).catch(() => {});
              }}
            >
              {reviewCopied ? "Copied review YAML" : "Copy review YAML"}
            </button>
          </div>
          {reviewSavedMessage ? (
            <p className="factory-context" role="status">{reviewSavedMessage}</p>
          ) : null}
          {reviewError ? (
            <p role="alert" className="factory-warning">{reviewError}</p>
          ) : null}
        </article>

        <article className="factory-policy-card" aria-label="Observe ledger">
          <h3>Observe ledger · last {observeSummary.windowDays} days</h3>
          <p className="factory-context">
            Every action Autopilot would have taken, compared against what people did.
          </p>
          <div className="factory-ledger-table-wrap">
            <table className="factory-ledger-table">
              <thead>
                <tr>
                  <th>Step</th>
                  <th>Would have</th>
                  <th>Person did</th>
                  <th>Agreed</th>
                </tr>
              </thead>
              <tbody>
                {observeSummary.rows.map((row) => (
                  <tr key={row.step}>
                    <td><strong>{row.label}</strong></td>
                    <td>{row.wouldHaveSummary}</td>
                    <td>{row.personDidSummary}</td>
                    <td>
                      <code>{row.agreedPercent === null ? "—" : `${row.agreedPercent}%`}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="factory-ledger-footer">
            <span>Merged: <strong>{observeSummary.mergedCount}</strong></span>
            <span>Reverted: <strong>{observeSummary.revertedCount}</strong></span>
            <span>Spend: <strong>${observeSummary.spendUsd.toFixed(2)}</strong> of ${observeSummary.capUsd.toFixed(0)}</span>
          </p>

          {observeEntries.length ? (
            <details className="factory-revisions-fold">
              <summary>Recent entries ({observeEntries.length})</summary>
              <ul className="factory-observe-list">
                {observeEntries.slice(0, 20).map((entry) => (
                  <li key={entry.id}>
                    <div className="factory-receipt-line">
                      <strong>{entry.wouldHaveAction}</strong>
                      <span className="factory-context">{formatRelativeTime(entry.createdAt)}</span>
                    </div>
                    <div className="factory-context">
                      {entry.prNumber ? `#${entry.prNumber} · ` : ""}
                      {entry.wouldHaveDetail}
                      {entry.personAction ? ` · Person: ${entry.personAction}` : ""}
                      {entry.agreed === true ? " · Agreed" : entry.agreed === false ? " · Disagreed" : ""}
                    </div>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </article>
      </div>
    </section>
  );
}
