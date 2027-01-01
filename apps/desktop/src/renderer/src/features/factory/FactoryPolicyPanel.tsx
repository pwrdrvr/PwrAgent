import { FactoryWarmWorktreePool } from "./FactoryWarmWorktreePool";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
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
import { isUntrustedExternalWorkItem } from "@pwragent/shared/factory-external-work";
import {
  deriveFactoryAuthoritySummary,
  deriveFactoryLandingGates,
  resolveFactoryRefineryDescriptor,
  type FactoryHostRef,
} from "@pwragent/shared/factory-guided-setup";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type {
  FactoryFederationRepositoryPolicySummary,
  FactoryRefineryMode,
  FactoryViewerSetPeerAutopilotModeRequest,
  FactoryViewerSetRefineryHostRequest,
} from "@pwragent/shared/factory-refinery";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  factoryOpenPrAuthority,
  FACTORY_OPEN_PR_AUTHORITY_LABELS,
  withProjectOpenPrAuthority,
  resolveEffectiveProjectWorkflow,
  resolveStepPromptText,
  type FactoryProjectSkill,
  type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import { Select, type SelectOption } from "../../components/Select";
import { nextRovingIndex } from "../../lib/roving-index";
import { OutpostHostPolicy, OutpostHostPolicyRead } from "../../components/OutpostHostPolicy";
import { canEditPeerMode, localModeControls, modeLabels, remoteModeOwner } from "./factory-mode-controls";
import { FactoryBudgetSummary } from "./FactoryBudgetSummary";
import { FactoryPrImportControl } from "./FactoryRemotePrs";
import type { DesktopApi } from "../../lib/desktop-api";
import { useFederationHealth } from "../../lib/useFederationHealth";
import { OUTPOST_HOST_POLICY_CAPABILITY } from "@pwragent/shared/contracts/federation";
import { FactoryWorkflowLibraryView, FactoryWorkflowSection } from "./FactoryWorkflowEditor";
import { FactoryAuthoritySummary, FactoryGateSummary } from "./FactoryAuthoritySummary";
import { FactoryVerifyEnvironment } from "./FactoryVerifyEnvironment";
import { FactoryOpenPrAuthorityField } from "./FactoryOpenPrAuthorityField";
import {
  PlacementIsolationSection,
  toPlacementHostUiOptions,
  type PlacementHostUiOption,
} from "./FactoryPlacementControls";

type AutopilotRung = NonNullable<FactoryLocalProjectPolicy["autopilotMode"]>;

// Enforce can only come from the repository. Show it in the effective mode readout.
const AUTOPILOT_RUNGS: readonly { mode: AutopilotRung; label: string; change: string }[] = [
  { mode: "off", label: "Off", change: "Factory reads PRs, checks and intake. It plans nothing." },
  { mode: "observe", label: "Observe", change: "Adds planning: agents propose fixes and reviews in the Observe ledger. Nothing is pushed." },
  { mode: "semi_auto", label: "Semi-auto", change: "Agents also fix CI, start reviews and push to their own branches. Merging stays with you." },
];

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
  if (policy.verify.commands?.length || policy.verify.environment || policy.verify.uiPaths?.length) {
    lines.push("verify:");
    if (policy.verify.environment) lines.push("  environment: " + JSON.stringify(policy.verify.environment));
    if (policy.verify.commands?.length) lines.push("  commands:", ...policy.verify.commands.map(command => "    - " + JSON.stringify(command)));
    if (policy.verify.uiPaths?.length) lines.push("  ui_paths:", ...policy.verify.uiPaths.map(file => "    - " + JSON.stringify(file)));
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
  policyReadPending?: boolean;
  busy?: boolean;
  ownerUnavailable?: string;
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
  onLaunchSetup?: () => void;
  initialSection?: "capacity" | "backend" | "mode";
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
  const policyWarningsLabelId = useId();
  const [showLedger, setShowLedger] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [activeNavSection, setActiveNavSection] = useState("mode");
  const initialSection = props.initialSection;
  useEffect(() => {
    if (!initialSection) return;
    setActiveNavSection(initialSection);
    document.getElementById(`factory-ap-sec-${initialSection}`)?.scrollIntoView?.({ block: "start" });
  }, [initialSection, selectedProject.key]);
  const modeDisabledReasonId = useId();
  const modeRungIdPrefix = useId();
  const authorityId = useId();
  const modeRungRefs = useRef<Partial<Record<AutopilotRung, HTMLButtonElement | null>>>({});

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
  const hasRepoPolicy = policySource === "repo" || Boolean(snapshot?.repoPolicyFound) || Boolean(snapshot?.policy.source.found);
  const isRemoteOnly = Boolean(selectedProject.remoteOnly);
  const controlsDisabled = Boolean(busy || hasRepoPolicy || isRemoteOnly);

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
          : "Only this pinned machine coordinates delivery and unowned PR triage.",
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
      label: "Disabled",
      description: "No host coordinates repository delivery or unowned PR triage.",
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
    label: localMachineLabel || "This machine",
    local: true,
    online: true,
  }), [localMachineLabel]);

  const remoteOwnerRef = useMemo(
    () => remoteModeOwner(selectedProject, federationPolicySummary)?.ref,
    [selectedProject, federationPolicySummary],
  );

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
        wipCap: deliveryLoopSnapshot.config.caps.stageWip?.implement ?? deliveryLoopSnapshot.config.caps.perTick.implement,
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
      policySource: hasRepoPolicy ? "factory-md" : "defaults",
      refinery: {
        enabled: refineryDesc.enabled,
        hostLabel: refineryDesc.hostLabel,
        online: refineryDesc.healthy,
      },
    });
  }, [allowGithubApproved, deliveryLoopSnapshot?.config.requiredChecks.length, federationPolicySummary, hasRepoPolicy, localHostRef, remoteOwnerRef, snapshot?.policy.review.maxRounds]);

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

  const placementRequirementSource = snapshot?.policy.sharedProjectIsolation
    ? "shared"
    : snapshot?.policy.repoPlacement?.requireOutpostForExternalPrs === true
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
        if (item.placementBlockedReason === "external_pr_requires_contained_outpost"
          || isUntrustedExternalWorkItem(item, deliveryLoopSnapshot?.config ?? {})) {
          waitingExternalCount += 1;
        }
      }
    }
    return { waitingCount, waitingExternalCount };
  }, [deliveryLoopSnapshot?.config, deliveryLoopSnapshot?.issues]);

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

  const modes = snapshot?.projectKey === selectedProject.key && !isRemoteOnly ? localModeControls(snapshot) : undefined;
  const checkedRung = modes?.saved;
  const modeDisabled = !modes || busy || Boolean(props.ownerUnavailable);
  const modeOptions = modes?.allowed ?? [];
  const repoMode = snapshot?.policy.autopilot.repoMode;
  const repoBudget = snapshot?.budget?.limits.find((limit) => limit.source === "repository");
  const assignment = workflowLibrary?.assignments[selectedProject.key];
  const late = assignment?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID;
  const live = late && assignment.automation?.mode === "live";
  const lateHeld = live && (checkedRung !== "semi_auto" || effectiveMode !== "semi_auto" || assignment.automation?.paused);
  const onModeKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (modeDisabled) return;
    const current = modeOptions.findIndex((mode) => mode === checkedRung);
    const next = nextRovingIndex(current, modeOptions.length, event.key, "both");
    const mode = next === undefined ? undefined : modeOptions[next];
    if (!mode) return;
    event.preventDefault();
    if (mode !== checkedRung) void applyPatch({ autopilotMode: mode });
    modeRungRefs.current[mode]?.focus();
  };
  // The grant table answers what each rung allows; take the operator there.
  const showAuthority = () => {
    const authority = document.getElementById(authorityId);
    authority?.scrollIntoView?.({ block: "start" });
    authority?.focus();
  };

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

      <div id={authorityId} tabIndex={-1}>
        <FactoryAuthoritySummary
          summary={authoritySummary}
          onAction={(actionId) => handleAuthorityAction(actionId)}
        />
      </div>

      {props.onLaunchSetup && !isRemoteOnly && (
        <button type="button" className="button button--secondary" onClick={props.onLaunchSetup}>
          PR Late setup
        </button>
      )}
      <FactoryGateSummary gates={landingGates} />

      <nav className="factory-ap-sectionnav" aria-label="Autopilot sections">
        {([
          ["mode", "Mode"],
          ["workflow", "Workflow"],
          ["verify", "Verify"],
          ["review", "Review"],
          ["intake", "Intake"],
          ["backend", "Backend"],
          ...(!isRemoteOnly ? [["capacity", "Capacity"]] as const : []),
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
            data-source={isRemoteOnly ? "remote" : hasRepoPolicy ? "repo" : "local"}
            data-testid="factory-policy-source"
          >
            {isRemoteOnly ? "Remote peer" : hasRepoPolicy ? "Repo .pwragent/FACTORY.md" : "Profile"}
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
            : isRemoteOnly ? "Choose a machine in Peers to change its mode." : "Applies to this project in your local profile."}
        </div>
      </div>

      <div id="factory-ap-sec-intake">
        <FactoryPrImportControl
          value={snapshot?.prImport ?? "linked"}
          disabled={Boolean(busy) || !snapshot}
          onChange={(prImport) => applyPatch({ prImport })}
        />
      </div>

      {hasRepoPolicy && !isRemoteOnly ? (
        <p className="factory-ap-override-note">
          {repoMode ? `FACTORY.md limits mode to ${modeLabels[repoMode]}.`
            : modes?.unknown ? "Repository mode could not be verified. Only lower settings are available."
              : "FACTORY.md sets no mode limit."}
        </p>
      ) : null}

      {snapshot?.policyWarnings.length ? (
        <div
          className="factory-ap-policy-warnings"
          role="group"
          aria-labelledby={policyWarningsLabelId}
          data-testid="factory-policy-warnings"
        >
          <span className="factory-ap-policy-warnings__label" id={policyWarningsLabelId}>
            Repository policy warnings
          </span>
          <ul>
            {snapshot.policyWarnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        </div>
      ) : null}

      <div id="factory-ap-sec-mode" className="factory-ap-field">
        <div className="factory-ap-field__head">
          <span className="factory-ap-field__label">Mode</span>
          <button type="button" className="factory-link-btn" onClick={showAuthority}>
            What Factory may do
          </button>
        </div>
        {isRemoteOnly ? (
          <div className="factory-ap-help">Remote checkout · {remoteOwnerRef?.label}. Each peer manages its own mode.</div>
        ) : (
          <div className="factory-ap-help" id={modeDisabledReasonId}>
            <div>Owner · {props.ownerUnavailable ?? localHostRef.label}</div>
            {repoBudget && snapshot ? (
              <div>Repository budget · ${repoBudget.usd} per day · Effective limit · ${snapshot.dailySpendCapUsd}</div>
            ) : null}
            <div>Effective mode · {modes && rawMode ? modeLabels[rawMode] : "Checking…"}</div>
            <div>Local profile · {snapshot?.localMode ? modeLabels[snapshot.localMode]
              : snapshot?.localMode === null ? "Not set" : snapshot ? "Unknown" : "Checking…"}</div>
            <div>PR Late · {!workflowLibrary ? "Unknown" : !late ? "Not assigned" : !live ? "Assigned · Observe only"
              : assignment.automation?.paused ? "Assigned · Live · Paused" : "Assigned · Live"}</div>
            {lateHeld ? <div>Automatic steps are held. PR Late still controls publication for enrolled branches.</div> : null}
            {props.ownerUnavailable ? <div>Change mode on the owning machine.</div> : null}
          </div>
        )}
        {!isRemoteOnly && <div
          className="factory-ap-rungs"
          role="radiogroup"
          aria-label="Autopilot mode"
          aria-disabled={modeDisabled || undefined}
          aria-describedby={modeDisabledReasonId}
          onKeyDown={onModeKeyDown}
        >
          {AUTOPILOT_RUNGS.map(({ mode, label, change }) => {
            const checked = checkedRung === mode;
            // aria-disabled, not disabled: a save sets busy, and a disabled
            // radio would drop the operator's focus mid-arrow.
            const locked = modeDisabled || !modeOptions.includes(mode);
            return (
              <button
                key={mode}
                ref={(element) => { modeRungRefs.current[mode] = element; }}
                type="button"
                role="radio"
                className="factory-ap-rung"
                aria-checked={checked}
                aria-describedby={`${modeRungIdPrefix}-${mode}`}
                aria-disabled={locked ? "true" : undefined}
                tabIndex={checked || ((!checkedRung || checkedRung === "enforce") && mode === "off") ? 0 : -1}
                onClick={() => {
                  if (!locked && mode !== checkedRung) void applyPatch({ autopilotMode: mode });
                }}
              >
                <span className="factory-ap-rung__label">{label}</span>
                <span id={`${modeRungIdPrefix}-${mode}`} className="factory-ap-rung__change" aria-hidden="true">
                  {change}
                </span>
              </button>
            );
          })}
        </div>}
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

      <FactoryVerifyEnvironment policy={snapshot?.projectKey === selectedProject.key ? snapshot.policy : undefined}
        pending={props.policyReadPending} />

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
          <FactoryBudgetSummary snapshot={snapshot} />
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
                Each machine runs Semi-auto for its own threads. Changing mode or stopping tracking here leaves peer automation unchanged.
              </div>
              <div className="factory-ap-federation-list">
                {peerPolicyHosts.map((host) => {
                  const hostDisabled = Boolean(
                    busy
                    || federationPolicyBusy
                    || !canEditPeerMode(host)
                    || !onSetPeerAutopilotMode,
                  );
                  const statusText = host.status !== "connected"
                    ? host.status
                    : !host.supportsRemotePolicy
                      ? "Update required"
                      : host.repoPolicyFound || host.policySource === "repo"
                        ? "Repo policy"
                        : !canEditPeerMode(host)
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
                      <div className="factory-ap-help">
                        Effective mode · {host.effectiveMode ? modeLabels[host.effectiveMode] : "Unknown"}
                        {" · "}Peer profile · {host.localMode === "off" ? "Off or unset" : host.localMode ? modeLabels[host.localMode] : "Unknown"}
                        {host.tracked === false ? " · Untracked" : null}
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
                        title={host.repoPolicyFound ? "Change mode on the owning machine when FACTORY.md is present." : undefined}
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
                            aria-checked={host.localMode === value}
                            disabled={hostDisabled}
                            onClick={() => {
                              if (value === host.localMode) return;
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
