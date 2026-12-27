import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { checkoutAction, checkoutOutcome, checkoutQuery, checkoutReply } from "@pwragent/shared/contracts/pwf3-checkouts";
import type { Infer } from "@pwragent/shared/contracts/pwf3-schema";
import { projectReply } from "../app-server/pwf3-reply-drift";
import { omitUndefinedFields } from "./pwf3-desktop-domain-adapter";

type Action = Infer<typeof checkoutAction>;
type Query = Infer<typeof checkoutQuery>;
type Allocation = { authority: string; holder: string; generation: bigint; allocationId: string; expiry: bigint };
type Operation = Query | Action;

// The holder always comes from the authenticated link. The peer can name
// a thread on its own instance, never a different instance or a role.
export function checkoutCommand(owner: string, holder: string, authorityAction: Action) {
  const { resourceId, epoch } = authorityAction;
  if (!epoch) throw new CommandError(E.ERR_INVALID_REQUEST);
  const action = authorityAction.operation === "perform" ? authorityAction.action : undefined;
  if (action && action.resourceId !== resourceId) throw new CommandError(E.ERR_INVALID_REQUEST);
  if (action?.kind === "request") {
    return { tag: "checkout.request", target: { owner }, typedInput: {
      resourceId, holder, units: action.units ?? 1, durationMs: BigInt(action.expectedDurationMs), authorityAction,
    } } as const;
  }
  if (action?.kind === "cancel_request") {
    return { tag: "checkout.cancel", target: { owner }, typedInput: { requestId: action.queueEntryId, authorityAction } } as const;
  }
  const allocation = authorityAction.operation === "lab_execution" ? authorityAction.token : action;
  if (!allocation || !("allocationId" in allocation)
    || ("epoch" in allocation && (allocation.epoch !== epoch || allocation.resourceId !== resourceId))) {
    throw new CommandError(E.ERR_INVALID_REQUEST);
  }
  // No requester-chosen expiry. The authority computes it from its own
  // clock and renewal policy, and returns it through the status projection.
  const target: Allocation = { authority: owner, holder, allocationId: allocation.allocationId, generation: BigInt(allocation.generation), expiry: 0n };
  if (action?.kind === "extend") return { tag: "checkout.extend", target, typedInput: { expiry: 0n, authorityAction } } as const;
  if (action?.kind === "release") return { tag: "checkout.release", target, typedInput: { authorityAction } } as const;
  if (action && (action.kind !== "delegate_execution" || action.authorityEpoch !== epoch)) throw new CommandError(E.ERR_INVALID_REQUEST);
  return { tag: "checkout.delegate", target, typedInput: { delegate: action?.executor.instanceId ?? owner, authorityAction } } as const;
}

export function decodeCheckoutRequest(value: unknown): Operation {
  if (!value || typeof value !== "object" || !("operation" in value)) throw new CommandError(E.ERR_INVALID_REQUEST);
  const request = omitUndefinedFields(value);
  return value.operation === "perform" || value.operation === "lab_execution"
    ? checkoutAction.parse(request, "encode", []).value : checkoutQuery.parse(request, "encode", []).value;
}

export function bindCheckoutAuthority(serve: (viewer: string, request: Operation) => unknown) {
  return {
    async query(viewer: string, request: Query) {
      const { operation } = request;
      const value = await serve(viewer, request);
      const key = operation === "catalog" ? "page" : operation === "read" ? "view" : "status";
      return projectReply("checkout.reply", checkoutReply, { operation, [key]: value }).value;
    },
    async act(viewer: string, request: Action) {
      const authorityOutcome = await serve(viewer, request);
      return projectReply("checkout.outcome", checkoutOutcome, { authorityOutcome }).value;
    },
  };
}
