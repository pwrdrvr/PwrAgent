import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import type { ConnectFactoryBoardRow as Row } from "@pwragent/shared/contracts/pwf3-registry";
import type { PhoneComputer, PhoneReach } from "./phone-voice-call";
import { phoneReadScope, phoneReads } from "./phone-reads";

type Missing = "offline" | "denied" | "update" | "unavailable";
export type PhoneBoard = { status: Missing } | {
  status: "ok";
  rows: readonly Row[];
  total: number;
  /** A peer can disappear or lose permission while a different one answers. */
  current(): boolean;
};

const readMask = 3;
const maxPhoneComputers = 32; // The gateway and one page of dashboard owners.
const priority: Record<Row["state"], number> = {
  needs_you: 0, failed: 1, not_checking: 2, held: 3, paused: 4, unknown: 5, working: 6, queued: 7, quiet: 8, recent: 9,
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
    ...(row.todoId && row.thread && !row.partial ? { inboxKey: operatorTodoItemKey(row.todoId) } : {}),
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
    const selected: PhoneComputer[] = [];
    let omitted = false;
    for (const [owner, label] of known) {
      if (id && id !== (owner ?? local)) continue;
      if (selected.length === maxPhoneComputers) { omitted = true; break; }
      selected.push({ owner, label });
    }
    try {
      const answers = await phoneReads(selected, active.signal, async ({ owner }, signal): Promise<PhoneBoard> => {
        // Previously seen names explain gaps, never authorize a new read.
        // A caller-supplied ID cannot discover an unlisted computer either.
        if (!visible.has(owner)) return { status: "unavailable" };
        const access = reach.access(owner);
        if (!available(access)) return { status: access === "offline" ? "offline" : "denied" };
        return reach.factory!(owner, signal);
      });
      if (active.signal.aborted || !available(reach.access(undefined))) throw new Error("The phone connection changed. Ask again.");
      const matches: ReturnType<typeof item>[] = [];
      const computers = selected.map(({ owner, label }, index) => {
        const result = answers[index];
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
          if (this.seen.size > maxPhoneComputers) this.seen.delete(this.seen.keys().next().value!);
        }
        // A filter cannot recover the missing part of a page. Incomplete
        // coverage rules out Quiet, but a verified Inbox link still opens.
        const truncated = result.total > result.rows.length;
        const gaps = new Set(result.rows.filter(row => row.partial).map(row => row.projectKey));
        const partial = truncated || gaps.size > 0;
        const counts: Partial<Record<Row["state"], number>> = {};
        for (const evidence of result.rows) {
          if (project && !evidence.project?.toLowerCase().includes(project)) continue;
          const row: Row = evidence.state === "quiet" && (truncated || gaps.has(evidence.projectKey)) ? {
            ...evidence, partial: true, state: "unknown", detail: "Factory coverage is incomplete.",
          } : evidence;
          if (row.kind !== "project") counts[row.state] = (counts[row.state] ?? 0) + 1;
          matches.push(item(row, instanceId, computer));
        }
        return { instanceId, computer, status, partial, counts };
      });
      matches.sort((a, b) => priority[a.state] - priority[b.state] || (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
      // Reachable peers alone give us no evidence of the full fleet on a cold call.
      const visibleAnswersComplete = computers.length > 0 && !omitted && computers.every(row => row.status === "ok" && !row.partial);
      return {
        scope: id ? "Only the requested computer." : phoneReadScope,
        complete: !!id && visibleAnswersComplete, visibleAnswersComplete,
        computers, omitted, items: matches.slice(0, limit), more: Math.max(0, matches.length - limit),
      };
    } finally {
      if (this.active === active) this.active = undefined;
    }
  }
}
