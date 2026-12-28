import type { AppServerBackendWake } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";

type Update = Record<string, unknown>;
/** Live owner view. Only detail readers materialize the sorted wake list. */
export type ScheduleView = {
  readonly wakes: AppServerBackendWake[];
  readonly summary?: NavigationThreadSummary["scheduledReturn"];
};

function scheduleInput(update: Update) {
  const value = update.rawInput ?? update.args;
  const input = value && typeof value === "object" ? value as Update : {};
  const seconds = input.DurationSeconds;
  return {
    seconds: typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined,
    cron: typeof input.CronExpression === "string" ? input.CronExpression.trim() : undefined,
    prompt: typeof input.Prompt === "string" ? input.Prompt : undefined,
  };
}

/** History can describe the interval, but replay receipt time is never a new deadline. */
export function antigravityScheduleLabel(update: Update, previous?: { name?: string; label?: string }): string | undefined {
  if ((update.name ?? previous?.name) !== "schedule") return undefined;
  const { seconds, cron } = scheduleInput(update);
  if (cron) return "Scheduled recurring check-in";
  if (!seconds) return previous?.name === "schedule" && previous.label ? previous.label : "Scheduled check-in";
  const duration = seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} sec`;
  return `Scheduled check-in · ${duration}`;
}

function compareWakes(a: AppServerBackendWake, b: AppServerBackendWake): number {
  return Number(a.recurring) - Number(b.recurring)
    || (a.nextFireAt ?? Infinity) - (b.nextFireAt ?? Infinity) || 0;
}

/** One live ACP session. A prompt may settle before the matching tool update. */
export class AntigravitySchedules {
  private readonly calls = new Map<string, AppServerBackendWake>();
  // Indexed min-heap keeps summary updates logarithmic even when calls
  // complete in deadline order. The map preserves tie order for detail.
  private readonly heap: AppServerBackendWake[] = [];
  private readonly positions = new Map<string, number>();
  private ordered?: AppServerBackendWake[];
  private current: ScheduleView["summary"];
  private readonly promptCalls = new Set<string>();
  private readonly finished = new Set<string>();
  /** Other tools this prompt started and has not finished. */
  private readonly running = new Set<string>();
  private phase: "active" | "arming" | "waiting" = "active";

  constructor(private readonly publish: (view: ScheduleView, navigationChanged: boolean) => void) {}

  get summary(): ScheduleView["summary"] {
    return this.current;
  }

  get wakes(): AppServerBackendWake[] {
    return this.ordered ??= [...this.calls.values()].sort(compareWakes);
  }

  get pending(): boolean {
    return this.calls.size > 0;
  }

  observe(kind: string | undefined, update: Update, now: number): void {
    if (kind === "usage_update") {
      // agy ends each model step with this. After its words or a new timer,
      // and with no other tool running, only a timer continues the turn.
      if (this.phase !== "arming" || this.running.size) return;
      this.phase = "waiting";
      this.emit();
      return;
    }
    if (kind === "agent_thought_chunk") {
      this.resume();
      return;
    }
    if (kind === "agent_message_chunk") {
      this.resume();
      const next = this.heap[0];
      if (next && !next.recurring) this.phase = "arming";
      return;
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const id = update.toolCallId;
    if (typeof id !== "string" || !id) return;
    const previous = this.calls.get(id);
    const terminal = update.status === "completed" || update.status === "failed" || update.status === "cancelled";
    if (terminal) {
      // Sparse completions can precede the rich start. Bound the reorder window.
      this.promptCalls.delete(id);
      this.running.delete(id);
      if (this.finish(id)) this.emit();
      return;
    }
    if (!previous && update.name !== "schedule") {
      if (kind === "tool_call" && !this.finished.has(id)) {
        this.running.add(id);
        this.resume();
      }
      return;
    }
    if (this.finished.has(id)) return;
    const input = scheduleInput(update);
    const createdAt = previous?.createdAt ?? now;
    const schedule = input.cron ?? previous?.schedule ?? "";
    const at = input.seconds ? createdAt + input.seconds * 1000 : previous?.nextFireAt;
    const wake: AppServerBackendWake = {
      id, createdAt, origin: "antigravity_schedule", schedule, recurring: Boolean(schedule),
      prompt: input.prompt ?? previous?.prompt ?? "",
      ...(!schedule && at !== undefined && at <= 8.64e15 ? { nextFireAt: at } : {}),
    };
    if (previous && previous.nextFireAt === wake.nextFireAt && previous.prompt === wake.prompt
      && previous.schedule === wake.schedule) return;
    if (!previous) this.promptCalls.add(id);
    this.calls.set(id, wake);
    this.place(this.positions.get(id) ?? this.heap.length, wake);
    this.ordered = undefined;
    if (!previous && !wake.recurring) this.phase = "arming";
    this.emit();
  }

  beginPrompt(): void {
    this.promptCalls.clear();
    this.running.clear();
    this.resume();
  }

  // A cancelled prompt cannot retire timers carried across from earlier turns.
  cancelPrompt(): void {
    if (!this.promptCalls.size) return;
    for (const id of this.promptCalls) this.finish(id);
    this.promptCalls.clear();
    this.emit();
  }

  private finish(id: string): boolean {
    this.rememberFinished(id);
    if (!this.calls.delete(id)) return false;
    const index = this.positions.get(id)!;
    this.positions.delete(id);
    const last = this.heap.pop()!;
    if (index < this.heap.length) this.place(index, last);
    this.ordered = undefined;
    this.phase = "active";
    return true;
  }

  resume(): void {
    const waiting = this.phase === "waiting";
    this.phase = "active";
    if (waiting) this.emit();
  }

  cancel(): void {
    this.running.clear();
    if (!this.pending) return;
    for (const id of this.calls.keys()) this.rememberFinished(id);
    this.promptCalls.clear();
    this.calls.clear();
    this.positions.clear();
    this.heap.length = 0;
    this.ordered = undefined;
    this.phase = "active";
    this.emit();
  }

  private rememberFinished(id: string): void {
    this.finished.add(id);
    if (this.finished.size > 128) this.finished.delete(this.finished.values().next().value!);
  }

  private place(index: number, wake: AppServerBackendWake): void {
    const set = (at: number, item: AppServerBackendWake) => {
      this.heap[at] = item;
      this.positions.set(item.id, at);
    };
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (compareWakes(this.heap[parent]!, wake) <= 0) break;
      set(index, this.heap[parent]!);
      index = parent;
    }
    while (index * 2 + 1 < this.heap.length) {
      let child = index * 2 + 1;
      const right = this.heap[child + 1];
      if (right && compareWakes(right, this.heap[child]!) < 0) child++;
      if (compareWakes(wake, this.heap[child]!) <= 0) break;
      set(index, this.heap[child]!);
      index = child;
    }
    set(index, wake);
  }

  private emit(): void {
    const first = this.heap[0];
    const previous = this.current;
    const waiting = this.phase === "waiting" && !first?.recurring;
    if (!first) this.current = undefined;
    else if (previous?.at !== first.nextFireAt || previous?.recurring !== first.recurring
      || previous?.waiting !== waiting) {
      this.current = {
        ...(first.nextFireAt !== undefined ? { at: first.nextFireAt } : {}),
        recurring: first.recurring, waiting,
      };
    }
    this.publish(this, previous !== this.current);
  }
}
