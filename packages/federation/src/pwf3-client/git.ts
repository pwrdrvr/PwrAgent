import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch, Receipt, ReplayCursor, ReviewPage, ThreadKey, ViewerWorkspace } from "@pwragent/shared/contracts/pwf3-registry";
import { admission, type QueryResult, type ReceiptClient } from "./operations";
import { commandIdentity, prepareCommand } from "./commands";

export type MergeRequest = Extract<Dispatch, { tag: "git.merge" }>;
export type MergeLookup = Pick<MergeRequest, "tag" | "owner" | "requestId" | "target" | "payloadHash">;
export type MergeChoice = MergeRequest["typedInput"]["method"];
export type MergeProposal = Extract<QueryResult<"git.preflight">, { proposal: object }>
  & { owner: string; target: MergeRequest["target"] };
export type GitInterest = (scope: { thread: ThreadKey; owner: string; selected: true }, snapshot: ReplayCursor,
  signal: AbortSignal, listener: { ready(): void; changed(): void; reset(error: unknown): void }) => void;
export interface GitClient extends ReceiptClient {
  watchGit?: GitInterest;
}

/** One owner-bound selection for desktop and mobile. A failed preflight
 * never chooses a different method. A lookup can never issue a merge. */
export function gitOperations(client: GitClient, error: (code: E) => Error, watchGit = client.watchGit) {
  async function status(thread: ThreadKey, signal?: AbortSignal) {
    const result = await client.read({ tag: "git.workingState", selector: { thread, selected: true } }, signal);
    if (!("workspace" in result)) throw error(E.ERR_PROTOCOL_VIOLATION);
    return result;
  }
  function check(request: MergeLookup, receipt: Receipt) {
    if (receipt.tag !== "git.merge" || receipt.owner !== request.owner || receipt.requestId !== request.requestId
      || receipt.target.url !== request.target.url || receipt.target.gitThread.backend !== request.target.gitThread.backend
      || receipt.target.gitThread.threadId !== request.target.gitThread.threadId
      || request.payloadHash.length !== receipt.payloadHash.length
      || !request.payloadHash.every((byte, i) => byte === receipt.payloadHash[i])) throw error(E.ERR_PROTOCOL_VIOLATION);
    return receipt;
  }

  return {
    status,
    async review(input: ReviewPage, signal?: AbortSignal) {
      const selector = structuredClone(input);
      const { target, section, cursor } = selector;
      if (target.owner !== client.peer) throw error(E.ERR_SCOPE_DENIED);
      const result = await client.read({ tag: "git.review", selector }, signal);
      const { target: actual, next } = result;
      if (actual.owner !== target.owner || actual.url !== target.url || actual.thread.backend !== target.thread.backend
        || actual.thread.threadId !== target.thread.threadId || actual.head !== target.head || !actual.base || target.base && actual.base !== target.base
        || actual.sourceBranch !== target.sourceBranch || actual.targetBranch !== target.targetBranch || result.section !== section
        || section === "diff" && (result.rows.length !== 1
          || next && next.start !== (cursor?.start ?? 0) + result.rows[0]!.text.length)
        || next && (next.page !== (cursor?.page ?? 1) + 1 || (section === "discussion") !== !!next.after
          || next.after && cursor?.after === next.after || (section === "diff") !== !!next.start
          || (section === "diff") !== !!next.snapshot || next.start && next.start <= (cursor?.start ?? 0)
          || cursor?.snapshot && cursor.snapshot !== next.snapshot)) throw error(E.ERR_PROTOCOL_VIOLATION);
      return result;
    },
    async diff(thread: ThreadKey, workspace: ViewerWorkspace, signal?: AbortSignal) {
      const revision = workspace.revision.slice();
      const result = await client.read({ tag: "git.diff", selector: { thread, selected: true, revision } }, signal);
      if (!("patch" in result) || result.revision.length !== revision.length
        || !result.revision.every((byte, i) => byte === revision[i])) throw error(E.ERR_PROTOCOL_VIOLATION);
      return result;
    },
    watch(thread: ThreadKey, signal: AbortSignal, listener: {
      apply(view: ViewerWorkspace): void;
      invalidated?(): void;
      failed(reason: unknown): void;
    }) {
      if (!watchGit) throw error(E.ERR_PROFILE_UNSUPPORTED);
      return followWorkspace(client.peer, structuredClone(thread), signal, status, watchGit, listener);
    },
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
    async identity(input: MergeRequest): Promise<MergeLookup> {
      if (input.owner !== client.peer || input.callerScope !== undefined) throw error(E.ERR_SCOPE_DENIED);
      const { tag, owner, requestId, target, payloadHash } = await prepareCommand(input);
      return { tag, owner, requestId, target, payloadHash };
    },
    async lookup(input: MergeLookup, signal?: AbortSignal) {
      const key = structuredClone(input);
      if (key.owner !== client.peer || key.tag !== "git.merge") throw error(E.ERR_SCOPE_DENIED);
      const { tag, owner, requestId, target } = key;
      return check(key, await client.receipt({ tag, owner, requestId, target }, signal));
    },
    async recover(input: MergeRequest, signal?: AbortSignal) {
      if (input.owner !== client.peer) throw error(E.ERR_SCOPE_DENIED);
      const request = await prepareCommand(input);
      return check(request, await client.receipt(commandIdentity(request), signal));
    },
  };
}

/** A workspace has one outstanding read and a dirty bit. The first result
 * waits for the subscription ACK. Changes replayed during SUB_OPEN or during
 * a read suppress that result and request one new snapshot. */
function followWorkspace(owner: string, thread: ThreadKey, lifetime: AbortSignal,
  read: (thread: ThreadKey, signal: AbortSignal) => Promise<{ workspace: ViewerWorkspace; snapshot: ReplayCursor }>,
  subscribe: GitInterest, listener: { apply(view: ViewerWorkspace): void; invalidated?(): void; failed(reason: unknown): void }) {
  lifetime.throwIfAborted();
  let binding = new AbortController();
  let ready = false;
  let dirty = false;
  let working = false;
  let repaired = false;
  let initial: ViewerWorkspace | undefined;
  const active = () => !lifetime.aborted && !binding.signal.aborted;

  function failed(reason: unknown) {
    if (!active()) return;
    binding.abort();
    const code = typeof reason === "object" && reason !== null && "code" in reason ? reason.code : reason;
    if (!repaired && (code === E.ERR_CURSOR_EXPIRED || code === E.ERR_RESOURCE_NOT_FOUND && initial)) {
      repaired = true;
      initial = undefined;
      binding = new AbortController();
      ready = working = dirty = false;
      listener.invalidated?.();
      if (active()) load();
    } else listener.failed(reason);
  }
  function finish(view: ViewerWorkspace) {
    initial = undefined;
    if (dirty) load();
    else {
      repaired = false;
      listener.apply(view);
    }
  }
  function refresh() {
    if (!active() || dirty) return;
    dirty = true;
    listener.invalidated?.();
    if (ready && !working) queueMicrotask(() => { if (dirty && active() && ready && !working) load(); });
  }
  function load() {
    const signal = AbortSignal.any([binding.signal, lifetime]);
    dirty = false;
    working = true;
    void read(thread, signal).then(({ workspace, snapshot }) => {
      if (signal.aborted) return;
      working = false;
      if (ready) return finish(workspace);
      initial = workspace;
      subscribe({ owner, thread, selected: true }, snapshot, signal, {
        ready() {
          if (!signal.aborted && initial) {
            ready = true;
            finish(initial);
          }
        },
        changed() { if (!signal.aborted) refresh(); },
        reset(reason) { if (!signal.aborted) failed(reason); },
      });
    }).catch(reason => { if (!signal.aborted) failed(reason); });
  }
  load();
  return { refresh, close() { binding.abort(); } };
}
