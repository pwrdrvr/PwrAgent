import { useState } from "react";
import type { WorkflowEventEndpoint } from "@pwragent/shared/workflow-event-catalog";

export type EndpointRequest = (action: "read" | "rotate" | "disable") => Promise<WorkflowEventEndpoint>;

function CopyValue({ label, value }: { label: string; value: string }) {
  const [status, setStatus] = useState("");
  return <>
    <button type="button" onClick={async () => {
      try {
        await navigator.clipboard.writeText(value);
        setStatus("Copied");
      } catch {
        setStatus("Copy failed. Select the text to copy it manually.");
      }
    }}>Copy {label}</button>
    <small role="status">{status}</small>
  </>;
}

function SigningKey({ value, dismiss }: { value: string; dismiss: () => void }) {
  const [shown, setShown] = useState(false);
  return <div className="wf-tools">
    <strong>Save the signing key now. It cannot be retrieved again.</strong>
    <CopyValue label="key" value={value} />
    <button type="button" onClick={() => setShown(!shown)}>{shown ? "Hide key" : "Reveal key"}</button>
    {shown && <code>{value}</code>}
    <button type="button" onClick={dismiss}>Dismiss key</button>
  </div>;
}

// Scoped to the visible Triggers tab. Secrets never enter setup, a preview,
// an error message, a live region or the persisted workflow definition.
export function WorkflowWebhook({ request, agent, revokeOnly }: {
  request: EndpointRequest; agent?: string; revokeOnly?: boolean;
}) {
  const [endpoint, setEndpoint] = useState<WorkflowEventEndpoint>();
  const [confirm, setConfirm] = useState<"rotate" | "disable">();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function perform(action: Parameters<EndpointRequest>[0]) {
    setBusy(true);
    setConfirm(undefined);
    setFailed(false);
    setEndpoint(undefined);
    try {
      const result = await request(action);
      if (typeof result.enabled !== "boolean" || (action === "rotate" && (!result.enabled || !result.signingKey))) {
        throw new Error();
      }
      setEndpoint({ enabled: result.enabled, url: result.url, signingKey: action === "rotate" ? result.signingKey : undefined });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return <>
    <div className="wf-tools">
      {!revokeOnly && <button type="button" disabled={busy || !!confirm || !!endpoint?.signingKey} onClick={() => void perform("read")}>
        {endpoint ? "Refresh webhook status" : "Manage signed webhook"}
      </button>}
      {busy && <span role="status">Checking webhook…</span>}
      {endpoint && <span role="status">{endpoint.enabled ? "Listening" : "Off"} · {agent ?? "This Agent"}</span>}
      {!revokeOnly && endpoint?.url && <><code>{endpoint.url}</code><CopyValue key={endpoint.url} label="URL" value={endpoint.url} /></>}
      {!revokeOnly && endpoint && !confirm && !endpoint.signingKey && <button type="button" onClick={() => setConfirm("rotate")}>
        {endpoint.enabled ? "Rotate signing key" : "Turn on webhook"}
      </button>}
      {!busy && !confirm && !endpoint?.signingKey && (endpoint?.enabled || failed || (revokeOnly && !endpoint)) &&
        <button type="button" onClick={() => setConfirm("disable")}>Disable webhook</button>}
    </div>
    {failed && <p role="alert">The owner declined the request or is unavailable. Check webhook status before trying again.</p>}
    {confirm && (!revokeOnly || confirm === "disable") && <>
      <p>{confirm === "disable" ? "Stop accepting deliveries" : "Create a new URL and signing key"} for all workflows
        on {agent ?? "this Agent"}? Any previous URL and key will stop working immediately. Saved rules stay in place.</p>
      <div className="wf-tools">
        <button type="button" onClick={() => void perform(confirm)}>{confirm === "disable" ? "Confirm disable" : "Create URL and key"}</button>
        <button type="button" onClick={() => setConfirm(undefined)}>Cancel</button>
      </div>
    </>}
    {!revokeOnly && endpoint?.signingKey && <SigningKey value={endpoint.signingKey}
      dismiss={() => setEndpoint({ enabled: endpoint.enabled, url: endpoint.url })} />}
    {!revokeOnly && <details>
      <summary>Sending signed events</summary>
      <p>One local endpoint serves this Agent until the owner exits. POST the example envelope as UTF-8 JSON
        (application/json, up to 64 KiB). Include sender metadata in the signed body’s headers object.</p>
      <p>Set HTTP headers <code>webhook-id</code> to a unique delivery ID (1–128 letters, digits or . _ : -),
        <code> webhook-timestamp</code> to Unix seconds within five minutes and <code>webhook-signature</code> to
        {" "}<code>v1,</code> followed by the base64 HMAC-SHA256 of <code>id.timestamp.exactBody</code>.
        Remove the <code>whsec_</code> prefix and base64-decode the remaining bytes before signing.</p>
      <p>Reuse the same ID for retries. This Agent ignores duplicate IDs for the same workflow and event name,
        even after a restart or rebind. Cooldown separately limits matches for a filter.</p>
    </details>}
  </>;
}
