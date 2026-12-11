import { setFederationMessagingPlatformStatusReader } from "./federation/federation-runtime";
import { setInboundPreviewSink } from "./messaging/inbound-preview-bus";
import type { DesktopMessagingRuntime } from "./messaging/messaging-runtime";
import { getOwnerHostServices } from "./owner-host";

// Kept out of owner-services.ts so callers that only need this wiring, such as
// the messaging-status IPC tests, do not evaluate the whole owner composition
// root.

/** Messaging's owner health and preview publishers exist before any adapter starts. */
export function wireOwnerMessagingServices(runtime: Pick<DesktopMessagingRuntime, "getPlatformStatuses">): void {
  setFederationMessagingPlatformStatusReader(() => runtime.getPlatformStatuses());
  setInboundPreviewSink((message) => getOwnerHostServices().renderer.inboundPreview(message));
}

export function disposeOwnerMessagingServices(): void {
  setInboundPreviewSink(undefined);
  setFederationMessagingPlatformStatusReader(undefined);
}
