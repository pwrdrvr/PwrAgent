import type {
  FederationDirectConnectionsAction,
  FederationDirectConnectionsStatus,
  PwrDrvrConnectComputer,
  PwrDrvrConnectLimit,
  PwrDrvrConnectNotice,
  PwrDrvrConnectStatus,
} from "@pwragent/shared/contracts/federation-direct-connections";
import type { DesktopSettingsConfigPatch, DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  SegmentedField,
  SettingsField,
  SettingsSection,
  ToggleField,
  useFocusSettingsSection,
  type SettingsChipTone,
} from "./SettingsLayout";
import { isFederationProtocolV3Enabled } from "./FederationProtocolSettings";
import { sourceBadge } from "./settings-fields";

/** Follows the browser while a sign-in waits, and the service while signed in. */
const SIGN_IN_POLL_MS = 1_000;
const ACCOUNT_POLL_MS = 5_000;

interface Notice {
  tone: "warn" | "err";
  title: string;
  body: string;
  upgradeUrl?: string;
}

const ACCOUNT_NOTICES: Record<PwrDrvrConnectNotice, Notice> = {
  sign_in_failed: {
    tone: "err", title: "Sign-in didn't finish",
    body: "PwrDrvr Connect couldn't be reached, or the sign-in was interrupted. Nothing was changed.",
  },
  sign_in_expired: {
    tone: "err", title: "Sign-in didn't finish",
    body: "The request expired before it was approved. Nothing was changed.",
  },
  sign_in_denied: {
    tone: "err", title: "Sign-in didn't finish",
    body: "The request was refused in the browser. Nothing was changed.",
  },
  signed_out: {
    tone: "warn", title: "PwrDrvr Connect signed this computer out",
    body: "Sign in again to use it. Connections that don't need it keep working.",
  },
  device_revoked: {
    tone: "err", title: "This computer was removed from PwrDrvr Connect",
    body: "Sign in again to add it back. Your Federation pairings are unchanged.",
  },
};

const PRESENCE_NOTICES: Partial<Record<PwrDrvrConnectStatus["presence"], Notice>> = {
  waiting: {
    tone: "warn", title: "Can't reach PwrDrvr Connect",
    body: "Connections that are already open keep working. PwrAgent will keep trying.",
  },
  failed: {
    tone: "err", title: "PwrDrvr Connect refused this computer",
    body: "Sign out, then sign in again. Connections that don't need it keep working.",
  },
  replaced: {
    tone: "warn", title: "Another PwrAgent is using this sign-in",
    body: "PwrDrvr Connect keeps one connection for each computer. Sign out here to sign in separately.",
  },
};

const LIMIT_NOTICES: Record<PwrDrvrConnectLimit["kind"], Notice> = {
  subscription_required: {
    tone: "warn", title: "PwrDrvr Connect needs a subscription",
    body: "You're still signed in, and connections that don't need it keep working. "
      + "PwrAgent reconnects by itself a few minutes after you subscribe.",
  },
  limit_reached: {
    tone: "warn", title: "Your Connect account is at its limit",
    body: "It has too many computers or open connections. Remove computers you no longer use, or wait a few minutes. "
      + "Connections that don't need it keep working.",
  },
  relay_used_up: {
    tone: "warn", title: "This month's Connect relay allowance is used up",
    body: "PwrAgent can't start new connections through PwrDrvr Connect until next month. "
      + "Your computers' other routes keep working.",
  },
  relay_off: {
    tone: "warn", title: "Your Connect plan doesn't include the relay",
    body: "PwrAgent needs the relay to start a connection through PwrDrvr Connect. "
      + "Your computers' other routes keep working.",
  },
};
const SIGN_IN_LIMIT_BODY = "Sign-in didn't finish. Your Federation pairings are unchanged, "
  + "and connections that don't need PwrDrvr Connect keep working.";

/** A refusal is why the device is not online, so it is shown instead of "Can't reach". */
function refusedByPlan({ limit, presence }: PwrDrvrConnectStatus) {
  return (limit?.kind === "subscription_required" || limit?.kind === "limit_reached")
    && presence !== "failed" && presence !== "replaced";
}

function accountNotice(connect: PwrDrvrConnectStatus): Notice | undefined {
  const { account, limit, notice, presence } = connect;
  if (account === "signing_in") return undefined;
  const limitNotice = limit && { ...LIMIT_NOTICES[limit.kind], upgradeUrl: limit.upgradeUrl };
  if (account === "signed_in") {
    return refusedByPlan(connect) ? limitNotice : PRESENCE_NOTICES[presence] ?? limitNotice;
  }
  return limitNotice ? { ...limitNotice, body: SIGN_IN_LIMIT_BODY } : notice && ACCOUNT_NOTICES[notice];
}

function headerChip(
  status: FederationDirectConnectionsStatus, enabled: boolean,
): { label: string; tone: SettingsChipTone } {
  const { connect, dormer } = status;
  if (connect.account === "signing_in") return { label: "Signing in", tone: "warn" };
  if (dormer.state === "outdated") return { label: "Update Dormer", tone: "warn" };
  if (!enabled) return { label: "Off", tone: "default" };
  if (refusedByPlan(connect) && connect.presence !== "online") {
    return { label: connect.limit?.kind === "subscription_required" ? "Subscription needed" : "Limit reached", tone: "warn" };
  }
  if (connect.account === "signed_out") {
    if (!connect.notice) return { label: "On", tone: "ok" };
    return connect.notice === "signed_out"
      ? { label: "Signed out", tone: "warn" } : { label: "Action needed", tone: "err" };
  }
  switch (connect.presence) {
    case "online": return { label: "Online", tone: "ok" };
    case "connecting": return { label: "Connecting", tone: "default" };
    case "failed": return { label: "Action needed", tone: "err" };
    case "stopped": return { label: "On", tone: "ok" };
    default: return { label: "Offline", tone: "warn" };
  }
}

function computerState(computer: PwrDrvrConnectComputer, current: boolean) {
  if (computer.self) return current ? "This computer" : "This computer, offline";
  if (!computer.paired) return "Not paired, ignored";
  if (!current) return "Paired, status unknown";
  return computer.online ? "Paired, online" : "Paired, offline";
}

function NoticeCard(props: Notice & { children?: ReactNode }) {
  return (
    <div className={`tailscale-setup__notice tailscale-setup__notice--${props.tone}`}>
      <p className="tailscale-setup__notice-title">{props.title}</p>
      <p>{props.body}</p>
      {props.children ? <div className="settings-button-row">{props.children}</div> : null}
    </div>
  );
}

export function DirectConnectionsSettings(props: {
  desktopApi?: DesktopApi;
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  onWriteConfig: (patch: DesktopSettingsConfigPatch) => Promise<boolean>;
}) {
  const configure = props.desktopApi?.configureFederationDirectConnections;
  const focusSection = useFocusSettingsSection();
  const { directConnections, mode, protocolMode, pwrdrvrConnectPhones, pwrdrvrConnectRoute, vpnPreference } = props.snapshot.federation;
  const [status, setStatus] = useState<FederationDirectConnectionsStatus>();
  const [busy, setBusy] = useState<FederationDirectConnectionsAction>();
  const [error, setError] = useState<{ text: string; dormer?: boolean }>();
  const [copied, setCopied] = useState(false);
  // Only the newest answer counts, so a slow poll cannot undo an action.
  const newest = useRef(0);

  const request = useCallback(async (action: FederationDirectConnectionsAction) => {
    if (!configure) return;
    const own = ++newest.current;
    const next = await configure({ action });
    if (own === newest.current) setStatus(next);
  }, [configure]);

  const act = async (action: FederationDirectConnectionsAction) => {
    setBusy(action);
    setError(undefined);
    setCopied(false);
    try {
      await request(action);
    } catch (failure) {
      setError({
        text: failure instanceof Error ? failure.message : "That didn't work. Try again.",
        dormer: action === "open-dormer" || action === "check-dormer",
      });
    } finally {
      setBusy(undefined);
    }
  };

  useEffect(() => {
    request("status").catch(() => undefined);
    return () => { newest.current += 1; };
  }, [request, directConnections.value, protocolMode.value, mode.value]);

  const account = status?.connect.account;
  useEffect(() => {
    if (busy || (account !== "signing_in" && account !== "signed_in")) return;
    let timer: ReturnType<typeof setTimeout>;
    let active = true;
    const wait = () => {
      timer = setTimeout(() => {
        void request("status").catch(() => undefined).then(() => { if (active) wait(); });
      }, account === "signing_in" ? SIGN_IN_POLL_MS : ACCOUNT_POLL_MS);
    };
    wait();
    return () => { active = false; clearTimeout(timer); };
  }, [account, busy, request]);

  // Without Dormer there is nothing to offer, but an operator must still be able to sign out.
  if (!status || (status.dormer.state === "missing" && account === "signed_out")) return null;

  const { connect, dormer, ownedElsewhere, signInUrl } = status;
  const v3 = isFederationProtocolV3Enabled(protocolMode.value);
  const enabled = directConnections.value && v3;
  const signedIn = account === "signed_in";
  const chip = headerChip(status, enabled);
  const notice = accountNotice(connect);
  // The operator's own text, which may not be a URL.
  const host = URL.canParse(connect.origin) ? new URL(connect.origin).host : connect.origin;
  // A switch that is already on can always be turned off.
  const lockedReason = directConnections.value ? undefined
    : !v3 ? "Turn on Federation protocol v3 first."
      : dormer.state !== "ready" ? "Update Dormer first." : undefined;
  const showProtocol = v3 ? undefined : (
    <button
      className="button button--secondary"
      type="button"
      onClick={() => { focusSection?.("federation-protocol-v3"); }}
    >
      Show Federation protocol v3
    </button>
  );

  const accountButton = ownedElsewhere ? null : account === "signing_in" ? (
    <div className="settings-control-row">
      {signInUrl ? (
        <button
          className="button button--secondary"
          type="button"
          onClick={() => {
            void copyText(signInUrl, props.desktopApi).then(
              () => setCopied(true), () => setError({ text: "The link could not be copied." }));
          }}
        >
          {copied ? "Copied" : "Copy link"}
        </button>
      ) : null}
      <button
        className="button button--secondary"
        disabled={busy !== undefined}
        type="button"
        onClick={() => { void act("cancel-sign-in"); }}
      >
        Cancel
      </button>
    </div>
  ) : (
    <button
      className={`button button--${signedIn ? "secondary" : "primary"}`}
      disabled={busy !== undefined}
      type="button"
      onClick={() => { void act(signedIn ? "sign-out" : "sign-in"); }}
    >
      {signedIn ? "Sign out" : connect.notice || connect.limit ? "Sign in again" : "Sign in"}
    </button>
  );
  const accountControl = connect.manageUrl && (signedIn || connect.limit) ? (
    <div className="settings-control-row">
      <a className="button button--secondary" href={connect.manageUrl} target="_blank" rel="noreferrer">
        Manage Connect account
      </a>
      {accountButton}
    </div>
  ) : accountButton;

  return (
    <SettingsSection
      eyebrow="Experimental"
      title="Direct connections"
      description="Uses Dormer to connect paired computers directly, and PwrDrvr Connect to help them find each other."
      chip={chip.label}
      chipKind={chip.tone}
    >
      <div className="tailscale-setup__notices" role="status">
        {dormer.state === "outdated" ? (
          <NoticeCard
            tone="warn"
            title="Update Dormer to use direct connections"
            body="This version of Dormer can't share its connection engine with PwrAgent."
          >
            {dormer.canOpen ? (
              <button
                className="button button--secondary"
                disabled={busy !== undefined}
                type="button"
                onClick={() => { void act("open-dormer"); }}
              >
                Open Dormer
              </button>
            ) : null}
            <button
              className="button button--secondary"
              disabled={busy !== undefined}
              type="button"
              onClick={() => { void act("check-dormer"); }}
            >
              Check again
            </button>
          </NoticeCard>
        ) : null}
        {notice ? (
          <NoticeCard {...notice}>
            {notice.upgradeUrl ? (
              <a className="button button--secondary" href={notice.upgradeUrl} target="_blank" rel="noreferrer">
                View plans
              </a>
            ) : null}
          </NoticeCard>
        ) : null}
      </div>
      <div className="settings-fields">
        <SettingsField
          layout="value"
          label="Dormer"
          sub="PwrAgent uses the connection engine in your installed Dormer."
          error={error?.dormer ? error.text : undefined}
          control={dormer.state === "ready" ? (
            <span className="settings-field__value">{dormer.version}</span>
          ) : (
            <span className="settings-field__value settings-field__value--warn">
              {dormer.state === "missing" ? "Not found" : "Too old"}
            </span>
          )}
        />
        <ToggleField
          checked={directConnections.value}
          disabled={props.saving}
          label="Direct connections"
          sub="After two paired computers connect, move them to a direct path. If that fails, they stay on the connection they have."
          help={lockedReason ? undefined : directConnections.value && !v3
            ? "Waiting for Federation protocol v3, which is off."
            : "Changing this restarts Federation connections."}
          source={sourceBadge(directConnections)}
          lockedReason={lockedReason}
          lockedAction={showProtocol}
          actions={lockedReason ? undefined : showProtocol}
          onChange={async (value) => {
            await props.onWriteConfig({ federation: { directConnections: value } });
          }}
        />
        {enabled && dormer.state === "ready" ? (
          <SegmentedField
            label="When Tailscale or a VPN is on"
            sub={vpnPreference.value === "prefer"
              ? "Rank split-tunnel VPN paths above direct WAN on direct connections. Full-tunnel VPNs always keep priority."
              : "Rank direct WAN paths above split-tunnel VPNs on direct connections. Full-tunnel VPNs always keep priority."}
            help={!dormer.supportsVpnPreference
              ? vpnPreference.value === "prefer"
                ? "This version of Dormer doesn't support VPN preference yet, so Prefer VPN isn't applied. Update Dormer to use it."
                : "This version of Dormer doesn't support VPN preference yet. Update Dormer to choose how VPN paths are ranked."
              : "Changing this restarts Federation connections."}
            source={sourceBadge(vpnPreference)}
            disabled={props.saving || !dormer.supportsVpnPreference}
            actions={!dormer.supportsVpnPreference ? (
              <div className="settings-control-row">
                {vpnPreference.value === "prefer" ? (
                  <button
                    className="button button--secondary"
                    disabled={props.saving || busy !== undefined}
                    type="button"
                    onClick={() => {
                      void props.onWriteConfig({ federation: { vpnPreference: "avoid" } });
                    }}
                  >
                    Reset to Prefer direct
                  </button>
                ) : null}
                {dormer.canOpen ? (
                  <button
                    className="button button--secondary"
                    disabled={busy !== undefined}
                    type="button"
                    onClick={() => { void act("open-dormer"); }}
                  >
                    Open Dormer
                  </button>
                ) : null}
                <button
                  className="button button--secondary"
                  disabled={busy !== undefined}
                  type="button"
                  onClick={() => { void act("check-dormer"); }}
                >
                  Check again
                </button>
              </div>
            ) : undefined}
            options={[
              { label: "Prefer direct", value: "avoid" },
              { label: "Prefer VPN", value: "prefer" },
            ]}
            value={vpnPreference.value}
            onChange={async (value) => {
              await props.onWriteConfig({ federation: { vpnPreference: value } });
            }}
          />
        ) : null}
        {enabled || account !== "signed_out" ? (
          <SettingsField
            layout="trailing"
            label="PwrDrvr Connect"
            sub={account === "signing_in" ? "Finish signing in in your browser."
              : signedIn ? <>Signed in{connect.team ? ` to ${connect.team}` : ""} on <code>{host}</code>.</>
                : "Reach paired computers without Tailscale, Cloudflare, or an open port."}
            help={ownedElsewhere
              ? "Another PwrAgent runs Federation for this profile. Sign in or out there."
              : signedIn && connect.presence === "stopped"
                ? "Not in use. It starts with Federation, when protocol v3 and direct connections are on."
                : undefined}
            error={error?.dormer ? undefined : error?.text}
            control={accountControl}
          />
        ) : null}
        {signedIn && (mode.value === "client" || mode.value === "dual") ? (
          <SegmentedField
            label="Use PwrDrvr Connect"
            sub={pwrdrvrConnectRoute.value === "first"
              ? "Try PwrDrvr Connect before this computer's other routes."
              : "Try this computer's other routes first."}
            help="Changing this restarts Federation connections."
            source={sourceBadge(pwrdrvrConnectRoute)}
            disabled={props.saving}
            options={[{ label: "When others fail", value: "fallback" }, { label: "First", value: "first" }]}
            value={pwrdrvrConnectRoute.value}
            onChange={async (value) => {
              await props.onWriteConfig({ federation: { pwrdrvrConnectRoute: value } });
            }}
          />
        ) : null}
        {(signedIn || pwrdrvrConnectPhones.value) && (mode.value === "gateway" || mode.value === "dual") ? (
          <ToggleField
            checked={pwrdrvrConnectPhones.value}
            disabled={props.saving}
            label="iPhones without Cloudflare"
            sub="Let your approved iPhones also connect through PwrDrvr Connect, for example when their Cloudflare sign-in has expired."
            help="On this route, only the iPhone's own key decides, and Cloudflare Access rules don't apply. If you lose an iPhone, remove it under PwrAgent Connect. Changing this restarts Federation connections."
            source={sourceBadge(pwrdrvrConnectPhones)}
            onChange={async (value) => {
              await props.onWriteConfig({ federation: { pwrdrvrConnectPhones: value } });
            }}
          />
        ) : null}
        {signedIn && connect.computers.length > 0 ? (
          <SettingsField
            layout="stacked"
            label="Computers in this account"
            sub="Being in this account gives a computer no access. Only computers paired in Federation can connect."
            control={
              <ul className="connect-computers">
                {connect.computers.map((computer, index) => {
                  const current = connect.presence === "online";
                  const lit = current && (computer.self || (computer.paired && computer.online));
                  return (
                    <li key={index}>
                      <span aria-hidden="true" className={`tailscale-mark${lit ? " tailscale-mark--ok" : ""}`} />
                      <span className="connect-computers__name">{computer.name}</span>
                      <span className="connect-computers__state">{computerState(computer, current)}</span>
                    </li>
                  );
                })}
              </ul>
            }
          />
        ) : null}
      </div>
    </SettingsSection>
  );
}
