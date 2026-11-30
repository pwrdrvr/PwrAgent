import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";

/**
 * A managed review never asks the operator to widen what it may do.
 *
 * Codex reviews pin the approval policy to `never` and keep the reviewed
 * thread's sandbox: a command the sandbox blocks fails back to the model and
 * is not retried outside it. PwrAgent's review children follow the same rule.
 * A request to run a command, change a file, or gain a permission is declined
 * here instead of reaching the parent thread as an approval card, and the
 * reviewer continues with what its sandbox already allows.
 *
 * Questions and MCP elicitations are not escalations, so they still route to
 * the parent thread.
 */
export function managedReviewEscalationDecline(
  request: Pick<AppServerPendingRequestNotification, "method">,
): Record<string, unknown> | undefined {
  switch (request.method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { decision: "decline" };
    case "item/permissions/requestApproval":
      return { permissions: {}, scope: "turn" };
    default:
      return undefined;
  }
}
