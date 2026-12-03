import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isAppServerBackendKind, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { canonicalRepositoryKeyFromPrUrl } from "@pwragent/shared/factory-federation";
import { landingRisk } from "@pwragent/shared/factory-landing-risk";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import type { DesktopApi } from "../../lib/desktop-api";
import { rollupPassedAtHead } from "./factory-board";
import { rememberFactoryHandoffs } from "./factory-handoffs";
import { FactoryDispatchAction } from "./FactoryDispatchAction";
import { formatFactoryHostLabel } from "./FactoryPrimitives";
import {
  FACTORY_INSPECT_COPY,
  assessmentMessage,
  attachedPrProjectKey,
  canPrepareAttachedPr,
  factoryDispatchCopy,
  factoryThreadTargetUrl,
  formatFactoryError,
  preparationMessage,
  type FactoryDispatchTarget,
  type FactoryThreadTarget,
} from "./prepare-for-merge";

type PrDeliveryEntry = { status: "sending" | "accepted"; label: string };
type PrDeliveryState = Partial<Record<"prepare" | "assess", PrDeliveryEntry>>;
type PrInspectionState = { summary: string; reasons: string[] };

function prUrlKey(url: string): string {
  return normalizeFactoryPrUrl(url) ?? url.toLowerCase();
}

function threadInstanceId(thread: NavigationThreadSummary): string | undefined {
  return thread.federation?.ref.target.scope === "remote" ? thread.federation.ref.target.instanceId : undefined;
}

function prIdentityKey(thread: NavigationThreadSummary, pr: PrSummary): string {
  return `${threadInstanceId(thread) ?? "local"}:${thread.source}:${thread.id}:${prUrlKey(pr.url)}:${pr.headSha ?? ""}:${pr.baseSha ?? ""}`;
}

/**
 * Returns the deduplicated open first-party GitHub PRs on a thread that can be
 * prepared or inspected from the hover card, with the lead PR first when eligible.
 */
export function eligibleThreadFactoryPrs(
  prs: readonly PrSummary[] | undefined,
  leadPr?: PrSummary,
): PrSummary[] {
  const candidates = [...(leadPr ? [leadPr] : []), ...(prs ?? [])];
  const seen = new Set<string>();
  const eligible: PrSummary[] = [];
  for (const candidate of candidates) {
    if (!canPrepareAttachedPr(candidate)) continue;
    const key = prUrlKey(candidate.url);
    if (seen.has(key)) continue;
    seen.add(key);
    eligible.push(candidate);
  }
  return eligible;
}

export function ThreadFactoryActions({
  thread,
  pr,
  prs,
  api,
  onLayoutChange,
}: {
  thread: NavigationThreadSummary;
  pr?: PrSummary;
  prs?: readonly PrSummary[];
  api: DesktopApi;
  onLayoutChange?: () => void;
}) {
  const eligiblePrs = useMemo(() => eligibleThreadFactoryPrs(prs, pr), [prs, pr]);
  const duplicateNumbers = useMemo(() => {
    const counts = new Map<number, number>();
    for (const candidate of eligiblePrs) {
      counts.set(candidate.number, (counts.get(candidate.number) ?? 0) + 1);
    }
    const duplicates = new Set<number>();
    for (const [number, count] of counts) {
      if (count > 1) duplicates.add(number);
    }
    return duplicates;
  }, [eligiblePrs]);
  const remoteInstanceId = threadInstanceId(thread);
  const hostLabel = remoteInstanceId ? (thread.federation?.instanceLabel?.trim() || remoteInstanceId) : undefined;
  const peerOffline = Boolean(remoteInstanceId && thread.federation?.peerStatus && thread.federation.peerStatus !== "connected");
  const threadScopeKey = `${remoteInstanceId ?? "local"}:${thread.source}:${thread.id}`;
  const [prevThreadScopeKey, setPrevThreadScopeKey] = useState(threadScopeKey);
  const [selectedPrKey, setSelectedPrKey] = useState<string>();
  const [deliveryByKey, setDeliveryByKey] = useState<Record<string, PrDeliveryState>>({});
  const [inspectionByKey, setInspectionByKey] = useState<Record<string, PrInspectionState>>({});
  const [feedbackByPrKey, setFeedbackByPrKey] = useState<Record<string, string>>({});
  const [showNoteByPrKey, setShowNoteByPrKey] = useState<Record<string, boolean>>({});
  const [errorByKey, setErrorByKey] = useState<Record<string, string>>({});
  const [readingByKey, setReadingByKey] = useState<Record<string, boolean>>({});

  const threadSeqRef = useRef(0);
  const inFlightDispatchRef = useRef(new Set<string>());
  const inFlightInspectRef = useRef(new Set<string>());
  const inspectSeqByKeyRef = useRef(new Map<string, number>());

  if (prevThreadScopeKey !== threadScopeKey) {
    setPrevThreadScopeKey(threadScopeKey);
    setSelectedPrKey(undefined);
    setDeliveryByKey({});
    setInspectionByKey({});
    setFeedbackByPrKey({});
    setShowNoteByPrKey({});
    setErrorByKey({});
    setReadingByKey({});
    threadSeqRef.current += 1;
    inFlightDispatchRef.current.clear();
    inFlightInspectRef.current.clear();
    inspectSeqByKeyRef.current.clear();
  }

  const activePr = (selectedPrKey
    ? eligiblePrs.find((candidate) => prUrlKey(candidate.url) === selectedPrKey)
    : undefined) ?? eligiblePrs[0];
  const activePrKey = activePr ? prUrlKey(activePr.url) : "";
  const identityKey = activePr ? prIdentityKey(thread, activePr) : "";

  const activeThreadScopeRef = useRef(threadScopeKey);
  activeThreadScopeRef.current = threadScopeKey;
  const activeIdentityRef = useRef(identityKey);
  activeIdentityRef.current = identityKey;
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);

  const onLayoutChangeRef = useRef(onLayoutChange);
  onLayoutChangeRef.current = onLayoutChange;
  const firstLayoutRef = useRef(true);
  useLayoutEffect(() => {
    if (firstLayoutRef.current) {
      firstLayoutRef.current = false;
      return;
    }
    onLayoutChangeRef.current?.();
  }, [activePrKey]);

  const backend = thread.source;
  if (!activePr || !isAppServerBackendKind(backend)) return null;

  const currentPr = activePr;
  const projectKey = attachedPrProjectKey(thread, currentPr);
  const target: FactoryThreadTarget = {
    backend,
    threadId: thread.id,
    ...(remoteInstanceId ? { federationTarget: { scope: "remote" as const, instanceId: remoteInstanceId } } : {}),
  };
  // This card belongs to the thread the actions message.
  const dispatchTarget: FactoryDispatchTarget = {
    kind: "thread",
    self: true,
    // A raw instance id reads as "Peer" in the effect line.
    ...(remoteInstanceId
      ? { hostLabel: formatFactoryHostLabel({ instanceId: remoteInstanceId, instanceLabel: thread.federation?.instanceLabel }) }
      : {}),
  };
  const delivery = deliveryByKey[identityKey] ?? {};
  const inspection = inspectionByKey[identityKey];
  const feedback = feedbackByPrKey[activePrKey] ?? "";
  const showNote = Boolean(showNoteByPrKey[activePrKey]);
  const error = errorByKey[identityKey] ?? "";
  const reading = Boolean(readingByKey[identityKey]);

  async function dispatch(action: "prepare" | "assess") {
    if (!api.submitThreadReply) return;
    const requestedScope = threadScopeKey;
    const requestedThreadSeq = threadSeqRef.current;
    const requestedIdentity = identityKey;
    const requestedPrKey = activePrKey;
    const requestedPr = currentPr;
    const requestedProjectKey = projectKey;
    const requestedFeedback = feedback;
    const dispatchKey = `${requestedIdentity}:${action}`;
    if (inFlightDispatchRef.current.has(dispatchKey)) return;
    inFlightDispatchRef.current.add(dispatchKey);
    const isSameThread = () => mountedRef.current
      && activeThreadScopeRef.current === requestedScope
      && threadSeqRef.current === requestedThreadSeq;
    setDeliveryByKey((previous) => ({
      ...previous,
      [requestedIdentity]: { ...previous[requestedIdentity], [action]: { status: "sending", label: "Sending…" } },
    }));
    setErrorByKey((previous) => (previous[requestedIdentity] ? { ...previous, [requestedIdentity]: "" } : previous));
    try {
      const text = action === "prepare" ? preparationMessage(requestedPr.url, requestedFeedback) : assessmentMessage(requestedPr.url);
      const receipt = await api.submitThreadReply({ ...target, input: [{ type: "text", text }] });
      const started = receipt.queueStatus === "started";
      const repositoryKey = canonicalRepositoryKeyFromPrUrl(requestedPr.url);
      void rememberFactoryHandoffs([{
        projectKey: requestedProjectKey,
        ...(repositoryKey ? { repositoryKey } : {}),
        ...(remoteInstanceId ? { instanceId: remoteInstanceId } : {}),
        ...(hostLabel ? { instanceLabel: hostLabel } : {}),
        pr: requestedPr,
        threadRef: factoryThreadTargetUrl(target),
        meta: {
          delivery: started ? "started" : "queued",
          hasFeedback: action === "prepare" && Boolean(requestedFeedback.trim()),
        },
      }]);
      if (!isSameThread()) return;
      const hostSuffix = hostLabel ? ` on ${hostLabel}` : "";
      const label = started ? `Started in thread${hostSuffix}` : `Queued in thread${hostSuffix}`;
      setDeliveryByKey((previous) => ({
        ...previous,
        [requestedIdentity]: { ...previous[requestedIdentity], [action]: { status: "accepted", label } },
      }));
      if (action === "prepare") {
        setShowNoteByPrKey((previous) => (previous[requestedPrKey] ? { ...previous, [requestedPrKey]: false } : previous));
        setFeedbackByPrKey((previous) => (previous[requestedPrKey] ? { ...previous, [requestedPrKey]: "" } : previous));
      }
      if (activeIdentityRef.current === requestedIdentity) onLayoutChangeRef.current?.();
    } catch (cause) {
      if (!isSameThread()) return;
      setDeliveryByKey((previous) => ({
        ...previous,
        [requestedIdentity]: { ...previous[requestedIdentity], [action]: undefined },
      }));
      setErrorByKey((previous) => ({
        ...previous,
        [requestedIdentity]: formatFactoryError(cause, "Could not send to thread."),
      }));
      if (activeIdentityRef.current === requestedIdentity) onLayoutChangeRef.current?.();
    } finally {
      if (threadSeqRef.current === requestedThreadSeq) {
        inFlightDispatchRef.current.delete(dispatchKey);
      }
    }
  }

  async function inspect() {
    if (!projectKey || !api.readFactoryProject) return;
    const requestedScope = threadScopeKey;
    const requestedThreadSeq = threadSeqRef.current;
    const requestedIdentity = identityKey;
    const requestedPr = currentPr;
    if (inFlightInspectRef.current.has(requestedIdentity)) return;
    inFlightInspectRef.current.add(requestedIdentity);
    const seq = (inspectSeqByKeyRef.current.get(requestedIdentity) ?? 0) + 1;
    inspectSeqByKeyRef.current.set(requestedIdentity, seq);
    const isCurrent = () => mountedRef.current
      && activeThreadScopeRef.current === requestedScope
      && threadSeqRef.current === requestedThreadSeq
      && inspectSeqByKeyRef.current.get(requestedIdentity) === seq;
    setReadingByKey((previous) => ({ ...previous, [requestedIdentity]: true }));
    setInspectionByKey((previous) => {
      if (!(requestedIdentity in previous)) return previous;
      const next = { ...previous };
      delete next[requestedIdentity];
      return next;
    });
    setErrorByKey((previous) => (previous[requestedIdentity] ? { ...previous, [requestedIdentity]: "" } : previous));
    try {
      const scope = { projectKey, repository: requestedPr.repo };
      const inventory = await api.readFactoryProject(scope);
      if (!isCurrent()) return;
      if (inventory.repository.owner.toLowerCase() !== requestedPr.org.toLowerCase()
        || inventory.repository.name.toLowerCase() !== requestedPr.repo.toLowerCase() || !inventory.repository.id) {
        throw new Error("This PR belongs to a different Factory project.");
      }
      const result = await api.readFactoryProject({ ...scope, refresh: true, selection: {
        repositoryId: inventory.repository.id, number: requestedPr.number,
        expected: requestedPr.headSha && requestedPr.baseSha
          ? { headOid: requestedPr.headSha, baseOid: requestedPr.baseSha }
          : undefined,
      } });
      if (!isCurrent()) return;
      const detail = result.selected;
      if (detail?.kind !== "observed" || detail.evidence.revisionState !== "current" || !detail.evidence.revision
        || (requestedPr.headSha && detail.evidence.revision.headOid !== requestedPr.headSha)
        || (requestedPr.baseSha && detail.evidence.revision.baseOid !== requestedPr.baseSha)) {
        throw new Error("Could not confirm evidence for this revision. Refresh the PR and try again.");
      }
      const evidence = detail.evidence;
      const passed = rollupPassedAtHead(evidence.pullRequest, evidence);
      const risk = detail.change && landingRisk(detail.change, evidence, passed);
      const listed = result.pullRequests.find((item) => item.number === requestedPr.number);
      const review = listed?.revision?.headOid === evidence.revision?.headOid ? listed?.localState?.managedReview : undefined;
      const summary = [
        `Head ${evidence.revision?.headOid.slice(0, 7)}`,
        `Checks ${passed ? "passed on GitHub" : evidence.ci}`,
        `Managed review ${review?.replaceAll("_", " ") ?? "unconfirmed"}`,
        `Landing risk ${risk ? [...new Set(risk.range.bands)].join(" to ") : "unknown"}`,
      ].join(" · ");
      const reasons = risk?.findings.filter((finding) => finding.points === 3).map((finding) => finding.reason) ?? [];
      if (evidence.review === "blocked" || evidence.review === "conflict" || evidence.review === "stale_head") {
        reasons.unshift(`Review evidence: ${evidence.review.replaceAll("_", " ")}.`);
      }
      setInspectionByKey((previous) => ({ ...previous, [requestedIdentity]: { summary, reasons } }));
      if (activeIdentityRef.current === requestedIdentity) onLayoutChangeRef.current?.();
    } catch (cause) {
      if (!isCurrent()) return;
      setErrorByKey((previous) => ({
        ...previous,
        [requestedIdentity]: formatFactoryError(cause, "Could not read Factory evidence."),
      }));
      if (activeIdentityRef.current === requestedIdentity) onLayoutChangeRef.current?.();
    } finally {
      if (threadSeqRef.current === requestedThreadSeq) {
        inFlightInspectRef.current.delete(requestedIdentity);
      }
      if (isCurrent()) {
        setReadingByKey((previous) => (previous[requestedIdentity] ? { ...previous, [requestedIdentity]: false } : previous));
      }
    }
  }

  return (
    <div className="thread-factory-actions" aria-label={`Factory actions for PR #${currentPr.number}`}>
      <div className="thread-factory-actions__header">
        <span className="thread-factory-actions__eyebrow">
          Factory · #{currentPr.number}
          {eligiblePrs.length > 1 ? ` (${eligiblePrs.length} PRs)` : ""}
          {hostLabel ? ` · ${hostLabel}${peerOffline ? " (offline)" : ""}` : ""}
        </span>
        {api.submitThreadReply && !thread.lock && !peerOffline && !delivery.prepare ? (
          <button
            type="button"
            className="thread-factory-actions__note-toggle"
            aria-expanded={showNote}
            onClick={() => {
              setShowNoteByPrKey((previous) => ({ ...previous, [activePrKey]: !previous[activePrKey] }));
              onLayoutChangeRef.current?.();
            }}
          >
            {showNote ? "Hide note" : feedback.trim() ? "Edit note" : "+ Feedback"}
          </button>
        ) : null}
      </div>
      {eligiblePrs.length > 1 ? (
        <div className="thread-factory-actions__pr-switcher" role="group" aria-label="Pull requests on this thread">
          {eligiblePrs.map((candidate) => {
            const candidateKey = prUrlKey(candidate.url);
            const candidateIdentity = prIdentityKey(thread, candidate);
            const isSelected = candidateKey === activePrKey;
            const prepared = deliveryByKey[candidateIdentity]?.prepare?.status === "accepted";
            const pillLabel = duplicateNumbers.has(candidate.number)
              ? `${candidate.repo}#${candidate.number}`
              : `#${candidate.number}`;
            return (
              <button
                key={candidateKey}
                type="button"
                className="thread-factory-actions__pr-pill"
                aria-pressed={isSelected}
                data-prepared={prepared ? "true" : undefined}
                title={candidate.title ? `${pillLabel} · ${candidate.title}` : pillLabel}
                onClick={() => setSelectedPrKey(candidateKey)}
              >
                {pillLabel}
              </button>
            );
          })}
        </div>
      ) : null}
      {eligiblePrs.length > 1 && currentPr.title ? (
        <div className="thread-factory-actions__pr-title" title={currentPr.title}>
          {currentPr.title}
        </div>
      ) : null}
      {showNote && !delivery.prepare ? (
        <input
          className="settings-input thread-factory-actions__note"
          aria-label={`Feedback for #${currentPr.number}`}
          placeholder="Optional feedback for this PR…"
          value={feedback}
          onChange={(event) => setFeedbackByPrKey((previous) => ({ ...previous, [activePrKey]: event.target.value }))}
        />
      ) : null}
      {api.submitThreadReply && !thread.lock ? (
        <FactoryDispatchAction
          copy={factoryDispatchCopy("prepare", dispatchTarget)}
          tone={delivery.prepare ? "secondary" : "primary"}
          buttonClassName="thread-factory-actions__btn"
          disabled={Boolean(delivery.prepare) || peerOffline}
          label={delivery.prepare?.label || (peerOffline ? `${hostLabel ?? "Host"} is offline` : undefined)}
          onClick={() => void dispatch("prepare")}
        />
      ) : null}
      {api.submitThreadReply && !thread.lock ? (
        <FactoryDispatchAction
          copy={factoryDispatchCopy("assess", dispatchTarget)}
          tone="secondary"
          buttonClassName="thread-factory-actions__btn"
          disabled={Boolean(delivery.assess) || peerOffline}
          label={delivery.assess ? `Review · ${delivery.assess.label}` : undefined}
          onClick={() => void dispatch("assess")}
        />
      ) : null}
      {!remoteInstanceId && api.readFactoryProject && projectKey ? (
        <FactoryDispatchAction
          copy={FACTORY_INSPECT_COPY}
          tone="secondary"
          buttonClassName="thread-factory-actions__btn"
          disabled={reading}
          label={reading ? "Reading…" : undefined}
          onClick={() => void inspect()}
        />
      ) : null}
      {inspection ? (
        <div className="thread-factory-actions__status" role="status">
          <div>{inspection.summary}</div>
          {inspection.reasons.length ? (
            <ul className="thread-factory-actions__reasons">
              {inspection.reasons.map((reason) => <li key={reason}>{reason}</li>)}
            </ul>
          ) : null}
        </div>
      ) : null}
      {error ? <div className="thread-factory-actions__error" role="alert">{error}</div> : null}
    </div>
  );
}
