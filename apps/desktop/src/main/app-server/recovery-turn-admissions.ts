import { randomUUID } from "node:crypto";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";

type Owner = { backend: AppServerBackendKind; threadId: string };
type Target = { model?: string | null };
const prefix = "factory-recovery:";

export function assertRecoveryTarget(expected: string | undefined, target: Target) {
  if (!expected || expected !== target.model || ("routedApiKeyId" in target && target.routedApiKeyId !== undefined)) {
    throw new Error("Recovery model or account changed during routing.");
  }
}

// Only immediate submissions may carry these capabilities. Never serialize a
// callback with the queue entry, or replay an expired entry after restart.
export class RecoveryTurnAdmissions {
  private readonly pending = new Map<string, Owner & { model: string; admit(): Promise<void> }>();

  async submit<T>(owner: Owner & { model?: string }, admit: () => Promise<void>, submit: (id: string) => Promise<T>) {
    const id = prefix + randomUUID();
    if (!owner.model) throw new Error("Missing recovery model.");
    this.pending.set(id, { backend: owner.backend, threadId: owner.threadId, model: owner.model, admit });
    try {
      return await submit(id);
    } finally {
      this.pending.delete(id);
    }
  }

  take(entry: Owner & { id?: string }, target: Target) {
    if (!entry.id?.startsWith(prefix)) return;
    const pending = this.pending.get(entry.id);
    this.pending.delete(entry.id);
    if (!pending || entry.backend !== pending.backend || entry.threadId !== pending.threadId) {
      throw new Error("Recovery admission lost or already consumed.");
    }
    assertRecoveryTarget(pending.model, target);
    return pending.admit();
  }
}
