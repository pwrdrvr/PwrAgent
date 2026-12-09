import { useEffect, useId, useRef, useState } from "react";
import { Select } from "../../components/Select";
import { OutpostHostPolicy, OutpostHostPolicyRead, OutpostPolicyBadges } from "../../components/OutpostHostPolicy";
import { FederationCapabilities } from "./FederationCapabilities";
import { FederationTailscaleSection } from "./FederationTailscaleSection";
import {
  isLoopbackListenHost,
  tailscaleExampleDnsSuffix,
} from "./federation-tailscale-view";
import { formatCoarsePairingRemaining } from "./guided-setup/federation-pair-flow";
import { useGuidedSetupLauncher } from "./guided-setup/GuidedSetupLauncher";
import { CloudflareSetup } from "./CloudflareSetup";
import { FederationConnections } from "../federation-activity/FederationConnections";
import type { CelestialIconId } from "@pwragent/shared/contracts/celestial";
import type {
  DesktopFederationMode,
  DesktopSettingsSecretName,
  DesktopSettingsSecretState,
  DesktopSettingsConfigPatch,
  DesktopSettingsSnapshot,
} from "@pwragent/shared/contracts/settings";
import type {
  FederationConnectionState,
  FederationCapability,
  FederationDiagnosticEvent,
  FederationEndpointStatus,
  FederationHealthStatus,
  FederationInstanceRole,
  FederationMemberContainment,
  FederationPairingEvent,
  FederationPairingSessionSnapshot,
  FederationPeerRole,
  FederationPinDisposition,
  FederationPinImpactScope,
  FederationTailscaleStatus,
  FederationTransferStats,
  ReadFederationPinImpactResponse,
} from "@pwragent/shared/contracts/federation";
import { CELESTIAL_ICON_IDS, isCelestialIconId } from "@pwragent/shared/contracts/celestial";
import {
  federationAssignedRoleMismatch,
  formatFederationPeerDisplayLabel,
  isFederationGatewayEndpointUrl,
  OUTPOST_HOST_POLICY_CAPABILITY,
} from "@pwragent/shared/contracts/federation";
import { CelestialIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { copyText } from "../../lib/copy-text";
import { formatByteCount } from "../../lib/format-bytes";
import { formatRunningDurationMs } from "../../lib/format-duration";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import {
  SettingsField,
  SettingsPanelHead,
  SettingsSection,
  SettingsSectionStack,
} from "./SettingsLayout";
import { FederationShortNameField } from "./FederationShortNameField";
import { FormSecretInput } from "./FormSecretInput";
import { SecretStatusLine, useSecretRemoveConfirm } from "./SecretStatusLine";
import { SettingsSwitch } from "./SettingsSwitch";
import { describeFormSecret } from "./secret-field-state";
import { useUnsavedSettingsChanges } from "./UnsavedSettingsChanges";
import { useSettingsDraft } from "./useSettingsDraft";

const DIAGNOSTIC_EVENT_LIMIT = 50;

type FederationSettingsProps = {
  desktopApi?: DesktopApi;
  onSettingsChanged: () => Promise<void>;
  onClearSecret: (secret: DesktopSettingsSecretName) => Promise<boolean>;
  onReplaceSecret: (
    secret: DesktopSettingsSecretName,
    value: string,
  ) => Promise<boolean>;
  onWriteConfig: (patch: DesktopSettingsConfigPatch) => Promise<boolean>;
  saving: boolean;
  snapshot: DesktopSettingsSnapshot;
  /** Section slug from the Settings nav (`FEDERATION_NAV_SECTIONS`). */
  focusSectionId?: string;
  onOpenInvites?: () => void;
};

export function FederationSettings(props: FederationSettingsProps) {
  const [health, setHealth] = useState<FederationHealthStatus>();
  const [diagnosticEvents, setDiagnosticEvents] = useState<
    FederationDiagnosticEvent[]
  >([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const healthRead = useRef({ sequence: 0, pending: false });
  const [actionError, setActionError] = useState<string>();
  const transferTooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const [tailscaleStatus, setTailscaleStatus] = useState<FederationTailscaleStatus>();
  const [advertisedEndpointsPreview, setAdvertisedEndpointsPreview] =
    useState<string[]>();
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [inviteRole, setInviteRole] = useState<"full" | "contained">("contained");
  const [generatedInvite, setGeneratedInvite] = useState("");
  const [generatedInviteExpiresAt, setGeneratedInviteExpiresAt] = useState<number>();
  const [inviteCopied, setInviteCopied] = useState(false);
  const inviteCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const [inviteToImport, setInviteToImport] = useState("");
  const [importNotice, setImportNotice] = useState<string>();
  const [pairingSession, setPairingSession] =
    useState<FederationPairingSessionSnapshot | null>(null);
  const [pairingNowMs, setPairingNowMs] = useState<number>(() => Date.now());
  const [fullInvitesOpen, setFullInvitesOpen] = useState<boolean>(
    () => props.focusSectionId === "invites",
  );
  const fullInvitesPanelId = useId();
  const launchGuidedSetup = useGuidedSetupLauncher();
  const [revokingPeerId, setRevokingPeerId] = useState<string>();
  const [settingRoleFor, setSettingRoleFor] = useState<string>();
  const [settingIconFor, setSettingIconFor] = useState<string>();
  const [confirmingForget, setConfirmingForget] = useState(false);
  // Save asks once more when the save would change this instance's own
  // containment, because peers may keep a contained declaration.
  const [confirmingContainment, setConfirmingContainment] = useState(false);
  const containmentNoteId = useId();
  const saveConfigurationRef = useRef<HTMLButtonElement>(null);
  const [forgetting, setForgetting] = useState(false);
  // The revoke the operator is currently confirming, plus what it would do
  // to their pinned threads. An absent `impact` means nothing is pinned
  // from that instance — the common case, which must not raise a
  // keep-or-forget question at all. Peer id and impact live in one state
  // value so a slow impact read can never attach to a different peer.
  const [revokeConfirm, setRevokeConfirm] = useState<{
    peerId: string;
    impact?: ReadFederationPinImpactResponse;
  }>();
  const [forgetPinImpact, setForgetPinImpact] =
    useState<ReadFederationPinImpactResponse>();
  const forgetImpactGenerationRef = useRef(0);
  const federation = props.snapshot.federation;
  const savedContained = federation.memberRole.value === "contained";
  // The pane's two explicit-save forms. Each field follows the saved value
  // until the operator edits it; a settings refresh (any write, from any
  // section or window) leaves an unsaved edit alone.
  const configuration = useSettingsDraft({
    mode: federation.mode.value,
    instanceLabel: federation.instanceLabel.value,
    compressionEnabled: federation.compressionEnabled.value,
    contained: savedContained,
    instanceNotes: federation.instanceNotes.value,
    listenHost: federation.listenHost.value,
    listenPort: String(federation.listenPort.value),
    publicUrl: federation.publicUrl.value,
    gatewayEndpointsText: federation.gatewayEndpoints.value.join("\n"),
    advertisedEndpointsText: federation.advertisedEndpoints.value.join("\n"),
  });
  const edgePolicy = useSettingsDraft({
    cloudflareEndpoint: federation.cloudflareEndpoint.value,
    cloudflareMtlsEnabled: federation.cloudflareMtlsEnabled.value,
    cloudflareAccessServiceAuthEnabled:
      federation.cloudflareAccessServiceAuthEnabled.value,
    cloudflareAccessOAuthEnabled: federation.cloudflareAccessOAuthEnabled.value,
    // Stored credentials never come back to the renderer, so these start
    // empty and anything typed is an edit.
    cloudflareClientCertificate: "",
    cloudflareClientPrivateKey: "",
    cloudflareAccessClientId: "",
    cloudflareAccessClientSecret: "",
  });
  const {
    mode,
    instanceLabel,
    compressionEnabled,
    contained,
    instanceNotes,
    listenHost,
    listenPort,
    publicUrl,
    gatewayEndpointsText,
    advertisedEndpointsText,
  } = configuration.values;
  // Only an operator's change writes `member_role`, so a value this build
  // reads as contained (`"trusted"`) is not rewritten by an unrelated save.
  const containmentChanged = contained !== savedContained;
  const confirmingContainmentChange = confirmingContainment && containmentChanged;
  const setMode = (value: DesktopFederationMode) =>
    configuration.set("mode", value);
  const setInstanceLabel = (value: string) =>
    configuration.set("instanceLabel", value);
  const setCompressionEnabled = (value: boolean) =>
    configuration.set("compressionEnabled", value);
  const setContained = (value: boolean) => {
    setConfirmingContainment(false);
    configuration.set("contained", value);
  };
  const setInstanceNotes = (value: string) =>
    configuration.set("instanceNotes", value);
  const setListenHost = (value: string) =>
    configuration.set("listenHost", value);
  const setListenPort = (value: string) =>
    configuration.set("listenPort", value);
  const setPublicUrl = (value: string) => configuration.set("publicUrl", value);
  const setGatewayEndpointsText = (value: string) =>
    configuration.set("gatewayEndpointsText", value);
  const setAdvertisedEndpointsText = (value: string) =>
    configuration.set("advertisedEndpointsText", value);
  const {
    cloudflareEndpoint,
    cloudflareMtlsEnabled,
    cloudflareAccessServiceAuthEnabled,
    cloudflareAccessOAuthEnabled,
    cloudflareClientCertificate,
    cloudflareClientPrivateKey,
    cloudflareAccessClientId,
    cloudflareAccessClientSecret,
  } = edgePolicy.values;
  const setCloudflareEndpoint = (value: string) =>
    edgePolicy.set("cloudflareEndpoint", value);
  const setCloudflareMtlsEnabled = (value: boolean) =>
    edgePolicy.set("cloudflareMtlsEnabled", value);
  const setCloudflareAccessServiceAuthEnabled = (value: boolean) =>
    edgePolicy.set("cloudflareAccessServiceAuthEnabled", value);
  const setCloudflareAccessOAuthEnabled = (value: boolean) =>
    edgePolicy.set("cloudflareAccessOAuthEnabled", value);
  const setCloudflareClientCertificate = (value: string) =>
    edgePolicy.set("cloudflareClientCertificate", value);
  const setCloudflareClientPrivateKey = (value: string) =>
    edgePolicy.set("cloudflareClientPrivateKey", value);
  const setCloudflareAccessClientId = (value: string) =>
    edgePolicy.set("cloudflareAccessClientId", value);
  const setCloudflareAccessClientSecret = (value: string) =>
    edgePolicy.set("cloudflareAccessClientSecret", value);
  // Clearing deletes four stored credentials at once, none of which can be
  // shown again, so it asks first like every secret's Remove.
  // It also turns the policy off, so it stays offered with nothing stored.
  const clearCredentials = useSecretRemoveConfirm(true);

  const loadHealth = async () => {
    const diagnosticsReader = props.desktopApi?.readFederationDiagnostics;
    const healthReader = props.desktopApi?.readFederationHealth;
    if (!diagnosticsReader && !healthReader) {
      setError("Federation diagnostics are unavailable.");
      return;
    }
    const read = healthRead.current;
    const sequence = ++read.sequence;
    read.pending = true;
    setLoading(true);
    setError(undefined);
    try {
      const response = diagnosticsReader
        ? await diagnosticsReader({ limit: DIAGNOSTIC_EVENT_LIMIT })
        : { health: (await healthReader?.({}))?.health, events: [] };
      if (read.sequence !== sequence) return;
      setHealth(response.health);
      setDiagnosticEvents(response.events);
    } catch (err) {
      if (read.sequence === sequence) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (read.sequence === sequence) {
        read.pending = false;
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    const read = healthRead.current;
    void loadHealth();
    const refreshInterval = window.setInterval(() => {
      if (!read.pending) void loadHealth();
    }, 2_000);
    return () => {
      window.clearInterval(refreshInterval);
      read.sequence += 1;
      read.pending = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.desktopApi]);

  useEffect(() => {
    return () => {
      if (inviteCopiedTimerRef.current) {
        clearTimeout(inviteCopiedTimerRef.current);
      }
    };
  }, []);

  const copyGeneratedInvite = async (
    value?: string,
    options?: { silent?: boolean },
  ) => {
    const invite = value ?? generatedInvite;
    if (!invite) return;
    try {
      await copyText(invite, props.desktopApi);
      setInviteCopied(true);
      if (inviteCopiedTimerRef.current) {
        clearTimeout(inviteCopiedTimerRef.current);
      }
      inviteCopiedTimerRef.current = setTimeout(
        () => setInviteCopied(false),
        1500,
      );
    } catch (err) {
      if (!options?.silent) {
        setActionError(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const focusModeField = () => {
    const field = document.getElementById("federation-mode-field");
    if (!field) return;
    field.scrollIntoView?.({ block: "center", behavior: "smooth" });
    const control = field.querySelector<HTMLElement>(
      "button, [role='combobox'], select, input",
    );
    control?.focus({ preventScroll: true });
  };

  // Gateway-side fields only matter when this instance listens; the
  // gateway endpoints only matter when it dials out. Disable (never hide)
  // the irrelevant ones so the form teaches the mode split instead of
  // accepting values that silently do nothing.
  const listensForPeers = mode === "gateway" || mode === "dual";
  const dialsGateway = mode === "client" || mode === "dual";

  const effectiveHealth: FederationHealthStatus =
    health ??
    ({
      enabled: props.snapshot.federation.mode.value !== "disabled",
      role: props.snapshot.federation.mode.value === "gateway" ||
        props.snapshot.federation.mode.value === "dual"
        ? props.snapshot.federation.mode.value
        : "client",
      status: props.snapshot.federation.mode.value === "disabled" ? "disabled" : "disconnected",
      listenUrl:
        props.snapshot.federation.mode.value === "disabled"
          ? undefined
          : `ws://${props.snapshot.federation.listenHost.value}:${props.snapshot.federation.listenPort.value}`,
      publicUrl: trimmedOrUndefined(props.snapshot.federation.publicUrl.value),
      gatewayEndpoints:
        props.snapshot.federation.mode.value === "client" ||
        props.snapshot.federation.mode.value === "dual"
          ? props.snapshot.federation.gatewayEndpoints.value.map((url) => ({
              url,
              state: "idle" as const,
            }))
          : undefined,
      peers: [],
    } satisfies FederationHealthStatus);
  const gatewayEndpointStatuses = effectiveHealth.gatewayEndpoints ?? [];
  const now = Date.now();
  // The switch holds this instance's own setting. Its gateway can contain
  // it as well (member-containment.ts), and only the gateway's operator can
  // lift that, so the switch and its confirmation say so.
  const gatewayContains =
    effectiveHealth.memberContainment?.gatewayAssignedRole === "contained";

  const changeCelestialIcon = (instanceId: string, value: string) => {
    // The empty value is the Auto option: it clears an operator override
    // back to auto-assignment. Anything else must be a known icon id.
    if (value !== "" && !isCelestialIconId(value)) return;
    if (!props.desktopApi?.setCelestialIcon) return;
    setActionError(undefined);
    setSettingIconFor(instanceId);
    props.desktopApi
      .setCelestialIcon({ instanceId, icon: value === "" ? null : value })
      .then(() => loadHealth())
      .catch((err: unknown) =>
        setActionError(err instanceof Error ? err.message : String(err)),
      )
      .finally(() => setSettingIconFor(undefined));
  };
  /**
   * Read how many pinned threads a teardown would affect. A missing API
   * (older preload) or a failed read resolves to undefined, which routes
   * the caller through the plain confirm — never a silent forget.
   */
  const readPinImpact = async (
    scope: FederationPinImpactScope,
  ): Promise<ReadFederationPinImpactResponse | undefined> => {
    if (!props.desktopApi?.readFederationPinImpact) return undefined;
    try {
      const impact = await props.desktopApi.readFederationPinImpact({ scope });
      return impact.pinnedThreadCount + impact.tombstonedThreadCount > 0
        ? impact
        : undefined;
    } catch {
      return undefined;
    }
  };

  const beginRevokePeer = (peerId: string) => {
    setActionError(undefined);
    setRevokeConfirm({ peerId });
    void readPinImpact({ kind: "peer", peerId }).then((impact) => {
      // Drop a late read whose confirm the operator already dismissed or
      // moved to another peer.
      setRevokeConfirm((current) =>
        current?.peerId === peerId ? { peerId, impact } : current,
      );
    });
  };

  const revokePeer = (
    peerId: string,
    pinDisposition: FederationPinDisposition,
  ) => {
    setActionError(undefined);
    setRevokingPeerId(peerId);
    props.desktopApi?.revokeFederationPeer?.({ peerId, pinDisposition })
      .then(() => {
        setRevokeConfirm(undefined);
        return loadHealth();
      })
      .catch((err: unknown) =>
        setActionError(err instanceof Error ? err.message : String(err)),
      )
      .finally(() => setRevokingPeerId(undefined));
  };

  const beginForgetGateway = () => {
    setActionError(undefined);
    setConfirmingForget(true);
    setForgetPinImpact(undefined);
    // Generation guard, the counterpart to the peer-id check on the revoke
    // side: a read from a confirm the operator already cancelled must not
    // paint its copy onto the next one.
    const generation = ++forgetImpactGenerationRef.current;
    void readPinImpact({ kind: "enrollment" }).then((impact) => {
      if (forgetImpactGenerationRef.current === generation) {
        setForgetPinImpact(impact);
      }
    });
  };

  const cancelForgetGateway = () => {
    forgetImpactGenerationRef.current += 1;
    setConfirmingForget(false);
    setForgetPinImpact(undefined);
  };

  const forgetGateway = (pinDisposition: FederationPinDisposition) => {
    setActionError(undefined);
    setForgetting(true);
    props.desktopApi?.resetFederationEnrollment?.({ pinDisposition })
      .then(async () => {
        setConfirmingForget(false);
        setForgetPinImpact(undefined);
        await props.onSettingsChanged();
        await loadHealth();
      })
      .catch((err: unknown) =>
        setActionError(err instanceof Error ? err.message : String(err)),
      )
      .finally(() => setForgetting(false));
  };

  const saveConfiguration = async (): Promise<boolean> => {
    setActionError(undefined);
    const gatewayEndpoints = parseGatewayEndpoints(gatewayEndpointsText);
    const advertisedEndpoints = parseGatewayEndpoints(advertisedEndpointsText);
    const invalidEndpoint = [
      ...gatewayEndpoints,
      ...advertisedEndpoints,
    ].find((endpoint) => !isFederationGatewayEndpointUrl(endpoint));
    if (invalidEndpoint) {
      setActionError(
        `Endpoint "${invalidEndpoint}" must be a ws://, wss://, or ssh:// URL with a valid hostname and no embedded password.`,
      );
      return false;
    }
    const written = await props.onWriteConfig({
      federation: {
        mode,
        compressionEnabled,
        ...(containmentChanged
          ? { memberRole: contained ? "contained" as const : "full" as const }
          : {}),
        instanceLabel,
        instanceNotes,
        listenHost,
        listenPort: Number.parseInt(listenPort, 10) || 0,
        publicUrl,
        gatewayEndpoints,
        advertisedEndpoints,
        cloudflareMtlsEnabled,
        cloudflareAccessServiceAuthEnabled,
        cloudflareAccessOAuthEnabled,
      },
    });
    // A silent false here is how "I set it to client" turns
    // into a disabled-mode surprise on the next launch.
    if (!written) {
      setActionError("Federation settings could not be saved to config.toml.");
      return false;
    }
    // What was typed and what was saved can differ ("047831", blank endpoint
    // lines), so show the saved values rather than keep the typed ones.
    setConfirmingContainment(false);
    configuration.discard();
    await props.onSettingsChanged();
    await loadHealth();
    return true;
  };

  const saveEdgePolicy = async (): Promise<boolean> => {
    setActionError(undefined);
    if (
      cloudflareEndpoint.trim()
      && !isFederationGatewayEndpointUrl(cloudflareEndpoint)
    ) {
      setActionError(
        "Cloudflare endpoint must be a wss:// URL matching one of the gateway endpoints.",
      );
      return false;
    }
    try {
      await saveCloudflareSettings({
        config: {
          cloudflareEndpoint: cloudflareEndpoint.trim(),
          cloudflareMtlsEnabled,
          cloudflareAccessServiceAuthEnabled,
          cloudflareAccessOAuthEnabled,
        },
        secrets: [
          [
            "federationCloudflareClientCertificate",
            cloudflareClientCertificate,
          ],
          [
            "federationCloudflareClientPrivateKey",
            cloudflareClientPrivateKey,
          ],
          ["federationCloudflareAccessClientId", cloudflareAccessClientId],
          [
            "federationCloudflareAccessClientSecret",
            cloudflareAccessClientSecret,
          ],
        ],
        onReplaceSecret: props.onReplaceSecret,
        onWriteConfig: props.onWriteConfig,
      });
      edgePolicy.discard();
      await props.onSettingsChanged();
      await loadHealth();
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  // Leaving the pane unmounts both forms, so Settings asks first.
  useUnsavedSettingsChanges(
    configuration.dirty || edgePolicy.dirty
      ? {
          label: "Federation",
          save: async () =>
            (!configuration.dirty || await saveConfiguration())
            && (!edgePolicy.dirty || await saveEdgePolicy()),
          discard: () => {
            configuration.discard();
            edgePolicy.discard();
          },
        }
      : undefined,
  );

  const connectionRemediation = effectiveHealth.unavailableReason
    ? remediationForConnectionFailure(effectiveHealth.unavailableReason)
    : undefined;
  const leaseHolderLabel = effectiveHealth.leaseHolder
    ? [
        effectiveHealth.leaseHolder.cwdHint,
        effectiveHealth.leaseHolder.processId
          ? `pid ${effectiveHealth.leaseHolder.processId}`
          : undefined,
      ].filter(Boolean).join(" - ")
    : undefined;

  useEffect(() => {
    if (props.focusSectionId === "invites") {
      setFullInvitesOpen(true);
    }
  }, [props.focusSectionId]);

  useEffect(() => {
    let active = true;
    void props.desktopApi
      ?.readFederationPairing?.({})
      .then((res) => {
        if (!active) return;
        setPairingSession(res.session);
        setPairingNowMs(Date.now());
      })
      .catch(() => undefined);
    if (!props.desktopApi?.onFederationPairingEvent) {
      return () => {
        active = false;
      };
    }
    const unsub = props.desktopApi.onFederationPairingEvent(
      (event: FederationPairingEvent) => {
        if (!active) return;
        setPairingSession(event.session);
        setPairingNowMs(Date.now());
        if (event.kind === "enrolled") {
          void loadHealth();
        }
      },
    );
    return () => {
      active = false;
      unsub();
    };
  }, [props.desktopApi]);

  // Update the Pairing chip countdown at minute boundaries and the 30 s mark
  // (never every second).
  useEffect(() => {
    if (!pairingSession || pairingSession.state !== "open") return;
    const remaining = pairingSession.expiresAt - Date.now();
    if (remaining <= 0) return;
    const nextTickMs =
      remaining > 60_000
        ? (remaining % 60_000) || 60_000
        : remaining > 30_000
          ? remaining - 30_000
          : remaining;
    const timer = window.setTimeout(() => {
      setPairingNowMs(Date.now());
    }, Math.max(250, nextTickMs + 50));
    return () => window.clearTimeout(timer);
  }, [pairingSession, pairingNowMs]);

  const activePairingCodeOpen =
    pairingSession?.state === "open" && pairingSession.expiresAt > pairingNowMs;
  const pairingRemainingMs = activePairingCodeOpen
    ? Math.max(0, pairingSession.expiresAt - pairingNowMs)
    : 0;
  const connectedPeerCount = effectiveHealth.peers.filter(
    (peer) => peer.status === "connected",
  ).length;
  const clientConnected = Boolean(
    effectiveHealth.clientEnrollment
      && gatewayEndpointStatuses.some((entry) => entry.state === "active"),
  );
  const enrolledGatewayLabel = effectiveHealth.clientEnrollment
    ? peerDisplayName(
        effectiveHealth.clientEnrollment.gatewayInstanceId,
        effectiveHealth.peers,
      )
    : undefined;
  const isUnpairedClient =
    federation.mode.value === "client" && !effectiveHealth.clientEnrollment;
  const savedGatewayMode =
    federation.mode.value === "gateway" || federation.mode.value === "dual";
  const savedDirectRoute =
    savedGatewayMode && !isLoopbackListenHost(federation.listenHost.value);
  const savedServeRoute =
    savedGatewayMode
    && (tailscaleStatus?.serve.state === "on"
      || tailscaleStatus?.serve.state === "stale-port");
  const savedGatewayRouteLabel = savedServeRoute && savedDirectRoute
    ? "Direct over tailnet and Tailscale Serve"
    : savedServeRoute
      ? "Tailscale Serve"
      : savedDirectRoute
        ? "Direct over tailnet"
        : undefined;

  const pairingRemainingLabel = formatCoarsePairingRemaining(pairingRemainingMs);
  const pairingChip = activePairingCodeOpen
    ? {
        label: `Code open · ${pairingRemainingLabel}`,
        kind: "warn" as const,
      }
    : connectedPeerCount > 0
      ? { label: `${connectedPeerCount} connected`, kind: "ok" as const }
      : clientConnected
        ? { label: "Connected", kind: "ok" as const }
        : { label: "Not paired", kind: "muted" as const };

  const hostTaskMeta = activePairingCodeOpen
    ? `Code ${pairingSession.formattedCode} · ${pairingRemainingLabel}.`
    : federation.mode.value === "disabled"
      ? "Federation is off. You'll choose how other computers reach this one before anything turns on."
      : savedGatewayRouteLabel
        ? `Accepts computers over ${savedGatewayRouteLabel}.`
        : savedGatewayMode
          ? "This computer only accepts connections from itself. You'll choose a route first."
          : "Turns on dual mode so this computer can accept connections too.";

  const effectiveFocusSectionId =
    props.focusSectionId === "invites" ? "pairing" : props.focusSectionId;

  const generatedInviteExpiryLabel = generatedInviteExpiresAt
    ? new Date(generatedInviteExpiresAt).toLocaleTimeString([], {
        hour: "numeric",
        minute: "2-digit",
      })
    : undefined;

  return (
    <SettingsSectionStack
      paneId="federation"
      aria-label="Federation settings"
      focusSectionId={effectiveFocusSectionId}
    >
      <SettingsPanelHead
        eyebrow="Federation"
        title="Instance Federation"
        help="Remote instance connectivity, sanitized peer status, and gateway diagnostics."
        action={
          <button
            className="button button--secondary"
            type="button"
            disabled={
              loading ||
              (!props.desktopApi?.readFederationDiagnostics &&
                !props.desktopApi?.readFederationHealth)
            }
            onClick={() => {
              void loadHealth();
              setRefreshNonce((value) => value + 1);
            }}
          >
            {loading ? "Refreshing..." : "Refresh"}
          </button>
        }
      />

      {error ? <p className="settings-row__error">{error}</p> : null}
      {actionError ? (
        <p className="settings-row__error">{actionError}</p>
      ) : null}

      <SettingsSection
        sectionId="pairing"
        eyebrow="Connect computers"
        title="Pairing"
        description="Connect this computer and another one with a short code."
        chip={pairingChip.label}
        chipKind={pairingChip.kind}
      >
        <div className="settings-fields">
          <SettingsField
            label="Let another computer connect"
            sub="Shows a code to type on the other computer."
            control={
              <div className="pairing-task">
                <div className="settings-button-row">
                  <button
                    className={
                      isUnpairedClient
                        ? "button button--secondary"
                        : "button button--primary"
                    }
                    type="button"
                    disabled={!launchGuidedSetup}
                    onClick={() =>
                      launchGuidedSetup?.({
                        flow: "federation-pair-host",
                        startAt: activePairingCodeOpen ? "code" : undefined,
                      })
                    }
                  >
                    {activePairingCodeOpen ? "Show code" : "Show a pairing code"}
                  </button>
                  {activePairingCodeOpen ? (
                    <button
                      className="button button--ghost"
                      type="button"
                      onClick={() => {
                        void props.desktopApi
                          ?.cancelFederationPairing?.({})
                          .then(() => setPairingSession(null))
                          .catch((err: unknown) =>
                            setActionError(
                              err instanceof Error ? err.message : String(err),
                            ),
                          );
                      }}
                    >
                      Stop
                    </button>
                  ) : null}
                </div>
                <p className="pairing-task__meta">
                  {activePairingCodeOpen ? (
                    <>
                      Code <strong>{pairingSession.formattedCode}</strong> ·{" "}
                      {pairingRemainingLabel}.
                    </>
                  ) : (
                    hostTaskMeta
                  )}
                </p>
              </div>
            }
          />
          <SettingsField
            label="Connect to another computer"
            sub="Type the code shown on the other computer."
            control={
              <div className="pairing-task">
                <div className="settings-button-row">
                  <button
                    className={
                      isUnpairedClient
                        ? "button button--primary"
                        : "button button--secondary"
                    }
                    type="button"
                    disabled={!launchGuidedSetup}
                    onClick={() =>
                      launchGuidedSetup?.({ flow: "federation-pair-join" })
                    }
                  >
                    Enter a pairing code
                  </button>
                </div>
                {enrolledGatewayLabel ? (
                  <p className="pairing-task__meta">
                    Connected to {enrolledGatewayLabel}.
                  </p>
                ) : null}
              </div>
            }
          />
        </div>

        <button
          className="tailscale-setup__disclosure"
          type="button"
          aria-expanded={fullInvitesOpen}
          aria-controls={fullInvitesPanelId}
          onClick={() => setFullInvitesOpen((open) => !open)}
        >
          <span className="tailscale-setup__chevron" aria-hidden="true" />
          <span>Full invites</span>
          <span className="tailscale-setup__disclosure-meta">
            For Outpost, SSH, or no network path yet
          </span>
        </button>

        {fullInvitesOpen ? (
          <div id={fullInvitesPanelId} className="settings-fields">
            <SettingsField
              label="Invite access"
              help="Choose the peer's access before it connects. Contained peers can communicate with their users but cannot reach other instances."
              control={
                <Select
                  className="settings-select"
                  aria-label="Invite access"
                  value={inviteRole}
                  options={[
                    { value: "contained", label: "Contained" },
                    { value: "full", label: "Full" },
                  ]}
                  onChange={(role) => {
                    if (role === "full" || role === "contained") {
                      setInviteRole(role);
                    }
                  }}
                />
              }
            />
            <SettingsField
              label="Generate invite"
              sub={
                listensForPeers
                  ? "Copies a one-time invite. On the other computer, paste it under Federation → Pairing → Full invites."
                  : "Invites are issued by the gateway. Switch Mode to gateway or dual to enroll clients from this instance."
              }
              control={
                <div className="federation-invite">
                  <button
                    className="button button--secondary"
                    type="button"
                    disabled={
                      !listensForPeers
                      || !props.desktopApi?.generateFederationInvite
                    }
                    onClick={() => {
                      setActionError(undefined);
                      props.desktopApi
                        ?.generateFederationInvite?.({
                          permissionRole: inviteRole,
                        })
                        .then(async (response) => {
                          setGeneratedInvite(response.invite);
                          setGeneratedInviteExpiresAt(response.expiresAt);
                          await copyGeneratedInvite(response.invite, {
                            silent: true,
                          });
                        })
                        .catch((err: unknown) =>
                          setActionError(
                            err instanceof Error ? err.message : String(err),
                          ),
                        );
                    }}
                  >
                    Generate invite
                  </button>
                  {generatedInvite ? (
                    <div className="federation-invite__message" role="status">
                      <span>
                        Copied · works once
                        {generatedInviteExpiryLabel
                          ? ` · expires ${generatedInviteExpiryLabel}`
                          : ""}
                      </span>
                      <button
                        className="button button--ghost"
                        type="button"
                        onClick={() => void copyGeneratedInvite()}
                      >
                        {inviteCopied ? "Copied" : "Copy again"}
                      </button>
                    </div>
                  ) : null}
                </div>
              }
            />
            <SettingsField
              label="Import invite"
              sub="Paste the one-time invite from the computer you want to connect to."
              control={
                <textarea
                  className="settings-input settings-input--multiline"
                  rows={4}
                  aria-label="Import invite"
                  value={inviteToImport}
                  disabled={!props.desktopApi?.importFederationInvite}
                  onChange={(event) => setInviteToImport(event.target.value)}
                />
              }
              actions={
                <button
                  className="button button--secondary"
                  type="button"
                  disabled={
                    !props.desktopApi?.importFederationInvite
                    || !inviteToImport.trim()
                  }
                  onClick={() => {
                    setActionError(undefined);
                    setImportNotice(undefined);
                    props.desktopApi
                      ?.importFederationInvite?.({ invite: inviteToImport })
                      .then(async (response) => {
                        setInviteToImport("");
                        setImportNotice(
                          `Invite imported. Connecting to ${response.gatewayInstanceId}...`,
                        );
                        await props.onSettingsChanged();
                        await loadHealth();
                      })
                      .catch((err: unknown) =>
                        setActionError(
                          err instanceof Error ? err.message : String(err),
                        ),
                      );
                  }}
                >
                  Import invite
                </button>
              }
            />
            {importNotice ? (
              <p className="federation-security-note">{importNotice}</p>
            ) : null}
          </div>
        ) : null}
      </SettingsSection>

      <SettingsSection
        sectionId="configuration"
        eyebrow="Setup"
        title="Configuration"
        chip={
          props.saving
            ? "Saving"
            : configuration.dirty
              ? "Unsaved"
              : "Editable"
        }
        chipKind={props.saving || configuration.dirty ? "warn" : "muted"}
      >
        <div className="settings-fields">
          <SettingsField
            fieldId="federation-mode-field"
            label="Mode"
            sub="Gateway accepts peers. Client connects to one gateway. Dual does both."
            control={
              <Select
                aria-label="Mode"
                value={mode}
                disabled={props.saving}
                options={[
                  { value: "disabled", label: "Off" },
                  { value: "gateway", label: "Gateway" },
                  { value: "client", label: "Client" },
                  { value: "dual", label: "Dual" },
                ]}
                onChange={(next) => {
                  if (
                    next === "disabled"
                    || next === "gateway"
                    || next === "client"
                    || next === "dual"
                  ) {
                    setMode(next);
                  }
                }}
              />
            }
          />
          <SettingsField
            label="Instance ID"
            sub="Identifies this PwrAgent profile in Federation and thread links."
            control={
              <input
                className="settings-input"
                aria-label="Instance ID"
                value={effectiveHealth.instanceId ?? ""}
                placeholder="Not available"
                readOnly
              />
            }
          />
          <SettingsField
            label="Instance name"
            sub="Shown to peers instead of the raw instance id. Defaults to this machine's hostname."
            control={
              <input
                className="settings-input"
                aria-label="Instance name"
                value={instanceLabel}
                placeholder="This machine's hostname"
                disabled={props.saving}
                onChange={(event) => setInstanceLabel(event.target.value)}
              />
            }
          />
          <SettingsField
            label="Instance icon"
            sub="This machine's celestial mark on the Star Map and thread viewers. Applies immediately and syncs across the federation."
            control={
              <span className="federation-celestial-picker">
                {effectiveHealth.localCelestialIcon ? (
                  <CelestialIcon
                    icon={effectiveHealth.localCelestialIcon}
                    size={16}
                  />
                ) : null}
                <select
                  className="settings-select"
                  aria-label="Instance icon"
                  value={effectiveHealth.localCelestialIcon ?? ""}
                  disabled={
                    !effectiveHealth.instanceId
                    || !props.desktopApi?.setCelestialIcon
                    || settingIconFor === effectiveHealth.instanceId
                  }
                  onChange={(event) => {
                    if (!effectiveHealth.instanceId) return;
                    changeCelestialIcon(
                      effectiveHealth.instanceId,
                      event.target.value,
                    );
                  }}
                >
                  <option value="">Auto</option>
                  {CELESTIAL_ICON_IDS.map((icon) => (
                    <option key={icon} value={icon}>
                      {celestialIconLabel(icon)}
                    </option>
                  ))}
                </select>
              </span>
            }
          />
          {effectiveHealth.instanceId ? (
            <SettingsField
              label="Short name"
              sub="Drawn in place of the instance name where space is tight: the Star Map, the Federation popover, Federation Activity. Chosen by the gateway unless you rename it, and synced across the federation."
              control={
                <FederationShortNameField
                  instanceId={effectiveHealth.instanceId}
                  label={effectiveHealth.localLabel ?? effectiveHealth.instanceId}
                  shortLabel={effectiveHealth.localShortLabel}
                  source={effectiveHealth.localShortLabelSource}
                  desktopApi={props.desktopApi}
                  onChanged={() => void loadHealth()}
                  onError={setActionError}
                />
              }
            />
          ) : null}
          <SettingsField
            label="Purpose notes"
            sub="What this machine is for, e.g. 'Studio Mac — PwrSnap dev + screen recording'. Shown to peers and read by agents when routing work to an instance."
            control={
              <input
                className="settings-input"
                aria-label="Purpose notes"
                value={instanceNotes}
                placeholder="What is this machine for?"
                disabled={props.saving}
                onChange={(event) => setInstanceNotes(event.target.value)}
              />
            }
          />
          <SettingsField
            label="Listen host"
            sub={
              listensForPeers
                ? "0.0.0.0 accepts peers on your tailnet and local network, and is needed for Direct over tailnet. 127.0.0.1 accepts this computer only, for use behind Tailscale Serve, Funnel or Cloudflare. A single address accepts only that network."
                : "Only used when Mode is gateway or dual."
            }
            control={
              <input
                className="settings-input"
                aria-label="Listen host"
                value={listenHost}
                disabled={props.saving || !listensForPeers}
                onChange={(event) => setListenHost(event.target.value)}
              />
            }
          />
          <SettingsField
            label="Listen port"
            sub={
              listensForPeers
                ? "Port the gateway listens on. Direct over tailnet addresses include it."
                : "Only used when Mode is gateway or dual."
            }
            control={
              <input
                className="settings-input"
                aria-label="Listen port"
                inputMode="numeric"
                value={listenPort}
                disabled={props.saving || !listensForPeers}
                onChange={(event) => setListenPort(event.target.value)}
              />
            }
          />
          <SettingsField
            label="Public URL"
            sub={
              listensForPeers
                ? "An address a tunnel or reverse proxy gives this gateway, listed first in new invites. Leave empty for Direct over tailnet and Tailscale Serve; PwrAgent adds those itself."
                : "Only used when Mode is gateway or dual."
            }
            control={
              <input
                className="settings-input"
                aria-label="Public URL"
                value={publicUrl}
                placeholder="wss://federation.example.com"
                disabled={props.saving || !listensForPeers}
                onChange={(event) => setPublicUrl(event.target.value)}
              />
            }
          />
          <SettingsField
            label="Gateway endpoints"
            sub={
              dialsGateway
                ? "Addresses this client tries, in order, one per line. Change them any time; no new invite needed."
                : "Edit these connection paths on the enrolled client, where Mode is client or dual."
            }
            help={
              <>
                Direct over tailnet:{" "}
                <code>
                  ws://gateway.{tailscaleExampleDnsSuffix(tailscaleStatus)}:47830
                </code>
                . Tailscale Serve:{" "}
                <code>
                  wss://gateway.{tailscaleExampleDnsSuffix(tailscaleStatus)}/pwragent-federation
                </code>
                . SSH: <code>ssh://user@host?forward=127.0.0.1:47830</code>.
                Copy these from the gateway&rsquo;s Tailscale section.
              </>
            }
            control={
              <textarea
                className="settings-input settings-input--multiline"
                aria-label="Gateway endpoints"
                rows={3}
                value={gatewayEndpointsText}
                placeholder="ws://gateway.tailnet.ts.net:47830"
                disabled={props.saving || !dialsGateway}
                onChange={(event) => setGatewayEndpointsText(event.target.value)}
              />
            }
          />
          <SettingsField
            label="Advertised endpoints"
            sub="Addresses written into new invites, one per line. Leave empty to use this gateway’s current addresses. Enrolled clients keep their own list."
            help={
              parseGatewayEndpoints(advertisedEndpointsText).length > 0 ? (
                "New invites carry the list above. Clear it to go back to automatic addresses."
              ) : advertisedEndpointsPreview && advertisedEndpointsPreview.length > 0 ? (
                <>
                  New invites now carry:{" "}
                  {advertisedEndpointsPreview.map((endpoint, index) => (
                    <span key={endpoint}>
                      {index > 0 ? ", " : ""}
                      <code>{endpoint}</code>
                    </span>
                  ))}
                  .
                </>
              ) : (
                "Leave empty to advertise this computer’s name, tailnet address, and current addresses automatically."
              )
            }
            control={
              <textarea
                className="settings-input settings-input--multiline"
                aria-label="Advertised endpoints"
                rows={3}
                value={advertisedEndpointsText}
                placeholder="Automatic"
                disabled={props.saving}
                onChange={(event) =>
                  setAdvertisedEndpointsText(event.target.value)
                }
              />
            }
          />
          <SettingsField
            layout="trailing"
            label="Protocol compression"
            sub="Use Brotli for larger messages when both peers allow it. Small messages stay uncompressed. Saving reconnects federation sessions."
            control={
              <SettingsSwitch
                label="Protocol compression"
                checked={compressionEnabled}
                disabled={props.saving}
                onChange={setCompressionEnabled}
              />
            }
          />
          <SettingsField
            layout="trailing"
            label="Contain this instance"
            sub="A contained instance sends no requests to other instances, so you cannot open or start work on peers from here. Its agents get only the read-only PwrAgent tools, and Codex Auto threads ask you to approve instead of the automatic reviewer."
            source={gatewayContains ? "gateway contains this instance" : undefined}
            help={
              <>
                {gatewayContains
                  ? "Its gateway contains this instance, so it stays contained whatever this switch says, until the gateway's operator changes Peer access for it. "
                  : null}
                Each peer also enforces the role it assigns this instance, and
                a gateway that assigns Contained contains it everywhere.
                Turning this off never lifts either. Saved as{" "}
                <code>member_role</code> under <code>[federation]</code> in
                config.toml.
              </>
            }
            control={
              <SettingsSwitch
                label="Contain this instance"
                checked={contained}
                disabled={props.saving}
                onChange={setContained}
              />
            }
          />
          <div className="settings-button-row">
            {/* One Save button whose label turns into the confirmation, so a
                keyboard press keeps focus on it instead of dropping to body. */}
            <button
              ref={saveConfigurationRef}
              className="button button--primary"
              type="button"
              disabled={props.saving}
              aria-describedby={
                confirmingContainmentChange ? containmentNoteId : undefined
              }
              onClick={() =>
                containmentChanged && !confirmingContainment
                  ? setConfirmingContainment(true)
                  : void saveConfiguration()
              }
            >
              {!confirmingContainmentChange
                ? "Save federation settings"
                : contained
                  ? "Contain and save"
                  : "Lift containment and save"}
            </button>
            {confirmingContainmentChange ? (
              <button
                className="button button--ghost"
                type="button"
                disabled={props.saving}
                onClick={() => {
                  setConfirmingContainment(false);
                  saveConfigurationRef.current?.focus();
                }}
              >
                Cancel
              </button>
            ) : null}
          </div>
          {confirmingContainmentChange ? (
            <p
              className="federation-security-note"
              id={containmentNoteId}
              role="note"
            >
              {contained
                ? "This instance will stop sending requests to peers, and its agents will lose every PwrAgent tool that is not read-only. It also tells each peer it connects to that it is contained. Peers on current releases then keep it contained, and only their operators can lift that, in their own Settings → Federation. Its gateway then contains it as well, so turning this switch off later does not lift containment until the gateway's operator changes Peer access for this instance. Older peers keep the role they assigned at the invite. Saving reconnects federation sessions."
                : gatewayContains
                  ? "This changes only this instance's own setting. Its gateway still assigns it Contained, so it stays contained after you save, until the gateway's operator changes Peer access for this instance. Saving reconnects federation sessions."
                  : "This lifts only this instance's own setting. Each peer still enforces the role it assigned when it invited this instance, and a peer that recorded this instance as contained keeps it contained until that peer's operator changes it. Saving reconnects federation sessions."}
            </p>
          ) : null}
        </div>
      </SettingsSection>

      <FederationTailscaleSection
        desktopApi={props.desktopApi}
        mode={federation.mode.value}
        listenHost={federation.listenHost.value}
        listenPort={federation.listenPort.value}
        gatewayEndpoints={federation.gatewayEndpoints.value}
        gatewayEndpointStatuses={gatewayEndpointStatuses}
        activeConnections={effectiveHealth.activeConnections}
        peers={effectiveHealth.peers}
        listenUrl={effectiveHealth.listenUrl}
        cloudflareEndpoint={federation.cloudflareEndpoint.value}
        advertisedEndpoints={federation.advertisedEndpoints.value}
        saving={props.saving}
        refreshNonce={refreshNonce}
        onWriteConfig={props.onWriteConfig}
        onSettingsChanged={props.onSettingsChanged}
        onOpenInvites={props.onOpenInvites}
        onListenerWritten={() => configuration.discard("listenHost")}
        onAdvertisedEndpointsWritten={() =>
          configuration.discard("advertisedEndpointsText")
        }
        onPublicUrlChanged={() => configuration.discard("publicUrl")}
        onStatusLoaded={(nextStatus, preview) => {
          setTailscaleStatus(nextStatus);
          if (preview?.hasPreview) {
            setAdvertisedEndpointsPreview(preview.endpoints);
          }
        }}
        focusModeField={focusModeField}
      />

      <FederationCapabilities
        desktopApi={props.desktopApi}
        federation={federation}
        saving={props.saving}
        onWriteConfig={props.onWriteConfig}
      />

      <SettingsSection
        sectionId="encryption"
        eyebrow="End-to-end security"
        title="PwrAgent Encrypted Transport"
        chip="Required"
        chipKind="ok"
      >
        <div className="settings-fields">
          <SettingsField
            label="Protocol"
            sub="Every federation frame is encrypted before it enters the WebSocket transport."
            control={<code>Noise IK · X25519 · AES-256-GCM · SHA-256</code>}
          />
          <SettingsField
            label="Channel key"
            sub="Created automatically and stored in the system credential store."
            control={
              <span>
                {props.snapshot.federation.noiseStaticPrivateKey.configured
                  ? "Stored securely"
                  : "Created when federation starts"}
              </span>
            }
          />
          <SettingsField
            label="Gateway pinning"
            sub="Enrollment invites pin both the gateway signing key and Noise channel key."
            control={<span>Required</span>}
          />
          <p className="federation-security-note">
            The signed federation identity proof is bound to the Noise handshake.
            Cloudflare, Tailscale, SSH, and TLS can add outer transport controls,
            but they do not replace this application-level encryption.
          </p>
        </div>
      </SettingsSection>

      {dialsGateway || effectiveHealth.clientEnrollment ? (
        <SettingsSection
          sectionId="enrollment"
          eyebrow="Pairing"
          title="Gateway Enrollment"
          chip={
            effectiveHealth.clientEnrollment
              ? effectiveHealth.clientEnrollment.pendingInvite
                ? "Pending"
                : "Paired"
              : "Not paired"
          }
          chipKind={
            effectiveHealth.clientEnrollment
              ? effectiveHealth.clientEnrollment.pendingInvite
                ? "warn"
                : "ok"
              : "muted"
          }
        >
          <div className="settings-fields">
            {effectiveHealth.clientEnrollment ? (
              <>
                <SettingsField
                  label="Gateway"
                  sub="Identity pinned by the imported invite."
                  control={
                    <code>
                      {peerDisplayName(
                        effectiveHealth.clientEnrollment.gatewayInstanceId,
                        effectiveHealth.peers,
                      )}
                    </code>
                  }
                />
                <SettingsField
                  label="Gateway endpoint"
                  sub={
                    gatewayEndpointStatuses.length > 1
                      ? `First of ${gatewayEndpointStatuses.length} endpoints tried for this pairing.`
                      : "Where this instance dials out."
                  }
                  control={
                    <code>
                      {effectiveHealth.clientEnrollment.gatewayUrl ??
                        "Not configured"}
                    </code>
                  }
                />
                {effectiveHealth.clientEnrollment.enrolledAt ? (
                  <SettingsField
                    label="Invite imported"
                    sub="When the current pairing was created."
                    control={
                      <span>
                        {formatTimestamp(
                          effectiveHealth.clientEnrollment.enrolledAt,
                        )}
                      </span>
                    }
                  />
                ) : null}
                {effectiveHealth.clientEnrollment.pendingInvite ? (
                  <p className="federation-security-note">
                    The invite has not been redeemed yet. Enrollment completes
                    on the first successful connection to the gateway.
                  </p>
                ) : null}
                <div className="settings-button-row">
                  {confirmingForget ? (
                    <>
                      <button
                        className="button button--primary"
                        type="button"
                        disabled={forgetting}
                        onClick={() => forgetGateway("remember")}
                      >
                        {forgetting
                          ? "Forgetting..."
                          : forgetPinImpact
                            ? "Forget gateway, keep my threads"
                            : "Confirm forget"}
                      </button>
                      {forgetPinImpact ? (
                        <button
                          className="button button--ghost"
                          type="button"
                          disabled={forgetting}
                          onClick={() => forgetGateway("forget")}
                        >
                          Forget gateway and threads
                        </button>
                      ) : null}
                      <button
                        className="button button--ghost"
                        type="button"
                        disabled={forgetting}
                        onClick={cancelForgetGateway}
                      >
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button
                      className="button button--ghost"
                      type="button"
                      disabled={!props.desktopApi?.resetFederationEnrollment}
                      onClick={beginForgetGateway}
                    >
                      Forget gateway
                    </button>
                  )}
                </div>
                {confirmingForget ? (
                  <p className="federation-security-note">
                    Forgetting removes the pinned gateway identity and keys
                    from this instance. Reconnecting later requires a fresh
                    invite from the gateway.
                    {forgetPinImpact
                      ? ` ${describePinImpact(forgetPinImpact)}`
                      : ""}
                  </p>
                ) : null}
              </>
            ) : (
              <p className="settings-empty">
                No gateway pairing saved. Import an invite to pair this
                instance.
              </p>
            )}
          </div>
        </SettingsSection>
      ) : null}

      <SettingsSection
        sectionId="connection"
        eyebrow="Runtime"
        title="Connection"
        chip={statusLabel(effectiveHealth.status)}
        chipKind={chipKindForStatus(effectiveHealth.status)}
      >
        <FederationConnections health={effectiveHealth} />
        <div className="settings-fields">
          <SettingsField
            label="Mode"
            sub="Configured role for this profile."
            control={<code>{props.snapshot.federation.mode.value}</code>}
          />
          <SettingsField
            label="Runtime role"
            sub="Role advertised by the federation health surface."
            control={<span>{roleLabel(effectiveHealth.role)}</span>}
          />
          {effectiveHealth.memberContainment ? (
            <SettingsField
              label="Containment"
              sub="A contained instance cannot operate other instances, and its models get only the contained agent tools."
              control={<span>{containmentLabel(effectiveHealth.memberContainment)}</span>}
            />
          ) : null}
          <SettingsField
            label="Local listener"
            sub="Loopback or local bind target used by gateway modes."
            control={<code>{effectiveHealth.listenUrl ?? "Not listening"}</code>}
          />
          <SettingsField
            label="Public URL"
            sub="Cloudflare Tunnel or other remote endpoint."
            control={<code>{effectiveHealth.publicUrl ?? "Not configured"}</code>}
          />
          <SettingsField
            label="Gateway endpoints"
            sub="Outbound candidates used by client mode. Startup and reconnects always try endpoints in configured order. The active endpoint carries the current session."
            control={
              gatewayEndpointStatuses.length === 0 ? (
                <span>Not configured</span>
              ) : (
                <div className="federation-peer-summary">
                  {gatewayEndpointStatuses.map((endpoint) => (
                    <span
                      key={endpoint.url}
                      className="federation-peer-summary"
                    >
                      <code>{endpoint.url}</code>
                      <span>
                        {endpointStateLabel(endpoint.state)}
                        {endpoint.lastConnectedAt
                          ? ` · Connected ${formatTimestamp(endpoint.lastConnectedAt)}`
                          : ""}
                      </span>
                      {endpoint.lastError ? (
                        <span>{endpoint.lastError}</span>
                      ) : null}
                    </span>
                  ))}
                </div>
              )
            }
          />
          {effectiveHealth.unavailableReason ? (
            <p className="settings-row__error">
              {effectiveHealth.unavailableReason}
            </p>
          ) : null}
          {effectiveHealth.leaseHolder ? (
            <p className="federation-security-note">
              {`Federation is off here because another PwrAgent instance holds this profile's federation lease${leaseHolderLabel ? ` (${leaseHolderLabel})` : ""}. Close that instance, then change a federation setting to try again.`}
            </p>
          ) : null}
          {connectionRemediation ? (
            <p className="federation-security-note">
              {connectionRemediation}
            </p>
          ) : null}
          {effectiveHealth.memberContainment?.gatewayAssignedRole === "contained"
          && effectiveHealth.memberContainment.configuredRole === "full" ? (
            <p className="federation-security-note">
              The gateway assigns this instance Contained, so it is contained
              although its own setting is Full. The gateway's operator can
              change it under Peer access for this instance.
            </p>
          ) : null}
        </div>
      </SettingsSection>

      <SettingsSection
        sectionId="instances"
        className="federation-peers"
        eyebrow="Peers"
        title="Federation Instances"
        chip={`${effectiveHealth.peers.length}`}
      >
        <p className="federation-peer-help">
          Choose Browse remote threads to open a separate window for a
          connected instance. Threads, prompts, approvals, environments, and
          files stay on that machine.
        </p>
        {effectiveHealth.peers.length === 0 ? (
          <div className="pairing-task">
            <p className="settings-empty">No computers yet.</p>
            {launchGuidedSetup ? (
              <div className="settings-button-row">
                <button
                  className="button button--secondary"
                  type="button"
                  onClick={() =>
                    launchGuidedSetup({ flow: "federation-pair-host" })
                  }
                >
                  Show a pairing code
                </button>
              </div>
            ) : null}
          </div>
        ) : (
          <dl className="settings-aboutkv">
            {effectiveHealth.peers.map((peer) => {
              const isOutpost = peer.host?.outpost?.kind === "outpost";
              const connected = peer.status === "connected";
              const supported = peer.capabilities.includes(OUTPOST_HOST_POLICY_CAPABILITY);
              return <OutpostHostPolicyRead key={peer.id} instanceId={peer.id} connected={connected} supported={supported}
                connectedAt={peer.lastConnectedAt} role={peer.permissionRole} viewerRole={effectiveHealth.memberContainment?.effectiveRole}
                refreshNonce={refreshNonce} read={props.desktopApi?.readOutpostHostPolicy}>
                {({ policy, pending, authorized, reportedAt }) => <div>
                <dt>{formatFederationPeerDisplayLabel(peer)}</dt>
                <dd className="federation-peer-summary">
                  {policy ? <OutpostPolicyBadges policy={policy} /> : null}
                  <span>
                    {roleLabel(peer.role)} · {statusLabel(peer.status)}
                  </span>
                  <span>
                    Protocol {peer.protocolVersion ?? "unknown"} ·{" "}
                    {peer.capabilities.length} capabilities · Instance{" "}
                    <code>{peer.id}</code>
                  </span>
                  {peer.canRevoke && props.desktopApi?.setFederationPeerRole ? (
                    <SettingsField label="Peer access" pending={settingRoleFor === peer.id}
                      help="Contained peers can reply to their users. Requests to operate other instances are blocked."
                      control={<Select value={peer.permissionRole ?? "full"}
                        aria-label={`Peer access for ${peer.label}`}
                        disabled={settingRoleFor === peer.id}
                        options={[{ value: "full", label: "Full" }, { value: "contained", label: "Contained" }]}
                        onChange={(role) => {
                          if (role !== "full" && role !== "contained") return;
                          setSettingRoleFor(peer.id);
                          setActionError(undefined);
                          void props.desktopApi!.setFederationPeerRole!({ peerId: peer.id, role })
                            .then(() => loadHealth())
                            .catch((cause: unknown) => setActionError(cause instanceof Error ? cause.message : String(cause)))
                            .finally(() => setSettingRoleFor(undefined));
                        }} />} />
                  ) : <span>Peer access: {peer.permissionRole === "contained" ? "Contained" : "Full"}</span>}
                  {(isOutpost || policy) && peer.status !== "revoked" ? <OutpostHostPolicy label={peer.label}
                    policy={policy} pending={pending} connected={connected} supported={supported} authorized={authorized} reportedAt={reportedAt} /> : null}
                  {peer.assignsLocalRole ? (
                    <span>
                      {assignedRoleLabel(
                        peer.assignsLocalRole,
                        effectiveHealth.memberContainment?.effectiveRole,
                      )}
                    </span>
                  ) : null}
                  {peer.lastConnectedAt ? (
                    <span>
                      Connected {formatTimestamp(peer.lastConnectedAt)}
                      {peer.status === "connected"
                        ? ` · Current session ${formatRunningDurationMs(
                            Math.max(0, now - peer.lastConnectedAt),
                          )}`
                        : ""}
                    </span>
                  ) : null}
                  {peer.lastActivityAt
                  && peer.lastActivityAt !== peer.lastConnectedAt ? (
                    <span>Last activity {formatTimestamp(peer.lastActivityAt)}</span>
                  ) : null}
                  {peer.transfer ? (
                    // role="img" + aria-label mirrors the sidebar's unpushed
                    // chip: screen readers get worded directions instead of
                    // "up arrow"; the hover tooltip carries the precise
                    // envelope count and start time off the visible line.
                    <span
                      role="img"
                      aria-label={formatTransferDetail(peer.transfer)}
                      onMouseEnter={(event) =>
                        transferTooltip.show(
                          event.currentTarget,
                          formatTransferDetail(peer.transfer!),
                        )
                      }
                      onMouseLeave={transferTooltip.hide}
                    >
                      Transferred ↑ {formatByteCount(peer.transfer.bytesSent)} ·
                      ↓ {formatByteCount(peer.transfer.bytesReceived)}
                    </span>
                  ) : null}
                  <span>
                    Available: {formatFederationCapabilities(peer.capabilities)}
                  </span>
                  {peer.receiverPermissions && (
                    <span>
                      Remote shells: {peer.receiverPermissions.remoteShells ? "allowed" : "blocked"}
                      {" · "}Port forwarding: {peer.receiverPermissions.portForwarding === undefined ? "unknown" : peer.receiverPermissions.portForwarding ? "allowed" : "blocked"}
                      {" · "}Incoming files: {peer.receiverPermissions.filePush ? "allowed" : "blocked"}
                    </span>
                  )}
                  {peer.unavailableReason ? (
                    <span>{peer.unavailableReason}</span>
                  ) : null}
                  <span className="federation-celestial-picker">
                    {peer.celestialIcon ? (
                      <CelestialIcon icon={peer.celestialIcon} size={16} />
                    ) : null}
                    <select
                      className="settings-select"
                      aria-label={`Celestial icon for ${peer.label}`}
                      value={peer.celestialIcon ?? ""}
                      disabled={
                        !props.desktopApi?.setCelestialIcon
                        || settingIconFor === peer.id
                      }
                      onChange={(event) =>
                        changeCelestialIcon(peer.id, event.target.value)
                      }
                    >
                      <option value="">Auto</option>
                      {CELESTIAL_ICON_IDS.map((icon) => (
                        <option key={icon} value={icon}>
                          {celestialIconLabel(icon)}
                        </option>
                      ))}
                    </select>
                  </span>
                  {/* The short-name map covers live instances with a real
                      label only, so a rename here could never apply. */}
                  {peer.status !== "revoked" && !peer.revokedAt && peer.label !== peer.id ? (
                    <FederationShortNameField
                      instanceId={peer.id}
                      label={peer.label}
                      shortLabel={peer.shortLabel}
                      source={peer.shortLabelSource}
                      desktopApi={props.desktopApi}
                      onChanged={() => void loadHealth()}
                      onError={setActionError}
                    />
                  ) : null}
                  <button
                    className="button button--secondary"
                    type="button"
                    disabled={
                      peer.status !== "connected" ||
                      !peer.capabilities.includes("remote_window") ||
                      !props.desktopApi?.openFederationWindow
                    }
                    onClick={() => {
                      void props.desktopApi?.openFederationWindow?.({
                        target: { scope: "remote", instanceId: peer.id },
                      });
                    }}
                  >
                    Browse remote threads
                  </button>
                  {peer.canRevoke ? (
                    revokeConfirm?.peerId === peer.id ? (
                      <>
                        <button
                          className="button button--primary"
                          type="button"
                          disabled={revokingPeerId === peer.id}
                          onClick={() => revokePeer(peer.id, "remember")}
                        >
                          {revokingPeerId === peer.id
                            ? "Revoking..."
                            : revokeConfirm.impact
                              ? "Revoke, keep my threads"
                              : "Confirm revoke"}
                        </button>
                        {revokeConfirm.impact ? (
                          <button
                            className="button button--ghost"
                            type="button"
                            disabled={revokingPeerId === peer.id}
                            onClick={() => revokePeer(peer.id, "forget")}
                          >
                            Revoke and forget threads
                          </button>
                        ) : null}
                        <button
                          className="button button--ghost"
                          type="button"
                          disabled={revokingPeerId === peer.id}
                          onClick={() => setRevokeConfirm(undefined)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        className="button button--ghost"
                        type="button"
                        disabled={
                          peer.status === "revoked" ||
                          revokingPeerId === peer.id ||
                          !props.desktopApi?.revokeFederationPeer
                        }
                        onClick={() => beginRevokePeer(peer.id)}
                      >
                        Revoke
                      </button>
                    )
                  ) : null}
                  {revokeConfirm?.peerId === peer.id && revokeConfirm.impact ? (
                    <p className="federation-security-note">
                      {describePinImpact(revokeConfirm.impact, peer.label)}
                    </p>
                  ) : null}
                </dd>
              </div>}
              </OutpostHostPolicyRead>;
            })}
          </dl>
        )}
        {transferTooltip.tooltipNode}
      </SettingsSection>

      <SettingsSection
        sectionId="activity"
        eyebrow="Diagnostics"
        title="Recent Federation Activity"
        chip={
          diagnosticEvents.length >= DIAGNOSTIC_EVENT_LIMIT
            ? `${DIAGNOSTIC_EVENT_LIMIT}+`
            : `${diagnosticEvents.length}`
        }
      >
        {diagnosticEvents.length === 0 ? (
          <p className="settings-empty">No federation activity recorded.</p>
        ) : (
          <dl className="settings-aboutkv">
            {diagnosticEvents.map((event) => (
              <div key={event.eventId}>
                <dt>
                  {diagnosticEventLabel(event.kind)}
                  {(event.repeatCount ?? 1) > 1 ? ` ×${event.repeatCount}` : ""}
                </dt>
                <dd className="federation-peer-summary">
                  <span>
                    {formatTimestamp(event.createdAt)}
                    {event.peerId
                      ? ` · ${peerDisplayName(event.peerId, effectiveHealth.peers)}`
                      : ""}
                  </span>
                  {(event.repeatCount ?? 1) > 1 && event.firstSeenAt ? (
                    <span>
                      Repeated {event.repeatCount} times since{" "}
                      {formatTimestamp(event.firstSeenAt)}
                    </span>
                  ) : null}
                  {event.detail ? <span>{event.detail}</span> : null}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </SettingsSection>

      {/* One Cloudflare section: the guided setup, with the manual credential
          form folded inside it for endpoints configured by hand. Two sibling
          sections both titled "Cloudflare" read as a duplicate. */}
      <CloudflareSetup
        api={props.desktopApi}
        // The saved listener, not the form's unsaved edits: Create writes
        // exactly these, and a settings refresh would silently revert an
        // unsaved port between reading it here and creating the endpoint.
        listenHost={props.snapshot.federation.listenHost.value}
        listenPort={String(props.snapshot.federation.listenPort.value)}
        mode={props.snapshot.federation.mode.value}
        onWriteConfig={props.onWriteConfig}
        onSettingsChanged={props.onSettingsChanged}
        manualConfigured={
          federation.cloudflareMtlsEnabled.value
          || federation.cloudflareAccessServiceAuthEnabled.value
          || federation.cloudflareAccessOAuthEnabled.value
        }
        manual={
          <div className="settings-fields">
            <SettingsField
              label="Cloudflare endpoint"
              sub="The one endpoint fronted by Cloudflare. Access tokens and client certificates are sent only to this host, because they travel in the WebSocket upgrade before the gateway's pinned keys are verified."
              control={
                <input
                  className="settings-input"
                  aria-label="Cloudflare endpoint"
                  value={cloudflareEndpoint}
                  placeholder="wss://federation.example.com"
                  disabled={props.saving}
                  onChange={(event) => setCloudflareEndpoint(event.target.value)}
                />
              }
            />
            <SettingsField
              layout="trailing"
              label="mTLS"
              sub="Cloudflare edge certificate gate."
              control={
                <SettingsSwitch
                  label="mTLS"
                  checked={cloudflareMtlsEnabled}
                  onChange={setCloudflareMtlsEnabled}
                />
              }
            />
            <SettingsField
              label="Client certificate"
              sub="PEM certificate."
              control={
                <EdgePolicySecret
                  label="Client certificate"
                  multiline
                  state={props.snapshot.federation.cloudflareClientCertificate}
                  value={cloudflareClientCertificate}
                  onChange={setCloudflareClientCertificate}
                />
              }
            />
            <SettingsField
              label="Client private key"
              sub="PEM private key."
              control={
                <EdgePolicySecret
                  label="Client private key"
                  multiline
                  state={props.snapshot.federation.cloudflareClientPrivateKey}
                  value={cloudflareClientPrivateKey}
                  onChange={setCloudflareClientPrivateKey}
                />
              }
            />
            <SettingsField
              layout="trailing"
              label="Access service auth"
              sub="Cloudflare Access service-token gate."
              control={
                <SettingsSwitch
                  label="Access service auth"
                  checked={cloudflareAccessServiceAuthEnabled}
                  onChange={setCloudflareAccessServiceAuthEnabled}
                />
              }
            />
            <SettingsField
              label="Access client ID"
              sub="From a Cloudflare Access service token."
              control={
                <EdgePolicySecret
                  label="Access client ID"
                  state={props.snapshot.federation.cloudflareAccessClientId}
                  value={cloudflareAccessClientId}
                  onChange={setCloudflareAccessClientId}
                />
              }
            />
            <SettingsField
              label="Access client secret"
              sub="From the same service token."
              control={
                <EdgePolicySecret
                  label="Access client secret"
                  state={props.snapshot.federation.cloudflareAccessClientSecret}
                  value={cloudflareAccessClientSecret}
                  onChange={setCloudflareAccessClientSecret}
                />
              }
            />
            <SettingsField
              layout="trailing"
              label="Access sign-in"
              sub="Cloudflare Access sign-in (Managed OAuth). Sign in from the Connect this client steps above."
              control={
                <SettingsSwitch
                  label="Access sign-in"
                  checked={cloudflareAccessOAuthEnabled}
                  onChange={setCloudflareAccessOAuthEnabled}
                />
              }
            />
            <div className="settings-button-row">
              <button
                className="button button--secondary"
                type="button"
                disabled={props.saving}
                onClick={() => void saveEdgePolicy()}
              >
                Save edge policy
              </button>
              {clearCredentials.confirming ? (
                <>
                  <button
                    aria-label="Clear Cloudflare credentials now"
                    className="button button--secondary"
                    type="button"
                    disabled={props.saving}
                    onClick={() => {
                      clearCredentials.cancel();
                      setActionError(undefined);
                      void Promise.all([
                        props.onClearSecret(
                          "federationCloudflareClientCertificate",
                        ),
                        props.onClearSecret(
                          "federationCloudflareClientPrivateKey",
                        ),
                        props.onClearSecret("federationCloudflareAccessClientId"),
                        props.onClearSecret(
                          "federationCloudflareAccessClientSecret",
                        ),
                      ])
                        .then(async (cleared) => {
                          if (cleared.some((result) => !result)) {
                            throw new Error(
                              "One or more Cloudflare credentials could not be cleared.",
                            );
                          }
                          const written = await props.onWriteConfig({
                            federation: {
                              cloudflareEndpoint: "",
                              cloudflareMtlsEnabled: false,
                              cloudflareAccessServiceAuthEnabled: false,
                              cloudflareAccessOAuthEnabled: false,
                            },
                          });
                          if (!written) {
                            throw new Error(
                              "Cloudflare edge policy could not be updated.",
                            );
                          }
                          edgePolicy.discard(
                            "cloudflareEndpoint",
                            "cloudflareMtlsEnabled",
                            "cloudflareAccessServiceAuthEnabled",
                            "cloudflareAccessOAuthEnabled",
                          );
                          await props.onSettingsChanged();
                          await loadHealth();
                        })
                        .catch((err: unknown) =>
                          setActionError(
                            err instanceof Error ? err.message : String(err),
                          ),
                        );
                    }}
                  >
                    Clear credentials
                  </button>
                  <button
                    ref={clearCredentials.keepRef}
                    aria-label="Keep Cloudflare credentials"
                    className="button button--ghost"
                    type="button"
                    onClick={clearCredentials.keep}
                  >
                    Keep
                  </button>
                </>
              ) : (
                <button
                  ref={clearCredentials.removeRef}
                  className="button button--ghost"
                  type="button"
                  disabled={props.saving}
                  onClick={clearCredentials.ask}
                >
                  Clear credentials
                </button>
              )}
              {/* In the row, which wraps it under the buttons it asks about. */}
              {clearCredentials.confirming ? (
                <SecretStatusLine
                  announce
                  view={{
                    tone: "draft",
                    status: "Remove the saved Cloudflare credentials and turn the edge policy off? You would have to paste them again.",
                  }}
                />
              ) : null}
            </div>
          </div>
        }
      />
    </SettingsSectionStack>
  );
}

async function saveCloudflareSettings(params: {
  config: {
    cloudflareEndpoint: string;
    cloudflareMtlsEnabled: boolean;
    cloudflareAccessServiceAuthEnabled: boolean;
    cloudflareAccessOAuthEnabled: boolean;
  };
  secrets: Array<[DesktopSettingsSecretName, string]>;
  onReplaceSecret: (
    secret: DesktopSettingsSecretName,
    value: string,
  ) => Promise<boolean>;
  onWriteConfig: (patch: DesktopSettingsConfigPatch) => Promise<boolean>;
}): Promise<void> {
  for (const [secret, value] of params.secrets) {
    if (value.trim()) {
      const saved = await params.onReplaceSecret(secret, value);
      if (!saved) {
        throw new Error(`Cloudflare credential ${secret} could not be saved.`);
      }
    }
  }
  const written = await params.onWriteConfig({
    federation: params.config,
  });
  if (!written) {
    throw new Error("Cloudflare edge policy could not be updated.");
  }
}

/**
 * One of the edge policy's credentials. The policy writes on its own Save,
 * so typing only changes the draft, and a blank box keeps what is stored.
 * Removing one credential alone is not offered; Clear credentials removes
 * the set.
 */
function EdgePolicySecret(props: {
  label: string;
  multiline?: boolean;
  state: DesktopSettingsSecretState;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <FormSecretInput
      label={props.label}
      multiline={props.multiline}
      value={props.value}
      view={describeFormSecret(
        props.state,
        { dirty: props.value.trim().length > 0 },
        "save the edge policy",
      )}
      onChange={props.onChange}
    />
  );
}

function diagnosticEventLabel(kind: FederationDiagnosticEvent["kind"]): string {
  return kind
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatTimestamp(value: number): string {
  return new Date(value).toLocaleString();
}

/**
 * Worded long form for the transfer line's tooltip and aria-label:
 * screen readers get "sent/received" instead of arrow glyphs, and the
 * envelope count + counting start time live here instead of stretching
 * the visible row.
 */
function formatTransferDetail(transfer: FederationTransferStats): string {
  const envelopes = (
    transfer.envelopesSent + transfer.envelopesReceived
  ).toLocaleString();
  return `Sent ${formatByteCount(transfer.bytesSent)}, received ${formatByteCount(
    transfer.bytesReceived,
  )} across ${envelopes} envelopes since ${formatTimestamp(transfer.since)}`;
}

const FEDERATION_CAPABILITY_LABELS: Record<FederationCapability, string> = {
  peer_roles_v1: "receiver-enforced peer access",
  member_role_declaration_v1: "declare its own containment",
  outpost_host_policy_v1: "show Outpost host policy",
  contained_messaging_upload_v1: "send scoped messaging attachments",
  remote_window: "open a remote workspace",
  thread_navigation: "browse and create threads",
  navigation_snapshot_deltas: "exchange compact navigation updates",
  navigation_page_deltas_v1: "", // Wire encoding for an existing navigation grant.
  navigation_group_invalidations: "receive thread group membership changes",
  thread_grouping: "reorder and collapse sub-threads",
  // Owner-validated grouping negotiation; thread_grouping grants the action.
  thread_parent_mutation_v1: "",
  // Archive promotion negotiation; thread_grouping grants the action.
  archive_subthread_promotion_v1: "",
  thread_detail: "read transcripts",
  turn_control: "prompt, steer, and interrupt",
  durable_turn_requests_v1: "reconcile durable prompt receipts",
  durable_steer_requests_v1: "reconcile durable steering receipts",
  scheduled_actions: "schedule and manage messages",
  pending_request_control: "handle approvals and questions",
  environment_actions: "run environments and scripts",
  remote_project_management_v1: "request project management on an owner",
  launchpad_metadata: "read launchpad Git metadata",
  federated_search: "search remote threads",
  messaging_route: "route messaging threads",
  messaging_destinations: "retain messaging destinations",
  messaging_files: "use messaging file and PDF tools",
  messaging_original_attachments_v1: "export original messaging attachments",
  pwrsnap_connection: "read PwrSnap availability",
  gateway_relay: "reach sibling instances",
  remote_pty: "remote terminal protocol",
  service_forward_v1: "port forwarding",
  service_forward_v2: "fast port forwarding",
  file_push: "file push protocol",
  thread_handoff: "transfer existing threads",
  thread_handoff_continuation_v1: "continue threads from a handoff summary",
  file_pull: "File pull",
  event_subscriptions: "stream explicitly subscribed events",
  turn_input_blobs: "transfer turn attachments",
  resumable_blobs: "resume binary file transfers",
  // Transport negotiation is informational, not a remote action.
  transport_brotli: "",
  shutdown_notice: "receive shutdown notices",
  navigation_directory_set_events: "announce directory changes",
  thread_todos: "To-dos and tracked reviews",
  thread_todo_feed: "stream To-do changes",
  // Handoff dispatch fields are negotiation, not a remote action.
  thread_todo_dispatch_target: "",
  thread_todo_message: "",
  thread_todo_start_from_message: "",
  // Plan cards for handoffs ride on turn_control, which the operator grants.
  thread_todo_plan: "",
  // Placement of a handoff's thread is negotiation, not a remote action.
  thread_todo_placement: "",
  thread_todo_placement_sibling: "",
  // Storing an Access pick rides on turn_control, which the operator grants.
  thread_todo_access: "",
  operator_requests: "operator request queue",
  operator_questions: "dismiss async questions",
  thread_mcp_connections: "Thread MCP connections",
  thread_job_monitor_control: "Change thread Job Monitor settings",
  turn_queue_reorder: "reorder queued messages",
  turn_queue_pause: "pause queued messages",
  // Negotiated support for a dismissal authorized by turn_control.
  sub_agent_failure_dismissal: "",
  // Display read sizes are negotiation, not a remote action.
  thread_display_bulk_reads: "",
  turn_assistant_reply: "read a turn's reply images",
  thread_pr_watch_control_v1: "stop and start PR watches",
  thread_pull_request_merge_v1: "merge pull requests",
  thread_dependencies_v1: "manage Continue After waits",
  thread_settle_snooze: "settle threads",
  thread_git_actions_v1: "switch branches and commit & push",
  // Keeping a contact's attribution is negotiation, not a remote action.
  thread_dependency_provenance_v1: "",
  project_forge_automation: "pause project forge activity",
  thread_pull_request_auto_fix_v1: "switch Auto-fix for one pull request",
  thread_research: "view and control Research runs",
  // Reading and dismissing notices is authorized by thread_detail and
  // turn_control.
  agent_notifications: "",
  // Screenshots on an answer ride on pending_request_control.
  questionnaire_answer_images_v1: "",
  // Federated Factory reads and actions ride on thread_navigation and turn_control.
  factory_federation_v1: "",
  factory_federation_v2: "",
};

function formatFederationCapabilities(
  capabilities: FederationCapability[],
): string {
  const labels = capabilities
    .map((capability) => FEDERATION_CAPABILITY_LABELS[capability])
    .filter(Boolean);
  if (labels.length === 0) return "no remote actions advertised";
  return labels.join(" · ");
}

/**
 * Actionable next step for a client connection failure. Keyed off the
 * redacted failure strings the main process reports; returns undefined
 * for transport-level failures where "keep retrying" is already the
 * right answer.
 */
/**
 * Explains what happens to the operator's pinned remote threads, and makes
 * clear that keeping them is reversible while forgetting is not. Only
 * rendered when something is actually pinned — see `readPinImpact`.
 */
function describePinImpact(
  impact: ReadFederationPinImpactResponse,
  peerLabel?: string,
): string {
  const source =
    peerLabel
    ?? (impact.instanceLabels.length === 1
      ? impact.instanceLabels[0]
      : `${impact.instanceLabels.length} instances`);
  const pinned = impact.pinnedThreadCount;
  const subject =
    pinned === 1 ? "1 pinned thread" : `${pinned} pinned threads`;
  if (pinned === 0) {
    // Only tombstones left: an earlier revoke already put these away, so
    // the live/forget distinction is about the remembered list itself.
    return `Threads from ${source} are already put away. Keeping them means they return if you re-enroll; forgetting removes them for good.`;
  }
  return `${subject} from ${source} will stop showing in your list. Keeping them means they come back automatically if you re-enroll; forgetting removes them for good.`;
}

function remediationForConnectionFailure(reason: string): string | undefined {
  if (
    reason.includes("unknown_peer") ||
    reason.includes("missing_invite") ||
    reason.includes("expired_invite") ||
    reason.includes("reused_invite")
  ) {
    return "This instance is not enrolled with the gateway anymore. Generate a fresh invite on the gateway and import it here.";
  }
  if (reason.includes("revoked_peer")) {
    return "The gateway revoked this instance. Generate a fresh invite on the gateway and import it here to re-enroll.";
  }
  if (reason.includes("wrong_gateway")) {
    return "The imported invite belongs to a different gateway. Generate an invite on the gateway this instance should join and import that one.";
  }
  if (
    reason.includes("bad_signature") ||
    reason.includes("Invalid federation auth") ||
    reason.includes("Encrypted federation frame authentication failed") ||
    reason.includes("Missing pinned gateway Noise key")
  ) {
    return "The pinned gateway keys no longer match — the gateway was likely re-installed or re-keyed. Generate a fresh invite on the gateway and import it here.";
  }
  if (
    reason.includes("does not support required Noise transport") ||
    reason.includes("invalid_protocol_version") ||
    reason.includes("Unexpected federation auth response")
  ) {
    return "The two instances are running incompatible PwrAgent versions. Update both instances to the same release and reconnect.";
  }
  if (
    reason.includes("capability_denied") ||
    reason.includes("policy_denied")
  ) {
    return "The gateway denied this session by policy. Review the gateway's federation settings.";
  }
  if (
    reason.includes("missing its gateway identity") ||
    reason.includes("missing its pinned gateway") ||
    reason.includes("gateway URL is not configured")
  ) {
    return "This instance has no gateway pairing. Import a federation invite to pair it.";
  }
  if (reason.includes("federation key cannot be decrypted")) {
    return "This machine's keychain identity changed (common for unsigned dev builds), so the stored federation key is unreadable. Forget the gateway pairing here, then generate and import a fresh invite.";
  }
  if (reason.includes("secret storage is unavailable")) {
    return "Federation keys need the system credential store. Re-enable secret storage (unset PWRAGENT_DEV_DISABLE_SECRET_STORAGE for dev builds) and restart.";
  }
  return undefined;
}

function peerDisplayName(
  peerId: string,
  peers: FederationHealthStatus["peers"],
): string {
  const peer = peers.find((candidate) => candidate.id === peerId);
  return peer && peer.label !== peerId
    ? formatFederationPeerDisplayLabel(peer)
    : peerId;
}

function trimmedOrUndefined(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseGatewayEndpoints(text: string): string[] {
  const seen = new Set<string>();
  const endpoints: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    endpoints.push(trimmed);
  }
  return endpoints;
}

function endpointStateLabel(state: FederationEndpointStatus["state"]): string {
  switch (state) {
    case "active":
      return "Active";
    case "connecting":
      return "Connecting";
    case "failed":
      return "Failed";
    case "idle":
      return "Idle";
  }
}

function celestialIconLabel(icon: CelestialIconId): string {
  switch (icon) {
    case "sun":
      return "Sun";
    case "moon":
      return "Moon";
    case "ringed-planet":
      return "Ringed planet";
    case "tilted-ringed-planet":
      return "Steep-ring planet";
    case "black-hole":
      return "Black hole";
  }
}

function containmentLabel(containment: FederationMemberContainment): string {
  if (containment.effectiveRole === "full") return "Full";
  return containment.configuredRole === "contained" ? "Contained" : "Contained by gateway";
}

/** How a peer treats this instance, and what that means when it differs. */
function assignedRoleLabel(
  assigned: FederationPeerRole,
  effective: FederationPeerRole | undefined,
): string {
  const label = `Access for this instance: ${assigned === "contained" ? "Contained" : "Full"}`;
  return effective && federationAssignedRoleMismatch(effective, assigned) === "refused"
    ? `${label} · refuses requests from this instance`
    : label;
}

function roleLabel(role: FederationInstanceRole): string {
  switch (role) {
    case "gateway":
      return "Gateway";
    case "client":
      return "Client";
    case "dual":
      return "Dual";
  }
}

function statusLabel(status: FederationConnectionState): string {
  return status
    .split("_")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function chipKindForStatus(status: FederationConnectionState) {
  switch (status) {
    case "connected":
    case "listening":
      return "ok";
    case "connecting":
    case "handshaking":
    case "degraded":
      return "warn";
    case "disabled":
    case "disconnected":
      return "muted";
    case "rejected":
    case "revoked":
      return "err";
  }
}
