import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { QRCodeSVG } from "qrcode.react";
import type { CloudflareSetupRequest, CloudflareSetupStatus } from "@pwragent/shared/contracts/federation-cloudflare";
import type { DesktopApi } from "../../lib/desktop-api";
import { SettingsPendingIndicator } from "./SettingsLayout";

type Request = Extract<CloudflareSetupRequest, { action: `connect-${string}` }>;
type Action = Request["action"];
type Status = NonNullable<CloudflareSetupStatus["connect"]>;

const states: Record<Status["state"], string> = {
  off: "Off", starting: "Starting", online: "Online",
  reconnecting: "Reconnecting", failed: "Unavailable",
};

export function ConnectSetup({ api, enabled = true, checking = false, pairRef }: {
  api?: DesktopApi;
  enabled?: boolean;
  checking?: boolean;
  pairRef?: Ref<() => void>;
}) {
  const configure = api?.configureFederationCloudflare;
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

  const run = useCallback(async (request: Request, pairAfterCheck = false) => {
    if (!configure) return;
    if (busy) return;
    generation.current++;
    setBusy(request.action);
    setError(undefined);
    try {
      const result = await configure(request);
      if (pairAfterCheck && result.connect?.state === "online") {
        const pairing = await configure({ action: "connect-pair" });
        setStatus(pairing.connect);
      } else setStatus(result.connect);
      setConfirmUnlink(false);
    } catch {
      setError("Connect could not complete that change. Check the connection and try again.");
    } finally {
      setBusy(undefined);
    }
  }, [busy, configure]);

  useImperativeHandle(pairRef, () => () => {
    if (enabled) void run({ action: "connect-gateway" }, true);
  }, [enabled, run]);

  const button = (label: string, request: Request, primary = false) => (
    <button type="button" className={primary ? "button button--primary" : "button button--secondary"}
      disabled={!configure || !status || !!busy}
      aria-busy={busy === request.action || undefined} onClick={() => void run(request)}>{label}</button>
  );
  const invite = enabled ? status?.invite : undefined;
  const candidate = invite?.candidate;
  const readiness = status?.readiness?.kind;
  const qr = useRef<HTMLDivElement>(null);
  // Rechecking an existing invite must not take focus back from Cancel.
  const qrNonce = status?.invite?.candidate ? undefined : status?.invite?.nonce;
  const checkingQr = checking && status?.invite && !status.invite.candidate;
  useEffect(() => {
    if (qrNonce) qr.current?.focus();
  }, [qrNonce]);
  if (!enabled && !status?.linked) {
    // Unlinking a legacy tunnel leaves the DNS record and tunnel to remove.
    return status?.detail ? <p role="status">{status.detail}</p> : null;
  }
  return <div className="cloudflare-setup">
      <strong>iPhones{status && " · " + states[status.state]}</strong>
      {!status?.linked ? <>
        <p>Cloudflare checks sign-in before traffic reaches this computer. You approve each phone here.</p>
        <div className="settings-button-row">
          {button("Use protected gateway", { action: "connect-gateway" }, true)}
        </div>
      </> : <>
        <p>End-to-end encrypted · {status.hostname}</p>
        {status.devices?.length ? <div className="connect-devices">
          {status.devices.map(({ key, send }) => <div key={key} className="cloudflare-setup__client">
            <span>iPhone · {key.slice(0, 8)} · {send ? "Read and send" : "Read only"}</span>
            {button("Revoke " + key.slice(0, 8), { action: "connect-revoke", key })}
          </div>)}
        </div> : null}
        {!enabled && status.invite && !checkingQr && <p role="status">Pairing is paused until gateway checks pass.</p>}
        {(checkingQr || (invite && !candidate)) && <>
          <p>Scan with the iPhone Camera, then sign in through Cloudflare Access. This code expires in five minutes.</p>
          {invite ? <div className="connect-qr" tabIndex={-1} ref={qr}><QRCodeSVG title="Pair this computer with PwrAgent on iPhone" value={invite.url} size={216} marginSize={4} /></div>
            : <div className="connect-qr-paused" role="status">Pairing is paused while the gateway is checked.</div>}
          <div className="settings-button-row">
            <button type="button" className="button button--secondary" disabled={!invite} onClick={() => {
              if (!invite) return;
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
          {enabled && status.state === "online" && !invite && button("Pair iPhone", { action: "connect-pair" }, true)}
          {status.invite && button("Cancel pairing", { action: "connect-dismiss" })}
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
        <li>Connect the Cloudflare account in step 2.</li>
        <li>Run Audit Cloudflare settings in step 5 and check that it saved the values.</li>
        <li>Choose {status?.linked ? "Retry Connect" : "Use protected gateway"} here. Pair iPhone appears once Connect is online.</li>
      </ol>}
      {status?.compatibility && <p role="note">{status.compatibility.detail}</p>}
      {error && <p role="alert" className="cloudflare-setup__error">{error}</p>}
    </div>;
}
