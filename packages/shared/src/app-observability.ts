import type { RendererBatch } from "./renderer-metrics";

export type Refresh = "threads.list" | "projects.list" | "navigation.page" | "owner.navigation"
  | "federation.navigation" | "git.status" | "forge.status" | "pull_requests.refresh"
  | "renderer.navigation" | "ipc.navigation";
export type Operation = Refresh | "federation.request" | "sqlite.begin" | "sqlite.commit" | "sqlite.rollback" | "sqlite.checkpoint"
  | "sqlite.callback" | "sqlite.write" | "sqlite.write.implicit" | "event_loop.stall";
export type Outcome = "ok" | "busy" | "error";
export type QueueMode = "window" | "local" | "scoped" | "mounted" | "full" | "thread" | "complete" | "fallback" | "split" | "error";

/** Content-free host classification for GitHub polling OTLP signals. */
export type GithubHostKind = "github.com" | "github_enterprise";
export type GithubPollingOperation =
  | "pr_poll"
  | "branch_lookup"
  | "commit_lookup"
  | "repository_names"
  | "terminal_details"
  | "status_contexts";
export type GithubPollingOutcome = "ok" | "partial" | "deferred" | "no_token" | "error";
export type GithubPollingFailureKind = "unreachable" | "rate_limited" | "server_error" | "non_retryable";
export type GithubSlowModeFailureKind = Exclude<GithubPollingFailureKind, "non_retryable">;

/**
 * Strictly content-free telemetry emitted by the GitHub GraphQL polling client.
 * Never carries repository names, PR numbers, titles, branch names, hostnames,
 * or raw error messages.
 */
export type GithubPollingTelemetryEvent =
  | {
      kind: "poll";
      hostKind: GithubHostKind;
      operation: GithubPollingOperation;
      outcome: GithubPollingOutcome;
      failureKind?: GithubPollingFailureKind;
      attempts?: number;
      retryable?: boolean;
      reconnectBypass?: boolean;
    }
  | {
      kind: "slow_mode";
      hostKind: GithubHostKind;
      transition: "entered" | "extended" | "exited";
      failureKind: GithubSlowModeFailureKind;
      waitMs?: number;
      durationMs?: number;
      consecutiveFailures?: number;
      failedCycles?: number;
      activeHosts: number;
    };

export interface AppRecorder {
  operatorQueue?(owner: string | undefined, operation: "refresh" | "list" | "listPending", mode: QueueMode, scopes: number): void;
  recordGithubPolling?(event: GithubPollingTelemetryEvent): void;
  /** Exact JSON size of a navigation snapshot, shared across its delivery layers. */
  readonly navigationBytes: WeakMap<object, number>;
  renderer(window: number, batch?: RendererBatch): void;
  refresh<T>(name: Refresh, trigger: string | undefined, load: () => Promise<T>, sentAt?: number): Promise<T>;
  recordOperation(name: Operation, elapsedMs: number, result: Outcome): void;
}

// One active exporter per owner process. Storage never imports the host.
export let recorder: AppRecorder | undefined;
// An iterator can outlive a recording, even when the same exporter restarts.
// A generation fences completion without keeping the exporter alive.
export let recordingGeneration = 0;
export function installRecorder(next: AppRecorder): () => void {
  recordingGeneration++;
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
  onRecordingChange?.(Boolean(recorder));
}

let onRecordingChange: ((active: boolean) => void) | undefined;
export function setRecordingListener(listener?: (active: boolean) => void): void {
  onRecordingChange = listener;
}
