import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FederationEndpointStatus,
  FederationPairCandidate,
  FederationPairClaimProgressEvent,
  FederationPairingDeepLinkPayload,
  FederationPeerRole,
  FederationTailscaleAppVariant,
  FederationTailscaleDeviceState,
  FederationTailscaleDiagnosticCode,
} from "@pwragent/shared/contracts/federation";
import {
  formatPairingCode,
  normalizePairingCode,
} from "@pwragent/shared/federation-pairing";
import type { DesktopApi } from "../../../lib/desktop-api";
import type { DesktopSettingsState } from "../useDesktopSettings";
import {
  autoSelectJoinCandidate,
  buildJoinRailSteps,
  describeFailedEndpoints,
  joinStepIndex,
  mapJoinClaimError,
  type FederationPairJoinStep,
  type JoinClaimErrorView,
} from "./federation-pair-flow";
import {
  JoinConnectedStep,
  JoinConnectingStep,
  JoinInputStep,
  JoinPairedNotConnectedStep,
} from "./FederationPairSteps";
import {
  GuidedFooterHint,
  GuidedFooterSpacer,
  GuidedSetupFrame,
} from "./GuidedSetupFrame";

function stripIpcPrefix(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return (
    error.message.replace(
      /^Error invoking remote method '[^']*': (?:Error: )?/,
      "",
    ) || fallback
  );
}

const FALLBACK_CONNECT_WAIT_MS = 10_000;
const FALLBACK_CONNECT_POLL_MS = 250;

export function FederationPairJoinFlow(props: {
  settings: DesktopSettingsState;
  desktopApi?: DesktopApi;
  initialPrefill?: FederationPairingDeepLinkPayload;
  onClose: () => void;
  onFocusFederationSection?: (section: "connect" | "connection") => void;
  fallbackConnectWaitMs?: number;
  fallbackConnectPollMs?: number;
}) {
  const { settings, desktopApi, initialPrefill, onClose, onFocusFederationSection } = props;
  const currentMode = settings.snapshot?.federation.mode.value ?? "disabled";
  const initialPrefillHost = initialPrefill?.host.trim() ?? "";
  const initialPrefillCode = initialPrefill?.code
    ? formatPairingCode(initialPrefill.code)
    : "";
  const hasInitialPrefill = Boolean(initialPrefillHost && initialPrefillCode);

  const [step, setStep] = useState<FederationPairJoinStep>("input");
  const [loadingCandidates, setLoadingCandidates] = useState(true);
  const [candidates, setCandidates] = useState<FederationPairCandidate[]>([]);
  const [offlineCount, setOfflineCount] = useState(0);
  const [tailnetName, setTailnetName] = useState<string>();
  const [unavailable, setUnavailable] = useState<{
    deviceState: FederationTailscaleDeviceState;
    diagnosticCode?: FederationTailscaleDiagnosticCode;
    appVariant?: FederationTailscaleAppVariant;
  }>();

  const [selectedCandidateId, setSelectedCandidateId] = useState<
    string | "manual" | undefined
  >(hasInitialPrefill ? "manual" : undefined);
  const [manualAddress, setManualAddress] = useState(initialPrefillHost);
  const [codeValue, setCodeValue] = useState(initialPrefillCode);
  const [prefilledFromLink, setPrefilledFromLink] = useState(hasInitialPrefill);
  const [ambiguousCharWarning, setAmbiguousCharWarning] = useState(false);
  const [fallbackOpen, setFallbackOpen] = useState(false);
  const [fullInviteText, setFullInviteText] = useState("");
  const [error, setError] = useState<JoinClaimErrorView>();
  const [currentGatewayLabel, setCurrentGatewayLabel] = useState<string>();
  const [importingInvite, setImportingInvite] = useState(false);

  const [connectingStage, setConnectingStage] = useState<
    "finding" | "found" | "code-accepted" | "connecting"
  >("finding");
  const [foundHostDisplay, setFoundHostDisplay] = useState<string>();
  const [connectedResult, setConnectedResult] = useState<{
    gatewayLabel: string;
    permissionRole?: FederationPeerRole;
    endpoint?: string;
    endpointStatuses?: FederationEndpointStatus[];
    helloReachedHost: boolean;
    fullInvite?: "pending" | "enrolled";
  }>();

  const activeClaimIdRef = useRef<string | undefined>(undefined);
  const prefillActiveRef = useRef<boolean>(hasInitialPrefill);
  const prefillHostRef = useRef<string>(initialPrefillHost);
  const selectedCandidateIdRef = useRef<string | "manual" | undefined>(
    hasInitialPrefill ? "manual" : undefined,
  );
  const loadSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const pendingFocusRafRef = useRef<number | undefined>(undefined);
  const deviceListRef = useRef<HTMLDivElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const codeInputRef = useRef<HTMLInputElement>(null);
  const fallbackTextareaRef = useRef<HTMLTextAreaElement>(null);
  const connectBtnRef = useRef<HTMLButtonElement>(null);
  const doneBtnRef = useRef<HTMLButtonElement>(null);

  const cancelPendingFocus = useCallback(() => {
    if (pendingFocusRafRef.current !== undefined) {
      cancelAnimationFrame(pendingFocusRafRef.current);
      pendingFocusRafRef.current = undefined;
    }
  }, []);

  const scheduleFocus = useCallback(
    (fn: () => void) => {
      cancelPendingFocus();
      pendingFocusRafRef.current = requestAnimationFrame(() => {
        pendingFocusRafRef.current = undefined;
        if (mountedRef.current) {
          fn();
        }
      });
    },
    [cancelPendingFocus],
  );

  const selectCandidate = useCallback((next: string | "manual" | undefined) => {
    selectedCandidateIdRef.current = next;
    setSelectedCandidateId(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelPendingFocus();
    };
  }, [cancelPendingFocus]);

  const loadCandidates = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    cancelPendingFocus();
    if (!desktopApi?.listFederationPairCandidates) {
      setLoadingCandidates(false);
      setUnavailable({ deviceState: "not-installed" });
      if (prefillActiveRef.current) {
        scheduleFocus(() => connectBtnRef.current?.focus());
      }
      return;
    }
    setLoadingCandidates(true);
    try {
      const response = await desktopApi.listFederationPairCandidates({});
      if (!mountedRef.current || seq !== loadSeqRef.current) {
        return;
      }
      setCandidates(response.candidates);
      setOfflineCount(response.offlineCount);
      setTailnetName(response.tailnetName);
      setUnavailable(response.unavailable);
      if (prefillActiveRef.current) {
        prefillActiveRef.current = false;
        const prefillLower = prefillHostRef.current.toLowerCase();
        const matching = !response.unavailable
          ? response.candidates.find(
              (c) =>
                c.hostName.toLowerCase() === prefillLower
                || c.dnsName?.toLowerCase() === prefillLower
                || c.ipv4?.toLowerCase() === prefillLower,
            )
          : undefined;
        selectCandidate(matching ? matching.id : "manual");
        scheduleFocus(() => connectBtnRef.current?.focus());
        return;
      }
      if (!response.unavailable) {
        const autoSelected = autoSelectJoinCandidate(response.candidates);
        const prev = selectedCandidateIdRef.current;
        const preservedUserSelection =
          prev === "manual"
          || Boolean(prev && response.candidates.some((c) => c.id === prev));
        if (!preservedUserSelection) {
          selectCandidate(autoSelected);
          if (autoSelected) {
            scheduleFocus(() => codeInputRef.current?.focus());
          } else {
            scheduleFocus(() => {
              const firstRadio = deviceListRef.current?.querySelector<HTMLButtonElement>(
                '[role="radio"]',
              );
              firstRadio?.focus();
            });
          }
        }
      } else {
        scheduleFocus(() => addressInputRef.current?.focus());
      }
    } catch {
      if (!mountedRef.current || seq !== loadSeqRef.current) {
        return;
      }
      setUnavailable({ deviceState: "unknown" });
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoadingCandidates(false);
      }
    }
  }, [cancelPendingFocus, desktopApi, scheduleFocus, selectCandidate]);

  useEffect(() => {
    void loadCandidates();
    void desktopApi
      ?.readFederationHealth?.({})
      .then((res) => {
        const gwId = res?.health.clientEnrollment?.gatewayInstanceId;
        if (gwId) {
          const peer = res.health.peers.find((p) => p.id === gwId);
          setCurrentGatewayLabel(peer?.label || gwId);
        }
      })
      .catch(() => undefined);
  }, [desktopApi, loadCandidates]);

  useEffect(() => {
    if (!desktopApi?.onFederationPairClaimProgress) return;
    return desktopApi.onFederationPairClaimProgress(
      (event: FederationPairClaimProgressEvent) => {
        if (event.claimId !== activeClaimIdRef.current) return;
        setConnectingStage(event.stage);
        if (event.hostDisplay) {
          setFoundHostDisplay(event.hostDisplay);
        }
      },
    );
  }, [desktopApi]);

  useEffect(() => {
    if (step === "connected" || step === "paired-not-connected") {
      doneBtnRef.current?.focus();
    }
  }, [step]);

  const selectedCandidate = useMemo(
    () =>
      selectedCandidateId && selectedCandidateId !== "manual"
        ? candidates.find((c) => c.id === selectedCandidateId)
        : undefined,
    [candidates, selectedCandidateId],
  );

  const usingManualAddress = Boolean(unavailable) || selectedCandidateId === "manual";
  const hostLabel = usingManualAddress
    ? manualAddress.trim()
    : selectedCandidate?.hostName ?? "";

  const normalizedCode = useMemo(
    () => normalizePairingCode(codeValue),
    [codeValue],
  );
  const codeReady =
    normalizedCode.kind === "code" && normalizedCode.complete;
  const usingFallbackInvite = fallbackOpen && fullInviteText.trim().length > 0;

  const focusComputerField = () => {
    if (usingManualAddress) {
      addressInputRef.current?.focus();
    } else {
      const firstRadio = deviceListRef.current?.querySelector<HTMLButtonElement>(
        '[role="radio"]',
      );
      firstRadio?.focus();
    }
  };

  const handleImportFallbackInvite = async () => {
    if (!desktopApi?.importFederationInvite || importingInvite) return;
    const claimId = `invite-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    activeClaimIdRef.current = claimId;
    setImportingInvite(true);
    setError(undefined);
    try {
      const res = await desktopApi.importFederationInvite({
        invite: fullInviteText.trim(),
      });
      if (activeClaimIdRef.current !== claimId) return;

      setConnectingStage("connecting");
      setFoundHostDisplay(res.gatewayUrl);
      setStep("connecting");

      const waitMs = props.fallbackConnectWaitMs ?? FALLBACK_CONNECT_WAIT_MS;
      const pollMs = props.fallbackConnectPollMs ?? FALLBACK_CONNECT_POLL_MS;
      const deadline = Date.now() + waitMs;
      let resolvedGatewayLabel = res.gatewayInstanceId;
      let resolvedPermissionRole: FederationPeerRole | undefined;
      let activeEndpoint: string | undefined;
      let enrolled = false;
      let lastEndpointStatuses: FederationEndpointStatus[] | undefined;

      while (activeClaimIdRef.current === claimId) {
        const healthRes = await desktopApi.readFederationHealth?.({}).catch(() => undefined);
        const health = healthRes?.health;
        // Import pins a gateway locally. Only redemption enrolls this client.
        // A previous gateway may still be active while the runtime switches.
        const enrollment = health?.clientEnrollment;
        if (health && enrollment?.gatewayInstanceId === res.gatewayInstanceId) {
          enrolled = enrollment.pendingInvite === false;
          lastEndpointStatuses = health.gatewayEndpoints;
          const gatewayPeer = health.peers.find(
            (peer) => peer.id === res.gatewayInstanceId,
          );
          if (gatewayPeer?.label) {
            resolvedGatewayLabel = gatewayPeer.label;
          }
          if (health.memberContainment?.gatewayAssignedRole) {
            resolvedPermissionRole = health.memberContainment.gatewayAssignedRole;
          } else if (gatewayPeer?.permissionRole) {
            resolvedPermissionRole = gatewayPeer.permissionRole;
          }
          const active = health.gatewayEndpoints?.find(
            (entry) => entry.state === "active",
          );
          if (enrolled && active && gatewayPeer?.status === "connected") {
            activeEndpoint = active.url;
            break;
          }
        }
        if (Date.now() >= deadline) break;
        await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
      }

      if (activeClaimIdRef.current !== claimId) return;
      await settings.refresh();
      if (activeClaimIdRef.current !== claimId) return;

      setConnectedResult({
        gatewayLabel: resolvedGatewayLabel,
        permissionRole: resolvedPermissionRole,
        endpoint: activeEndpoint ?? res.gatewayUrl,
        endpointStatuses: lastEndpointStatuses,
        helloReachedHost: false,
        fullInvite: enrolled ? "enrolled" : "pending",
      });
      setStep(activeEndpoint ? "connected" : "paired-not-connected");
    } catch (err) {
      if (activeClaimIdRef.current !== claimId) return;
      setStep("input");
      setError({
        field: "fallback",
        tone: "err",
        message: stripIpcPrefix(err, "Couldn't import that invite."),
        focusTarget: "fallback",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: true,
      });
      requestAnimationFrame(() => fallbackTextareaRef.current?.focus());
    } finally {
      setImportingInvite(false);
    }
  };

  const handleSubmit = async () => {
    if (usingFallbackInvite) {
      await handleImportFallbackInvite();
      return;
    }

    setError(undefined);
    setAmbiguousCharWarning(false);

    if (!hostLabel) {
      setError({
        field: "computer",
        tone: "err",
        message: "Choose the computer that's showing the code, or type its address.",
        focusTarget: "computer",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      });
      focusComputerField();
      return;
    }

    if (!codeReady) {
      setError({
        field: "code",
        tone: "err",
        message: "Enter the 8-character code shown on the other computer.",
        focusTarget: "code",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      });
      codeInputRef.current?.focus();
      return;
    }

    if (!desktopApi?.claimFederationPairing) {
      setError({
        field: "footer",
        tone: "err",
        message: "Pairing codes are not available in this build.",
        focusTarget: "connect",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      });
      return;
    }

    const claimId = `claim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    activeClaimIdRef.current = claimId;
    setConnectingStage("finding");
    setFoundHostDisplay(undefined);
    setStep("connecting");

    const target =
      selectedCandidate && !usingManualAddress
        ? { candidateId: selectedCandidate.id, hostName: selectedCandidate.hostName }
        : { address: manualAddress.trim() };

    try {
      const response = await desktopApi.claimFederationPairing({
        target,
        code: codeValue,
        claimId,
      });
      if (activeClaimIdRef.current !== claimId) return;

      if (!response.ok) {
        const mapped = mapJoinClaimError({
          errorCode: response.errorCode,
          hostName: response.hostDisplay || hostLabel,
          attemptsLeft: response.attemptsLeft,
          triedUrls: response.triedUrls,
          reason: response.reason,
        });
        setStep("input");
        setError(mapped);
        if (mapped.openFallback) {
          setFallbackOpen(true);
        }
        if (mapped.clearCode) {
          setCodeValue("");
        }
        requestAnimationFrame(() => {
          if (mapped.focusTarget === "computer") {
            focusComputerField();
          } else if (mapped.focusTarget === "code") {
            codeInputRef.current?.focus();
            if (mapped.keepAndSelectCode) {
              codeInputRef.current?.select();
            }
          } else if (mapped.focusTarget === "fallback") {
            fallbackTextareaRef.current?.focus();
          }
        });
        return;
      }

      await settings.refresh();
      setConnectedResult({
        gatewayLabel: response.gatewayLabel,
        permissionRole: response.permissionRole,
        endpoint: response.endpoint,
        endpointStatuses: response.endpointStatuses,
        helloReachedHost: response.helloReachedHost,
      });
      setStep(
        response.result === "connected" ? "connected" : "paired-not-connected",
      );
    } catch (err) {
      if (activeClaimIdRef.current !== claimId) return;
      setStep("input");
      setError({
        field: "footer",
        tone: "err",
        message: stripIpcPrefix(err, "Couldn't complete pairing."),
        focusTarget: "connect",
        keepAndSelectCode: false,
        clearCode: false,
        openFallback: false,
      });
    }
  };

  const railSteps = useMemo(
    () =>
      buildJoinRailSteps({
        step,
        hostLabel,
        viaFullInvite: usingFallbackInvite,
        formattedCode:
          normalizedCode.kind === "code" ? normalizedCode.formatted : codeValue,
      }),
    [step, hostLabel, normalizedCode, codeValue, usingFallbackInvite],
  );

  let footerHint: string;
  if (usingFallbackInvite) {
    footerHint = "Imports the full one-time invite and connects.";
  } else if (!hostLabel || !codeReady) {
    footerHint = "Choose a computer and enter the 8-character code.";
  } else if (currentGatewayLabel) {
    footerHint = `This replaces this computer's connection to ${currentGatewayLabel}.`;
  } else if (currentMode === "gateway" || currentMode === "dual") {
    footerHint = `This computer keeps accepting peers and also connects to ${hostLabel} (dual).`;
  } else {
    footerHint = `This computer becomes a client of ${hostLabel}.`;
  }

  const failed = describeFailedEndpoints(connectedResult?.endpointStatuses);
  const accessRefused = connectedResult?.fullInvite === "pending" && failed.some(row =>
    row.url.startsWith("wss://") && /\b401\b/.test(row.detail));
  let footer: React.ReactNode;
  if (step === "input") {
    footer = (
      <>
        <button
          type="button"
          className="pair-link"
          aria-expanded={fallbackOpen}
          onClick={() => {
            setFallbackOpen((open) => !open);
          }}
        >
          Paste a full invite instead
        </button>
        <GuidedFooterSpacer />
        <GuidedFooterHint>{footerHint}</GuidedFooterHint>
        <button
          type="button"
          className="guided-setup__btn guided-setup__btn--ghost"
          onClick={onClose}
        >
          Cancel
        </button>
        <button
          ref={connectBtnRef}
          type="button"
          className="guided-setup__btn guided-setup__btn--primary"
          aria-busy={importingInvite || undefined}
          onClick={() => void handleSubmit()}
        >
          {usingFallbackInvite ? "Import invite" : "Connect"}
        </button>
      </>
    );
  } else if (step === "connecting") {
    footer = (
      <>
        <GuidedFooterSpacer />
        <button
          type="button"
          className="guided-setup__btn guided-setup__btn--ghost"
          onClick={() => {
            activeClaimIdRef.current = undefined;
            onClose();
          }}
        >
          Cancel
        </button>
      </>
    );
  } else if (step === "connected") {
    footer = (
      <>
        <GuidedFooterSpacer />
        <button
          ref={doneBtnRef}
          type="button"
          className="guided-setup__btn guided-setup__btn--primary"
          onClick={onClose}
        >
          Done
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
            onClose();
            onFocusFederationSection?.(accessRefused ? "connect" : "connection");
          }}
        >
          {accessRefused ? "Open PwrAgent Connect" : "Open Connection"}
        </button>
        <button
          ref={doneBtnRef}
          type="button"
          className="guided-setup__btn guided-setup__btn--primary"
          onClick={onClose}
        >
          Done
        </button>
      </>
    );
  }

  return (
    <GuidedSetupFrame
      title="Connect to another computer"
      stableHeight
      crumb="Federation — Enter a pairing code"
      steps={railSteps}
      currentIndex={joinStepIndex(step)}
      onClose={() => {
        activeClaimIdRef.current = undefined;
        onClose();
      }}
      footer={footer}
      stepKey={step}
    >
      {step === "input" ? (
        <JoinInputStep
          loadingCandidates={loadingCandidates}
          candidates={candidates}
          offlineCount={offlineCount}
          tailnetName={tailnetName}
          unavailable={unavailable}
          selectedCandidateId={selectedCandidateId}
          onSelectCandidate={(id) => {
            prefillActiveRef.current = false;
            cancelPendingFocus();
            selectCandidate(id);
            setError((prev) => (prev?.field === "computer" ? undefined : prev));
            if (id === "manual") {
              scheduleFocus(() => addressInputRef.current?.focus());
            }
          }}
          onRefreshCandidates={() => void loadCandidates()}
          manualAddress={manualAddress}
          onChangeManualAddress={(value) => {
            prefillActiveRef.current = false;
            cancelPendingFocus();
            setManualAddress(value);
            setError((prev) => (prev?.field === "computer" ? undefined : prev));
          }}
          codeValue={codeValue}
          onChangeCode={(value, hadAmbiguous) => {
            setCodeValue(value);
            setAmbiguousCharWarning(hadAmbiguous);
            setError((prev) => (prev?.field === "code" ? undefined : prev));
          }}
          onPasteFullInvite={(invite) => {
            setCodeValue("");
            setAmbiguousCharWarning(false);
            setFallbackOpen(true);
            setFullInviteText(invite);
            setError(undefined);
            requestAnimationFrame(() => fallbackTextareaRef.current?.focus());
          }}
          onPastePairingUri={({ host, code }) => {
            prefillActiveRef.current = true;
            prefillHostRef.current = host;
            selectCandidate("manual");
            setManualAddress(host);
            setCodeValue(formatPairingCode(code));
            setPrefilledFromLink(true);
            setAmbiguousCharWarning(false);
            setError(undefined);
            requestAnimationFrame(() => connectBtnRef.current?.focus());
          }}
          prefilledFromLink={prefilledFromLink}
          onSubmit={() => void handleSubmit()}
          ambiguousCharWarning={ambiguousCharWarning}
          error={error}
          fallbackOpen={fallbackOpen}
          fullInviteText={fullInviteText}
          onChangeFullInviteText={setFullInviteText}
          deviceListRef={deviceListRef}
          addressInputRef={addressInputRef}
          codeInputRef={codeInputRef}
          fallbackTextareaRef={fallbackTextareaRef}
        />
      ) : null}

      {step === "connecting" ? (
        <JoinConnectingStep
          hostLabel={usingFallbackInvite ? foundHostDisplay ?? "gateway" : hostLabel}
          viaFullInvite={usingFallbackInvite}
          stage={connectingStage}
          foundHostDisplay={foundHostDisplay}
        />
      ) : null}

      {step === "connected" && connectedResult ? (
        <JoinConnectedStep
          gatewayLabel={connectedResult.gatewayLabel}
          permissionRole={connectedResult.permissionRole}
          endpoint={connectedResult.endpoint}
        />
      ) : null}

      {step === "paired-not-connected" && connectedResult ? (
        <JoinPairedNotConnectedStep
          gatewayLabel={connectedResult.gatewayLabel}
          foundHostDisplay={foundHostDisplay}
          failed={failed}
          accessRefused={accessRefused}
          helloReachedHost={connectedResult.helloReachedHost}
          fullInvite={connectedResult.fullInvite}
        />
      ) : null}
    </GuidedSetupFrame>
  );
}
