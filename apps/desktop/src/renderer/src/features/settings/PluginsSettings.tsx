import { CodexMcpLoginAttempt } from "@pwragent/shared/codex-mcp-login-attempt";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { CodexMcpServerSummary } from "@pwragent/shared/contracts/agent";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import type {
  AgentMcpImportCandidate,
  McpConnectionSetupState,
  McpConnectionStatus,
  McpConnectionToolApproval,
  SandboxerTransport,
  ProbeMcpConnectionResponse,
  PwrSnapConnectionStatus,
  PwrGitConnectionStatus,
  TestMcpStdioConnectionResponse,
} from "@pwragent/shared/contracts/mcp-connections";
import type { ParsedMcpConnectionDraft } from "@pwragent/shared/mcp-paste-parser";
import {
  GITHUB_MCP_LOCAL_PROGRAM,
  GITHUB_MCP_PUBLIC_HOST,
  deriveGithubSuggestedState,
  githubMcpDeployment,
  githubMcpDeploymentLabel,
  githubMcpHost,
  githubMcpHostedUrl,
  githubMcpLocalArgs,
  type InspectGithubMcpSetupResponse,
  type TestGithubMcpConnectionResponse,
} from "@pwragent/shared/github-mcp";
import { describeMcpAuthStatus, describeMcpConnectionAuth } from "@pwragent/shared/mcp-auth-status";
import {
  formatMcpCommandLine,
  describeGithubMcpConnection,
  mcpConnectionIdsForNewThread,
  resolveMcpConnectionSetup,
  summarizeMcpConnectionReadiness,
} from "@pwragent/shared/contracts/mcp-connections";
import { isMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import { isSuggestedMcpConnection, orderManagedMcpConnections } from "@pwragent/shared/mcp-connection-order";
import { McpInventoryLine } from "../../components/McpInventoryLine";
import { Select, type SelectOption } from "../../components/Select";
import {
  ChipContextMenu,
  type ChipContextMenuPosition,
} from "../chrome/ChipContextMenu";
import type { DesktopApi } from "../../lib/desktop-api";
import { useModalDialog } from "../../lib/useModalDialog";
import {
  SegmentedControl,
  SettingsField,
  SettingsPanelHead,
  SettingsPendingIndicator,
  SettingsSection,
  SettingsSectionStack,
} from "./SettingsLayout";
import {
  LocalCommandFields,
  LocalCommandTestResult,
  LocalCommandWhereItRuns,
  emptyLocalCommandDraft,
  localCommandDraftFromCommandLine,
  localCommandDraftFromImportPreview,
  localCommandDraftFromLaunch,
  localCommandDraftFromParsedStdio,
  localCommandDraftReady,
  localCommandLaunchInput,
  localCommandTestAllowsAddAnyway,
  type LocalCommandDraft,
} from "./LocalCommandConnectionForm";
import {
  McpQuickPasteZone,
  type QuickPasteBatchItem,
  type QuickPasteBatchResult,
} from "./McpQuickPasteZone";
import { AgentMcpImportView } from "./AgentMcpImportView";
import { McpServerIconBadge } from "./McpServerIconBadge";
import { McpSignInPanel } from "./McpSignInPanel";
import {
  RemoteConnectionFields,
  appendOrFindRemoteHeader,
  emptyRemoteConnectionDraft,
  hasConfiguredOAuthClient,
  hasFlaggedRemoteHeaders,
  hasUnfilledSecretHeaders,
  remoteConnectionDraftFromImportPreview,
  remoteConnectionDraftFromParsedRemote,
  remoteConnectionDraftFromRecord,
  remoteHeadersInput,
  remoteOAuthClientInput,
  type RemoteConnectionDraft,
} from "./RemoteConnectionFields";
import {
  countMcpServerHealth,
  describeManagedMcpConnectionTools,
  describeMcpServerTools,
  readManagedMcpConnectionHealth,
  readMcpServerHealth,
  reconcileManagedMcpInventory,
  type ManagedMcpToolInventory,
} from "./mcp-server-health";
import { SettingsCopyValue } from "./SettingsCopyValue";
import { BoatPolicyControls, BoatSetupDetail } from "./BoatConnectionSetup";
import {
  SandboxerCompactRow,
  SandboxerDrawerDetail,
  SandboxerSetupAction,
  SandboxerSetupDetail,
  sandboxerCannotStart,
  sandboxerNeedsSetup,
} from "./SandboxerConnectionSetup";
import { CompactMcpConnectionRow } from "./CompactMcpConnectionRow";
import { GitHubIcon } from "../../icons";
import pwrGitIcon from "../../assets/pwrgit/pwrgit-app-icon.png";
import pwrSnapIcon from "../../assets/pwrsnap/pwrsnap-app-icon.png";
import sandboxerMark from "../../assets/sandboxer/sandboxer-mark.svg";
import { McpProjectToolApprovals } from "./McpProjectToolApprovals";
import {
  GithubCompactRow,
  GithubConnectionFields,
  GithubConnectionTestResult,
  GithubEnterpriseAddRow,
  GithubEnterpriseHostField,
  emptyGithubConnectionDraft,
  githubConnectionDraftFromSettings,
  githubConnectionDraftReady,
  githubConnectionInput,
  type GithubConnectionDraft,
  type GithubSetupPrefill,
} from "./GithubConnectionForm";
import {
  readCachedGithubEnterpriseHosts,
  writeCachedGithubEnterpriseHosts,
} from "./github-enterprise-discovery-cache";
import { SettingsSwitch } from "./SettingsSwitch";
import { FormSecretInput } from "./FormSecretInput";
import { describeFormSecret, secretStoreState } from "./secret-field-state";
import { sourceBadge } from "./settings-fields";
import { shortenCodexHome } from "./shorten-codex-home";
import { getHomeDir } from "../../lib/tildify-path";


type ActionNotice = {
  kind: "error" | "info" | "success" | "working";
  text: string;
};

type PendingAction = {
  kind: "reload" | "remove";
  name: string;
};

/**
 * Where a Codex server's sign-in is: waiting on the browser, or signed in and
 * waiting for Codex to restart the server with the new credentials.
 */
type CodexSignInPhase = "browser" | "starting";

type ConnectionPendingAction = {
  kind:
    | "availability"
    | "create"
    | "disconnect"
    | "newThreadDefault"
    | "probe"
    | "linearPasteImages"
    | "remove"
    | "sandboxerCleanup"
    | "testLocal"
    | "toolApproval"
    | "update";
  connectionId?: string;
};

/**
 * What the custom-server form adds: a URL PwrAgent signs in to, or a program
 * it runs. GitHub is not one of these. It is a known server with its own
 * entry in the plugin store, beside PwrSnap and PwrGit.
 */
type ConnectionAddKind = "remote" | "local";

/**
 * Which page of the plugin store is open: the catalog of known servers,
 * GitHub's or Sandboxer's setup, the custom-server form, or read-only agent
 * CLI import.
 */
type PluginStoreView = "catalog" | "github" | "github-enterprise" | "sandboxer" | "custom" | "import";

/** One line on what each PwrSuite app gives an agent, for its suggestion and tile. */
const PWRSUITE_PLUGIN_SUMMARY: Record<"PwrSnap" | "PwrGit", string> = {
  PwrSnap: "Screenshots and recordings your agent can read \u00b7 PwrDrvr app",
  PwrGit: "Repositories and live Git status \u00b7 PwrDrvr app",
};

/** What each service tile in the plugin store says, and what search matches. */
const STORE_TILE_TEXT = {
  github: {
    by: "GitHub's MCP server",
    description: "Issues, repositories, discussions and workflow skills on github.com. Signs in with your GitHub CLI or a token. Add one per account.",
  },
  githubEnterprise: {
    by: "GitHub's MCP server",
    description: "The same server for your company's GitHub: an Enterprise Server or a GHE.com tenant. Signs in with gh for that host, or a token from it.",
    searchKeywords: "enterprise ghe ghes server tenant data residency",
  },
  sandboxer: {
    by: "Paid service",
    description: "Cloud Linux machines for your agent. Sign in to Sandboxer in your browser, or use its CLI.",
  },
  custom: {
    by: "Any MCP server",
    description: "A server URL that signs in with OAuth, a local unix:// or pipe:// server, or a program PwrAgent runs, such as npx or uvx.",
  },
} as const;

function suggestGithubConnectionName(
  host: string,
  enterprise: boolean,
  existingNames: readonly string[],
): string {
  if (!enterprise) return "GitHub";
  if (!host.trim()) return "GitHub \u00b7 your host";
  const base = `GitHub \u00b7 ${host.trim()}`;
  const lower = new Set(existingNames.map((entry) => entry.trim().toLowerCase()));
  if (!lower.has(base.toLowerCase())) return base;
  let suffix = 2;
  while (lower.has(`${base} (${suffix})`.toLowerCase())) suffix += 1;
  return `${base} (${suffix})`;
}

function githubRowCommandLine(
  github: NonNullable<McpConnectionStatus["github"]>,
): string {
  const rawCmd = github.command?.trim() || GITHUB_MCP_LOCAL_PROGRAM;
  const baseCmd = rawCmd.split(/[\\/]/).pop()?.toLowerCase();
  const displayCmd = baseCmd === GITHUB_MCP_LOCAL_PROGRAM || baseCmd === `${GITHUB_MCP_LOCAL_PROGRAM}.exe`
    ? GITHUB_MCP_LOCAL_PROGRAM
    : rawCmd;
  return formatMcpCommandLine({
    command: displayCmd,
    args: githubMcpLocalArgs(github),
  });
}

/** How long a row the store pointed at keeps its highlight. */
const REVEAL_HIGHLIGHT_MS = 2_400;
/** Space left between a revealed row and its section's pinned header. */
const REVEAL_SCROLL_GAP_PX = 12;

/**
 * Scroll a revealed row to the top of the pane, below its section's pinned
 * header, so its whole drawer reads down from there. `nearest` stopped as
 * soon as the row's bottom edge entered view.
 */
function scrollRowToTop(row: HTMLElement) {
  const header = row.closest(".settings-panel")
    ?.querySelector<HTMLElement>(":scope > .settings-section__header-button");
  row.style.scrollMarginTop = `${(header?.getBoundingClientRect().height ?? 0) + REVEAL_SCROLL_GAP_PX}px`;
  row.scrollIntoView?.({ block: "start" });
}

// What each mode does, said the way the gateway decides it. `auto` is
// Codex's own rule, so the first line is the one a Codex user already knows.
const TOOL_APPROVAL_OPTIONS: SelectOption<McpConnectionToolApproval>[] = [
  { value: "auto", label: "Ask before changes", description: "Read-only tools run without asking." },
  { value: "prompt", label: "Ask for every tool", description: "Read-only tools ask too." },
  { value: "approve", label: "Allow all tools", description: "No tool asks, including ones that make changes." },
];

/** An in-place edit of a stored connection's name and endpoint. */
type ConnectionEditDraft = {
  originalAutoReauthorize?: boolean;
  autoReauthorize?: boolean;
  connectionId: string;
  displayName: string;
  serverUrl: string;
  ipcBearerToken?: string;
  /**
   * What the row held when the dialog opened.
   *
   * Re-pointing discards credentials, so the dialog and the save notice both
   * say so -- but this has to be *compared*, not latched on the first
   * keystroke. A flag set in `onChange` stayed true after a character was
   * typed and deleted, and told the operator to re-authorize a connection
   * that was never touched.
   */
  originalServerUrl: string;
  /** Present for a GitHub connection, which has an account instead of a URL. */
  github?: {
    draft: GithubConnectionDraft;
    runningIn: number;
  };
  /** Present for a local command, which has a launch instead of a URL. */
  local?: {
    draft: LocalCommandDraft;
    /** Threads running it now; saving a changed launch restarts them. */
    runningIn: number;
  };
  /** Present for a remote HTTP server (headers and optional custom OAuth client). */
  remote?: {
    draft: RemoteConnectionDraft;
    hadOAuthClient: boolean;
    authMode: "oauth" | "none";
  };
};

function editDraftRepointsServer(draft: ConnectionEditDraft): boolean {
  if (draft.local || draft.github) return false;
  return draft.serverUrl.trim() !== draft.originalServerUrl.trim();
}

function remoteProbeNeedsIssuerPin(
  probe: ProbeMcpConnectionResponse | undefined,
  draft: RemoteConnectionDraft,
): string | undefined {
  if (!probe?.ok || probe.authMode !== "oauth" || !probe.issuer) return undefined;
  const hasSecret = Boolean(draft.oauthClient.clientSecret.trim() || draft.oauthClient.storedSecret);
  if (!hasSecret || draft.oauthClient.issuer.trim()) return undefined;
  try {
    const serverOrigin = new URL(probe.serverUrl).origin;
    const issuerOrigin = new URL(probe.issuer).origin;
    if (issuerOrigin !== serverOrigin) {
      return new URL(probe.issuer).host;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return undefined;
}

function probeIssuerHost(issuer: string | undefined): string | undefined {
  if (!issuer) return undefined;
  try {
    return new URL(issuer).host;
  } catch {
    return issuer;
  }
}

/** Take one from `key`'s count, dropping the key at zero. Returns the count before. */
function releaseCount(counts: Map<string, number>, key: string): number {
  const count = counts.get(key) ?? 0;
  if (count > 1) counts.set(key, count - 1);
  else counts.delete(key);
  return count;
}

/** `current` with `key` set to `message`, or without `key` when there is none. */
function withKeyedMessage(
  current: Readonly<Record<string, string>>,
  key: string,
  message?: string,
): Readonly<Record<string, string>> {
  if (message !== undefined) return { ...current, [key]: message };
  if (!(key in current)) return current;
  const { [key]: _cleared, ...rest } = current;
  return rest;
}

/**
 * The pane's two sections, by the ids the Settings nav deep-links to. Shared
 * so the nav child and the section it scrolls to cannot drift apart.
 */
export const PLUGINS_MCP_GATEWAY_SECTION_ID = "managed-mcp-connections";
export const PLUGINS_CODEX_MCP_SECTION_ID = "mcp-servers";

const LOGIN_STARTUP_WAIT_MS = 5_000;
const OAUTH_LOGIN_WAIT_MS = 120_000;
const TOOL_PREVIEW_LIMIT = 12;

function normalizeCodexHome(value: string): string {
  return value
    .trim()
    .replaceAll("\\", "/")
    .replace(/\/$/, "")
    .replace(/^([A-Z]):/, (_, drive: string) => `${drive.toLowerCase()}:`);
}

function readStartupStatus(
  value: unknown,
): NonNullable<CodexMcpServerSummary["startupStatus"]> | undefined {
  return value === "starting"
    || value === "ready"
    || value === "failed"
    || value === "cancelled"
    ? value
    : undefined;
}

function matchesMcpFilter(
  server: CodexMcpServerSummary,
  needle: string,
): boolean {
  return (
    server.name.toLowerCase().includes(needle)
    || server.tools.some((tool) => tool.toLowerCase().includes(needle))
  );
}

export function PluginsSettings(props: {
  desktopApi?: DesktopApi;
  /** Section the Settings nav asked to open, by `sectionId`. */
  focusSectionId?: string;
  /** A connection whose row the route asked for: scrolled to and focused. */
  revealConnectionId?: string;
  saving?: boolean;
  snapshot: DesktopSettingsSnapshot;
  onMcpGatewayEnabledChange: (enabled: boolean) => Promise<void>;
}) {
  const [servers, setServers] = useState<CodexMcpServerSummary[]>([]);
  const [connections, setConnections] = useState<McpConnectionStatus[]>([]);
  const [connectionsLoading, setConnectionsLoading] = useState(true);
  const [connectionPending, setConnectionPendingState] =
    useState<ConnectionPendingAction>();
  /**
   * The live `connectionPending`, for a handler that has to refuse a second
   * click in the same tick: React has not flushed the first one's state yet.
   */
  const connectionPendingRef = useRef<ConnectionPendingAction | undefined>(
    undefined,
  );
  const setConnectionPending = useCallback(
    (action?: ConnectionPendingAction) => {
      connectionPendingRef.current = action;
      setConnectionPendingState(action);
    },
    [],
  );
  /**
   * The sign-ins in flight, by connection, each holding the attempt that
   * started it.
   *
   * Kept apart from `connectionPending` on purpose. Everything that sets that
   * one is a main-process round trip that settles in well under a second; a
   * sign-in waits on a browser for as long as the operator takes. It used to
   * hold the same latch, so one sign-in disabled every button on every row
   * and the add form, and the only way out was a banner at the top of the
   * card. Nothing required that: each attempt binds its own callback port and
   * the gateway tracks attempts per connection.
   *
   * Cancel sign-in removes the attempt, so a browser round trip the operator
   * has walked away from lands on a stale attempt when it settles and cannot
   * report on the row -- or put it back into the wait it was released from.
   */
  const authorizationsRef = useRef(new Map<string, number>());
  const authorizationAttemptRef = useRef(0);
  /**
   * Cancel requests still on their way to the main process, by connection. A
   * retry waits for its row's, or the cancel could land after the retry has
   * registered and call off the new attempt instead of the old one.
   */
  const cancellationsRef = useRef(new Map<string, Promise<void>>());
  const [authorizing, setAuthorizing] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const publishAuthorizing = useCallback(() => {
    setAuthorizing(new Set(authorizationsRef.current.keys()));
  }, []);
  /** Why each connection's last sign-in failed, shown on its own row. */
  const [authorizationErrors, setAuthorizationErrors] = useState<
    Readonly<Record<string, string>>
  >({});
  const setAuthorizationError = useCallback(
    (connectionId: string, error?: string) => {
      setAuthorizationErrors((current) =>
        withKeyedMessage(current, connectionId, error),
      );
    },
    [],
  );
  // Counts completed sign-ins per connection. A reauthorization can switch
  // accounts without changing anything else the row can see, so the row
  // re-reads its tools when this moves.
  const [signIns, setSignIns] = useState<Record<string, number>>({});
  const [connectionNotice, setConnectionNotice] = useState<ActionNotice>();
  const [connectionName, setConnectionName] = useState("");
  const [connectionUrl, setConnectionUrl] = useState("");
  const [ipcBearerToken, setIpcBearerToken] = useState("");
  const [remoteDraft, setRemoteDraft] = useState<RemoteConnectionDraft>(
    emptyRemoteConnectionDraft,
  );
  const [remoteOAuthExpanded, setRemoteOAuthExpanded] = useState(false);
  const [remoteOAuthRevealed, setRemoteOAuthRevealed] = useState(false);
  const [remoteFocusHeaderKey, setRemoteFocusHeaderKey] = useState<string>();
  const remoteClientIdRef = useRef<HTMLInputElement>(null);
  const [connectionEditOAuthExpanded, setConnectionEditOAuthExpanded] = useState(false);
  const [probe, setProbe] = useState<ProbeMcpConnectionResponse>();
  const [connectionAddKind, setConnectionAddKind] =
    useState<ConnectionAddKind>("remote");
  const [localDraft, setLocalDraft] = useState<LocalCommandDraft>(
    emptyLocalCommandDraft,
  );
  /** The last Test of `localDraft`, cleared by any edit to it. */
  const [localTest, setLocalTest] = useState<TestMcpStdioConnectionResponse>();
  /** The plugin store dialog and its page, or undefined while it is closed. */
  const [storeView, setStoreView] = useState<PluginStoreView>();
  useEffect(() => {
    if (props.focusSectionId === "import") setStoreView("import");
  }, [props.focusSectionId]);
  const storeTitleId = useId();
  /** A row to scroll to and focus once the store has closed. */
  const [revealConnectionId, setRevealConnectionId] = useState<string>();
  /** The row the store last pointed at, outlined for a moment. */
  const [highlightConnectionId, setHighlightConnectionId] = useState<string>();
  const [storeQuery, setStoreQuery] = useState("");
  const connectionListRef = useRef<HTMLDivElement>(null);
  const githubPublicOpen = storeView === "github";
  const githubEnterpriseOpen = storeView === "github-enterprise";
  const githubSetupOpen = githubPublicOpen || githubEnterpriseOpen;
  const [githubName, setGithubName] = useState("");
  const githubAutoFilledNameRef = useRef<string | undefined>(undefined);
  const [githubImportedTokenDropped, setGithubImportedTokenDropped] = useState(false);
  const githubSetupNameRef = useRef<HTMLInputElement>(null);
  const githubHostInputRef = useRef<HTMLInputElement>(null);
  const githubTestButtonRef = useRef<HTMLButtonElement>(null);
  /**
   * Counts requests to bring the GitHub form into view. The controls that ask
   * (a tile, the suggestion's Set up, the probe's Set up GitHub) unmount as
   * they do, so focus moves to the form's Name/Host/Test control instead of
   * the page, also when the form was already open.
   */
  const [githubSetupFocusRequest, setGithubSetupFocusRequest] = useState<{
    seq: number;
    target: "name" | "host" | "test";
  }>({ seq: 0, target: "name" });
  const [githubDraft, setGithubDraft] = useState<GithubConnectionDraft>(emptyGithubConnectionDraft);
  /** Whether the Enterprise view still needs its initial default host choice from discovery. */
  const githubEnterpriseNeedsDefaultHostRef = useRef(false);
  /** Monotonic sequence for in-flight inspect calls so stale host replies are ignored. */
  const githubInspectSeqRef = useRef(0);
  /** The last Test of `githubDraft`, cleared by any edit to it. */
  const [githubTest, setGithubTest] = useState<TestGithubMcpConnectionResponse>();
  const [githubInspect, setGithubInspect] = useState<InspectGithubMcpSetupResponse>();
  const [githubInspecting, setGithubInspecting] = useState(false);
  const [cachedEnterpriseHosts, setCachedEnterpriseHosts] = useState<readonly string[] | undefined>(
    () => readCachedGithubEnterpriseHosts(),
  );
  const [githubEditTest, setGithubEditTest] = useState<TestGithubMcpConnectionResponse>();
  const [connectionEditTest, setConnectionEditTest] =
    useState<TestMcpStdioConnectionResponse>();
  const [connectionEdit, setConnectionEdit] = useState<ConnectionEditDraft>();
  /**
   * The owner's answer to "is a session bearer token stored?" for the IPC
   * connection being edited. Kept beside the draft, not in it, so a keystroke
   * that spreads an older draft cannot drop it.
   */
  const [ipcBearerTokenState, setIpcBearerTokenState] = useState<{
    connectionId: string;
    stored: boolean;
  }>();
  const [connectionRemoveCandidate, setConnectionRemoveCandidate] =
    useState<McpConnectionStatus>();
  const [activeCodexHome, setActiveCodexHome] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState("");
  const [expandedServers, setExpandedServers] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [pendingAction, setPendingActionState] = useState<PendingAction>();
  const pendingActionRef = useRef<PendingAction | undefined>(undefined);
  /**
   * The Codex sign-ins in flight, by server name.
   *
   * These used to share `pendingAction` with Reload config and Remove, so one
   * sign-in disabled every row in the card for as long as the browser took,
   * with its Cancel in a banner at the top. Codex runs each
   * `mcpServer/oauth/login` on its own and reports it by name, so they can
   * wait side by side, each on its own row.
   */
  const codexSignInsRef = useRef(new Map<string, {
    attempt: number;
    phase: CodexSignInPhase;
    providerAttempt?: CodexMcpLoginAttempt;
    timer?: number;
  }>());
  const codexSignInAttemptRef = useRef(0);
  const [codexSignIns, setCodexSignIns] = useState<
    Readonly<Record<string, CodexSignInPhase>>
  >({});
  const publishCodexSignIns = useCallback(() => {
    setCodexSignIns(Object.fromEntries(
      [...codexSignInsRef.current].map(([name, entry]) => [name, entry.phase]),
    ));
  }, []);
  /**
   * Codex logins started for each server that have not reported back yet,
   * counting any the operator has since called off.
   *
   * Older Codex versions identify completions only by server name. There
   * is no cancel request either, so a called-off login keeps running until
   * Codex times it out -- and its failure is indistinguishable from the retry
   * the row is waiting on. Only the count can tell them apart.
   */
  const codexLoginsOutstandingRef = useRef(new Map<string, number>());
  /** Why each Codex server's last sign-in failed, shown on its own row. */
  const [codexSignInErrors, setCodexSignInErrors] = useState<
    Readonly<Record<string, string>>
  >({});
  const setCodexSignInError = useCallback((name: string, error?: string) => {
    setCodexSignInErrors((current) => withKeyedMessage(current, name, error));
  }, []);
  /** Per server, a `finishLogin` waiting for Codex to report it started. */
  const startupWaitersRef = useRef(new Map<string, {
    resolve: () => void;
    timer: number;
  }>());
  const [removeCandidate, setRemoveCandidate] =
    useState<CodexMcpServerSummary>();
  const [notice, setNotice] = useState<ActionNotice>();
  // Escape answers as each dialog's Cancel does, which a connection change in
  // flight disables.
  const removeDialogRef = useModalDialog({
    open: removeCandidate !== undefined,
    onClose: () => setRemoveCandidate(undefined),
  });
  const connectionEditDialogRef = useModalDialog<HTMLFormElement>({
    open: connectionEdit !== undefined,
    onClose: () => {
      if (!connectionPending) {
        closeConnectionEdit();
      }
    },
  });
  const connectionRemoveDialogRef = useModalDialog({
    open: connectionRemoveCandidate !== undefined,
    onClose: () => {
      if (!connectionPending) setConnectionRemoveCandidate(undefined);
    },
  });
  const pluginStoreDialogRef = useModalDialog({
    open: storeView !== undefined,
    onClose: () => {
      if (!connectionPending) closePluginStore();
    },
  });
  const selectedProfile = props.snapshot.models.codex.profiles.profiles.find(
    (profile) => profile.selected,
  );
  const selectedCodexHome = selectedProfile?.codexHome
    ?? props.snapshot.models.codex.profiles.effectiveCodexHome;
  const activeProfile = activeCodexHome
    ? props.snapshot.models.codex.profiles.profiles.find(
        (profile) => normalizeCodexHome(profile.codexHome)
          === normalizeCodexHome(activeCodexHome),
      )
    : undefined;
  const profileChanged = Boolean(
    activeCodexHome
    && normalizeCodexHome(activeCodexHome)
      !== normalizeCodexHome(selectedCodexHome),
  );
  // A CODEX_HOME outside `<profile root>/<name>` matches no discovered
  // profile. Calling that "System default" would assert the store is
  // `~/.codex` when it demonstrably is not, so it is named for what it is.
  const activeProfileLabel = activeProfile?.displayName
    ?? (activeCodexHome ? "Custom CODEX_HOME" : "Loading...");
  // The System-default profile *is* `~/.codex`, so PwrAgent and a bare `codex`
  // share one store and there is no separation to warn about. Every other
  // home — a named profile or a custom CODEX_HOME — is fully isolated from it,
  // and an unrecognized home is exactly where the note matters most.
  const usesIsolatedCodexHome = Boolean(
    activeCodexHome && activeProfile?.name !== "",
  );
  const managedCodex = props.snapshot.runtime.tokenMiser?.managedCodex;

  const health = useMemo(() => countMcpServerHealth(servers), [servers]);
  const visibleServers = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return servers;
    return servers.filter((server) => matchesMcpFilter(server, needle));
  }, [filter, servers]);

  const setPendingAction = useCallback((action?: PendingAction) => {
    pendingActionRef.current = action;
    setPendingActionState(action);
  }, []);

  const endCodexSignIn = useCallback((name: string) => {
    const entry = codexSignInsRef.current.get(name);
    if (!entry) return;
    window.clearTimeout(entry.timer);
    codexSignInsRef.current.delete(name);
    publishCodexSignIns();
  }, [publishCodexSignIns]);

  /**
   * Stop waiting on a Codex sign-in that is still in the browser. Codex has no
   * request to call the login off, so this only releases the row; the login's
   * eventual report is counted out in `codexLoginsOutstandingRef`.
   */
  const cancelCodexSignIn = useCallback((name: string) => {
    if (codexSignInsRef.current.get(name)?.phase !== "browser") return;
    endCodexSignIn(name);
  }, [endCodexSignIn]);

  const cancelStartupWait = useCallback((name: string) => {
    const waiter = startupWaitersRef.current.get(name);
    if (!waiter) return;
    window.clearTimeout(waiter.timer);
    startupWaitersRef.current.delete(name);
    waiter.resolve();
  }, []);

  const waitForGlobalStartup = useCallback((name: string) => {
    cancelStartupWait(name);
    return new Promise<void>((resolve) => {
      const timer = window.setTimeout(() => {
        if (startupWaitersRef.current.get(name)?.timer === timer) {
          startupWaitersRef.current.delete(name);
        }
        resolve();
      }, LOGIN_STARTUP_WAIT_MS);
      startupWaitersRef.current.set(name, { resolve, timer });
    });
  }, [cancelStartupWait]);

  const loadServers = useCallback(async () => {
    if (!props.desktopApi?.listCodexMcpServers) {
      setNotice({
        kind: "error",
        text: "MCP management is unavailable in this build.",
      });
      setLoading(false);
      return false;
    }
    // `loading` starts true and is never raised again, for the reason
    // `loadConnections` gives: a refresh after one row's sign-in must not
    // remount a row that is still waiting on its own.
    try {
      const response = await props.desktopApi.listCodexMcpServers({
        detail: "toolsAndAuthOnly",
      });
      setActiveCodexHome(response.codexHome);
      setServers(response.servers);
      // A name that vanished (removed here, or edited out of `config.toml`)
      // would otherwise sit in the expanded set forever and silently re-open
      // the drawer if that name ever came back.
      setExpandedServers((current) => {
        if (current.size === 0) return current;
        const live = new Set(response.servers.map((server) => server.name));
        const next = new Set<string>();
        for (const name of current) {
          if (live.has(name)) next.add(name);
        }
        return next.size === current.size ? current : next;
      });
      return true;
    } catch (error) {
      setNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      setLoading(false);
    }
  }, [props.desktopApi]);

  const gatewaySetting = props.snapshot.general.mcpGatewayEnabled;
  const gatewayEnabled = gatewaySetting.value;
  // Counts readiness, not the availability switch. The shipped chip read
  // "2 of 2 on" while one of the two held no credentials and could not serve
  // a single tool, because `enabled` defaults to true for a connection that
  // has never been authorized.
  const readiness = useMemo(
    () =>
      summarizeMcpConnectionReadiness(
        connections.map((connection) =>
          resolveMcpConnectionSetup({ connection, gatewayEnabled }),
        ),
      ),
    [connections, gatewayEnabled],
  );
  const readinessChip = connectionsLoading
    ? "Loading..."
    : readiness.total === 0
      ? "None yet"
      // The switch masks every per-connection state, so counting readiness
      // under it would report setup work whose only remedy is the switch.
      : readiness.gatewayOff === readiness.total
        ? "Gateway off"
        : [
            `${readiness.ready} ready`,
            ...(readiness.parked ? [`${readiness.parked} parked`] : []),
            ...(readiness.needsSetup
              ? [`${readiness.needsSetup} to set up`]
              : []),
          ].join(" · ");

  // `background` is a re-read nobody asked for. Its failure must not replace
  // the notice an action just set; the next read reports a lasting problem.
  const loadConnections = useCallback(async (options: { background?: boolean } = {}) => {
    if (!props.desktopApi?.listMcpConnections) {
      setConnectionNotice({
        kind: "error",
        text: "PwrAgent-managed MCP connections are unavailable in this build.",
      });
      setConnectionsLoading(false);
      return false;
    }
    // `connectionsLoading` starts true and is never raised again. Raising it
    // on a refresh swapped the whole list for "Loading connections..." after
    // every action, which remounted each row -- closing its drawer and, now
    // that sign-ins run side by side, restarting another row's wait.
    try {
      const response = await props.desktopApi.listMcpConnections();
      setConnections(response.connections);
      return true;
    } catch (error) {
      if (options.background) return false;
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      setConnectionsLoading(false);
    }
  }, [props.desktopApi]);

  useEffect(() => {
    void loadServers();
    void loadConnections();
  }, [loadConnections, loadServers]);

  // Resolve favicons for remote HTTP connections on demand (never during
  // headless status listing), once per server URL in this session.
  const iconRequestedUrlsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const resolveIcons = props.desktopApi?.resolveMcpConnectionIcons;
    if (!resolveIcons) return;
    const pendingIds: string[] = [];
    for (const connection of connections) {
      if (
        connection.kind === "remote"
        && !isMcpIpcUrl(connection.serverUrl)
        && !connection.iconDataUrl
        && !iconRequestedUrlsRef.current.has(connection.serverUrl)
      ) {
        iconRequestedUrlsRef.current.add(connection.serverUrl);
        pendingIds.push(connection.id);
      }
    }
    if (pendingIds.length === 0) return;
    let active = true;
    void resolveIcons({ connectionIds: pendingIds }).then((result) => {
      if (!active || !result?.icons) return;
      const icons = result.icons;
      if (Object.keys(icons).length === 0) return;
      setConnections((current) => current.map((item) =>
        icons[item.id] && !item.iconDataUrl
          ? { ...item, iconDataUrl: icons[item.id] }
          : item));
    }).catch(() => undefined);
    return () => { active = false; };
  }, [connections, props.desktopApi]);

  // A connection an agent added, or a Sandboxer answer that changed, shows
  // without a manual refresh. This pane's own actions reload already; the
  // extra read is answered from main's caches.
  useEffect(
    () => props.desktopApi?.onMcpConnectionsChanged?.(
      () => void loadConnections({ background: true }),
    ),
    [loadConnections, props.desktopApi],
  );

  // Asked when the edit dialog opens for a local IPC connection, again each
  // time it reopens (a save may have replaced or removed the token), and
  // whenever this machine changes the connection while the dialog is open.
  const editingIpcConnectionId = connectionEdit
    && !connectionEdit.local
    && !connectionEdit.github
    && isMcpIpcUrl(connectionEdit.originalServerUrl)
    ? connectionEdit.connectionId
    : undefined;
  useEffect(() => {
    const api = props.desktopApi;
    const read = api?.readMcpIpcBearerTokenState;
    if (!editingIpcConnectionId || !read) return;
    const connectionId = editingIpcConnectionId;
    let current = true;
    let latest = 0;
    const ask = () => {
      const asked = ++latest;
      read({ connectionId }).then(
        ({ stored }) => {
          if (!current || asked !== latest) return;
          setIpcBearerTokenState({ connectionId, stored });
          // Remove is offered before the answer arrives. With nothing
          // stored, a removal marked meanwhile has nothing to remove.
          if (!stored) {
            setConnectionEdit((draft) =>
              draft?.connectionId === connectionId && draft.ipcBearerToken === ""
                ? { ...draft, ipcBearerToken: undefined }
                : draft,
            );
          }
        },
        // Unanswered (an older owner), the line claims neither.
        () => undefined,
      );
    };
    ask();
    const unsubscribe = api?.onMcpConnectionsChanged?.((event) => {
      if (event.connectionIds.includes(connectionId)) ask();
    });
    return () => {
      current = false;
      unsubscribe?.();
      setIpcBearerTokenState(undefined);
    };
  }, [editingIpcConnectionId, props.desktopApi]);

  useEffect(() => {
    const signIns = codexSignInsRef.current;
    const waiters = startupWaitersRef.current;
    return () => {
      for (const entry of signIns.values()) window.clearTimeout(entry.timer);
      for (const waiter of waiters.values()) window.clearTimeout(waiter.timer);
      waiters.clear();
    };
  }, []);

  /**
   * A Codex server signed in: reload Codex's MCP configuration so the server
   * restarts with the new credentials, then refresh the list. The row shows
   * this as its `starting` phase.
   *
   * How the start went is the row's own health line -- the refreshed list
   * carries the startup status and its error -- so only a reload that could
   * not happen is written here. A success needs no words: the row turns to
   * `Signed in` and lists its tools.
   */
  const finishLogin = useCallback(async (name: string, attempt: number) => {
    const entry = codexSignInsRef.current.get(name);
    if (entry?.attempt !== attempt) return;
    window.clearTimeout(entry.timer);
    codexSignInsRef.current.set(name, { attempt, phase: "starting" });
    publishCodexSignIns();
    const isCurrent = () =>
      codexSignInsRef.current.get(name)?.attempt === attempt;
    const fail = (message: string) => {
      if (!isCurrent()) return;
      endCodexSignIn(name);
      setCodexSignInError(name, message);
    };
    const codexHome = activeCodexHome;
    if (!props.desktopApi?.reloadCodexMcpServers) {
      fail("Signed in, but this build cannot reload MCP configuration.");
      return;
    }
    if (!codexHome) {
      fail("Signed in, but the active Codex profile is unavailable.");
      return;
    }
    const startup = waitForGlobalStartup(name);
    try {
      await props.desktopApi.reloadCodexMcpServers({ codexHome });
      await startup;
      await loadServers();
      if (isCurrent()) endCodexSignIn(name);
    } catch (error) {
      cancelStartupWait(name);
      fail(
        "Signed in, but reloading MCP configuration failed: "
        + (error instanceof Error ? error.message : String(error)),
      );
    }
  }, [
    activeCodexHome,
    cancelStartupWait,
    endCodexSignIn,
    loadServers,
    props.desktopApi,
    publishCodexSignIns,
    setCodexSignInError,
    waitForGlobalStartup,
  ]);

  useEffect(() => props.desktopApi?.onAgentEvent?.((event) => {
    if (event.notification.method === "mcpServer/startupStatus/updated") {
      const params = event.notification.params;
      const name = typeof params.name === "string"
        ? params.name
        : typeof params.serverName === "string"
          ? params.serverName
          : undefined;
      const status = readStartupStatus(params.status);
      const isGlobalStatus = typeof params.threadId !== "string" && Boolean(status);
      // Keep every row's health current, not just the one an action is
      // waiting on. Without this the pane only ever learns a startup status
      // while a sign-in is in flight, so a server that died on launch is
      // indistinguishable from one that publishes no tools.
      if (name && status && isGlobalStatus) {
        const error = typeof params.error === "string" ? params.error : undefined;
        setServers((current) => {
          let changed = false;
          const next = current.map((server) => {
            if (server.name !== name) return server;
            if (server.startupStatus === status && server.startupError === error) {
              return server;
            }
            changed = true;
            const { startupError: _dropped, ...rest } = server;
            return {
              ...rest,
              startupStatus: status,
              ...(error ? { startupError: error } : {}),
            };
          });
          return changed ? next : current;
        });
      }
      // `starting` is the normal precursor to a terminal status and must leave
      // the waiter armed. Disarming on it would clear the fallback timer
      // without resolving, and `finishLogin` would await a promise that can
      // never settle — wedging the row in its wait forever.
      if (!name || !status || status === "starting" || !isGlobalStatus) {
        return;
      }
      const waiter = startupWaitersRef.current.get(name);
      if (!waiter) return;
      window.clearTimeout(waiter.timer);
      startupWaitersRef.current.delete(name);
      waiter.resolve();
      return;
    }
    if (event.notification.method !== "mcpServer/oauthLogin/completed") {
      return;
    }
    const params = event.notification.params;
    const name = typeof params.name === "string"
      ? params.name
      : typeof params.serverName === "string"
        ? params.serverName
        : undefined;
    if (!name) return;
    // Thread-scoped logins complete on their thread, independently of this profile row.
    if (typeof params.threadId === "string") return;
    // Every profile report closes one login Codex was running for this server,
    // whether or not a row is still waiting on it.
    const outstanding = releaseCount(codexLoginsOutstandingRef.current, name);
    const entry = codexSignInsRef.current.get(name);
    if (entry?.phase !== "browser") return;
    const id = typeof params.loginId === "string" ? params.loginId : undefined;
    entry.providerAttempt?.onCompletion(id, () => {
      if (codexSignInsRef.current.get(name) !== entry) return;
      if (params.success === true) {
        void finishLogin(name, entry.attempt);
        return;
      }
      // Older profile-only servers report just a name. Their older timeout
      // must not dismiss the retry while two attempts remain outstanding.
      if (!id && outstanding > 1) return;
      endCodexSignIn(name);
      setCodexSignInError(name, typeof params.error === "string"
        ? `Sign-in failed: ${params.error}` : "Sign-in did not complete.");
    });
  }), [
    endCodexSignIn,
    finishLogin,
    props.desktopApi,
    setCodexSignInError,
  ]);

  const reloadConfig = async () => {
    if (
      !props.desktopApi?.reloadCodexMcpServers
      || pendingActionRef.current
      || profileChanged
      || !activeCodexHome
    ) return;
    setPendingAction({ kind: "reload", name: "MCP configuration" });
    setNotice({ kind: "working", text: "Reloading MCP configuration..." });
    try {
      await props.desktopApi.reloadCodexMcpServers({
        codexHome: activeCodexHome,
      });
      if (await loadServers()) {
        setNotice({
          kind: "success",
          text: "MCP configuration reloaded. Loaded threads use it on their next turn.",
        });
      }
    } catch (error) {
      setNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPendingAction(undefined);
    }
  };

  const signIn = async (server: CodexMcpServerSummary) => {
    const name = server.name;
    const codexHome = activeCodexHome;
    if (
      !props.desktopApi?.startCodexMcpServerLogin
      || codexSignInsRef.current.has(name)
      || pendingActionRef.current
      || profileChanged
      || !codexHome
    ) return;
    codexSignInAttemptRef.current += 1;
    const attempt = codexSignInAttemptRef.current;
    const isCurrent = () =>
      codexSignInsRef.current.get(name)?.attempt === attempt;
    const timer = window.setTimeout(() => {
      if (!isCurrent()) return;
      endCodexSignIn(name);
      setCodexSignInError(name, "Sign-in timed out. You can try again.");
    }, OAUTH_LOGIN_WAIT_MS);
    const providerAttempt = new CodexMcpLoginAttempt();
    codexSignInsRef.current.set(name, { attempt, phase: "browser", timer, providerAttempt });
    publishCodexSignIns();
    setCodexSignInError(name);
    // Counted before the request, so a called-off login that reports while
    // this one is still being started is not mistaken for this one.
    const outstanding = codexLoginsOutstandingRef.current;
    outstanding.set(name, (outstanding.get(name) ?? 0) + 1);
    try {
      const result = await props.desktopApi.startCodexMcpServerLogin({
        codexHome,
        name,
      });
      providerAttempt.bind(result.loginId);
      // Called off before the link arrived: there is nothing to open.
      if (!isCurrent() || codexSignInsRef.current.get(name)?.phase !== "browser") return;
      window.open(result.authorizationUrl, "_blank", "noopener,noreferrer");
    } catch (error) {
      // No login started, so none will report.
      releaseCount(outstanding, name);
      if (!isCurrent()) return;
      endCodexSignIn(name);
      setCodexSignInError(
        name,
        `Sign-in failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const removeServer = async () => {
    const server = removeCandidate;
    if (
      !server
      || !props.desktopApi?.removeCodexMcpServer
      || pendingActionRef.current
      || profileChanged
      || !activeCodexHome
    ) return;
    setPendingAction({ kind: "remove", name: server.name });
    setNotice({ kind: "working", text: `Removing ${server.name}...` });
    try {
      await props.desktopApi.removeCodexMcpServer({
        codexHome: activeCodexHome,
        name: server.name,
      });
      setRemoveCandidate(undefined);
      // Keyed by name, so a server added back under it would inherit it.
      setCodexSignInError(server.name);
      if (await loadServers()) {
        setNotice({
          kind: "success",
          text: `${server.name} was removed from this Codex profile.`,
        });
      }
    } catch (error) {
      setNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setPendingAction(undefined);
    }
  };

  const toggleServer = (name: string) => {
    setExpandedServers((current) => {
      const next = new Set(current);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  };

  /**
   * Give up on a sign-in that left for the browser and never came back.
   *
   * There is nothing here to abort: the round trip belongs to the browser and
   * to the callback listener in the main process, which gives up on its own
   * after five minutes. What the operator is stuck behind is the row's wait,
   * which stands in for its Authorize, Edit, and Remove -- including the
   * Authorize that would issue a fresh link. So this drops the attempt, and
   * the abandoned one lands on a stale attempt and says nothing.
   *
   * The main process is told as well, so the abandoned listener stops holding
   * its port and a retry starts from a clean callback rather than racing the
   * one the operator walked away from.
   */
  const cancelAuthorization = async (connection: McpConnectionStatus) => {
    if (!authorizationsRef.current.delete(connection.id)) return;
    publishAuthorizing();
    const cancellation = (async () => {
      try {
        await props.desktopApi?.cancelMcpConnectionAuthorization?.({
          connectionId: connection.id,
        });
      } catch {
        // Releasing the row is the whole point, and it already happened. A
        // listener that outlives this call times out on its own.
      }
    })();
    cancellationsRef.current.set(connection.id, cancellation);
    await cancellation;
    if (cancellationsRef.current.get(connection.id) === cancellation) {
      cancellationsRef.current.delete(connection.id);
    }
    await loadConnections();
  };

  /**
   * Sign a connection in, on its own row.
   *
   * The wait and its outcome both belong to the row that asked: the row shows
   * the wait with its Cancel beside it, and a failure is written under the
   * row. A success needs no words -- the row turns to `Signed in` and lists
   * its tools -- and announcing it in the card's notice would push every row
   * down at the moment the operator is reading one of them.
   */
  const authorizeConnection = async (
    connection: McpConnectionStatus,
    continueCreate = false,
  ) => {
    // The refs, not the state: two clicks in one tick both read state that
    // React has not flushed yet, and both start a browser round trip.
    if (
      authorizationsRef.current.has(connection.id)
      || (connectionPendingRef.current && !continueCreate)
    ) return;
    authorizationAttemptRef.current += 1;
    const attempt = authorizationAttemptRef.current;
    const isCurrent = () =>
      authorizationsRef.current.get(connection.id) === attempt;
    authorizationsRef.current.set(connection.id, attempt);
    publishAuthorizing();
    setAuthorizationError(connection.id);
    try {
      await cancellationsRef.current.get(connection.id);
      if (!isCurrent()) return;
      const connectLocal = connection.kind === "pwrgit"
        ? props.desktopApi?.connectPwrGit
        : connection.kind === "pwrsnap" ? props.desktopApi?.connectPwrSnap : undefined;
      if (connectLocal) {
        const response = await connectLocal();
        if (response.outcome !== "connected") {
          throw new Error(
            response.status.detail
            ?? `Open ${connection.displayName} and enable Local Agent Access, then try again.`,
          );
        }
      } else {
        if (!props.desktopApi?.authorizeMcpConnection) {
          throw new Error("MCP authorization is unavailable in this build.");
        }
        await props.desktopApi.authorizeMcpConnection({
          connectionId: connection.id,
        });
      }
      await loadConnections();
      if (!isCurrent()) return;
      setSignIns((current) => ({
        ...current,
        [connection.id]: (current[connection.id] ?? 0) + 1,
      }));
    } catch (error) {
      if (!isCurrent()) return;
      setAuthorizationError(
        connection.id,
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      if (isCurrent()) {
        authorizationsRef.current.delete(connection.id);
        publishAuthorizing();
      }
    }
  };

  /**
   * Check the endpoint before a record exists for it.
   *
   * `create` persists first and authorizes second, so a typo, a stdio
   * command line, or a bearer-token server each produced a saved row and a
   * raw OAuth error. Probing first means nothing is written until the screen
   * can say what it found.
   */
  const checkConnection = async (overrideDraft?: RemoteConnectionDraft) => {
    if (connectionPending || !props.desktopApi?.probeMcpConnection) return;
    const activeDraft = overrideDraft ?? remoteDraft;
    setConnectionPending({ kind: "probe" });
    setConnectionNotice(undefined);
    try {
      const headers = !isMcpIpcUrl(connectionUrl)
        ? remoteHeadersInput(activeDraft.headers)
        : [];
      const result = await props.desktopApi.probeMcpConnection({
        serverUrl: connectionUrl,
        ...(headers.length > 0 ? { headers } : {}),
      });
      setProbe(result);
      if (result.ok && !connectionName.trim() && result.serverName) {
        setConnectionName(result.serverName);
      }
      if (result.ok && result.requiresCustomOAuthClient) {
        setRemoteOAuthExpanded(true);
        setRemoteOAuthRevealed(true);
        window.requestAnimationFrame(() => {
          remoteClientIdRef.current?.scrollIntoView?.({ block: "nearest" });
          remoteClientIdRef.current?.focus();
        });
      }
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const createConnection = async () => {
    if (connectionPending || !props.desktopApi?.createMcpConnection) return;
    if (!probe?.ok || probe.requiresHeaders || Boolean(remoteProbeNeedsIssuerPin(probe, remoteDraft))) {
      await checkConnection();
      return;
    }
    setConnectionPending({ kind: "create" });
    setConnectionNotice({
      kind: "working",
      text: `Adding ${connectionName.trim() || "MCP connection"}...`,
    });
    try {
      const ipc = isMcpIpcUrl(probe.serverUrl);
      const headers = !ipc ? remoteHeadersInput(remoteDraft.headers) : [];
      const oauthClient = !ipc && probe.authMode === "oauth"
        ? remoteOAuthClientInput(remoteDraft.oauthClient, false) ?? undefined
        : undefined;
      const response = await props.desktopApi.createMcpConnection({
        displayName: connectionName,
        // The probe resolves discovery redirects, so store what it reached
        // rather than what was typed.
        serverUrl: probe.serverUrl,
        ...(!ipc && probe.authMode === "none" ? { authMode: "none" as const } : {}),
        ...(headers.length > 0 ? { headers } : {}),
        ...(oauthClient ? { oauthClient } : {}),
        ...(ipc && ipcBearerToken ? { ipcBearerToken } : {}),
      });
      setConnectionName("");
      setConnectionUrl("");
      setIpcBearerToken("");
      setRemoteDraft(emptyRemoteConnectionDraft());
      setRemoteOAuthExpanded(false);
      setRemoteOAuthRevealed(false);
      setRemoteFocusHeaderKey(undefined);
      setProbe(undefined);
      await loadConnections();
      // The sign-in that follows is carried by the new row, so the store
      // closes onto it.
      revealConnection(response.connection.id);
      setConnectionPending(undefined);
      // The new row carries the sign-in from here, so "Adding..." is done.
      setConnectionNotice(undefined);
      if (response.connection.authMode === "oauth") await authorizeConnection(response.connection, true);
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
      setConnectionPending(undefined);
    }
  };

  /**
   * Start the local command once, read its tools, and stop it. Nothing is
   * saved, so a wrong path or a server that exits says so before a row
   * exists for it.
   */
  const testLocalConnection = async () => {
    if (connectionPending || !props.desktopApi?.testMcpStdioConnection) return;
    setConnectionPending({ kind: "testLocal" });
    setConnectionNotice(undefined);
    try {
      const result = await props.desktopApi.testMcpStdioConnection({
        stdio: localCommandLaunchInput(localDraft),
      });
      setLocalTest(result);
      if (result.ok && !connectionName.trim() && result.serverName) {
        setConnectionName(result.serverName);
      }
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const createLocalConnection = async () => {
    if (connectionPending || !props.desktopApi?.createMcpConnection) return;
    const name = connectionName.trim();
    setConnectionPending({ kind: "create" });
    setConnectionNotice({ kind: "working", text: `Adding ${name}...` });
    try {
      const response = await props.desktopApi.createMcpConnection({
        displayName: name,
        stdio: localCommandLaunchInput(localDraft),
      });
      setConnectionName("");
      setLocalDraft(emptyLocalCommandDraft());
      setLocalTest(undefined);
      await loadConnections();
      revealConnection(response.connection.id);
      setConnectionNotice({
        kind: "success",
        text: `${name} was added. Offer it to threads, or turn it on in a thread's MCP panel.`,
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  /**
   * Read the GitHub CLI sign-in for `host`, discovered enterprise hosts, and
   * look for github-mcp-server. Runs when the GitHub option opens, when the
   * chosen host changes, and on Check again; nothing is saved.
   */
  const inspectGithub = useCallback(async (options: {
    host?: string;
    command?: string;
    discoverOnly?: boolean;
    refreshDiscovery?: boolean;
  } = {}) => {
    const inspect = props.desktopApi?.inspectGithubMcpSetup;
    if (!inspect) return;
    const seq = ++githubInspectSeqRef.current;
    setGithubInspecting(true);
    try {
      const request = {
        ...(options.host ? { host: options.host } : {}),
        ...(options.command?.trim() ? { command: options.command.trim() } : {}),
        ...(options.discoverOnly ? { discoverOnly: true } : {}),
        ...(options.refreshDiscovery ? { refreshDiscovery: true } : {}),
      };
      const result = await (Object.keys(request).length > 0 ? inspect(request) : inspect());
      if (seq !== githubInspectSeqRef.current) return;
      setGithubInspect(result);
      if (result.discovery === "ready" && result.enterpriseHosts) {
        const hosts = result.enterpriseHosts.map((entry) => entry.host);
        writeCachedGithubEnterpriseHosts(hosts);
        setCachedEnterpriseHosts(hosts);
      }
    } catch (error) {
      if (seq !== githubInspectSeqRef.current) return;
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (seq === githubInspectSeqRef.current) setGithubInspecting(false);
    }
  }, [props.desktopApi]);

  const activeGithubInspectHost = connectionEdit?.github
    ? githubMcpHost({ host: connectionEdit.github.draft.host })
    : githubEnterpriseOpen
      ? (githubDraft.host.trim() || undefined)
      : githubPublicOpen
        ? GITHUB_MCP_PUBLIC_HOST
        : undefined;
  const activeGithubInspectCommand = connectionEdit?.github
    ? connectionEdit.github.draft.command
    : githubSetupOpen
      ? githubDraft.command
      : "";
  const showGithubForm = githubSetupOpen || Boolean(connectionEdit?.github);
  const lastInspectedKeyRef = useRef<string | undefined>(undefined);
  const githubEnterpriseDiscoveredRef = useRef(false);
  useEffect(() => {
    if (!showGithubForm) {
      lastInspectedKeyRef.current = undefined;
      githubEnterpriseDiscoveredRef.current = false;
      return;
    }
    const discoverOnly = githubEnterpriseOpen && !activeGithubInspectHost;
    if (discoverOnly && githubEnterpriseDiscoveredRef.current) {
      lastInspectedKeyRef.current = undefined;
      return;
    }
    const key = discoverOnly
      ? "github-enterprise\u0000discover"
      : `${storeView ?? "edit"}\u0000${activeGithubInspectHost ?? ""}`;
    if (lastInspectedKeyRef.current === key) return;
    lastInspectedKeyRef.current = key;
    if (discoverOnly) githubEnterpriseDiscoveredRef.current = true;
    void inspectGithub({
      ...(activeGithubInspectHost ? { host: activeGithubInspectHost } : {}),
      ...(activeGithubInspectCommand.trim() ? { command: activeGithubInspectCommand } : {}),
      ...(discoverOnly ? { discoverOnly: true } : {}),
    });
  }, [activeGithubInspectCommand, activeGithubInspectHost, githubEnterpriseOpen, inspectGithub, showGithubForm, storeView]);

  // Once enterprise discovery resolves on a fresh Enterprise view with no
  // prefilled host, pick the first discovered host that has no connection yet;
  // otherwise keep "Another host" and focus its input.
  useEffect(() => {
    if (!githubEnterpriseOpen || !githubEnterpriseNeedsDefaultHostRef.current) return;
    if (githubInspecting || !githubInspect) return;
    githubEnterpriseNeedsDefaultHostRef.current = false;
    const discovered = githubInspect.enterpriseHosts ?? [];
    if (discovered.length === 0) {
      window.setTimeout(() => githubHostInputRef.current?.focus(), 0);
      return;
    }
    const addedHosts = new Set(
      connections
        .filter((connection) => connection.kind === "github")
        .map((connection) => githubMcpHost(connection.github)),
    );
    const firstUnadded = discovered.find((entry) => !addedHosts.has(entry.host));
    if (firstUnadded) {
      setGithubDraft((current) => {
        if (current.host || current.hostInput.trim()) return current;
        return emptyGithubConnectionDraft({
          host: firstUnadded.host,
          hostChoice: firstUnadded.host,
        });
      });
    } else {
      setGithubDraft((current) => ({ ...current, hostChoice: "__another__" }));
      window.setTimeout(() => githubHostInputRef.current?.focus(), 0);
    }
  }, [connections, githubEnterpriseOpen, githubInspect, githubInspecting]);

  /**
   * The Sandboxer suggestion's Connect: switch to the hosted service and
   * start its browser sign-in, as the full row's Connect Sandboxer does.
   */
  const connectSandboxerHosted = async (connection: McpConnectionStatus) => {
    const change = props.desktopApi?.setSandboxerTransport;
    if (!change || connectionPending) return;
    try {
      await change({ transport: "hosted" });
      await loadConnections();
      void authorizeConnection(connection);
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  /** Open the plugin store at GitHub's or GitHub Enterprise's setup form. */
  const openGithubSetup = (prefill: GithubSetupPrefill | string = {}) => {
    const options: GithubSetupPrefill = typeof prefill === "string"
      ? { name: prefill }
      : prefill;
    const isEnterprise = Boolean(
      options.enterprise
      || (options.host && options.host !== GITHUB_MCP_PUBLIC_HOST),
    );
    const targetView: PluginStoreView = isEnterprise ? "github-enterprise" : "github";
    const name = options.name ?? "";
    const focusTarget: "name" | "host" | "test" = isEnterprise
      ? options.host
        ? (name.trim() ? "test" : "name")
        : "host"
      : (name.trim() && options.host ? "test" : "name");
    setGithubSetupFocusRequest((current) => ({ seq: current.seq + 1, target: focusTarget }));
    setConnectionNotice(undefined);
    if (storeView === targetView && !options.host) {
      // Already open on this view: keep what was entered, and only fill an empty name.
      if (name && !githubName.trim()) setGithubName(name);
      return;
    }
    setGithubName(name);
    githubAutoFilledNameRef.current = undefined;
    setGithubImportedTokenDropped(Boolean(options.importedTokenDropped));
    githubEnterpriseNeedsDefaultHostRef.current = isEnterprise && !options.host;
    setGithubDraft(emptyGithubConnectionDraft({
      host: isEnterprise ? (options.host ?? "") : GITHUB_MCP_PUBLIC_HOST,
      hostInput: isEnterprise && options.host ? options.host : "",
      hostChoice: isEnterprise ? (options.host ? "__another__" : "__another__") : GITHUB_MCP_PUBLIC_HOST,
      ...(options.server ? { server: options.server } : {}),
      ...(options.command ? { command: options.command } : {}),
    }));
    setGithubTest(undefined);
    lastInspectedKeyRef.current = undefined;
    githubEnterpriseDiscoveredRef.current = false;
    setGithubInspect(undefined);
    setStoreView(targetView);
  };

  const resetGithubSetup = () => {
    setGithubName("");
    githubAutoFilledNameRef.current = undefined;
    setGithubImportedTokenDropped(false);
    githubEnterpriseNeedsDefaultHostRef.current = false;
    setGithubDraft(emptyGithubConnectionDraft());
    setGithubTest(undefined);
  };

  const openPluginStore = (view: PluginStoreView = "catalog") => {
    setConnectionNotice(undefined);
    setStoreQuery("");
    setStoreView(view);
  };

  /** Back to the catalog from GitHub's form or the custom-server form. */
  const showStoreCatalog = () => {
    if (githubSetupOpen) resetGithubSetup();
    setStoreView("catalog");
  };

  const closePluginStore = () => {
    if (githubSetupOpen) resetGithubSetup();
    setStoreView(undefined);
  };

  /** Close the store and bring a row into view, as a tile's Show does. */
  const revealConnection = (connectionId: string) => {
    closePluginStore();
    setRevealConnectionId(connectionId);
  };

  useEffect(() => {
    if (!githubSetupFocusRequest.seq) return;
    const field = githubSetupFocusRequest.target === "host"
      ? (githubHostInputRef.current ?? githubSetupNameRef.current)
      : githubSetupFocusRequest.target === "test"
        ? (githubTestButtonRef.current ?? githubSetupNameRef.current)
        : githubSetupNameRef.current;
    field?.focus();
    field?.scrollIntoView?.({ block: "nearest" });
  }, [githubSetupFocusRequest]);

  // Moving between store pages unmounts the control that was pressed, so
  // focus goes to the new page's first control. GitHub's form has its own
  // request above, which lands on its Host, Name, or Test control.
  useEffect(() => {
    if (storeView === undefined || storeView === "github" || storeView === "github-enterprise") return;
    pluginStoreDialogRef.current
      ?.querySelector<HTMLElement>(".plugin-store__body textarea, .plugin-store__body button:not(:disabled), .plugin-store__body input")
      ?.focus();
  }, [pluginStoreDialogRef, storeView]);

  /**
   * A revealed row to scroll up again once the Codex list below loads, and
   * where the settings pane stood just after the reveal scrolled it.
   */
  const realignRevealedRowRef = useRef<{ row: HTMLElement; scrollTop: number | undefined }>(undefined);

  // Declared after the store's dialog hook, whose cleanup returns focus to
  // the Plugin store button when the store closes; this then moves it on to
  // the row the store added or pointed at. Every caller reloads the list
  // before asking, so a row that is not listed now is given up rather than
  // left waiting: a later reload must not pull focus to it out of the blue.
  useEffect(() => {
    if (storeView !== undefined || !revealConnectionId) return;
    const row = Array.from(
      connectionListRef.current?.querySelectorAll<HTMLElement>("[data-connection-id]") ?? [],
    ).find((element) => element.dataset.connectionId === revealConnectionId);
    setRevealConnectionId(undefined);
    if (!row) return;
    setHighlightConnectionId(revealConnectionId);
    scrollRowToTop(row);
    // The row's own next step when it marks one, else its first control.
    (row.querySelector<HTMLElement>("[data-reveal-focus]:not(:disabled)")
      ?? row.querySelector<HTMLElement>("button"))?.focus();
    if (loading) {
      realignRevealedRowRef.current = {
        row,
        scrollTop: row.closest(".settings-content")?.scrollTop,
      };
    }
  }, [connections, loading, revealConnectionId, storeView]);

  // While the Codex section below still reads "Loading", the pane can be too
  // short to bring a low row up to the top, and the scroll above stops at
  // the bottom edge. Once that list fills in, finish the scroll, unless the
  // operator has already scrolled the pane or moved focus out of the row.
  useEffect(() => {
    const pending = realignRevealedRowRef.current;
    if (loading || !pending) return;
    realignRevealedRowRef.current = undefined;
    const { row } = pending;
    if (!row.isConnected || !row.contains(document.activeElement)) return;
    if (row.closest(".settings-content")?.scrollTop !== pending.scrollTop) return;
    scrollRowToTop(row);
  }, [loading]);

  // Sandboxer's store page closes onto its row once it works, as adding
  // GitHub or a custom server does.
  const sandboxerConfiguredId = connections.find(
    (connection) => connection.kind === "sandboxer" && connection.configured,
  )?.id;
  useEffect(() => {
    if (storeView !== "sandboxer" || !sandboxerConfiguredId) return;
    setStoreView(undefined);
    setRevealConnectionId(sandboxerConfiguredId);
  }, [sandboxerConfiguredId, storeView]);

  // A route that names a row is honored once the list has loaded, and once
  // per route: a later reload must not pull focus back to it.
  const routeRevealRef = useRef<string | undefined>(undefined);
  const routeRevealConnectionId = props.revealConnectionId;
  useEffect(() => {
    if (!routeRevealConnectionId) {
      routeRevealRef.current = undefined;
      return;
    }
    if (connectionsLoading || routeRevealRef.current === routeRevealConnectionId) return;
    routeRevealRef.current = routeRevealConnectionId;
    setRevealConnectionId(routeRevealConnectionId);
  }, [connectionsLoading, routeRevealConnectionId]);

  useEffect(() => {
    if (!highlightConnectionId) return;
    const timer = window.setTimeout(() => setHighlightConnectionId(undefined), REVEAL_HIGHLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [highlightConnectionId]);

  /** Sign in, read the tools and skills, and disconnect. Saves nothing. */
  const testGithubConnection = async () => {
    if (connectionPending || !props.desktopApi?.testGithubMcpConnection) return;
    if (githubEnterpriseOpen && !githubDraft.host.trim()) {
      setGithubTest({ ok: false, problem: "invalid", message: "Choose a host." });
      return;
    }
    setConnectionPending({ kind: "testLocal" });
    setConnectionNotice(undefined);
    try {
      const result = await props.desktopApi.testGithubMcpConnection({
        github: githubConnectionInput(githubDraft),
      });
      setGithubTest(result);
      if (result.ok && !githubName.trim()) {
        const suggested = suggestGithubConnectionName(
          githubDraft.host,
          githubEnterpriseOpen,
          connections.map((connection) => connection.displayName),
        );
        githubAutoFilledNameRef.current = suggested;
        setGithubName(suggested);
      }
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const createGithubConnection = async () => {
    if (connectionPending || !props.desktopApi?.createMcpConnection) return;
    if (githubEnterpriseOpen && !githubDraft.host.trim()) {
      setGithubTest({ ok: false, problem: "invalid", message: "Choose a host." });
      return;
    }
    const name = githubName.trim() || suggestGithubConnectionName(
      githubDraft.host,
      githubEnterpriseOpen,
      connections.map((connection) => connection.displayName),
    );
    setConnectionPending({ kind: "create" });
    setConnectionNotice({ kind: "working", text: `Adding ${name}...` });
    try {
      const response = await props.desktopApi.createMcpConnection({
        displayName: name,
        github: githubConnectionInput(githubDraft),
      });
      // Reload first, so the store closes onto a list that already has the
      // new row, then bring that row into view.
      await loadConnections();
      revealConnection(response.connection.id);
      setConnectionNotice({
        kind: "success",
        text: `${name} was added. Offer it to threads, or turn it on in a thread's MCP panel.`,
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  /** Test an edited GitHub connection, with its stored token when the field is blank. */
  const testGithubEdit = async () => {
    const draft = connectionEdit;
    if (!draft?.github || connectionPending || !props.desktopApi?.testGithubMcpConnection) return;
    setConnectionPending({ kind: "testLocal", connectionId: draft.connectionId });
    try {
      setGithubEditTest(await props.desktopApi.testGithubMcpConnection({
        github: githubConnectionInput(draft.github.draft),
        connectionId: draft.connectionId,
      }));
    } catch (error) {
      setGithubEditTest({
        ok: false,
        problem: "failed",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  /** Test an edited local command, with the stored secrets for blank fields. */
  const testConnectionEdit = async () => {
    const draft = connectionEdit;
    if (
      !draft?.local
      || connectionPending
      || !props.desktopApi?.testMcpStdioConnection
    ) {
      return;
    }
    setConnectionPending({ kind: "testLocal", connectionId: draft.connectionId });
    try {
      setConnectionEditTest(await props.desktopApi.testMcpStdioConnection({
        stdio: localCommandLaunchInput(draft.local.draft),
        connectionId: draft.connectionId,
      }));
    } catch (error) {
      setConnectionEditTest({
        ok: false,
        problem: "spawn_failed",
        message: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const closeConnectionEdit = () => {
    setConnectionEdit(undefined);
    setConnectionEditTest(undefined);
    setGithubEditTest(undefined);
    githubInspectSeqRef.current += 1;
    lastInspectedKeyRef.current = undefined;
    setGithubInspect(undefined);
    setGithubInspecting(false);
  };

  const saveConnectionEdit = async () => {
    const draft = connectionEdit;
    if (!draft || connectionPending || !props.desktopApi?.updateMcpConnection) {
      return;
    }
    setConnectionPending({ kind: "update", connectionId: draft.connectionId });
    try {
      await props.desktopApi.updateMcpConnection(draft.github
        ? {
            connectionId: draft.connectionId,
            displayName: draft.displayName,
            github: githubConnectionInput(draft.github.draft),
          }
        : draft.local
        ? {
            connectionId: draft.connectionId,
            displayName: draft.displayName,
            stdio: localCommandLaunchInput(draft.local.draft),
          }
        : {
            connectionId: draft.connectionId,
            displayName: draft.displayName,
            serverUrl: draft.serverUrl,
            ...(draft.autoReauthorize !== draft.originalAutoReauthorize ? { autoReauthorize: draft.autoReauthorize } : {}),
            ...(draft.remote && !isMcpIpcUrl(draft.serverUrl)
              ? {
                  headers: remoteHeadersInput(draft.remote.draft.headers),
                  ...(draft.remote.authMode === "oauth"
                    ? (() => {
                        const oauthClient = remoteOAuthClientInput(
                          draft.remote.draft.oauthClient,
                          draft.remote.hadOAuthClient,
                        );
                        return oauthClient !== undefined ? { oauthClient } : {};
                      })()
                    : {}),
                }
              : {}),
            // Blank keeps the stored token, as the line under the box says;
            // only an explicit Remove ("") or a real token changes it. Main
            // trims, so spaces alone would otherwise delete it.
            ...(draft.ipcBearerToken === undefined
              || (draft.ipcBearerToken !== "" && !draft.ipcBearerToken.trim())
              ? {}
              : { ipcBearerToken: draft.ipcBearerToken }),
          });
      closeConnectionEdit();
      // A failed sign-in describes the server it was attempted against.
      if (editDraftRepointsServer(draft) && !isMcpIpcUrl(draft.serverUrl)) {
        setAuthorizationError(draft.connectionId);
      }
      await loadConnections();
      setConnectionNotice({
        kind: "success",
        // Re-pointing drops the credentials the old server issued, so say so
        // rather than letting the row look merely renamed.
        text: editDraftRepointsServer(draft)
          ? `${draft.displayName} now points at a different server.${isMcpIpcUrl(draft.serverUrl) ? " Approve a new session in the server app if required." : " Authorize it again."}`
          : (draft.local?.runningIn ?? draft.github?.runningIn ?? 0) > 0
            ? `${draft.displayName} was updated. Threads using it get the new version on their next tool call.`
            : `${draft.displayName} was updated.`,
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const disconnectConnection = async (connection: McpConnectionStatus) => {
    if (connectionPending || !props.desktopApi?.disconnectMcpConnection) return;
    setConnectionPending({
      kind: "disconnect",
      connectionId: connection.id,
    });
    try {
      await props.desktopApi.disconnectMcpConnection({
        connectionId: connection.id,
      });
      await loadConnections();
      setConnectionNotice({
        kind: "success",
        text: `${connection.displayName} credentials were removed.`,
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const setConnectionAvailability = async (
    connection: McpConnectionStatus,
    enabled: boolean,
  ) => {
    if (connectionPending || !props.desktopApi?.setMcpConnectionEnabled) return;
    setConnectionPending({ kind: "availability", connectionId: connection.id });
    try {
      await props.desktopApi.setMcpConnectionEnabled({
        connectionId: connection.id,
        enabled,
      });
      await loadConnections();
      setConnectionNotice({
        kind: "success",
        text: enabled
          ? `${connection.displayName} is available to threads again.`
          // Turning a connection off closes its live bridges, so say that
          // rather than letting a running thread look unaffected.
          : `${connection.displayName} was turned off. Threads already using it lose it on their next turn.`,
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const setConnectionSelectForNewThreads = async (
    connection: McpConnectionStatus,
    selectForNewThreads: boolean,
  ) => {
    if (
      connectionPending
      || !props.desktopApi?.setMcpConnectionSelectForNewThreads
    ) return;
    setConnectionPending({
      kind: "newThreadDefault",
      connectionId: connection.id,
    });
    try {
      await props.desktopApi.setMcpConnectionSelectForNewThreads({
        connectionId: connection.id,
        selectForNewThreads,
      });
      await loadConnections();
      setConnectionNotice({
        kind: "success",
        // Both halves of "new threads only" are worth saying: a thread that
        // exists already does not suddenly gain a server, and one that is
        // about to be started does not lose one the operator picked.
        text: selectForNewThreads
          ? `New threads start with ${connection.displayName} selected. Existing threads are unchanged.`
          : `New threads start without ${connection.displayName}. Existing threads are unchanged.`,
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const setSandboxerCleanupOnPrClose = async (
    connection: McpConnectionStatus,
    enabled: boolean,
  ) => {
    if (
      connectionPending
      || !props.desktopApi?.setSandboxerCleanupOnPrClose
    ) return;
    setConnectionPending({
      kind: "sandboxerCleanup",
      connectionId: connection.id,
    });
    try {
      await props.desktopApi.setSandboxerCleanupOnPrClose({ enabled });
      await loadConnections();
      setConnectionNotice({
        kind: "success",
        text: enabled
          ? "PwrAgent stops or deletes a thread's sandboxes once all of its PRs merge or close."
          : "PwrAgent leaves sandboxes running when a thread's PRs merge or close.",
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const setLinearPasteImages = async (enabled: boolean) => {
    if (connectionPending || !props.desktopApi?.setLinearPasteImages) return;
    setConnectionPending({ kind: "linearPasteImages" });
    try {
      await props.desktopApi.setLinearPasteImages({ enabled });
      await loadConnections();
      setConnectionNotice({
        kind: "success",
        text: enabled
          ? "Images in text pasted from Linear are attached to the message."
          : "Text pasted from Linear is left as it is.",
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  const setConnectionToolApproval = async (
    connection: McpConnectionStatus,
    toolApproval: McpConnectionToolApproval,
  ) => {
    if (
      connectionPending
      || !props.desktopApi?.setMcpConnectionToolApproval
    ) return;
    setConnectionPending({
      kind: "toolApproval",
      connectionId: connection.id,
    });
    try {
      await props.desktopApi.setMcpConnectionToolApproval({
        connectionId: connection.id,
        toolApproval,
      });
      await loadConnections();
      setConnectionNotice({
        kind: "success",
        text: toolApproval === "approve"
          ? `${connection.displayName} runs every tool without asking.`
          : toolApproval === "prompt"
            ? `${connection.displayName} asks before every tool.`
            : `${connection.displayName} asks before tools that make changes.`,
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };

  /** Resolves false when nothing was saved, so a form can stay open. */
  const setConnectionProjectToolApproval = async (
    connection: McpConnectionStatus,
    repository: string,
    toolApproval: McpConnectionToolApproval | null,
    projectLabel: string,
  ): Promise<boolean> => {
    if (
      connectionPending
      || !props.desktopApi?.setMcpConnectionProjectToolApproval
    ) return false;
    setConnectionPending({
      kind: "toolApproval",
      connectionId: connection.id,
    });
    try {
      await props.desktopApi.setMcpConnectionProjectToolApproval({
        connectionId: connection.id,
        repository,
        toolApproval,
      });
      await loadConnections();
      setConnectionNotice({
        kind: "success",
        text: toolApproval === null
          ? `Threads in ${projectLabel} follow ${connection.displayName}'s Tool approval again.`
          : toolApproval === "approve"
            ? `${connection.displayName} runs every tool without asking in ${projectLabel}.`
            : toolApproval === "prompt"
              ? `${connection.displayName} asks before every tool in ${projectLabel}.`
              : `${connection.displayName} asks before tools that make changes in ${projectLabel}.`,
      });
      return true;
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      setConnectionPending(undefined);
    }
  };

  const removeConnection = async () => {
    const connection = connectionRemoveCandidate;
    if (
      !connection
      || connectionPending
      || !props.desktopApi?.removeMcpConnection
    ) return;
    setConnectionPending({ kind: "remove", connectionId: connection.id });
    try {
      await props.desktopApi.removeMcpConnection({
        connectionId: connection.id,
      });
      setConnectionRemoveCandidate(undefined);
      await loadConnections();
      setConnectionNotice({
        kind: "success",
        text: `${connection.displayName} was removed from this PwrAgent profile.`,
      });
    } catch (error) {
      setConnectionNotice({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setConnectionPending(undefined);
    }
  };
  const actionsDisabled = Boolean(pendingAction)
    || profileChanged
    || !activeCodexHome;
  // `Reload config` also goes dim while a load is in flight or the pane is
  // scoped to a stale profile. A dim button with no stated reason reads as a
  // defect, so the reason travels with it.
  const reloadDisabledReason = profileChanged
    ? "Restart PwrAgent before managing MCP servers for the newly selected Codex profile."
    : !activeCodexHome
      ? "The active Codex profile is still loading."
      : pendingAction
        ? `Waiting for ${pendingAction.name}.`
        : undefined;

  const renderConnectionRow = (
    connection: McpConnectionStatus,
    options: { sandboxerSetupOpen?: boolean } = {},
  ) => (
    <ManagedMcpConnectionRow
      key={connection.id}
      highlighted={highlightConnectionId === connection.id}
      sandboxerSetupInitiallyOpen={options.sandboxerSetupOpen === true}
      authorizationError={authorizationErrors[connection.id]}
      authorizing={authorizing.has(connection.id)}
      busy={connectionPending?.connectionId === connection.id}
      connection={connection}
      desktopApi={props.desktopApi}
      disabled={Boolean(connectionPending)}
      gatewayEnabled={gatewayEnabled}
      signIns={signIns[connection.id] ?? 0}
      onAuthorize={() => void authorizeConnection(connection)}
      onCancelAuthorization={() => void cancelAuthorization(connection)}
      onAvailabilityChange={
        props.desktopApi?.setMcpConnectionEnabled
          ? (enabled) =>
              void setConnectionAvailability(connection, enabled)
          : undefined
      }
      onSelectForNewThreadsChange={
        props.desktopApi?.setMcpConnectionSelectForNewThreads
          ? (selectForNewThreads) =>
              void setConnectionSelectForNewThreads(
                connection,
                selectForNewThreads,
              )
          : undefined
      }
      onToolApprovalChange={
        props.desktopApi?.setMcpConnectionToolApproval
          ? (toolApproval) =>
              void setConnectionToolApproval(connection, toolApproval)
          : undefined
      }
      onProjectToolApprovalChange={
        props.desktopApi?.setMcpConnectionProjectToolApproval
          ? async (repository, toolApproval, projectLabel) =>
              await setConnectionProjectToolApproval(
                connection,
                repository,
                toolApproval,
                projectLabel,
              )
          : undefined
      }
      onSandboxerCleanupOnPrCloseChange={
        connection.kind === "sandboxer"
        && props.desktopApi?.setSandboxerCleanupOnPrClose
          ? (enabled) =>
              void setSandboxerCleanupOnPrClose(connection, enabled)
          : undefined
      }
      onLinearPasteImagesChange={
        connection.linearPasteImages !== undefined
        && props.desktopApi?.setLinearPasteImages
          ? (enabled) => void setLinearPasteImages(enabled)
          : undefined
      }
      onChanged={loadConnections}
      onDisconnect={() => void disconnectConnection(connection)}
      onEdit={() => {
        const isRemoteHttp = connection.kind === "remote" && !isMcpIpcUrl(connection.serverUrl);
        const initialRemoteDraft = isRemoteHttp
          ? remoteConnectionDraftFromRecord(connection)
          : undefined;
        setConnectionEditOAuthExpanded(Boolean(connection.oauthClient));
        if (connection.github) {
          githubInspectSeqRef.current += 1;
          lastInspectedKeyRef.current = undefined;
          setGithubInspect(undefined);
          setGithubInspecting(true);
          setGithubEditTest(undefined);
        }
        setConnectionEdit({
          connectionId: connection.id,
          displayName: connection.displayName,
          serverUrl: connection.serverUrl,
          originalServerUrl: connection.serverUrl,
          ...(connection.kind === "remote" && connection.authMode === "oauth" ? {
            autoReauthorize: connection.autoReauthorize === true,
            originalAutoReauthorize: connection.autoReauthorize === true,
          } : {}),
          ...(initialRemoteDraft
            ? {
                remote: {
                  draft: initialRemoteDraft,
                  hadOAuthClient: Boolean(connection.oauthClient),
                  authMode: connection.authMode === "none" ? "none" : "oauth",
                },
              }
            : {}),
          ...(connection.stdio
            ? {
                local: {
                  draft: localCommandDraftFromLaunch(connection.stdio),
                  runningIn: connection.localProcesses ?? 0,
                },
              }
            : {}),
          ...(connection.github
            ? {
                github: {
                  draft: githubConnectionDraftFromSettings(connection.github),
                  runningIn: connection.localProcesses ?? 0,
                },
              }
            : {}),
        });
      }}
      onNotice={setConnectionNotice}
      onRemove={() => setConnectionRemoveCandidate(connection)}
    />
  );

  const applyQuickPasteDraft = (draft: ParsedMcpConnectionDraft) => {
    setConnectionNotice(undefined);
    setConnectionName(draft.suggestedName);
    if (draft.kind === "remote") {
      setConnectionAddKind("remote");
      setConnectionUrl(draft.serverUrl);
      setIpcBearerToken(draft.ipcBearerToken ?? "");
      const nextRemote = remoteConnectionDraftFromParsedRemote(draft);
      setRemoteDraft(nextRemote);
      setRemoteOAuthExpanded(hasConfiguredOAuthClient(nextRemote.oauthClient));
      setRemoteOAuthRevealed(false);
      setRemoteFocusHeaderKey(undefined);
      setProbe(undefined);
    } else {
      setConnectionAddKind("local");
      setLocalDraft(localCommandDraftFromParsedStdio(draft));
      setLocalTest(undefined);
    }
  };

  const batchCreatePastedDrafts = async (
    items: QuickPasteBatchItem[],
  ): Promise<QuickPasteBatchResult> => {
    const createApi = props.desktopApi?.createMcpConnection;
    if (!createApi || connectionPendingRef.current) {
      return {
        added: [],
        addedIndices: [],
        failed: items.map(({ index, draft }) => ({
          index,
          name: draft.suggestedName,
          error: !createApi
            ? "Adding MCP connections is unavailable in this build."
            : "Another connection change is already in progress.",
        })),
      };
    }
    setConnectionPending({ kind: "create" });
    const added: string[] = [];
    const addedIndices: number[] = [];
    const failed: Array<{ index: number; name: string; error: string }> = [];
    try {
      for (const { index, draft } of items) {
        try {
          if (draft.kind === "remote") {
            const headers = !isMcpIpcUrl(draft.serverUrl) && draft.headers.length > 0
              ? draft.headers.map((entry) => ({
                  name: entry.name,
                  secret: entry.secret,
                  value: entry.value,
                }))
              : undefined;
            await createApi({
              displayName: draft.suggestedName,
              serverUrl: draft.serverUrl,
              ...(headers ? { headers } : {}),
              ...(draft.oauthClient ? { oauthClient: draft.oauthClient } : {}),
              ...(draft.ipcBearerToken ? { ipcBearerToken: draft.ipcBearerToken } : {}),
            });
          } else {
            await createApi({
              displayName: draft.suggestedName,
              stdio: {
                command: draft.command,
                args: draft.args,
                ...(draft.cwd ? { cwd: draft.cwd } : {}),
                env: draft.env.map((entry) => ({
                  name: entry.name,
                  secret: entry.secret,
                  value: entry.value,
                })),
              },
            });
          }
          added.push(draft.suggestedName);
          addedIndices.push(index);
        } catch (error) {
          failed.push({
            index,
            name: draft.suggestedName,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      if (added.length > 0) {
        await loadConnections();
        setConnectionNotice({
          kind: "success",
          text: added.length === 1
            ? `${added[0]} was added.`
            : `Added ${added.length} MCP connections: ${added.join(", ")}.`,
        });
      }
      return { added, addedIndices, failed };
    } finally {
      setConnectionPending(undefined);
    }
  };

  const openCustomFromImportCandidate = (candidate: AgentMcpImportCandidate) => {
    setConnectionNotice(undefined);
    setConnectionName(candidate.suggestedName);
    if (candidate.kind === "remote") {
      setConnectionAddKind("remote");
      setConnectionUrl(candidate.serverUrl ?? "");
      setIpcBearerToken("");
      const nextRemote = remoteConnectionDraftFromImportPreview(candidate);
      setRemoteDraft(nextRemote);
      setRemoteOAuthExpanded(false);
      setRemoteOAuthRevealed(false);
      const firstEmptySecret = nextRemote.headers.find((entry) => entry.secret && !entry.value);
      setRemoteFocusHeaderKey(firstEmptySecret?.key);
      setProbe(undefined);
      if (firstEmptySecret) {
        setConnectionNotice({
          kind: "working",
          text: `Filled in from ${candidate.sourceLabel}. Paste the ${firstEmptySecret.name} value to finish.`,
        });
      }
    } else {
      setConnectionAddKind("local");
      setLocalDraft(localCommandDraftFromImportPreview(candidate));
      setLocalTest(undefined);
    }
    setStoreView("custom");
  };

  const agentImportAvailable = Boolean(props.desktopApi?.scanAgentMcpConfigs);

  const githubAvailable = Boolean(props.desktopApi?.testGithubMcpConnection);
  const githubConnections = connections.filter((connection) => connection.kind === "github");
  const githubSuggested = deriveGithubSuggestedState({
    githubAvailable,
    connections,
    discoveredEnterpriseHosts: cachedEnterpriseHosts,
  });
  const publicGithubConnections = githubConnections.filter(
    (connection) => githubMcpHost(connection.github) === GITHUB_MCP_PUBLIC_HOST,
  );
  const enterpriseGithubConnections = githubConnections.filter(
    (connection) => githubMcpHost(connection.github) !== GITHUB_MCP_PUBLIC_HOST,
  );
  const githubConnectionsByHost = new Map<string, string[]>();
  for (const connection of githubConnections) {
    const host = githubMcpHost(connection.github);
    const list = githubConnectionsByHost.get(host) ?? [];
    list.push(connection.displayName);
    githubConnectionsByHost.set(host, list);
  }
  const connectionOrder = orderManagedMcpConnections(connections);
  const installedConnections = connectionOrder.filter(
    (connection) => !isSuggestedMcpConnection(connection),
  );
  const suggestedConnections = connectionOrder.filter(isSuggestedMcpConnection);
  const suggestGithub = githubSuggested.suggestPublicGithub;
  const showEnterpriseAddRow = githubSuggested.showEnterpriseAddRow;
  const hasRealSuggestions = suggestedConnections.length > 0 || suggestGithub;
  const hasSuggestedBlock = hasRealSuggestions || showEnterpriseAddRow;
  const pwrSuiteConnection = (kind: "pwrsnap" | "pwrgit") =>
    connections.find((connection) => connection.kind === kind);
  const sandboxerConnection = connections.find((connection) => connection.kind === "sandboxer");
  // Search matches every word of the query against a tile's name and text.
  const storeQueryTerms = storeQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const storeMatches = (...fields: string[]) => {
    const text = fields.join(" ").toLowerCase();
    return storeQueryTerms.every((term) => text.includes(term));
  };
  const storePwrSuite = (["pwrsnap", "pwrgit"] as const)
    .map(pwrSuiteConnection)
    .filter((connection): connection is McpConnectionStatus => connection !== undefined)
    .filter((connection) => {
      const app = connection.kind === "pwrgit" ? "PwrGit" : "PwrSnap";
      return storeMatches(app, PWRSUITE_PLUGIN_SUMMARY[app]);
    });
  const storeGithub = githubAvailable
    && storeMatches("GitHub", STORE_TILE_TEXT.github.by, STORE_TILE_TEXT.github.description);
  const storeGithubEnterprise = githubAvailable
    && storeMatches(
      "GitHub Enterprise",
      STORE_TILE_TEXT.githubEnterprise.by,
      STORE_TILE_TEXT.githubEnterprise.description,
      STORE_TILE_TEXT.githubEnterprise.searchKeywords,
      ...githubSuggested.addedEnterpriseHosts,
      ...githubSuggested.unaddedDiscoveredHosts,
    );
  const storeSandboxer = sandboxerConnection
    && storeMatches("Sandboxer", STORE_TILE_TEXT.sandboxer.by, STORE_TILE_TEXT.sandboxer.description)
    ? sandboxerConnection
    : undefined;
  const storeTiles = {
    pwrSuite: storePwrSuite,
    github: storeGithub,
    githubEnterprise: storeGithubEnterprise,
    sandboxer: storeSandboxer,
    none: storeQueryTerms.length > 0 && !storePwrSuite.length && !storeGithub && !storeGithubEnterprise && !storeSandboxer,
  };

  /*
   * GitHub's setup opens in the plugin store, not as a third type in the
   * custom-server form: that form is for servers PwrAgent does not know. A
   * second account or a narrower token opens the same form, which first
   * names the GitHub connections that already exist for that host.
   */
  const activeSetupHost = githubEnterpriseOpen
    ? githubDraft.host.trim()
    : GITHUB_MCP_PUBLIC_HOST;
  const matchingHostConnections = activeSetupHost
    ? githubConnections.filter((connection) => githubMcpHost(connection.github) === activeSetupHost)
    : [];
  const githubNamePlaceholder = suggestGithubConnectionName(
    activeSetupHost,
    githubEnterpriseOpen,
    connections.map((connection) => connection.displayName),
  );
  const githubSetupForm = (
    <form
      aria-label={
        githubEnterpriseOpen
          ? (enterpriseGithubConnections.length ? "New GitHub Enterprise connection" : "Set up GitHub Enterprise")
          : (publicGithubConnections.length ? "New GitHub connection" : "Set up GitHub")
      }
      className="plugin-store__form"
      onSubmit={(event) => {
        event.preventDefault();
        if (githubTest?.ok) void createGithubConnection();
        else void testGithubConnection();
      }}
    >
      {matchingHostConnections.length ? (
        <div className="plugin-store__existing">
          <span className="plugin-store__existing-label">
            {githubEnterpriseOpen ? `Already added for ${activeSetupHost}` : "Already added"}
          </span>
          <ul className="plugin-store__existing-list">
            {matchingHostConnections.map((connection) => (
              <li key={connection.id}>
                <b>{connection.displayName}</b> {describeGithubMcpConnection(connection)}
              </li>
            ))}
          </ul>
          <span className="plugin-store__existing-hint">
            Add another for a second account, or a token with less access than your own.
          </span>
        </div>
      ) : null}
      <p className="settings-mcp-create__constraint">
        {githubEnterpriseOpen ? (
          <>
            GitHub&rsquo;s MCP server for your company&rsquo;s GitHub: an Enterprise Server or a
            GHE.com tenant. Test signs in to that host, lists the tools and skills, and
            disconnects.
          </>
        ) : (
          <>
            GitHub&rsquo;s MCP server, signed in with the account your GitHub CLI uses or a
            token you paste. Test signs in, lists the tools and skills, and disconnects. On
            GitHub Enterprise?
            <button
              className="button button--ghost settings-github__lede-action"
              disabled={Boolean(connectionPending)}
              type="button"
              onClick={() => openGithubSetup({
                enterprise: true,
                ...(githubName.trim() && githubName.trim() !== "GitHub" ? { name: githubName.trim() } : {}),
              })}
            >
              Set up an enterprise host
            </button>
          </>
        )}
      </p>
      <div className="settings-mcp-local settings-github">
        {githubEnterpriseOpen ? (
          <GithubEnterpriseHostField
            disabled={Boolean(connectionPending)}
            discoveredHosts={githubInspect?.enterpriseHosts ?? []}
            discovery={githubInspect?.discovery}
            draft={githubDraft}
            existingByHost={githubConnectionsByHost}
            hostInputRef={githubHostInputRef}
            onChange={(next) => {
              const hostChanged = next.host !== githubDraft.host;
              setGithubDraft(next);
              setGithubTest(undefined);
              if (hostChanged) {
                if (githubAutoFilledNameRef.current && githubName === githubAutoFilledNameRef.current) {
                  githubAutoFilledNameRef.current = undefined;
                  setGithubName("");
                }
                lastInspectedKeyRef.current = undefined;
                setGithubInspect((current) => current ? {
                  ...current,
                  cli: undefined,
                } : current);
                if (next.host.trim()) {
                  setGithubInspecting(true);
                } else {
                  githubInspectSeqRef.current += 1;
                  setGithubInspecting(false);
                }
              }
            }}
            onSwitchToPublicGithub={() => openGithubSetup({
              enterprise: false,
              ...(githubName.trim() ? { name: githubName.trim() } : {}),
            })}
          />
        ) : null}
        <label className="settings-mcp-local__field">
          <span className="settings-mcp-local__label">Name</span>
          <span className="settings-mcp-local__control">
            <input
              ref={githubSetupNameRef}
              className="settings-input"
              disabled={Boolean(connectionPending)}
              placeholder={githubNamePlaceholder}
              value={githubName}
              onChange={(event) => {
                githubAutoFilledNameRef.current = undefined;
                setGithubName(event.target.value);
              }}
            />
          </span>
        </label>
      </div>
      {githubEnterpriseOpen && !activeSetupHost ? (
        <p className="settings-mcp-local__hint">
          Choose a host to see the account and server options.
        </p>
      ) : (
        <GithubConnectionFields
          commit="add the connection"
          cliUsedBy={matchingHostConnections
            .filter((connection) => connection.github?.account === "gh_cli")
            .map((connection) => connection.displayName)}
          desktopApi={props.desktopApi}
          disabled={Boolean(connectionPending)}
          draft={githubDraft}
          importedTokenDropped={githubImportedTokenDropped}
          inspect={githubInspect}
          inspecting={githubInspecting}
          test={githubTest}
          onChange={(next) => {
            setGithubDraft(next);
            // A test describes one setup, as a probe does one URL.
            // Only the toolset or command disclosure changes nothing tested.
            if (
              next.showAllToolsets === githubDraft.showAllToolsets
              && next.showCustomCommand === githubDraft.showCustomCommand
            ) {
              setGithubTest(undefined);
            }
          }}
          onRecheck={() => void inspectGithub({
            ...(activeSetupHost ? { host: activeSetupHost } : {}),
            ...(githubDraft.command.trim() ? { command: githubDraft.command } : {}),
            refreshDiscovery: true,
          })}
        />
      )}
      {githubTest ? (
        <GithubConnectionTestResult
          host={activeSetupHost || undefined}
          result={githubTest}
          skillsRequested={githubDraft.skills}
        />
      ) : null}
      <div className="settings-mcp-local__actions">
        {githubTest?.ok ? (
          <button
            className="button button--ghost"
            disabled={Boolean(connectionPending)}
            type="button"
            onClick={() => void testGithubConnection()}
          >
            Test again
          </button>
        ) : null}
        <button
          ref={githubTestButtonRef}
          className="button button--secondary"
          disabled={
            Boolean(connectionPending)
            || !githubConnectionDraftReady(githubDraft, { requireHost: githubEnterpriseOpen })
          }
          type="submit"
        >
          {connectionPending?.kind === "testLocal"
            ? "Testing..."
            : connectionPending?.kind === "create"
              ? "Adding..."
              : githubTest?.ok
                ? "Add"
                : "Test"}
        </button>
      </div>
    </form>
  );

  return (
    <SettingsSectionStack
      paneId="plugins"
      aria-label="Plugin settings"
      focusSectionId={props.focusSectionId}
    >
      <SettingsPanelHead
        eyebrow="Plugins & MCPs"
        title="MCP connections"
        help="PwrAgent-managed connections are held here and shared with every Codex and ACP thread you choose. Codex-managed servers are configured inside Codex itself; PwrAgent only reports those."
        action={
          <button
            className="button button--secondary"
            disabled={loading || actionsDisabled}
            title={
              reloadDisabledReason
              ?? "Re-read installed MCP configuration and expose it to loaded Codex threads on their next turn."
            }
            type="button"
            onClick={() => void reloadConfig()}
          >
            Reload config
          </button>
        }
      />

      <SettingsSection
        eyebrow="PwrAgent gateway"
        title="PwrAgent-managed connections"
        sectionId={PLUGINS_MCP_GATEWAY_SECTION_ID}
        description="PwrAgent keeps OAuth credentials encrypted in this profile, refreshes them centrally, and gives selected threads a local proxy instead of copying tokens into each agent process."
        chip={readinessChip}
        chipKind={readiness.ready === 0 && readiness.total > 0 ? "warn" : "default"}
      >
        <div className="settings-fields">
          <SettingsField
            label="Managed MCP gateway"
            sub="Off means no thread can reach a managed connection, whatever each thread has selected. Credentials stay stored, so turning the gateway back on restores every selection."
            source={sourceBadge(gatewaySetting)}
            control={
              <SettingsSwitch
                checked={gatewayEnabled}
                disabled={props.saving}
                label="Managed MCP gateway"
                onChange={(next) => {
                  void props.onMcpGatewayEnabledChange(next);
                }}
              />
            }
          />
        </div>
        <div ref={connectionListRef} className="settings-mcp-manage">
          {connectionNotice ? (
            <div
              className={`settings-plugin-notice settings-plugin-notice--${connectionNotice.kind}`}
              role={connectionNotice.kind === "error" ? "alert" : "status"}
            >
              <span>{connectionNotice.text}</span>
            </div>
          ) : null}
          {/*
            * What is set up, then what PwrAgent knows how to set up.
            *
            * Adding anything starts from the plugin store at the top. The
            * known servers that are not set up yet stay listed below the
            * inventory as one-line suggestions with their next step, and
            * move up once they work.
            */}
          <div className="settings-mcp-bar">
            <h3 className="settings-mcp-bar__title">Installed</h3>
            {connectionsLoading ? null : (
              <span className="settings-mcp-bar__count">
                {installedConnections.length === 1
                  ? "1 connection"
                  : `${installedConnections.length} connections`}
              </span>
            )}
            <div className="settings-mcp-bar__actions">
              {agentImportAvailable ? (
                <button
                  className="button button--ghost"
                  disabled={Boolean(connectionPending)}
                  type="button"
                  onClick={() => openPluginStore("import")}
                >
                  Import from Agent CLIs
                </button>
              ) : null}
              <button
                className="button button--secondary settings-mcp-bar__action"
                disabled={Boolean(connectionPending)}
                type="button"
                onClick={() => openPluginStore()}
              >
                Plugin store
              </button>
            </div>
          </div>
          {connectionsLoading ? (
            <p className="settings-empty">Loading connections...</p>
          ) : installedConnections.length ? (
            <div className="settings-mcp-list">
              {installedConnections.map((connection) => renderConnectionRow(connection))}
            </div>
          ) : (
            <p className="settings-empty">
              {hasSuggestedBlock
                ? "No connections set up yet. Set up a suggestion below, or open the plugin store to add your own server."
                : "No connections set up yet. Open the plugin store to add one."}
            </p>
          )}
          {!connectionsLoading && hasSuggestedBlock ? (
            <>
              <div className="settings-mcp-bar">
                <h3 className="settings-mcp-bar__title">Suggested</h3>
                {hasRealSuggestions ? (
                  <span className="settings-mcp-bar__count">not set up yet</span>
                ) : null}
              </div>
              <div className="settings-mcp-list">
                {suggestedConnections
                  .filter((connection) => connection.kind === "pwrsnap" || connection.kind === "pwrgit")
                  .map((connection) => (
                    <SuggestedPwrSuiteRow
                      key={connection.id}
                      busy={connectionPending?.connectionId === connection.id}
                      connection={connection}
                      desktopApi={props.desktopApi}
                      disabled={Boolean(connectionPending)}
                      onChanged={loadConnections}
                      onNotice={setConnectionNotice}
                    />
                  ))}
                {suggestGithub ? (
                  <GithubCompactRow
                    disabled={Boolean(connectionPending)}
                    onSetUp={() => openGithubSetup()}
                  />
                ) : null}
                {showEnterpriseAddRow ? (
                  <GithubEnterpriseAddRow
                    addedEnterpriseHosts={githubSuggested.addedEnterpriseHosts}
                    disabled={Boolean(connectionPending)}
                    unaddedDiscoveredHosts={githubSuggested.unaddedDiscoveredHosts}
                    onAdd={() => openGithubSetup({ enterprise: true })}
                  />
                ) : null}
                {suggestedConnections
                  .filter((connection) => connection.kind !== "pwrsnap" && connection.kind !== "pwrgit")
                  .map((connection) => connection.kind === "sandboxer" ? (
                    <SuggestedSandboxerRow
                      key={connection.id}
                      authorizationError={authorizationErrors[connection.id]}
                      authorizing={authorizing.has(connection.id)}
                      connection={connection}
                      desktopApi={props.desktopApi}
                      disabled={Boolean(connectionPending)}
                      setupHeadline={resolveMcpConnectionSetup({ connection, gatewayEnabled }).headline}
                      onCancelAuthorization={() => void cancelAuthorization(connection)}
                      onConnect={props.desktopApi?.setSandboxerTransport
                        ? () => void connectSandboxerHosted(connection)
                        : undefined}
                      onNotice={setConnectionNotice}
                      onSetUp={() => openPluginStore("sandboxer")}
                    />
                  ) : renderConnectionRow(connection))}
              </div>
            </>
          ) : null}
        </div>
      </SettingsSection>

      <SettingsSection
        eyebrow="Codex only"
        title="Codex-managed servers"
        sectionId={PLUGINS_CODEX_MCP_SECTION_ID}
        description="Codex reads these from its own configuration file and holds their credentials itself; PwrAgent reports them but cannot offer them to an ACP thread. Sign-in replaces expired OAuth credentials. Remove deletes only this server's configuration from the selected Codex profile."
        chip={
          loading
            ? "Loading..."
            : `${health.total} ${health.total === 1 ? "server" : "servers"} · ${health.tools} tools`
        }
        chipKind={
          health.failed > 0 ? "err" : health.needsSignIn > 0 ? "warn" : "default"
        }
      >
        <div className="settings-mcp-scope">
          <span className="settings-mcp-scope__key">Profile</span>
          <span className="settings-mcp-scope__value">
            <strong>{activeProfileLabel}</strong>
            <code>
              {activeCodexHome ? shortenCodexHome(activeCodexHome, getHomeDir()) : "Loading..."}
            </code>
          </span>
          <span className="settings-mcp-scope__key">Codex</span>
          <span className="settings-mcp-scope__value">
            <strong>
              {managedCodex?.state === "unavailable"
                ? "System Codex"
                : "PwrAgent managed"}
            </strong>
            {managedCodex?.version ? <code>{managedCodex.version}</code> : null}
            {managedCodex?.state === "ready" ? (
              <span className="settings-pathrow__chip settings-pathrow__chip--ok">
                Token Miser ready
              </span>
            ) : managedCodex?.state === "pending-switch" ? (
              <span className="settings-pathrow__chip">
                Token Miser pending restart
              </span>
            ) : null}
          </span>
          {usesIsolatedCodexHome ? (
            <p className="settings-mcp-scope__note">
              These servers and their sign-ins live in <strong>this profile only</strong>.
              PwrAgent's own terminals use it too; a <code>codex</code> you run outside
              PwrAgent falls back to <code>~/.codex</code> and has its own separate
              sign-ins.
            </p>
          ) : null}
        </div>
        {profileChanged ? (
          <p className="settings-plugin-notice settings-plugin-notice--error" role="alert">
            Codex profile selection changed to {selectedProfile?.displayName ?? "System default"}.
            Restart PwrAgent before managing MCP servers for that profile.
          </p>
        ) : null}
        {notice ? (
          <div
            className={`settings-plugin-notice settings-plugin-notice--${notice.kind}`}
            role={notice.kind === "error" ? "alert" : "status"}
          >
            <span>{notice.text}</span>
          </div>
        ) : null}
        {loading ? (
          <p className="settings-empty">Loading MCP servers...</p>
        ) : servers.length ? (
          <>
            <div className="settings-mcp-toolbar">
              <input
                className="settings-mcp-filter"
                aria-label="Filter MCP servers and tools"
                placeholder="Filter servers and tools..."
                type="search"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
              />
              <div className="settings-mcp-toolbar__counts">
                {health.ready > 0 ? (
                  <span className="settings-pathrow__chip settings-pathrow__chip--ok">
                    {health.ready} ready
                  </span>
                ) : null}
                {health.starting > 0 ? (
                  <span className="settings-pathrow__chip">
                    {health.starting} starting
                  </span>
                ) : null}
                {health.needsSignIn > 0 ? (
                  <span className="settings-pathrow__chip settings-pathrow__chip--warn">
                    {health.needsSignIn} need sign-in
                  </span>
                ) : null}
                {health.failed > 0 ? (
                  <span className="settings-pathrow__chip settings-pathrow__chip--err">
                    {health.failed} failed
                  </span>
                ) : null}
                {health.unknown > 0 ? (
                  <span className="settings-pathrow__chip">
                    {health.unknown} not reported
                  </span>
                ) : null}
              </div>
            </div>
            {visibleServers.length ? (
              <div className="settings-mcp-list">
                {visibleServers.map((server) => (
                  <McpServerRow
                    key={server.name}
                    disabled={actionsDisabled}
                    expanded={expandedServers.has(server.name)}
                    server={server}
                    signIn={codexSignIns[server.name]}
                    signInError={codexSignInErrors[server.name]}
                    onCancelSignIn={() => cancelCodexSignIn(server.name)}
                    onSignIn={() => void signIn(server)}
                    onRemove={() => setRemoveCandidate(server)}
                    onToggle={() => toggleServer(server.name)}
                  />
                ))}
              </div>
            ) : (
              <p className="settings-empty">
                No MCP server or tool matches “{filter.trim()}”.
              </p>
            )}
          </>
        ) : (
          <p className="settings-empty">No MCP servers are configured.</p>
        )}
      </SettingsSection>

      {removeCandidate ? (
        <div className="settings-confirm-modal" role="presentation">
          <div
            ref={removeDialogRef}
            aria-labelledby="remove-mcp-server-heading"
            aria-modal="true"
            className="settings-confirm-dialog"
            role="dialog"
          >
            <h2 id="remove-mcp-server-heading">Remove MCP server?</h2>
            <p>
              Remove <strong>{removeCandidate.name}</strong> from the selected
              Codex profile. Existing threads receive the new configuration on
              their next turn.
            </p>
            <div className="settings-confirm-dialog__actions">
              <button
                className="button button--secondary"
                type="button"
                onClick={() => setRemoveCandidate(undefined)}
              >
                Cancel
              </button>
              <button
                className="button button--danger"
                disabled={actionsDisabled}
                type="button"
                onClick={() => void removeServer()}
              >
                Remove server
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {storeView ? (
        <div className="settings-confirm-modal" role="presentation">
          <div
            ref={pluginStoreDialogRef}
            aria-labelledby={storeTitleId}
            aria-modal="true"
            className="settings-confirm-dialog plugin-store"
            role="dialog"
          >
            <div className="plugin-store__head">
              {storeView === "catalog" ? null : (
                <button
                  className="button button--ghost"
                  disabled={Boolean(connectionPending)}
                  type="button"
                  onClick={showStoreCatalog}
                >
                  &larr; Plugin store
                </button>
              )}
              <h2 id={storeTitleId}>
                {storeView === "github"
                  ? "GitHub"
                  : storeView === "github-enterprise"
                    ? "GitHub Enterprise"
                    : storeView === "sandboxer"
                      ? "Sandboxer"
                      : storeView === "import"
                        ? "Import from Agent CLIs"
                        : storeView === "custom" ? "Custom server" : "Plugin store"}
              </h2>
              <button
                className="button button--ghost plugin-store__close"
                disabled={Boolean(connectionPending)}
                type="button"
                onClick={closePluginStore}
              >
                Close
              </button>
            </div>
            <div className="plugin-store__body">
              {connectionNotice && connectionNotice.kind !== "success" ? (
                <div
                  className={`settings-plugin-notice settings-plugin-notice--${connectionNotice.kind}`}
                  role={connectionNotice.kind === "error" ? "alert" : "status"}
                >
                  <span>{connectionNotice.text}</span>
                </div>
              ) : null}
              {githubSetupOpen ? githubSetupForm : storeView === "sandboxer" ? (
                sandboxerConnection ? (
                  <div className="settings-mcp-list">
                    {renderConnectionRow(sandboxerConnection, { sandboxerSetupOpen: true })}
                  </div>
                ) : null
              ) : storeView === "import" ? (
                <AgentMcpImportView
                  desktopApi={props.desktopApi}
                  disabled={Boolean(connectionPending)}
                  onCopied={async (copied, authorize) => {
                    const list = Array.isArray(copied) ? copied : [copied];
                    await loadConnections();
                    if (authorize && list.length === 1 && list[0]!.authMode === "oauth") {
                      revealConnection(list[0]!.id);
                      await authorizeConnection(list[0]!);
                      return;
                    }
                    if (list.length === 1) {
                      setConnectionNotice({
                        kind: "success",
                        text: `${list[0]!.displayName} was copied into PwrAgent.`,
                      });
                    } else if (list.length > 1) {
                      setConnectionNotice({
                        kind: "success",
                        text: `${list.length} MCP servers were copied into PwrAgent.`,
                      });
                    }
                  }}
                  onOpenBlankCustom={() => setStoreView("custom")}
                  onOpenCustom={openCustomFromImportCandidate}
                  onOpenGithub={(prefill) => openGithubSetup(prefill)}
                  onShowExisting={revealConnection}
                />
              ) : storeView === "custom" ? (
              <form
                aria-labelledby={storeTitleId}
                className="settings-mcp-create"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (connectionAddKind === "local") {
                    if (localTest?.ok) void createLocalConnection();
                    else void testLocalConnection();
                    return;
                  }
                  void createConnection();
                }}
              >
                <McpQuickPasteZone
                  disabled={Boolean(connectionPending)}
                  onApplyDraft={applyQuickPasteDraft}
                  onBatchAdd={props.desktopApi?.createMcpConnection ? batchCreatePastedDrafts : undefined}
                  onOpenGithub={githubAvailable ? (prefill) => openGithubSetup(prefill) : undefined}
                />
                <SegmentedControl<ConnectionAddKind>
                  disabled={Boolean(connectionPending)}
                  label="Server type"
                  options={[
                    { label: "Server URL", meta: "HTTP over network or local IPC", value: "remote" },
                    { label: "Local command", meta: "Runs on this computer", value: "local" },
                  ]}
                  value={connectionAddKind}
                  onChange={(kind) => {
                    setConnectionAddKind(kind);
                    setConnectionNotice(undefined);
                  }}
                />
                {connectionAddKind === "remote" ? (
                  <>
                    {/*
                      * The constraint belongs above the fields: a remote server
                      * that wants a bearer token cannot be added here, and saying
                      * so first is cheaper than a discovery failure afterwards.
                      */}
                    <p className="settings-mcp-create__constraint">
                      Network servers sign in with OAuth or take an API key in a header. For local unix:// and pipe://
                      HTTP servers, approve access in the server app and paste its session token if required.
                    </p>
                    {(() => {
                      const ipcUrl = isMcpIpcUrl(connectionUrl);
                      const headersFlagged = !ipcUrl && hasFlaggedRemoteHeaders(remoteDraft.headers);
                      const headersMissingSecret = !ipcUrl && hasUnfilledSecretHeaders(remoteDraft.headers);
                      const needsClientId = Boolean(
                        probe?.ok
                        && probe.requiresCustomOAuthClient
                        && !remoteDraft.oauthClient.clientId.trim(),
                      );
                      const pinHost = remoteProbeNeedsIssuerPin(probe, remoteDraft);
                      const probeNeedsRecheck = Boolean(
                        probe?.ok && (probe.requiresHeaders || pinHost),
                      );
                      const submitDisabled =
                        Boolean(connectionPending)
                        || !connectionUrl.trim()
                        || headersFlagged
                        || headersMissingSecret
                        || (probe?.ok === true && !probeNeedsRecheck && !connectionName.trim())
                        || (probe?.ok === true && probe.needsIpcBearer === true && !ipcBearerToken.trim())
                        || needsClientId;
                      const submitLabel = connectionPending?.kind === "probe"
                        ? "Checking..."
                        : connectionPending?.kind === "create"
                          ? "Adding..."
                          : probe?.ok
                            ? probeNeedsRecheck
                              ? "Check again"
                              : probe.authMode === "none"
                                ? "Add connection"
                                : "Add and authorize"
                            : "Check";
                      const probeTone = !probe
                        ? undefined
                        : !probe.ok
                          ? "err"
                          : probe.requiresCustomOAuthClient || probe.requiresHeaders || pinHost
                            ? "warn"
                            : probe.authMode === "none" && !probe.headersAccepted && !probe.needsIpcBearer && !isMcpIpcUrl(probe.serverUrl)
                              ? "info"
                              : "ok";
                      const probeKindTag = !probe?.ok
                        ? undefined
                        : probe.requiresHeaders || probe.headersAccepted
                          ? "API key"
                          : pinHost
                            ? "OAuth \u00b7 pin needed"
                            : probe.requiresCustomOAuthClient
                              ? "OAuth \u00b7 client needed"
                              : probe.authMode === "oauth"
                                ? "OAuth"
                                : isMcpIpcUrl(probe.serverUrl)
                                  ? "Local IPC"
                                  : "Open";
                      const issuerHost = probe?.ok ? probeIssuerHost(probe.issuer) : undefined;
                      const addQuickHeader = (headerName: string, initialValue: string) => {
                        const result = appendOrFindRemoteHeader(remoteDraft, headerName, initialValue, true);
                        setRemoteDraft(result.draft);
                        setRemoteFocusHeaderKey(result.key);
                        setProbe(undefined);
                      };
                      return (
                        <>
                          <div className="settings-mcp-create__fields">
                            <label>
                              <span>Name</span>
                              <input
                                className="settings-input"
                                disabled={Boolean(connectionPending)}
                                placeholder="Datadog"
                                value={connectionName}
                                onChange={(event) => setConnectionName(event.target.value)}
                              />
                            </label>
                            <label>
                              <span>MCP server URL</span>
                              <input
                                className="settings-input"
                                disabled={Boolean(connectionPending)}
                                inputMode="url"
                                placeholder="https://mcp.example.com/mcp"
                                value={connectionUrl}
                                onChange={(event) => {
                                  setConnectionUrl(event.target.value);
                                  setIpcBearerToken("");
                                  setRemoteOAuthRevealed(false);
                                  // A probe describes one URL. Keeping a stale verdict
                                  // beside an edited field would offer to save
                                  // something that was never checked.
                                  setProbe(undefined);
                                }}
                              />
                            </label>
                            <button
                              className="button button--secondary"
                              disabled={submitDisabled}
                              type="submit"
                            >
                              {submitLabel}
                            </button>
                          </div>
                          {ipcUrl ? (
                            <label>
                              <span>Session bearer token (optional)</span>
                              <FormSecretInput
                                disabled={Boolean(connectionPending)}
                                label="Session bearer token (optional)"
                                value={ipcBearerToken}
                                view={describeFormSecret(
                                  // A connection being added has nothing stored yet.
                                  secretStoreState(false),
                                  { dirty: ipcBearerToken.trim().length > 0 },
                                  "add the connection",
                                )}
                                onChange={setIpcBearerToken}
                              />
                            </label>
                          ) : (
                            <RemoteConnectionFields
                              clientIdInputRef={remoteClientIdRef}
                              commit="add the connection"
                              desktopApi={props.desktopApi}
                              disabled={Boolean(connectionPending)}
                              draft={remoteDraft}
                              focusHeaderKey={remoteFocusHeaderKey}
                              oauthExpanded={remoteOAuthExpanded}
                              oauthRequired={Boolean(probe?.ok && probe.requiresCustomOAuthClient)}
                              oauthRevealed={remoteOAuthRevealed}
                              onFocusHeaderHandled={() => setRemoteFocusHeaderKey(undefined)}
                              onChange={(next) => {
                                setRemoteDraft(next);
                                setRemoteFocusHeaderKey(undefined);
                                if (next.headers !== remoteDraft.headers) {
                                  setProbe(undefined);
                                }
                              }}
                              onToggleOAuthExpanded={() => {
                                setRemoteOAuthExpanded((open) => !open);
                                setRemoteOAuthRevealed(false);
                              }}
                            />
                          )}
                          {probe ? (
                            <p
                              className={`settings-mcp-probe settings-mcp-probe--${probeTone}`}
                              role={probe.ok ? "status" : "alert"}
                            >
                              {probeKindTag ? (
                                <span className="settings-mcp-probe__kind">{probeKindTag}</span>
                              ) : null}
                              {probe.ok
                                ? probe.needsIpcBearer
                                  ? "The same-user HTTP endpoint requires a bearer token. Approve a session in the server app and paste its token above. No authenticated session has been opened."
                                  : probe.requiresHeaders
                                    ? `${probe.serverName ?? probe.serverUrl} answered ${probe.httpStatus ?? 401} Unauthorized and offers no OAuth sign-in, so it most likely wants an API key in a header. Add the header its docs name, then check again.`
                                    : pinHost
                                      ? `${probe.serverName ?? probe.serverUrl} signs in at ${pinHost}, a different site. Pin it as the authorization server to send your client secret there.`
                                      : probe.requiresCustomOAuthClient
                                        ? `Found ${probe.serverName ?? "an MCP server"}${issuerHost ? `. Its sign-in server, ${issuerHost},` : " — its sign-in server"} doesn\u2019t let apps register themselves. Enter the OAuth client your admin issued under Custom OAuth client, which is now open above.`
                                        : probe.headersAccepted
                                          ? `Connected to ${probe.serverName ?? probe.serverUrl} with your headers${probe.toolCount === undefined ? "" : ` and read ${probe.toolCount} tools`}. Nothing is saved yet.`
                                          : probe.authMode === "none" && !isMcpIpcUrl(probe.serverUrl)
                                            ? `Found ${probe.serverName ?? "an MCP server"} at ${probe.serverUrl}. It needs no sign-in${probe.toolCount === undefined ? "" : ` and offers ${probe.toolCount} tools`}. Anyone with this address can use it. Nothing is saved yet.`
                                            : `Found ${probe.serverName ?? "an MCP server"} at ${probe.serverUrl}. ${probe.authMode === "none" ? "Access is approved in the local server app" : "It signs in with OAuth and registers PwrAgent by itself"}${probe.toolCount === undefined ? "" : ` and offers ${probe.toolCount} tools`}. Nothing is saved yet.`
                                : probe.problem === "looks_like_stdio"
                                  ? "That looks like a command, not a URL. PwrAgent can run it as a local command."
                                  : probe.problem === "github_server"
                                    ? probe.githubHost && probe.githubHost !== GITHUB_MCP_PUBLIC_HOST
                                      ? `That is GitHub's MCP server for ${probe.githubHost}. Set it up as GitHub Enterprise, which signs in with gh for ${probe.githubHost} or a token.`
                                      : "This is GitHub's MCP server. PwrAgent has it built in: set it up with your GitHub sign-in."
                                    : probe.message}
                            </p>
                          ) : null}
                          {probe?.ok && probe.requiresHeaders ? (
                            <div className="settings-mcp-create__convert">
                              <button
                                className="button button--secondary"
                                disabled={Boolean(connectionPending)}
                                type="button"
                                onClick={() => addQuickHeader("Authorization", "Bearer ")}
                              >
                                Add Authorization header
                              </button>
                              <button
                                className="button button--ghost"
                                disabled={Boolean(connectionPending)}
                                type="button"
                                onClick={() => addQuickHeader("X-Api-Key", "")}
                              >
                                Add X-Api-Key header
                              </button>
                            </div>
                          ) : null}
                          {probe?.ok && pinHost && probe.issuer ? (
                            <div className="settings-mcp-create__convert">
                              <button
                                className="button button--secondary"
                                disabled={Boolean(connectionPending)}
                                type="button"
                                onClick={() => {
                                  const nextDraft: RemoteConnectionDraft = {
                                    ...remoteDraft,
                                    oauthClient: {
                                      ...remoteDraft.oauthClient,
                                      issuer: probe.issuer!,
                                    },
                                  };
                                  setRemoteDraft(nextDraft);
                                  setRemoteOAuthExpanded(true);
                                  void checkConnection(nextDraft);
                                }}
                              >
                                Pin {pinHost}
                              </button>
                            </div>
                          ) : null}
                        </>
                      );
                    })()}
                    {probe && !probe.ok && probe.problem === "looks_like_stdio" ? (
                      <div className="settings-mcp-create__convert">
                        <button
                          className="button button--secondary"
                          disabled={Boolean(connectionPending)}
                          type="button"
                          onClick={() => {
                            const converted = localCommandDraftFromCommandLine(connectionUrl);
                            if (!converted) return;
                            setLocalDraft(converted);
                            setLocalTest(undefined);
                            setConnectionUrl("");
                            setProbe(undefined);
                            setConnectionAddKind("local");
                          }}
                        >
                          Use as local command
                        </button>
                      </div>
                    ) : null}
                    {probe && !probe.ok && probe.problem === "github_server" && githubAvailable ? (
                      <div className="settings-mcp-create__convert">
                        <button
                          className="button button--secondary"
                          disabled={Boolean(connectionPending)}
                          type="button"
                          onClick={() => {
                            // Turns the store to GitHub's or GitHub Enterprise's
                            // page with the name and host typed here; this form
                            // goes back to empty.
                            const host = probe.githubHost ?? GITHUB_MCP_PUBLIC_HOST;
                            openGithubSetup({
                              name: connectionName.trim(),
                              host,
                              server: "hosted",
                              enterprise: host !== GITHUB_MCP_PUBLIC_HOST,
                            });
                            setConnectionName("");
                            setConnectionUrl("");
                            setProbe(undefined);
                          }}
                        >
                          {probe.githubHost && probe.githubHost !== GITHUB_MCP_PUBLIC_HOST
                            ? "Set up GitHub Enterprise"
                            : "Set up GitHub"}
                        </button>
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <p className="settings-mcp-create__constraint">
                      A program PwrAgent starts and talks to over its input and
                      output, such as <code>npx</code>, <code>uvx</code>, or a
                      server you built.
                    </p>
                    <div className="settings-mcp-local">
                      <label className="settings-mcp-local__field">
                        <span className="settings-mcp-local__label">Name</span>
                        <span className="settings-mcp-local__control">
                          <input
                            className="settings-input"
                            disabled={Boolean(connectionPending)}
                            placeholder="Project files"
                            value={connectionName}
                            onChange={(event) => setConnectionName(event.target.value)}
                          />
                        </span>
                      </label>
                    </div>
                    <LocalCommandFields
                      commit="add the connection"
                      desktopApi={props.desktopApi}
                      disabled={Boolean(connectionPending)}
                      draft={localDraft}
                      resolvedCommand={localTest?.ok ? localTest.command : undefined}
                      onChange={(next) => {
                        setLocalDraft(next);
                        // A test describes one launch, as a probe does one URL.
                        setLocalTest(undefined);
                      }}
                    />
                    <LocalCommandWhereItRuns />
                    {localTest ? <LocalCommandTestResult result={localTest} /> : null}
                    <div className="settings-mcp-local__actions">
                      {localCommandTestAllowsAddAnyway(localTest) ? (
                        <button
                          className="button button--ghost"
                          disabled={Boolean(connectionPending) || !connectionName.trim()}
                          type="button"
                          onClick={() => void createLocalConnection()}
                        >
                          Add anyway
                        </button>
                      ) : null}
                      <button
                        className="button button--secondary"
                        disabled={
                          Boolean(connectionPending)
                          || !localCommandDraftReady(localDraft)
                          || (localTest?.ok === true && !connectionName.trim())
                        }
                        type="submit"
                      >
                        {connectionPending?.kind === "testLocal"
                          ? "Testing..."
                          : connectionPending?.kind === "create"
                            ? "Adding..."
                            : localTest?.ok
                              ? "Add"
                              : "Test"}
                      </button>
                    </div>
                  </>
                )}
              </form>
              ) : (
                <>
                  <input
                    aria-label="Search plugins"
                    className="settings-input plugin-store__search"
                    placeholder="Search plugins"
                    type="search"
                    value={storeQuery}
                    onChange={(event) => setStoreQuery(event.target.value)}
                  />
                  {storeTiles.pwrSuite.length ? (
                    <>
                      <h3 className="plugin-store__group">PwrSuite</h3>
                      <div className="plugin-store__grid">
                        {storeTiles.pwrSuite.map((connection) => (
                          <PwrSuiteStoreTile
                            key={connection.id}
                            connection={connection}
                            desktopApi={props.desktopApi}
                            disabled={Boolean(connectionPending)}
                            onChanged={loadConnections}
                            onNotice={setConnectionNotice}
                            onShow={() => revealConnection(connection.id)}
                          />
                        ))}
                      </div>
                    </>
                  ) : null}
                  {storeTiles.github || storeTiles.githubEnterprise || storeTiles.sandboxer ? (
                    <>
                      <h3 className="plugin-store__group">Services</h3>
                      <div className="plugin-store__grid">
                        {storeTiles.github ? (
                          <PluginStoreTile
                            by={STORE_TILE_TEXT.github.by}
                            description={STORE_TILE_TEXT.github.description}
                            icon={<GitHubIcon aria-hidden="true" className="plugin-store__tile-icon" size={28} />}
                            name="GitHub"
                            status={publicGithubConnections.length ? (
                              <span className={`settings-pathrow__chip${chipToneClass("ok")}`}>
                                {publicGithubConnections.length} added
                              </span>
                            ) : null}
                          >
                            <button
                              aria-label={publicGithubConnections.length ? "Add another GitHub connection" : "Add GitHub"}
                              className="button button--secondary"
                              disabled={Boolean(connectionPending)}
                              type="button"
                              onClick={() => openGithubSetup()}
                            >
                              {publicGithubConnections.length ? "Add another" : "Add"}
                            </button>
                          </PluginStoreTile>
                        ) : null}
                        {storeTiles.githubEnterprise ? (
                          <PluginStoreTile
                            by={STORE_TILE_TEXT.githubEnterprise.by}
                            description={STORE_TILE_TEXT.githubEnterprise.description}
                            icon={<GitHubIcon aria-hidden="true" className="plugin-store__tile-icon" size={28} />}
                            name="GitHub Enterprise"
                            status={githubSuggested.addedEnterpriseHosts.length ? (
                              <span
                                className={`settings-pathrow__chip${chipToneClass("ok")}`}
                                title={githubSuggested.addedEnterpriseHosts.join(", ")}
                              >
                                {githubSuggested.addedEnterpriseHosts.length === 1
                                  ? githubSuggested.addedEnterpriseHosts[0]
                                  : `${githubSuggested.addedEnterpriseHosts.length} hosts`}
                              </span>
                            ) : null}
                          >
                            <button
                              aria-label="Add GitHub Enterprise"
                              className="button button--secondary"
                              disabled={Boolean(connectionPending)}
                              type="button"
                              onClick={() => openGithubSetup({ enterprise: true })}
                            >
                              Add&hellip;
                            </button>
                          </PluginStoreTile>
                        ) : null}
                        {storeTiles.sandboxer ? (
                          <PluginStoreTile
                            by={STORE_TILE_TEXT.sandboxer.by}
                            description={STORE_TILE_TEXT.sandboxer.description}
                            icon={(
                              <img
                                alt=""
                                aria-hidden="true"
                                className="plugin-store__tile-icon"
                                height={28}
                                src={sandboxerMark}
                                width={28}
                              />
                            )}
                            name="Sandboxer"
                            status={storeTiles.sandboxer.configured ? (
                              <span className={`settings-pathrow__chip${chipToneClass("ok")}`}>Connected</span>
                            ) : null}
                          >
                            {storeTiles.sandboxer.configured ? (
                              <button
                                aria-label="Show Sandboxer"
                                className="button button--secondary"
                                disabled={Boolean(connectionPending)}
                                type="button"
                                onClick={() => revealConnection(storeTiles.sandboxer!.id)}
                              >
                                Show
                              </button>
                            ) : (
                              <button
                                aria-label="Set up Sandboxer"
                                className="button button--secondary"
                                disabled={Boolean(connectionPending)}
                                type="button"
                                onClick={() => setStoreView("sandboxer")}
                              >
                                Set up
                              </button>
                            )}
                          </PluginStoreTile>
                        ) : null}
                      </div>
                    </>
                  ) : null}
                  {storeTiles.none ? (
                    <p className="plugin-store__no-match" role="status">
                      No plugin matches &ldquo;{storeQuery.trim()}&rdquo;. Add it as a custom server.
                    </p>
                  ) : null}
                  <h3 className="plugin-store__group">Anything else</h3>
                  <PluginStoreTile
                    by={STORE_TILE_TEXT.custom.by}
                    custom
                    description={STORE_TILE_TEXT.custom.description}
                    name="Custom server"
                  >
                    {agentImportAvailable ? (
                      <button
                        className="button button--ghost"
                        disabled={Boolean(connectionPending)}
                        type="button"
                        onClick={() => setStoreView("import")}
                      >
                        Import from CLIs
                      </button>
                    ) : null}
                    <button
                      className="button button--secondary"
                      disabled={Boolean(connectionPending)}
                      type="button"
                      onClick={() => setStoreView("custom")}
                    >
                      Add server
                    </button>
                  </PluginStoreTile>
                </>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {connectionEdit ? (
        <div className="settings-confirm-modal" role="presentation">
          <form
            ref={connectionEditDialogRef}
            aria-labelledby="edit-managed-mcp-heading"
            aria-modal="true"
            className={`settings-confirm-dialog${
              connectionEdit.local || connectionEdit.github || connectionEdit.remote ? " settings-confirm-dialog--local-command" : ""
            }`}
            role="dialog"
            onSubmit={(event) => {
              event.preventDefault();
              void saveConnectionEdit();
            }}
          >
            <h2 id="edit-managed-mcp-heading">Edit connection</h2>
            <div className="settings-mcp-edit">
              <label>
                <span>Name</span>
                <input
                  className="settings-input"
                  disabled={Boolean(connectionPending)}
                  value={connectionEdit.displayName}
                  onChange={(event) =>
                    setConnectionEdit({
                      ...connectionEdit,
                      displayName: event.target.value,
                    })
                  }
                />
              </label>
              {connectionEdit.local || connectionEdit.github ? null : (
                <label>
                  <span>MCP server URL</span>
                  <input
                    className="settings-input"
                    disabled={Boolean(connectionPending)}
                    inputMode="url"
                    value={connectionEdit.serverUrl}
                    onChange={(event) =>
                      setConnectionEdit({
                        ...connectionEdit,
                        serverUrl: event.target.value,
                        ipcBearerToken: undefined,
                      })
                    }
                  />
                </label>
              )}
              {connectionEdit.autoReauthorize !== undefined && !editDraftRepointsServer(connectionEdit) ? (
                <div className="settings-mcp-row__policy-item">
                  <SettingsSwitch
                    label="Automatic browser sign-in"
                    checked={connectionEdit.autoReauthorize}
                    disabled={Boolean(connectionPending)}
                    onChange={(autoReauthorize) => setConnectionEdit({ ...connectionEdit, autoReauthorize })}
                  />
                  <span className="settings-mcp-row__policy-text">
                    <span className="settings-mcp-row__policy-label">Automatic browser sign-in</span>
                    <span className="settings-mcp-row__policy-hint">Open the browser when a thread needs to sign in to this server.</span>
                  </span>
                </div>
              ) : null}
              {!connectionEdit.local && !connectionEdit.github && isMcpIpcUrl(connectionEdit.serverUrl) ? (
                <label>
                  <span>Session bearer token</span>
                  <FormSecretInput
                    disabled={Boolean(connectionPending)}
                    label="Session bearer token"
                    valueName="session bearer token"
                    removing={connectionEdit.ipcBearerToken === ""}
                    value={connectionEdit.ipcBearerToken ?? ""}
                    view={describeFormSecret(
                      // A changed URL drops the token. Until the owner says
                      // whether one is stored, the words claim neither.
                      editDraftRepointsServer(connectionEdit)
                        ? secretStoreState(false)
                        : ipcBearerTokenState?.connectionId === connectionEdit.connectionId
                          ? secretStoreState(ipcBearerTokenState.stored)
                          : undefined,
                      {
                        dirty: Boolean(connectionEdit.ipcBearerToken?.trim()),
                        removing: connectionEdit.ipcBearerToken === "",
                      },
                    )}
                    onChange={(value) => setConnectionEdit({ ...connectionEdit, ipcBearerToken: value || undefined })}
                    onRemove={(remove) => setConnectionEdit({
                      ...connectionEdit,
                      ipcBearerToken: remove ? "" : undefined,
                    })}
                  />
                </label>
              ) : null}
            </div>
            {connectionEdit.github ? (() => {
              const editHost = githubMcpHost({ host: connectionEdit.github.draft.host });
              const editDeployLabel = githubMcpDeploymentLabel(githubMcpDeployment(editHost));
              return (
                <>
                  <div className="settings-mcp-local settings-github">
                    <div className="settings-mcp-local__field">
                      <span className="settings-mcp-local__label">Host</span>
                      <div className="settings-mcp-local__control">
                        <div className="settings-github-fixedhost">
                          <code>{editHost}</code>
                          {editDeployLabel ? (
                            <span className="settings-pill settings-pill--neutral">{editDeployLabel}</span>
                          ) : null}
                        </div>
                        <span className="settings-mcp-local__hint">
                          A connection keeps its host. To use another, add a new connection.
                        </span>
                      </div>
                    </div>
                  </div>
                  <GithubConnectionFields
                    desktopApi={props.desktopApi}
                    disabled={Boolean(connectionPending)}
                    draft={connectionEdit.github.draft}
                    inspect={githubInspect}
                    inspecting={githubInspecting}
                    test={githubEditTest}
                    onChange={(next) => {
                      const previous = connectionEdit.github!.draft;
                      setConnectionEdit({
                        ...connectionEdit,
                        github: { ...connectionEdit.github!, draft: next },
                      });
                      if (
                        next.showAllToolsets === previous.showAllToolsets
                        && next.showCustomCommand === previous.showCustomCommand
                      ) {
                        setGithubEditTest(undefined);
                      }
                    }}
                    onRecheck={() => void inspectGithub({
                      host: editHost,
                      ...(connectionEdit.github?.draft.command.trim()
                        ? { command: connectionEdit.github.draft.command }
                        : {}),
                      refreshDiscovery: true,
                    })}
                  />
                  {githubEditTest ? (
                    <GithubConnectionTestResult
                      host={editHost}
                      result={githubEditTest}
                      skillsRequested={connectionEdit.github.draft.skills}
                    />
                  ) : null}
                  {connectionEdit.github.runningIn > 0 ? (
                    <p>
                      Saving a change stops the{" "}
                      {connectionEdit.github.runningIn === 1
                        ? "session"
                        : `${connectionEdit.github.runningIn} sessions`}{" "}
                      using it now. Threads reconnect with the change when they next use it.
                    </p>
                  ) : null}
                </>
              );
            })() : null}
            {connectionEdit.local ? (
              <>
                <LocalCommandFields
                  desktopApi={props.desktopApi}
                  disabled={Boolean(connectionPending)}
                  draft={connectionEdit.local.draft}
                  resolvedCommand={
                    connectionEditTest?.ok ? connectionEditTest.command : undefined
                  }
                  onChange={(next) => {
                    setConnectionEdit({
                      ...connectionEdit,
                      local: { ...connectionEdit.local!, draft: next },
                    });
                    setConnectionEditTest(undefined);
                  }}
                />
                {connectionEditTest ? (
                  <LocalCommandTestResult result={connectionEditTest} />
                ) : null}
                {connectionEdit.local.runningIn > 0 ? (
                  <p>
                    Saving a changed command stops the{" "}
                    {connectionEdit.local.runningIn === 1
                      ? "session"
                      : `${connectionEdit.local.runningIn} sessions`}{" "}
                    using it now. Threads start the new command when they next use it.
                  </p>
                ) : null}
              </>
            ) : null}
            {connectionEdit.remote && !isMcpIpcUrl(connectionEdit.serverUrl) ? (
              <RemoteConnectionFields
                allowRemoveClientSecret
                desktopApi={props.desktopApi}
                disabled={Boolean(connectionPending)}
                draft={connectionEdit.remote.draft}
                oauthExpanded={connectionEditOAuthExpanded}
                showOAuthClient={connectionEdit.remote.authMode === "oauth"}
                onChange={(next) => setConnectionEdit({
                  ...connectionEdit,
                  remote: { ...connectionEdit.remote!, draft: next },
                })}
                onToggleOAuthExpanded={() => setConnectionEditOAuthExpanded((open) => !open)}
              />
            ) : null}
            {editDraftRepointsServer(connectionEdit) ? (
              <p>
                Changing the address discards the credentials the old server
                issued. You will need to authorize this connection again.
              </p>
            ) : null}
            <div className="settings-confirm-dialog__actions">
              {connectionEdit.github && props.desktopApi?.testGithubMcpConnection ? (
                <button
                  className="button button--ghost settings-confirm-dialog__leading"
                  disabled={
                    Boolean(connectionPending)
                    || !githubConnectionDraftReady(connectionEdit.github.draft)
                  }
                  type="button"
                  onClick={() => void testGithubEdit()}
                >
                  {connectionPending?.kind === "testLocal" ? "Testing..." : "Test"}
                </button>
              ) : null}
              {connectionEdit.local && props.desktopApi?.testMcpStdioConnection ? (
                <button
                  className="button button--ghost settings-confirm-dialog__leading"
                  disabled={
                    Boolean(connectionPending)
                    || !localCommandDraftReady(connectionEdit.local.draft)
                  }
                  type="button"
                  onClick={() => void testConnectionEdit()}
                >
                  {connectionPending?.kind === "testLocal" ? "Testing..." : "Test"}
                </button>
              ) : null}
              <button
                className="button button--secondary"
                disabled={Boolean(connectionPending)}
                type="button"
                onClick={closeConnectionEdit}
              >
                Cancel
              </button>
              <button
                className="button button--primary"
                disabled={
                  Boolean(connectionPending)
                  || !connectionEdit.displayName.trim()
                  || (connectionEdit.github
                    ? !githubConnectionDraftReady(connectionEdit.github.draft)
                    : connectionEdit.local
                    ? !localCommandDraftReady(connectionEdit.local.draft)
                    : !connectionEdit.serverUrl.trim()
                      || Boolean(
                        connectionEdit.remote
                        && !isMcpIpcUrl(connectionEdit.serverUrl)
                        && (
                          hasFlaggedRemoteHeaders(connectionEdit.remote.draft.headers)
                          || hasUnfilledSecretHeaders(connectionEdit.remote.draft.headers)
                        ),
                      ))
                }
                type="submit"
              >
                {connectionPending?.kind === "update" ? "Saving..." : "Save"}
              </button>
            </div>
          </form>
        </div>
      ) : null}

      {connectionRemoveCandidate ? (
        <div className="settings-confirm-modal" role="presentation">
          <div
            ref={connectionRemoveDialogRef}
            aria-labelledby="remove-managed-mcp-heading"
            aria-modal="true"
            className="settings-confirm-dialog"
            role="dialog"
          >
            <h2 id="remove-managed-mcp-heading">Remove connection?</h2>
            <p>
              Remove <strong>{connectionRemoveCandidate.displayName}</strong> and
              its encrypted OAuth credentials from this PwrAgent profile.
              Threads selecting it will no longer receive the connection.
            </p>
            <div className="settings-confirm-dialog__actions">
              <button
                className="button button--secondary"
                disabled={Boolean(connectionPending)}
                type="button"
                onClick={() => setConnectionRemoveCandidate(undefined)}
              >
                Cancel
              </button>
              <button
                className="button button--danger"
                disabled={Boolean(connectionPending)}
                type="button"
                onClick={() => void removeConnection()}
              >
                Remove connection
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </SettingsSectionStack>
  );
}

/**
 * Probe a local PwrSuite application.
 *
 * Both the row's state line and its actions need this: the line has to say
 * "Not running" rather than "Not connected" when the app simply is not up,
 * and the actions have to offer Open rather than Authorize. Installing the
 * app or turning on Local Agent Access happens outside this window, so the
 * probe re-runs whenever the operator comes back to it.
 */
function useLocalConnectionStatus(
  app: "PwrSnap" | "PwrGit" | undefined,
  desktopApi?: DesktopApi,
): {
  status: PwrSnapConnectionStatus | PwrGitConnectionStatus | undefined;
  refresh: () => Promise<void>;
} {
  const [status, setStatus] = useState<
    PwrSnapConnectionStatus | PwrGitConnectionStatus
  >();
  const read = app === "PwrGit"
    ? desktopApi?.readPwrGitConnectionStatus
    : app === "PwrSnap" ? desktopApi?.readPwrSnapConnectionStatus : undefined;

  // Two probes can be in flight at once -- the mount read and a focus read,
  // or two focus reads from a quick alt-tab -- and they can resolve out of
  // order. Without a sequence number the older answer wins and the row
  // reports an app as not running after it started.
  const latestRead = useRef(0);

  const refresh = useCallback(async (): Promise<void> => {
    if (!read) return;
    const sequence = latestRead.current + 1;
    latestRead.current = sequence;
    try {
      const next = await read();
      if (latestRead.current === sequence) setStatus(next);
    } catch {
      // The row still resolves a state from the connection record, so a
      // failed probe degrades to the credential-only reading rather than
      // asserting the app is missing.
      if (latestRead.current === sequence) setStatus(undefined);
    }
  }, [read]);

  useEffect(() => {
    // A remote connection has nothing local to probe, so it registers no
    // listener at all rather than one that wakes for every window focus to
    // do nothing.
    if (!read) return;
    void refresh();
    const onFocus = (): void => {
      void refresh();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      // Anything still in flight belongs to a row that is going away.
      latestRead.current += 1;
      window.removeEventListener("focus", onFocus);
    };
  }, [read, refresh]);

  return { status, refresh };
}

/**
 * Setup states the row names with a chip of their own.
 *
 * The auth chip and the health dot carry the credential and the server's
 * answer, in the same vocabulary as the Codex list below. What they cannot
 * say is why a signed-in connection still reaches no thread -- the gateway is
 * off, the app is not installed or not running, or the operator parked it --
 * so those states keep the headline `resolveMcpConnectionSetup` gives them.
 */
const AVAILABILITY_CHIP_STATES: ReadonlySet<McpConnectionSetupState> = new Set([
  "gateway_off",
  "app_not_installed",
  "app_not_running",
  "parked",
]);

function chipToneClass(tone: "ok" | "warn" | "err" | "idle" | "neutral"): string {
  return tone === "idle" || tone === "neutral"
    ? ""
    : ` settings-pathrow__chip--${tone}`;
}

type ManagedConnectionTestResult =
  | { status: "testing" }
  | { status: "passed"; elapsedMs: number; toolCount: number }
  | { status: "failed"; elapsedMs: number };

/**
 * Read a managed connection's tools while its row is on screen.
 *
 * Only a connection that can answer is asked: one that is signed in and
 * either offered or parked. Anything else already has a reason on the row,
 * and a request would only fail with that reason restated. `identity`
 * changes when the server or the credentials might have, which is when a
 * list read earlier stops describing this row.
 */
function useManagedConnectionTools(params: {
  connectionId: string;
  desktopApi?: DesktopApi;
  identity: string;
  listable: boolean;
  autoRead?: boolean;
  /** Completed sign-ins; a change forces a fresh read past any cache. */
  signIns: number;
  /** A failed request may have caused the backend to discard credentials. */
  onFailure: () => void;
}): {
  inventory: ManagedMcpToolInventory | undefined;
  test: () => void;
  testResult?: ManagedConnectionTestResult;
} {
  const { connectionId, identity, listable, signIns, onFailure, autoRead = true } = params;
  const list = params.desktopApi?.listMcpConnectionTools;
  const [inventory, setInventory] = useState<ManagedMcpToolInventory>();
  const [testResult, setTestResult] = useState<ManagedConnectionTestResult>();
  // A refresh can overtake the read the row started on mount, and the two can
  // resolve in either order. The later request is the one the operator asked
  // for, so an earlier answer arriving second is dropped.
  const latestRead = useRef(0);
  // PwrSnap and PwrGit connect outside the gateway's own authorization, so
  // the main process may still hold the list the old credentials read. The
  // read after a sign-in skips that cache; later re-reads use it again.
  const readSignIns = useRef(signIns);

  const read = useCallback(async (refresh: boolean, testing = false): Promise<void> => {
    if (!list) return;
    const sequence = latestRead.current + 1;
    latestRead.current = sequence;
    setInventory({ status: "loading" });
    setTestResult(testing ? { status: "testing" } : undefined);
    const startedAt = performance.now();
    try {
      const response = await list({
        connectionId,
        ...(refresh ? { refresh: true } : {}),
      });
      if (latestRead.current !== sequence) return;
      setInventory({
        status: "loaded",
        tools: response.tools,
        ...(response.skillCount ? { skillCount: response.skillCount } : {}),
        fetchedAt: response.fetchedAt,
      });
      if (testing) setTestResult({ status: "passed", elapsedMs: performance.now() - startedAt, toolCount: response.tools.length });
    } catch (cause) {
      if (latestRead.current !== sequence) return;
      setInventory({
        status: "failed",
        error: cause instanceof Error ? cause.message : String(cause),
      });
      if (testing) setTestResult({ status: "failed", elapsedMs: performance.now() - startedAt });
      onFailure();
    }
  }, [connectionId, list, onFailure]);

  useEffect(() => {
    if (!listable || !list || !autoRead) {
      latestRead.current += 1;
      setInventory(listable && autoRead ? { status: "unavailable" } : undefined);
      setTestResult(undefined);
      return;
    }
    const signedInAgain = readSignIns.current !== signIns;
    readSignIns.current = signIns;
    void read(signedInAgain);
    return () => {
      latestRead.current += 1;
    };
  }, [autoRead, identity, list, listable, read, signIns]);

  return {
    inventory,
    testResult,
    test: () => {
      void read(true, true);
    },
  };
}

/**
 * One managed connection, told in the Codex list's vocabulary.
 *
 * It used to be a name, a URL, and one chip resolved from the whole setup
 * stack, beside a Codex list that showed every server's health, its sign-in
 * state, and every tool it publishes. The row now carries the same three
 * things the same way -- the health dot, the tool line, and the auth chip
 * come from the helpers the Codex row uses -- and keeps what only a managed
 * connection has: the setup remedy, its actions, and the two switches.
 */
function ManagedMcpConnectionRow(props: {
  /** Why this connection's last sign-in failed, until it is tried again. */
  authorizationError?: string;
  /** A sign-in for this connection is waiting on the browser. */
  authorizing: boolean;
  busy: boolean;
  connection: McpConnectionStatus;
  desktopApi?: DesktopApi;
  disabled: boolean;
  gatewayEnabled: boolean;
  /** Completed sign-ins for this connection in this pane. */
  signIns: number;
  onAuthorize: () => void;
  onCancelAuthorization: () => void;
  onAvailabilityChange?: (enabled: boolean) => void;
  onSelectForNewThreadsChange?: (selectForNewThreads: boolean) => void;
  onToolApprovalChange?: (toolApproval: McpConnectionToolApproval) => void;
  onProjectToolApprovalChange?: (
    repository: string,
    toolApproval: McpConnectionToolApproval | null,
    projectLabel: string,
  ) => Promise<boolean>;
  /** Sandboxer only. */
  onSandboxerCleanupOnPrCloseChange?: (enabled: boolean) => void;
  /**
   * Linear only. One profile-wide setting, offered on each Linear
   * connection's row rather than for the whole page.
   */
  onLinearPasteImagesChange?: (enabled: boolean) => void;
  /** Sandboxer only: open its setup at once, as the plugin store's page does. */
  sandboxerSetupInitiallyOpen?: boolean;
  /** Outlined for a moment after the plugin store pointed at it. */
  highlighted?: boolean;
  onChanged: () => void;
  onDisconnect: () => void;
  onEdit: () => void;
  onNotice: (notice: ActionNotice) => void;
  onRemove: () => void;
}) {
  const connection = props.connection;
  const drawerId = useId();
  const toolApprovalLabelId = useId();
  const toolApprovalHintId = useId();
  const [expanded, setExpanded] = useState(false);
  const [sandboxerSetupOpen, setSandboxerSetupOpen] = useState(
    props.sandboxerSetupInitiallyOpen === true,
  );
  const toolApproval = connection.toolApproval ?? "auto";
  const sandboxer = connection.kind === "sandboxer";
  const localSandboxer = sandboxer && connection.authMode === "local_cli";
  const boat = connection.kind === "boat";
  const [transportBusy, setTransportBusy] = useState(false);
  const stdio = connection.kind === "stdio";
  const github = connection.kind === "github";
  const ipc = isMcpIpcUrl(connection.serverUrl);
  const app = connection.kind === "pwrgit"
    ? "PwrGit"
    : connection.kind === "pwrsnap" ? "PwrSnap" : undefined;
  const { status: localStatus, refresh: refreshLocal } =
    useLocalConnectionStatus(app, props.desktopApi);
  const onChanged = props.onChanged;
  const refreshStatus = useCallback(() => {
    void refreshLocal();
    onChanged();
  }, [onChanged, refreshLocal]);
  const setup = resolveMcpConnectionSetup({
    connection,
    gatewayEnabled: props.gatewayEnabled,
    ...(localStatus ? { localAvailability: localStatus.availability } : {}),
  });
  const listable = setup.state === "ready" || (setup.state === "parked" && connection.configured
    && connection.state !== "disconnected" && connection.state !== "reauthorization_required");
  const { inventory: fetchedInventory, test: testConnection, testResult } = useManagedConnectionTools({
    connectionId: connection.id,
    desktopApi: props.desktopApi,
    // IPC token edits keep the URL and configured state, but update the
    // connection revision. Retire old tests and in-flight reads on save.
    identity: `${connection.serverUrl}\n${connection.configured}${ipc ? `\n${connection.updatedAt}` : ""}`,
    listable,
    // Opening a session can consume a ticket approved in the native app.
    // Only an explicit test or a selected thread may do that for IPC.
    autoRead: !ipc,
    signIns: props.signIns,
    onFailure: refreshStatus,
  });
  const inventory = reconcileManagedMcpInventory(fetchedInventory, connection.discovery);
  const health = readManagedMcpConnectionHealth(setup, inventory);
  const auth = describeMcpConnectionAuth(connection);
  // An app that is missing or not running has nothing to sign in to yet: its
  // Get/Open action is the next step, and `Sign-in required` beside it would
  // point at the wrong one. Credentials held from before still say something.
  // A local command has no sign-in; its chip only ever reports a secret
  // that encrypted storage could not hand back.
  const githubSetupProblem = github ? connection.githubSetupProblem : undefined;
  const showAuthChip = stdio || ipc || github
    ? !connection.configured && !githubSetupProblem
    : connection.configured
      || (setup.state !== "app_not_installed" && setup.state !== "app_not_running");
  const runningIn = stdio || github ? connection.localProcesses ?? 0 : 0;
  const lastFailure = connection.discovery?.state === "failed"
    ? connection.discovery.lastFailure
    : undefined;
  // The server's own words, kept only while they explain the failure on
  // screen: a later successful read retires both.
  // A GitHub connection on this computer is a local process too.
  const localProcess = stdio || (github && connection.github?.server === "local");
  const failureOutput = localProcess
    && inventory?.status === "failed"
    && lastFailure?.message === inventory.error
    ? lastFailure.output
    : undefined;
  const couldNotStart = localProcess && listable && inventory?.status === "failed";
  const selectedForNewThreads =
    connection.enabled && connection.selectForNewThreads === true;
  // Whether seeding would take it today, asked of the same predicate the
  // seeding uses, so the hint cannot promise a thread something it skips.
  const seedable =
    mcpConnectionIdsForNewThread([{ ...connection, selectForNewThreads: true }])
      .length > 0;
  // A sign-in in flight holds this row only. Its switches wait for it, since
  // it replaces the credentials they describe; every other row stays live.
  const disabled = props.disabled || props.authorizing || transportBusy;
  /*
   * Profile-wide, so every Linear row shows the same value. A paste within
   * five minutes of the copy needs no connection, so this stays on when no
   * Linear connection is installed to show it, and it is offered even on a
   * signed-out row: that row withholds the rest of its policy, but pastes
   * still attach images. Older links are read through a signed-in
   * connection offered to threads, behind a gateway that is on; the hint
   * names whichever of those is missing.
   */
  const linearPasteImagesItem = props.onLinearPasteImagesChange ? (
    <div className="settings-mcp-row__policy-item">
      <SettingsSwitch
        // Absent reads as on: an older owner answers without it.
        checked={connection.linearPasteImages !== false}
        disabled={disabled}
        label="Attach images in text pasted from Linear"
        onChange={props.onLinearPasteImagesChange}
      />
      <span className="settings-mcp-row__policy-text">
        <span className="settings-mcp-row__policy-label">
          Attach pasted images
        </span>
        <span className="settings-mcp-row__policy-hint">
          {!connection.configured
            ? "Pasting an issue or description from Linear attaches its images for five minutes after the copy. Sign in to Linear to attach older ones."
            : !props.gatewayEnabled
              ? "Pasting an issue or description from Linear attaches its images for five minutes after the copy. Turn on the managed MCP gateway to attach older ones."
              : !connection.enabled
                ? "Pasting an issue or description from Linear attaches its images for five minutes after the copy. Offer this connection to threads to attach older ones."
                : "Pasting an issue or description from Linear attaches its images. Links older than five minutes download through this connection."}
        </span>
      </span>
    </div>
  ) : null;
  // Setup happens in a terminal, so the operator comes back to this window
  // when it is done. Checking again then saves a trip to Refresh status. Only
  // while setup is unfinished: a refresh retires the connection's sessions.
  const sandboxerSetupPending = localSandboxer && sandboxerNeedsSetup(connection);
  const refreshSandboxerRef = useRef(props.onAuthorize);
  refreshSandboxerRef.current = props.onAuthorize;
  const authorizing = props.authorizing;
  const changeSandboxerTransport = async (transport: SandboxerTransport, connect = false) => {
    const change = props.desktopApi?.setSandboxerTransport;
    if (!change || transportBusy) return;
    setTransportBusy(true);
    setSandboxerSetupOpen(true);
    try {
      await change({ transport });
      props.onChanged();
      if (connect) props.onAuthorize();
    } catch (cause) {
      props.onNotice({ kind: "error", text: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      setTransportBusy(false);
    }
  };
  const connectHosted = props.desktopApi?.setSandboxerTransport
    ? () => void changeSandboxerTransport("hosted", true)
    : undefined;
  useEffect(() => {
    if (!sandboxerSetupPending || authorizing) return;
    const refresh = () => refreshSandboxerRef.current();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [authorizing, sandboxerSetupPending]);
  if (
    localSandboxer
    && connection.sandboxerCliState === "cli_missing"
    && !sandboxerSetupOpen
  ) {
    return (
      <SandboxerCompactRow
        connectionId={connection.id}
        desktopApi={props.desktopApi}
        onNotice={props.onNotice}
        disabled={disabled}
        onConnect={connectHosted}
        onSetUp={() => setSandboxerSetupOpen(true)}
      />
    );
  }
  const toolsMeta = describeManagedMcpConnectionTools(setup, inventory);
  const builtinBadgeIcon = connection.kind === "github"
    ? <GitHubIcon aria-hidden="true" size={16} />
    : connection.kind === "sandboxer"
      ? <img alt="" aria-hidden="true" src={sandboxerMark} />
      : connection.kind === "pwrsnap"
        ? <img alt="" aria-hidden="true" src={pwrSnapIcon} />
        : connection.kind === "pwrgit"
          ? <img alt="" aria-hidden="true" src={pwrGitIcon} />
          : undefined;
  return (
    <article
      className={`settings-mcp-row settings-mcp-row--managed settings-mcp-row--icons${props.highlighted ? " settings-mcp-row--revealed" : ""}`}
      data-connection-id={connection.id}
      data-health={health}
    >
      <div className="settings-mcp-row__main">
        <button
          aria-controls={expanded ? drawerId : undefined}
          aria-expanded={expanded}
          className="settings-mcp-row__toggle"
          type="button"
          onClick={() => setExpanded((current) => !current)}
        >
          <McpServerIconBadge
            builtinIcon={builtinBadgeIcon}
            displayName={connection.displayName}
            iconDataUrl={connection.iconDataUrl}
            showPip
          />
          <span aria-hidden="true" className="settings-mcp-row__chevron" />
          <span className="settings-mcp-row__name">
            {connection.displayName}
          </span>
          <span className="settings-mcp-row__meta">
            {sandboxer
              ? listable ? `remote Linux compute \u00b7 ${toolsMeta}` : "remote Linux compute"
              : stdio
                ? listable ? `local command \u00b7 ${toolsMeta}` : "local command"
                : github
                  ? (() => {
                    const host = githubMcpHost(connection.github);
                    const nameHasHost = connection.displayName
                      .toLowerCase()
                      .includes(host.toLowerCase());
                    return (
                      <>
                        {!nameHasHost ? <><code>{host}</code>{" \u00b7 "}</> : null}
                        {connection.github?.server === "local" ? "on this computer" : "GitHub-hosted"}
                        {listable ? ` \u00b7 ${toolsMeta}` : ""}
                      </>
                    );
                  })()
                  : toolsMeta}
          </span>
        </button>
        <div className="settings-mcp-row__chips">
          {AVAILABILITY_CHIP_STATES.has(setup.state)
            || Boolean(githubSetupProblem)
            || (sandboxer && sandboxerCannotStart(connection)) ? (
            <span className={`settings-pathrow__chip${chipToneClass(setup.tone)}`}>
              {setup.headline}
            </span>
          ) : null}
          {couldNotStart ? (
            <span className={`settings-pathrow__chip${chipToneClass("err")}`}>
              Could not start
            </span>
          ) : runningIn > 0 ? (
            <span
              className={`settings-pathrow__chip${chipToneClass("ok")}`}
              title={`${connection.displayName} has ${runningIn} live thread ${runningIn === 1 ? "session" : "sessions"} on this computer. Native MCP and tool search use separate sessions. Settings tests are excluded; a particular thread may still need reconnecting.`}
            >
              Running · {runningIn === 1 ? "1 session" : `${runningIn} sessions`}
            </span>
          ) : null}
          {showAuthChip ? (
            <span
              className={`settings-pathrow__chip${chipToneClass(auth.tone)}`}
              title={auth.description}
            >
              {auth.label}
            </span>
          ) : null}
        </div>
        <div className="settings-mcp-row__actions">
          {/* Nothing to test until the CLI is signed in to a usable account. */}
          {sandboxer && !listable ? null : (
            <button
              className="button button--secondary"
              disabled={disabled || !listable || inventory?.status === "loading" || inventory?.status === "unavailable"}
              title={listable
                ? ipc ? `Open and close an MCP session to test ${connection.displayName}. This can consume a one-use ticket; approve a fresh ticket before connecting a thread.`
                  : `Verify ${connection.displayName} by connecting and reading its available tools.`
                : setup.detail}
              type="button"
              onClick={testConnection}
            >
              {testResult?.status === "testing" ? "Testing..." : "Test connection"}
            </button>
          )}
          {/*
            * The wait stands where the Authorize the operator clicked was,
            * with its way out beside it. It used to be a disabled "Working..."
            * here and a Stop waiting at the top of the card, which on a long
            * list was a screen away from the row it stopped.
            */}
          {props.authorizing && !localSandboxer ? (
            <SignInWait
              name={connection.displayName}
              title={`Stop waiting for ${connection.displayName}. The sign-in page already open in your browser stops working; start again for a fresh one.`}
              onCancel={props.onCancelAuthorization}
            />
          ) : (
            <>
              {localSandboxer ? (
                <>
                  {!connection.configured && connectHosted ? (
                    <button className="button button--secondary" disabled={disabled} type="button" onClick={connectHosted}>
                      Connect Sandboxer
                    </button>
                  ) : null}
                  <SandboxerSetupAction
                    connection={connection}
                    desktopApi={props.desktopApi}
                    disabled={disabled}
                    onNotice={props.onNotice}
                  />
                  <button
                    className="button button--secondary"
                    disabled={disabled}
                    type="button"
                    onClick={props.onAuthorize}
                  >
                    {props.authorizing ? "Checking status..." : "Refresh status"}
                  </button>
                </>
              ) : app ? (
                <LocalConnectionActions
                  app={app}
                  busy={props.busy}
                  configured={connection.configured}
                  desktopApi={props.desktopApi}
                  disabled={props.disabled}
                  status={localStatus}
                  onChanged={refreshStatus}
                  onNotice={props.onNotice}
                />
              ) : stdio || ipc || github || boat || connection.authMode === "none" ? null : (
                <button
                  className="button button--secondary"
                  disabled={props.disabled}
                  title={
                    connection.configured
                      ? `Sign in to ${connection.displayName} again and replace the credentials PwrAgent holds. Use this when it stops working or you want a different account.`
                      : `Sign in to ${connection.displayName} in your browser. PwrAgent stores the credentials encrypted in this profile.`
                  }
                  type="button"
                  onClick={props.onAuthorize}
                >
                  {props.busy
                    ? "Working..."
                    : connection.configured ? "Reauthorize" : sandboxer ? "Connect Sandboxer" : "Authorize"}
                </button>
              )}
              {/*
                * Disconnect and Remove differ only in whether the row survives, and
                * nothing on screen said so -- two destructive-looking buttons side
                * by side with no way to tell which one you wanted.
                */}
              {connection.configured
                && (ipc || (connection.authMode !== "local_cli"
                  && connection.authMode !== "none")) ? (
                <button
                  className="button button--ghost"
                  disabled={props.disabled}
                  title={ipc ? `Clear the saved IPC session token for ${connection.displayName}, close its sessions and stop offering it to threads. The server app owns revocation of its approval.`
                    : `Discard the credentials PwrAgent holds for ${connection.displayName} and close its open sessions. The connection stays in this list, so you can authorize it again without retyping its URL.`}
                  type="button"
                  onClick={props.onDisconnect}
                >
                  Disconnect
                </button>
              ) : null}
              {connection.kind === "remote" || stdio || github ? (
                <>
                  {/*
                    * A connection's URL is not a write-once field. `create`
                    * persists before authorization is attempted, so without Edit a
                    * single mistyped character left a dead row whose only exit was
                    * Remove and retype.
                    */}
                  <button
                    // A command that will not start is fixed here, so the
                    // way out is drawn as the next step, not a quiet option.
                    className={`button ${couldNotStart || !connection.configured
                      ? "button--secondary"
                      : "button--ghost"}`}
                    disabled={props.disabled}
                    title={github
                      ? `Rename ${connection.displayName}, or change its account, server, toolsets or skills. Threads using it reconnect with the change.`
                      : stdio
                      ? `Rename ${connection.displayName}, or change its command, arguments, folder or environment. Threads running it restart with the change.`
                      : `Rename ${connection.displayName} or point it at a different URL. A changed URL discards the stored credentials, because they were issued by the old server.`}
                    type="button"
                    onClick={props.onEdit}
                  >
                    Edit
                  </button>
                  <button
                    className="button button--ghost settings-mcp-row__remove"
                    disabled={props.disabled}
                    title={github
                      ? `Delete ${connection.displayName} from PwrAgent entirely -- the row and any stored token. Your GitHub CLI sign-in is not touched.`
                      : stdio
                      ? `Delete ${connection.displayName} from PwrAgent entirely -- the row, its command, and its stored secrets. Threads running it stop it.`
                      : `Delete ${connection.displayName} from PwrAgent entirely -- the row, its URL, and its credentials. Threads that selected it lose access to it.`}
                    type="button"
                    onClick={props.onRemove}
                  >
                    Remove
                  </button>
                </>
              ) : null}
            </>
          )}
        </div>
      </div>
      {props.authorizing && !localSandboxer ? (
        <McpSignInPanel
          connectionId={connection.id}
          desktopApi={props.desktopApi}
          displayName={connection.displayName}
          pendingAuthorization={connection.pendingAuthorization}
          onSubmitted={async () => {
            await props.onChanged?.();
          }}
        />
      ) : null}
      <div className="settings-mcp-row__detail">
        {/*
          * The endpoint is the one thing in this row an operator has to hand
          * to something else verbatim -- a `curl`, a bug report, the agent's
          * own config when a server turns out to belong there instead. It was
          * selectable text in a row full of buttons, which in practice means
          * a drag that catches the row instead.
          */}
        {sandboxer ? (
          // The launched command moves to the drawer: nobody pastes it.
          <SandboxerSetupDetail
            connection={connection}
            desktopApi={props.desktopApi}
            detail={setup.detail}
            onNotice={props.onNotice}
          />
        ) : boat ? (
          // The key field stands where another row shows its URL.
          <BoatSetupDetail
            connection={connection}
            desktopApi={props.desktopApi}
            detail={setup.detail}
            disabled={disabled}
            onChanged={props.onChanged}
            onNotice={props.onNotice}
          />
        ) : (
          <>
            {connection.stdio ? (
              <SettingsCopyValue
                compact
                desktopApi={props.desktopApi}
                label={`${connection.displayName} command`}
                value={formatMcpCommandLine(connection.stdio)}
              />
            ) : github && connection.github ? (() => {
              const host = githubMcpHost(connection.github);
              const hostedUrl = githubMcpHostedUrl(host);
              if (connection.github.server === "local") {
                return (
                  <SettingsCopyValue
                    compact
                    desktopApi={props.desktopApi}
                    label={`${connection.displayName} command`}
                    value={githubRowCommandLine(connection.github)}
                  />
                );
              }
              return hostedUrl ? (
                <SettingsCopyValue
                  compact
                  desktopApi={props.desktopApi}
                  label={`${connection.displayName} MCP URL`}
                  value={hostedUrl}
                />
              ) : null;
            })() : connection.kind === "pwrsnap" || connection.kind === "pwrgit" ? null : (
              // PwrSnap and PwrGit have no URL: PwrAgent starts the relay
              // inside the app's own install.
              <SettingsCopyValue
                compact
                desktopApi={props.desktopApi}
                label={`${connection.displayName} MCP URL`}
                value={connection.serverUrl}
              />
            )}
            {/*
              * While it waits, the remedy line would still be telling the operator
              * to authorize -- the thing they just did. It says where the sign-in
              * actually is instead.
              */}
            {github && (githubSetupProblem || (!connection.configured && connection.github?.account === "gh_cli" && (connection.githubAccount?.state === "signed_out" || connection.githubAccount?.state === "rejected"))) ? (() => {
              const host = githubMcpHost(connection.github);
              const signedOutError = !githubSetupProblem && connection.githubAccount?.state === "signed_out"
                ? `gh isn't signed in to ${host}. Sign in in a terminal, then test again.`
                : setup.detail;
              const loginCmd = host === GITHUB_MCP_PUBLIC_HOST
                ? "gh auth login"
                : `gh auth login --hostname ${host}`;
              return (
                <>
                  <p className="settings-mcp-row__error" role="alert">
                    {signedOutError}
                  </p>
                  {!githubSetupProblem ? (
                    <SettingsCopyValue
                      compact
                      desktopApi={props.desktopApi}
                      label={`sign-in command for ${host}`}
                      value={loginCmd}
                    />
                  ) : null}
                </>
              );
            })() : (
              <p className="settings-mcp-row__state">
                {props.authorizing
                  ? `Finish signing in to ${connection.displayName} in your browser.`
                  : setup.detail}
              </p>
            )}
          </>
        )}
        {props.authorizationError ? (
          <p
            className="settings-mcp-row__error settings-mcp-row__error--sign-in"
            role="alert"
          >
            Sign-in failed: {props.authorizationError}
          </p>
        ) : null}
        {testResult ? (
          <p className="settings-mcp-row__state" role="status">
            {testResult.status === "testing"
              ? `Testing ${connection.displayName}...`
              : testResult.status === "passed"
                ? `Connection test passed · ${testResult.toolCount} ${testResult.toolCount === 1 ? "tool" : "tools"} · ${(testResult.elapsedMs / 1_000).toFixed(1)} s. Tested a separate session; existing thread sessions were not reconnected.`
                : `Connection test failed after ${(testResult.elapsedMs / 1_000).toFixed(1)} s.`}
          </p>
        ) : null}
        {listable && inventory?.status === "failed" ? (
          <p className="settings-mcp-row__error">{inventory.error}</p>
        ) : null}
        {failureOutput ? (
          <pre
            aria-label={`${connection.displayName} output`}
            className="settings-mcp-local__output"
          >
            {failureOutput}
          </pre>
        ) : null}
      </div>
      {expanded ? (
        <div className="settings-mcp-row__drawer" id={drawerId}>
          {inventory?.status === "loaded" ? (
            <McpInventoryLine
              className="settings-mcp-row__tools"
              label="Tools"
              previewLimit={TOOL_PREVIEW_LIMIT}
              values={inventory.tools}
            />
          ) : (
            <p className="settings-mcp-row__drawer-note">
              {!listable
                ? "Tools are listed once this connection can be reached."
                : inventory?.status === "failed"
                  ? "PwrAgent could not read this server's tools."
                  : inventory?.status === "unavailable"
                    ? "Tool lists aren't available for this connection."
                    : "Reading tools..."}
            </p>
          )}
          {sandboxer ? (
            <SandboxerDrawerDetail
              hosted={!localSandboxer}
              desktopApi={props.desktopApi}
              onNotice={props.onNotice}
            />
          ) : null}
        </div>
      ) : null}
      {sandboxer && props.desktopApi?.setSandboxerTransport ? (
        <label className="settings-mcp-row__state">
          Connection method
          <Select
            aria-label="Sandboxer connection method"
            className="settings-select settings-select--chip"
            disabled={disabled}
            value={localSandboxer ? "local_cli" : "hosted"}
            options={[
              { value: "hosted", label: "Hosted · browser sign-in" },
              { value: "local_cli", label: "Local CLI · existing login or API key" },
            ]}
            onChange={(value) => void changeSandboxerTransport(value as SandboxerTransport)}
          />
        </label>
      ) : null}
      {/*
        * The two switches answer different questions, and side by side with
        * one-word labels they read as a pair of the same thing. Offer decides
        * whether a thread may use the connection at all; the second decides
        * whether a thread that does not exist yet starts with it chosen. Each
        * says so under its name, and the second follows the first: a
        * connection no thread may use cannot be pre-selected on one.
        *
        * Withheld until PwrAgent holds credentials -- a switch claiming a
        * connection is on while it cannot serve a single tool was the defect
        * `resolveMcpConnectionSetup` exists to prevent.
        */}
      {props.onAvailabilityChange && setup.offersAvailabilitySwitch ? (
        <div className="settings-mcp-row__policy">
          <div className="settings-mcp-row__policy-item">
            <SettingsSwitch
              checked={connection.enabled}
              // The gateway switch above already states the reason every
              // connection is off, and the row's own state line repeats it, so
              // this reads as a consequence rather than a dead control.
              disabled={disabled || !props.gatewayEnabled}
              label={`Offer ${connection.displayName} to threads`}
              onChange={props.onAvailabilityChange}
            />
            <span className="settings-mcp-row__policy-text">
              <span className="settings-mcp-row__policy-label">
                Offer to threads
              </span>
              <span className="settings-mcp-row__policy-hint">
                Any thread can choose it under MCP access.
              </span>
            </span>
          </div>
          {props.onSelectForNewThreadsChange ? (
            <div className="settings-mcp-row__policy-item">
              <SettingsSwitch
                // Shown as what a new thread will actually get. A parked
                // connection keeps the stored preference -- offering it again
                // brings the default back -- but it is not seeded, so an `On`
                // here would be a promise the next thread breaks.
                checked={selectedForNewThreads}
                disabled={
                  disabled
                  || !props.gatewayEnabled
                  || !connection.enabled
                }
                label={`Select ${connection.displayName} for new threads`}
                onChange={props.onSelectForNewThreadsChange}
              />
              <span className="settings-mcp-row__policy-text">
                <span className="settings-mcp-row__policy-label">
                  Select for new threads
                </span>
                <span className="settings-mcp-row__policy-hint">
                  {!connection.enabled
                    ? "Offer it to threads first."
                    : seedable
                      ? "New threads start with it selected. Existing threads keep theirs."
                      : "New threads skip it until it is signed in again."}
                </span>
              </span>
            </div>
          ) : null}
          {sandboxer && props.onSandboxerCleanupOnPrCloseChange ? (
            <div className="settings-mcp-row__policy-item">
              <SettingsSwitch
                // Absent reads as on: an older owner answers without it.
                checked={connection.sandboxerCleanupOnPrClose !== false}
                disabled={disabled}
                label="Clean up Sandboxer sandboxes when PRs close"
                onChange={props.onSandboxerCleanupOnPrCloseChange}
              />
              <span className="settings-mcp-row__policy-text">
                <span className="settings-mcp-row__policy-label">
                  Clean up when PRs close
                </span>
                <span className="settings-mcp-row__policy-hint">
                  Delete each sandbox a thread created once all of its PRs
                  merge or close. Without a delete tool, PwrAgent stops it.
                </span>
              </span>
            </div>
          ) : null}
          {linearPasteImagesItem}
          {boat ? (
            <BoatPolicyControls
              connection={connection}
              desktopApi={props.desktopApi}
              disabled={disabled}
              onChanged={props.onChanged}
              onNotice={props.onNotice}
            />
          ) : null}
          {/*
            * A choice of three, not a switch: each mode is a different
            * question about every tool, and its line under the field says
            * which. Not tied to Offer: the mode can be set before the
            * connection is offered, and nothing reads it until it is.
            */}
          {props.onToolApprovalChange ? (
            <div className="settings-mcp-row__policy-item settings-mcp-row__policy-item--choice">
              <span className="settings-mcp-row__policy-text">
                <span className="settings-mcp-row__policy-label" id={toolApprovalLabelId}>
                  Tool approval
                </span>
                <Select
                  aria-describedby={toolApprovalHintId}
                  aria-labelledby={toolApprovalLabelId}
                  className="settings-select settings-select--chip"
                  disabled={disabled || !props.gatewayEnabled}
                  options={TOOL_APPROVAL_OPTIONS}
                  value={toolApproval}
                  onChange={props.onToolApprovalChange}
                />
                <span className="settings-mcp-row__policy-hint" id={toolApprovalHintId}>
                  {(sandboxer || boat) && toolApproval === "approve"
                    ? `Selecting ${connection.displayName} in a conversation allows its sandbox tools, including commands and file writes. Creating or resuming starts billing.`
                    : TOOL_APPROVAL_OPTIONS.find((option) => option.value === toolApproval)?.description}
                  {" "}Full Access threads never ask.
                </span>
                {props.onProjectToolApprovalChange ? (
                  <McpProjectToolApprovals
                    connectionName={connection.displayName}
                    desktopApi={props.desktopApi}
                    disabled={disabled || !props.gatewayEnabled}
                    entries={connection.projectToolApprovals ?? []}
                    options={TOOL_APPROVAL_OPTIONS}
                    onChange={props.onProjectToolApprovalChange}
                  />
                ) : null}
              </span>
            </div>
          ) : null}
        </div>
      ) : linearPasteImagesItem ? (
        <div className="settings-mcp-row__policy">{linearPasteImagesItem}</div>
      ) : null}
    </article>
  );
}

/**
 * A local application's setup ladder, one rung at a time.
 *
 * Each state offers exactly the action that advances it: a bare Authorize
 * before the app is installed and running with Local Agent Access would fail
 * with a connection error and name no cause. The probe itself lives in the
 * row, because the state line needs the same answer.
 */
/**
 * PwrSnap or PwrGit before its app's relay is found: one line with what the
 * app gives an agent and the step that gets it there (Get, Update or Open).
 */
function SuggestedPwrSuiteRow(props: {
  busy: boolean;
  connection: McpConnectionStatus;
  desktopApi?: DesktopApi;
  disabled: boolean;
  onChanged: () => void;
  onNotice: (notice: ActionNotice) => void;
}) {
  const app = props.connection.kind === "pwrgit" ? "PwrGit" : "PwrSnap";
  const { status, refresh } = useLocalConnectionStatus(app, props.desktopApi);
  const onChanged = props.onChanged;
  const refreshStatus = useCallback(() => {
    void refresh();
    onChanged();
  }, [onChanged, refresh]);
  return (
    <CompactMcpConnectionRow
      connectionId={props.connection.id}
      meta={PWRSUITE_PLUGIN_SUMMARY[app]}
      name={props.connection.displayName}
    >
      <LocalConnectionActions
        app={app}
        busy={props.busy}
        configured={props.connection.configured}
        desktopApi={props.desktopApi}
        disabled={props.disabled}
        status={status}
        onChanged={refreshStatus}
        onNotice={props.onNotice}
      />
    </CompactMcpConnectionRow>
  );
}

/**
 * Sandboxer before it is signed in: one line with Connect (the hosted
 * service, in the browser) and Set up, which opens its full setup in the
 * plugin store. While a sign-in waits, the line holds the wait instead.
 */
function SuggestedSandboxerRow(props: {
  authorizationError?: string;
  authorizing: boolean;
  connection: McpConnectionStatus;
  /** Where setup stands, in the row's own words (`resolveMcpConnectionSetup`). */
  setupHeadline: string;
  desktopApi?: DesktopApi;
  disabled: boolean;
  onCancelAuthorization: () => void;
  onConnect?: () => void;
  onNotice: (notice: ActionNotice) => void;
  onSetUp: () => void;
}) {
  if (props.authorizing) {
    return (
      <CompactMcpConnectionRow
        connectionId={props.connection.id}
        meta="Finish signing in to Sandboxer in your browser."
        name={props.connection.displayName}
      >
        <SignInWait
          name={props.connection.displayName}
          title="Stop waiting for Sandboxer. The sign-in page already open in your browser stops working; start again for a fresh one."
          onCancel={props.onCancelAuthorization}
        />
      </CompactMcpConnectionRow>
    );
  }
  // Part way through the Local CLI path, the line says where it stands and
  // leaves Connect (which would switch to the hosted service) to the full
  // setup, where the choice between the two is on screen.
  const localCliInProgress = props.connection.authMode === "local_cli"
    && props.connection.sandboxerCliState !== "cli_missing";
  return (
    <SandboxerCompactRow
      connectionId={props.connection.id}
      desktopApi={props.desktopApi}
      disabled={props.disabled}
      {...(props.authorizationError ? { error: `Sign-in failed: ${props.authorizationError}` } : {})}
      {...(localCliInProgress
        ? { meta: `Local CLI \u00b7 ${props.setupHeadline}` }
        : props.onConnect ? { onConnect: props.onConnect } : {})}
      onNotice={props.onNotice}
      onSetUp={props.onSetUp}
    />
  );
}

/** One entry in the plugin store's catalog. */
function PluginStoreTile(props: {
  by: string;
  children: ReactNode;
  /** The custom-server entry, drawn dashed because it is not one server. */
  custom?: boolean;
  description: string;
  /**
   * The product's own mark, where PwrAgent ships one, drawn as published:
   * an `<img>` of the file under `assets/<vendor>/`, never redrawn.
   */
  icon?: ReactNode;
  name: string;
  status?: ReactNode;
}) {
  return (
    <section
      aria-label={props.name}
      className={`plugin-store__tile${props.custom ? " plugin-store__tile--custom" : ""}`}
    >
      <div className="plugin-store__tile-top">
        {props.icon}
        <span className="plugin-store__tile-name">{props.name}</span>
        <span className="plugin-store__tile-by">{props.by}</span>
      </div>
      <p className="plugin-store__tile-description">{props.description}</p>
      <div className="plugin-store__tile-foot">
        {props.status}
        <div className="plugin-store__tile-actions">{props.children}</div>
      </div>
    </section>
  );
}

/**
 * PwrSnap or PwrGit in the store. Set up, it points at its row; otherwise it
 * offers the same Get, Update or Open step as its suggestion.
 */
function PwrSuiteStoreTile(props: {
  connection: McpConnectionStatus;
  desktopApi?: DesktopApi;
  disabled: boolean;
  onChanged: () => void;
  onNotice: (notice: ActionNotice) => void;
  onShow: () => void;
}) {
  const app = props.connection.kind === "pwrgit" ? "PwrGit" : "PwrSnap";
  // Set up, the tile only points at its row, which already probes the app.
  const { status, refresh } = useLocalConnectionStatus(
    props.connection.configured ? undefined : app,
    props.desktopApi,
  );
  const onChanged = props.onChanged;
  const refreshStatus = useCallback(() => {
    void refresh();
    onChanged();
  }, [onChanged, refresh]);
  const installed = status?.availability === "installed" || status?.availability === "running";
  return (
    <PluginStoreTile
      by="PwrDrvr app"
      description={PWRSUITE_PLUGIN_SUMMARY[app].split(" \u00b7 ")[0]!}
      icon={(
        <img
          alt=""
          aria-hidden="true"
          className="plugin-store__tile-icon plugin-store__tile-icon--app"
          height={28}
          src={app === "PwrGit" ? pwrGitIcon : pwrSnapIcon}
          width={28}
        />
      )}
      name={app}
      status={props.connection.configured ? (
        <span className={`settings-pathrow__chip${chipToneClass("ok")}`}>Installed</span>
      ) : status ? (
        <span className={`settings-pathrow__chip${chipToneClass(installed ? "warn" : "idle")}`}>
          {installed ? "Update needed" : "Not installed"}
        </span>
      ) : null}
    >
      {props.connection.configured ? (
        <button
          aria-label={`Show ${app}`}
          className="button button--secondary"
          disabled={props.disabled}
          type="button"
          onClick={props.onShow}
        >
          Show
        </button>
      ) : (
        <LocalConnectionActions
          app={app}
          busy={false}
          configured={props.connection.configured}
          desktopApi={props.desktopApi}
          disabled={props.disabled}
          status={status}
          onChanged={refreshStatus}
          onNotice={props.onNotice}
        />
      )}
    </PluginStoreTile>
  );
}

function LocalConnectionActions(props: {
  app: "PwrSnap" | "PwrGit";
  busy: boolean;
  configured: boolean;
  desktopApi?: DesktopApi;
  disabled: boolean;
  status: PwrSnapConnectionStatus | PwrGitConnectionStatus | undefined;
  onChanged: () => void;
  onNotice: (notice: ActionNotice) => void;
}) {
  const [pending, setPending] = useState(false);
  const desktopApi = props.desktopApi;
  const open = props.app === "PwrGit" ? desktopApi?.openPwrGit : desktopApi?.openPwrSnap;
  const download = props.app === "PwrGit"
    ? desktopApi?.openPwrGitDownload
    : desktopApi?.openPwrSnapDownload;

  // Every action here is invoked as `void run(...)`, so a rejection would
  // escape as an unhandled rejection and the button would simply revert —
  // indistinguishable from a click that did nothing. On a federated window
  // the pairing IPC always rejects, so that state would be permanent.
  const run = async (
    action: () => Promise<ActionNotice | undefined>,
  ): Promise<void> => {
    setPending(true);
    try {
      const notice = await action();
      props.onChanged();
      if (notice) props.onNotice(notice);
    } catch (cause) {
      props.onNotice({
        kind: "error",
        text: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setPending(false);
    }
  };

  const busy = props.busy || pending;
  const status = props.status;
  const running = status?.availability === "running";
  const installed = status?.availability === "installed" || running;

  // Still checking: an action now would guess at the app's state.
  if (!status) return null;

  if (!installed) {
    return (
      <button
        className="button button--secondary"
        disabled={busy}
        type="button"
        onClick={() => void run(async () => {
          const response = await download?.();
          if (response && !response.opened) {
            return {
              kind: "error",
              text:
                response.error
                ?? `PwrAgent could not open the ${props.app} download page.`,
            };
          }
          return undefined;
        })}
      >
        Get {props.app}
      </button>
    );
  }

  // Installed, but too old to ship the relay PwrAgent starts.
  if (!props.configured) {
    return (
      <button
        className="button button--secondary"
        disabled={busy}
        type="button"
        onClick={() => void run(async () => {
          const response = await download?.();
          if (response && !response.opened) {
            return {
              kind: "error",
              text:
                response.error
                ?? `PwrAgent could not open the ${props.app} download page.`,
            };
          }
          return undefined;
        })}
      >
        Update {props.app}
      </button>
    );
  }

  if (!running) {
    return (
      <button
        className="button button--secondary"
        disabled={busy}
        type="button"
        onClick={() => void run(async () => {
          const response = await open?.();
          if (response && !response.opened) {
            return {
              kind: "error",
              text: response.error ?? `PwrAgent could not open ${props.app}.`,
            };
          }
          return undefined;
        })}
      >
        Open {props.app}
      </button>
    );
  }

  // Running with the relay: there is nothing to sign in to. The app asks
  // the operator to approve each thread's session in its own window.
  return null;
}

/**
 * A sign-in waiting on the browser, standing where the control that started it
 * was, with its way out beside it.
 */
function SignInWait(props: {
  name: string;
  /** What calling it off does, for the button's tooltip. */
  title: string;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  // The control the operator used to start the sign-in was replaced by this,
  // and focus went with it to the document. Keyboard focus lands on the way
  // out instead of back at the top of the window.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body) cancelRef.current?.focus();
  }, []);
  return (
    <>
      <SettingsPendingIndicator pending label="Waiting for sign-in…" />
      <button
        ref={cancelRef}
        aria-label={`Cancel sign-in to ${props.name}`}
        className="button button--secondary"
        title={props.title}
        type="button"
        onClick={props.onCancel}
      >
        Cancel sign-in
      </button>
    </>
  );
}

function McpServerRow(props: {
  disabled: boolean;
  expanded: boolean;
  server: CodexMcpServerSummary;
  /** Where this server's sign-in is, while one is in flight. */
  signIn?: CodexSignInPhase;
  /** Why this server's last sign-in failed, until it is tried again. */
  signInError?: string;
  onCancelSignIn: () => void;
  onRemove: () => void;
  onSignIn: () => void;
  onToggle: () => void;
}) {
  const server = props.server;
  const drawerId = useId();
  const [menuPosition, setMenuPosition] = useState<ChipContextMenuPosition>();
  const menuInvokerRef = useRef<HTMLButtonElement | null>(null);
  const health = readMcpServerHealth(server);
  const auth = describeMcpAuthStatus(server.authStatus);
  const canSignIn = auth.canSignIn;
  const openMenu = (event: { currentTarget: HTMLButtonElement }) => {
    const rect = event.currentTarget.getBoundingClientRect();
    menuInvokerRef.current = event.currentTarget;
    setMenuPosition({
      x: rect.left,
      y: rect.bottom + 4,
      anchorTop: rect.top,
      anchorLeft: rect.left,
      anchorRight: rect.right,
    });
  };

  return (
    <article className="settings-mcp-row" data-health={health}>
      <div className="settings-mcp-row__main">
        <button
          aria-controls={props.expanded ? drawerId : undefined}
          aria-expanded={props.expanded}
          className="settings-mcp-row__toggle"
          type="button"
          onClick={props.onToggle}
        >
          <span
            aria-hidden="true"
            className="settings-mcp-row__health"
          />
          <span aria-hidden="true" className="settings-mcp-row__chevron" />
          <span className="settings-mcp-row__name">{server.name}</span>
          <span className="settings-mcp-row__meta">
            {describeMcpServerTools(server, health)}
          </span>
        </button>
        <div className="settings-mcp-row__chips">
          <span
            className={`settings-pathrow__chip${chipToneClass(auth.tone)}`}
            title={auth.description}
          >
            {auth.label}
          </span>
        </div>
        <div className="settings-mcp-row__actions">
          {props.signIn === "browser" ? (
            <SignInWait
              name={server.name}
              title={`Stop waiting for ${server.name}. Sign in again for a fresh link.`}
              onCancel={props.onCancelSignIn}
            />
          ) : props.signIn === "starting" ? (
            <SettingsPendingIndicator pending label="Starting…" />
          ) : (
            <>
              {health === "needsSignIn" ? (
                <button
                  className="button button--secondary"
                  disabled={props.disabled}
                  type="button"
                  onClick={props.onSignIn}
                >
                  Sign in
                </button>
              ) : null}
              <button
                aria-expanded={Boolean(menuPosition)}
                aria-haspopup="menu"
                aria-label={`More actions for ${server.name}`}
                className="button button--ghost settings-mcp-row__more"
                disabled={props.disabled}
                title={`More actions for ${server.name}`}
                type="button"
                onClick={openMenu}
              >
                <span aria-hidden="true">···</span>
              </button>
            </>
          )}
        </div>
      </div>
      {props.signIn === "browser" ? (
        <p className="settings-mcp-row__state">
          Finish signing in to {server.name} in your browser.
        </p>
      ) : props.signIn === "starting" ? (
        <p className="settings-mcp-row__state">
          Signed in. Starting {server.name} with the new credentials.
        </p>
      ) : props.signInError ? (
        <p
          className="settings-mcp-row__error settings-mcp-row__error--sign-in"
          role="alert"
        >
          {props.signInError}
        </p>
      ) : server.startupError ? (
        <p className="settings-mcp-row__error">{server.startupError}</p>
      ) : health === "needsSignIn" ? (
        <p className="settings-mcp-row__error">
          Sign in to load this server's tools.
        </p>
      ) : null}
      {props.expanded ? (
        <div className="settings-mcp-row__drawer" id={drawerId}>
          <McpInventoryLine
            className="settings-mcp-row__tools"
            label="Tools"
            previewLimit={TOOL_PREVIEW_LIMIT}
            values={server.tools}
          />
        </div>
      ) : null}
      {menuPosition && menuInvokerRef.current ? (
        <ChipContextMenu
          className="settings-mcp-context-menu"
          items={[
            ...(canSignIn
              ? [{
                  label: health === "needsSignIn"
                    ? `Sign in to ${server.name}`
                    : `Sign in to ${server.name} again`,
                  action: props.onSignIn,
                }]
              : []),
            {
              label: `Remove ${server.name}`,
              action: props.onRemove,
              separated: canSignIn,
            },
          ]}
          position={menuPosition}
          returnFocusTo={menuInvokerRef.current}
          onClose={() => setMenuPosition(undefined)}
        />
      ) : null}
    </article>
  );
}
