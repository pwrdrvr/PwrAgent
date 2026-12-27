import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { threadTurnError } from "@pwragent/shared/turn-error";
import type { DesktopDomainClient } from "./federation-backend-bridge";
import type { FederationRpcRequestOptions } from "./federation-rpc";

export type NativeThreadMetadata = Extract<Awaited<ReturnType<typeof readNativeThreadMetadata>>, { thread: object }>;

function fail(code: E, message: string): never {
  throw Object.assign(new Error(message), { code });
}

/** A view-only description is bound to one authenticated owner and one session,
 * including while discovery waits for the other possible owners to answer. */
export async function readNativeThreadMetadata(
  current: (() => DesktopDomainClient | undefined) | undefined,
  { backend, threadId, instanceId }: { backend: AppServerBackendKind; threadId: string; instanceId: string },
  options?: FederationRpcRequestOptions,
  routeCurrent?: () => boolean,
) {
  const client = current?.();
  if (!client) fail(E.ERR_PEER_OFFLINE, "Thread owner is offline.");
  const { navigation, peer, sessionSignal } = client;
  if (!navigation || !sessionSignal) fail(E.ERR_PROFILE_UNSUPPORTED, "Native thread inspection is unavailable.");
  if (peer !== instanceId) fail(E.ERR_SCOPE_DENIED, "Thread inspection owner mismatch.");
  const budget = (options?.deadlineAt ?? Date.now() + 10_000) - Date.now();
  if (budget <= 0) fail(E.ERR_DEADLINE_EXCEEDED, "Thread inspection deadline expired.");
  const expires = performance.now() + budget;
  const deadline = AbortSignal.timeout(budget);
  const signal = AbortSignal.any([sessionSignal, deadline, ...(options?.signal ? [options.signal] : [])]);
  const assertCurrent = () => {
    const live = current?.();
    if (sessionSignal.aborted || live?.sessionSignal !== sessionSignal || live.peer !== instanceId || routeCurrent?.() === false) {
      fail(E.ERR_PEER_DISCONNECTED, "Thread owner session changed during inspection.");
    }
    if (deadline.aborted || performance.now() >= expires) fail(E.ERR_DEADLINE_EXCEEDED, "Thread inspection deadline expired.");
    options?.signal?.throwIfAborted();
  };
  assertCurrent();
  const result = await navigation.describe({ thread: { backend, threadId }, viewOnly: true,
    selection: { inspection: true } }, budget, signal);
  assertCurrent();
  if (!result.ok) fail(result.error.code, result.error.message || `Thread inspection failed (${result.error.code}).`);
  const { thread, header } = result.value;
  const detail = header.selection;
  if (thread.backend !== backend || thread.threadId !== threadId || header.threadId !== threadId || !detail) {
    fail(E.ERR_PROTOCOL_VIOLATION, "Thread description does not match the request.");
  }
  if (detail.identity === "denied") fail(E.ERR_SCOPE_DENIED, "Owner refused thread inspection.");
  if (detail.readiness !== "ready") fail(E.ERR_BACKEND_UNAVAILABLE, "Thread owner could not verify the thread.");
  if (detail.identity === "deleted") return { assertCurrent, thread: undefined };
  if (detail.identity === "unresolved") fail(E.ERR_BACKEND_UNAVAILABLE, "Owner could not resolve the requested identity.");
  const { configuration, inspection } = detail;
  if (!configuration || !inspection || typeof inspection.pending !== "boolean"
    || (detail.identity !== "present" && detail.identity !== "archived")) {
    fail(E.ERR_PROTOCOL_VIOLATION, "Owner omitted thread inspection evidence.");
  }
  const error = inspection.lastError;
  return {
    assertCurrent, archived: detail.identity === "archived", pending: inspection.pending,
    thread: { ...configuration, id: threadId, source: backend },
    lastError: error && threadTurnError(error.turnId, error, error.occurredAt),
  };
}
