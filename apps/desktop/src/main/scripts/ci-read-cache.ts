import { createHash } from "node:crypto";
import type { ScriptData } from "@pwragent/shared/scripts";

type Entry = { started: number; result: Promise<unknown> };

// Only the stock classifier supplies this merge inside the existing finish
// transaction. Its guest prepends one fresh row to a possibly stale snapshot.
// Independent misses must not drop each other's verdicts or grow the list.
export function mergeCiVerdict(key: string, value: string, prior: string | undefined): string {
  if (key !== "recent" || !prior) return value;
  const [fresh] = JSON.parse(value) as { key: string }[];
  const rows = JSON.parse(prior) as { key: string }[];
  if (!fresh || !Array.isArray(rows)) throw Error("Invalid CI verdict cursor");
  return JSON.stringify([fresh, ...rows.filter(row => row.key !== fresh.key)].slice(0, 24));
}

// One owner, scoped to the executing Agent and project. The pinned adapter obtains the repository
// from a fresh PR read and checks the current head before requesting history.
// Reruns keep the same run ID but replace the job list. Cache only
// immutable job logs and the recent baseline listing.
export class CiReadCache {
  private readonly entries = new Map<string, Entry>();
  private readonly classifiers = new Map<string, Promise<void>>();

  constructor(private readonly now = Date.now) {}

  // Queue matching inputs outside the worker pool. This digest only gates
  // concurrency. The pinned guest still checks its own complete cache key,
  // including the rendered prompt and live Decisions availability.
  async classify<T>(project: string, signal: AbortSignal, execute: () => Promise<T>, input: ScriptData): Promise<T> {
    const evidence = input.evidence as ScriptData | undefined;
    const current = evidence?.current as ScriptData | undefined;
    const scope = createHash("sha256").update(JSON.stringify([
      project, evidence?.repository, evidence?.branch, current?.signatures, evidence?.baseline, input.template, input.selector,
    ])).digest("hex");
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
