import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { QRCodeSVG } from "qrcode.react";
import type { CloudflareSetupRequest, CloudflareSetupStatus, ConnectOmission } from "@pwragent/shared/contracts/federation-cloudflare";
import { phonePermissions, phoneRelayEntry, type PhonePermission } from "@pwragent/shared/contracts/pwf3-phone";
import type { DesktopApi } from "../../lib/desktop-api";
import { PendingSpinner } from "../../components/PendingSpinner";
import { SettingsCopyButton } from "./SettingsCopyValue";
import { SettingsPendingIndicator } from "./SettingsLayout";

type Request = Extract<CloudflareSetupRequest, { action: `connect-${string}` }>;
type Action = Request["action"];
type Removal = { action: "connect-unlink" } | { action: "connect-revoke"; key: string }
  | { action: "connect-permission"; key: string; permission: PhonePermission; allow: false };
const permissionNames: Record<PhonePermission, string> = {
  settings: "Change thread model, reasoning and access, including Full Access",
  attachments: "Attach files to messages",
  terminal: "Terminal access (run shell commands)",
  git: "Read Git status and diffs",
  merge: "Merge attached pull requests after checks pass",
};
type Status = NonNullable<CloudflareSetupStatus["connect"]>;
type Repair = NonNullable<CloudflareSetupStatus["connectRepair"]>;
type Step = NonNullable<Repair["step"]>;
type Stop = NonNullable<Repair["stopped"]>;
type Tone = "idle" | "dim" | "active" | "ok" | "warn" | "fail";
type Node = [tone: Tone, note: string];

const states: Record<Status["state"], string> = {
  off: "Off", starting: "Starting", online: "Online",
  reconnecting: "Reconnecting", failed: "Unavailable",
};

const steps: readonly [Step, string, string][] = [
  ["sign-in", "Sign in to Cloudflare", "Opens your browser"],
  ["read", "Read Access values", "Audience and team domain"],
  ["check", "Check Connect", "Lets a signed-in phone through"],
];

/** Where each stop leaves the route, and what to say about it. */
const stops: Record<Stop, { access: Node; failed: Step; message: string }> = {
  "account-token": {
    access: ["idle", "Signed out"], failed: "sign-in",
    message: "Browser sign-in is unavailable in this build. Connect your Cloudflare account, then retry the repair.",
  },
  refused: {
    access: ["fail", "Read refused"], failed: "read",
    message: "Cloudflare refused to let this computer’s account token read the Access organization. Browser sign-in includes that permission.",
  },
  "no-organization": {
    access: ["fail", "No organization"], failed: "read",
    message: "This Cloudflare account has no Zero Trust organization, so there’s no team domain to read. Finish setting it up in Zero Trust, then repair again.",
  },
  unavailable: {
    access: ["fail", "No answer"], failed: "read",
    message: "Cloudflare didn’t answer when PwrAgent asked for the Access values. Nothing was changed. Try again in a moment.",
  },
  missing: {
    access: ["fail", "Values not returned"], failed: "read",
    message: "Cloudflare answered without the Access values. Repair again; if this repeats, run Audit Cloudflare settings under Cloudflare Access for details.",
  },
  checks: {
    access: ["fail", "Checks failed"], failed: "read",
    message: "Some Cloudflare Access checks failed, so the iPhone route stays closed. Fix the failed checks listed for this gateway, then repair again.",
  },
  renewal: {
    access: ["fail", "Token not renewed"], failed: "read",
    message: "Cloudflare didn’t extend the gateway’s service token. In Cloudflare Zero Trust, open Service credentials and refresh the token ending in “Endpoint validator”, then choose Retry Connect.",
  },
};

const glyphs = {
  phone: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.5" /><path d="M10.5 5h3" /></svg>,
  access: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 18.5h10.5a4 4 0 0 0 .4-8 6 6 0 0 0-11.6 1.2A3.4 3.4 0 0 0 7 18.5z" /><path d="M10 14l1.6 1.6L14.5 12.7" /></svg>,
  mac: <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="1.5" /><path d="M2 19h20" /></svg>,
};

const badges: Partial<Record<Tone, ReactNode>> = {
  ok: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>,
  warn: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 6v7M12 17.5v.5" /></svg>,
  fail: <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17" /></svg>,
};

// Only this pane names these computers. An iPhone is never told that a
// computer it cannot see exists.
const omissions: [ConnectOmission, string][] = [
  ["protocol", "Uses the legacy Federation protocol. Turn on “Use Federation protocol v3” in Settings → Federation on both computers."],
  ["update", "Update PwrAgent on it."],
  ["relayed", "Connected through another gateway. For dashboard access, connect it directly to this computer or pair the iPhone with that gateway."],
  ["access", "Peer access does not cover threads. Set Peer access to Full in Settings → Federation on both computers."],
  ["read-only", "Listed, but its threads do not open. Update PwrAgent on it."],
];

function RelayGrant({ gateway, deviceKey, api }: { gateway?: string; deviceKey: string; api?: DesktopApi }) {
  const entry = phoneRelayEntry(gateway, deviceKey);
  if (!entry) return null;
  return <small className="connect-relay-grant">
    <span>Relay grant · Read only</span>
    <SettingsCopyButton iconOnly label={"relay grant for iPhone " + deviceKey.slice(0, 8)} desktopApi={api} value={entry} />
  </small>;
}

function Omitted({ computers }: { computers: NonNullable<NonNullable<CloudflareSetupStatus["connect"]>["omitted"]> }) {
  const listed = computers.every(({ reason }) => reason === "read-only");
  return <div className="connect-grants" role="group" aria-label="Computers missing from iPhones">
    <strong>{listed ? "Some threads do not open on your iPhone" : "Missing from your iPhone"}</strong>
    <ul>
      {omissions.map(([reason, remedy]) => {
        const names = computers.filter(item => item.reason === reason).map(({ label }) => label);
        return names.length ? <li key={reason}><strong>{names.join(", ")}</strong> · {remedy}</li> : null;
      })}
    </ul>
  </div>;
}

function RouteNode({ glyph, label, node: [tone, note] }: { glyph: ReactNode; label: string; node: Node }) {
  return <div className={`connect-route__node connect-route__node--${tone}`}>
    <span className="connect-route__tile">
      {glyph}
      {tone === "active" ? <span className="connect-route__badge"><PendingSpinner pairing="paired" size="sm" /></span>
        : badges[tone] && <span className="connect-route__badge">{badges[tone]}</span>}
    </span>
    <b>{label}</b>
    <small>{note}</small>
  </div>;
}

function stripIpcError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "") || fallback;
}

function formatRouteAddress(status: Status): string {
  const host = status.hostname ?? "";
  if (!host) return "";
  if (status.route === "tailscale-serve" && status.port !== undefined && status.port !== 443) {
    return `${host}:${status.port}`;
  }
  if (status.route === "tailscale-direct" && status.port !== undefined) {
    return `${host}:${status.port}`;
  }
  return host;
}

function routeDisplayName(route: Status["route"]): string {
  if (route === "tailscale-direct") return "Direct over tailnet";
  if (route === "tailscale-serve") return "Tailscale Serve";
  return "Cloudflare Access";
}

export function ConnectSetup({ api, enabled: gatewayEnabled = true, checking = false, repair: gatewayRepair = false, renewBy: gatewayRenewBy, canRepair = false, showToken, onRepaired, pairRef }: {
  api?: DesktopApi;
  enabled?: boolean;
  checking?: boolean;
  /** The saved sign-in gateway lacks the values Connect checks phones against. */
  repair?: boolean;
  /** Saved expiry of the gateway’s own Cloudflare token, once it is due for renewal. */
  renewBy?: string;
  canRepair?: boolean;
  showToken?: () => void;
  onRepaired?: () => void;
  pairRef?: Ref<() => void>;
}) {
  const configure = api?.configureFederationCloudflare;
  const [status, setStatus] = useState<Status>();
  const routeKind = status?.route;
  const tailscale = routeKind === "tailscale-serve" || routeKind === "tailscale-direct";
  const enabled = tailscale || gatewayEnabled;
  const repair = !tailscale && gatewayRepair;
  const renewBy = tailscale ? undefined : gatewayRenewBy;
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<Action>();
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [step, setStep] = useState<Step>();
  const [stopped, setStopped] = useState<Stop>();
  const [reached, setReached] = useState<ReadonlySet<Step>>(new Set());
  // The gateway pane re-reads the saved values on its own timer; until it
  // does, `repair` still reports what this repair just saved.
  const [repaired, setRepaired] = useState(false);
  useEffect(() => {
    if (!repair) setRepaired(false);
  }, [repair]);
  const interval = status?.invite ? 1200 : 5000;
  const generation = useRef(0);
  const available = enabled || canRepair;
  // A late status is not consent to issue an invite. Leaving this pane or
  // losing eligibility invalidates the continuation, even if later restored.
  useLayoutEffect(() => () => { generation.current++; }, [available, configure]);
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
  }, [configure, busy, polling, interval, available]);

  // The repair holds the setup latch for a browser sign-in; its step is read
  // from the status the main process keeps for it. A step can finish between
  // two polls, so the steps it ran come from the main process too.
  const reach = useCallback((steps: readonly Step[] | undefined) => {
    if (steps?.length) setReached(previous => steps.every(step => previous.has(step)) ? previous : new Set([...previous, ...steps]));
  }, []);
  useEffect(() => {
    if (!configure || busy !== "connect-repair") return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const repair = (await configure({ action: "connect-status" }).catch(() => undefined))?.connectRepair;
      if (!active) return;
      const current = repair?.step;
      if (current) {
        reach([...repair.reached ?? [], current]);
        setStep(current);
      }
      timer = setTimeout(() => void poll(), 500);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [configure, busy, reach]);

  const run = useCallback(async (request: Request, pairAfterCheck = false) => {
    if (!configure) return;
    if (busy) return;
    const version = ++generation.current;
    setBusy(request.action);
    setError(undefined);
    if (request.action === "connect-repair") {
      setReached(new Set());
      setStep(undefined);
      setStopped(undefined);
      setRepaired(false);
    }
    try {
      const result = await configure(request);
      if (pairAfterCheck && version !== generation.current) return;
      const online = !result.connectRepair?.stopped && result.connect?.state === "online";
      if (request.action === "connect-repair") {
        reach(result.connectRepair?.reached);
        setStopped(result.connectRepair?.stopped);
        // A cancel also ends without a stop; only a running Connect proves the values were saved.
        setRepaired(online);
        if (online) onRepaired?.();
      }
      if (pairAfterCheck && online && !result.connect?.invite) {
        const pairing = await configure({ action: "connect-pair" });
        setStatus(pairing.connect);
      } else setStatus(result.connect);
      setConfirmUnlink(false);
    } catch {
      if (version === generation.current) setError("Connect could not complete that change. Check the connection and try again.");
    } finally {
      setBusy(undefined);
      setStep(undefined);
    }
  }, [busy, configure, onRepaired, reach]);
  // A phone can be lost during a check or a repair, so taking one away does not wait for either.
  const [removing, setRemoving] = useState<string>();
  const remove = async (request: Removal) => {
    if (!configure || removing) return;
    setRemoving("key" in request ? request.key : request.action);
    setError(undefined);
    // Nobody asked for a new pairing code after this.
    if (request.action === "connect-unlink") generation.current++;
    try {
      setStatus((await configure(request)).connect);
      setConfirmUnlink(false);
    } catch (err) {
      setError(stripIpcError(err, "Connect could not complete that change. Check the connection and try again."));
    } finally {
      setRemoving(undefined);
    }
  };
  const removal = (label: string, request: Removal) => (
    <button type="button" className="button button--secondary" disabled={!configure || !status || !!removing}
      aria-busy={removing === ("key" in request ? request.key : request.action) || undefined} onClick={() => void remove(request)}>{label}</button>
  );
  const open = (request: CloudflareSetupRequest) => {
    void configure?.(request).catch(() => setError("Could not open Cloudflare. Check the connection and try again."));
  };
  const cancelRepair = () => {
    generation.current++;
    void configure?.({ action: "cancel-authorization" }).catch(() => undefined);
  };

  const expired = status?.readiness?.kind === "validator-expired";
  useImperativeHandle(pairRef, () => () => {
    if (enabled) void run({ action: repair || expired ? "connect-repair" : "connect-gateway" }, true);
  }, [enabled, repair, expired, run]);

  const button = (label: string, request: Request, primary = false) => (
    <button type="button" className={primary ? "button button--primary" : "button button--secondary"}
      disabled={!configure || !status || !!busy}
      aria-busy={busy === request.action || undefined} onClick={() => void run(request)}>{label}</button>
  );
  const invite = enabled ? status?.invite : undefined;
  const candidate = invite?.candidate;
  const readiness = status?.readiness?.kind;
  const qr = useRef<HTMLDivElement>(null);
  // The invite can arrive before the gateway refresh makes its QR visible.
  // Only focus it once, so a recheck never takes focus back from Cancel.
  const focusedNonce = useRef<string | undefined>(undefined);
  const qrNonce = candidate ? undefined : invite?.nonce;
  const checkingQr = !tailscale && checking && status?.invite && !status.invite.candidate;
  useEffect(() => {
    const node = qr.current;
    if (!node || !qrNonce || focusedNonce.current === qrNonce) return;
    node.focus({ preventScroll: true });
    if (node.ownerDocument.activeElement !== node) return;
    focusedNonce.current = qrNonce;
    // Keep the code and its copy control in view together. Scrolling on
    // the next Tab would dismiss the keyboard tooltip as it opens.
    node.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [qrNonce]);
  const repairing = busy === "connect-repair";
  if (!status && configure) {
    return <div className="cloudflare-setup">
      <strong>iPhones</strong>
      <SettingsPendingIndicator pending label="Checking Connect…" />
    </div>;
  }
  const showRepair = available && ((repair && !repaired) || readiness === "verification-metadata" || expired || !!stopped || repairing);
  const tailnetPair = <div className="settings-button-row">
    <button type="button" className="button button--secondary" disabled={!configure || !status || !!busy}
      onClick={() => void run({ action: "connect-tailscale" }, true)}>Pair iPhone over Tailscale</button>
  </div>;
  if (!enabled && !showRepair && !status?.linked) {
    if (repair) return <p role="status">Repair and pair iPhone appears here once the gateway checks pass.</p>;
    // Unlinking a legacy tunnel leaves the DNS record and tunnel to remove.
    return <div className="cloudflare-setup">
      {tailnetPair}
      <p>Use Tailscale Serve with Funnel off. Connect your iPhone to the same tailnet.</p>
      {status?.detail && <p role="status">{status.detail}</p>}
      {error && <p role="alert">{error}</p>}
    </div>;
  }
  // Renewing only extends a token. The saved Access values are complete.
  const renewing = !repair && (expired || !!renewBy);
  const stop = stopped && stops[stopped];
  // A step the repair passed without stopping to show it was not needed.
  const current = repairing ? step : stop?.failed;
  const position = current ? steps.findIndex(([id]) => id === current) : -1;
  const route: Record<"phone" | "access" | "mac", Node> = repairing && step === "check"
    ? { phone: ["active", "Checking…"], access: ["ok", "Signed in"], mac: ["ok", renewing ? "Token renewed" : "Values saved"] }
    : {
      phone: status?.devices?.length ? ["idle", "Paired"] : ["dim", "Not paired"],
      access: stop ? stop.access
        : repairing && step === "sign-in" ? ["active", "Finish in your browser…"]
        : repairing && step === "read" ? ["ok", "Signed in"]
        : ["idle", "Checks each sign-in"],
      mac: repairing && step === "read" ? ["active", renewing ? "Renewing token…" : "Saving values…"]
        : ["warn", renewing ? "Gateway token expired" : "Access values missing"],
    };
  const repairButton = (label: string, primary: boolean, reauthorize = false) => <button type="button"
    className={primary ? "button button--primary" : "button button--secondary"}
    disabled={!configure || !status || !!busy}
    onClick={() => void run(reauthorize ? { action: "connect-repair", reauthorize } : { action: "connect-repair" }, !renewing || !status?.devices?.length)}>{label}</button>;
  const repairView = showRepair && <div className="connect-repair">
    <div className="connect-route" role="group" aria-label="iPhone route">
      <RouteNode glyph={glyphs.phone} label="iPhone" node={route.phone} />
      <span aria-hidden="true" className={`connect-route__segment${route.phone[0] === "active" ? " connect-route__segment--drawing" : ""}`} />
      <RouteNode glyph={glyphs.access} label="Cloudflare Access" node={route.access} />
      <span aria-hidden="true" className="connect-route__segment connect-route__segment--ok" />
      <RouteNode glyph={glyphs.mac} label="This Mac" node={route.mac} />
    </div>
    {stop ? <p role="alert" className="cloudflare-setup__error">{stop.message}</p>
      : !repairing && <p role="status">{status?.detail ?? "Repair reads the missing Access values from Cloudflare and checks this gateway before showing the QR code."}</p>}
    {(repairing || (stop && stopped !== "account-token")) && <ol className="connect-repair__steps" aria-label="Repair steps">
      {steps.map(([id, title, note], index) => {
        const state = index < position ? "done" : index > position ? "pending" : repairing ? "current" : "failed";
        const skipped = state === "done" && !reached.has(id);
        const renews = renewing && id === "read";
        return <li key={id} className={`connect-repair__step connect-repair__step--${state}`}
          aria-current={state === "current" ? "step" : undefined}>
          <span className="connect-repair__dot">
            {state === "current" ? <PendingSpinner pairing="paired" size="sm" />
              : state === "done" ? badges.ok : state === "failed" ? badges.fail : index + 1}
          </span>
          <span>{renews ? "Renew gateway token" : title}
            <small>{skipped ? "Not needed" : renews ? "Keeps every pairing" : note}</small></span>
          {state === "current" && id !== "check" && <button type="button" className="button button--ghost"
            onClick={cancelRepair}>Cancel</button>}
        </li>;
      })}
    </ol>}
    {!repairing && <div className="settings-button-row">
      {!stop && repairButton(renewing ? "Renew and reconnect" : "Repair and pair iPhone", true)}
      {stopped === "account-token" && <button type="button" className="button button--primary"
        onClick={showToken ?? (() => open({ action: "account-token-link", gate: "oauth" }))}>Connect with an account token</button>}
      {stopped === "refused" && repairButton("Sign in with Cloudflare instead", true, true)}
      {stopped === "no-organization" && <button type="button" className="button button--primary"
        onClick={() => open({ action: "open-link", link: "dash-zero-trust" })}>Open Zero Trust</button>}
      {stop && stopped !== "refused"
        && repairButton("Repair again", stopped === "unavailable" || stopped === "missing")}
    </div>}
  </div>;
  return <div className="cloudflare-setup">
      <strong>iPhones{status && " · " + (repairing ? "Repairing" : stopped ? "Stopped" : states[status.state])}</strong>
      {!status?.linked && !stopped && !repairing && tailnetPair}
      {repairView}
      {!status?.linked ? !showRepair && <>
        <p>Cloudflare checks sign-in before traffic reaches this computer. You approve each phone here.</p>
        <div className="settings-button-row">
          <button type="button" className="button button--primary" disabled={!configure || !status || !!busy}
            onClick={() => void run({ action: "connect-gateway" }, true)}>Pair iPhone</button>
        </div>
      </> : <>
        <p>{tailscale ? `${routeDisplayName(routeKind)} · ` : ""}End-to-end encrypted{formatRouteAddress(status) ? ` · ${formatRouteAddress(status)}` : ""}</p>
        {status.state !== "online" && status.devices?.length ? <p role="note">You can revoke an iPhone or remove a permission now. It applies before any iPhone reconnects.</p> : null}
        {status.state === "online" && !showRepair && available && renewBy && Date.parse(renewBy) > Date.now() && <>
          <p role="note">This gateway’s Cloudflare token expires {new Date(renewBy).toLocaleDateString()}. After that, iPhones cannot reconnect until it is renewed.</p>
          <div className="settings-button-row">
            {button("Renew token", { action: "connect-repair" })}
          </div>
        </>}
        {status.devices?.length ? <div className="connect-devices">
          {status.devices.map(({ key, send, permissions }) => <div key={key} className="cloudflare-setup__client">
            <div>
              <span>iPhone · {key.slice(0, 8)} · {send ? "Read and send" : "Read only"}</span>
              {send && phonePermissions.map(permission => {
                const checked = !!permissions?.includes(permission);
                const change = { action: "connect-permission", permission, key } as const;
                return <small key={permission}><label>
                  <input type="checkbox" checked={checked} aria-label={permissionNames[permission] + " on iPhone " + key.slice(0, 8)}
                    disabled={!configure || !!removing || (!checked && (!enabled || !!busy || status.state !== "online"
                      || (permission === "merge" && !permissions?.includes("git"))))}
                    onChange={() => checked ? void remove({ ...change, allow: false }) : void run({ ...change, allow: true })} />
                  {" "}{permissionNames[permission]}
                </label></small>;
              })}
              <RelayGrant gateway={status.relayGateway} deviceKey={key} api={api} />
            </div>
            {removal("Revoke " + key.slice(0, 8), { action: "connect-revoke", key })}
          </div>)}
        </div> : null}
        {status.devices?.length ? <p>A paired iPhone also opens threads on your directly connected computers, with the same access it has here. Reconnect the iPhone to use new permissions. Removing a permission takes effect immediately.</p> : null}
        {status.devices?.some(device => phoneRelayEntry(status.relayGateway, device.key)) && <p>
          For voice access through another gateway, copy the grant. On the computer with the threads, paste it inside
          {" "}<code>phone_relay_grants = [ … ]</code> under <code>[federation]</code> in <code>config.toml</code>.
          The gateway in between can read relayed content. Read only prevents sending and starting work.
          Change <code>read</code> to <code>send</code> or <code>manage</code> to allow more.
          Duplicates block access. Remove the entry to end it.
        </p>}
        {status.omitted?.length ? <Omitted computers={status.omitted} /> : null}
        {!enabled && status.invite && !checkingQr && <p role="status">Pairing is paused until gateway checks pass.</p>}
        {(checkingQr || (invite && !candidate)) && <>
          <p>{tailscale ? "Connect your iPhone to Tailscale, then scan with Camera." : "Scan with the iPhone Camera, then sign in through Cloudflare Access."} This code expires in five minutes.</p>
          {invite ? <div className="connect-qr" tabIndex={-1} ref={qr}><QRCodeSVG title="Pair this computer with PwrAgent on iPhone" value={invite.url} size={216} marginSize={4} /></div>
            : <div className="connect-qr-paused" role="status">Pairing is paused while the gateway is checked.</div>}
          <div className="settings-button-row">
            <span>Pairing link</span>
            <SettingsCopyButton iconOnly label="pairing link" desktopApi={api} disabled={!invite} value={invite?.url ?? ""} />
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
          {status.state === "failed" && (!showRepair || (renewing && !repairing)) && button(tailscale ? "Retry connection" : "Retry Connect", { action: "connect-retry" }, !showRepair)}
          {enabled && !showRepair && status.state === "online" && !invite && button("Pair iPhone", { action: "connect-pair" }, true)}
          {status.invite && button("Cancel pairing", { action: "connect-dismiss" })}
          {!confirmUnlink && <button type="button" className="button button--secondary"
            onClick={() => setConfirmUnlink(true)}>Unlink this computer</button>}
        </div>
        {confirmUnlink && <>
          <p>Disconnect and forget all phones? The Federation gateway will keep running.</p>
          <div className="settings-button-row">
            {removal("Stop and unlink", { action: "connect-unlink" })}
            <button type="button" className="button button--secondary" onClick={() => setConfirmUnlink(false)}>Keep linked</button>
          </div>
        </>}
      </>}
      <SettingsPendingIndicator pending={!!removing || (!!busy && !repairing)} label={busy === "connect-gateway" ? "Checking Cloudflare Access…" : "Updating Connect…"} />
      {status?.detail && !showRepair && <p role="status">{status.detail}</p>}
      {status?.compatibility && <p role="note">{status.compatibility.detail}</p>}
      {error && <p role="alert" className="cloudflare-setup__error">{error}</p>}
    </div>;
}
