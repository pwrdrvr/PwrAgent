import { useState, type RefObject } from "react";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRun, FactoryRunStep } from "@pwragent/shared/factory-autopilot";
import { canonicalRepositoryKeyFromPrUrl } from "@pwragent/shared/factory-federation";
import type {
  FactoryChangeSummary,
  FactoryEvidenceSnapshot,
  FactoryLocalPullRequestState,
  FactoryReceiptProjection,
} from "@pwragent/shared/factory-projection";
import type { FactoryWorkItem } from "@pwragent/shared/factory-work-item";
import { formatRelativeTime } from "../navigation/thread-time";
import { FactoryObservationTime } from "./FactoryObservationTime";
import { FactoryTrackView } from "./FactoryTrackView";
import {
  factoryKanbanColumn, factoryTrack, RECEIPT_STATUS, revisionNotice, rollupPassedAtHead, trackingLabel, type FactoryRevision, type FactoryRow,
} from "./factory-board";
import { rememberFactoryHandoff } from "./factory-handoffs";
import { landingRisk, RISK_LABELS, type RiskBand } from "./factory-landing-risk";
import type { factoryTaskStarter } from "./factory-start-task";
import {
  assessmentMessage,
  factoryThreadTargetUrl,
  formatFactoryError,
  isFactoryThreadOffline,
  parseFactoryThreadTarget,
  prepareForFinalMerge,
  preparationMessage,
  type SubmitPreparation,
} from "./prepare-for-merge";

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
  taskStarter?: () => ReturnType<typeof factoryTaskStarter>;
}) {
  const { row, evidence, expected } = props;
  const run = row.run;
  const [navigationError, setNavigationError] = useState("");
  const [prepFeedback, setPrepFeedback] = useState("");
  const [showPrepNote, setShowPrepNote] = useState(false);
  const [prepBusy, setPrepBusy] = useState<"prepare" | "assess">();
  const [prepReceipt, setPrepReceipt] = useState<{
    action: "prepare" | "assess";
    label: string;
    threadRef: string;
    error?: string;
    headOid?: string;
  }>();
  const revision = evidence?.revision ?? (row.branch
    ? { headOid: row.branch.headOid, baseOid: row.branch.baseOid }
    : run?.headOid ? { headOid: run.headOid, baseOid: run.baseOid ?? "" } : undefined);
  const stale = evidence && revisionNotice(evidence.revisionState);
  const moved = !!row.compared || (!!evidence && evidence.revisionState !== "current")
    || (!!expected && !!revision && (expected.headOid !== revision.headOid || expected.baseOid !== revision.baseOid));
  const activeThreadRef = run?.threads.steward ?? run?.threads.reviewer ?? run?.threads.verifier
    ?? run?.threads.builder ?? run?.threads.spec;

  const prThreads = row.pr?.localState?.threads ?? [];
  const candidateRef = row.linkedThread?.threadRef ?? (prThreads.length === 1 ? prThreads[0]?.threadRef : undefined);
  const candidateThread = candidateRef ? prThreads.find((candidate) => candidate.threadRef === candidateRef) : undefined;
  const candidateOffline = candidateThread ? isFactoryThreadOffline(candidateThread) : false;
  const candidateTarget = candidateOffline ? undefined : parseFactoryThreadTarget(candidateRef);
  const createdTarget = parseFactoryThreadTarget(prepReceipt?.threadRef);
  const effectiveTarget = candidateTarget ?? createdTarget;
  const effectiveHostLabel = candidateThread?.instanceLabel ?? candidateThread?.instanceId;
  const currentHeadOid = revision?.headOid ?? row.pr?.revision?.headOid;
  const alreadyPreparedForHead = Boolean(
    prepReceipt && !prepReceipt.error && prepReceipt.action === "prepare" && prepReceipt.headOid === currentHeadOid,
  );
  // Never offer a duplicate local worktree when any local or federated peer owns a thread.
  const canCreateWorktree = Boolean(
    row.pr?.lifecycle === "open" && row.pr.firstParty && !candidateRef && !createdTarget
    && prThreads.length === 0 && props.taskStarter,
  );
  const canDispatchPr = Boolean(
    row.pr?.lifecycle === "open" && row.pr.firstParty && props.unavailable !== "missing"
    && ((effectiveTarget && props.submitPreparation) || canCreateWorktree),
  );
  const prepareDisabled = Boolean(
    prepBusy
    || (alreadyPreparedForHead && (!prepFeedback.trim() || !props.submitPreparation))
    || (!effectiveTarget && !canCreateWorktree),
  );
  const isReadyToLand = factoryKanbanColumn({ ...row, evidence: evidence ?? row.evidence }) === "Ready to land";

  async function dispatchDrawerPr(action: "prepare" | "assess") {
    if (!row.pr || prepBusy) return;
    if (action === "prepare" && alreadyPreparedForHead && !prepFeedback.trim()) return;
    setPrepBusy(action);
    setNavigationError("");
    try {
      const pr = row.pr;
      const repositoryKey = canonicalRepositoryKeyFromPrUrl(pr.url);
      if (action === "prepare" && !effectiveTarget && canCreateWorktree && props.taskStarter) {
        const start = await props.taskStarter();
        const result = await start(preparationMessage(pr.url, prepFeedback), true);
        const problem = result.turnStartFailure?.message ?? result.codexEnvironmentStartupFailure?.message
          ?? result.codexSkillProfilePersistenceFailure?.message;
        const threadRef = buildThreadUrl(result);
        void rememberFactoryHandoff(props.projectKey, pr, threadRef, {
          delivery: problem ? "attention" : "new_worktree",
          hasFeedback: Boolean(prepFeedback.trim()),
        });
        setPrepReceipt({
          action: "prepare",
          label: problem ? "Thread needs attention" : "Started in new worktree",
          threadRef,
          error: problem ? formatFactoryError(problem, problem) : undefined,
          headOid: currentHeadOid,
        });
        if (!problem) setPrepFeedback("");
        setShowPrepNote(false);
        return;
      }
      if (!effectiveTarget || !props.submitPreparation) {
        throw new Error("Choose an owning thread to send this action.");
      }
      const receipt = action === "prepare"
        ? await prepareForFinalMerge(props.submitPreparation, effectiveTarget, pr.url, prepFeedback)
        : await props.submitPreparation({ ...effectiveTarget, input: [{ type: "text", text: assessmentMessage(pr.url) }] });
      const threadRef = factoryThreadTargetUrl(effectiveTarget);
      const started = receipt.queueStatus === "started";
      const remoteInstanceId = effectiveTarget.federationTarget?.scope === "remote"
        ? effectiveTarget.federationTarget.instanceId
        : undefined;
      void rememberFactoryHandoff(props.projectKey ?? (repositoryKey ? `repo:${repositoryKey}` : undefined), pr, threadRef, {
        delivery: started ? "started" : "queued",
        hasFeedback: action === "prepare" && Boolean(prepFeedback.trim()),
      });
      const hostSuffix = remoteInstanceId && effectiveHostLabel ? ` on ${effectiveHostLabel}` : "";
      setPrepReceipt({
        action,
        label: action === "assess"
          ? (started ? `Assessment · Started in thread${hostSuffix}` : `Assessment · Queued in thread${hostSuffix}`)
          : (started ? `Started in thread${hostSuffix}` : `Queued in thread${hostSuffix}`),
        threadRef,
        headOid: currentHeadOid,
      });
      if (action === "prepare") setPrepFeedback("");
      setShowPrepNote(false);
    } catch (cause) {
      setNavigationError(formatFactoryError(cause, "Could not send action to thread."));
    } finally {
      setPrepBusy(undefined);
    }
  }

  return (
    <aside className="factory-drawer" id="factory-drawer" aria-labelledby="factory-outcome-title" ref={props.drawerRef}>
      <div className="factory-drawer-top">
        <span className="factory-context">{row.context}</span>
        <button className="button button--secondary" type="button" onClick={props.onClose}>Back to board</button>
      </div>
      <h2 id="factory-outcome-title" tabIndex={-1} ref={props.titleRef}>{row.title}</h2>
      <FactoryTrackView track={factoryTrack({ ...row, evidence: evidence ?? row.evidence })} />
      <p className="factory-reason"><strong>{row.lane}</strong> · {row.reason}</p>
      {row.branch ? <TrackingRecord item={row.branch.workItem} /> : null}
      {stale && stale !== row.reason ? <p className="factory-warning">{stale}</p> : null}
      {props.unavailable ? (
        <p className="factory-warning">{props.unavailable === "mismatch"
          ? "The selected PR does not match the local branch and target."
          : props.unavailable === "revision_changed" ? "Evidence for the current revision is unavailable."
            : "GitHub did not confirm this selection."}</p>
      ) : null}

      {row.pr?.localState ? (
        <LocalThreadsSection localState={row.pr.localState} onOpenThread={open} />
      ) : null}

      {run?.triage ? <TriageSummarySection run={run} /> : null}

      {run?.spec.required ? (
        <SpecGateSection
          run={run}
          busy={Boolean(props.autopilotBusy)}
          onApproveSpec={props.onApproveSpec && run.stage === "spec" && !run.spec.approved
            && run.status !== "paused" && run.status !== "taken_over"
            ? () => props.onApproveSpec!(run.id)
            : undefined}
          onOpenThread={open}
        />
      ) : null}

      {run?.verification?.artifacts.length ? <VerificationArtifactsSection run={run} /> : null}

      {run?.seats ? (
        <ApprovalGateSection
          run={run}
          busy={Boolean(props.autopilotBusy)}
          onApprove={props.onApproveCommit && run.headOid === run.seats.commitOid && !run.seats.satisfied
            && run.status !== "taken_over"
            ? () => props.onApproveCommit!(run.id, run.seats!.commitOid)
            : undefined}
        />
      ) : null}

      {run?.postMerge ? <PostMergeSection run={run} /> : null}

      {run ? (
        <RunTimelineSection
          run={run}
          busy={Boolean(props.autopilotBusy)}
          activeThreadRef={activeThreadRef}
          onPause={props.onPauseRun ? () => props.onPauseRun!(run.id) : undefined}
          onResume={props.onResumeRun ? () => props.onResumeRun!(run.id) : undefined}
          onTakeOver={props.onTakeOverRun ? () => props.onTakeOverRun!(run.id) : undefined}
          onOpenThread={open}
        />
      ) : null}

      {revision || row.compared || evidence?.mergeCommitOid ? (
        // Open when a revision moved: then the object IDs are the story.
        <details className="factory-revisions-fold" open={moved}>
          <summary>Revisions{revision?.headOid ? ` · head ${revision.headOid.slice(0, 7)}` : ""}</summary>
          {revision ? (
            <dl className="factory-revisions">
              <Revision label={row.pr ? "PR head" : "Local head"} value={revision.headOid} />
              <Revision label={row.pr ? "Target base" : "Local base"} value={revision.baseOid || undefined} />
              {expected && expected.headOid !== revision.headOid ? <Revision label="Earlier head" value={expected.headOid} /> : null}
              {expected && expected.baseOid !== revision.baseOid ? <Revision label="Earlier base" value={expected.baseOid} /> : null}
            </dl>
          ) : null}
          {row.compared ? (
            <dl className="factory-revisions">
              <Revision label="Published head at comparison" value={row.compared.headOid} />
              <Revision label="Published target at comparison" value={row.compared.baseOid} />
            </dl>
          ) : null}
          {evidence?.mergeCommitOid ? <dl className="factory-revisions"><Revision label="Merge commit" value={evidence.mergeCommitOid} /></dl> : null}
        </details>
      ) : null}
      {row.pr && props.change ? (
        <LandingRisk change={props.change} evidence={evidence}
          rollupPassed={!!evidence && rollupPassedAtHead(row.pr, evidence)} />
      ) : null}

      <section className="factory-drawer-section" aria-label="Available actions">
        <h3>Available actions</h3>
        <div className="factory-actions">
          {canDispatchPr && row.pr ? (
            <>
              <button
                className={alreadyPreparedForHead && !prepFeedback.trim() ? "button button--secondary" : "button button--primary"}
                type="button"
                disabled={prepareDisabled}
                onClick={() => void dispatchDrawerPr("prepare")}
              >
                {prepBusy === "prepare"
                  ? "Sending…"
                  : prepReceipt?.error && createdTarget
                    ? `Retry prepare #${row.pr.number}`
                    : alreadyPreparedForHead && !prepFeedback.trim()
                      ? `Prepared #${row.pr.number}`
                      : `Prepare #${row.pr.number} for final merge`}
              </button>
              {effectiveTarget && props.submitPreparation ? (
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={Boolean(prepBusy)}
                  onClick={() => void dispatchDrawerPr("assess")}
                >
                  {prepBusy === "assess" ? "Sending…" : "Request review & risk assessment"}
                </button>
              ) : null}
              <button
                className="button button--secondary"
                type="button"
                aria-expanded={showPrepNote}
                onClick={() => setShowPrepNote((value) => !value)}
              >
                {showPrepNote ? "Hide feedback" : prepFeedback.trim() ? "Edit feedback" : "Add feedback"}
              </button>
            </>
          ) : null}
          {row.pr && props.unavailable !== "missing" ? (
            <a className="button button--secondary" href={row.pr.url} target="_blank" rel="noreferrer">Open on GitHub</a>
          ) : null}
          {row.linkedThread ? (
            <button
              className="button button--secondary"
              type="button"
              onClick={() => void open(row.linkedThread!.threadRef)}
            >
              Open thread
            </button>
          ) : null}
          <button className="button button--secondary" type="button" onClick={() => props.onRefresh()}
            disabled={props.busy || ((!!row.pr || props.trackedNumber !== undefined) && !props.online)}>
            {row.pr && !evidence ? "Read evidence" : "Refresh evidence"}
          </button>
          {props.canCompare || props.trackedNumber !== undefined ? (
            <button className="button button--secondary" type="button" onClick={props.onCompare} disabled={props.busy || !props.online}>
              {props.trackedNumber === undefined ? "Compare with local branch" : `Compare tracked PR #${props.trackedNumber}`}
            </button>
          ) : null}
        </div>
        {canDispatchPr && showPrepNote && row.pr ? (
          <div className="factory-drawer-feedback">
            <input
              className="settings-input"
              aria-label={`Feedback for #${row.pr.number}`}
              placeholder="Optional feedback to include when preparing this PR…"
              value={prepFeedback}
              onChange={(event) => setPrepFeedback(event.target.value)}
            />
          </div>
        ) : null}
        {prepReceipt ? (
          <div className="factory-drawer-receipt" role="status">
            <span className="factory-card-pill" data-tone={prepReceipt.error ? "warning" : "success"}>{prepReceipt.label}</span>
            <button type="button" className="button button--secondary" onClick={() => open(prepReceipt.threadRef)}>
              Open thread
            </button>
            {prepReceipt.error ? <span className="factory-warning" role="alert">{prepReceipt.error}</span> : null}
          </div>
        ) : null}
        {run?.clientMergeQueue ? (
          <p>
            Client auto-merge ({run.clientMergeQueue.status}) pinned to{" "}
            <code>{run.clientMergeQueue.headOid.slice(0, 7)}</code>
            {run.clientMergeQueue.lastReason ? ` — ${run.clientMergeQueue.lastReason}` : ""}.
          </p>
        ) : null}
        {row.pr ? (
          <p>
            {run?.postMerge?.revertCommitOid
              ? `Merged PR was reverted on main (${run.postMerge.revertCommitOid.slice(0, 7)}).`
              : row.pr.lifecycle === "merged"
                ? "Merged into the target branch."
                : run?.queuedInMergeQueue
                  ? "Queued in GitHub's protected merge queue."
                  : isReadyToLand
                    ? "Checks passed and review is settled. Ready for your final merge decision on GitHub or in Project to-dos."
                    : "Landing unavailable. Independent review clearance and exact integration evidence are required."}
          </p>
        ) : null}
      </section>

      <section className="factory-drawer-section" aria-label="Owner evidence">
        <h3>Evidence</h3>
        {props.observedAt !== undefined ? <FactoryObservationTime label="GitHub evidence observed" value={props.observedAt} /> : null}
        {evidence ? (
          <>
            <dl className="factory-revisions">
              <Revision label="CI" value={ciLabels[evidence.ci]} />
              <Revision label="Review" value={reviewLabels[evidence.review]} />
            </dl>
            <CheckSelection key={props.checks?.join("\n")} checks={props.checks ?? []} disabled={props.busy || !props.online}
              onApply={props.onRefresh} />
          </>
        ) : null}
        {navigationError ? <p role="alert">{navigationError}</p> : null}
        <ReceiptList receipts={evidence?.receipts ?? []} onOpenThread={open} />
        {row.branch ? (
          <>
            <FactoryObservationTime label="Local branch observed" value={row.branch.authority.observedAt} />
            <ReceiptList receipts={row.branch.receipts} onOpenThread={open} heading={row.pr ? "Local branch reviews" : undefined} />
          </>
        ) : null}
        {!evidence && !row.branch?.receipts.length ? (
          <p>{row.pr ? "Pull request evidence has yet to be confirmed." : "No review evidence was confirmed for this branch."}</p>
        ) : null}
      </section>
    </aside>
  );

  function open(reference: string) {
    setNavigationError("");
    void props.openThread(reference).catch(() => setNavigationError("Could not open the evidence thread."));
  }
}

function LocalThreadsSection(props: {
  localState: FactoryLocalPullRequestState;
  onOpenThread: (reference: string) => void;
}) {
  const { localState } = props;
  if (localState.threads.length === 0 && !localState.managedReview) return null;
  const reviewLabel = localState.managedReview === "running"
    ? "Managed review running"
    : localState.managedReview === "settled"
      ? "Managed review settled at current head"
      : localState.managedReview === "open_findings"
        ? `${localState.openReviewFindings ?? 1} open managed review ${(localState.openReviewFindings ?? 1) === 1 ? "finding" : "findings"}`
        : undefined;

  return (
    <section className="factory-drawer-section" aria-label="Linked PwrAgent threads">
      <div className="factory-timeline-header">
        <h3>PwrAgent activity</h3>
        {reviewLabel ? <span className="factory-context">{reviewLabel}</span> : null}
      </div>
      {localState.threads.length > 0 ? (
        <ul className="factory-linked-threads">
          {localState.threads.map((thread) => {
            const target = parseThreadUrl(thread.threadRef);
            const canOpen = Boolean(target?.backend && !target.profile);
            const offline = isFactoryThreadOffline(thread);
            const hostLabel = thread.instanceLabel ?? thread.instanceId;
            const stateLabel = offline
              ? "Offline"
              : thread.running
                ? (hostLabel ? `Running on ${hostLabel}` : "Agent running")
                : thread.settled
                  ? "Settled"
                  : thread.snoozed
                    ? "Snoozed"
                    : "Active";
            const stateTone = offline ? "warning" : thread.running ? "accent" : "neutral";
            return (
              <li key={thread.threadRef} className="factory-linked-thread">
                <div className="factory-linked-thread__info">
                  <span className="factory-card-pill" data-tone={stateTone}>
                    {thread.running && !offline ? <span className="factory-card-live-dot" aria-hidden="true" /> : null}
                    {stateLabel}
                  </span>
                  {hostLabel && (!thread.running || offline) ? (
                    <span className="factory-card-pill" data-tone={offline ? "warning" : "neutral"}>{hostLabel}</span>
                  ) : null}
                  <code className="factory-linked-thread__id">{thread.title ?? target?.threadId ?? thread.threadRef}</code>
                </div>
                {canOpen ? (
                  <button
                    className="button button--secondary"
                    type="button"
                    onClick={() => props.onOpenThread(thread.threadRef)}
                  >
                    Open thread
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

function TriageSummarySection({ run }: { run: FactoryRun }) {
  const triage = run.triage;
  if (!triage) return null;
  const probEntries = Object.entries(triage.probabilities);
  return (
    <section className="factory-drawer-section" aria-label="Triage">
      <div className="factory-timeline-header">
        <h3>Jev triage</h3>
        <span className="factory-context">
          Route: <code>{triage.route}</code>
          {triage.overriddenBySensitive ? ` (overrode ${triage.rawRoute})` : ""}
        </span>
      </div>
      <dl className="factory-revisions">
        <div><dt>Kind</dt><dd><code>{triage.kind}</code></dd></div>
        <div><dt>Sensitive</dt><dd><code>{triage.sensitive}</code></dd></div>
        <div>
          <dt>Spec needed</dt>
          <dd>
            <code>{triage.specNeeded.toFixed(2)}</code> (threshold {run.policy.triage.specNeededThreshold.toFixed(2)})
          </dd>
        </div>
        {triage.duplicateOf !== "none" ? (
          <div><dt>Duplicate of</dt><dd><code>{triage.duplicateOf}</code></dd></div>
        ) : null}
        {triage.labelWritten ? (
          <div><dt>Label written</dt><dd><code>{triage.labelWritten}</code></dd></div>
        ) : null}
      </dl>
      {probEntries.length > 0 ? (
        <details className="factory-revisions-fold">
          <summary>Logged probabilities</summary>
          <dl className="factory-revisions">
            {probEntries.map(([question, dist]) => (
              <div key={question}>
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
        </details>
      ) : null}
    </section>
  );
}

function SpecGateSection(props: {
  run: FactoryRun;
  busy: boolean;
  onApproveSpec?: () => void;
  onOpenThread: (reference: string) => void;
}) {
  const { spec } = props.run;
  const threadTarget = spec.threadRef ? parseThreadUrl(spec.threadRef) : undefined;
  const canOpen = Boolean(threadTarget?.backend && !threadTarget.profile);
  return (
    <section className="factory-drawer-section" aria-label="Specification gate">
      <div className="factory-timeline-header">
        <h3>Specification gate</h3>
        <span className="factory-context">
          {spec.approved ? `Approved by ${spec.approvedBy ?? "operator"}` : "Waiting for human approval"}
        </span>
      </div>
      {spec.openQuestions ? (
        <p className="factory-timeline-detail">
          {spec.openQuestions} open {spec.openQuestions === 1 ? "question" : "questions"} in the draft spec.
        </p>
      ) : null}
      <div className="factory-actions">
        {props.onApproveSpec ? (
          <button className="button button--primary" type="button" onClick={props.onApproveSpec} disabled={props.busy}>
            Approve spec &amp; start builder
          </button>
        ) : null}
        {spec.specPrUrl && spec.specPrUrl.startsWith("https://github.com/") ? (
          <a className="button button--secondary" href={spec.specPrUrl} target="_blank" rel="noreferrer">
            View spec PR
          </a>
        ) : null}
        {canOpen && spec.threadRef ? (
          <button className="button button--secondary" type="button" onClick={() => props.onOpenThread(spec.threadRef!)}>
            Open spec thread
          </button>
        ) : null}
      </div>
    </section>
  );
}

function VerificationArtifactsSection({ run }: { run: FactoryRun }) {
  const verification = run.verification;
  if (!verification?.artifacts.length) return null;
  return (
    <section className="factory-drawer-section" aria-label="Verification artifacts">
      <div className="factory-timeline-header">
        <h3>Verification artifacts</h3>
        <span className="factory-context">
          Head <code>{verification.headOid.slice(0, 7)}</code> · {verification.verifierPassed ? "Passed" : "Recorded"}
        </span>
      </div>
      <ul className="factory-sensitive">
        {verification.artifacts.map((artifact, index) => (
          <li key={`${artifact.kind}:${artifact.label}:${index}`}>
            [{artifact.kind}] {artifact.label}
            {artifact.reference ? ` · ${artifact.reference}` : ""}
          </li>
        ))}
      </ul>
    </section>
  );
}

function ApprovalGateSection(props: {
  run: FactoryRun;
  busy: boolean;
  onApprove?: () => void;
}) {
  const seats = props.run.seats;
  if (!seats) return null;
  const shortSha = seats.commitOid.slice(0, 7);
  const humanApprovals = seats.approvals.filter((a) => a.actorKind === "human" && a.commitOid === seats.commitOid);
  const agentApprovals = seats.approvals.filter((a) => a.actorKind === "agent" && a.commitOid === seats.commitOid);

  return (
    <section className="factory-drawer-section" aria-label="Approval seats">
      <div className="factory-timeline-header">
        <h3>Approval seats</h3>
        <span className="factory-context">
          <code>{seats.filledSeats}/{seats.requiredSeats}</code> human seats · commit <code>{shortSha}</code>
        </span>
      </div>
      <div className="factory-seats-row">
        {seats.requiredSeats === 0 ? (
          <span className="factory-seat-pill" data-state="satisfied">
            0 human seats required · eligible to enqueue
          </span>
        ) : (
          Array.from({ length: seats.requiredSeats }, (_, index) => {
            const filled = humanApprovals[index];
            return (
              <span key={index} className="factory-seat-pill" data-state={filled ? "satisfied" : "open"}>
                {filled ? `✓ ${filled.actor}` : `Seat ${index + 1} · Open`}
              </span>
            );
          })
        )}
      </div>
      {seats.reasons.length ? (
        <p className="factory-timeline-detail">{seats.reasons.join(" ")}</p>
      ) : null}
      {seats.alwaysHumanMatches.length ? (
        <p className="factory-context">
          Always-human paths: <code>{seats.alwaysHumanMatches.join(", ")}</code>
        </p>
      ) : null}
      <p className="factory-context">
        Agent approvals never fill a seat
        {agentApprovals.length ? ` (${agentApprovals.length} agent approval${agentApprovals.length === 1 ? "" : "s"} ignored)` : ""}.
        Approval covers commit <code>{shortSha}</code> only; any push clears it.
      </p>
      {props.onApprove ? (
        <div className="factory-actions">
          <button className="button button--primary" type="button" onClick={props.onApprove} disabled={props.busy}>
            Record human approval for {shortSha}
          </button>
        </div>
      ) : null}
    </section>
  );
}

function PostMergeSection({ run }: { run: FactoryRun }) {
  const postMerge = run.postMerge;
  if (!postMerge) return null;
  return (
    <section className="factory-drawer-section" aria-label="After merge">
      <div className="factory-timeline-header">
        <h3>After merge</h3>
        <span className="factory-context">
          {postMerge.revertCommitOid
            ? `Reverted (${postMerge.revertCommitOid.slice(0, 7)})`
            : postMerge.mergeCommitOid
              ? `Merged (${postMerge.mergeCommitOid.slice(0, 7)})`
              : "Merged"}
        </span>
      </div>
      <dl className="factory-revisions">
        <div>
          <dt>Requester</dt>
          <dd>{postMerge.requesterNotifiedAt ? "Notified" : "Pending"}</dd>
        </div>
        <div>
          <dt>Changelog</dt>
          <dd>{postMerge.changelogAppendedAt ? (postMerge.changelogEntry ?? "Updated") : "Not updated"}</dd>
        </div>
        {postMerge.revertCommitOid ? (
          <div>
            <dt>Revert on main</dt>
            <dd>
              <code>{postMerge.revertCommitOid.slice(0, 7)}</code>
              {postMerge.revertSubject ? ` — ${postMerge.revertSubject}` : ""}
            </dd>
          </div>
        ) : null}
        {postMerge.evalCaseId ? (
          <div>
            <dt>Review eval case</dt>
            <dd><code>{postMerge.evalCaseId}</code></dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}

function RunTimelineSection(props: {
  run: FactoryRun;
  busy: boolean;
  activeThreadRef?: string;
  onPause?: () => void;
  onResume?: () => void;
  onTakeOver?: () => void;
  onOpenThread: (reference: string) => void;
}) {
  const { run } = props;
  const canControl = run.status !== "taken_over" && run.status !== "completed" && run.status !== "cancelled";
  const canPause = canControl && run.status !== "paused";
  const canResume = run.status === "paused";
  const threadTarget = props.activeThreadRef ? parseThreadUrl(props.activeThreadRef) : undefined;
  const canOpenThread = Boolean(threadTarget?.backend && !threadTarget.profile);

  return (
    <section className="factory-drawer-section" aria-label="Run timeline">
      <div className="factory-timeline-header">
        <h3>Run timeline</h3>
        <span className="factory-context">
          Mode: <code>{run.policy.autopilot.mode}</code>
          {run.review.round > 0
            ? ` · Review ${run.review.round}/${run.review.maxRounds}${run.review.lastReviewDiffScope === "new_diff" ? " (new diff)" : ""}`
            : ""}
          {(run.review.pendingComments?.length ?? 0) > 0
            ? ` · ${run.review.pendingComments!.length} comment${run.review.pendingComments!.length === 1 ? "" : "s"}`
            : ""}
          {run.spendUsd > 0 ? ` · $${run.spendUsd.toFixed(2)}` : ""}
        </span>
      </div>
      {canControl || canResume || canOpenThread ? (
        <div className="factory-actions factory-run-controls">
          {canPause && props.onPause ? (
            <button className="button button--secondary" type="button" onClick={props.onPause} disabled={props.busy}>
              Pause run
            </button>
          ) : null}
          {canResume && props.onResume ? (
            <button className="button button--secondary" type="button" onClick={props.onResume} disabled={props.busy}>
              Resume run
            </button>
          ) : null}
          {canControl && props.onTakeOver ? (
            <button className="button button--secondary" type="button" onClick={props.onTakeOver} disabled={props.busy}>
              Take over
            </button>
          ) : null}
          {canOpenThread && props.activeThreadRef ? (
            <button className="button button--secondary" type="button" onClick={() => props.onOpenThread(props.activeThreadRef!)}>
              Open {run.activeRole ? `${run.activeRole.toLowerCase()} ` : ""}thread
            </button>
          ) : null}
        </div>
      ) : null}
      <ol className="factory-timeline">
        {run.steps.map((step) => (
          <TimelineStep key={step.id} step={step} onOpenThread={props.onOpenThread} />
        ))}
      </ol>
    </section>
  );
}

function TimelineStep({ step, onOpenThread }: { step: FactoryRunStep; onOpenThread: (reference: string) => void }) {
  const threadTarget = step.threadRef ? parseThreadUrl(step.threadRef) : undefined;
  const canOpen = Boolean(threadTarget?.backend && !threadTarget.profile);
  return (
    <li className="factory-timeline-step" data-status={step.status}>
      <span className="factory-timeline-dot" aria-hidden="true" />
      <div className="factory-timeline-body">
        <div className="factory-receipt-line">
          <strong>{step.title}</strong>
          <span className="factory-context">{formatRelativeTime(step.completedAt ?? step.startedAt)}</span>
        </div>
        <p className="factory-timeline-detail">{step.detail}</p>
        {step.wouldHave ? (
          <p className="factory-timeline-observe">Observe · {step.wouldHave}</p>
        ) : null}
        {step.undoNote ? (
          <p className="factory-timeline-undo">Undo · <code>{step.undoNote}</code></p>
        ) : null}
        {canOpen && step.threadRef ? (
          <button className="button button--secondary" type="button" onClick={() => onOpenThread(step.threadRef!)}>
            Open thread
          </button>
        ) : null}
      </div>
    </li>
  );
}

const BAND_LABEL: Record<RiskBand, string> = { low: "Low", medium: "Medium", high: "High" };

function LandingRisk(props: { change: FactoryChangeSummary; evidence?: FactoryEvidenceSnapshot; rollupPassed: boolean }) {
  const risk = landingRisk(props.change, props.evidence, props.rollupPassed);
  const [lower, upper] = risk.range.bands;
  const band = lower === upper ? BAND_LABEL[lower] : `${BAND_LABEL[lower]} to ${BAND_LABEL[upper].toLowerCase()}`;
  const low = risk.range.low.toFixed(2);
  const high = risk.range.high.toFixed(2);
  return (
    <section className="factory-drawer-section" aria-label="Landing risk">
      <h3>Landing risk</h3>
      <p className="factory-risk-band">
        <strong>{band}</strong>
        <span>Score {low === high ? low : `${low} to ${high}`} of 3</span>
      </p>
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
          <h4>Sensitive paths</h4>
          <ul className="factory-sensitive">
            {risk.sensitive.map((entry) => <li key={entry.path}>{entry.path} · {entry.kind}</li>)}
          </ul>
        </>
      ) : null}
    </section>
  );
}

const ciLabels: Record<FactoryEvidenceSnapshot["ci"], string> = {
  absent: "Missing", pending: "Pending", failed: "Failed", conflict: "Conflicting", inconclusive: "Inconclusive", passed: "Passed",
};
const reviewLabels: Record<FactoryEvidenceSnapshot["review"], string> = {
  absent: "Clearance missing", stale_head: "Stale head", blocked: "Blocked", inconclusive: "Inconclusive", conflict: "Conflicting",
};

function Revision({ label, value }: { label: string; value?: string }) {
  return <div><dt>{label}</dt><dd><code>{value ?? "Missing"}</code></dd></div>;
}

function TrackingRecord({ item }: { item: FactoryWorkItem }) {
  const reference = item.provider === "github" ? `${item.repositoryId} #${item.number}`
    : item.provider === "jira" ? `${item.siteId} / ${item.id}` : item.id;
  return <p className="factory-context">{trackingLabel(item)} <code>{reference}</code> · Operator selected</p>;
}

function CheckSelection(props: { checks: string[]; disabled: boolean; onApply: (checks: string[]) => void }) {
  return (
    <details className="factory-checks">
      <summary>Required CI checks</summary>
      <form onSubmit={(event) => {
        event.preventDefault();
        const value = String(new FormData(event.currentTarget).get("checks") ?? "");
        props.onApply(value.split("\n").map((name) => name.trim()).filter(Boolean));
      }}>
        <label>
          Check names, one per line
          <textarea className="settings-input" name="checks" rows={3} defaultValue={props.checks.join("\n")}
            maxLength={16_384} disabled={props.disabled} />
        </label>
        <button className="button button--secondary" type="submit" disabled={props.disabled}>Read with these checks</button>
      </form>
    </details>
  );
}

function ReceiptList(props: {
  receipts: FactoryReceiptProjection[];
  onOpenThread: (reference: string) => void;
  heading?: string;
}) {
  if (!props.receipts.length) return null;
  return (
    <>
      {props.heading ? <h4>{props.heading}</h4> : null}
      <ul className="factory-receipts">
        {props.receipts.map((receipt, index) => (
          <li key={`${receipt.source}:${receipt.name}:${index}`}>
            <div className="factory-receipt-line">
              <strong>{receipt.name}</strong>
              <span data-status={receipt.status}>{RECEIPT_STATUS[receipt.status]}</span>
            </div>
            <div className="factory-context">
              {receipt.source === "github" ? "GitHub" : receipt.source === "owner_review" ? "Owner review" : "Owner PR status"}
              {receipt.actor ? ` · ${receipt.actor}` : ""}
              {receipt.required ? " · Required" : ""}
              {receipt.headOid ? <span> · Head <code title={receipt.headOid}>{receipt.headOid.slice(0, 12)}</code></span> : null}
              {receipt.baseOid ? <span> · Target base <code title={receipt.baseOid}>{receipt.baseOid.slice(0, 12)}</code></span> : null}
              {receipt.mergeBaseOid ? <span> · <span>Reviewed merge base</span> <code title={receipt.mergeBaseOid}>{receipt.mergeBaseOid.slice(0, 12)}</code></span> : null}
            </div>
            <ReceiptLink receipt={receipt} onOpenThread={props.onOpenThread} />
          </li>
        ))}
      </ul>
    </>
  );
}

function ReceiptLink({ receipt, onOpenThread }: {
  receipt: FactoryReceiptProjection;
  onOpenThread: (reference: string) => void;
}) {
  const { reference } = receipt;
  if (!reference) return null;
  const target = receipt.source === "owner_review" ? parseThreadUrl(reference) : undefined;
  if (target?.backend && !target.instanceId && !target.profile) {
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
