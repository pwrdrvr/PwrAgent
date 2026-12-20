import { useEffect, useRef, useState, type Ref } from "react";
import type { FederationPairingSessionSnapshot } from "@pwragent/shared/contracts/federation";
import type { CloudflareSetupStatus } from "@pwragent/shared/contracts/federation-cloudflare";
import { connectComputerEndpoint, normalizePairingCode } from "@pwragent/shared/federation-pairing";
import type { DesktopApi } from "../../lib/desktop-api";
import { SettingsCopyValue } from "./SettingsCopyValue";
import { SettingsField, SettingsPendingIndicator } from "./SettingsLayout";

export function ComputerCode({ session, api, panel }: {
  session: FederationPairingSessionSnapshot;
  api?: DesktopApi;
  panel: Ref<HTMLDivElement>;
}) {
  const [error, setError] = useState(false);
  if (!session.connectEndpoint) return null;
  if (session.enrolledPeer) return <p role="status">Paired with {session.enrolledPeer.label} · {session.enrolledPeer.permissionRole} access</p>;
  if (session.state === "expired" || session.state === "locked") return <p role="status">This code is {session.state}. Open a new code to try again.</p>;
  if (session.state !== "open" && session.state !== "claimed") return null;
  return <div ref={panel} className="cloudflare-setup__state connect-gateway" role="group" aria-label="Computer pairing">
    {session.state === "claimed" ? <p role="status">Code accepted. Waiting for the computer to connect…</p> : <>
      <strong>Pair one computer · Contained access</strong>
      <p>On the other computer, open Settings → Federation → PwrAgent Connect → Connect to a gateway. Enter this address and sign in with an allowed email.</p>
      <SettingsCopyValue iconOnly value={session.connectEndpoint} label="Connect address" desktopApi={api} />
      <SettingsCopyValue iconOnly value={session.formattedCode} label="pairing code" desktopApi={api} />
      <p>Use once before {new Date(session.expiresAt).toLocaleTimeString()}. Share only with the person you want to pair.</p>
    </>}
    <button type="button" className="button button--secondary" onClick={() => {
      void api?.cancelFederationPairing?.({ sessionId: session.id }).catch(() => setError(true));
    }}>Stop computer pairing</button>
    {error && <p role="alert">Could not stop pairing. Try again.</p>}
  </div>;
}

export function JoinComputer({ configure, disabled, connected }: {
  configure: NonNullable<DesktopApi["configureFederationCloudflare"]>;
  disabled: boolean;
  connected: (next: CloudflareSetupStatus, recovered?: boolean) => void;
}) {
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [step, setStep] = useState<"address" | "confirm" | "browser" | "code" | "joining">("address");
  const attempt = useRef<string | undefined>(undefined);
  const endpoint = connectComputerEndpoint(address);
  const parsed = normalizePairingCode(code);

  useEffect(() => () => {
    if (attempt.current) void configure({ action: "cancel-computer", attempt: attempt.current }).catch(() => {});
    attempt.current = undefined;
  }, [configure]);

  const reset = () => {
    if (attempt.current) void configure({ action: "cancel-computer", attempt: attempt.current }).catch(() => {});
    attempt.current = undefined;
    setCode("");
    setError("");
    setStep("address");
  };
  const submit = async () => {
    if (step === "address") {
      if (!endpoint) return setError("Enter just the gateway domain, such as connect.example.com.");
      setError("");
      setStep("confirm");
      return;
    }
    if (step !== "code" && step !== "confirm") return;
    const signingIn = step === "confirm";
    const id = signingIn ? crypto.randomUUID() : attempt.current;
    if (!id || !endpoint) return;
    attempt.current = id;
    setError("");
    setStep(signingIn ? "browser" : "joining");
    try {
      if (signingIn) {
        await configure({ action: "authorize-computer", address: endpoint, attempt: id });
        if (attempt.current === id) setStep("code");
      } else {
        const next = await configure({ action: "join-computer", attempt: id, code });
        if (attempt.current !== id) return;
        attempt.current = undefined;
        setCode("");
        setStep("address");
        connected(next);
      }
    } catch (err) {
      if (attempt.current !== id) return;
      if (!signingIn) {
        // Restart and the final connection read can fail after the profile
        // already holds the pins. Never offer a consumed code in that case.
        const current = await configure({ action: "status" }).catch(() => undefined);
        if (attempt.current !== id) return;
        if (current?.computerPairing === "enrolled") {
          reset();
          connected(current, true);
          return;
        }
      }
      if (signingIn) attempt.current = undefined;
      setStep(signingIn ? "confirm" : "code");
      setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "") : "Could not pair. Try again.");
    }
  };

  const enteringCode = step === "code" || step === "joining";
  return <div className="cloudflare-setup__state connect-gateway" role="group" aria-label="Computer pairing">
    <strong>Connect to a gateway</strong>
    {step === "address" ? <>
      <p>On the gateway, choose Pair a computer. Enter the Connect address it shows.</p>
      <SettingsField label="Connect address" layout="stacked" control={<input className="settings-input"
        aria-label="Connect address" placeholder="connect.example.com" autoComplete="off" spellCheck={false}
        value={address} onChange={event => setAddress(event.target.value)} />} />
    </> : <>
      <strong>{endpoint}</strong>
      <p>{enteringCode ? "Enter the one-time code shown on this gateway."
        : "Check that this address matches the gateway you trust. Your browser will open Cloudflare Access for this domain."}</p>
    </>}
    {enteringCode && <SettingsField label="Pairing code" layout="stacked" control={<input className="settings-input"
      aria-label="Connect pairing code" placeholder="XXXX-XXXX" autoComplete="off" spellCheck={false}
      disabled={step === "joining"} value={code} onChange={event => setCode(event.target.value)} />} />}
    <div className="settings-button-row">
      {step !== "browser" && <button type="button" className="button button--primary"
        disabled={disabled || step === "joining" || (enteringCode && (parsed.kind !== "code" || !parsed.valid))}
        onClick={() => void submit()}>{step === "address" ? "Review address" : enteringCode ? "Pair this computer" : "Confirm and sign in"}</button>}
      {step !== "address" && step !== "joining" && <button type="button" className="button button--secondary" onClick={reset}>
        {step === "browser" ? "Cancel sign-in" : enteringCode ? "Start again" : "Edit address"}
      </button>}
      <SettingsPendingIndicator pending={step === "browser" || step === "joining"}
        label={step === "browser" ? "Finish signing in in your browser…" : "Checking the code and connecting…"} />
    </div>
    {error && <p className="cloudflare-setup__error" role="alert">{error}</p>}
  </div>;
}
