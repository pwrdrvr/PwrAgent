import type { ScriptData } from "@pwragent/shared/scripts";

type Entry = { until: number; result: Promise<unknown> };

// One owner, all its worktrees. The pinned adapter obtains the repository
// from a fresh PR read and checks the current head before requesting history.
// Reruns keep the same run ID but replace the job list. Cache only
// immutable job logs and the recent baseline listing.
export class CiReadCache {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly now = Date.now) {}

  reader(name: string, args: ScriptData) {
    if (!args.repository || (name !== "read_ci_job_log"
      && !(name === "list_ci_runs" && args.branch && !args.headSha))) return;
    const key = JSON.stringify([name, args]);
    return (load: () => Promise<unknown>) => {
      const now = this.now();
      const existing = this.entries.get(key);
      if (existing && existing.until > now) return existing.result;
      for (const [id, value] of this.entries) if (value.until <= now) this.entries.delete(id);
      if (this.entries.size >= 128) this.entries.delete(this.entries.keys().next().value!);
      const entry = { until: now + 300_000, result: load() };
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
