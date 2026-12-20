import type { RendererBatch } from "@pwragent/shared/renderer-metrics";

type Session = {
  response?: { replay: { entries: readonly unknown[] } };
  optimisticEntries: readonly unknown[];
  retainedLiveEntryCount: number;
};
type Bridge = {
  subscribe(callback: (enabled: boolean) => void): () => void;
  send(batch: RendererBatch): Promise<boolean>;
};

export let transcriptRecording = false;
let commit: ((start: number) => void) | undefined;

export function transcriptCommit(start: number): void {
  commit?.(start);
}

// Sample at most four entries per session. Count UTF-16 JSON bytes, excluding
// object headers and shared references. No strings cross the preload bridge.
export function retainedSize(sessions: Iterable<Session>) {
  let transcripts = 0;
  let items = 0;
  let bytes = 0;
  for (const session of sessions) {
    const entries = session.response?.replay.entries ?? session.optimisticEntries;
    const count = (session.response?.replay.entries.length ?? 0)
      + session.optimisticEntries.length + session.retainedLiveEntryCount;
    if (!session.response && !count) continue;
    transcripts++;
    items += count;
    const samples = Math.min(4, entries.length);
    for (let i = 0; i < samples; i++) {
      const index = Math.floor(i * entries.length / samples);
      bytes += 2 * (JSON.stringify(entries[index])?.length ?? 0) * count / samples;
    }
  }
  return { transcripts, items, retained_bytes: Math.round(bytes) };
}

export function collectTranscriptMetrics(sessions: () => Iterable<Session>,
  subscribe: (notify: () => void) => () => void) {
  const bridge = (window as Window & { __pwragentMetrics?: Bridge }).__pwragentMetrics;
  if (!bridge) return;
  let stop: (() => void) | undefined;
  const unsubscribe = bridge.subscribe(enabled => {
    stop?.();
    if (!enabled) return;
    transcriptRecording = true;
    const empty = () => ({ commits: 0, commit_ms: 0, paints: 0, paint_ms: 0, long_tasks: 0, long_task_ms: 0 });
    let batch = empty();
    let timer: number | undefined;
    let frame: number | undefined;
    const schedule = () => {
      if (timer !== undefined) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        const snapshot = batch;
        batch = empty();
        void bridge.send({ ...snapshot, ...retainedSize(sessions()) }).catch(() => {});
      }, 2000);
    };
    const detach = subscribe(schedule);
    schedule();
    commit = start => {
      batch.commits++;
      batch.commit_ms += performance.now() - start;
      schedule();
      if (frame !== undefined || document.hidden) return;
      // A single callback per dirty frame estimates time to the next paint opportunity.
      frame = requestAnimationFrame(() => {
        frame = undefined;
        batch.paints++;
        batch.paint_ms += performance.now() - start;
        schedule();
      });
    };
    let observer: PerformanceObserver | undefined;
    if (globalThis.PerformanceObserver?.supportedEntryTypes?.includes("longtask")) {
      observer = new PerformanceObserver(list => {
        for (const task of list.getEntries()) {
          batch.long_tasks++;
          batch.long_task_ms += task.duration;
        }
        schedule();
      });
      observer.observe({ type: "longtask" });
    }
    stop = () => {
      transcriptRecording = false;
      commit = undefined;
      detach();
      observer?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.clearTimeout(timer);
      stop = undefined;
    };
  });
  return () => {
    unsubscribe();
    stop?.();
  };
}
