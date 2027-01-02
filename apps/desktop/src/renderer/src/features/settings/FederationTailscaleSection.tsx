import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  FederationActiveConnection,
  FederationEndpointStatus,
  FederationPeerSummary,
  FederationRouteProbeResult,
  FederationTailscaleAction,
  FederationTailscaleDiagnosticCode,
  FederationTailscaleLinkTarget,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import type { PhoneRoute } from "@pwragent/shared/contracts/federation-cloudflare";
import type {
  DesktopFederationMode,
  DesktopSettingsConfigPatch,
} from "@pwragent/shared/contracts/settings";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  SettingsField,
  SettingsPendingIndicator,
  SettingsSection,
  useFocusSettingsSection,
} from "./SettingsLayout";
import { useGuidedSetupLauncher } from "./guided-setup/GuidedSetupLauncher";
import {
  attributeActiveConnections,
  classifyGatewayEndpoint,
  clientEndpointChipView,
  directRouteView,
  formatTailscaleDiagnosticText,
  funnelRouteView,
  routeCheckView,
  serveRouteView,
  tailscaleAppVariantLabel,
  tailscaleDeviceNotice,
  tailscaleDeviceSummary,
  tailscaleDiagnosticCommandLine,
  tailscaleExampleDnsSuffix,
  tailscaleInterfaceSummary,
  tailscaleSectionChip,
  type TailscalePrereqCheck,
} from "./federation-tailscale-view";

type BusyKind =
  | FederationTailscaleAction
  | "direct"
  | "add-advertised"
  | "check";

type InlineErrorTarget = "direct" | "serve" | "funnel" | "section";

export type FederationTailscaleSectionProps = {
  desktopApi?: DesktopApi;
  /** Saved federation mode from the settings snapshot. */
  mode: DesktopFederationMode;
  /** Saved listen host from the settings snapshot. */
  listenHost: string;
  /** Saved listen port from the settings snapshot. */
  listenPort: number;
  /** Saved client gateway endpoints from the settings snapshot. */
  gatewayEndpoints: string[];
  /** Live endpoint states from federation health (client mode). */
  gatewayEndpointStatuses?: FederationEndpointStatus[];
  /** Live active gateway connections for peer route attribution. */
  activeConnections?: FederationActiveConnection[];
  /** Known peers directory for attributing connection labels. */
  peers?: FederationPeerSummary[];
  /** Active gateway listen URL; changes trigger a fresh route check. */
  listenUrl?: string;
  /** Saved Cloudflare endpoint URL, for tagging client routes. */
  cloudflareEndpoint?: string;
  /** Saved explicit advertised endpoints from the settings snapshot. */
  advertisedEndpoints: string[];
  saving: boolean;
  /** Incrementing counter triggered by the pane-level Refresh button. */
  refreshNonce: number;
  onWriteConfig: (patch: DesktopSettingsConfigPatch) => Promise<boolean>;
  onSettingsChanged: () => Promise<void>;
  onListenerWritten?: () => void;
  onAdvertisedEndpointsWritten?: () => void;
  onPublicUrlChanged?: () => void;
  onStatusLoaded?: (
    status: FederationTailscaleStatus,
    preview?: { hasPreview: boolean; endpoints?: string[] },
  ) => void;
  focusModeField: () => void;
  onOpenInvites?: () => void;
  /** Currently linked iPhone gateway route, when any. */
  phoneRoute?: PhoneRoute;
  /** Number of currently paired iPhones on that route. */
  phoneCount?: number;
};

function stripIpcErrorPrefix(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return (
    error.message.replace(
      /^Error invoking remote method '[^']*': (?:Error: )?/,
      "",
    ) || fallback
  );
}

function chipClassForTone(tone: "default" | "muted" | "ok" | "err" | "warn"): string {
  return tone !== "default" && tone !== "muted"
    ? `settings-card__chip settings-card__chip--${tone}`
    : "settings-card__chip";
}

function noticeClassForTone(tone: "info" | "warn" | "err" | "ok"): string {
  return tone === "info"
    ? "tailscale-setup__notice"
    : `tailscale-setup__notice tailscale-setup__notice--${tone}`;
}

export function FederationTailscaleSection(
  props: FederationTailscaleSectionProps,
) {
  const {
    desktopApi,
    mode,
    listenHost,
    listenPort,
    gatewayEndpoints,
    gatewayEndpointStatuses,
    activeConnections,
    peers,
    listenUrl,
    cloudflareEndpoint,
    advertisedEndpoints,
    saving,
    refreshNonce,
    onWriteConfig,
    onSettingsChanged,
    onListenerWritten,
    onAdvertisedEndpointsWritten,
    onPublicUrlChanged,
    onStatusLoaded,
    focusModeField,
    onOpenInvites,
    phoneRoute,
    phoneCount = 0,
  } = props;
  const focusSection = useFocusSettingsSection();
  const launchGuidedSetup = useGuidedSetupLauncher();
  const openInvites = () => {
    if (focusSection?.("pairing") || focusSection?.("invites")) {
      onOpenInvites?.();
    }
  };
  const openHostPairing = (startAt?: "route" | "code") => {
    if (launchGuidedSetup) {
      launchGuidedSetup({ flow: "federation-pair-host", startAt });
      return;
    }
    openInvites();
  };
  const openJoinPairing = () => {
    if (launchGuidedSetup) {
      launchGuidedSetup({ flow: "federation-pair-join" });
      return;
    }
    openInvites();
  };
  const canJoinWithCode = Boolean(
    launchGuidedSetup
    || (focusSection && desktopApi?.importFederationInvite),
  );

  const [status, setStatus] = useState<FederationTailscaleStatus>();
  const [routeProbes, setRouteProbes] = useState<FederationRouteProbeResult[]>([]);
  const [checkingRoutes, setCheckingRoutes] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<BusyKind>();
  const [confirm, setConfirm] = useState<"remove" | "public">();
  const [funnelOpen, setFunnelOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string>();
  const [directMessage, setDirectMessage] = useState<string>();
  const [lastRefusedAction, setLastRefusedAction] =
    useState<FederationTailscaleAction>();
  const [inlineError, setInlineError] = useState<{
    target: InlineErrorTarget;
    message: string;
  }>();

  const funnelPanelId = useId();
  const directExposureId = useId();
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const requestGenerationRef = useRef(0);
  const onStatusLoadedRef = useRef(onStatusLoaded);
  onStatusLoadedRef.current = onStatusLoaded;

  const removeTriggerRef = useRef<HTMLButtonElement>(null);
  const removeConfirmBtnRef = useRef<HTMLButtonElement>(null);
  const setupServeBtnRef = useRef<HTMLButtonElement>(null);
  const makePublicTriggerRef = useRef<HTMLButtonElement>(null);
  const makePublicCancelBtnRef = useRef<HTMLButtonElement>(null);
  const makePrivateBtnRef = useRef<HTMLButtonElement>(null);

  const loadStatus = useCallback(
    async (options: { isCheckAgain?: boolean } = {}) => {
      if (!desktopApi?.readFederationTailscaleStatus) return;
      const generation = ++requestGenerationRef.current;
      if (options.isCheckAgain) {
        setBusy("check");
      } else {
        setLoading(true);
      }
      setInlineError((current) =>
        current?.target === "section" ? undefined : current,
      );
      try {
        const response = await desktopApi.readFederationTailscaleStatus({});
        if (generation !== requestGenerationRef.current) return;
        setStatus(response.status);
        onStatusLoadedRef.current?.(response.status, {
          hasPreview: true,
          endpoints: response.advertisedEndpointsPreview,
        });
      } catch (err) {
        if (generation !== requestGenerationRef.current) return;
        setInlineError({
          target: "section",
          message: stripIpcErrorPrefix(
            err,
            "Couldn’t read Tailscale status.",
          ),
        });
      } finally {
        if (generation === requestGenerationRef.current) {
          setLoading(false);
          setBusy((current) => (current === "check" ? undefined : current));
        }
      }
    },
    [desktopApi],
  );

  useEffect(() => {
    void loadStatus();
  }, [loadStatus, mode, listenHost, listenPort, refreshNonce]);

  // Single 3 s automatic re-check when Tailscale reports `starting`.
  useEffect(() => {
    if (status?.deviceState !== "starting") return;
    const timer = window.setTimeout(() => {
      void loadStatus();
    }, 3_000);
    return () => window.clearTimeout(timer);
  }, [status?.deviceState, loadStatus]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  // Move focus into inline confirmation when it opens.
  useEffect(() => {
    if (confirm === "remove") {
      removeConfirmBtnRef.current?.focus();
    } else if (confirm === "public") {
      makePublicCancelBtnRef.current?.focus();
    }
  }, [confirm]);

  const copyValue = async (key: string, value: string) => {
    try {
      await copyText(value, desktopApi);
      setCopiedKey(key);
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
      copiedTimerRef.current = setTimeout(() => setCopiedKey(undefined), 1_500);
    } catch (err) {
      setInlineError({
        target: "section",
        message: stripIpcErrorPrefix(err, "Couldn’t copy to clipboard."),
      });
    }
  };

  const openLink = (target: FederationTailscaleLinkTarget) => {
    if (!desktopApi?.openFederationTailscaleLink) return;
    void desktopApi.openFederationTailscaleLink({ target }).catch((err: unknown) => {
      setInlineError({
        target: "section",
        message: stripIpcErrorPrefix(err, "Couldn’t open external link."),
      });
    });
  };

  const isBusy = saving || Boolean(busy);
  const isGateway = mode === "gateway" || mode === "dual";
  const isClient = mode === "client";
  const isDisabled = mode === "disabled";

  const attributedConnections = useMemo(
    () => attributeActiveConnections({ activeConnections, peers }),
    [activeConnections, peers],
  );
  const directProbes = useMemo(
    () =>
      routeProbes.filter(
        (probe) =>
          probe.kind === "direct-dns"
          || probe.kind === "direct-ipv4"
          || probe.kind === "direct-lan",
      ),
    [routeProbes],
  );
  const serveProbes = useMemo(
    () => routeProbes.filter((probe) => probe.kind === "serve"),
    [routeProbes],
  );

  const runRouteChecks = useCallback(
    async (options?: { force?: boolean }) => {
      if (!isGateway || !desktopApi?.checkFederationRoutes) return;
      setCheckingRoutes(true);
      try {
        const res = await desktopApi.checkFederationRoutes({
          force: options?.force === true,
        });
        setRouteProbes(res.results);
      } catch {
        // Leave prior route check state intact on transient IPC error.
      } finally {
        setCheckingRoutes(false);
      }
    },
    [desktopApi, isGateway],
  );

  const summary = tailscaleSectionChip({
    status,
    mode,
    listenHost,
    loading: loading || busy === "check",
    routeProbes,
    attributedConnections,
  });
  const notice = tailscaleDeviceNotice(status, mode);
  const deviceSummary = tailscaleDeviceSummary(
    status,
    loading && !status,
  );
  const direct = directRouteView({
    status,
    listenHost,
    listenPort,
    advertisedEndpointsPinned: advertisedEndpoints.length > 0,
  });
  const serve = serveRouteView({ status, listenPort });
  const funnel = funnelRouteView({ status });
  const isFunnelExpanded = funnel.lockedOpen || funnelOpen;
  const serveConfigured = serve.active && !serve.stalePort;
  const hasConfiguredRoute = direct.active || serveConfigured;

  const directCheck = direct.active
    ? routeCheckView({
        routeKind: "direct",
        listenPort,
        checking: checkingRoutes,
        probes: directProbes,
        attributedConnections,
      })
    : undefined;
  const serveCheck = serve.active
    ? routeCheckView({
        routeKind: "serve",
        listenPort,
        stalePort: serve.stalePort,
        checking: checkingRoutes,
        probes: serveProbes,
        attributedConnections,
      })
    : undefined;

  // Trigger a route check on mount (when a gateway route is configured) and
  // whenever the active listener URL changes. Never on a timer.
  useEffect(() => {
    if (!isGateway || !hasConfiguredRoute) {
      setRouteProbes([]);
      return;
    }
    void runRouteChecks({ force: false });
  }, [isGateway, hasConfiguredRoute, listenUrl, runRouteChecks]);

  // Drop stale inline confirmations if external status changes revoke the action.
  useEffect(() => {
    if (confirm === "remove" && !serve.canRemove) {
      setConfirm(undefined);
    } else if (confirm === "public" && !funnel.canMakePublic) {
      setConfirm(undefined);
    }
  }, [confirm, serve.canRemove, funnel.canMakePublic]);

  const handleUseDirect = async () => {
    if (isBusy) return;
    setInlineError(undefined);
    setDirectMessage(undefined);
    setBusy("direct");
    try {
      const written = await onWriteConfig({
        federation: { listenHost: "0.0.0.0" },
      });
      if (!written) {
        setInlineError({
          target: "direct",
          message:
            "The listener address couldn’t be saved. Federation settings are unchanged.",
        });
        return;
      }
      onListenerWritten?.();
      await onSettingsChanged();
      await loadStatus();
      void runRouteChecks({ force: true });
      setDirectMessage(
        status?.platform === "darwin"
          ? "Listen host saved as 0.0.0.0. If macOS asks whether PwrAgent may accept incoming connections, choose Allow."
          : "Listen host saved as 0.0.0.0.",
      );
    } catch {
      setInlineError({
        target: "direct",
        message:
          "The listener address couldn’t be saved. Federation settings are unchanged.",
      });
    } finally {
      setBusy(undefined);
    }
  };

  const handleAddToAdvertised = async () => {
    if (isBusy || !direct.preferredDirectUrl) return;
    setInlineError(undefined);
    setBusy("add-advertised");
    try {
      const next = advertisedEndpoints.includes(direct.preferredDirectUrl)
        ? advertisedEndpoints
        : [...advertisedEndpoints, direct.preferredDirectUrl];
      const written = await onWriteConfig({
        federation: { advertisedEndpoints: next },
      });
      if (!written) {
        setInlineError({
          target: "direct",
          message: "Couldn’t update Advertised endpoints.",
        });
        return;
      }
      onAdvertisedEndpointsWritten?.();
      await onSettingsChanged();
      await loadStatus();
    } catch (err) {
      setInlineError({
        target: "direct",
        message: stripIpcErrorPrefix(
          err,
          "Couldn’t update Advertised endpoints.",
        ),
      });
    } finally {
      setBusy(undefined);
    }
  };

  const mapDiagnosticError = (
    code: FederationTailscaleDiagnosticCode | undefined,
    fallback: string,
  ): string => {
    switch (code) {
      case "https-disabled":
        return "Tailscale says HTTPS certificates are off for this tailnet. Turn them on in DNS settings, then try again.";
      case "funnel-not-allowed":
        return "Your tailnet’s access policy doesn’t let this computer use Funnel. Add the funnel attribute in access controls, then check again.";
      case "timeout":
        return "Tailscale’s command line didn’t answer within 15 seconds.";
      case "command-failed":
        return "Tailscale didn’t accept the change. Nothing else in Tailscale was changed. Copy the details for a bug report.";
      default:
        return fallback;
    }
  };

  const runTailscaleAction = async (action: FederationTailscaleAction) => {
    if (isBusy || !desktopApi?.configureFederationTailscale) return;
    // Supersede any in-flight `loadStatus()` so a stale status response can
    // never overwrite this action's result or diagnostic state.
    const actionGeneration = ++requestGenerationRef.current;
    setLoading(false);
    const errorTarget: InlineErrorTarget =
      action === "funnel-on" || action === "funnel-off" ? "funnel" : "serve";
    setInlineError(undefined);
    setConfirm(undefined);
    setBusy(action);
    try {
      const response = await desktopApi.configureFederationTailscale({
        action,
        listenPort,
      });
      if (actionGeneration !== requestGenerationRef.current) return;
      setStatus(response.status);
      if (response.advertisedEndpointsPreview !== undefined) {
        onStatusLoadedRef.current?.(response.status, {
          hasPreview: true,
          endpoints: response.advertisedEndpointsPreview,
        });
      } else {
        onStatusLoadedRef.current?.(response.status, { hasPreview: false });
      }
      if (response.diagnosticCode) {
        if (response.diagnosticCode === "linux-operator-required") {
          setLastRefusedAction(action);
        } else {
          setInlineError({
            target: errorTarget,
            message: mapDiagnosticError(
              response.diagnosticCode,
              response.error
                ?? "Tailscale didn’t accept the change. Nothing else in Tailscale was changed.",
            ),
          });
        }
        return;
      }
      setLastRefusedAction(undefined);
      if (action === "remove") {
        onPublicUrlChanged?.();
        await onSettingsChanged();
      }
      // Avoid a redundant third Tailscale CLI probe when configure() already
      // returned fresh status + live advertised endpoints preview.
      if (response.advertisedEndpointsPreview === undefined) {
        await loadStatus();
      }
      void runRouteChecks({ force: true });
      if (action === "remove") {
        window.setTimeout(() => setupServeBtnRef.current?.focus(), 0);
      } else if (action === "funnel-on") {
        window.setTimeout(() => makePrivateBtnRef.current?.focus(), 0);
      }
    } catch (err) {
      if (actionGeneration !== requestGenerationRef.current) return;
      setInlineError({
        target: errorTarget,
        message: stripIpcErrorPrefix(
          err,
          `Federation isn’t listening on port ${listenPort} yet. Save federation settings, then try again.`,
        ),
      });
    } finally {
      setBusy(undefined);
    }
  };

  const renderCheckAgainButton = () => (
    <button
      className="button button--secondary"
      type="button"
      disabled={isBusy || !desktopApi?.readFederationTailscaleStatus}
      onClick={() => void loadStatus({ isCheckAgain: true })}
    >
      {busy === "check" ? "Checking…" : "Check again"}
    </button>
  );

  const renderChecksList = (checks: TailscalePrereqCheck[]) => (
    <ul className="tailscale-route__checks">
      {checks.map((check) => (
        <li
          key={check.label}
          className={check.passed ? "is-pass" : "is-fail"}
        >
          <span>{check.passed ? "ON" : "OFF"}</span>
          <span>{check.label}</span>
          {!check.passed && check.linkLabel && check.linkTarget ? (
            <button
              className="tailscale-link"
              type="button"
              onClick={() => openLink(check.linkTarget!)}
            >
              {check.linkLabel}
            </button>
          ) : (
            <span />
          )}
        </li>
      ))}
    </ul>
  );

  const renderOperatorNotice = (
    scope: "serve" | "funnel",
    retryAction: FederationTailscaleAction,
  ) => {
    const surfaceName = scope === "funnel" ? "Funnel" : "Serve";
    const copyKey = `operator-cmd-${scope}`;
    return (
      <div
        className="tailscale-setup__notice tailscale-setup__notice--warn"
        role="note"
      >
        <div className="tailscale-setup__notice-title">
          <span className="tailscale-setup__notice-kind">Linux</span>
          Let PwrAgent change Tailscale {surfaceName}
        </div>
        <p>
          On Linux, only root or Tailscale’s operator can change {surfaceName}.
          Run this once in a terminal, then try again.
        </p>
        <div className="tailscale-setup__command">
          <code>sudo tailscale set --operator=$USER</code>
          <button
            className="button button--ghost tailscale-copy"
            type="button"
            aria-label="Copy sudo tailscale set --operator=$USER"
            onClick={() =>
              void copyValue(copyKey, "sudo tailscale set --operator=$USER")
            }
          >
            {copiedKey === copyKey ? "Copied" : "Copy"}
          </button>
        </div>
        <div className="settings-button-row">
          <button
            className="button button--secondary"
            type="button"
            disabled={isBusy || !desktopApi?.configureFederationTailscale}
            onClick={() => void runTailscaleAction(retryAction)}
          >
            Try again
          </button>
        </div>
      </div>
    );
  };

  const renderThisComputerField = () => (
    <SettingsField
      layout="stacked"
      label="This computer"
      sub="What Tailscale reports here."
      control={
        <div className="tailscale-device">
          <span className="tailscale-device__line">
            <span
              aria-hidden="true"
              className={
                deviceSummary.mark === "off"
                  ? "tailscale-mark"
                  : `tailscale-mark tailscale-mark--${deviceSummary.mark}`
              }
            />
            {deviceSummary.line}
          </span>
          <span className="tailscale-device__facts">
            {deviceSummary.facts}
          </span>
        </div>
      }
    />
  );

  const renderNotices = () => {
    if (!notice || isDisabled) return null;
    return (
      <div className="tailscale-setup__notices">
        <div
          className={noticeClassForTone(notice.tone)}
          role="note"
        >
          <div className="tailscale-setup__notice-title">
            <span className="tailscale-setup__notice-kind">{notice.kind}</span>
            {notice.title}
          </div>
          <p>{notice.body}</p>
          {notice.steps && notice.steps.length > 0 ? (
            <ol className="tailscale-setup__steps">
              {notice.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
          ) : null}
          {notice.command ? (
            <div className="tailscale-setup__command">
              <code>{notice.command}</code>
              <button
                className="button button--ghost tailscale-copy"
                type="button"
                aria-label={`Copy ${notice.command}`}
                onClick={() => void copyValue("notice-cmd", notice.command!)}
              >
                {copiedKey === "notice-cmd" ? "Copied" : "Copy"}
              </button>
            </div>
          ) : null}
          <div className="settings-button-row">
            {notice.primaryLink ? (
              <button
                className="button button--secondary"
                type="button"
                disabled={!desktopApi?.openFederationTailscaleLink}
                onClick={() => openLink(notice.primaryLink!.target)}
              >
                {notice.primaryLink.label}
              </button>
            ) : null}
            {notice.secondaryLink ? (
              <button
                className="button button--ghost"
                type="button"
                disabled={!desktopApi?.openFederationTailscaleLink}
                onClick={() => openLink(notice.secondaryLink!.target)}
              >
                {notice.secondaryLink.label}
              </button>
            ) : null}
            {renderCheckAgainButton()}
            {notice.showCopyDetails && status ? (
              <button
                className="button button--ghost"
                type="button"
                onClick={() =>
                  void copyValue(
                    "notice-details",
                    formatTailscaleDiagnosticText(status),
                  )
                }
              >
                {copiedKey === "notice-details" ? "Copied" : "Copy details"}
              </button>
            ) : null}
            <SettingsPendingIndicator
              label="Checking Tailscale…"
              pending={busy === "check"}
            />
          </div>
        </div>
      </div>
    );
  };

  const renderDetailsField = () => {
    if (!status?.diagnostic) return null;
    const diagText = formatTailscaleDiagnosticText(status);
    const checkedDate =
      typeof status.diagnostic.checkedAt === "string"
        ? new Date(status.diagnostic.checkedAt)
        : undefined;
    const checkedLabel =
      checkedDate && Number.isFinite(checkedDate.getTime())
        ? checkedDate.toLocaleString()
        : undefined;
    return (
      <div className="settings-fields">
        <SettingsField
          layout="stacked"
          label="Details"
          sub="For a bug report. No peer names, keys, or raw output."
          control={
            <div className="tailscale-route">
              <dl className="tailscale-setup__diag">
                <dt>Result</dt>
                <dd>{status.diagnostic.code}</dd>
                <dt>Tailscale app</dt>
                <dd>{tailscaleAppVariantLabel(status)}</dd>
                <dt>Command</dt>
                <dd>{tailscaleDiagnosticCommandLine(status.diagnostic.command)}</dd>
                <dt>Tailnet interface</dt>
                <dd>{tailscaleInterfaceSummary(status)}</dd>
                {checkedLabel ? (
                  <>
                    <dt>Checked</dt>
                    <dd>{checkedLabel}</dd>
                  </>
                ) : null}
              </dl>
              <div className="settings-button-row">
                <button
                  className="button button--ghost"
                  type="button"
                  onClick={() => void copyValue("diag-details", diagText)}
                >
                  {copiedKey === "diag-details" ? "Copied" : "Copy details"}
                </button>
              </div>
            </div>
          }
        />
      </div>
    );
  };

  const eyebrow = isClient
    ? "Private network · client"
    : "Private network";
  const description = isClient
    ? "Reach your gateway over your tailnet."
    : isDisabled
      ? "Choose a federation mode to connect over your tailnet."
      : "How peers on your tailnet reach this gateway.";

  return (
    <SettingsSection
      sectionId="tailscale"
      className="tailscale-setup-panel"
      eyebrow={eyebrow}
      title="Tailscale"
      description={description}
      chip={summary.label}
      chipKind={summary.tone}
    >
      {inlineError?.target === "section" ? (
        <div className="tailscale-setup__notices">
          <p className="settings-row__error" role="alert">
            {inlineError.message}
          </p>
        </div>
      ) : null}

      {isDisabled ? (
        <div className="settings-fields">
          {renderThisComputerField()}
          <div className="settings-field settings-field--stacked">
            <div className="settings-field__control">
              <p className="tailscale-route__meta">
                Federation is off. Show a code to let another computer connect,
                or enter one to connect to it.
              </p>
              <div className="settings-button-row">
                <button
                  className="button button--primary"
                  type="button"
                  onClick={() => openHostPairing()}
                >
                  Show a pairing code
                </button>
                {canJoinWithCode ? (
                  <button
                    className="button button--secondary"
                    type="button"
                    onClick={openJoinPairing}
                  >
                    Enter a pairing code
                  </button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {isClient ? (
        <>
          {renderNotices()}
          <div className="settings-fields">
            {renderThisComputerField()}
            <SettingsField
              layout="stacked"
              label="Gateway endpoints"
              sub="Tried in order. Edit them in Configuration."
              control={
                <div className="tailscale-route">
                  {gatewayEndpoints.length > 0 ? (
                    <>
                      <ul className="tailscale-endpoints">
                        {gatewayEndpoints.map((url) => {
                          const kind = classifyGatewayEndpoint(
                            url,
                            cloudflareEndpoint,
                          );
                          const endpointStatus = gatewayEndpointStatuses?.find(
                            (entry) => entry.url === url,
                          );
                          const endpointChip = clientEndpointChipView(endpointStatus);
                          const needsTailscale =
                            kind === "Tailnet"
                            && status !== undefined
                            && status.deviceState !== "running"
                            && !(
                              status.deviceState === "cli-blocked"
                              && Boolean(status.tailnetIPv4 || status.tailnetIPv6)
                            );
                          return (
                            <li key={url}>
                              <code>{url}</code>
                              <span className="settings-source">{kind}</span>
                              {endpointChip ? (
                                <span className={chipClassForTone(endpointChip.tone)}>
                                  {endpointChip.label}
                                </span>
                              ) : null}
                              {needsTailscale ? (
                                <span className={chipClassForTone("warn")}>
                                  Needs Tailscale
                                </span>
                              ) : null}
                              {endpointChip?.errorMeta ? (
                                <span className="tailscale-route__meta">
                                  {endpointChip.errorMeta}
                                </span>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                      <p className="tailscale-route__meta">
                        Tailnet endpoints work while this computer and the
                        gateway are on the same tailnet. Copy one from the
                        gateway’s Tailscale section.
                      </p>
                    </>
                  ) : canJoinWithCode ? (
                    <>
                      <p className="tailscale-route__meta">
                        Enter the code shown on the computer you want to reach.
                      </p>
                      <div className="settings-button-row">
                        <button
                          className="button button--primary"
                          type="button"
                          onClick={openJoinPairing}
                        >
                          Enter a pairing code
                        </button>
                      </div>
                    </>
                  ) : (
                    <p className="tailscale-route__meta">
                      The gateway’s Direct address looks like{" "}
                      <code>
                        ws://gateway.{tailscaleExampleDnsSuffix(status)}:47830
                      </code>
                      . Copy it from the gateway’s Settings → Federation →
                      Tailscale.
                    </p>
                  )}
                </div>
              }
            />
            <SettingsField
              layout="stacked"
              label="Accept peers here"
              sub="Let other computers connect to this one too."
              control={
                <div className="tailscale-route">
                  <p className="tailscale-route__meta">
                    Set Mode to <strong>dual</strong>. Direct over tailnet then
                    works without any Tailscale setup.
                  </p>
                  <div className="settings-button-row">
                    <button
                      className="button button--ghost"
                      type="button"
                      onClick={focusModeField}
                    >
                      Go to Mode
                    </button>
                  </div>
                </div>
              }
            />
          </div>
          {renderDetailsField()}
          <p className="federation-security-note">
            Tailscale carries the connection; PwrAgent’s own encryption protects
            every session on top of it.
          </p>
        </>
      ) : null}

      {isGateway ? (
        <>
          {renderNotices()}
          <div className="settings-fields">
            {renderThisComputerField()}

            {hasConfiguredRoute ? (
              <SettingsField
                layout="stacked"
                label="Pair a computer"
                sub="Show a code to type on the other computer."
                control={
                  <div className="pairing-task">
                    <div className="settings-button-row">
                      <button
                        className="button button--primary"
                        type="button"
                        onClick={() => openHostPairing("code")}
                      >
                        Show a pairing code
                      </button>
                    </div>
                    <p className="pairing-task__meta">
                      {attributedConnections.filter((c) => c.route !== "cloudflare").length > 0
                        ? (() => {
                            const visible = attributedConnections.filter(
                              (c) => c.route !== "cloudflare",
                            );
                            const noun = visible.length === 1 ? "computer" : "computers";
                            return `${visible.length} ${noun} connected: ${visible.map((c) => c.label).join(", ")}`;
                          })()
                        : "No computers connected yet."}
                    </p>
                  </div>
                }
              />
            ) : null}

            <SettingsField
              layout="stacked"
              label="iPhones"
              sub="iPhones use their own code, not a computer pairing code."
              control={
                <div className="pairing-task">
                  <div className="settings-button-row">
                    <button
                      className="button button--secondary"
                      type="button"
                      onClick={() => focusSection?.("connect")}
                    >
                      Pair an iPhone in PwrAgent Connect
                    </button>
                  </div>
                  {phoneRoute === "tailscale-direct" || phoneRoute === "tailscale-serve" ? (
                    <p className="pairing-task__meta">
                      Using{" "}
                      {phoneRoute === "tailscale-direct"
                        ? "Direct over tailnet"
                        : "Tailscale Serve"}
                      {phoneCount > 0
                        ? ` · ${phoneCount} ${phoneCount === 1 ? "iPhone" : "iPhones"} paired.`
                        : "."}
                    </p>
                  ) : null}
                </div>
              }
            />

            <SettingsField
              layout="stacked"
              label="Direct over tailnet"
              source={serveConfigured ? "Optional" : "Recommended"}
              sub="Peers on your tailnet connect straight to this gateway’s port. Nothing to set up in Tailscale."
              error={
                inlineError?.target === "direct"
                  ? inlineError.message
                  : undefined
              }
              control={
                <div className="tailscale-route">
                  <div className="tailscale-route__state">
                    <span
                      className={chipClassForTone(
                        directCheck?.chipTone ?? direct.chipTone,
                      )}
                    >
                      {directCheck?.chipLabel ?? direct.chipLabel}
                    </span>
                    <span>{direct.stateText}</span>
                  </div>
                  {directCheck?.verifyText ? (
                    <p className="tailscale-route__verify">
                      {directCheck.verifyText}
                      {directCheck.showCheckAgain ? (
                        <>
                          {" "}
                          <button
                            className="tailscale-link"
                            type="button"
                            disabled={checkingRoutes}
                            onClick={() => void runRouteChecks({ force: true })}
                          >
                            {checkingRoutes ? "Checking…" : "Check again"}
                          </button>
                        </>
                      ) : null}
                    </p>
                  ) : null}
                  {direct.urls.length > 0 ? (
                    <ul className="tailscale-route__urls">
                      {direct.urls.map((row) => {
                        const key = `direct-${row.kind}`;
                        return (
                          <li key={row.url} className="tailscale-route__url">
                            <span className="tailscale-route__url-kind">
                              {row.kind}
                            </span>
                            <code>{row.url}</code>
                            <button
                              className="button button--ghost tailscale-copy"
                              type="button"
                              aria-label={`Copy ${row.url}`}
                              onClick={() => void copyValue(key, row.url)}
                            >
                              {copiedKey === key ? "Copied" : "Copy"}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                  {direct.meta ? (
                    <p
                      className="tailscale-route__meta"
                      id={direct.showUseDirectButton ? directExposureId : undefined}
                    >
                      {direct.meta}
                      {direct.showAddToAdvertisedButton ? (
                        <>
                          {" "}
                          <button
                            className="tailscale-link"
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleAddToAdvertised()}
                          >
                            {busy === "add-advertised"
                              ? "Adding…"
                              : "Add to Advertised endpoints"}
                          </button>
                        </>
                      ) : null}
                    </p>
                  ) : null}
                  {direct.showUseDirectButton ? (
                    <div className="settings-button-row">
                      <button
                        className={serveConfigured ? "button button--secondary" : "button button--primary"}
                        type="button"
                        disabled={isBusy}
                        aria-busy={busy === "direct" || undefined}
                        aria-describedby={directExposureId}
                        onClick={() => void handleUseDirect()}
                      >
                        {busy === "direct"
                          ? "Saving…"
                          : "Use Direct over tailnet"}
                      </button>
                      <SettingsPendingIndicator
                        label="Saving listener address…"
                        pending={busy === "direct"}
                      />
                    </div>
                  ) : null}
                  {directMessage ? (
                    <p className="tailscale-route__meta" role="status">
                      {directMessage}
                    </p>
                  ) : null}
                </div>
              }
            />

            <SettingsField
              layout="stacked"
              label="Tailscale Serve"
              source="Optional"
              sub="A private https address on your tailnet. Lets the gateway stay on 127.0.0.1."
              error={
                inlineError?.target === "serve"
                  ? inlineError.message
                  : undefined
              }
              control={
                <div className="tailscale-route">
                  <div className="tailscale-route__state">
                    <span
                      className={chipClassForTone(
                        serveCheck?.chipTone ?? serve.chipTone,
                      )}
                    >
                      {serveCheck?.chipLabel ?? serve.chipLabel}
                    </span>
                    <span>{serve.stateText}</span>
                  </div>
                  {serveCheck?.verifyText ? (
                    <p className="tailscale-route__verify">
                      {serveCheck.verifyText}
                      {serveCheck.showCheckAgain ? (
                        <>
                          {" "}
                          <button
                            className="tailscale-link"
                            type="button"
                            disabled={checkingRoutes}
                            onClick={() => void runRouteChecks({ force: true })}
                          >
                            {checkingRoutes ? "Checking…" : "Check again"}
                          </button>
                        </>
                      ) : null}
                    </p>
                  ) : null}

                  {serve.checks ? (
                    <>
                      {renderChecksList(serve.checks)}
                      {serve.meta ? (
                        <p className="tailscale-route__meta">{serve.meta}</p>
                      ) : null}
                      <div className="settings-button-row">
                        {renderCheckAgainButton()}
                        <SettingsPendingIndicator
                          label="Checking Tailscale…"
                          pending={busy === "check"}
                        />
                      </div>
                    </>
                  ) : null}

                  {serve.showOperatorNotice
                    ? renderOperatorNotice(
                        "serve",
                        lastRefusedAction === "serve-on"
                          || lastRefusedAction === "repoint"
                          || lastRefusedAction === "remove"
                          ? lastRefusedAction
                          : "serve-on",
                      )
                    : null}

                  {serve.previewUrl && !serve.activeUrl ? (
                    <ul className="tailscale-route__urls">
                      <li className="tailscale-route__url tailscale-route__url--preview">
                        <span className="tailscale-route__url-kind">
                          After setup
                        </span>
                        <code>{serve.previewUrl}</code>
                      </li>
                    </ul>
                  ) : null}

                  {serve.activeUrl ? (
                    <ul className="tailscale-route__urls">
                      <li className="tailscale-route__url">
                        <span className="tailscale-route__url-kind">
                          Address
                        </span>
                        <code>{serve.activeUrl}</code>
                        <button
                          className="button button--ghost tailscale-copy"
                          type="button"
                          aria-label={`Copy ${serve.activeUrl}`}
                          onClick={() =>
                            void copyValue("serve-url", serve.activeUrl!)
                          }
                        >
                          {copiedKey === "serve-url" ? "Copied" : "Copy"}
                        </button>
                      </li>
                    </ul>
                  ) : null}

                  {serve.canSetup || serve.canRepoint || serve.canRemove ? (
                    <div className="settings-button-row">
                      {serve.canSetup ? (
                        <button
                          ref={setupServeBtnRef}
                          className="button button--secondary"
                          type="button"
                          disabled={
                            isBusy || !desktopApi?.configureFederationTailscale
                          }
                          aria-busy={busy === "serve-on" || undefined}
                          onClick={() => void runTailscaleAction("serve-on")}
                        >
                          {busy === "serve-on"
                            ? "Setting up Serve…"
                            : "Set up Serve"}
                        </button>
                      ) : null}
                      {serve.canRepoint ? (
                        <button
                          className="button button--secondary"
                          type="button"
                          disabled={
                            isBusy || !desktopApi?.configureFederationTailscale
                          }
                          aria-busy={busy === "repoint" || undefined}
                          onClick={() => void runTailscaleAction("repoint")}
                        >
                          {busy === "repoint"
                            ? "Updating Serve…"
                            : `Point to port ${listenPort}`}
                        </button>
                      ) : null}
                      {serve.canRemove && confirm !== "remove" ? (
                        <button
                          ref={removeTriggerRef}
                          className="button button--ghost"
                          type="button"
                          disabled={
                            isBusy || !desktopApi?.configureFederationTailscale
                          }
                          aria-busy={busy === "remove" || undefined}
                          onClick={() => setConfirm("remove")}
                        >
                          {busy === "remove" ? "Removing…" : "Remove…"}
                        </button>
                      ) : null}
                      <SettingsPendingIndicator
                        label={
                          busy === "serve-on"
                            ? "Setting up Serve…"
                            : busy === "repoint"
                              ? "Updating Serve…"
                              : "Removing Serve…"
                        }
                        pending={
                          busy === "serve-on"
                          || busy === "repoint"
                          || busy === "remove"
                        }
                      />
                    </div>
                  ) : null}

                  {confirm === "remove" && serve.canRemove ? (
                    <div
                      className="tailscale-setup__notice tailscale-setup__notice--warn tailscale-route__confirm"
                      role="note"
                    >
                      <div className="tailscale-setup__notice-title">
                        <span className="tailscale-setup__notice-kind">
                          Confirm
                        </span>
                        Remove the Serve route?
                      </div>
                      <p>
                        Peers that use{" "}
                        <code>{serve.activeUrl ?? "this address"}</code> try
                        their other endpoints instead.
                        {status?.serve.funnel ? " Funnel turns off with it." : ""}{" "}
                        PwrAgent turns off only <code>/pwragent-federation</code>
                        ; other Serve paths stay.
                        {phoneRoute === "tailscale-serve"
                          ? " iPhones paired over Tailscale Serve will disconnect."
                          : ""}
                      </p>
                      <div className="settings-button-row">
                        <button
                          ref={removeConfirmBtnRef}
                          className="button button--danger"
                          type="button"
                          disabled={isBusy}
                          onClick={() => void runTailscaleAction("remove")}
                        >
                          Remove route
                        </button>
                        <button
                          className="button button--ghost"
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            setConfirm(undefined);
                            window.setTimeout(
                              () => removeTriggerRef.current?.focus(),
                              0,
                            );
                          }}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {!serve.checks && serve.meta ? (
                    <p className="tailscale-route__meta">
                      {serve.active && advertisedEndpoints.length > 0
                        ? "New invites use the addresses you set in Advertised endpoints."
                        : serve.meta}
                    </p>
                  ) : null}
                </div>
              }
            />
          </div>

          <button
            className="tailscale-setup__disclosure"
            type="button"
            aria-expanded={isFunnelExpanded}
            aria-controls={funnelPanelId}
            onClick={() => {
              if (funnel.lockedOpen) return;
              setFunnelOpen((open) => !open);
            }}
          >
            <span className="tailscale-setup__chevron" aria-hidden="true" />
            <span>Public internet access</span>
            <span className="tailscale-setup__disclosure-meta">
              {funnel.disclosureMeta}
            </span>
          </button>

          {isFunnelExpanded ? (
            <div id={funnelPanelId} className="settings-fields">
              <SettingsField
                layout="stacked"
                label="Tailscale Funnel"
                source="Public"
                sub="Anyone on the internet can reach this address. Use it only for devices off your tailnet."
                error={
                  inlineError?.target === "funnel"
                    ? inlineError.message
                    : undefined
                }
                control={
                  <div className="tailscale-route">
                    <div className="tailscale-route__state">
                      <span className={chipClassForTone(funnel.chipTone)}>
                        {funnel.chipLabel}
                      </span>
                      <span>{funnel.stateText}</span>
                    </div>

                    {funnel.checks ? (
                      <>
                        {renderChecksList(funnel.checks)}
                        <div className="settings-button-row">
                          {renderCheckAgainButton()}
                        </div>
                      </>
                    ) : null}

                    {funnel.showOperatorNotice
                      ? renderOperatorNotice(
                          "funnel",
                          lastRefusedAction === "funnel-on"
                            || lastRefusedAction === "funnel-off"
                            ? lastRefusedAction
                            : funnel.active
                              ? "funnel-off"
                              : "funnel-on",
                        )
                      : null}

                    {funnel.activeUrl ? (
                      <ul className="tailscale-route__urls">
                        <li className="tailscale-route__url">
                          <span className="tailscale-route__url-kind">
                            Address
                          </span>
                          <code>{funnel.activeUrl}</code>
                          <button
                            className="button button--ghost tailscale-copy"
                            type="button"
                            aria-label={`Copy ${funnel.activeUrl}`}
                            onClick={() =>
                              void copyValue("funnel-url", funnel.activeUrl!)
                            }
                          >
                            {copiedKey === "funnel-url" ? "Copied" : "Copy"}
                          </button>
                        </li>
                      </ul>
                    ) : null}

                    {funnel.canMakePublic && confirm !== "public" ? (
                      <div className="settings-button-row">
                        <button
                          ref={makePublicTriggerRef}
                          className="button button--secondary"
                          type="button"
                          disabled={
                            isBusy || !desktopApi?.configureFederationTailscale
                          }
                          aria-busy={busy === "funnel-on" || undefined}
                          onClick={() => {
                            setFunnelOpen(true);
                            setConfirm("public");
                          }}
                        >
                          {busy === "funnel-on"
                            ? "Making public…"
                            : "Make public…"}
                        </button>
                        <SettingsPendingIndicator
                          label="Turning on Funnel…"
                          pending={busy === "funnel-on"}
                        />
                      </div>
                    ) : null}

                    {confirm === "public" && funnel.canMakePublic ? (
                      <div
                        className="tailscale-setup__notice tailscale-setup__notice--warn tailscale-route__confirm"
                        role="note"
                      >
                        <div className="tailscale-setup__notice-title">
                          <span className="tailscale-setup__notice-kind">
                            Confirm
                          </span>
                          Make this gateway reachable from the internet?
                        </div>
                        <p>
                          Tailscale publishes{" "}
                          <code>
                            {status?.gatewayUrl ?? "this gateway address"}
                          </code>{" "}
                          on the public internet. Anyone can reach it and try a
                          handshake. Peers without an invite are refused, and
                          every session still uses PwrAgent’s encryption.{" "}
                          {serve.active
                            ? "Direct and Serve keep working for computers."
                            : "Direct keeps working for computers."}
                          {phoneRoute === "tailscale-serve"
                            ? " iPhones paired with Tailscale Serve can’t connect while Funnel is on."
                            : ""}
                        </p>
                        <div className="settings-button-row">
                          <button
                            className="button button--primary"
                            type="button"
                            disabled={isBusy}
                            onClick={() => void runTailscaleAction("funnel-on")}
                          >
                            Make public
                          </button>
                          <button
                            ref={makePublicCancelBtnRef}
                            className="button button--ghost"
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setConfirm(undefined);
                              window.setTimeout(
                                () => makePublicTriggerRef.current?.focus(),
                                0,
                              );
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : null}

                    {funnel.canMakePrivate ? (
                      <div className="settings-button-row">
                        <button
                          ref={makePrivateBtnRef}
                          className="button button--secondary"
                          type="button"
                          disabled={
                            isBusy || !desktopApi?.configureFederationTailscale
                          }
                          aria-busy={busy === "funnel-off" || undefined}
                          onClick={() => void runTailscaleAction("funnel-off")}
                        >
                          {busy === "funnel-off"
                            ? "Making private…"
                            : "Make private"}
                        </button>
                        <SettingsPendingIndicator
                          label="Turning off Funnel…"
                          pending={busy === "funnel-off"}
                        />
                      </div>
                    ) : null}

                    {funnel.meta ? (
                      <p className="tailscale-route__meta">{funnel.meta}</p>
                    ) : null}
                  </div>
                }
              />
            </div>
          ) : null}

          {renderDetailsField()}

          <p className="federation-security-note">
            Every route ends at PwrAgent’s own encryption, and only invited
            peers get in. Serve and Funnel change only{" "}
            <code>/pwragent-federation</code>; PwrAgent never resets Tailscale
            or touches other paths.
          </p>
        </>
      ) : null}
    </SettingsSection>
  );
}
