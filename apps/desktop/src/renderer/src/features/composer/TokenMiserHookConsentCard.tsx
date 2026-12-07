import { PlugIcon } from "../../icons/PlugIcon";
import { useEffect, useRef, useState } from "react";
import type { CodexTokenMiserHookConsent } from "@pwragent/shared/contracts/agent";
import type { DesktopApi } from "../../lib/desktop-api";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { ComposerDraftSnapshot } from "./useComposerDraftStore";

export function TokenMiserHookConsentCard(props: {
  consent: CodexTokenMiserHookConsent;
  sending?: boolean;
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

export function useTokenMiserComposerConsent(
  props: {
    desktopApi?: DesktopApi;
    launchpad?: { backend?: string; tokenMiserEnabled?: boolean } | null;
    thread?: { source?: string; tokenMiserEnabled?: boolean } | null;
    tokenMiserCaptureEnabled?: boolean;
    tokenMiserEnabled?: boolean;
    tokenMiserDefaultEnabled?: boolean;
  },
  scope: string,
  target: FederationTarget | undefined,
  draftSnapshot: { current: { snapshot: ComposerDraftSnapshot } },
  isLiveScope: (scope: string) => boolean,
) {
  const api = props.desktopApi;
  const [consent, setConsent] = useState<CodexTokenMiserHookConsent | null>(null);
  const reply = useRef<((proceed: boolean) => void) | null>(null);
  const generation = useRef(0);

  const finish = (proceed: boolean) => {
    reply.current?.(proceed);
    reply.current = null;
    setConsent(null);
  };

  useEffect(() => {
    setConsent(null);
    return () => {
      generation.current += 1;
      reply.current?.(false);
      reply.current = null;
    };
  }, [scope]);

  const waitForDecision = async (): Promise<boolean> => {
    if (!api?.readCodexTokenMiserHookConsent || !api.decideCodexTokenMiserHookConsent) return true;
    if (reply.current) return false;
    const current = ++generation.current;
    const pending = await api.readCodexTokenMiserHookConsent().catch(() => null);
    if (current !== generation.current) return false;
    if (!pending) return true;
    setConsent(pending);
    return await new Promise<boolean>((resolve) => { reply.current = resolve; });
  };

  const confirmSend = (): Promise<boolean> | undefined => {
    const backend = props.launchpad?.backend ?? props.thread?.source;
    if (backend !== "codex" || target?.scope === "remote"
        || !api?.readCodexTokenMiserHookConsent
        || !(props.tokenMiserCaptureEnabled || props.tokenMiserEnabled)
        || !(props.launchpad?.tokenMiserEnabled ?? props.thread?.tokenMiserEnabled ?? props.tokenMiserDefaultEnabled)) {
      return undefined;
    }
    const before = draftSnapshot.current.snapshot;
    return waitForDecision().then((proceed) => {
      const current = draftSnapshot.current.snapshot;
      return proceed && isLiveScope(scope)
        && before.draft === current.draft
        && before.editorDocument === current.editorDocument
        && before.imageAttachments === current.imageAttachments
        && before.fileAttachments === current.fileAttachments
        && before.skillTokens === current.skillTokens;
    });
  };

  return {
    confirmSend,
    card: consent && api?.decideCodexTokenMiserHookConsent ? (
      <TokenMiserHookConsentCard
        consent={consent}
        sending
        onDismiss={() => finish(false)}
        onDecide={async (decision) => {
          const current = generation.current;
          const next = await api.decideCodexTokenMiserHookConsent!(consent.id, decision);
          if (current === generation.current) {
            if (next) setConsent(next);
            else finish(true);
          }
          return next;
        }}
      />
    ) : null,
  };
}
