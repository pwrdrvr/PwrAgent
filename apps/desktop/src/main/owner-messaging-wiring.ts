import {
  setFederationMessagingBindingRevoker,
  setFederationMessagingPlatformStatusReader,
} from "./federation/owner-access";
import { setInboundPreviewSink } from "./messaging/inbound-preview-bus";
import type { DesktopMessagingRuntime } from "./messaging/messaging-runtime";
import { revokePeerThreadMessagingBinding } from "./messaging/thread-binding-revoke";
import { getOwnerHostServices } from "./owner-host";

// Kept out of owner-services.ts so callers that only need this wiring, such as
// the messaging-status IPC tests, do not evaluate the whole owner composition
// root.

/**
 * Messaging's owner health, peer Unbind and preview publishers exist before
 * any adapter starts.
 */
export function wireOwnerMessagingServices(
  runtime: Pick<DesktopMessagingRuntime, "getPlatformStatuses" | "requestBindingRevoke">,
): void {
  setFederationMessagingPlatformStatusReader(() => runtime.getPlatformStatuses());
  setFederationMessagingBindingRevoker((request) => revokePeerThreadMessagingBinding(runtime, request));
  setInboundPreviewSink((message) => getOwnerHostServices().renderer.inboundPreview(message));
}

export function disposeOwnerMessagingServices(): void {
  setInboundPreviewSink(undefined);
  setFederationMessagingBindingRevoker(undefined);
  setFederationMessagingPlatformStatusReader(undefined);
}
