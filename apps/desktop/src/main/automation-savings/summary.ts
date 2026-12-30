import { startStudy, evaluateStudies, studyWindow } from "@pwragent/owner-core/dreaming-study";
import { Worker } from "node:worker_threads";
import { automationSavings, savingsWindowStart } from "@pwragent/owner-core/automation-savings-ledger";
import { savingsRequest, type AutomationSavingsSummary, type DreamingResult, type SavingsRequest } from "@pwragent/shared/automation-savings";
import { resolveMainEntryPath } from "../runtime-resources";
import { automationSavingsStorage } from "../storage/desktop-automation-savings";

type Days = SavingsRequest["days"];
type Report = {
  from: number;
  version: string;
  pending: boolean;
  result: Promise<AutomationSavingsSummary[]>;
};
const reports = new WeakMap<object, Map<Days, Report>>();

async function calculate<T>(workerData: object) {
  const worker = new Worker(resolveMainEntryPath("automation-savings-worker.js", __dirname), {
    workerData,
  });
  const response = Promise.withResolvers<T>();
  const timeout = setTimeout(() => response.reject(new Error("Savings query timed out")), 15_000);
  try {
    worker.once("message", response.resolve);
    worker.once("error", response.reject);
    worker.once("exit", () => response.reject(new Error("Savings worker exited before replying")));
    return await response.promise;
  } finally {
    clearTimeout(timeout);
    await worker.terminate();
  }
}

type Ledger = ReturnType<typeof automationSavingsStorage>;
type Study = ReturnType<Ledger["studies"]>[number];
type Evidence = import("@pwragent/owner-core/dreaming-proposals").DreamingObservation[];
type Sample = Pick<DreamingResult, "preview" | "evaluations"> & { study?: Study; evidence?: Evidence; studyRows?: Evidence; sampled?: boolean };
type Adoption = ReturnType<Ledger["builderAdoption"]>;
type Scan = { projectFor?: (backend: string, threadId: string) => string | undefined; started: boolean; preview: boolean; adoption?: Adoption; result: Promise<Sample> };
const scans = new WeakMap<object, Scan>();

// One active worker per profile. Readers can join the next scan until it
// starts. Later readers need a fresh snapshot, including intervening writes.
// An adoption must read the preceding adoption's committed baseline.
export async function readDreaming(store: Ledger, preview = false, adoption?: Adoption,
  inspect?: (rows: Evidence) => void,
  projectFor?: (backend: string, threadId: string) => string | undefined) {
  const { key, dbPath } = store.scanSource();
  const tail = scans.get(key);
  let scan: Scan;
  if (tail && !tail.started && tail.projectFor === projectFor && tail.adoption?.id === adoption?.id) {
    scan = tail;
    scan.preview ||= preview;
  } else {
    const start = async (): Promise<Sample> => {
      scan.started = true;
      const studies = store.studies();
      const track = studies.some(item => item.id === adoption?.id) ? undefined : adoption;
      if (!scan.preview && !track && studies.every(item => item.final)) {
        return { evaluations: studies.flatMap(item => item.final ?? []) };
      }
      const now = Date.now();
      const sample = await calculate<Sample>({
        dbPath, now, dreaming: { studies, preview: scan.preview, adoption: track, controls: store.toolControls() },
      });
      const rows = sample.studyRows;
      if (rows) {
        // Partition once, before computing any denominator. An unresolved
        // thread is neither profile-only evidence nor a different project.
        const buckets = new Map<string | null, Evidence>();
        const projects = new Map<string, string | undefined>();
        let partial = !!sample.sampled;
        for (const row of rows) {
          if (row.source === "coverage") continue;
          let key = row.projectKey ?? null;
          if (key === null && row.backend && row.threadId) {
            const identity = JSON.stringify([row.backend, row.threadId]);
            if (!projects.has(identity) && projects.size < 128) {
              projects.set(identity, projectFor?.(row.backend, row.threadId));
            }
            const project = projects.get(identity);
            if (!project) {
              partial = true;
              continue;
            }
            key = project;
          }
          const bucket = buckets.get(key);
          if (bucket) bucket.push(row);
          else buckets.set(key, [row]);
        }
        if (track?.builderKey) {
          const recent = (buckets.get(track.projectKey ?? null) ?? []).filter(r => r.at >= now - studyWindow);
          const { baseline, ...identity } = track;
          sample.study = baseline ? { ...identity, ...baseline, startedAt: now }
            : { ...startStudy(recent, track.source, track.slug, track.id, now), ...identity };
        }
        if (sample.study) store.track(sample.study);
        sample.evaluations = (sample.study ? store.studies() : studies).map(study => {
          if (study.final) return study.final;
          const scoped = study.builderKey ? buckets.get(study.projectKey ?? null) ?? [] : rows;
          const result = evaluateStudies([study], scoped, now)[0]!;
          if (partial && study.builderKey) result.sampled = true;
          return result;
        });
      } else if (sample.study) store.track(sample.study);
      return sample;
    };
    // Failed scans reject their own callers only. Never retain settled data.
    const result = (tail?.result ?? Promise.resolve()).then(start, start).finally(() => {
      if (scans.get(key) === scan) scans.delete(key);
    });
    scan = { started: false, preview, adoption, projectFor, result };
    scans.set(key, scan);
  }
  const sample = await scan.result;
  if (preview && inspect) inspect(sample.evidence ?? []);
  return { ...store.dreamingStatus(), ...structuredClone({
    preview: preview ? sample.preview : undefined, evaluations: sample.evaluations,
  }) };
}

// Share IPC and MCP work per open profile. At most one scan per supported
// window can be running, even when a writer commits during a burst of reads.
export async function readAutomationSavings(input: unknown, store = automationSavingsStorage()): Promise<AutomationSavingsSummary> {
  const { days, baseline } = savingsRequest(input);
  const now = Date.now();
  const from = savingsWindowStart(now, days);
  const { key, dbPath, version, latest } = store.reportSource(now);
  if (latest === undefined || latest < from) return automationSavings({ read: () => [] }, { days, baseline }, now);
  let windows = reports.get(key);
  if (!windows) {
    windows = new Map();
    reports.set(key, windows);
  }
  let report = windows.get(days);
  if (!report || report.from !== from || report.version !== version) {
    if (report?.pending) {
      await report.result;
      return readAutomationSavings(input, store);
    }
    report = { from, version, pending: true, result: calculate<AutomationSavingsSummary[]>({ dbPath, days, now }) };
    windows.set(days, report);
    try {
      await report.result;
    } catch (error) {
      windows.delete(days);
      throw error;
    } finally {
      report.pending = false;
    }
  }
  return structuredClone((await report.result).find(summary => summary.baseline === baseline)!);
}
