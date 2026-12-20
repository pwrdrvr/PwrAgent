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
  notifyRecorderChange();
  return () => {
    if (recorder !== next) return;
    recorder = undefined;
    notifyRecorderChange();
  };
}

// The owner of each hook keeps it alive. Do not retain closed storage handles
// for the lifetime of the process or require a timer to prune them.
type Hook = () => void;
const hooks = new Set<WeakRef<Hook>>();
const cleanup = new FinalizationRegistry<WeakRef<Hook>>(ref => { hooks.delete(ref); });

export function watchRecorder(hook: Hook): void {
  const ref = new WeakRef(hook);
  hooks.add(ref);
  cleanup.register(hook, ref);
}

function notifyRecorderChange(): void {
  for (const ref of hooks) ref.deref()?.();
}
