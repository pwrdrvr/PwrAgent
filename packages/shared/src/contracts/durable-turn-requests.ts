import type { StartTurnRequest, StartTurnResponse, ControlActiveTurnResponse } from "./agent";
import type { AppServerThreadMessageOrigin } from "./normalized-app-server";

export class DurableTurnRequestError extends Error {
  constructor(readonly code: string) { super(code); }
}

/** A delegated device occupies only its authenticated issuer's namespace. */
export function durableFederationCallerScope(sourceInstanceId: string, callerScope?: string): string {
  if (callerScope !== undefined && (typeof callerScope !== "string" || !callerScope || callerScope.length > 256)) {
    throw new DurableTurnRequestError("request_invalid");
  }
  return JSON.stringify(["federation", sourceInstanceId, callerScope ?? ""]);
}

export const DURABLE_TURN_REQUEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const FACTORY_ADMISSION_CALLER_SCOPE = "factory-admission-v1";
export const FACTORY_BUILDER_ISOLATION = "local-only-v1" as const;
export type BoundedDurableTurnStart = { before: number; worktreePath: string; repository: string };
export type DurableTurnPayload = Omit<StartTurnRequest, "queueEntryId" | "federationTarget"> & {
  messageOrigin?: AppServerThreadMessageOrigin;
  /** "steer" joins the running turn, or starts one when none runs. */
  delivery?: "new_turn" | "steer";
  /** A bounded start refuses busy threads and never joins their FIFO. */
  boundedStart?: BoundedDurableTurnStart;
  /** Top-level so receivers predating isolation reject the request's shape. */
  factoryBuilderIsolation?: typeof FACTORY_BUILDER_ISOLATION;
};
export type SubmitDurableTurnRequest = {
  clientRequest: { version: 1; id: string; createdAt: number; payloadHash: string };
  request: DurableTurnPayload;
};
export type GetDurableTurnRequest = {
  id: string;
  backend: StartTurnRequest["backend"];
  threadId: string;
};
export type DurableTurnReceipt = {
  /** Owner-verified PWF3 digest, retained alongside the local deduplication hash. */
  nativePayloadHash?: string;
  /** An attachment admission retains its additional read grant across transports. */
  requiresBlobGrant?: true;
  /** Monotonic within one durable file admission, advanced in the same transaction. */
  receiptRevision?: number;
  version: 1;
  id: string;
  payloadHash: string;
  ownerInstanceId: string;
  backend: StartTurnRequest["backend"];
  threadId: string;
  queueEntryId: string;
  state: "accepted" | "dispatching" | "dispatched" | "completed" | "uncertain";
  acceptedAt: number;
  updatedAt: number;
  expiresAt: number;
  result?: StartTurnResponse;
  outcome?: "completed" | "failed" | "cancelled";
};
/** Delegation is namespaced under the authenticated Federation origin. */
export type FederationSubmitDurableTurnRequest = SubmitDurableTurnRequest & { callerScope?: string };
export type FederationGetDurableTurnRequest = GetDurableTurnRequest & { callerScope?: string };

export type DurableSteerPayload = Pick<DurableTurnPayload, "backend" | "threadId" | "input"> & {
  expectedTurnId: string;
};
export type SubmitDurableSteerRequest = {
  clientRequest: SubmitDurableTurnRequest["clientRequest"];
  request: DurableSteerPayload;
};
export type DurableSteerReceipt = Omit<DurableTurnReceipt, "result"> & {
  operation: "steerTurn";
  /** Result of accepting the interjection, not the eventual turn output. */
  result?: ControlActiveTurnResponse;
};
export type FederationSubmitDurableSteerRequest = SubmitDurableSteerRequest & { callerScope?: string };
