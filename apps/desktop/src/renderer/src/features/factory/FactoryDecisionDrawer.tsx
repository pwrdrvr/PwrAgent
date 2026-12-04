import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRun, FactoryRunStep } from "@pwragent/shared/factory-autopilot";
import { canonicalRepositoryKeyFromPrUrl } from "@pwragent/shared/factory-federation";
import type {
  FactoryChangeSummary,
  FactoryEvidenceSnapshot,
  FactoryReceiptProjection,
} from "@pwragent/shared/factory-projection";
import type { FactoryWorkItem } from "@pwragent/shared/factory-work-item";
import {
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  HourglassIcon,
  InfoIcon,
  LightningIcon,
  PauseIcon,
  PlayIcon,
  PopoutIcon,
  PullRequestIcon,
  ReviewIcon,
  ThreadIcon,
  UserIcon,
} from "../../icons";
import { formatRelativeTime } from "../navigation/thread-time";
import { FactoryObservationTime } from "./FactoryObservationTime";
import { FactoryReviewTriageSection } from "./FactoryReviewTriageSection";
import {
  FactoryChip,
  FactoryHarnessLabel,
  FactoryHostBadge,
  formatFactoryHostLabel,
  FactoryScanner,
  FactoryStatusGlyph,
  FactoryTabs,
} from "./FactoryPrimitives";
import { FactoryTrackView } from "./FactoryTrackView";
import {
  factoryKanbanColumn,
  factoryTrack,
  RECEIPT_STATUS,
  revisionNotice,
  rollupPassedAtHead,
  trackingLabel,
  type FactoryRevision,
  type FactoryRow,
} from "./factory-board";
import {
  countFailingChecks,
  formatElapsedDuration,
  nextDrawerSnoozeExpiry,
  receiptGlyphStatus,
  resolveDrawerLandingGates,
  resolveDrawerMetrics,
  resolveDrawerRunBar,
  resolveDrawerThreads,
  resolveFactoryDrawerContext,
  resolveStepAttribution,
  sortCheckReceipts,
  type FactoryDrawerContextInfo,
  type FactoryDrawerLandingGate,
  type FactoryDrawerMetrics,
  type FactoryDrawerRunBarState,
  type FactoryDrawerTabId,
  type FactoryDrawerThreadItem,
} from "./factory-drawer-model";
import {
  factorySentStepIndex,
  onFactoryHandoffsChanged,
  readFactoryHandoffs,
  rememberFactoryHandoff,
} from "./factory-handoffs";
import { landingRisk, RISK_LABELS, type RiskBand } from "./factory-landing-risk";
import type { factoryTaskStarter } from "./factory-start-task";
import { FactoryDispatchAction } from "./FactoryDispatchAction";
import {
  backendCanStartReview,
  factoryPrActionPrompt,
  factoryPrNextAction,
  factoryRowPrGates,
  isFactoryPromptAction,
  type FactoryBackendReviewCatalogs,
  type FactoryPrActionKind,
  type FactoryPrNextAction,
  type FactoryPrState,
  type FactoryPrThreadState,
} from "./factory-pr-next-action";
import { factoryPrSummary } from "./factory-pr-summary";
import { FactoryPrChip } from "./FactoryPrChip";
import {
  factoryPrActionCopy,
  factoryThreadTargetUrl,
  formatFactoryError,
  parseFactoryThreadTarget,
  sendFactoryPrAction,
  type FactoryDispatchTarget,
  type StartFactoryReview,
  type SubmitPreparation,
} from "./prepare-for-merge";

const DRAWER_ID_PREFIX = "factory-drawer";

type PrepReceipt = { label: string; threadRef: string; error?: string };
type DrawerStep = { action: FactoryPrActionKind; label: string };

export function FactoryDecisionDrawer(props: {
  row: FactoryRow;
  evidence?: FactoryEvidenceSnapshot;
  /** The selected PR's changed files, read with its evidence. */
  change?: FactoryChangeSummary;
  expected?: FactoryRevision;
  checks?: string[];
  unavailable?: "missing" | "mismatch" | "revision_changed";
  observedAt?: number;
  trackedNumber?: number;
  busy: boolean;
  autopilotBusy?: boolean;
  online: boolean;
  canCompare: boolean;
  drawerRef: RefObject<HTMLElement | null>;
  titleRef: RefObject<HTMLHeadingElement | null>;
  onClose: () => void;
  onRefresh: (checks?: string[]) => void;
  onCompare: () => void;
  onPauseRun?: (runId: string) => void;
  onResumeRun?: (runId: string) => void;
  onTakeOverRun?: (runId: string) => void;
  onApproveCommit?: (runId: string, commitOid: string) => void;
  onApproveSpec?: (runId: string) => void;
  openThread: (reference: string) => Promise<void>;
  projectKey?: string;
  submitPreparation?: SubmitPreparation;
  /** PwrAgent's native review start, for a PR whose checks passed without a review. */
  startReview?: StartFactoryReview;
  /** Loaded backend capabilities per owning instance, shared with Prepare. */
  backendCatalogs?: FactoryBackendReviewCatalogs;
  taskStarter?: () => ReturnType<typeof factoryTaskStarter>;
}) {
  const { row, evidence, expected } = props;
  const run = row.run;
  const [activeTab, setActiveTab] = useState<FactoryDrawerTabId>("overview");
  const [copiedLink, setCopiedLink] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const openRequestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const [navigationError, setNavigationError] = useState("");
  const [prepFeedback, setPrepFeedback] = useState("");
  const [prepBusy, setPrepBusy] = useState(false);
  const [prepReceipt, setPrepReceipt] = useState<PrepReceipt>();
  // Persisted per PR and head, so closing and reopening the drawer never offers a step twice.
  const [handoffs, setHandoffs] = useState(readFactoryHandoffs);
  // What this drawer sent, until the persisted handoff lands (or when the head is unknown and nothing persists).
  const [sentHere, setSentHere] = useState<{ headOid?: string; action: FactoryPrActionKind }>();
  useEffect(() => onFactoryHandoffsChanged(() => setHandoffs(readFactoryHandoffs())), []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const revision = evidence?.revision ?? (row.branch
    ? { headOid: row.branch.headOid, baseOid: row.branch.baseOid }
    : run?.headOid ? { headOid: run.headOid, baseOid: run.baseOid ?? "" } : undefined);
  const stale = evidence && revisionNotice(evidence.revisionState);
  const moved = !!row.compared || (!!evidence && evidence.revisionState !== "current")
    || (!!expected && !!revision && (expected.headOid !== revision.headOid || expected.baseOid !== revision.baseOid));

  // Only wake the parent drawer on a snooze boundary; Elapsed ticks in its own leaf component.
  const [snoozeBoundaryNow, setSnoozeBoundaryNow] = useState(Date.now);
  const nextSnoozeExpiry = nextDrawerSnoozeExpiry(row, snoozeBoundaryNow);
  useEffect(() => {
    if (nextSnoozeExpiry === undefined) return;
    const delayMs = Math.max(50, Math.min(nextSnoozeExpiry - Date.now() + 50, 2_147_483_647));
    const timer = window.setTimeout(() => setSnoozeBoundaryNow(Date.now()), delayMs);
    return () => window.clearTimeout(timer);
  }, [nextSnoozeExpiry]);
  const threadClockNow = Math.max(snoozeBoundaryNow, props.observedAt ?? 0);

  const prThreads = row.pr?.localState?.threads ?? [];
  const { ownerThread, threads } = useMemo(
    () => resolveDrawerThreads(row, threadClockNow),
    [row, threadClockNow],
  );
  const threadsByRef = useMemo(
    () => new Map(threads.map((entry) => [entry.threadRef, entry])),
    [threads],
  );

  const uniquePrRefs = useMemo(() => new Set(prThreads.map((candidate) => candidate.threadRef)), [prThreads]);
  const candidateRef = row.linkedThread?.threadRef ?? (uniquePrRefs.size === 1 ? prThreads[0]?.threadRef : undefined);
  const candidateThread = candidateRef ? threadsByRef.get(candidateRef) : undefined;
  const candidateOffline = candidateThread?.offline ?? false;
  const candidateTarget = candidateOffline ? undefined : parseFactoryThreadTarget(candidateRef);
  const createdTarget = parseFactoryThreadTarget(prepReceipt?.threadRef);
  const effectiveTarget = candidateTarget ?? createdTarget;
  // Already formatted: a raw instance id reads as "Peer", never as a UUID.
  const effectiveHostLabel = candidateThread?.hostLabel;
  const currentHeadOid = revision?.headOid ?? row.pr?.revision?.headOid;
  // Never offer a duplicate local worktree when any local or federated peer owns a thread.
  const canCreateWorktree = Boolean(
    row.pr?.lifecycle === "open" && row.pr.firstParty && !candidateRef && !createdTarget
    && prThreads.length === 0 && props.taskStarter,
  );
  // Where the drawer's step goes, so its effect line can say so.
  const remoteHost = effectiveTarget?.federationTarget?.scope === "remote"
    ? (effectiveHostLabel ?? formatFactoryHostLabel({ instanceId: effectiveTarget.federationTarget.instanceId }))
    : undefined;
  const dispatchTarget: FactoryDispatchTarget | undefined = effectiveTarget
    ? { kind: "thread", ...(remoteHost ? { hostLabel: remoteHost } : {}) }
    : canCreateWorktree ? { kind: "new_thread" } : undefined;
  const threadState: FactoryPrThreadState = candidateOffline
    ? { kind: "attached", turnRunning: false, offline: true, hostLabel: effectiveHostLabel, canMessage: false, canStartReview: false }
    : effectiveTarget
      ? {
        kind: "attached",
        turnRunning: Boolean(candidateThread?.running),
        offline: false,
        ...(remoteHost ? { hostLabel: remoteHost } : {}),
        canMessage: Boolean(props.submitPreparation),
        canStartReview: Boolean(props.startReview)
          && backendCanStartReview(effectiveTarget, props.backendCatalogs),
      }
      : prThreads.length > 0
        // Several threads own the PR and none is linked: act from the chosen thread.
        ? {
          kind: "attached",
          turnRunning: prThreads.some((entry) => entry.running),
          offline: false,
          canMessage: false,
          canStartReview: false,
          ownerAmbiguous: true,
        }
        : { kind: "none", canStartThread: canCreateWorktree };
  // Keyed by the PR's own head, the same one the step's message and label name.
  const gates = factoryRowPrGates(row, evidence);
  const sentStep = useMemo(() => factorySentStepIndex(handoffs), [handoffs]);
  const sentForHead = (row.pr ? sentStep(row.pr.url, gates.headOid) : undefined)
    ?? (sentHere && sentHere.headOid === gates.headOid ? sentHere.action : undefined);
  const prState: FactoryPrState = { ...gates, thread: threadState, ...(sentForHead ? { sentForHead } : {}) };
  // A new thread whose first turn failed gets the same message again, not the next step for an attached PR.
  const retryCreatedThread = Boolean(prepReceipt?.error && createdTarget && !candidateTarget && props.submitPreparation);
  const nextAction: FactoryPrNextAction | undefined = row.pr && props.unavailable !== "missing"
    ? retryCreatedThread
      ? { type: "dispatch", action: "start_thread", label: "Retry in its thread" }
      : factoryPrNextAction(prState)
    : undefined;
  // A message already sent for this head can go again, but only with a note the operator typed.
  const unsent = nextAction?.type === "status" && nextAction.status === "sent" && sentForHead
    && sentForHead !== "start_review" && sentForHead !== "start_thread" && effectiveTarget && props.submitPreparation
    ? factoryPrNextAction({ ...prState, sentForHead: undefined })
    : undefined;
  const resendStep: DrawerStep | undefined = unsent?.type === "dispatch" && unsent.action === sentForHead
    ? { action: unsent.action, label: `Send again with note · ${unsent.label}` }
    : undefined;

  const rowWithEvidence = useMemo(() => ({ ...row, evidence: evidence ?? row.evidence }), [row, evidence]);
  const kanbanColumn = factoryKanbanColumn(rowWithEvidence);
  const isReadyToLand = kanbanColumn === "Ready to land";
  const contextInfo = useMemo(() => resolveFactoryDrawerContext(row), [row]);
  const prSummary = useMemo(() => (row.pr ? factoryPrSummary(row.pr, evidence) : undefined), [row.pr, evidence]);
  const runBar = useMemo(() => resolveDrawerRunBar(run), [run]);
  const failingCount = useMemo(() => countFailingChecks(evidence, row), [evidence, row]);
  const metrics = useMemo(
    () => resolveDrawerMetrics({ row, evidence, observedAt: props.observedAt, ownerThread, threadsByRef, now: threadClockNow }),
    [row, evidence, props.observedAt, ownerThread, threadsByRef, threadClockNow],
  );
  const landingGates = useMemo(
    () => resolveDrawerLandingGates({ row, evidence }),
    [row, evidence],
  );

  const prStateChip = row.pr
    ? row.pr.lifecycle === "merged"
      ? { label: "Merged", tone: "quiet" as const }
      : row.pr.lifecycle === "closed"
        ? { label: "Closed", tone: "quiet" as const }
        : row.pr.draft
          ? { label: "Draft", tone: "quiet" as const }
          : { label: "Open", tone: "success" as const }
    : { label: row.branch ? "Local branch" : "Run", tone: "quiet" as const };

  async function dispatchNextAction(step: DrawerStep | undefined) {
    if (!row.pr || prepBusy || !step) return;
    const action = step.action;
    const pr = row.pr;
    const feedback = isFactoryPromptAction(action) ? prepFeedback : "";
    const hasFeedback = Boolean(feedback.trim());
    const headOid = prState.headOid;
    const headMeta = headOid ? { headOid, action } : {};
    setPrepBusy(true);
    setNavigationError("");
    try {
      const repositoryKey = canonicalRepositoryKeyFromPrUrl(pr.url);
      if (action === "start_thread" && !retryCreatedThread) {
        if (!props.taskStarter) throw new Error("Factory cannot start a thread for this project.");
        const start = await props.taskStarter();
        const result = await start(factoryPrActionPrompt("start_thread", pr.url, prState, feedback), true);
        const problem = result.turnStartFailure?.message ?? result.codexEnvironmentStartupFailure?.message
          ?? result.codexSkillProfilePersistenceFailure?.message;
        const threadRef = buildThreadUrl(result);
        // A turn that never started has not been sent, so the step stays on offer as a retry.
        if (!problem) setSentHere({ headOid, action });
        await rememberFactoryHandoff(props.projectKey, pr, threadRef, {
          delivery: problem ? "attention" : "new_worktree",
          hasFeedback,
          ...(problem ? {} : headMeta),
        });
        setPrepReceipt({
          label: problem ? "Thread needs attention" : "Started in new worktree",
          threadRef,
          error: problem ? formatFactoryError(problem, problem) : undefined,
        });
        if (!problem) setPrepFeedback("");
        return;
      }
      const target = action === "start_thread" ? createdTarget : effectiveTarget;
      if (!target) throw new Error("Choose an owning thread to send this step.");
      const receipt = action === "start_thread"
        ? await props.submitPreparation!({
          ...target,
          input: [{ type: "text", text: factoryPrActionPrompt("start_thread", pr.url, prState, feedback) }],
        }).then((response) => ({ queued: response.queueStatus !== "started" }))
        : await sendFactoryPrAction({
          action,
          target,
          prUrl: pr.url,
          state: prState,
          feedback,
          submit: props.submitPreparation,
          startReview: props.startReview,
        });
      const threadRef = factoryThreadTargetUrl(target);
      const remoteInstanceId = target.federationTarget?.scope === "remote"
        ? target.federationTarget.instanceId
        : undefined;
      setSentHere({ headOid, action });
      await rememberFactoryHandoff(props.projectKey ?? (repositoryKey ? `repo:${repositoryKey}` : undefined), pr, threadRef, {
        delivery: receipt.queued ? "queued" : "started",
        hasFeedback,
        ...headMeta,
      });
      const hostSuffix = remoteInstanceId && effectiveHostLabel ? ` on ${effectiveHostLabel}` : "";
      setPrepReceipt({
        label: action === "start_review"
          ? `Review started${hostSuffix}`
          : receipt.queued ? `Queued in thread${hostSuffix}` : `Started in thread${hostSuffix}`,
        threadRef,
      });
      setPrepFeedback("");
    } catch (cause) {
      setNavigationError(formatFactoryError(cause, "Could not send this step."));
    } finally {
      setPrepBusy(false);
    }
  }

  function handleCopyLink() {
    if (!contextInfo.prUrl) return;
    void navigator.clipboard?.writeText(contextInfo.prUrl).catch(() => undefined);
    setCopiedLink(true);
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => setCopiedLink(false), 1800);
  }

  function open(reference: string) {
    const requestId = openRequestIdRef.current + 1;
    openRequestIdRef.current = requestId;
    setNavigationError("");
    void props.openThread(reference).catch(() => {
      if (mountedRef.current && openRequestIdRef.current === requestId) {
        setNavigationError("Could not open the evidence thread.");
      }
    });
  }

  const tabs = useMemo(
    () => [
      { value: "overview" as const, label: "Overview" },
      {
        value: "evidence" as const,
        label: "Evidence & CI",
        count: failingCount > 0 ? failingCount : null,
        countTone: "danger" as const,
        countLabel: "failing",
      },
      {
        value: "timeline" as const,
        label: "Timeline & Threads",
        count: threads.length > 0 ? threads.length : null,
        countLabel: threads.length === 1 ? "thread" : "threads",
      },
    ],
    [failingCount, threads.length],
  );

  const canApproveSpec = Boolean(
    run?.spec.required && props.onApproveSpec && run.stage === "spec" && !run.spec.approved
    && run.status !== "paused" && run.status !== "taken_over",
  );
  const canApproveCommit = Boolean(
    run?.seats && props.onApproveCommit && run.headOid === run.seats.commitOid
    && !run.seats.satisfied && run.status !== "taken_over",
  );

  return (
    <aside
      className="factory-drawer"
      id="factory-drawer"
      aria-labelledby="factory-outcome-title"
      ref={props.drawerRef}
    >
      <DrawerContextBar
        contextInfo={contextInfo}
        prSummary={prSummary}
        githubAvailable={Boolean(contextInfo.prUrl && props.unavailable !== "missing")}
        copiedLink={copiedLink}
        onCopyLink={handleCopyLink}
        onClose={props.onClose}
      />

      <div className="factory-drawer__head">
        <div className="factory-drawer__chips">
          <FactoryChip
            tone={prStateChip.tone}
            icon={row.pr ? <PullRequestIcon size={12} /> : undefined}
          >
            {prStateChip.label}
          </FactoryChip>
          <FactoryChip tone={kanbanColumn === "Needs you" ? "accent" : "quiet"}>
            {kanbanColumn}
          </FactoryChip>
          {currentHeadOid ? (
            <FactoryChip mono tone="quiet" title={currentHeadOid}>
              head {currentHeadOid.slice(0, 7)}
            </FactoryChip>
          ) : null}
        </div>

        <h2
          className="factory-drawer__title"
          id="factory-outcome-title"
          tabIndex={-1}
          ref={props.titleRef}
        >
          {row.title}
        </h2>

        <FactoryTrackView track={factoryTrack(rowWithEvidence)} />

        <DrawerMetricStrip metrics={metrics} />

        <DrawerOwnerThread ownerThread={ownerThread} onOpenThread={open} />

        <DrawerRunBar
          runBar={runBar}
          busy={Boolean(props.autopilotBusy)}
          onPause={run && props.onPauseRun ? () => props.onPauseRun!(run.id) : undefined}
          onResume={run && props.onResumeRun ? () => props.onResumeRun!(run.id) : undefined}
          onTakeOver={run && props.onTakeOverRun ? () => props.onTakeOverRun!(run.id) : undefined}
        />
      </div>

      <FactoryTabs
        idPrefix={DRAWER_ID_PREFIX}
        ariaLabel="Decision detail"
        tabs={tabs}
        value={activeTab}
        onChange={setActiveTab}
      />

      {navigationError ? (
        <p className="factory-warning factory-drawer__nav-error" role="alert">
          {navigationError}
        </p>
      ) : null}

      <div
        className="factory-drawer__panel"
        role="tabpanel"
        id={`${DRAWER_ID_PREFIX}-panel-overview`}
        aria-labelledby={`${DRAWER_ID_PREFIX}-tab-overview`}
        hidden={activeTab !== "overview"}
        tabIndex={0}
      >
        <OverviewTabPanel
          row={row}
          evidence={evidence}
          change={props.change}
          currentHeadOid={currentHeadOid}
          stale={stale}
          unavailable={props.unavailable}
          landingGates={landingGates}
          isReadyToLand={isReadyToLand}
          nextAction={nextAction}
          canApproveSpec={canApproveSpec}
          canApproveCommit={canApproveCommit}
          prepFeedback={prepFeedback}
          prepBusy={prepBusy}
          prepReceipt={prepReceipt}
          ownerThreadRef={ownerThread?.threadRef}
          dispatchTarget={dispatchTarget}
          remoteThread={Boolean(remoteHost)}
          busy={props.busy}
          autopilotBusy={Boolean(props.autopilotBusy)}
          online={props.online}
          canCompare={props.canCompare}
          trackedNumber={props.trackedNumber}
          onChangeFeedback={setPrepFeedback}
          onDispatchNext={() => void dispatchNextAction(nextAction?.type === "dispatch" ? nextAction : undefined)}
          resendStep={resendStep}
          onResend={() => void dispatchNextAction(resendStep)}
          onRefresh={() => props.onRefresh()}
          onCompare={props.onCompare}
          onApproveSpec={run && props.onApproveSpec ? () => props.onApproveSpec!(run.id) : undefined}
          onApproveCommit={run?.seats && props.onApproveCommit
            ? () => props.onApproveCommit!(run.id, run.seats!.commitOid)
            : undefined}
          onOpenThread={open}
        />
      </div>

      <div
        className="factory-drawer__panel"
        role="tabpanel"
        id={`${DRAWER_ID_PREFIX}-panel-evidence`}
        aria-labelledby={`${DRAWER_ID_PREFIX}-tab-evidence`}
        hidden={activeTab !== "evidence"}
        tabIndex={0}
      >
        <EvidenceTabPanel
          row={row}
          evidence={evidence}
          revision={revision}
          expected={expected}
          moved={moved}
          checks={props.checks}
          observedAt={props.observedAt}
          busy={props.busy}
          autopilotBusy={Boolean(props.autopilotBusy)}
          online={props.online}
          failingCount={failingCount}
          ownerThreadRef={ownerThread?.threadRef}
          canApproveSpec={canApproveSpec}
          onApproveSpec={run && props.onApproveSpec ? () => props.onApproveSpec!(run.id) : undefined}
          onRefresh={props.onRefresh}
          onOpenThread={open}
        />
      </div>

      <div
        className="factory-drawer__panel"
        role="tabpanel"
        id={`${DRAWER_ID_PREFIX}-panel-timeline`}
        aria-labelledby={`${DRAWER_ID_PREFIX}-tab-timeline`}
        hidden={activeTab !== "timeline"}
        tabIndex={0}
      >
        <TimelineTabPanel
          row={row}
          threads={threads}
          threadsByRef={threadsByRef}
          onOpenThread={open}
        />
      </div>
    </aside>
  );
}

function DrawerContextBar(props: {
  contextInfo: FactoryDrawerContextInfo;
  prSummary?: PrSummary;
  githubAvailable: boolean;
  copiedLink: boolean;
  onCopyLink: () => void;
  onClose: () => void;
}) {
  const { contextInfo, githubAvailable, copiedLink } = props;
  const hasStructured = Boolean(contextInfo.repoSlug || contextInfo.prNumber !== undefined);

  return (
    <div className="factory-drawer__top">
      <span className="factory-drawer__ctx">
        {hasStructured ? (
          <>
            {contextInfo.repoSlug ? <span>{contextInfo.repoSlug}</span> : null}
            {contextInfo.repoSlug && contextInfo.prNumber !== undefined ? " · " : null}
            {contextInfo.prNumber !== undefined ? (
              <FactoryPrChip url={contextInfo.prUrl} number={contextInfo.prNumber} summary={props.prSummary} />
            ) : null}
            {contextInfo.issueKey ? <>{" · "}<code>{contextInfo.issueKey}</code></> : null}
          </>
        ) : (
          contextInfo.fallbackContext
        )}
      </span>
      <button
        className="factory-icon-button tooltip-target"
        type="button"
        aria-label="Copy PR link"
        data-tooltip={copiedLink ? "Copied PR link" : "Copy PR link"}
        disabled={!contextInfo.prUrl}
        onClick={props.onCopyLink}
      >
        {copiedLink ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
      </button>
      {githubAvailable && contextInfo.prUrl ? (
        <a
          className="factory-icon-button tooltip-target"
          href={contextInfo.prUrl}
          target="_blank"
          rel="noreferrer"
          aria-label="Open on GitHub"
          data-tooltip="Open on GitHub"
        >
          <PopoutIcon size={14} />
        </a>
      ) : (
        <button
          className="factory-icon-button"
          type="button"
          aria-label="Open on GitHub"
          disabled
        >
          <PopoutIcon size={14} />
        </button>
      )}
      <button
        className="factory-icon-button tooltip-target"
        type="button"
        aria-label="Close and return to the board"
        data-tooltip="Close drawer"
        onClick={props.onClose}
      >
        <CloseIcon size={14} />
      </button>
    </div>
  );
}

function FactoryElapsedTime({ from, observedAt }: { from?: number; observedAt?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (from === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [from]);
  return <span className="factory-metric__v factory-num">{formatElapsedDuration(from, Math.max(now, observedAt ?? 0))}</span>;
}

function DrawerMetricStrip({ metrics }: { metrics: FactoryDrawerMetrics }) {
  return (
    <div className="factory-metrics" role="group" aria-label="Summary">
      <div className="factory-metric">
        <span className="factory-metric__k">Elapsed</span>
        <FactoryElapsedTime from={metrics.elapsedFrom} observedAt={metrics.observedAt} />
        <span className="factory-metric__sub">
          {metrics.observedAt !== undefined
            ? <FactoryObservationTime label="observed" value={metrics.observedAt} />
            : "not observed"}
        </span>
      </div>
      <div className="factory-metric">
        <span className="factory-metric__k">{metrics.agentLabel}</span>
        <span className="factory-metric__v">
          {metrics.host ? (
            <FactoryHostBadge
              instanceId={metrics.host.instanceId}
              instanceLabel={metrics.host.instanceLabel}
              peerStatus={metrics.host.peerStatus}
            />
          ) : (
            <span className="factory-metric__muted">Unassigned</span>
          )}
        </span>
        <span className="factory-metric__sub">{metrics.agentSub}</span>
      </div>
      <div className="factory-metric">
        <span className="factory-metric__k">Checks · review</span>
        <span className="factory-metric__v" data-tone={metrics.checksTone}>
          {metrics.checksValue}
        </span>
        <span className="factory-metric__sub">{metrics.reviewSub}</span>
      </div>
      <div className="factory-metric">
        <span className="factory-metric__k">Cost</span>
        <span className="factory-metric__v factory-num">{metrics.costValue}</span>
        <span className="factory-metric__sub">{metrics.costSub}</span>
      </div>
    </div>
  );
}

function DrawerOwnerThread(props: {
  ownerThread?: FactoryDrawerThreadItem;
  onOpenThread: (reference: string) => void;
}) {
  const { ownerThread } = props;
  if (!ownerThread) {
    return (
      <div className="factory-owner factory-owner--empty">
        <div className="factory-owner__title">
          <ThreadIcon size={14} />
          <span className="factory-owner__title-text">No linked thread</span>
        </div>
        <div className="factory-owner__meta">
          <span>No PwrAgent thread attached to this item</span>
        </div>
        <button
          className="button button--primary factory-owner__open tooltip-target"
          type="button"
          disabled
          data-tooltip="No linked thread yet"
        >
          <PopoutIcon size={14} />
          Open thread
        </button>
      </div>
    );
  }

  const offlineTooltip = ownerThread.offline ? `${ownerThread.hostLabel} is offline` : undefined;

  return (
    <div className="factory-owner">
      <div className="factory-owner__title">
        <ThreadIcon size={14} />
        {ownerThread.running && !ownerThread.offline ? (
          <FactoryScanner remote={Boolean(ownerThread.instanceId)} />
        ) : null}
        <span className="factory-owner__title-text">{ownerThread.displayTitle}</span>
      </div>
      <div className="factory-owner__meta">
        <span>{ownerThread.role}</span>
        <FactoryHostBadge
          instanceId={ownerThread.instanceId}
          instanceLabel={ownerThread.instanceLabel}
          peerStatus={ownerThread.peerStatus}
        />
        <FactoryHarnessLabel label={ownerThread.harnessLabel} />
        <span>· {ownerThread.stateLabel}</span>
      </div>
      <button
        className="button button--primary factory-owner__open tooltip-target"
        type="button"
        disabled={ownerThread.offline || !ownerThread.canOpen}
        data-tooltip={offlineTooltip}
        onClick={() => props.onOpenThread(ownerThread.threadRef)}
      >
        <PopoutIcon size={14} />
        Open thread
      </button>
    </div>
  );
}

function DrawerRunBar(props: {
  runBar: FactoryDrawerRunBarState;
  busy: boolean;
  onPause?: () => void;
  onResume?: () => void;
  onTakeOver?: () => void;
}) {
  const { runBar } = props;
  return (
    <div className="factory-runbar">
      <span className="factory-runbar__mode">
        <span className="factory-modedot" data-mode={runBar.dotMode} aria-hidden="true" />
        <span className="factory-runbar__text">
          <strong>{runBar.modeTitle}</strong> · {runBar.modeDetail}
        </span>
      </span>
      {runBar.canControl ? (
        <div className="factory-runbar__controls">
          {runBar.canPause && props.onPause ? (
            <button
              className="button button--secondary factory-btn--sm"
              type="button"
              disabled={props.busy}
              onClick={props.onPause}
            >
              <PauseIcon size={12} />
              Pause run
            </button>
          ) : null}
          {runBar.canResume && props.onResume ? (
            <button
              className="button button--secondary factory-btn--sm"
              type="button"
              disabled={props.busy}
              onClick={props.onResume}
            >
              <PlayIcon size={12} />
              Resume run
            </button>
          ) : null}
          {runBar.canTakeOver && props.onTakeOver ? (
            <button
              className="button button--secondary factory-btn--sm"
              type="button"
              disabled={props.busy}
              onClick={props.onTakeOver}
            >
              <UserIcon size={12} />
              Take over
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function OverviewTabPanel(props: {
  row: FactoryRow;
  evidence?: FactoryEvidenceSnapshot;
  change?: FactoryChangeSummary;
  currentHeadOid?: string;
  stale?: string;
  unavailable?: "missing" | "mismatch" | "revision_changed";
  landingGates: readonly FactoryDrawerLandingGate[];
  isReadyToLand: boolean;
  nextAction?: FactoryPrNextAction;
  canApproveSpec: boolean;
  canApproveCommit: boolean;
  prepFeedback: string;
  prepBusy: boolean;
  prepReceipt?: PrepReceipt;
  ownerThreadRef?: string;
  dispatchTarget?: FactoryDispatchTarget;
  remoteThread: boolean;
  busy: boolean;
  autopilotBusy: boolean;
  online: boolean;
  canCompare: boolean;
  trackedNumber?: number;
  onChangeFeedback: (value: string) => void;
  onDispatchNext: () => void;
  resendStep?: DrawerStep;
  onResend: () => void;
  onRefresh: () => void;
  onCompare: () => void;
  onApproveSpec?: () => void;
  onApproveCommit?: () => void;
  onOpenThread: (reference: string) => void;
}) {
  const { row, evidence } = props;
  const run = row.run;
  const needsAction = row.lane === "Needs you" || props.canApproveSpec || props.canApproveCommit;
  const next = props.nextAction;

  const decisionSummary = row.pr
    ? run?.postMerge?.revertCommitOid
      ? `Merged PR was reverted on main (${run.postMerge.revertCommitOid.slice(0, 7)}).`
      : row.pr.lifecycle === "merged"
        ? "Merged into the target branch."
        : run?.queuedInMergeQueue
          ? "Queued in GitHub's protected merge queue."
          : props.isReadyToLand
            ? "Checks passed and review is settled. Ready for your final merge decision on GitHub or in Project to-dos."
            : row.reason
    : row.reason;
  const showLandingUnavailable = Boolean(
    row.pr && row.pr.lifecycle === "open" && !run?.queuedInMergeQueue
    && !run?.postMerge?.revertCommitOid && !props.isReadyToLand,
  );

  const showReceiptOpenButton = Boolean(
    props.prepReceipt && props.prepReceipt.threadRef !== props.ownerThreadRef,
  );

  return (
    <>
      {row.branch ? <TrackingRecord item={row.branch.workItem} /> : null}
      {props.stale && props.stale !== row.reason ? <p className="factory-warning">{props.stale}</p> : null}
      {props.unavailable ? (
        <p className="factory-warning">
          {props.unavailable === "mismatch"
            ? "The selected PR does not match the local branch and target."
            : props.unavailable === "revision_changed"
              ? "Evidence for the current revision is unavailable."
              : "GitHub did not confirm this selection."}
        </p>
      ) : null}

      <div className="factory-decision" data-tone={needsAction ? "accent" : "neutral"}>
        <div className="factory-decision__lead">
          {needsAction ? <HourglassIcon size={15} /> : <InfoIcon size={15} />}
          <div>
            <strong>{row.lane}</strong>
            <p>{decisionSummary}</p>
            {showLandingUnavailable ? (
              <p className="factory-decision__sub">
                Landing unavailable. Independent review clearance and exact integration evidence are required.
              </p>
            ) : null}
            {run?.clientMergeQueue ? (
              <p className="factory-decision__sub">
                Client auto-merge ({run.clientMergeQueue.status}) pinned to{" "}
                <code>{run.clientMergeQueue.headOid.slice(0, 7)}</code>
                {run.clientMergeQueue.lastReason ? ` — ${run.clientMergeQueue.lastReason}` : ""}.
              </p>
            ) : null}
          </div>
        </div>

        {(props.canApproveSpec && props.onApproveSpec) || (props.canApproveCommit && props.onApproveCommit && run?.seats) ? (
          <div className="factory-decision__actions">
            {props.canApproveSpec && props.onApproveSpec ? (
              <button
                className="button button--primary"
                type="button"
                onClick={props.onApproveSpec}
                disabled={props.autopilotBusy}
              >
                Approve spec &amp; start builder
              </button>
            ) : null}
            {props.canApproveCommit && props.onApproveCommit && run?.seats ? (
              <button
                className="button button--primary"
                type="button"
                onClick={props.onApproveCommit}
                disabled={props.autopilotBusy}
              >
                Record human approval for {run.seats.commitOid.slice(0, 7)}
              </button>
            ) : null}
          </div>
        ) : null}

        {row.pr && next && next.type === "dispatch" && props.dispatchTarget ? (
          <div className="factory-dispatch-list">
            <FactoryDispatchAction
              copy={factoryPrActionCopy(next.action, next.label, props.dispatchTarget)}
              tone="primary"
              disabled={props.prepBusy}
              label={props.prepBusy ? "Sending…" : undefined}
              onClick={props.onDispatchNext}
            />
            {isFactoryPromptAction(next.action) ? (
              <details className="factory-fold factory-fold--inline">
                <summary>
                  <ChevronRightIcon size={12} />
                  <span>
                    {props.prepFeedback.trim()
                      ? `Note added · sent with ${next.label}`
                      : "Add a note for the agent (optional)"}
                  </span>
                </summary>
                <div className="factory-fold__body">
                  <label className="factory-sr" htmlFor="factory-drawer-feedback">
                    Note for #{row.pr.number}
                  </label>
                  <textarea
                    id="factory-drawer-feedback"
                    className="factory-textarea"
                    aria-label={`Note for #${row.pr.number}`}
                    placeholder="Say what should change before this lands"
                    value={props.prepFeedback}
                    onChange={(event) => props.onChangeFeedback(event.target.value)}
                  />
                </div>
              </details>
            ) : null}
          </div>
        ) : row.pr && next?.type === "status" && next.status !== "closed" ? (
          <div className="factory-next-step" role="status" data-status={next.status}>
            {/* The text says the state; the mark only shows it. */}
            <span aria-hidden="true">
              {next.live ? (
                <FactoryScanner remote={props.remoteThread} />
              ) : (
                <FactoryStatusGlyph
                  status={next.status === "ready_to_land" || next.status === "checks_passed" || next.status === "sent"
                    ? "pass"
                    : "wait"}
                />
              )}
            </span>
            <span>{next.label}</span>
          </div>
        ) : null}

        {row.pr && props.resendStep && props.dispatchTarget ? (
          <div className="factory-dispatch-list">
            <details className="factory-fold factory-fold--inline">
              <summary>
                <ChevronRightIcon size={12} />
                <span>Add a note and send again (optional)</span>
              </summary>
              <div className="factory-fold__body">
                <label className="factory-sr" htmlFor="factory-drawer-resend-note">
                  Note for #{row.pr.number}
                </label>
                <textarea
                  id="factory-drawer-resend-note"
                  className="factory-textarea"
                  aria-label={`Note for #${row.pr.number}`}
                  placeholder="Say what the agent missed"
                  value={props.prepFeedback}
                  onChange={(event) => props.onChangeFeedback(event.target.value)}
                />
                {props.prepFeedback.trim() ? (
                  <FactoryDispatchAction
                    copy={factoryPrActionCopy(props.resendStep.action, props.resendStep.label, props.dispatchTarget)}
                    tone="secondary"
                    disabled={props.prepBusy}
                    label={props.prepBusy ? "Sending…" : undefined}
                    onClick={props.onResend}
                  />
                ) : null}
              </div>
            </details>
          </div>
        ) : null}

        {props.prepReceipt ? (
          <div className="factory-drawer-receipt" role="status">
            <FactoryChip tone={props.prepReceipt.error ? "warning" : "success"}>
              {props.prepReceipt.label}
            </FactoryChip>
            {showReceiptOpenButton ? (
              <button
                type="button"
                className="button button--secondary factory-btn--sm"
                onClick={() => props.onOpenThread(props.prepReceipt!.threadRef)}
              >
                Open thread
              </button>
            ) : null}
            {props.prepReceipt.error ? (
              <span className="factory-warning" role="alert">{props.prepReceipt.error}</span>
            ) : null}
          </div>
        ) : null}

        <div className="factory-decision__evidence-actions">
          <button
            className="button button--secondary factory-btn--sm"
            type="button"
            onClick={props.onRefresh}
            disabled={props.busy || ((!!row.pr || props.trackedNumber !== undefined) && !props.online)}
          >
            {row.pr && !evidence ? "Read evidence" : "Refresh evidence"}
          </button>
          {props.canCompare || props.trackedNumber !== undefined ? (
            <button
              className="button button--secondary factory-btn--sm"
              type="button"
              onClick={props.onCompare}
              disabled={props.busy || !props.online}
            >
              {props.trackedNumber === undefined
                ? "Compare with local branch"
                : `Compare tracked PR #${props.trackedNumber}`}
            </button>
          ) : null}
        </div>
      </div>

      <section className="factory-sect" aria-labelledby="factory-ov-gates">
        <div className="factory-sect__h">
          <h3 id="factory-ov-gates">Landing gates</h3>
          {props.currentHeadOid ? (
            <span className="factory-sect__aside">
              at head <code>{props.currentHeadOid.slice(0, 7)}</code>
            </span>
          ) : null}
        </div>
        <div className="factory-seats">
          {props.landingGates.map((gate) => (
            <div key={gate.key} className="factory-seat" data-ok={gate.ok ? "true" : "false"}>
              <FactoryStatusGlyph status={gate.status} label={`${gate.label}: ${gate.value}`} />
              <span className="factory-seat__copy">
                <strong>{gate.label}</strong>
                <span>{gate.value}</span>
              </span>
            </div>
          ))}
        </div>
        {run?.seats ? <SeatDetailsNote seats={run.seats} /> : null}
      </section>

      {row.pr && props.change ? (
        <LandingRiskSection
          change={props.change}
          evidence={evidence}
          rollupPassed={!!evidence && rollupPassedAtHead(row.pr, evidence)}
        />
      ) : null}
    </>
  );
}

function SeatDetailsNote({ seats }: { seats: NonNullable<FactoryRun["seats"]> }) {
  const shortSha = seats.commitOid.slice(0, 7);
  const agentApprovals = seats.approvals.filter(
    (approval) => approval.actorKind === "agent" && approval.commitOid === seats.commitOid,
  );
  return (
    <div className="factory-seats-note">
      {seats.reasons.length > 0 ? <p className="factory-timeline-detail">{seats.reasons.join(" ")}</p> : null}
      {seats.alwaysHumanMatches.length > 0 ? (
        <p className="factory-context">
          Always-human paths: <code>{seats.alwaysHumanMatches.join(", ")}</code>
        </p>
      ) : null}
      <p className="factory-context">
        Agent approvals never fill a seat
        {agentApprovals.length
          ? ` (${agentApprovals.length} agent approval${agentApprovals.length === 1 ? "" : "s"} ignored)`
          : ""}
        . Approval covers commit <code>{shortSha}</code> only; any push clears it.
      </p>
    </div>
  );
}

function EvidenceTabPanel(props: {
  row: FactoryRow;
  evidence?: FactoryEvidenceSnapshot;
  revision?: { headOid?: string; baseOid?: string };
  expected?: FactoryRevision;
  moved: boolean;
  checks?: string[];
  observedAt?: number;
  busy: boolean;
  autopilotBusy: boolean;
  online: boolean;
  failingCount: number;
  ownerThreadRef?: string;
  canApproveSpec: boolean;
  onApproveSpec?: () => void;
  onRefresh: (checks?: string[]) => void;
  onOpenThread: (reference: string) => void;
}) {
  const { row, evidence, revision, expected } = props;
  const run = row.run;
  const headShort = (revision?.headOid ?? row.pr?.revision?.headOid)?.slice(0, 7);

  const checkReceipts = useMemo(
    () => sortCheckReceipts(
      (evidence?.receipts ?? []).filter(
        (receipt) => receipt.kind === "test" || receipt.kind === "integration",
      ),
    ),
    [evidence],
  );
  const otherReceipts = useMemo(
    () => (evidence?.receipts ?? []).filter(
      (receipt) => receipt.kind !== "test" && receipt.kind !== "integration",
    ),
    [evidence],
  );

  return (
    <>
      <section className="factory-sect" aria-labelledby="factory-ev-checks">
        <div className="factory-sect__h">
          <h3 id="factory-ev-checks">
            {headShort ? <>Checks at <code>{headShort}</code></> : "Checks"}
          </h3>
          <span className="factory-sect__aside">
            {props.failingCount > 0
              ? `${props.failingCount} failing`
              : checkReceipts.length > 0
                ? "required checks shown first"
                : "owner evidence"}
          </span>
        </div>

        {props.observedAt !== undefined ? (
          <FactoryObservationTime label="GitHub evidence observed" value={props.observedAt} />
        ) : null}

        {evidence ? (
          <dl className="factory-kv">
            <dt>CI</dt><dd><code>{ciLabels[evidence.ci]}</code></dd>
            <dt>Review</dt><dd><code>{reviewLabels[evidence.review]}</code></dd>
          </dl>
        ) : null}

        {checkReceipts.length > 0 ? (
          <ul className="factory-checks-list">
            {checkReceipts.map((receipt, index) => (
              <li key={`${receipt.source}:${receipt.name}:${index}`} className="factory-checks-list__row">
                <FactoryStatusGlyph
                  status={receiptGlyphStatus(receipt.status)}
                  label={`${receipt.name}: ${RECEIPT_STATUS[receipt.status]}`}
                />
                <span className="factory-checks-list__name" title={receipt.name}>
                  {receipt.name}
                  {receipt.required ? <span className="factory-checks-list__req"> · required</span> : null}
                </span>
                <span className="factory-checks-list__status" data-status={receipt.status}>
                  {RECEIPT_STATUS[receipt.status]}
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        {evidence ? (
          <CheckSelection
            key={props.checks?.join("\n")}
            checks={props.checks ?? []}
            disabled={props.busy || !props.online}
            onApply={props.onRefresh}
          />
        ) : null}

        {otherReceipts.length > 0 ? (
          <ReceiptList
            receipts={otherReceipts}
            ownerThreadRef={props.ownerThreadRef}
            onOpenThread={props.onOpenThread}
            heading="Reviews & observations"
          />
        ) : null}

        {row.branch ? (
          <div className="factory-sect">
            <FactoryObservationTime label="Local branch observed" value={row.branch.authority.observedAt} />
            <ReceiptList
              receipts={row.branch.receipts}
              ownerThreadRef={props.ownerThreadRef}
              onOpenThread={props.onOpenThread}
              heading={row.pr ? "Local branch reviews" : undefined}
            />
          </div>
        ) : null}

        {!evidence && !row.branch?.receipts.length ? (
          <p className="factory-context">
            {row.pr
              ? "Pull request evidence has yet to be confirmed."
              : "No review evidence was confirmed for this branch."}
          </p>
        ) : null}
      </section>

      <FactoryReviewTriageSection
        triage={run?.review.triage}
        currentHeadOid={revision?.headOid ?? row.pr?.revision?.headOid}
        hasPr={Boolean(row.pr)}
      />

      {run?.spec.required ? (
        <SpecGateFold
          run={run}
          busy={props.autopilotBusy}
          onApproveSpec={props.canApproveSpec ? props.onApproveSpec : undefined}
        />
      ) : null}

      {run?.verification?.artifacts.length ? <VerificationArtifactsFold run={run} /> : null}

      {run?.triage ? <TriageSummaryFold run={run} /> : null}

      {revision || row.compared || evidence?.mergeCommitOid ? (
        <details className="factory-fold" open={props.moved}>
          <summary>
            <ChevronRightIcon size={12} />
            <span>
              Revisions
              {revision?.headOid ? <> · head <code>{revision.headOid.slice(0, 7)}</code></> : null}
            </span>
          </summary>
          <div className="factory-fold__body">
            {revision ? (
              <dl className="factory-kv">
                <RevisionRow label={row.pr ? "PR head" : "Local head"} value={revision.headOid} />
                <RevisionRow label={row.pr ? "Target base" : "Local base"} value={revision.baseOid || undefined} />
                {expected && expected.headOid !== revision.headOid ? (
                  <RevisionRow label="Earlier head" value={expected.headOid} />
                ) : null}
                {expected && expected.baseOid !== revision.baseOid ? (
                  <RevisionRow label="Earlier base" value={expected.baseOid} />
                ) : null}
              </dl>
            ) : null}
            {row.compared ? (
              <dl className="factory-kv">
                <RevisionRow label="Published head at comparison" value={row.compared.headOid} />
                <RevisionRow label="Published target at comparison" value={row.compared.baseOid} />
              </dl>
            ) : null}
            {evidence?.mergeCommitOid ? (
              <dl className="factory-kv">
                <RevisionRow label="Merge commit" value={evidence.mergeCommitOid} />
              </dl>
            ) : null}
          </div>
        </details>
      ) : null}
    </>
  );
}

function TimelineTabPanel(props: {
  row: FactoryRow;
  threads: readonly FactoryDrawerThreadItem[];
  threadsByRef: ReadonlyMap<string, FactoryDrawerThreadItem>;
  onOpenThread: (reference: string) => void;
}) {
  const { row, threads, threadsByRef } = props;
  const run = row.run;
  const localState = row.pr?.localState;
  const hasRemote = threads.some((thread) => Boolean(thread.instanceId));
  const reviewLabel = localState?.managedReview === "running"
    ? "Managed review running"
    : localState?.managedReview === "settled"
      ? "Managed review settled at current head"
      : localState?.managedReview === "open_findings"
        ? `${localState.openReviewFindings ?? 1} open managed review ${(localState.openReviewFindings ?? 1) === 1 ? "finding" : "findings"}`
        : undefined;

  return (
    <>
      <section className="factory-sect" aria-label="Linked PwrAgent threads">
        <div className="factory-sect__h">
          <h3>Threads</h3>
          <span className="factory-sect__aside">
            {threads.length} linked{hasRemote ? " · across hosts" : ""}
          </span>
        </div>
        {reviewLabel ? <p className="factory-context">{reviewLabel}</p> : null}
        {threads.length > 0 ? (
          <ul className="factory-threads">
            {threads.map((thread) => {
              const offlineTooltip = thread.offline ? `${thread.hostLabel} is offline` : undefined;
              return (
                <li key={thread.threadRef} className="factory-thread">
                  <span className="factory-thread__role" title={thread.role} aria-hidden="true">
                    {thread.role === "Reviewer" ? (
                      <ReviewIcon size={14} />
                    ) : thread.role === "Fixer" || thread.role === "Steward" ? (
                      <LightningIcon size={14} />
                    ) : (
                      <ThreadIcon size={14} />
                    )}
                  </span>
                  <span className="factory-thread__title">
                    {thread.running && !thread.offline ? (
                      <FactoryScanner remote={Boolean(thread.instanceId)} />
                    ) : null}
                    <span className="factory-thread__title-text">{thread.displayTitle}</span>
                  </span>
                  <span className="factory-thread__meta">
                    <span>{thread.role}</span>
                    <FactoryHostBadge
                      instanceId={thread.instanceId}
                      instanceLabel={thread.instanceLabel}
                      peerStatus={thread.peerStatus}
                    />
                    <FactoryHarnessLabel label={thread.harnessLabel} />
                    <span>· {thread.stateLabel}</span>
                  </span>
                  {thread.isOwner ? (
                    <span className="factory-harness factory-thread__owner-note">owner · opened above</span>
                  ) : thread.canOpen ? (
                    <button
                      className="button button--secondary factory-btn--sm factory-thread__open tooltip-target"
                      type="button"
                      disabled={thread.offline}
                      data-tooltip={offlineTooltip}
                      aria-label={`Open thread: ${thread.displayTitle}`}
                      onClick={() => props.onOpenThread(thread.threadRef)}
                    >
                      Open
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="factory-context">No PwrAgent threads are linked to this item yet.</p>
        )}
      </section>

      <section className="factory-sect" aria-labelledby="factory-tt-steps">
        <div className="factory-sect__h">
          <h3 id="factory-tt-steps">Run timeline</h3>
          <span className="factory-sect__aside">
            {run && run.steps.length > 0
              ? `${run.steps.length} ${run.steps.length === 1 ? "step" : "steps"}`
              : "no automated run"}
          </span>
        </div>
        {run && run.steps.length > 0 ? (
          <ol className="factory-tl">
            {run.steps.map((step) => (
              <TimelineStepRow key={step.id} step={step} threadsByRef={threadsByRef} />
            ))}
          </ol>
        ) : (
          <p className="factory-context">
            This PR was opened by hand. Turn on Autopilot for the project to let Factory run it.
          </p>
        )}
      </section>

      {run?.postMerge ? <PostMergeSection run={run} /> : null}
    </>
  );
}

function TimelineStepRow(props: {
  step: FactoryRunStep;
  threadsByRef: ReadonlyMap<string, FactoryDrawerThreadItem>;
}) {
  const { step } = props;
  const attribution = resolveStepAttribution(step.threadRef, props.threadsByRef);
  return (
    <li className="factory-tl__item" data-status={step.status}>
      <span className="factory-tl__dot" aria-hidden="true" />
      <div className="factory-tl__body">
        <div className="factory-tl__line">
          <strong>{step.title}</strong>
          <span className="factory-tl__time">{formatRelativeTime(step.completedAt ?? step.startedAt)}</span>
        </div>
        <p className="factory-tl__detail">{step.detail}</p>
        {step.wouldHave ? (
          <p className="factory-timeline-observe">Observe · {step.wouldHave}</p>
        ) : null}
        {step.undoNote ? (
          <p className="factory-timeline-undo">Undo · <code>{step.undoNote}</code></p>
        ) : null}
        {attribution ? (
          <div className="factory-tl__by">
            <FactoryHostBadge
              instanceId={attribution.instanceId}
              instanceLabel={attribution.instanceLabel}
              peerStatus={attribution.peerStatus}
            />
            <FactoryHarnessLabel label={attribution.harnessLabel} />
          </div>
        ) : null}
      </div>
    </li>
  );
}

function TriageSummaryFold({ run }: { run: FactoryRun }) {
  const triage = run.triage;
  if (!triage) return null;
  const probEntries = Object.entries(triage.probabilities);
  return (
    <details className="factory-fold">
      <summary>
        <ChevronRightIcon size={12} />
        <span>
          Jev triage · <code>{triage.route}</code>
          {triage.overriddenBySensitive ? ` (overrode ${triage.rawRoute})` : ""}
        </span>
      </summary>
      <div className="factory-fold__body">
        <dl className="factory-kv">
          <dt>Kind</dt><dd><code>{triage.kind}</code></dd>
          <dt>Sensitive</dt><dd><code>{triage.sensitive}</code></dd>
          <dt>Spec needed</dt>
          <dd>
            <code>{triage.specNeeded.toFixed(2)}</code> (threshold {run.policy.triage.specNeededThreshold.toFixed(2)})
          </dd>
          {triage.duplicateOf !== "none" ? (
            <><dt>Duplicate of</dt><dd><code>{triage.duplicateOf}</code></dd></>
          ) : null}
          {triage.labelWritten ? (
            <><dt>Label written</dt><dd><code>{triage.labelWritten}</code></dd></>
          ) : null}
        </dl>
        {probEntries.length > 0 ? (
          <details className="factory-fold">
            <summary><ChevronRightIcon size={12} /><span>Logged probabilities</span></summary>
            <div className="factory-fold__body">
              <dl className="factory-kv">
                {probEntries.map(([question, dist]) => (
                  <div key={question} className="factory-kv__row">
                    <dt>{question}</dt>
                    <dd>
                      <code>
                        {Object.entries(dist)
                          .sort(([, a], [, b]) => b - a)
                          .slice(0, 4)
                          .map(([opt, prob]) => `${opt}=${prob.toFixed(2)}`)
                          .join(" ")}
                      </code>
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </details>
        ) : null}
      </div>
    </details>
  );
}

function SpecGateFold(props: {
  run: FactoryRun;
  busy: boolean;
  onApproveSpec?: () => void;
}) {
  const { spec } = props.run;
  return (
    <details className="factory-fold" open={!spec.approved}>
      <summary>
        <ChevronRightIcon size={12} />
        <span>
          Specification gate · {spec.approved ? `Approved by ${spec.approvedBy ?? "operator"}` : "Waiting for human approval"}
        </span>
      </summary>
      <div className="factory-fold__body">
        {spec.openQuestions ? (
          <p className="factory-timeline-detail">
            {spec.openQuestions} open {spec.openQuestions === 1 ? "question" : "questions"} in the draft spec.
          </p>
        ) : null}
        <div className="factory-actions">
          {props.onApproveSpec ? (
            <button
              className="button button--primary"
              type="button"
              onClick={props.onApproveSpec}
              disabled={props.busy}
            >
              Approve spec &amp; start builder
            </button>
          ) : null}
          {spec.specPrUrl && spec.specPrUrl.startsWith("https://github.com/") ? (
            <a className="button button--secondary" href={spec.specPrUrl} target="_blank" rel="noreferrer">
              View spec PR
            </a>
          ) : null}
        </div>
      </div>
    </details>
  );
}

function VerificationArtifactsFold({ run }: { run: FactoryRun }) {
  const verification = run.verification;
  if (!verification?.artifacts.length) return null;
  return (
    <details className="factory-fold">
      <summary>
        <ChevronRightIcon size={12} />
        <span>
          Verification artifacts · <code>{verification.headOid.slice(0, 7)}</code> ·{" "}
          {verification.verifierPassed ? "Passed" : "Recorded"}
        </span>
      </summary>
      <div className="factory-fold__body">
        <ul className="factory-sensitive">
          {verification.artifacts.map((artifact, index) => (
            <li key={`${artifact.kind}:${artifact.label}:${index}`}>
              [{artifact.kind}] {artifact.label}
              {artifact.reference ? ` · ${artifact.reference}` : ""}
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}

function PostMergeSection({ run }: { run: FactoryRun }) {
  const postMerge = run.postMerge;
  if (!postMerge) return null;
  return (
    <section className="factory-sect" aria-label="After merge">
      <div className="factory-sect__h">
        <h3>After merge</h3>
        <span className="factory-sect__aside">
          {postMerge.revertCommitOid
            ? `Reverted (${postMerge.revertCommitOid.slice(0, 7)})`
            : postMerge.mergeCommitOid
              ? `Merged (${postMerge.mergeCommitOid.slice(0, 7)})`
              : "Merged"}
        </span>
      </div>
      <dl className="factory-kv">
        <dt>Requester</dt>
        <dd>{postMerge.requesterNotifiedAt ? "Notified" : "Pending"}</dd>
        <dt>Changelog</dt>
        <dd>{postMerge.changelogAppendedAt ? (postMerge.changelogEntry ?? "Updated") : "Not updated"}</dd>
        {postMerge.revertCommitOid ? (
          <>
            <dt>Revert on main</dt>
            <dd>
              <code>{postMerge.revertCommitOid.slice(0, 7)}</code>
              {postMerge.revertSubject ? ` — ${postMerge.revertSubject}` : ""}
            </dd>
          </>
        ) : null}
        {postMerge.evalCaseId ? (
          <>
            <dt>Review eval case</dt>
            <dd><code>{postMerge.evalCaseId}</code></dd>
          </>
        ) : null}
      </dl>
    </section>
  );
}

const BAND_LABEL: Record<RiskBand, string> = { low: "Low", medium: "Medium", high: "High" };

function LandingRiskSection(props: {
  change: FactoryChangeSummary;
  evidence?: FactoryEvidenceSnapshot;
  rollupPassed: boolean;
}) {
  const risk = landingRisk(props.change, props.evidence, props.rollupPassed);
  const [lower, upper] = risk.range.bands;
  const band = lower === upper ? BAND_LABEL[lower] : `${BAND_LABEL[lower]} to ${BAND_LABEL[upper].toLowerCase()}`;
  const low = risk.range.low.toFixed(2);
  const high = risk.range.high.toFixed(2);
  const leftPct = Math.max(0, Math.min(100, (risk.range.low / 3) * 100));
  const widthPct = Math.max(4, Math.min(100 - leftPct, ((risk.range.high - risk.range.low) / 3) * 100));

  return (
    <section className="factory-sect factory-risk-card" aria-label="Landing risk">
      <div className="factory-sect__h">
        <h3>Landing risk</h3>
        <span className="factory-sect__aside factory-num">
          {low === high ? low : `${low}–${high}`} of 3
        </span>
      </div>
      <div className="factory-risk-band">
        <strong>{band}</strong>
        <span>Score {low === high ? low : `${low} to ${high}`} of 3</span>
      </div>
      <div
        className="factory-risk__scale"
        role="img"
        aria-label={`Risk range ${low} to ${high} of 3`}
      >
        <span
          className="factory-risk__range"
          style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
        />
      </div>
      <div className="factory-risk__ticks" aria-hidden="true">
        <span>Low</span>
        <span>Medium</span>
        <span>High</span>
      </div>
      <dl className="factory-risk">
        {risk.findings.map((finding) => (
          <div key={finding.category}>
            <dt>{RISK_LABELS[finding.category]}</dt>
            <dd>
              <span className="factory-risk-verdict" data-points={finding.points}>{finding.verdict}</span>
              {finding.reason}
            </dd>
          </div>
        ))}
      </dl>
      {risk.sensitive.length ? (
        <>
          <h4 className="factory-risk__subhead">Sensitive paths</h4>
          <ul className="factory-sensitive">
            {risk.sensitive.map((entry) => <li key={entry.path}>{entry.path} · {entry.kind}</li>)}
          </ul>
        </>
      ) : null}
    </section>
  );
}

const ciLabels: Record<FactoryEvidenceSnapshot["ci"], string> = {
  absent: "Missing",
  pending: "Pending",
  failed: "Failed",
  conflict: "Conflicting",
  inconclusive: "Inconclusive",
  passed: "Passed",
};

const reviewLabels: Record<FactoryEvidenceSnapshot["review"], string> = {
  absent: "Clearance missing",
  stale_head: "Stale head",
  blocked: "Blocked",
  inconclusive: "Inconclusive",
  conflict: "Conflicting",
};

function RevisionRow({ label, value }: { label: string; value?: string }) {
  return (
    <>
      <dt>{label}</dt>
      <dd><code>{value ?? "Missing"}</code></dd>
    </>
  );
}

function TrackingRecord({ item }: { item: FactoryWorkItem }) {
  const reference = item.provider === "github" ? `${item.repositoryId} #${item.number}`
    : item.provider === "jira" ? `${item.siteId} / ${item.id}` : item.id;
  return <p className="factory-context">{trackingLabel(item)} <code>{reference}</code> · Operator selected</p>;
}

function CheckSelection(props: { checks: string[]; disabled: boolean; onApply: (checks: string[]) => void }) {
  return (
    <details className="factory-checks factory-fold">
      <summary>
        <ChevronRightIcon size={12} />
        <span>Required CI checks</span>
      </summary>
      <form onSubmit={(event) => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get("checks") ?? "");
        props.onApply(value.split("\n").map((name) => name.trim()).filter(Boolean));
      }}>
        <label>
          Check names, one per line
          <textarea
            className="settings-input"
            name="checks"
            rows={3}
            defaultValue={props.checks.join("\n")}
            maxLength={16_384}
            disabled={props.disabled}
          />
        </label>
        <button className="button button--secondary" type="submit" disabled={props.disabled}>
          Read with these checks
        </button>
      </form>
    </details>
  );
}

function ReceiptList(props: {
  receipts: FactoryReceiptProjection[];
  ownerThreadRef?: string;
  onOpenThread: (reference: string) => void;
  heading?: string;
}) {
  if (!props.receipts.length) return null;
  return (
    <div className="factory-sect">
      {props.heading ? <h4 className="factory-risk__subhead">{props.heading}</h4> : null}
      <ul className="factory-receipts">
        {props.receipts.map((receipt, index) => (
          <li key={`${receipt.source}:${receipt.name}:${index}`}>
            <div className="factory-receipt-line">
              <strong>{receipt.name}</strong>
              <span data-status={receipt.status}>{RECEIPT_STATUS[receipt.status]}</span>
            </div>
            <div className="factory-context">
              {receipt.source === "github"
                ? "GitHub"
                : receipt.source === "owner_review"
                  ? "Owner review"
                  : "Owner PR status"}
              {receipt.actor ? ` · ${receipt.actor}` : ""}
              {receipt.required ? " · Required" : ""}
              {receipt.headOid ? <span> · Head <code title={receipt.headOid}>{receipt.headOid.slice(0, 12)}</code></span> : null}
              {receipt.baseOid ? <span> · Target base <code title={receipt.baseOid}>{receipt.baseOid.slice(0, 12)}</code></span> : null}
              {receipt.mergeBaseOid ? <span> · <span>Reviewed merge base</span> <code title={receipt.mergeBaseOid}>{receipt.mergeBaseOid.slice(0, 12)}</code></span> : null}
            </div>
            <ReceiptLink
              receipt={receipt}
              ownerThreadRef={props.ownerThreadRef}
              onOpenThread={props.onOpenThread}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

function ReceiptLink({ receipt, ownerThreadRef, onOpenThread }: {
  receipt: FactoryReceiptProjection;
  ownerThreadRef?: string;
  onOpenThread: (reference: string) => void;
}) {
  const { reference } = receipt;
  if (!reference) return null;
  const target = receipt.source === "owner_review" ? parseThreadUrl(reference) : undefined;
  if (target?.backend && !target.instanceId && !target.profile) {
    if (reference === ownerThreadRef) return null;
    return (
      <button className="button button--secondary" type="button" onClick={() => onOpenThread(reference)}>
        Open review thread
      </button>
    );
  }
  return reference.startsWith("https://github.com/")
    ? <a href={reference} target="_blank" rel="noreferrer">View on GitHub</a>
    : null;
}
