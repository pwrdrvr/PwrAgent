import type { Receipt } from "@pwragent/shared/contracts/pwf3-registry";

/**
 * The owner may have run the command, but this viewer has no final answer.
 * Callers must say so instead of reporting a failure: a retry could repeat
 * finished work.
 */
export function isOutcomeUnknown(error: unknown): boolean {
  return error instanceof Error && "uncertain" in error && error.uncertain === true;
}

/** Only an outcome of failed or cancelled proves that nothing was created. */
export function unconfirmedCreation(message: string, receipt: Pick<Receipt, "outcome">): Error {
  const uncertain = receipt.outcome !== "failed" && receipt.outcome !== "cancelled";
  return Object.assign(new Error(message), { uncertain, retryable: false });
}
