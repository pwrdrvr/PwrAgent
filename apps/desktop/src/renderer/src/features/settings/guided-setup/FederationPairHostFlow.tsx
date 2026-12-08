import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FederationPairingEvent,
  FederationPairingSessionSnapshot,
  FederationPeerRole,
  FederationRouteProbeResult,
  FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import { buildFederationPairingUri } from "@pwragent/shared/federation-pairing";
import { copyText } from "../../../lib/copy-text";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { DesktopSettingsState } from "../useDesktopSettings";
import {
  buildHostPairAddresses,
  buildHostRailSteps,
  countdownAnnouncementMilestone,
  defaultHostRouteChoice,
  hostStepIndex,
  initialHostPairingStep,
  type FederationPairHostRouteChoice,
  type FederationPairHostStep,
} from "./federation-pair-flow";
import {
  HostCodeStep,
  HostConnectedStep,
  HostRouteStep,
} from "./FederationPairSteps";
import {
  GuidedFooterHint,
  GuidedFooterSpacer,
  GuidedSetupFrame,
} from "./GuidedSetupFrame";

const LISTENER_WAIT_TIMEOUT_MS = 10_000;
const LISTENER_POLL_MS = 200;

function stripIpcPrefix(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return (
    error.message.replace(
      /^Error invoking remote method '[^']*': (?:Error: )?/,
      "",
    ) || fallback
  );
}

function formatCheckTime(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return undefined;
  try {
    return new Date(parsed).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return undefined;
  }
}

export function FederationPairHostFlow(props: {
  settings: DesktopSettingsState;
  desktopApi?: DesktopApi;
  startAt?: "route" | "code";
  onClose: () => void;
  onFocusPairingSection?: () => void;
}) {
  const { settings, desktopApi, startAt, onClose, onFocusPairingSection } = props;
  const federationCfg = settings.snapshot?.federation;
  const currentMode = federationCfg?.mode.value ?? "disabled";
  const listenHost = federationCfg?.listenHost.value ?? "127.0.0.1";
  const listenPort = federationCfg?.listenPort.value ?? 47830;

  const [tailscaleStatus, setTailscaleStatus] = useState<FederationTailscaleStatus>();
  const [advertisedPreview, setAdvertisedPreview] = useState<string[]>();
  const [cloudflareAccessUrl, setCloudflareAccessUrl] = useState<string>();
  const [routeProbes, setRouteProbes] = useState<FederationRouteProbeResult[]>([]);
  const [checkedAt, setCheckedAt] = useState<string>();
  const [currentGatewayLabel, setCurrentGatewayLabel] = useState<string>();

  const [step, setStep] = useState<FederationPairHostStep>(() =>
    initialHostPairingStep({
      mode: currentMode,
      listenHost,
      startAt,
    }),
  );
  const [skippedRouteStep] = useState<boolean>(
    () =>
      initialHostPairingStep({
        mode: currentMode,
        listenHost,
        startAt,
      }) === "code",
  );
  const [routeChoice, setRouteChoice] = useState<FederationPairHostRouteChoice>(() =>
    defaultHostRouteChoice({ listenHost }),
  );
  const [permissionRole, setPermissionRole] = useState<FederationPeerRole>("contained");
  const [starting, setStarting] = useState(false);
  const [roleUpdating, setRoleUpdating] = useState(false);
  const [routeError, setRouteError] = useState<{
    message: string;
    offerDirectFallback?: boolean;
  }>();
  const [codeError, setCodeError] = useState<string>();

  const [session, setSession] = useState<FederationPairingSessionSnapshot | null>(null);
  const [fullInvite, setFullInvite] = useState<string>();
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string>();
  const [remainingMs, setRemainingMs] = useState<number>(0);
  const [claimedElapsedMs, setClaimedElapsedMs] = useState<number>(0);
  const [countdownAnnouncement, setCountdownAnnouncement] = useState<string>();

  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const prevRemainingRef = useRef<number | undefined>(undefined);
  const monotonicBaseRef = useRef<{ wallMs: number; monoMs: number }>({
    wallMs: Date.now(),
    monoMs: performance.now(),
  });
  const copyCodeBtnRef = useRef<HTMLButtonElement>(null);
  const doneBtnRef = useRef<HTMLButtonElement>(null);
  const startedCodeStepRef = useRef(false);

  const runRouteChecks = useCallback(async () => {
    if (!desktopApi?.checkFederationRoutes) return;
    try {
      const response = await desktopApi.checkFederationRoutes({ force: false });
      setRouteProbes(response.results);
      setCheckedAt(response.checkedAt);
    } catch {
      // Non-fatal: addresses remain copyable even if probe fails.
    }
  }, [desktopApi]);

  const startFreshCode = useCallback(
    async (role: FederationPeerRole) => {
      if (!desktopApi?.startFederationPairing) {
        setCodeError("Pairing codes are not available in this build.");
        return;
      }
      setCodeError(undefined);
      try {
        const started = await desktopApi.startFederationPairing({
          permissionRole: role,
        });
        monotonicBaseRef.current = {
          wallMs: Date.now(),
          monoMs: performance.now(),
        };
        prevRemainingRef.current = undefined;
        setCountdownAnnouncement(undefined);
        setSession(started.session);
        setFullInvite(started.fullInvite);
        setPermissionRole(started.session.permissionRole);
        setRemainingMs(Math.max(0, started.session.expiresAt - Date.now()));
        setClaimedElapsedMs(0);
        void runRouteChecks();
      } catch (err) {
        setCodeError(stripIpcPrefix(err, "Couldn't create a pairing code."));
      }
    },
    [desktopApi, runRouteChecks],
  );

  // Load Tailscale status, gateway label, and existing pairing session on mount.
  useEffect(() => {
    let active = true;
    const init = async () => {
      const [tsRes, healthRes, pairRes, cfRes] = await Promise.all([
        desktopApi?.readFederationTailscaleStatus?.({}).catch(() => undefined),
        desktopApi?.readFederationHealth?.({}).catch(() => undefined),
        desktopApi?.readFederationPairing?.({}).catch(() => undefined),
        desktopApi?.configureFederationCloudflare?.({ action: "status" }).catch(() => undefined),
      ]);
      if (!active) return;
      if (
        cfRes
        && cfRes.gatewayEnabled !== false
        && cfRes.applicationId
        && cfRes.hostname?.trim()
        && cfRes.gatewayConnection?.state !== "disabled"
        && cfRes.gatewayConnection?.state !== "unconfigured"
      ) {
        setCloudflareAccessUrl(`https://${cfRes.hostname.trim()}`);
      } else {
        setCloudflareAccessUrl(undefined);
      }
      if (tsRes) {
        setTailscaleStatus(tsRes.status);
        setAdvertisedPreview(tsRes.advertisedEndpointsPreview);
        if (!startedCodeStepRef.current) {
          setRouteChoice((prev) =>
            step === "route"
              ? defaultHostRouteChoice({
                  listenHost,
                  serveState: tsRes.status.serve.state,
                })
              : prev,
          );
        }
      }
      if (healthRes?.health.clientEnrollment) {
        const gwId = healthRes.health.clientEnrollment.gatewayInstanceId;
        const peer = healthRes.health.peers.find((p) => p.id === gwId);
        setCurrentGatewayLabel(peer?.label || gwId);
      }

      // If the operator already clicked "Start pairing" while initial IPC
      // reads were in flight, never revert or override the active step.
      if (startedCodeStepRef.current) {
        return;
      }

      const existing = pairRes?.session;
      if (existing && existing.state === "open") {
        monotonicBaseRef.current = {
          wallMs: Date.now(),
          monoMs: performance.now(),
        };
        setSession(existing);
        setFullInvite(pairRes?.fullInvite);
        setPermissionRole(existing.permissionRole);
        setRemainingMs(Math.max(0, existing.expiresAt - Date.now()));
        setStep("code");
        startedCodeStepRef.current = true;
        void runRouteChecks();
        return;
      }

      const nextStep = initialHostPairingStep({
        mode: currentMode,
        listenHost,
        serveState: tsRes?.status.serve.state,
        startAt,
      });
      setStep(nextStep);
      if (nextStep === "code" && !startedCodeStepRef.current) {
        startedCodeStepRef.current = true;
        void startFreshCode("contained");
      }
    };
    void init();
    return () => {
      active = false;
    };
    // Run once on mount to initialize the guided flow.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Subscribe to live pairing session events pushed from main.
  useEffect(() => {
    if (!desktopApi?.onFederationPairingEvent) return;
    return desktopApi.onFederationPairingEvent((event: FederationPairingEvent) => {
      if (event.kind === "snapshot") {
        setSession(event.session);
        if (event.fullInvite !== undefined) setFullInvite(event.fullInvite);
        return;
      }
      setSession(event.session);
      if (event.kind === "enrolled") {
        setStep("connected");
        void settings.refresh();
      }
    });
  }, [desktopApi, settings]);

  // Monotonic countdown ticker while code is open or claimed.
  useEffect(() => {
    if (!session || (session.state !== "open" && session.state !== "claimed")) {
      return;
    }
    const tick = () => {
      const elapsed = performance.now() - monotonicBaseRef.current.monoMs;
      const estimatedNow = monotonicBaseRef.current.wallMs + elapsed;
      const nextRemaining = Math.max(0, session.expiresAt - estimatedNow);
      const announcement = countdownAnnouncementMilestone(
        prevRemainingRef.current,
        nextRemaining,
      );
      if (announcement) {
        setCountdownAnnouncement(announcement);
      }
      prevRemainingRef.current = nextRemaining;
      setRemainingMs(nextRemaining);
      if (session.state === "claimed" && session.claimedBy) {
        setClaimedElapsedMs(Math.max(0, estimatedNow - session.claimedBy.at));
      }
    };
    tick();
    const interval = window.setInterval(tick, 500);
    return () => window.clearInterval(interval);
  }, [session]);

  // Step focus targets per spec Section 9.
  useEffect(() => {
    if (step === "code" && session?.state === "open") {
      copyCodeBtnRef.current?.focus();
    } else if (step === "connected") {
      doneBtnRef.current?.focus();
    }
  }, [step, session?.id, session?.state]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    };
  }, []);

  const handleCopy = async (key: string, value: string) => {
    try {
      await copyText(value, desktopApi);
      setCopiedKey(key);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => setCopiedKey(undefined), 1_500);
    } catch {
      setCodeError("Couldn't copy to clipboard.");
    }
  };

  const handleStartPairing = async () => {
    if (starting) return;
    startedCodeStepRef.current = true;
    setStarting(true);
    setRouteError(undefined);
    let wroteConfig = false;
    let reachedCodeStep = false;
    try {
      const nextMode =
        currentMode === "client" || currentMode === "dual" ? "dual" : "gateway";
      const nextListenHost = routeChoice === "direct" ? "0.0.0.0" : "127.0.0.1";
      const saved = await settings.writeConfig({
        federation: {
          mode: nextMode,
          listenHost: nextListenHost,
        },
      });
      if (!saved) {
        setRouteError({
          message: settings.error || "Couldn't save federation settings.",
        });
        return;
      }
      wroteConfig = true;

      // Wait up to 10 s for the gateway listener to come up.
      const deadline = Date.now() + LISTENER_WAIT_TIMEOUT_MS;
      let listenerReady = false;
      let listenerError: string | undefined;
      while (Date.now() < deadline) {
        const res = await desktopApi?.readFederationHealth?.({}).catch(() => undefined);
        if (res?.health.listenUrl) {
          listenerReady = true;
          break;
        }
        if (res?.health.unavailableReason) {
          listenerError = res.health.unavailableReason;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, LISTENER_POLL_MS));
      }

      if (!listenerReady) {
        const portInUse =
          listenerError && /already in use|eaddrinuse/i.test(listenerError);
        const baseMsg = portInUse
          ? `PwrAgent couldn't listen on port ${listenPort}: another app is using it. Change Listen port in Configuration, then try again.`
          : "Federation didn't start listening within 10 seconds. Check Federation → Connection.";
        setRouteError({
          message: `${baseMsg} Federation is now on as a gateway; turn it off in Configuration if you don't need it.`,
        });
        return;
      }

      if (routeChoice === "serve") {
        const serveRes = await desktopApi?.configureFederationTailscale?.({
          action: "serve-on",
          listenPort,
        });
        if (!serveRes || serveRes.error) {
          const reason =
            serveRes?.error || "Tailscale Serve couldn't be configured.";
          setRouteError({
            message: `${reason} Federation is now on as a gateway; turn it off in Configuration if you don't need it.`,
            offerDirectFallback: true,
          });
          return;
        }
        setTailscaleStatus(serveRes.status);
        setAdvertisedPreview(serveRes.advertisedEndpointsPreview);
      } else {
        const tsRes = await desktopApi
          ?.readFederationTailscaleStatus?.({})
          .catch(() => undefined);
        if (tsRes) {
          setTailscaleStatus(tsRes.status);
          setAdvertisedPreview(tsRes.advertisedEndpointsPreview);
        }
      }

      startedCodeStepRef.current = true;
      await startFreshCode(permissionRole);
      reachedCodeStep = true;
      setStep("code");
    } catch (err) {
      const msg = stripIpcPrefix(err, "Couldn't start pairing.");
      setRouteError({
        message: wroteConfig
          ? `${msg} Federation is now on as a gateway; turn it off in Configuration if you don't need it.`
          : msg,
        offerDirectFallback: routeChoice === "serve",
      });
    } finally {
      if (!reachedCodeStep) {
        startedCodeStepRef.current = false;
      }
      setStarting(false);
    }
  };

  const handleChangeRoleOnCodeStep = async (nextRole: FederationPeerRole) => {
    setPermissionRole(nextRole);
    if (!desktopApi?.updateFederationPairing || session?.state !== "open") return;
    setRoleUpdating(true);
    setCodeError(undefined);
    try {
      const updated = await desktopApi.updateFederationPairing({
        permissionRole: nextRole,
      });
      setSession(updated.session);
      setFullInvite(updated.fullInvite);
    } catch (err) {
      setCodeError(stripIpcPrefix(err, "Couldn't update access."));
    } finally {
      setRoleUpdating(false);
    }
  };

  const handleStopPairing = async () => {
    try {
      await desktopApi?.cancelFederationPairing?.({});
    } catch {
      // Close dialog regardless.
    }
    onClose();
  };

  const effectiveListenHost =
    step === "route"
      ? listenHost
      : routeChoice === "direct" && currentMode === "disabled"
        ? "0.0.0.0"
        : settings.snapshot?.federation.listenHost.value ?? listenHost;

  const addresses = useMemo(
    () =>
      buildHostPairAddresses({
        tailscaleStatus,
        listenHost: effectiveListenHost,
        listenPort,
        advertisedEndpointsPreview: advertisedPreview,
        routeProbes,
        cloudflarePublicUrl: cloudflareAccessUrl,
      }),
    [
      tailscaleStatus,
      effectiveListenHost,
      listenPort,
      advertisedPreview,
      routeProbes,
      cloudflareAccessUrl,
    ],
  );

  const primaryAddress = addresses[0]?.address;
  const pairingUri = useMemo(() => {
    if (!session || session.state !== "open" || !primaryAddress) {
      return undefined;
    }
    return buildFederationPairingUri({
      host: primaryAddress,
      code: session.code || session.formattedCode,
    });
  }, [session, primaryAddress]);

  const remoteConfirmationNote = useMemo(() => {
    const wrongServer = routeProbes.find(
      (probe) => probe.remoteConfirmation?.status === "wrong-server",
    )?.remoteConfirmation;
    if (wrongServer) {
      return `Something answered when ${wrongServer.peerLabel} checked this route, but not this PwrAgent.`;
    }
    const confirmed = routeProbes.find(
      (probe) => probe.remoteConfirmation?.status === "verified",
    )?.remoteConfirmation;
    if (confirmed) {
      const time = formatCheckTime(confirmed.checkedAt);
      return `Confirmed remotely from ${confirmed.peerLabel}${time ? ` at ${time}` : ""}.`;
    }
    const failed = routeProbes.find(
      (probe) => probe.remoteConfirmation?.status === "not-answering",
    )?.remoteConfirmation;
    if (failed) {
      return `${failed.peerLabel} couldn't reach this route from off-host — a firewall may be blocking other computers.`;
    }
    return undefined;
  }, [routeProbes]);

  const railSteps = useMemo(
    () =>
      buildHostRailSteps({
        step,
        skippedRouteStep,
        routeChoice,
      }),
    [step, skippedRouteStep, routeChoice],
  );

  const step1FooterHint =
    currentMode === "client"
      ? `Keeps your connection to ${currentGatewayLabel || "its gateway"} and turns on dual mode.`
      : routeChoice === "serve"
        ? "Turns on Federation as a gateway and sets up Tailscale Serve."
        : `Turns on Federation as a gateway on 0.0.0.0:${listenPort}.`;

  let footer: React.ReactNode;
  if (step === "route") {
    footer = (
      <>
        <GuidedFooterHint>{step1FooterHint}</GuidedFooterHint>
        <GuidedFooterSpacer />
        <button
          type="button"
          className="guided-setup__btn guided-setup__btn--ghost"
          disabled={starting}
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          type="button"
          className="guided-setup__btn guided-setup__btn--primary"
          aria-busy={starting || undefined}
          disabled={starting}
          onClick={() => void handleStartPairing()}
        >
          {starting ? "Starting…" : "Start pairing"}
        </button>
      </>
    );
  } else if (step === "code") {
    footer = (
      <>
        <button
          type="button"
          className="pair-link"
          aria-expanded={fallbackOpen}
          onClick={() => setFallbackOpen((open) => !open)}
        >
          Use a full invite instead
        </button>
        <GuidedFooterSpacer />
        <button
          type="button"
          className="guided-setup__btn guided-setup__btn--ghost"
          onClick={() => void handleStopPairing()}
        >
          Stop pairing
        </button>
      </>
    );
  } else {
    footer = (
      <>
        <GuidedFooterSpacer />
        <button
          type="button"
          className="guided-setup__btn guided-setup__btn--ghost"
          onClick={() => {
            setQrOpen(false);
            setFallbackOpen(false);
            setStep("code");
            void startFreshCode("contained");
          }}
        >
          Pair another computer
        </button>
        <button
          ref={doneBtnRef}
          type="button"
          className="guided-setup__btn guided-setup__btn--primary"
          onClick={() => {
            onClose();
            onFocusPairingSection?.();
          }}
        >
          Done
        </button>
      </>
    );
  }

  return (
    <GuidedSetupFrame
      title="Pair a computer"
      crumb="Federation — Pair a computer"
      steps={railSteps}
      currentIndex={hostStepIndex(step)}
      busy={starting}
      onClose={onClose}
      footer={footer}
      stepKey={step}
    >
      {step === "route" ? (
        <HostRouteStep
          mode={currentMode}
          currentGatewayLabel={currentGatewayLabel}
          listenPort={listenPort}
          tailscaleStatus={tailscaleStatus}
          routeChoice={routeChoice}
          onSelectRoute={(choice) => {
            setRouteChoice(choice);
            setRouteError(undefined);
          }}
          permissionRole={permissionRole}
          onChangeRole={setPermissionRole}
          error={routeError}
          onUseDirectInstead={() => {
            setRouteChoice("direct");
            setRouteError(undefined);
          }}
        />
      ) : null}

      {step === "code" ? (
        <HostCodeStep
          session={session}
          remainingMs={remainingMs}
          claimedElapsedMs={claimedElapsedMs}
          countdownAnnouncement={countdownAnnouncement}
          tailscaleStatus={tailscaleStatus}
          addresses={addresses}
          checkedAtText={formatCheckTime(checkedAt)}
          remoteConfirmationNote={remoteConfirmationNote}
          pairingUri={pairingUri}
          qrOpen={qrOpen}
          onToggleQr={() => setQrOpen((open) => !open)}
          copiedKey={copiedKey}
          onCopy={(key, value) => void handleCopy(key, value)}
          onNewCode={() => void startFreshCode(permissionRole)}
          permissionRole={permissionRole}
          onChangeRole={(role) => void handleChangeRoleOnCodeStep(role)}
          roleUpdating={roleUpdating}
          fallbackOpen={fallbackOpen}
          fullInvite={fullInvite}
          copyCodeBtnRef={copyCodeBtnRef}
          error={codeError}
        />
      ) : null}

      {step === "connected" && session ? (
        <HostConnectedStep session={session} />
      ) : null}
    </GuidedSetupFrame>
  );
}
