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

// Read lengths only. Serializing a single entry can walk megabytes of tool
// output or attachments on the UI thread. Never copy text into the batch.
function sampleBytes(entry: unknown): number {
  if (typeof entry === "string") return 2 * (entry.length + 2);
  if (!entry || typeof entry !== "object") return 0;
  const { text, summary } = entry as { text?: unknown; summary?: unknown };
  return 2 * (32 + (typeof text === "string" ? text.length : 0)
    + (typeof summary === "string" ? summary.length : 0));
}

export function retainedSize(sessions: Iterable<Session>) {
  let transcripts = 0;
  let items = 0;
  let bytes = 0;
  for (const session of sessions) {
    const replay = session.response?.replay.entries;
    const entries = replay?.length ? replay : session.optimisticEntries;
    const count = (replay?.length ?? 0)
      + session.optimisticEntries.length + session.retainedLiveEntryCount;
    if (!session.response && !count) continue;
    transcripts++;
    items += count;
    if (!entries.length) bytes += count * 64;
    const samples = Math.min(4, entries.length);
    for (let i = 0; i < samples; i++) {
      const index = Math.floor(i * entries.length / samples);
      bytes += sampleBytes(entries[index]) * count / samples;
    }
  }
  return { transcripts, items, retained_bytes: Math.round(bytes) };
}

export function collectTranscriptMetrics(cache: {
  watchRetained(listener: (key: string, session?: Session) => void): () => void;
}) {
  const bridge = (window as Window & { __pwragentMetrics?: Bridge }).__pwragentMetrics;
  if (!bridge) return;
  let stop: (() => void) | undefined;
  // Keep one send slot across recording changes. Only the current generation
  // can schedule a follow-up, even if the old IPC settles after reactivation.
  let sending = false;
  let resume: (() => void) | undefined;
  const settled = () => {
    sending = false;
    const next = resume;
    resume = undefined;
    next?.();
  };
  const unsubscribe = bridge.subscribe(enabled => {
    stop?.();
    if (!enabled) return;
    transcriptRecording = true;
    const empty = () => ({ commits: 0, commit_ms: 0, paints: 0, paint_ms: 0, long_tasks: 0, long_task_ms: 0 });
    let batch = empty();
    let timer: number | undefined;
    let frame: number | undefined;
    let active = true;
    const dirty = new Map<string, Session>();
    const sizes = new Map<string, ReturnType<typeof retainedSize>>();
    const totals = { transcripts: 0, items: 0, retained_bytes: 0 };
    const forget = (key: string) => {
      const old = sizes.get(key);
      if (!old) return;
      totals.transcripts -= old.transcripts;
      totals.items -= old.items;
      totals.retained_bytes -= old.retained_bytes;
      sizes.delete(key);
    };
    const schedule = () => {
      if (!active || timer !== undefined) return;
      if (sending) {
        resume = schedule;
        return;
      }
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!active) return;
        for (const [key, session] of dirty) {
          forget(key);
          const size = retainedSize([session]);
          sizes.set(key, size);
          totals.transcripts += size.transcripts;
          totals.items += size.items;
          totals.retained_bytes += size.retained_bytes;
        }
        dirty.clear();
        const snapshot = batch;
        batch = empty();
        sending = true;
        void bridge.send({ ...snapshot, ...totals }).then(settled, settled);
      }, 2000);
    };
    const detach = cache.watchRetained((key, session) => {
      if (session) dirty.set(key, session);
      else {
        dirty.delete(key);
        forget(key);
      }
      schedule();
    });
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
      active = false;
      resume = undefined;
      transcriptRecording = false;
      commit = undefined;
      detach();
      dirty.clear();
      sizes.clear();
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
