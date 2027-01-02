import { flushRendererAgentEvents } from "../renderer-agent-event-delivery";
import { disposeFederationServicesIpc, registerFederationServicesIpc } from "./federation-services";
import { BrowserWindow, ipcMain } from "electron";
import { openExternal } from "../open-external";
import { hostname } from "node:os";
import type { InvokeRemoteProject } from "@pwragent/shared/contracts/remote-projects";
import { parseRemoteProjectRequest } from "../../federation/remote-project-input";
import { disposeCloudflareSetupIpc, registerCloudflareSetupIpc } from "./federation-cloudflare";
import { getManagedConnect } from "../../federation/connect-service";
import { disposeDirectConnectionsIpc, registerDirectConnectionsIpc } from "./federation-direct-connections";
import {
  disposeComposerFilePushIpc,
  registerComposerFilePushIpc,
} from "./federation-composer-file-push";
import {
  disposeThreadHandoffIpc,
  registerThreadHandoffIpc,
} from "./federation-thread-handoff";
import { disposeThreadEvacuationIpc, registerThreadEvacuationIpc } from "./federation-thread-evacuation";
import {
  disposeFederationPairingIpc,
  invalidateFederationRouteChecks,
  registerFederationPairingIpc,
} from "./federation-pairing";
import type {
  ReadFederationActivityRequest,
  ConfigureFederationTailscaleRequest,
  ConfigureFederationTailscaleResponse,
  FederationPinDisposition,
  GenerateFederationInviteRequest,
  GenerateFederationInviteResponse,
  ImportFederationInviteRequest,
  ImportFederationInviteResponse,
  OpenFederationTailscaleLinkRequest,
  OpenFederationTailscaleLinkResponse,
  OpenFederationWindowRequest,
  OpenFederationWindowResponse,
  ResetFederationEnrollmentRequest,
  ResetFederationEnrollmentResponse,
  ReadFederationHealthRequest,
  ReadFederationHealthResponse,
  ReadOutpostHostPolicyRequest,
  ReadOutpostHostPolicyResponse,
  ReadOutpostModelProxiesResponse,
  SetOutpostModelProxyPlaceholderRequest,
  SetOutpostModelProxyPlaceholderResponse,
  TriggerOutpostUpdateRequest,
  TriggerOutpostUpdateResponse,
  ReadFederationInstanceLoadRequest,
  ReadFederationInstanceLoadResponse,
  ReadFederationDiagnosticsRequest,
  ReadFederationDiagnosticsResponse,
  ReadFederationPinImpactRequest,
  ReadFederationPinImpactResponse,
  ReadFederationTailscaleStatusRequest,
  ReadFederationTailscaleStatusResponse,
  SetFederationPeerRoleRequest,
  SetFederationPeerRoleResponse,
  RevokeFederationPeerRequest,
  RevokeFederationPeerResponse,
  SetFederationEventSubscriptionsRequest,
  SetFederationEventSubscriptionsResponse,
  WatchFederatedDirectorySetRequest,
  WatchFederatedDirectorySetResponse,
} from "@pwragent/shared/contracts/federation";
import type { SetCelestialIconRequest, SetCelestialIconResponse } from "@pwragent/shared/contracts/celestial";
import type {
  SetFederationShortNameRequest,
  SetFederationShortNameResponse,
} from "@pwragent/shared/contracts/federation-short-names";
import { isCelestialIconId } from "@pwragent/shared/contracts/celestial";
import {
  isFederationEventClass,
  isFederationInstanceId,
  isFederationPinDisposition,
  isFederationTailscaleLinkTarget,
} from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_READ_ACTIVITY_CHANNEL,
  FEDERATION_RESET_ACTIVITY_CHANNEL,
  FEDERATION_SET_TRAFFIC_CAPTURE_CHANNEL,
  FEDERATION_SET_ENABLED_CHANNEL,
  FEDERATION_OPEN_ACTIVITY_CHANNEL,
  FEDERATION_ACTIVITY_TOPMOST_CHANNEL,
  FEDERATION_GET_HEALTH_CHANNEL,
  FEDERATION_READ_OUTPOST_HOST_POLICY_CHANNEL,
  FEDERATION_READ_OUTPOST_MODEL_PROXIES_CHANNEL,
  FEDERATION_RECONCILE_OUTPOST_MODEL_PROXIES_CHANNEL,
  FEDERATION_SET_OUTPOST_MODEL_PROXY_PLACEHOLDER_CHANNEL,
  FEDERATION_TRIGGER_OUTPOST_UPDATE_CHANNEL,
  FEDERATION_REMOTE_PROJECT_CHANNEL,
  FEDERATION_GET_DIAGNOSTICS_CHANNEL,
  FEDERATION_READ_INSTANCE_LOAD_CHANNEL,
  FEDERATION_GENERATE_INVITE_CHANNEL,
  FEDERATION_IMPORT_INVITE_CHANNEL,
  FEDERATION_OPEN_WINDOW_CHANNEL,
  FEDERATION_OPEN_ALL_MACHINES_WINDOW_CHANNEL,
  FEDERATION_PIN_IMPACT_CHANNEL,
  FEDERATION_RESET_ENROLLMENT_CHANNEL,
  FEDERATION_SET_PEER_ROLE_CHANNEL,
  FEDERATION_REVOKE_PEER_CHANNEL,
  FEDERATION_SET_CELESTIAL_ICON_CHANNEL,
  FEDERATION_SET_SHORT_NAME_CHANNEL,
  FEDERATION_SET_EVENT_SUBSCRIPTIONS_CHANNEL,
  FEDERATION_WATCH_DIRECTORY_SET_CHANNEL,
  FEDERATION_TAILSCALE_CONFIGURE_CHANNEL,
  FEDERATION_TAILSCALE_OPEN_LINK_CHANNEL,
  FEDERATION_TAILSCALE_STATUS_CHANNEL,
} from "../../../shared/ipc";
import {
  showFederationActivityWindow,
  setFederationActivityTopmost,
} from "../federation-activity-window";
import { getAdministrationOwner, isPwf3ObservationDeniedError } from "../../federation/owner-access";
import {
  buildFederationAdvertisedEndpoints,
  collectFederationInterfaceAddresses,
  federationTailscaleAdvertisementFromStatus,
  type FederationTailscaleAdvertisement,
} from "../../federation/federation-advertised-endpoints";
import {
  FEDERATION_TAILSCALE_LINK_URLS,
  getFederationTailscaleService,
} from "../../federation/federation-tailscale";
import { getDesktopSettingsService } from "../../settings/desktop-settings-singleton";
import { createAllMachinesWindow, createFederationWindow } from "../federation/federation-window";

const rendererSubscriptionCleanupIds = new Set<number>();

function peerAllowsEventClass(
  capabilities: readonly string[],
  eventClass: string,
): boolean {
  switch (eventClass) {
    case "navigation":
    case "star_map":
      return capabilities.includes("thread_navigation");
    case "transcript":
      return capabilities.includes("thread_detail");
    case "pending_requests":
      return capabilities.includes("pending_request_control");
    case "scheduled_actions":
      return capabilities.includes("scheduled_actions");
    case "todo_feed":
      return capabilities.includes("thread_navigation") && capabilities.includes("thread_detail") && capabilities.includes("thread_todo_feed");
    default:
      return false;
  }
}

let activityToggle: Promise<unknown> = Promise.resolve();

export function registerFederationIpcHandlers(): void {
  registerCloudflareSetupIpc();
  registerDirectConnectionsIpc();
  registerFederationServicesIpc();
  registerComposerFilePushIpc();
  registerThreadHandoffIpc();
  registerThreadEvacuationIpc();
  registerFederationPairingIpc();
  for (const channel of [
    FEDERATION_READ_ACTIVITY_CHANNEL,
    FEDERATION_RESET_ACTIVITY_CHANNEL,
    FEDERATION_SET_TRAFFIC_CAPTURE_CHANNEL,
    FEDERATION_SET_ENABLED_CHANNEL,
    FEDERATION_OPEN_ACTIVITY_CHANNEL,
    FEDERATION_ACTIVITY_TOPMOST_CHANNEL,
    FEDERATION_REMOTE_PROJECT_CHANNEL,
  ]) {
    ipcMain.removeHandler(channel);
  }
  const remoteProject: InvokeRemoteProject = async (instanceId, request) => {
    if (!isFederationInstanceId(instanceId) || !request) {
      throw new Error("Invalid remote project request.");
    }
    return await getAdministrationOwner().remoteProject(
      { scope: "remote", instanceId }, parseRemoteProjectRequest(request.action, request),
    );
  };
  ipcMain.handle(FEDERATION_REMOTE_PROJECT_CHANNEL, (_event, instanceId, request) => remoteProject(instanceId, request));
  ipcMain.handle(FEDERATION_READ_ACTIVITY_CHANNEL, (_event, request?: ReadFederationActivityRequest) =>
    getAdministrationOwner().activity({
      includeHistory: request?.includeHistory !== false,
      historyPeerId: typeof request?.historyPeerId === "string"
        ? request.historyPeerId.slice(0, 256)
        : undefined,
      historyView: request?.historyView === "logical" ? "logical" : "physical",
      historySeconds: Number.isInteger(request?.historySeconds)
        ? Math.min(3_600, Math.max(1, request!.historySeconds!))
        : undefined,
    }));
  ipcMain.handle(FEDERATION_SET_TRAFFIC_CAPTURE_CHANNEL, (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new Error("Expected a boolean.");
    return getAdministrationOwner().setDetailedTrafficCapture(enabled);
  });
  ipcMain.handle(FEDERATION_RESET_ACTIVITY_CHANNEL, () => getAdministrationOwner().resetActivity());
  ipcMain.handle(FEDERATION_OPEN_ACTIVITY_CHANNEL, (event) => {
    showFederationActivityWindow({
      sourceWindow: BrowserWindow.fromWebContents(event.sender) ?? undefined,
    });
  });
  ipcMain.handle(FEDERATION_ACTIVITY_TOPMOST_CHANNEL, (event, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new Error("Expected a boolean.");
    return setFederationActivityTopmost(event.sender.id, enabled);
  });
  ipcMain.handle(FEDERATION_SET_ENABLED_CHANNEL, (_event, enabled: unknown) => {
    if (typeof enabled !== "boolean") throw new Error("Expected a boolean.");
    const change = activityToggle.catch(() => undefined).then(async () => {
      await getAdministrationOwner().setEnabledForSession(enabled);
      return getAdministrationOwner().activity();
    });
    activityToggle = change;
    return change;
  });
  ipcMain.removeHandler(FEDERATION_OPEN_WINDOW_CHANNEL);
  ipcMain.removeHandler(FEDERATION_OPEN_ALL_MACHINES_WINDOW_CHANNEL);
  ipcMain.removeHandler(FEDERATION_GET_HEALTH_CHANNEL);
  ipcMain.removeHandler(FEDERATION_READ_OUTPOST_HOST_POLICY_CHANNEL);
  ipcMain.removeHandler(FEDERATION_READ_OUTPOST_MODEL_PROXIES_CHANNEL);
  ipcMain.removeHandler(FEDERATION_RECONCILE_OUTPOST_MODEL_PROXIES_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_OUTPOST_MODEL_PROXY_PLACEHOLDER_CHANNEL);
  ipcMain.removeHandler(FEDERATION_TRIGGER_OUTPOST_UPDATE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_READ_INSTANCE_LOAD_CHANNEL);
  ipcMain.removeHandler(FEDERATION_GET_DIAGNOSTICS_CHANNEL);
  ipcMain.removeHandler(FEDERATION_GENERATE_INVITE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_IMPORT_INVITE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_REVOKE_PEER_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_PEER_ROLE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_RESET_ENROLLMENT_CHANNEL);
  ipcMain.removeHandler(FEDERATION_TAILSCALE_STATUS_CHANNEL);
  ipcMain.removeHandler(FEDERATION_TAILSCALE_CONFIGURE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_TAILSCALE_OPEN_LINK_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_CELESTIAL_ICON_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_SHORT_NAME_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_EVENT_SUBSCRIPTIONS_CHANNEL);
  ipcMain.removeHandler(FEDERATION_WATCH_DIRECTORY_SET_CHANNEL);
  ipcMain.removeHandler(FEDERATION_PIN_IMPACT_CHANNEL);
  ipcMain.handle(
    FEDERATION_WATCH_DIRECTORY_SET_CHANNEL,
    async (
      _event,
      request: WatchFederatedDirectorySetRequest,
    ): Promise<WatchFederatedDirectorySetResponse> => ({
      watch: getAdministrationOwner().watchRemoteDirectorySet(request?.instanceId) ?? null,
    }),
  );
  ipcMain.handle(
    FEDERATION_SET_EVENT_SUBSCRIPTIONS_CHANNEL,
    async (
      event,
      request: SetFederationEventSubscriptionsRequest,
    ): Promise<SetFederationEventSubscriptionsResponse> => {
      const runtime = getAdministrationOwner();
      if (request.consumer === "queue_projection"
        && !/^[0-9]{1,16}$/.test(request.consumerInstanceId ?? "")) {
        throw new Error("Queue subscriptions require a bounded consumer identity.");
      }
      if (!rendererSubscriptionCleanupIds.has(event.sender.id)) {
        const webContentsId = event.sender.id;
        rendererSubscriptionCleanupIds.add(webContentsId);
        event.sender.once("destroyed", () => {
          rendererSubscriptionCleanupIds.delete(webContentsId);
          runtime.clearRendererEventSubscriptions(webContentsId);
        });
      }
      const peers = new Map(
        runtime.connectedPeerTargets().map((peer) => [
          peer.target.instanceId,
          peer,
        ]),
      );
      const subscriptions = Array.isArray(request?.subscriptions)
        ? request.subscriptions.flatMap((subscription) => {
            const peer = peers.get(subscription?.sourceInstanceId);
            if (!peer || !peer.capabilities.includes("event_subscriptions")) {
              return [];
            }
            const eventClasses = Array.isArray(subscription.eventClasses)
              ? subscription.eventClasses.filter(
                  (eventClass) =>
                    isFederationEventClass(eventClass)
                    && peerAllowsEventClass(peer.capabilities, eventClass),
                )
              : [];
            return eventClasses.length > 0
              ? [{
                  sourceInstanceId: peer.target.instanceId,
                  eventClasses,
                  threadSelection: subscription.threadSelection,
                  ...(subscription.eventClassSelections ? { eventClassSelections: subscription.eventClassSelections } : {}),
                }]
              : [];
          })
        : [];
      flushRendererAgentEvents(event.sender);
      return {
        subscriptions: runtime.setRendererEventSubscriptions(
          event.sender.id,
          request.consumer === "queue_projection" ? `queue-projection:${request.consumerInstanceId}`
            : request.consumer === "thread_view" ? "thread-view"
              : request.consumer === "action_inbox" ? "action-inbox" : "star-map",
          subscriptions,
        ),
      };
    },
  );
  ipcMain.handle(
    FEDERATION_SET_CELESTIAL_ICON_CHANNEL,
    async (
      _event,
      request: SetCelestialIconRequest,
    ): Promise<SetCelestialIconResponse> => {
      if (
        !isFederationInstanceId(request.instanceId)
        || (request.icon !== null && !isCelestialIconId(request.icon))
      ) {
        throw new Error("Invalid celestial icon override request");
      }
      return await getAdministrationOwner().setCelestialIcon(request);
    },
  );
  ipcMain.handle(
    FEDERATION_SET_SHORT_NAME_CHANNEL,
    async (
      _event,
      request: SetFederationShortNameRequest,
    ): Promise<SetFederationShortNameResponse> =>
      // The runtime validates: it is also reached over federation RPC.
      await getAdministrationOwner().setFederationShortName(request),
  );
  ipcMain.handle(
    FEDERATION_TAILSCALE_STATUS_CHANNEL,
    async (
      _event,
      _request?: ReadFederationTailscaleStatusRequest,
    ): Promise<ReadFederationTailscaleStatusResponse> => {
      const status = await getFederationTailscaleService().readStatus();
      const advertisedEndpointsPreview = await readAdvertisedEndpointsPreview(status);
      return {
        status,
        ...(advertisedEndpointsPreview ? { advertisedEndpointsPreview } : {}),
      };
    },
  );
  ipcMain.handle(
    FEDERATION_TAILSCALE_CONFIGURE_CHANNEL,
    async (
      _event,
      request: ConfigureFederationTailscaleRequest,
    ): Promise<ConfigureFederationTailscaleResponse> => {
      const result = await getFederationTailscaleService().configure(request);
      invalidateFederationRouteChecks();
      getManagedConnect().recheck();
      const advertisedEndpointsPreview = await readAdvertisedEndpointsPreview(
        result.status,
      );
      return {
        ...result,
        ...(advertisedEndpointsPreview ? { advertisedEndpointsPreview } : {}),
      };
    },
  );
  ipcMain.handle(
    FEDERATION_TAILSCALE_OPEN_LINK_CHANNEL,
    async (
      _event,
      request: OpenFederationTailscaleLinkRequest,
    ): Promise<OpenFederationTailscaleLinkResponse> => {
      if (!isFederationTailscaleLinkTarget(request?.target)) {
        throw new Error("Invalid Tailscale link target.");
      }
      const url = FEDERATION_TAILSCALE_LINK_URLS[request.target];
      await openExternal(url);
      return { opened: true };
    },
  );
  ipcMain.handle(
    FEDERATION_GET_DIAGNOSTICS_CHANNEL,
    async (
      _event,
      request: ReadFederationDiagnosticsRequest = {},
    ): Promise<ReadFederationDiagnosticsResponse> =>
      await getAdministrationOwner().diagnostics(request),
  );
  ipcMain.handle(
    FEDERATION_OPEN_WINDOW_CHANNEL,
    async (
      _event,
      request: OpenFederationWindowRequest,
    ): Promise<OpenFederationWindowResponse> => {
      if (
        request.target?.scope !== "remote" ||
        !isFederationInstanceId(request.target.instanceId)
      ) {
        throw new Error("Invalid federation window target");
      }
      const runtime = getAdministrationOwner();
      const peer = runtime.connectedPeerTargets().find(
        (candidate) =>
          candidate.target.instanceId === request.target.instanceId,
      );
      if (!peer) {
        throw new Error("Federation peer is not connected.");
      }
      if (
        request.initialThread &&
        (
          request.initialThread.target.scope !== "remote" ||
          request.initialThread.target.instanceId !== request.target.instanceId
        )
      ) {
        throw new Error("Federation initial thread target does not match its window.");
      }
      const window = createFederationWindow({
        peer,
        ...(request.initialLaunchpad ? { initialLaunchpad: true } : {}),
        initialThread: request.initialThread
          ? {
              backend: request.initialThread.backend,
              federationTarget: request.target,
              ...(request.initialThread.messageId
                ? { messageId: request.initialThread.messageId }
                : {}),
              threadId: request.initialThread.threadId,
            }
          : undefined,
      });
      return {
        opened: true,
        windowId: window.id,
        target: request.target,
      };
    },
  );
  ipcMain.handle(
    FEDERATION_OPEN_ALL_MACHINES_WINDOW_CHANNEL,
    async (): Promise<{ opened: boolean; windowId: number }> => {
      const window = createAllMachinesWindow();
      return {
        opened: true,
        windowId: window.id,
      };
    },
  );
  ipcMain.handle(
    FEDERATION_GET_HEALTH_CHANNEL,
    async (
      _event,
      _request?: ReadFederationHealthRequest,
    ): Promise<ReadFederationHealthResponse> => {
      return {
        health: await getAdministrationOwner().health(),
      };
    },
  );
  ipcMain.handle(
    FEDERATION_READ_OUTPOST_HOST_POLICY_CHANNEL,
    async (_event, request: ReadOutpostHostPolicyRequest): Promise<ReadOutpostHostPolicyResponse> => {
      if (!isFederationInstanceId(request?.instanceId)) throw new Error("Invalid federation instance id");
      return await getAdministrationOwner().readRemoteOutpostHostPolicy(request.instanceId);
    },
  );
  ipcMain.handle(
    FEDERATION_READ_OUTPOST_MODEL_PROXIES_CHANNEL,
    async (): Promise<ReadOutpostModelProxiesResponse> =>
      getAdministrationOwner().readOutpostModelProxies(),
  );
  ipcMain.handle(
    FEDERATION_RECONCILE_OUTPOST_MODEL_PROXIES_CHANNEL,
    async (_event, options?: { retry: boolean }): Promise<ReadOutpostModelProxiesResponse> =>
      await getAdministrationOwner().reconcileOutpostModelProxies(options?.retry === true),
  );
  ipcMain.handle(
    FEDERATION_TRIGGER_OUTPOST_UPDATE_CHANNEL,
    async (_event, request: TriggerOutpostUpdateRequest): Promise<TriggerOutpostUpdateResponse> => {
      if (!request || !isFederationInstanceId(request.peerId)) {
        throw new Error("Invalid Outpost update request.");
      }
      if (request.targetVersion !== undefined && typeof request.targetVersion !== "string") {
        throw new Error("Invalid Outpost target version.");
      }
      return await getAdministrationOwner().triggerOutpostUpdate(request);
    },
  );
  ipcMain.handle(
    FEDERATION_SET_OUTPOST_MODEL_PROXY_PLACEHOLDER_CHANNEL,
    async (
      _event,
      request: SetOutpostModelProxyPlaceholderRequest,
    ): Promise<SetOutpostModelProxyPlaceholderResponse> => {
      if (!request || typeof request.proxyId !== "string") {
        throw new Error("Invalid Outpost model proxy placeholder request.");
      }
      const settings = getDesktopSettingsService();
      let generatedPlaceholder: string | undefined;
      let fingerprint: string | undefined;
      if (request.mode === "generate") {
        const generated = await settings.generateOutpostModelProxyPlaceholder(request.proxyId, request.peerId);
        generatedPlaceholder = generated.placeholder;
        fingerprint = generated.fingerprint;
      } else if (request.mode === "set") {
        if (typeof request.placeholder !== "string" || !request.placeholder.trim()) {
          throw new Error("Enter a placeholder token to store in Secure Storage.");
        }
        const saved = await settings.setOutpostModelProxyPlaceholder(request.proxyId, request.placeholder, request.peerId);
        fingerprint = saved.fingerprint;
      } else if (request.mode === "clear") {
        await settings.setOutpostModelProxyPlaceholder(request.proxyId, undefined, request.peerId);
      } else {
        throw new Error("Invalid Outpost model proxy placeholder action.");
      }
      const runtime = await getAdministrationOwner().reconcileOutpostModelProxies();
      return {
        runtime,
        ...(generatedPlaceholder ? { generatedPlaceholder } : {}),
        ...(fingerprint ? { fingerprint } : {}),
      };
    },
  );
  ipcMain.handle(
    FEDERATION_READ_INSTANCE_LOAD_CHANNEL,
    async (
      _event,
      request?: ReadFederationInstanceLoadRequest,
    ): Promise<ReadFederationInstanceLoadResponse> => {
      const instanceId = request?.instanceId;
      if (instanceId !== undefined && !isFederationInstanceId(instanceId)) {
        throw new Error("Invalid federation instance id");
      }
      const runtime = getAdministrationOwner();
      const health = await runtime.health();
      try {
        if (!instanceId || instanceId === health.instanceId) {
          return { load: await runtime.localBackend().getLoadStatus() };
        }
        const peer = runtime.connectedPeerTargets().find(
          (candidate) => candidate.target.instanceId === instanceId,
        );
        if (
          !peer
          || !peer.capabilities.includes("thread_navigation")
          || runtime.canObserveRemoteLoadStatus?.(peer.target) === false
        ) {
          // Unreachable reads as "no load reading", never an error — a
          // polling health surface wants a missing indicator, not a
          // dialog, when a peer drops mid-poll.
          return {};
        }
        try {
          return {
            load: await runtime.remoteBackend(peer.target).getLoadStatus(),
          };
        } catch (error) {
          if (isPwf3ObservationDeniedError(error)) {
            runtime.noteRemoteLoadScopeDenied?.(peer.target);
          }
          return {};
        }
      } catch {
        return {};
      }
    },
  );
  ipcMain.handle(
    FEDERATION_GENERATE_INVITE_CHANNEL,
    async (
      _event,
      request: GenerateFederationInviteRequest = {},
    ): Promise<GenerateFederationInviteResponse> => {
      if (request?.permissionRole !== undefined && request.permissionRole !== "full" && request.permissionRole !== "contained") {
        throw new Error("Invalid enrollment permission role.");
      }
      const { invite, expiresAt } = await getAdministrationOwner().generateInvite({
        permissionRole: request?.permissionRole,
        ...request,
        readTailscaleAdvertisement: readInviteTailscaleAdvertisement,
      });
      return { invite, expiresAt };
    },
  );
  ipcMain.handle(
    FEDERATION_IMPORT_INVITE_CHANNEL,
    async (
      _event,
      request: ImportFederationInviteRequest,
    ): Promise<ImportFederationInviteResponse> =>
      await getAdministrationOwner().importInvite(request.invite),
  );
  ipcMain.handle(
    FEDERATION_RESET_ENROLLMENT_CHANNEL,
    async (
      _event,
      request?: ResetFederationEnrollmentRequest,
    ): Promise<ResetFederationEnrollmentResponse> =>
      await getAdministrationOwner().resetEnrollment({
        pinDisposition: readPinDisposition(request?.pinDisposition),
      }),
  );
  ipcMain.handle(
    FEDERATION_SET_PEER_ROLE_CHANNEL,
    async (_event, request: SetFederationPeerRoleRequest): Promise<SetFederationPeerRoleResponse> => {
      if (!request || !isFederationInstanceId(request.peerId)
        || (request.role !== "full" && request.role !== "contained")) throw new Error("Invalid peer role.");
      return { peer: await getAdministrationOwner().setPeerRole(request.peerId, request.role) };
    },
  );
  ipcMain.handle(
    FEDERATION_REVOKE_PEER_CHANNEL,
    async (
      _event,
      request: RevokeFederationPeerRequest,
    ): Promise<RevokeFederationPeerResponse> => {
      if (!isFederationInstanceId(request.peerId)) {
        throw new Error("Invalid federation peer id");
      }
      return {
        peer: await getAdministrationOwner().revokePeer(request.peerId, {
          pinDisposition: readPinDisposition(request.pinDisposition),
        }),
      };
    },
  );
  ipcMain.handle(
    FEDERATION_PIN_IMPACT_CHANNEL,
    async (
      _event,
      request: ReadFederationPinImpactRequest,
    ): Promise<ReadFederationPinImpactResponse> => {
      const scope = request?.scope;
      if (scope?.kind === "peer") {
        if (!isFederationInstanceId(scope.peerId)) {
          throw new Error("Invalid federation peer id");
        }
      } else if (scope?.kind !== "enrollment") {
        throw new Error("Invalid federation pin impact scope");
      }
      return await getAdministrationOwner().readRemoteThreadPinImpact({
        scope,
      });
    },
  );
}

/**
 * How long invite generation waits for Tailscale before advertising without
 * a tailnet endpoint. Generating an invite is a button press and `readStatus`
 * shells out to the CLI, so a hung daemon must not hold the click for the
 * command timeout — the cost of giving up is one endpoint fewer in the
 * invite, and the operator can still paste a tailnet URL by hand.
 */
const INVITE_TAILSCALE_BUDGET_MS = 2_000;

async function readInviteTailscaleAdvertisement(): Promise<
  FederationTailscaleAdvertisement | undefined
> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const status = await Promise.race([
      getFederationTailscaleService().readStatus(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), INVITE_TAILSCALE_BUDGET_MS);
      }),
    ]);
    return status
      ? federationTailscaleAdvertisementFromStatus(status)
      : undefined;
  } catch {
    // A tailnet endpoint is a bonus path, never a precondition for enrolling.
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readAdvertisedEndpointsPreview(
  status: ReadFederationTailscaleStatusResponse["status"],
): Promise<string[] | undefined> {
  try {
    const config = getDesktopSettingsService().readFederationConfig();
    if (config.mode !== "gateway" && config.mode !== "dual") {
      return undefined;
    }
    const runtime = getAdministrationOwner();
    const listenHost = config.listenHost?.trim() || "127.0.0.1";
    const listenPort = runtime.loopbackListenPort() ?? config.listenPort ?? 47830;
    const publicUrl = config.publicUrl?.trim() ?? "";
    const tailscale = federationTailscaleAdvertisementFromStatus(status);
    return buildFederationAdvertisedEndpoints({
      listenHost,
      listenPort,
      hostname: hostname(),
      platform: process.platform,
      interfaceAddresses: collectFederationInterfaceAddresses(),
      ...(publicUrl ? { publicUrl } : {}),
      ...(tailscale ? { tailscale } : {}),
    });
  } catch {
    return undefined;
  }
}

/**
 * An absent or unrecognized disposition means "remember". Discarding an
 * operator's pinned threads is irreversible, so an out-of-date renderer or
 * a malformed payload must never be able to select the destructive branch
 * by accident — only an explicit "forget" does.
 */
function readPinDisposition(value: unknown): FederationPinDisposition {
  return isFederationPinDisposition(value) ? value : "remember";
}

export function disposeFederationIpcHandlers(): void {
  ipcMain.removeHandler(FEDERATION_READ_ACTIVITY_CHANNEL);
  ipcMain.removeHandler(FEDERATION_REMOTE_PROJECT_CHANNEL);
  ipcMain.removeHandler(FEDERATION_RESET_ACTIVITY_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_TRAFFIC_CAPTURE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_ENABLED_CHANNEL);
  ipcMain.removeHandler(FEDERATION_OPEN_ACTIVITY_CHANNEL);
  ipcMain.removeHandler(FEDERATION_ACTIVITY_TOPMOST_CHANNEL);
  ipcMain.removeHandler(FEDERATION_OPEN_WINDOW_CHANNEL);
  ipcMain.removeHandler(FEDERATION_OPEN_ALL_MACHINES_WINDOW_CHANNEL);
  ipcMain.removeHandler(FEDERATION_GET_HEALTH_CHANNEL);
  ipcMain.removeHandler(FEDERATION_READ_OUTPOST_HOST_POLICY_CHANNEL);
  ipcMain.removeHandler(FEDERATION_READ_OUTPOST_MODEL_PROXIES_CHANNEL);
  ipcMain.removeHandler(FEDERATION_RECONCILE_OUTPOST_MODEL_PROXIES_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_OUTPOST_MODEL_PROXY_PLACEHOLDER_CHANNEL);
  ipcMain.removeHandler(FEDERATION_TRIGGER_OUTPOST_UPDATE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_READ_INSTANCE_LOAD_CHANNEL);
  ipcMain.removeHandler(FEDERATION_GET_DIAGNOSTICS_CHANNEL);
  ipcMain.removeHandler(FEDERATION_GENERATE_INVITE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_IMPORT_INVITE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_REVOKE_PEER_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_PEER_ROLE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_RESET_ENROLLMENT_CHANNEL);
  ipcMain.removeHandler(FEDERATION_TAILSCALE_STATUS_CHANNEL);
  ipcMain.removeHandler(FEDERATION_TAILSCALE_CONFIGURE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_TAILSCALE_OPEN_LINK_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_CELESTIAL_ICON_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_SHORT_NAME_CHANNEL);
  ipcMain.removeHandler(FEDERATION_SET_EVENT_SUBSCRIPTIONS_CHANNEL);
  ipcMain.removeHandler(FEDERATION_WATCH_DIRECTORY_SET_CHANNEL);
  ipcMain.removeHandler(FEDERATION_PIN_IMPACT_CHANNEL);
  disposeCloudflareSetupIpc();
  disposeDirectConnectionsIpc();
  disposeFederationServicesIpc();
  disposeComposerFilePushIpc();
  disposeThreadHandoffIpc();
  disposeThreadEvacuationIpc();
  disposeFederationPairingIpc();
  rendererSubscriptionCleanupIds.clear();
}
