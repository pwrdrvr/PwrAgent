import { useState } from "react";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import type { AppServerThreadGuardianReviewDetail } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import type { ThreadLinkSource } from "../../lib/thread-links";

type TranscriptGuardianReviewProps = {
  desktopApi?: Partial<Pick<DesktopApi, "approveGuardianDeniedAction">>;
  review: AppServerThreadGuardianReviewDetail;
  threadLinkSource?: ThreadLinkSource;
};

export function TranscriptGuardianReview(props: TranscriptGuardianReviewProps) {
  const { review, desktopApi, threadLinkSource } = props;
  const [status, setStatus] = useState<"idle" | "approving" | "approved" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState<string>();

  const canOverride =
    review.status === "denied"
    && Boolean(review.approvalEvent)
    && Boolean(desktopApi?.approveGuardianDeniedAction);

  async function onApproveOverride(): Promise<void> {
    if (!review.approvalEvent || !desktopApi?.approveGuardianDeniedAction) {
      return;
    }
    setStatus("approving");
    setErrorMessage(undefined);
    try {
      const windowTarget = readRendererFederationTarget();
      const federationTarget = threadLinkSource?.instanceId
        ? { scope: "remote" as const, instanceId: threadLinkSource.instanceId }
        : windowTarget && isRemoteFederationTarget(windowTarget)
          ? windowTarget
          : undefined;
      const result = await desktopApi.approveGuardianDeniedAction({
        backend: threadLinkSource?.backend ?? "codex",
        ...(federationTarget ? { federationTarget } : {}),
        threadId: review.threadId,
        event: review.approvalEvent,
      });
      if (!result.approved) {
        setStatus("error");
        setErrorMessage("This Codex runtime does not support Guardian override.");
        return;
      }
      setStatus("approved");
    } catch (error) {
      setStatus("error");
      setErrorMessage(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <div className="transcript-guardian-review" data-status={review.status}>
      <div className="transcript-guardian-review__header">
        <span className="transcript-guardian-review__summary">{review.actionSummary}</span>
        {review.riskLevel || review.userAuthorization ? (
          <span className="transcript-guardian-review__meta">
            {[
              review.riskLevel ? `Risk: ${review.riskLevel}` : undefined,
              review.userAuthorization ? `Authorization: ${review.userAuthorization}` : undefined,
            ].filter(Boolean).join(" · ")}
          </span>
        ) : null}
      </div>
      {review.rationale ? (
        <p className="transcript-guardian-review__rationale">{review.rationale}</p>
      ) : null}
      {canOverride ? (
        <div className="transcript-guardian-review__actions">
          {status === "approved" ? (
            <span className="transcript-guardian-review__approved" role="status">
              Approved for retry
            </span>
          ) : (
            <button
              type="button"
              className="transcript-guardian-review__approve-button"
              disabled={status === "approving"}
              onClick={() => {
                void onApproveOverride();
              }}
            >
              {status === "approving" ? "Approving…" : "Approve & retry"}
            </button>
          )}
          {errorMessage ? (
            <span className="transcript-guardian-review__error" role="alert">
              {errorMessage}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
