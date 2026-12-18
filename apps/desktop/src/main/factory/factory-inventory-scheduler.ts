import type { FactoryAutopilotMode } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";

/** Serial across projects and ticks. Recheck ownership across asynchronous reads. */
export function startFactoryInventoryScheduler(ports: {
  leaseHeld(): boolean;
  recoverOwner?(): void;
  list(): Promise<FactoryProjectOption[]>;
  mode(key: string): Promise<FactoryAutopilotMode>;
  sync(project: FactoryProjectOption, active: () => boolean): Promise<void>;
  failed(error: unknown): void;
}) {
  let busy = false;
  let stopped = false;
  const active = () => !stopped && ports.leaseHeld();
  async function tick() {
    if (stopped || busy) return;
    busy = true;
    try {
      ports.recoverOwner?.();
      if (!active()) return;
      for (const project of await ports.list()) {
        if (!active()) break;
        if (!project.tracked) continue;
        try {
          const mode = await ports.mode(project.key);
          if ((mode === "observe" || mode === "semi_auto") && active()) await ports.sync(project, active);
        } catch (error) { ports.failed(error); }
      }
    } catch (error) { ports.failed(error); }
    finally { busy = false; }
  }
  const timer = setInterval(() => void tick(), 150_000);
  timer.unref();
  return { tick, stop: () => { stopped = true; clearInterval(timer); } };
}
