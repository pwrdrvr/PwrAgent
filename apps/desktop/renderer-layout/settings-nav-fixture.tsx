import { useState } from "react";
import { createRoot } from "react-dom/client";
import { DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT } from "@pwragent/shared/contracts/settings";
import type { CloudflareSetupRequest, CloudflareSetupStatus, ConnectRepairStop } from "@pwragent/shared/contracts/federation-cloudflare";
import type { BackendSummary, ProviderCatalogRefreshState } from "@pwragent/shared/contracts/backend";
import type { McpConnectionAccess, McpConnectionStatus } from "@pwragent/shared/contracts/mcp-connections";
import { SettingsScreen, type SettingsSection } from "../src/renderer/src/features/settings/SettingsScreen";
import { AppNoticeStack } from "../src/renderer/src/features/notifications/AppNoticeStack";
import type { AppNoticeToastNotice } from "../src/renderer/src/features/notifications/AppNoticeToast";
import { CloudflareTokenExpiryNotice } from "../src/renderer/src/features/notifications/CloudflareTokenExpiryNotice";
import { SettingsSheet } from "../src/renderer/src/features/settings/SettingsSheet";
import type { DesktopSettingsState } from "../src/renderer/src/features/settings/useDesktopSettings";
import type { DesktopApi } from "../src/renderer/src/lib/desktop-api";
import { DEFAULT_APPEARANCE } from "../src/renderer/src/lib/appearance";
import type { AppearanceController } from "../src/renderer/src/lib/useAppearance";
import type {
  FederationDirectConnectionsStatus,
  PwrDrvrConnectStatus,
} from "@pwragent/shared/contracts/federation-direct-connections";
import { createSettingsSnapshot } from "../src/renderer/src/test/settings-snapshot";
import {
  checkFocusRingContainment,
  checkInteractiveHitTests,
  checkNoHorizontalOverflow,
  checkStackedSectionGaps,
  checkTextControlClearance,
  describeElement,
  type InvariantViolation,
} from "./ui-invariants";
import "../src/renderer/src/styles/app.css";

// The real Settings screen. By default it has no settings snapshot yet: the
// nav is the surface under test, and it draws every section whether or not
// the panes have loaded. `?pane=<section>` loads a contrived snapshot so the
// panes render too, for a search result to reveal a setting in.

const params = new URLSearchParams(window.location.search);
if (params.get("theme") === "light") document.documentElement.setAttribute("data-theme", "light");
document.documentElement.setAttribute("data-platform", "darwin");
// The same platform through the bridge, so chord hints read as on a Mac.
(window as Window & { pwragent?: DesktopApi }).pwragent = { platform: "darwin" };

const pane = params.get("pane") as SettingsSection | null;
// `?ghe=1` saves three contrived GitHub Enterprise hosts, so Git's host list
// draws its rows: one signed in with an account picker, one allowed but not
// signed in (Remove and the `gh auth login` hint), one with a port (Remove and
// the GH_HOST environment hint), and one discovered but off.
const enterpriseHosts = params.get("ghe") === "1";
const baseSnapshot = pane ? createSettingsSnapshot() : undefined;
// `?gateway=off`: the PwrAgent MCP gateway is switched off in config.
if (baseSnapshot && params.get("gateway") === "off") {
  baseSnapshot.general.mcpGatewayEnabled = { value: false, source: "config" } as typeof baseSnapshot.general.mcpGatewayEnabled;
}
// `?direct=<state>`: the Direct connections card under Experimental.
const directScenario = params.get("direct");
if (baseSnapshot && directScenario) {
  const { federation } = baseSnapshot;
  federation.mode = { value: directScenario === "phones" ? "gateway" : "client", source: "config" };
  if (directScenario === "phones") federation.pwrdrvrConnectPhones = { value: true, source: "config" };
  if (directScenario !== "v3off") federation.protocolMode = { value: "auto", source: "config" };
  if (!["old", "v3off", "off"].includes(directScenario)) federation.directConnections = { value: true, source: "config" };
}
// `?proxy=manual`: Network & Proxy with URLs, a stored password and bypass
// entries. `?proxy=system`: the shell's proxy variables, credentials hidden.
const proxyScenario = params.get("proxy");
if (baseSnapshot && (proxyScenario === "manual" || proxyScenario === "system")) {
  const stored = { configured: true, source: "keychain", writable: true } as const;
  const unset = { configured: false, source: "unset", writable: true } as const;
  const manual = proxyScenario === "manual";
  baseSnapshot.network = {
    proxy: {
      mode: manual ? { value: "manual", source: "config" } : { value: "system", source: "default" },
      httpProxy: manual ? { value: "http://alice@proxy.corp.example:3128", source: "config" } : { value: "", source: "default" },
      httpsProxy: manual ? { value: "http://alice@proxy.corp.example:3128", source: "config" } : { value: "", source: "default" },
      allProxy: { value: "", source: "default" },
      noProxy: manual
        ? { value: [".corp.example", "10.0.0.0/8", "artifactory.build.corp.example"], source: "config" }
        : { value: [], source: "default" },
      passwords: { http: manual ? stored : unset, https: manual ? stored : unset, all: unset },
      inherited: manual ? [] : [
        { name: "HTTPS_PROXY", value: "http://***@proxy.corp.example:3128" },
        { name: "no_proxy", value: "corp.example,.lan" },
      ],
    },
  };
}
const snapshot = baseSnapshot && enterpriseHosts
  ? {
      ...baseSnapshot,
      git: {
        ...baseSnapshot.git,
        githubEnterpriseHosts: { value: ["ghe.example.com", "ghe.build.example", "ghe.port.example:8443"], source: "config" as const, revision: "fixture" },
        githubEnterpriseAccounts: [],
      },
    }
  : baseSnapshot;

const settings: DesktopSettingsState = {
  clearSecret: async () => true,
  composerImplementation: DESKTOP_CHAT_REPLY_COMPOSER_DEFAULT,
  loading: !snapshot,
  refresh: async () => undefined,
  replaceSecret: async () => true,
  saving: false,
  ...(snapshot ? { snapshot } : {}),
  writeConfig: async () => true,
  writeConfigWithSnapshot: async () => snapshot,
};

// One contrived Linear connection, so its paste switch exists to be found.
const linear: McpConnectionStatus = {
  id: "linear", displayName: "Linear", serverUrl: "https://mcp.linear.example/mcp",
  authMode: "oauth", kind: "remote", enabled: true, createdAt: 1, updatedAt: 1,
  configured: true, state: "ready", linearPasteImages: true,
};
// `?mcp=rows`: managed connections in each placement the row draws: working
// (actions in the drawer), a lapsed sign-in and a never-signed-in server
// (actions on the row), not offered, a local command and a local IPC server,
// and a server that reports its account's access under a name PwrAgent made
// from its address. Long names and addresses stress the narrow widths.
const managedRows: McpConnectionStatus[] = [
  { ...linear, selectForNewThreads: true, projectToolApprovals: [{ repository: "github.com/example/a-rather-long-repository-name", toolApproval: "approve" }] },
  { id: "datadog", displayName: "Datadog observability for the platform team", serverUrl: "https://mcp.datadoghq.example/api/unstable/mcp-server/mcp", authMode: "oauth", kind: "remote", enabled: true, createdAt: 1, updatedAt: 1, configured: true, state: "ready" },
  { id: "sentry", displayName: "Sentry", serverUrl: "https://mcp.sentry.example/mcp", authMode: "oauth", kind: "remote", enabled: true, createdAt: 1, updatedAt: 1, configured: true, state: "reauthorization_required" },
  { id: "notion", displayName: "Notion", serverUrl: "https://mcp.notion.example/mcp", authMode: "oauth", kind: "remote", enabled: true, createdAt: 1, updatedAt: 1, configured: false, state: "disconnected" },
  { id: "cloudflare", displayName: "Cloudflare", serverUrl: "https://mcp.cloudflare.example/mcp", authMode: "oauth", kind: "remote", enabled: false, createdAt: 1, updatedAt: 1, configured: true, state: "ready" },
  { id: "files", displayName: "Project files", serverUrl: "stdio:files", authMode: "none", kind: "stdio", enabled: true, createdAt: 1, updatedAt: 1, configured: true, state: "ready",
    stdio: { command: "/usr/local/bin/project-files-mcp", args: ["--root", "/Users/operator/src/a-rather-long-project-folder"], env: [] } },
  { id: "native", displayName: "Native app", serverUrl: "unix:///tmp/native-app/server.sock#/mcp", authMode: "none", kind: "remote", enabled: true, createdAt: 1, updatedAt: 1, configured: true, state: "ready" },
  { id: "console", displayName: "Console", serverUrl: "https://console.pwrapps.example/mcp", authMode: "oauth", kind: "remote", enabled: true, createdAt: 1, updatedAt: 1, configured: true, state: "ready", discovery: { state: "ready", revision: 2 } },
];
// `&access=confirm`: the Console row's Tool approval asks first, so its
// access waits for Check access.
const consolePermissions = ["apps:read", "apps:write", "versions:reserve", "versions:preview", "versions:promote", "versions:rollback"];
const consoleAccess: McpConnectionAccess = params.get("access") === "confirm"
  ? { state: "needs_confirmation", source: "list_workspaces" }
  : {
      state: "reported",
      source: "list_workspaces",
      workspaces: [
        { id: "personal", name: "Personal", role: "owner", permissions: consolePermissions },
        { id: "demos", name: "PwrApps demos", role: "owner", permissions: consolePermissions },
        { id: "pwrdrvr", name: "PwrDrvr", role: "admin", permissions: consolePermissions.slice(0, 4) },
        { id: "platform", name: "PwrApps platform", role: "operator", platform: true, production: true, permissions: consolePermissions },
      ],
    };
const connections: McpConnectionStatus[] = params.get("mcp") === "rows"
  ? managedRows
  : params.get("linear") === "1" ? [linear] : [];
const refreshFailure = params.get("refreshFailure");
function failedRun(revision: number): ProviderCatalogRefreshState {
  return {
    runId: 1, revision, status: "completed", startedAt: Date.now(), finishedAt: Date.now(),
    providers: [{ id: "codex", label: "Codex", status: "failed", error: "Discovery timed out" }],
  };
}
function succeededRun(revision: number): ProviderCatalogRefreshState {
  return {
    runId: 1, revision, status: "completed", startedAt: Date.now(), finishedAt: Date.now(),
    providers: [{ id: "codex", label: "Codex", status: "succeeded", modelCount: 3 }],
  };
}
const platforms = ["telegram", "discord", "mattermost", "slack", "feishu", "line"] as const;
// `?cloudflare=older|refreshed|mismatch`: a sign-in gateway running with no
// account API token loaded. `older` was saved before PwrAgent recorded the
// Access audience and team domain; `refreshed` is the same gateway after an
// audit saved them; `mismatch` is linked and has seen a phone break the
// session role exchange; `expired` and `expiring` have a lapsed or lapsing
// validator token. Invented hostnames only; no credential is present.
const cloudflareScenario = params.get("cloudflare");
const olderDetail = "The saved gateway is missing the Access application audience and Access team domain. "
  + "The tunnel and computer federation keep working. "
  + "Choose Repair and pair iPhone to sign in through your browser if needed and read these values. Nothing in Cloudflare changes and nothing is re-paired.";
const expiredDetail = "The Cloudflare service token this gateway checks itself with has expired, so PwrAgent cannot confirm that Cloudflare protects the iPhone route. "
  + "Choose Renew and reconnect to sign in through your browser if needed and extend that token. "
  + "Paired iPhones and computers stay paired. If someone already refreshed it in Cloudflare, choose Retry Connect.";
// `&repair=<step|stop>` with `older` or `expired`: Repair and pair iPhone either stays on
// that step (sign-in, read, check) or stops for that reason.
const repairScenario = params.get("repair");
const repairSteps = ["sign-in", "read", "check"] as const;
let repaired = false;
let repairInvite: NonNullable<CloudflareSetupStatus["connect"]>["invite"];
let repairStep: (typeof repairSteps)[number] | undefined;
async function cloudflareRepair(request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> {
  if (repairScenario === "success") {
    if (request.action === "connect-repair") repaired = true;
    if (request.action === "connect-pair" && repaired && !repairInvite) {
      repairInvite = { url: "https://federation.example.com/pair#synthetic", nonce: "test", expires: Date.now() + 300_000 };
    }
    if (request.action === "connect-dismiss") repairInvite = undefined;
    return cloudflareStatus();
  }
  if (request.action === "connect-status" && repairStep) return { ...cloudflareStatus(), connectRepair: { step: repairStep } };
  if (request.action !== "connect-repair" || !repairScenario) return cloudflareStatus();
  const step = repairSteps.find(name => name === repairScenario);
  if (step) {
    repairStep = step;
    return new Promise(() => undefined);
  }
  return { ...cloudflareStatus(), connectRepair: { stopped: repairScenario as ConnectRepairStop } };
}
const mismatchDetail = "A paired iPhone signed in through Cloudflare but closed before the Connect session role exchange this computer requires."
  + " That usually means its PwrAgent build does not match this one. Install matching PwrAgent builds on this computer and the iPhone; the gateway and pairing need no changes.";
function cloudflareStatus(): CloudflareSetupStatus {
  const older = cloudflareScenario === "older" && !repaired;
  const expired = cloudflareScenario === "expired" && !repaired;
  const renewBy = expired ? "2026-01-01T12:00:00.000Z"
    : cloudflareScenario === "expiring" ? new Date(Date.now() + 5 * 86_400_000).toISOString() : undefined;
  return {
    browserAuthorization: repairScenario !== "account-token",
    connected: repaired, connectorInstalled: true, connectorRunning: true, connectorVersion: "2026.11.0", clients: [],
    hostname: "federation.example.com", listenPort: 47830, tunnelId: "tunnel", phase: "Published", gate: "oauth",
    emails: ["operator@example.com"], gatewayEnabled: true, gatewayListening: true,
    gatewayConnection: { state: "connected", connector: "pwragent" },
    accessVerification: { missing: older ? ["audience", "team-domain"] : [], renewBy },
    ...(expired ? { checks: [{ label: "HTTPS request with service token", passed: false, detail: "" }] } : {}),
    connect: older
      ? { linked: false, state: "failed", detail: olderDetail,
          readiness: { kind: "verification-metadata", missing: ["audience", "team-domain"] } }
      : expired ? { linked: true, state: "failed", detail: expiredDetail, readiness: { kind: "validator-expired" },
          hostname: "federation.example.com", devices: [{ key: "A".repeat(43), send: true }] }
      : { linked: true, state: "online", invite: repairInvite, hostname: "federation.example.com", devices: repaired ? [] : [{ key: "A".repeat(43), send: true }],
          ...(cloudflareScenario === "mismatch" ? { compatibility: { observedAt: 1000, detail: mismatchDetail } } : {}) },
  };
}

/**
 * `?connect=<state>`: a saved PwrAgent Connect gateway or client in one state,
 * all synthetic. `published` is verified with two linked iPhones; `invite`
 * and `candidate` add a pairing QR and a code to approve; `failing` has failed
 * checks and an unreachable connector; `dns` waits on a DNS countdown;
 * `partial` stopped before publishing; `client` needs a fresh Access sign-in;
 * `import` is a first import whose browser sign-in is waiting; `tokens` issued
 * service tokens that have lapsed, soon will, or were revoked. `&notice` adds
 * the window notice for the same tokens.
 */
const tokenDate = (days: number) => new Date(Date.now() + days * 86_400_000 - 3_600_000).toISOString();
const tokenClients: CloudflareSetupStatus["clients"] = [
  { id: "t1", label: "Travel laptop", expiresAt: tokenDate(-3), revoked: false, renewalDue: true },
  { id: "t2", label: "Build server in the workshop", expiresAt: tokenDate(9), revoked: false, renewalDue: true },
  { id: "t3", label: "Studio desktop", expiresAt: tokenDate(71), revoked: false },
  { id: "t4", label: "Old laptop", expiresAt: tokenDate(-40), revoked: true },
];
const noop = () => undefined;
function TokenNotice() {
  const [notice, setNotice] = useState<AppNoticeToastNotice>();
  return <>
    <CloudflareTokenExpiryNotice onNoticeChanged={setNotice} onOpenSettings={noop} health={tokenHealth} />
    <AppNoticeStack durableNotices={notice ? [notice] : []} onDismissDurable={noop} />
  </>;
}
const tokenHealth = { enabled: true, role: "gateway" as const, status: "connected" as const, peers: [],
  cloudflareTokensExpiring: [
    ...tokenClients.filter(client => client.renewalDue).map(({ label, expiresAt }) => ({ label, expiresAt, expired: Date.parse(expiresAt) <= Date.now() })),
    { expiresAt: tokenDate(12), expired: false },
  ] };
let inviteDismissed = false;
async function connectScenario(request: CloudflareSetupRequest): Promise<CloudflareSetupStatus | undefined> {
  const state = params.get("connect");
  if (!state || state === "zones") return undefined;
  const checkedAt = "2026-12-18T15:04:00.000Z";
  const gateway: CloudflareSetupStatus = {
    connected: false, connectorRunning: true, connectorInstalled: true, connectorVersion: "2026.11.0",
    browserAuthorization: true, gate: "oauth", phase: "Published", hostname: "studio.example.test", zoneName: "example.test",
    accountName: "Studio Lab", tunnelId: "tunnel-1", listenPort: 47830, gatewayListening: true, gatewayEnabled: true,
    emails: ["owner@example.test", "travel.laptop.owner@example.test"], admissionVerified: true, checkedAt,
    gatewayConnection: { state: "connected", connector: "pwragent", checkedAt },
    checks: ["Access policy allows only the listed emails", "HTTPS without sign-in is refused", "WebSocket without sign-in is refused",
      "Gateway sees no unauthenticated request"].map(label => ({ label, passed: true, detail: "" })),
    clients: [{ id: "c1", label: "Travel laptop", expiresAt: "2027-03-18T00:00:00.000Z", revoked: false }],
  };
  const phones: NonNullable<CloudflareSetupStatus["connect"]> = {
    linked: true, state: "online", hostname: "studio.example.test",
    devices: [{ key: "a1b2c3d4e5f6", send: true }, { key: "0f9e8d7c6b5a", send: false }],
  };
  const invite = { url: "https://studio.example.test/pair#synthetic-invite", nonce: "nonce-1", expires: Date.now() + 300_000 };
  const status: Record<string, CloudflareSetupStatus> = {
    published: { ...gateway, connect: { ...phones,
      relayGateway: "pwr_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      devices: phones.devices!.map(device => ({ ...device, key: device.key.padEnd(43, "A") })),
      omitted: [{ label: "Office", reason: "relayed" }],
    } },
    invite: { ...gateway, connected: true, connect: inviteDismissed ? phones : { ...phones, invite } },
    candidate: { ...gateway, connect: { ...phones, invite: { ...invite, candidate: { key: "a9b8c7d6e5f4", code: "482 913" } } } },
    failing: {
      ...gateway, admissionVerified: false, connectorRunning: false,
      gatewayConnection: { state: "unreachable", connector: "none", checkedAt,
        detail: "Cloudflare could not reach the connector on this computer. The tunnel reported no active connections in the last 2 minutes." },
      connectorHealth: { state: "failed", detail: "cloudflared exited with status 1: failed to dial edge (synthetic error for layout)." },
      checks: [
        { label: "Access policy allows only the listed emails", passed: true, detail: "" },
        { label: "HTTPS without sign-in is refused", passed: false,
          detail: "Expected 302 to the Access login, received 200 from https://studio.example.test/federation/v1/hello-with-a-long-path-segment." },
        { label: "WebSocket without sign-in is refused", passed: false, transient: true, detail: "The edge did not answer within 10 seconds." },
      ],
      connect: { linked: false, state: "off" },
    },
    dns: { ...gateway, admissionVerified: false, checks: undefined, dnsCheckAfter: Date.now() + 95_000, connect: { linked: false, state: "off" } },
    partial: {
      ...gateway, phase: "Creating", admissionVerified: false, checks: undefined, tunnelId: undefined, connectorRunning: false,
      gatewayConnection: undefined, resources: ["Service token", "Access application", "Access policies"], clients: [],
      connect: { linked: false, state: "off" },
    },
    client: {
      connected: false, connectorRunning: false, connectorInstalled: true, clients: [],
      signIn: { state: "sign-in-required", endpoint: "wss://studio.example.test",
        lastError: "Cloudflare Access refused the saved sign-in (401) at 15:04." },
      clientConnection: { state: "disconnected", endpoint: "wss://studio.example.test", gateway: "Studio Mac",
        detail: "The gateway refused the connection: sign in again." },
    },
    import: { connected: false, connectorRunning: false, connectorInstalled: true, clients: [], signInPending: true },
    tokens: { ...gateway, connected: true, gate: "service-token", emails: undefined, clients: tokenClients, gatewayTokenRenewBy: tokenDate(12),
      checks: [...gateway.checks!, { id: "client-expiry", label: "Client token expiry", passed: false,
        detail: "Expired: Travel laptop. Renew each token to let that computer connect, or revoke it." }] },
  };
  const current = status[state];
  if (!current) return undefined;
  if (request.action === "connect-dismiss") {
    inviteDismissed = true;
    return { ...current, connect: phones };
  }
  if (request.action === "renew-client") {
    const renewed = tokenClients.map(client => client.id === request.id ? { ...client, expiresAt: tokenDate(90), renewalDue: undefined } : client);
    return { ...current, clients: renewed, checks: gateway.checks,
      message: `Travel laptop can connect until ${new Date(tokenDate(90)).toLocaleDateString()}. Nothing changes on that computer.` };
  }
  if (request.action === "validate" && state === "invite") await new Promise<void>(resolve => { window.finishCheck = resolve; });
  // A browser sign-in that has not come back yet, so its help stays up.
  if (request.action === "sign-in" || request.action === "import-client") await new Promise(() => undefined);
  if (request.action === "connect-status") return { ...current, connect: current.connect ?? { linked: false, state: "off" } };
  return current;
}

function directConnections(state: string): FederationDirectConnectionsStatus {
  const signedOut: PwrDrvrConnectStatus = {
    origin: "https://connect.example.test", account: "signed_out", presence: "stopped", computers: [],
    manageUrl: "https://connect.example.test/dashboard",
  };
  const computers = [
    { name: "MacBook Air", self: true, online: true, paired: false },
    { name: "Mac Studio", self: false, online: true, paired: true },
    { name: "build-box-with-a-long-unbroken-host-name.lab.example.test", self: false, online: false, paired: false },
  ];
  const signedIn: PwrDrvrConnectStatus = { ...signedOut, account: "signed_in", computers };
  const upgradeUrl = "https://connect.example.test/billing";
  const connect: Record<string, PwrDrvrConnectStatus> = {
    wait: { ...signedOut, account: "signing_in" },
    failed: { ...signedOut, notice: "sign_in_expired" },
    in: { ...signedIn, presence: "online" },
    team: { ...signedIn, presence: "online", team: "Example Robotics Platform Engineering" },
    unpaid: { ...signedIn, presence: "waiting", limit: { kind: "subscription_required", upgradeUrl } },
    relay: { ...signedIn, presence: "online", limit: { kind: "relay_used_up", upgradeUrl } },
    refused: { ...signedOut, limit: { kind: "subscription_required", upgradeUrl } },
    phones: { ...signedIn, presence: "online" },
    offline: { ...signedIn, presence: "waiting" },
    revoked: { ...signedOut, notice: "device_revoked" },
  };
  return {
    dormer: state === "old"
      ? { state: "outdated", canOpen: true }
      : { state: "ready", version: state === "no-vpn" ? "0.2.0" : "0.3.0", canOpen: true, supportsVpnPreference: state !== "no-vpn" },
    connect: connect[state] ?? signedOut, ownedElsewhere: false,
    ...(state === "wait" ? { signInUrl: "https://connect.example.test/authorize" } : {}),
  };
}

type PairingListener = Parameters<NonNullable<DesktopApi["onFederationPairingEvent"]>>[0];
const pairingListeners = new Set<PairingListener>();
const desktopApi: DesktopApi = {
  onFederationPairingEvent: (listener: PairingListener) => {
    pairingListeners.add(listener);
    return () => pairingListeners.delete(listener);
  },
  platform: "darwin",
  configureFederationDirectConnections: directScenario ? async () => directConnections(directScenario) : undefined,
  configureFederationCloudflare: async (request: CloudflareSetupRequest): Promise<CloudflareSetupStatus> => {
    if (cloudflareScenario) return cloudflareRepair(request);
    const base = { connected: false, connectorRunning: false, connectorInstalled: true, clients: [] };
    if (request.action === "start-computer") {
      for (const listener of pairingListeners) listener({ kind: "snapshot", session: {
        id: "synthetic", code: "ABCD2345", formattedCode: "ABCD-2345", state: "open", permissionRole: "contained",
        connectEndpoint: `wss://${request.hostname}`, attemptsLeft: 5, createdAt: Date.now(), expiresAt: Date.now() + 300_000,
      } });
      if (params.has("connectProgress")) return { ...base, connected: true, gate: "oauth", hostname: request.hostname,
        phase: "Published", admissionVerified: true, gatewayListening: true,
        gatewayConnection: { state: "connected", connector: "pwragent" } };
    }
    if (request.action === "join-computer") return { ...base,
      clientConnection: { endpoint: "wss://studio.example.test", state: "connected", gateway: "Studio Mac" } };
    const scenario = await connectScenario(request);
    if (scenario) return scenario;
    if (!params.has("connectProgress") && !params.has("connect")) return base;
    if (request.action === "status" && window.provisionFailed) return {
      ...base, connected: true, zoneName: "example.test", hostname: "lab.example.test", phase: "Creating", gate: "oauth",
      emails: ["test@example.test"], gatewayProgress: window.connectProgress,
      resources: ["Service token", "Access application"],
    };
    if (request.action === "status") return { ...base, browserAuthorization: true };
    if (request.action === "authorize-account" && params.has("holdAuthorization")) {
      await new Promise<void>(resolve => { window.finishAuthorization = resolve; });
      throw new Error("Cloudflare authorization expired. Sign in again.");
    }
    // `?connect=zones`: browser sign-in finds more domains than fit one page.
    if (request.action === "authorize-account" && params.get("connect") === "zones") return {
      ...base, browserAuthorization: true,
      zones: Array.from({ length: 19 }, (_, i) => ({
        key: `zone-${i}`, name: `team-${String(i + 1).padStart(2, "0")}.example.test`, account: i < 12 ? "Studio Lab" : "Long Synthetic Account Name LLC",
      })),
    };
    const connected = { ...base, connected: true, zoneName: "example.test", accountName: "Studio Lab", suggestedHostname: "pwragent.example.test" };
    // `?holdZone=1`: choosing a domain waits until the test lets it finish.
    if (request.action === "select-zone" && params.has("holdZone")) await new Promise<void>(resolve => { window.finishZone = resolve; });
    if (request.action === "plan-gateway") return {
      ...connected,
      gatewayPlan: { hostname: request.hostname, emails: request.emails, teamDomain: "team.example.test", reviewKey: "review",
        resources: ["Service token", "Access application", "Access policies", "Tunnel", "Proxied CNAME"] },
    };
    if (request.action === "gateway-progress") return { ...connected, gatewayProgress: window.connectProgress };
    if (request.action === "provision") {
      const failure = await new Promise<string | void>(resolve => { window.finishProvision = resolve; });
      if (failure) {
        window.provisionFailed = true;
        throw new Error(failure);
      }
    }
    if (request.action === "provision" || request.action === "validate") return {
      ...connected, hostname: "lab.example.test", phase: "Published", gate: "oauth", gatewayListening: true,
      gatewayConnection: { state: "connected", connector: "pwragent" },
      gatewayProgress: window.connectProgress,
      // `?connectDns=1`: Cloudflare published the record, and the first lookup waits.
      dnsCheckAfter: request.action === "provision" && params.has("connectDns") ? Date.now() + 95_000 : undefined,
      checks: Array.from({ length: 15 }, (_, i) => ({ label: `Admission check ${i + 1}`, passed: true, detail: "" })),
      admissionVerified: request.action === "validate",
    };
    return connected;
  },
  factoryRouting: async () => ({ rules: [] }),
  listBackends: async () => {
    if (window.catalogFails) throw new Error("Catalog read failed");
    return { fetchedAt: 1000, backends: [] };
  },
  ...(params.has("messaging") ? {
    getMessagingPlatformStatuses: async () => {
      window.messagingStatusReads = (window.messagingStatusReads ?? 0) + 1;
      return platforms.map((platform) => ({ platform, health: "enabled", changedAt: 1000 }));
    },
    onMessagingPlatformStatusEvent: () => () => undefined,
  } : {}),
  // `delayed`: main reports the failure in a broadcast once the test calls
  // `finishDiscovery`. `persisted`: the mount read returns an earlier failed
  // run once the test calls `finishRead`. `catalog`: the run succeeds, and the
  // catalog re-read after it fails once the test sets `catalogFails`.
  onProviderCatalogRefresh: (listener: (state: ProviderCatalogRefreshState) => void) => {
    window.finishDiscovery = () => listener(
      refreshFailure === "catalog" ? succeededRun(2) : failedRun(2),
    );
    return () => undefined;
  },
  ...(refreshFailure === "persisted" ? {
    readProviderCatalogRefresh: async () => {
      await new Promise<void>((resolve) => { window.finishRead = resolve; });
      return { state: failedRun(1) };
    },
  } : {}),
  startProviderCatalogRefresh: async () => {
    if (refreshFailure === "start") throw new Error("Cannot start discovery");
    const run = { runId: 1, revision: 1, startedAt: Date.now() };
    if (refreshFailure === "provider") return failedRun(1);
    return {
      ...run, status: "running",
      providers: [{ id: "codex", label: "Codex", status: "running" }],
    };
  },
  cancelProviderCatalogRefresh: async () => {
    if (refreshFailure === "cancel") throw new Error("Cannot stop discovery");
    return {
      state: {
        runId: 1, revision: 2, status: "cancelled", startedAt: Date.now(),
        providers: [{ id: "codex", label: "Codex", status: "cancelled" }],
      },
    };
  },
  listMcpConnections: async () => ({ connections, linearPasteImages: true }),
  listMcpConnectionTools: async (request: { connectionId: string }) => request.connectionId === "console"
    ? {
        connectionId: request.connectionId,
        tools: ["list_workspaces", "list_apps", "get_app", "create_app", "reserve_version", "preview_version", "promote_version", "rollback_version"],
        fetchedAt: 1,
        serverName: "PwrApps",
        access: consoleAccess,
      }
    : {
        connectionId: request.connectionId,
        tools: ["list_issues", "get_issue", "save_issue", "list_projects", "save_comment"],
        fetchedAt: 1,
      },
  listCodexMcpServers: async () => ({ codexHome: "/fixture/.codex", detail: "toolsAndAuthOnly", servers: [] }),
  setLinearPasteImages: async () => undefined,
  setMcpConnectionEnabled: async () => undefined,
  updateMcpConnection: async (request: { connectionId: string }) => ({
    connectionId: request.connectionId,
    connection: connections.find((connection) => connection.id === request.connectionId)!,
  }),
  setMcpConnectionSelectForNewThreads: async () => undefined,
  setMcpConnectionToolApproval: async () => undefined,
  setMcpConnectionProjectToolApproval: async () => undefined,
  // The setters answer nothing the pane reads back; the rows re-read the list.
  ...(enterpriseHosts
    ? {
        discoverGithubEnterpriseAccounts: async () => ({
          state: "ready" as const,
          servers: [
            { host: "ghe.example.com", accounts: ["alice", "build-bot"], activeLogin: "alice" },
            { host: "ghe.design.example", accounts: ["dana"], activeLogin: "dana" },
          ],
        }),
      }
    : {}),
} as unknown as DesktopApi;

/** Settings → Network & Proxy: every card on the pane, nothing overflowing or covered. */
function checkNetworkProxyInvariants() {
  const content = document.querySelector<HTMLElement>(".settings-content");
  if (!content) throw new Error("Settings content not found");
  const cards = [...content.querySelectorAll<HTMLElement>(".settings-panel")];
  const violations: InvariantViolation[] = [];
  let hitTestedControls = 0;
  for (const card of cards) {
    violations.push(...checkNoHorizontalOverflow(card, { surface: "network-proxy" }).violations);
    const hits = checkInteractiveHitTests(card, { surface: "network-proxy", clipElement: card, probeCorners: true });
    violations.push(...hits.violations);
    hitTestedControls += hits.checked;
  }
  const actions = content.querySelector<HTMLElement>(".network-proxy__actions");
  if (actions) {
    violations.push(...checkNoHorizontalOverflow(actions, { surface: "network-proxy-actions" }).violations);
    const hits = checkInteractiveHitTests(actions, { surface: "network-proxy-actions", clipElement: actions, probeCorners: true });
    violations.push(...hits.violations);
    hitTestedControls += hits.checked;
  }
  return {
    cards: cards.length,
    protectedChips: content.querySelectorAll(".network-proxy__chip--protected").length,
    hitTestedControls,
    violations,
  };
}

/**
 * Settings → Plugins & MCPs → PwrAgent gateway: the status strip and the
 * managed connection rows. Each switch, select or button that a row's policy
 * or the strip pins to the end must end its row; nothing overflows or hides
 * another control.
 */
function checkMcpGatewayInvariants() {
  const section = document.querySelector<HTMLElement>(".mcp-gateway-status")?.closest<HTMLElement>(".settings-panel") ?? null;
  if (!section) throw new Error("PwrAgent gateway section not found");
  const overflow = checkNoHorizontalOverflow(section, { surface: "mcp-gateway" });
  const hits = checkInteractiveHitTests(section, { surface: "mcp-gateway", clipElement: section, probeCorners: true });
  const violations: Array<InvariantViolation | { invariant: "control-ends-row" | "row-name-readable"; surface: string; target: string; detail: string }> = [
    ...overflow.violations,
    ...hits.violations,
  ];

  // Controls that end their row: the strip's switch, and each drawer policy
  // row's switch. A row lays out label-first in a grid, so its control's
  // right edge is the row's content-box right edge.
  let endChecks = 0;
  const ends: Array<[HTMLElement, HTMLElement]> = [];
  const strip = section.querySelector<HTMLElement>(".mcp-gateway-status");
  const stripSwitch = strip?.querySelector<HTMLElement>(":scope > [role=switch]");
  if (strip && stripSwitch) ends.push([strip, stripSwitch]);
  for (const item of section.querySelectorAll<HTMLElement>(".settings-mcp-row__policy-item")) {
    const control = item.querySelector<HTMLElement>(":scope > [role=switch]");
    if (control) ends.push([item, control]);
  }
  // A row's own thread switches, Enabled then In new threads: the last ends
  // the row's header line, wrapped under the name or beside it.
  for (const main of section.querySelectorAll<HTMLElement>("article.settings-mcp-row .settings-mcp-row__main")) {
    const switches = main.querySelectorAll<HTMLElement>(".settings-mcp-row__offer [role=switch]");
    const last = switches[switches.length - 1];
    if (last) ends.push([main, last]);
  }
  for (const [row, control] of ends) {
    const style = getComputedStyle(row);
    const rowRight = row.getBoundingClientRect().right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
    const controlRect = control.getBoundingClientRect();
    endChecks += 1;
    if (Math.abs(controlRect.right - rowRight) > 1) {
      violations.push({
        invariant: "control-ends-row",
        surface: "mcp-gateway",
        target: describeElement(control),
        detail: `control right ${controlRect.right.toFixed(1)} vs row content right ${rowRight.toFixed(1)}`,
      });
    }
  }

  // Each row's name, the disclosure that opens it, stays readable: it once
  // squeezed to 0px beside a lapsed sign-in's buttons. A name may ellipsize
  // only after the tool count beside it has yielded, and keeps 120px.
  let namesChecked = 0;
  const shownWidth = (element: HTMLElement, clip: HTMLElement) => Math.max(0,
    Math.min(element.getBoundingClientRect().right, clip.getBoundingClientRect().right)
    - element.getBoundingClientRect().left);
  for (const name of section.querySelectorAll<HTMLElement>("article.settings-mcp-row .settings-mcp-row__name")) {
    const toggle = name.closest<HTMLElement>(".settings-mcp-row__toggle")!;
    const meta = toggle.querySelector<HTMLElement>(".settings-mcp-row__meta");
    namesChecked += 1;
    const shown = shownWidth(name, toggle);
    if (shown + 2 >= name.scrollWidth) continue;
    const metaShown = meta ? shownWidth(meta, toggle) : 0;
    if (shown < 120 || metaShown > 1) {
      violations.push({
        invariant: "row-name-readable",
        surface: "mcp-gateway",
        target: describeElement(name),
        detail: `row name shows ${shown.toFixed(1)}px of ${name.scrollWidth}px while its tool count shows ${metaShown.toFixed(1)}px`,
      });
    }
  }

  // Keyboard focus on the strip's switch stays inside the section.
  if (stripSwitch) {
    stripSwitch.focus({ focusVisible: true } as FocusOptions);
    violations.push(...checkFocusRingContainment(stripSwitch, section, {
      surface: "mcp-gateway",
      alreadyFocused: true,
      requireFocusVisible: false,
    }));
    stripSwitch.blur();
  }

  return {
    violations,
    checkedControls: overflow.checkedControls,
    hitTestedControls: hits.checked,
    endChecks,
    namesChecked,
    policyRows: section.querySelectorAll(".settings-mcp-row__policy-item").length,
    rows: section.querySelectorAll("article.settings-mcp-row").length,
  };
}

/**
 * The window title bar and the bar that opens the Providers list: nothing
 * overflows, every control is the topmost element at its corners, and
 * neither Refresh all providers nor Set up an agent covers the status line
 * beside them.
 */
function checkProviderCatalog() {
  const violations: Array<InvariantViolation | { invariant: "action-covers-text"; surface: string; target: string; detail: string }> = [];
  let checked = 0;
  for (const surface of [".settings-titlebar", ".settings-content .provider-catalog__bar"]) {
    const root = document.querySelector<HTMLElement>(surface);
    if (!root) throw new Error(`${surface} not found`);
    const overflow = checkNoHorizontalOverflow(root, { surface });
    const hits = checkInteractiveHitTests(root, { surface, clipElement: root, probeCorners: true });
    violations.push(...overflow.violations, ...hits.violations);
    checked += hits.checked;
  }
  const status = document.querySelector<HTMLElement>(".provider-catalog__status")!;
  const s = status.getBoundingClientRect();
  const buttons = document.querySelectorAll<HTMLElement>(".provider-catalog__actions > button");
  for (const button of buttons) {
    const b = button.getBoundingClientRect();
    if (b.left < s.right && s.left < b.right && b.top < s.bottom && s.top < b.bottom) {
      violations.push({
        invariant: "action-covers-text",
        surface: "provider-catalog__bar",
        target: describeElement(button),
        detail: `button covers ${describeElement(status)}`,
      });
    }
  }
  return { checked, actions: buttons.length, violations };
}

/**
 * The open pane's heading: its help text keeps at least `minHelpWidth` (or
 * the whole heading, when that is narrower) however many buttons the action
 * slot carries; no button covers the title or the help text, overflows, or
 * is hidden; and the buttons drop below the text only when they do not fit
 * beside it.
 */
function checkSettingsHeading(minHelpWidth: number) {
  const head = document.querySelector<HTMLElement>(".settings-content .settings-head");
  if (!head) throw new Error("Settings page heading not found");
  const text = head.querySelector<HTMLElement>(".settings-head__text")!;
  const help = head.querySelector<HTMLElement>(".settings-head__help");
  const action = head.querySelector<HTMLElement>(".settings-head__action");
  const overflow = checkNoHorizontalOverflow(head, { surface: "settings-head" });
  const hits = checkInteractiveHitTests(head, { surface: "settings-head", clipElement: head, probeCorners: true });
  const violations: Array<InvariantViolation | { invariant: "help-readable" | "action-covers-text" | "needless-wrap"; surface: string; target: string; detail: string }> = [
    ...overflow.violations,
    ...hits.violations,
  ];
  const headWidth = head.clientWidth;
  const helpWidth = help?.getBoundingClientRect().width ?? 0;
  // `max-width: none` parses as NaN, which would pass every width.
  const helpMaxValue = help ? parseFloat(getComputedStyle(help).maxWidth) : 0;
  const helpMax = Number.isFinite(helpMaxValue) ? helpMaxValue : Infinity;
  if (help && helpWidth + 1 < Math.min(minHelpWidth, headWidth, helpMax)) {
    violations.push({
      invariant: "help-readable",
      surface: "settings-head",
      target: describeElement(help),
      detail: `help text is ${helpWidth.toFixed(1)}px wide in a ${headWidth}px heading`,
    });
  }
  const buttons = action ? [...action.querySelectorAll<HTMLElement>("button")] : [];
  const textParts = [...text.children] as HTMLElement[];
  for (const button of buttons) {
    const b = button.getBoundingClientRect();
    for (const part of textParts) {
      const t = part.getBoundingClientRect();
      if (b.left < t.right && t.left < b.right && b.top < t.bottom && t.top < b.bottom) {
        violations.push({
          invariant: "action-covers-text",
          surface: "settings-head",
          target: describeElement(button),
          detail: `button covers ${describeElement(part)}`,
        });
      }
    }
  }
  // The slot's one-line width, from its items' own boxes and its gaps. An
  // item can be a wrapper around buttons, so count items, not buttons.
  const wrapped = action ? action.getBoundingClientRect().top >= text.getBoundingClientRect().bottom - 1 : false;
  if (action && wrapped) {
    const gap = parseFloat(getComputedStyle(head).columnGap) || 0;
    const actionGap = parseFloat(getComputedStyle(action).columnGap) || 0;
    const items = [...action.children] as HTMLElement[];
    const oneLine = items.reduce((sum, item) => sum + item.getBoundingClientRect().width, 0)
      + actionGap * Math.max(0, items.length - 1);
    if (minHelpWidth + gap + oneLine + 1 < headWidth) {
      violations.push({
        invariant: "needless-wrap",
        surface: "settings-head",
        target: describeElement(action),
        detail: `${oneLine.toFixed(1)}px of actions dropped below the text in a ${headWidth}px heading`,
      });
    }
  }
  return {
    violations,
    buttons: buttons.length,
    headWidth,
    helpWidth,
    hitTested: hits.checked,
    title: head.querySelector(".settings-head__title")?.textContent ?? "",
    wrapped,
  };
}

declare global {
  interface Window {
    checkConnectSetupHits: typeof checkConnectSetupHits;
    checkConnectLayout: typeof checkConnectLayout;
    connectProgress?: string[];
    finishProvision?: (failure?: string) => void;
    provisionFailed?: boolean;
    finishZone?: () => void;
    finishAuthorization?: () => void;
    finishCheck?: () => void;
    checkSettingsHeading: typeof checkSettingsHeading;
    checkModelSelectorHits: () => ReturnType<typeof checkInteractiveHitTests>;
    catalogFails?: boolean;
    finishDiscovery?: () => void;
    finishRead?: () => void;
    noticeMessage?: string;
    checkProviderCatalog: typeof checkProviderCatalog;
    mcpGatewayInvariants?: { check: typeof checkMcpGatewayInvariants };
    networkProxyInvariants?: { check: typeof checkNetworkProxyInvariants };
    settingsNavFixture?: { selectSection: (section: SettingsSection) => void };
    /** How many times Settings read the messaging platform statuses. */
    messagingStatusReads?: number;
  }
}
function checkConnectSetupHits() {
  const frame = document.querySelector(".guided-setup");
  if (!frame) throw new Error("Connect setup did not open");
  return checkInteractiveHitTests(frame, { surface: "Connect over Settings", clipElement: frame });
}
window.checkConnectSetupHits = checkConnectSetupHits;

const CONNECT_CONTROLS = "button, input, textarea, select, [role=switch], .settings-copyvalue, .connect-host";
/**
 * Spacing, overflow and gap laws for a Connect surface (`selector`): the
 * wizard (`.guided-setup`) or the Settings card (`#settings-section-connect`
 * or whatever wraps it). Every stack of Connect content keeps 8px between
 * blocks, and no text sits closer than 6px to a control.
 */
function checkConnectLayout(selector: string) {
  const root = document.querySelector(selector);
  if (!root) throw new Error(`${selector} is not on the page`);
  const surface = `Connect ${selector}`;
  const stacks = [...root.querySelectorAll(".cloudflare-setup, .connect-gateway, .cloudflare-setup__notice, .cloudflare-setup__funnel .automation-stage__body")];
  if (root.matches(".connect-gateway")) stacks.unshift(root);
  const gaps = stacks.map(stack => checkStackedSectionGaps(stack, { surface, minGap: 8 }));
  const clearance = checkTextControlClearance(root, { surface, minGap: 6, controlSelector: CONNECT_CONTROLS });
  const overflow = checkNoHorizontalOverflow(root, { surface });
  return {
    violations: [...gaps.flatMap(gap => gap.violations), ...clearance.violations, ...overflow.violations],
    checkedStacks: stacks.length,
    checkedGapPairs: gaps.reduce((sum, gap) => sum + gap.checkedPairs, 0),
    checkedClearancePairs: clearance.checkedPairs,
  };
}
window.checkConnectLayout = checkConnectLayout;
window.mcpGatewayInvariants = { check: checkMcpGatewayInvariants };
window.networkProxyInvariants = { check: checkNetworkProxyInvariants };
window.checkProviderCatalog = checkProviderCatalog;
window.checkSettingsHeading = checkSettingsHeading;
window.checkModelSelectorHits = () => checkInteractiveHitTests(
  document.querySelector(".model-selectors__dry-run")!,
  { surface: "Dry run", clipElement: document.querySelector(".settings-content") },
);

// `?appearance=1`: General draws its Appearance card, which needs a live
// appearance controller. The setters change nothing; the card is under test.
const appearanceController: AppearanceController | undefined = params.get("appearance") === "1"
  ? {
      appearance: { ...DEFAULT_APPEARANCE, resolvedTheme: "dark" },
      setTheme: () => undefined,
      setDarkTheme: () => undefined,
      setLightTheme: () => undefined,
      setDensity: () => undefined,
      setSidebarTextSize: () => undefined,
      setTranscriptTextSize: () => undefined,
      setCalmMotion: () => undefined,
      setFonts: () => undefined,
      setAppearance: () => undefined,
    }
  : undefined;

// Settings fills a window-height flex parent in the app, which is what bounds
// the nav's lane; without one the lane grows to its content and never scrolls.
// `?shell=1` draws it inside the app shell's own frame and layer markup
// instead, so every box between the window and the pane is the app's.
// `?sheet=1` draws it as the app does today: the Settings sheet over the
// shell, in the sheet presentation.
const inSheet = params.get("sheet") === "1";
const inShell = inSheet || params.get("shell") === "1";
const sheetLayerRef = { current: null as HTMLDivElement | null };
const root = document.getElementById("root")!;
root.style.cssText = inShell ? "display: contents;" : "display: flex; height: 100vh;";
document.body.style.margin = "0";

const reactRoot = createRoot(root);
function renderSection(section: SettingsSection | null) {
  const screen = (
    <SettingsScreen
      key={section ?? "default"}
      appearanceController={section ? appearanceController : undefined}
      cachedBackends={section === "saved-prompts" ? [{
        kind: "codex", label: "Codex", available: true,
        launchpadOptions: { models: [{ id: "amber", label: "Amber" }, { id: "blue", label: "Blue" }] },
      } as BackendSummary] : undefined}
      desktopApi={section ? desktopApi : undefined}
      initialSection={section ?? undefined}
      presentation={inSheet ? "sheet" : undefined}
      settings={settings}
      onShowNotice={(notice) => { window.noticeMessage = notice.message; }}
      onClose={() => undefined}
    />
  );
  reactRoot.render(inShell ? (
    <div className="app-shell">
      <aside className="sidebar" />
      <main className="app-main" />
      {inSheet ? (
        <SettingsSheet layerRef={sheetLayerRef} onClose={() => undefined}>{screen}</SettingsSheet>
      ) : (
        <div className="app-shell__settings-layer" tabIndex={-1}>{screen}</div>
      )}
    </div>
  ) : params.has("notice") ? <>{screen}<TokenNotice /></> : screen);
}
window.settingsNavFixture = {
  selectSection(section) {
    renderSection(section);
  },
};
renderSection(pane);
