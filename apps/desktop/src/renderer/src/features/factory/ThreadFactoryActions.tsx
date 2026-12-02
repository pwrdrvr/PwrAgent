import { useEffect, useRef, useState } from "react";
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

export function ThreadFactoryActions({
  thread,
  pr,
  api,
  onLayoutChange,
}: {
  thread: NavigationThreadSummary;
  pr: PrSummary;
  api: DesktopApi;
  onLayoutChange?: () => void;
}) {
  const identityKey = `${thread.source}:${thread.id}:${normalizeFactoryPrUrl(pr.url) ?? pr.url}:${pr.headSha ?? ""}`;
  const [prevIdentityKey, setPrevIdentityKey] = useState(identityKey);
  const [delivery, setDelivery] = useState<Partial<Record<"prepare" | "assess", string>>>({});
  const [inspection, setInspection] = useState<{ summary: string; reasons: string[] }>();
  const [feedback, setFeedback] = useState("");
  const [showNote, setShowNote] = useState(false);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const activeIdentityRef = useRef(identityKey);
  activeIdentityRef.current = identityKey;
  const mountedRef = useRef(true);
  useEffect(() => () => { mountedRef.current = false; }, []);
  if (prevIdentityKey !== identityKey) {
    setPrevIdentityKey(identityKey);
    setDelivery({});
    setInspection(undefined);
    setFeedback("");
    setShowNote(false);
    setError("");
    setReading(false);
  }
  const projectKey = attachedPrProjectKey(thread, pr);
  const backend = thread.source;
  if (!canPrepareAttachedPr(pr) || !isAppServerBackendKind(backend)) return null;
  const target = { backend, threadId: thread.id };

  async function dispatch(action: "prepare" | "assess") {
    if (!api.submitThreadReply) return;
    const requestedIdentity = identityKey;
    const isCurrent = () => mountedRef.current && activeIdentityRef.current === requestedIdentity;
    setDelivery((previous) => ({ ...previous, [action]: "Sending…" }));
    setError("");
    try {
      const text = action === "prepare" ? preparationMessage(pr.url, feedback) : assessmentMessage(pr.url);
      const receipt = await api.submitThreadReply({ ...target, input: [{ type: "text", text }] });
      const started = receipt.queueStatus === "started";
      void rememberFactoryHandoff(projectKey, pr, buildThreadUrl(target), {
        delivery: started ? "started" : "queued",
        hasFeedback: action === "prepare" && Boolean(feedback.trim()),
      });
      if (!isCurrent()) return;
      const message = started ? "Started in thread" : "Queued in thread";
      setDelivery((previous) => ({ ...previous, [action]: message }));
      if (action === "prepare") setShowNote(false);
      onLayoutChange?.();
    } catch (cause) {
      if (!isCurrent()) return;
      setDelivery((previous) => ({ ...previous, [action]: undefined }));
      setError(formatFactoryError(cause, "Could not send to thread."));
      onLayoutChange?.();
    }
  }

  async function inspect() {
    if (!projectKey || !api.readFactoryProject) return;
    const requestedIdentity = identityKey;
    const isCurrent = () => mountedRef.current && activeIdentityRef.current === requestedIdentity;
    setReading(true);
    setInspection(undefined);
    setError("");
    try {
      const scope = { projectKey, repository: pr.repo };
      const inventory = await api.readFactoryProject(scope);
      if (!isCurrent()) return;
      if (inventory.repository.owner.toLowerCase() !== pr.org.toLowerCase()
        || inventory.repository.name.toLowerCase() !== pr.repo.toLowerCase() || !inventory.repository.id) {
        throw new Error("This PR belongs to a different Factory project.");
      }
      const result = await api.readFactoryProject({ ...scope, refresh: true, selection: {
        repositoryId: inventory.repository.id, number: pr.number,
        expected: pr.headSha && pr.baseSha ? { headOid: pr.headSha, baseOid: pr.baseSha } : undefined,
      } });
      if (!isCurrent()) return;
      const detail = result.selected;
      if (detail?.kind !== "observed" || detail.evidence.revisionState !== "current" || !detail.evidence.revision
        || (pr.headSha && detail.evidence.revision.headOid !== pr.headSha)
        || (pr.baseSha && detail.evidence.revision.baseOid !== pr.baseSha)) {
        throw new Error("Could not confirm evidence for this revision. Refresh the PR and try again.");
      }
      const evidence = detail.evidence;
      const passed = rollupPassedAtHead(evidence.pullRequest, evidence);
      const risk = detail.change && landingRisk(detail.change, evidence, passed);
      const listed = result.pullRequests.find((item) => item.number === pr.number);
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
      setInspection({ summary, reasons });
      onLayoutChange?.();
    } catch (cause) {
      if (!isCurrent()) return;
      setError(formatFactoryError(cause, "Could not read Factory evidence."));
      onLayoutChange?.();
    } finally {
      if (isCurrent()) setReading(false);
    }
  }

  return (
    <div className="thread-factory-actions" aria-label={`Factory actions for PR #${pr.number}`}>
      <div className="thread-factory-actions__header">
        <span className="thread-factory-actions__eyebrow">Factory · #{pr.number}</span>
        {api.submitThreadReply && !thread.lock && !delivery.prepare ? (
          <button
            type="button"
            className="thread-factory-actions__note-toggle"
            aria-expanded={showNote}
            onClick={() => {
              setShowNote((value) => !value);
              onLayoutChange?.();
            }}
          >
            {showNote ? "Hide note" : feedback.trim() ? "Edit note" : "+ Feedback"}
          </button>
        ) : null}
      </div>
      {showNote && !delivery.prepare ? (
        <input
          className="settings-input thread-factory-actions__note"
          aria-label={`Feedback for #${pr.number}`}
          placeholder="Optional feedback for this PR…"
          value={feedback}
          onChange={(event) => setFeedback(event.target.value)}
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
            {delivery.prepare || `Prepare #${pr.number} for final merge`}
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
