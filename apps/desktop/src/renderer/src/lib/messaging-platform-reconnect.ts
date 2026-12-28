import type {
  MessagingPlatformStatus,
  MessagingReconnectingDegradationReason,
} from "@pwragent/shared/contracts/messaging";

/**
 * Why a platform that failed to connect will be tried again without the
 * operator, or undefined when it stays down until they change something.
 */
export function plannedReconnect(
  status: Pick<MessagingPlatformStatus, "degradationReasons" | "health">,
): MessagingReconnectingDegradationReason | undefined {
  if (status.health !== "errored") return undefined;
  return status.degradationReasons?.find((reason) => reason.kind === "reconnecting");
}
