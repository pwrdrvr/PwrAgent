import { WireErrorCode as Code, wireRetryable, type Pwf3IpcResult, type WireError } from "@pwragent/shared/contracts/pwf3";

/** Expected offline/cancelled navigation state crosses IPC as data so Electron does not log a handler stack. */
type LegacyFailure = {
  navigationReadFailure: true;
  code: "FEDERATION_PEER_UNAVAILABLE" | "navigation_busy";
  message: string;
  instanceId?: string;
};

type TypedFailure = Extract<Pwf3IpcResult<never>, { ok: false }> & { code?: LegacyFailure["code"]; instanceId?: string };
export type NavigationReadFailure = LegacyFailure | TypedFailure;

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

export function expectedNavigationReadFailure(error: unknown): NavigationReadFailure | undefined {
  if (!error || typeof error !== "object" || !("code" in error)) return undefined;
  const instance = "instanceId" in error && typeof error.instanceId === "string" ? { instanceId: error.instanceId } : {};
  const code = typedNavigationCode(error);
  if (code !== undefined) {
    const source = error as WireError;
    return { ok: false, ...instance, error: {
      code, retryable: source.retryable ?? wireRetryable[code],
      ...(source.message !== undefined ? { message: source.message } : {}),
      ...(source.detail_code !== undefined ? { detail_code: source.detail_code } : {}),
      ...(source.retry_after_ms !== undefined ? { retry_after_ms: source.retry_after_ms } : {}),
    } };
  }
  if (!(error instanceof Error)) return undefined;
  // 1.6.x RPC exposes only the owner's bracketed code in handler_failed.
  const legacy = error.code === "handler_failed"
    ? /^handler_failed: \[(navigation_\w+)\] /.exec(error.message)?.[1] : error.code;
  if (typeof legacy !== "string") return undefined;
  if (legacy === "FEDERATION_PEER_UNAVAILABLE" || legacy === "navigation_busy") {
    if (error.name === "NavigationQueryError" || error.name === "FederationPeerUnavailableError") {
      const mapped = legacyCodes.get(legacy)!;
      return { ok: false, code: legacy, ...instance,
        error: { code: mapped, retryable: wireRetryable[mapped], message: error.message,
          ...("detail_code" in error && typeof error.detail_code === "number" ? { detail_code: error.detail_code } : {}) } };
    }
    return { navigationReadFailure: true, code: legacy, message: error.message, ...instance };
  }
  const mapped = legacyCodes.get(legacy);
  if (!mapped || (mapped === Code.ERR_INVALID_REQUEST && error.name !== "NavigationQueryError")) return undefined;
  return { ok: false, ...instance, error: { code: mapped, retryable: wireRetryable[mapped], message: error.message } };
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
    const failure = result as LegacyFailure;
    throw Object.assign(new Error(failure.message), { name: failure.code === "navigation_busy" ? "NavigationQueryError" : "FederationPeerUnavailableError", code: failure.code,
      ...(failure.instanceId ? { instanceId: failure.instanceId } : {}) });
  }
  return result as T;
}

/** True for the rejection `unwrapNavigationRead` restores for a busy owner, which a later read can satisfy. */
export function isNavigationBusy(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "navigation_busy" || error.code === Code.ERR_OVERLOADED_BUSY);
}
