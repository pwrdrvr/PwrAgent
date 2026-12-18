import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import type { CloudflareSetupRequest, CloudflareSetupStatus } from "@pwragent/shared/contracts/federation-cloudflare";
import type { DesktopApi } from "../../lib/desktop-api";
import { SettingsPendingIndicator, SettingsSection, useFocusSettingsSection } from "./SettingsLayout";

type Request = Extract<CloudflareSetupRequest, { action: `connect-${string}` }>;
type Action = Request["action"];
type Status = NonNullable<CloudflareSetupStatus["connect"]>;

const states: Record<Status["state"], string> = {
  off: "Off", starting: "Starting", online: "Online",
  reconnecting: "Reconnecting", failed: "Unavailable",
};

export function ConnectSetup({ api }: { api?: DesktopApi }) {
  const configure = api?.configureFederationCloudflare;
  const focusSection = useFocusSettingsSection();
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<Action>();
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const interval = status?.invite ? 1200 : 5000;
  const generation = useRef(0);
  const polling = status?.linked || status?.state === "starting";
  useEffect(() => {
    if (!configure || busy) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const version = generation.current;
      try {
        const result = await configure({ action: "connect-status" });
        if (active && version === generation.current) setStatus(result.connect);
      } catch {
        if (active && version === generation.current) {
          setStatus(previous => previous && { ...previous, state: "failed", detail: "Could not refresh Connect status." });
        }
      }
      if (active && polling) timer = setTimeout(() => void poll(), interval);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [configure, busy, polling, interval]);

  async function run(request: Request) {
    if (!configure) return;
    if (busy) return;
    generation.current++;
    setBusy(request.action);
    setError(undefined);
    try {
      const result = await configure(request);
      setStatus(result.connect);
      setConfirmUnlink(false);
    } catch {
      setError("Connect could not complete that change. Check the connection and try again.");
    } finally {
      setBusy(undefined);
    }
  }

  const button = (label: string, request: Request, primary = false) => (
    <button type="button" className={primary ? "button button--primary" : "button button--secondary"}
      disabled={!configure || !status || !!busy}
      aria-busy={busy === request.action || undefined} onClick={() => void run(request)}>{label}</button>
  );
  const invite = status?.invite;
  const candidate = invite?.candidate;
  const readiness = status?.readiness?.kind;
  // Only a computer with no gateway starts from scratch; every other state
  // repairs the saved one.
  const cloudflareLabel = !readiness || readiness === "no-gateway" ? "Set up Cloudflare Access" : "Open Cloudflare Access";
  // These are repaired by unlinking here, not under Cloudflare Access.
  const repairsInCloudflare = !!readiness && readiness !== "access-changed" && readiness !== "legacy-link";
  return <SettingsSection sectionId="connect" eyebrow="Remote access" title="PwrAgent Connect"
    chip={status && states[status.state]}
    chipKind={status?.state === "online" ? "ok" : status?.state === "failed" ? "warn" : "muted"}>
    <div className="cloudflare-setup">
      {!status?.linked ? <>
        <p>Read and reply to this computer’s threads on iPhone. Use the gateway configured under Cloudflare Access with Sign-in enabled.</p>
        <p>Cloudflare checks your sign-in before traffic enters the tunnel. You approve each phone here; computers join with setup files under Cloudflare Access instead.</p>
        <div className="settings-button-row">
          {button("Use protected gateway", { action: "connect-gateway" }, true)}
          {focusSection && <button type="button" className="button button--secondary"
            onClick={() => focusSection("cloudflare")}>{cloudflareLabel}</button>}
        </div>
      </> : <>
        <p>End-to-end encrypted · {status.hostname}</p>
        {status.devices?.map(({ key, send }) => <div key={key} className="settings-button-row">
          <span>iPhone · {key.slice(0, 8)} · {send ? "Read and send" : "Read only"}</span>
          {button("Revoke " + key.slice(0, 8), { action: "connect-revoke", key })}
        </div>)}
        {invite && !candidate && <>
          <p>Scan with the iPhone Camera, then sign in through Cloudflare Access. This code expires in five minutes.</p>
          <QRCodeSVG title="Pair this computer with PwrAgent on iPhone" value={invite.url} size={216} marginSize={4} />
          <div className="settings-button-row">
            <button type="button" className="button button--secondary" onClick={() => {
              void navigator.clipboard.writeText(invite.url).catch(() => setError("Could not copy the link. Scan the code instead."));
            }}>Copy pairing link</button>
          </div>
        </>}
        {invite && candidate && <>
          <p role="status">Approve only if your iPhone shows <strong>{candidate.code}</strong>. Sending lets this phone start work with your threads’ existing permissions.</p>
          <div className="settings-button-row">
            {button("Allow reading", { action: "connect-approve", key: candidate.key, nonce: invite.nonce, send: false })}
            {button("Allow reading and sending", { action: "connect-approve", key: candidate.key, nonce: invite.nonce, send: true }, true)}
          </div>
        </>}
        <div className="settings-button-row">
          {status.state === "failed" && button("Retry Connect", { action: "connect-retry" }, true)}
          {repairsInCloudflare && focusSection && <button type="button" className="button button--secondary"
            onClick={() => focusSection("cloudflare")}>Open Cloudflare Access</button>}
          {status.state === "online" && !invite && button("Pair iPhone", { action: "connect-pair" }, true)}
          {invite && button("Cancel pairing", { action: "connect-dismiss" })}
          {!confirmUnlink && <button type="button" className="button button--secondary"
            onClick={() => setConfirmUnlink(true)}>Unlink this computer</button>}
        </div>
        {confirmUnlink && <>
          <p>Disconnect and forget all phones? The Federation gateway will keep running.</p>
          <div className="settings-button-row">
            {button("Stop and unlink", { action: "connect-unlink" })}
            <button type="button" className="button button--secondary" onClick={() => setConfirmUnlink(false)}>Keep linked</button>
          </div>
        </>}
      </>}
      <SettingsPendingIndicator pending={!!busy} label={busy === "connect-gateway" ? "Checking Cloudflare Access…" : "Updating Connect…"} />
      {status?.detail && <p role="status">{status.detail}</p>}
      {readiness === "verification-metadata" && <ol className="cloudflare-setup__steps" aria-label="Refresh iPhone sign-in values">
        <li>Under Cloudflare Access, connect the account API token in step 2. It stays in memory only.</li>
        <li>Run Audit Cloudflare settings in step 5 and check that it saved the values.</li>
        <li>Choose {status?.linked ? "Retry Connect" : "Use protected gateway"} here. Pair iPhone appears once Connect is online.</li>
      </ol>}
      {status?.compatibility && <p role="note">{status.compatibility.detail}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
  </SettingsSection>;
}
