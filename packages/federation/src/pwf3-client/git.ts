import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch, Lookup, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { admission, type QueryResult, type ViewerOperations } from "./operations";
import { commandIdentity, prepareCommand } from "./commands";

export type MergeRequest = Extract<Dispatch, { tag: "git.merge" }>;
export type MergeChoice = MergeRequest["typedInput"]["method"];
export type MergeProposal = Extract<QueryResult<"git.preflight">, { proposal: object }>
  & { owner: string; target: MergeRequest["target"] };
export interface GitClient extends ViewerOperations {
  receipt(key: Lookup, signal?: AbortSignal): Promise<Receipt>;
}

/** One owner-bound selection for desktop and mobile. A failed preflight
 * never chooses a different method. A lookup can never issue a merge. */
export function gitOperations(client: GitClient, error: (code: E) => Error) {
  function check(request: MergeRequest, receipt: Receipt) {
    if (receipt.tag !== "git.merge" || receipt.owner !== request.owner || receipt.requestId !== request.requestId
      || receipt.target.url !== request.target.url || receipt.target.gitThread.backend !== request.target.gitThread.backend
      || receipt.target.gitThread.threadId !== request.target.gitThread.threadId
      || request.payloadHash.length !== receipt.payloadHash.length
      || !request.payloadHash.every((byte, i) => byte === receipt.payloadHash[i])) throw error(E.ERR_PROTOCOL_VIOLATION);
    return receipt;
  }

  return {
    async preflight(target: MergeRequest["target"], signal?: AbortSignal): Promise<MergeProposal> {
      const selected = structuredClone(target);
      const result = await client.read({ tag: "git.preflight", selector: { ...selected, proposal: true } }, signal);
      if (!("proposal" in result)) throw error(E.ERR_PROTOCOL_VIOLATION);
      return { ...result, owner: client.peer, target: selected };
    },
    prepare(offer: MergeProposal, method: MergeChoice, rememberMethod?: boolean): MergeRequest {
      if (offer.owner !== client.peer) throw error(E.ERR_SCOPE_DENIED);
      if (!offer.proposal.methods.includes(method)) throw error(E.ERR_CONFLICT);
      return {
        ...admission(client), tag: "git.merge", target: structuredClone(offer.target),
        typedInput: {
          expected: { ...offer.proposal.expected }, method,
          ...(rememberMethod !== undefined && { rememberMethod }),
        },
      };
    },
    async dispatch(input: MergeRequest, signal?: AbortSignal) {
      if (input.owner !== client.peer) throw error(E.ERR_SCOPE_DENIED);
      const request = await prepareCommand(input);
      return check(request, await client.command(request, signal));
    },
    async recover(input: MergeRequest, signal?: AbortSignal) {
      if (input.owner !== client.peer) throw error(E.ERR_SCOPE_DENIED);
      const request = await prepareCommand(input);
      return check(request, await client.receipt(commandIdentity(request), signal));
    },
  };
}
