import { MESSAGING_ACKNOWLEDGMENT_REQUIRED_MESSAGE } from "@pwragent/shared/contracts/settings";

export function requireMessagingSafetyAcknowledgment(acknowledgedAt: unknown): void {
  if (typeof acknowledgedAt !== "string" || !acknowledgedAt.trim()) {
    throw new Error(MESSAGING_ACKNOWLEDGMENT_REQUIRED_MESSAGE);
  }
}
