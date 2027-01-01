import { PublishedStageTrace } from "./FactoryStageTrace";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRun, FactoryRunStep } from "@pwragent/shared/factory-autopilot";
import { canonicalRepositoryKeyFromPrUrl } from "@pwragent/shared/factory-federation";
import type {
  FactoryMergeRequest,
  FactoryMergeResult,
  FactoryPullRequestAction,
  FactoryReadyResult,
} from "@pwragent/shared/factory-proof";
import type {
  FactoryChangeSummary,
  FactoryEvidenceSnapshot,
  FactoryReceiptProjection,
} from "@pwragent/shared/factory-projection";
import type { FactoryWorkItem } from "@pwragent/shared/factory-work-item";
import type { FactoryWorkflowStep } from "@pwragent/shared/factory-workflow";
import {
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  LightningIcon,
  PopoutIcon,
  PullRequestIcon,
  RefreshIcon,
  ReviewIcon,
  ThreadIcon,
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
import {
  factoryKanbanColumn,
  RECEIPT_STATUS,
  revisionNotice,
  rollupPassedAtHead,
  trackingLabel,
  type FactoryRevision,
  type FactoryRow,
} from "./factory-board";
import {
  countFailingChecks,
  nextDrawerSnoozeExpiry,
  receiptGlyphStatus,
  resolveDrawerThreads,
  resolveFactoryDrawerContext,
  resolveStepAttribution,
  sortCheckReceipts,
  type FactoryDrawerTabId,
  type FactoryDrawerThreadItem,
} from "./factory-drawer-model";
import {
  factorySentStepIndex,
  onFactoryHandoffsChanged,
  readFactoryHandoffs,
  rememberFactoryHandoff,
} from "./factory-handoffs";
import { landingRisk } from "./factory-landing-risk";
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
import { FactoryActionBarHost, FactoryActionBarScope } from "./FactoryActionBar";
import { FactoryPrChip, isFactoryRowRemotePeer } from "./FactoryPrChip";
import { FactoryTrackerLink } from "./FactoryTrackerLink";
import { FactoryDecisionCard } from "./FactoryDecisionCard";
import { FactoryProofStrip } from "./FactoryProofStrip";
import { FactoryRepoPill } from "./FactoryQueueView";
import {
  buildFactoryQueueItem,
  type FactoryQueueItem,
  type FactoryQueueRuntimeEntry,
} from "./factory-queue-model";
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

/**
 * At 760px or less the drawer is a full-width sheet: its decision row pins to
 * an action bar below the scroller (FactoryActionBar).
 */
export function FactoryDecisionDrawer(props: Parameters<typeof FactoryDecisionDrawerSheet>[0]) {
  return (
    <FactoryActionBarScope label="Decision actions">
      <FactoryDecisionDrawerSheet {...props} />
    </FactoryActionBarScope>
  );
}

function FactoryDecisionDrawerSheet(props: {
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
  /** Factory v3 Queue/Proof integration props. */
  queueItem?: FactoryQueueItem;
  queueRuntime?: FactoryQueueRuntimeEntry;
  projectLabel?: string;
  showRepo?: boolean;
  closable?: boolean;
  mergePullRequest?: (request: FactoryMergeRequest) => Promise<FactoryMergeResult>;
  markPullRequestReady?: (request: FactoryPullRequestAction) => Promise<FactoryReadyResult>;
  onMergeStart?: () => void;
  onMergeSuccess?: (mergeCommitSha: string) => void;
  onMergeQueued?: (message: string) => void;
  onMergeRefused?: (error: string, currentHeadOid?: string) => void;
  onClearFailure?: () => void;
  onMarkReadySuccess?: () => void;
  onActionSent?: (action: FactoryPrActionKind, liveLabel: string) => void;
  onSnooze?: () => void;
  onUnsnooze?: () => void;
  onAckChange?: (checked: boolean) => void;
  onMethodChange?: (method: "squash" | "merge" | "rebase") => void;
  onNextItem?: () => void;
  onRevertBrief?: () => void;
  /** Optional post-PR workflow steps (PR Early workflows with steps after `open_pr`). */
  postPrWorkflow?: {
    workflowName: string;
    steps: readonly FactoryWorkflowStep[];
    onRunStep: (step: FactoryWorkflowStep) => Promise<void>;
  };
  onClosePr?: () => void;
  closePrBusy?: boolean;
  autopilotOff?: boolean;
  onSetupSemiAuto?: () => void;
  feedbackOpen?: boolean;
  onFeedbackOpenChange?: (open: boolean) => void;
}) {
  const { row, evidence, expected } = props;
  const run = row.run;
  const [activeTab, setActiveTab] = useState<FactoryDrawerTabId>("overview");
  const [copiedLink, setCopiedLink] = useState(false);
  const [postPrStepBusyId, setPostPrStepBusyId] = useState<string | null>(null);
  const [postPrStepDoneIds, setPostPrStepDoneIds] = useState<Record<string, boolean>>({});
  const copyTimerRef = useRef<number | undefined>(undefined);
  const openRequestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const [navigationError, setNavigationError] = useState("");
  const [prepFeedback, setPrepFeedback] = useState("");
  const [localFeedbackOpen, setLocalFeedbackOpen] = useState(false);
  const [localRuntime, setLocalRuntime] = useState<FactoryQueueRuntimeEntry>({ phase: "idle" });
  const [prepBusy, setPrepBusy] = useState(false);
  const [prepReceipt, setPrepReceipt] = useState<PrepReceipt>();
  const feedbackOpen = props.feedbackOpen ?? localFeedbackOpen;
  const setFeedbackOpen = props.onFeedbackOpenChange ?? setLocalFeedbackOpen;
  const effectiveRuntime = props.queueRuntime ?? localRuntime;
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

  const { ownerThread, threads } = useMemo(
    () => resolveDrawerThreads(row, threadClockNow),
    [row, threadClockNow],
  );
  const threadsByRef = useMemo(
    () => new Map(threads.map((entry) => [entry.threadRef, entry])),
    [threads],
  );

  const prThreads = row.pr?.localState?.threads;
  const uniquePrRefs = useMemo(
    () => new Set((prThreads ?? []).map((candidate) => candidate.threadRef)),
    [prThreads],
  );
  const candidateRef = row.linkedThread?.threadRef ?? (uniquePrRefs.size === 1 ? prThreads?.[0]?.threadRef : undefined);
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
    && (prThreads?.length ?? 0) === 0 && props.taskStarter,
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
      : (prThreads?.length ?? 0) > 0
        // Several threads own the PR and none is linked: act from the chosen thread.
        ? {
          kind: "attached",
          turnRunning: (prThreads ?? []).some((entry) => entry.running),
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
  const prState: FactoryPrState = {
    ...gates,
    thread: threadState,
    ...(sentForHead ? { sentForHead } : {}),
    ...(props.mergePullRequest ? { canMerge: true } : {}),
    ...(props.markPullRequestReady ? { canMarkReady: true } : {}),
    ...(effectiveRuntime.method ? { mergeMethod: effectiveRuntime.method } : {}),
  };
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
  const derivedQueueItem = useMemo(
    () => props.queueItem ?? buildFactoryQueueItem({
      projectKey: props.projectKey ?? "directory:current",
      projectLabel: props.projectLabel ?? contextInfo.repoSlug ?? "Project",
      repositorySlug: contextInfo.repoSlug,
      row: rowWithEvidence,
      evidence,
      change: props.change,
      body: props.change?.body,
      sentForHead: Boolean(sentForHead),
    }),
    [contextInfo.repoSlug, evidence, props.change, props.projectKey, props.projectLabel, props.queueItem, rowWithEvidence, sentForHead],
  );
  const failingCount = useMemo(() => countFailingChecks(evidence, row), [evidence, row]);

  const prStateChip = row.pr
    ? row.pr.lifecycle === "merged"
      ? { label: "Merged", tone: "quiet" as const }
      : row.pr.lifecycle === "closed"
        ? { label: "Closed", tone: "quiet" as const }
        : row.pr.draft
          ? { label: "Draft", tone: "quiet" as const }
          : { label: "Open", tone: "success" as const }
    : { label: row.branch ? "Local branch" : "Run", tone: "quiet" as const };

  async function handleDirectMerge() {
    if (!row.pr || !props.mergePullRequest || !props.projectKey || !currentHeadOid) return;
    if (effectiveRuntime.phase === "merging") return;
    if (mountedRef.current) setNavigationError("");
    if (props.onMergeStart) props.onMergeStart();
    else if (mountedRef.current) setLocalRuntime((prev) => ({ ...prev, phase: "merging", error: undefined }));
    try {
      const result = await props.mergePullRequest({
        projectKey: props.projectKey,
        prNumber: row.pr.number,
        prUrl: row.pr.url,
        expectedHeadOid: currentHeadOid,
        method: effectiveRuntime.method ?? "squash",
        ...(derivedQueueItem.requiresAck && effectiveRuntime.ack ? { acknowledgeCantUndo: true } : {}),
      });
      if (result.ok) {
        if (props.onMergeSuccess) props.onMergeSuccess(result.mergeCommitSha);
        else if (mountedRef.current) {
          setLocalRuntime((prev) => ({
            ...prev,
            phase: "merged",
            mergeCommitSha: result.mergeCommitSha,
            tombLabel: `Merged into ${derivedQueueItem.baseRef}`,
          }));
        }
      } else if (result.code === "queued") {
        const message = result.message || `Queued in GitHub merge queue for ${derivedQueueItem.baseRef}`;
        if (props.onMergeQueued) props.onMergeQueued(message);
        else if (mountedRef.current) {
          setLocalRuntime((prev) => ({
            ...prev,
            phase: "queued",
            error: undefined,
            currentHeadOid: undefined,
            tombLabel: "Queued in merge queue",
            liveLabel: message,
          }));
        }
      } else if (result.code === "head_changed") {
        const short = result.currentHeadOid.slice(0, 7);
        const message = `Head moved to ${short} after review. Nothing was merged.`;
        if (props.onMergeRefused) props.onMergeRefused(message, result.currentHeadOid);
        else if (mountedRef.current) {
          setLocalRuntime((prev) => ({ ...prev, phase: "failed", error: message, currentHeadOid: result.currentHeadOid }));
        }
      } else {
        if (props.onMergeRefused) props.onMergeRefused(result.message);
        else if (mountedRef.current) {
          setLocalRuntime((prev) => ({ ...prev, phase: "failed", error: result.message }));
        }
      }
    } catch (cause) {
      const message = formatFactoryError(cause, "Could not merge pull request.");
      if (props.onMergeRefused) props.onMergeRefused(message);
      else if (mountedRef.current) {
        setLocalRuntime((prev) => ({ ...prev, phase: "failed", error: message }));
      }
    }
  }

  async function handleMarkReady() {
    if (!row.pr || !props.markPullRequestReady || !props.projectKey || !currentHeadOid || prepBusy) return;
    if (mountedRef.current) {
      setPrepBusy(true);
      setNavigationError("");
    }
    try {
      const result = await props.markPullRequestReady({
        projectKey: props.projectKey,
        prNumber: row.pr.number,
        prUrl: row.pr.url,
        expectedHeadOid: currentHeadOid,
      });
      if (result.ok) {
        if (mountedRef.current) setSentHere({ headOid: currentHeadOid, action: "mark_ready" });
        if (props.onMarkReadySuccess) props.onMarkReadySuccess();
        else if (mountedRef.current) {
          setLocalRuntime((prev) => ({
            ...prev,
            phase: "marked_ready",
            tombLabel: "Marked ready",
            liveLabel: "Ready for review on GitHub · checks and review starting…",
          }));
        }
      } else if (mountedRef.current) {
        setNavigationError(result.message);
      }
    } catch (cause) {
      if (mountedRef.current) setNavigationError(formatFactoryError(cause, "Could not mark pull request ready."));
    } finally {
      if (mountedRef.current) setPrepBusy(false);
    }
  }

  async function handleSendStandaloneFeedback() {
    if (!effectiveTarget || !props.submitPreparation || !prepFeedback.trim() || prepBusy) return;
    setPrepBusy(true);
    setNavigationError("");
    try {
      const note = prepFeedback.trim();
      const prefix = row.pr ? `Feedback on ${row.pr.url}: ` : "";
      await props.submitPreparation({
        ...effectiveTarget,
        input: [{ type: "text", text: `${prefix}${note}` }],
      });
      props.onActionSent?.("fix_findings", `Feedback sent to ${effectiveHostLabel ?? "owning thread"}…`);
      if (mountedRef.current) {
        setPrepFeedback("");
        setFeedbackOpen(false);
      }
    } catch (cause) {
      if (mountedRef.current) setNavigationError(formatFactoryError(cause, "Could not send feedback."));
    } finally {
      if (mountedRef.current) setPrepBusy(false);
    }
  }

  async function dispatchNextAction(step: DrawerStep | undefined) {
    if (!row.pr || prepBusy || !step) return;
    const action = step.action;
    if (action === "merge") {
      await handleDirectMerge();
      return;
    }
    if (action === "mark_ready") {
      await handleMarkReady();
      return;
    }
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
        if (!problem) {
          setSentHere({ headOid, action });
          props.onActionSent?.(action, "Thread started");
        }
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
      const liveText = action === "start_review"
        ? `Managed review running${headOid ? ` on ${headOid.slice(0, 7)}` : ""}…`
        : action === "start_thread"
          ? `Thread started${hostSuffix}`
          : action === "rebase"
            ? `Rebasing onto ${derivedQueueItem.baseRef}${hostSuffix}…`
            : action === "fix_ci"
              ? `Fix sent · fixing CI${hostSuffix}…`
              : `Fix sent${hostSuffix}…`;
      props.onActionSent?.(action, liveText);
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

  function handleRecheckEvidence() {
    setLocalRuntime((prev) => (prev.phase === "failed"
      ? { ...prev, phase: "idle", error: undefined, currentHeadOid: undefined }
      : prev));
    props.onClearFailure?.();
    props.onRefresh();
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

  const closable = props.closable ?? true;

  return (
    <aside
      className="factory-drawer"
      id="factory-drawer"
      aria-labelledby="factory-outcome-title"
      data-testid="factory-decision-drawer"
      ref={props.drawerRef}
    >
      <header className="factory-drawer-v3__head">
        <div className="factory-drawer-v3__top">
          {contextInfo.prNumber !== undefined ? (
            <FactoryPrChip
              url={contextInfo.prUrl}
              number={contextInfo.prNumber}
              summary={prSummary}
              remote={isFactoryRowRemotePeer(row)}
            />
          ) : (
            <FactoryChip tone={prStateChip.tone} icon={row.pr ? <PullRequestIcon size={12} /> : undefined}>
              {prStateChip.label}
            </FactoryChip>
          )}
          <h2
            className="factory-drawer-v3__title"
            id="factory-outcome-title"
            tabIndex={-1}
            ref={props.titleRef}
          >
            {row.title}
          </h2>
          <div className="factory-drawer-v3__tools">
            <button
              className="factory-icon-button tooltip-target"
              type="button"
              aria-label={row.pr && !evidence ? "Read evidence" : "Refresh evidence"}
              data-tooltip={row.pr && !evidence ? "Read evidence" : "Refresh evidence"}
              disabled={props.busy || ((!!row.pr || props.trackedNumber !== undefined) && !props.online)}
              onClick={handleRecheckEvidence}
            >
              <RefreshIcon size={14} className={props.busy ? "factory-spin" : undefined} />
            </button>
            <button
              className="factory-icon-button tooltip-target"
              type="button"
              aria-label="Copy PR link"
              data-tooltip={copiedLink ? "Copied PR link" : "Copy PR link (C)"}
              disabled={!contextInfo.prUrl}
              onClick={handleCopyLink}
            >
              {copiedLink ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
            </button>
            {contextInfo.prUrl && props.unavailable !== "missing" ? (
              <a
                className="factory-icon-button tooltip-target"
                href={contextInfo.prUrl}
                target="_blank"
                rel="noreferrer"
                aria-label="Open on GitHub"
                data-tooltip="Open on GitHub (G)"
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
            {closable ? (
              <button
                className="factory-icon-button tooltip-target"
                type="button"
                aria-label="Close and return to the board"
                data-tooltip="Close drawer (Esc)"
                onClick={props.onClose}
              >
                <CloseIcon size={14} />
              </button>
            ) : null}
          </div>
        </div>
        <div className="factory-drawer-v3__meta">
          {props.showRepo && derivedQueueItem.projectLabel ? (
            <FactoryRepoPill label={derivedQueueItem.projectLabel} />
          ) : null}
          {(contextInfo.repoSlug ?? derivedQueueItem.repositorySlug ?? contextInfo.fallbackContext) ? (
            <span className="factory-mono">{contextInfo.repoSlug ?? derivedQueueItem.repositorySlug ?? contextInfo.fallbackContext}</span>
          ) : null}
          {row.branch?.branch ? (
            <span className="factory-mono">{row.branch.branch} → {derivedQueueItem.baseRef}</span>
          ) : null}
          {currentHeadOid ? (
            <span className="factory-mono" title={currentHeadOid}>@ {currentHeadOid.slice(0, 7)}</span>
          ) : null}
          {contextInfo.issueKey ? (
            <FactoryTrackerLink
              safeUrl={contextInfo.issueUrl}
              label={contextInfo.issueKey}
              trackerName={contextInfo.issueTrackerName}
              className="factory-mono"
              fallbackAs="code"
            />
          ) : null}
          {derivedQueueItem.isBot ? (
            <span className="factory-bot-pill">
              bot{derivedQueueItem.author ? ` · ${derivedQueueItem.author.replace(/\[bot\]$/i, "")}` : ""}
            </span>
          ) : null}
          {derivedQueueItem.hostLabel ? (
            <span className="factory-rail-host" data-live={derivedQueueItem.live ? "true" : "false"}>
              {derivedQueueItem.hostLabel}
            </span>
          ) : null}
        </div>
      </header>

      <div className="factory-drawer-v3__scroll">
        <FactoryProofStrip key={derivedQueueItem.id} item={derivedQueueItem} loading={props.busy && !evidence && Boolean(row.pr)} />

        <FactoryDecisionCard
          item={derivedQueueItem}
          runtime={effectiveRuntime}
          nextAction={nextAction}
          ownerThreadTitle={ownerThread?.displayTitle}
          ownerThreadRef={ownerThread?.threadRef}
          ownerThreadOffline={Boolean(ownerThread?.offline)}
          ownerHostLabel={ownerThread?.hostLabel ?? effectiveHostLabel}
          canApproveSpec={canApproveSpec}
          canApproveCommit={canApproveCommit}
          canMerge={Boolean(props.mergePullRequest)}
          canMarkReady={Boolean(props.markPullRequestReady)}
          autopilotBusy={Boolean(props.autopilotBusy)}
          prepBusy={prepBusy}
          feedbackOpen={feedbackOpen}
          feedbackText={prepFeedback}
          onFeedbackOpenChange={setFeedbackOpen}
          onFeedbackTextChange={setPrepFeedback}
          onSendFeedback={effectiveTarget && props.submitPreparation ? () => void handleSendStandaloneFeedback() : undefined}
          onAckChange={(checked) => {
            if (props.onAckChange) props.onAckChange(checked);
            else setLocalRuntime((prev) => ({ ...prev, ack: checked }));
          }}
          onMethodChange={(method) => {
            if (props.onMethodChange) props.onMethodChange(method);
            else setLocalRuntime((prev) => ({ ...prev, method }));
          }}
          onMerge={() => void handleDirectMerge()}
          onMarkReady={() => void handleMarkReady()}
          onDispatchNext={(action) => void dispatchNextAction({ action, label: nextAction?.type === "dispatch" ? nextAction.label : action })}
          onApproveSpec={run && props.onApproveSpec ? () => props.onApproveSpec!(run.id) : undefined}
          onApproveCommit={run?.seats && props.onApproveCommit
            ? () => props.onApproveCommit!(run.id, run.seats!.commitOid)
            : undefined}
          onTakeOverRun={run && props.onTakeOverRun ? () => props.onTakeOverRun!(run.id) : undefined}
          onPauseRun={run && props.onPauseRun ? () => props.onPauseRun!(run.id) : undefined}
          onResumeRun={run && props.onResumeRun ? () => props.onResumeRun!(run.id) : undefined}
          onSnooze={() => {
            if (props.onSnooze) props.onSnooze();
            else setLocalRuntime((prev) => ({
              ...prev,
              phase: "snoozed",
              snoozedHeadOid: currentHeadOid,
              tombLabel: "Snoozed until head changes",
            }));
          }}
          onUnsnooze={() => {
            if (props.onUnsnooze) props.onUnsnooze();
            else setLocalRuntime((prev) => ({ ...prev, phase: "idle", snoozedHeadOid: undefined, snoozedUntil: undefined }));
          }}
          onOpenThread={ownerThread?.threadRef ? () => open(ownerThread.threadRef) : undefined}
          onOpenRevertThread={(threadRef) => open(threadRef)}
          onRecheck={handleRecheckEvidence}
          onNextItem={props.onNextItem}
          onRevertBrief={props.onRevertBrief}
          onClosePr={props.onClosePr}
          closePrBusy={props.closePrBusy}
          autopilotOff={props.autopilotOff}
          onSetupSemiAuto={props.onSetupSemiAuto}
        />

        {props.postPrWorkflow && props.postPrWorkflow.steps.length > 0 && ownerThread?.threadRef ? (
          <section className="factory-postpr-workflow" data-testid="factory-postpr-workflow" aria-label="Post-PR workflow steps">
            <div className="factory-postpr-workflow__head">
              <span className="factory-postpr-workflow__eyebrow">
                WORKFLOW · {props.postPrWorkflow.workflowName}
              </span>
              <span className="factory-postpr-workflow__meta">Post-PR steps</span>
            </div>
            <div className="factory-postpr-workflow__steps">
              {props.postPrWorkflow.steps.map((step) => {
                const running = postPrStepBusyId === step.id;
                const sent = Boolean(postPrStepDoneIds[step.id]);
                return (
                  <button
                    key={step.id}
                    type="button"
                    className="button button--secondary factory-btn--sm factory-postpr-workflow__btn"
                    disabled={running || Boolean(postPrStepBusyId)}
                    data-testid={`factory-postpr-step-${step.id}`}
                    onClick={() => {
                      setPostPrStepBusyId(step.id);
                      setNavigationError("");
                      void props.postPrWorkflow!.onRunStep(step).then(
                        () => {
                          if (!mountedRef.current) return;
                          setPostPrStepDoneIds((prev) => ({ ...prev, [step.id]: true }));
                        },
                        (cause) => {
                          if (!mountedRef.current) return;
                          setNavigationError(formatFactoryError(cause, `Could not run ${step.label}.`));
                        },
                      ).finally(() => {
                        if (mountedRef.current) setPostPrStepBusyId(null);
                      });
                    }}
                  >
                    {running ? `Starting ${step.label}…` : sent ? `✓ ${step.label}` : `Run ${step.label}`}
                  </button>
                );
              })}
            </div>
          </section>
        ) : null}

        {navigationError ? (
          <p className="factory-warning factory-drawer__nav-error" role="alert">
            {navigationError}
          </p>
        ) : null}

        <FactoryTabs
          idPrefix={DRAWER_ID_PREFIX}
          ariaLabel="Decision detail"
          tabs={tabs}
          value={activeTab}
          onChange={setActiveTab}
        />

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
            queueItem={derivedQueueItem}
            evidence={evidence}
            change={props.change}
            currentHeadOid={currentHeadOid}
            stale={stale}
            unavailable={props.unavailable}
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
            change={props.change}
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
      </div>
      <FactoryActionBarHost />
    </aside>
  );
}

function OverviewTabPanel(props: {
  row: FactoryRow;
  queueItem: FactoryQueueItem;
  evidence?: FactoryEvidenceSnapshot;
  change?: FactoryChangeSummary;
  currentHeadOid?: string;
  stale?: string;
  unavailable?: "missing" | "mismatch" | "revision_changed";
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
  onCompare: () => void;
  onApproveSpec?: () => void;
  onApproveCommit?: () => void;
  onOpenThread: (reference: string) => void;
}) {
  const { row } = props;
  const run = row.run;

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

      {run?.clientMergeQueue ? (
        <p className="factory-context">
          Client auto-merge ({run.clientMergeQueue.status}) pinned to{" "}
          <code className="factory-mono">{run.clientMergeQueue.headOid.slice(0, 7)}</code>
          {run.clientMergeQueue.lastReason ? ` — ${run.clientMergeQueue.lastReason}` : ""}.
        </p>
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

      {props.canCompare || props.trackedNumber !== undefined ? (
        <div className="factory-decision__evidence-actions">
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
        </div>
      ) : null}

      {run?.seats ? (
        <section className="factory-sect" aria-labelledby="factory-ov-seats">
          <div className="factory-sect__h">
            <h3 id="factory-ov-seats">Owner approval</h3>
            {props.currentHeadOid ? (
              <span className="factory-sect__aside">
                at head <code>{props.currentHeadOid.slice(0, 7)}</code>
              </span>
            ) : null}
          </div>
          <SeatDetailsNote seats={run.seats} />
        </section>
      ) : null}

      {row.pr ? (
        <LandingRiskSection risk={props.queueItem.rollbackRisk} />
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
  change?: FactoryChangeSummary;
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
      {run?.conditionalMergeGate?.publication && (
        <PublishedStageTrace key={run.conditionalMergeGate.id} gate={run.conditionalMergeGate}
          head={row.pr?.revision?.headOid} base={row.pr?.revision?.baseOid} />
      )}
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

        {row.pr && props.change ? (() => {
          const score = landingRisk(props.change, evidence, !!evidence && rollupPassedAtHead(row.pr, evidence));
          const low = score.range.low.toFixed(2);
          const high = score.range.high.toFixed(2);
          return (
            <p className="factory-evidence-score" data-testid="factory-raw-landing-score">
              Model landing score {low === high ? low : `${low}–${high}`} of 3 (raw evidence; the Rollback &amp; risk tile is the decision surface).
            </p>
          );
        })() : null}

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

function LandingRiskSection(props: {
  risk: FactoryQueueItem["rollbackRisk"];
}) {
  const { risk } = props;
  return (
    <section className="factory-sect factory-risk-card" aria-label="Landing risk">
      <div className="factory-risk-head">
        <h3 className="factory-risk-head__eyebrow">Landing risk</h3>
        <strong className="factory-risk-head__word" data-tone={risk.tone}>{risk.word}</strong>
        <span className="factory-risk-head__value">{risk.value}</span>
      </div>
      <ul className="factory-risk-reasons">
        {risk.reasons.map((reason, index) => (
          <li key={index}>{reason}</li>
        ))}
      </ul>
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
