import { PlugIcon } from "../../icons/PlugIcon";
import { useState } from "react";
import type { CodexTokenMiserHookConsent } from "@pwragent/shared/contracts/agent";

export function TokenMiserHookConsentCard(props: {
  consent: CodexTokenMiserHookConsent;
  sending?: boolean;
  heldSummary?: string;
  onDecide: (decision: "approve" | "continue") => Promise<CodexTokenMiserHookConsent | null>;
  onDismiss: () => void;
}) {
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState("");
  const settled = props.consent.status === "approved";
  const modified = props.consent.hooks.some((hook) => hook.trustStatus === "modified");
  const decide = async (decision: "approve" | "continue") => {
    if (working) return;
    setWorking(true);
    setMessage("");
    try {
      const next = await props.onDecide(decision);
      if (next) setMessage(next.id === props.consent.id
        ? "Codex did not confirm the approval. Try again or continue without Token Miser."
        : "The hooks changed while you were reviewing. Check the new commands before approving.");
    } catch {
      setMessage("Codex could not save the decision. Try again or continue without Token Miser.");
    } finally {
      setWorking(false);
    }
  };

  return (
    <div className="transcript-request" role="group" aria-label="Token Miser hook approval">
      <div className="transcript-request__header">
        <span className="transcript-request__identity">
          <span className="transcript-request__icon" aria-hidden="true"><PlugIcon size={16} /></span>
          <span className="transcript-request__title">{settled ? "Token Miser hooks for Codex" : "Approve Token Miser hooks for Codex"}</span>
        </span>
        <span className="transcript-request__context">{settled ? "Approved" : modified ? "Changed since approval" : "New"}</span>
      </div>
      <div className="transcript-request__prompt">
        {props.heldSummary ? <p>{props.heldSummary}</p> : null}
        <p>{props.sending ? "Your message sends after you choose." : "These hooks apply to future PwrAgent Codex runs on this computer."}</p>
      </div>
      <dl className="transcript-request__facts">
        <div><dt>Source</dt><dd>PwrAgent · Codex session configuration</dd></div>
        {props.consent.hooks.map((hook) => (
          <div key={hook.key}>
            <dt>{hook.eventName === "preToolUse" ? "PreToolUse" : "PostToolUse"}</dt>
            <dd>
              {modified && props.consent.previouslyApprovedCommands?.[hook.key] ? (
                <details>
                  <summary>Previously approved command</summary>
                  <pre className="transcript-request__fact-mono transcript-request__hook-command">
                    {props.consent.previouslyApprovedCommands[hook.key]}
                  </pre>
                </details>
              ) : null}
              <details>
                <summary>Command{hook.matcher ? ` · ${hook.matcher}` : ""}</summary>
                <pre className="transcript-request__fact-mono transcript-request__hook-command">
                  {hook.command}
                </pre>
              </details>
            </dd>
          </div>
        ))}
      </dl>
      {message ? <p className="transcript-request__warning" role="alert">{message}</p> : null}
      <div className="transcript-request__actions">
        {!settled ? <>
        <button type="button" className="button button--primary" disabled={working} onClick={() => void decide("approve")}>
          {working ? "Checking hooks…" : props.sending ? "Approve and send" : modified ? "Approve new hooks" : "Approve hooks"}
        </button>
        <button type="button" className="button button--ghost" disabled={working} onClick={() => void decide("continue")}>
          {props.sending ? "Send without Token Miser" : "Continue without Token Miser"}
        </button>
        </> : null}
        <button type="button" className="button button--ghost" disabled={working} onClick={props.onDismiss}>
          {props.sending ? "Keep draft" : settled ? "Close" : "Not now"}
        </button>
      </div>
      {!settled ? <p className="transcript-request__prompt">Tool calls already running finish without Token Miser.</p> : null}
    </div>
  );
}
