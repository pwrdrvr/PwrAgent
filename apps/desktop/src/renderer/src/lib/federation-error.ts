/** Navigation IPC can return the typed failure, or only its message across
 * contextBridge. Match the entire reply so a quoted error stays actionable.
 * Older owners sent a routing ID where current ones quote a display name. */
export function offlinePeerFailure(error: unknown): { label?: string; instanceId?: string; notForwarded?: boolean } | undefined {
  if (typeof error === "object" && error !== null && "code" in error && error.code === "FEDERATION_PEER_UNAVAILABLE") {
    return "instanceId" in error && typeof error.instanceId === "string" ? { instanceId: error.instanceId } : {};
  }
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/^Error invoking remote method '[^'\r\n]+': /, "")
    .replace(/^(?:Error|FederationPeerUnavailableError): /, "")
    .replace(/^handler_failed: /, "")
    .replace(/^(?:Error|FederationPeerUnavailableError): /, "");
  // The gateway rejects before forwarding. RPC adds the code to the message.
  if (message === "target_unavailable: Target federation peer is not connected."
    || message === "Target federation peer is not connected.") return { notForwarded: true };
  if (message === "Federation peer is not connected.") return {};
  const match = /^Federation peer (?:“([^\r\n]+)”|(\S+)) (?:is not connected|disconnected)\.$/.exec(message);
  if (!match) return undefined;
  return match[1] ? { label: match[1] } : { instanceId: match[2] };
}
