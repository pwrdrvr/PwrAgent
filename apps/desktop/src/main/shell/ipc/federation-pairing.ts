import { ipcMain } from "electron";
import { hostname } from "node:os";
import type {
  CancelFederationPairingResponse,
  CheckFederationRoutesRequest,
  CheckFederationRoutesResponse,
  ClaimFederationPairingRequest,
  ClaimFederationPairingResponse,
  ListFederationPairCandidatesResponse,
  ReadFederationPairingResponse,
  StartFederationPairingRequest,
  StartFederationPairingResponse,
  UpdateFederationPairingRequest,
  UpdateFederationPairingResponse,
} from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_CHECK_ROUTES_CHANNEL,
  FEDERATION_PAIRING_CANCEL_CHANNEL,
  FEDERATION_PAIRING_CLAIM_CHANNEL,
  FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL,
  FEDERATION_PAIRING_EVENT_CHANNEL,
  FEDERATION_PAIRING_LIST_CANDIDATES_CHANNEL,
  FEDERATION_PAIRING_READ_CHANNEL,
  FEDERATION_PAIRING_START_CHANNEL,
  FEDERATION_PAIRING_UPDATE_CHANNEL,
} from "../../../shared/ipc";
import {
  buildFederationAdvertisedEndpoints,
  collectFederationInterfaceAddresses,
  federationTailscaleAdvertisementFromStatus,
  type FederationTailscaleAdvertisement,
} from "../../federation/federation-advertised-endpoints";
import { FederationPairingService } from "../../federation/federation-pairing-service";
import { getDesktopFederationRuntime } from "../../federation/federation-runtime";
import { getFederationTailscaleService } from "../../federation/federation-tailscale";
import { getDesktopSettingsService } from "../../settings/desktop-settings-singleton";
import { isFederationWindowWebContents } from "../federation-window-registry";
import { broadcastLocalMainWindowEvent } from "../window-channels";

const INVITE_TAILSCALE_BUDGET_MS = 2_000;

let pairingService: FederationPairingService | undefined;

async function readPairingTailscaleAdvertisement(): Promise<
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
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readTailscaleWithPreview() {
  const status = await getFederationTailscaleService().readStatus();
  try {
    const config = getDesktopSettingsService().readFederationConfig();
    if (config.mode !== "gateway" && config.mode !== "dual") {
      return { status };
    }
    const runtime = getDesktopFederationRuntime();
    const listenHost = config.listenHost?.trim() || "127.0.0.1";
    const listenPort = runtime.loopbackListenPort() ?? config.listenPort ?? 47830;
    const publicUrl = config.publicUrl?.trim() ?? "";
    const tailscale = federationTailscaleAdvertisementFromStatus(status);
    const advertisedEndpointsPreview = buildFederationAdvertisedEndpoints({
      listenHost,
      listenPort,
      hostname: hostname(),
      platform: process.platform,
      interfaceAddresses: collectFederationInterfaceAddresses(),
      ...(publicUrl ? { publicUrl } : {}),
      ...(tailscale ? { tailscale } : {}),
    });
    return { status, advertisedEndpointsPreview };
  } catch {
    return { status };
  }
}

export function invalidateFederationRouteChecks(): void {
  pairingService?.invalidateRouteCheckCache();
}

export function registerFederationPairingIpc(): void {
  disposeFederationPairingIpc();

  const service = new FederationPairingService({
    generateInvite: async ({ permissionRole, ttlMs }) =>
      await getDesktopFederationRuntime().generateInvite({
        permissionRole,
        ttlMs,
        readTailscaleAdvertisement: readPairingTailscaleAdvertisement,
      }),
    revokeEnrollment: async (enrollmentId) => {
      await getDesktopFederationRuntime().revokeEnrollment(enrollmentId);
    },
    importInvite: async (invite) =>
      await getDesktopFederationRuntime().importInvite(invite),
    readHealth: async () => await getDesktopFederationRuntime().health(),
    readTailscaleStatus: readTailscaleWithPreview,
    listOnlineTailscalePeers: async () =>
      await getFederationTailscaleService().listOnlinePeers(),
    readListenConfig: () => {
      const cfg = getDesktopSettingsService().readFederationConfig();
      return {
        mode: cfg.mode ?? "disabled",
        listenHost: cfg.listenHost?.trim() || "127.0.0.1",
        listenPort: cfg.listenPort ?? 47830,
      };
    },
    getGatewaySecurityProbes: () =>
      getDesktopFederationRuntime().gatewaySecurityProbes?.(),
    onPairingEvent: (event) => {
      broadcastLocalMainWindowEvent(FEDERATION_PAIRING_EVENT_CHANNEL, event);
    },
    onClaimProgress: (event) => {
      broadcastLocalMainWindowEvent(
        FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL,
        event,
      );
    },
  });

  pairingService = service;
  getDesktopFederationRuntime().setPairingSessions?.(service.sessions);

  ipcMain.handle(
    FEDERATION_PAIRING_START_CHANNEL,
    async (
      event,
      request?: StartFederationPairingRequest,
    ): Promise<StartFederationPairingResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error("A remote window cannot start pairing on this computer.");
      }
      const permissionRole =
        request?.permissionRole === "full" ? "full" : "contained";
      return await service.startPairing({ permissionRole });
    },
  );

  ipcMain.handle(
    FEDERATION_PAIRING_UPDATE_CHANNEL,
    async (
      event,
      request: UpdateFederationPairingRequest,
    ): Promise<UpdateFederationPairingResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error("A remote window cannot change pairing access on this computer.");
      }
      const permissionRole =
        request?.permissionRole === "full" ? "full" : "contained";
      return await service.updatePairing({ permissionRole });
    },
  );

  ipcMain.handle(
    FEDERATION_PAIRING_CANCEL_CHANNEL,
    async (event): Promise<CancelFederationPairingResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error("A remote window cannot stop pairing on this computer.");
      }
      return await service.cancelPairing();
    },
  );

  ipcMain.handle(
    FEDERATION_PAIRING_READ_CHANNEL,
    (event): ReadFederationPairingResponse => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { session: null };
      }
      return service.readPairing();
    },
  );

  ipcMain.handle(
    FEDERATION_PAIRING_LIST_CANDIDATES_CHANNEL,
    async (event): Promise<ListFederationPairCandidatesResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { candidates: [], offlineCount: 0 };
      }
      return await service.listPairCandidates();
    },
  );

  ipcMain.handle(
    FEDERATION_PAIRING_CLAIM_CHANNEL,
    async (
      event,
      request: ClaimFederationPairingRequest,
    ): Promise<ClaimFederationPairingResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error("A remote window cannot pair this computer.");
      }
      if (
        !request
        || typeof request.code !== "string"
        || !request.target
        || typeof request.target !== "object"
      ) {
        return { ok: false, errorCode: "bad-format" };
      }
      return await service.claimPairing(request);
    },
  );

  ipcMain.handle(
    FEDERATION_CHECK_ROUTES_CHANNEL,
    async (
      event,
      request?: CheckFederationRoutesRequest,
    ): Promise<CheckFederationRoutesResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { checkedAt: new Date().toISOString(), results: [] };
      }
      return await service.checkRoutes({ force: request?.force === true });
    },
  );
}

export function disposeFederationPairingIpc(): void {
  ipcMain.removeHandler(FEDERATION_PAIRING_START_CHANNEL);
  ipcMain.removeHandler(FEDERATION_PAIRING_UPDATE_CHANNEL);
  ipcMain.removeHandler(FEDERATION_PAIRING_CANCEL_CHANNEL);
  ipcMain.removeHandler(FEDERATION_PAIRING_READ_CHANNEL);
  ipcMain.removeHandler(FEDERATION_PAIRING_LIST_CANDIDATES_CHANNEL);
  ipcMain.removeHandler(FEDERATION_PAIRING_CLAIM_CHANNEL);
  ipcMain.removeHandler(FEDERATION_CHECK_ROUTES_CHANNEL);
  if (pairingService) {
    getDesktopFederationRuntime().setPairingSessions?.(undefined);
    pairingService.sessions.dispose();
    pairingService = undefined;
  }
}
