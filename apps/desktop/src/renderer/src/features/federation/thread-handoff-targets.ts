import type { FederationCapability, FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import {
  buildFederationPeerTargets,
  type FederationPeerTarget,
} from "../chrome/federation-thread-targets";

/**
 * Capabilities a receiver must advertise before main will send it a thread.
 * Mirrors the `assertTarget` check in the federation runtime, so a machine
 * this list offers is one the backend accepts.
 */
const REQUIRED_RECEIVER_CAPABILITIES: readonly FederationCapability[] = [
  "thread_handoff",
  "turn_control",
  "environment_actions",
  "file_push",
];

/** A receiver that starts a fresh thread, on any backend, from a summary. */
const CONTINUATION_CAPABILITY: FederationCapability = "thread_handoff_continuation_v1";

/**
 * Why a peer can or cannot receive a thread right now.
 *
 * `incoming-off` is the receiver's own **Allow file push** preference: the
 * package travels as a pushed file, so a receiver that refuses files refuses
 * the transfer. It is listed separately from `update-required` because the
 * fix is a setting on that machine, not a new build.
 *
 * `needs-update` is a receiver that takes threads but not continuations:
 * every send from this window is one, so it cannot take this thread either.
 */
export type ThreadHandoffTargetAvailability =
  | "available"
  | "offline"
  | "update-required"
  | "needs-update"
  | "incoming-off";

export type ThreadHandoffTarget = FederationPeerTarget<ThreadHandoffTargetAvailability>;

function resolveAvailability(
  peer: FederationHealthStatus["peers"][number],
): ThreadHandoffTargetAvailability {
  // Offline first, as for "New chat on": a disconnected peer's capabilities
  // are stale, so "Update required" would misname a machine that is asleep.
  if (peer.status !== "connected") {
    return "offline";
  }
  if (
    !REQUIRED_RECEIVER_CAPABILITIES.every((capability) =>
      peer.capabilities.includes(capability),
    )
  ) {
    return "update-required";
  }
  if (peer.receiverPermissions?.filePush !== true) return "incoming-off";
  return peer.capabilities.includes(CONTINUATION_CAPABILITY) ? "available" : "needs-update";
}

/**
 * Every peer this window could send a thread to, in the stable label order
 * the "New chat on" targets use. The dialog lists them through
 * `listedFederationPeerTargets`, which drops offline peers; a connected peer
 * that cannot receive stays listed with its reason. Revoked peers are dead
 * entries and are dropped.
 */
export function buildThreadHandoffTargets(
  health: FederationHealthStatus | undefined,
): ThreadHandoffTarget[] {
  return buildFederationPeerTargets(health, resolveAvailability, health?.instanceId);
}

/** The short state an unavailable target row shows beside its label. */
export const THREAD_HANDOFF_TARGET_STATE_LABEL: Partial<
  Record<ThreadHandoffTargetAvailability, string>
> = {
  offline: "Offline",
  "update-required": "Update required",
  "needs-update": "Needs update",
  "incoming-off": "Incoming files off",
};

/** Tooltip text explaining a target row the operator cannot pick. */
export function describeThreadHandoffTargetAvailability(
  target: ThreadHandoffTarget,
): string | undefined {
  switch (target.availability) {
    case "offline":
      return `${target.label} is not connected`;
    case "update-required":
      return `Update PwrAgent on ${target.label} to receive threads`;
    case "needs-update":
      return `Update PwrAgent on ${target.label} to continue threads there.`;
    case "incoming-off":
      return `Turn on Allow file push in Settings › Federation on ${target.label}`;
    default:
      return undefined;
  }
}
