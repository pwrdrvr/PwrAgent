import type { ScriptData } from "@pwragent/shared/scripts";

type Entry = { started: number; result: Promise<unknown> };

// One owner, scoped to the executing Agent and project. The pinned adapter obtains the repository
// from a fresh PR read and checks the current head before requesting history.
// Reruns keep the same run ID but replace the job list. Cache only
// immutable job logs and the recent baseline listing.
export class CiReadCache {
  private readonly entries = new Map<string, Entry>();
  private readonly classifiers = new Map<string, Promise<void>>();

  constructor(private readonly now = Date.now) {}

  // The classifier updates one bounded list in its private script cursor.
  // Serialize that read-modify-commit, outside the worker pool. Each follower
  // still runs its own pin with live grants, fresh prompt and spend receipt.
  async classify<T>(scope: string, signal: AbortSignal, execute: () => Promise<T>): Promise<T> {
    const prior = this.classifiers.get(scope);
    const next = Promise.withResolvers<void>();
    this.classifiers.set(scope, next.promise);
    try {
      await prior;
      signal.throwIfAborted();
      return await execute();
    } finally {
      if (this.classifiers.get(scope) === next.promise) this.classifiers.delete(scope);
      next.resolve();
    }
  }

  reader(name: string, args: ScriptData, scope = "") {
    if (!args.repository || (name !== "read_ci_job_log"
      && !(name === "list_ci_runs" && args.branch && !args.headSha))) return;
    const key = JSON.stringify([scope, name, args]);
    return (load: () => Promise<unknown>) => {
      const now = this.now();
      const existing = this.entries.get(key);
      const fresh = ({ started }: Entry) => now >= started && now - started < 300_000;
      if (existing && fresh(existing)) return existing.result;
      for (const [id, value] of this.entries) if (!fresh(value)) this.entries.delete(id);
      if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
      const entry = { started: now, result: load() };
      this.entries.set(key, entry);
      const remove = () => {
        if (this.entries.get(key) === entry) this.entries.delete(key);
      };
      void entry.result.then(value => {
        if (Buffer.byteLength(JSON.stringify(value) ?? "") > 128_000) remove();
      }, remove);
      return entry.result;
    };
  }
}
