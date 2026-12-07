import type { AgentEvent } from "./contracts/agent";
import type { AppServerNotification, AppServerThreadPlanStep } from "./contracts/normalized-app-server";

type Steps = AppServerThreadPlanStep[];
type Update = Extract<AppServerNotification, { method: "turn/plan/updated" }>;
type Splice = { index: number; remove: 0 | 1 };
type Revision = { base?: symbol; splice?: Splice; token: symbol };
const maxBaselineBytes = 4 * 1024 * 1024;
const maxBaselineEntries = 32;
const revisions = new WeakMap<Steps, Revision>();

/** Only the producer of both immutable snapshots can vouch for the splice between them. */
export function markPlanSteps(steps: Steps, previous?: Steps, splice?: Splice): void {
  revisions.set(steps, { token: Symbol(), base: previous && revisions.get(previous)?.token, splice });
}

export type PlanStreamFrame = AgentEvent & {
  planRevision?: number;
  planSplice?: Splice & { base: number };
};

type Baseline = { revision: number; steps: Steps; size: number };
// Estimate retained row bytes without encoding the full list on single-row changes.
function weight(step: AppServerThreadPlanStep): number {
  return 32 + step.step.length * 2;
}

function listWeight(steps: Steps): number {
  return steps.reduce((sum, step) => sum + weight(step), 0);
}

function streamKey(event: AgentEvent, update: Update): string {
  return JSON.stringify([event.federationTarget?.scope === "remote" ? event.federationTarget.instanceId : null,
    event.backend, update.params.threadId, update.params.turnId]);
}

function withSteps(event: AgentEvent, update: Update, steps: Steps): AgentEvent {
  return { ...event, notification: { ...update, params: { ...update.params, plan: { ...update.params.plan, steps } } } };
}

/** One ordered recipient. Its first event, a replaced list or a skipped revision sends a full snapshot. */
export class PlanStepStream {
  private readonly baselines = new Map<string, Baseline>();
  private sequence = 0;
  private bytes = 0;

  private forget(key: string): void {
    const previous = this.baselines.get(key);
    if (previous) {
      this.bytes -= previous.size;
      this.baselines.delete(key);
    }
  }

  private retain(key: string, steps: Steps, revision: number, size: number): void {
    this.forget(key);
    if (size > maxBaselineBytes) return;
    while (this.baselines.size >= maxBaselineEntries || this.bytes + size > maxBaselineBytes) {
      const oldest = this.baselines.keys().next().value!;
      this.forget(oldest);
    }
    this.baselines.set(key, { revision, steps, size });
    this.bytes += size;
  }

  encode(event: AgentEvent): PlanStreamFrame {
    if (event.notification.method !== "turn/plan/updated") return event;
    const update = event.notification as Update;
    const steps = update.params.plan?.steps;
    const change = revisions.get(steps);
    const key = streamKey(event, update);
    if (!change) {
      this.forget(key);
      return event;
    }
    const last = this.baselines.get(key);
    const revision = ++this.sequence;
    const splice = change.splice;
    if (last && splice && change.base && change.base === revisions.get(last.steps)?.token) {
      const insertCount = steps.length - last.steps.length + splice.remove;
      const items = steps.slice(splice.index, splice.index + insertCount);
      const size = last.size - (splice.remove ? weight(last.steps[splice.index]!) : 0)
        + (items.length ? weight(items[0]!) : 0);
      this.retain(key, steps, revision, size);
      return { ...withSteps(event, update, items), planRevision: revision, planSplice: { ...splice, base: last.revision } };
    }
    this.retain(key, steps, revision, listWeight(steps));
    return { ...event, planRevision: revision };
  }

  /** An absent result requires a new stream baseline. Never apply an edit to an unknown revision. */
  decode(frame: PlanStreamFrame): AgentEvent | undefined {
    if (frame.planRevision === undefined && frame.planSplice === undefined) {
      if (frame.notification.method === "turn/plan/updated") this.forget(streamKey(frame, frame.notification as Update));
      return frame;
    }
    const { planRevision, planSplice, ...event } = frame;
    if (typeof planRevision !== "number" || !Number.isSafeInteger(planRevision) || planRevision < 1
      || event.notification.method !== "turn/plan/updated") return undefined;
    const update = event.notification as Update;
    const items = update.params.plan?.steps;
    if (!Array.isArray(items) || (planSplice && items.length > 1)
      || !items.every((row) => row && typeof row.step === "string"
        && (row.status === "pending" || row.status === "in_progress" || row.status === "completed"))) return undefined;
    const key = streamKey(event, update);
    const last = this.baselines.get(key);
    if (last && planRevision <= last.revision) return undefined;
    if (planSplice === undefined) {
      markPlanSteps(items);
      this.retain(key, items, planRevision, listWeight(items));
      return event;
    }
    if (!planSplice || typeof planSplice !== "object") return undefined;
    const { index, remove, base } = planSplice;
    if (!last || last.revision !== base || !Number.isSafeInteger(index)
      || index < 0 || (remove !== 0 && remove !== 1) || index + remove > last.steps.length) return undefined;
    const steps = last.steps.toSpliced(index, remove, ...items);
    markPlanSteps(steps, last.steps, { index, remove });
    this.retain(key, steps, planRevision, last.size - (remove ? weight(last.steps[index]!) : 0)
      + (items.length ? weight(items[0]!) : 0));
    return withSteps(event, update, steps);
  }
}
