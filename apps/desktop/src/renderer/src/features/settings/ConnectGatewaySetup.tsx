import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { CloudflareSetupRequest, CloudflareSetupStatus } from "@pwragent/shared/contracts/federation-cloudflare";
import type { DesktopApi } from "../../lib/desktop-api";
import "./guided-setup/guided-setup.css";
import { GuidedFooterHint, GuidedSetupFrame } from "./guided-setup/GuidedSetupFrame";
import { SettingsCopyValue } from "./SettingsCopyValue";
import { SettingsField, SettingsPendingIndicator } from "./SettingsLayout";

type Run = (request: CloudflareSetupRequest, progress: string) => Promise<CloudflareSetupStatus | undefined>;
type SetupProps = {
  status: CloudflareSetupStatus;
  busy?: { action: CloudflareSetupRequest["action"]; progress: string };
  configure: DesktopApi["configureFederationCloudflare"];
  run: Run;
};

const domainsPerPage = 8;

export function DnsCountdown({ deadline }: { deadline: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [deadline]);
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  return <p>
    Checking the gateway in <strong role="timer" style={{ fontVariantNumeric: "tabular-nums" }}>
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </strong>. Looking up the address too soon can cause your network to cache a “not found” response.
  </p>;
}

export function DomainChoice({ status, busy, run }: SetupProps) {
  const [query, setQuery] = useState("");
  const [requestedPage, setPage] = useState(0);
  const filter = query.trim().toLowerCase();
  const matches = useMemo(() => {
    const zones = status.zones ?? [];
    if (!filter) return zones;
    return zones.filter(zone => zone.name.includes(filter) || zone.account.toLowerCase().includes(filter));
  }, [status.zones, filter]);
  const page = Math.min(requestedPage, Math.max(0, Math.ceil(matches.length / domainsPerPage) - 1));
  if (page !== requestedPage) setPage(page);
  const start = page * domainsPerPage;
  const end = Math.min(start + domainsPerPage, matches.length);
  return <>
    <SettingsField layout="stacked" label="Choose your Cloudflare domain" control={
      <input aria-label="Choose your Cloudflare domain" className="settings-input" value={query} placeholder="Search domains or accounts"
        onChange={event => { setQuery(event.target.value); setPage(0); }} disabled={!!busy} />
    } />
    {!matches.length && <p>No matching active domain. Check the account you authorized.</p>}
    {/* Rows in one list, like the reach list, not a stack of full-width buttons. */}
    {matches.length > 0 && <div className="connect-zones" role="group" aria-label="Domains">
      {matches.slice(start, end).map(zone =>
        <button type="button" className="connect-zones__row" key={zone.key} disabled={!!busy}
          onClick={() => void run({ action: "select-zone", key: zone.key }, "Checking domain…")}>
          {zone.name} · {zone.account}
        </button>)}
    </div>}
    {matches.length > domainsPerPage && <div className="settings-button-row">
      <button type="button" className="cloudflare-setup__link" disabled={!!busy || !page}
        onClick={() => setPage(page - 1)}>Previous domains</button>
      <small role="status">{start + 1}–{end} of {matches.length} domains</small>
      <button type="button" className="cloudflare-setup__link" disabled={!!busy || end === matches.length}
        onClick={() => setPage(page + 1)}>Next domains</button>
    </div>}
    <button type="button" className="cloudflare-setup__link" disabled={!!busy}
      onClick={() => void run({ action: "disconnect" }, "Disconnecting…")}>Use another account</button>
  </>;
}

const steps = ["Cloudflare account", "Address & sign-in", "Review changes", "Create & check", "Pair"].map(label => ({ label }));

export function ConnectGatewaySetup(props: SetupProps & {
  host: HTMLElement;
  listener: string;
  listenPort: number;
  reachable: boolean;
  modeChange: string;
  error?: { message: string; action?: CloudflareSetupRequest["action"] };
  onClose: () => void;
  onPair: () => void;
  onComputer: () => void;
}) {
  const { status, run, busy, configure } = props;
  const [step, setStep] = useState(status.connected ? 1 : 0);
  const published = status.phase === "Published";
  const saved = Boolean(status.hostname);
  const disabled = status.gatewayEnabled === false;
  const [token, setToken] = useState("");
  const [manual, setManual] = useState(!status.browserAuthorization);
  const [prefix, setPrefix] = useState((status.hostname ?? status.suggestedHostname)?.split(".")[0] ?? "");
  const hostname = prefix.trim() + "." + status.zoneName;
  const [emails, setEmails] = useState(status.emails?.join("\n") ?? "");
  const [plan, setPlan] = useState<CloudflareSetupStatus["gatewayPlan"]>();
  const gatewayHostname = status.hostname ?? plan?.hostname;
  const [progress, setProgress] = useState<string[]>();
  const creating = busy?.action === "provision";
  useEffect(() => {
    if (!creating || !configure) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const result = await configure({ action: "gateway-progress" }).catch(() => undefined);
      if (!active) return;
      if (result?.gatewayProgress) setProgress(result.gatewayProgress);
      timer = setTimeout(() => void poll(), 750);
    };
    void poll();
    return () => { active = false; clearTimeout(timer); };
  }, [creating, configure]);

  // A new failure scrolls itself into view; the key remounts it per message.
  const reveal = useCallback((node: HTMLElement | null) => {
    node?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, []);
  const authorize: Run = async (request, label) => {
    setToken("");
    const next = await run(request, label);
    if (next?.connected) {
      setPrefix((next.hostname ?? next.suggestedHostname)?.split(".")[0] ?? "");
      if (next.hostname) setEmails((next.emails ?? []).join("\n"));
      setStep(next.phase === "Published" ? 3 : 1);
    }
    return next;
  };
  const review = async () => {
    const next = await run({
      action: "plan-gateway", hostname: status.hostname ?? hostname, emails: emails.split(/[\s,;]+/).filter(Boolean),
    }, "Checking domain and Access settings…");
    if (next?.gatewayPlan) {
      setPlan(next.gatewayPlan);
      setStep(2);
    }
  };
  const apply = async () => {
    if (!plan || disabled) return;
    setStep(3);
    setProgress(undefined);
    const next = await run({
      action: "provision", hostname: plan.hostname, listenPort: props.listenPort, gate: "oauth", emails: plan.emails,
      reviewedTeamDomain: plan.teamDomain, reviewKey: plan.reviewKey,
    }, "Creating gateway…");
    if (next?.phase === "Published" && !next.dnsCheckAfter && next.gatewayEnabled !== false) {
      await run({ action: "validate" }, "Checking HTTPS and WebSocket admission…");
    }
  };
  const button = (label: string, click: () => void, primary = false, blocked = false) =>
    <button type="button" className={`guided-setup__btn guided-setup__btn--${primary ? "primary" : "ghost"}`}
      disabled={!!busy || blocked} onClick={click}>{label}</button>;
  const verified = !disabled && published && status.admissionVerified;
  const waiting = !disabled && status.dnsCheckAfter;
  const expired = step > 0 && !status.connected;
  // What a run is doing shows in the footer, beside the actions, at one place
  // on every step. At the foot of a long step body it was off screen, and
  // appearing and disappearing there moved everything below it. Creation names
  // its current step here too, so a long log can be read at any scroll position
  // without losing what is happening now.
  const pending = <SettingsPendingIndicator pending={!!busy} label={(creating && progress?.at(-1)) || busy?.progress || ""} />;
  // Creation reports each step as it starts. Rows are only ever appended or
  // marked in place, so a finished, failed or verified run leaves every row
  // where the operator was reading it.
  const rows = (creating ? progress : status.gatewayProgress) ?? [];
  const failedRun = step === 3 && !busy && !published && props.error?.action === "provision" && rows.length > 0;
  const marks = rows.map((label, index) => {
    const last = index === rows.length - 1;
    return { label, state: creating && last ? "now" : failedRun && last ? "fail" : "done" } as const;
  });
  const remove = async () => {
    const next = await run({ action: "remove" }, "Removing the unfinished gateway…");
    if (next && !next.hostname) props.onClose();
  };
  const authorizing = busy?.action === "authorize-account";
  const footer = <>
    {step === 1 && !saved && !expired && button("Change account", async () => {
      if (await run({ action: "disconnect" }, "Disconnecting…")) setStep(0);
    })}
    {step === 2 && button("Back", () => setStep(1))}
    {step === 3 && !saved && button("Edit address", () => setStep(1))}
    {authorizing && <button type="button" className="guided-setup__btn guided-setup__btn--ghost"
      onClick={() => void configure?.({ action: "cancel-authorization" })}>Cancel sign-in</button>}
    <span className="guided-setup__status">
      {busy ? pending : step === 0 && status.zones ? <GuidedFooterHint>Choose a domain to continue.</GuidedFooterHint> : null}
    </span>
    {step === 0 && !status.zones && (manual
      ? button("Connect Cloudflare", () => void authorize({ action: "connect", token: token.trim(), accountId: "", zoneId: "", gate: "oauth" },
        "Finding your domains…"), true, !token.trim())
      : button("Sign in with Cloudflare", () => void authorize({ action: "authorize-account" }, "Finish authorization in your browser…"), true))}
    {expired && button("Reconnect Cloudflare", () => setStep(0), true)}
    {step === 1 && !expired && button("Review changes", review, true, disabled || !prefix.trim() || !emails.trim() || !props.reachable || !status.connectorInstalled)}
    {step === 2 && !expired && button(saved ? "Resume in Cloudflare" : "Create in Cloudflare", apply, true, disabled)}
    {step === 3 && !busy && !expired && !disabled && !waiting && (verified ? button("Continue to pairing", () => setStep(4), true)
      : published ? button("Check again", () => void run({ action: "validate" }, "Checking admission…"), true)
        : button("Review changes", review, true, disabled))}
    {step === 4 && button("Done", props.onClose)}
    {step === 4 && button("Add a computer", props.onComputer, false, !verified)}
    {step === 4 && button("Pair iPhone", props.onPair, true, !verified)}
  </>;
  const title = step === 0 ? "Connect your Cloudflare account"
    : step === 1 ? "Who can reach this computer?"
      : step === 2 ? "Review changes"
        : step === 3 ? waiting ? "Waiting for DNS" : verified ? "Gateway verified" : busy ? "Setting up your gateway" : "Gateway needs attention"
          : "Pair with this gateway";
  // A failure reads under the step's title, where the eye lands, and scrolls
  // itself into view; a failed creation step instead marks its own row.
  const alert = props.error && !failedRun
    ? <p role="alert" className="cloudflare-setup__error" key={props.error.message} ref={reveal}>{props.error.message}</p> : null;
  return createPortal(<GuidedSetupFrame title="Set up PwrAgent Connect" crumb="Federation — Set up PwrAgent Connect"
    stableHeight steps={steps} stepKey={String(step)} currentIndex={step} onClose={props.onClose} busy={!!busy} footer={footer}>
    <div className="cloudflare-setup">
      <h2 className="guided-setup__title">{title}</h2>
      {alert}
      {disabled && <div className="cloudflare-setup__notice">
        <p>Cloudflare Access is disabled on this computer. Enable the gateway to continue setup.</p>
        <div className="settings-button-row">
          {button("Enable gateway", () => void run({ action: "set-gateway-enabled", enabled: true }, "Enabling gateway…"))}
        </div>
      </div>}
      {step === 0 && <>
        {status.zones ? <DomainChoice {...props} run={authorize} /> : <>
          <p>Use an active domain in your own Cloudflare account. You’ll review the changes before anything is created.</p>
          <div className="connect-grants">
            <strong>What PwrAgent needs</strong>
            <ul>
              <li>Find your domains and read your Access team name.</li>
              <li>Protect one hostname with Access policies and a validation token.</li>
              <li>Create a tunnel and publish a DNS record for that address.</li>
            </ul>
          </div>
          {manual && <>
            <p>Choose your account. For the narrowest access, limit the token to one domain and set a short expiry. Paste the token here. It stays in memory until you disconnect or quit.</p>
            <div className="settings-button-row">
              {button("Create account token in Cloudflare", () => void run({ action: "account-token-link", gate: "oauth" }, "Opening Cloudflare…"))}
            </div>
            <SettingsField layout="stacked" label="API token" control={<input aria-label="API token" type="password" className="settings-input"
              autoComplete="off" value={token} disabled={!!busy} onChange={event => setToken(event.target.value)} />} />
          </>}
          {status.browserAuthorization && <button type="button" className="cloudflare-setup__link" disabled={!!busy}
            onClick={() => { setToken(""); setManual(!manual); }}>{manual ? "Use browser sign-in" : "Use an API token instead"}</button>}
        </>}
      </>}
      {step === 1 && <>
        <p>{status.accountName ? status.accountName + " · " : ""}{status.zoneName}</p>
        <p>{saved ? "Resume with the original address and sign-in list." : "Choose a new address. Cloudflare will protect the entire hostname."}</p>
        <SettingsField layout="stacked" label="Gateway hostname" control={<div className="connect-host">
          <input aria-label="Gateway hostname" value={prefix} maxLength={63} disabled={!!busy || saved} spellCheck={false}
            onChange={event => setPrefix(event.target.value)} />
          <span className="connect-host__suffix">.{status.zoneName}</span>
        </div>} />
        {/* One standing hint: a line that came and went with the field's
            emptiness moved everything under it on the first keystroke. */}
        <SettingsField layout="stacked" label="Who can sign in" sub="One email per line. Include the one you’ll use on your iPhone."
          control={<textarea aria-label="Who can sign in" rows={3} className="settings-input settings-input--multiline" value={emails}
            disabled={!!busy || saved} placeholder="you@example.com" onChange={event => setEmails(event.target.value)} />} />
        <p>Listener · {props.listener} · {status.connectorInstalled ? "cloudflared installed" : "cloudflared required"}</p>
        {!props.reachable && <p>Set the Federation listener to 127.0.0.1 in Configuration and save it first.</p>}
        {!status.connectorInstalled && <div className="settings-button-row">
          {button("Install cloudflared", () => void run({ action: "install-link" }, "Opening installation guide…"))}
          {button("Check again", () => void run({ action: "status", refresh: true }, "Checking connector…"))}
        </div>}
      </>}
      {step === 2 && plan && <>
        <SettingsCopyValue label="hostname" value={plan.hostname} />
        <div className="cloudflare-setup__checks">
          {[saved ? "Saved gateway found" : "Active domain and available hostname", "Access team · " + plan.teamDomain,
            "cloudflared installed"].map(label => <div key={label} className="is-pass"><span>PASS</span><strong>{label}</strong></div>)}
        </div>
        <p>Allow sign-in for {plan.emails.join(", ")}.</p>
        <ol className="connect-grants">{plan.resources.map(item => <li key={item}>{item}</li>)}</ol>
        <p>Traffic will go to {props.listener}.{props.modeChange} Cloudflare checks write permissions during creation.</p>
      </>}
      {step === 3 && <>
        {gatewayHostname && <SettingsCopyValue label="hostname" value={gatewayHostname} />}
        {marks.length ? <ol className="pair-progress connect-progress" aria-label="Gateway setup progress">
          {marks.map(({ label, state }) => <li key={label} className={`is-${state}`}>
            <span>{state === "now" ? "NOW" : state === "fail" ? "FAIL" : "DONE"}</span>
            <span>{label}{state === "fail" && <span className="connect-progress__error" role="alert" ref={reveal}>{props.error?.message}</span>}</span>
          </li>)}
        </ol> : null}
        {waiting && <DnsCountdown deadline={waiting} />}
        {!busy && !published && <>
          <p>PwrAgent has no confirmed DNS publication for this gateway. Fix the failed checks before resuming.</p>
          {saved && <div className="settings-button-row">
            {button("Open in Cloudflare", () => void configure?.({ action: "open-link", link: "dash-endpoint-application" }))}
            {button("Remove what was created…", remove, false, expired)}
          </div>}
        </>}
        {!busy && !waiting && published && !verified && <p>Pairing is paused. Check the results below, then try again.</p>}
        {!busy && !waiting && status.checks?.length ? <div className="cloudflare-setup__checks" aria-label="Gateway checks">
          {status.checks.map(check => <div key={check.label} className={check.passed ? "is-pass" : "is-fail"}>
            <span>{check.passed ? "PASS" : check.transient ? "WAIT" : "FAIL"}</span>
            <div><strong>{check.label}</strong>{!check.passed && <p>{check.detail}</p>}</div>
          </div>)}
        </div> : null}
      </>}
      {step === 4 && <>
        {status.hostname && <SettingsCopyValue label="hostname" value={status.hostname} />}
        <p>HTTPS and WebSocket checks passed. PwrAgent will check the iPhone route before showing a QR code. Sign in on the phone and compare the codes on both devices.</p>
      </>}
    </div>
  </GuidedSetupFrame>, props.host);
}
