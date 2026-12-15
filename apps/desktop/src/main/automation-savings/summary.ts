import { Worker } from "node:worker_threads";
import { automationSavings, savingsWindowStart } from "@pwragent/owner-core/automation-savings-ledger";
import { savingsRequest, type AutomationSavingsSummary, type SavingsRequest } from "@pwragent/shared/automation-savings";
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

async function calculate(dbPath: string, days: Days, now: number) {
  const worker = new Worker(resolveMainEntryPath("automation-savings-worker.js", __dirname), {
    workerData: { dbPath, days, now },
  });
  const response = Promise.withResolvers<AutomationSavingsSummary[]>();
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
    report = { from, version, pending: true, result: calculate(dbPath, days, now) };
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
