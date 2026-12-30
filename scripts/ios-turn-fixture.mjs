import { tuple } from "../packages/federation/relay/viewer";

// A lookup reports the original command, even when the reply to dispatch was
// lost. Never fill in the target or digest from a subsequent lookup.
export function turnReceipt(dispatch, owner, state, id = dispatch.get(3)) {
  if (dispatch?.get(1) !== "turn.start") throw new Error("Missing turn dispatch");
  const outcome = state === "failed" || state === "cancelled" ? state : undefined;
  // A failed release keeps its queue entry id, but its delivery is uncertain.
  const entry = state === "queued" || state === "unsettled" ? "entry-" + id : undefined;
  const status = outcome ? "completed" : state === "queued" ? "accepted" : state === "unsettled" ? "uncertain" : state;
  const result = status === "dispatched" ? tuple("turn-" + id) : undefined;
  return tuple(id, owner, dispatch.get(5), status, 1, 2, 3, entry, result, outcome,
    dispatch.get(1), dispatch.get(6), tuple(1n, 0n));
}
