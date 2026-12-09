import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import {
  MCP_CONNECTION_IDS,
  BOAT_API_URL,
  BOAT_MCP_CONNECTION_ID,
  PWRSNAP_MCP_CONNECTION_ID,
  PWRGIT_MCP_CONNECTION_ID,
  SANDBOXER_MCP_CONNECTION_ID,
  SANDBOXER_MCP_URL,
  isSandboxerTransport,
  normalizeBoatSandboxPolicy,
  type BoatSandboxPolicy,
  type SandboxerTransport,
  isBuiltInMcpConnectionId,
  isMcpConnectionToolApproval,
  isValidMcpHttpHeaderName,
  MCP_STDIO_ENV_NAME_PATTERN,
  type McpConnectionProjectToolApproval,
  type McpConnectionRecord,
  type McpConnectionToolApproval,
  type McpHttpHeaderEntry,
  type McpOAuthClientConfig,
  type McpStdioLaunch,
  upsertMcpConnectionProjectToolApproval,
} from "@pwragent/shared/contracts/mcp-connections";
import { isMcpIpcUrl, parseMcpIpcUrl } from "@pwragent/shared/mcp-ipc-url";
import { isLinearMcpServerUrl } from "@pwragent/shared/linear-paste";
import {
  GITHUB_MCP_PUBLIC_HOST,
  canonicalGithubMcpHost,
  isGithubMcpAccountSource,
  isGithubMcpServerLocation,
  isReservedGithubMcpHost,
  normalizeGithubMcpToolsets,
  type GithubMcpSettings,
} from "@pwragent/shared/github-mcp";
import { resolveDesktopConfigPath } from "../settings/desktop-config";
import { validateMcpIpcPlatform } from "./mcp-ipc-http";
import {
  applyTomlEdits,
  parseTomlTables,
  type TomlEditScalar,
} from "../settings/toml-editor";

const CONNECTIONS_TABLE = ["mcp_connections", "connections"] as const;
// One table for every connection, built-in or stored, so a project's Tool
// approval needs no per-connection key and a stored row keeps its shape:
// `{ connection, repository, tool_approval }`.
const PROJECT_TOOL_APPROVAL_TABLE = ["mcp_connections", "project_tool_approval"] as const;
// PwrSnap is synthesized rather than stored, so it has no row to carry an
// `enabled` flag. A scalar beside the table records the one piece of PwrSnap
// state the operator owns, without a phantom row that `create` and `remove`
// would have to preserve on every rewrite.
const PWRSNAP_ENABLED_PATH = ["mcp_connections", "pwrsnap_enabled"] as const;
// The same reasoning covers the new-thread default, which is the second piece
// of built-in state the operator owns.
const BUILT_IN_SELECT_FOR_NEW_THREADS_KEYS = {
  [PWRSNAP_MCP_CONNECTION_ID]: "pwrsnap_select_for_new_threads",
  [PWRGIT_MCP_CONNECTION_ID]: "pwrgit_select_for_new_threads",
  [SANDBOXER_MCP_CONNECTION_ID]: "sandboxer_select_for_new_threads",
  [BOAT_MCP_CONNECTION_ID]: "boat_select_for_new_threads",
} as const;
// And the tool approval mode, the third.
const BUILT_IN_TOOL_APPROVAL_KEYS = {
  [PWRSNAP_MCP_CONNECTION_ID]: "pwrsnap_tool_approval",
  [PWRGIT_MCP_CONNECTION_ID]: "pwrgit_tool_approval",
  [SANDBOXER_MCP_CONNECTION_ID]: "sandboxer_tool_approval",
  [BOAT_MCP_CONNECTION_ID]: "boat_tool_approval",
} as const;
// Selecting a paid compute connection in a thread is the consent, so its
// stored-as-absence default is `approve` rather than `auto`.
const APPROVE_BY_DEFAULT_IDS: ReadonlySet<string> = new Set([
  SANDBOXER_MCP_CONNECTION_ID,
  BOAT_MCP_CONNECTION_ID,
]);
const BOAT_POLICY_KEYS = {
  keepCredentialsOut: "boat_keep_credentials_out",
  defaultType: "boat_default_type",
  defaultTtlMinutes: "boat_default_ttl_minutes",
  maxType: "boat_max_type",
  maxTtlMinutes: "boat_max_ttl_minutes",
} as const satisfies Record<keyof BoatSandboxPolicy, string>;
const CONNECTION_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
// PwrSnap has no URL: PwrAgent starts the `pwrsnap-mcp` relay inside the
// PwrSnap install. This names it the way a local command row is named.
const PWRSNAP_SERVER_URL = "stdio:pwrsnap";

type StoredConnectionRow = Record<
  string,
  TomlEditScalar | string[]
>;

export type McpConnectionRegistryOptions = {
  configPath?: string;
  now?: () => number;
  randomId?: () => string;
};

export class McpConnectionRegistry {
  private readonly configPath: string;
  private readonly now: () => number;
  private readonly randomId: () => string;
  private parsedConnections?: { contentHash: string } & (
    | { table: Record<string, unknown> }
    | { error: string }
  );

  constructor(options: McpConnectionRegistryOptions = {}) {
    this.configPath = options.configPath ?? resolveDesktopConfigPath();
    this.now = options.now ?? Date.now;
    this.randomId =
      options.randomId ?? (() => randomBytes(5).toString("base64url").toLowerCase());
  }

  list(): McpConnectionRecord[] {
    // Pass a concrete table even when the section is absent so the helpers'
    // default arguments cannot read the file again.
    const table = this.readConnectionsTable();
    const projects = readProjectToolApprovals(table);
    return [
      this.pwrSnapConnection(table),
      this.pwrGitConnection(table),
      this.sandboxerConnection(table),
      this.boatConnection(table),
      ...this.readStoredConnections(table),
    ].map((connection) => {
      const entries = projects.get(connection.id);
      return entries?.length ? { ...connection, projectToolApprovals: entries } : connection;
    });
  }

  get(connectionId: string): McpConnectionRecord | undefined {
    return this.list().find((connection) => connection.id === connectionId);
  }

  /**
   * Park or restore a connection profile-wide.
   *
   * A disabled connection keeps its credentials and its authorization state;
   * it is simply withheld from threads. That is the difference between this
   * and `remove`, which discards the connection outright.
   */
  setEnabled(connectionId: string, enabled: boolean): McpConnectionRecord {
    if (connectionId === SANDBOXER_MCP_CONNECTION_ID) {
      this.writeScalar(["mcp_connections", "sandboxer_enabled"], enabled);
      return this.sandboxerConnection();
    }
    if (connectionId === BOAT_MCP_CONNECTION_ID) {
      this.writeScalar(["mcp_connections", "boat_enabled"], enabled);
      return this.boatConnection();
    }
    if (connectionId === PWRGIT_MCP_CONNECTION_ID) {
      this.writeScalar(["mcp_connections", "pwrgit_enabled"], enabled);
      return this.pwrGitConnection();
    }
    if (connectionId === PWRSNAP_MCP_CONNECTION_ID) {
      this.writeScalar(PWRSNAP_ENABLED_PATH, enabled);
      return this.pwrSnapConnection();
    }
    const current = this.readStoredConnections();
    const target = current.find((connection) => connection.id === connectionId);
    if (!target) {
      throw new Error("That MCP connection no longer exists.");
    }
    if (target.enabled === enabled) return target;
    const updated: McpConnectionRecord = {
      ...target,
      enabled,
      updatedAt: this.now(),
    };
    this.writeStoredConnections(
      current.map((connection) =>
        connection.id === connectionId ? updated : connection,
      ),
    );
    return updated;
  }

  /**
   * Choose whether a new thread starts with this connection selected.
   *
   * Independent of `setEnabled` on purpose: parking a connection must not
   * forget that the operator wanted it on new threads, so re-offering it
   * restores the default without a second trip to this switch. The seeding
   * side is what refuses a parked connection.
   */
  setSelectForNewThreads(
    connectionId: string,
    selectForNewThreads: boolean,
  ): McpConnectionRecord {
    if (isBuiltInMcpConnectionId(connectionId)) {
      this.writeScalar(
        ["mcp_connections", BUILT_IN_SELECT_FOR_NEW_THREADS_KEYS[connectionId]],
        selectForNewThreads,
      );
      return this.get(connectionId)!;
    }
    const current = this.readStoredConnections();
    const target = current.find((connection) => connection.id === connectionId);
    if (!target) {
      throw new Error("That MCP connection no longer exists.");
    }
    if (target.selectForNewThreads === selectForNewThreads) return target;
    const updated: McpConnectionRecord = {
      ...target,
      selectForNewThreads,
      updatedAt: this.now(),
    };
    this.writeStoredConnections(
      current.map((connection) =>
        connection.id === connectionId ? updated : connection,
      ),
    );
    return updated;
  }

  /**
   * Choose whether PwrAgent cleans up the sandboxes a thread created once
   * every PR attached to that thread has merged or closed.
   *
   * Only Sandboxer has the setting. The default is on, so absence reads as
   * `true`; the scalar is written either way so the operator's choice is
   * visible in config.toml.
   */
  setSandboxerCleanupOnPrClose(enabled: boolean): McpConnectionRecord {
    this.writeScalar(
      ["mcp_connections", "sandboxer_cleanup_on_pr_close"],
      enabled,
    );
    return this.sandboxerConnection();
  }

  /** Boat's own switch for the same cleanup. The default is on. */
  setBoatCleanupOnPrClose(enabled: boolean): McpConnectionRecord {
    this.writeScalar(["mcp_connections", "boat_cleanup_on_pr_close"], enabled);
    return this.boatConnection();
  }

  /**
   * Change what Boat's tools may do. The stored result always satisfies the
   * policy's own rules: a default above its cap is lowered to the cap.
   */
  setBoatSandboxPolicy(change: Partial<BoatSandboxPolicy>): McpConnectionRecord {
    const policy = normalizeBoatSandboxPolicy({ ...this.boatConnection().boatPolicy, ...change });
    this.writeConfig((source) =>
      applyTomlEdits(source, (Object.keys(BOAT_POLICY_KEYS) as Array<keyof BoatSandboxPolicy>).map((key) => ({
        op: "set" as const,
        path: ["mcp_connections", BOAT_POLICY_KEYS[key]],
        value: policy[key],
      }))),
    );
    return this.boatConnection();
  }

  /**
   * Choose whether images in text pasted from Linear are fetched through a
   * Linear connection and attached to the message.
   *
   * One profile-wide scalar rather than a field on each row: a person with
   * two Linear workspaces wants one answer, and a scalar survives removing
   * and re-adding the connection. The default is on, so absence reads as
   * `true`.
   */
  setLinearPasteImages(enabled: boolean): void {
    this.writeScalar(["mcp_connections", "linear_paste_images"], enabled);
  }

  /** Read from the scalar itself, so it holds with no Linear connection too. */
  isLinearPasteImagesEnabled(): boolean {
    return this.readConnectionsTable()?.linear_paste_images !== false;
  }

  /**
   * Choose when a gateway call to this connection asks first.
   *
   * The default is stored as absence: `auto` except for Sandboxer's `approve`.
   * Older rows and a connection reset to its default therefore read the same.
   */
  setToolApproval(
    connectionId: string,
    toolApproval: McpConnectionToolApproval,
  ): McpConnectionRecord {
    if (isBuiltInMcpConnectionId(connectionId)) {
      const path = ["mcp_connections", BUILT_IN_TOOL_APPROVAL_KEYS[connectionId]];
      this.writeConfig((source) =>
        applyTomlEdits(source, [toolApproval === (APPROVE_BY_DEFAULT_IDS.has(connectionId) ? "approve" : "auto")
          ? { op: "delete", path }
          : { op: "set", path, value: toolApproval }]),
        connectionId === SANDBOXER_MCP_CONNECTION_ID,
      );
      return this.get(connectionId)!;
    }
    const current = this.readStoredConnections();
    const target = current.find((connection) => connection.id === connectionId);
    if (!target) {
      throw new Error("That MCP connection no longer exists.");
    }
    if (readToolApproval(target.toolApproval) === toolApproval) return target;
    const updated: McpConnectionRecord = {
      ...target,
      toolApproval,
      updatedAt: this.now(),
    };
    this.writeStoredConnections(
      current.map((connection) =>
        connection.id === connectionId ? updated : connection,
      ),
    );
    return updated;
  }

  /**
   * Set or clear one project's Tool approval for a connection.
   *
   * The rows of every other connection and project are written back as they
   * were read, including ones this build cannot parse, as
   * `writeStoredConnections` keeps unknown connection rows.
   */
  setProjectToolApproval(
    connectionId: string,
    repository: string,
    toolApproval: McpConnectionToolApproval | null,
  ): McpConnectionRecord {
    const target = this.get(connectionId);
    if (!target) throw new Error("That MCP connection no longer exists.");
    const entries = upsertMcpConnectionProjectToolApproval(
      target.projectToolApprovals,
      repository,
      toolApproval,
    );
    if (!entries) {
      throw new Error("Enter the repository as host/owner/repo, such as github.com/pwrdrvr/PwrAgent.");
    }
    this.writeProjectToolApprovalRows(connectionId, entries);
    return this.get(connectionId)!;
  }

  private writeProjectToolApprovalRows(
    connectionId: string,
    entries: readonly McpConnectionProjectToolApproval[],
  ): void {
    const rows = readProjectToolApprovalRows(this.readConnectionsTable())
      .filter((row) => row.connection !== connectionId);
    for (const entry of entries) {
      rows.push({
        connection: connectionId,
        repository: entry.repository,
        tool_approval: entry.toolApproval,
      });
    }
    this.writeConfig((source) =>
      applyTomlEdits(source, [{
        op: "setTableArray",
        path: PROJECT_TOOL_APPROVAL_TABLE,
        value: rows,
      }]),
    );
  }

  private readConnectionsTable(): Record<string, unknown> {
    if (!fs.existsSync(this.configPath)) {
      this.parsedConnections = undefined;
      return {};
    }
    return this.parseConnectionsTable(fs.readFileSync(this.configPath, "utf8"));
  }

  private parseConnectionsTable(source: string): Record<string, unknown> {
    const contentHash = createHash("sha256").update(source).digest("hex");
    const cached = this.parsedConnections;
    if (cached?.contentHash === contentHash) {
      if ("error" in cached) throw new Error(cached.error);
      return cached.table;
    }
    // This reader tolerates unsupported values outside the MCP table, so it
    // keeps its own projection instead of using the desktop settings parser.
    try {
      const table = parseTomlTables(source, this.configPath).mcp_connections ?? {};
      this.parsedConnections = { contentHash, table };
      return table;
    } catch (error) {
      if (error instanceof Error) this.parsedConnections = { contentHash, error: error.message };
      throw error;
    }
  }

  private pwrSnapConnection(
    table = this.readConnectionsTable(),
  ): McpConnectionRecord {
    return {
      ...builtInPwrSnapConnection(),
      enabled: table?.pwrsnap_enabled !== false,
      selectForNewThreads: table?.pwrsnap_select_for_new_threads === true,
      toolApproval: readToolApproval(table?.pwrsnap_tool_approval),
    };
  }

  private pwrGitConnection(
    table = this.readConnectionsTable(),
  ): McpConnectionRecord {
    return {
      id: PWRGIT_MCP_CONNECTION_ID,
      displayName: "PwrGit",
      // No URL: PwrAgent starts the `pwrgit-mcp` relay inside the PwrGit
      // install, as it does PwrSnap's.
      serverUrl: "stdio:pwrgit",
      authMode: "none",
      kind: "pwrgit",
      enabled: table?.pwrgit_enabled !== false,
      selectForNewThreads: table?.pwrgit_select_for_new_threads === true,
      toolApproval: readToolApproval(table?.pwrgit_tool_approval),
      createdAt: 0,
      updatedAt: 0,
    };
  }

  private sandboxerConnection(table = this.readConnectionsTable()): McpConnectionRecord {
    const transport = readSandboxerTransport(table);
    return {
      id: SANDBOXER_MCP_CONNECTION_ID,
      displayName: "Sandboxer",
      // Keep the built-in identity across both transports.
      serverUrl: transport === "hosted" ? SANDBOXER_MCP_URL : "sandboxer:compute",
      authMode: transport === "hosted" ? "oauth" : "local_cli",
      kind: "sandboxer",
      sandboxerRole: "compute",
      enabled: table?.sandboxer_enabled === true,
      selectForNewThreads: table?.sandboxer_select_for_new_threads === true,
      toolApproval: isMcpConnectionToolApproval(table?.sandboxer_tool_approval)
        ? table.sandboxer_tool_approval : "approve",
      sandboxerCleanupOnPrClose: table?.sandboxer_cleanup_on_pr_close !== false,
      createdAt: 0,
      updatedAt: 0,
    };
  }

  /**
   * PwrAgent's own server for Boat's API. `serverUrl` is Boat's API address,
   * which is also what its stored key is bound to. Off until the operator
   * connects and offers it: it costs money.
   */
  private boatConnection(table = this.readConnectionsTable()): McpConnectionRecord {
    return {
      id: BOAT_MCP_CONNECTION_ID,
      displayName: "Boat",
      serverUrl: BOAT_API_URL,
      authMode: "api_key",
      kind: "boat",
      enabled: table?.boat_enabled === true,
      selectForNewThreads: table?.boat_select_for_new_threads === true,
      toolApproval: isMcpConnectionToolApproval(table?.boat_tool_approval)
        ? table.boat_tool_approval : "approve",
      boatCleanupOnPrClose: table?.boat_cleanup_on_pr_close !== false,
      boatPolicy: normalizeBoatSandboxPolicy({
        keepCredentialsOut: table?.[BOAT_POLICY_KEYS.keepCredentialsOut],
        defaultType: table?.[BOAT_POLICY_KEYS.defaultType],
        defaultTtlMinutes: table?.[BOAT_POLICY_KEYS.defaultTtlMinutes],
        maxType: table?.[BOAT_POLICY_KEYS.maxType],
        maxTtlMinutes: table?.[BOAT_POLICY_KEYS.maxTtlMinutes],
      }),
      createdAt: 0,
      updatedAt: 0,
    };
  }

  setSandboxerTransport(transport: SandboxerTransport): McpConnectionRecord {
    if (!isSandboxerTransport(transport)) throw new Error("Choose a Sandboxer transport.");
    this.writeConfig((source) => applyTomlEdits(source, [{
      op: "set", path: ["mcp_connections", "sandboxer_transport"], value: transport,
    }]));
    return this.sandboxerConnection();
  }

  private writeScalar(path: readonly string[], value: boolean): void {
    this.writeConfig((source) =>
      applyTomlEdits(source, [{ op: "set", path, value }]),
      path[1]?.startsWith("sandboxer_") === true,
    );
  }

  /**
   * Add a local command connection.
   *
   * No duplicate check by command: the same server under two names, each
   * with its own token or folder, is an ordinary setup (two GitHub accounts).
   * The record is offered to threads at once, because a person added it in
   * Settings and there is no sign-in step to wait for; no agent tool reaches
   * this path.
   */
  createStdio(input: {
    displayName: string;
    launch: McpStdioLaunch;
  }): McpConnectionRecord {
    const displayName = normalizeDisplayName(input.displayName);
    const current = this.readStoredConnections();
    const id = this.uniqueId(displayName, current);
    const now = this.now();
    const connection: McpConnectionRecord = {
      id,
      displayName,
      serverUrl: stdioIdentity(id),
      authMode: "none",
      kind: "stdio",
      stdio: cloneLaunch(input.launch),
      enabled: true,
      selectForNewThreads: false,
      toolApproval: "auto",
      createdAt: now,
      updatedAt: now,
    };
    this.writeStoredConnections([...current, connection]);
    return connection;
  }

  /**
   * Add a GitHub connection.
   *
   * Like a local command, there is no sign-in step to wait for, so it is
   * offered to threads at once. A second one is an ordinary setup: two
   * accounts, or the CLI sign-in beside a narrower token.
   */
  createGithub(input: {
    displayName: string;
    github: GithubMcpSettings;
  }): McpConnectionRecord {
    const displayName = normalizeDisplayName(input.displayName);
    const current = this.readStoredConnections();
    const id = this.uniqueId(displayName, current);
    const now = this.now();
    const connection: McpConnectionRecord = {
      id,
      displayName,
      serverUrl: githubIdentity(id),
      authMode: "none",
      kind: "github",
      github: cloneGithubSettings(input.github),
      enabled: true,
      selectForNewThreads: false,
      toolApproval: "auto",
      createdAt: now,
      updatedAt: now,
    };
    this.writeStoredConnections([...current, connection]);
    return connection;
  }

  create(input: {
    displayName: string;
    serverUrl: string;
    authMode?: "oauth" | "none";
    headers?: McpHttpHeaderEntry[];
    oauthClient?: McpOAuthClientConfig;
  }): McpConnectionRecord {
    const displayName = normalizeDisplayName(input.displayName);
    const serverUrl = normalizeMcpServerUrl(input.serverUrl);
    const table = this.readConnectionsTable();
    const current = this.readStoredConnections(table);
    this.assertNotBuiltInAddress(table, serverUrl);
    // One address may hold several connections -- a second account, or other
    // credentials -- because sign-ins are stored per connection id. The name
    // is what tells them apart in every thread's picker, so the same address
    // under the same name is still refused. That also keeps an agent that
    // retries a `create` whose response it never saw from writing a second row.
    assertDistinctNameForAddress(current, displayName, serverUrl);
    const id = this.uniqueId(displayName, current);
    const now = this.now();
    const ipc = isMcpIpcUrl(serverUrl);
    const authMode = ipc ? "none" : (input.authMode ?? "oauth");
    const headers = !ipc && input.headers?.length ? cloneHttpHeaders(input.headers) : undefined;
    const oauthClient = !ipc && authMode === "oauth" && input.oauthClient
      ? cloneOAuthClient(input.oauthClient)
      : undefined;
    const connection: McpConnectionRecord = {
      id,
      displayName,
      serverUrl,
      authMode,
      kind: "remote",
      ...(headers ? { headers } : {}),
      ...(oauthClient ? { oauthClient } : {}),
      enabled: true,
      selectForNewThreads: false,
      toolApproval: "auto",
      createdAt: now,
      updatedAt: now,
    };
    this.writeStoredConnections([...current, connection]);
    return connection;
  }

  /**
   * Rename or re-point a stored connection.
   *
   * `create` persists before authorization is attempted, so a mistyped URL
   * left a dead row whose only exit was Remove and retype. A changed URL
   * invalidates the stored credentials — they were issued by the old server
   * — so the caller drops them; the returned record reports the new target.
   */
  update(input: {
    autoReauthorize?: boolean;
    connectionId: string;
    displayName?: string;
    serverUrl?: string;
    authMode?: "oauth" | "none";
    headers?: McpHttpHeaderEntry[];
    oauthClient?: McpOAuthClientConfig | null;
    launch?: McpStdioLaunch;
    github?: GithubMcpSettings;
  }): {
    connection: McpConnectionRecord;
    serverUrlChanged: boolean;
    launchChanged: boolean;
    headersChanged?: boolean;
    oauthClientChanged?: boolean;
    authModeChanged?: boolean;
  } {
    if (isBuiltInMcpConnectionId(input.connectionId)) {
      throw new Error("Built-in MCP connections cannot be edited.");
    }
    const table = this.readConnectionsTable();
    const current = this.readStoredConnections(table);
    const target = current.find(
      (connection) => connection.id === input.connectionId,
    );
    if (!target) {
      throw new Error("That MCP connection no longer exists.");
    }
    if (target.kind === "github") {
      if (input.serverUrl !== undefined || input.launch) {
        throw new Error("A GitHub connection has no URL or command to edit. Change its account or server instead.");
      }
      const displayName = input.displayName === undefined
        ? target.displayName
        : normalizeDisplayName(input.displayName);
      const github = input.github ? cloneGithubSettings(input.github) : target.github!;
      const launchChanged = JSON.stringify(github) !== JSON.stringify(target.github);
      if (displayName === target.displayName && !launchChanged) {
        return { connection: target, serverUrlChanged: false, launchChanged: false };
      }
      const updated: McpConnectionRecord = { ...target, displayName, github, updatedAt: this.now() };
      this.writeStoredConnections(
        current.map((connection) => connection.id === input.connectionId ? updated : connection),
      );
      return { connection: updated, serverUrlChanged: false, launchChanged };
    }
    if (input.github) {
      throw new Error("Only a GitHub connection has GitHub settings.");
    }
    if (target.kind === "stdio") {
      if (input.serverUrl !== undefined) {
        throw new Error("A local command has no URL. Remove it and add a remote server instead.");
      }
      const displayName = input.displayName === undefined
        ? target.displayName
        : normalizeDisplayName(input.displayName);
      const launch = input.launch ? cloneLaunch(input.launch) : target.stdio!;
      const launchChanged = JSON.stringify(launch) !== JSON.stringify(target.stdio);
      if (displayName === target.displayName && !launchChanged) {
        return { connection: target, serverUrlChanged: false, launchChanged: false };
      }
      const updated: McpConnectionRecord = {
        ...target,
        displayName,
        stdio: launch,
        updatedAt: this.now(),
      };
      this.writeStoredConnections(
        current.map((connection) => connection.id === input.connectionId ? updated : connection),
      );
      return { connection: updated, serverUrlChanged: false, launchChanged };
    }
    if (input.launch) {
      throw new Error("A remote server has no command. Remove it and add a local command instead.");
    }
    const displayName =
      input.displayName === undefined
        ? target.displayName
        : normalizeDisplayName(input.displayName);
    const serverUrl =
      input.serverUrl === undefined
        ? target.serverUrl
        : normalizeMcpServerUrl(input.serverUrl);
    const serverUrlChanged = serverUrl !== target.serverUrl;
    const ipc = isMcpIpcUrl(serverUrl);
    const nextAuthMode: "oauth" | "none" = ipc
      ? "none"
      : input.authMode !== undefined
        ? input.authMode
        : target.authMode === "none" && !isMcpIpcUrl(target.serverUrl)
          ? "none"
          : "oauth";
    const authModeChanged = nextAuthMode !== target.authMode;
    const nextHeaders = ipc
      ? undefined
      : input.headers !== undefined
        ? (input.headers.length > 0 ? cloneHttpHeaders(input.headers) : undefined)
        : target.headers;
    const headersChanged = JSON.stringify(nextHeaders ?? []) !== JSON.stringify(target.headers ?? []);
    const nextOAuthClient = ipc || nextAuthMode !== "oauth"
      ? undefined
      : input.oauthClient === null
        ? undefined
        : input.oauthClient !== undefined
          ? cloneOAuthClient(input.oauthClient)
          : target.oauthClient;
    const oauthClientChanged = JSON.stringify(nextOAuthClient ?? null) !== JSON.stringify(target.oauthClient ?? null);
    const autoReauthorize = !serverUrlChanged && !ipc && nextAuthMode === "oauth"
      && (input.autoReauthorize ?? target.autoReauthorize) === true;
    if (
      displayName === target.displayName
      && !serverUrlChanged
      && !authModeChanged
      && !headersChanged
      && !oauthClientChanged
      && autoReauthorize === Boolean(target.autoReauthorize)
    ) {
      return {
        connection: target,
        serverUrlChanged: false,
        launchChanged: false,
        headersChanged: false,
        oauthClientChanged: false,
        authModeChanged: false,
      };
    }
    if (serverUrlChanged) {
      this.assertNotBuiltInAddress(table, serverUrl);
    }
    if (displayName !== target.displayName || serverUrlChanged) {
      assertDistinctNameForAddress(
        current.filter((connection) => connection.id !== target.id),
        displayName,
        serverUrl,
      );
    }
    const {
      headers: _oldHeaders,
      oauthClient: _oldOAuthClient,
      ...restTarget
    } = target;
    const updated: McpConnectionRecord = {
      ...restTarget,
      autoReauthorize,
      displayName,
      serverUrl,
      authMode: nextAuthMode,
      ...(nextHeaders ? { headers: nextHeaders } : {}),
      ...(nextOAuthClient ? { oauthClient: nextOAuthClient } : {}),
      updatedAt: this.now(),
    };
    this.writeStoredConnections(
      current.map((connection) =>
        connection.id === input.connectionId ? updated : connection,
      ),
    );
    return {
      connection: updated,
      serverUrlChanged,
      launchChanged: false,
      headersChanged,
      oauthClientChanged,
      authModeChanged,
    };
  }

  /** Restore a prior connection snapshot verbatim when a paired secret write fails. */
  restore(snapshot: McpConnectionRecord): void {
    const current = this.readStoredConnections();
    if (!current.some((connection) => connection.id === snapshot.id)) return;
    this.writeStoredConnections(
      current.map((connection) =>
        connection.id === snapshot.id ? structuredClone(snapshot) : connection,
      ),
    );
  }

  remove(connectionId: string): boolean {
    if (isBuiltInMcpConnectionId(connectionId)) {
      throw new Error("Built-in MCP connections cannot be removed.");
    }
    const current = this.readStoredConnections();
    const next = current.filter((connection) => connection.id !== connectionId);
    if (next.length === current.length) return false;
    this.writeStoredConnections(next);
    // A connection added later never gets an id back, so its project entries
    // would only sit in the file.
    if (readProjectToolApprovalRows(this.readConnectionsTable())
      .some((row) => row.connection === connectionId)) {
      this.writeProjectToolApprovalRows(connectionId, []);
    }
    return true;
  }

  private readStoredRows(
    table = this.readConnectionsTable(),
  ): StoredConnectionRow[] {
    const rows = table?.connections;
    if (!Array.isArray(rows)) return [];
    return rows.filter(
      (raw): raw is StoredConnectionRow =>
        Boolean(raw) && !Array.isArray(raw) && typeof raw === "object",
    );
  }

  private readStoredConnections(
    table = this.readConnectionsTable(),
  ): McpConnectionRecord[] {
    const connections: McpConnectionRecord[] = [];
    const ids = new Set<string>(MCP_CONNECTION_IDS);
    const linearPasteImages = table?.linear_paste_images !== false;
    for (const row of this.readStoredRows(table)) {
      const connection = connectionFromRow(row);
      if (!connection || ids.has(connection.id)) continue;
      ids.add(connection.id);
      connections.push(
        connection.kind === "remote" && isLinearMcpServerUrl(connection.serverUrl)
          ? { ...connection, linearPasteImages }
          : connection,
      );
    }
    return connections;
  }

  /**
   * Rewrite the stored rows from the rows already on disk.
   *
   * `setTableArray` replaces the whole block, so serializing only the rows
   * this build accepted would delete every other one during an unrelated
   * write — a hand-authored entry with a typo, a row a newer build wrote, an
   * `id = "pwrsnap"` override. Those belong to the operator, and a toggle of
   * a different connection is no place to discard them. Rewriting a known
   * row also merges rather than replaces, so fields this build does not
   * understand survive. Comments *inside* the block are still lost; the TOML
   * editor rewrites the block as a unit.
   */
  private writeStoredConnections(connections: McpConnectionRecord[]): void {
    const byId = new Map(
      connections.map((connection) => [connection.id, connection]),
    );
    const emitted = new Set<string>();
    const rows: StoredConnectionRow[] = [];
    for (const row of this.readStoredRows()) {
      const parsed = connectionFromRow(row);
      if (!parsed) {
        rows.push(row);
        continue;
      }
      const next = byId.get(parsed.id);
      // A row whose id is gone from the new set was removed. A later row
      // repeating an id already written is a duplicate the read path was
      // ignoring anyway, and keeping it would resurrect a removed
      // connection on the next read.
      if (!next || emitted.has(parsed.id)) continue;
      emitted.add(parsed.id);
      const merged: StoredConnectionRow = { ...row, ...connectionToRow(next) };
      // `connectionToRow` omits the new-thread default when it is off, so a
      // toggle of some other connection does not stamp the key onto every
      // row. That means an off has to be removed explicitly, or the merge
      // would keep the `true` this row carried before.
      if (!next.autoReauthorize) delete merged.auto_reauthorize_url;
      if (!next.selectForNewThreads) delete merged.select_for_new_threads;
      if (readToolApproval(next.toolApproval) === "auto") delete merged.tool_approval;
      // The same for a local command's optional launch keys: an edit that
      // clears the folder or the last variable must not inherit the old one.
      if (next.kind === "stdio") {
        if (!next.stdio?.cwd) delete merged.cwd;
        if (!next.stdio?.env.some((entry) => !entry.secret)) delete merged.env;
        if (!next.stdio?.env.some((entry) => entry.secret)) delete merged.secret_env;
      }
      if (next.kind === "github") {
        if (!next.github?.host) delete merged.host;
        if (!next.github?.command) delete merged.command;
        if (!next.github?.readOnly) delete merged.read_only;
      }
      if (next.kind === "remote") {
        if (!next.headers?.some((entry) => !entry.secret)) delete merged.headers;
        if (!next.headers?.some((entry) => entry.secret)) delete merged.secret_headers;
        if (!next.oauthClient) {
          delete merged.oauth_client_id;
          delete merged.oauth_client_secret;
          delete merged.oauth_issuer;
          delete merged.oauth_token_endpoint;
        } else {
          if (!next.oauthClient.hasClientSecret) delete merged.oauth_client_secret;
          if (!next.oauthClient.issuer) delete merged.oauth_issuer;
          if (!next.oauthClient.tokenEndpoint) delete merged.oauth_token_endpoint;
        }
      }
      rows.push(merged);
    }
    for (const connection of connections) {
      if (emitted.has(connection.id)) continue;
      rows.push(connectionToRow(connection));
    }
    this.writeConfig((source) =>
      applyTomlEdits(source, [{
        op: "setTableArray",
        path: CONNECTIONS_TABLE,
        value: rows,
      }]),
    );
  }

  private writeConfig(edit: (source: string) => string, pinSandboxerTransport = false): void {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const source = fs.existsSync(this.configPath)
      ? fs.readFileSync(this.configPath, "utf8")
      : "";
    const edited = edit(source);
    const table = this.parseConnectionsTable(source);
    const next = pinSandboxerTransport && edited !== source
      ? applyTomlEdits(edited, [{
          op: "set", path: ["mcp_connections", "sandboxer_transport"],
          value: readSandboxerTransport(table),
        }])
      : edited;
    if (next === source) return;
    const temporaryPath = `${this.configPath}.${process.pid}.mcp.tmp`;
    fs.writeFileSync(temporaryPath, next, "utf8");
    fs.renameSync(temporaryPath, this.configPath);
  }

  private assertNotBuiltInAddress(
    table: Record<string, unknown> | undefined,
    serverUrl: string,
  ): void {
    // A built-in owns its address: it has its own setup and one row.
    const builtIn = [
      this.pwrSnapConnection(table),
      this.pwrGitConnection(table),
      this.sandboxerConnection(table),
      this.boatConnection(table),
    ].find((connection) => connection.serverUrl === serverUrl);
    if (builtIn) {
      throw new Error(
        `${builtIn.displayName} is already registered for that address.`,
      );
    }
  }

  private uniqueId(
    displayName: string,
    connections: readonly McpConnectionRecord[],
  ): string {
    const base = slugifyConnectionId(displayName);
    const ids = new Set<string>([
      ...MCP_CONNECTION_IDS,
      ...connections.map((connection) => connection.id),
    ]);
    if (!ids.has(base)) return base;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const candidate = `${base.slice(0, 54)}-${this.randomId()}`;
      if (CONNECTION_ID_PATTERN.test(candidate) && !ids.has(candidate)) {
        return candidate;
      }
    }
    throw new Error("Could not allocate a unique MCP connection ID.");
  }
}

export function normalizeMcpServerUrl(value: string): string {
  if (isMcpIpcUrl(value)) {
    const endpoint = parseMcpIpcUrl(value.trim());
    validateMcpIpcPlatform(endpoint);
    return endpoint.url;
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter a valid MCP server URL.");
  }
  if (url.username || url.password) {
    throw new Error("MCP server URLs cannot contain credentials.");
  }
  if (url.hash) {
    throw new Error("MCP server URLs cannot contain fragments.");
  }
  const loopback =
    url.hostname === "127.0.0.1"
    || url.hostname === "localhost"
    || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Remote MCP servers must use HTTPS.");
  }
  return url.href;
}

function builtInPwrSnapConnection(): McpConnectionRecord {
  return {
    id: PWRSNAP_MCP_CONNECTION_ID,
    displayName: "PwrSnap",
    serverUrl: PWRSNAP_SERVER_URL,
    authMode: "none",
    kind: "pwrsnap",
    enabled: true,
    selectForNewThreads: false,
    toolApproval: "auto",
    createdAt: 0,
    updatedAt: 0,
  };
}

// An unknown or hand-mistyped value reads as the default, which still asks
// for anything the server does not mark safe.
function readProjectToolApprovalRows(
  table: Record<string, unknown> | undefined,
): StoredConnectionRow[] {
  const rows = table?.project_tool_approval;
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (raw): raw is StoredConnectionRow =>
      Boolean(raw) && !Array.isArray(raw) && typeof raw === "object",
  );
}

/** Each connection's project entries; a malformed row is skipped, not fatal. */
function readProjectToolApprovals(
  table: Record<string, unknown> | undefined,
): Map<string, McpConnectionProjectToolApproval[]> {
  const byConnection = new Map<string, McpConnectionProjectToolApproval[]>();
  for (const row of readProjectToolApprovalRows(table)) {
    const { connection, repository, tool_approval: toolApproval } = row;
    if (typeof connection !== "string" || typeof repository !== "string"
      || !isMcpConnectionToolApproval(toolApproval)) continue;
    const entries = upsertMcpConnectionProjectToolApproval(
      byConnection.get(connection),
      repository,
      toolApproval,
    );
    if (entries) byConnection.set(connection, entries);
  }
  return byConnection;
}

function readToolApproval(value: unknown): McpConnectionToolApproval {
  return isMcpConnectionToolApproval(value) ? value : "auto";
}

/**
 * Refuse a connection whose address and name both match a stored one.
 * Names compare without case or repeated spaces; addresses are normalized.
 */
function assertDistinctNameForAddress(
  others: readonly McpConnectionRecord[],
  displayName: string,
  serverUrl: string,
): void {
  const key = normalizeDisplayNameKey(displayName);
  const clash = others.find((connection) =>
    connection.serverUrl === serverUrl
    && normalizeDisplayNameKey(connection.displayName) === key,
  );
  if (clash) {
    throw new Error(
      `${clash.displayName} already uses this name for that address. Give the new connection a different name.`,
    );
  }
}

function normalizeDisplayNameKey(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function normalizeDisplayName(value: string): string {
  const displayName = value.trim().replace(/\s+/g, " ");
  if (!displayName) throw new Error("Enter a connection name.");
  if (displayName.length > 80) {
    throw new Error("Connection names must be 80 characters or fewer.");
  }
  return displayName;
}

function slugifyConnectionId(value: string): string {
  const slug = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return /^[a-z]/.test(slug) ? slug : `mcp-${slug || "connection"}`;
}

/**
 * A local command's stored identity in `serverUrl`, which every record has.
 * Not a URL anything fetches, and not written to the row: an older build
 * finds no `server_url` on a stdio row, skips it, and keeps it on rewrite.
 */
function stdioIdentity(id: string): string {
  return `stdio:${id}`;
}

/**
 * A copy in the order the row stores it -- plain variables, then secret
 * names -- so a launch read back from config compares equal to the one
 * written, whatever order the form listed them in.
 */
function cloneLaunch(launch: McpStdioLaunch): McpStdioLaunch {
  return {
    command: launch.command,
    args: [...launch.args],
    ...(launch.cwd ? { cwd: launch.cwd } : {}),
    env: [
      ...launch.env
        .filter((entry) => !entry.secret)
        .map((entry) => ({ name: entry.name, secret: false as const, value: entry.value ?? "" })),
      ...launch.env
        .filter((entry) => entry.secret)
        .map((entry) => ({ name: entry.name, secret: true as const })),
    ],
  };
}

/**
 * The stdio row shape:
 *
 * ```toml
 * [[mcp_connections.connections]]
 * id = "github"
 * display_name = "GitHub"
 * transport = "stdio"
 * command = "/opt/homebrew/bin/npx"
 * args = ["-y", "@modelcontextprotocol/server-github"]
 * env = ["GITHUB_TOOLSETS=repos,issues"]
 * secret_env = ["GITHUB_PERSONAL_ACCESS_TOKEN"]
 * ```
 *
 * `env` holds `NAME=value` strings (split at the first `=`); `secret_env`
 * holds only names, whose values live in encrypted storage.
 */
function stdioConnectionToRow(
  connection: McpConnectionRecord,
): Record<string, TomlEditScalar | string[]> {
  const launch = connection.stdio!;
  const plain = launch.env.filter((entry) => !entry.secret);
  const secret = launch.env.filter((entry) => entry.secret);
  return {
    id: connection.id,
    display_name: connection.displayName,
    transport: "stdio",
    command: launch.command,
    args: [...launch.args],
    ...(launch.cwd ? { cwd: launch.cwd } : {}),
    ...(plain.length ? { env: plain.map((entry) => `${entry.name}=${entry.value ?? ""}`) } : {}),
    ...(secret.length ? { secret_env: secret.map((entry) => entry.name) } : {}),
    enabled: connection.enabled,
    ...(connection.selectForNewThreads ? { select_for_new_threads: true } : {}),
    ...(readToolApproval(connection.toolApproval) === "auto"
      ? {}
      : { tool_approval: readToolApproval(connection.toolApproval) }),
    created_at: connection.createdAt,
    updated_at: connection.updatedAt,
  };
}

function stdioLaunchFromRow(row: StoredConnectionRow): McpStdioLaunch | undefined {
  const command = typeof row.command === "string" ? row.command.trim() : "";
  if (!command || !isAbsolutePath(command)) return undefined;
  const args = row.args === undefined ? [] : row.args;
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) return undefined;
  const cwd = typeof row.cwd === "string" && row.cwd.trim() ? row.cwd.trim() : undefined;
  if (cwd && !isAbsolutePath(cwd)) return undefined;
  const env: McpStdioLaunch["env"] = [];
  const names = new Set<string>();
  const plain = row.env === undefined ? [] : row.env;
  if (!Array.isArray(plain)) return undefined;
  for (const entry of plain) {
    if (typeof entry !== "string") return undefined;
    const equals = entry.indexOf("=");
    const name = equals === -1 ? "" : entry.slice(0, equals);
    if (!MCP_STDIO_ENV_NAME_PATTERN.test(name) || names.has(name)) return undefined;
    names.add(name);
    env.push({ name, secret: false, value: entry.slice(equals + 1) });
  }
  const secret = row.secret_env === undefined ? [] : row.secret_env;
  if (!Array.isArray(secret)) return undefined;
  for (const name of secret) {
    if (typeof name !== "string" || !MCP_STDIO_ENV_NAME_PATTERN.test(name) || names.has(name)) {
      return undefined;
    }
    names.add(name);
    env.push({ name, secret: true });
  }
  return { command, args: [...(args as string[])], ...(cwd ? { cwd } : {}), env };
}

function isAbsolutePath(value: string): boolean {
  return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

/**
 * A GitHub connection's stored identity, as `stdioIdentity` is a local
 * command's. Not written to the row: with no `server_url`, an older build
 * skips the row and keeps it on rewrite.
 */
function githubIdentity(id: string): string {
  return `github:${id}`;
}

function cloneGithubSettings(github: GithubMcpSettings): GithubMcpSettings {
  const host = canonicalGithubMcpHost(github.host);
  return {
    ...(host && host !== GITHUB_MCP_PUBLIC_HOST ? { host } : {}),
    account: github.account,
    server: github.server,
    ...(github.server === "local" && github.command ? { command: github.command } : {}),
    toolsets: normalizeGithubMcpToolsets(github.toolsets),
    readOnly: github.readOnly,
    skills: github.skills,
  };
}

/**
 * The GitHub row shape:
 *
 * ```toml
 * [[mcp_connections.connections]]
 * id = "github"
 * display_name = "GitHub"
 * transport = "github"
 * host = "acme.ghe.com"       # omitted for github.com
 * account = "gh_cli"          # or "token", stored encrypted, never here
 * server = "hosted"           # or "local", with command = "/abs/github-mcp-server"
 * toolsets = ["context", "repos", "issues", "users"]
 * read_only = true            # only when on
 * skills = true
 * ```
 *
 * A new row type, not a change to an existing key, so there is no legacy
 * shape to keep (docs/config-file-evolution.md): a build that predates it
 * finds no `server_url`, skips the row, and keeps it verbatim on rewrite.
 */
function githubConnectionToRow(
  connection: McpConnectionRecord,
): Record<string, TomlEditScalar | string[]> {
  const github = connection.github!;
  const host = canonicalGithubMcpHost(github.host);
  return {
    id: connection.id,
    display_name: connection.displayName,
    transport: "github",
    ...(host && host !== GITHUB_MCP_PUBLIC_HOST ? { host } : {}),
    account: github.account,
    server: github.server,
    ...(github.server === "local" && github.command ? { command: github.command } : {}),
    toolsets: [...github.toolsets],
    ...(github.readOnly ? { read_only: true } : {}),
    skills: github.skills,
    enabled: connection.enabled,
    ...(connection.selectForNewThreads ? { select_for_new_threads: true } : {}),
    ...(readToolApproval(connection.toolApproval) === "auto"
      ? {}
      : { tool_approval: readToolApproval(connection.toolApproval) }),
    created_at: connection.createdAt,
    updated_at: connection.updatedAt,
  };
}

/**
 * A GitHub row, or undefined when it cannot be read. A row with no toolset
 * is refused rather than read as GitHub's defaults, which is what the server
 * would do with an empty list.
 */
function githubSettingsFromRow(row: StoredConnectionRow): GithubMcpSettings | undefined {
  if (!isGithubMcpAccountSource(row.account) || !isGithubMcpServerLocation(row.server)) return undefined;
  let host: string | undefined;
  if (row.host !== undefined) {
    if (typeof row.host !== "string") return undefined;
    const trimmed = row.host.trim();
    if (trimmed) {
      host = canonicalGithubMcpHost(trimmed);
      if (!host || isReservedGithubMcpHost(host)) return undefined;
    }
  }
  const toolsets = normalizeGithubMcpToolsets(row.toolsets);
  if (toolsets.length === 0) return undefined;
  const command = typeof row.command === "string" ? row.command.trim() : "";
  if (row.server === "local" && (!command || !isAbsolutePath(command))) return undefined;
  return {
    ...(host && host !== GITHUB_MCP_PUBLIC_HOST ? { host } : {}),
    account: row.account,
    server: row.server,
    ...(row.server === "local" ? { command } : {}),
    toolsets,
    readOnly: row.read_only === true,
    // On unless the row says otherwise: a hand-written row gets GitHub's
    // workflow skills, as the form's default does.
    skills: row.skills !== false,
  };
}

function connectionToRow(
  connection: McpConnectionRecord,
): Record<string, TomlEditScalar | string[]> {
  if (connection.kind === "stdio") return stdioConnectionToRow(connection);
  if (connection.kind === "github") return githubConnectionToRow(connection);
  const plainHeaders = (connection.headers ?? []).filter((entry) => !entry.secret);
  const secretHeaders = (connection.headers ?? []).filter((entry) => entry.secret);
  const oauth = connection.oauthClient;
  return {
    id: connection.id,
    display_name: connection.displayName,
    server_url: connection.serverUrl,
    ...(connection.autoReauthorize ? { auto_reauthorize_url: connection.serverUrl } : {}),
    auth_mode: connection.authMode,
    ...(plainHeaders.length ? { headers: plainHeaders.map((entry) => `${entry.name}=${entry.value ?? ""}`) } : {}),
    ...(secretHeaders.length ? { secret_headers: secretHeaders.map((entry) => entry.name) } : {}),
    ...(oauth ? { oauth_client_id: oauth.clientId } : {}),
    ...(oauth?.hasClientSecret ? { oauth_client_secret: true } : {}),
    ...(oauth?.issuer ? { oauth_issuer: oauth.issuer } : {}),
    ...(oauth?.tokenEndpoint ? { oauth_token_endpoint: oauth.tokenEndpoint } : {}),
    enabled: connection.enabled,
    ...(connection.selectForNewThreads ? { select_for_new_threads: true } : {}),
    ...(readToolApproval(connection.toolApproval) === "auto"
      ? {}
      : { tool_approval: readToolApproval(connection.toolApproval) }),
    created_at: connection.createdAt,
    updated_at: connection.updatedAt,
  };
}

function connectionFromRow(
  row: StoredConnectionRow,
): McpConnectionRecord | undefined {
  const id = typeof row.id === "string" ? row.id.trim() : "";
  if (MCP_CONNECTION_IDS.some((builtInId) => builtInId === id)) return undefined;
  const displayName =
    typeof row.display_name === "string" ? row.display_name.trim() : "";
  // A local command row has no URL. Any other row keeps the URL shape, and a
  // field this build does not know -- including another `transport` -- is
  // carried through rewrites by the merge; a row it cannot read at all is
  // skipped here and kept verbatim.
  if (row.transport === "github") {
    const github = githubSettingsFromRow(row);
    if (!CONNECTION_ID_PATTERN.test(id) || !displayName || !github) return undefined;
    return {
      id,
      displayName,
      serverUrl: githubIdentity(id),
      authMode: "none",
      kind: "github",
      github,
      enabled: row.enabled !== false,
      selectForNewThreads: row.select_for_new_threads === true,
      toolApproval: readToolApproval(row.tool_approval),
      createdAt: typeof row.created_at === "number" ? row.created_at : 0,
      updatedAt: typeof row.updated_at === "number" ? row.updated_at : 0,
    };
  }
  if (row.transport === "stdio") {
    const launch = stdioLaunchFromRow(row);
    if (!CONNECTION_ID_PATTERN.test(id) || !displayName || !launch) return undefined;
    return {
      id,
      displayName,
      serverUrl: stdioIdentity(id),
      authMode: "none",
      kind: "stdio",
      stdio: launch,
      enabled: row.enabled !== false,
      selectForNewThreads: row.select_for_new_threads === true,
      toolApproval: readToolApproval(row.tool_approval),
      createdAt: typeof row.created_at === "number" ? row.created_at : 0,
      updatedAt: typeof row.updated_at === "number" ? row.updated_at : 0,
    };
  }
  const serverUrl =
    typeof row.server_url === "string" ? row.server_url.trim() : "";
  if (!CONNECTION_ID_PATTERN.test(id) || !displayName || !serverUrl) {
    return undefined;
  }
  try {
    const normalizedUrl = normalizeMcpServerUrl(serverUrl);
    const ipc = isMcpIpcUrl(normalizedUrl);
    const authMode: "oauth" | "none" = ipc
      ? "none"
      : row.auth_mode === "none"
        ? "none"
        : "oauth";
    const headers = ipc ? undefined : remoteHeadersFromRow(row);
    const oauthClient = ipc || authMode !== "oauth" ? undefined : remoteOAuthClientFromRow(row);
    return {
      id,
      displayName,
      serverUrl: normalizedUrl,
      ...(row.auto_reauthorize_url === normalizedUrl && !ipc && authMode === "oauth" ? { autoReauthorize: true } : {}),
      authMode,
      kind: "remote",
      ...(headers?.length ? { headers } : {}),
      ...(oauthClient ? { oauthClient } : {}),
      enabled: row.enabled !== false,
      // Opt-in: a row written before this key existed, or by hand without it,
      // must not start handing a server to every new thread.
      selectForNewThreads: row.select_for_new_threads === true,
      toolApproval: readToolApproval(row.tool_approval),
      createdAt: typeof row.created_at === "number" ? row.created_at : 0,
      updatedAt: typeof row.updated_at === "number" ? row.updated_at : 0,
    };
  } catch {
    return undefined;
  }
}

function cloneHttpHeaders(headers: readonly McpHttpHeaderEntry[]): McpHttpHeaderEntry[] {
  return [
    ...headers
      .filter((entry) => !entry.secret)
      .map((entry) => ({ name: entry.name, secret: false as const, value: entry.value ?? "" })),
    ...headers
      .filter((entry) => entry.secret)
      .map((entry) => ({ name: entry.name, secret: true as const })),
  ];
}

function cloneOAuthClient(oauth: McpOAuthClientConfig): McpOAuthClientConfig {
  return {
    clientId: oauth.clientId,
    ...(oauth.hasClientSecret ? { hasClientSecret: true } : {}),
    ...(oauth.issuer ? { issuer: oauth.issuer } : {}),
    ...(oauth.tokenEndpoint ? { tokenEndpoint: oauth.tokenEndpoint } : {}),
  };
}

function remoteHeadersFromRow(row: StoredConnectionRow): McpHttpHeaderEntry[] | undefined {
  const entries: McpHttpHeaderEntry[] = [];
  const seen = new Set<string>();
  const plain = row.headers === undefined ? [] : row.headers;
  if (Array.isArray(plain)) {
    for (const raw of plain) {
      if (typeof raw !== "string") continue;
      const equals = raw.indexOf("=");
      if (equals <= 0) continue;
      const name = raw.slice(0, equals).trim();
      const lower = name.toLowerCase();
      if (!isValidMcpHttpHeaderName(name) || seen.has(lower)) continue;
      seen.add(lower);
      entries.push({ name, secret: false, value: raw.slice(equals + 1) });
    }
  }
  const secret = row.secret_headers === undefined ? [] : row.secret_headers;
  if (Array.isArray(secret)) {
    for (const raw of secret) {
      if (typeof raw !== "string") continue;
      const name = raw.trim();
      const lower = name.toLowerCase();
      if (!isValidMcpHttpHeaderName(name) || seen.has(lower)) continue;
      seen.add(lower);
      entries.push({ name, secret: true });
    }
  }
  return entries.length > 0 ? entries : undefined;
}

function remoteOAuthClientFromRow(row: StoredConnectionRow): McpOAuthClientConfig | undefined {
  const clientId = typeof row.oauth_client_id === "string" ? row.oauth_client_id.trim() : "";
  if (!clientId) return undefined;
  const issuer = typeof row.oauth_issuer === "string" && row.oauth_issuer.trim()
    ? row.oauth_issuer.trim()
    : undefined;
  const tokenEndpoint = typeof row.oauth_token_endpoint === "string" && row.oauth_token_endpoint.trim()
    ? row.oauth_token_endpoint.trim()
    : undefined;
  return {
    clientId,
    ...(row.oauth_client_secret === true ? { hasClientSecret: true } : {}),
    ...(issuer ? { issuer } : {}),
    ...(tokenEndpoint ? { tokenEndpoint } : {}),
  };
}

/** Additive mode key: absence preserves profiles with saved local preferences.
 * Reads never migrate the file. Existing preference scalars remain readable by
 * older clients; a fresh profile is pinned before its first preference save.
 */
function readSandboxerTransport(table: Record<string, unknown> | undefined): SandboxerTransport {
  if (isSandboxerTransport(table?.sandboxer_transport)) return table.sandboxer_transport;
  return table && ["sandboxer_enabled", "sandboxer_select_for_new_threads", "sandboxer_tool_approval", "sandboxer_cleanup_on_pr_close"]
    .some((key) => Object.hasOwn(table, key))
    ? "local_cli" : "hosted";
}
