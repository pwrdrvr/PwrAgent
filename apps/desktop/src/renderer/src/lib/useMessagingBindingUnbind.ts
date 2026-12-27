import { useMemo } from "react";
import type { FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import { isRemoteFederationTarget } from "@pwragent/shared/contracts/federation";
import type { UnbindMessagingThreadRequest } from "@pwragent/shared/contracts/messaging";
import { ownerTakesMessagingUnbind } from "@pwragent/shared/contracts/messaging-binding-revoke";
import type {
  MessagingThreadBindingSummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { AppNoticeToastNotice } from "../features/notifications/AppNoticeToast";
import type { NavigationRefreshCaller } from "../../../shared/navigation-diagnostic-cause";
import type { DesktopApi } from "./desktop-api";
import { readRendererFederationTarget } from "./federation-window";
import { formatMessagingPlatformName } from "./messaging-platform-branding";
import { useEventCallback } from "./useEventCallback";

type UnbindHandler = (
  thread: NavigationThreadSummary,
  binding: MessagingThreadBindingSummary,
) => Promise<void>;

/**
 * The Unbind request for a binding chip on a row. A peer's row names its
 * owner, which holds the binding. A peer's window sends no target of its
 * own: main routes that window's requests to the peer it fronts.
 */
export function buildUnbindMessagingThreadRequest(
  thread: Pick<NavigationThreadSummary, "id" | "source" | "federation">,
  binding: Pick<MessagingThreadBindingSummary, "bindingId" | "connectionId">,
): UnbindMessagingThreadRequest {
  const target = thread.federation?.ref.target;
  return {
    bindingId: binding.bindingId,
    ...(binding.connectionId === undefined ? {} : { connectionId: binding.connectionId }),
    backend: thread.source,
    threadId: thread.id,
    ...(target && isRemoteFederationTarget(target) ? { federationTarget: target } : {}),
  };
}

/**
 * In a peer's window, whether that peer takes Unbind from this machine; the
 * bindings the window shows are that peer's. Undefined in this instance's own
 * windows, where each row decides by its owner.
 */
export function windowOwnerTakesMessagingUnbind(
  windowTarget: { instanceId: string } | undefined,
  health: Pick<FederationHealthStatus, "peers"> | undefined,
): boolean | undefined {
  if (!windowTarget) return undefined;
  const capabilities = health?.peers.find((peer) => peer.id === windowTarget.instanceId)?.capabilities;
  return ownerTakesMessagingUnbind(capabilities);
}

/** A thrown IPC value's message, without the wrapper Electron adds. */
function unbindFailureMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^'\r\n]+': (?:Error: )?/, "");
}

/**
 * The sidebar's Unbind handler, or undefined in a peer's window whose owner
 * does not take Unbind from here. Every outcome other than a revoke shows a
 * notice, and navigation refreshes either way so the chip follows the
 * owner's bindings.
 */
export function useMessagingBindingUnbind(params: {
  desktopApi: DesktopApi | undefined;
  health: Pick<FederationHealthStatus, "peers"> | undefined;
  showAppNotice: (notice: AppNoticeToastNotice) => void;
  refreshNavigation: ((caller?: NavigationRefreshCaller) => Promise<void>) | undefined;
}): UnbindHandler | undefined {
  const { desktopApi, health, showAppNotice, refreshNavigation } = params;
  const windowOwnerTakes = useMemo(
    () => windowOwnerTakesMessagingUnbind(readRendererFederationTarget(), health),
    [health],
  );
  const unbind = useEventCallback(async (
    thread: NavigationThreadSummary,
    binding: MessagingThreadBindingSummary,
  ): Promise<void> => {
    if (!desktopApi?.unbindMessagingThread) return;
    const platform = formatMessagingPlatformName(binding.platform);
    const id = `messaging-unbind:${binding.bindingId}`;
    try {
      const response = await desktopApi.unbindMessagingThread(buildUnbindMessagingThreadRequest(thread, binding));
      if (!response.revoked) {
        showAppNotice({
          id,
          title: `Already unbound from ${platform}`,
          message: "The machine that holds this conversation had already detached it from the thread.",
        });
      }
    } catch (error) {
      showAppNotice({
        id,
        title: `Couldn't unbind from ${platform}`,
        message: unbindFailureMessage(error),
      });
    }
    await refreshNavigation?.("action/messaging-unbind");
  });
  return desktopApi?.unbindMessagingThread && windowOwnerTakes !== false ? unbind : undefined;
}
