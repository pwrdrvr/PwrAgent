import { ipcMain } from "electron";
import {
  isMcpConnectionToolApproval,
  isBoatLinkTarget,
  isBoatSignInMethod,
  isBoatSandboxPort,
  isBoatThreadSandboxAction,
  type ChangeThreadBoatSandboxRequest,
  type ListThreadBoatSandboxesRequest,
  type ListThreadBoatSandboxesResponse,
  type StartBoatSignInRequest,
  isSandboxerLinkTarget,
  isSandboxerTransport,
  type ConnectBoatRequest,
  type OpenBoatLinkRequest,
  type OpenBoatLinkResponse,
  type SetBoatCleanupOnPrCloseRequest,
  type SetBoatSandboxPolicyRequest,
  type AuthorizeMcpConnectionRequest,
  type AuthorizeMcpConnectionResponse,
  type SubmitMcpAuthorizationCallbackRequest,
  type SubmitMcpAuthorizationCallbackResponse,
  type ResolveMcpConnectionIconsRequest,
  type ResolveMcpConnectionIconsResponse,
  type CancelMcpConnectionAuthorizationRequest,
  type CreateMcpConnectionRequest,
  type CreateMcpConnectionResponse,
  type DescribeThreadMcpConnectionsRequest,
  type DescribeThreadMcpConnectionsResponse,
  type ProbeMcpConnectionRequest,
  type ProbeMcpConnectionResponse,
  type ScanAgentMcpConfigsRequest,
  type ScanAgentMcpConfigsResponse,
  type CopyAgentMcpConfigRequest,
  type CopyAgentMcpConfigResponse,
  type CopyAgentMcpConfigsRequest,
  type CopyAgentMcpConfigsResponse,
  type TestMcpStdioConnectionRequest,
  type TestMcpStdioConnectionResponse,
  type UpdateMcpConnectionRequest,
  type DisconnectMcpConnectionRequest,
  type ListMcpConnectionToolsRequest,
  type ListMcpConnectionToolsResponse,
  type ReadMcpIpcBearerTokenStateRequest,
  type ReadMcpIpcBearerTokenStateResponse,
  type ConnectPwrGitResponse,
  type ListMcpConnectionsRequest,
  type ListMcpConnectionsResponse,
  type McpConnectionStatus,
  type MutateMcpConnectionResponse,
  type RemoveMcpConnectionRequest,
  type SetMcpConnectionEnabledRequest,
  type SetMcpConnectionSelectForNewThreadsRequest,
  type SetMcpConnectionProjectToolApprovalRequest,
  type SetMcpConnectionToolApprovalRequest,
  type SetSandboxerCleanupOnPrCloseRequest,
  type SetLinearPasteImagesRequest,
  type FetchLinearPastedImagesRequest,
  type FetchLinearPastedImagesResponse,
  type SetSandboxerTransportRequest,
  type ReadThreadMcpConnectionsRequest,
  type SetThreadMcpConnectionsRequest,
  type SetThreadMcpConnectionsResponse,
  type ConnectPwrSnapResponse,
  type OpenPwrGitResponse,
  type OpenPwrSnapResponse,
  type OpenSandboxerLinkRequest,
  type OpenSandboxerLinkResponse,
  type PwrGitConnectionStatus,
  type PwrSnapConnectionStatus,
  type ReadPwrSnapConnectionStatusRequest,
} from "@pwragent/shared/contracts/mcp-connections";
import {
  type InspectGithubMcpSetupRequest,
  type InspectGithubMcpSetupResponse,
  type TestGithubMcpConnectionRequest,
  type TestGithubMcpConnectionResponse,
} from "@pwragent/shared/github-mcp";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import {
  MCP_CONNECTION_PWRGIT_CONNECT_CHANNEL,
  MCP_CONNECTION_PWRGIT_DOWNLOAD_CHANNEL,
  MCP_CONNECTION_PWRGIT_OPEN_CHANNEL,
  MCP_CONNECTION_PWRGIT_STATUS_CHANNEL,
  MCP_CONNECTION_AUTHORIZE_CHANNEL,
  MCP_CONNECTION_SUBMIT_AUTHORIZE_CALLBACK_CHANNEL,
  MCP_CONNECTION_CANCEL_AUTHORIZE_CHANNEL,
  MCP_CONNECTION_CREATE_CHANNEL,
  MCP_CONNECTION_DISCONNECT_CHANNEL,
  MCP_CONNECTION_LIST_CHANNEL,
  MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL,
  MCP_CONNECTION_PWRSNAP_CONNECT_CHANNEL,
  MCP_CONNECTION_PWRSNAP_DOWNLOAD_CHANNEL,
  MCP_CONNECTION_PWRSNAP_OPEN_CHANNEL,
  MCP_CONNECTION_PWRSNAP_STATUS_CHANNEL,
  MCP_CONNECTION_REMOVE_CHANNEL,
  MCP_CONNECTION_SANDBOXER_OPEN_CHANNEL,
  MCP_CONNECTION_BOAT_CONNECT_CHANNEL,
  MCP_CONNECTION_BOAT_OPEN_CHANNEL,
  MCP_CONNECTION_BOAT_SIGN_IN_CANCEL_CHANNEL,
  MCP_CONNECTION_BOAT_SIGN_IN_CHANNEL,
  MCP_CONNECTION_BOAT_SIGN_IN_OPEN_CHANNEL,
  MCP_CONNECTION_BOAT_THREAD_SANDBOXES_CHANNEL,
  MCP_CONNECTION_BOAT_THREAD_SANDBOX_CHANGE_CHANNEL,
  MCP_CONNECTION_SET_BOAT_CLEANUP_ON_PR_CLOSE_CHANNEL,
  MCP_CONNECTION_SET_BOAT_SANDBOX_POLICY_CHANNEL,
  MCP_CONNECTION_SET_ENABLED_CHANNEL,
  MCP_CONNECTION_SET_SELECT_FOR_NEW_THREADS_CHANNEL,
  MCP_CONNECTION_SET_TOOL_APPROVAL_CHANNEL,
  MCP_CONNECTION_SET_PROJECT_TOOL_APPROVAL_CHANNEL,
  MCP_CONNECTION_SET_SANDBOXER_CLEANUP_ON_PR_CLOSE_CHANNEL,
  MCP_CONNECTION_SET_SANDBOXER_TRANSPORT_CHANNEL,
  MCP_CONNECTION_SET_LINEAR_PASTE_IMAGES_CHANNEL,
  MCP_CONNECTION_FETCH_LINEAR_PASTED_IMAGES_CHANNEL,
  MCP_CONNECTION_LIST_TOOLS_CHANNEL,
  MCP_CONNECTION_READ_IPC_BEARER_TOKEN_STATE_CHANNEL,
  MCP_CONNECTION_SET_THREAD_CHANNEL,
  MCP_CONNECTION_READ_THREAD_CHANNEL,
  MCP_CONNECTION_DESCRIBE_THREAD_CHANNEL,
  MCP_CONNECTION_UPDATE_CHANNEL,
  MCP_CONNECTION_PROBE_CHANNEL,
  MCP_CONNECTION_RESOLVE_ICONS_CHANNEL,
  MCP_CONNECTION_TEST_STDIO_CHANNEL,
  MCP_CONNECTION_GITHUB_INSPECT_CHANNEL,
  MCP_CONNECTION_GITHUB_TEST_CHANNEL,
  MCP_CONNECTION_SCAN_AGENT_IMPORTS_CHANNEL,
  MCP_CONNECTION_COPY_AGENT_IMPORT_CHANNEL,
  MCP_CONNECTION_COPY_AGENT_IMPORTS_BATCH_CHANNEL,
  PWRSUITE_INSTALLER_CANCEL_CHANNEL,
  PWRSUITE_INSTALLER_EVENT_CHANNEL,
  PWRSUITE_INSTALLER_OPEN_CHANNEL,
  PWRSUITE_INSTALLER_READ_CHANNEL,
  PWRSUITE_INSTALLER_REVEAL_CHANNEL,
  PWRSUITE_INSTALLER_START_CHANNEL,
} from "../../../shared/ipc";
import type {
  PwrSuiteAppId,
  PwrSuiteInstallerActionResult,
  PwrSuiteInstallerState,
} from "../../../shared/pwrsuite-installer";
import {
  getMcpConnectionGatewayService,
  type McpConnectionGatewayService,
} from "../../mcp-connections/mcp-connection-gateway-service";
import {
  getPwrGitConnectionService,
  type PwrGitConnectionService,
} from "../../mcp-connections/pwrgit-connection-service";
import {
  getPwrSuiteInstallerService,
  isPwrSuiteAppId,
  type PwrSuiteInstallerService,
} from "../../mcp-connections/pwrsuite-installer-service";
import { getDesktopBackendRegistry } from "../../app-server/backend-registry";
import { getDesktopFederationRuntime } from "../../federation/federation-runtime";
import { federationWindowTargetForWebContents } from "../window";
import { subscribersForChannel } from "../window-channels";

let unsubscribeInstallerEvents: (() => void) | undefined;
let unsubscribeConnectionChanges: (() => void) | undefined;

/** The freshest Sandboxer answer a list read may demand; `sbx status` runs at most this often. */
const MIN_SANDBOXER_STATUS_AGE_MS = 1_000;

export function registerMcpConnectionIpcHandlers(
  service: McpConnectionGatewayService = getMcpConnectionGatewayService(),
  pwrGit: PwrGitConnectionService = getPwrGitConnectionService(),
  installer: PwrSuiteInstallerService = getPwrSuiteInstallerService(),
): void {
  registerPwrGitHandlers(pwrGit);
  registerPwrSuiteInstallerHandlers(installer);
  const requireLocalOwner = (event: Electron.IpcMainInvokeEvent): void => {
    if (federationWindowTargetForWebContents(event.sender)) {
      throw new Error(
        "MCP connections can only be changed on the machine that owns this window.",
      );
    }
  };
  unsubscribeConnectionChanges?.();
  unsubscribeConnectionChanges = service.onConnectionsChanged((change) => {
    for (const webContents of subscribersForChannel(
      MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL,
    )) {
      if (!webContents.isDestroyed()) {
        webContents.send(MCP_CONNECTIONS_CHANGED_EVENT_CHANNEL, change);
      }
    }
  });
  ipcMain.removeHandler(MCP_CONNECTION_LIST_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_LIST_CHANNEL,
    async (
      event,
      request: ListMcpConnectionsRequest = {},
    ): Promise<ListMcpConnectionsResponse> => {
      const target =
        federationWindowTargetForWebContents(event.sender)
        ?? request.federationTarget;
      if (target && isRemoteFederationTarget(target)) {
        return await getDesktopFederationRuntime()
          .remoteBackend(target)
          .listMcpConnections();
      }
      const maxAge = request.sandboxerStatusMaxAgeMs;
      return {
        connections: await service.listConnections(
          typeof maxAge === "number" && Number.isFinite(maxAge)
            ? { sandboxerStatusMaxAgeMs: Math.max(maxAge, MIN_SANDBOXER_STATUS_AGE_MS) }
            : {},
        ),
        linearPasteImages: service.isLinearPasteImagesEnabled(),
      };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_CREATE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_CREATE_CHANNEL,
    async (
      event,
      request: CreateMcpConnectionRequest,
    ): Promise<CreateMcpConnectionResponse> => {
      requireLocalOwner(event);
      return { connection: await service.createConnection(request) };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_AUTHORIZE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_AUTHORIZE_CHANNEL,
    async (
      event,
      request: AuthorizeMcpConnectionRequest,
    ): Promise<AuthorizeMcpConnectionResponse> => {
      requireLocalOwner(event);
      return {
        connection: request.openBrowser === false
          ? await service.authorizeConnection(request.connectionId, { openBrowser: false })
          : await service.authorizeConnection(request.connectionId),
      };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SUBMIT_AUTHORIZE_CALLBACK_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SUBMIT_AUTHORIZE_CALLBACK_CHANNEL,
    async (
      event,
      request: SubmitMcpAuthorizationCallbackRequest,
    ): Promise<SubmitMcpAuthorizationCallbackResponse> => {
      requireLocalOwner(event);
      return {
        connection: await service.submitAuthorizationCallback(request),
      };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SANDBOXER_OPEN_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SANDBOXER_OPEN_CHANNEL,
    async (
      event,
      request: OpenSandboxerLinkRequest,
    ): Promise<OpenSandboxerLinkResponse> => {
      // The dashboard link signs in with this machine's CLI login.
      if (federationWindowTargetForWebContents(event.sender)) {
        return {
          opened: false,
          error: "Open Sandboxer from the machine that owns this window.",
        };
      }
      if (!isSandboxerLinkTarget(request?.target)) {
        return { opened: false, error: "Unknown Sandboxer page." };
      }
      return await service.openSandboxerLink(request.target);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_CANCEL_AUTHORIZE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_CANCEL_AUTHORIZE_CHANNEL,
    async (
      event,
      request: CancelMcpConnectionAuthorizationRequest,
    ): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      const connection: McpConnectionStatus =
        await service.cancelAuthorization(request.connectionId);
      return { connectionId: request.connectionId, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_DISCONNECT_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_DISCONNECT_CHANNEL,
    async (
      event,
      request: DisconnectMcpConnectionRequest,
    ): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      const connection: McpConnectionStatus =
        await service.disconnectConnection(request.connectionId);
      return { connectionId: request.connectionId, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_REMOVE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_REMOVE_CHANNEL,
    async (
      event,
      request: RemoveMcpConnectionRequest,
    ): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      await service.removeConnection(request.connectionId);
      return { connectionId: request.connectionId, removed: true };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_ENABLED_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_ENABLED_CHANNEL,
    async (
      event,
      request: SetMcpConnectionEnabledRequest,
    ): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      const connection: McpConnectionStatus =
        await service.setConnectionEnabled(
          request.connectionId,
          request.enabled,
        );
      return { connectionId: request.connectionId, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_SELECT_FOR_NEW_THREADS_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_SELECT_FOR_NEW_THREADS_CHANNEL,
    async (
      event,
      request: SetMcpConnectionSelectForNewThreadsRequest,
    ): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      const connection: McpConnectionStatus =
        await service.setConnectionSelectForNewThreads(
          request.connectionId,
          request.selectForNewThreads,
        );
      return { connectionId: request.connectionId, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_TOOL_APPROVAL_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_TOOL_APPROVAL_CHANNEL,
    async (
      event,
      request: SetMcpConnectionToolApprovalRequest,
    ): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      if (!isMcpConnectionToolApproval(request?.toolApproval)) {
        throw new Error("Choose a tool approval mode for this MCP connection.");
      }
      const connection: McpConnectionStatus =
        await service.setConnectionToolApproval(
          request.connectionId,
          request.toolApproval,
        );
      return { connectionId: request.connectionId, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_PROJECT_TOOL_APPROVAL_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_PROJECT_TOOL_APPROVAL_CHANNEL,
    async (
      event,
      request: SetMcpConnectionProjectToolApprovalRequest,
    ): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      if (typeof request?.repository !== "string" || (request.toolApproval !== null
        && !isMcpConnectionToolApproval(request.toolApproval))) {
        throw new Error("Choose a project and a tool approval mode for this MCP connection.");
      }
      const connection: McpConnectionStatus =
        await service.setConnectionProjectToolApproval(
          request.connectionId,
          request.repository,
          request.toolApproval,
        );
      return { connectionId: request.connectionId, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_CONNECT_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_BOAT_CONNECT_CHANNEL,
    async (event, request: ConnectBoatRequest): Promise<MutateMcpConnectionResponse> => {
      // The key is stored on this machine, for this machine's threads.
      requireLocalOwner(event);
      if (typeof request?.apiKey !== "string" || request.apiKey.length > 1_024) {
        throw new Error("Paste a Boat API key.");
      }
      const connection = await service.connectBoat(request.apiKey);
      return { connectionId: connection.id, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_SIGN_IN_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_BOAT_SIGN_IN_CHANNEL,
    async (event, request: StartBoatSignInRequest): Promise<MutateMcpConnectionResponse> => {
      // The browser that signs in, and the key that results, are this machine's.
      requireLocalOwner(event);
      if (!isBoatSignInMethod(request?.method)) throw new Error("Choose how to sign in to Boat.");
      const connection = await service.startBoatSignIn(request.method);
      return { connectionId: connection.id, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_SIGN_IN_CANCEL_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_BOAT_SIGN_IN_CANCEL_CHANNEL,
    async (event): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      const connection = await service.cancelBoatSignIn();
      return { connectionId: connection.id, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_SIGN_IN_OPEN_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_BOAT_SIGN_IN_OPEN_CHANNEL,
    async (event): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      const connection = await service.openBoatSignInPage();
      return { connectionId: connection.id, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_THREAD_SANDBOXES_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_BOAT_THREAD_SANDBOXES_CHANNEL,
    async (event, request: ListThreadBoatSandboxesRequest): Promise<ListThreadBoatSandboxesResponse> => {
      // The key that reads them, and the bill, are this machine's.
      requireLocalOwner(event);
      if (typeof request?.threadId !== "string" || typeof request.backend !== "string") {
        throw new Error("Name the thread whose Boat sandboxes to list.");
      }
      return await service.listThreadBoatSandboxes({ backend: request.backend, threadId: request.threadId });
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_THREAD_SANDBOX_CHANGE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_BOAT_THREAD_SANDBOX_CHANGE_CHANNEL,
    async (event, request: ChangeThreadBoatSandboxRequest): Promise<ListThreadBoatSandboxesResponse> => {
      requireLocalOwner(event);
      if (
        typeof request?.threadId !== "string"
        || typeof request.backend !== "string"
        || typeof request.sandboxId !== "string"
        || !isBoatThreadSandboxAction(request.action)
        || (request.action === "close_forward" && !isBoatSandboxPort(request.port))
      ) {
        throw new Error("Name the Boat sandbox and whether to stop or delete it, or which tunnel to close.");
      }
      return await service.changeThreadBoatSandbox({
        backend: request.backend,
        threadId: request.threadId,
        sandboxId: request.sandboxId,
        action: request.action,
        ...(request.action === "close_forward" ? { port: request.port } : {}),
      });
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_OPEN_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_BOAT_OPEN_CHANNEL,
    async (event, request: OpenBoatLinkRequest): Promise<OpenBoatLinkResponse> => {
      // The page opens in this machine's browser, signed in as its operator.
      if (federationWindowTargetForWebContents(event.sender)) {
        return {
          opened: false,
          error: "Open Boat from the machine that owns this window.",
        };
      }
      if (!isBoatLinkTarget(request?.target)) {
        return { opened: false, error: "Unknown Boat page." };
      }
      return await service.openBoatLink(request.target);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_BOAT_SANDBOX_POLICY_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_BOAT_SANDBOX_POLICY_CHANNEL,
    async (event, request: SetBoatSandboxPolicyRequest): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      if (!request?.policy || typeof request.policy !== "object" || Array.isArray(request.policy)) {
        throw new Error("Choose Boat sandbox limits.");
      }
      const connection = await service.setBoatSandboxPolicy(request.policy);
      return { connectionId: connection.id, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_BOAT_CLEANUP_ON_PR_CLOSE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_BOAT_CLEANUP_ON_PR_CLOSE_CHANNEL,
    async (event, request: SetBoatCleanupOnPrCloseRequest): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      if (typeof request?.enabled !== "boolean") {
        throw new Error("Choose whether Boat cleans up when PRs close.");
      }
      const connection = await service.setBoatCleanupOnPrClose(request.enabled);
      return { connectionId: connection.id, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_SANDBOXER_TRANSPORT_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_SANDBOXER_TRANSPORT_CHANNEL,
    async (event, request: SetSandboxerTransportRequest): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      if (!isSandboxerTransport(request?.transport)) throw new Error("Choose a Sandboxer transport.");
      const connection = await service.setSandboxerTransport(request.transport);
      return { connectionId: connection.id, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_SANDBOXER_CLEANUP_ON_PR_CLOSE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_SANDBOXER_CLEANUP_ON_PR_CLOSE_CHANNEL,
    async (
      event,
      request: SetSandboxerCleanupOnPrCloseRequest,
    ): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      if (typeof request?.enabled !== "boolean") {
        throw new Error("Choose whether Sandboxer cleans up when PRs close.");
      }
      const connection: McpConnectionStatus =
        await service.setSandboxerCleanupOnPrClose(request.enabled);
      return { connectionId: connection.id, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_LINEAR_PASTE_IMAGES_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_LINEAR_PASTE_IMAGES_CHANNEL,
    async (event, request: SetLinearPasteImagesRequest): Promise<void> => {
      requireLocalOwner(event);
      if (typeof request?.enabled !== "boolean") {
        throw new Error("Choose whether images pasted from Linear are attached.");
      }
      await service.setLinearPasteImages(request.enabled);
    },
  );
  // Any window may ask: the paste is this operator's, and the fetch uses this
  // machine's Linear sign-in whichever instance the window fronts.
  ipcMain.removeHandler(MCP_CONNECTION_FETCH_LINEAR_PASTED_IMAGES_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_FETCH_LINEAR_PASTED_IMAGES_CHANNEL,
    async (
      _event,
      request: FetchLinearPastedImagesRequest,
    ): Promise<FetchLinearPastedImagesResponse> => {
      if (typeof request?.text !== "string") {
        throw new Error("Invalid Linear pasted images request.");
      }
      // Loaded on the first Linear paste, not at startup.
      const { fetchLinearPastedImages } = await import(
        "../../mcp-connections/linear-pasted-images"
      );
      return await fetchLinearPastedImages(request.text.slice(0, 1_000_000), {
        connectionIds: service.linearPasteConnectionIds(),
        openSession: async (params) => await service.openPwrAgentToolSession(params),
      });
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_LIST_TOOLS_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_LIST_TOOLS_CHANNEL,
    async (
      event,
      request: ListMcpConnectionToolsRequest,
    ): Promise<ListMcpConnectionToolsResponse> => {
      requireLocalOwner(event);
      return await service.listConnectionTools(request);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_READ_IPC_BEARER_TOKEN_STATE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_READ_IPC_BEARER_TOKEN_STATE_CHANNEL,
    async (
      event,
      request: ReadMcpIpcBearerTokenStateRequest,
    ): Promise<ReadMcpIpcBearerTokenStateResponse> => {
      requireLocalOwner(event);
      return await service.readIpcBearerTokenState(request);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SET_THREAD_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SET_THREAD_CHANNEL,
    async (
      event,
      request: SetThreadMcpConnectionsRequest,
    ): Promise<SetThreadMcpConnectionsResponse> => {
      const target =
        federationWindowTargetForWebContents(event.sender)
        ?? request.federationTarget;
      const { federationTarget: _federationTarget, ...ownerRequest } = request;
      if (target && isRemoteFederationTarget(target)) {
        return await getDesktopFederationRuntime()
          .remoteBackend(target)
          .setThreadMcpConnections(ownerRequest);
      }
      return await getDesktopBackendRegistry().setThreadMcpConnections(ownerRequest);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_READ_THREAD_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_READ_THREAD_CHANNEL,
    async (
      event,
      request: ReadThreadMcpConnectionsRequest,
    ): Promise<SetThreadMcpConnectionsResponse> => {
      const target =
        federationWindowTargetForWebContents(event.sender)
        ?? request.federationTarget;
      const { federationTarget: _federationTarget, ...ownerRequest } = request;
      if (target && isRemoteFederationTarget(target)) {
        return await getDesktopFederationRuntime()
          .remoteBackend(target)
          .readThreadMcpConnections(ownerRequest);
      }
      return await getDesktopBackendRegistry().readThreadMcpConnections(ownerRequest);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_DESCRIBE_THREAD_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_DESCRIBE_THREAD_CHANNEL,
    async (
      event,
      request: DescribeThreadMcpConnectionsRequest,
    ): Promise<DescribeThreadMcpConnectionsResponse> => {
      const target =
        federationWindowTargetForWebContents(event.sender)
        ?? request.federationTarget;
      const { federationTarget: _federationTarget, ...ownerRequest } = request;
      if (target && isRemoteFederationTarget(target)) {
        return await getDesktopFederationRuntime()
          .remoteBackend(target)
          .describeThreadMcpConnections(ownerRequest);
      }
      return await getDesktopBackendRegistry().describeThreadMcpConnections(ownerRequest);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_UPDATE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_UPDATE_CHANNEL,
    async (
      event,
      request: UpdateMcpConnectionRequest,
    ): Promise<MutateMcpConnectionResponse> => {
      requireLocalOwner(event);
      const connection = await service.updateConnection(request);
      return { connectionId: connection.id, connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_PROBE_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_PROBE_CHANNEL,
    async (
      event,
      request: ProbeMcpConnectionRequest,
    ): Promise<ProbeMcpConnectionResponse> => {
      requireLocalOwner(event);
      return await service.probeConnection(request);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_RESOLVE_ICONS_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_RESOLVE_ICONS_CHANNEL,
    async (
      event,
      request: ResolveMcpConnectionIconsRequest = {},
    ): Promise<ResolveMcpConnectionIconsResponse> => {
      if (federationWindowTargetForWebContents(event.sender)) {
        return { icons: {} };
      }
      return await service.resolveConnectionIcons(request);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_TEST_STDIO_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_TEST_STDIO_CHANNEL,
    async (
      event,
      request: TestMcpStdioConnectionRequest,
    ): Promise<TestMcpStdioConnectionResponse> => {
      // Runs a program on this machine: only its own windows may ask.
      requireLocalOwner(event);
      return await service.testStdioConnection(request);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_GITHUB_INSPECT_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_GITHUB_INSPECT_CHANNEL,
    async (
      event,
      request: InspectGithubMcpSetupRequest = {},
    ): Promise<InspectGithubMcpSetupResponse> => {
      // Reads this machine's GitHub CLI sign-in: only its own windows may ask.
      requireLocalOwner(event);
      return await service.inspectGithubSetup(request);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_GITHUB_TEST_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_GITHUB_TEST_CHANNEL,
    async (
      event,
      request: TestGithubMcpConnectionRequest,
    ): Promise<TestGithubMcpConnectionResponse> => {
      requireLocalOwner(event);
      return await service.testGithubConnection(request);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_SCAN_AGENT_IMPORTS_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_SCAN_AGENT_IMPORTS_CHANNEL,
    async (
      event,
      request: ScanAgentMcpConfigsRequest = {},
    ): Promise<ScanAgentMcpConfigsResponse> => {
      // Reads this machine's local CLI config files strictly read-only: only its own windows may ask.
      requireLocalOwner(event);
      return await service.scanAgentMcpConfigs(request);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_COPY_AGENT_IMPORT_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_COPY_AGENT_IMPORT_CHANNEL,
    async (
      event,
      request: CopyAgentMcpConfigRequest,
    ): Promise<CopyAgentMcpConfigResponse> => {
      requireLocalOwner(event);
      const connection = await service.copyAgentMcpConfig(request);
      return { connection };
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_COPY_AGENT_IMPORTS_BATCH_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_COPY_AGENT_IMPORTS_BATCH_CHANNEL,
    async (
      event,
      request: CopyAgentMcpConfigsRequest,
    ): Promise<CopyAgentMcpConfigsResponse> => {
      requireLocalOwner(event);
      return await service.copyAgentMcpConfigs(request);
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_PWRSNAP_STATUS_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_PWRSNAP_STATUS_CHANNEL,
    async (
      event,
      request: ReadPwrSnapConnectionStatusRequest = {},
    ): Promise<PwrSnapConnectionStatus> => {
      const federationTarget =
        federationWindowTargetForWebContents(event.sender)
        ?? request.federationTarget;
      if (federationTarget && isRemoteFederationTarget(federationTarget)) {
        return await getDesktopFederationRuntime()
          .remoteBackend(federationTarget)
          .readPwrSnapConnectionStatus();
      }
      return await service.readStatus();
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_PWRSNAP_CONNECT_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_PWRSNAP_CONNECT_CHANNEL,
    async (event): Promise<ConnectPwrSnapResponse> => {
      if (federationWindowTargetForWebContents(event.sender)) {
        throw new Error(
          "PwrSnap connections are only available on the machine that owns this window.",
        );
      }
      return await service.connect();
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_PWRSNAP_OPEN_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_PWRSNAP_OPEN_CHANNEL,
    async (event): Promise<OpenPwrSnapResponse> => {
      if (federationWindowTargetForWebContents(event.sender)) {
        return {
          opened: false,
          error: "This thread uses PwrSnap on its remote owner.",
        };
      }
      return await service.openApplication();
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_PWRSNAP_DOWNLOAD_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_PWRSNAP_DOWNLOAD_CHANNEL,
    async (event): Promise<OpenPwrSnapResponse> => {
      if (federationWindowTargetForWebContents(event.sender)) {
        return {
          opened: false,
          error: "Install PwrSnap on the machine that owns this thread.",
        };
      }
      return await service.openDownload();
    },
  );
}

/**
 * PwrGit pairing runs on the machine that owns the window, the same rule
 * PwrSnap uses: a remote viewer must not be able to mint a credential against
 * the owner's repositories, and an install check on the viewer's machine says
 * nothing about the owner's.
 */
function registerPwrGitHandlers(service: PwrGitConnectionService): void {
  ipcMain.removeHandler(MCP_CONNECTION_PWRGIT_STATUS_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_PWRGIT_STATUS_CHANNEL,
    async (event): Promise<PwrGitConnectionStatus> => {
      if (federationWindowTargetForWebContents(event.sender)) {
        return {
          connectionId: "pwrgit",
          displayName: "PwrGit",
          availability: "not_installed",
          configured: false,
        };
      }
      return await service.readStatus();
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_PWRGIT_CONNECT_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_PWRGIT_CONNECT_CHANNEL,
    async (event): Promise<ConnectPwrGitResponse> => {
      if (federationWindowTargetForWebContents(event.sender)) {
        throw new Error(
          "PwrGit pairing is only available on the machine that owns this window.",
        );
      }
      return await service.connect();
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_PWRGIT_OPEN_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_PWRGIT_OPEN_CHANNEL,
    async (event): Promise<OpenPwrGitResponse> => {
      if (federationWindowTargetForWebContents(event.sender)) {
        return {
          opened: false,
          error: "This thread uses PwrGit on its remote owner.",
        };
      }
      return await service.openApplication();
    },
  );
  ipcMain.removeHandler(MCP_CONNECTION_PWRGIT_DOWNLOAD_CHANNEL);
  ipcMain.handle(
    MCP_CONNECTION_PWRGIT_DOWNLOAD_CHANNEL,
    async (event): Promise<OpenPwrGitResponse> => {
      if (federationWindowTargetForWebContents(event.sender)) {
        return {
          opened: false,
          error: "Install PwrGit on the machine that owns this thread.",
        };
      }
      return await service.openDownload();
    },
  );
}

/**
 * The launchpad tiles' installer downloads. They land in this machine's
 * Downloads folder, so a federation window, which fronts another machine, is
 * refused: the owner would need the app, not the viewer.
 */
function registerPwrSuiteInstallerHandlers(
  service: PwrSuiteInstallerService,
): void {
  const requireLocalApp = (
    event: Electron.IpcMainInvokeEvent,
    app: unknown,
  ): PwrSuiteAppId => {
    if (federationWindowTargetForWebContents(event.sender)) {
      throw new Error("Install PwrSuite apps on the machine that owns this thread.");
    }
    if (!isPwrSuiteAppId(app)) {
      throw new Error("Unknown PwrSuite app.");
    }
    return app;
  };
  unsubscribeInstallerEvents?.();
  unsubscribeInstallerEvents = service.subscribe((state) => {
    for (const webContents of subscribersForChannel(
      PWRSUITE_INSTALLER_EVENT_CHANNEL,
    )) {
      if (!webContents.isDestroyed()) {
        webContents.send(PWRSUITE_INSTALLER_EVENT_CHANNEL, state);
      }
    }
  });
  ipcMain.removeHandler(PWRSUITE_INSTALLER_READ_CHANNEL);
  ipcMain.handle(
    PWRSUITE_INSTALLER_READ_CHANNEL,
    async (event, app: unknown): Promise<PwrSuiteInstallerState> =>
      service.readState(requireLocalApp(event, app)),
  );
  ipcMain.removeHandler(PWRSUITE_INSTALLER_START_CHANNEL);
  ipcMain.handle(
    PWRSUITE_INSTALLER_START_CHANNEL,
    async (event, app: unknown): Promise<PwrSuiteInstallerState> =>
      await service.start(requireLocalApp(event, app)),
  );
  ipcMain.removeHandler(PWRSUITE_INSTALLER_CANCEL_CHANNEL);
  ipcMain.handle(
    PWRSUITE_INSTALLER_CANCEL_CHANNEL,
    async (event, app: unknown): Promise<PwrSuiteInstallerState> =>
      service.cancel(requireLocalApp(event, app)),
  );
  ipcMain.removeHandler(PWRSUITE_INSTALLER_OPEN_CHANNEL);
  ipcMain.handle(
    PWRSUITE_INSTALLER_OPEN_CHANNEL,
    async (event, app: unknown): Promise<PwrSuiteInstallerActionResult> =>
      await service.openInstaller(requireLocalApp(event, app)),
  );
  ipcMain.removeHandler(PWRSUITE_INSTALLER_REVEAL_CHANNEL);
  ipcMain.handle(
    PWRSUITE_INSTALLER_REVEAL_CHANNEL,
    async (event, app: unknown): Promise<PwrSuiteInstallerActionResult> =>
      service.revealInstaller(requireLocalApp(event, app)),
  );
}

export function disposeMcpConnectionIpcHandlers(): void {
  unsubscribeInstallerEvents?.();
  unsubscribeInstallerEvents = undefined;
  unsubscribeConnectionChanges?.();
  unsubscribeConnectionChanges = undefined;
  ipcMain.removeHandler(PWRSUITE_INSTALLER_READ_CHANNEL);
  ipcMain.removeHandler(PWRSUITE_INSTALLER_START_CHANNEL);
  ipcMain.removeHandler(PWRSUITE_INSTALLER_CANCEL_CHANNEL);
  ipcMain.removeHandler(PWRSUITE_INSTALLER_OPEN_CHANNEL);
  ipcMain.removeHandler(PWRSUITE_INSTALLER_REVEAL_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_LIST_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_LIST_TOOLS_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_READ_IPC_BEARER_TOKEN_STATE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_SELECT_FOR_NEW_THREADS_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_TOOL_APPROVAL_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_PROJECT_TOOL_APPROVAL_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_SANDBOXER_CLEANUP_ON_PR_CLOSE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_SANDBOXER_TRANSPORT_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_CONNECT_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_OPEN_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_SIGN_IN_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_SIGN_IN_CANCEL_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_SIGN_IN_OPEN_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_THREAD_SANDBOXES_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_BOAT_THREAD_SANDBOX_CHANGE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_BOAT_SANDBOX_POLICY_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_BOAT_CLEANUP_ON_PR_CLOSE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_LINEAR_PASTE_IMAGES_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_FETCH_LINEAR_PASTED_IMAGES_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_CREATE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_AUTHORIZE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SUBMIT_AUTHORIZE_CALLBACK_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SANDBOXER_OPEN_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_CANCEL_AUTHORIZE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_DISCONNECT_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_REMOVE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_ENABLED_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SET_THREAD_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_READ_THREAD_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_DESCRIBE_THREAD_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_UPDATE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_PROBE_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_RESOLVE_ICONS_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_TEST_STDIO_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_GITHUB_INSPECT_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_GITHUB_TEST_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_SCAN_AGENT_IMPORTS_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_COPY_AGENT_IMPORT_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_COPY_AGENT_IMPORTS_BATCH_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_PWRSNAP_STATUS_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_PWRSNAP_CONNECT_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_PWRSNAP_OPEN_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_PWRSNAP_DOWNLOAD_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_PWRGIT_STATUS_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_PWRGIT_CONNECT_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_PWRGIT_OPEN_CHANNEL);
  ipcMain.removeHandler(MCP_CONNECTION_PWRGIT_DOWNLOAD_CHANNEL);
}
