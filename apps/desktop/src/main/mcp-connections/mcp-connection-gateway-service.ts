import { DelimitedTextReader } from "../delimited-text-reader.js";
import { resolveMainEntryPath, runtimeResourcesPath } from "../runtime-resources";
import { externalLinks as shell } from "../owner-host";
import { usesManagedAcpConnectionGateway } from "../acp/acp-agent-capabilities";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connect,
  createServer,
  type Server as NetServer,
  type Socket,
} from "node:net";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type {
  CallToolResult,
  ClientCapabilities,
  ElicitRequestParams,
  ElicitResult,
  InitializeResult,
  McpError,
  Notification,
  Progress,
  Root,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { isMcpError, isStreamableHttpError, loadedMcpTypes, mcpClient, mcpClientStreamableHttp, mcpTypes } from "./mcp-sdk";
import { McpInitializationTransport } from "./mcp-initialization-transport";
import { McpDiscovery, discoveryFailure, isMcpDiscoveryError, mcpDiscoveryContext, mcpDiscoveryPhaseContext, mcpRequestSignalContext, waitForMcp } from "./mcp-discovery";
import { listedMcpSkills, offersMcpSkills, skillsAwareInstructions } from "./mcp-skills-relay";
import { createRemoteMcpTransport, listUpstreamTools, McpModernTransport, McpStdioEventProbes } from "./mcp-modern-transport";
import { MAX_MCP_CONTEXT_RESULT_BYTES, mcpContextMethods, parseMcpContextRequest, type McpContextRequest } from "./mcp-gateway-context";
import { unrelayedMcpCapabilities } from "./mcp-bridge-capabilities";
import { createBoatHttpFetch } from "./boat-api";
import { BoatConnection, type BoatSessionScope } from "./boat-connection";
import type { BoatTunnelRuntime } from "./boat-port-forward";
import type { BoatWorkspaceGit } from "./boat-workspace";
import { BoatSignIn } from "./boat-sign-in";
import {
  McpStdioLaunchError,
  OwnedStdioClientTransport,
  describeStdioStartFailure,
  normalizeStdioLaunchInput,
  resolveStdioExecutable,
  resolveStdioLaunch,
  type StdioSpawn,
} from "./mcp-stdio-launch";
import { McpStdioSecretVault, type McpStdioSecretSettings } from "./mcp-stdio-secret-vault";
import { McpRemoteSecretVault, type McpRemoteConnectionSecrets, type McpRemoteSecretSettings } from "./mcp-remote-secret-vault";
import {
  createRemoteHeadersFetch,
  prepareRemoteHttpHeaders,
  resolveRemoteHttpHeaders,
} from "./mcp-http-headers";
import {
  parsePastedOAuthCallbackUrl,
  prepareRemoteOAuthClient,
} from "./mcp-oauth-client-policy";
import {
  extractServerInfoIconSrc,
  McpServerIconCache,
  stdioIconCacheKey,
} from "./mcp-server-icons";
import {
  ConnectionRpcClient,
  type RpcResponse as BridgeResponse,
  isStaleGatewayTool,
  staleGatewayTool,
  McpToolReauthorized,
  PROGRESS_WIRE_OPT_IN,
  bridgeProgress,
} from "./mcp-connection-rpc-client";
import {
  ELICITATION_WIRE_OPT_IN,
  UPSTREAM_THREAD_ELICITATION_CAPABILITIES,
  URL_ELICITATION_WIRE_OPT_IN,
  elicitationUnavailable,
  type ElicitationRoute,
} from "./mcp-elicitation-relay";
import {
  buildUpstreamRoots,
  readRelayedRoots,
  rootsFingerprint,
  type ThreadRootDirectory,
} from "./mcp-upstream-roots";
import {
  ElicitationWireChannel,
  UpstreamElicitationRoutes,
  verbatimElicitRequestSchema,
} from "./mcp-upstream-elicitation";
import { eventDiscoveryDelayNotice, gatewayToolRevision, validateGatewayArguments, type McpGatewayCatalog, type McpGatewayTool, type McpGatewayInvocation } from "./mcp-gateway-catalog";
import {
  McpGatewayCatalogCache,
  isGatewayCatalogInvalidatedError,
  type GatewayCatalogPayload,
} from "./mcp-gateway-catalog-cache";
import { findMcpAccessReportTool, mayReadMcpAccessUnasked, parseMcpAccessReport } from "./mcp-connection-access";
import {
  PWRSNAP_MCP_CONNECTION_ID,
  PWRGIT_MCP_CONNECTION_ID,
  BOAT_MCP_CONNECTION_ID,
  isBoatSignInMethod,
  isBoatSandboxPort,
  isBoatThreadSandboxAction,
  type BoatLinkTarget,
  type BoatThreadSandbox,
  type ChangeThreadBoatSandboxRequest,
  type ListThreadBoatSandboxesRequest,
  type ListThreadBoatSandboxesResponse,
  type BoatSandboxPolicy,
  type BoatSignInMethod,
  type OpenBoatLinkResponse,
  isBuiltInMcpConnectionId,
  isActiveDiscoveryAuthFailure,
  isMcpConnectionToolApproval,
  type CreateMcpConnectionRequest,
  type McpHttpHeaderInput,
  type McpOAuthClientInput,
  type ResolveMcpConnectionIconsRequest,
  type ResolveMcpConnectionIconsResponse,
  type SubmitMcpAuthorizationCallbackRequest,
  type ListMcpConnectionToolsRequest,
  type ListMcpConnectionToolsResponse,
  type ProbeMcpConnectionRequest,
  type ReadMcpIpcBearerTokenStateRequest,
  type ReadMcpIpcBearerTokenStateResponse,
  type ProbeMcpConnectionResponse,
  type ScanAgentMcpConfigsRequest,
  type ScanAgentMcpConfigsResponse,
  type CopyAgentMcpConfigRequest,
  type CopyAgentMcpConfigsRequest,
  type CopyAgentMcpConfigsResponse,
  type UpdateMcpConnectionRequest,
  type McpConnectionRecord,
  type McpConnectionStatus,
  type McpThreadSessionState,
  type McpThreadEventDiscovery,
  type McpThreadSessionStates,
  type McpConnectionsChangedEvent,
  type McpConnectionToolApproval,
  type McpStdioLaunch,
  type McpStdioLaunchInput,
  type TestMcpStdioConnectionRequest,
  type TestMcpStdioConnectionResponse,
  type ConnectPwrSnapResponse,
  type OpenPwrSnapResponse,
  type PwrSnapConnectionStatus,
} from "@pwragent/shared/contracts/mcp-connections";
import { isMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import { isAcpBackendId, isAppServerBackendKind, buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { GithubEnterpriseDiscovery } from "@pwragent/shared/contracts/settings";
import {
  GITHUB_MCP_LOCAL_PROGRAM,
  GITHUB_MCP_PUBLIC_HOST,
  GITHUB_MCP_TOKEN_ENV,
  canonicalGithubMcpHost,
  describeGithubMcpAccount,
  githubMcpAccountUsable,
  githubMcpDeployment,
  githubMcpHost,
  githubMcpHostHasPort,
  githubMcpHostedUrl,
  githubMcpLocalArgs,
  isGithubMcpAccountSource,
  isGithubMcpServerLocation,
  isReservedGithubMcpHost,
  normalizeGithubMcpToolsets,
  type GithubMcpAccountCheck,
  type GithubMcpDiscoveredEnterpriseHost,
  type GithubMcpSettings,
  type GithubMcpSettingsInput,
  type GithubMcpTestProblem,
  type InspectGithubMcpSetupRequest,
  type InspectGithubMcpSetupResponse,
  type TestGithubMcpConnectionRequest,
  type TestGithubMcpConnectionResponse,
} from "@pwragent/shared/github-mcp";
import { MAX_TRANSCRIPT_IMAGE_BYTES } from "@pwragent/shared/transcript-image-sources";
import { isSafeExternalOpenUrl } from "../external-url-policy";
import { getMainLogger } from "../log";
import { resolveActiveProfileName } from "../profile";
import {
  getRuntimeLeaseManager,
  type RuntimeLeaseManager,
  type RuntimeLeaseHolder,
} from "../runtime-lease-manager";
import { getDesktopSettingsService } from "../settings/desktop-settings-singleton";
import { getAppStateMode } from "../storage/desktop-runtime-storage";
import { desktopMcpConnectionSelectionStorage, desktopThreadSandboxes } from "../storage/desktop-mcp-connection-storage";
import type { ThreadSandboxStorage } from "@pwragent/owner-core/mcp-connection-storage";
import type { SandboxCleanupTransport } from "./sandbox-pr-cleanup";
import {
  McpConnectionRegistry,
} from "./mcp-connection-registry";
import {
  McpConnectionBrokerDiscovery,
  type McpConnectionBrokerRecord,
} from "./mcp-connection-broker-discovery";
import {
  McpCredentialVault,
} from "./mcp-credential-vault";
import { McpBrowserSignIn } from "./mcp-browser-sign-in";
import { isMcpAuthFailureMessage } from "./codex-auth-failed-mcp-tracker";
import { McpOAuthSessionCoordinator, McpReauthorizationRequiredError } from "./mcp-oauth-session-coordinator";
import {
  PWRSUITE_RELAY_MIN_VERSION,
  defaultPwrSuiteInstallPaths,
  findPwrSuiteRelay,
  isPwrSuiteEndpointListening,
  type PwrSuiteRelayApp,
} from "./pwrsuite-relay";
import { createMcpSafeFetch } from "./mcp-safe-fetch";
import {
  GithubMcpAccountStatusCache,
  checkGithubMcpAccount,
  githubMcpHostedFetch,
  normalizeGithubMcpToken,
  readGithubMcpToken,
  sameGithubMcpAccount,
  type GithubMcpTokenSources,
} from "./github-mcp-account";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { pickProxyEnvironment } from "@pwragent/shared/network-proxy";
import { discoverGhCommands } from "../settings/gh-discovery";
import { discoverGithubEnterpriseAccounts, readEnterpriseGithubToken } from "../pr-status/github-enterprise-auth";
import { readGithubDotComAuthToken } from "../pr-status/github-graphql-client";
import { PwrSnapMediaLinks, readPwrSnapImageContents, type PwrSnapMediaRead } from "./pwrsnap-media-links";
import { RelaySessionPool } from "./mcp-relay-session-pool";
import { createMcpIpcTransport, normalizeMcpIpcBearerToken } from "./mcp-ipc-http";
import { mcpServerInfoDisplayName, probeMcpConnectionUrl } from "./mcp-connection-probe";
import {
  resolveAgentMcpCopyRequest,
  resolveAgentMcpCopyRequests,
  scanAgentMcpConfigs as scanExternalAgentMcpConfigs,
} from "./agent-mcp-import";
import {
  MCP_GATEWAY_CATALOG_TTL_MS,
  MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS,
  MCP_CONNECTION_PROBE_TIMEOUT_MS,
  MCP_CONNECTION_TOOL_LIST_TIMEOUT_MS,
  MCP_SKILLS_INDEX_MAX_PAGES,
  MCP_SKILLS_INDEX_TIMEOUT_MS,
  MCP_CONNECTION_TOOL_MAX_TOTAL_TIMEOUT_MS,
  MCP_CONNECTION_TOOL_TIMEOUT_MS,
} from "./mcp-connection-timeouts";

const connectionLog = getMainLogger("pwragent:mcp-connections");
const PWRSNAP_DOWNLOAD_URL =
  "https://github.com/pwrdrvr/PwrSnap/releases/latest";

/** Why a PwrSuite app with no relay cannot be used: it predates local IPC. */
export function pwrSuiteUpdateDetail(app: PwrSuiteRelayApp): string {
  const name = app === "pwrsnap" ? "PwrSnap" : "PwrGit";
  return `Update ${name} to ${PWRSUITE_RELAY_MIN_VERSION[app]} or later, then turn on Local Agent Access.`;
}
const PWRSNAP_NOT_LISTENING_DETAIL =
  "Open PwrSnap and turn on Local Agent Access to connect agents.";
const OAUTH_CALLBACK_TIMEOUT_MS = 5 * 60_000;
const MAX_RPC_LINE_BYTES = 1024 * 1024;
/** An owner answering a PwrSnap image read sends the image itself. */
const MAX_PWRSNAP_MEDIA_RESPONSE_BYTES = Math.ceil(MAX_TRANSCRIPT_IMAGE_BYTES / 3) * 4 + 4096;
const PWRSNAP_MEDIA_READ_TIMEOUT_MS = 15_000;
const MAX_RPC_CONNECTIONS = 32;
/**
 * Attach sockets are held for a bridge child's whole life, one per thread
 * per managed connection, so they are bounded apart from the in-flight RPC
 * sockets rather than allowed to use up their 32 slots.
 */
const MAX_BRIDGE_ATTACHMENTS = 1_024;
// Cursors are opaque. Servers can reuse even an empty string across pages.
// Bound each read by its deadline and page count, and only publish complete lists.
const MAX_TOOL_LIST_PAGES = 20;
const MAX_SERVER_INSTRUCTIONS_CHARS = 2_000;
/**
 * After a session's skills/list fails or stalls, searches leave its skills
 * out for this long rather than wait out the read again on every search.
 */
const MCP_SKILLS_SEARCH_RETRY_MS = 60_000;

/**
 * A server may offer only skills and resources. One whose capabilities name
 * no tools is not asked for them, as its native bridge advertises none; the
 * method may not exist there at all. Unknown capabilities still list.
 */
function serverListsTools(capabilities: { tools?: unknown } | undefined): boolean {
  return !capabilities || Boolean(capabilities.tools);
}
/**
 * How long a Settings test waits for a local command to answer the MCP
 * handshake and list its tools. A first `npx -y` run downloads the package,
 * so this is longer than the URL probe.
 */
const STDIO_TEST_TIMEOUT_MS = 30_000;
/** Threads whose roots the owner holds, and this instance reports. */
const MAX_ROOT_THREADS = 512;
/** A registration repeats this often during a turn; directory changes do not wait for it. */
const ROOTS_REFRESH_INTERVAL_MS = 10_000;
/** Links one session's host opened whose completion it may still be told of. */
const MAX_OPENED_URL_ELICITATIONS = 32;
/** Sign-in links a `-32042` tool error may show the person, one at a time. */
const MAX_REQUIRED_URL_ELICITATIONS = 3;
const GATEWAY_OFF_ERROR =
  "The PwrAgent MCP gateway is turned off. Turn it on in Settings → Plugins & MCPs to use managed connections.";

type AutomationSelection = {
  backend: AppServerBackendKind;
  threadId: string;
  /** The automation explicitly named this connection in its allowlist. */
  granted: boolean;
};

type BridgeGrant = {
  /** Only a registration issued by thread creation, until bound or revoked. */
  pendingSelection?: true;
  /** Headless runs inherit the Agent's selection plus explicit run grants. */
  automation?: AutomationSelection;
  connectionId: string;
  threadId?: string;
  /**
   * The backend of a native bridge's thread. A gateway scope names its own;
   * a bare thread id does not, and roots are read per backend and thread.
   */
  backend?: AppServerBackendKind;
};

const NO_BOAT_SCOPE: BoatSessionScope = {
  role: "none",
  ownedSandboxIds: () => new Set(),
  recordOwned: () => undefined,
  forgetOwned: () => undefined,
};

function bindBridgeGrant(grant: BridgeGrant, threadId: string, automation: unknown): void {
  // Only the owner control plane binds a run. Never take its selection
  // from a tool request or replace a regular thread's saved selection.
  if (grant.automation && grant.threadId !== threadId) throw new Error("Cannot rebind an automation's MCP grant.");
  if (automation !== undefined) {
    const value = automation as Partial<AutomationSelection> | null;
    if (grant.pendingSelection || grant.threadId || grant.backend !== "codex"
      || typeof value?.backend !== "string" || !isAppServerBackendKind(value.backend)
      || typeof value.threadId !== "string" || !value.threadId
      || typeof value.granted !== "boolean") {
      throw new Error("Invalid MCP automation binding.");
    }
    grant.automation = { backend: value.backend, threadId: value.threadId, granted: value.granted };
  }
  delete grant.pendingSelection;
  grant.threadId = threadId;
}

type ThreadRootsScope = { backend: AppServerBackendKind; threadId: string };

// A native thread id is unique only on its backend. Gateway and cleanup
// scopes carry their backend in the scope string itself.
function bridgeKey(connectionId: string, threadId: string, backend?: AppServerBackendKind): string {
  return JSON.stringify([connectionId, backend, threadId]);
}

/** What a thread session answers besides the operations it forwards. */
type UpstreamSessionHandlers = {
  /** Only a thread's session can reach a person, so only it takes forms and links. */
  onElicit?: UpstreamElicitHandler;
  /** Only a local command's thread session is told the thread's directories. */
  onListRoots?: (client: Client) => { roots: Root[] };
  onElicitationComplete?: (client: Client, elicitationId: string) => void;
};

type UpstreamSession = {
  activeOAuthRequests?: number;
  client: Client;
  transport: Transport;
};

type ThreadSessionObservation = McpThreadSessionStates & {
  denied?: Array<keyof McpThreadSessionStates>;
  eventDiscovery?: McpThreadEventDiscovery;
};

function stdioEventDiscovery(client: Client) {
  const upstream = client.transport instanceof McpInitializationTransport ? client.transport.inner : client.transport;
  return upstream instanceof McpModernTransport ? upstream.eventDiscovery : undefined;
}

/** Answers an upstream server's form for a thread session. */
type UpstreamElicitHandler = (
  client: Client,
  request: ElicitRequestParams,
  signal: AbortSignal,
) => Promise<ElicitResult>;

type BridgeRequest = {
  token?: unknown;
  brokerToken?: unknown;
  op?: unknown;
  params?: unknown;
  deadlineAt?: unknown;
  discoveryId?: unknown;
  /** The caller can answer the upstream server's forms on this socket. */
  elicitation?: unknown;
  /** The caller takes the upstream server's progress reports on this socket. */
  progress?: unknown;
  /** With `elicitation`, the caller can also show the upstream server's links. */
  urlElicitation?: unknown;
};

/**
 * Options for a tool call on the upstream session. A caller that takes
 * progress reports makes the SDK ask the server for them. Each report
 * restarts the call's timeout, up to an absolute cap; a server that stops
 * reporting still times out.
 */
function upstreamToolCallOptions(
  signal: AbortSignal | undefined,
  onProgress: ((progress: Progress) => void) | undefined,
): RequestOptions {
  return {
    ...(signal ? { signal } : {}),
    timeout: MCP_CONNECTION_TOOL_TIMEOUT_MS,
    ...(onProgress
      ? {
        onprogress: onProgress,
        resetTimeoutOnProgress: true,
        maxTotalTimeout: MCP_CONNECTION_TOOL_MAX_TOTAL_TIMEOUT_MS,
      }
      : {}),
  };
}

function cancelOnly(signal: AbortSignal | undefined): RequestOptions | undefined {
  return signal ? { signal } : undefined;
}

type ProfileOwnership =
  | { owned: true }
  | { owned: false; holder: RuntimeLeaseHolder };

export type McpConnectionBridgeServer = {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
};

export type McpConnectionBridgeRegistration = {
  server: McpConnectionBridgeServer;
  bindThread: (threadId: string, automation?: AutomationSelection) => void;
  revoke: () => void;
};

type GatewaySettings = Pick<
  ReturnType<typeof getDesktopSettingsService>,
  | "clearPwrSnapMcpCredential"
  | "clearMcpConnectionCredentials"
  | "resolveMcpConnectionCredentials"
  | "resolvePwrSnapMcpCredential"
  | "saveMcpConnectionCredentials"
  | "savePwrSnapMcpCredential"
  | "resolvePwrGitMcpCredential"
  | "clearPwrGitMcpCredential"
>;

type FetchLike = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export type McpConnectionGatewayServiceOptions = {
  /** Test seam: Boat's browser sign-in, which runs Boat's CLI. */
  boatSignIn?: BoatSignIn;
  boatTunnelRuntime?: BoatTunnelRuntime;
  boatGit?: BoatWorkspaceGit;
  /** Test seam: the sandbox rows PwrAgent's Boat server reads and writes. */
  threadSandboxes?: Pick<ThreadSandboxStorage, "recordCreated" | "pendingForThread" | "markOutcome">;
  /**
   * A thread's directories, read in the instance that runs the thread. The
   * backend registry sets it with `setThreadRootsResolver` when it is not
   * given here.
   */
  resolveThreadRoots?: (scope: ThreadRootsScope) => Promise<ThreadRootDirectory[]>;
  readGatewaySelection?: (context: { backend: AppServerBackendKind; threadId: string }) => Promise<string[]>;
  bridgeEntryPath?: string;
  fetchFn?: FetchLike;
  openExternal?: (url: string) => Promise<void>;
  openPath?: (path: string) => Promise<string>;
  resolveInstallPaths?: () => string[];
  /** Whether PwrSnap's local MCP socket or pipe accepts a connection. */
  isPwrSnapListening?: () => Promise<boolean>;
  /** Whether PwrGit's local MCP socket or pipe accepts a connection. */
  isPwrGitListening?: () => Promise<boolean>;
  /** Where PwrGit may be installed; its relay is found inside. */
  resolvePwrGitInstallPaths?: () => string[];
  settings?: GatewaySettings;
  registry?: McpConnectionRegistry;
  credentialVault?: McpCredentialVault;
  leaseManager?: Pick<
    RuntimeLeaseManager,
    "acquire" | "id" | "profile" | "release" | "snapshot" | "shouldRetryAcquisition"
  > | null;
  brokerDiscovery?: McpConnectionBrokerDiscovery;
  /** Profile-wide gateway switch; defaults to the desktop setting. */
  gatewayEnabled?: () => boolean;
  /** Secret environment values for local command connections. */
  stdioSecrets?: McpStdioSecretVault;
  /** Secret HTTP headers and OAuth client secrets for remote HTTP connections. */
  remoteSecrets?: McpRemoteSecretVault;
  /** Server-side MCP icon cache (`serverInfo.icons` + safe favicon data URLs). */
  serverIcons?: McpServerIconCache;
  /** Test seam: starts a local command's process. */
  stdioSpawn?: StdioSpawn;
  /**
   * The environment whose PATH resolves a bare program name and is handed to
   * local commands. Defaults to the login-shell environment Codex uses.
   */
  resolveStdioSearchEnv?: () => Promise<NodeJS.ProcessEnv>;
  /** How long a Settings test waits for a local command to answer. */
  stdioTestTimeoutMs?: number;
  /** Test seam: the `gh` executable, or undefined when none is installed. */
  findGh?: () => Promise<string | undefined>;
  /** Test seam: `gh`'s token for `host` (default `github.com`). Null or a throw means signed out. */
  readGhToken?: (command: string, host: string) => Promise<string | null>;
  /** Test seam: how long a GitHub row's account answer is reused (default a minute). */
  githubAccountTtlMs?: number;
  /** Test seam: enterprise hosts discovered via `gh auth status --json hosts`. */
  discoverEnterpriseAccounts?: () => Promise<GithubEnterpriseDiscovery>;
};

/**
 * A connection whose sessions are processes PwrAgent starts on this machine:
 * an operator's local command, or the relay PwrSnap or PwrGit ships. Each
 * session's process stops with the thread that used it and is never
 * restarted for it.
 */
function runsLocalProcess(connection: Pick<McpConnectionRecord, "kind">): boolean {
  return connection.kind === "stdio" || isPwrSuiteRelayKind(connection.kind);
}

function isPwrSuiteRelayKind(kind: McpConnectionRecord["kind"]): kind is PwrSuiteRelayApp {
  return kind === "pwrsnap" || kind === "pwrgit";
}

/**
 * Most PwrSnap or PwrGit sessions one connection opens. A tool call holds a
 * session to itself, so this many tool calls run at once; the next waits.
 */
const MAX_RELAY_SESSIONS = 8;

const ENDED_LOCAL_SESSION_ERROR =
  "The MCP desktop connection ended. Ask the operator to open its desktop app independently if needed, then Reconnect in the thread MCP access panel (or turn this connection off and on). Search tools again and reread relevant skills/resources. Never replay a write or reuse its approval.";

/**
 * What a request may do once a local session's process has ended.
 *
 * An operator's command that exits is never started again for the thread:
 * it may exit on every start. A PwrSnap or PwrGit relay ends whenever its
 * app quits, an update relaunch included. Every thread shares one pool of
 * relay sessions, so the pool opens again for any thread's own request once
 * the app answers on its socket or pipe: a new thread's tool discovery must
 * work after an update. The app grants the role on the relay's command line
 * without asking. An app that predates that still asks, so a delegated Job
 * Monitor, with no operator watching, never reopens it.
 */
export async function endedLocalSessionRestart(input: {
  kind: McpConnectionRecord["kind"];
  operation: unknown;
  delegated: boolean;
  /** Asked only for a relay request that may reopen it. */
  isAppListening: () => Promise<boolean>;
}): Promise<"restart" | "ended" | "app_closed"> {
  if (!isPwrSuiteRelayKind(input.kind) || input.delegated) return "ended";
  return await input.isAppListening() ? "restart" : "app_closed";
}

function endedRelaySessionError(app: PwrSuiteRelayApp, outcome: "ended" | "app_closed"): string {
  const name = app === "pwrsnap" ? "PwrSnap" : "PwrGit";
  return outcome === "app_closed"
    ? `${name} is not open, or its Local Agent Access is off, so this thread's ${name} session cannot start. Ask the operator to open ${name}, then call the tool again. Never replay a write or reuse its approval.`
    : `${name} closed, so its session ended. A Job Monitor cannot reopen it; the thread's own next ${name} request does once ${name} is open. Search tools again and reread relevant skills/resources. Never replay a write or reuse its approval.`;
}



/**
 * The page the browser lands on after the MCP server's authorization screen.
 * Exported for `oauth-callback-page.test.ts`: it is the only part of this
 * service a person ever looks at, and nothing else here renders markup.
 */
export function htmlResponse(
  title: string,
  detail: string,
  options: {
    /**
     * Picks the mark beside PwrAgent's. The two sister apps ship one; every
     * other connection is a remote server PwrAgent has no artwork for and
     * gets the lettered tile instead.
     */
    connectionId?: string;
    displayName?: string;
    liveStatus?: boolean;
    hasServerIcon?: boolean;
  } = {},
): string {
  const safeTitle = escapeHtml(title);
  const displayName = options.displayName ?? "MCP server";
  const safeDisplayName = escapeHtml(displayName);
  const connectionId = options.connectionId;
  const brandedMark = connectionId === PWRSNAP_MCP_CONNECTION_ID
    || connectionId === PWRGIT_MCP_CONNECTION_ID
      ? connectionId
      : undefined;
  const connectedTitle = JSON.stringify(
    `PwrAgent is connected to ${displayName}`,
  ).replaceAll("<", "\\u003c");
  const liveStatus = options.liveStatus === true;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <title>${safeTitle}</title>
  <!-- PwrAgent's own mark, not the server's: this window belongs to
       PwrAgent, and the tab is where someone looks to ask what opened it.
       Same route the diagram below draws from, so it needs no second asset
       and nothing new from this page's own img-src 'self' policy. -->
  <link rel="icon" type="image/png" href="/assets/pwragent.png">
  <style>
    :root { color-scheme: dark; font-family: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    body { min-height: 100vh; margin: 0; display: grid; place-items: center; overflow: hidden; color: #f7f4ef; background: #090909; }
    body::before { content: ""; position: fixed; inset: -25%; pointer-events: none; background: radial-gradient(circle at 28% 42%, rgba(235, 111, 32, .15), transparent 28%), radial-gradient(circle at 72% 42%, rgba(255, 153, 55, .11), transparent 30%); filter: blur(30px); }
    main { position: relative; width: min(880px, calc(100vw - 40px)); padding: 70px 42px 52px; text-align: center; }
    .eyebrow { margin: 0 0 18px; color: #f1883a; font-size: 12px; font-weight: 760; letter-spacing: .18em; text-transform: uppercase; }
    h1 { margin: 0; font-size: clamp(34px, 5.5vw, 64px); line-height: 1.02; letter-spacing: -.045em; }
    .detail { max-width: 610px; margin: 20px auto 0; color: #aaa49d; font-size: 17px; line-height: 1.55; }
    .connection { display: grid; grid-template-columns: 138px minmax(140px, 1fr) 138px; align-items: center; gap: 22px; max-width: 650px; margin: 58px auto 50px; }
    .app { display: grid; justify-items: center; gap: 13px; color: #d9d4cd; font-size: 13px; font-weight: 680; }
    .app-icon { display: grid; place-items: center; width: 104px; height: 104px; padding: 4px; border: 1px solid #2b2926; border-radius: 27px; color: #f1883a; background: #141312; box-shadow: 0 20px 55px rgba(0, 0, 0, .45); font-size: 30px; font-weight: 760; }
    /* Each mark is its own app's icon, copied verbatim, and every one of them
       is full-bleed: the plate covers its whole canvas, so the marks fill
       their tiles at the same size with nothing to compensate for. The
       explicit 100% below is what does the filling and looks removable —
       place-items only centres what is already sized, and without it each
       mark falls back to its intrinsic 256 or 512px. */
    .app-mark { width: 100%; height: 100%; object-fit: contain; }
    .line { position: relative; height: 38px; }
    .line::before { content: ""; position: absolute; top: 18px; left: 0; right: 0; height: 2px; background: linear-gradient(90deg, #8a3c17, #ff8a1f 45%, #ffc174 55%, #8a3c17); box-shadow: 0 0 14px rgba(255, 138, 31, .7); }
    .signal { position: absolute; top: 12px; left: -4px; width: 14px; height: 14px; border: 3px solid #090909; border-radius: 50%; background: #ff9c43; box-shadow: 0 0 0 3px rgba(255, 138, 31, .18), 0 0 18px #ff8a1f; animation: call 1.8s cubic-bezier(.45, 0, .25, 1) infinite; }
    .status { display: inline-flex; align-items: center; gap: 9px; padding: 10px 15px; border: 1px solid #2d2a27; border-radius: 999px; color: #c6c0b9; background: rgba(22, 21, 20, .8); font-size: 13px; }
    .status-dot { width: 8px; height: 8px; border-radius: 50%; background: #ff8a1f; box-shadow: 0 0 12px rgba(255, 138, 31, .8); animation: pulse 1.4s ease-in-out infinite; }
    body.is-connected .signal { background: #75d89b; box-shadow: 0 0 0 3px rgba(117, 216, 155, .18), 0 0 18px #75d89b; animation: call 2.4s cubic-bezier(.45, 0, .25, 1) infinite; }
    body.is-connected .status-dot { background: #75d89b; box-shadow: 0 0 12px rgba(117, 216, 155, .8); animation: none; }
    body.is-failed .status-dot { background: #ff6b6b; box-shadow: 0 0 12px rgba(255, 107, 107, .7); animation: none; }
    .close { margin: 20px 0 0; color: #716c66; font-size: 12px; }
    @keyframes call { 0% { left: -4px; opacity: 0; } 15% { opacity: 1; } 85% { opacity: 1; } 100% { left: calc(100% - 10px); opacity: 0; } }
    @keyframes pulse { 50% { opacity: .45; transform: scale(.82); } }
    @media (max-width: 640px) { main { padding-inline: 18px; } .connection { grid-template-columns: 92px minmax(70px, 1fr) 92px; gap: 10px; } .app-icon { width: 78px; height: 78px; border-radius: 21px; } }
    @media (prefers-reduced-motion: reduce) { .signal, .status-dot, body.is-connected .signal { animation: none; } body.is-connected .signal { left: calc(100% - 10px); } }
  </style>
</head>
<body${liveStatus ? "" : " class=\"is-failed\""}>
  <main>
    <p class="eyebrow">Secure MCP connection</p>
    <h1 id="title">${safeTitle}</h1>
    <p class="detail" id="detail">${escapeHtml(detail)}</p>
    <!-- role="group" so the label is announced: aria-label is ignored on a
         bare div, which is role="generic", so the relationship this diagram
         draws reached assistive technology as two loose words. -->
    <div class="connection" role="group" aria-label="PwrAgent connection to ${safeDisplayName}">
      <div class="app"><span class="app-icon"><img class="app-mark" src="/assets/pwragent.png" alt=""></span><span>PwrAgent</span></div>
      <div class="line" aria-hidden="true"><span class="signal"></span></div>
      <div class="app">${brandedMark
        ? `<span class="app-icon"><img class="app-mark" src="/assets/${brandedMark}.png" alt=""></span>`
        : options.hasServerIcon
          ? `<span class="app-icon"><img class="app-mark" src="/assets/server-icon" alt=""></span>`
          : `<span class="app-icon" aria-hidden="true">MCP</span>`}<span>${safeDisplayName}</span></div>
    </div>
    <div class="status"><span class="status-dot"></span><span id="status">${liveStatus ? "Finishing secure connection…" : "Connection stopped"}</span></div>
    <!-- Names the app that opened this window. The heading names PwrAgent
         only while the connection is going well; "Connection could not be
         completed" on a stranger's tab names nobody at all. -->
    <p class="close">PwrAgent opened this window — you can close it at any time.</p>
  </main>
  ${liveStatus ? `<script>
    // The heading and the tab move together: the tab is the only part of this
    // page a backgrounded window still shows, and left alone it kept saying
    // "Connecting…" long after the connection was up or had failed.
    const settle = (state, heading, detail, status) => {
      document.body.className = state;
      document.title = heading;
      document.getElementById("title").textContent = heading;
      document.getElementById("detail").textContent = detail;
      document.getElementById("status").textContent = status;
    };
    // PwrAgent stops answering 30s after it finishes with this flow. Without a
    // cap, a tab still open after that polls a closed loopback port four times
    // a second for as long as it stays open, while the page goes on promising
    // a result it can no longer get. Counts consecutive unanswered polls only,
    // so a slow start costs nothing: 240 of them is a minute, well past the
    // close, and any answer at all resets it.
    let unanswered = 0;
    const check = async () => {
      try {
        const response = await fetch("/oauth/status", { cache: "no-store" });
        const result = await response.json();
        unanswered = 0;
        if (result.state === "connected") {
          settle("is-connected", ${connectedTitle}, result.detail, "Secure connection ready");
          return;
        }
        if (result.state === "failed") {
          settle("is-failed", "Connection could not be completed", result.detail, "Connection stopped");
          return;
        }
      } catch {
        if (++unanswered > 240) {
          settle(
            "is-failed",
            "Connection could not be completed",
            "PwrAgent stopped reporting on this connection. Check PwrAgent to see whether it finished.",
            "Connection stopped",
          );
          return;
        }
      }
      setTimeout(check, 250);
    };
    void check();
  </script>` : ""}
</body>
</html>`;
}

const BRANDED_MARKS = ["pwragent", PWRSNAP_MCP_CONNECTION_ID, PWRGIT_MCP_CONNECTION_ID] as const;
type BrandedMark = (typeof BRANDED_MARKS)[number];

function isBrandedMark(value: string): value is BrandedMark {
  return (BRANDED_MARKS as readonly string[]).includes(value);
}

function connectionAsset(name: BrandedMark): Buffer | null {
  const fileName = `${name}-app-icon.png`;
  const sourceFile = name === "pwragent"
    ? "build/icon.png"
    : `src/renderer/src/assets/${name}/${name}-app-icon.png`;
  // `process.resourcesPath` is an Electron addition, and `join` throws on the
  // `undefined` it is everywhere else — outside the loop's try, so the whole
  // function threw instead of returning null. Only Electron has a packaged
  // copy to find, so drop the candidate rather than the caller.
  const candidates = [
    ...(runtimeResourcesPath()
      ? [join(runtimeResourcesPath()!, fileName)]
      : []),
    join(__dirname, "../../", sourceFile),
    join(__dirname, "../../../", sourceFile),
  ];
  for (const candidate of candidates) {
    try {
      return readFileSync(candidate);
    } catch {
      // Try the next development or packaged location.
    }
  }
  return null;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "\"": return "&quot;";
      case "'": return "&#39;";
      default: return character;
    }
  });
}

function callbackHtmlHeaders(): Record<string, string> {
  return {
    "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
    "content-type": "text/html; charset=utf-8",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  };
}

export class McpConnectionGatewayService {
  private readonly consentEpoch = randomBytes(32).toString("base64url");
  private readonly threadConsentEpochs = new Map<string, string>();
  private readonly readGatewaySelection: NonNullable<McpConnectionGatewayServiceOptions["readGatewaySelection"]>;
  private readonly bridgeEntryPath: string;
  private readonly fetchFn: FetchLike;
  private readonly openExternal: (url: string) => Promise<void>;
  private readonly openPath: (path: string) => Promise<string>;
  private readonly resolveInstallPaths: () => string[];
  private readonly isPwrSnapListening: () => Promise<boolean>;
  private readonly isPwrGitListening: () => Promise<boolean>;
  private readonly resolvePwrGitInstallPaths: () => string[];
  private readonly settings: GatewaySettings;
  private readonly gatewayEnabled: () => boolean;
  private readonly registry: McpConnectionRegistry;
  private readonly credentialVault: McpCredentialVault;
  private readonly leaseManager:
    | Pick<
        RuntimeLeaseManager,
        "acquire" | "id" | "profile" | "release" | "snapshot" | "shouldRetryAcquisition"
      >
    | null;
  private readonly brokerDiscovery: McpConnectionBrokerDiscovery;
  private bridgeServer?: NetServer;
  private bridgeSocketPath?: string;
  private bridgeSocketDirectory?: string;
  private bridgeStart?: Promise<void>;
  private closePromise?: Promise<void>;
  private readonly grants = new Map<string, BridgeGrant>();
  private readonly boatSelectionChecks = new WeakMap<BridgeGrant, { denied: boolean; startedAt: bigint }>();
  // Diagnostics only. Execution threads must never resume with a run's allowance.
  private readonly boatRunTokens = new Map<string, string>();
  private readonly threadRegistrations = new Map<
    string,
    { server: McpConnectionBridgeServer; token: string }
  >();
  /**
   * When each thread's managed selection was last handed to its agent.
   *
   * An ACP agent cannot be asked what it loaded, so this is the whole of the
   * honest answer for those backends: what PwrAgent passed over, and when.
   * In-memory on purpose — it describes this process's handovers, and a
   * restart has not handed anything over yet.
   */
  private readonly threadHandovers = new Map<string, number>();
  private readonly browserSignIns = new WeakMap<McpOAuthSessionCoordinator, McpBrowserSignIn>();
  private readonly coordinators = new Map<string, McpOAuthSessionCoordinator>();
  private readonly loadedOAuthClientSecrets = new Map<string, string>();
  /**
   * The authorization currently out in the browser, per connection.
   *
   * `McpOAuthSessionCoordinator.authorize` already refuses to let a superseded
   * attempt commit tokens or move the connection's state, so a stale flow
   * cannot corrupt anything. What it cannot do is end that flow: an attempt
   * the operator abandoned still holds its loopback listener on its port and
   * still runs to the five-minute callback timeout, and `authorizeConnection`
   * stays unresolved for all of it -- which is what the Settings card sits
   * behind. This map is what makes stopping possible: one entry per
   * connection, torn down by the next attempt or by an explicit cancel.
   */
  private readonly pendingAuthorizations = new Map<string, {
    abandon: (reason: string) => void;
    automatic: boolean;
    startedAt: number;
    authorizationUrl?: string;
    redirectUrl?: string;
    submitCallbackUrl?: (rawCallbackUrl: string) => void;
    completion?: Promise<McpConnectionStatus>;
  }>();
  private readonly observedToolNames = new Map<string, readonly string[]>();
  private readonly discoveryHealth = new Map<string, NonNullable<McpConnectionStatus["discovery"]>>();
  // Removed from lookup immediately on automatic reauthorization. Calls
  // already dispatched release the old transport when their replies arrive.
  private readonly retiringSessions = new Map<string, Set<UpstreamSession>>();
  private readonly upstreamSessions = new Map<string, UpstreamSession>();
  /**
   * PwrSnap and PwrGit sessions, shared by every thread, per connection.
   * Each connection's relay names one role, and neither app keeps state per
   * thread, so threads do not hold sessions of their own. `identity` changes
   * when the pool is replaced, which retires catalog revisions read from it.
   */
  private readonly relayPools = new Map<string, { pool: RelaySessionPool<Client>; identity: string }>();
  private readonly relaySessions = new WeakMap<Client, UpstreamSession>();
  /**
   * Changes when a thread's grant stops using the shared sessions, so a
   * catalog revision it read before cannot call a tool after it reselects.
   */
  private readonly relayGrantEpochs = new Map<string, string>();
  /** The PwrSnap image links each live session returned to its thread. */
  private readonly pwrSnapMediaLinks = new PwrSnapMediaLinks();
  /**
   * Links each session already failed to read. PwrSnap's refusal stands for
   * that session (history horizon, budget), so a transcript re-read must not
   * ask again.
   */
  private readonly failedPwrSnapMediaReads = new WeakMap<Client, Set<string>>();
  /** Live activity and history may materialize the same link concurrently. */
  private readonly pendingPwrSnapMediaReads = new WeakMap<Client, Map<string, Promise<PwrSnapMediaRead>>>();
  /**
   * In-flight session opens, keyed by bridge token.
   *
   * The bridge child opens a socket per RPC and every one of them carries the
   * same token, so concurrent calls arrive before the first session exists.
   * Without this, each would build its own client and the last write would
   * orphan the others — every teardown path looks a session up by token, so
   * an orphan can never be closed.
   */
  private readonly upstreamStarts = new Map<string, { promise: Promise<Client>; controller: AbortController; waiters: number; discoveryId: string }>();
  /**
   * The last tool list read for each connection outside a thread.
   *
   * In memory, like the sessions: it describes what the server said to this
   * process, and a restart has not asked it anything yet. A generation per
   * connection keeps a read that was in flight across a disconnect, a
   * re-point, or a fresh authorization from caching an answer that belongs to
   * the credentials or the URL it started with.
   */
  private readonly toolInventories = new Map<
    string,
    ListMcpConnectionToolsResponse
  >();
  private readonly toolInventoryReads = new Map<
    string,
    Promise<ListMcpConnectionToolsResponse>
  >();
  private readonly toolInventoryGenerations = new Map<string, number>();
  // Inventory eviction must discard stale Settings reads without changing
  // the schema/consent revisions of unrelated live thread sessions.
  private readonly toolInventoryCacheGenerations = new Map<string, number>();
  /** In-memory, session-scoped gateway catalog cache and in-flight coalescer. */
  private readonly gatewayCatalogCache = new McpGatewayCatalogCache();
  // Settings' compare-for-change signal (`discovery.revision`). Moved only by
  // a real change to what a connection reaches, never by a plain refresh, so
  // a "Test connection" cannot make every window re-read in turn.
  private readonly catalogRevisions = new Map<string, number>();
  private readonly sessionIdentities = new WeakMap<Client, string>();
  private readonly initializations = new WeakMap<Client, InitializeResult>();
  private readonly disconnectedStdioGrants = new Set<string>();
  private connectPromise?: Promise<ConnectPwrSnapResponse>;
  private leaseHeld = false;
  private brokerToken?: string;
  private nonOwnerHolder?: RuntimeLeaseHolder;

  private readonly boat: BoatConnection;
  private readonly boatSignIn: BoatSignIn;
  private readonly threadSandboxes: NonNullable<McpConnectionGatewayServiceOptions["threadSandboxes"]>;
  private readonly changeListeners = new Set<(event: McpConnectionsChangedEvent) => void>();
  private readonly stdioSecrets: McpStdioSecretVault;
  private readonly remoteSecrets: McpRemoteSecretVault;
  private readonly serverIcons: McpServerIconCache;
  private readonly stdioSpawn?: StdioSpawn;
  private readonly resolveStdioSearchEnv: () => Promise<NodeJS.ProcessEnv>;
  private readonly stdioTestTimeoutMs: number;
  private readonly stdioEventProbes = new McpStdioEventProbes();
  private readonly findGh: () => Promise<string | undefined>;
  private readonly readGhToken: (command: string, host: string) => Promise<string | null>;
  private readonly discoverEnterpriseAccounts: () => Promise<GithubEnterpriseDiscovery>;
  /** Short-lived in-flight-deduped cache for `gh auth status --json hosts`. */
  private enterpriseDiscoveryCache: { result: GithubEnterpriseDiscovery; at: number } | undefined;
  private enterpriseDiscoveryPending: Promise<GithubEnterpriseDiscovery> | undefined;
  private enterpriseDiscoveryGen = 0;
  /** The account line each GitHub row shows. A connect never reads it. */
  private readonly githubAccounts: GithubMcpAccountStatusCache;
  /**
   * Per GitHub row, for one account configuration (`key`): the account its
   * tools and revision were last read under (`row`), and the one its thread
   * sessions connect with (`sessions`). Closing the sessions clears
   * `sessions`: the next ones connect with whatever account GitHub answers
   * next. Only answers from GitHub land here: an unreachable one says
   * nothing about the account.
   */
  private readonly githubSettledAccounts = new Map<string, {
    key: string;
    row: GithubMcpAccountCheck;
    sessions?: GithubMcpAccountCheck;
  }>();
  /** Live local command processes, per connection, on this machine. */
  private readonly stdioProcessCounts = new Map<string, number>();
  /** Settings tests in flight, so shutdown can stop them too. */
  private readonly stdioTestTransports = new Set<OwnedStdioClientTransport>();
  /**
   * Bridge children holding an attach socket, per grant token.
   *
   * A thread's agent starts PwrAgent's bridge as one of its MCP servers and
   * keeps it for as long as it keeps its MCP servers. The bridge holds one
   * socket open for that whole time, so when the last one closes, the
   * thread's agent has let go and a local command started for it is stopped.
   */
  private readonly bridgeAttachments = new Map<string, Set<Socket>>();
  private bridgeAttachmentCount = 0;
  private readonly rpcSockets = new Set<Socket>();
  private activeRpcSockets = 0;
  /** Requests in flight per thread session, for routing upstream forms. */
  private readonly elicitationRoutes = new UpstreamElicitationRoutes();
  /** The owner's roots per thread identity, as the thread's instance reported them. */
  private readonly threadRoots = new Map<string, Root[]>();
  /**
   * The roots each session last read or was last told had changed. Absent
   * until the session first asks, so a session that never asked is not told.
   */
  private readonly rootsKnown = new WeakMap<Client, string>();
  /** Threads whose roots this instance reports because it registered their grants. */
  private readonly rootThreads = new Map<string, { scope: ThreadRootsScope; refreshedAt: number; generation: number }>();
  /** Each thread's report in flight, so reports reach the owner in order. */
  private readonly rootReports = new Map<string, Promise<void>>();
  private threadRootsResolver?: (scope: ThreadRootsScope) => Promise<ThreadRootDirectory[]>;
  /** Links a native host opened, per session, so the server's completion can follow. */
  private readonly openedUrlElicitations = new WeakMap<Client, Map<string, string>>();

  constructor(options: McpConnectionGatewayServiceOptions = {}) {
    this.threadRootsResolver = options.resolveThreadRoots;
    this.readGatewaySelection = options.readGatewaySelection
      ?? (async (context) => desktopMcpConnectionSelectionStorage.readSelection(context));
    this.bridgeEntryPath =
      options.bridgeEntryPath ?? resolveMainEntryPath("mcp-connection-bridge.js", __dirname);
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.openExternal = options.openExternal ?? ((url) => shell.openExternal(url));
    this.openPath = options.openPath ?? ((path) => shell.openPath(path));
    this.resolveInstallPaths =
      options.resolveInstallPaths ?? (() => defaultPwrSuiteInstallPaths("pwrsnap"));
    this.isPwrSnapListening =
      options.isPwrSnapListening ?? (async () => await isPwrSuiteEndpointListening("pwrsnap"));
    this.isPwrGitListening =
      options.isPwrGitListening ?? (async () => await isPwrSuiteEndpointListening("pwrgit"));
    this.resolvePwrGitInstallPaths =
      options.resolvePwrGitInstallPaths ?? (() => defaultPwrSuiteInstallPaths("pwrgit"));
    this.settings = options.settings ?? getDesktopSettingsService();
    this.gatewayEnabled =
      options.gatewayEnabled
      ?? (() => {
        try {
          return getDesktopSettingsService().resolveMcpGatewayEnabled();
        } catch {
          // An unreadable config must not strand threads that already
          // depend on a connection; the default is on.
          return true;
        }
      });
    this.registry = options.registry ?? new McpConnectionRegistry();
    this.credentialVault =
      options.credentialVault
      ?? new McpCredentialVault({ settings: this.settings });
    this.leaseManager = options.leaseManager === undefined
      ? getRuntimeLeaseManager()
      : options.leaseManager;
    this.brokerDiscovery =
      options.brokerDiscovery ?? new McpConnectionBrokerDiscovery();
    this.stdioSecrets = options.stdioSecrets ?? new McpStdioSecretVault(
      hasStdioSecretStore(this.settings) ? { settings: this.settings } : {},
    );
    this.remoteSecrets = options.remoteSecrets ?? new McpRemoteSecretVault(
      hasRemoteSecretStore(this.settings) ? { settings: this.settings } : {},
    );
    this.serverIcons = options.serverIcons ?? new McpServerIconCache({
      fetchFn: this.fetchFn,
    });
    this.threadSandboxes = options.threadSandboxes ?? desktopThreadSandboxes;
    this.boat = new BoatConnection({
      secrets: this.stdioSecrets,
      fetchFn: createMcpSafeFetch({
        fetchFn: options.fetchFn ?? createBoatHttpFetch(),
        connectionId: BOAT_MCP_CONNECTION_ID,
      }),
      policy: () => this.requireConnection(BOAT_MCP_CONNECTION_ID).boatPolicy!,
      openExternal: this.openExternal,
      ...(options.boatTunnelRuntime ? { tunnelRuntime: options.boatTunnelRuntime } : {}),
      ...(options.boatGit ? { git: options.boatGit } : {}),
    });
    this.boat.onStatusChanged((change) => {
      // A rejected or removed key ends what every open session could do. A
      // change in what the account can start leaves every tool as it was.
      if (change === "key") this.invalidateConnectionTools(BOAT_MCP_CONNECTION_ID);
      this.announceChanged([BOAT_MCP_CONNECTION_ID]);
    });
    this.boatSignIn = options.boatSignIn ?? new BoatSignIn({
      storeKey: async (key) => {
        await this.closeConnectionSessions(BOAT_MCP_CONNECTION_ID);
        await this.boat.connect(key);
        this.invalidateConnectionTools(BOAT_MCP_CONNECTION_ID);
      },
      openExternal: this.openExternal,
      onChanged: () => this.announceChanged([BOAT_MCP_CONNECTION_ID]),
    });
    this.stdioSpawn = options.stdioSpawn;
    this.resolveStdioSearchEnv = options.resolveStdioSearchEnv
      ?? (async () => await getDesktopSettingsService().resolveCodexSpawnEnvAsync());
    this.stdioTestTimeoutMs = options.stdioTestTimeoutMs ?? STDIO_TEST_TIMEOUT_MS;
    this.findGh = options.findGh ?? (async () => {
      const discovery = await discoverGhCommands({
        configuredCommand: getDesktopSettingsService().resolveGhCommandPreference(),
        env: buildPwrAgentChildProcessEnv(process.env),
      });
      return discovery.selectedCommand ?? undefined;
    });
    this.readGhToken = options.readGhToken ?? (async (command, host) =>
      host === GITHUB_MCP_PUBLIC_HOST
        ? await readGithubDotComAuthToken(command)
        : await readEnterpriseGithubToken(command, host, undefined));
    this.githubAccounts = new GithubMcpAccountStatusCache(options.githubAccountTtlMs);
    this.discoverEnterpriseAccounts = options.discoverEnterpriseAccounts
      ?? (options.findGh
        ? (async () => ({ state: (await this.findGh()) ? "ready" : "missing", servers: [] }))
        : (async () => await discoverGithubEnterpriseAccounts(
            getDesktopSettingsService().resolveGhCommandPreference(),
          )));
  }

  async readStatus(): Promise<PwrSnapConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<PwrSnapConnectionStatus>(
        ownership.holder,
        "broker/pwrsnap-status",
      );
    }
    const relay = this.findRelay("pwrsnap");
    const listening = await this.isPwrSnapListening();
    const installed = listening || Boolean(this.findInstalledPath());
    // The relay ships with PwrSnap 1.3.0 and later. An older PwrSnap only
    // serves the loopback OAuth listener this build no longer uses.
    const detail = !installed
      ? undefined
      : !relay
        ? pwrSuiteUpdateDetail("pwrsnap")
        : !listening
          ? PWRSNAP_NOT_LISTENING_DETAIL
          : undefined;
    return {
      connectionId: PWRSNAP_MCP_CONNECTION_ID,
      displayName: "PwrSnap",
      availability: listening
        ? "running"
        : installed
          ? "installed"
          : "not_installed",
      configured: relay !== undefined,
      ...(detail ? { detail } : {}),
    };
  }

  async openDownload(): Promise<OpenPwrSnapResponse> {
    try {
      await this.openExternal(PWRSNAP_DOWNLOAD_URL);
      return { opened: true };
    } catch (error) {
      return {
        opened: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async openApplication(): Promise<OpenPwrSnapResponse> {
    const installedPath = this.findInstalledPath();
    if (!installedPath) {
      return { opened: false, error: "PwrSnap is not installed." };
    }
    const error = await this.openPath(installedPath);
    return error ? { opened: false, error } : { opened: true };
  }

  async connect(): Promise<ConnectPwrSnapResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<ConnectPwrSnapResponse>(
        ownership.holder,
        "broker/pwrsnap-connect",
      );
    }
    if (!this.connectPromise) {
      this.connectPromise = this.connectNow().finally(() => {
        this.connectPromise = undefined;
      });
    }
    return await this.connectPromise;
  }

  /**
   * Hear when a connection's status may have changed through this instance:
   * a mutation it made (or forwarded to the owner broker). See
   * `McpConnectionsChangedEvent`.
   */
  onConnectionsChanged(
    listener: (event: McpConnectionsChangedEvent) => void,
  ): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Announces a mutation's result, so each return point stays one line. */
  private announced<T extends { id: string }>(status: T): T {
    this.announceChanged([status.id]);
    return status;
  }

  private announceChanged(connectionIds: readonly string[]): void {
    const event: McpConnectionsChangedEvent = { connectionIds: [...connectionIds] };
    for (const listener of this.changeListeners) {
      try {
        listener(event);
      } catch (error) {
        // A window that cannot hear the change must not fail the mutation.
        connectionLog.warn("MCP connection change listener failed", { error });
      }
    }
  }

  /** Local discovery observations only. Inspection must not acquire the broker lease or probe a provider. */
  peekConnectionDiscovery(
    matches: (connection: McpConnectionRecord) => boolean,
    supports: (toolNames: readonly string[]) => boolean,
  ): "missing" | "untested" | "unsupported" | "ready" | "failed" {
    const states = this.registry.list().filter(matches).map(({ id }) => {
      const state = this.discoveryHealth.get(id)?.state ?? "untested";
      if (state !== "ready") return state;
      const inventory = this.observedToolNames.get(id);
      if (!inventory) return "untested";
      return supports(inventory) ? "ready" : "unsupported";
    });
    if (!states.length || !this.gatewayEnabled()) return "missing";
    if (states.includes("ready")) return "ready";
    if (states.includes("untested")) return "untested";
    return states.includes("unsupported") ? "unsupported" : "failed";
  }

  async listConnections(
    options: { cachedLocalStatus?: boolean } = {},
  ): Promise<McpConnectionStatus[]> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<McpConnectionStatus[]>(
        ownership.holder,
        "broker/list",
        options,
      );
    }
    return await Promise.all(
      this.registry.list().map(async (connection) =>
        await this.connectionStatus(
          connection,
          options.cachedLocalStatus,
        ),
      ),
    );
  }

  async createConnection(
    request: CreateMcpConnectionRequest,
  ): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      if (request.ipcBearerToken !== undefined) {
        throw new Error("Set the IPC session token in the PwrAgent instance that owns this profile's MCP gateway.");
      }
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/create",
        request,
      ));
    }
    if (request.github !== undefined) {
      if (request.serverUrl !== undefined || request.stdio !== undefined || request.ipcBearerToken !== undefined) {
        throw new Error("Add a GitHub connection on its own, without a URL or command.");
      }
      const { github, token } = await this.prepareGithubSettings(request.github);
      if (github.account === "token" && !token) {
        throw new McpStdioLaunchError("invalid", "Paste a personal access token.");
      }
      const connection = this.registry.createGithub({
        displayName: request.displayName,
        github,
        ...newThreadDefault(request),
      });
      if (token) {
        try {
          await this.stdioSecrets.write(connection.id, { [GITHUB_MCP_TOKEN_ENV]: token });
        } catch (error) {
          // A token source with no token could only ever fail to connect.
          this.registry.remove(connection.id);
          throw error;
        }
      }
      return this.announced(await this.connectionStatus(connection));
    }
    if (request.stdio !== undefined) {
      if (request.ipcBearerToken !== undefined) throw new Error("Session bearer tokens require a local IPC URL.");
      if (request.serverUrl !== undefined) {
        throw new Error("Add either a remote URL or a local command, not both.");
      }
      const { launch, secretValues } = await this.prepareStdioLaunch(request.stdio);
      const connection = this.registry.createStdio({
        displayName: request.displayName,
        launch,
        ...newThreadDefault(request),
      });
      try {
        await this.stdioSecrets.write(connection.id, secretValues);
      } catch (error) {
        // A row whose secrets never landed could only ever fail to start.
        this.registry.remove(connection.id);
        throw error;
      }
      return this.announced(await this.connectionStatus(connection));
    }
    if (typeof request.serverUrl !== "string") {
      throw new Error("Enter a remote MCP URL or a local command.");
    }
    const ipcBearerToken = request.ipcBearerToken === undefined ? undefined : normalizeMcpIpcBearerToken(request.ipcBearerToken);
    if (ipcBearerToken !== undefined && !isMcpIpcUrl(request.serverUrl)) throw new Error("Session bearer tokens require a local IPC URL.");
    const ipc = isMcpIpcUrl(request.serverUrl);
    if (ipc && (request.headers?.length || request.oauthClient)) {
      throw new Error("Local IPC connections do not support HTTP headers or OAuth clients.");
    }
    const preparedHeaders = !ipc ? prepareRemoteHttpHeaders(request.headers) : undefined;
    const preparedOAuth = !ipc && request.oauthClient
      ? prepareRemoteOAuthClient(request.oauthClient)
      : undefined;
    const hasAuthHeader = Boolean(
      preparedHeaders?.headers.some((entry) =>
        entry.secret || /^(?:authorization|x-api-key|api-key|apikey|x-auth-token)$/i.test(entry.name)),
    );
    const authMode: "oauth" | "none" = ipc
      ? "none"
      : request.authMode !== undefined
        ? request.authMode
        : preparedOAuth
          ? "oauth"
          : hasAuthHeader
            ? "none"
            : "oauth";
    if (authMode !== "oauth" && preparedOAuth) {
      throw new Error("Custom OAuth client settings apply only to OAuth connections.");
    }
    const connection = this.registry.create({
      displayName: request.displayName,
      serverUrl: request.serverUrl,
      authMode,
      ...newThreadDefault(request),
      ...(preparedHeaders?.headers.length ? { headers: preparedHeaders.headers } : {}),
      ...(preparedOAuth ? { oauthClient: preparedOAuth.config } : {}),
    });
    try {
      if (ipcBearerToken) {
        await this.credentialVault.write(connection.id, { resourceUrl: connection.serverUrl, ipcBearerToken });
      }
      const hasRemoteSecrets = Boolean(
        preparedOAuth?.clientSecret
        || (preparedHeaders && Object.keys(preparedHeaders.secretValues).length > 0),
      );
      if (hasRemoteSecrets) {
        await this.remoteSecrets.write(connection.id, {
          ...(preparedHeaders && Object.keys(preparedHeaders.secretValues).length > 0
            ? { headers: preparedHeaders.secretValues }
            : {}),
          ...(preparedOAuth?.clientSecret ? { oauthClientSecret: preparedOAuth.clientSecret } : {}),
        });
      }
    } catch (error) {
      this.registry.remove(connection.id);
      throw error;
    }
    return this.announced(await this.connectionStatus(connection));
  }

  /**
   * Start a local command once, read its tools, and stop it.
   *
   * Nothing is written. The process is not one of a thread's running copies,
   * and it is stopped on every path out of here, including shutdown.
   */
  async testStdioConnection(
    request: TestMcpStdioConnectionRequest,
  ): Promise<TestMcpStdioConnectionResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<TestMcpStdioConnectionResponse>(
        ownership.holder,
        "broker/test-stdio",
        request,
      );
    }
    if (!this.gatewayEnabled()) {
      return { ok: false, problem: "gateway_off", message: GATEWAY_OFF_ERROR };
    }
    const existing = request.connectionId
      ? this.requireConnection(request.connectionId)
      : undefined;
    if (existing && existing.kind !== "stdio") {
      return { ok: false, problem: "invalid", message: "That connection is not a local command." };
    }
    let command: string | undefined;
    let transport: OwnedStdioClientTransport | undefined;
    let probe: McpModernTransport | undefined;
    const startedAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new DOMException("The local command did not answer in time.", "TimeoutError")),
      this.stdioTestTimeoutMs,
    );
    timer.unref?.();
    const displayName = existing?.displayName ?? "The server";
    let connected = false;
    try {
      const { launch, secretValues } = await this.prepareStdioLaunch(request.stdio, existing?.id);
      command = launch.command;
      // Not counted toward "Running": no thread is using this copy.
      transport = await this.createStdioTransport("", launch, secretValues);
      this.stdioTestTransports.add(transport);
      const { Client } = await mcpClient.load();
      const client = new Client({ name: "pwragent-settings-test", version: "1.0.0" }, { capabilities: {} });
      const abort = (): void => { void transport?.close().catch(() => undefined); };
      controller.signal.addEventListener("abort", abort, { once: true });
      try {
        if (launch.mcpEvents) probe = this.stdioEventProbes.wrap(transport, launch);
        await client.connect(probe ?? transport, { timeout: this.stdioTestTimeoutMs, signal: controller.signal });
        connected = true;
        const toolCount = await countSettingsTestTools(client, () => ({
          timeout: this.stdioTestTimeoutMs,
          signal: controller.signal,
        }));
        const version = client.getServerVersion();
        const outcome = stdioEventDiscovery(client);
        return {
          ok: true,
          command: launch.command,
          ...(outcome === "timed_out" || outcome === "late"
            ? { eventDiscovery: "legacy" as const, eventDiscoveryDelay: outcome }
            : outcome ? { eventDiscovery: outcome } : {}),
          ...(version?.name ? { serverName: version.name } : {}),
          ...(version?.version ? { serverVersion: version.version } : {}),
          toolCount,
          elapsedMs: Date.now() - startedAt,
        };
      } finally {
        controller.signal.removeEventListener("abort", abort);
      }
    } catch (error) {
      const failure = describeStdioStartFailure({
        error,
        transport,
        displayName,
        command: command ?? request.stdio?.command ?? "The command",
        mcpEvents: request.stdio?.mcpEvents === true,
        ...(probe?.eventDiscovery === "late" ? { lateEvents: "test" as const } : {}),
        connected,
        timedOut: controller.signal.aborted
          || (isMcpError(error) && error.code === loadedMcpTypes().ErrorCode.RequestTimeout),
      });
      return {
        ok: false,
        problem: failure.problem,
        message: failure.message,
        ...(failure.output ? { output: failure.output } : {}),
        ...(command ? { command } : {}),
      };
    } finally {
      clearTimeout(timer);
      if (transport) {
        await transport.close().catch(() => undefined);
        this.stdioTestTransports.delete(transport);
      }
    }
  }

  /**
   * Read the GitHub CLI sign-in and look for `github-mcp-server`, for the
   * add form's account and server options. Nothing is written, and the
   * token is read only to ask GitHub whose it is.
   */
  async inspectGithubSetup(
    request: InspectGithubMcpSetupRequest = {},
  ): Promise<InspectGithubMcpSetupResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<InspectGithubMcpSetupResponse>(
        ownership.holder,
        "broker/github-inspect",
        request,
      );
    }
    const host = githubMcpHost({ host: request.host });
    const [accountResult, localCommand, enterpriseDiscovery] = await Promise.all([
      request.discoverOnly
        ? Promise.resolve(undefined)
        : checkGithubMcpAccount("gh_cli", this.githubTokenSources(), this.fetchFn, { host }),
      this.resolveGithubLocalCommand(typeof request.command === "string" ? request.command : undefined)
        .catch(() => undefined),
      this.readEnterpriseDiscovery(request.refreshDiscovery === true),
    ]);
    const enterpriseHosts: GithubMcpDiscoveredEnterpriseHost[] = enterpriseDiscovery.servers
      .filter((server) => server.host !== GITHUB_MCP_PUBLIC_HOST && (server.activeLogin || server.accounts.length > 0))
      .map((server) => {
        const deployment = githubMcpDeployment(server.host);
        return {
          host: server.host,
          deployment: deployment === "tenant" ? "tenant" : "server",
          ...(server.activeLogin ? { login: server.activeLogin } : {}),
          accounts: [...server.accounts],
        };
      });
    return {
      ...(accountResult ? { cli: accountResult.check } : {}),
      ...(localCommand ? { localCommand } : {}),
      enterpriseHosts,
      discovery: enterpriseDiscovery.state,
    };
  }

  /**
   * Sign in, list the tools and skills, and disconnect, before anything is
   * saved. A local server is started once and stopped on every path out.
   */
  async testGithubConnection(
    request: TestGithubMcpConnectionRequest,
  ): Promise<TestGithubMcpConnectionResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<TestGithubMcpConnectionResponse>(
        ownership.holder,
        "broker/github-test",
        request,
      );
    }
    if (!this.gatewayEnabled()) {
      return { ok: false, problem: "gateway_off", message: GATEWAY_OFF_ERROR };
    }
    const existing = request.connectionId ? this.requireConnection(request.connectionId) : undefined;
    if (existing && existing.kind !== "github") {
      return { ok: false, problem: "invalid", message: "That connection is not a GitHub connection." };
    }
    const startedAt = Date.now();
    const effectiveInput = existing && request.github && request.github.host === undefined && existing.github?.host
      ? { ...request.github, host: existing.github.host }
      : request.github;
    let prepared: { github: GithubMcpSettings; token?: string };
    try {
      prepared = await this.prepareGithubSettings(effectiveInput);
    } catch (error) {
      const problem = error instanceof McpStdioLaunchError
        && (error.problem === "not_found" || error.problem === "not_executable") ? "not_found" : "invalid";
      const requestedHost = githubMcpHost(effectiveInput);
      const message = problem === "not_found" && githubMcpDeployment(requestedHost) === "server"
        ? "github-mcp-server isn't installed. Enterprise Server needs it on this computer: install it from GitHub's releases, or point Program at your copy."
        : error instanceof Error ? error.message : String(error);
      return { ok: false, problem, message };
    }
    const { github } = prepared;
    const host = githubMcpHost(github);
    const cacheKey = githubAccountCacheKey(github);
    const { check, token } = await checkGithubMcpAccount(
      github.account,
      this.githubTokenSources(existing?.id),
      this.fetchFn,
      { ...(prepared.token ? { pastedToken: prepared.token } : {}), host },
    );
    // Only a test of what is stored describes the row; a pasted token is
    // not saved until Save.
    if (existing && github.account === existing.github?.account && host === githubMcpHost(existing.github) && !prepared.token) {
      this.githubAccounts.remember(existing.id, cacheKey, check);
    }
    if (!token || !githubMcpAccountUsable(check.state)) {
      return { ok: false, problem: "account", message: describeGithubMcpAccount(check, host), account: check };
    }
    const hostedUrl = githubMcpHostedUrl(host);
    const connection: McpConnectionRecord = {
      id: existing?.id ?? "",
      displayName: existing?.displayName ?? (host === GITHUB_MCP_PUBLIC_HOST ? "GitHub" : `GitHub · ${host}`),
      serverUrl: hostedUrl ?? `github:${existing?.id || host}`,
      authMode: "none",
      kind: "github",
      github,
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
    };
    const discovery = new McpDiscovery(connection.id || "github-test", Date.now() + this.stdioTestTimeoutMs);
    let session: UpstreamSession | undefined;
    try {
      session = await this.connectUpstreamClient(connection, {
        clientName: "pwragent-settings-test",
        discovery,
        recordFailure: false,
        githubToken: token,
      });
      const client = session.client;
      const toolCount = await countSettingsTestTools(client, () => ({
        timeout: discovery.remaining(), signal: discovery.signal,
      }));
      const skillCount = await this.countMcpSkills(client, discovery);
      const version = client.getServerVersion();
      return {
        ok: true,
        account: check,
        ...(github.command ? { command: github.command } : {}),
        ...(version?.version ? { serverVersion: version.version } : {}),
        toolCount,
        ...(skillCount === undefined ? {} : { skillCount }),
        elapsedMs: Date.now() - startedAt,
      };
    } catch (error) {
      const failure = error instanceof McpStdioLaunchError ? error : undefined;
      const classified = classifyGithubSessionFailure(error, github);
      return {
        ok: false,
        problem: classified.problem,
        message: classified.message,
        account: check,
        ...(failure?.output ? { output: failure.output } : {}),
      };
    } finally {
      discovery.close();
      if (session) {
        await session.client.close().catch(async () => {
          await session!.transport.close().catch(() => undefined);
        });
      }
    }
  }

  /**
   * How many skills a session offers, or undefined when it does not offer
   * the skills extension. Pages are counted within the caller's budget; a
   * failure reads as none offered rather than failing the listing.
   */
  private async countMcpSkills(client: Client, discovery: McpDiscovery): Promise<number | undefined> {
    try {
      if (!offersMcpSkills(client.getServerCapabilities?.())) return undefined;
      const { ResultSchema } = await mcpTypes.load();
      let count = 0;
      let cursor: string | undefined;
      for (let page = 0; page < MCP_SKILLS_INDEX_MAX_PAGES; page += 1) {
        const result = await client.request(
          { method: "skills/list", params: cursor !== undefined ? { cursor } : {} } as never,
          ResultSchema,
          { signal: discovery.signal, timeout: discovery.remaining() },
        ) as { skills?: unknown; nextCursor?: unknown };
        if (Array.isArray(result.skills)) count += result.skills.length;
        cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
        if (cursor === undefined) break;
      }
      return count;
    } catch {
      return undefined;
    }
  }

  /**
   * Where a GitHub connection's token comes from. `connectionId` names the
   * stored token, for the token account; the CLI is asked fresh each time.
   */
  private githubTokenSources(connectionId?: string): GithubMcpTokenSources {
    return {
      findGh: this.findGh,
      readGhToken: this.readGhToken,
      readStoredToken: async () => {
        if (!connectionId) return undefined;
        const stored = await this.stdioSecrets.read(connectionId);
        return Object.hasOwn(stored, GITHUB_MCP_TOKEN_ENV) ? stored[GITHUB_MCP_TOKEN_ENV] : undefined;
      },
    };
  }

  /** `github-mcp-server`'s absolute path, resolved on the login PATH. */
  private async resolveGithubLocalCommand(command: string | undefined): Promise<string> {
    return await resolveStdioExecutable(command?.trim() || GITHUB_MCP_LOCAL_PROGRAM, await this.readStdioSearchEnv());
  }

  /**
   * Read `gh auth status --json hosts` with a short TTL and in-flight
   * deduplication so switching between host cards in Settings does not spawn
   * a subprocess per selection. Transient failures are never cached.
   */
  private async readEnterpriseDiscovery(refresh = false): Promise<GithubEnterpriseDiscovery> {
    const ttlMs = 30_000;
    const now = Date.now();
    if (!refresh && this.enterpriseDiscoveryCache) {
      const elapsed = now - this.enterpriseDiscoveryCache.at;
      if (elapsed >= 0 && elapsed < ttlMs) {
        return this.enterpriseDiscoveryCache.result;
      }
    }
    if (refresh) {
      this.enterpriseDiscoveryGen += 1;
      this.enterpriseDiscoveryCache = undefined;
      this.enterpriseDiscoveryPending = undefined;
    } else if (this.enterpriseDiscoveryPending) {
      return await this.enterpriseDiscoveryPending;
    }
    const gen = this.enterpriseDiscoveryGen;
    const pending = this.discoverEnterpriseAccounts()
      .catch((): GithubEnterpriseDiscovery => ({
        state: "unavailable",
        servers: [],
      }))
      .then((result) => {
        if (this.enterpriseDiscoveryGen === gen && result.state !== "unavailable") {
          this.enterpriseDiscoveryCache = { result, at: Date.now() };
        }
        return result;
      })
      .finally(() => {
        if (this.enterpriseDiscoveryPending === pending) {
          this.enterpriseDiscoveryPending = undefined;
        }
      });
    this.enterpriseDiscoveryPending = pending;
    return await pending;
  }

  /**
   * Validate a submitted GitHub connection. The local server's program is
   * resolved now and stored as an absolute path, as a local command's is.
   */
  private async prepareGithubSettings(
    input: GithubMcpSettingsInput | undefined,
  ): Promise<{ github: GithubMcpSettings; token?: string }> {
    if (!input || typeof input !== "object") {
      throw new McpStdioLaunchError("invalid", "Choose an account and a server for GitHub.");
    }
    if (!isGithubMcpAccountSource(input.account) || !isGithubMcpServerLocation(input.server)) {
      throw new McpStdioLaunchError("invalid", "Choose an account and a server for GitHub.");
    }
    let host: string | undefined;
    if (input.host !== undefined) {
      const trimmed = typeof input.host === "string" ? input.host.trim() : "";
      if (trimmed) {
        const canonical = canonicalGithubMcpHost(trimmed);
        if (!canonical || isReservedGithubMcpHost(canonical)) {
          throw new McpStdioLaunchError("invalid", "Enter a valid GitHub hostname such as github.acme.com or acme.ghe.com.");
        }
        if (canonical !== GITHUB_MCP_PUBLIC_HOST) host = canonical;
      }
    }
    const effectiveHost = host ?? GITHUB_MCP_PUBLIC_HOST;
    if (input.account === "gh_cli" && githubMcpHostHasPort(effectiveHost)) {
      throw new McpStdioLaunchError(
        "invalid",
        `GitHub CLI sign-in does not support hosts with a port (${effectiveHost}). Use a personal access token instead.`,
      );
    }
    if (input.server === "hosted" && !githubMcpHostedUrl(effectiveHost)) {
      throw new McpStdioLaunchError(
        "invalid",
        `GitHub hosts no MCP server for ${effectiveHost}. Run github-mcp-server on this computer instead.`,
      );
    }
    const toolsets = normalizeGithubMcpToolsets(input.toolsets);
    // GitHub reads an empty list as its own defaults, so none is not "none".
    if (toolsets.length === 0) throw new McpStdioLaunchError("invalid", "Choose at least one toolset.");
    let token: string | undefined;
    try {
      token = input.account === "token" ? normalizeGithubMcpToken(input.token) : undefined;
    } catch (error) {
      throw new McpStdioLaunchError("invalid", error instanceof Error ? error.message : String(error));
    }
    const command = input.server === "local"
      ? await this.resolveGithubLocalCommand(typeof input.command === "string" ? input.command : undefined)
      : undefined;
    return {
      github: {
        ...(host ? { host } : {}),
        account: input.account,
        server: input.server,
        ...(command ? { command } : {}),
        toolsets,
        readOnly: input.readOnly === true,
        skills: input.skills !== false,
        ...(input.pullRequestArtifacts === true ? { pullRequestArtifacts: true } : {}),
        ...(input.issueArtifacts === true ? { issueArtifacts: true } : {}),
      },
      ...(token ? { token } : {}),
    };
  }

  /**
   * Validate a submitted launch and resolve everything it names.
   *
   * The executable is looked up now and stored as an absolute path; the
   * folder has to exist; a secret left blank on an edit keeps its stored
   * value, and one left blank anywhere else is an error.
   */
  private async prepareStdioLaunch(
    input: McpStdioLaunchInput,
    connectionId?: string,
  ): Promise<{ launch: McpStdioLaunch; secretValues: Record<string, string> }> {
    const normalized = normalizeStdioLaunchInput(input);
    const searchEnv = await this.readStdioSearchEnv();
    const command = await resolveStdioExecutable(normalized.command, searchEnv);
    if (normalized.cwd) {
      const info = await stat(normalized.cwd).catch(() => undefined);
      if (!info?.isDirectory()) {
        throw new McpStdioLaunchError("invalid", `The folder ${normalized.cwd} does not exist.`);
      }
    }
    let stored: Record<string, string> | undefined;
    // Keyed by variable names the operator typed: no prototype to collide with.
    const secretValues: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const entry of normalized.env) {
      if (!entry.secret) continue;
      if (entry.value !== undefined && entry.value !== "") {
        secretValues[entry.name] = entry.value;
        continue;
      }
      if (connectionId) {
        try {
          stored ??= await this.stdioSecrets.read(connectionId);
        } catch {
          throw new McpStdioLaunchError(
            "secret_unavailable",
            "PwrAgent could not read this server's stored secrets. Enter each secret again.",
          );
        }
        const kept = Object.hasOwn(stored, entry.name) ? stored[entry.name] : undefined;
        if (kept !== undefined) {
          secretValues[entry.name] = kept;
          continue;
        }
      }
      throw new McpStdioLaunchError("invalid", `Enter a value for ${entry.name}.`);
    }
    return {
      launch: {
        command,
        args: normalized.args,
        ...(normalized.mcpEvents ? { mcpEvents: true } : {}),
        ...(normalized.cwd ? { cwd: normalized.cwd } : {}),
        env: normalized.env.map((entry) => entry.secret
          ? { name: entry.name, secret: true }
          : { name: entry.name, secret: false, value: entry.value ?? "" }),
      },
      secretValues,
    };
  }

  private async readStdioSearchEnv(): Promise<NodeJS.ProcessEnv> {
    try {
      return await this.resolveStdioSearchEnv();
    } catch (error) {
      connectionLog.warn("login-shell environment unavailable for a local MCP command", {
        error: error instanceof Error ? error.message : String(error),
      });
      // The cached host env still carries the Network & Proxy settings (and
      // loopback in NO_PROXY); raw process.env would hand a local server
      // whatever proxy PwrAgent itself was started with.
      try {
        return getDesktopSettingsService().readHostSpawnEnvSnapshot();
      } catch {
        return process.env;
      }
    }
  }

  /** A transport for a local command, counted while its process runs. */
  private async createStdioTransport(
    connectionId: string,
    launch: McpStdioLaunch,
    secretValues: Record<string, string>,
  ): Promise<OwnedStdioClientTransport> {
    const searchEnv = await this.readStdioSearchEnv();
    const resolved = resolveStdioLaunch({
      launch,
      secretValues,
      processEnv: process.env,
      ...(searchEnv.PATH ? { loginShellPath: searchEnv.PATH } : {}),
      proxyEnvironment: pickProxyEnvironment(searchEnv),
    });
    return new OwnedStdioClientTransport(resolved, this.stdioSpawn, {
      onSpawn: () => {
        if (!connectionId) return;
        this.stdioProcessCounts.set(connectionId, (this.stdioProcessCounts.get(connectionId) ?? 0) + 1);
      },
      onExit: () => {
        if (!connectionId) return;
        const next = (this.stdioProcessCounts.get(connectionId) ?? 1) - 1;
        if (next > 0) this.stdioProcessCounts.set(connectionId, next);
        else this.stdioProcessCounts.delete(connectionId);
      },
    });
  }

  /** Opens one of Boat's fixed pages from this machine. */
  async openBoatLink(target: BoatLinkTarget): Promise<OpenBoatLinkResponse> {
    return await this.boat.openLink(target);
  }

  /**
   * Checks a pasted Boat API key with Boat and stores it encrypted. The key
   * goes to the profile's owner and nowhere else; no status carries it back.
   */
  async connectBoat(apiKey: string): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder, "broker/connect-boat", { apiKey },
      ));
    }
    await this.closeConnectionSessions(BOAT_MCP_CONNECTION_ID);
    await this.boat.connect(apiKey);
    this.invalidateConnectionTools(BOAT_MCP_CONNECTION_ID);
    return this.announced(await this.connectionStatus(this.requireConnection(BOAT_MCP_CONNECTION_ID)));
  }

  /**
   * Starts a browser sign-in to Boat. The status that comes back carries the
   * code Boat's page asks for; the key that results goes straight to the
   * encrypted store.
   */
  async startBoatSignIn(method: BoatSignInMethod): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder, "broker/boat-sign-in", { method },
      ));
    }
    await this.boatSignIn.start(method);
    return this.announced(await this.connectionStatus(this.requireConnection(BOAT_MCP_CONNECTION_ID)));
  }

  async cancelBoatSignIn(): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder, "broker/boat-sign-in-cancel", {},
      ));
    }
    await this.boatSignIn.cancel();
    return this.announced(await this.connectionStatus(this.requireConnection(BOAT_MCP_CONNECTION_ID)));
  }

  /** A thread's Boat sandboxes with what each has cost, for its panel. */
  async listThreadBoatSandboxes(request: ListThreadBoatSandboxesRequest): Promise<ListThreadBoatSandboxesResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<ListThreadBoatSandboxesResponse>(
        ownership.holder, "broker/boat-thread-sandboxes", request,
      );
    }
    const scope = this.boatThreadScope({ threadId: request.threadId, backend: request.backend }, "thread");
    // Nothing recorded: Boat is not asked, and a missing key is not an error.
    if (scope.ownedSandboxIds().size === 0) return { sandboxes: [] };
    const result = await this.boat.callTool(scope, "list_sandboxes", {});
    if (result.isError) throw new Error(boatToolText(result));
    const listed = (result.structuredContent as { sandboxes?: unknown } | undefined)?.sandboxes;
    // Read after the list: it may have dropped a sandbox Boat no longer has.
    const forwards = this.boat.portForwards(scope.ownedSandboxIds());
    return {
      sandboxes: (Array.isArray(listed) ? listed : []).flatMap(boatThreadSandbox).map((sandbox) => {
        const open = forwards
          .filter((forward) => forward.sandboxId === sandbox.id)
          .sort((a, b) => a.port - b.port)
          .map((forward) => ({ port: forward.port, url: forward.url }));
        return open.length ? { ...sandbox, forwards: open } : sandbox;
      }),
    };
  }

  /**
   * Stops or deletes one of a thread's sandboxes, or closes a tunnel into
   * one, for the operator. Only a sandbox that thread created is reachable,
   * as for the thread's agent.
   */
  async changeThreadBoatSandbox(request: ChangeThreadBoatSandboxRequest): Promise<ListThreadBoatSandboxesResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<ListThreadBoatSandboxesResponse>(
        ownership.holder, "broker/boat-thread-sandbox-change", request,
      );
    }
    const scope = this.boatThreadScope({ threadId: request.threadId, backend: request.backend }, "thread");
    const wasOwned = scope.ownedSandboxIds().has(request.sandboxId);
    if (request.action === "close_forward" && !isBoatSandboxPort(request.port)) {
      throw new Error("Name the sandbox port whose tunnel to close.");
    }
    const result = await this.boat.callTool(
      scope,
      request.action === "delete"
        ? "delete_sandbox"
        : request.action === "close_forward" ? "close_port_forward" : "stop_sandbox",
      request.action === "close_forward"
        ? { sandboxId: request.sandboxId, port: request.port }
        : { sandboxId: request.sandboxId },
    );
    // Already gone from Boat is what a delete wanted: the tool has dropped
    // it from the thread, and the list that comes back no longer shows it.
    const gone = request.action === "delete" && wasOwned && !scope.ownedSandboxIds().has(request.sandboxId);
    if (result.isError && !gone) throw new Error(boatToolText(result));
    return await this.listThreadBoatSandboxes(request);
  }

  /** Opens Boat's page for the sign-in in flight, in this machine's browser. */
  async openBoatSignInPage(): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder, "broker/boat-sign-in-open", {},
      );
    }
    await this.boatSignIn.openPage();
    return await this.connectionStatus(this.requireConnection(BOAT_MCP_CONNECTION_ID));
  }

  /** Changes what Boat's tools may do. The next tool call reads it. */
  async setBoatSandboxPolicy(policy: Partial<BoatSandboxPolicy>): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder, "broker/set-boat-sandbox-policy", { policy },
      ));
    }
    return this.announced(await this.connectionStatus(this.registry.setBoatSandboxPolicy(policy)));
  }

  async setBoatCleanupOnPrClose(enabled: boolean): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder, "broker/set-boat-cleanup-on-pr-close", { enabled },
      ));
    }
    return this.announced(await this.connectionStatus(this.registry.setBoatCleanupOnPrClose(enabled)));
  }

  /**
   * Whether PwrAgent supports PR-close cleanup for one connection's sandboxes.
   */
  isSandboxCleanupSupported(connectionId: string): boolean {
    return connectionId === BOAT_MCP_CONNECTION_ID;
  }

  /**
   * Whether PR-close cleanup is on for one connection's sandboxes.
   */
  isSandboxCleanupOnPrCloseEnabled(connectionId: string): boolean {
    if (!this.isSandboxCleanupSupported(connectionId)) return false;
    return this.registry.get(connectionId)?.boatCleanupOnPrClose !== false;
  }

  // Keep the last decision visible while checking again. A late read can
  // only update its own object, never a newer check or a replacement grant.
  // This is diagnostic evidence only. Every request still checks selection.
  private beginBoatSelectionCheck(grant: BridgeGrant) {
    const check = { denied: this.boatSelectionChecks.get(grant)?.denied ?? false, startedAt: process.hrtime.bigint() };
    this.boatSelectionChecks.set(grant, check);
    return check;
  }

  /** Observe a host-side rejection without registering a bridge or calling Boat. */
  observeGatewaySelection(connectionId: string, scopeKey: string): (() => void | Promise<void>) | undefined {
    if (connectionId !== BOAT_MCP_CONNECTION_ID || !scopeKey.startsWith('["gateway",')) return;
    const holder = this.nonOwnerHolder;
    if (holder) {
      // The broker is local to this machine. Use the host's monotonic clock
      // to order a delayed message against the owner's binding and checks.
      // No extra broker round trip on a successful selection.
      const observedAt = process.hrtime.bigint().toString();
      return async () => {
        await this.requestOwnerBroker(holder, "broker/boat-gateway-denied", { scopeKey, observedAt }).catch(() => undefined);
      };
    }
    return this.boatGatewayDenial(scopeKey);
  }

  private boatGatewayDenial(scopeKey: string, observedAt?: bigint): (() => void) | undefined {
    const registration = this.findRegistration(BOAT_MCP_CONNECTION_ID, scopeKey);
    const grant = registration && this.grants.get(registration.token);
    if (!grant) return;
    const previous = this.boatSelectionChecks.get(grant);
    if (observedAt !== undefined && (!previous || observedAt <= previous.startedAt)) return;
    return () => {
      if (this.boatSelectionChecks.get(grant) === previous) this.beginBoatSelectionCheck(grant).denied = true;
    };
  }

  /**
   * What one Boat session may reach: the sandboxes its thread created. A
   * session that names no thread (a Settings tool listing) may call nothing.
   */
  private async boatSessionScope(token: string | undefined): Promise<BoatSessionScope> {
    if (!token) return NO_BOAT_SCOPE;
    const grant = this.grants.get(token);
    if (!grant?.threadId) return NO_BOAT_SCOPE;
    const thread = readGrantThread(grant.threadId);
    if (!thread) {
      const cleanup = readCleanupThread(grant.threadId);
      return cleanup ? this.boatThreadScope(cleanup, "cleanup") : NO_BOAT_SCOPE;
    }
    // Gateway operations already check their own selection (including
    // delegation). A native bridge can outlive the thread's selection.
    if (!thread.backend) {
      if (!grant.backend) return NO_BOAT_SCOPE;
      const check = this.beginBoatSelectionCheck(grant);
      const selected = await this.readGatewaySelection({
        backend: grant.automation?.backend ?? grant.backend,
        threadId: grant.automation?.threadId ?? thread.threadId,
      });
      if (this.grants.get(token) !== grant || grant.threadId !== thread.threadId) return NO_BOAT_SCOPE;
      const denied = !selected.includes(BOAT_MCP_CONNECTION_ID) && !grant.automation?.granted;
      check.denied = denied;
      if (denied) return NO_BOAT_SCOPE;
    }
    return this.boatThreadScope({ threadId: thread.threadId, backend: thread.backend ?? grant.backend }, "thread");
  }

  private boatThreadScope(
    owner: { threadId: string; backend?: string },
    role: "thread" | "cleanup",
  ): BoatSessionScope {
    return {
      role,
      ownedSandboxIds: () => new Set(
        this.threadSandboxes.pendingForThread({ backend: owner.backend ?? "", threadId: owner.threadId })
          .filter((record) => record.connectionId === BOAT_MCP_CONNECTION_ID)
          .map((record) => record.sandboxId),
      ),
      recordOwned: (sandbox) => {
        this.threadSandboxes.recordCreated({
          connectionId: BOAT_MCP_CONNECTION_ID,
          ...sandbox,
          ...(owner.backend ? { backend: owner.backend } : {}),
          threadId: owner.threadId,
          now: Date.now(),
        });
      },
      forgetOwned: (sandboxId) => {
        this.threadSandboxes.markOutcome({
          connectionId: BOAT_MCP_CONNECTION_ID, sandboxId, status: "deleted", now: Date.now(),
        });
      },
      // Read on each push or pull: a thread's directories change.
      ...(role === "thread"
        ? {
            workspaceRoots: async () => {
              const roots = owner.backend
                ? await this.threadRootsResolver?.({
                  backend: owner.backend as AppServerBackendKind,
                  threadId: owner.threadId,
                })
                : undefined;
              return (roots ?? []).map((root) => root.path);
            },
          }
        : {}),
    };
  }

  async authorizeConnection(
    connectionId: string,
    options: { openBrowser?: boolean } = {},
  ): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/authorize",
        { connectionId, ...(options.openBrowser === false ? { openBrowser: false } : {}) },
      ));
    }
    const connection = this.requireConnection(connectionId);
    if (isMcpIpcUrl(connection.serverUrl)) {
      throw new Error("Local IPC uses the server app's approval, not browser OAuth. Approve access in the server app and check the connection in Settings.");
    }
    if (connection.kind === "stdio") {
      throw new Error(`${connection.displayName} is a local command. It has nothing to sign in to.`);
    }
    if (connection.kind === "remote" && connection.authMode === "none") {
      return this.announced(await this.connectionStatus(connection));
    }
    if (connection.kind === "github") {
      // The sign-in lives in gh or in the stored token. Re-reading it is
      // the one thing "authorize" can mean here; the read itself moves the
      // row's revision when the account or its grant changed. A thread's
      // open session connected with the account it was last reset for, so
      // it closes when that one differs, as it does when a connection's
      // headers or secrets change. Sessions an edit already closed connect
      // with the account this read finds. With no earlier answer to compare,
      // the change cannot be ruled out. An unreachable GitHub says nothing
      // about the account, so it changes nothing.
      const key = githubAccountCacheKey(connection.github!);
      const before = this.githubSettledAccounts.get(connection.id);
      const compared = before?.key === key;
      this.githubAccounts.forget(connection.id);
      const status = await this.connectionStatus(connection);
      const current = status.githubAccount;
      const settled = this.githubSettledAccounts.get(connection.id);
      if (!current || current.state === "unreachable" || !settled || settled.key !== key) {
        return this.announced(status);
      }
      if (compared && settled.sessions && sameGithubMcpAccount(settled.sessions, current)) {
        return this.announced(status);
      }
      // Closing also drops the tools and moves the revision.
      await this.closeConnectionSessions(connection.id, false, current);
      return this.announced({ ...status, discovery: this.discoveryStatus(connection.id) });
    }
    if (isPwrSuiteRelayKind(connection.kind)) {
      // The app approves each session in its own window, so there is nothing
      // to sign in to. An OAuth credential from before local IPC opens
      // nothing now, so it is dropped. A new install can offer other tools.
      await this.credentialVault.delete(connection.id);
      if (connection.kind === "pwrsnap") await this.settings.clearPwrSnapMcpCredential();
      this.invalidateConnectionTools(connectionId);
      return this.announced(await this.connectionStatus(connection));
    }
    if (connection.kind === "boat") {
      // Sign-in has its own request, which names a method. This is
      // Refresh status.
      await this.boat.readStatus(true);
      return this.announced(await this.connectionStatus(connection));
    }
    return await this.authorizeRemote(connection, undefined, undefined, undefined, options.openBrowser !== false);
  }

  /**
   * Complete an in-flight OAuth sign-in by pasting the browser's final
   * callback URL (for remote/headless hosts or browsers on another device).
   */
  async submitAuthorizationCallback(
    request: SubmitMcpAuthorizationCallbackRequest,
  ): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/submit-authorize-callback",
        request,
      ));
    }
    const connection = this.requireConnection(request.connectionId);
    const pending = this.pendingAuthorizations.get(connection.id);
    if (!pending?.submitCallbackUrl || !pending.completion) {
      throw new Error(`No sign-in is waiting for ${connection.displayName}. Start Authorize again.`);
    }
    pending.submitCallbackUrl(request.callbackUrl);
    return await pending.completion;
  }

  private async authorizeRemote(
    connection: McpConnectionRecord,
    assertAllowed?: () => void,
    silentWindow?: AbortSignal,
    requireWaiter?: () => Promise<void>,
    openBrowser = true,
  ): Promise<McpConnectionStatus> {
    const connectionId = connection.id;
    assertAllowed?.();
    const coordinator = await this.ensureCoordinatorFor(connection);
    // Restore the first attempt's state before its callback rejection runs.
    coordinator.abandonAuthorization();
    this.abandonPendingAuthorization(
      connectionId,
      `A newer ${connection.displayName} authorization replaced this one.`,
    );
    const controller = new AbortController();
    let callback: Awaited<ReturnType<typeof this.createOAuthCallback>> | undefined;
    let resolveCompletion: ((status: McpConnectionStatus) => void) | undefined;
    let rejectCompletion: ((error: unknown) => void) | undefined;
    const completion = new Promise<McpConnectionStatus>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    completion.catch(() => {});
    const pending: {
      abandon: (reason: string) => void;
      automatic: boolean;
      startedAt: number;
      authorizationUrl?: string;
      redirectUrl?: string;
      submitCallbackUrl?: (rawCallbackUrl: string) => void;
      completion: Promise<McpConnectionStatus>;
    } = {
      automatic: Boolean(assertAllowed),
      startedAt: Date.now(),
      completion,
      abandon: (reason: string) => {
        controller.abort(new Error(reason));
        callback?.abandon(reason);
      },
    };
    this.pendingAuthorizations.set(connectionId, pending);
    // Discovery can hang before the callback begins its own five-minute wait.
    // A turn that already asked for help must not open a new tab later.
    const stopBeforeRedirect = () => pending.abandon("Sign-in needs operator assistance.");
    silentWindow?.addEventListener("abort", stopBeforeRedirect, { once: true });
    if (silentWindow?.aborted) stopBeforeRedirect();
    const check = (): void => {
      controller.signal.throwIfAborted();
      assertAllowed?.();
    };
    try {
      await this.closeConnectionSessions(connectionId, Boolean(assertAllowed));
      check();
      const authorizationState = randomBytes(24).toString("base64url");
      callback = await this.createOAuthCallback(
        authorizationState,
        connection.displayName,
        connectionId,
        this.serverIcons.peek(connection.serverUrl),
      );
      pending.redirectUrl = callback.url.href;
      pending.submitCallbackUrl = callback.submitCallbackUrl;
      if (controller.signal.aborted) callback.abandon("Sign-in was cancelled.");
      check();
      await coordinator.authorize({
        redirectUrl: callback.url,
        assertAllowed: check,
        signal: controller.signal,
        state: authorizationState,
        onRedirect: async (url) => {
          await requireWaiter?.();
          check();
          silentWindow?.throwIfAborted();
          silentWindow?.removeEventListener("abort", stopBeforeRedirect);
          pending.authorizationUrl = url.href;
          this.announceChanged([connectionId]);
          if (openBrowser) {
            try {
              await this.openAuthorizationUrl(url);
            } catch (openError) {
              // On headless/remote hosts where no local browser can open, keep
              // the pending authorization alive so the operator can copy the
              // link and paste back the callback URL.
              if (assertAllowed) throw openError;
              connectionLog.warn("Could not open local browser for MCP OAuth; paste-back remains available", {
                connectionId,
                error: openError instanceof Error ? openError.message : String(openError),
              });
            }
          }
        },
        waitForCode: callback.waitForCode,
      });
      // A different account can see a different set of tools.
      this.invalidateConnectionTools(connectionId);
      callback.complete(
        "connected",
        `PwrAgent can now offer ${connection.displayName} to the agents and threads you choose.`,
      );
      const result = this.announced(await this.connectionStatus(connection));
      resolveCompletion?.(result);
      return result;
    } catch (cause) {
      callback?.complete(
        "failed",
        cause instanceof Error
          ? cause.message
          : "The secure connection could not be completed.",
      );
      // Its sessions are already closed and its state moved; other windows
      // must hear it as they would a success.
      this.announceChanged([connectionId]);
      rejectCompletion?.(cause);
      throw cause;
    } finally {
      silentWindow?.removeEventListener("abort", stopBeforeRedirect);
      if (this.pendingAuthorizations.get(connectionId) === pending) {
        this.pendingAuthorizations.delete(connectionId);
      }
      await callback?.close();
    }
  }

  /**
   * Release PwrAgent's side of an authorization the operator gave up on.
   *
   * The browser round trip is beyond reach; this closes the loopback listener
   * waiting for it so the port is free and the in-flight `authorizeConnection`
   * rejects now rather than at the five-minute timeout. Returns the
   * connection's state afterwards, which is the one it held before the attempt
   * began -- cancelling authorization is not the same as disconnecting, and
   * neither the stored credentials nor the reported state are changed by it.
   */
  async cancelAuthorization(connectionId: string): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/cancel-authorize",
        { connectionId },
      ));
    }
    const connection = this.requireConnection(connectionId);
    if (connection.authMode === "none" || connection.authMode === "api_key") return this.announced(await this.connectionStatus(connection));
    // Retire the attempt in the coordinator *before* ending its wait, so the
    // rejection that follows lands on a stale attempt and cannot report a
    // called-off authorization as `reauthorization_required`. Doing it the
    // other way round is a race the cancel loses: the reject resolves the
    // coordinator's catch first, and a healthy connection ends up claiming
    // "Login required" with its credentials untouched.
    this.coordinatorFor(connection).abandonAuthorization();
    this.abandonPendingAuthorization(
      connectionId,
      `${connection.displayName} authorization was cancelled.`,
    );
    return this.announced(await this.connectionStatus(connection));
  }

  private cancelAutomaticSignIn(connectionId: string): void {
    if (!this.pendingAuthorizations.get(connectionId)?.automatic) return;
    this.coordinators.get(connectionId)?.abandonAuthorization();
    this.abandonPendingAuthorization(connectionId, "Automatic sign-in was cancelled.");
  }

  private abandonPendingAuthorization(connectionId: string, reason: string): void {
    const pending = this.pendingAuthorizations.get(connectionId);
    if (!pending) return;
    this.pendingAuthorizations.delete(connectionId);
    pending.abandon(reason);
  }

  /**
   * Whether a local IPC connection has a session bearer token stored.
   *
   * The edit dialog asks once, when it opens, so its token box can say
   * `Saved in keychain` or `Not set`. `connectionStatus` cannot carry it:
   * status is read on every listing, window focus and federation peer read,
   * and a tokenless IPC connection must never decrypt the credential vault
   * for that. Nothing is persisted, so the answer cannot drift from the vault.
   */
  async readIpcBearerTokenState(
    request: ReadMcpIpcBearerTokenStateRequest,
  ): Promise<ReadMcpIpcBearerTokenStateResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<ReadMcpIpcBearerTokenStateResponse>(
        ownership.holder,
        "broker/ipc-bearer-token-state",
        request,
      );
    }
    const connection = this.requireConnection(request.connectionId);
    if (!isMcpIpcUrl(connection.serverUrl)) return { connectionId: connection.id, stored: false };
    // Keyed by URL: a token issued for an old URL is not this server's.
    const credential = await this.credentialVault.read(connection.id, connection.serverUrl);
    return { connectionId: connection.id, stored: Boolean(credential?.ipcBearerToken) };
  }

  /**
   * Rename or re-point a connection.
   *
   * A changed URL drops the stored credentials before the record moves: they
   * were issued by the old server, and leaving them in place would let a
   * connection report `Ready` against an endpoint that never authorized it.
   */
  async updateConnection(
    request: UpdateMcpConnectionRequest,
  ): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      if (request.ipcBearerToken !== undefined) {
        throw new Error("Set the IPC session token in the PwrAgent instance that owns this profile's MCP gateway.");
      }
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/update",
        request,
      ));
    }
    const existing = this.requireConnection(request.connectionId);
    const ipcBearerToken = request.ipcBearerToken === undefined ? undefined : normalizeMcpIpcBearerToken(request.ipcBearerToken);
    if (ipcBearerToken !== undefined && !isMcpIpcUrl(request.serverUrl ?? existing.serverUrl)) throw new Error("Session bearer tokens require a local IPC URL.");
    if (existing.kind === "stdio") {
      return this.announced(await this.updateStdioConnection(existing, request));
    }
    if (existing.kind === "github") {
      return this.announced(await this.updateGithubConnection(existing, request));
    }
    if (request.github !== undefined) {
      throw new Error("Only a GitHub connection has GitHub settings.");
    }
    if (request.stdio !== undefined) {
      throw new Error("A remote server has no command. Remove it and add a local command instead.");
    }
    const targetUrl = request.serverUrl ?? existing.serverUrl;
    const targetIpc = isMcpIpcUrl(targetUrl);
    if (targetIpc && (request.headers?.length || request.oauthClient)) {
      throw new Error("Local IPC connections do not support HTTP headers or OAuth clients.");
    }
    // Never carry stored remote secrets (API-key headers or OAuth client secret)
    // across an origin change.
    const originChanged = !targetIpc && !hasSameRemoteOrigin(existing.serverUrl, targetUrl);
    // Only tolerate a vault read failure when old secrets are being discarded
    // anyway (origin change or switch to IPC); otherwise failing closed prevents
    // an unrelated edit from silently overwriting stored secrets with `{}`.
    const previousRemoteSecrets: McpRemoteConnectionSecrets = hasStoredRemoteSecrets(existing)
      ? (targetIpc || originChanged
          ? await this.remoteSecrets.read(existing.id).catch((): McpRemoteConnectionSecrets => ({ headers: {} }))
          : await this.remoteSecrets.read(existing.id))
      : { headers: {} };
    const reusableRemoteSecrets: McpRemoteConnectionSecrets = originChanged
      ? { headers: {} }
      : previousRemoteSecrets;

    const preparedHeaders = request.headers !== undefined
      ? prepareRemoteHttpHeaders(request.headers, reusableRemoteSecrets.headers)
      : undefined;
    const preparedOAuth = request.oauthClient === null
      ? null
      : request.oauthClient !== undefined
        ? prepareRemoteOAuthClient(request.oauthClient, reusableRemoteSecrets.oauthClientSecret)
        : undefined;

    const nextAuthMode: "oauth" | "none" = targetIpc
      ? "none"
      : request.authMode !== undefined
        ? request.authMode
        : existing.authMode === "none" && !isMcpIpcUrl(existing.serverUrl)
          ? "none"
          : "oauth";
    const effectiveOAuthClient = preparedOAuth === null
      ? undefined
      : preparedOAuth !== undefined
        ? preparedOAuth.config
        : existing.oauthClient;
    if (nextAuthMode !== "oauth" && effectiveOAuthClient && request.oauthClient !== null) {
      if (request.oauthClient !== undefined) {
        throw new Error("Custom OAuth client settings apply only to OAuth connections.");
      }
    }
    const clearOAuthClientForNone = nextAuthMode !== "oauth" && existing.oauthClient !== undefined;
    const droppedSecretHeadersOnOriginChange = originChanged
      && preparedHeaders === undefined
      && Boolean(existing.headers?.some((entry) => entry.secret));
    const clearedOAuthClientSecretOnOriginChange = originChanged
      && preparedOAuth === undefined
      && nextAuthMode === "oauth"
      && existing.oauthClient?.hasClientSecret === true;

    const nextRemoteSecrets = {
      headers: targetIpc
        ? {}
        : preparedHeaders !== undefined
          ? preparedHeaders.secretValues
          : (reusableRemoteSecrets.headers ?? {}),
      ...(!targetIpc && nextAuthMode === "oauth"
        ? preparedOAuth === null
          ? {}
          : preparedOAuth !== undefined
            ? (preparedOAuth.clientSecret ? { oauthClientSecret: preparedOAuth.clientSecret } : {})
            : (reusableRemoteSecrets.oauthClientSecret
              ? { oauthClientSecret: reusableRemoteSecrets.oauthClientSecret }
              : {})
        : {}),
    };
    const mustClearOldSecrets = hasStoredRemoteSecrets(existing) && (originChanged || targetIpc);
    const remoteSecretsChanged = mustClearOldSecrets || !sameRemoteSecrets(previousRemoteSecrets, nextRemoteSecrets);

    const {
      connection,
      serverUrlChanged,
      authModeChanged,
      headersChanged,
      oauthClientChanged,
    } = this.registry.update({
      connectionId: request.connectionId,
      displayName: request.displayName,
      serverUrl: request.serverUrl,
      autoReauthorize: request.autoReauthorize,
      ...(existing.kind === "remote" && !targetIpc && request.authMode !== undefined
        ? { authMode: nextAuthMode }
        : {}),
      ...(preparedHeaders !== undefined
        ? { headers: preparedHeaders.headers }
        : targetIpc && existing.headers?.length
          ? { headers: [] }
          : droppedSecretHeadersOnOriginChange
            ? { headers: (existing.headers ?? []).filter((entry) => !entry.secret) }
            : {}),
      ...(preparedOAuth === null || clearOAuthClientForNone || targetIpc
        ? { oauthClient: null }
        : preparedOAuth !== undefined
          ? { oauthClient: preparedOAuth.config }
          : clearedOAuthClientSecretOnOriginChange && existing.oauthClient
            ? {
                oauthClient: {
                  clientId: existing.oauthClient.clientId,
                  ...(existing.oauthClient.issuer ? { issuer: existing.oauthClient.issuer } : {}),
                  ...(existing.oauthClient.tokenEndpoint
                    ? { tokenEndpoint: existing.oauthClient.tokenEndpoint }
                    : {}),
                },
              }
            : {}),
    });

    if (remoteSecretsChanged) {
      try {
        await this.remoteSecrets.write(connection.id, nextRemoteSecrets);
      } catch (error) {
        this.registry.restore(existing);
        throw error;
      }
    }

    if (serverUrlChanged || authModeChanged || oauthClientChanged || !connection.autoReauthorize) {
      this.cancelAutomaticSignIn(connection.id);
    }
    if (serverUrlChanged || authModeChanged || oauthClientChanged) {
      await this.closeConnectionSessions(request.connectionId);
      if (existing.authMode === "oauth") {
        await (await this.ensureCoordinatorFor(existing, { allowMissingClientSecret: true })).disconnect();
      } else if (isMcpIpcUrl(existing.serverUrl)) {
        await this.credentialVault.delete(existing.id);
      }
      this.coordinators.delete(request.connectionId);
      this.loadedOAuthClientSecrets.delete(request.connectionId);
      this.invalidateConnectionTools(request.connectionId);
      if (serverUrlChanged && !this.hasOtherConnectionAtUrl(existing.serverUrl, connection.id)) {
        this.serverIcons.forget(existing.serverUrl);
      }
    } else if (headersChanged || remoteSecretsChanged) {
      await this.closeConnectionSessions(request.connectionId);
      this.coordinators.delete(request.connectionId);
      this.loadedOAuthClientSecrets.delete(request.connectionId);
      this.invalidateConnectionTools(request.connectionId);
    }
    if (ipcBearerToken !== undefined) {
      await this.closeConnectionSessions(request.connectionId);
      if (ipcBearerToken) await this.credentialVault.write(connection.id, { resourceUrl: connection.serverUrl, ipcBearerToken });
      else await this.credentialVault.delete(connection.id);
      this.invalidateConnectionTools(connection.id);
    }
    return this.announced(await this.connectionStatus(connection));
  }

  /**
   * Rename a GitHub connection or change its account, server or toolsets.
   *
   * Any change but a rename closes its sessions, so a thread's next call
   * connects with what Settings now shows. A token typed in the form
   * replaces the stored one; switching to the CLI sign-in deletes it.
   */
  private async updateGithubConnection(
    existing: McpConnectionRecord,
    request: UpdateMcpConnectionRequest,
  ): Promise<McpConnectionStatus> {
    if (request.serverUrl !== undefined || request.stdio !== undefined) {
      throw new Error("A GitHub connection has no URL or command to edit. Change its account or server instead.");
    }
    const existingHost = githubMcpHost(existing.github);
    let githubInput = request.github;
    if (githubInput) {
      if (githubInput.host !== undefined && githubInput.host.trim() !== "") {
        const requestedHost = canonicalGithubMcpHost(githubInput.host);
        if (!requestedHost || requestedHost !== existingHost) {
          throw new McpStdioLaunchError(
            "invalid",
            "A connection keeps its host. To use another, add a new connection.",
          );
        }
      }
      githubInput = {
        ...githubInput,
        ...(existing.github?.host ? { host: existing.github.host } : {}),
      };
    }
    const prepared = githubInput ? await this.prepareGithubSettings(githubInput) : undefined;
    const github = prepared?.github;
    if (github?.account === "token" && !prepared?.token) {
      // Switching to a token needs one; keeping a token account keeps its own.
      const stored = await this.githubTokenSources(existing.id).readStoredToken().catch(() => undefined);
      if (!stored) throw new McpStdioLaunchError("invalid", "Paste a personal access token.");
    }
    const { connection, launchChanged } = this.registry.update({
      connectionId: existing.id,
      ...(request.displayName === undefined ? {} : { displayName: request.displayName }),
      ...(github ? { github } : {}),
    });
    let tokenChanged = false;
    try {
      const stored = prepared?.token
        ? await this.githubTokenSources(existing.id).readStoredToken().catch(() => undefined)
        : undefined;
      if (prepared?.token && prepared.token !== stored) {
        await this.stdioSecrets.write(existing.id, { [GITHUB_MCP_TOKEN_ENV]: prepared.token });
        tokenChanged = true;
      } else if (github?.account === "gh_cli" && existing.github?.account === "token") {
        await this.stdioSecrets.delete(existing.id);
        tokenChanged = true;
      }
    } catch (error) {
      this.registry.update({ connectionId: existing.id, displayName: existing.displayName, github: existing.github! });
      throw error;
    }
    if (launchChanged || tokenChanged) {
      await this.closeConnectionSessions(existing.id);
      this.invalidateConnectionTools(existing.id);
      this.discoveryHealth.delete(existing.id);
      this.githubAccounts.forget(existing.id);
    }
    return await this.connectionStatus(connection);
  }

  /**
   * Rename or re-launch a local command.
   *
   * A changed launch stops every running copy: a thread's next call starts
   * the new command, rather than a server that was configured differently
   * from what Settings now shows. Secrets are written after the record, and
   * the record is put back if they cannot be.
   */
  private async updateStdioConnection(
    existing: McpConnectionRecord,
    request: UpdateMcpConnectionRequest,
  ): Promise<McpConnectionStatus> {
    if (request.serverUrl !== undefined) {
      throw new Error("A local command has no URL. Remove it and add a remote server instead.");
    }
    const prepared = request.stdio
      ? await this.prepareStdioLaunch(request.stdio, existing.id)
      : undefined;
    // A save from the edit dialog always carries the launch. Only a launch or
    // secret that actually changed restarts running copies; a rename must not
    // throw away every thread's server state.
    const previousSecrets = prepared
      ? await this.stdioSecrets.read(existing.id).catch(() => undefined)
      : undefined;
    const secretsChanged = prepared !== undefined
      && !sameSecretValues(previousSecrets, prepared.secretValues);
    const { connection, launchChanged } = this.registry.update({
      connectionId: existing.id,
      ...(request.displayName === undefined ? {} : { displayName: request.displayName }),
      ...(prepared ? { launch: prepared.launch } : {}),
    });
    if (prepared && secretsChanged) {
      try {
        await this.stdioSecrets.write(existing.id, prepared.secretValues);
      } catch (error) {
        this.registry.update({
          connectionId: existing.id,
          displayName: existing.displayName,
          launch: existing.stdio!,
        });
        throw error;
      }
    }
    if (launchChanged || secretsChanged) {
      await this.closeConnectionSessions(existing.id);
      this.discoveryHealth.delete(existing.id);
    }
    if (launchChanged) {
      const previousIconKey = mcpConnectionIconCacheKey(existing);
      if (previousIconKey && !this.hasOtherConnectionAtIconKey(previousIconKey, connection.id)) {
        this.serverIcons.forget(previousIconKey);
      }
    }
    return await this.connectionStatus(connection);
  }

  /**
   * Check a URL before a record exists for it.
   *
   * `createConnection` persists first and authorizes second, so every failure
   * — a typo, a stdio command line, a bearer-token server — produced a saved
   * row and a raw error string with no way to edit it. Probing first lets the
   * screen say what it found, in the operator's terms, while nothing is
   * written.
   */
  async probeConnection(
    request: ProbeMcpConnectionRequest,
  ): Promise<ProbeMcpConnectionResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<ProbeMcpConnectionResponse>(
        ownership.holder,
        "broker/probe",
        request,
      );
    }
    let probeHeaders: Record<string, string> | undefined;
    if (request.headers && request.headers.length > 0) {
      const existing = request.connectionId
        ? this.registry.get(request.connectionId)
        : undefined;
      const canReuseExistingSecrets = existing?.kind === "remote"
        && !isMcpIpcUrl(existing.serverUrl)
        && hasStoredRemoteSecrets(existing)
        && hasSameRemoteOrigin(existing.serverUrl, request.serverUrl);
      const existingSecrets = canReuseExistingSecrets
        ? (await this.remoteSecrets.read(existing.id).catch(() => ({ headers: {} }))).headers ?? {}
        : {};
      const prepared = prepareRemoteHttpHeaders(request.headers, existingSecrets);
      probeHeaders = await resolveRemoteHttpHeaders(prepared.headers, prepared.secretValues);
    }
    // Probe and authorization share transport rules, including support for
    // configured servers on private networks and custom loopback endpoints.
    return await probeMcpConnectionUrl(
      request.serverUrl,
      createMcpSafeFetch({ fetchFn: this.fetchFn }),
      probeHeaders ? { headers: probeHeaders } : undefined,
    );
  }

  /**
   * Resolve cached or freshly fetched icons for remote HTTP connections.
   * Invoked on demand by Settings views so background status listing never
   * makes unsolicited outbound network requests.
   */
  async resolveConnectionIcons(
    request: ResolveMcpConnectionIconsRequest = {},
  ): Promise<ResolveMcpConnectionIconsResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<ResolveMcpConnectionIconsResponse>(
        ownership.holder,
        "broker/resolve-icons",
        request,
      );
    }
    const filter = request.connectionIds ? new Set(request.connectionIds) : undefined;
    const targets = this.registry.list().filter((connection) =>
      mcpConnectionIconCacheKey(connection) !== undefined
      && (!filter || filter.has(connection.id)));

    const icons: Record<string, string> = {};
    const newlyResolvedIds: string[] = [];
    const concurrency = 4;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < targets.length) {
        const connection = targets[cursor++]!;
        const iconKey = mcpConnectionIconCacheKey(connection);
        if (!iconKey) continue;
        const before = this.serverIcons.peek(iconKey);
        const icon = connection.kind === "stdio"
          ? await this.serverIcons.resolveLocalCommandIcon(
              iconKey,
              connection.stdio!.command,
              connection.stdio!.args,
            )
          : isMcpIpcUrl(connection.serverUrl)
            ? await this.serverIcons.resolveLocalIpcIcon(connection.serverUrl)
            : await this.serverIcons.resolveFavicon(connection.serverUrl);
        if (icon) {
          icons[connection.id] = icon;
          if (icon !== before) {
            newlyResolvedIds.push(connection.id);
          }
        }
      }
    };

    await Promise.all(
      Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()),
    );
    if (newlyResolvedIds.length > 0) {
      this.announceChanged(newlyResolvedIds);
    }
    return { icons };
  }

  /**
   * Read-only scan of standard external agent CLI MCP config files on this
   * machine. Secret values are redacted before returning over IPC.
   */
  async scanAgentMcpConfigs(
    request: ScanAgentMcpConfigsRequest = {},
  ): Promise<ScanAgentMcpConfigsResponse> {
    return await scanExternalAgentMcpConfigs({
      projectDirectories: request.projectDirectories,
      existingConnections: this.registry.list(),
    });
  }

  /**
   * Copy a discovered external CLI MCP server into PwrAgent. Secret values are
   * read strictly inside the main process and written directly into PwrAgent's
   * encrypted vaults without modifying any external config file.
   */
  async copyAgentMcpConfig(
    request: CopyAgentMcpConfigRequest,
  ): Promise<McpConnectionStatus> {
    const createRequest = await resolveAgentMcpCopyRequest(request.importId, {
      displayName: request.displayName,
      configPath: request.configPath,
      projectDirectories: request.projectDirectories,
      existingConnections: this.registry.list(),
    });
    return await this.createConnection(createRequest);
  }

  /**
   * Copy multiple discovered external CLI MCP servers in a single read-only
   * config scan, preserving unique names and skipping duplicates across CLIs.
   */
  async copyAgentMcpConfigs(
    request: CopyAgentMcpConfigsRequest,
  ): Promise<CopyAgentMcpConfigsResponse> {
    const resolved = await resolveAgentMcpCopyRequests(request.items, {
      projectDirectories: request.projectDirectories,
      existingConnections: this.registry.list(),
    });
    const copied: CopyAgentMcpConfigsResponse["copied"] = [];
    const failed: CopyAgentMcpConfigsResponse["failed"] = [];
    for (const item of resolved) {
      if (!item.ok) {
        failed.push({ importId: item.importId, error: item.error });
        continue;
      }
      try {
        const connection = await this.createConnection(item.request);
        copied.push({ importId: item.importId, connection });
      } catch (error) {
        failed.push({
          importId: item.importId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { copied, failed };
  }

  /**
   * The bridge a thread is actually running for a connection, if any.
   *
   * Only the caller that builds the agent's config knows how a bridge is
   * aliased there, so this hands back the registration rather than a name.
   */
  peekThreadBridge(
    connectionId: string,
    threadId: string,
    backend: AppServerBackendKind = "codex",
  ): McpConnectionBridgeServer | undefined {
    return this.findRegistration(connectionId, threadId, backend)?.server;
  }

  /** When this thread's selection was last handed to the agent, in epoch ms. */
  threadHandoverAt(threadId: string): number | undefined {
    return this.threadHandovers.get(threadId);
  }

  /** Records that a thread's selection reached the agent. */
  noteThreadHandover(threadId: string, at: number): void {
    this.threadHandovers.set(threadId, at);
  }

  async disconnectConnection(connectionId: string): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/disconnect",
        { connectionId },
      ));
    }
    const existing = this.requireConnection(connectionId);
    this.cancelAutomaticSignIn(connectionId);
    const connection = existing.autoReauthorize
      ? this.registry.update({ connectionId, autoReauthorize: false }).connection : existing;
    await this.closeConnectionSessions(connectionId);
    if (isMcpIpcUrl(connection.serverUrl)) {
      await this.credentialVault.delete(connection.id);
      this.invalidateConnectionTools(connectionId);
      return this.announced(await this.connectionStatus(this.registry.setEnabled(connectionId, false)));
    }
    if (connection.kind === "boat") {
      // Removes PwrAgent's copy of the key. It stays valid at Boat until the
      // operator revokes it there, and running sandboxes keep running.
      await this.boatSignIn.cancel();
      await this.boat.closePortForwards();
      await this.boat.disconnect();
      this.invalidateConnectionTools(connectionId);
      return this.announced(await this.connectionStatus(connection));
    }
    // A local command holds no credentials to discard; stopping its running
    // copies is all a disconnect can mean. PwrSnap revokes the session its
    // relay held when the relay stops.
    if (runsLocalProcess(connection)) return this.announced(await this.connectionStatus(connection));
    if (connection.authMode === "oauth") {
      await (await this.ensureCoordinatorFor(connection, { allowMissingClientSecret: true })).disconnect();
      if (connection.oauthClient?.hasClientSecret && !this.loadedOAuthClientSecrets.has(connection.id)) {
        this.coordinators.delete(connection.id);
      }
    }
    this.invalidateConnectionTools(connectionId);
    return this.announced(await this.connectionStatus(connection));
  }

  /**
   * Park or restore a connection profile-wide.
   *
   * Disabling closes live sessions so a thread mid-flight stops using a
   * connection the operator just withdrew, but leaves credentials intact so
   * re-enabling does not force another browser authorization.
   */
  async setConnectionEnabled(
    connectionId: string,
    enabled: boolean,
  ): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/set-enabled",
        { connectionId, enabled },
      ));
    }
    this.requireConnection(connectionId);
    const connection = this.registry.setEnabled(connectionId, enabled);
    this.forgetAccessReport(connectionId);
    if (!enabled) {
      this.cancelAutomaticSignIn(connectionId);
      await this.closeConnectionSessions(connectionId);
    }
    return this.announced(await this.connectionStatus(connection));
  }

  /**
   * Choose whether a new thread starts with this connection selected.
   *
   * Nothing live changes: no session opens or closes, and no existing thread's
   * selection is touched. The flag is read when a new-thread draft is seeded,
   * which is where `mcpConnectionIdsForNewThread` also refuses a connection
   * that is parked or has no working credentials.
   */
  async setConnectionSelectForNewThreads(
    connectionId: string,
    selectForNewThreads: boolean,
  ): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/set-select-for-new-threads",
        { connectionId, selectForNewThreads },
      ));
    }
    this.requireConnection(connectionId);
    const connection = this.registry.setSelectForNewThreads(
      connectionId,
      selectForNewThreads,
    );
    return this.announced(await this.connectionStatus(connection));
  }

  /**
   * Choose whether images in text pasted from Linear are fetched through a
   * Linear connection. Nothing live changes: the next paste reads it.
   */
  async setLinearPasteImages(enabled: boolean): Promise<void> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      await this.requestOwnerBroker<null>(
        ownership.holder,
        "broker/set-linear-paste-images",
        { enabled },
      );
      return;
    }
    this.registry.setLinearPasteImages(enabled);
    // Announced even with no Linear connection, so every Settings window
    // re-reads the switch.
    this.announceChanged(
      this.registry.list()
        .filter((connection) => connection.linearPasteImages !== undefined)
        .map((connection) => connection.id),
    );
  }

  /** Whether images in text pasted from Linear are attached. Profile-local. */
  isLinearPasteImagesEnabled(): boolean {
    return this.registry.isLinearPasteImagesEnabled();
  }

  /**
   * The Linear connections a paste may fetch images through, or `undefined`
   * when the setting is off. Reads the local registry: config.toml is
   * profile-local. Signed-in state is checked when the session opens.
   */
  linearPasteConnectionIds(): string[] | undefined {
    // The setting also governs fetching a fresh signed link, which needs no
    // connection, so it is read from config rather than from Linear rows.
    if (!this.registry.isLinearPasteImagesEnabled()) return undefined;
    return this.registry.list()
      .filter((connection) => connection.linearPasteImages !== undefined && connection.enabled)
      .map((connection) => connection.id);
  }

  /**
   * Choose when a gateway call to this connection asks first.
   *
   * Nothing live changes. The gateway reads the mode as each call reaches
   * approval, so the next call follows it and a running one is not touched.
   */
  async setConnectionToolApproval(
    connectionId: string,
    toolApproval: McpConnectionToolApproval,
  ): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/set-tool-approval",
        { connectionId, toolApproval },
      ));
    }
    this.requireConnection(connectionId);
    const connection = this.registry.setToolApproval(connectionId, toolApproval);
    this.forgetAccessReport(connectionId);
    return this.announced(await this.connectionStatus(connection));
  }

  /**
   * Set or clear one project's Tool approval for a connection. Like the
   * connection's own mode, the gateway reads it as each call reaches
   * approval, so nothing live changes.
   */
  async setConnectionProjectToolApproval(
    connectionId: string,
    repository: string,
    toolApproval: McpConnectionToolApproval | null,
  ): Promise<McpConnectionStatus> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return this.announced(await this.requestOwnerBroker<McpConnectionStatus>(
        ownership.holder,
        "broker/set-project-tool-approval",
        { connectionId, repository, toolApproval },
      ));
    }
    this.requireConnection(connectionId);
    const connection = this.registry.setProjectToolApproval(connectionId, repository, toolApproval);
    this.forgetAccessReport(connectionId);
    return this.announced(await this.connectionStatus(connection));
  }

  /**
   * The tools a managed connection publishes, read outside any thread.
   *
   * A managed connection is only ever opened on a thread's behalf, so
   * Settings could name it but not say what it offers -- the Codex list below
   * it shows every tool because Codex has already started those servers. This
   * opens a short-lived session of its own, pages through `tools/list`, and
   * closes it again, keeping the answer until something that could change it
   * happens.
   *
   * A parked connection is still listed: this is the operator inspecting a
   * server, not a thread reaching one, and "what would I be offering?" is a
   * fair question to ask before offering it. The gateway switch is honored,
   * because turning it off is the operator saying PwrAgent should not be
   * talking to these servers at all.
   */
  async listConnectionTools(
    request: ListMcpConnectionToolsRequest,
  ): Promise<ListMcpConnectionToolsResponse> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<ListMcpConnectionToolsResponse>(
        ownership.holder,
        "broker/list-tools",
        request,
      );
    }
    if (!this.gatewayEnabled()) throw new Error(GATEWAY_OFF_ERROR);
    const connection = this.requireConnection(request.connectionId);
    if (request.scriptCatalogOnly) return this.readConnectionTools(connection, undefined);
    const readAccess = request.readAccess === true;
    if (request.refresh || readAccess) this.invalidateConnectionTools(connection.id, { revise: false });
    const cached = this.toolInventories.get(connection.id);
    if (cached) return cached;
    const pending = this.toolInventoryReads.get(connection.id);
    if (pending) return await pending;
    const generation = this.toolInventoryCacheGenerations.get(connection.id) ?? 0;
    const read = this.readConnectionTools(connection, generation, readAccess).finally(() => {
      if (this.toolInventoryReads.get(connection.id) === read) {
        this.toolInventoryReads.delete(connection.id);
      }
    });
    this.toolInventoryReads.set(connection.id, read);
    return await read;
  }

  private invalidateConnectionTools(connectionId: string, options: { revise?: boolean } = {}): void {
    this.evictConnectionToolInventory(connectionId);
    this.evictGatewayCatalogsForConnection(connectionId);
    this.toolInventoryGenerations.set(
      connectionId,
      (this.toolInventoryGenerations.get(connectionId) ?? 0) + 1,
    );
    if (options.revise !== false) {
      this.catalogRevisions.set(connectionId, (this.catalogRevisions.get(connectionId) ?? 0) + 1);
    }
  }

  private evictGatewayCatalogsForConnection(connectionId: string): void {
    for (const [token, session] of this.upstreamSessions) {
      if (this.grants.get(token)?.connectionId === connectionId) {
        this.gatewayCatalogCache.evictToken(session.client, token);
      }
    }
    const relay = this.relayPools.get(connectionId);
    if (relay) {
      for (const client of relay.pool.list()) {
        this.gatewayCatalogCache.evictClient(client);
      }
    }
  }

  private evictGatewayCatalogForToken(token: string, connectionId?: string, client?: Client): void {
    if (client) this.gatewayCatalogCache.evictToken(client, token);
    const sessionClient = this.upstreamSessions.get(token)?.client;
    if (sessionClient && sessionClient !== client) {
      this.gatewayCatalogCache.evictToken(sessionClient, token);
    }
    const resolvedConnectionId = connectionId ?? this.grants.get(token)?.connectionId;
    if (resolvedConnectionId) {
      const relay = this.relayPools.get(resolvedConnectionId);
      if (relay) {
        for (const relayClient of relay.pool.list()) {
          if (relayClient !== client) this.gatewayCatalogCache.evictToken(relayClient, token);
        }
      }
    }
  }

  /**
   * Whether Settings may read the access report unasked depends on the
   * switch and on Tool approval, so a change to either drops a report read
   * under the old settings. The tools and health stay: nothing about the
   * server changed.
   */
  private forgetAccessReport(connectionId: string): void {
    if (!this.toolInventories.get(connectionId)?.access && !this.toolInventoryReads.has(connectionId)) return;
    this.toolInventories.delete(connectionId);
    this.toolInventoryReads.delete(connectionId);
    this.toolInventoryCacheGenerations.set(
      connectionId,
      (this.toolInventoryCacheGenerations.get(connectionId) ?? 0) + 1,
    );
  }

  private evictConnectionToolInventory(connectionId: string): void {
    const health = this.discoveryHealth.get(connectionId);
    if (health) {
      const { authFailed: _authFailed, ...rest } = health;
      this.discoveryHealth.set(connectionId, { ...rest, state: "untested" });
    }
    this.observedToolNames.delete(connectionId);
    this.toolInventories.delete(connectionId);
    this.toolInventoryReads.delete(connectionId);
    this.toolInventoryCacheGenerations.set(
      connectionId,
      (this.toolInventoryCacheGenerations.get(connectionId) ?? 0) + 1,
    );
  }

  private async readConnectionTools(
    connection: McpConnectionRecord,
    generation: number | undefined,
    readAccess = false,
  ): Promise<ListMcpConnectionToolsResponse> {
    const discovery = new McpDiscovery(connection.id, Date.now() + MCP_CONNECTION_TOOL_LIST_TIMEOUT_MS);
    let session: UpstreamSession | undefined;
    try {
      session = await discovery.phase("initialize", async () => await this.connectUpstreamClient(connection, {
        clientName: `pwragent-${connection.id}-settings`,
        discovery,
      }));
      const tools: string[] = [];
      const definitions: Tool[] = [];
      let cursor: string | undefined;
      const listsTools = serverListsTools(session.client.getServerCapabilities?.());
      for (let page = 0; listsTools && page < MAX_TOOL_LIST_PAGES; page += 1) {
        const result = await discovery.phase("tools/list", async () => await listUpstreamTools(
          session!.client, cursor !== undefined ? { cursor } : undefined,
          { timeout: discovery.remaining(), signal: discovery.signal },
        ), page + 1);
        tools.push(...result.tools.map((tool) => tool.name));
        definitions.push(...result.tools);
        cursor = result.nextCursor;
        if (cursor === undefined) break;
        if (page === MAX_TOOL_LIST_PAGES - 1) {
          throw new Error("The MCP catalog could not be completely paged.");
        }
      }
      const scriptIdentity = scriptConnectionIdentity(connection);
      const scriptPins = definitions.map(tool => ({
        toolName: tool.name, schemaRevision: "script-v1:" + gatewayToolRevision(scriptIdentity, 0, tool),
      }));
      if (generation === undefined) return { connectionId: connection.id, tools, fetchedAt: Date.now(), scriptPins };
      const skillCount = await this.countMcpSkills(session.client, discovery);
      const serverName = mcpServerInfoDisplayName(session.client.getServerVersion?.());
      const access = await this.readConnectionAccess(connection, session.client, definitions, discovery.deadlineAt, readAccess);
      const eventDiscovery = stdioEventDiscovery(session.client);
      const inventory: ListMcpConnectionToolsResponse = {
        scriptPins,
        ...(eventDiscovery ? { eventDiscovery } : {}),
        connectionId: connection.id,
        tools,
        ...(skillCount ? { skillCount } : {}),
        fetchedAt: Date.now(),
        ...(serverName ? { serverName } : {}),
        ...(access ? { access } : {}),
      };
      if ((this.toolInventoryCacheGenerations.get(connection.id) ?? 0) === generation) {
        this.toolInventories.set(connection.id, inventory);
        this.recordDiscoverySuccess(connection.id, tools);
      }
      return inventory;
    } catch (error) {
      if ((this.toolInventoryCacheGenerations.get(connection.id) ?? 0) === generation) this.recordDiscoveryFailure(connection.id, error);
      throw error;
    } finally {
      discovery.close();
      if (session) await session.client.close().catch(async () => {
        await session!.transport.close().catch(() => undefined);
      });
    }
  }

  /**
   * What the signed-in account can reach, from the server's own read-only
   * report, read in the same short-lived Settings session as its tools. A
   * server without one has no `access`. A report that would ask first under
   * any of this connection's Tool approval settings waits for the operator's
   * "Check access" (`readAccess`); a failed read is reported, never replaced
   * with an older answer.
   */
  private async readConnectionAccess(
    connection: McpConnectionRecord,
    client: Client,
    tools: readonly Tool[],
    listingDeadlineAt: number,
    readAccess: boolean,
  ): Promise<ListMcpConnectionToolsResponse["access"]> {
    const tool = findMcpAccessReportTool(tools);
    if (!tool) return undefined;
    // The switch or Tool approval may have changed while the session opened
    // and listed: judge the settings as they are now, at the call.
    const current = this.registry.get(connection.id);
    if (!readAccess && (!current || !mayReadMcpAccessUnasked(current, tool))) {
      return { state: "needs_confirmation", source: tool.name };
    }
    try {
      const result = await client.callTool(
        { name: tool.name, arguments: {} },
        undefined,
        // Keep any unused listing time, but give the report at least one
        // Settings probe window. The listing signal expires too early for that.
        { timeout: Math.max(MCP_CONNECTION_PROBE_TIMEOUT_MS, listingDeadlineAt - Date.now()) },
      );
      return parseMcpAccessReport(tool.name, result);
    } catch (error) {
      connectionLog.warn("MCP access report failed", { connectionId: connection.id, error });
      return {
        state: "failed",
        source: tool.name,
        message: "The server did not answer the access check.",
      };
    }
  }

  async removeConnection(connectionId: string): Promise<boolean> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      const removed = await this.requestOwnerBroker<boolean>(
        ownership.holder,
        "broker/remove",
        { connectionId },
      );
      this.announceChanged([connectionId]);
      return removed;
    }
    if (isBuiltInMcpConnectionId(connectionId)) {
      throw new Error("Built-in MCP connections cannot be removed.");
    }
    const connection = this.requireConnection(connectionId);
    this.cancelAutomaticSignIn(connectionId);
    await this.closeConnectionSessions(connectionId);
    if (connection.kind === "stdio" || connection.kind === "github") {
      this.invalidateConnectionTools(connectionId);
      this.discoveryHealth.delete(connectionId);
      this.githubAccounts.forget(connectionId);
      this.githubSettledAccounts.delete(connectionId);
      // Secrets first: if storage refuses, the row stays and Remove can be
      // tried again, rather than leaving a token with no row to reach it.
      await this.stdioSecrets.delete(connectionId);
      const removed = this.registry.remove(connectionId);
      const stdioIconKey = mcpConnectionIconCacheKey(connection);
      if (stdioIconKey && !this.hasOtherConnectionAtIconKey(stdioIconKey, connectionId)) {
        this.serverIcons.forget(stdioIconKey);
      }
      this.announceChanged([connectionId]);
      return removed;
    }
    if (isMcpIpcUrl(connection.serverUrl)) {
      await this.credentialVault.delete(connection.id);
      if (!this.hasOtherConnectionAtIconKey(connection.serverUrl, connectionId)) {
        this.serverIcons.forget(connection.serverUrl);
      }
    }
    if (connection.authMode === "oauth") {
      await (await this.ensureCoordinatorFor(connection, { allowMissingClientSecret: true })).disconnect();
    }
    if (connection.kind === "remote" && !isMcpIpcUrl(connection.serverUrl)) {
      if (hasStoredRemoteSecrets(connection)) {
        await this.remoteSecrets.delete(connectionId);
      }
      if (!this.hasOtherConnectionAtUrl(connection.serverUrl, connectionId)) {
        this.serverIcons.forget(connection.serverUrl);
      }
    }
    this.coordinators.delete(connectionId);
    this.loadedOAuthClientSecrets.delete(connectionId);
    this.invalidateConnectionTools(connectionId);
    const removed = this.registry.remove(connectionId);
    this.announceChanged([connectionId]);
    return removed;
  }

  private hasOtherConnectionAtUrl(serverUrl: string, excludeConnectionId: string): boolean {
    return this.registry.list().some((entry) =>
      entry.id !== excludeConnectionId
      && entry.kind === "remote"
      && entry.serverUrl === serverUrl);
  }

  private hasOtherConnectionAtIconKey(iconKey: string, excludeConnectionId: string): boolean {
    return this.registry.list().some((entry) =>
      entry.id !== excludeConnectionId
      && mcpConnectionIconCacheKey(entry) === iconKey);
  }

  async registerBridge(
    connectionId: string,
    threadId?: string,
    signal?: AbortSignal,
    /** The backend of a bare thread id, so its roots can be read. */
    backend?: AppServerBackendKind,
    pendingSelection?: true,
  ): Promise<McpConnectionBridgeRegistration> {
    const registration = await this.registerBridgeScope(connectionId, threadId, signal, backend, pendingSelection);
    this.noteRootThread(connectionId, threadId, backend);
    return registration;
  }

  private async registerBridgeScope(
    connectionId: string,
    threadId: string | undefined,
    signal: AbortSignal | undefined,
    backend: AppServerBackendKind | undefined,
    pendingSelection?: true,
    isolated?: true,
  ): Promise<McpConnectionBridgeRegistration> {
    signal?.throwIfAborted();
    const ownership = await this.ensureOwnerBroker();
    signal?.throwIfAborted();
    if (!ownership.owned) {
      return await this.registerOwnerBridge(
        ownership.holder,
        connectionId,
        threadId,
        signal,
        backend,
        pendingSelection,
        isolated,
      );
    }
    // Availability is checked before credentials: a connection withheld by
    // the gateway switch or by its own switch is not an authorization
    // problem, and telling the operator to reauthorize would send them to
    // the wrong control.
    const connection = this.requireAvailableConnection(connectionId);
    const status = await this.connectionStatus(connection);
    signal?.throwIfAborted();
    assertConnectionReadyForBridge(connection, status);
    const lookup = () => threadId && !isolated ? this.findRegistration(connectionId, threadId, backend, true) : undefined;
    const existing = lookup();
    if (existing) return this.registrationHandle(existing.token, existing.server);
    await this.startBridgeServer();
    signal?.throwIfAborted();
    // Another call may have registered this same scope during broker startup.
    const started = lookup();
    if (started) return this.registrationHandle(started.token, started.server);
    const token = randomBytes(32).toString("base64url");
    this.grants.set(token, {
      connectionId, threadId,
      ...(backend ? { backend } : {}),
      ...(pendingSelection && !threadId && backend ? { pendingSelection } : {}),
    });
    const socketPath = this.bridgeSocketPath;
    if (!socketPath) {
      this.grants.delete(token);
      this.relayGrantEpochs.delete(token);
      throw new Error("The PwrAgent MCP bridge is unavailable.");
    }
    const server = this.buildBridgeServer(connectionId, token, socketPath);
    if (threadId && !isolated) {
      this.threadRegistrations.set(bridgeKey(connectionId, threadId, backend), { server, token });
      this.noteBoatExecution(token);
    }
    return this.registrationHandle(token, server);
  }

  private findRegistration(connectionId: string, threadId: string, backend?: AppServerBackendKind, adopt = false) {
    const key = bridgeKey(connectionId, threadId, backend);
    const registered = this.threadRegistrations.get(key);
    if (registered && this.grants.has(registered.token)) {
      // A regular resume supersedes the run, even if it reuses an earlier
      // regular bridge. A retry on the longer delegated key cannot reclaim it.
      if (adopt && connectionId === BOAT_MCP_CONNECTION_ID) this.boatRunTokens.delete(key);
      return registered;
    }
    if (!backend) return undefined;
    // A grant registered before its backend was known learns it once.
    // A status read must not claim a registration on a backend's behalf.
    const bare = bridgeKey(connectionId, threadId);
    const provisional = this.threadRegistrations.get(bare);
    if (!provisional) return undefined;
    const grant = this.grants.get(provisional.token);
    if (!grant) return undefined;
    if (adopt) {
      grant.backend = backend;
      this.threadRegistrations.delete(bare);
      this.threadRegistrations.set(key, provisional);
      if (connectionId === BOAT_MCP_CONNECTION_ID) this.boatRunTokens.delete(key);
    }
    return provisional;
  }

  private boatRunKey(grant: BridgeGrant): string | undefined {
    if (grant.connectionId !== BOAT_MCP_CONNECTION_ID || !grant.threadId) return;
    if (grant.automation) return bridgeKey(grant.connectionId, grant.threadId, grant.backend);
    const thread = readGrantThread(grant.threadId);
    if (thread?.delegated) return bridgeKey(grant.connectionId, JSON.stringify(["gateway", thread.backend, thread.threadId]));
  }

  // A monitor's full registration key includes the delegation. Only the
  // execution identity belongs in the diagnostic lookup. A regular resume
  // supersedes that observation even if the run has yet to revoke its token.
  private noteBoatExecution(token: string): void {
    const grant = this.grants.get(token);
    if (grant?.connectionId !== BOAT_MCP_CONNECTION_ID || !grant.threadId) return;
    // A fresh gateway binding must reject observations from before its first check.
    if (grant.threadId.startsWith('["gateway",')) this.beginBoatSelectionCheck(grant);
    const key = this.boatRunKey(grant);
    if (key) this.boatRunTokens.set(key, token);
    else this.boatRunTokens.delete(bridgeKey(grant.connectionId, grant.threadId, grant.backend));
  }

  private removeRegistration(token: string, grant: BridgeGrant): void {
    if (!grant.threadId) return;
    const executionKey = this.boatRunKey(grant);
    if (executionKey && this.boatRunTokens.get(executionKey) === token) this.boatRunTokens.delete(executionKey);
    const key = bridgeKey(grant.connectionId, grant.threadId, grant.backend);
    if (this.threadRegistrations.get(key)?.token === token) this.threadRegistrations.delete(key);
  }

  private removeGrant(token: string): string | undefined {
    const grant = this.grants.get(token);
    this.evictGatewayCatalogForToken(token, grant?.connectionId);
    if (grant) this.removeRegistration(token, grant);
    this.grants.delete(token);
    this.relayGrantEpochs.delete(token);
    return grant?.connectionId;
  }

  private bindRegistration(
    token: string,
    grant: BridgeGrant,
    threadId: string,
    automation: unknown,
    server: McpConnectionBridgeServer | undefined,
  ): void {
    // Initial discovery keeps its pending grant. Moving an already bound
    // grant fences in-flight reads even if it moves back to the same id.
    const alreadyBound = grant.threadId === threadId;
    const next = grant.threadId && !alreadyBound ? { ...grant } : grant;
    bindBridgeGrant(next, threadId, automation);
    if (next !== grant) {
      this.removeRegistration(token, grant);
      this.grants.set(token, next);
    }
    // A repeated bind cannot reclaim an entry replaced by another grant.
    // An automation's live grant belongs to that run alone, including
    // while the agent is revoking it and a normal thread resumes.
    if (server && !alreadyBound && !next.automation) {
      this.threadRegistrations.set(bridgeKey(next.connectionId, threadId, next.backend), { server, token });
    }
    if (!alreadyBound) this.noteBoatExecution(token);
    this.announceGrantRoots(token, next);
  }

  /** Host callers authorize the live thread selection before entering this seam.
   * The owner broker independently enforces credentials, availability and schema.
   * Reuse the revocable connection transport, including across profile instances.
   */
  async requestGatewayToolOperation(params: {
    connectionId: string;
    scopeKey: string;
    operation: "gateway/tools/list" | "gateway/tools/call" | "gateway/context/read";
    invocation?: McpGatewayInvocation;
    contextRequest?: McpContextRequest;
    /** A list also reads the server's skills, and answers as a `McpGatewayCatalog`. */
    skills?: boolean;
    /** An Events search can request the envelope even without a resource reader. */
    eventDiscovery?: boolean;
    contextOnToolListError?: boolean;
    /** A call's preapproval list shares its cancellation and interactive timeout. */
    preparingCall?: true;
    signal: AbortSignal;
    deadlineAt?: number;
    /** Shows the upstream server's forms for a call to the thread's operator. */
    elicit?: ElicitationRoute;
    /** Only owner-generated sign-in prompts can be routed during discovery. */
    onSignInRequired?: ElicitationRoute;
    /** `elicit` can also show the upstream server's links. */
    elicitUrl?: boolean;
    /** Called for each progress report from the upstream server during a call. */
    onProgress?: (progress: Progress) => void;
  }): Promise<McpGatewayTool[] | McpGatewayCatalog | CallToolResult | Record<string, unknown>> {
    params.signal.throwIfAborted();
    const discovery = new McpDiscovery(params.connectionId, params.deadlineAt ?? Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS, params.signal);
    try {
      const registration = await discovery.phase("registration", async () => await this.registerBridge(params.connectionId, params.scopeKey, discovery.signal), undefined, true);
      params.signal.throwIfAborted();
      const rpc = new ConnectionRpcClient(
        registration.server.env.PWRAGENT_MCP_CONNECTION_SOCKET,
        registration.server.env.PWRAGENT_MCP_CONNECTION_TOKEN,
      );
      // The owner still needs the discovery deadline for catalog validation.
      // A call's socket must also cover execution after that validation ends.
      const call = params.operation === "gateway/tools/call";
      const preparingCall = params.operation === "gateway/tools/list" && params.preparingCall;
      return await rpc.request(
        params.operation,
        call ? params.invocation : params.contextRequest ?? (params.skills ? {
          skills: true, ...(params.contextOnToolListError ? { contextOnToolListError: true } : {}),
        } : preparingCall ? { preparingCall: true } : params.eventDiscovery ? { eventDiscovery: true } : undefined),
        params.signal, discovery.deadlineAt, discovery.id,
        call || preparingCall ? MCP_CONNECTION_TOOL_TIMEOUT_MS : undefined,
        call ? params.elicit : params.onSignInRequired,
        call ? params.onProgress : undefined,
        call && params.elicit && params.elicitUrl ? { urlElicitation: true } : undefined,
      ) as McpGatewayTool[] | McpGatewayCatalog | CallToolResult | Record<string, unknown>;
    } finally {
      discovery.close();
    }
  }

  private registrationHandle(
    token: string,
    server: McpConnectionBridgeServer,
  ): McpConnectionBridgeRegistration {
    return {
      server,
      bindThread: (threadId, automation) => {
        const grant = this.grants.get(token);
        if (!grant) return;
        this.bindRegistration(token, grant, threadId, automation, server);
        this.noteRootThread(grant.connectionId, threadId, grant.backend);
      },
      revoke: () => {
        const connectionId = this.removeGrant(token);
        void this.closeUpstreamSession(token, true, connectionId);
      },
    };
  }

  close(): Promise<void> {
    this.closePromise ??= this.closeOnce();
    return this.closePromise;
  }

  private async closeOnce(): Promise<void> {
    for (const id of this.pendingAuthorizations.keys()) this.abandonPendingAuthorization(id, "Gateway closed.");
    // The kernel listener may already exist while startup is awaiting chmod
    // or publish. Join startup before taking the listener for cleanup.
    await this.bridgeStart?.catch(() => undefined);
    await this.boatSignIn.cancel({ wait: true });
    await this.boat.closePortForwards();
    this.grants.clear();
    this.boatRunTokens.clear();
    this.relayGrantEpochs.clear();
    this.threadRegistrations.clear();
    for (const sockets of this.bridgeAttachments.values()) {
      for (const socket of sockets) socket.destroy();
    }
    this.bridgeAttachments.clear();
    this.bridgeAttachmentCount = 0;
    await Promise.all([...this.stdioTestTransports].map(async (transport) =>
      await transport.close().catch(() => undefined)));
    this.stdioTestTransports.clear();
    await Promise.all([
      ...[...new Set([...this.upstreamSessions.keys(), ...this.upstreamStarts.keys(), ...this.retiringSessions.keys()])].map(async (token) =>
        await this.closeUpstreamSession(token),
      ),
      ...[...this.relayPools.keys()].map(async (connectionId) => await this.closeRelayPool(connectionId)),
    ]);
    const server = this.bridgeServer;
    this.bridgeServer = undefined;
    this.bridgeSocketPath = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of this.rpcSockets) socket.destroy();
      });
    }
    const directory = this.bridgeSocketDirectory;
    this.bridgeSocketDirectory = undefined;
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
    if (this.leaseHeld) {
      if (this.leaseManager) {
        try {
          this.brokerDiscovery.clear(this.leaseManager.id);
        } catch (error) {
          connectionLog.warn("MCP broker discovery cleanup failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      this.leaseManager?.release("mcp_connections");
      this.leaseHeld = false;
      this.brokerToken = undefined;
    }
  }

  async start(): Promise<void> {
    const ownership = this.claimProfileOwnership();
    if (!ownership.owned) {
      this.readOwnerBrokerRecord(ownership.holder);
      return;
    }
    try {
      await this.startBridgeServer();
    } catch (error) {
      this.releaseOwnershipAfterBrokerFailure();
      throw error;
    }
  }

  private claimProfileOwnership(): ProfileOwnership {
    if (this.closePromise) throw new Error("The MCP connection gateway is shutting down.");
    // Status reads also start the broker on demand. During onboarding there
    // is no active profile: publishing discovery would create profiles/default
    // even when the operator is provisioning only named profiles.
    if (getAppStateMode() === "bootstrap") {
      throw new Error("Complete profile setup before using managed MCP connections.");
    }
    if (!this.leaseManager || this.leaseHeld) return { owned: true };
    if (
      this.nonOwnerHolder
      && !this.leaseManager.shouldRetryAcquisition("mcp_connections")
    ) {
      // A different instance may have taken over since the last request.
      // Keep the dead holder during its safety grace, but refresh a live one.
      const holder = this.leaseManager.snapshot("mcp_connections").leaseHolder;
      if (holder) this.nonOwnerHolder = holder;
      return { owned: false, holder: this.nonOwnerHolder };
    }
    const result = this.leaseManager.acquire("mcp_connections");
    if (!result.acquired) {
      this.nonOwnerHolder = result.holder;
      return { owned: false, holder: result.holder };
    }
    this.nonOwnerHolder = undefined;
    this.leaseHeld = true;
    this.brokerToken = randomBytes(32).toString("base64url");
    return { owned: true };
  }

  private async ensureOwnerBroker(): Promise<ProfileOwnership> {
    const ownership = this.claimProfileOwnership();
    if (ownership.owned && this.leaseManager && this.leaseHeld) {
      try {
        await this.startBridgeServer();
      } catch (error) {
        this.releaseOwnershipAfterBrokerFailure();
        throw error;
      }
    }
    return ownership;
  }

  private releaseOwnershipAfterBrokerFailure(): void {
    this.leaseManager?.release("mcp_connections");
    this.leaseHeld = false;
    this.brokerToken = undefined;
  }

  private readOwnerBrokerRecord(
    holder: RuntimeLeaseHolder,
  ): McpConnectionBrokerRecord {
    const record = this.brokerDiscovery.read();
    if (!record || record.ownerInstanceId !== holder.instanceId) {
      this.nonOwnerHolder = undefined;
      throw new Error(
        "The MCP connection owner has not published a valid local broker endpoint.",
      );
    }
    return record;
  }

  private async requestOwnerBroker<T>(
    holder: RuntimeLeaseHolder,
    operation: string,
    params?: unknown,
    maxResponseBytes?: number,
  ): Promise<T> {
    try {
      return await this.requestBrokerRecord<T>(
        this.readOwnerBrokerRecord(holder),
        operation,
        params,
        undefined,
        maxResponseBytes,
      );
    } catch (error) {
      this.nonOwnerHolder = undefined;
      throw error;
    }
  }

  private requestBrokerRecord<T>(
    record: McpConnectionBrokerRecord,
    operation: string,
    params?: unknown,
    signal?: AbortSignal,
    maxResponseBytes = MAX_RPC_LINE_BYTES,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const socket = connect(record.socketPath);
      const lines = new DelimitedTextReader("\n", maxResponseBytes - 1);
      let settled = false;
      const finish = (error?: Error, value?: T): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", onAbort);
        socket.destroy();
        if (error) reject(error);
        else resolve(value as T);
      };
      const timeout = setTimeout(
        () => finish(this.ownerUnavailableError()),
        MCP_CONNECTION_TOOL_TIMEOUT_MS,
      );
      timeout.unref();
      const onAbort = (): void => finish(signal?.reason ?? new DOMException("The MCP broker request was cancelled.", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.setEncoding("utf8");
      socket.on("connect", () => {
        socket.write(`${JSON.stringify({
          brokerToken: record.brokerToken,
          op: operation,
          ...(params === undefined ? {} : { params }),
        })}\n`);
      });
      socket.on("data", (chunk: string) => {
        if (settled) return;
        const first = lines.push(chunk).next();
        if (first.done) return;
        if (first.value === null) {
          finish(new Error("The MCP connection owner response was too large."));
          return;
        }
        try {
          const response = JSON.parse(first.value) as BridgeResponse;
          if (!response.ok) {
            finish(new Error(response.error));
            return;
          }
          finish(undefined, response.result as T);
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
      socket.on("error", (error: NodeJS.ErrnoException) => {
        // A refused or missing socket is an owner that exited without
        // releasing its lease. The lease stays with it for the dead-owner
        // grace, so the raw error — a temp socket path — reaches every
        // screen that lists connections until another instance takes over.
        if (error.code === "ECONNREFUSED" || error.code === "ENOENT") {
          finish(this.ownerUnavailableError(error));
          return;
        }
        finish(error);
      });
      socket.on("close", () => {
        finish(new Error("The MCP connection owner closed unexpectedly."));
      });
    });
  }

  private ownerUnavailableError(cause?: Error): Error {
    const profile = this.leaseManager?.profile ?? resolveActiveProfileName();
    return new Error(
      `MCP connections for PwrAgent profile "${profile}" are temporarily unavailable: its managing instance is not responding.`,
      { cause },
    );
  }

  private async registerOwnerBridge(
    holder: RuntimeLeaseHolder,
    connectionId: string,
    threadId?: string,
    signal?: AbortSignal,
    backend?: AppServerBackendKind,
    pendingSelection?: true,
    isolated?: true,
  ): Promise<McpConnectionBridgeRegistration> {
    let record: McpConnectionBrokerRecord;
    let result: { token: string };
    try {
      record = this.readOwnerBrokerRecord(holder);
      result = await this.requestBrokerRecord<{ token: string }>(
        record,
        "broker/register",
        {
          connectionId,
          threadId,
          ...(pendingSelection ? { pendingSelection } : {}),
          ...(backend ? { backend } : {}),
          ...(isolated ? { isolated } : {}),
        },
        signal,
      );
    } catch (error) {
      this.nonOwnerHolder = undefined;
      throw error;
    }
    const server = this.buildBridgeServer(
      connectionId,
      result.token,
      record.socketPath,
    );
    return {
      server,
      bindThread: (nextThreadId, automation) => {
        void this.requestBrokerRecord(
          record,
          "broker/bind",
          { threadId: nextThreadId, token: result.token, automation },
        ).catch((error) => {
          connectionLog.warn("remote MCP bridge bind failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
        this.noteRootThread(connectionId, nextThreadId, backend);
      },
      revoke: () => {
        void this.requestBrokerRecord(
          record,
          "broker/revoke",
          { token: result.token },
        ).catch(() => undefined);
      },
    };
  }

  private buildBridgeServer(
    connectionId: string,
    token: string,
    socketPath: string,
  ): McpConnectionBridgeServer {
    return {
      name: connectionId,
      command: process.execPath,
      args: [this.bridgeEntryPath],
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        PWRAGENT_MCP_CONNECTION_NAME: connectionId,
        PWRAGENT_MCP_CONNECTION_SOCKET: socketPath,
        PWRAGENT_MCP_CONNECTION_TOKEN: token,
      },
    };
  }

  private async connectNow(): Promise<ConnectPwrSnapResponse> {
    const status = await this.readStatus();
    if (status.availability !== "not_installed" && !status.configured) {
      return { outcome: "needs_update", status };
    }
    if (status.availability !== "running") {
      return { outcome: "needs_local_agent_access", status };
    }
    await this.authorizeConnection(PWRSNAP_MCP_CONNECTION_ID);
    return { outcome: "connected", status };
  }

  private async createOAuthCallback(
    expectedState: string,
    displayName: string,
    connectionId: string,
    iconDataUrl?: string,
  ): Promise<{
    url: URL;
    waitForCode: () => Promise<string>;
    submitCallbackUrl: (rawCallbackUrl: string) => void;
    complete: (state: "connected" | "failed", detail: string) => void;
    abandon: (reason: string) => void;
    close: () => Promise<void>;
  }> {
    let resolveRequest: ((url: URL) => void) | undefined;
    let rejectRequest: ((error: Error) => void) | undefined;
    const requestPromise = new Promise<URL>((resolve, reject) => {
      resolveRequest = resolve;
      rejectRequest = reject;
    });
    const decodedServerIcon = iconDataUrl ? decodeDataUrlImage(iconDataUrl) : undefined;
    const hasServerIcon = decodedServerIcon !== undefined;
    /*
     * `abandon` can reject this before `waitForCode` is ever awaited -- a
     * cancel during OAuth discovery, or a retry that replaces an attempt
     * still in `authFn`. Without a handler attached at creation that is an
     * unhandled rejection, which crashes the main process under Node's
     * default policy. `waitForCode` still sees the rejection: this marks the
     * promise handled, it does not consume it.
     */
    requestPromise.catch(() => {});
    let callbackState: {
      state: "connecting" | "connected" | "failed";
      detail: string;
    } = {
      state: "connecting",
      detail: "PwrAgent is exchanging the approved authorization for a secure local connection.",
    };
    const server: HttpServer = createHttpServer((request, response) => {
      const requestUrl = new URL(
        request.url ?? "/",
        `http://${request.headers.host ?? "127.0.0.1"}`,
      );
      if (requestUrl.pathname === "/oauth/status") {
        response.writeHead(200, {
          "cache-control": "no-store",
          "content-type": "application/json; charset=utf-8",
        });
        response.end(JSON.stringify(callbackState));
        return;
      }
      if (requestUrl.pathname === "/assets/server-icon" && decodedServerIcon) {
        response.writeHead(200, {
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; sandbox",
          "content-type": decodedServerIcon.mime,
          "x-content-type-options": "nosniff",
        });
        response.end(decodedServerIcon.bytes);
        return;
      }
      const markName = requestUrl.pathname.startsWith("/assets/")
        && requestUrl.pathname.endsWith(".png")
        ? requestUrl.pathname.slice("/assets/".length, -".png".length)
        : undefined;
      if (markName !== undefined && isBrandedMark(markName)) {
        const asset = connectionAsset(markName);
        if (asset === null) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, {
          "cache-control": "public, max-age=3600",
          "content-type": "image/png",
        });
        response.end(asset);
        return;
      }
      if (requestUrl.pathname !== "/oauth/callback") {
        response.writeHead(404).end();
        return;
      }
      // The state check gates both outcomes, not only success. This server
      // listens on a loopback port any local process can find, and an
      // unchecked `?error=` would let one abort a pending authorization
      // while the operator is still completing consent in the browser.
      if (requestUrl.searchParams.get("state") !== expectedState) {
        callbackState = {
          state: "failed",
          detail: "The authorization state did not match.",
        };
        response.writeHead(400, callbackHtmlHeaders());
        response.end(
          htmlResponse(
            `${displayName} connection rejected`,
            "The authorization state did not match.",
            { connectionId, displayName, hasServerIcon },
          ),
        );
        rejectRequest?.(new Error(`${displayName} authorization state did not match.`));
        return;
      }
      const error = requestUrl.searchParams.get("error");
      if (error) {
        const detail =
          requestUrl.searchParams.get("error_description") ?? error;
        callbackState = { state: "failed", detail };
        response.writeHead(400, callbackHtmlHeaders());
        response.end(htmlResponse(`${displayName} connection declined`, detail, {
          connectionId,
          displayName,
          hasServerIcon,
        }));
        rejectRequest?.(new Error(detail));
        return;
      }
      response.writeHead(200, callbackHtmlHeaders());
      response.end(
        htmlResponse(
          `Connecting PwrAgent to ${displayName}`,
          `${displayName} approved the request. PwrAgent is finishing the secure connection.`,
          { connectionId, displayName, liveStatus: true, hasServerIcon },
        ),
      );
      resolveRequest?.(requestUrl);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error(`Could not start the ${displayName} OAuth callback.`);
    }
    const callbackUrl = new URL(`http://127.0.0.1:${address.port}/oauth/callback`);
    return {
      url: callbackUrl,
      waitForCode: async () => {
        const timeout = setTimeout(() => {
          rejectRequest?.(new Error(`${displayName} authorization timed out.`));
        }, OAUTH_CALLBACK_TIMEOUT_MS);
        try {
          const requestUrl = await requestPromise;
          const code = requestUrl.searchParams.get("code");
          if (!code) {
            throw new Error(`${displayName} did not return an authorization code.`);
          }
          return code;
        } finally {
          clearTimeout(timeout);
        }
      },
      submitCallbackUrl: (rawCallbackUrl: string) => {
        const parsed = parsePastedOAuthCallbackUrl(
          rawCallbackUrl,
          callbackUrl,
          expectedState,
          displayName,
        );
        if (!parsed.ok) {
          // A declined provider response terminates this attempt; a copy-paste
          // typo throws back to the caller while leaving the attempt alive.
          if (parsed.declined) {
            callbackState = { state: "failed", detail: parsed.message };
            rejectRequest?.(new Error(parsed.message));
          }
          throw new Error(parsed.message);
        }
        const synthetic = new URL(callbackUrl.href);
        synthetic.searchParams.set("code", parsed.code);
        synthetic.searchParams.set("state", expectedState);
        resolveRequest?.(synthetic);
      },
      complete: (state, detail) => {
        callbackState = { state, detail };
      },
      /*
       * Fail the wait now instead of at the callback timeout.
       *
       * `authorizeConnection`'s `finally` runs `close` off the rejection, so
       * this is what actually frees the port. `server.close()` is called
       * directly rather than left to `close`'s 30s grace: the grace exists so
       * a browser that arrives a moment after a *successful* exchange still
       * gets the completion page, and there is no completion to show for an
       * attempt nobody is waiting on.
       */
      abandon: (reason: string) => {
        callbackState = { state: "failed", detail: reason };
        rejectRequest?.(new Error(reason));
        server.close();
      },
      close: async () => {
        server.unref();
        const timer = setTimeout(() => server.close(), 30_000);
        timer.unref();
      },
    };
  }

  private findInstalledPath(): string | undefined {
    return this.resolveInstallPaths().find((candidate) => existsSync(candidate));
  }

  private async isRelayAppListening(app: PwrSuiteRelayApp): Promise<boolean> {
    try {
      return await (app === "pwrsnap" ? this.isPwrSnapListening() : this.isPwrGitListening());
    } catch {
      return false;
    }
  }

  /** The relay inside the first install of the app that has one. */
  private findRelay(app: PwrSuiteRelayApp): string | undefined {
    return findPwrSuiteRelay(
      app,
      app === "pwrsnap" ? this.resolveInstallPaths() : this.resolvePwrGitInstallPaths(),
    );
  }

  /**
   * What PwrAgent starts for a PwrSnap or PwrGit session: the relay the app
   * ships, with no arguments. The relay finds the app's socket or pipe itself.
   */
  private relayLaunch(app: PwrSuiteRelayApp): McpStdioLaunch {
    const relay = this.findRelay(app);
    if (!relay) throw new McpStdioLaunchError("not_found", pwrSuiteUpdateDetail(app));
    return { command: relay, args: [], env: [] };
  }

  /**
   * Resolve a connection for management.
   *
   * Existence is the only test here. Availability deliberately is not: an
   * operator must be able to re-enable, reauthorize, or remove a connection
   * they have parked, and folding the `enabled` check into this lookup would
   * make a disabled connection permanently unmanageable.
   */
  private requireConnection(connectionId: string): McpConnectionRecord {
    const connection = this.registry.get(connectionId);
    if (!connection) {
      throw new Error(`Unknown MCP connection: ${connectionId}`);
    }
    return connection;
  }

  /**
   * Resolve a connection that is allowed to serve a thread right now.
   *
   * This is the enforcement point for both the profile-wide gateway switch
   * and a connection's own availability, so no bridge can be handed to a
   * thread that the operator has switched off.
   */
  private requireAvailableConnection(connectionId: string): McpConnectionRecord {
    if (!this.gatewayEnabled()) {
      throw new Error(GATEWAY_OFF_ERROR);
    }
    const connection = this.requireConnection(connectionId);
    if (!connection.enabled) {
      throw new Error(
        `${connection.displayName} is not available to threads. Turn it on in Settings → Plugins & MCPs.`,
      );
    }
    return connection;
  }

  /**
   * Hand an OAuth authorization URL to the OS.
   *
   * The URL comes from the remote server's `authorization_endpoint`, and the
   * SDK only screens it against a three-scheme denylist — `ms-msdt:`, `smb:`,
   * and `file:` all survive that. `shell.openExternal` would launch the local
   * handler for any of them, so the URL has to clear the same gate every
   * other external open in the app clears, narrowed to the two schemes an
   * authorization endpoint can legitimately use.
   */
  private async openAuthorizationUrl(url: URL): Promise<void> {
    const allowedScheme = url.protocol === "https:" || url.protocol === "http:";
    if (!allowedScheme || !isSafeExternalOpenUrl(url.href)) {
      throw new Error(
        "The MCP server asked PwrAgent to open an unsupported authorization URL.",
      );
    }
    await this.openExternal(url.href);
  }

  private async ensureCoordinatorFor(
    connection: McpConnectionRecord,
    options?: { allowMissingClientSecret?: boolean },
  ): Promise<McpOAuthSessionCoordinator> {
    if (connection.authMode !== "oauth") throw new Error("This connection does not use OAuth.");
    if (
      !this.coordinators.has(connection.id)
      && connection.oauthClient?.hasClientSecret
      && !this.loadedOAuthClientSecrets.has(connection.id)
    ) {
      if (options?.allowMissingClientSecret) {
        const stored = await this.remoteSecrets.read(connection.id).catch(() => undefined);
        if (stored?.oauthClientSecret) {
          this.loadedOAuthClientSecrets.set(connection.id, stored.oauthClientSecret);
        }
      } else {
        const stored = await this.remoteSecrets.read(connection.id);
        if (!stored.oauthClientSecret) {
          throw new Error(
            "Stored OAuth client secret is unavailable. Edit the connection and enter it again.",
          );
        }
        this.loadedOAuthClientSecrets.set(connection.id, stored.oauthClientSecret);
      }
    }
    return this.coordinatorFor(connection);
  }

  private coordinatorFor(
    connection: McpConnectionRecord,
  ): McpOAuthSessionCoordinator {
    if (connection.authMode !== "oauth") throw new Error("This connection does not use OAuth.");
    let coordinator = this.coordinators.get(connection.id);
    if (!coordinator) {
      const serverUrl = new URL(connection.serverUrl);
      const oauthClientSecret = this.loadedOAuthClientSecrets.get(connection.id);
      const innerFetch = this.fetchFn ?? globalThis.fetch.bind(globalThis);
      // Wrap the per-hop fetch inside createMcpSafeFetch so custom headers are
      // never copied across cross-origin GET/HEAD redirects.
      const hopFetch = connection.headers?.length
        ? createRemoteHeadersFetch(innerFetch, serverUrl.origin, async () => {
            const stored = hasStoredRemoteSecrets(connection)
              ? await this.remoteSecrets.read(connection.id)
              : { headers: {} };
            return await resolveRemoteHttpHeaders(connection.headers, stored.headers ?? {}, {
              skipAuthorization: true,
            });
          })
        : innerFetch;
      const fetchFn = createMcpSafeFetch({
        fetchFn: hopFetch,
        connectionId: connection.id,
      });
      coordinator = new McpOAuthSessionCoordinator({
        connectionId: connection.id,
        serverUrl,
        ...(connection.oauthClient
          ? {
              oauthClient: {
                clientId: connection.oauthClient.clientId,
                ...(oauthClientSecret ? { clientSecret: oauthClientSecret } : {}),
                ...(connection.oauthClient.issuer ? { issuer: connection.oauthClient.issuer } : {}),
                ...(connection.oauthClient.tokenEndpoint
                  ? { tokenEndpoint: connection.oauthClient.tokenEndpoint }
                  : {}),
              },
            }
          : {}),
        vault: this.credentialVault,
        fetchFn,
        onStateChange: (state) => {
          connectionLog.info("MCP connection state changed", {
            connectionId: connection.id,
            state,
          });
        },
      });
      this.coordinators.set(connection.id, coordinator);
    }
    return coordinator;
  }

  private recordDiscoverySuccess(connectionId: string, names: readonly string[] | undefined): void {
    if (names) this.observedToolNames.set(connectionId, names);
    const previous = this.discoveryHealth.get(connectionId);
    const { authFailed: _authFailed, ...rest } = previous ?? {};
    this.discoveryHealth.set(connectionId, {
      ...rest, state: "ready", lastSuccessAt: Date.now(),
    });
  }

  private recordDiscoveryFailure(connectionId: string, error: unknown): void {
    if (!isMcpDiscoveryError(error)) return;
    const data = error.data as { kind?: string; status?: number };
    if (data.kind === "cancelled") return;
    const authFailed = data.kind === "authorization"
      || data.status === 401
      || isMcpAuthFailureMessage(error.message);
    const { authFailed: _previousAuthFailed, ...rest } = this.discoveryHealth.get(connectionId) ?? {};
    this.discoveryHealth.set(connectionId, {
      ...rest,
      state: "failed",
      ...(authFailed ? { authFailed: true } : {}),
      lastFailure: { at: Date.now(), message: error.message },
    });
  }

  private discoveryStatus(connectionId: string): NonNullable<McpConnectionStatus["discovery"]> {
    const health = this.discoveryHealth.get(connectionId) ?? { state: "untested" as const };
    return { ...health, revision: this.catalogRevisions.get(connectionId) ?? 0 };
  }

  private async connectionStatus(
    connection: McpConnectionRecord,
    cachedLocalStatus = false,
  ): Promise<McpConnectionStatus> {
    if (isMcpIpcUrl(connection.serverUrl)) {
      const iconDataUrl = this.serverIcons.peek(connection.serverUrl);
      return {
        ...connection, configured: true, state: "ready",
        ...(iconDataUrl ? { iconDataUrl } : {}),
        discovery: this.discoveryStatus(connection.id),
      };
    }
    if (connection.kind === "boat") {
      // A defaults read never waits on Boat's API.
      if (cachedLocalStatus && connection.enabled) void this.boat.readStatus().catch(() => undefined);
      const status = cachedLocalStatus ? this.boat.cachedStatus() : await this.boat.readStatus();
      const boatSignIn = this.boatSignIn.progress();
      // Asked only while sign-in is offered: there is no key, or the stored
      // one must be replaced. A defaults read takes the last answer instead
      // of touching the disk.
      const boatCliAvailable = status.configured && status.state !== "reauthorization_required"
        ? undefined
        : cachedLocalStatus ? this.boatSignIn.cliAvailableCached() : await this.boatSignIn.cliAvailable();
      return {
        ...connection,
        ...status,
        ...(boatCliAvailable === undefined ? {} : { boatCliAvailable }),
        ...(boatSignIn ? { boatSignIn } : {}),
        discovery: this.discoveryStatus(connection.id),
      };
    }
    if (connection.kind === "stdio") return await this.stdioConnectionStatus(connection);
    if (connection.kind === "github") return await this.githubConnectionStatus(connection, cachedLocalStatus);
    if (isPwrSuiteRelayKind(connection.kind)) {
      // Configured means this machine has an install with the relay. Whether
      // the app is open is the New thread card's question, asked live.
      const relay = this.findRelay(connection.kind);
      const running = this.stdioProcessCounts.get(connection.id) ?? 0;
      return {
        ...connection,
        configured: relay !== undefined,
        state: "ready",
        ...(relay ? {} : { detail: pwrSuiteUpdateDetail(connection.kind) }),
        ...(running > 0 ? { localProcesses: running } : {}),
        discovery: this.discoveryStatus(connection.id),
      };
    }
    const iconDataUrl = connection.kind === "remote"
      ? this.serverIcons.peek(connection.serverUrl)
      : undefined;
    if (connection.kind === "remote" && connection.authMode === "none") {
      const secretHeaders = (connection.headers ?? []).filter((entry) => entry.secret);
      let detail: string | undefined;
      if (secretHeaders.length > 0) {
        try {
          const stored = await this.remoteSecrets.read(connection.id);
          const storedHeaders = stored.headers ?? {};
          const missing = secretHeaders.find((entry) =>
            !Object.entries(storedHeaders).some(
              ([key, val]) => key.toLowerCase() === entry.name.toLowerCase() && val.length > 0,
            ));
          if (missing) {
            detail = `PwrAgent could not read the stored value of ${missing.name}. Edit this connection and enter it again.`;
          }
        } catch {
          detail = "PwrAgent could not read this server's stored secrets. Edit this connection and enter them again.";
        }
      }
      return {
        ...connection,
        configured: detail === undefined,
        state: "ready",
        ...(detail ? { detail } : {}),
        ...(iconDataUrl ? { iconDataUrl } : {}),
        discovery: this.discoveryStatus(connection.id),
      };
    }
    const coordinator = await this.ensureCoordinatorFor(connection);
    const configured = await coordinator.configured();
    const pending = this.pendingAuthorizations.get(connection.id);
    const pendingAuthorization = pending && !pending.automatic && pending.authorizationUrl && pending.redirectUrl
      ? {
          authorizationUrl: pending.authorizationUrl,
          redirectUrl: pending.redirectUrl,
          startedAt: pending.startedAt,
        }
      : undefined;
    return {
      ...connection,
      configured,
      discovery: this.discoveryStatus(connection.id),
      state: configured ? coordinator.state : "disconnected",
      ...(coordinator.detail ? { detail: coordinator.detail } : {}),
      ...(iconDataUrl ? { iconDataUrl } : {}),
      ...(pendingAuthorization ? { pendingAuthorization } : {}),
    };
  }

  /**
   * A GitHub connection is configured while its account can be used: the
   * CLI is installed and signed in, or a token is stored, and GitHub did not
   * reject it. The check behind the row is cached for a minute; a connect
   * never uses it.
   *
   * New-thread defaults read with `cachedOnly` under a two-second budget. A
   * cold cache then reads in the background and reports the connection as
   * usable meanwhile; the background read announces what it found.
   */
  private async githubConnectionStatus(
    connection: McpConnectionRecord,
    cachedOnly = false,
  ): Promise<McpConnectionStatus> {
    const github = connection.github!;
    const host = githubMcpHost(github);
    const cacheKey = githubAccountCacheKey(github);
    const read = async (): Promise<GithubMcpAccountCheck> => (await checkGithubMcpAccount(
      github.account,
      this.githubTokenSources(connection.id),
      this.fetchFn,
      { host },
    )).check;
    let account = this.githubAccounts.cached(connection.id, cacheKey);
    // A failure is what the operator is fixing, in gh or by pasting a token,
    // so a full read asks again rather than serving it for a minute: a cached
    // "signed out" would keep bridge registration refusing after the fix.
    if (account && !githubMcpAccountUsable(account.state) && !cachedOnly) {
      this.githubAccounts.forget(connection.id);
      account = undefined;
    }
    // A read that a newer answer overtook, such as a Reauthorize's, shows
    // its caller what it found but must not settle the row back to it.
    const version = this.githubAccounts.version(connection.id);
    if (!account && cachedOnly) {
      void this.githubAccounts.read(connection.id, cacheKey, read)
        .then(() => this.announceChanged([connection.id]), () => undefined);
    } else if (!account) {
      account = await this.githubAccounts.read(connection.id, cacheKey, read);
    }
    if (account && this.githubAccounts.version(connection.id) === version) {
      this.settleGithubAccount(connection.id, cacheKey, account);
    }
    let githubSetupProblem: "server_missing" | "needs_local_server" | undefined;
    let setupDetail: string | undefined;
    if (github.server === "hosted" && !githubMcpHostedUrl(host)) {
      githubSetupProblem = "needs_local_server";
      setupDetail = `GitHub hosts no MCP server for ${host}. Edit this connection to run github-mcp-server on this computer.`;
    } else if (github.server === "local") {
      const command = github.command?.trim();
      const commandReady = command
        ? await resolveStdioExecutable(command, process.env).then(() => true, () => false)
        : false;
      if (!commandReady) {
        githubSetupProblem = "server_missing";
        setupDetail = githubMcpDeployment(host) === "server"
          ? "github-mcp-server isn't installed on this computer. Enterprise Server needs it. Install it, or Edit to point at your copy."
          : "github-mcp-server isn't installed on this computer. Install it, or Edit to point at your copy.";
      }
    }
    const accountConfigured = account ? githubMcpAccountUsable(account.state) : true;
    const configured = !githubSetupProblem && accountConfigured;
    const detail = setupDetail ?? (account && !accountConfigured ? describeGithubMcpAccount(account, host) : undefined);
    const running = this.stdioProcessCounts.get(connection.id) ?? 0;
    return {
      ...connection,
      configured,
      state: "ready",
      ...(account ? { githubAccount: account } : {}),
      ...(githubSetupProblem ? { githubSetupProblem } : {}),
      ...(detail ? { detail } : {}),
      ...(running > 0 ? { localProcesses: running } : {}),
      discovery: this.discoveryStatus(connection.id),
    };
  }

  /**
   * Record the account a GitHub row shows. When it differs from the one the
   * row's tools were read under, those tools are stale whichever read
   * noticed: a Settings list, a test or a reauthorization. The new revision
   * tells every window to read the row again. Thread sessions are left to
   * Reauthorize, which closes them; a background read must not end a turn's
   * session.
   */
  private settleGithubAccount(connectionId: string, key: string, account: GithubMcpAccountCheck): void {
    if (account.state === "unreachable") return;
    const settled = this.githubSettledAccounts.get(connectionId);
    if (!settled || settled.key !== key) {
      this.githubSettledAccounts.set(connectionId, { key, row: account, sessions: account });
      return;
    }
    settled.sessions ??= account;
    if (sameGithubMcpAccount(settled.row, account)) return;
    settled.row = account;
    this.evictConnectionToolInventory(connectionId);
    this.catalogRevisions.set(connectionId, (this.catalogRevisions.get(connectionId) ?? 0) + 1);
  }

  /**
   * The token one GitHub session connects with, read from its source now.
   * A failure updates the row and names the fix in the error, which is what
   * a thread sees instead of tools until it is fixed.
   */
  private async readGithubConnectToken(connection: McpConnectionRecord): Promise<string> {
    const github = connection.github!;
    const source = github.account;
    const host = githubMcpHost(github);
    const cacheKey = githubAccountCacheKey(github);
    const read = await readGithubMcpToken(source, this.githubTokenSources(connection.id), undefined, host);
    if (read.ok) return read.token;
    const check: GithubMcpAccountCheck = { source, state: read.state };
    if (this.githubAccounts.cached(connection.id, cacheKey)?.state !== read.state) {
      this.githubAccounts.remember(connection.id, cacheKey, check);
      this.announceChanged([connection.id]);
    }
    // PwrAgent's own sentence, so discovery passes it to the thread intact.
    throw new McpStdioLaunchError("secret_unavailable", `${connection.displayName}: ${describeGithubMcpAccount(check, host)}`);
  }

  /**
   * A local command is configured when every secret it names can be read
   * back. There is no sign-in, so its state is otherwise always ready; a
   * server that fails to start says so through its discovery health.
   */
  private async stdioConnectionStatus(connection: McpConnectionRecord): Promise<McpConnectionStatus> {
    const secretNames = (connection.stdio?.env ?? []).filter((entry) => entry.secret).map((entry) => entry.name);
    let detail: string | undefined;
    if (secretNames.length > 0) {
      try {
        const stored = await this.stdioSecrets.read(connection.id);
        const missing = secretNames.find((name) => !Object.hasOwn(stored, name));
        if (missing) {
          detail = `PwrAgent could not read the stored value of ${missing}. Edit this connection and enter it again.`;
        }
      } catch {
        detail = "PwrAgent could not read this server's stored secrets. Edit this connection and enter them again.";
      }
    }
    const running = this.stdioProcessCounts.get(connection.id) ?? 0;
    const iconKey = mcpConnectionIconCacheKey(connection);
    const iconDataUrl = iconKey ? this.serverIcons.peek(iconKey) : undefined;
    return {
      ...connection,
      configured: detail === undefined,
      state: "ready",
      ...(detail ? { detail } : {}),
      ...(iconDataUrl ? { iconDataUrl } : {}),
      ...(running > 0 ? { localProcesses: running } : {}),
      discovery: this.discoveryStatus(connection.id),
    };
  }

  private async ensureUpstreamClient(
    token: string,
    grant: BridgeGrant,
    discovery: McpDiscovery,
    request: { operation: unknown; delegated: boolean; uri?: string },
  ): Promise<{ client: Client; release?: () => void }> {
    const connection = this.requireAvailableConnection(grant.connectionId);
    discovery.remaining();
    if (isPwrSuiteRelayKind(connection.kind)) {
      return await this.acquireRelaySession(token, grant, connection, connection.kind, discovery, request);
    }
    const existing = this.upstreamSessions.get(token);
    if (existing) return this.holdUpstreamSession(token, connection, existing);
    if (this.disconnectedStdioGrants.has(token)) throw new Error(ENDED_LOCAL_SESSION_ERROR);
    let pending = this.upstreamStarts.get(token);
    if (!pending) {
      const controller = new AbortController();
      const startDiscovery = new McpDiscovery(connection.id, Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS, controller.signal);
      const start = { controller, waiters: 0, discoveryId: startDiscovery.id, promise: undefined as unknown as Promise<Client> };
      start.promise = startDiscovery.phase("initialize", async () => await this.openUpstreamSession(token, connection, startDiscovery)).catch((error: unknown) => {
        // A command can exit before initialization registers its session.
        // Discovery must not repeatedly launch that command (or its consent
        // window). An operator reconnect or launch-config edit permits a new
        // attempt. Cancellation by the last waiter is not a server failure.
        if (connection.kind === "stdio" && !controller.signal.aborted && this.grants.get(token) === grant) {
          this.disconnectedStdioGrants.add(token);
        }
        throw error;
      }).finally(() => {
        startDiscovery.close();
        if (this.upstreamStarts.get(token) === start) this.upstreamStarts.delete(token);
      });
      pending = start;
      this.upstreamStarts.set(token, start);
    }
    const start = pending;
    start.waiters += 1;
    connectionLog.debug("MCP initialization waiter joined", {
      connectionId: grant.connectionId, discoveryId: discovery.id, startDiscoveryId: start.discoveryId,
    });
    try {
      const client = await discovery.phase("initialize", async () => await waitForMcp(start.promise, discovery.signal));
      // A live session is not an ended one. A session that closed already
      // has marked the grant again, and is no longer registered here.
      const session = this.upstreamSessions.get(token);
      if (session?.client !== client) throw new Error("The MCP session changed during initialization.");
      this.disconnectedStdioGrants.delete(token);
      return this.holdUpstreamSession(token, connection, session);
    } finally {
      start.waiters -= 1;
      if (start.waiters === 0 && this.upstreamStarts.get(token) === start) {
        this.upstreamStarts.delete(token);
        start.controller.abort(new DOMException("All MCP initialization waiters left.", "AbortError"));
      }
    }
  }

  /**
   * A PwrSnap or PwrGit session from the connection's shared pool.
   *
   * A tool call holds its session until `release`, so a question the server
   * asks mid-call has exactly one caller to go to. A second concurrent tool
   * call opens another session. Anything else shares any open session, except
   * a read of a PwrSnap image link, which only the session that returned it
   * can serve.
   */
  private async acquireRelaySession(
    token: string,
    grant: BridgeGrant,
    connection: McpConnectionRecord,
    kind: PwrSuiteRelayApp,
    discovery: McpDiscovery,
    request: { operation: unknown; delegated: boolean; uri?: string },
  ): Promise<{ client: Client; release?: () => void }> {
    const entry = this.relayPoolFor(connection);
    if (request.uri !== undefined) {
      const threadId = grantThreadId(grant) ?? "";
      const owner = this.pwrSnapMediaLinks.resolve(threadId, request.uri, {
        isLive: (candidate, session) => candidate === token && entry.pool.has(session as Client),
        threadOf: (candidate) => candidate === token ? threadId : undefined,
      });
      if (owner) return { client: owner.session as Client };
    }
    if (entry.pool.ended && entry.pool.size === 0 && !entry.pool.isOpening) {
      const outcome = await endedLocalSessionRestart({
        kind,
        operation: request.operation,
        delegated: request.delegated,
        isAppListening: async () => await this.isRelayAppListening(kind),
      });
      if (outcome !== "restart") throw new Error(endedRelaySessionError(kind, outcome));
      discovery.remaining();
    }
    const toolCall = request.operation === "tools/call" || request.operation === "gateway/tools/call";
    return await discovery.phase("initialize", async () => {
      if (!toolCall) return { client: await entry.pool.shared(discovery.signal) };
      const lease = await entry.pool.exclusive(token, discovery.signal);
      return { client: lease.session, release: lease.release };
    });
  }

  private relayPoolFor(connection: McpConnectionRecord): { pool: RelaySessionPool<Client>; identity: string } {
    const existing = this.relayPools.get(connection.id);
    if (existing) return existing;
    const pool: RelaySessionPool<Client> = new RelaySessionPool<Client>({
      max: MAX_RELAY_SESSIONS,
      open: async (signal): Promise<Client> => await this.openRelaySession(connection, pool, signal),
      close: async (client) => await this.closeRelayClient(client),
    });
    const entry = { identity: randomUUID(), pool };
    this.relayPools.set(connection.id, entry);
    return entry;
  }

  private async openRelaySession(
    connection: McpConnectionRecord,
    pool: RelaySessionPool<Client>,
    signal: AbortSignal,
  ): Promise<Client> {
    const generation = this.toolInventoryGenerations.get(connection.id) ?? 0;
    const discovery = new McpDiscovery(connection.id, Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS, signal);
    try {
      // Awaited directly, not abandoned on abort: a session that finishes
      // opening after the pool closed is closed below, never leaked.
      const session = await this.connectUpstreamClient(connection, {
        clientName: `pwragent-${connection.id}-proxy`,
        discovery,
        threadSession: true,
        handlers: {
          // A server asks only on behalf of the tool call holding the session.
          onElicit: async (client, request, signal) => {
            const holder = pool.holderOf(client);
            if (!holder) {
              throw elicitationUnavailable("No PwrAgent tool call is waiting on this MCP session, so no one can answer its form.");
            }
            return await this.routeUpstreamElicitation(holder, client, request, signal);
          },
          onElicitationComplete: (client, elicitationId) => {
            const opener = this.openedUrlElicitations.get(client)?.get(elicitationId);
            if (opener) this.completeUpstreamUrlElicitation(opener, client, elicitationId);
          },
        },
        onClose: (client) => {
          this.gatewayCatalogCache.evictClient(client);
          if (!pool.has(client)) return;
          pool.remove(client);
          this.pwrSnapMediaLinks.forgetSession(client);
          // Another open session still serves the same catalog.
          if (pool.size === 0) this.evictConnectionToolInventory(connection.id);
        },
      });
      if (signal.aborted
        || generation !== (this.toolInventoryGenerations.get(connection.id) ?? 0)
        || !this.gatewayEnabled()
        || !this.registry.get(connection.id)?.enabled) {
        await session.client.close();
        throw new Error("The MCP connection changed while its session was opening. Retry discovery.");
      }
      this.relaySessions.set(session.client, session);
      return session.client;
    } finally {
      discovery.close();
    }
  }

  private async closeRelayClient(client: Client): Promise<void> {
    this.pwrSnapMediaLinks.forgetSession(client);
    const session = this.relaySessions.get(client);
    await client.close().catch(async () => {
      await session?.transport.close().catch(() => undefined);
    });
  }

  /** Close a connection's shared sessions; the next request builds a new pool. */
  private async closeRelayPool(connectionId: string): Promise<void> {
    const entry = this.relayPools.get(connectionId);
    if (!entry) return;
    for (const client of entry.pool.list()) this.gatewayCatalogCache.evictClient(client);
    this.relayPools.delete(connectionId);
    await entry.pool.close();
  }

  /** What a catalog revision read through `client` for `token` is tied to. */
  private sessionRevisionKey(token: string, connectionId: string, client: Client): unknown {
    const entry = this.relayPools.get(connectionId);
    if (!entry?.pool.has(client)) return this.sessionIdentities.get(client);
    return [entry.identity, this.relayGrantEpochs.get(token) ?? ""];
  }

  /**
   * Whether a grant other than `except` still uses a connection's shared
   * sessions: a thread whose bridge is attached, or PwrAgent's own gateway,
   * whose grants call through no bridge.
   */
  private relayHasOtherUser(connectionId: string, except: string): boolean {
    for (const [token, grant] of this.grants) {
      if (token === except || grant.connectionId !== connectionId) continue;
      if (grant.threadId?.startsWith("[\"gateway\"")) return true;
      if ((this.bridgeAttachments.get(token)?.size ?? 0) > 0) return true;
    }
    return false;
  }

  /** Whether `client` is the session `token` is using now. */
  private isCurrentUpstream(token: string, client: Client): boolean {
    const grant = this.grants.get(token);
    if (!grant) return false;
    if (this.relayPools.get(grant.connectionId)?.pool.has(client)) return true;
    return this.upstreamSessions.get(token)?.client === client;
  }

  private sendBridgeEvent(token: string, event: { method: string; params?: unknown }): void {
    const line = `${JSON.stringify({ event })}\n`;
    for (const socket of this.bridgeAttachments.get(token) ?? []) {
      // A stalled bridge cannot retain an unbounded notification queue.
      if (socket.writableLength + Buffer.byteLength(line) > MAX_RPC_LINE_BYTES) socket.destroy();
      else socket.write(line);
    }
  }

  /**
   * `threadSession` says whether a tools/list_changed notice moves the
   * catalog revision every Settings window follows. A notice on a session
   * Settings opened to list the tools only retires that read: the server may
   * send one to whoever lists, and moving the revision for it would have
   * each window read again after every test or failed read.
   */
  private installDiscoveryNotifications(
    client: Client,
    connection: McpConnectionRecord,
    threadSession: boolean,
  ): void {
    const forward = (notification: Notification): void => {
      const caps = client.getServerCapabilities();
      const method = notification.method;
      const supported = method === "notifications/tools/list_changed" ? caps?.tools?.listChanged
        : method === "notifications/prompts/list_changed" ? caps?.prompts?.listChanged
        : method === "notifications/resources/list_changed" ? caps?.resources?.listChanged
        : caps?.resources?.subscribe;
      if (!supported) return;
      if (method === "notifications/tools/list_changed") {
        this.invalidateConnectionTools(connection.id, { revise: threadSession });
      }
      const pool = this.relayPools.get(connection.id)?.pool;
      if (pool?.has(client)) {
        // Every session announces the same app's changes, and requests that
        // share a session go to the first one, so only its notices count.
        if (pool.list()[0] !== client) return;
        // A shared session serves every thread granted the connection.
        for (const [token, grant] of this.grants) {
          if (grant.connectionId === connection.id) this.sendBridgeEvent(token, notification);
        }
        return;
      }
      for (const [token, session] of this.upstreamSessions) {
        if (session.client === client) this.sendBridgeEvent(token, notification);
      }
    };
    // Runs on a client that createUpstreamClient built, so the SDK has loaded.
    const {
      PromptListChangedNotificationSchema,
      ResourceListChangedNotificationSchema,
      ResourceUpdatedNotificationSchema,
      ToolListChangedNotificationSchema,
    } = loadedMcpTypes();
    client.setNotificationHandler(ToolListChangedNotificationSchema, forward);
    client.setNotificationHandler(PromptListChangedNotificationSchema, forward);
    client.setNotificationHandler(ResourceListChangedNotificationSchema, forward);
    client.setNotificationHandler(ResourceUpdatedNotificationSchema, forward);
  }

  private async openUpstreamSession(
    token: string,
    connection: McpConnectionRecord,
    discovery: McpDiscovery,
  ): Promise<Client> {
    const generation = this.toolInventoryGenerations.get(connection.id) ?? 0;
    const session = await this.connectUpstreamClient(connection, {
      clientName: `pwragent-${connection.id}-proxy`,
      discovery,
      threadSession: true,
      ...(connection.kind === "boat" ? { boatToken: token } : {}),
      handlers: {
        onElicit: async (client, request, signal) =>
          await this.routeUpstreamElicitation(token, client, request, signal),
        onElicitationComplete: (client, elicitationId) =>
          this.completeUpstreamUrlElicitation(token, client, elicitationId),
        ...(connection.kind === "stdio"
          ? { onListRoots: (client: Client) => this.listUpstreamRoots(token, client) }
          : {}),
      },
      // A session evicts itself when it actually dies. Leaving that to the
      // per-request error path would close a healthy session shared by every
      // in-flight request on this token the first time one of them was
      // cancelled or answered with an ordinary JSON-RPC error.
      onClose: (client) => {
        this.gatewayCatalogCache.evictClient(client);
        if (this.upstreamSessions.get(token)?.client === client) {
          this.upstreamSessions.delete(token);
          this.pwrSnapMediaLinks.forget(token);
          this.evictConnectionToolInventory(connection.id);
          if (runsLocalProcess(connection)) this.disconnectedStdioGrants.add(token);
          // The bridge closes its server on this event, and its agent cannot
          // reconnect it. A relay's next tool call starts a new session once
          // its app is back, so that bridge stays up to make the call.
          if (!isPwrSuiteRelayKind(connection.kind)) {
            this.sendBridgeEvent(token, { method: "connection/closed" });
          }
        }
      },
    });
    if (discovery.signal.aborted || !this.grants.has(token)
      || generation !== (this.toolInventoryGenerations.get(connection.id) ?? 0)
      || !this.gatewayEnabled()
      || !this.registry.get(connection.id)?.enabled) {
      await session.client.close();
      throw new Error("The MCP connection changed while its session was opening. Retry discovery.");
    }
    this.sessionIdentities.set(session.client, randomUUID());
    this.upstreamSessions.set(token, session);
    return session.client;
  }

  /**
   * Open an authorized MCP client for a connection.
   *
   * Shared by the per-thread proxy sessions and the Settings tool listing, so
   * both get the same credential check and the same PwrSnap credential rejection
   * handling rather than two copies that drift.
   */
  private async connectUpstreamClient(
    connection: McpConnectionRecord,
    options: {
      clientName: string;
      onClose?: (client: Client) => void;
      discovery: McpDiscovery;
      /** A thread's session, counted in a local command's running total. */
      threadSession?: boolean;
      handlers?: UpstreamSessionHandlers;
      /** A GitHub token already read, for a Settings test. Else read now. */
      githubToken?: string;
      /** False for a Settings test, which must not mark the row failed. */
      recordFailure?: boolean;
      /** What a Boat session may reach. Absent means nothing. */
      boatToken?: string;
    },
  ): Promise<UpstreamSession> {
    let transport: Transport;
    if (connection.kind === "stdio") {
      return await this.connectStdioClient(connection, connection.stdio, options);
    }
    let githubToken: string | undefined;
    if (connection.kind === "github") {
      // Read on every connect and never kept: `gh auth refresh` or a switch
      // of account applies to the next session.
      githubToken = options.githubToken ?? await this.readGithubConnectToken(connection);
      if (connection.github!.server === "local") {
        return await this.connectStdioClient(connection, githubLocalLaunch(connection.github!), {
          ...options,
          secretValues: { [GITHUB_MCP_TOKEN_ENV]: githubToken },
          failureName: "github-mcp-server",
        });
      }
    }
    if (isPwrSuiteRelayKind(connection.kind)) {
      return await this.connectStdioClient(connection, this.relayLaunch(connection.kind), options);
    }
    // Build the client before the transport, so a failed SDK load cannot
    // leave an opened transport behind.
    const client = await this.createUpstreamClient(
      connection,
      options.clientName,
      options.handlers,
      options.threadSession === true,
    );
    if (isMcpIpcUrl(connection.serverUrl)) {
      const credential = await this.credentialVault.read(connection.id, connection.serverUrl);
      transport = await createMcpIpcTransport(connection.serverUrl, { bearerToken: credential?.ipcBearerToken });
    } else if (connection.kind === "boat") {
      const status = await this.boat.readStatus();
      if (!status.configured) throw new Error(status.detail);
      transport = await this.boat.createTransport(() => this.boatSessionScope(options.boatToken));
    } else if (connection.kind === "github") {
      const host = githubMcpHost(connection.github!);
      const hostedUrl = githubMcpHostedUrl(host);
      if (!hostedUrl) {
        throw new McpStdioLaunchError(
          "invalid",
          `GitHub hosts no MCP server for ${host}. Edit this connection to run github-mcp-server on this computer.`,
        );
      }
      const { StreamableHTTPClientTransport } = await mcpClientStreamableHttp.load();
      transport = new StreamableHTTPClientTransport(new URL(hostedUrl), {
        fetch: githubMcpHostedFetch(
          createMcpSafeFetch({ fetchFn: this.fetchFn, ...(connection.id ? { connectionId: connection.id } : {}) }),
          githubToken!,
          connection.github!,
        ),
      });
    } else if (connection.kind === "remote" && connection.authMode === "none") {
      const serverUrl = new URL(connection.serverUrl);
      const innerFetch = this.fetchFn ?? globalThis.fetch.bind(globalThis);
      // Wrap the per-hop fetch inside createMcpSafeFetch so custom secret
      // headers are evaluated per hop and never sent after a cross-origin redirect.
      const hopFetch = connection.headers?.length
        ? createRemoteHeadersFetch(innerFetch, serverUrl.origin, async () => {
            const stored = hasStoredRemoteSecrets(connection)
              ? await this.remoteSecrets.read(connection.id)
              : { headers: {} };
            return await resolveRemoteHttpHeaders(connection.headers, stored.headers ?? {});
          })
        : innerFetch;
      const fetchFn = createMcpSafeFetch({
        fetchFn: hopFetch,
        connectionId: connection.id,
      });
      transport = await createRemoteMcpTransport(serverUrl, fetchFn, options.clientName, options.discovery.signal);
    } else {
      const coordinator = await this.ensureCoordinatorFor(connection);
      if (!(await coordinator.configured())) {
        throw new Error(`${connection.displayName} needs to be reauthorized in Settings → Plugins & MCPs.`);
      }
      transport = await createRemoteMcpTransport(
        new URL(connection.serverUrl), coordinator, options.clientName, options.discovery.signal,
      );
    }
    const onClose = options.onClose;
    if (onClose) client.onclose = () => onClose(client);
    const abort = (): void => { void transport.close().catch(() => undefined); };
    options.discovery.signal.addEventListener("abort", abort, { once: true });
    try {
      const observed = new McpInitializationTransport(transport);
      await client.connect(observed, {
        timeout: options.discovery.remaining(), signal: options.discovery.signal,
      });
      if (observed.initialization) {
        this.initializations.set(client, observed.initialization);
        const advertisedIcon = extractServerInfoIconSrc(observed.initialization.serverInfo);
        if (advertisedIcon && connection.kind === "remote") {
          const previousIcon = this.serverIcons.peek(connection.serverUrl);
          void this.serverIcons.rememberAdvertisedIcon(connection.serverUrl, advertisedIcon).then((resolved) => {
            if (resolved && resolved !== previousIcon) {
              this.announceChanged([connection.id]);
            }
          }).catch(() => undefined);
        }
      }
      options.discovery.remaining();
    } catch (error) {
      await transport.close().catch(() => undefined);
      // GitHub refused the token itself. A thread's connect is the first to
      // know when it was revoked, so the row says so without waiting for its
      // account check to expire. A Settings test describes no saved row.
      if (connection.kind === "github" && connection.id && options.recordFailure !== false
        && isStreamableHttpError(error) && error.code === 401) {
        const source = connection.github!.account;
        const cacheKey = githubAccountCacheKey(connection.github!);
        if (this.githubAccounts.cached(connection.id, cacheKey)?.state !== "rejected") {
          this.githubAccounts.remember(connection.id, cacheKey, { source, state: "rejected" });
          this.announceChanged([connection.id]);
        }
      }
      throw error;
    } finally {
      options.discovery.signal.removeEventListener("abort", abort);
    }
    return { client, transport };
  }

  /**
   * Start a local command and complete the MCP handshake with it.
   *
   * Every failure path stops the process group before it returns, and the
   * reason -- with the server's stderr, secrets masked -- is kept for the
   * Settings row. The error thrown carries only PwrAgent's own description,
   * because it can reach an agent.
   */
  private async connectStdioClient(
    connection: McpConnectionRecord,
    launch: McpStdioLaunch | undefined,
    options: {
      clientName: string;
      onClose?: (client: Client) => void;
      discovery: McpDiscovery;
      threadSession?: boolean;
      handlers?: UpstreamSessionHandlers;
      /** Secret values to use instead of the stored ones, such as a GitHub token. */
      secretValues?: Record<string, string>;
      /** The program's name in a failure, when not the connection's. */
      failureName?: string;
      recordFailure?: boolean;
    },
  ): Promise<UpstreamSession> {
    if (!launch) throw new Error(`${connection.displayName} has no command to run.`);
    let transport: OwnedStdioClientTransport | undefined;
    let probe: McpModernTransport | undefined;
    const client = await this.createUpstreamClient(
      connection,
      options.clientName,
      options.handlers,
      options.threadSession === true,
    );
    const abort = (): void => { void transport?.close().catch(() => undefined); };
    options.discovery.signal.addEventListener("abort", abort, { once: true });
    try {
      const secretNames = launch.env.filter((entry) => entry.secret);
      let secretValues: Record<string, string> = options.secretValues ?? {};
      if (secretNames.length > 0 && !options.secretValues) {
        try {
          secretValues = await this.stdioSecrets.read(connection.id);
        } catch {
          throw new McpStdioLaunchError(
            "secret_unavailable",
            `PwrAgent could not read ${connection.displayName}'s stored secrets. Edit it in Settings → Plugins & MCPs and enter them again.`,
          );
        }
      }
      options.discovery.remaining();
      // Only a thread's copy counts toward "Running": a Settings listing
      // starts one for a moment and stops it.
      transport = await this.createStdioTransport(
        options.threadSession ? connection.id : "",
        launch,
        secretValues,
      );
      const onClose = options.onClose;
      if (onClose) client.onclose = () => onClose(client);
      if (connection.kind === "stdio" && launch.mcpEvents) {
        probe = this.stdioEventProbes.wrap(transport, launch);
      }
      const observed = new McpInitializationTransport(probe ?? transport);
      await client.connect(observed, {
        timeout: options.discovery.remaining(), signal: options.discovery.signal,
      });
      if (observed.initialization) {
        this.initializations.set(client, observed.initialization);
        const advertisedIcon = extractServerInfoIconSrc(observed.initialization.serverInfo);
        const iconKey = mcpConnectionIconCacheKey(connection);
        if (advertisedIcon && iconKey) {
          const previousIcon = this.serverIcons.peek(iconKey);
          void this.serverIcons.rememberAdvertisedIcon(iconKey, advertisedIcon).then((resolved) => {
            if (resolved && resolved !== previousIcon) {
              this.announceChanged([connection.id]);
            }
          }).catch(() => undefined);
        }
      }
      options.discovery.remaining();
      return { client, transport };
    } catch (error) {
      client.onclose = undefined;
      await transport?.close().catch(() => undefined);
      if (options.discovery.signal.aborted && options.discovery.signal.reason?.name !== "TimeoutError") {
        throw error;
      }
      const failure = describeStdioStartFailure({
        error,
        transport,
        displayName: options.failureName ?? connection.displayName,
        command: launch.command,
        ...(connection.kind === "stdio" ? { mcpEvents: launch.mcpEvents === true } : {}),
        ...(probe?.eventDiscovery === "late" ? { lateEvents: options.threadSession ? "thread" as const : "test" as const } : {}),
        timedOut: options.discovery.signal.aborted
          || (isMcpError(error) && error.code === loadedMcpTypes().ErrorCode.RequestTimeout),
      });
      if (options.recordFailure === false || !connection.id) throw failure;
      const authFailed = isMcpAuthFailureMessage(failure.message)
        || isMcpAuthFailureMessage(failure.output);
      const { authFailed: _previousAuthFailed, ...rest } = this.discoveryHealth.get(connection.id) ?? {};
      this.discoveryHealth.set(connection.id, {
        ...rest,
        state: "failed",
        ...(authFailed ? { authFailed: true } : {}),
        lastFailure: {
          at: Date.now(),
          message: failure.message,
          ...(failure.output ? { output: failure.output } : {}),
        },
      });
      throw failure;
    } finally {
      options.discovery.signal.removeEventListener("abort", abort);
    }
  }

  /**
   * An MCP client for one upstream connection.
   *
   * Only a thread session declares elicitation; its forms and links are
   * routed per request. Only a local command's thread session declares
   * roots. Settings reads and tests declare nothing, as before, so a server
   * never asks them for a person's answer or a directory.
   */
  private async createUpstreamClient(
    connection: McpConnectionRecord,
    clientName: string,
    handlers: UpstreamSessionHandlers = {},
    threadSession = false,
  ): Promise<Client> {
    const [{ Client }, { ElicitationCompleteNotificationSchema, ListRootsRequestSchema }, VerbatimElicitRequestSchema] = await Promise.all([
      mcpClient.load(), mcpTypes.load(), verbatimElicitRequestSchema.load(),
    ]);
    const capabilities: ClientCapabilities = {
      ...(handlers.onElicit ? UPSTREAM_THREAD_ELICITATION_CAPABILITIES : {}),
      ...(handlers.onListRoots ? { roots: { listChanged: true } } : {}),
    };
    const client = new Client({ name: clientName, version: "1.0.0" }, { capabilities });
    this.installDiscoveryNotifications(client, connection, threadSession);
    const { onElicit, onListRoots, onElicitationComplete } = handlers;
    if (onElicit) {
      client.setRequestHandler(VerbatimElicitRequestSchema, async (request, extra) =>
        await onElicit(client, request.params as ElicitRequestParams, extra.signal));
    }
    if (onListRoots) {
      client.setRequestHandler(ListRootsRequestSchema, () => onListRoots(client));
    }
    if (onElicitationComplete) {
      client.setNotificationHandler(ElicitationCompleteNotificationSchema, (notification) => {
        onElicitationComplete(client, notification.params.elicitationId);
      });
    }
    return client;
  }

  /**
   * Send an upstream server's form to the request on this session that
   * caused it, and its answer back, or fail closed.
   *
   * The person is asked only while the grant, this exact session and (for the
   * gateway's fixed tools) the thread's selection are all still current, and
   * the answer is delivered only if they still are. Otherwise the server
   * hears `cancel`. A host execution grant, Full Access or tool-approval
   * policy never answers a form: only the caller's client does.
   */
  private async routeUpstreamElicitation(
    token: string,
    client: Client,
    request: ElicitRequestParams,
    signal: AbortSignal,
  ): Promise<ElicitResult> {
    const grant = this.grants.get(token);
    if (!grant) throw elicitationUnavailable("This MCP session is no longer granted to a thread.");
    const gatewayScoped = grant.threadId?.startsWith("[\"gateway\"") === true;
    const stillCurrent = async (): Promise<void> => {
      if (this.grants.get(token) !== grant || !this.isCurrentUpstream(token, client)) {
        throw new Error("This MCP session has been replaced.");
      }
      this.requireAvailableConnection(grant.connectionId);
      if (gatewayScoped) await this.requireGatewaySelection(grant);
    };
    return await this.elicitationRoutes.route({
      token,
      client,
      request,
      // A local command may send its own page on this machine; nothing else may.
      source: { local: this.registry.get(grant.connectionId)?.kind === "stdio" },
      signal,
      beforeAsk: stillCurrent,
      beforeAnswer: stillCurrent,
      // Never the form's text or the answer: either can carry private data.
      onOutcome: (outcome) => connectionLog.info("upstream MCP form", {
        connectionId: grant.connectionId,
        outcome,
      }),
    });
  }

  /**
   * Show the sign-in links a tool call's `-32042` error names, one at a
   * time, to the person whose call it was, then hand the call's error back
   * with what happened. The call is never retried here: the server may have
   * done part of a write before it asked, and only the agent can decide to
   * call again once the person has signed in.
   */
  private async offerRequiredUrlElicitations(
    token: string,
    client: Client,
    error: McpError,
    signal: AbortSignal | undefined,
  ): Promise<McpError> {
    const listed = (error.data as { elicitations?: unknown } | undefined)?.elicitations;
    const requests = Array.isArray(listed) ? listed.slice(0, MAX_REQUIRED_URL_ELICITATIONS) : [];
    const actions: string[] = [];
    for (const entry of requests) {
      if (signal?.aborted) break;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const request = { ...(entry as Record<string, unknown>), mode: "url" } as ElicitRequestParams;
      try {
        const result = await this.routeUpstreamElicitation(token, client, request, signal ?? new AbortController().signal);
        actions.push(result.action);
      } catch {
        actions.push("refused");
      }
    }
    const reason = error.message.replace(/^MCP error -?\d+: /, "");
    const note = actions.includes("accept")
      ? " PwrAgent showed the operator the sign-in page and they opened it. Call the tool again after they confirm sign-in is finished; check first whether the earlier call already changed anything."
      : actions.length > 0
        ? " PwrAgent showed the operator the sign-in page, but they did not open it."
        : "";
    const { McpError } = await mcpTypes.load();
    return new McpError(error.code, `${reason}${note}`, error.data);
  }

  /** A link a native host's person opened, kept until the server says it is done. */
  private rememberOpenedUrlElicitation(token: string, client: Client, elicitationId: string): void {
    let opened = this.openedUrlElicitations.get(client);
    if (!opened) {
      opened = new Map();
      this.openedUrlElicitations.set(client, opened);
    }
    opened.delete(elicitationId);
    opened.set(elicitationId, token);
    while (opened.size > MAX_OPENED_URL_ELICITATIONS) {
      opened.delete(opened.keys().next().value!);
    }
  }

  /**
   * The server finished a link's flow. Only the native host that opened that
   * link is told, and only while the session it came from is still current.
   * Any other id is ignored, as the spec requires.
   */
  private completeUpstreamUrlElicitation(token: string, client: Client, elicitationId: string): void {
    const opened = this.openedUrlElicitations.get(client);
    if (opened?.get(elicitationId) !== token) return;
    opened.delete(elicitationId);
    if (!this.isCurrentUpstream(token, client)) return;
    this.sendBridgeEvent(token, {
      method: "notifications/elicitation/complete",
      params: { elicitationId },
    });
  }

  /**
   * How the thread's instance reads a thread's directories. The backend
   * registry sets this; without it no roots are reported.
   */
  setThreadRootsResolver(resolver: (scope: ThreadRootsScope) => Promise<ThreadRootDirectory[]>): void {
    this.threadRootsResolver = resolver;
  }

  /**
   * A thread's directories changed in this instance. Threads whose grants
   * were registered here report their roots again; the owner then tells each
   * session whose roots changed.
   */
  noteThreadDirectoriesChanged(backend: AppServerBackendKind, threadIds: readonly string[]): void {
    for (const threadId of threadIds) {
      const key = buildThreadIdentityKey(backend, threadId);
      if (this.rootThreads.has(key)) this.refreshThreadRoots(key, { backend, threadId });
    }
  }

  /**
   * Report a registered thread's roots to the owner. A registration repeats
   * on every turn and gateway call, so a recent report is not repeated.
   */
  private noteRootThread(connectionId: string, scopeKey: string | undefined, backend: AppServerBackendKind | undefined): void {
    // Boat resolves its workspace at push/pull time and never asks for roots/list.
    if (connectionId === BOAT_MCP_CONNECTION_ID) return;
    const scope = threadRootsScope(scopeKey, backend);
    if (!scope || !this.threadRootsResolver) return;
    const key = buildThreadIdentityKey(scope.backend, scope.threadId);
    const known = this.rootThreads.get(key);
    if (known && Date.now() - known.refreshedAt < ROOTS_REFRESH_INTERVAL_MS) return;
    this.refreshThreadRoots(key, scope);
  }

  private refreshThreadRoots(key: string, scope: ThreadRootsScope): void {
    const resolver = this.threadRootsResolver;
    if (!resolver || !this.gatewayEnabled()) return;
    const generation = (this.rootThreads.get(key)?.generation ?? 0) + 1;
    this.rootThreads.delete(key);
    this.rootThreads.set(key, { scope, refreshedAt: Date.now(), generation });
    while (this.rootThreads.size > MAX_ROOT_THREADS) {
      this.rootThreads.delete(this.rootThreads.keys().next().value!);
    }
    // Reports for one thread run one after another, so an older list never
    // reaches the owner after a newer one. A superseded report sends nothing.
    const superseded = (): boolean => this.rootThreads.get(key)?.generation !== generation;
    const report = (this.rootReports.get(key) ?? Promise.resolve()).then(async () => {
      if (superseded()) return;
      const roots = buildUpstreamRoots(await resolver(scope));
      if (superseded()) return;
      const ownership = await this.ensureOwnerBroker();
      if (ownership.owned) {
        this.storeThreadRoots(key, roots);
        return;
      }
      await this.requestOwnerBroker<boolean>(ownership.holder, "broker/thread-roots", {
        backend: scope.backend,
        threadId: scope.threadId,
        roots,
      });
    }).catch((error: unknown) => {
      connectionLog.warn("MCP roots update failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }).finally(() => {
      if (this.rootReports.get(key) === report) this.rootReports.delete(key);
    });
    this.rootReports.set(key, report);
  }

  /** The owner's copy of a thread's roots; every session of it hears a change. */
  private storeThreadRoots(key: string, roots: Root[]): void {
    this.threadRoots.delete(key);
    this.threadRoots.set(key, roots);
    if (this.threadRoots.size > MAX_ROOT_THREADS) {
      // Only a thread no grant serves is dropped: an empty answer to a live
      // session would leave a server working outside the thread.
      const live = new Set([...this.grants.values()].map(grantRootsKey));
      for (const stale of [...this.threadRoots.keys()]) {
        if (this.threadRoots.size <= MAX_ROOT_THREADS) break;
        if (!live.has(stale)) this.threadRoots.delete(stale);
      }
    }
    for (const [token, grant] of this.grants) {
      if (grantRootsKey(grant) === key) this.announceGrantRoots(token, grant);
    }
  }

  /**
   * Send `notifications/roots/list_changed` to a grant's session when its
   * roots differ from what it last read. A session that never asked is not
   * told: it reads the current list when it first asks.
   */
  private announceGrantRoots(token: string, grant: BridgeGrant): void {
    const client = this.upstreamSessions.get(token)?.client;
    const known = client ? this.rootsKnown.get(client) : undefined;
    if (!client || known === undefined) return;
    const key = grantRootsKey(grant);
    const fingerprint = rootsFingerprint((key && this.threadRoots.get(key)) || []);
    if (known === fingerprint) return;
    this.rootsKnown.set(client, fingerprint);
    void client.sendRootsListChanged().catch((error: unknown) => {
      connectionLog.warn("MCP roots change notification failed", {
        connectionId: grant.connectionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  /**
   * A local command's `roots/list`: the directories of the thread its grant
   * serves, or none before the grant names a thread. A replaced or revoked
   * session is refused. A session still opening is answered: a server may
   * ask before PwrAgent has finished recording it.
   */
  private listUpstreamRoots(token: string, client: Client): { roots: Root[] } {
    const grant = this.grants.get(token);
    const current = this.upstreamSessions.get(token)?.client;
    if (!grant || (current && current !== client)) {
      // Answers the server's own request, so its SDK session has loaded.
      const { ErrorCode, McpError } = loadedMcpTypes();
      throw new McpError(ErrorCode.InvalidRequest, "This MCP session is no longer granted to a thread.");
    }
    const key = grantRootsKey(grant);
    const roots = (key && this.threadRoots.get(key)) || [];
    this.rootsKnown.set(client, rootsFingerprint(roots));
    return { roots: roots.map((root) => ({ ...root })) };
  }

  /**
   * Stop the sessions a thread holds for the given connections.
   *
   * Called when a thread turns connections off. The thread's grant survives,
   * as it does for every connection, because its agent learns of the change
   * only on its next turn or session load; what ends now is the local
   * process the thread no longer selects.
   */
  async closeThreadSessions(threadId: string, connectionIds: readonly string[], backend?: AppServerBackendKind): Promise<void> {
    if (connectionIds.length === 0) return;
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      await this.requestOwnerBroker<boolean>(
        ownership.holder,
        "broker/close-thread-sessions",
        { threadId, connectionIds, backend },
      );
      return;
    }
    const targets = new Set(connectionIds);
    await Promise.all(
      [...this.grants.entries()]
        .filter(([, grant]) => {
          if (!targets.has(grant.connectionId) || grantThreadId(grant) !== threadId) return false;
          const owner = threadRootsScope(grant.threadId, grant.backend);
          return !backend || !owner || owner.backend === backend;
        })
        .map(async ([token]) => await this.closeUpstreamSession(token)),
    );
  }

  /** A read of the broker's sessions only: no probing, process start or consent. */
  async readThreadSessionStates(
    threadId: string,
    backend: AppServerBackendKind,
  ): Promise<Record<string, ThreadSessionObservation>> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker(ownership.holder, "broker/thread-session-states", { threadId, backend });
    }
    const state = (token: string | undefined): McpThreadSessionState => {
      if (!token) return "not_started";
      const pool = this.relayPools.get(this.grants.get(token)?.connectionId ?? "")?.pool;
      if (pool) {
        // Shared sessions: the thread's state is the pool's.
        if (pool.size > 0) return "ready";
        if (pool.isOpening) return "connecting";
        return pool.ended ? "ended" : "not_started";
      }
      if (this.disconnectedStdioGrants.has(token)) return "ended";
      if (this.upstreamSessions.has(token)) return "ready";
      if (this.upstreamStarts.has(token)) return "connecting";
      return "not_started";
    };
    const result: Record<string, ThreadSessionObservation> = {};
    const gatewayScope = JSON.stringify(["gateway", backend, threadId]);
    const observedToken = (id: string, scope: string, source?: AppServerBackendKind) => {
      if (id === BOAT_MCP_CONNECTION_ID) {
        const run = this.boatRunTokens.get(bridgeKey(id, scope, source));
        if (run) return run;
      }
      return this.findRegistration(id, scope, source)?.token;
    };
    for (const connection of this.registry.list()) {
      const native = observedToken(connection.id, threadId, backend);
      const gateway = observedToken(connection.id, gatewayScope);
      const observation: ThreadSessionObservation = { native: state(native), gateway: state(gateway) };
      if (connection.kind === "stdio" && connection.stdio?.mcpEvents) {
        for (const route of ["native", "gateway"] as const) {
          const token = route === "native" ? native : gateway;
          const session = token && observation[route] === "ready" && this.upstreamSessions.get(token);
          const outcome = session && stdioEventDiscovery(session.client);
          if (outcome) (observation.eventDiscovery ??= {})[route] = outcome;
        }
      }
      if (connection.id === BOAT_MCP_CONNECTION_ID) {
        for (const route of ["native", "gateway"] as const) {
          const token = route === "native" ? native : gateway;
          const grant = token && this.grants.get(token);
          if (grant && this.boatSelectionChecks.get(grant)?.denied) {
            (observation.denied ??= []).push(route);
          }
        }
      }
      result[connection.id] = observation;
    }
    return result;
  }

  /**
   * Explicit operator recovery for an arbitrary local command. Retire every
   * grant before awaiting shutdown so old requests/approvals cannot cross the
   * boundary. The next discovery opens a new session; this starts no process,
   * launches no desktop app, and never retries an operation.
   */
  async reconnectThreadConnection(connectionId: string, threadId: string, backend: AppServerBackendKind): Promise<void> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      await this.requestOwnerBroker(ownership.holder, "broker/reconnect-thread", { connectionId, threadId, backend });
      return;
    }
    const connection = this.requireAvailableConnection(connectionId);
    if (connection.kind !== "stdio") throw new Error("Only a local command can be reconnected here.");
    this.threadConsentEpochs.set(JSON.stringify([connectionId, backend, threadId]), randomUUID());
    const tokens: string[] = [];
    for (const [token, grant] of this.grants) {
      if (grant.connectionId !== connectionId) continue;
      let matches = grant.threadId === threadId && (!grant.backend || grant.backend === backend);
      if (grant.threadId?.startsWith("[\"gateway\"")) {
        const scope = this.gatewaySelectionScope(grant);
        const owner = scope.delegation?.selectionOwner ?? scope;
        matches = owner.threadId === threadId && owner.backend === backend;
      }
      if (!matches) continue;
      this.removeGrant(token);
      this.sendBridgeEvent(token, { method: "connection/closed" });
      tokens.push(token);
    }
    await Promise.all(tokens.map(async (token) => await this.closeUpstreamSession(token)));
    this.announceChanged([connectionId]);
  }

  /**
   * The bytes of a `pwrsnap://` image link in a thread's transcript.
   *
   * Read only through the live PwrSnap session that returned the link to
   * that thread (see `PwrSnapMediaLinks`). Nothing here opens a session: a
   * link with no live session behind it is `session-ended`, and the
   * transcript shows it as unavailable instead of retrying.
   */
  async readPwrSnapMediaResource(request: {
    backend?: AppServerBackendKind;
    threadId: string;
    uri: string;
  }): Promise<PwrSnapMediaRead> {
    const ownership = await this.ensureOwnerBroker();
    if (!ownership.owned) {
      return await this.requestOwnerBroker<PwrSnapMediaRead>(
        ownership.holder,
        "broker/read-pwrsnap-media",
        request,
        MAX_PWRSNAP_MEDIA_RESPONSE_BYTES,
      );
    }
    const owner = this.pwrSnapMediaLinks.resolve(request.threadId, request.uri, {
      isLive: (candidate, session) => this.isCurrentUpstream(candidate, session as Client),
      threadOf: (candidate) => {
        const grant = this.grants.get(candidate);
        if (!grant) return undefined;
        // Thread ids are unique per backend only.
        if (request.backend && grant.backend && grant.backend !== request.backend) return undefined;
        return grantThreadId(grant);
      },
    });
    const client = owner?.session as Client | undefined;
    if (!client) return { ok: false, reason: "session-ended" };
    let pending = this.pendingPwrSnapMediaReads.get(client);
    const existing = pending?.get(request.uri);
    if (existing) return await existing;
    if (!pending) {
      pending = new Map();
      this.pendingPwrSnapMediaReads.set(client, pending);
    }
    const read = this.readPwrSnapMediaFromSession(client, request.uri);
    pending.set(request.uri, read);
    try {
      return await read;
    } finally {
      pending.delete(request.uri);
    }
  }

  private async readPwrSnapMediaFromSession(client: Client, uri: string): Promise<PwrSnapMediaRead> {
    let failed = this.failedPwrSnapMediaReads.get(client);
    if (failed?.has(uri)) return { ok: false, reason: "failed" };
    let read: PwrSnapMediaRead;
    try {
      const result = await client.readResource(
        { uri },
        { timeout: PWRSNAP_MEDIA_READ_TIMEOUT_MS },
      );
      read = readPwrSnapImageContents(result, uri);
    } catch (error) {
      connectionLog.warn("PwrSnap media read failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      read = { ok: false, reason: "failed" };
    }
    if (!read.ok) {
      if (!failed) {
        failed = new Set();
        this.failedPwrSnapMediaReads.set(client, failed);
      }
      failed.add(uri);
    }
    return read;
  }

  /**
   * `connectionId` names the grant's connection when a revoke has already
   * deleted the grant.
   */
  private async closeUpstreamSession(
    token: string,
    resetDisconnected = true,
    connectionId = this.grants.get(token)?.connectionId,
    preserveBridge = false,
  ): Promise<void> {
    if (resetDisconnected) this.disconnectedStdioGrants.delete(token);
    if (connectionId !== undefined && this.relayPools.has(connectionId)) {
      // This grant's use of the shared sessions ends. They stay open while
      // another grant still uses them, and close with the last one.
      if (this.grants.has(token)) this.relayGrantEpochs.set(token, randomUUID());
      if (!this.relayHasOtherUser(connectionId, token)) await this.closeRelayPool(connectionId);
    }
    const start = this.upstreamStarts.get(token);
    this.upstreamStarts.delete(token);
    start?.controller.abort(new DOMException("MCP session closed.", "AbortError"));
    const session = this.upstreamSessions.get(token);
    this.evictGatewayCatalogForToken(token, connectionId, session?.client);
    this.upstreamSessions.delete(token);
    this.pwrSnapMediaLinks.forget(token);
    if (!preserveBridge) {
      const draining = this.retiringSessions.get(token);
      this.retiringSessions.delete(token);
      if (session || draining?.size) this.sendBridgeEvent(token, { method: "connection/closed" });
      if (draining) await Promise.all([...draining].map((old) => this.closeSessionTransport(old)));
    }
    if (!session) return;
    if (preserveBridge && session.activeOAuthRequests) {
      const draining = this.retiringSessions.get(token) ?? new Set<UpstreamSession>();
      draining.add(session);
      this.retiringSessions.set(token, draining);
      return;
    }
    await this.closeSessionTransport(session);
  }

  private holdUpstreamSession(token: string, connection: McpConnectionRecord, session: UpstreamSession) {
    if (connection.authMode !== "oauth") return { client: session.client };
    session.activeOAuthRequests = (session.activeOAuthRequests ?? 0) + 1;
    return { client: session.client, release: () => {
      if (session.activeOAuthRequests) session.activeOAuthRequests -= 1;
      const draining = this.retiringSessions.get(token);
      if (session.activeOAuthRequests || !draining?.delete(session)) return;
      if (!draining.size) this.retiringSessions.delete(token);
      void this.closeSessionTransport(session);
    } };
  }

  private async closeSessionTransport(session: UpstreamSession): Promise<void> {
    await session.client.close().catch(async () => {
      await session.transport.close().catch(() => undefined);
    });
  }

  /**
   * Drop every live upstream session.
   *
   * Called when the profile-wide gateway switch goes off. `registerBridge`
   * and `ensureUpstreamClient` already refuse new work, but a session that
   * was opened while the switch was on holds an authorized transport and a
   * remote session id, and no reconnection is needed to keep using them.
   * Turning the gateway off has to end those too, not only forbid new ones.
   */
  async closeAllUpstreamSessions(): Promise<void> {
    for (const id of this.pendingAuthorizations.keys()) this.cancelAutomaticSignIn(id);
    for (const connectionId of new Set([...this.grants.values()].map((grant) => grant.connectionId))) {
      this.invalidateConnectionTools(connectionId);
    }
    await Promise.all([
      ...[...new Set([...this.upstreamSessions.keys(), ...this.upstreamStarts.keys(), ...this.retiringSessions.keys()])].map(
        async (token) => await this.closeUpstreamSession(token),
      ),
      ...[...this.relayPools.keys()].map(async (connectionId) => await this.closeRelayPool(connectionId)),
    ]);
  }

  /**
   * `githubSessions` is the GitHub account the next sessions connect with,
   * when the caller just read it; otherwise the next answer from GitHub
   * records it.
   */
  private async closeConnectionSessions(
    connectionId: string,
    preserveBridge = false,
    githubSessions?: GithubMcpAccountCheck,
  ): Promise<void> {
    // Invalidate before awaiting close, including sessions still opening.
    this.invalidateConnectionTools(connectionId);
    const settled = this.githubSettledAccounts.get(connectionId);
    if (settled) settled.sessions = githubSessions;
    await Promise.all([
      ...[...this.grants.entries()]
        .filter(([, grant]) => grant.connectionId === connectionId)
        .map(async ([token]) => await this.closeUpstreamSession(token, true, connectionId, preserveBridge)),
      this.closeRelayPool(connectionId),
    ]);
  }

  private async startBridgeServer(): Promise<void> {
    if (this.closePromise) throw new Error("The MCP connection gateway is shutting down.");
    if (this.bridgeServer) return;
    if (this.bridgeStart) return await this.bridgeStart;
    this.bridgeStart = this.startBridgeServerNow().finally(() => {
      this.bridgeStart = undefined;
    });
    await this.bridgeStart;
  }

  private async startBridgeServerNow(): Promise<void> {
    let socketPath: string;
    if (process.platform === "win32") {
      socketPath = `\\\\.\\pipe\\pwragent-mcp-${randomBytes(8).toString("hex")}`;
    } else {
      const directory = await mkdtemp(join(tmpdir(), "pwa-mcp-"));
      await chmod(directory, 0o700).catch(() => undefined);
      this.bridgeSocketDirectory = directory;
      socketPath = join(directory, "bridge.sock");
    }
    const server = createServer((socket) => this.handleBridgeSocket(socket));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    if (process.platform !== "win32") {
      await chmod(socketPath, 0o600).catch(() => undefined);
    }
    this.bridgeServer = server;
    this.bridgeSocketPath = socketPath;
    if (this.leaseHeld && this.leaseManager && this.brokerToken) {
      try {
        this.brokerDiscovery.publish({
          version: 1,
          ownerInstanceId: this.leaseManager.id,
          socketPath,
          brokerToken: this.brokerToken,
          publishedAt: Date.now(),
        });
      } catch (error) {
        this.bridgeServer = undefined;
        this.bridgeSocketPath = undefined;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const directory = this.bridgeSocketDirectory;
        this.bridgeSocketDirectory = undefined;
        if (directory) {
          await rm(directory, { recursive: true, force: true })
            .catch(() => undefined);
        }
        throw error;
      }
    }
    connectionLog.info("MCP connection bridge listening", { socketPath });
  }

  private handleBridgeSocket(socket: Socket): void {
    // In-flight RPCs are bounded at 32 sockets. Accepted attachments move
    // out of this count and into their own pool.
    if (this.closePromise || this.activeRpcSockets >= MAX_RPC_CONNECTIONS) {
      socket.destroy();
      return;
    }
    this.activeRpcSockets += 1;
    this.rpcSockets.add(socket);
    socket.once("close", () => {
      if (this.rpcSockets.delete(socket)) this.activeRpcSockets -= 1;
    });
    socket.setEncoding("utf8");
    socket.setTimeout(MCP_CONNECTION_TOOL_TIMEOUT_MS, () => socket.destroy());
    const lines = new DelimitedTextReader("\n", MAX_RPC_LINE_BYTES - 1);
    // One request per socket. Lines after it are answers to the upstream
    // server's forms, and only a request that opted in listens for them.
    let followUp: ((line: string) => void) | undefined;
    const ignoreLine: (line: string) => void = () => undefined;
    let refused = false;
    // Nothing thrown here may escape: a throw from a socket listener is an
    // uncaught exception in the main process.
    socket.on("data", (chunk: string) => {
      if (refused) return;
      for (const line of lines.push(chunk)) {
        if (line === null) {
          // Discard further input while the refusal drains so the peer's FIN
          // can reach the close handler. Traffic cannot extend this deadline.
          refused = true;
          const deadline = setTimeout(() => socket.destroy(), MCP_CONNECTION_TOOL_TIMEOUT_MS);
          deadline.unref();
          socket.once("close", () => clearTimeout(deadline));
          this.respond(socket, { ok: false, error: "request too large" });
          return;
        }
        if (followUp) {
          try {
            followUp(line);
          } catch (error) {
            connectionLog.warn("MCP bridge follow-up line failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
          continue;
        }
        followUp = ignoreLine;
        this.handleBridgeLine(socket, line, (handler) => { followUp = handler; }).catch((error: unknown) => {
          connectionLog.warn("MCP bridge request failed", {
            error: error instanceof Error ? error.message : String(error),
          });
          this.respond(socket, { ok: false, error: "request failed" });
        });
      }
    });
    socket.on("error", () => socket.destroy());
  }

  private async handleBridgeLine(
    socket: Socket,
    line: string,
    listen: (handler: (line: string) => void) => void,
  ): Promise<void> {
    let request: BridgeRequest;
    try {
      request = JSON.parse(line) as BridgeRequest;
    } catch {
      this.respond(socket, { ok: false, error: "malformed request" });
      return;
    }
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      this.respond(socket, { ok: false, error: "malformed request" });
      return;
    }
    if (typeof request.brokerToken === "string") {
      if (!secureTokenEqual(request.brokerToken, this.brokerToken)) {
        this.respond(socket, { ok: false, error: "unauthorized" });
        return;
      }
      try {
        const result = await this.dispatchBrokerOperation(
          request.op,
          request.params,
        );
        this.respond(socket, { ok: true, result });
      } catch (error) {
        this.respond(socket, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }
    if (typeof request.token !== "string") {
      this.respond(socket, { ok: false, error: "unauthorized" });
      return;
    }
    const grant = this.grants.get(request.token);
    if (!grant) {
      this.respond(socket, { ok: false, error: "unauthorized" });
      return;
    }
    if (request.op === "attach") {
      this.attachBridge(request.token, grant, socket);
      return;
    }
    const abortController = new AbortController();
    socket.once("close", () => abortController.abort());
    // Set up before the first await, so an answer cannot arrive unheard.
    const forms = request.elicitation === ELICITATION_WIRE_OPT_IN
      ? new ElicitationWireChannel((wireLine) => {
        if (socket.destroyed || socket.writableEnded) return false;
        socket.write(`${JSON.stringify(wireLine)}\n`);
        return true;
      })
      : undefined;
    if (forms) {
      listen((answer) => forms.receive(answer));
      socket.once("close", () => forms.close());
    }
    const onProgress = request.progress === PROGRESS_WIRE_OPT_IN
      ? (report: Progress): void => {
        const progress = bridgeProgress(report);
        if (!progress || socket.destroyed || socket.writableEnded) return;
        socket.write(`${JSON.stringify({ progress })}\n`);
      }
      : undefined;
    try {
      const result = await this.dispatchBridgeOperation(
        request.token,
        grant,
        request.op,
        request.params,
        abortController.signal,
        typeof request.deadlineAt === "number" && Number.isFinite(request.deadlineAt) ? request.deadlineAt : undefined,
        typeof request.discoveryId === "string" && /^[a-f0-9-]{36}$/.test(request.discoveryId) ? request.discoveryId : undefined,
        forms?.route,
        onProgress,
        Boolean(forms) && request.urlElicitation === URL_ELICITATION_WIRE_OPT_IN,
      );
      forms?.close();
      this.respond(socket, { ok: true, result });
    } catch (error) {
      forms?.close();
      // Deliberately no session teardown here. One token is shared by every
      // in-flight request from the bridge child, so closing on any failure
      // would take a cancelled call, a 429, or a `-32602` and turn it into
      // `Connection closed` for each of its siblings. A session that really
      // is gone removes itself through `client.onclose`.
      const message = error instanceof Error ? error.message : String(error);
      connectionLog.warn("proxied MCP operation failed", {
        connectionId: grant.connectionId,
        errorName: error instanceof Error ? error.name : "Error",
        operation: request.op,
        ...(isMcpDiscoveryError(error) ? { diagnostic: error.data } : {}),
      });
      this.respond(socket, {
        ok: false,
        error: message,
        ...(error instanceof McpToolReauthorized ? { reauthorizedRevision: error.revision } : {}),
        ...(isStaleGatewayTool(error) ? { staleTool: true } : {}),
        ...(isMcpError(error) ? { code: error.code, data: error.data } : {}),
      });
    }
  }

  /**
   * Hold a bridge child's attach socket open for its lifetime.
   *
   * When the last socket for a grant closes, the agent that started the
   * bridge has exited or dropped its MCP servers. A local command started
   * for that grant is stopped then, rather than running until PwrAgent quits.
   * The grant itself survives: the agent may start the bridge again for the
   * same thread, and the next request starts a fresh process.
   */
  private attachBridge(token: string, grant: BridgeGrant, socket: Socket): void {
    if (this.bridgeAttachmentCount >= MAX_BRIDGE_ATTACHMENTS) {
      this.respond(socket, { ok: false, error: "too many attached bridges" });
      return;
    }
    if (this.rpcSockets.delete(socket)) this.activeRpcSockets -= 1;
    socket.setTimeout(0);
    let sockets = this.bridgeAttachments.get(token);
    if (!sockets) {
      sockets = new Set();
      this.bridgeAttachments.set(token, sockets);
    }
    sockets.add(socket);
    this.bridgeAttachmentCount += 1;
    const detach = (): void => {
      const current = this.bridgeAttachments.get(token);
      if (!current?.delete(socket)) return;
      this.bridgeAttachmentCount -= 1;
      if (current.size > 0) return;
      this.bridgeAttachments.delete(token);
      const connection = this.registry.get(grant.connectionId);
      if (connection && runsLocalProcess(connection)) {
        void this.closeUpstreamSession(token, false);
      }
    };
    socket.once("close", detach);
    if (!socket.destroyed) socket.write(`${JSON.stringify({ ok: true, result: true })}\n`);
  }

  private async dispatchBrokerOperation(
    operation: unknown,
    params: unknown,
  ): Promise<unknown> {
    const values = params && typeof params === "object"
      ? params as Record<string, unknown>
      : {};
    if (operation === "broker/list") {
      return await this.listConnections({
        cachedLocalStatus: values.cachedLocalStatus === true,
      });
    }
    if (operation === "broker/pwrsnap-status") {
      return await this.readStatus();
    }
    if (operation === "broker/pwrsnap-connect") {
      return await this.connect();
    }
    if (operation === "broker/create") {
      if (
        typeof values.displayName !== "string"
        || (typeof values.serverUrl !== "string" && values.stdio === undefined && values.github === undefined)
      ) {
        throw new Error("Invalid MCP connection create request.");
      }
      return await this.createConnection({
        displayName: values.displayName,
        ...(typeof values.serverUrl === "string" ? { serverUrl: values.serverUrl } : {}),
        ...(values.authMode === "oauth" || values.authMode === "none" ? { authMode: values.authMode } : {}),
        ...(Array.isArray(values.headers) ? { headers: values.headers as McpHttpHeaderInput[] } : {}),
        ...(values.oauthClient && typeof values.oauthClient === "object"
          ? { oauthClient: values.oauthClient as McpOAuthClientInput }
          : {}),
        ...(values.ipcBearerToken !== undefined ? { ipcBearerToken: values.ipcBearerToken as string } : {}),
        // Validated field by field in prepareStdioLaunch.
        ...(values.stdio !== undefined ? { stdio: values.stdio as McpStdioLaunchInput } : {}),
        // Validated field by field in prepareGithubSettings.
        ...(values.github !== undefined ? { github: values.github as GithubMcpSettingsInput } : {}),
        ...(typeof values.selectForNewThreads === "boolean"
          ? { selectForNewThreads: values.selectForNewThreads }
          : {}),
      });
    }
    if (operation === "broker/ipc-bearer-token-state") {
      if (typeof values.connectionId !== "string") {
        throw new Error("Invalid MCP connection bearer token state request.");
      }
      return await this.readIpcBearerTokenState({ connectionId: values.connectionId });
    }
    if (operation === "broker/github-inspect") {
      return await this.inspectGithubSetup({
        ...(typeof values.host === "string" ? { host: values.host } : {}),
        ...(typeof values.command === "string" ? { command: values.command } : {}),
        ...(values.discoverOnly === true ? { discoverOnly: true } : {}),
        ...(values.refreshDiscovery === true ? { refreshDiscovery: true } : {}),
      });
    }
    if (operation === "broker/github-test") {
      return await this.testGithubConnection({
        github: values.github as GithubMcpSettingsInput,
        ...(typeof values.connectionId === "string" ? { connectionId: values.connectionId } : {}),
      });
    }
    if (operation === "broker/test-stdio") {
      return await this.testStdioConnection({
        stdio: values.stdio as McpStdioLaunchInput,
        ...(typeof values.connectionId === "string" ? { connectionId: values.connectionId } : {}),
      });
    }
    if (operation === "broker/boat-gateway-denied") {
      if (typeof values.scopeKey !== "string" || !values.scopeKey.startsWith('["gateway",')
        || typeof values.observedAt !== "string" || !/^\d{1,20}$/.test(values.observedAt)) {
        throw new Error("Invalid Boat gateway observation.");
      }
      this.boatGatewayDenial(values.scopeKey, BigInt(values.observedAt))?.();
      return true;
    }
    if (operation === "broker/thread-session-states" || operation === "broker/reconnect-thread") {
      if (typeof values.threadId !== "string" || !values.threadId || typeof values.backend !== "string"
        || !(values.backend === "codex" || values.backend === "claude" || isAcpBackendId(values.backend))) {
        throw new Error("Invalid MCP thread session request.");
      }
      if (operation === "broker/thread-session-states") return await this.readThreadSessionStates(values.threadId, values.backend as AppServerBackendKind);
      if (typeof values.connectionId !== "string") throw new Error("Invalid MCP reconnect request.");
      await this.reconnectThreadConnection(values.connectionId, values.threadId, values.backend as AppServerBackendKind);
      return true;
    }
    if (operation === "broker/thread-roots") {
      if (typeof values.backend !== "string" || !values.backend
        || typeof values.threadId !== "string" || !values.threadId) {
        throw new Error("Invalid MCP roots update.");
      }
      this.storeThreadRoots(
        buildThreadIdentityKey(values.backend as AppServerBackendKind, values.threadId),
        readRelayedRoots(values.roots),
      );
      return true;
    }
    if (operation === "broker/read-pwrsnap-media") {
      if (typeof values.threadId !== "string" || typeof values.uri !== "string") {
        throw new Error("Invalid PwrSnap media read request.");
      }
      return await this.readPwrSnapMediaResource({
        ...(typeof values.backend === "string" ? { backend: values.backend as AppServerBackendKind } : {}),
        threadId: values.threadId,
        uri: values.uri,
      });
    }
    if (operation === "broker/close-thread-sessions") {
      if (
        typeof values.threadId !== "string"
        || (values.backend !== undefined && (typeof values.backend !== "string" || !isAppServerBackendKind(values.backend)))
        || !Array.isArray(values.connectionIds)
        || values.connectionIds.some((id) => typeof id !== "string")
      ) {
        throw new Error("Invalid MCP thread session release request.");
      }
      await this.closeThreadSessions(values.threadId, values.connectionIds as string[], values.backend);
      return true;
    }
    if (operation === "broker/update") {
      if (typeof values.connectionId !== "string") {
        throw new Error("Invalid MCP connection update request.");
      }
      return await this.updateConnection({
        connectionId: values.connectionId,
        ...(typeof values.displayName === "string"
          ? { displayName: values.displayName }
          : {}),
        ...(typeof values.serverUrl === "string"
          ? { serverUrl: values.serverUrl }
          : {}),
        ...(values.authMode === "oauth" || values.authMode === "none" ? { authMode: values.authMode } : {}),
        ...(Array.isArray(values.headers) ? { headers: values.headers as McpHttpHeaderInput[] } : {}),
        ...(values.oauthClient === null
          ? { oauthClient: null }
          : values.oauthClient && typeof values.oauthClient === "object"
            ? { oauthClient: values.oauthClient as McpOAuthClientInput }
            : {}),
        ...(typeof values.autoReauthorize === "boolean" ? { autoReauthorize: values.autoReauthorize } : {}),
        ...(values.ipcBearerToken !== undefined ? { ipcBearerToken: values.ipcBearerToken as string } : {}),
        ...(values.stdio !== undefined ? { stdio: values.stdio as McpStdioLaunchInput } : {}),
        ...(values.github !== undefined ? { github: values.github as GithubMcpSettingsInput } : {}),
      });
    }
    if (operation === "broker/probe") {
      if (typeof values.serverUrl !== "string") {
        throw new Error("Invalid MCP connection probe request.");
      }
      return await this.probeConnection({
        serverUrl: values.serverUrl,
        ...(Array.isArray(values.headers) ? { headers: values.headers as McpHttpHeaderInput[] } : {}),
        ...(typeof values.connectionId === "string" ? { connectionId: values.connectionId } : {}),
      });
    }
    if (operation === "broker/resolve-icons") {
      return await this.resolveConnectionIcons(
        Array.isArray(values.connectionIds)
          ? { connectionIds: values.connectionIds.filter((id): id is string => typeof id === "string") }
          : {},
      );
    }
    if (operation === "broker/set-select-for-new-threads") {
      if (
        typeof values.connectionId !== "string"
        || typeof values.selectForNewThreads !== "boolean"
      ) {
        throw new Error("Invalid MCP connection new-thread default request.");
      }
      return await this.setConnectionSelectForNewThreads(
        values.connectionId,
        values.selectForNewThreads,
      );
    }
    if (operation === "broker/connect-boat") {
      if (typeof values.apiKey !== "string") throw new Error("Invalid Boat connect request.");
      return await this.connectBoat(values.apiKey);
    }
    if (operation === "broker/set-boat-sandbox-policy") {
      if (!values.policy || typeof values.policy !== "object" || Array.isArray(values.policy)) {
        throw new Error("Invalid Boat sandbox policy request.");
      }
      return await this.setBoatSandboxPolicy(values.policy as Partial<BoatSandboxPolicy>);
    }
    if (operation === "broker/boat-sign-in") {
      if (!isBoatSignInMethod(values.method)) throw new Error("Invalid Boat sign-in request.");
      return await this.startBoatSignIn(values.method);
    }
    if (operation === "broker/boat-sign-in-cancel") return await this.cancelBoatSignIn();
    if (operation === "broker/boat-sign-in-open") return await this.openBoatSignInPage();
    if (operation === "broker/boat-thread-sandboxes" || operation === "broker/boat-thread-sandbox-change") {
      if (typeof values.threadId !== "string" || typeof values.backend !== "string") {
        throw new Error("Invalid Boat thread sandbox request.");
      }
      const thread = { backend: values.backend, threadId: values.threadId };
      if (operation === "broker/boat-thread-sandboxes") return await this.listThreadBoatSandboxes(thread);
      if (
        typeof values.sandboxId !== "string"
        || !isBoatThreadSandboxAction(values.action)
        || (values.action === "close_forward" && !isBoatSandboxPort(values.port))
      ) {
        throw new Error("Invalid Boat thread sandbox request.");
      }
      return await this.changeThreadBoatSandbox({
        ...thread,
        sandboxId: values.sandboxId,
        action: values.action,
        ...(values.action === "close_forward" ? { port: values.port as number } : {}),
      });
    }
    if (operation === "broker/set-boat-cleanup-on-pr-close") {
      if (typeof values.enabled !== "boolean") throw new Error("Invalid Boat cleanup on PR close request.");
      return await this.setBoatCleanupOnPrClose(values.enabled);
    }
    if (operation === "broker/set-linear-paste-images") {
      if (typeof values.enabled !== "boolean") {
        throw new Error("Invalid Linear paste images request.");
      }
      await this.setLinearPasteImages(values.enabled);
      return null;
    }
    if (operation === "broker/set-tool-approval") {
      if (
        typeof values.connectionId !== "string"
        || !isMcpConnectionToolApproval(values.toolApproval)
      ) {
        throw new Error("Invalid MCP connection tool approval request.");
      }
      return await this.setConnectionToolApproval(
        values.connectionId,
        values.toolApproval,
      );
    }
    if (operation === "broker/set-project-tool-approval") {
      if (
        typeof values.connectionId !== "string"
        || typeof values.repository !== "string"
        || (values.toolApproval !== null && !isMcpConnectionToolApproval(values.toolApproval))
      ) {
        throw new Error("Invalid MCP connection project tool approval request.");
      }
      return await this.setConnectionProjectToolApproval(
        values.connectionId,
        values.repository,
        values.toolApproval,
      );
    }
    if (operation === "broker/list-tools") {
      if (typeof values.connectionId !== "string") {
        throw new Error("Invalid MCP connection tool list request.");
      }
      return await this.listConnectionTools({
        connectionId: values.connectionId,
        ...(values.refresh === true ? { refresh: true } : {}),
        ...(values.readAccess === true ? { readAccess: true } : {}),
        ...(values.scriptCatalogOnly === true ? { scriptCatalogOnly: true } : {}),
      });
    }
    if (operation === "broker/set-enabled") {
      if (
        typeof values.connectionId !== "string"
        || typeof values.enabled !== "boolean"
      ) {
        throw new Error("Invalid MCP connection availability request.");
      }
      return await this.setConnectionEnabled(
        values.connectionId,
        values.enabled,
      );
    }
    if (
      operation === "broker/authorize"
      || operation === "broker/cancel-authorize"
      || operation === "broker/disconnect"
      || operation === "broker/remove"
    ) {
      if (typeof values.connectionId !== "string") {
        throw new Error("Invalid MCP connection request.");
      }
      if (operation === "broker/authorize") {
        return await this.authorizeConnection(
          values.connectionId,
          values.openBrowser === false ? { openBrowser: false } : {},
        );
      }
      // The attempt being abandoned lives in the owner broker's process, which
      // is where this already runs -- the same place the callback listener it
      // has to close was opened.
      if (operation === "broker/cancel-authorize") {
        return await this.cancelAuthorization(values.connectionId);
      }
      if (operation === "broker/disconnect") {
        return await this.disconnectConnection(values.connectionId);
      }
      return await this.removeConnection(values.connectionId);
    }
    if (operation === "broker/submit-authorize-callback") {
      if (typeof values.connectionId !== "string" || typeof values.callbackUrl !== "string") {
        throw new Error("Invalid MCP authorization callback request.");
      }
      return await this.submitAuthorizationCallback({
        connectionId: values.connectionId,
        callbackUrl: values.callbackUrl,
      });
    }
    if (operation === "broker/register") {
      if (typeof values.connectionId !== "string") {
        throw new Error("Invalid MCP bridge registration request.");
      }
      const connection = this.requireAvailableConnection(values.connectionId);
      const status = await this.connectionStatus(connection);
      assertConnectionReadyForBridge(connection, status);
      const threadId = typeof values.threadId === "string"
        ? values.threadId
        : undefined;
      const isolated = values.isolated === true;
      const backend = typeof values.backend === "string" && values.backend
        ? values.backend as AppServerBackendKind
        : undefined;
      const existing = threadId && !isolated ? this.findRegistration(connection.id, threadId, backend, true) : undefined;
      if (existing) return { token: existing.token };
      const token = randomBytes(32).toString("base64url");
      this.grants.set(token, {
        connectionId: connection.id,
        ...(values.pendingSelection === true && !threadId && backend ? { pendingSelection: true } : {}),
        ...(threadId ? { threadId } : {}),
        ...(backend ? { backend } : {}),
      });
      if (threadId && !isolated && this.bridgeSocketPath) {
        this.threadRegistrations.set(bridgeKey(connection.id, threadId, backend), {
          server: this.buildBridgeServer(
            connection.id,
            token,
            this.bridgeSocketPath,
          ),
          token,
        });
        this.noteBoatExecution(token);
      }
      return { token };
    }
    if (operation === "broker/bind") {
      if (
        typeof values.token !== "string"
        || typeof values.threadId !== "string"
      ) {
        throw new Error("Invalid MCP bridge bind request.");
      }
      const grant = this.grants.get(values.token);
      if (!grant) throw new Error("The MCP bridge grant is no longer active.");
      this.bindRegistration(values.token, grant, values.threadId, values.automation, this.bridgeSocketPath
        ? this.buildBridgeServer(grant.connectionId, values.token, this.bridgeSocketPath)
        : undefined);
      return true;
    }
    if (operation === "broker/revoke") {
      if (typeof values.token !== "string") {
        throw new Error("Invalid MCP bridge revoke request.");
      }
      const connectionId = this.removeGrant(values.token);
      await this.closeUpstreamSession(values.token, true, connectionId);
      return true;
    }
    throw new Error("Unsupported MCP owner broker operation.");
  }

  private gatewaySelectionScope(grant: BridgeGrant): {
    backend: AppServerBackendKind; threadId: string;
    delegation?: { selectionOwner: { backend: AppServerBackendKind; threadId: string }; connectionIds: string[]; grantedConnectionIds?: string[]; readOnly: true };
  } {
    let scope: unknown;
    try { scope = JSON.parse(grant.threadId ?? ""); } catch { /* fail closed below */ }
    const backend = (value: unknown): value is AppServerBackendKind => value === "codex" || value === "claude" || (typeof value === "string" && isAcpBackendId(value));
    const ids = (value: unknown): value is string[] => Array.isArray(value) && value.length <= 64 && value.every((id) => typeof id === "string" && id.length > 0);
    if (!Array.isArray(scope) || (scope.length !== 3 && scope.length !== 4) || scope[0] !== "gateway"
      || !backend(scope[1]) || typeof scope[2] !== "string" || !scope[2]) {
      throw new Error("This bridge is not bound to a gateway thread.");
    }
    if (scope.length === 3) return { backend: scope[1], threadId: scope[2] };
    // This scope is registered through the authenticated owner control plane.
    // MCP tool arguments and bridge invocations cannot supply or replace it.
    const delegated = scope[3];
    if (!delegated || typeof delegated !== "object" || delegated.readOnly !== true
      || !delegated.selectionOwner || !backend(delegated.selectionOwner.backend)
      || typeof delegated.selectionOwner.threadId !== "string" || !delegated.selectionOwner.threadId
      || !ids(delegated.connectionIds)
      || (delegated.grantedConnectionIds !== undefined && !ids(delegated.grantedConnectionIds))) {
      throw new Error("Invalid delegated MCP gateway selection.");
    }
    return { backend: scope[1], threadId: scope[2], delegation: delegated };
  }

  private async requireGatewaySelection(grant: BridgeGrant): Promise<void> {
    const scope = this.gatewaySelectionScope(grant);
    const delegation = scope.delegation;
    const check = grant.connectionId === BOAT_MCP_CONNECTION_ID ? this.beginBoatSelectionCheck(grant) : undefined;
    const selected = await this.readGatewaySelection(delegation?.selectionOwner ?? scope);
    const denied = (delegation !== undefined && !delegation.connectionIds.includes(grant.connectionId))
      || (!selected.includes(grant.connectionId) && !delegation?.grantedConnectionIds?.includes(grant.connectionId));
    if (check) check.denied = denied;
    if (denied) throw new Error("This connection is no longer selected for the calling thread.");
  }

  private async requireGatewaySelectionForToken(token: string, grant: BridgeGrant, client?: Client): Promise<void> {
    try {
      await this.requireGatewaySelection(grant);
    } catch (error) {
      this.evictGatewayCatalogForToken(token, grant.connectionId, client);
      throw error;
    }
  }

  private async fetchGatewayToolList(
    grant: BridgeGrant,
    connection: McpConnectionRecord,
    client: Client,
    generation: number,
    sessionKey: string,
    consentEpoch: string | undefined,
    scriptIdentity: string,
    signal: AbortSignal,
    setPage: (page: number) => void,
  ): Promise<GatewayCatalogPayload> {
    const readDiscovery = new McpDiscovery(
      connection.id,
      Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS,
      signal,
      { threadId: grant.threadId, operation: "gateway/tools/list" },
    );
    try {
      return await mcpRequestSignalContext.run(signal, async () => {
        const tools: McpGatewayTool[] = [];
        const names = new Set<string>();
        let expiresAt: number | undefined;
        let cursor: string | undefined;
        let bytes = 0;
        for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
          setPage(page + 1);
          const result = await readDiscovery.phase("tools/list", async () => await listUpstreamTools(
            client, cursor !== undefined ? { cursor } : undefined, { signal: readDiscovery.signal, timeout: readDiscovery.remaining() },
          ), page + 1);
          // A page can expire before we have finished reading the catalog.
          if (typeof result.ttlMs === "number") {
            expiresAt = Math.min(expiresAt ?? Infinity, Date.now() + Math.max(0, result.ttlMs));
          }
          for (const definition of result.tools) {
            bytes += Buffer.byteLength(JSON.stringify(definition));
            if (bytes > 2 * 1024 * 1024 || tools.length >= 2_000) {
              throw new Error("The MCP catalog exceeds the discovery size limit.");
            }
            if (names.has(definition.name)) throw new Error("The MCP server returned duplicate tool names.");
            names.add(definition.name);
            tools.push({
              connectionId: connection.id,
              serverName: connection.displayName,
              toolName: definition.name,
              schemaRevision: gatewayToolRevision(sessionKey, generation, definition),
              scriptSchemaRevision: "script-v1:" + gatewayToolRevision(scriptIdentity, 0, definition),
              consentRevision: gatewayToolRevision(JSON.stringify([this.consentEpoch, connection.id, consentEpoch]), generation, definition),
              definition,
            });
          }
          cursor = result.nextCursor;
          if (cursor === undefined) break;
          if (page === MAX_TOOL_LIST_PAGES - 1) {
            throw new Error("The MCP catalog could not be completely paged.");
          }
        }
        return { tools, names: [...names], expiresAt, credentialGeneration: readDiscovery.catalogCredentialGeneration };
      });
    } catch (error) {
      if (isGatewayCatalogInvalidatedError(signal.reason)) {
        throw new Error("The MCP connection changed during discovery. Search again.");
      }
      throw error;
    } finally {
      readDiscovery.close();
    }
  }

  private async readGatewayCatalog(
    token: string,
    grant: BridgeGrant,
    client: Client,
    discovery: McpDiscovery,
    /** A search asks for the server's skills. A call's revalidation does not. */
    skills?: { signal: AbortSignal | undefined; contextOnToolListError: boolean },
  ): Promise<McpGatewayCatalog> {
    const connection = this.requireAvailableConnection(grant.connectionId);
    const generation = this.toolInventoryGenerations.get(connection.id) ?? 0;
    const scope = this.gatewaySelectionScope(grant);
    const owner = scope.delegation?.selectionOwner ?? scope;
    const consentKey = JSON.stringify([connection.id, owner.backend, owner.threadId]);
    const consentEpoch = this.threadConsentEpochs.get(consentKey);
    // Pin the configured target. Selection, approval and session changes
    // are checked live and don't change which tool the author reviewed.
    const scriptIdentity = scriptConnectionIdentity(connection);
    const sessionKey = JSON.stringify([token, this.sessionRevisionKey(token, connection.id, client)]);
    const upstream = client.transport instanceof McpInitializationTransport ? client.transport.inner : client.transport;
    const modern = upstream instanceof McpModernTransport ? upstream : undefined;
    let listed: GatewayCatalogPayload | undefined;
    const matchesCurrentState = (catalog = listed): boolean => {
      const current = this.registry.get(connection.id);
      return Boolean(current?.enabled)
        && (catalog?.credentialGeneration === undefined || catalog.credentialGeneration === modern?.credentialGeneration)
        && this.gatewayEnabled()
        && this.grants.get(token) === grant
        && generation === (this.toolInventoryGenerations.get(connection.id) ?? 0)
        && this.isCurrentUpstream(token, client)
        && current!.displayName === connection.displayName
        && scriptConnectionIdentity(current!) === scriptIdentity
        && JSON.stringify([token, this.sessionRevisionKey(token, connection.id, client)]) === sessionKey
        && this.threadConsentEpochs.get(consentKey) === consentEpoch;
    };
    const tools: McpGatewayTool[] = [];
    let toolNames: readonly string[] = [];
    const capabilities = client.getServerCapabilities?.();
    const contextMethods = mcpContextMethods(capabilities);
    const listsTools = serverListsTools(capabilities);
    const listChanged = capabilities?.tools?.listChanged === true;
    let fromCache = false;
    let toolListError: string | undefined;
    try {
      if (listsTools) {
        if (discovery.signal.aborted || Date.now() >= discovery.deadlineAt) {
          await discovery.phase("tools/list", async () => { discovery.remaining(); }, 1);
        }
        const result = await this.gatewayCatalogCache.read(
          client,
          token,
          {
            generation,
            credentialGeneration: modern?.credentialGeneration,
            sessionKey,
            consentEpoch,
            displayName: connection.displayName,
            scriptIdentity,
            listChanged,
          },
          {
            ttlMs: MCP_GATEWAY_CATALOG_TTL_MS,
            fetch: async (readSignal, setPage) => await this.fetchGatewayToolList(
              grant,
              connection,
              client,
              generation,
              sessionKey,
              consentEpoch,
              scriptIdentity,
              readSignal,
              setPage,
            ),
            canStore: matchesCurrentState,
            wait: async (promise, getPage) => {
              try {
                const entry = await waitForMcp(promise, discovery.signal);
                discovery.remaining();
                return entry;
              } catch (error) {
                if (!discovery.signal.aborted) throw error;
                return await discovery.phase(
                  "tools/list",
                  async () => { throw error; },
                  getPage,
                );
              }
            },
          },
        );
        fromCache = result.cached;
        listed = result.entry;
        tools.push(...result.entry.tools);
        toolNames = result.entry.names;
      }
    } catch (error) {
      if (!skills?.contextOnToolListError || !usesManagedAcpConnectionGateway(scope.backend) || scope.delegation || !contextMethods.length
        || (connection.autoReauthorize && this.coordinators.get(connection.id)?.state === "reauthorization_required")) {
        throw error;
      }
      skills.signal?.throwIfAborted();
      this.recordDiscoveryFailure(connection.id, error);
      toolListError = error instanceof Error ? error.message : String(error);
      tools.length = 0;
    }
    // A gateway thread never sees a third-party server's instructions, so
    // the skills index they would have carried reaches it as data instead.
    // Read once per search, never stored. Only for a server whose resources
    // the thread can read, since every skill file is one. A session whose
    // read just failed is skipped for a while, so a stalled skills/list does
    // not hold up every search.
    const failedAt = this.skillsSearchFailures.get(client);
    const serverSkills = toolListError === undefined && skills && offersMcpSkills(capabilities) && capabilities?.resources
      && (failedAt === undefined || Date.now() - failedAt >= MCP_SKILLS_SEARCH_RETRY_MS)
      ? listedMcpSkills(await this.listSkillsForIndex(grant, client, discovery, skills.signal, () => {
        this.skillsSearchFailures.set(client, Date.now());
      }))
      : undefined;
    await this.requireGatewaySelectionForToken(token, grant, client);
    // A list may have spent the discovery budget. The caller's RPC grace
    // period can still carry capabilities already negotiated at initialize.
    if (toolListError === undefined) discovery.remaining();
    else skills?.signal?.throwIfAborted();
    this.requireAvailableConnection(grant.connectionId);
    if (!matchesCurrentState()) {
      this.evictGatewayCatalogForToken(token, connection.id, client);
      throw new Error("The MCP connection changed during discovery. Search again.");
    }
    if (toolListError === undefined && !fromCache) this.recordDiscoverySuccess(connection.id, [...toolNames]);
    const serverIdentity = {
      serverInfo: client.getServerVersion?.(), metadata: this.initializations.get(client)?._meta,
    };
    // An owner that predates the envelope put identity here, and a caller
    // that asked for no skills still reads it from the first tool.
    if (tools[0]) tools[0] = { ...tools[0], serverIdentity };
    // Boat's instructions tell the agent to stop each sandbox when done;
    // dropping them leaves nothing telling it a forgotten machine keeps
    // billing. Only the built-in Boat connection's: a third-party server's
    // instructions would be untrusted text the agent is told to follow.
    const instructions = connection.kind === "boat"
      ? client.getInstructions?.()?.trim()
      : undefined;
    if (instructions && tools[0]) {
      tools[0] = { ...tools[0], serverInstructions: instructions.slice(0, MAX_SERVER_INSTRUCTIONS_CHARS) };
    }
    return {
      tools,
      serverName: connection.displayName,
      serverIdentity,
      ...(modern?.eventDiscovery ? { eventDiscovery: modern.eventDiscovery } : {}),
      contextMethods,
      ...(toolListError !== undefined ? { toolListError } : {}),
      ...(serverSkills && serverSkills.skills.length > 0 ? { serverSkills } : {}),
    };
  }

  /** When each upstream session's last search-time skills/list failed. */
  private readonly skillsSearchFailures = new WeakMap<Client, number>();

  /** Connections whose unrelayed capabilities were already logged, by list. */
  private readonly loggedUnrelayedCapabilities = new Map<string, string>();

  /**
   * Name, once per connection and list, what a server advertised that its
   * threads will not see. A capability the bridge drops fails silently
   * otherwise; this line is how the next one gets noticed.
   */
  private logUnrelayedCapabilities(grant: BridgeGrant, capabilities: Record<string, unknown> | undefined): void {
    const unrelayed = unrelayedMcpCapabilities(capabilities);
    const key = unrelayed.join(",");
    if (unrelayed.length === 0 || this.loggedUnrelayedCapabilities.get(grant.connectionId) === key) return;
    this.loggedUnrelayedCapabilities.set(grant.connectionId, key);
    connectionLog.warn("MCP server advertises capabilities threads will not see", {
      connectionId: grant.connectionId,
      unrelayed,
    });
  }

  /**
   * A server's skills, for the index a host without the skills extension
   * reads as instructions. Reads a few pages within its own short budget,
   * which never takes more than half of what the bridge's startup has left.
   * A failure or a stall leaves out what it could not read: the session still
   * opens, and `skills/list` stays available to a host that speaks it. Only
   * the caller's own cancel propagates.
   */
  private async listSkillsForIndex(
    grant: BridgeGrant,
    client: Client,
    discovery: McpDiscovery,
    signal: AbortSignal | undefined,
    /** Told when the read fails or stalls, not when the caller cancels. */
    onIncomplete?: () => void,
  ): Promise<{ skills: unknown[]; nextCursor?: string } | undefined> {
    const skills: unknown[] = [];
    let nextCursor: string | undefined;
    try {
      const budget = Math.min(MCP_SKILLS_INDEX_TIMEOUT_MS, Math.floor(discovery.remaining() / 2));
      const deadline = AbortSignal.any([discovery.signal, AbortSignal.timeout(Math.max(1, budget))]);
      const { ResultSchema } = await mcpTypes.load();
      for (let page = 0; page < MCP_SKILLS_INDEX_MAX_PAGES; page += 1) {
        const result = await client.request(
          { method: "skills/list", params: nextCursor !== undefined ? { cursor: nextCursor } : {} } as never,
          ResultSchema,
          { signal: deadline, timeout: Math.max(1, budget) },
        ) as { skills?: unknown; nextCursor?: unknown };
        if (Array.isArray(result.skills)) skills.push(...result.skills);
        nextCursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
        if (nextCursor === undefined) break;
      }
    } catch (error) {
      if (signal?.aborted) throw error;
      onIncomplete?.();
      connectionLog.warn("MCP skills index incomplete", {
        connectionId: grant.connectionId,
        skillsRead: skills.length,
        ...discoveryFailure(error, discovery.signal),
      });
      // What was read is still worth indexing; the rest is unknown.
      return skills.length > 0 ? { skills, nextCursor: nextCursor ?? "unread" } : undefined;
    }
    return { skills, ...(nextCursor !== undefined ? { nextCursor } : {}) };
  }

  private async recoverThreadSignIn(
    connection: McpConnectionRecord,
    stillSelected: () => Promise<boolean>,
    signal?: AbortSignal,
    elicit?: ElicitationRoute,
  ): Promise<void> {
    signal?.throwIfAborted();
    const coordinator = await this.ensureCoordinatorFor(connection);
    const assertAllowed = (): void => {
      const current = this.requireAvailableConnection(connection.id);
      if (this.closePromise || !current.autoReauthorize || current.serverUrl !== connection.serverUrl
        || this.coordinators.get(connection.id) !== coordinator) {
        throw new Error("Automatic sign-in is no longer enabled for this endpoint.");
      }
    };
    let signIn = this.browserSignIns.get(coordinator);
    if (!signIn) {
      signIn = new McpBrowserSignIn();
      this.browserSignIns.set(coordinator, signIn);
    }
    try {
      await signIn.recover(async (silentWindow, requireWaiter) => {
        if (this.pendingAuthorizations.has(connection.id)) throw new Error("Sign-in already in progress.");
        await this.authorizeRemote(connection, assertAllowed, silentWindow, requireWaiter);
      }, signal, stillSelected);
    } catch (error) {
      signal?.throwIfAborted();
      if (!elicit || !await stillSelected()) throw error;
      const response = await elicit({
        mode: "form",
        message: `Finish signing in to ${connection.displayName} in your browser or choose Authorize in Settings → Plugins & MCPs. Confirm when ready to retry.`,
        requestedSchema: { type: "object", properties: {} },
      }, signal ?? new AbortController().signal).catch(() => {
        signal?.throwIfAborted();
        throw error;
      });
      if ((response as { action?: unknown } | null)?.action !== "accept" || coordinator.state !== "ready") throw error;
    }
    assertAllowed();
    if (!await stillSelected()) throw new Error("This connection is no longer selected for the calling thread.");
  }

  private async dispatchBridgeOperation(
    token: string,
    grant: BridgeGrant,
    operation: unknown,
    params: unknown,
    signal?: AbortSignal,
    deadlineAt = Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS,
    parentDiscoveryId?: string,
    /** Where the upstream server's forms for this request go, if anywhere. */
    elicit?: ElicitationRoute,
    /** Where the upstream server's progress reports for a tool call go. */
    onProgress?: (progress: Progress) => void,
    /** `elicit` can also show the upstream server's links. */
    elicitUrl = false,
  ): Promise<unknown> {
    // Net callbacks can inherit the registration that created the server.
    // Only this RPC owns its fetch signal; discovery phases override it locally.
    const values = params && typeof params === "object" ? params as Record<string, unknown> : {};
    const withinCall = operation === "gateway/tools/call" || (operation === "gateway/tools/list" && values.preparingCall === true);
    let attemptedSignIn = false;
    let toolSent = false;
    let previousSession: { identity: string; generation: number } | undefined;
    // Recompute the old revision from the freshly listed definition. A tool
    // that changed shape, annotations, grant or session cannot match.
    const priorRevision = (tool: McpGatewayTool) => previousSession && attemptedSignIn
      ? gatewayToolRevision(previousSession.identity, previousSession.generation, tool.definition) : undefined;
    let eligibleConnection: McpConnectionRecord | undefined;
    let recoveredGeneration: number | undefined;
    const stillSelected = async (): Promise<boolean> => {
      if (this.grants.get(token) !== grant) return false;
      if (!grant.threadId) return grant.pendingSelection === true;
      if (grant.threadId.startsWith("[\"gateway\"")) {
        try { await this.requireGatewaySelection(grant); } catch { return false; }
      } else if (!grant.backend || !(await this.readGatewaySelection({ backend: grant.backend, threadId: grant.threadId })).includes(grant.connectionId)) {
        return false;
      }
      return this.grants.get(token) === grant;
    };
    const recover = async (connection: McpConnectionRecord): Promise<void> => {
      attemptedSignIn = true;
      await this.recoverThreadSignIn(connection, stillSelected, signal, elicit);
      recoveredGeneration = this.toolInventoryGenerations.get(connection.id) ?? 0;
      if (operation === "tools/call") throw new Error("Sign-in completed. Search the tools again and retry with the new authorization.");
      // Human sign-in uses the call's outer timeout. Its next catalog read
      // still gets only the ordinary bounded discovery window.
      if (withinCall) deadlineAt = Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS;
    };
    const dispatch = async (): Promise<unknown> => await mcpRequestSignalContext.run(signal ?? new AbortController().signal, async () => {
      const newDiscovery = () => new McpDiscovery(grant.connectionId, Math.min(deadlineAt, Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS), signal, {
        threadId: grant.threadId, operation: typeof operation === "string" ? operation : undefined, parentDiscoveryId,
      });
      let discovery = newDiscovery();
      let releaseRoute: (() => void) | undefined;
      let releaseSession: (() => void) | undefined;
      let readingContext = false;
      try {
        const contextRequest = operation === "gateway/context/read" ? parseMcpContextRequest(params) : undefined;
        if (contextRequest) {
          const scope = this.gatewaySelectionScope(grant);
          if (!usesManagedAcpConnectionGateway(scope.backend) || scope.delegation) {
            throw new Error("This thread cannot read managed MCP context through the gateway.");
          }
          await this.requireGatewaySelection(grant);
        }
        if (operation === "gateway/tools/list" || operation === "gateway/tools/call") {
          await this.requireGatewaySelectionForToken(token, grant);
          signal?.throwIfAborted();
        }
        const delegated = grant.threadId?.startsWith("[\"gateway\"") && this.gatewaySelectionScope(grant).delegation;
        if (delegated && operation !== "gateway/tools/list" && operation !== "gateway/tools/call") {
          throw new Error("Delegated MCP access requires the read-only gateway.");
        }
        const method = contextRequest?.method ?? operation;
        const wireParams = contextRequest?.params ?? params;
        const readUri = method === "resources/read" && wireParams && typeof wireParams === "object"
          && typeof (wireParams as { uri?: unknown }).uri === "string"
          ? (wireParams as { uri: string }).uri
          : undefined;
        const connection = this.requireAvailableConnection(grant.connectionId);
        const maySignIn = !delegated && (grant.threadId || grant.pendingSelection) && connection.authMode === "oauth" && connection.autoReauthorize
          && (operation === "tools/list" || operation === "tools/call" || operation === "describe"
            || operation === "gateway/tools/list" || operation === "gateway/tools/call");
        eligibleConnection = maySignIn ? connection : undefined;
        if (maySignIn && !attemptedSignIn) {
          const previousClient = this.upstreamSessions.get(token)?.client;
          if (previousClient) previousSession = {
            identity: JSON.stringify([token, this.sessionRevisionKey(token, connection.id, previousClient)]),
            generation: this.toolInventoryGenerations.get(connection.id) ?? 0,
          };
          const coordinator = await this.ensureCoordinatorFor(connection);
          if (!await coordinator.configured() || coordinator.state === "reauthorization_required" || coordinator.state === "connecting") {
            await recover(connection);
            if (withinCall) {
              discovery.close();
              discovery = newDiscovery();
            }
            discovery.remaining();
            if (this.grants.get(token) !== grant) throw new Error("This MCP connection is no longer selected.");
            if (grant.threadId?.startsWith("[\"gateway\"")) await this.requireGatewaySelection(grant);
          }
        }
        if (attemptedSignIn && recoveredGeneration !== (this.toolInventoryGenerations.get(connection.id) ?? 0)) {
          throw new Error("The connection changed after sign-in. Search again.");
        }
        const upstream = await this.ensureUpstreamClient(token, grant, discovery, {
          operation: method,
          delegated: Boolean(delegated),
          ...(readUri !== undefined ? { uri: readUri } : {}),
        });
        releaseSession = upstream.release;
        const client = upstream.client;
        // Every request on the session is counted, so a form is never handed
        // to one caller while another may be the one it is for. Only a tool
        // call from a caller that can show it gets a route. A Job Monitor's
        // read-only scope has no one to ask.
        const interactive = !delegated && (operation === "tools/call" || operation === "gateway/tools/call");
        releaseRoute = this.elicitationRoutes.track(
          token,
          client,
          signal ?? discovery.signal,
          interactive ? elicit : undefined,
          {
            url: interactive && elicitUrl,
            // Only a native host knows the link's id, so only it is told the
            // server's flow finished. `call_mcp_tool` has no card left to update.
            ...(operation === "tools/call"
              ? { onUrlOpened: (elicitationId: string) => this.rememberOpenedUrlElicitation(token, client, elicitationId) }
              : {}),
          },
        );
        if (contextRequest) {
          readingContext = true;
          return await this.readGatewayContext(token, grant, client, contextRequest, discovery);
        }
        const { ErrorCode, McpError } = await mcpTypes.load();
        switch (operation) {
          case "gateway/tools/list": {
            // Older callers expect a bare list, even if it is empty.
            const catalog = await this.readGatewayCatalog(
              token, grant, client, discovery,
              values.skills === true ? { signal, contextOnToolListError: values.contextOnToolListError === true } : undefined,
            );
            if (values.skills === true || values.eventDiscovery === true) return catalog;
            if (attemptedSignIn && previousSession) {
              return catalog.tools.map((tool) => ({ ...tool, priorSchemaRevision: priorRevision(tool) }));
            }
            return catalog.tools;
          }
          case "gateway/tools/call": {
            const { tools: catalog } = await this.readGatewayCatalog(token, grant, client, discovery);
            const tool = catalog.find((entry) => entry.toolName === values.toolName);
            if (!tool || values.connectionId !== grant.connectionId) {
              throw staleGatewayTool(new McpError(ErrorCode.InvalidParams, "The selected MCP tool is no longer available. Search again."));
            }
            if (tool.schemaRevision !== values.schemaRevision) {
              if (typeof values.schemaRevision === "string" && priorRevision(tool) === values.schemaRevision) {
                throw new McpToolReauthorized(tool.schemaRevision);
              }
              throw staleGatewayTool(new McpError(ErrorCode.InvalidParams, "The MCP tool schema or authorization changed. Search again before calling."));
            }
            if (!values.arguments || typeof values.arguments !== "object" || Array.isArray(values.arguments)) {
              throw new McpError(ErrorCode.InvalidParams, "Tool arguments must be an object.");
            }
            if (delegated && (tool.definition.annotations?.readOnlyHint !== true || tool.definition.annotations.destructiveHint === true)) {
              throw new Error("Job Monitors may invoke only explicitly read-only MCP tools.");
            }
            await validateGatewayArguments(tool.definition, values.arguments as Record<string, unknown>);
            signal?.throwIfAborted();
            discovery.close();
            let result: Awaited<ReturnType<Client["callTool"]>>;
            try {
              if (client.transport instanceof McpInitializationTransport && client.transport.inner instanceof McpModernTransport
                && !client.transport.inner.matchesHttpRoute(tool.definition)) {
                throw new McpError(-32020, "The MCP tool's routing headers changed.");
              }
              toolSent = true;
              result = await client.callTool({ name: tool.toolName, arguments: values.arguments as Record<string, unknown> },
                undefined, upstreamToolCallOptions(signal, onProgress));
            } catch (error) {
              if (error instanceof McpError && error.code === -32020 && connection.kind === "remote"
                && client.transport instanceof McpInitializationTransport && client.transport.inner instanceof McpModernTransport) {
                // A changed routing annotation changes the definition the caller
                // approved. Re-list under the caller's next search, never replay.
                this.gatewayCatalogCache.evictToken(client, token);
                throw staleGatewayTool(new McpError(error.code, "MCP routing headers did not match the server. Search again before retrying."));
              }
              if (error instanceof McpError && error.code === ErrorCode.UrlElicitationRequired && interactive && elicitUrl) {
                throw await this.offerRequiredUrlElicitations(token, client, error, signal);
              }
              throw error;
            }
            this.pwrSnapMediaLinks.record(token, grant.connectionId, client, result);
            return result;
          }
          case "describe": {
            const capabilities = client.getServerCapabilities();
            const skills = offersMcpSkills(capabilities);
            const instructions = client.getInstructions?.();
            this.logUnrelayedCapabilities(grant, capabilities);
            // The Skills index has its own budget and closing line. Do not
            // cut it down to the shorter server instruction limit.
            const guide = skills && capabilities?.resources && !instructions?.trim()
              ? skillsAwareInstructions({ instructions, listed: await this.listSkillsForIndex(grant, client, discovery, signal) })
              : boundNativeBridgeInstructions(instructions);
            const delay = eventDiscoveryDelayNotice(stdioEventDiscovery(client));
            return {
              tools: Boolean(capabilities?.tools),
              resources: Boolean(capabilities?.resources),
              prompts: Boolean(capabilities?.prompts),
              skills,
              capabilities,
              serverInfo: client.getServerVersion?.(),
              // The index tells the agent to read each SKILL.md as a
              // resource, so it is built only when the bridge can serve one.
              // Bound raw upstream instructions so verbose servers do not bloat
              // Turn-1 mcp_instructions on every Claude/Codex session.
              instructions: delay ? [delay, guide].filter(Boolean).join("\n\n") : guide,
              metadata: this.initializations.get(client)?._meta,
            };
          }
          case "tools/list": {
            const generation = this.toolInventoryGenerations.get(grant.connectionId);
            const result = await discovery.phase("tools/list", async () => await listUpstreamTools(client, values, { signal: discovery.signal, timeout: discovery.remaining() }), 1);
            if (result.nextCursor === undefined && generation === this.toolInventoryGenerations.get(grant.connectionId)) {
              this.recordDiscoverySuccess(grant.connectionId, values.cursor !== undefined ? undefined : result.tools.map((tool) => tool.name));
            }
            return result;
          }
          case "tools/call": {
            let result: Awaited<ReturnType<Client["callTool"]>>;
            try {
              toolSent = true;
              result = await client.callTool(
                values as Parameters<Client["callTool"]>[0],
                undefined,
                upstreamToolCallOptions(signal, onProgress),
              );
            } catch (error) {
              // The error reaches the host unchanged. A host that can show
              // links may open them itself, so it is told when each finishes.
              if (error instanceof McpError && error.code === ErrorCode.UrlElicitationRequired && interactive && elicitUrl) {
                for (const elicitationId of requiredUrlElicitationIds(error)) {
                  this.rememberOpenedUrlElicitation(token, client, elicitationId);
                }
              }
              throw error;
            }
            this.pwrSnapMediaLinks.record(token, grant.connectionId, client, result);
            return result;
          }
          // The caller's cancel reaches the server; it no longer waits out
          // the SDK's default timeout.
          case "resources/subscribe":
            return await client.subscribeResource(values as Parameters<Client["subscribeResource"]>[0], cancelOnly(signal));
          case "resources/unsubscribe":
            return await client.unsubscribeResource(values as Parameters<Client["unsubscribeResource"]>[0], cancelOnly(signal));
          case "resources/list":
          case "resources/templates/list":
          case "resources/read":
          case "prompts/list":
          case "prompts/get":
          case "skills/list":
          case "skills/get":
          case "resources/directory/read":
            return await this.readUpstreamMcpContext(client, operation, values, signal);
          default:
            throw new Error("unsupported MCP operation");
        }
      } catch (error) {
        // Once initialization succeeds, individual context reads have
        // their own errors and do not measure catalog health.
        if (!readingContext) this.recordDiscoveryFailure(grant.connectionId, error);
        throw error;
      } finally {
        releaseRoute?.();
        releaseSession?.();
        discovery.close();
      }
    });
    const run = () => mcpDiscoveryContext.exit(async () => await mcpDiscoveryPhaseContext.exit(dispatch));
    try {
      return await run();
    } catch (error) {
      // An ambiguous tool failure must never replay a side effect. Only the
      // local transport can attest that a dispatched request was denied.
      if (attemptedSignIn || !eligibleConnection || (!grant.threadId && !grant.pendingSelection) || this.grants.get(token) !== grant
        || (toolSent && !(error instanceof McpReauthorizationRequiredError))) throw error;
      if (this.coordinators.get(eligibleConnection.id)?.state !== "reauthorization_required") throw error;
      if (grant.threadId?.startsWith("[\"gateway\"")) {
        if (this.gatewaySelectionScope(grant).delegation) throw error;
        await this.requireGatewaySelection(grant);
      }
      await recover(eligibleConnection);
      if (this.grants.get(token) !== grant) throw new Error("This MCP connection is no longer selected.");
      return await run();
    }
  }

  private async readGatewayContext(
    token: string,
    grant: BridgeGrant,
    client: Client,
    { method, params }: McpContextRequest,
    discovery: McpDiscovery,
  ): Promise<Record<string, unknown>> {
    if (!mcpContextMethods(client.getServerCapabilities()).includes(method)) {
      const { ErrorCode, McpError } = await mcpTypes.load();
      throw new McpError(ErrorCode.MethodNotFound, "This MCP server does not advertise this context operation.");
    }
    const checkAccess = async () => {
      await this.requireGatewaySelection(grant);
      discovery.remaining();
      this.requireAvailableConnection(grant.connectionId);
      if (this.grants.get(token) !== grant || !this.isCurrentUpstream(token, client)) {
        throw new Error("The MCP connection changed during the read.");
      }
    };
    await checkAccess();
    const result = await discovery.phase(
      method, () => this.readUpstreamMcpContext(client, method, params, discovery.signal), undefined, true,
    );
    await checkAccess();
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_MCP_CONTEXT_RESULT_BYTES) {
      throw new Error("The MCP context reply exceeds the 256 KiB size limit.");
    }
    return result;
  }

  private async readUpstreamMcpContext(
    client: Client,
    method: McpContextRequest["method"],
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const options = cancelOnly(signal);
    switch (method) {
      case "resources/list": return await client.listResources(params, options);
      case "resources/templates/list": return await client.listResourceTemplates(params, options);
      case "resources/read": return await client.readResource(params as Parameters<Client["readResource"]>[0], options);
      case "prompts/list": return await client.listPrompts(params, options);
      case "prompts/get": return await client.getPrompt(params as Parameters<Client["getPrompt"]>[0], options);
      default: {
        // The SDK request union has no skills methods. Preserve their full results.
        const { ErrorCode, McpError, ResultSchema } = await mcpTypes.load();
        if (!offersMcpSkills(client.getServerCapabilities())) {
          throw new McpError(ErrorCode.MethodNotFound, "This MCP server does not offer skills.");
        }
        if (method === "resources/directory/read" && !mcpContextMethods(client.getServerCapabilities()).includes(method)) {
          throw new McpError(ErrorCode.MethodNotFound, "This MCP server does not offer skill directory reads.");
        }
        return await client.request({ method, params } as never, ResultSchema, options);
      }
    }
  }

  /**
   * A tool session for PwrAgent's own calls, such as releasing a closed PR's
   * sandboxes. It uses the same owner-broker path as an agent's call, so it
   * works for a local process or a hosted endpoint alike, but it is not tied
   * to a thread's MCP selection: the operator's cleanup switch governs it.
   * The connection must still be enabled and signed in. Close it when done.
   */
  async openPwrAgentToolSession(params: {
    connectionId: string;
    scopeKey: string;
    signal: AbortSignal;
  }): Promise<SandboxCleanupTransport> {
    // Ephemeral internal sessions close themselves when done, so each one gets
    // an isolated bridge grant instead of sharing a threadRegistrations entry.
    const registration = await this.registerBridgeScope(
      params.connectionId,
      params.scopeKey,
      params.signal,
      undefined,
      undefined,
      true,
    );
    const rpc = new ConnectionRpcClient(
      registration.server.env.PWRAGENT_MCP_CONNECTION_SOCKET,
      registration.server.env.PWRAGENT_MCP_CONNECTION_TOKEN,
    );
    return {
      listToolNames: async () => {
        const names: string[] = [];
        const discoveryId = randomUUID();
        let cursor: string | undefined;
        for (let page = 0; page < 5; page += 1) {
          const result = await rpc.request(
            "tools/list",
            cursor !== undefined ? { cursor } : {},
            params.signal,
            Date.now() + MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS,
            discoveryId,
          ) as { tools?: Array<{ name?: unknown }>; nextCursor?: unknown };
          for (const tool of result.tools ?? []) {
            if (typeof tool.name === "string") names.push(tool.name);
          }
          cursor = typeof result.nextCursor === "string" ? result.nextCursor : undefined;
          if (cursor === undefined) break;
        }
        return names;
      },
      callTool: async (name, args) => await rpc.request(
        "tools/call",
        { name, arguments: args },
        params.signal,
        undefined,
        undefined,
        MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS,
      ) as CallToolResult,
      close: () => registration.revoke(),
    };
  }

  private respond(socket: Socket, response: BridgeResponse): void {
    if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
  }
}

/**
 * The thread a grant serves. A thread's own bridge carries the bare id; the
 * gateway search/call path carries `["gateway", backend, threadId]`.
 */
/** What PwrAgent runs for a GitHub connection's local server. */
function githubLocalLaunch(github: GithubMcpSettings): McpStdioLaunch {
  return {
    command: github.command ?? GITHUB_MCP_LOCAL_PROGRAM,
    args: githubMcpLocalArgs(github),
    // The token is the one variable, and it is a secret: its value never
    // reaches config.toml and is masked in the server's output.
    env: [{ name: GITHUB_MCP_TOKEN_ENV, secret: true }],
  };
}

function githubAccountCacheKey(github: Pick<GithubMcpSettings, "account" | "host">): string {
  return `${github.account}\u0000${githubMcpHost(github)}`;
}

const CERTIFICATE_ERROR_PATTERN =
  /\b(?:UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|CERT_UNTRUSTED)\b|x509:\s*certificate|unknown authority|certificate verify failed|self[- ]signed certificate/i;
const UNREACHABLE_ERROR_PATTERN =
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ECONNRESET)\b|no such host|dial tcp|i\/o timeout|network is unreachable|fetch failed/i;

function errorChainText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current; depth += 1) {
    if (current instanceof Error) {
      const code = (current as { code?: unknown }).code;
      if (typeof code === "string") parts.push(code);
      if (current.message) parts.push(current.message);
      if (current instanceof McpStdioLaunchError && current.output) parts.push(current.output);
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(" ");
}

/** One sentence and problem code for a GitHub session that did not open. */
function classifyGithubSessionFailure(
  error: unknown,
  github: GithubMcpSettings,
): { problem: GithubMcpTestProblem; message: string } {
  const host = githubMcpHost(github);
  const isPublic = host === GITHUB_MCP_PUBLIC_HOST;
  const serverName = isPublic ? "GitHub's MCP server" : host;
  if (error instanceof McpStdioLaunchError
    && (error.problem === "not_found" || error.problem === "not_executable")) {
    return {
      problem: "not_found",
      message: githubMcpDeployment(host) === "server"
        ? "github-mcp-server isn't installed. Enterprise Server needs it on this computer: install it from GitHub's releases, or point Program at your copy."
        : error.message,
    };
  }
  if (isStreamableHttpError(error) && error.code === 401) {
    return {
      problem: "account",
      message: github.account === "gh_cli"
        ? isPublic
          ? "GitHub's MCP server rejected the GitHub CLI sign-in (401). Run gh auth login again."
          : `${host} rejected the GitHub CLI sign-in (401). Sign in again.`
        : isPublic
          ? "GitHub's MCP server rejected the token (401). It may have expired or been revoked. Paste a new one."
          : `${host} rejected the token (401). It may have expired or been revoked. Paste a new one.`,
    };
  }
  if (isStreamableHttpError(error) && error.code === 403) {
    return {
      problem: "failed",
      message: `${serverName} refused this account (403). An organization may restrict this token, or Copilot may be off for the account.`,
    };
  }
  const combined = errorChainText(error);
  if (CERTIFICATE_ERROR_PATTERN.test(combined)) {
    return {
      problem: "certificate",
      message: `${host}'s certificate isn't trusted on this computer. If your company uses its own certificate authority, add it to Keychain Access, then test again.`,
    };
  }
  if (UNREACHABLE_ERROR_PATTERN.test(combined)) {
    return {
      problem: "unreachable",
      message: `PwrAgent couldn't reach ${host}. If it's on your company's network, connect to the VPN and test again.`,
    };
  }
  if (error instanceof McpStdioLaunchError) {
    return { problem: "failed", message: error.message };
  }
  return {
    problem: "failed",
    message: github.server === "hosted"
      ? `PwrAgent could not connect to ${serverName}. ${error instanceof Error ? error.message : String(error)}`
      : error instanceof Error ? error.message : String(error),
  };
}

/** A successful Settings test reports the full tool count. */
async function countSettingsTestTools(
  client: Client,
  options: () => { timeout: number; signal: AbortSignal },
): Promise<number> {
  let toolCount = 0;
  let cursor: string | undefined;
  // A server that serves only skills or resources is not asked for tools.
  if (!serverListsTools(client.getServerCapabilities?.())) return 0;
  for (let page = 0; page < MAX_TOOL_LIST_PAGES; page += 1) {
    const result = await listUpstreamTools(client, cursor !== undefined ? { cursor } : undefined, options());
    toolCount += result.tools.length;
    cursor = result.nextCursor;
    if (cursor === undefined) return toolCount;
  }
  throw new McpStdioLaunchError(
    "no_handshake",
    `The server connected, but its tool list was still incomplete after ${MAX_TOOL_LIST_PAGES} pages.`,
  );
}

function grantThreadId(grant: BridgeGrant): string | undefined {
  if (!grant.threadId) return undefined;
  if (!grant.threadId.startsWith("[")) return grant.threadId;
  try {
    const scope = JSON.parse(grant.threadId) as unknown;
    return Array.isArray(scope) && scope[0] === "gateway" && typeof scope[2] === "string"
      ? scope[2]
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The thread whose directories a scope's sessions are given. A gateway scope
 * names its backend; a native bridge's bare thread id takes the backend it
 * was registered with. Without both there are no roots.
 */
function threadRootsScope(
  scopeKey: string | undefined,
  backend: AppServerBackendKind | undefined,
): ThreadRootsScope | undefined {
  const thread = readGrantThread(scopeKey);
  const threadBackend = (thread?.backend as AppServerBackendKind | undefined) ?? backend;
  return thread && threadBackend ? { backend: threadBackend, threadId: thread.threadId } : undefined;
}

/** The link ids a `-32042` error lists, as the server sent them. */
function requiredUrlElicitationIds(error: McpError): string[] {
  const listed = (error.data as { elicitations?: unknown } | undefined)?.elicitations;
  if (!Array.isArray(listed)) return [];
  return listed.slice(0, MAX_OPENED_URL_ELICITATIONS).flatMap((entry) => {
    const id = entry && typeof entry === "object" ? (entry as { elicitationId?: unknown }).elicitationId : undefined;
    return typeof id === "string" && id ? [id] : [];
  });
}

function grantRootsKey(grant: BridgeGrant): string | undefined {
  const scope = threadRootsScope(grant.threadId, grant.backend);
  return scope ? buildThreadIdentityKey(scope.backend, scope.threadId) : undefined;
}

function mcpConnectionIconCacheKey(connection: McpConnectionRecord): string | undefined {
  if (connection.kind === "remote") return connection.serverUrl;
  if (connection.kind === "stdio" && connection.stdio?.command) {
    return stdioIconCacheKey(connection.stdio.command, connection.stdio.args);
  }
  return undefined;
}

function sameSecretValues(
  previous: Record<string, string> | undefined,
  next: Record<string, string>,
): boolean {
  if (!previous) return false;
  const names = Object.keys(next);
  return names.length === Object.keys(previous).length
    && names.every((name) => Object.hasOwn(previous, name) && previous[name] === next[name]);
}

function hasStdioSecretStore(
  settings: GatewaySettings,
): settings is GatewaySettings & McpStdioSecretSettings {
  const candidate = settings as Partial<Record<string, unknown>>;
  return typeof candidate.resolveMcpStdioConnectionSecrets === "function"
    && typeof candidate.saveMcpStdioConnectionSecrets === "function"
    && typeof candidate.clearMcpStdioConnectionSecrets === "function";
}

function parseRemoteHttpOrigin(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || isMcpIpcUrl(trimmed)) return undefined;
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

function hasSameRemoteOrigin(left: string, right: string): boolean {
  const leftOrigin = parseRemoteHttpOrigin(left);
  const rightOrigin = parseRemoteHttpOrigin(right);
  return leftOrigin !== undefined && leftOrigin === rightOrigin;
}

function hasStoredRemoteSecrets(connection: McpConnectionRecord): boolean {
  if (connection.kind !== "remote" || isMcpIpcUrl(connection.serverUrl)) return false;
  return Boolean(
    connection.oauthClient?.hasClientSecret
    || connection.headers?.some((entry) => entry.secret),
  );
}

function hasRemoteSecretStore(
  settings: GatewaySettings,
): settings is GatewaySettings & McpRemoteSecretSettings {
  const candidate = settings as Partial<Record<string, unknown>>;
  return typeof candidate.resolveMcpRemoteConnectionSecrets === "function"
    && typeof candidate.saveMcpRemoteConnectionSecrets === "function"
    && typeof candidate.clearMcpRemoteConnectionSecrets === "function";
}

function sameRemoteSecrets(
  previous: { headers?: Record<string, string>; oauthClientSecret?: string },
  next: { headers?: Record<string, string>; oauthClientSecret?: string },
): boolean {
  const prevSecret = previous.oauthClientSecret ?? "";
  const nextSecret = next.oauthClientSecret ?? "";
  if (prevSecret !== nextSecret) return false;
  return sameSecretValues(previous.headers ?? {}, next.headers ?? {});
}

function decodeDataUrlImage(dataUrl: string): { mime: string; bytes: Buffer } | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
  if (!match) return undefined;
  const mime = match[1]!.toLowerCase();
  const bytes = Buffer.from(match[2]!, "base64");
  if (bytes.length === 0) return undefined;
  return { mime, bytes };
}

function secureTokenEqual(candidate: string, expected: string | undefined): boolean {
  if (!expected) return false;
  const candidateBytes = Buffer.from(candidate);
  const expectedBytes = Buffer.from(expected);
  return candidateBytes.length === expectedBytes.length
    && timingSafeEqual(candidateBytes, expectedBytes);
}

let mcpConnectionGatewayService: McpConnectionGatewayService | undefined;

/**
 * The thread a grant serves. Gateway calls carry `["gateway", backend,
 * threadId]`; a thread's native bridge carries the bare thread id. Settings
 * discovery and PwrAgent's own sessions name no thread.
 */
function readGrantThread(
  scope: string | undefined,
): { backend?: string; threadId: string; delegated?: boolean } | undefined {
  const value = scope?.trim();
  if (!value) return undefined;
  if (!value.startsWith("[")) return { threadId: value };
  try {
    const parsed = JSON.parse(value) as unknown;
    if (
      Array.isArray(parsed)
      && (parsed.length === 3 || parsed.length === 4)
      && parsed[0] === "gateway"
      && typeof parsed[1] === "string"
      && typeof parsed[2] === "string"
      && parsed[2]
    ) {
      return { backend: parsed[1], threadId: parsed[2], delegated: parsed.length === 4 };
    }
  } catch {
    // Not a thread scope.
  }
  return undefined;
}

/** PwrAgent's own cleanup session: `["pwragent-cleanup", backend, threadId]`. */
function readCleanupThread(
  scope: string | undefined,
): { backend?: string; threadId: string } | undefined {
  if (!scope?.startsWith("[")) return undefined;
  try {
    const parsed = JSON.parse(scope) as unknown;
    if (
      Array.isArray(parsed)
      && parsed.length === 3
      && parsed[0] === "pwragent-cleanup"
      && typeof parsed[1] === "string"
      && typeof parsed[2] === "string"
      && parsed[2]
    ) {
      return { backend: parsed[1], threadId: parsed[2] };
    }
  } catch {
    // Not a cleanup scope.
  }
  return undefined;
}

export function initializeMcpConnectionGatewayService(): McpConnectionGatewayService {
  mcpConnectionGatewayService ??= new McpConnectionGatewayService();
  return mcpConnectionGatewayService;
}

export async function disposeMcpConnectionGatewayService(): Promise<void> {
  await mcpConnectionGatewayService?.close();
  mcpConnectionGatewayService = undefined;
}

export async function resetMcpConnectionGatewayServiceForTests(): Promise<void> {
  await disposeMcpConnectionGatewayService();
}

export function getMcpConnectionGatewayService(): McpConnectionGatewayService {
  if (!mcpConnectionGatewayService) throw new Error("getMcpConnectionGatewayService is unavailable before startOwnerServices().");
  return mcpConnectionGatewayService;
}

export function getExistingMcpConnectionGatewayService(): McpConnectionGatewayService | undefined {
  return mcpConnectionGatewayService;
}

/** Only an explicit choice is handed on; the registry's default covers the rest. */
function newThreadDefault(
  request: Pick<CreateMcpConnectionRequest, "selectForNewThreads">,
): { selectForNewThreads?: boolean } {
  return request.selectForNewThreads === undefined
    ? {}
    : { selectForNewThreads: request.selectForNewThreads };
}

function boatToolText(result: { content?: unknown }): string {
  const first = Array.isArray(result.content) ? result.content[0] as { text?: unknown } | undefined : undefined;
  return typeof first?.text === "string" && first.text ? first.text : "Boat could not do that.";
}

/** The fields a thread's panel shows, from what `list_sandboxes` returns. */
function boatThreadSandbox(value: unknown): BoatThreadSandbox[] {
  if (!value || typeof value !== "object") return [];
  const sandbox = value as Record<string, unknown>;
  if (typeof sandbox.id !== "string" || !sandbox.id) return [];
  const dollars = (sandbox.cost as { dollars?: unknown } | undefined)?.dollars;
  // Boat's deadline; `ttlSeconds` is only the length it was set to.
  const stopsAt = typeof sandbox.archiveAfter === "string" ? Date.parse(sandbox.archiveAfter) : Number.NaN;
  return [{
    id: sandbox.id,
    ...(typeof sandbox.name === "string" && sandbox.name ? { name: sandbox.name.slice(0, 200) } : {}),
    ...(typeof sandbox.state === "string" ? { state: sandbox.state.slice(0, 40) } : {}),
    ...(typeof sandbox.type === "string" ? { type: sandbox.type.slice(0, 40) } : {}),
    ...(typeof dollars === "number" && Number.isFinite(dollars) ? { dollars } : {}),
    ...(typeof sandbox.ttlSeconds === "number" ? { ttlSeconds: sandbox.ttlSeconds } : {}),
    ...(Number.isFinite(stopsAt) ? { stopsAt } : {}),
  }];
}

function assertConnectionReadyForBridge(
  connection: Pick<McpConnectionRecord, "displayName" | "authMode" | "autoReauthorize">,
  status: Pick<McpConnectionStatus, "configured" | "state" | "detail" | "discovery">,
): void {
  const needsAuth = !status.configured
    || status.state === "reauthorization_required"
    || status.state === "disconnected"
    || isActiveDiscoveryAuthFailure(status.discovery);
  if (!needsAuth || connection.autoReauthorize) return;
  if (connection.authMode !== "oauth") {
    throw new Error(
      status.detail
      ?? status.discovery?.lastFailure?.message
      ?? `${connection.displayName} requires authentication.`,
    );
  }
  throw new Error(
    status.state === "reauthorization_required"
      ? `${connection.displayName} needs to be reauthorized in Settings → Plugins & MCPs.`
      : `${connection.displayName} is not connected to PwrAgent. Reauthorize it in Settings → Plugins & MCPs.`,
  );
}

/**
 * Bound upstream MCP server instructions relayed through native stdio bridges
 * so verbose third-party servers do not bloat Turn-1 `mcp_instructions` across
 * every Claude or Codex session.
 */
export function boundNativeBridgeInstructions(
  instructions: string | undefined,
  maxChars = MAX_SERVER_INSTRUCTIONS_CHARS,
): string | undefined {
  if (typeof instructions !== "string") return undefined;
  const trimmed = instructions.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  const budget = Math.max(1, maxChars - 1);
  const slice = trimmed.slice(0, budget);
  const lastSpace = slice.search(/\s+\S*$/u);
  const cut = lastSpace > Math.floor(budget * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

function scriptConnectionIdentity(connection: McpConnectionRecord) {
  return createHash("sha256").update(JSON.stringify([
    connection.id, connection.kind, connection.createdAt, connection.serverUrl, connection.authMode,
    connection.stdio, connection.github, connection.headers, connection.oauthClient,
  ])).digest("hex");
}
