import type { BoardCheckState } from "./factory-board-checks";
import type { FactoryAutopilotMode } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";

export const INVENTORY_INTERVAL_MS = 150_000;

/** Serial across projects and ticks. Recheck ownership across asynchronous reads. */
export function startFactoryInventoryScheduler(ports: {
  leaseHeld(): boolean;
  recoverOwner?(): void;
  list(): Promise<FactoryProjectOption[]>;
  discoveryFailed?(): void;
  mode(key: string): Promise<FactoryAutopilotMode>;
  beginCheck?(key: string): (state: BoardCheckState, data?: undefined, observedAt?: number) => void;
  sync(project: FactoryProjectOption, active: () => boolean): Promise<void | BoardCheckState | {
    state: BoardCheckState; observedAt: number;
  }>;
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
        const finish = ports.beginCheck?.(project.key);
        try {
          const mode = await ports.mode(project.key);
          const result = (mode === "observe" || mode === "semi_auto") && active()
            ? await ports.sync(project, active) : mode === "off" ? "paused" : "not_checking";
          const state = typeof result === "object" ? result.state : result ?? "unknown";
          finish?.(active() ? state : "not_checking", undefined, typeof result === "object" ? result.observedAt : undefined);
        } catch (error) {
          finish?.("failed");
          ports.failed(error);
        }
      }
    } catch (error) {
      ports.discoveryFailed?.();
      ports.failed(error);
    }
    finally { busy = false; }
  }
  const timer = setInterval(() => void tick(), INVENTORY_INTERVAL_MS);
  timer.unref();
  return { tick, stop: () => { stopped = true; clearInterval(timer); } };
}
