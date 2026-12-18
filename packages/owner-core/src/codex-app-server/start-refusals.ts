import type { JsonRpcId, JsonRpcObserverDiagnostics, JsonRpcObserverEvent } from "@pwrdrvr/agent-transport";
import { ModelStartRefused } from "../ordered-model-dispatch";

type Pending = { threadId: string; id?: JsonRpcId; refused?: boolean; activity?: boolean };

/** Match the raw App Server rejection to this exact request. agent-transport
 * exposes only text in its rejected promise. No assistant or error text can
 * supply the missing protocol evidence. */
export class CodexStartRefusals {
  private readonly outgoing = new WeakMap<JsonRpcObserverDiagnostics, Pending>();
  private readonly byId = new Map<JsonRpcId, Pending>();
  private readonly byThread = new Map<string, Pending>();

  observe({ direction, envelope, diagnostics }: JsonRpcObserverEvent) {
    const { id, method, error } = envelope;
    if (direction === "outbound") {
      const pending = diagnostics && this.outgoing.get(diagnostics);
      if (pending && id != null && method === "turn/start") {
        pending.id = id;
        this.byId.set(id, pending);
      }
    } else if (id != null && !method) {
      const pending = this.byId.get(id);
      if (pending) {
        pending.refused = !("result" in envelope) && error?.code === -32001
          && error.message === "Server overloaded; retry later." && !("data" in error);
      }
    } else if (method && this.byThread.size) {
      const params = envelope.params as { threadId?: string; thread_id?: string } | undefined;
      const threadId = params?.threadId ?? params?.thread_id;
      const pending = threadId && this.byThread.get(threadId);
      if (pending) pending.activity = true;
    }
  }

  async submit(threadId: string, diagnostics: JsonRpcObserverDiagnostics | undefined,
    request: (tag: JsonRpcObserverDiagnostics) => Promise<unknown>) {
    const tag = { ...diagnostics };
    const pending: Pending = { threadId };
    const existing = this.byThread.get(threadId);
    if (existing) existing.activity = pending.activity = true;
    this.outgoing.set(tag, pending);
    this.byThread.set(threadId, pending);
    try {
      return await request(tag);
    } catch (error) {
      if (pending.refused && !pending.activity && error instanceof Error
        && error.message === "json-rpc error (-32001): Server overloaded; retry later.") {
        throw new ModelStartRefused("overloaded");
      }
      throw error;
    } finally {
      if (pending.id !== undefined) this.byId.delete(pending.id);
      if (this.byThread.get(threadId) === pending) this.byThread.delete(threadId);
    }
  }
}
