import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { admission, type QueryResult, type ViewerOperations } from "./operations";

export type Terminal = QueryResult<"pty.list">["items"][number];
type Scope = Pick<Terminal, "sessionId" | "lease">;
type Attached = Scope & { streamId: number };
type Size = Pick<Terminal, "columns" | "rows">;
type Screen = QueryResult<"pty.snapshot">;

export function terminalOperations(client: ViewerOperations, error: (code: E) => Error) {
  const check = (value: Screen, id: string, lease?: string) => {
    if (value.session.sessionId !== id || lease !== undefined && value.session.lease !== lease
      || value.session.outputSeq > Number.MAX_SAFE_INTEGER) throw error(E.ERR_PROTOCOL_VIOLATION);
    return value;
  };
  return {
    async list(this: void, thread: ThreadKey, signal?: AbortSignal) {
      const result = await client.read({ tag: "pty.list", selector: { thread } }, signal);
      if (result.nextCursor) throw error(E.ERR_ITEM_TOO_LARGE);
      if (result.items.some(item => item.thread?.threadId !== thread.threadId || item.thread.backend !== thread.backend)) {
        throw error(E.ERR_PROTOCOL_VIOLATION);
      }
      return result.items;
    },
    async open(typedInput: Size & { thread: ThreadKey; streamId: number; resumeSessionId?: string }, signal?: AbortSignal) {
      const reply = await client.command({
        ...admission(client), tag: "pty.open", target: { owner: client.peer }, typedInput,
      }, signal);
      if (reply.tag !== "pty.open" || reply.outcome !== "completed" || !reply.result) {
        throw new Error(`Terminal open was not confirmed (${reply.state}, ${reply.outcome ?? "pending"}).`);
      }
      const { thread } = reply.result;
      if (thread && (thread.backend !== typedInput.thread.backend || thread.threadId !== typedInput.thread.threadId)) {
        throw error(E.ERR_PROTOCOL_VIOLATION);
      }
      return reply.result;
    },
    async snapshot({ sessionId, lease }: Scope, signal?: AbortSignal) {
      return check(await client.read({ tag: "pty.snapshot", selector: { sessionId, lease, lastOutputSeq: 0n } }, signal), sessionId, lease);
    },
    // The owner verifies the viewer and replaces the old lease. Never enumerate the fleet to reattach.
    async reattach(sessionId: string, streamId: number, signal?: AbortSignal) {
      const reply = await client.command({
        ...admission(client), tag: "pty.reattach", target: { sessionId }, typedInput: { streamId, lastOutputSeq: 0n },
      }, signal);
      if (reply.tag !== "pty.reattach" || reply.outcome !== "completed" || !reply.result) {
        throw new Error("Terminal reattachment was not confirmed.");
      }
      return check(reply.result, sessionId);
    },
    async detach({ sessionId, lease, streamId }: Attached, signal?: AbortSignal) {
      const result = await client.command({
        ...admission(client), tag: "pty.detach", target: { sessionId }, typedInput: { lease, streamId },
      }, signal);
      if (result.tag !== "pty.detach" || result.outcome !== "completed") throw new Error("Terminal detach was not confirmed.");
    },
    async close(this: void, { sessionId, lease }: Scope, retainHistory?: boolean, signal?: AbortSignal) {
      const result = await client.command({
        ...admission(client), tag: "pty.close", target: { sessionId },
        typedInput: { lease, ...(retainHistory !== undefined && { retainHistory }) },
      }, signal);
      if (result.tag !== "pty.close" || result.outcome !== "completed") throw new Error("Terminal close was not confirmed.");
    },
  };
}
