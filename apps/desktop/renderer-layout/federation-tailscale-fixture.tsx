import { createRoot, type Root } from "react-dom/client";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import {
  FEDERATION_CAPABILITIES,
  type FederationHealthStatus,
  type FederationPairCandidate,
  type FederationPairingSessionSnapshot,
  type FederationRouteProbeResult,
  type FederationTailscaleStatus,
} from "@pwragent/shared/contracts/federation";
import { FederationSettings } from "../src/renderer/src/features/settings/FederationSettings";
import { SettingsScreen } from "../src/renderer/src/features/settings/SettingsScreen";
import { createSettingsSnapshot } from "../src/renderer/src/test/settings-snapshot";
import { GuidedSetupDialog } from "../src/renderer/src/features/settings/guided-setup/GuidedSetupDialog";
import {
  GuidedSetupLaunchProvider,
  type GuidedSetupRequest,
} from "../src/renderer/src/features/settings/guided-setup/GuidedSetupLauncher";
import type { DesktopSettingsState } from "../src/renderer/src/features/settings/useDesktopSettings";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import {
  checkFocusRingContainment,
  checkInteractiveHitTests,
  checkNoBrowserDefaultSelectChrome,
  checkNoHorizontalOverflow,
  checkPaneContentInsets,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";

export type TailscaleFixtureScenario =
  | "ready"
  | "verified-and-connected"
  | "stale-port"
  | "funnel-active"
  | "macos-tcc"
  | "linux-operator"
  | "client"
  // A client whose every gateway endpoint fails: the Connection card shows
  // per-endpoint errors and the unreachable summary, and no peers are listed.
  | "client-unreachable"
  | "pairing-host-route"
  | "pairing-host-code"
  | "pairing-join"
  | "pairing-join-prefill"
  | "outpost-policy"
  | "peer-capabilities"
  | "sticky-jump"
  // One host-owned model proxy for a contained Outpost, in a pane that scrolls
  // like Settings: saving it collapses a tall form above the Activity card.
  | "outpost-proxies"
  // A gateway whose Outposts need attention: one can update itself, one is a
  // Docker image that must be rebuilt, a stale token draws HTTP 403s, and a
  // manual provider entry blocks sync.
  | "outpost-diagnostics"
  // A Client-mode laptop sharing a provider with "All enrolled Outposts":
  // nothing is enrolled here, the gateway predates sync, and a sibling Outpost
  // enrolled on the gateway is visible but not configurable from here.
  | "outpost-diagnostics-client";

export type TailscaleFixtureConfig = {
  theme: "dark" | "light";
  scenario: TailscaleFixtureScenario;
  failFirstPolicyRead?: boolean;
  /** Peer access, icon and revoke requests fail, so their errors render. */
  failPeerActions?: boolean;
  /**
   * `settings-screen` mounts the real Settings screen on its Federation pane,
   * inside the app shell's own layer markup, so every box between the window
   * and the pane is the one the app draws.
   */
  shell?: "settings-screen";
};

declare global {
  interface Window {
    tailscaleAuditFixture?: {
      mount: (config: TailscaleFixtureConfig) => Promise<void>;
      checkInvariants: (selector?: string) => {
        violations: InvariantViolation[];
        checkedControls: number;
        hitTestedControls: number;
      };
      checkFocusRing: (selector: string) => {
        violations: InvariantViolation[];
        clipRoot: string;
      };
    };
  }
}

/**
 * The least room a Settings card leaves between its edges and any text or
 * bordered box in it. Card rows pad 18px; nested surfaces inset at least 12.
 */
const SETTINGS_CARD_MIN_INSET = 12;
const SETTINGS_CARD_FULL_BLEED = [
  ".settings-panel__header",
  ".settings-section__body-clip",
  ".settings-section__body",
  // The card's own rows, divided by a top border that spans it; their text is
  // still measured. A field nested in a control is not exempt.
  ".settings-section__body > .settings-fields > .settings-field",
  ".federation-security-note",
  ".tailscale-setup__disclosure",
].join(", ");

const LONG_DNS = "engineering-workstation-01.tail9c1f8a2b.ts.net";
const OUTPOST_PROXY_PEER_ID = "pwr_33333333-3333-4333-8333-333333333333";
const OUTPOST_DOCKER_PEER_ID = "pwr_44444444-4444-4444-8444-444444444444";
const OUTPOST_GATEWAY_PEER_ID = "pwr_55555555-5555-4555-8555-555555555555";
const OUTPOST_SIBLING_PEER_ID = "pwr_66666666-6666-4666-8666-666666666666";
/** The version this fixture's host reports, so Outposts behind it read as outdated. */
const FIXTURE_APP_VERSION = "1.6.22";
const OUTPOST_HOST_FIELDS = {
  kind: "outpost", role: "remote_agent", persistence: "disk_only", retainUntil: null, threadStorage: "owner",
} as const;
const LONG_SERVE_URL = `wss://${LONG_DNS}/pwragent-federation`;

function buildScenarioData(scenario: TailscaleFixtureScenario): {
  snapshot: DesktopSettingsSnapshot;
  status: FederationTailscaleStatus;
  advertisedEndpointsPreview?: string[];
  routeResults?: FederationRouteProbeResult[];
  guidedRequest?: GuidedSetupRequest;
  initialPairingSession?: FederationPairingSessionSnapshot;
  candidates?: FederationPairCandidate[];
} {
  const mode =
    scenario === "client"
    || scenario === "pairing-join"
    || scenario === "pairing-join-prefill"
    || scenario === "outpost-diagnostics-client"
      ? "client"
      : scenario === "pairing-host-route"
        ? "disabled"
        : "gateway";
  const listenHost =
    scenario === "stale-port" || scenario === "pairing-host-route"
      ? "127.0.0.1"
      : "0.0.0.0";
  const listenPort = 47_830;

  const snapshot = {
    federation: {
      mode: { value: mode, source: "config" },
      protocolMode: { value: "legacy", source: "default" },
      memberRole: { value: "full", source: "default" },
      instanceLabel: { value: "Studio Mac", source: "config" },
      instanceNotes: { value: "", source: "default" },
      listenHost: { value: listenHost, source: "config" },
      listenPort: { value: listenPort, source: "config" },
      compressionEnabled: { value: true, source: "default" },
      resourceCheckoutsEnabled: { value: true, source: "default" },
      allowRemoteShells: { value: true, source: "default" },
      sharePhoneCapacity: { value: false, source: "default" },
      sharePhoneConnection: { value: false, source: "default" },
      allowPortForwarding: { value: false, source: "default" },
      allowFilePush: { value: false, source: "default" },
      allowFilePull: { value: false, source: "default" },
      allowFilePullOutsideThreadDirectories: { value: false, source: "default" },
      filePushDirectory: { value: "/Users/fixture/Downloads", source: "default" },
      publicUrl: { value: "", source: "default" },
      gatewayUrl: { value: "", source: "default" },
      gatewayEndpoints: {
        value:
          scenario === "client"
            ? [`ws://${LONG_DNS}:47830`, "ws://192.168.1.42:47830"]
            : [],
        source: scenario === "client" ? "config" : "default",
      },
      advertisedEndpoints: { value: [], source: "default" },
      cloudflareEndpoint: { value: "", source: "default" },
      cloudflareMtlsEnabled: { value: false, source: "default" },
      cloudflareAccessServiceAuthEnabled: { value: false, source: "default" },
      cloudflareAccessOAuthEnabled: { value: false, source: "default" },
      instancePrivateKey: { configured: true, source: "keychain", writable: true },
      noiseStaticPrivateKey: { configured: true, source: "keychain", writable: true },
      cloudflareClientCertificate: { configured: false, source: "unset", writable: true },
      cloudflareClientPrivateKey: { configured: false, source: "unset", writable: true },
      cloudflareAccessClientId: { configured: false, source: "unset", writable: true },
      cloudflareAccessClientSecret: { configured: false, source: "unset", writable: true },
      ...(scenario === "outpost-proxies"
        ? {
            outpostModelProxies: [
              {
                id: "refuseless",
                name: "Refuseless",
                enabled: true,
                authorizedPeerId: OUTPOST_PROXY_PEER_ID,
                upstreamUrl: "https://api.refuseless.com/v1",
                listenHost: "127.0.0.1",
                listenPort: 8787,
                apiKeyId: "refuseless-key",
                placeholderFingerprint: "ph_0f1e…e1f0",
                hasPlaceholder: true,
                hasApiKey: true,
              },
            ],
          }
        : scenario === "outpost-diagnostics"
          ? {
              outpostModelProxies: [
                {
                  id: "refuseless",
                  name: "Refuseless",
                  enabled: true,
                  authorizedPeerId: OUTPOST_PROXY_PEER_ID,
                  additionalPeerIds: [OUTPOST_DOCKER_PEER_ID],
                  upstreamUrl: "https://api.refuseless.com/v1",
                  listenHost: "127.0.0.1",
                  listenPort: 8787,
                  apiKeyId: "refuseless-key",
                  hasPlaceholder: true,
                  hasApiKey: true,
                },
              ],
            }
          : scenario === "outpost-diagnostics-client"
            ? {
                outpostModelProxies: [
                  {
                    id: "studio-lm",
                    name: "Studio LM",
                    enabled: true,
                    authorizedPeerId: "",
                    allOutposts: true,
                    codexProviderId: "studio-lm",
                    upstreamUrl: "",
                    listenHost: "127.0.0.1",
                    listenPort: 8787,
                    hasPlaceholder: false,
                    hasApiKey: true,
                  },
                ],
              }
            : {}),
    },
    ...(scenario === "outpost-diagnostics-client"
      ? {
          models: {
            codex: {
              providers: [
                { id: "studio-lm", name: "Studio LM", baseUrl: "http://127.0.0.1:1234/v1", apiKeyId: "studio-lm-key" },
              ],
            },
          },
        }
      : {}),
  } as unknown as DesktopSettingsSnapshot;

  if (scenario === "macos-tcc") {
    return {
      snapshot,
      status: {
        installed: true,
        connected: false,
        serveConfigured: false,
        funnelConfigured: false,
        deviceState: "cli-blocked",
        platform: "darwin",
        appVariant: "app-store",
        cliPath: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        tailnetIPv4: "100.64.24.18",
        addressSource: "interface",
        serve: { state: "off", funnel: false },
        diagnostic: {
          code: "macos-app-data-blocked",
          command: "status",
          checkedAt: "2026-12-08T15:00:00.000Z",
        },
        unavailableReason: "macOS is blocking PwrAgent from reading Tailscale",
      },
      advertisedEndpointsPreview: ["ws://100.64.24.18:47830"],
    };
  }

  if (scenario === "linux-operator") {
    return {
      snapshot,
      status: {
        installed: true,
        connected: true,
        version: "1.104.7",
        backendState: "Running",
        dnsName: LONG_DNS,
        magicDnsSuffix: "tail9c1f8a2b.ts.net",
        hostName: "engineering-workstation-01",
        tailnetName: "alice@example.com",
        tailnetIPv4: "100.64.24.18",
        addressSource: "cli",
        magicDnsEnabled: true,
        httpsCertificatesEnabled: true,
        funnelAllowed: true,
        serveConfigured: false,
        funnelConfigured: false,
        gatewayUrl: LONG_SERVE_URL,
        deviceState: "running",
        platform: "linux",
        cliPath: "/usr/bin/tailscale",
        serve: { state: "off", funnel: false },
        operatorRequired: true,
        diagnostic: {
          code: "linux-operator-required",
          command: "funnel",
          checkedAt: "2026-12-08T15:00:00.000Z",
        },
      },
      advertisedEndpointsPreview: [`ws://${LONG_DNS}:47830`, "ws://100.64.24.18:47830"],
    };
  }

  const serve =
    scenario === "stale-port"
      ? { state: "stale-port" as const, proxyPort: 47_831, funnel: false }
      : scenario === "funnel-active"
        ? { state: "on" as const, proxyPort: listenPort, funnel: true }
        : scenario === "verified-and-connected"
          ? { state: "on" as const, proxyPort: listenPort, funnel: false }
          : { state: "off" as const, funnel: false };

  const status: FederationTailscaleStatus = {
    installed: true,
    connected: true,
    version: "1.104.7",
    backendState: "Running",
    dnsName: LONG_DNS,
    magicDnsSuffix: "tail9c1f8a2b.ts.net",
    hostName: "engineering-workstation-01",
    tailnetName: "example-tailnet",
    tailnetIPv4: "100.64.24.18",
    addressSource: "cli",
    magicDnsEnabled: true,
    httpsCertificatesEnabled: true,
    funnelAllowed: true,
    serveConfigured: serve.state !== "off",
    funnelConfigured: serve.funnel,
    gatewayUrl: LONG_SERVE_URL,
    deviceState: "running",
    platform: "darwin",
    appVariant: "standalone",
    cliPath: "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
    serve,
  };

  const basePreview =
    mode === "gateway"
      ? [
          ...(serve.state === "on" ? [LONG_SERVE_URL] : []),
          ...(listenHost === "0.0.0.0"
            ? [`ws://${LONG_DNS}:47830`, "ws://100.64.24.18:47830", "ws://192.168.1.42:47830"]
            : []),
        ]
      : undefined;

  if (scenario === "verified-and-connected") {
    const checkedAt = new Date(Date.now() - 4_000).toISOString();
    return {
      snapshot,
      status,
      advertisedEndpointsPreview: basePreview,
      routeResults: [
        {
          kind: "direct-dns",
          url: `http://${LONG_DNS}:47830/`,
          status: "verified",
          checkedAt,
        },
        {
          kind: "direct-ipv4",
          url: "http://100.64.24.18:47830/",
          status: "verified",
          checkedAt,
        },
        {
          kind: "direct-lan",
          url: "http://192.168.1.42:47830/",
          status: "wrong-server",
          checkedAt,
        },
        {
          kind: "serve",
          url: `https://${LONG_DNS}/pwragent-federation`,
          status: "not-answering",
          reason: "tls",
          checkedAt,
        },
      ],
    };
  }

  if (scenario === "pairing-host-route") {
    return {
      snapshot,
      status,
      guidedRequest: { flow: "federation-pair-host", startAt: "route" },
    };
  }

  if (scenario === "pairing-host-code") {
    const expiresAt = Date.now() + 272_000;
    return {
      snapshot,
      status,
      advertisedEndpointsPreview: basePreview,
      guidedRequest: { flow: "federation-pair-host", startAt: "code" },
      initialPairingSession: {
        id: "pair-fixture-1",
        state: "open",
        code: "K7M4R9T2",
        formattedCode: "K7M4-R9T2",
        createdAt: Date.now() - 28_000,
        expiresAt,
        permissionRole: "contained",
        attemptsLeft: 5,
      },
      routeResults: [
        {
          kind: "direct-dns",
          url: `http://${LONG_DNS}:47830/`,
          status: "verified",
          checkedAt: new Date(Date.now() - 2_000).toISOString(),
          remoteConfirmation: {
            status: "verified",
            peerId: "pwr_55555555-5555-4555-8555-555555555555",
            peerLabel: "Travel MacBook",
            checkedAt: new Date(Date.now() - 2_000).toISOString(),
          },
        },
        {
          kind: "direct-ipv4",
          url: "http://100.64.24.18:47830/",
          status: "verified",
          checkedAt: new Date(Date.now() - 2_000).toISOString(),
        },
      ],
    };
  }

  if (scenario === "pairing-join" || scenario === "pairing-join-prefill") {
    return {
      snapshot,
      status,
      guidedRequest:
        scenario === "pairing-join-prefill"
          ? {
              flow: "federation-pair-join",
              prefill: {
                host: LONG_DNS,
                code: "K7M4-R9T2",
              },
            }
          : { flow: "federation-pair-join" },
      candidates: [
        {
          id: "mac-studio",
          hostName: "mac-studio",
          dnsName: "mac-studio.tail9c1f8a2b.ts.net",
          ipv4: "100.64.24.18",
          os: "macOS",
          showingCode: true,
        },
        {
          id: "linux-builder",
          hostName: "linux-builder",
          dnsName: "linux-builder.tail9c1f8a2b.ts.net",
          ipv4: "100.64.24.32",
          os: "linux",
          showingCode: false,
        },
      ],
    };
  }

  return {
    snapshot,
    status,
    advertisedEndpointsPreview: basePreview,
    ...(scenario === "ready"
      ? {
          routeResults: [
            {
              kind: "direct-dns" as const,
              url: `http://${LONG_DNS}:47830/`,
              status: "verified" as const,
              checkedAt: new Date(Date.now() - 3_000).toISOString(),
            },
          ],
        }
      : {}),
  };
}

let root: Root | undefined;

async function waitTwoFrames(): Promise<void> {
  await document.fonts.ready;
  await new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );
}

window.tailscaleAuditFixture = {
  async mount(config: TailscaleFixtureConfig) {
    if (config.theme === "light") {
      document.documentElement.setAttribute("data-theme", "light");
    } else {
      document.documentElement.removeAttribute("data-theme");
    }
    document.documentElement.setAttribute("data-platform", "darwin");

    const {
      snapshot,
      status,
      advertisedEndpointsPreview,
      routeResults,
      guidedRequest,
      initialPairingSession,
      candidates,
    } = buildScenarioData(
      config.scenario === "client-unreachable" ? "client" : config.scenario,
    );
    const unreachable = config.scenario === "client-unreachable";
    const diagnosticsClient = config.scenario === "outpost-diagnostics-client";

    const peerId =
      "pwr_22222222-2222-4222-8222-222222222222" as FederationHealthStatus["peers"][number]["id"];
    const health: FederationHealthStatus = {
      instanceId: config.scenario === "ready" ? "00000000-0000-4000-8000-000000000001" : undefined,
      enabled: config.scenario !== "pairing-host-route",
      role:
        config.scenario === "client" || config.scenario === "pairing-join" || unreachable || diagnosticsClient
          ? "client"
          : "gateway",
      status:
        unreachable
          ? "connecting"
          : config.scenario === "client" || config.scenario === "pairing-join" || diagnosticsClient
            ? "connected"
            : config.scenario === "pairing-host-route"
              ? "disabled"
              : "listening",
      listenUrl:
        config.scenario === "stale-port" || config.scenario === "pairing-host-route"
          ? "ws://127.0.0.1:47830"
          : "ws://0.0.0.0:47830",
      peers:
        config.scenario === "verified-and-connected"
          ? [
              {
                id: peerId,
                label: "Travel MacBook",
                role: "client",
                capabilities: ["thread_navigation"],
                status: "connected",
                permissionRole: "contained",
              },
            ]
          : config.scenario === "outpost-policy" ? [
            { id: "pwr_example_outpost", label: "Juniper build runner", role: "client", status: "connected",
              capabilities: ["remote_window", "outpost_host_policy_v1"], permissionRole: "full", host: { outpost: {
                kind: "outpost", role: "remote_agent", persistence: "disk_only", retainUntil: null, threadStorage: "owner",
              } } },
            { id: "pwr_example_legacy", label: "Cedar archive runner", role: "client", status: "connected",
              capabilities: ["remote_window"], permissionRole: "full", host: { outpost: {
                kind: "outpost", role: "remote_agent", persistence: "disk_only", retainUntil: null, threadStorage: "owner",
              } } },
          ] : config.scenario === "outpost-proxies" ? [
            { id: OUTPOST_PROXY_PEER_ID, label: "Docker smoke outpost", canRevoke: true, role: "client", status: "connected",
              capabilities: ["remote_window"], permissionRole: "contained", host: { outpost: {
                kind: "outpost", role: "remote_agent", persistence: "disk_only", retainUntil: null, threadStorage: "owner",
              } } },
          ] : config.scenario === "outpost-diagnostics" ? [
            // Current enough to sync, one release behind, and able to update itself.
            { id: OUTPOST_PROXY_PEER_ID, label: "Juniper build runner", canRevoke: true, role: "client", status: "connected",
              capabilities: ["remote_window", "outpost_model_sync_v1", "outpost_self_update_v1"], permissionRole: "contained",
              host: { appVersion: "1.6.20", platform: "linux",
                outpost: { ...OUTPOST_HOST_FIELDS, installKind: "npm", selfUpdateSupported: true } } },
            // A Docker image from before sync: it must be rebuilt on its host.
            { id: OUTPOST_DOCKER_PEER_ID, label: "Docker smoke outpost", canRevoke: true, role: "client", status: "connected",
              capabilities: ["remote_window"], permissionRole: "contained",
              host: { appVersion: "1.6.18", platform: "linux",
                outpost: { ...OUTPOST_HOST_FIELDS, installKind: "docker", selfUpdateSupported: false } } },
          ] : diagnosticsClient ? [
            { id: OUTPOST_GATEWAY_PEER_ID, label: "Studio gateway", role: "gateway", status: "connected",
              capabilities: ["remote_window"], permissionRole: "full", host: { appVersion: "1.6.17", platform: "darwin" } },
            // Enrolled on the gateway, so this laptop sees it but cannot configure it.
            { id: OUTPOST_SIBLING_PEER_ID, label: "Docker smoke outpost", canRevoke: false, role: "client", status: "connected",
              capabilities: ["remote_window", "outpost_model_sync_v1"], permissionRole: "contained",
              host: { appVersion: "1.6.20", platform: "linux",
                outpost: { ...OUTPOST_HOST_FIELDS, installKind: "docker", selfUpdateSupported: false } } },
          ] : config.scenario === "peer-capabilities" ? [
            // A current Outpost advertises every capability this build knows.
            { id: "pwr_example_outpost", label: "Juniper build runner", role: "client", status: "connected",
              capabilities: [...FEDERATION_CAPABILITIES], canRevoke: true, permissionRole: "full", protocolVersion: 1,
              lastConnectedAt: Date.now() - 90_000,
              celestialIcon: "ringed-planet",
              receiverPermissions: { remoteShells: true, portForwarding: false, filePush: true, filePull: true,
                filePullOutsideThreadDirectories: false },
              transfer: { bytesSent: 48_213, bytesReceived: 1_204_331, envelopesSent: 212, envelopesReceived: 640,
                since: Date.now() - 90_000, lastActivityAt: Date.now() - 5_000 },
              host: { outpost: {
                kind: "outpost", role: "remote_agent", persistence: "disk_only", retainUntil: null, threadStorage: "owner",
              } } },
            // An older peer: a short list, no receiver permissions, no remote window.
            { id: "pwr_example_legacy", label: "Cedar archive runner", role: "client", status: "connected",
              capabilities: ["thread_navigation", "thread_detail"], canRevoke: true, permissionRole: "contained" },
            // Older software reports receiver permissions without port forwarding or file pull.
            { id: "pwr_example_older", label: "Alder field laptop", role: "client", status: "connected",
              capabilities: ["thread_navigation", "thread_detail", "remote_window"], canRevoke: true, permissionRole: "full",
              receiverPermissions: { remoteShells: false, filePush: true } },
            // Negotiation-only capabilities grant no remote action.
            { id: "pwr_example_bare", label: "Birch relay", role: "client", status: "disconnected",
              capabilities: ["transport_brotli"], canRevoke: true },
          ] : [],
      activeConnections:
        config.scenario === "verified-and-connected"
          ? [
              {
                peerId,
                direction: "incoming",
                remoteAddress: "100.64.24.44:54321",
                localAddress: "100.64.24.18:47830",
              },
            ]
          : [],
      ...(diagnosticsClient
        ? { clientEnrollment: { gatewayInstanceId: OUTPOST_GATEWAY_PEER_ID, pendingInvite: false } }
        : {}),
      ...(unreachable
        ? {
            unavailableReason:
              `Federation gateway is unreachable on every configured endpoint. ws://192.168.1.42:47830: Opening handshake has timed out; ws://${LONG_DNS}:47830: WebSocket was closed before the connection was established`,
          }
        : {}),
      gatewayEndpoints:
        unreachable
          ? [
              { url: "ws://192.168.1.42:47830", state: "failed", lastError: "Opening handshake has timed out" },
              {
                url: `ws://${LONG_DNS}:47830`,
                state: "failed",
                lastError: "WebSocket was closed before the connection was established",
              },
            ]
          : config.scenario === "client"
            ? [
                { url: `ws://${LONG_DNS}:47830`, state: "active" },
                { url: "ws://192.168.1.42:47830", state: "idle" },
              ]
            : [],
    };

    const proxyRuntime = config.scenario === "outpost-diagnostics" ? {
      proxies: [
        {
          id: "refuseless",
          name: "Refuseless",
          authorizedPeerId: OUTPOST_PROXY_PEER_ID,
          authorizedPeerLabel: "Juniper build runner",
          authorizedPeerRole: "contained" as const,
          authorizedPeerConnected: true,
          provisioning: "conflict" as const,
          upstreamOrigin: "https://api.refuseless.com",
          listenHost: "127.0.0.1",
          listenPort: 8787,
          boundPort: 8787,
          state: "listening" as const,
          code: "listening" as const,
          actionableMessage: "Listening on 127.0.0.1:8787 for Juniper build runner.",
          requestCount: 0,
          rejectedCount: 0,
        },
        {
          id: "refuseless",
          name: "Refuseless",
          authorizedPeerId: OUTPOST_DOCKER_PEER_ID,
          authorizedPeerLabel: "Docker smoke outpost",
          authorizedPeerRole: "contained" as const,
          authorizedPeerConnected: true,
          provisioning: "manual" as const,
          provisioningReason: "outpost_outdated" as const,
          upstreamOrigin: "https://api.refuseless.com",
          listenHost: "127.0.0.1",
          listenPort: 8787,
          boundPort: 8787,
          state: "listening" as const,
          code: "listening" as const,
          actionableMessage: "Listening on 127.0.0.1:8787 for Docker smoke outpost.",
          requestCount: 0,
          rejectedCount: 0,
        },
      ],
      listenerRejections: [{
        listenHost: "127.0.0.1",
        listenPort: 8787,
        rejectedCount: 3,
        lastReason: "bad_placeholder_or_path",
        lastRejectedAt: Date.now() - 60_000,
      }],
    } : diagnosticsClient ? {
      proxies: [
        {
          id: "studio-lm",
          name: "Studio LM",
          authorizedPeerId: "",
          upstreamOrigin: "http://127.0.0.1:1234",
          listenHost: "127.0.0.1",
          listenPort: 8787,
          state: "degraded" as const,
          code: "no_enrolled_outposts" as const,
          actionableMessage: "Federation is in Client mode, so no Outposts are directly enrolled here and port 8787 is not listening. Switch to Dual mode and enroll local Outposts here, or share this provider from your gateway.",
          requestCount: 0,
          rejectedCount: 0,
        },
      ],
    } : {
      proxies: [
        {
          id: "refuseless",
          name: "Refuseless",
          authorizedPeerId: OUTPOST_PROXY_PEER_ID,
          authorizedPeerLabel: "Docker smoke outpost",
          authorizedPeerRole: "contained" as const,
          authorizedPeerConnected: true,
          upstreamOrigin: "https://api.refuseless.com",
          listenHost: "127.0.0.1",
          listenPort: 8787,
          boundPort: 8787,
          state: "listening" as const,
          code: "listening" as const,
          actionableMessage: "Listening on 127.0.0.1:8787 for Docker smoke outpost.",
          requestCount: 0,
          rejectedCount: 0,
        },
      ],
    };

    let failPolicyRead = config.failFirstPolicyRead;
    const desktopApi = {
      readFederationHealth: async () => ({ health }),
      importFederationInvite: async () => {
        const gatewayUrl = "wss://studio.example.test";
        health.clientEnrollment = { gatewayInstanceId: peerId, gatewayUrl, pendingInvite: true };
        health.gatewayEndpoints = [{ url: gatewayUrl, state: "failed", lastError: "Unexpected server response: 401" }];
        return { accepted: true, gatewayInstanceId: peerId, gatewayUrl, gatewayEndpoints: [gatewayUrl] };
      },
      setFederationPeerRole: async () => {
        if (config.failPeerActions) throw new Error("The peer did not accept the access change. Try again once it reconnects.");
        return {};
      },
      setCelestialIcon: async () => {
        if (config.failPeerActions) throw new Error("The icon change did not reach the federation. Try again.");
        return { assignments: [] };
      },
      openFederationWindow: async () => ({}),
      revokeFederationPeer: async () => {
        if (config.failPeerActions) throw new Error("The revoke did not complete. The peer can still connect.");
        return {};
      },
      readOutpostHostPolicy: async ({ instanceId }: { instanceId: string }) => {
        if (failPolicyRead) {
          failPolicyRead = false;
          throw new Error("Fixture host policy read timed out");
        }
        return { policy: instanceId === "pwr_example_outpost" ? {
          federationRole: "full", effectiveRole: "contained", executionModes: ["default", "auto"],
          agentNetworkByMode: { default: false, auto: true }, approvals: "never", codexOpenAiProviderEnabled: false,
        } : null };
      },
      readFederationDiagnostics: async () => ({ health, events: [] }),
      readFederationTailscaleStatus: async () => ({
        status,
        ...(advertisedEndpointsPreview ? { advertisedEndpointsPreview } : {}),
      }),
      configureFederationTailscale: async () => ({ status }),
      generateFederationInvite: async () => ({
        invite: "pwragent-invite-v1.fixture-token",
        expiresAt: Date.now() + 900_000,
      }),
      openFederationTailscaleLink: async () => ({ opened: true }),
      readFederationReceivingFolder: async () => ({
        directory: "/Users/fixture/Downloads",
        privacySettingsSupported: true,
        privacyPermission: "unknown",
      }),
      startFederationPairing: async () => ({
        session:
          initialPairingSession ?? {
            id: "pair-fixture-1",
            state: "open",
            code: "K7M4R9T2",
            formattedCode: "K7M4-R9T2",
            createdAt: Date.now(),
            expiresAt: Date.now() + 295_000,
            permissionRole: "contained",
            attemptsRemaining: 5,
            maxAttempts: 5,
          },
      }),
      updateFederationPairing: async () => ({
        session: initialPairingSession,
      }),
      cancelFederationPairing: async () => ({ canceled: true }),
      readFederationPairing: async () => ({
        session: initialPairingSession,
      }),
      listFederationPairCandidates: async () => ({
        tailscaleReadable: true,
        tailnetName: "example-tailnet",
        magicDnsSuffix: "tail9c1f8a2b.ts.net",
        offlineCount: 2,
        candidates: candidates ?? [],
      }),
      claimFederationPairing: async () => ({
        ok: true,
        result: "connected",
      }),
      checkFederationRoutes: async () => ({
        checkedAt: new Date().toISOString(),
        results: routeResults ?? [],
      }),
      readOutpostModelProxies: async () => proxyRuntime,
      reconcileOutpostModelProxies: async () => proxyRuntime,
      readAppMetadata: async () => ({ applicationVersion: FIXTURE_APP_VERSION }),
      triggerOutpostUpdate: async () => ({
        status: "updated",
        currentVersion: "1.6.20",
        targetVersion: FIXTURE_APP_VERSION,
        restarting: true,
        message: `Installed PwrAgent ${FIXTURE_APP_VERSION}. The Outpost is restarting.`,
      }),
      setOutpostModelProxyPlaceholder: async () => ({
        runtime: proxyRuntime,
        generatedPlaceholder: "ph_0f1e2d3c4b5a69788796a5b4c3d2e1f0",
        fingerprint: "ph_0f1e…e1f0",
      }),
      onFederationPairingEvent: () => () => undefined,
      onFederationPairingClaimProgress: () => () => undefined,
    } as unknown as DesktopApi;

    const settingsState = {
      snapshot,
      loading: false,
      saving: false,
      refresh: async () => snapshot,
      writeConfig: async () => true,
      replaceSecret: async () => true,
      clearSecret: async () => true,
    } as unknown as DesktopSettingsState;

    const container = document.getElementById("root")!;
    if (root) {
      root.unmount();
    }
    root = createRoot(container);
    if (config.shell === "settings-screen") {
      const fullSnapshot = createSettingsSnapshot({ federation: snapshot.federation });
      const fullSettings: DesktopSettingsState = {
        ...settingsState,
        snapshot: fullSnapshot,
        refresh: async () => undefined,
      };
      container.style.display = "contents";
      root.render(
        <div className="app-shell">
          <aside className="sidebar" />
          <main className="app-main" />
          <div className="app-shell__settings-layer" tabIndex={-1}>
            <SettingsScreen
              desktopApi={desktopApi}
              initialSection="federation"
              settings={fullSettings}
              onClose={() => undefined}
            />
          </div>
          {guidedRequest ? (
            <GuidedSetupDialog
              desktopApi={desktopApi}
              request={guidedRequest}
              settings={fullSettings}
              onClose={() => undefined}
            />
          ) : null}
        </div>,
      );
      await waitTwoFrames();
      return;
    }
    container.style.display = "";
    // These scenarios scroll inside `.settings-content`, as Settings does.
    const isSticky = config.scenario === "sticky-jump" || config.scenario === "outpost-proxies"
      || config.scenario === "outpost-diagnostics" || diagnosticsClient;
    root.render(
      <GuidedSetupLaunchProvider launch={() => undefined}>
        <div
          className="settings-screen"
          style={{
            display: "flex",
            height: isSticky ? "100vh" : undefined,
            minHeight: "100vh",
            overflow: isSticky ? "hidden" : undefined,
            background: "var(--bg)",
          }}
        >
          <main
            className="settings-main"
            style={{
              flex: 1,
              minWidth: 0,
              height: isSticky ? "100vh" : undefined,
              overflowY: isSticky ? "auto" : undefined,
            }}
          >
            <div
              className="settings-content"
              style={{
                maxWidth: 880,
                margin: "0 auto",
                padding: "24px 20px",
                ...(isSticky ? { height: "100vh", overflowY: "auto" } : {}),
              }}
            >
              <FederationSettings
                desktopApi={desktopApi}
                focusSectionId={config.scenario === "sticky-jump" ? "tailscale" : undefined}
                saving={false}
                snapshot={snapshot}
                onClearSecret={async () => true}
                onReplaceSecret={async () => true}
                onSettingsChanged={async () => undefined}
                onWriteConfig={async () => true}
              />
            </div>
          </main>
          {guidedRequest ? (
            <GuidedSetupDialog
              desktopApi={desktopApi}
              request={guidedRequest}
              settings={settingsState}
              onClose={() => undefined}
            />
          ) : null}
        </div>
      </GuidedSetupLaunchProvider>,
    );
    await waitTwoFrames();
  },

  checkInvariants(selector?: string) {
    const target = selector
      ? document.querySelector(selector)
      : document.querySelector(".guided-setup") ??
        document.querySelector(".settings-content");
    if (!target) {
      throw new Error(`Invariant target not found (${selector ?? "default"})`);
    }
    const overflow = checkNoHorizontalOverflow(target, {
      surface: "federation-tailscale",
    });
    const hitTests = checkInteractiveHitTests(target, {
      surface: "federation-tailscale",
      clipElement:
        target.classList.contains("guided-setup__dialog")
          ? target
          : document.querySelector(".settings-content"),
      probeCorners: true,
    });
    // Every Settings card keeps its text and bordered boxes off its own left
    // and right edges. Only the bands the card draws edge to edge (its
    // header, the body and its clip, and divider rows) may touch them.
    const insetViolations: InvariantViolation[] = [];
    for (const card of target.querySelectorAll(".settings-panel")) {
      insetViolations.push(...checkPaneContentInsets(card, {
        surface: "federation-settings-card",
        minInset: SETTINGS_CARD_MIN_INSET,
        fullBleedSelector: SETTINGS_CARD_FULL_BLEED,
      }).violations);
    }
    const selectChrome = checkNoBrowserDefaultSelectChrome(target, {
      surface: "federation-settings",
    });
    return {
      violations: [
        ...overflow.violations,
        ...hitTests.violations,
        ...insetViolations,
        ...selectChrome.violations,
      ],
      checkedControls: overflow.checkedControls,
      hitTestedControls: hitTests.checked,
    };
  },

  /** Measures the focused element's ring against its nearest clipping ancestor. */
  checkFocusRing(selector: string) {
    const element = document.querySelector<HTMLElement>(selector);
    if (!element) throw new Error(`Focus target not found (${selector})`);
    let clipRoot: Element = document.documentElement;
    for (let node = element.parentElement; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.overflowX !== "visible" || style.overflowY !== "visible") {
        clipRoot = node;
        break;
      }
    }
    return {
      violations: checkFocusRingContainment(element, clipRoot, {
        surface: "federation-peer-capabilities",
        alreadyFocused: true,
      }),
      clipRoot: clipRoot.className || clipRoot.tagName,
    };
  },
};

document.body.dataset.fixtureReady = "true";
