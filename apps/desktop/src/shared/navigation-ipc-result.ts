import type {
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationQueueProjection,
  NavigationQueueProjectionRequest,
  NavigationLaunchpadConfigRequest,
  NavigationLaunchpadConfigResponse,
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerReadThreadRequest, AppServerReadThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { OwnerNavigationRequest } from "./owner-request";
import { retainedPageBudgetDetail } from "@pwragent/shared/contracts/pwf3-domain";
import { WireErrorCode as Code, wireRetryable, type Pwf3IpcResult, type WireError } from "@pwragent/shared/contracts/pwf3";

/** Keep successful transcript pages flat for existing IPC readers. */
export type ThreadReadIpcResult = AppServerReadThreadResponse | Extract<Pwf3IpcResult<never>, { ok: false }>;

/** Expected offline/cancelled navigation state crosses IPC as data so Electron does not log a handler stack. */
export type NavigationReadFailure = {
  navigationReadFailure: true;
  code: "FEDERATION_PEER_UNAVAILABLE" | "navigation_busy";
  message: string;
  instanceId?: string;
};

const legacyCodes = new Map<string, Code>([
  ["navigation_busy", Code.ERR_OVERLOADED_BUSY],
  ["navigation_cursor_expired", Code.ERR_CURSOR_EXPIRED],
  ["navigation_item_too_large", Code.ERR_ITEM_TOO_LARGE],
  ["navigation_anchor_missing", Code.ERR_ANCHOR_NOT_FOUND],
  ["navigation_invalid_request", Code.ERR_INVALID_REQUEST],
  ["navigation_upgrade_required", Code.ERR_UPGRADE_REQUIRED],
  ["FEDERATION_PEER_UNAVAILABLE", Code.ERR_PEER_OFFLINE],
  ["target_unavailable", Code.ERR_PEER_OFFLINE],
  ["peer_disconnected", Code.ERR_PEER_DISCONNECTED],
]);

export function typedNavigationCode(error: unknown): Code | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "number" && Object.hasOwn(wireRetryable, code) ? code as Code : undefined;
}

function legacyCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return undefined;
  return error.code === "handler_failed"
    ? /^handler_failed: \[(navigation_\w+)\] /.exec(error.message)?.[1] : error.code;
}

// Agent and to-do IPC still expose the two expected 1.6.x failures.
export function expectedNavigationReadFailure(error: unknown): NavigationReadFailure | undefined {
  if (!(error instanceof Error)) return undefined;
  const legacy = legacyCode(error);
  const typed = typedNavigationCode(error);
  const code = legacy === "FEDERATION_PEER_UNAVAILABLE" || legacy === "navigation_busy"
    ? legacy
    : typed === Code.ERR_PEER_OFFLINE || typed === Code.ERR_PEER_DISCONNECTED
      ? "FEDERATION_PEER_UNAVAILABLE"
      : typed === Code.ERR_OVERLOADED_BUSY
        ? "navigation_busy"
        : undefined;
  if (!code) return undefined;
  return { navigationReadFailure: true, code, message: error.message,
    ...("instanceId" in error && typeof error.instanceId === "string" ? { instanceId: error.instanceId } : {}) };
}

/** Normalize legacy owner exceptions only at the navigation IPC boundary. */
export function navigationIpcFailure(error: unknown): Extract<Pwf3IpcResult<never>, { ok: false }> & { instanceId?: string } {
  const source = error && typeof error === "object" ? error as Partial<WireError> & { instanceId?: unknown } : {};
  const typed = typedNavigationCode(error);
  const code = typed ?? legacyCodes.get(legacyCode(error) ?? "") ?? Code.ERR_INTERNAL;
  // A 1.6.x router preserves the owner prefix but drops the memory detail.
  const legacyBudget = typed === undefined && code === Code.ERR_OVERLOADED_BUSY
    && error instanceof Error && "code" in error && error.code === "handler_failed"
    && /\bretained(?:-(?:page|memory))? budget\b/i.test(error.message);
  const detail = typeof source.detail_code === "number" ? source.detail_code
    : legacyBudget ? retainedPageBudgetDetail : undefined;
  return {
    ok: false,
    ...(typeof source.instanceId === "string" ? { instanceId: source.instanceId } : {}),
    error: {
      code, retryable: typed !== undefined && typeof source.retryable === "boolean" ? source.retryable : wireRetryable[code],
      ...(typeof source.message === "string" ? { message: source.message } : {}),
      ...(detail !== undefined ? { detail_code: detail } : {}),
      ...(typeof source.retry_after_ms === "number" ? { retry_after_ms: source.retry_after_ms } : {}),
    },
  };
}

/** Keep the renderer API's rejection contract, including the owner and machine-readable code. */
export function unwrapNavigationRead<T>(result: T | NavigationReadFailure | Pwf3IpcResult<T>): T {
  if (result && typeof result === "object" && "ok" in result) {
    if (result.ok === true && "value" in result) return result.value as T;
    if (result.ok === false && "error" in result && typedNavigationCode(result.error) !== undefined) {
      const error = result.error as WireError;
      throw Object.assign(new Error(error.message ?? "Navigation read failed"), error,
        "instanceId" in result ? { instanceId: result.instanceId } : {});
    }
  }
  if (result && typeof result === "object" && "navigationReadFailure" in result && result.navigationReadFailure === true) {
    const failure = result as NavigationReadFailure;
    throw Object.assign(new Error(failure.message), { name: failure.code === "navigation_busy" ? "NavigationQueryError" : "FederationPeerUnavailableError", code: failure.code,
      ...(failure.instanceId ? { instanceId: failure.instanceId } : {}) });
  }
  return result as T;
}

/** True for the rejection `unwrapNavigationRead` restores for a busy owner, which a later read can satisfy. */
export function isNavigationBusy(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "navigation_busy" || error.code === Code.ERR_OVERLOADED_BUSY);
}

function directRead<Request, Result>(
  read: (request: Request, consumerId?: string) => Promise<Pwf3IpcResult<Result>>,
) {
  return async (request: Request, consumerId?: string) => unwrapNavigationRead<Result>(await read(request, consumerId));
}

/** Direct window.pwragent callers expect payloads. The renderer uses the
 * nested reads so it can reconstruct errors after crossing contextBridge. */
export function navigationBridgeReads(
  invoke: <T>(request: OwnerNavigationRequest, consumerId?: string) => Promise<Pwf3IpcResult<T>>,
) {
  const navigationResults = {
    getNavigationQueryPage: async (
      request: NavigationQueryRequest,
      consumerId?: string,
    ): Promise<Pwf3IpcResult<NavigationQueryPage>> =>
      invoke({ method: "backend.getNavigationQueryPage", params: request }, consumerId),
    getNavigationLaunchpadConfig: async (
      request: NavigationLaunchpadConfigRequest,
      consumerId?: string,
    ): Promise<Pwf3IpcResult<NavigationLaunchpadConfigResponse>> =>
      invoke({ method: "backend.getNavigationLaunchpadConfig", params: request }, consumerId),
    getNavigationSelectedDetail: async (
      request: NavigationSelectedDetailRequest,
      consumerId?: string,
    ): Promise<Pwf3IpcResult<NavigationSelectedDetailResponse>> =>
      invoke({ method: "backend.getNavigationSelectedDetail", params: request }, consumerId),
    getNavigationQueueProjection: async (
      request: NavigationQueueProjectionRequest,
      consumerId?: string,
    ): Promise<Pwf3IpcResult<NavigationQueueProjection>> =>
      invoke({ method: "backend.getNavigationQueueProjection", params: request }, consumerId),
  };
  return {
    navigationResults,
    getNavigationQueryPage: directRead(navigationResults.getNavigationQueryPage),
    getNavigationLaunchpadConfig: directRead(navigationResults.getNavigationLaunchpadConfig),
    getNavigationSelectedDetail: directRead(navigationResults.getNavigationSelectedDetail),
    getNavigationQueueProjection: directRead(navigationResults.getNavigationQueueProjection),
  };
}

/** A transcript uses its own IPC channel, but crosses the same context bridge. */
export function withTranscriptRead(
  navigation: ReturnType<typeof navigationBridgeReads>,
  readThread: (request: AppServerReadThreadRequest) => Promise<ThreadReadIpcResult>,
) {
  return {
    ...navigation,
    navigationResults: { ...navigation.navigationResults, readThread },
    readThread: async (request: AppServerReadThreadRequest) =>
      unwrapNavigationRead<AppServerReadThreadResponse>(await readThread(request)),
  };
}
