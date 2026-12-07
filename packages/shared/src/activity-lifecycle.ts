import type {
  AppServerThreadActivityDetail,
  AppServerItemTimes,
  AppServerThreadActivityStatus,
} from "./contracts/normalized-app-server";

const statusPriority = { completed: 1, cancelled: 2, in_progress: 3, failed: 4 };

/** A replay item can produce zero or several display details. Fold its lifecycle once. */
export class ActivityGroupLifecycle {
  private status?: AppServerThreadActivityStatus;
  private startedAtMs?: number;
  private latestCompletion?: number;
  private running = false;

  include(status: AppServerThreadActivityStatus | undefined, times: AppServerItemTimes): void {
    if (status && (!this.status || statusPriority[status] > statusPriority[this.status])) {
      this.status = status;
    }
    if (status === "in_progress") this.running = true;
    if (times.startedAtMs !== undefined && (this.startedAtMs === undefined || times.startedAtMs < this.startedAtMs)) {
      this.startedAtMs = times.startedAtMs;
    }
    if (times.completedAtMs !== undefined && (this.latestCompletion === undefined || times.completedAtMs > this.latestCompletion)) {
      this.latestCompletion = times.completedAtMs;
    }
  }

  summary() {
    return {
      status: this.status,
      startedAtMs: this.startedAtMs,
      completedAtMs: this.running ? undefined : this.latestCompletion,
    };
  }
}

export function summarizeActivityLifecycle(details: readonly AppServerThreadActivityDetail[]) {
  const group = new ActivityGroupLifecycle();
  for (const detail of details) group.include(detail.status, detail);
  return group.summary();
}
