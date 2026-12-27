import type { AppServerBackendWake } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";

type Update = Record<string, unknown>;
export type ScheduleSnapshot = {
  wakes: AppServerBackendWake[];
  summary?: NavigationThreadSummary["scheduledReturn"];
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
export function antigravityScheduleLabel(update: Update): string | undefined {
  if (update.name !== "schedule") return undefined;
  const { seconds, cron } = scheduleInput(update);
  if (cron) return "Scheduled recurring check-in";
  if (!seconds) return "Scheduled check-in";
  const duration = seconds % 60 === 0 ? `${seconds / 60} min` : `${seconds} sec`;
  return `Scheduled check-in · ${duration}`;
}

/** One live ACP session. A prompt may settle before the matching tool update. */
export class AntigravitySchedules {
  private readonly calls = new Map<string, AppServerBackendWake>();
  private readonly finished = new Set<string>();
  private phase: "active" | "arming" | "waiting" = "active";

  constructor(private readonly publish: (snapshot: ScheduleSnapshot) => void) {}

  get pending(): boolean {
    return this.calls.size > 0;
  }

  observe(kind: string | undefined, update: Update, now: number): void {
    if (kind === "usage_update" && this.phase === "arming") {
      // agy sends the assistant's status message before this model-step boundary.
      this.phase = "waiting";
      this.emit();
      return;
    }
    if (kind === "agent_thought_chunk" || (kind === "agent_message_chunk" && this.phase === "waiting")) {
      this.resume();
      return;
    }
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const id = update.toolCallId;
    if (typeof id !== "string" || !id) return;
    const previous = this.calls.get(id);
    const terminal = update.status === "completed" || update.status === "failed" || update.status === "cancelled";
    if (terminal) {
      // Sparse completions can precede the rich start. Bound the reorder window.
      this.rememberFinished(id);
      if (this.calls.delete(id)) {
        this.phase = "active";
        this.emit();
      }
      return;
    }
    if (!previous && update.name !== "schedule") {
      if (kind === "tool_call") this.resume();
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
    this.calls.set(id, wake);
    if (!previous && !wake.recurring) this.phase = "arming";
    this.emit();
  }

  resume(): void {
    const waiting = this.phase === "waiting";
    this.phase = "active";
    if (waiting) this.emit();
  }

  cancel(): void {
    if (!this.pending) return;
    for (const id of this.calls.keys()) this.rememberFinished(id);
    this.calls.clear();
    this.phase = "active";
    this.emit();
  }

  private rememberFinished(id: string): void {
    this.finished.add(id);
    if (this.finished.size > 128) this.finished.delete(this.finished.values().next().value!);
  }

  private emit(): void {
    const wakes = [...this.calls.values()].sort((a, b) =>
      Number(a.recurring) - Number(b.recurring) || (a.nextFireAt ?? Infinity) - (b.nextFireAt ?? Infinity));
    const first = wakes[0];
    this.publish({
      wakes,
      ...(first ? { summary: {
        ...(first.nextFireAt !== undefined ? { at: first.nextFireAt } : {}),
        recurring: first.recurring,
        waiting: this.phase === "waiting" && !first.recurring,
      } } : {}),
    });
  }
}
