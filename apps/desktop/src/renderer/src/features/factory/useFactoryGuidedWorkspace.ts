import { factoryFirstWorkItem } from "./FactoryFirstWork";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type { FactoryDeliveryLoopSnapshot } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryFederationRepositoryPolicySummary } from "@pwragent/shared/factory-refinery";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import { formatLocalBranchRef } from "@pwragent/shared/git-branch-ref";
import {
  deriveFactoryAuthoritySummary,
  deriveFactoryDryRunPlan,
  deriveFactoryFleetHealthAndProblems,
  deriveFactoryLandingGates,
  deriveFactorySetupProgress,
  deriveFactorySetupReceipt,
  resolveFactoryRefineryDescriptor,
  selectFactoryBlockedCiItems,
  type FactoryAuthoritySummary,
  type FactoryDryRunPlan,
  type FactoryFleetHealth,
  type FactoryFleetRefineryStatus,
  type FactoryFleetWorkerInput,
  type FactoryHostRef,
  type FactoryItemAttempt,
  type FactoryLandingGate,
  type FactoryProblem,
  type FactoryReadHealth,
  type FactoryReadSourceStatus,
  type FactorySetupProgress,
  type FactorySetupReceipt,
  type FactorySetupStepId,
} from "@pwragent/shared/factory-guided-setup";
import { factoryLocalQueueItemId, type FactoryQueueItem } from "./factory-queue-model";
import type { FactoryProjectFleetEntry } from "./useFactoryFleetReads";
import {
  readFactorySetupLocalState,
  writeFactorySetupLocalState,
  type FactoryProjectSetupLocalState,
} from "./factory-guided-setup-storage";
import type { FactorySetupIntakeOption } from "./FactorySetupGuide";
import { isAtlassianConfigured } from "./FactoryAtlassianScope";

export interface UseFactoryGuidedWorkspaceInput {
  primaryProject?: FactoryProjectOption;
  localMachineLabel?: string;
  autopilotSnapshot?: FactoryAutopilotProjectSnapshot;
  deliveryLoopSnapshot?: FactoryDeliveryLoopSnapshot;
  federationPolicy?: FactoryFederationRepositoryPolicySummary;
  fleetEntry?: FactoryProjectFleetEntry;
  localItems: readonly FactoryLocalItem[];
  queueItems: readonly FactoryQueueItem[];
  readHealth: FactoryReadHealth;
  readHealthBySource: Readonly<Record<string, FactoryReadSourceStatus | undefined>>;
  attemptsByItem: Readonly<Record<string, readonly FactoryItemAttempt[] | undefined>>;
  prTiming?: "early" | "late";
  workflowRevision?: string;
  openPrAuthority?: import("@pwragent/shared/factory-workflow").FactoryOpenPrAuthority;
  trackingError?: string;
}

export interface UseFactoryGuidedWorkspaceResult {
  localHost: FactoryHostRef;
  setupProgress?: FactorySetupProgress;
  setupReceipt?: FactorySetupReceipt;
  setupIntakeSources: FactorySetupIntakeOption[];
  setupPlan?: FactoryDryRunPlan;
  setupGates: FactoryLandingGate[];
  setupAuthority?: FactoryAuthoritySummary;
  fleetHealth: FactoryFleetHealth;
  problems: FactoryProblem[];
  markPlanReviewed: (projectKey: string, computedAt: number) => void;
  dismissSetup: (projectKey: string) => void;
  reopenSetup: (projectKey: string) => void;
}

export function useFactoryGuidedWorkspace(
  input: UseFactoryGuidedWorkspaceInput,
): UseFactoryGuidedWorkspaceResult {
  const {
    primaryProject,
    localMachineLabel,
    autopilotSnapshot,
    deliveryLoopSnapshot,
    federationPolicy,
    fleetEntry,
    localItems,
    queueItems,
    readHealth,
    readHealthBySource,
    attemptsByItem,
    prTiming = "early",
    workflowRevision,
    openPrAuthority,
    trackingError,
  } = input;
  const localOnly = Boolean(primaryProject?.isGitRepository && !primaryProject.origin);

  const [setupStateByProject, setSetupStateByProject] = useState<
    Record<string, FactoryProjectSetupLocalState>
  >(() => readFactorySetupLocalState());
  const [clockNow, setClockNow] = useState<number>(() => Date.now());

  const localHost = useMemo<FactoryHostRef>(() => ({
    hostId: "local",
    label: localMachineLabel || "This Mac",
    local: true,
    online: true,
  }), [localMachineLabel]);

  const remoteOwner = useMemo<FactoryHostRef | undefined>(() => {
    if (!primaryProject?.remoteOnly) return undefined;
    const peerHost = federationPolicy?.hosts.find((h) => !h.isLocal && h.hasCheckout)
      ?? federationPolicy?.hosts.find((h) => !h.isLocal);
    if (peerHost) {
      return {
        hostId: peerHost.instanceId,
        label: peerHost.instanceLabel,
        local: false,
        online: peerHost.status === "connected",
      };
    }
    const projectPeer = primaryProject.peers?.[0];
    return {
      hostId: projectPeer?.instanceId ?? "remote",
      label: projectPeer?.instanceLabel ?? "Remote peer",
      local: false,
      online: Boolean(projectPeer),
    };
  }, [federationPolicy?.hosts, primaryProject?.peers, primaryProject?.remoteOnly]);

  const actingOwner = remoteOwner ?? localHost;

  const config = deliveryLoopSnapshot?.config;
  const planRevision = JSON.stringify([
    workflowRevision ?? prTiming, config?.workflowSavedAt, config?.worktreePoolSize,
    config?.enabledTrackers?.slice().sort(), config?.redMainEnabled, config?.linearTeamKey, config?.linearProjectId,
    config?.atlassianSite, config?.atlassianProjectKey, config?.atlassianJql,
  ]);
  const markPlanReviewed = useCallback((projectKey: string, computedAt: number) => {
    setSetupStateByProject(writeFactorySetupLocalState(projectKey, {
      planReviewedAt: Math.max(computedAt, Date.now()),
      planReviewedRevision: planRevision,
    }));
  }, [planRevision]);

  const dismissSetup = useCallback((projectKey: string) => {
    setSetupStateByProject(writeFactorySetupLocalState(projectKey, { dismissedAt: Date.now() }));
  }, []);

  const reopenSetup = useCallback((projectKey: string) => {
    setSetupStateByProject(writeFactorySetupLocalState(projectKey, { dismissedAt: undefined }));
  }, []);

  const setupIntakeSources = useMemo<FactorySetupIntakeOption[]>(() => {
    const enabledTrackers = deliveryLoopSnapshot?.config.enabledTrackers ?? ["local", "github"];
    const linearConnected = Boolean(deliveryLoopSnapshot?.linearConnected);
    const redMainOn = deliveryLoopSnapshot?.config.redMainEnabled !== false;
    const options: FactorySetupIntakeOption[] = [
      {
        id: "local",
        kind: "todo",
        label: "To-dos",
        detail: "Deferred to-dos from threads in this repo",
        connected: true,
        enabled: enabledTrackers.includes("local"),
      },
      {
        id: "github",
        kind: "github",
        label: "GitHub Issues",
        detail: primaryProject?.origin
          ? `${primaryProject.origin.owner}/${primaryProject.origin.repository}`
          : "Connected GitHub repository",
        connected: deliveryLoopSnapshot?.githubConnected ?? Boolean(primaryProject?.origin),
        enabled: enabledTrackers.includes("github"),
      },
      {
        id: "github-ci",
        kind: "github-ci",
        label: "Red main CI",
        detail: "Failed GitHub Actions runs on the default branch",
        connected: deliveryLoopSnapshot?.githubConnected ?? Boolean(primaryProject?.origin),
        enabled: enabledTrackers.includes("github") && redMainOn,
      },
      {
        id: "linear",
        kind: "linear",
        label: "Linear",
        detail: linearConnected
          ? `Team ${deliveryLoopSnapshot?.config.linearTeamKey || "connected"}`
          : "Connect Linear in Settings to pull ready issues",
        connected: linearConnected,
        enabled: linearConnected && enabledTrackers.includes("linear"),
      },
    ];
    // Jira is offered only on a machine with an Atlassian Rovo MCP connection.
    if (isAtlassianConfigured(deliveryLoopSnapshot)) {
      const { atlassianSite, atlassianProjectKey } = deliveryLoopSnapshot!.config;
      options.push({
        id: "atlassian",
        kind: "atlassian",
        label: "Jira",
        detail: atlassianSite && atlassianProjectKey
          ? `${atlassianProjectKey} on ${atlassianSite}`
          : "Choose a site and project",
        connected: true,
        enabled: enabledTrackers.includes("atlassian"),
      });
    }
    return options.filter((source) => (
      !localOnly || source.kind === "todo" || source.kind === "linear" || source.kind === "atlassian"
    ));
  }, [deliveryLoopSnapshot, localOnly, primaryProject?.origin]);

  const setupPlan = useMemo<FactoryDryRunPlan | undefined>(() => {
    if (!primaryProject) return undefined;
    return deriveFactoryDryRunPlan({
      projectKey: primaryProject.key,
      localOnly,
      snapshot: deliveryLoopSnapshot,
      ownerLabel: actingOwner.label,
      wipCap: deliveryLoopSnapshot?.config.caps.perTick.implement ?? 2,
      attemptsByItemKey: attemptsByItem,
      readHealthBySource,
      now: deliveryLoopSnapshot?.lastTick?.evaluatedAt ?? Date.now(),
    });
  }, [actingOwner.label, attemptsByItem, deliveryLoopSnapshot, localOnly, primaryProject, readHealthBySource]);

  const setupGates = useMemo<FactoryLandingGate[]>(() => {
    const refineryDesc = resolveFactoryRefineryDescriptor(federationPolicy, actingOwner);
    const isRepo = Boolean(autopilotSnapshot?.repoPolicyFound || autopilotSnapshot?.policy.source.found);
    return deriveFactoryLandingGates({
      requiredCheckCount: deliveryLoopSnapshot?.config.requiredChecks.length || undefined,
      managedReviewEnabled: (autopilotSnapshot?.policy.review.maxRounds ?? 3) > 0,
      requiredHumanApprovals: autopilotSnapshot?.policy.riskRouting?.allowGithubApprovedReady !== false ? 1 : 0,
      policySource: isRepo ? "factory-md" : "defaults",
      refinery: {
        enabled: refineryDesc.enabled,
        hostLabel: refineryDesc.hostLabel,
        online: refineryDesc.healthy,
      },
    });
  }, [actingOwner, autopilotSnapshot, deliveryLoopSnapshot?.config.requiredChecks.length, federationPolicy]);

  const setupAuthority = useMemo<FactoryAuthoritySummary | undefined>(() => {
    if (!primaryProject) return undefined;
    return deriveFactoryAuthoritySummary({
      projectKey: primaryProject.key,
      localHost,
      remoteOwner,
      autopilotMode: autopilotSnapshot?.policy.autopilot.mode ?? "off",
      openPrAuthority,
      deliveryLoop: deliveryLoopSnapshot
        ? {
          enrolled: deliveryLoopSnapshot.config.enrolled,
          live: deliveryLoopSnapshot.config.mode === "live",
          wipCap: deliveryLoopSnapshot.config.caps.stageWip?.implement ?? deliveryLoopSnapshot.config.caps.perTick.implement,
          lastEvaluatedAt: deliveryLoopSnapshot.lastTick?.evaluatedAt,
        }
        : undefined,
      federationPolicy,
      now: Date.now(),
    });
  }, [autopilotSnapshot?.policy.autopilot.mode, deliveryLoopSnapshot, federationPolicy, localHost, openPrAuthority, primaryProject, remoteOwner]);

  const setupProgress = useMemo<FactorySetupProgress | undefined>(() => {
    if (!primaryProject) return undefined;
    const localState = setupStateByProject[primaryProject.key];
    const repoSlug = primaryProject.origin
      ? `${primaryProject.origin.owner}/${primaryProject.origin.repository}`
      : primaryProject.label;
    const firstReadError = trackingError ?? fleetEntry?.error;
    const firstReadSucceeded = localOnly || Boolean(fleetEntry?.inventory);
    const enabledCount = setupIntakeSources.filter((s) => s.connected && s.enabled).length;
    const workflowSavedAt = config?.workflowSavedAt ?? localState?.workflowSavedAt;
    const workflowConfigured = workflowSavedAt !== undefined || Boolean(config?.enrolled || autopilotSnapshot?.repoPolicyFound);
    const dispatchCount = setupPlan?.rows.filter((r) => r.decision === "dispatch").length ?? 0;
    const mode = autopilotSnapshot?.policy.autopilot.mode ?? "off";
    const modeLabel = mode === "semi_auto" ? "Semi-auto" : mode === "observe" ? "Observe" : mode === "enforce" ? "Enforce" : "Off";
    const timingLabel = localOnly ? "Local delivery" : prTiming === "late" ? "PR Late" : "PR Early";

    return deriveFactorySetupProgress({
      projectKey: primaryProject.key,
      tracked: Boolean(primaryProject.tracked),
      firstReadSucceeded,
      firstReadError,
      trackSummary: primaryProject.remoteOnly
        ? `${repoSlug} · ${actingOwner.label}`
        : `${repoSlug} · main`,
      workflowConfigured,
      localOnly,
      authoritySaved: config?.authoritySaved,
      firstWorkStarted: Boolean(factoryFirstWorkItem(deliveryLoopSnapshot)),
      remoteOnly: primaryProject.remoteOnly,
      workflowSummary: `${timingLabel} · ${enabledCount} ${enabledCount === 1 ? "source" : "sources"}`,
      enabledIntakeCount: enabledCount,
      planComputedAt: setupPlan?.computedAt,
      workflowSavedAt,
      planReviewedAt: localState?.planReviewedRevision === planRevision ? localState.planReviewedAt : undefined,
      dryRunSummary: `${dispatchCount} would dispatch`,
      autopilotMode: mode,
      authoritySummary: `${modeLabel} · ${actingOwner.label}`,
      dismissedAt: localState?.dismissedAt,
      previousDoneCount: localState?.lastDoneCount,
    });
  }, [
    actingOwner.label,
    autopilotSnapshot?.policy.autopilot.mode,
    autopilotSnapshot?.repoPolicyFound,
    config?.enrolled,
    config?.authoritySaved,
    deliveryLoopSnapshot,
    config?.workflowSavedAt,
    fleetEntry?.error,
    fleetEntry?.inventory,
    localOnly,
    planRevision,
    prTiming,
    primaryProject,
    setupIntakeSources,
    setupPlan,
    setupStateByProject,
    trackingError,
  ]);

  // Persist lastDoneCount so regressions clear any prior setup dismissal (§3.4).
  useEffect(() => {
    if (!primaryProject || !setupProgress) return;
    const projectKey = primaryProject.key;
    const current = setupStateByProject[projectKey];
    const nextDone = setupProgress.doneCount;
    const regressed = current?.lastDoneCount !== undefined && nextDone < current.lastDoneCount;
    if (current?.lastDoneCount === nextDone && (!regressed || current?.dismissedAt === undefined)) {
      return;
    }
    setSetupStateByProject(
      writeFactorySetupLocalState(projectKey, {
        lastDoneCount: nextDone,
        ...(regressed ? { dismissedAt: undefined } : {}),
      }),
    );
  }, [primaryProject, setupProgress, setupStateByProject]);

  const setupReceipt = useMemo<FactorySetupReceipt | undefined>(() => {
    if (!primaryProject) return undefined;
    const repoSlug = primaryProject.origin
      ? `${primaryProject.origin.owner}/${primaryProject.origin.repository}`
      : primaryProject.label;
    const err = trackingError ?? fleetEntry?.error;
    const status: FactorySetupReceipt["status"] = err
      ? "failed"
      : localOnly || fleetEntry?.inventory
        ? "ok"
        : "reading";
    const openPrs = fleetEntry?.inventory?.pullRequests.length ?? 0;
    const projectPrePr = localItems.filter((item) => item.projectKey === primaryProject.key).length;
    const waitingOnYou = queueItems.filter(
      (item) => item.projectKey === primaryProject.key && (item.section === "ready" || item.section === "needs_you"),
    ).length;
    const isRepoPolicy = Boolean(autopilotSnapshot?.repoPolicyFound || autopilotSnapshot?.policy.source.found);
    const nextStepId: FactorySetupStepId = setupProgress?.steps.find((s) => s.state !== "done")?.id ?? "workflow";

    return deriveFactorySetupReceipt({
      projectKey: primaryProject.key,
      repo: repoSlug,
      status,
      firstReadAt: fleetEntry?.inventory?.authority.observedAt ?? Date.now(),
      checkoutPath: primaryProject.path || repoSlug,
      branch: localOnly ? formatLocalBranchRef(autopilotSnapshot?.policy.source.ref ?? "") || "main" : "main",
      owner: actingOwner,
      remote: Boolean(primaryProject.remoteOnly),
      localOnly,
      policySource: isRepoPolicy ? "factory-md" : "defaults",
      ...(localOnly ? { policySummaryText: "Local delivery, independent review, landing by you." } : {}),
      intake: setupIntakeSources.map((src) => ({
        id: src.id,
        label: src.label,
        state: src.connected ? "ready" : "missing",
        count: src.connected
          ? (setupPlan?.coverage.find((c) => c.sourceId === src.id)?.count ?? 0)
          : undefined,
        reason: src.connected ? undefined : "not connected",
      })),
      openPrs,
      prePrThreads: projectPrePr,
      waitingOnYou,
      nextStepId,
      ...(err
        ? {
          failure: {
            code: "read_failed",
            reason: `Factory couldn't read ${repoSlug}. ${err}`,
          },
          diagnostics: {
            code: "read_failed",
            lines: [`read_inventory project=${primaryProject.key} error=${err}`],
          },
        }
        : {}),
    });
  }, [
    actingOwner,
    autopilotSnapshot?.policy.source.found,
    autopilotSnapshot?.policy.source.ref,
    autopilotSnapshot?.repoPolicyFound,
    fleetEntry?.error,
    fleetEntry?.inventory,
    localOnly,
    localItems,
    primaryProject,
    queueItems,
    setupIntakeSources,
    setupPlan?.coverage,
    setupProgress?.steps,
    trackingError,
  ]);

  // Tick clock every 30s while any worker is active, any read source is failing,
  // or automation is watching a failed-CI PR so 5m/15m thresholds fire while idle.
  const hasTimeSensitiveHealth = useMemo(() => {
    if (localItems.some((item) => item.agentRunning || item.disposition.nextStep?.status === "running")) {
      return true;
    }
    if (readHealth.sources.some((src) => !src.ok)) {
      return true;
    }
    const automationActive = (
      autopilotSnapshot?.policy.autopilot.mode === "semi_auto"
      || autopilotSnapshot?.policy.autopilot.mode === "enforce"
      || deliveryLoopSnapshot?.config.mode === "live"
    );
    if (automationActive) {
      return queueItems.some((q) => Boolean(q.row.pr?.activity?.checks === "failed" && !q.row.pr?.localState?.agentRunning));
    }
    return false;
  }, [
    autopilotSnapshot?.policy.autopilot.mode,
    deliveryLoopSnapshot?.config.mode,
    localItems,
    queueItems,
    readHealth.sources,
  ]);

  useEffect(() => {
    if (!hasTimeSensitiveHealth) return undefined;
    setClockNow(Date.now());
    const timer = window.setInterval(() => {
      setClockNow(Date.now());
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [hasTimeSensitiveHealth]);

  // Single shared derivation of FleetHealth + Stuck problems (§7.2–7.4).
  const { fleetHealth, problems } = useMemo(() => {
    const now = Math.max(clockNow, Date.now());
    const workers: FactoryFleetWorkerInput[] = [];

    for (const item of localItems) {
      if (!item.agentRunning && item.disposition.nextStep?.status !== "running") continue;
      const isRemote = Boolean(item.peer);
      const host: FactoryHostRef = isRemote
        ? {
          hostId: item.peer!.instanceId,
          label: item.peer!.instanceLabel,
          local: false,
          online: !item.peer!.status || item.peer!.status === "connected",
        }
        : localHost;
      const canonicalLocalId = factoryLocalQueueItemId(item);
      workers.push({
        id: canonicalLocalId,
        itemTitle: item.title,
        itemRef: `Pre-PR · ${item.branch || "local"}`,
        step: item.disposition.nextStep?.step.label ?? "Running",
        host,
        lastProgressAt: item.lastActivityAt || now,
        subjectItemId: canonicalLocalId,
      });
    }

    const automationActive = (
      autopilotSnapshot?.policy.autopilot.mode === "semi_auto"
      || autopilotSnapshot?.policy.autopilot.mode === "enforce"
      || deliveryLoopSnapshot?.config.mode === "live"
    );
    const blockedItems = automationActive
      ? selectFactoryBlockedCiItems({
        primaryProjectKey: primaryProject?.key,
        primaryOwner: actingOwner,
        localHost,
        autopilotRunPrNumbers: (autopilotSnapshot?.runs ?? [])
          .map((r) => r.prNumber)
          .filter((n): n is number => typeof n === "number"),
        queueItems: queueItems.map((qItem) => ({
          id: qItem.id,
          projectKey: qItem.projectKey,
          section: qItem.section,
          hasOwningThread: qItem.hasOwningThread,
          prNumber: qItem.row.pr?.number,
          title: qItem.row.title,
          checksFailed: qItem.row.pr?.activity?.checks === "failed",
          agentRunning: Boolean(qItem.row.pr?.localState?.agentRunning),
          updatedAt: qItem.row.pr?.activity?.updatedAt,
        })),
        now,
      })
      : [];

    const refineryDesc = resolveFactoryRefineryDescriptor(federationPolicy, actingOwner);
    const refinery: FactoryFleetRefineryStatus = refineryDesc.enabled
      ? {
        state: refineryDesc.state,
        host: refineryDesc.owner,
        repoLabel: primaryProject?.label,
        epoch: refineryDesc.epoch,
        note: `${refineryDesc.mode === "pinned" ? "Pinned" : "Auto"} · epoch ${refineryDesc.epoch ?? 0} · ${refineryDesc.healthy ? "active" : "merges paused"}`,
      }
      : { state: "none" };

    return deriveFactoryFleetHealthAndProblems({
      workers,
      refinery,
      blockedItems,
      readHealth,
      now,
    });
  }, [
    actingOwner,
    autopilotSnapshot?.runs,
    autopilotSnapshot?.policy.autopilot.mode,
    clockNow,
    deliveryLoopSnapshot?.config.mode,
    federationPolicy,
    localHost,
    localItems,
    primaryProject?.key,
    primaryProject?.label,
    queueItems,
    readHealth,
  ]);

  return {
    localHost,
    setupProgress,
    setupReceipt,
    setupIntakeSources,
    setupPlan,
    setupGates,
    setupAuthority,
    fleetHealth,
    problems,
    markPlanReviewed,
    dismissSetup,
    reopenSetup,
  };
}
