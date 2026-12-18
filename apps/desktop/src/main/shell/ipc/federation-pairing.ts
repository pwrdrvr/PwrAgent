import { ipcMain } from "electron";
import { hostname } from "node:os";
import {
  federationEndpointAcceptsCloudflareCredentials,
  parseFederationGatewayEndpoint,
  type CancelFederationPairingRequest,
  type CancelFederationPairingResponse,
  type CheckFederationRoutesRequest,
  type CheckFederationRoutesResponse,
  type ClaimFederationPairingRequest,
  type ClaimFederationPairingResponse,
  type FederationPairingDeepLinkPayload,
  type ListFederationPairCandidatesResponse,
  type ReadFederationPairingResponse,
  type StartFederationPairingRequest,
  type StartFederationPairingResponse,
  type UpdateFederationPairingRequest,
  type UpdateFederationPairingResponse,
} from "@pwragent/shared/contracts/federation";
import {
  FEDERATION_CHECK_ROUTES_CHANNEL,
  FEDERATION_PAIRING_CANCEL_CHANNEL,
  FEDERATION_PAIRING_CLAIM_CHANNEL,
  FEDERATION_PAIRING_CLAIM_PROGRESS_CHANNEL,
  FEDERATION_PAIRING_CONSUME_DEEP_LINK_CHANNEL,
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
import { getCloudflareAccessSignIn } from "../../federation/cloudflare-access-sign-in";
import {
  FederationPairingService,
  type PairingRequestHeadersResult,
} from "../../federation/federation-pairing-service";
import { getDesktopFederationRuntime } from "../../federation/federation-runtime";
import { getFederationTailscaleService } from "../../federation/federation-tailscale";
import { getDesktopSettingsService } from "../../settings/desktop-settings-singleton";
import { isFederationWindowWebContents } from "../federation-window-registry";
import { markFederationPairingDeepLinkListenerReady } from "../federation-pairing-deep-link";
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

export async function resolveCloudflarePairingHeaders(params: {
  url: string;
  config: {
    cloudflareEndpoint?: string;
    cloudflareAccessServiceAuthEnabled?: boolean;
    cloudflareAccessOAuthEnabled?: boolean;
    gatewayEndpoints?: readonly string[];
    gatewayUrl?: string;
  };
  readCredentials: () =>
    | Promise<{ accessClientId?: string; accessClientSecret?: string }>
    | { accessClientId?: string; accessClientSecret?: string };
  getOAuthAccessToken: (wssEndpoint: string) => Promise<string>;
}): Promise<PairingRequestHeadersResult | undefined> {
  let parsed: URL;
  try {
    parsed = new URL(params.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") {
    return undefined;
  }
  const serviceAuthEnabled = params.config.cloudflareAccessServiceAuthEnabled === true;
  const oauthEnabled = params.config.cloudflareAccessOAuthEnabled === true;
  if (!serviceAuthEnabled && !oauthEnabled) {
    return undefined;
  }

  const wssEndpoint = `wss://${parsed.host}`;
  const designated = params.config.cloudflareEndpoint?.trim();
  const normalizedGatewayEndpoints = [
    ...new Set(
      (params.config.gatewayEndpoints ?? [])
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ];
  const configuredEndpoints =
    normalizedGatewayEndpoints.length > 0
      ? normalizedGatewayEndpoints
      : params.config.gatewayUrl?.trim()
        ? [params.config.gatewayUrl.trim()]
        : [];

  // Never send Cloudflare Access credentials to an arbitrary unconfigured HTTPS
  // host during pairing (such as a Tailscale Serve `.ts.net` endpoint). Require
  // either an explicit matching `cloudflareEndpoint` or a matching single
  // configured gateway endpoint.
  if (designated) {
    if (
      !federationEndpointAcceptsCloudflareCredentials({
        endpoint: wssEndpoint,
        cloudflareEndpoint: designated,
        configuredEndpointCount: configuredEndpoints.length,
      })
    ) {
      return undefined;
    }
  } else if (configuredEndpoints.length === 1) {
    const only = parseFederationGatewayEndpoint(configuredEndpoints[0]!);
    const target = parseFederationGatewayEndpoint(wssEndpoint);
    if (!only?.isTls || !target || only.hostPort !== target.hostPort) {
      return undefined;
    }
  } else {
    return undefined;
  }

  const headers: Record<string, string> = {};
  if (serviceAuthEnabled) {
    const creds = await params.readCredentials();
    if (!creds.accessClientId || !creds.accessClientSecret) {
      return {
        ok: false,
        errorCode: "auth-required",
        reason:
          "Cloudflare Access service auth is enabled, but its credentials are missing.",
      };
    }
    headers["CF-Access-Client-Id"] = creds.accessClientId;
    headers["CF-Access-Client-Secret"] = creds.accessClientSecret;
  }
  if (oauthEnabled) {
    try {
      const token = await params.getOAuthAccessToken(wssEndpoint);
      headers.Authorization = `Bearer ${token}`;
    } catch (error) {
      return {
        ok: false,
        errorCode: "auth-required",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
  return Object.keys(headers).length > 0 ? { ok: true, headers } : undefined;
}

export async function startConnectComputerPairing(connectEndpoint: string): Promise<void> {
  if (!pairingService) throw new Error("Federation pairing is unavailable.");
  await pairingService.startPairing({ connectEndpoint, permissionRole: "contained" });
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
    resolvePairingRequestHeaders: async (url) => {
      const settingsService = getDesktopSettingsService();
      const cfg = settingsService.readFederationConfig();
      return await resolveCloudflarePairingHeaders({
        url,
        config: cfg,
        readCredentials: async () =>
          await settingsService.resolveFederationCloudflareCredentials(),
        getOAuthAccessToken: async (wssEndpoint) =>
          await getCloudflareAccessSignIn().accessToken(wssEndpoint),
      });
    },
    requestPeerRouteProbe: async (params) =>
      await getDesktopFederationRuntime().probeGatewayRoutesViaConnectedPeer?.(
        params,
      ),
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
    async (event, request?: CancelFederationPairingRequest): Promise<CancelFederationPairingResponse> => {
      if (isFederationWindowWebContents(event?.sender)) {
        throw new Error("A remote window cannot stop pairing on this computer.");
      }
      if (request?.sessionId && service.readPairing().session?.id !== request.sessionId) return { cancelled: false };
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
    FEDERATION_PAIRING_CONSUME_DEEP_LINK_CHANNEL,
    (event): { payload: FederationPairingDeepLinkPayload | null } => {
      if (isFederationWindowWebContents(event?.sender)) {
        return { payload: null };
      }
      return { payload: markFederationPairingDeepLinkListenerReady(event?.sender) };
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
  ipcMain.removeHandler(FEDERATION_PAIRING_CONSUME_DEEP_LINK_CHANNEL);
  ipcMain.removeHandler(FEDERATION_CHECK_ROUTES_CHANNEL);
  if (pairingService) {
    getDesktopFederationRuntime().setPairingSessions?.(undefined);
    pairingService.sessions.dispose();
    pairingService = undefined;
  }
}
