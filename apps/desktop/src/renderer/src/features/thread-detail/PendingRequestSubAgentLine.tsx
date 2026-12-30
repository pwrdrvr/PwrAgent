import type { ReactElement } from "react";
import { SubAgentsIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import type { ThreadLinkSource } from "../../lib/thread-links";
import type { PendingApprovalSubAgent } from "@pwragent/shared/pending-approval-model";

/**
 * Names the sub-agent that asked, on a request that waits on the thread that
 * owns it, with a way into a Codex worker's own transcript.
 */
export function PendingRequestSubAgentLine(props: {
  desktopApi?: Pick<DesktopApi, "openSubAgentTranscriptWindow">;
  subAgent: PendingApprovalSubAgent;
  threadLinkSource?: ThreadLinkSource;
}): ReactElement {
  const { subAgent } = props;
  const openTranscript = props.desktopApi?.openSubAgentTranscriptWindow;
  const transcript = subAgent.transcript;
  return (
    <div className="transcript-request__origin">
      <span className="transcript-request__origin-icon" aria-hidden="true">
        <SubAgentsIcon size={12} />
      </span>
      <span>{subAgent.name ? "Asked by sub-agent" : "Asked by a sub-agent"}</span>
      {subAgent.name ? (
        <span className="transcript-request__origin-name" title={subAgent.name}>
          {subAgent.name}
        </span>
      ) : null}
      {subAgent.role ? (
        <span className="transcript-request__fact-badge">{subAgent.role}</span>
      ) : null}
      {transcript && openTranscript ? (
        <button
          aria-label={`Open sub-agent ${transcript.title}`}
          className="button button--ghost transcript-request__origin-open"
          type="button"
          onClick={() => {
            const federationTarget = props.threadLinkSource
              ? { scope: "remote" as const, instanceId: props.threadLinkSource.instanceId }
              : readRendererFederationTarget();
            void openTranscript({
              backend: "codex",
              ...(federationTarget ? { federationTarget } : {}),
              threadId: transcript.threadId,
              title: transcript.title,
            });
          }}
        >
          Open sub-agent
        </button>
      ) : null}
    </div>
  );
}
