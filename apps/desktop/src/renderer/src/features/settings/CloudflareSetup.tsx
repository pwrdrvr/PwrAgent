import { useCallback, useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from "react";
import type {
  CloudflareClientConnection,
  CloudflareFederationGate,
  CloudflareSetupDraft,
  CloudflareSetupLink,
  CloudflareSetupRequest,
  CloudflareSetupStatus,
  PhoneRoute,
} from "@pwragent/shared/contracts/federation-cloudflare";
import type { DesktopFederationMode, DesktopSettingsConfigPatch } from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import type { FederationPairingSessionSnapshot } from "@pwragent/shared/contracts/federation";
import { ComputerCode, JoinComputer } from "./ConnectComputer";
import { AutomationFlow, AutomationStage } from "../automations/AutomationFunnel";
import { ConnectGatewaySetup, DnsCountdown, DomainChoice } from "./ConnectGatewaySetup";
import { SettingsSwitch } from "./SettingsSwitch";
import { SettingsCopyValue } from "./SettingsCopyValue";
import { SettingsField, SettingsPendingIndicator, SettingsSection, useFocusSettingsSection, type SettingsChipTone } from "./SettingsLayout";

type Props = {
  api?: DesktopApi;
  edgePolicyRevision?: number;
  phones?: (options: {
    enabled: boolean;
    checking: boolean;
    repair: boolean;
    canRepair: boolean;
    renewBy?: string;
    showToken: () => void;
    onRepaired: () => void;
  }) => ReactNode;
  onPair?: () => void;
  pairingSession?: FederationPairingSessionSnapshot | null;
  listenPort: string;
  listenHost?: string;
  mode?: DesktopFederationMode;
  onWriteConfig: (patch: DesktopSettingsConfigPatch) => Promise<boolean>;
  onSettingsChanged: () => Promise<void>;
  /** The manual credential form, for an endpoint set up outside this guide. */
  manual?: ReactNode;
  /** Whether this instance presents Cloudflare credentials as a client, so the chip does not read "Not set up". */
  manualConfigured?: boolean;
  /** Active iPhone gateway route, used to warn before cutting Direct phones off. */
  phoneRoute?: PhoneRoute;
};

type StageProgress = { state: "done" | "current" | "waiting"; label: string };

const GATE_NAMES: Record<CloudflareFederationGate, string> = {
  "service-token": "Service token",
  oauth: "Sign-in",
  mtls: "mTLS",
};

const INVITE_HOURS = [1, 4, 8, 24];

/**
 * The stage a button lives in. An action's progress, result, and failure show
 * in that stage, next to the button; at the foot of the section a failure in
 * step 4 rendered a screen away from the click, and off-screen in a short window.
 */
type Stage = "gateway" | "account" | "connector" | "endpoint" | "verify" | "share" | "import" | "sign-in";

const ACTION_STAGE: Partial<Record<CloudflareSetupRequest["action"], Stage>> = {
  "set-gateway-enabled": "gateway",
  "authorize-account": "account", "account-token-link": "account", "select-zone": "account",
  connect: "account", disconnect: "account", "token-link": "account", "save-draft": "account",
  "install-link": "connector", status: "connector",
  provision: "endpoint", remove: "endpoint", "set-emails": "gateway",
  audit: "verify", validate: "verify", start: "verify", stop: "verify",
  "export-client": "share", "revoke-client": "share", "renew-client": "share",
  "import-client": "import",
  "sign-in": "sign-in", "sign-out": "sign-in",
};

/** The section badge while an action's failure stands, so it reads from the header too. */
const ACTION_FAILED: Partial<Record<CloudflareSetupRequest["action"], string>> = {
  connect: "Connect failed", "save-draft": "Save failed", provision: "Create failed", remove: "Removal failed",
  "set-emails": "Allowlist update failed", audit: "Audit failed", validate: "Validation failed",
  start: "Connector failed", stop: "Connector failed", "export-client": "Issue failed", "revoke-client": "Revoke failed", "renew-client": "Renewal failed",
  "import-client": "Import failed", "sign-in": "Sign-in failed", "sign-out": "Sign-out failed",
};

const CONNECTION_LABEL: Record<CloudflareClientConnection["state"], string> = {
  connected: "Connected",
  elsewhere: "Not in use",
  connecting: "Connecting",
  rejected: "Refused",
  disconnected: "Not connected",
};

function connectionText(connection: CloudflareClientConnection): string {
  const gateway = connection.gateway ?? "the gateway";
  switch (connection.state) {
    case "connected":
      return `Federation is connected to ${gateway} through this endpoint${connection.since ? ` since ${new Date(connection.since).toLocaleString()}` : ""}.`;
    case "elsewhere":
      return `Federation is connected to ${gateway} through another of its endpoints, so this one is not in use right now.`;
    case "connecting":
      return `Federation is connecting through this endpoint.${connection.detail ? ` Last attempt: ${connection.detail}` : ""}`;
    default:
      return `Federation is not connected.${connection.detail ? ` ${connection.detail}` : ""}`;
  }
}

/** An IPC failure's own message, without Electron's "Error invoking remote method" wrapper. */
function errorText(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) return fallback;
  return err.message.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, "") || fallback;
}

/** When a client's credential lapses, with the days left once that is near. */
function clientExpiry(expiresAt: string): string {
  const date = new Date(expiresAt).toLocaleDateString();
  const days = Math.ceil((Date.parse(expiresAt) - Date.now()) / 86_400_000);
  if (days <= 0) return `Expired ${date}. This computer cannot connect.`;
  return days <= 14 ? `Expires ${date}, in ${days === 1 ? "1 day" : `${days} days`}` : `Expires ${date}`;
}

/** Emails as typed: any mix of commas, semicolons, spaces, and newlines. */
function parseEmails(text: string): string[] {
  return text.split(/[\s,;]+/).map((entry) => entry.trim()).filter(Boolean);
}

/**
 * The control a run belongs to. Two controls can send the same action at once
 * — a Revoke in each client row, a Save draft in steps 2 and 4 — and matching
 * on the action alone put the pending state on every one of them.
 */
function busyKey(request: CloudflareSetupRequest, stage: Stage | undefined): string {
  return [stage, request.action, request.action === "revoke-client" || request.action === "renew-client" ? request.id : ""].join(":");
}

function draftKey(accountId: string, zoneId: string, hostname: string, gate: CloudflareFederationGate, emails: string): string {
  return JSON.stringify([accountId.trim(), zoneId.trim(), hostname.trim(), gate, emails.trim()]);
}

export function CloudflareSetup(props: Props) {
  const { api, listenPort, onWriteConfig, onSettingsChanged } = props;
  const [status, setStatus] = useState<CloudflareSetupStatus>();
  const focusSection = useFocusSettingsSection();
  const [guideHost, setGuideHost] = useState<HTMLElement | null>(null);
  const guide = Boolean(guideHost);
  const computerPanel = useRef<HTMLDivElement>(null);
  const advanced = useRef<HTMLDetailsElement>(null);
  const tokenForm = useRef<HTMLDetailsElement>(null);
  const [token, setToken] = useState("");
  const [draftAccountId, setAccountId] = useState("");
  const [draftZoneId, setZoneId] = useState("");
  const [hostname, setHostname] = useState("");
  const [emailsText, setEmailsText] = useState("");
  const [allowlistText, setAllowlistText] = useState("");
  const [label, setLabel] = useState("");
  const [password, setPassword] = useState("");
  const [inviteHours, setInviteHours] = useState(1);
  const [busy, setBusy] = useState<{ action: CloudflareSetupRequest["action"]; key: string; progress: string; stage?: Stage }>();
  const [error, setError] = useState<{ message: string; action?: CloudflareSetupRequest["action"]; stage?: Stage }>();
  // Which stage the current status message answers.
  const [messageStage, setMessageStage] = useState<Stage>();
  // The address a listener write is saving, so only its button shows pending.
  const [listenerBusy, setListenerBusy] = useState<string>();
  const [listenerMessage, setListenerMessage] = useState<string>();
  const directDisconnectWarnId = useId();
  // The answer to a sign-in help button, for as long as that sign-in waits.
  const [signInNote, setSignInNote] = useState<string>();
  const [tab, setTab] = useState<"gateway" | "client">("gateway");
  // Service tokens work on every Zero Trust plan, so they are the default.
  // A provisioned endpoint reports its own gate and the choice is fixed.
  const [gate, setGate] = useState<CloudflareFederationGate>("service-token");
  const [savedDraft, setSavedDraft] = useState("");
  const operationGeneration = useRef(0);
  const pendingRecovery = useRef<{
    generation: number;
    removing: boolean;
    pristineAllowlist?: string;
  } | undefined>(undefined);
  // The recovery read and the next poll can finish in either order. Apply
  // the failed operation's form cleanup once, using the winning snapshot.
  const reconcileRecovery = useCallback((generation: number, next: CloudflareSetupStatus) => {
    const pending = pendingRecovery.current;
    if (pending?.generation !== generation) return;
    pendingRecovery.current = undefined;
    if (pending.removing && !next.hostname) setHostname("");
    if (pending.pristineAllowlist !== undefined) {
      setAllowlistText(current => current === pending.pristineAllowlist ? (next.emails ?? []).join("\n") : current);
    }
  }, []);
  const clientFlow = useRef<HTMLDivElement>(null);
  const refreshedPolicy = useRef(0);

  useEffect(() => {
    let active = true;
    void api?.configureFederationCloudflare?.({ action: "status" }).then((value) => {
      if (!active) return;
      setStatus(value);
      const draft = value.draft ?? {};
      const loaded = {
        accountId: value.accountId ?? draft.accountId ?? "",
        zoneId: value.zoneId ?? draft.zoneId ?? "",
        hostname: value.hostname ?? draft.hostname ?? "",
        gate: value.gate ?? draft.gate ?? "service-token",
        emails: (value.emails ?? draft.emails ?? []).join("\n"),
      };
      setAccountId(loaded.accountId);
      setZoneId(loaded.zoneId);
      setHostname(loaded.hostname);
      setGate(loaded.gate);
      setEmailsText(loaded.emails);
      setAllowlistText((value.emails ?? []).join("\n"));
      setSavedDraft(draftKey(loaded.accountId, loaded.zoneId, loaded.hostname, loaded.gate, loaded.emails));
      // An instance that only connects through a sign-in endpoint has nothing
      // to set up as a gateway; open on the half it actually uses.
      if ((value.signIn || value.clientConnection) && !value.hostname) setTab("client");
    }).catch((err: unknown) => { if (active) setError({ message: errorText(err, "Could not read Cloudflare setup.") }); });
    return () => { active = false; operationGeneration.current += 1; };
  }, [api]);

  // A provisioned endpoint's gate is a fact, not a preference: the Access policy
  // and every issued credential are built around it. Only an unprovisioned
  // setup reads the local choice.
  const effectiveGate: CloudflareFederationGate = status?.gate ?? gate;
  const mtls = effectiveGate === "mtls";
  const oauth = effectiveGate === "oauth";
  const emails = parseEmails(emailsText);
  const disabled = Boolean(listenerBusy) || Boolean(busy) || !api?.configureFederationCloudflare;
  const loaded = Boolean(status);
  // A manual policy save or Forget gateway changes the client even in dual mode.
  // Refresh just that side without reloading a gateway draft or relying on
  // the published-gateway poll, which doesn't run on client-only profiles.
  useEffect(() => {
    const revision = props.edgePolicyRevision;
    const configure = api?.configureFederationCloudflare;
    if (!revision || revision === refreshedPolicy.current || !loaded || disabled || !configure) return;
    let active = true;
    void configure({ action: "status" }).then(({ signIn, clientConnection, computerPairing }) => {
      if (!active) return;
      refreshedPolicy.current = revision;
      setStatus(current => current && { ...current, signIn, clientConnection, computerPairing });
      if (signIn || clientConnection) {
        setTab("client");
        requestAnimationFrame(() => clientFlow.current?.scrollIntoView?.({ block: "nearest" }));
      }
    }).catch((err: unknown) => {
      if (active) setError({ message: errorText(err, "Could not refresh Cloudflare sign-in.") });
    });
    return () => { active = false; };
  }, [api, disabled, loaded, props.edgePolicyRevision]);
  const created = Boolean(status?.hostname);
  // Guided discovery can select a different scope from the manual draft.
  // Locked fields and all token actions must use the saved gateway together.
  const accountId = created ? status?.accountId ?? "" : draftAccountId;
  const zoneId = created ? status?.zoneId ?? "" : draftZoneId;
  const published = status?.phase === "Published";
  const dnsCheckAfter = status?.dnsCheckAfter;
  const gatewayEnabled = status?.gatewayEnabled !== false;
  const waitingForClient = tab === "client" && status?.clientConnection?.state === "connecting";
  const gatewayConnected = gatewayEnabled && status?.gatewayConnection?.state === "connected";
  // Readiness is transient. Refresh while the published gateway is visible,
  // without overlapping requests or allowing an old poll to undo an action.
  useEffect(() => {
    const configure = api?.configureFederationCloudflare;
    if (guide || (!waitingForClient && (dnsCheckAfter || !published || tab !== "gateway")) || busy || listenerBusy || !configure) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const generation = operationGeneration.current;
      try {
        const next = await configure({ action: "status" });
        if (active && generation === operationGeneration.current) {
          // A recovery read after an error or phone repair can still be in
          // flight. It must not restore an older date after this poll wins.
          operationGeneration.current++;
          reconcileRecovery(generation, next);
          setStatus((previous) => ({ ...next, message: previous?.message }));
        }
      } catch {
        if (!waitingForClient && active && generation === operationGeneration.current) {
          setStatus((previous) => previous ? {
            ...previous,
            gatewayConnection: {
              state: "unreachable", connector: "none",
              detail: "Could not refresh gateway status. Check again to confirm connectivity.",
            },
          } : previous);
        }
      }
      if (active) timer = setTimeout(() => { void poll(); }, 5000);
    };
    timer = setTimeout(() => { void poll(); }, 5000);
    return () => { active = false; clearTimeout(timer); };
  }, [api, guide, published, tab, busy, listenerBusy, dnsCheckAfter, waitingForClient, reconcileRecovery]);
  // Once the account is connected, offer a free conventional name as a real
  // value. As a placeholder it read as already filled in, while Create stayed
  // disabled. The main process picks one nothing in the zone uses yet, since
  // another profile's endpoint often holds the first choice.
  const suggestedHostname = status?.suggestedHostname;
  useEffect(() => {
    if (suggestedHostname && !created) setHostname((current) => current.trim() ? current : suggestedHostname);
  }, [suggestedHostname, created]);
  // The tunnel sends traffic to the port the setup recorded; the listener may
  // have moved since, typically off a port another process already held.
  const livePort = Number(listenPort);
  const portMoved = Boolean(status?.listenPort && Number.isInteger(livePort) && livePort > 0 && status.listenPort !== livePort);
  // The tunnel reaches the gateway over IPv4 loopback, which a listener on
  // 127.0.0.1 or on every interface accepts. The main process applies the same
  // rule (`loopbackListenPort`) before it creates, validates, or starts the
  // connector, so Create on any other address could only fail there.
  const listenHost = props.listenHost || "127.0.0.1";
  const listenerReachable = listenHost === "127.0.0.1" || listenHost === "0.0.0.0";
  const connected = Boolean(status?.connected);
  const browser = status?.browserAuthorization && !mtls;
  const showToken = () => {
    if (advanced.current) advanced.current.open = true;
    const form = tokenForm.current;
    if (!form) return;
    form.open = true;
    form.scrollIntoView?.({ block: "center" });
    form.querySelector<HTMLInputElement>("input[type=password]")?.focus({ preventScroll: true });
  };
  // A sign-in gateway saved without the Access values phones are checked
  // against. Computer federation and the tunnel do not use them.
  const phoneRefresh = published ? status?.accessVerification?.missing ?? [] : [];
  const installed = Boolean(status?.connectorInstalled);
  const connectorVersion = status?.connectorVersion ? ` ${status.connectorVersion}` : "";
  // Validation has run — not just the audit — and nothing failed.
  const verified = status?.admissionVerified === true;
  const draft: CloudflareSetupDraft = {
    accountId, zoneId, hostname, gate: effectiveGate, emails: oauth ? emails : undefined,
  };
  const currentDraftKey = draftKey(accountId, zoneId, hostname, effectiveGate, oauth ? emails.join("\n") : "");
  const dirty = !created && currentDraftKey !== savedDraft;
  const started = created || Boolean(accountId || zoneId || hostname || token || emails.length);

  // An import only opens a browser for a sign-in file, and the gate is known
  // only after the main process decrypts it, so ask while the import runs
  // rather than offering sign-in help for a service-token file.
  const importing = busy?.action === "import-client";
  const [signInPending, setSignInPending] = useState(false);
  useEffect(() => {
    const configure = api?.configureFederationCloudflare;
    if (!importing || !configure) { setSignInPending(false); return; }
    const timer = setInterval(() => {
      void configure({ action: "status" }).then((next) => setSignInPending(Boolean(next.signInPending)), () => undefined);
    }, 1000);
    return () => clearInterval(timer);
  }, [importing, api]);

  // The published allowlist box follows the endpoint's list until someone edits
  // it. Creating the endpoint is what first gives it a list.
  const allowlistPristine = parseEmails(allowlistText).join("\n") === (status?.emails ?? []).join("\n");
  const adopt = (next: CloudflareSetupStatus, replaceAllowlist = false) => {
    setStatus(next);
    if (replaceAllowlist || allowlistPristine) setAllowlistText((next.emails ?? []).join("\n"));
  };

  const run = async (request: CloudflareSetupRequest, progress: string, stage = ACTION_STAGE[request.action]) => {
    if (!api?.configureFederationCloudflare || busy || listenerBusy) return;
    const generation = ++operationGeneration.current;
    setBusy({ action: request.action, key: busyKey(request, stage), progress, stage });
    setError(undefined);
    setListenerMessage(undefined);
    setMessageStage(stage);
    // What Create changed in the federation listener, to put back if it fails
    // before recording anything — otherwise a refused port leaves the profile a
    // gateway that cannot bind.
    let restore: DesktopSettingsConfigPatch | undefined;
    try {
      if (request.action === "provision") {
        const port = Number(listenPort);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Enter a valid federation listener port above.");
        if (request.reviewedTeamDomain !== undefined) {
          if (!request.reviewKey || !request.emails) throw new Error("Review the gateway again before creating it.");
          await api.configureFederationCloudflare({
            action: "check-gateway-review", hostname: request.hostname, emails: request.emails, reviewKey: request.reviewKey,
          });
        }
        const mode: DesktopFederationMode = props.mode === "client" || props.mode === "dual" ? "dual" : "gateway";
        const saved = await onWriteConfig({ federation: { mode, listenHost, listenPort: port } });
        if (!saved) throw new Error("The gateway listener could not be enabled.");
        if (!created && props.mode && props.listenHost !== undefined && props.mode !== mode) {
          restore = { federation: { mode: props.mode, listenHost: props.listenHost } };
        }
      }
      const next = await api.configureFederationCloudflare(request);
      adopt(next, request.action === "set-emails");
      if (request.action === "connect" || request.action === "authorize-account") setToken("");
      if (request.action === "provision" && next.hostname) {
        setHostname(next.hostname);
        setEmailsText((next.emails ?? []).join("\n"));
        setAllowlistText((next.emails ?? []).join("\n"));
      }
      if (request.action === "start-computer") {
        requestAnimationFrame(() => computerPanel.current?.scrollIntoView?.({ block: "center" }));
      }
      if (request.action === "save-draft") setSavedDraft(currentDraftKey);
      // A removed setup's hostname goes with it, so the field takes the next
      // free name rather than offering the one just given up.
      if (request.action === "remove" && !next.hostname) setHostname("");
      if (request.action === "export-client" || request.action === "import-client") setPassword("");
      await onSettingsChanged();
      return next;
    } catch (err) {
      let message = errorText(err, "Cloudflare setup failed.");
      let next: CloudflareSetupStatus | undefined;
      setError({ message, action: request.action, stage });
      if (request.action === "provision") {
        try {
          next = await api.configureFederationCloudflare({ action: "status" });
          adopt(next);
          if (next.hostname) {
            setHostname(next.hostname);
            setEmailsText((next.emails ?? []).join("\n"));
          }
        } catch { /* Preserve the original error. */ }
      } else {
        // Issuing a credential or removing an endpoint can persist changes
        // before a later step fails. Reconcile without holding the controls,
        // and never let this read overwrite a newer operation or user edit.
        pendingRecovery.current = {
          generation, removing: request.action === "remove",
          pristineAllowlist: allowlistPristine ? allowlistText : undefined,
        };
        void api.configureFederationCloudflare({ action: "status" }).then((refreshed) => {
          if (operationGeneration.current !== generation) return;
          setStatus(refreshed);
          reconcileRecovery(generation, refreshed);
        }).catch(() => { /* Keep the operation's error if reconciliation fails. */ });
      }
      if (restore && next && !next.hostname) {
        const restored = await onWriteConfig(restore).catch(() => false);
        if (restored) {
          await onSettingsChanged();
          message += " The federation listener was put back as it was.";
        }
      }
      setError({ message, action: request.action, stage });
    } finally {
      setBusy(undefined);
      setSignInNote(undefined);
    }
  };

  // On remount the setup service also reports an elapsed, unconsumed deadline.
  // Retain it across other operations until this pane can run the check.
  const admissionDeadline = dnsCheckAfter ?? status?.dnsValidationDue;
  const pendingValidation = useRef<{ hostname: string; tunnelId?: string; deadline: number } | undefined>(undefined);
  const publishedHost = published ? status.hostname : undefined;
  const tunnelId = status?.tunnelId;
  const finishDnsWait = useEffectEvent((deadline: number) => {
    const pending = pendingValidation.current;
    if (!pending || pending.deadline !== deadline || pending.hostname !== publishedHost
      || pending.tunnelId !== tunnelId || disabled) return;
    pendingValidation.current = undefined;
    setStatus(current => current?.dnsCheckAfter === deadline || current?.dnsValidationDue === deadline
      ? { ...current, dnsCheckAfter: undefined, dnsValidationDue: undefined } : current);
    if (gatewayEnabled && connected) void run({ action: "validate" }, "Checking HTTPS and WebSocket admission…");
  });
  useEffect(() => {
    if (publishedHost && admissionDeadline) {
      pendingValidation.current = { hostname: publishedHost, tunnelId, deadline: admissionDeadline };
    } else if (!publishedHost || pendingValidation.current?.hostname !== publishedHost
      || pendingValidation.current.tunnelId !== tunnelId) {
      pendingValidation.current = undefined;
    }
    const deadline = pendingValidation.current?.deadline;
    if (!deadline || disabled) return;
    const timer = setTimeout(() => finishDnsWait(deadline), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [admissionDeadline, disabled, publishedHost, tunnelId]);

  // What stands between this form and a published endpoint, in the order the
  // stages ask for it. Empty once the endpoint exists.
  const missing: string[] = [];
  if (!created) {
    if (!connected) {
      if (zoneId.trim() && !accountId.trim()) missing.push("Account ID");
      if (accountId.trim() && !zoneId.trim()) missing.push("Zone ID");
      if (!token.trim()) missing.push(browser ? "Cloudflare sign-in" : "API token");
    }
    if (!installed) missing.push("cloudflared");
    if (!hostname.trim()) missing.push("public hostname");
    if (oauth && emails.length === 0) missing.push("who can sign in");
    if (!listenerReachable) missing.push("listener address");
  }
  const present = (items: Array<string | false>) => items.filter((entry): entry is string => Boolean(entry));
  const connectMissing = present([!!zoneId.trim() && !accountId.trim() && "Account ID", !!accountId.trim() && !zoneId.trim() && "Zone ID", !token.trim() && "API token"]);
  const createMissing = present([
    oauth && !gatewayEnabled && "an enabled gateway",
    !connected && "a connected Cloudflare account",
    !installed && "cloudflared",
    !hostname.trim() && "a public hostname",
    oauth && emails.length === 0 && "at least one email",
    !listenerReachable && "a listener on 127.0.0.1 or 0.0.0.0",
  ]);
  const shareMissing = present([
    !oauth && !connected && "a connected Cloudflare account",
    !label.trim() && "a client name",
    password.length < 12 && "a transfer password of 12+ characters",
  ]);

  // After publishing, reconnecting the administration token is optional.
  const current = [
    { key: "account", done: connected || published },
    { key: "connector", done: installed || gatewayConnected },
    { key: "endpoint", done: published },
    { key: "verify", done: verified },
  ].find((entry) => !entry.done)?.key ?? "share";
  const progress = (key: string, done: boolean, doneLabel: string): StageProgress =>
    done ? { state: "done", label: doneLabel }
      : key === current ? { state: "current", label: "Next" }
        : { state: "waiting", label: "Waiting" };

  // A computer's lapsed token shuts out that computer alone, so it is listed
  // with the checks but leaves the gateway and new clients usable.
  const failedChecks = Boolean(status?.checks?.some((check) => !check.passed && check.id !== "client-expiry"));
  // Sign-in gateways report the validator under Access verification.
  // Only the account audit can read back a date changed in Cloudflare.
  const renewBy = status?.accessVerification?.renewBy ?? status?.gatewayTokenRenewBy;
  const pastExpiry = renewBy && Date.parse(renewBy) <= Date.now() ? renewBy : undefined;
  const renewalsDue = Boolean(published && status?.clients.some((client) => client.renewalDue));
  const clientList = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (renewalsDue && clientList.current) clientList.current.open = true;
  }, [renewalsDue]);
  const failedAction = error?.action ? ACTION_FAILED[error.action] : undefined;
  const [chip, chipKind]: [string, SettingsChipTone] =
    published && !gatewayEnabled ? ["Disabled", "muted"]
    : dnsCheckAfter ? ["Waiting for DNS", "muted"]
    : failedAction ? [failedAction, "err"]
    : status?.signIn?.state === "sign-in-required" ? ["Sign-in required", "warn"]
      : failedChecks ? ["Check failed", "err"]
        : published ? gatewayConnected ? ["Gateway connected", "ok"]
            : !status?.gatewayListening ? ["Gateway unavailable", "warn"] : ["Connection unconfirmed", "warn"]
          : verified ? ["Verified", "ok"]
            : started ? ["Incomplete", "warn"]
              : status?.signIn?.state === "signed-in" ? ["Signed in", "ok"]
                : props.manualConfigured ? ["Client set up", "ok"]
                  : ["Not set up", "muted"];

  const field = (name: string, value: string, change: (text: string) => void, placeholder: string, options: { secret?: boolean; locked?: boolean } = {}) => (
    <input className="settings-input" aria-label={name} value={value} onChange={(event) => change(event.target.value)} placeholder={placeholder}
      type={options.secret ? "password" : "text"} autoComplete="off" spellCheck={false} disabled={disabled || options.locked} />
  );
  // The clicked button keeps its name and the Settings pending ring names the
  // work beside it. Swapping the label for the progress sentence resized the
  // button, moved its neighbors, and drew that sentence at the disabled 45%.
  const action = (name: string, request: CloudflareSetupRequest, progressText: string, primary = false, blocked = false, stage?: Stage) => {
    const pending = busy?.key === busyKey(request, stage ?? ACTION_STAGE[request.action]);
    return <>
      <button type="button" className={`button button--${primary ? "primary" : "secondary"}`} disabled={disabled || blocked}
        onClick={() => void run(request, progressText, stage)} aria-busy={pending || undefined}>{name}</button>
      <SettingsPendingIndicator pending={pending && !(stage === "gateway" && request.action === "validate" && status?.checks?.length)} label={progressText} />
    </>;
  };
  // A new failure scrolls itself into view; the key remounts it per message,
  // and a stable ref runs once per mount rather than on every render.
  const reveal = useCallback((node: HTMLElement | null) => {
    node?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
  }, []);
  // A run's progress shows beside its button (see `action`); this slot holds
  // what the run left behind.
  const outcome = (stage: Stage) => <>
    {!busy && status?.message && messageStage === stage ? <p role="status">{status.message}</p> : null}
    {error?.stage === stage
      ? <p className="cloudflare-setup__error" role="alert" key={error.message} ref={reveal}>{error.message}</p>
      : null}
  </>;
  // Reference links stay enabled while an operation runs: an operator reading the
  // docs mid-setup is the case they exist for. The main process opens them
  // outside its busy latch, so they neither wait on nor block an operation.
  const link = (name: string, target: CloudflareSetupLink) => (
    <button type="button" className="cloudflare-setup__link" disabled={!api?.configureFederationCloudflare}
      onClick={() => void api?.configureFederationCloudflare?.({ action: "open-link", link: target })
        .catch((err: unknown) => setError({ message: errorText(err, "Could not open the Cloudflare page.") }))}>{name}</button>
  );
  const saveDraft = (stage: Stage) => action("Save draft", { action: "save-draft", draft }, "Saving draft…", false, !dirty, stage);
  const needs = (items: string[]) => items.length
    ? <p className="cloudflare-setup__needs">Still needed: {items.join(", ")}.</p>
    : null;

  // Creating the endpoint rewrites the federation listener, so say exactly
  // what changes before the operator commits to it.
  const port = Number(listenPort) || listenPort;
  const modeChange = props.mode === "gateway" || props.mode === "dual" ? ""
    : props.mode === "client" ? " Federation mode changes from client to dual, so this instance keeps its own gateway connection too."
      : " Federation turns on in gateway mode.";
  const signingIn = busy?.action === "sign-in";
  const connection = status?.clientConnection;
  // Waiting on the browser. A login method that refuses the person strands the
  // browser on a blank page, so the way back is offered up front rather than
  // after the wait times out. Both buttons work outside the busy latch, and
  // answer here. Sign-in hides its own button while it waits, so this note is
  // also what says the wait is running, to a screen reader as well.
  const signInHelp = (lead: string) => <div className="cloudflare-setup__notice" role="note">
    <p role="status">{lead} If Cloudflare says &ldquo;That account does not have access&rdquo; or leaves a blank page, open the sign-in page again and use an email the gateway allows; one-time PIN works with any address.</p>
    <div className="settings-button-row">
      <button type="button" className="button button--secondary"
        onClick={() => void api?.configureFederationCloudflare?.({ action: "reopen-sign-in" })
          .then((next) => setSignInNote(next.message), (err: unknown) => setSignInNote(errorText(err, "Could not reopen the sign-in page.")))}>Open the sign-in page again</button>
      <button type="button" className="button button--secondary"
        onClick={() => void api?.configureFederationCloudflare?.({ action: "cancel-sign-in" })
          .catch((err: unknown) => setSignInNote(errorText(err, "Could not cancel sign-in.")))}>Cancel sign-in</button>
    </div>
    {signInNote ? <p role="status">{signInNote}</p> : null}
  </div>;

  const listen = (host: string) => {
    operationGeneration.current += 1;
    setListenerBusy(host);
    setListenerMessage(undefined);
    setError(undefined);
    void onWriteConfig({ federation: { listenHost: host } }).then(async (saved) => {
      if (!saved) throw new Error("The listener address could not be saved.");
      await onSettingsChanged();
      setListenerMessage(`Listener address saved as ${host}.`);
    }).catch((err: unknown) => setError({ message: errorText(err, "The listener address could not be saved."), stage: "endpoint" }))
      .finally(() => setListenerBusy(undefined));
  };
  const listenButton = (host: string, name: string, describedBy?: string) => <>
    <button type="button" className="button button--secondary" disabled={disabled} onClick={() => listen(host)}
      aria-busy={listenerBusy === host || undefined} aria-describedby={describedBy}>{name}</button>
    <SettingsPendingIndicator pending={listenerBusy === host} label="Saving listener address…" />
  </>;
  // Step 4 names the listener Create keeps, so the listener's caveats sit
  // there too: on 0.0.0.0 Cloudflare is not the only way in, and on one
  // interface's address the tunnel cannot get in at all.
  const listenerNotice = <>
    {listenHost === "127.0.0.1" ? null : <div className="cloudflare-setup__notice" role="note">
      {listenerReachable ? <>
        <strong>Peers on your network can also connect directly.</strong>
        <p>The federation listener is on 0.0.0.0, so Cloudflare Access is not the only way in. Keep it for local network clients, or listen on 127.0.0.1 so every peer comes through Cloudflare.</p>
      </> : <>
        <strong>Cloudflare cannot reach a listener on {listenHost}.</strong>
        <p>The tunnel connects to this gateway on 127.0.0.1. Listen on 0.0.0.0 to keep local network clients as well, or on 127.0.0.1 for Cloudflare only.</p>
      </>}
      <div className="settings-button-row">
        {listenerReachable ? null : listenButton("0.0.0.0", "Listen on 0.0.0.0")}
        {listenButton("127.0.0.1", "Listen on 127.0.0.1 only", props.phoneRoute === "tailscale-direct" ? directDisconnectWarnId : undefined)}
      </div>
      {props.phoneRoute === "tailscale-direct"
        ? <p id={directDisconnectWarnId}>iPhones paired with Direct over tailnet will disconnect.</p>
        : null}
    </div>}
    {listenerMessage ? <p role="status">{listenerMessage}</p> : null}
  </>;

  const signIn = (stage: "gateway" | "account") => browser && <div className="settings-button-row">
    {action("Sign in with Cloudflare", { action: "authorize-account" }, "Finish in your browser…", true, false, stage)}
    {busy?.action === "authorize-account" && <button type="button" className="button button--secondary"
      onClick={() => void api?.configureFederationCloudflare?.({ action: "cancel-authorization" })}>Cancel sign-in</button>}
  </div>;
  const gatewaySignIn = browser ? signIn("gateway") : <button type="button" className="cloudflare-setup__link"
    onClick={showToken}>Connect with an account token</button>;
  // Repair can authorize the account as well as start Connect. Reconcile the
  // gateway now, without replacing unsaved form fields or a newer operation.
  const onRepaired = useCallback(() => {
    if (disabled) return;
    const generation = ++operationGeneration.current;
    void api?.configureFederationCloudflare?.({ action: "status" }).then(next => {
      if (generation === operationGeneration.current) setStatus(next);
    }).catch(() => { /* The regular gateway poll will retry. */ });
  }, [api, disabled]);
  const phoneGateway = published && oauth && gatewayEnabled && !dnsCheckAfter && busy?.action !== "validate";
  const phones = props.phones?.({
    enabled: phoneGateway && !failedChecks,
    // The missing Access values can themselves be the failed check. Keep the
    // remedy available without exposing an invitation or enabling approval.
    canRepair: phoneGateway && (phoneRefresh.length > 0 || !!status?.accessVerification?.renewBy),
    checking: busy?.action === "validate",
    repair: phoneRefresh.length > 0,
    renewBy: published ? status?.accessVerification?.renewBy : undefined,
    showToken,
    onRepaired,
  });
  const session = props.pairingSession;
  const computerReady = gatewayConnected && status?.gatewayListening && !failedChecks && !dnsCheckAfter && !status?.dnsValidationDue;
  const computer = published && oauth && status.hostname && <>
    {session?.connectEndpoint === `wss://${status.hostname}` && <ComputerCode panel={computerPanel} key={session.id} session={session} api={api} />}
    {session?.state === "open" || session?.state === "claimed"
      ? !session.connectEndpoint && <p>Finish or stop the current pairing code before opening another.</p>
      : <div className="settings-button-row">
        {action("Pair a computer", { action: "start-computer", hostname: status.hostname }, "Opening a one-time code…", true, !computerReady, "gateway")}
      </div>}
  </>;
  const importSteps = <div className="automation-funnel cloudflare-setup__funnel">
    <AutomationStage verb="Get" title="Setup file from the gateway">
      <p>On the gateway, open Settings → Federation → PwrAgent Connect → Add a computer or manage clients, and save a client setup file. Bring the <code>.pwrcf</code> file to this computer, and get its password from the person who made it.</p>
    </AutomationStage>
    <AutomationFlow caption="The file names the endpoint and carries a one-time enrollment invite" />
    <AutomationStage verb="Open" title="Connect with the file">
      <p>PwrAgent connects to the Cloudflare-protected endpoint configured by your gateway operator. It decrypts the file, installs the credential it carries — or opens your browser to sign in, if the endpoint uses sign-in — and enrolls this profile with the gateway.</p>
      <SettingsField layout="trailing" label="Transfer password" control={field("Cloudflare client import password", password, setPassword, "Password from the gateway", { secret: true })} />
      <div className="settings-button-row">
        {action("Open client setup file", { action: "import-client", password }, "Decrypting client setup and connecting…", true, !password)}
      </div>
      {importing && signInPending ? signInHelp("Finish signing in in your browser.") : null}
      {outcome("import")}
    </AutomationStage>
  </div>;

  return <SettingsSection sectionId="connect" eyebrow="Remote access" title="PwrAgent Connect"
    searchKeywords={["Pair iPhone directly over tailnet", "Pair iPhone with Tailscale Serve", "Pair iPhone with Cloudflare Access", "Direct over tailnet", "Choose your Cloudflare domain", "Gateway hostname", "Connect address", "Pair a computer", "Connect to a gateway"]}
    description="Pair an iPhone directly over tailnet, with Tailscale Serve or with Cloudflare Access. Connect computers through Cloudflare." chip={chip} chipKind={chipKind}>
    <div className="cloudflare-setup">
      {guideHost && status && api?.configureFederationCloudflare && <ConnectGatewaySetup host={guideHost}
        status={status} configure={api.configureFederationCloudflare} run={run} busy={busy} error={error}
        listener={`${listenHost}:${port}`} listenPort={livePort} reachable={listenerReachable} modeChange={modeChange}
        onClose={() => { setGuideHost(null); setError(undefined); setTab("gateway"); }}
        computer={computer}
        onPair={() => { setGuideHost(null); focusSection?.("connect"); props.onPair?.(); }} />}
      {(!created || !published && oauth) && tab === "gateway" && <div className="settings-button-row">
        <button type="button" className="button button--primary" disabled={disabled || !status}
          onClick={event => {
            setError(undefined);
            // Join the other guided dialogs in the Settings stacking context.
            // A body portal sits behind the sheet while trapping keyboard focus.
            setGuideHost(event.currentTarget.closest<HTMLElement>(".settings-screen") ?? document.body);
          }}>{created ? "Resume setup" : "Set up PwrAgent Connect"}</button>
        {!created && <button type="button" className="button button--secondary" disabled={disabled}
          onClick={() => setTab("client")}>Connect to a gateway</button>}
      </div>}
      {error && !error.stage && !guide ? <p className="cloudflare-setup__error" role="alert">{error.message}</p> : null}
      {tab === "client" && <button type="button" className="cloudflare-setup__link" onClick={() => setTab("gateway")}>
        {created ? "Back to this gateway" : "Back to gateway setup"}
      </button>}
      <details className="cloudflare-setup__help">
        <summary>Gateway and client options</summary>
      <div className="settings-button-row" role="group" aria-label="Cloudflare setup role">
        <button type="button" className={`button button--${tab === "gateway" ? "primary" : "secondary"}`} aria-pressed={tab === "gateway"} disabled={disabled} onClick={() => setTab("gateway")}>Set up this gateway</button>
        <button type="button" className={`button button--${tab === "client" ? "primary" : "secondary"}`} aria-pressed={tab === "client"} disabled={disabled} onClick={() => setTab("client")}>Connect this client</button>
      </div>

      </details>
      {tab === "gateway" ? <>
        {published ? <div className="cloudflare-setup__state connect-gateway">
          <strong>Gateway setup saved</strong>
          {status?.hostname && <SettingsCopyValue iconOnly label="hostname" value={status.hostname} desktopApi={api} />}
          <div className="settings-button-row connect-gateway__switch">
            <span aria-hidden="true">Cloudflare Access</span>
            <SettingsSwitch label="Cloudflare Access for this gateway" checked={gatewayEnabled}
              disabled={disabled} pending={busy?.action === "set-gateway-enabled"}
              onChange={enabled => void run({ action: "set-gateway-enabled", enabled },
                enabled ? "Enabling Cloudflare Access…" : "Disabling Cloudflare Access…")} />
            <SettingsPendingIndicator pending={busy?.action === "set-gateway-enabled"} label="Updating Cloudflare Access…" />
          </div>
          <p>{!gatewayEnabled ? "Cloudflare Access is disabled for this gateway. Saved setup is preserved; system-managed connectors are left running."
            : gatewayConnected ? status?.gatewayConnection?.connector === "external"
              ? "Cloudflare reaches this gateway through an externally managed tunnel. PwrAgent does not start or stop that service."
              : "Cloudflare reaches this gateway. PwrAgent manages its connector and stops it when this app exits."
              : !status?.gatewayListening ? "The gateway is not listening on the tunnel’s saved origin port. Check Federation configuration and the endpoint’s listener below."
                : status.gatewayConnection?.detail ?? "The public endpoint’s connection to this gateway has not been confirmed."}</p>
          {gatewayEnabled && !gatewayConnected && status?.connectorHealth?.state === "failed" ? <p>{status.connectorHealth.detail}</p> : null}
          {status?.gatewayConnection?.checkedAt ? <small>Last checked {new Date(status.gatewayConnection.checkedAt).toLocaleTimeString()}.</small> : null}
          {dnsCheckAfter && gatewayEnabled
            ? !guide && <DnsCountdown deadline={dnsCheckAfter} />
            : verified ? <p>Endpoint security validation passed this session.</p>
              : connected && !pastExpiry && <p>Check now verifies the Access policy, HTTPS and WebSocket access.</p>}
          {status?.checks?.length ? <small className="connect-check-summary">
            {busy?.action === "validate" ? <SettingsPendingIndicator pending label={busy.progress} />
              : `${status.checks.filter(check => check.passed).length} of ${status.checks.length} checks passed`}
          </small> : null}
          {/* What failed, where the chip says "Check failed", not only under Advanced. */}
          {status?.checks?.some(check => !check.passed) ? <div className="cloudflare-setup__checks" aria-label="Failed gateway checks">
            {status?.checks?.filter(check => !check.passed).map(check => <div key={check.label} className="is-fail">
              <span>{check.transient ? "WAIT" : "FAIL"}</span><div><strong>{check.label}</strong><p>{check.detail}</p></div>
            </div>)}
          </div> : null}
          {pastExpiry ? <p role="note">
            The saved expiry date for this gateway’s Cloudflare token was {new Date(pastExpiry).toLocaleDateString()}.{" "}
            {connected ? "PwrAgent will check the expiry with Cloudflare and renew the token only if it’s still due."
              : "Connect your Cloudflare account to check the current expiry and renew the token if needed."}
          </p> : status?.gatewayTokenRenewBy ? <p role="note">This gateway’s own Cloudflare token expires {new Date(status.gatewayTokenRenewBy).toLocaleDateString()}. Check now renews it.</p> : null}
          {pastExpiry && !connected && gatewaySignIn}
          {/* Both checks share a row, so a run's ring lands beside them, not on a new line under the card's text. */}
          <div className="settings-button-row">
            {connected && action(pastExpiry ? "Check and renew" : "Check now", { action: "validate" }, "Checking Access and admission…", !!pastExpiry, !!dnsCheckAfter || !gatewayEnabled || !status?.gatewayListening, "gateway")}
            {action("Check gateway status", { action: "status", refresh: true }, "Checking gateway…", false, !!dnsCheckAfter || !gatewayEnabled, "gateway")}
            {gatewayEnabled && !gatewayConnected && !status?.connectorRunning
              ? action("Start connector", { action: "start" }, "Checking for an existing tunnel, then starting connector…", false, !installed, "gateway") : null}
          </div>
          {status?.hostname && <SettingsCopyValue iconOnly label="address" value={`wss://${status.hostname}`} desktopApi={api} />}
          {!guide && computer}
          {phones && <div className="cloudflare-setup__phone" role="group" aria-label="iPhone pairing">{phones}</div>}
          {!connected && !pastExpiry && <>
            <p>{browser ? "Sign in to manage this gateway and check Access policies." : "Connect your Cloudflare account to manage this gateway."} The gateway keeps running without setup access.</p>
            {gatewaySignIn}
          </>}
          {connected && failedChecks && <button type="button" className="cloudflare-setup__link" onClick={() => {
            if (advanced.current) {
              advanced.current.open = true;
              advanced.current.scrollIntoView?.({ block: "nearest" });
            }
          }}>Inspect failed checks</button>}
          {oauth ? <>
            <SettingsField layout="stacked" label="Who can sign in" sub="One email per line. A removed person&rsquo;s PwrAgent disconnects at its next access refresh, within 15 minutes; revoke their peer in Federation to end the session now."
              control={<textarea className="settings-input settings-input--multiline" aria-label="People who can sign in" value={allowlistText} rows={3}
                onChange={(event) => setAllowlistText(event.target.value)} spellCheck={false} disabled={disabled || !connected} />} />
            <div className="settings-button-row">
              {action("Update allowlist", { action: "set-emails", emails: parseEmails(allowlistText) }, "Updating the Access policy…", false,
                !connected || allowlistPristine || parseEmails(allowlistText).length === 0)}
            </div>
            {!allowlistPristine && <button type="button" className="cloudflare-setup__link" disabled={disabled} onClick={() => setAllowlistText((status?.emails ?? []).join("\n"))}>Discard changes</button>}
          </> : null}
          {outcome("gateway")}
        </div> : null}
        {!guide && !published && started && (created || !connected) ? <p className="cloudflare-setup__state" role="status">
          {created
            ? "Setup stopped before DNS publication was confirmed. Resume it or remove the resources under Advanced."
            : missing.length
              ? <><strong>Incomplete.</strong> Still needed: {missing.join(", ")}. Save a draft to finish later; nothing is enabled until you create the endpoint.</>
              : <><strong>Ready.</strong> Everything needed to create the endpoint is in place.</>}
        </p> : null}
        {!published && phones}
        <details ref={advanced} hidden={guide} className="cloudflare-setup__advanced" open={created && !published || undefined}>
          <summary>Advanced · authorization, connector, policies and removal</summary>
        <div className="automation-funnel cloudflare-setup__funnel">
          <AutomationStage verb="Choose" title="How clients get in" progress={{ state: "done", label: created ? "Locked" : GATE_NAMES[effectiveGate] }}>
            <fieldset className="cloudflare-setup__gate" disabled={guide || disabled || created}>
              <legend>Admission</legend>
              <label>
                <input type="radio" name="cloudflare-gate" value="service-token" checked={effectiveGate === "service-token"}
                  onChange={() => setGate("service-token")} />
                <span><strong>Service token</strong> <em>Recommended</em> — any Zero Trust plan, including Free. Cloudflare issues each client an ID and secret, carried inside its encrypted setup file. Revoke one client without touching the others.</span>
              </label>
              <label>
                <input type="radio" name="cloudflare-gate" value="oauth" checked={oauth} onChange={() => setGate("oauth")} />
                <span><strong>Sign in with an identity</strong> <em>Beta</em> — any Zero Trust plan. Each person signs in through your organization&rsquo;s login methods, such as GitHub or a one-time PIN, in their own browser, and stays signed in for up to two weeks. No secret to hand out: access follows an email allowlist.</span>
              </label>
              <label>
                <input type="radio" name="cloudflare-gate" value="mtls" checked={mtls} onChange={() => setGate("mtls")} />
                <span><strong>Client certificate (mTLS)</strong> — Contract (Enterprise) plans only. PwrAgent creates a private certificate authority and one certificate per client; nothing is purchased and no machine has to trust a new root.</span>
              </label>
              {created ? <p className="cloudflare-setup__hint">This endpoint was created for {oauth ? "sign-in" : mtls ? "client certificates" : "service tokens"}. Changing how clients get in means recreating it.</p> : null}
            </fieldset>
            {oauth ? <div className="cloudflare-setup__notice" role="note">
              <strong>Sign-in uses Cloudflare&rsquo;s Managed OAuth, which Cloudflare marks Beta.</strong>
              <p>People sign in with whatever login methods your Zero Trust organization has. One-time PIN works with no setup; GitHub needs an OAuth app registered once. Each person who signs in uses one of the Free plan&rsquo;s 50 seats.</p>
              <div className="settings-button-row">
                {link("Managed OAuth documentation", "oauth-docs")}
                {link("Add GitHub as a login method", "github-login-docs")}
                {link("Open login methods in the dashboard", "dash-login-methods")}
              </div>
            </div> : null}
            {mtls ? <div className="cloudflare-setup__notice" role="note">
              <strong>Access mTLS requires a Contract (Enterprise) Zero Trust plan. Confirmed unavailable on the Free plan.</strong>
              <p>On a Free plan the certificate-authority upload is refused with &ldquo;maximum number of certificates has been reached&rdquo; even with none stored — the quota is zero. Cloudflare&rsquo;s plan comparison marks mTLS authentication as Contract-only, while the feature&rsquo;s own documentation lists pay-as-you-go. PwrAgent has not yet validated this gate on a Contract plan.</p>
              <p>Service tokens and sign-in gate the same endpoint at the same edge, on any plan.</p>
              <div className="settings-button-row">
                {link("Compare Zero Trust plans", "mtls-plans")}
                {link("Access mTLS documentation", "mtls-docs")}
                {link("Open Mutual TLS in the dashboard", "dash-mtls")}
              </div>
            </div> : null}
          </AutomationStage>
          <AutomationFlow caption="Authorize PwrAgent to manage this gateway in your Cloudflare account" />

          <AutomationStage verb="Connect" title="Cloudflare account" progress={published && !connected
            ? { state: "waiting", label: "Optional · manage endpoint" }
            : progress("account", connected, "Connected")}>
            {connected ? <div className="cloudflare-setup__account">
              <span>Connected · {status?.zoneName}</span>
              {action("Disconnect account", { action: "disconnect" }, "Disconnecting…")}
            </div> : status?.zones ? <DomainChoice status={status} run={run} busy={busy} configure={api?.configureFederationCloudflare} /> : <>
              <p>Setup access stays in memory until you disconnect or quit. A saved gateway keeps running without it.</p>
              {signIn("account")}
              <details className="cloudflare-setup__help" ref={tokenForm} open={!browser || undefined}>
                <summary>{browser ? "Use an API token instead" : "Connect with an API token"}</summary>
                <div className="settings-button-row">
                  {action("Create account token in Cloudflare", { action: "account-token-link", gate: effectiveGate }, "Opening Cloudflare…")}
                </div>
                <p>Choose your account and domain in Cloudflare, then paste the prefilled token. PwrAgent discovers your domains automatically.</p>
                <details className="cloudflare-setup__help">
                  <summary>Advanced · user token or specific IDs</summary>
                  <p>If you cannot create account tokens, use a scoped user token. Add Zone Access Apps and Policies Read, Account Access Organizations Read and {mtls ? "Access Mutual TLS Certificates Edit" : "Access Service Tokens Edit"}. Leave both IDs blank for discovery.</p>
                  <div className="settings-button-row">
                    {action("Create user token", { action: "token-link", accountId: accountId.trim(), zoneId: zoneId.trim() }, "Opening Cloudflare…")}
                    {link("Domain overview", "dash-zone-overview")}
                    {mtls ? link("Allowed CA signature algorithms", "signature-algorithms") : link("Service token documentation", "service-token-docs")}
                  </div>
                  <SettingsField layout="trailing" label="Account ID" control={field("Cloudflare account ID", accountId, setAccountId, "Optional", { locked: created })} />
                  <SettingsField layout="trailing" label="Zone ID" control={field("Cloudflare zone ID", zoneId, setZoneId, "Optional", { locked: created })} />
                </details>
                <SettingsField layout="trailing" label="API token" sub="Not saved to disk." control={field("Cloudflare setup API token", token, setToken, "Paste scoped API token", { secret: true })} />
                <div className="settings-button-row">
                  {action("Connect Cloudflare", { action: "connect", token: token.trim(), accountId: accountId.trim(), zoneId: zoneId.trim(), gate: effectiveGate }, "Checking account and permissions…", true, connectMissing.length > 0)}
                  {created ? null : saveDraft("account")}
                </div>
                {needs(connectMissing)}
              </details>
            </>}
            {outcome("account")}
          </AutomationStage>
          <AutomationFlow caption="The tunnel connects outward from this computer; no inbound port opens" />

          <AutomationStage verb="Install" title="Tunnel connector" progress={progress("connector", installed || gatewayConnected, installed ? "Installed" : "External tunnel")}>
            <p>{gatewayConnected && status?.gatewayConnection?.connector === "external" ? "An external tunnel already serves this gateway. PwrAgent leaves its service running."
              : status?.connectorRunning ? `PwrAgent is running cloudflared${connectorVersion}.`
                : installed ? `cloudflared${connectorVersion} is installed. When enabled, PwrAgent starts it if no working external tunnel reaches this gateway.`
                : "Install cloudflared on this computer, then check again. PwrAgent runs it for you; there is nothing to configure in it."}</p>
            {!installed && !gatewayConnected ? <div className="settings-button-row">
              {action("Install cloudflared", { action: "install-link" }, "Opening installation guide…")}
              {action("Check again", { action: "status", refresh: true }, "Checking connector…")}
            </div> : null}
            {installed && status?.connectorUpdate ? <div className="cloudflare-setup__notice" role="note">
              <strong>cloudflared {status.connectorUpdate} is available.</strong>
              <p>Update it the way you installed it; with Homebrew, run <code>brew upgrade cloudflared</code>.{status.connectorRunning ? " The running connector keeps the old version until you disable and re-enable Cloudflare Access." : ""}</p>
              <div className="settings-button-row">
                {link("How to update cloudflared", "cloudflared-update-docs")}
                {action("Check again", { action: "status", refresh: true }, "Checking connector…")}
              </div>
            </div> : null}
            {outcome("connector")}
          </AutomationStage>
          <AutomationFlow caption={oauth ? "Cloudflare admits only the people on your allowlist" : mtls ? "Cloudflare admits only certificates from this gateway’s authority" : "Cloudflare admits only tokens this gateway issued"} />

          <AutomationStage verb="Create" title="Protected endpoint" progress={progress("endpoint", published, "Published")}>
            {published ? <>
              <div className="cloudflare-setup__endpoint"><code>wss://{status?.hostname}</code><span>{status?.phase}</span></div>
              {portMoved ? <div className="cloudflare-setup__notice" role="note">
                <strong>The tunnel points at a port the gateway no longer uses.</strong>
                <p>Cloudflare sends this endpoint&rsquo;s traffic to 127.0.0.1:{status?.listenPort}, but the gateway listener is set to {livePort}. Move the tunnel, or set the listener back to {status?.listenPort}.</p>
                <div className="settings-button-row">
                  {action(`Move tunnel to port ${livePort}`, { action: "provision", hostname: status?.hostname ?? "", listenPort: livePort, gate: effectiveGate },
                    "Moving the tunnel and re-checking the policy…", true, !connected || !listenerReachable)}
                </div>
                {!connected ? <p className="cloudflare-setup__hint">Connect your Cloudflare account to move the tunnel.</p> : null}
              </div> : null}
              {listenerNotice}
              <div className="settings-button-row">
                {action("Remove endpoint", { action: "remove" }, "Removing the endpoint from Cloudflare…", false, !connected)}
              </div>
              <p className="cloudflare-setup__hint">Deletes the DNS record, tunnel, Access application, and credentials this setup created, after you confirm. Nothing else in the account changes.{!connected ? " Connect your Cloudflare account first." : ""}</p>
            </> : <>
              {created ? <div className="cloudflare-setup__notice" role="note">
                <strong>Creation stopped before the endpoint was published.</strong>
                <p>{status?.resources?.length ? `Created in Cloudflare so far: ${status.resources.join(", ")}.` : "Nothing was created in Cloudflare yet."}</p>
                {/* Its own line: appended to the inventory, it read as part of the list and was missed. */}
                {portMoved ? <p><strong>The gateway listener moved to {livePort}.</strong> The tunnel was set up for 127.0.0.1:{status?.listenPort}; resuming moves it to {livePort}.</p> : null}
                <p>Resume to finish with these, or start over to delete exactly these and begin again. Nothing else in the account is touched.</p>
              </div> : null}
              <SettingsField layout="trailing" label="Public hostname" sub={status?.zoneName
                ? `A new name directly under ${status.zoneName}. Existing DNS records and Access policies are never changed.`
                : "A new name directly under your domain, such as federation.example.com. Existing DNS records and Access policies are never changed."}
                control={field("Cloudflare public hostname", hostname, setHostname, status?.zoneName ? `A new name under ${status.zoneName}` : "federation.example.com", { locked: created })} />
              {oauth ? <SettingsField layout="stacked" label="Who can sign in" sub="One email per line. Each must match the email the person’s login method reports."
                control={<textarea className="settings-input settings-input--multiline" aria-label="People who can sign in" value={emailsText} rows={3}
                  placeholder="you@example.com" onChange={(event) => setEmailsText(event.target.value)} spellCheck={false} disabled={disabled || created} />} /> : null}
              <p>Creating the endpoint uses this profile&rsquo;s saved listener, {listenHost}:{port}; to use another port, change it in Configuration and save it first.{modeChange} PwrAgent then creates {oauth ? "the gateway’s validation token, an Access application with sign-in and an email allowlist," : mtls ? "a private certificate authority, an Access application with a certificate-only policy," : "the gateway’s validation token, an Access application with a token-only policy,"} and a tunnel — and publishes {hostname.trim() || "the hostname"} only after reading the policy back.</p>
              {listenerNotice}
              {oauth && !gatewayEnabled && action("Enable gateway", { action: "set-gateway-enabled", enabled: true },
                "Enabling gateway…", false, false, "endpoint")}
              <div className="settings-button-row">
                {action(created ? portMoved ? `Resume and move tunnel to ${livePort}` : "Resume endpoint creation" : "Create protected endpoint",
                  { action: "provision", hostname, listenPort: Number(listenPort), gate: effectiveGate, emails: oauth ? emails : undefined },
                  oauth ? "Creating validation token, sign-in policy, and tunnel…" : mtls ? "Creating CA, Access policy, and tunnel…" : "Creating service token, Access policy, and tunnel…",
                  true, createMissing.length > 0)}
                {created ? action("Start over", { action: "remove" }, "Deleting what this setup created…", false, !connected) : saveDraft("endpoint")}
              </div>
              {needs(createMissing)}
            </>}
            {outcome("endpoint")}
          </AutomationStage>
          <AutomationFlow caption="Validation proves strangers are refused at Cloudflare and never reach this computer" />

          <AutomationStage verb="Verify" title="Endpoint security" progress={progress("verify", verified, "Verified")}>
            {status?.tunnelId ? <>
              <div className="settings-button-row">
                {action("Audit Cloudflare settings", { action: "audit" }, "Auditing live Cloudflare configuration…", false, !connected)}
                {action("Validate Endpoint Security", { action: "validate" }, oauth ? "Testing sign-in refusal and gateway observations…" : "Testing credential admission and gateway observations…", true, !!dnsCheckAfter || !connected || !gatewayEnabled || !status.gatewayListening)}
              </div>
              <p className="cloudflare-setup__hint">Validation reads the live policy back, then sends HTTPS and WebSocket requests with and without {oauth ? "the gateway’s token" : `a ${mtls ? "certificate" : "service token"}`}. A pass needs Cloudflare to refuse the second at its edge and this gateway to see none of it.{!connected ? " Connect your Cloudflare account to run it." : ""}</p>
              {status.checks ? <div className="cloudflare-setup__checks" aria-label="Endpoint security results">
                {status.checks.map((check) => <div key={check.label} className={check.passed ? "is-pass" : "is-fail"}>
                  <span>{check.passed ? "PASS" : "FAIL"}</span><div><strong>{check.label}</strong><p>{check.detail}</p></div>
                </div>)}
                <small>Checked {status.checkedAt ? new Date(status.checkedAt).toLocaleString() : "now"}. Results describe this check, not later policy changes.</small>
              </div> : null}
              <div className="settings-button-row cloudflare-setup__dash">
                <span>Inspect in Cloudflare:</span>
                {oauth ? link("Login methods", "dash-login-methods") : mtls ? link("Mutual TLS", "dash-mtls") : link("Service Tokens", "dash-service-tokens")}
                {link("Access application", "dash-endpoint-application")}
                {link("Tunnels", "dash-tunnels")}
              </div>
            </> : <p className="cloudflare-setup__hint">Available once the endpoint exists.</p>}
            {outcome("verify")}
          </AutomationStage>
        </div>
        </details>
        {!oauth && <details ref={clientList} className="cloudflare-setup__advanced" hidden={!published}>
          <summary>Add a computer or manage clients</summary>
          <div className="automation-funnel cloudflare-setup__funnel">

          <AutomationStage verb="Share" title="Clients" progress={progress("share", false, "Ready")}>
            {published ? <>
              <p>{`The setup file holds this endpoint, a one-time enrollment invite, and a new 90-day ${mtls ? "client certificate" : "service token"} for that client alone. Move it any way you like; it is encrypted with the transfer password.`}</p>
              <SettingsField layout="trailing" label="Client name" sub="Shown in this list and in Federation." control={field("Cloudflare client name", label, setLabel, "Travel laptop")} />
              <SettingsField layout="trailing" label="Transfer password" sub="At least 12 characters. Send it separately from the file."
                control={field("Cloudflare client transfer password", password, setPassword, "Password for the encrypted setup file", { secret: true })} />
              <SettingsField layout="trailing" label="Invite expires after" sub="The client must open the file within this window."
                control={<select className="settings-select" aria-label="Invite lifetime" value={inviteHours} disabled={disabled}
                  onChange={(event) => setInviteHours(Number(event.target.value))}>
                  {INVITE_HOURS.map((hours) => <option key={hours} value={hours}>{hours === 1 ? "1 hour" : `${hours} hours`}</option>)}
                </select>} />
              <div className="settings-button-row">
                {action("Issue & save client setup", { action: "export-client", label, password, inviteTtlHours: inviteHours },
                  `Issuing ${mtls ? "client certificate" : "service token"} and encrypting setup…`, false,
                  shareMissing.length > 0 || failedChecks)}
              </div>
              {needs(shareMissing)}
              {status?.clients.map((client) => <div className="cloudflare-setup__client" key={client.id}>
                <div><strong>{client.label}</strong><small>{client.revoked ? "Revoked" : clientExpiry(client.expiresAt)}</small></div>
                {client.renewalDue && action("Renew token", { action: "renew-client", id: client.id }, "Renewing service token…", true, !connected)}
                {!client.revoked && action(mtls ? "Revoke certificate" : "Revoke service token", { action: "revoke-client", id: client.id },
                  mtls ? "Revoking certificate admission…" : "Revoking service token…", false, !connected)}
              </div>)}
              {status?.clients.length ? <p className="cloudflare-setup__hint">Revoking removes the credential from the Access policy{mtls ? "" : " and deletes it in Cloudflare"}, and revokes the federation peer that enrolled with its setup file, which ends that peer&rsquo;s open session.</p> : null}
            </> : <p className="cloudflare-setup__hint">Available once the endpoint is published.</p>}
            {outcome("share")}
          </AutomationStage>
          </div>
        </details>}
      </> : <>
        {/* Once this profile is a client, lead with whether it is connected; the
            first-time import steps are what it did once, not what it needs now. */}
        {connection || status?.signIn ? <div ref={clientFlow} className="automation-funnel cloudflare-setup__funnel">
          {connection ? <AutomationStage verb="Status" title="Connection"
            progress={{ state: connection.state === "connected" ? "done" : "current", label: CONNECTION_LABEL[connection.state] }}>
            <div className="cloudflare-setup__endpoint"><code>{connection.endpoint}</code></div>
            <p className="cloudflare-setup__state" role="status" aria-label="Cloudflare client connection">{connectionText(connection)}</p>
          </AutomationStage> : null}
          {status?.signIn ? <>
            {connection ? <AutomationFlow caption="Access refreshes quietly while PwrAgent runs" /> : null}
            <AutomationStage verb="Sign in" title="Cloudflare Access sign-in">
              <p className="cloudflare-setup__state" role="status">
                {status.signIn.state === "signed-in"
                  ? <><strong>Signed in</strong>{status.signIn.signedInAt ? ` since ${new Date(status.signIn.signedInAt).toLocaleString()}` : ""}. {status.signIn.signInExpiresAt
                    ? `Access refreshes automatically until ${new Date(status.signIn.signInExpiresAt).toLocaleString()}. PwrAgent asks you to sign in again before then, or sooner if Access revokes this sign-in.`
                    : "Access refreshes automatically. When this sign-in expires or Access revokes it, PwrAgent asks you to sign in again."}</>
                  : status.signIn.state === "sign-in-required"
                    ? <><strong>Sign-in required.</strong> {status.signIn.lastError ?? "Your Cloudflare sign-in expired."} Federation reconnects once you sign in.</>
                    : <><strong>Signed out.</strong> Sign in to connect to <code>{status.signIn.endpoint}</code>.</>}
              </p>
              {signingIn ? signInHelp("Finish signing in in your browser.") : <div className="settings-button-row">
                {status.signIn.state === "signed-in"
                  ? action("Sign out", { action: "sign-out" }, "Signing out…")
                  : action(error?.action === "sign-in" ? "Retry sign-in" : "Sign in", { action: "sign-in" }, "Finish signing in in your browser…", true)}
              </div>}
              {outcome("sign-in")}
            </AutomationStage>
          </> : null}
        </div> : null}
        {status && (status.computerPairing ? status.computerPairing === "available" : !connection)
          && api?.configureFederationCloudflare && <JoinComputer configure={api.configureFederationCloudflare}
          disabled={disabled} connected={(next, recovered) => {
            setError(recovered ? { message: "Pairing was saved. Check the connection status before trying again." } : undefined);
            adopt(next);
            void onSettingsChanged();
          }} />}
        <details className="cloudflare-setup__reimport" open={busy?.action === "import-client" || error?.stage === "import" || messageStage === "import"}>
          <summary>{connection ? "Connect with a different setup file" : "Use a setup file instead"}</summary>
          {importSteps}
        </details>
      </>}

      {props.manual ? <details className="cloudflare-setup__manual">
        <summary>Enter Cloudflare credentials manually</summary>
        <p>For an endpoint set up outside this guide. These are the credentials this instance presents when it connects to a Cloudflare endpoint as a client.</p>
        {props.manual}
      </details> : null}
    </div>
  </SettingsSection>;
}
