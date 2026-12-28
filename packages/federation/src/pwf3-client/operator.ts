import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch, InboxCall, InboxWireItem, Lookup, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { commandIdentity, prepareCommand } from "./commands";

export type InboxAnswer = Omit<Extract<InboxCall, { tag: "decide" }>, "tag" | "requestId">;
export type DecisionAttempt = {
  id: string; at: number;
  /** Reuse a receipt only on the same route and protocol. No answer text. */
  binding?: string;
  checking?: boolean;
};
export type ViewerInboxCall = Exclude<InboxCall, { tag: "decide" }>
  | { tag: "decide"; attempt: DecisionAttempt; item: InboxWireItem; answer: InboxAnswer };

export function bindDecision(attempt: DecisionAttempt, origin: string, remote: string | undefined, native: boolean) {
  const binding = JSON.stringify([origin, remote, native]);
  if (attempt.binding && attempt.binding !== binding) return false;
  attempt.binding = binding;
  return true;
}

export type OperatorDecision = Extract<Dispatch, { tag: "operator.respond" }>;
type Client = {
  peer: string;
  command(request: OperatorDecision): Promise<Receipt>;
  receipt(request: Lookup): Promise<Receipt>;
};

/** A submission and every subsequent check share an identity and a digest.
 * A check never needs the request to still be in the owner's live inbox. */
export async function decideOperator(client: Client, attempt: DecisionAttempt, item: InboxWireItem, answer: InboxAnswer,
  error: (code: E) => Error) {
  if (item.key !== answer.key || item.kind === "todo" || item.kind === "dependency") throw error(E.ERR_INVALID_REQUEST);
  const owner = client.peer;
  const request = await prepareCommand<OperatorDecision>({
    tag: "operator.respond", owner, requestId: attempt.id, createdAtMs: BigInt(attempt.at), payloadHash: new Uint8Array(32),
    target: {
      owner, operatorAction: "decide", thread: { backend: item.backend, threadId: item.threadId },
      itemKind: item.kind === "question" ? "question" : "request",
    },
    typedInput: { kind: "decide", value: answer },
  });
  const checking = attempt.checking;
  attempt.checking = true;
  let receipt: Receipt;
  try {
    receipt = checking ? await client.receipt(commandIdentity(request)) : await client.command(request);
  } catch (cause) {
    // Only an explicit pre-admission refusal can let a new tap submit.
    if (!checking && cause instanceof Error && "uncertain" in cause && cause.uncertain === false) attempt.checking = false;
    throw cause;
  }
  if (receipt.tag !== "operator.respond" || receipt.owner !== owner || receipt.requestId !== request.requestId
    || receipt.target.operatorAction !== "decide" || receipt.target.owner !== owner
    || receipt.target.thread.backend !== item.backend || receipt.target.thread.threadId !== item.threadId
    || receipt.target.itemKind !== (item.kind === "question" ? "question" : "request")
    || request.payloadHash.length !== receipt.payloadHash.length
    || !request.payloadHash.every((byte, i) => byte === receipt.payloadHash[i])) throw error(E.ERR_PROTOCOL_VIOLATION);
  if (receipt.state !== "completed") throw error(E.ERR_DEADLINE_EXCEEDED);
  if (receipt.result?.kind !== "decide") {
    if (receipt.outcome === "failed") attempt.checking = false;
    throw error(receipt.outcome === "failed" ? E.ERR_SCOPE_DENIED : E.ERR_PROTOCOL_VIOLATION);
  }
  const value = receipt.result.value;
  if ("refused" in value) {
    if (receipt.outcome !== "failed") throw error(E.ERR_PROTOCOL_VIOLATION);
    attempt.checking = false;
    throw error(value.refused === "changed" ? E.ERR_CONFLICT : value.refused === "gone" ? E.ERR_RESOURCE_NOT_FOUND
      : value.refused === "denied" ? E.ERR_SCOPE_DENIED : E.ERR_INVALID_REQUEST);
  }
  if (receipt.outcome !== "completed") throw error(E.ERR_PROTOCOL_VIOLATION);
  return value;
}
