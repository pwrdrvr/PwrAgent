import { useState } from "react";
import { isAppServerBackendKind, type NavigationThreadSummary, type PrSummary } from "@pwragent/shared/contracts/navigation";
import { landingRisk } from "@pwragent/shared/factory-landing-risk";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { DesktopApi } from "../../lib/desktop-api";
import { rollupPassedAtHead } from "./factory-board";
import { rememberFactoryHandoff } from "./factory-handoffs";
import { assessmentMessage, attachedPrProjectKey, canPrepareAttachedPr, preparationMessage } from "./prepare-for-merge";

export function ThreadFactoryActions({ thread, pr, api }: { thread: NavigationThreadSummary; pr: PrSummary; api: DesktopApi }) {
  const [delivery, setDelivery] = useState<Partial<Record<"prepare" | "assess", string>>>({});
  const [inspection, setInspection] = useState<{ summary: string; reasons: string[] }>();
  const [error, setError] = useState("");
  const [reading, setReading] = useState(false);
  const projectKey = attachedPrProjectKey(thread, pr);
  const backend = thread.source;
  if (!canPrepareAttachedPr(pr) || !isAppServerBackendKind(backend)) return null;
  const target = { backend, threadId: thread.id };

  async function dispatch(action: "prepare" | "assess") {
    if (!api.submitThreadReply) return;
    setDelivery((previous) => ({ ...previous, [action]: "Sending…" }));
    setError("");
    try {
      const text = action === "prepare" ? preparationMessage(pr.url) : assessmentMessage(pr.url);
      const receipt = await api.submitThreadReply({ ...target, input: [{ type: "text", text }] });
      void rememberFactoryHandoff(projectKey, pr, buildThreadUrl(target));
      const message = receipt.queueStatus === "started" ? "Started in thread" : "Queued in thread";
      setDelivery((previous) => ({ ...previous, [action]: message }));
    } catch (cause) {
      setDelivery((previous) => ({ ...previous, [action]: undefined }));
      setError(cause instanceof Error ? cause.message : "Could not send to thread");
    }
  }

  async function inspect() {
    if (!projectKey || !api.readFactoryProject) return;
    setReading(true);
    setInspection(undefined);
    setError("");
    try {
      const scope = { projectKey, repository: pr.repo };
      const inventory = await api.readFactoryProject(scope);
      if (inventory.repository.owner.toLowerCase() !== pr.org.toLowerCase()
        || inventory.repository.name.toLowerCase() !== pr.repo.toLowerCase() || !inventory.repository.id) {
        throw new Error("This PR belongs to a different Factory project.");
      }
      const result = await api.readFactoryProject({ ...scope, refresh: true, selection: {
        repositoryId: inventory.repository.id, number: pr.number,
        expected: pr.headSha && pr.baseSha ? { headOid: pr.headSha, baseOid: pr.baseSha } : undefined,
      } });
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
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not read Factory evidence");
    } finally {
      setReading(false);
    }
  }

  return (
    <div className="thread-factory-actions" aria-label={`Factory actions for PR #${pr.number}`}>
      {api.submitThreadReply && !thread.lock ? (
        <>
          <button type="button" className="button button--secondary" disabled={Boolean(delivery.prepare)}
            onClick={() => void dispatch("prepare")}>{delivery.prepare || `Prepare #${pr.number} for final merge`}</button>
          <button type="button" className="button button--secondary" disabled={Boolean(delivery.assess)}
            onClick={() => void dispatch("assess")}>{delivery.assess ? `Assessment · ${delivery.assess}` : "Request review & risk assessment"}</button>
        </>
      ) : null}
      {api.readFactoryProject && projectKey ? (
        <button type="button" className="button button--secondary" disabled={reading} onClick={() => void inspect()}>
          {reading ? "Reading…" : "Inspect checks & risk"}
        </button>
      ) : null}
      {inspection ? <div role="status">
        {inspection.summary}
        {inspection.reasons.length ? <ul>{inspection.reasons.map((reason) => <li key={reason}>{reason}</li>)}</ul> : null}
      </div> : null}
      {error ? <div role="alert">{error}</div> : null}
    </div>
  );
}
