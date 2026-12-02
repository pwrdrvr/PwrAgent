import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isAppServerBackendKind, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { landingRisk } from "@pwragent/shared/factory-landing-risk";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { DesktopApi } from "../../lib/desktop-api";
import { rollupPassedAtHead } from "./factory-board";
import { rememberFactoryHandoff } from "./factory-handoffs";
import {
  assessmentMessage,
  attachedPrProjectKey,
  canPrepareAttachedPr,
  formatFactoryError,
  preparationMessage,
} from "./prepare-for-merge";

type PrDeliveryState = Partial<Record<"prepare" | "assess", string>>;
type PrInspectionState = { summary: string; reasons: string[] };

function prUrlKey(url: string): string {
  return normalizeFactoryPrUrl(url) ?? url.toLowerCase();
}

function prIdentityKey(thread: NavigationThreadSummary, pr: PrSummary): string {
  return `${thread.source}:${thread.id}:${prUrlKey(pr.url)}:${pr.headSha ?? ""}:${pr.baseSha ?? ""}`;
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
  const threadScopeKey = `${thread.source}:${thread.id}`;
  const [prevThreadScopeKey, setPrevThreadScopeKey] = useState(threadScopeKey);
  const [selectedPrKey, setSelectedPrKey] = useState<string>();
  const [deliveryByKey, setDeliveryByKey] = useState<Record<string, PrDeliveryState>>({});
  const [inspectionByKey, setInspectionByKey] = useState<Record<string, PrInspectionState>>({});
  const [feedbackByKey, setFeedbackByKey] = useState<Record<string, string>>({});
  const [showNoteByKey, setShowNoteByKey] = useState<Record<string, boolean>>({});
  const [errorByKey, setErrorByKey] = useState<Record<string, string>>({});
  const [reading, setReading] = useState(false);

  if (prevThreadScopeKey !== threadScopeKey) {
    setPrevThreadScopeKey(threadScopeKey);
    setSelectedPrKey(undefined);
    setDeliveryByKey({});
    setInspectionByKey({});
    setFeedbackByKey({});
    setShowNoteByKey({});
    setErrorByKey({});
    setReading(false);
  }

  const activePr = (selectedPrKey
    ? eligiblePrs.find((candidate) => prUrlKey(candidate.url) === selectedPrKey)
    : undefined) ?? eligiblePrs[0];
  const activePrKey = activePr ? prUrlKey(activePr.url) : "";
  const identityKey = activePr ? prIdentityKey(thread, activePr) : "";
  const [prevIdentityKey, setPrevIdentityKey] = useState(identityKey);
  if (prevIdentityKey !== identityKey) {
    setPrevIdentityKey(identityKey);
    setReading(false);
  }

  const activeThreadScopeRef = useRef(threadScopeKey);
  activeThreadScopeRef.current = threadScopeKey;
  const activeIdentityRef = useRef(identityKey);
  activeIdentityRef.current = identityKey;
  const inspectSeqRef = useRef(0);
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
  const target = { backend, threadId: thread.id };
  const delivery = deliveryByKey[identityKey] ?? {};
  const inspection = inspectionByKey[identityKey];
  const feedback = feedbackByKey[identityKey] ?? "";
  const showNote = Boolean(showNoteByKey[identityKey]);
  const error = errorByKey[identityKey] ?? "";

  async function dispatch(action: "prepare" | "assess") {
    if (!api.submitThreadReply) return;
    const requestedScope = threadScopeKey;
    const requestedIdentity = identityKey;
    const requestedPr = currentPr;
    const requestedProjectKey = projectKey;
    const requestedFeedback = feedback;
    const isSameThread = () => mountedRef.current && activeThreadScopeRef.current === requestedScope;
    setDeliveryByKey((previous) => ({
      ...previous,
      [requestedIdentity]: { ...previous[requestedIdentity], [action]: "Sending…" },
    }));
    setErrorByKey((previous) => (previous[requestedIdentity] ? { ...previous, [requestedIdentity]: "" } : previous));
    try {
      const text = action === "prepare" ? preparationMessage(requestedPr.url, requestedFeedback) : assessmentMessage(requestedPr.url);
      const receipt = await api.submitThreadReply({ ...target, input: [{ type: "text", text }] });
      const started = receipt.queueStatus === "started";
      void rememberFactoryHandoff(requestedProjectKey, requestedPr, buildThreadUrl(target), {
        delivery: started ? "started" : "queued",
        hasFeedback: action === "prepare" && Boolean(requestedFeedback.trim()),
      });
      if (!isSameThread()) return;
      const message = started ? "Started in thread" : "Queued in thread";
      setDeliveryByKey((previous) => ({
        ...previous,
        [requestedIdentity]: { ...previous[requestedIdentity], [action]: message },
      }));
      if (action === "prepare") {
        setShowNoteByKey((previous) => (previous[requestedIdentity] ? { ...previous, [requestedIdentity]: false } : previous));
      }
      if (activeIdentityRef.current === requestedIdentity) onLayoutChange?.();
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
      if (activeIdentityRef.current === requestedIdentity) onLayoutChange?.();
    }
  }

  async function inspect() {
    if (!projectKey || !api.readFactoryProject) return;
    const requestedIdentity = identityKey;
    const requestedPr = currentPr;
    const seq = ++inspectSeqRef.current;
    const isCurrent = () => mountedRef.current
      && activeIdentityRef.current === requestedIdentity
      && inspectSeqRef.current === seq;
    setReading(true);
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
      onLayoutChange?.();
    } catch (cause) {
      if (!isCurrent()) return;
      setErrorByKey((previous) => ({
        ...previous,
        [requestedIdentity]: formatFactoryError(cause, "Could not read Factory evidence."),
      }));
      onLayoutChange?.();
    } finally {
      if (isCurrent()) setReading(false);
    }
  }

  return (
    <div className="thread-factory-actions" aria-label={`Factory actions for PR #${currentPr.number}`}>
      <div className="thread-factory-actions__header">
        <span className="thread-factory-actions__eyebrow">
          Factory · #{currentPr.number}
          {eligiblePrs.length > 1 ? ` (${eligiblePrs.length} PRs)` : ""}
        </span>
        {api.submitThreadReply && !thread.lock && !delivery.prepare ? (
          <button
            type="button"
            className="thread-factory-actions__note-toggle"
            aria-expanded={showNote}
            onClick={() => {
              setShowNoteByKey((previous) => ({ ...previous, [identityKey]: !previous[identityKey] }));
              onLayoutChange?.();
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
            const prepared = Boolean(deliveryByKey[candidateIdentity]?.prepare);
            return (
              <button
                key={candidateKey}
                type="button"
                className="thread-factory-actions__pr-pill"
                aria-pressed={isSelected}
                data-prepared={prepared ? "true" : undefined}
                title={candidate.title ? `#${candidate.number} · ${candidate.title}` : `#${candidate.number}`}
                onClick={() => setSelectedPrKey(candidateKey)}
              >
                #{candidate.number}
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
          onChange={(event) => setFeedbackByKey((previous) => ({ ...previous, [identityKey]: event.target.value }))}
        />
      ) : null}
      {api.submitThreadReply && !thread.lock ? (
        <div className="thread-factory-actions__primary">
          <button
            type="button"
            className={delivery.prepare ? "button button--secondary thread-factory-actions__btn" : "button button--primary thread-factory-actions__btn"}
            disabled={Boolean(delivery.prepare)}
            onClick={() => void dispatch("prepare")}
          >
            {delivery.prepare || `Prepare #${currentPr.number} for final merge`}
          </button>
        </div>
      ) : null}
      <div className="thread-factory-actions__secondary">
        {api.submitThreadReply && !thread.lock ? (
          <button
            type="button"
            className="button button--secondary thread-factory-actions__btn"
            disabled={Boolean(delivery.assess)}
            onClick={() => void dispatch("assess")}
          >
            {delivery.assess ? `Assessment · ${delivery.assess}` : "Request review & risk assessment"}
          </button>
        ) : null}
        {api.readFactoryProject && projectKey ? (
          <button
            type="button"
            className="button button--secondary thread-factory-actions__btn"
            disabled={reading}
            onClick={() => void inspect()}
          >
            {reading ? "Reading…" : "Inspect checks & risk"}
          </button>
        ) : null}
      </div>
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
