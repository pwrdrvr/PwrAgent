export type Refresh = "threads.list" | "projects.list" | "navigation.page" | "owner.navigation"
  | "federation.navigation" | "git.status" | "forge.status" | "pull_requests.refresh"
  | "renderer.navigation" | "ipc.navigation";
export type Operation = Refresh | "sqlite.begin" | "sqlite.commit" | "sqlite.rollback" | "sqlite.checkpoint"
  | "sqlite.write" | "event_loop.stall";
export type Outcome = "ok" | "busy" | "error";

export interface AppRecorder {
  refresh<T>(name: Refresh, trigger: string | undefined, load: () => Promise<T>, sentAt?: number): Promise<T>;
  recordOperation(name: Operation, elapsedMs: number, result: Outcome): void;
}

// One active exporter per owner process. Storage never imports the host.
export let recorder: AppRecorder | undefined;
export function installRecorder(next: AppRecorder): () => void {
  recorder = next;
  return () => {
    if (recorder === next) recorder = undefined;
  };
}
