export type Operation = "sqlite.begin" | "sqlite.commit" | "sqlite.rollback" | "sqlite.checkpoint"
  | "sqlite.write" | "event_loop.stall";
export type Outcome = "ok" | "busy" | "error";

export interface AppRecorder {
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
