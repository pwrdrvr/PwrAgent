import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import type { ConnectFactoryBoardRow as Row } from "@pwragent/shared/contracts/pwf3-registry";
import type { PhoneComputer, PhoneReach } from "./phone-voice-call";

type Missing = "offline" | "denied" | "update" | "unavailable";
export type PhoneBoard = { status: Missing } | {
  status: "ok";
  rows: readonly Row[];
  total: number;
  /** A peer can disappear or lose permission while a different one answers. */
  current(): boolean;
};

type Source = PhoneComputer & { result?: PhoneBoard };
const maxComputers = 32; // One gateway plus the dashboard owner limit.
const readMask = 3;
const priority: Record<Row["state"], number> = {
  needs_you: 0, failed: 1, not_checking: 2, held: 3, paused: 4, unknown: 5, working: 6, quiet: 7, recent: 8,
};
const text = (value: unknown, max: number) => typeof value === "string" && !!value.trim() && value.length <= max;
const available = (access: number | "offline") => access !== "offline" && (access & readMask) === readMask;

function query(args: Record<string, unknown>) {
  if (Object.keys(args).some(key => !["instanceId", "project", "limit"].includes(key))
    || args.instanceId !== undefined && !text(args.instanceId, 128)
    || args.project !== undefined && !text(args.project, 100)
    || args.limit !== undefined && !(typeof args.limit === "number" && Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 12)) {
    throw new Error("Choose a computer by ID, a project by name, or a limit from 1 to 12.");
  }
  return { id: (args.instanceId as string | undefined)?.trim(), project: (args.project as string | undefined)?.trim().toLowerCase(),
    limit: typeof args.limit === "number" ? args.limit : 8 };
}

/** Never interpolate owner text into the instructions or turn it into a command.
 * A to-do key still has to resolve and pass the ordinary Inbox checks. */
function item(row: Row, instanceId: string | undefined, computer: string) {
  return {
    instanceId, computer, project: row.project, projectKey: row.projectKey,
    kind: row.kind, state: row.state, title: row.title, detail: row.detail,
    checkedAgoMs: row.checkedAgoMs, retryAtMs: row.until, updatedAtMs: row.updatedAt,
    partial: row.partial, backend: row.thread?.backend, threadId: row.thread?.threadId,
    ...(row.todoId && row.thread ? { inboxKey: operatorTodoItemKey(row.todoId) } : {}),
    latestStep: row.steps?.at(-1),
  };
}

export class PhoneFactory {
  private active?: AbortController;
  // Only this call's previously readable labels. No saved results, no new
  // discovery of a disconnected computer through the desktop Agent's rights.
  private readonly seen = new Map<string, string>();

  cancel() {
    this.active?.abort();
    this.seen.clear();
  }

  async read(reach: PhoneReach, args: Record<string, unknown>) {
    const { id, project, limit } = query(args);
    if (!reach.factory || !available(reach.access(undefined))) throw new Error("Factory is unavailable on this phone.");
    this.active?.abort();
    const active = this.active = new AbortController();
    const local = reach.local();
    const visible = new Map(reach.computers().map(({ owner, label }) => [owner, label]));
    const known = new Map(visible);
    if (!id) {
      for (const [owner, label] of this.seen) if (!known.has(owner)) known.set(owner, label);
    } else if (!known.has(id === local ? undefined : id)) {
      // No guessing or substitution if a specific owner isn't reachable.
      known.set(id, this.seen.get(id) ?? "Requested computer");
    }
    const selected: Source[] = [];
    let omitted = false;
    for (const [owner, label] of known) {
      if (id && id !== (owner ?? local)) continue;
      if (selected.length === maxComputers) { omitted = true; break; }
      selected.push({ owner, label });
    }
    // One request per owner with one shared deadline. A slow or unreachable
    // peer may cost this read its own results, never the other owners' rows.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 4_000);
    const signal = AbortSignal.any([deadline.signal, active.signal]);
    let next = 0;
    const worker = async () => {
      while (next < selected.length && !signal.aborted) {
        const source = selected[next++]!;
        // Previously seen names explain gaps, never authorize a new read.
        // A caller-supplied ID cannot discover an unlisted computer either.
        if (!visible.has(source.owner)) continue;
        const access = reach.access(source.owner);
        if (!available(access)) {
          source.result = { status: access === "offline" ? "offline" : "denied" };
          continue;
        }
        try { source.result = await reach.factory!(source.owner, signal); }
        catch { source.result = { status: "unavailable" }; }
      }
    };
    try {
      const interrupted = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      await Promise.race([
        Promise.all(Array.from({ length: Math.min(4, selected.length) }, worker)),
        interrupted,
      ]);
      if (active.signal.aborted || !available(reach.access(undefined))) throw new Error("The phone connection changed. Ask again.");
      const matches: ReturnType<typeof item>[] = [];
      const computers = selected.map(({ owner, label, result }) => {
        if (!visible.has(owner)) return { instanceId: owner, computer: label,
          status: owner && this.seen.has(owner) ? "offline" as const : "unavailable" as const };
        const access = reach.access(owner);
        const status = access === "offline" ? "offline" : !available(access) ? "denied" : result?.status ?? "unavailable";
        if (status === "denied") {
          if (owner) this.seen.delete(owner);
          return { status };
        }
        const instanceId = owner ?? local;
        const computer = label;
        if (result?.status !== "ok" || status !== "ok") return { instanceId, computer, status };
        if (!result.current()) return { instanceId, computer, status: "unavailable" as const };
        if (owner) {
          this.seen.set(owner, label);
          if (this.seen.size > maxComputers) this.seen.delete(this.seen.keys().next().value!);
        }
        const partial = result.total > result.rows.length || result.rows.some(row => row.partial);
        const counts: Partial<Record<Row["state"], number>> = {};
        for (const row of result.rows) {
          if (project && !row.project?.toLowerCase().includes(project)) continue;
          if (row.kind !== "project") counts[row.state] = (counts[row.state] ?? 0) + 1;
          matches.push(item(row, instanceId, computer));
        }
        return { instanceId, computer, status, partial, counts };
      });
      matches.sort((a, b) => priority[a.state] - priority[b.state] || (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
      return {
        scope: id ? "Only the requested computer." : "Only computers visible to this phone. Other computers may be offline or not shared.",
        complete: computers.length > 0 && !omitted && computers.every(row => row.status === "ok" && !row.partial),
        computers, omitted, items: matches.slice(0, limit), more: Math.max(0, matches.length - limit),
      };
    } finally {
      clearTimeout(timer);
      if (this.active === active) this.active = undefined;
    }
  }
}
