import { ForgeReadError } from "../pr-status/forge-tool-contract";

// OpenCode 1.19.6 clips MCP text at 50 KiB or 2,000 lines. Compact JSON is
// one line, and the smaller byte budget leaves room for client formatting.
const CI_RUN_TEXT_MAX_BYTES = 48 * 1024;

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function excerpt(value: unknown, maxBytes: number): string | undefined {
  if (typeof value !== "string") return undefined;
  if (jsonBytes(value) <= maxBytes) return value;
  let prefix = value.slice(0, maxBytes - 5);
  while (jsonBytes(`${prefix}…`) > maxBytes) prefix = prefix.slice(0, Math.floor(prefix.length / 2));
  return `${prefix}…`;
}

function safeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function urlWithin(value: unknown, maxBytes: number): string | undefined {
  return typeof value === "string" && jsonBytes(value) <= maxBytes ? value : undefined;
}

function summarizeJob(value: unknown, maxBytes: number, includeFailureDetails: boolean) {
  const job = record(value);
  const summary: Record<string, unknown> = {
    id: safeInteger(job.id),
    status: excerpt(job.status, 32),
    conclusion: excerpt(job.conclusion, 32),
  };
  const add = (key: string, value: unknown) => {
    if (value !== undefined && jsonBytes({ ...summary, [key]: value }) <= maxBytes) summary[key] = value;
  };
  const addExcerpt = (key: string, value: unknown, limit: number) => {
    const remaining = maxBytes - jsonBytes(summary) - jsonBytes(key) - 2; // Comma and colon.
    if (remaining >= 8) add(key, excerpt(value, Math.min(limit, remaining)));
  };
  add("url", urlWithin(job.url, maxBytes));
  addExcerpt("name", job.name, 96);
  if (includeFailureDetails) {
    const failedSteps = Array.isArray(job.failedSteps) ? job.failedSteps.slice(0, 3).map((value: unknown) => {
      const step = record(value);
      return { number: safeInteger(step.number), name: excerpt(step.name, 96), conclusion: excerpt(step.conclusion, 32) };
    }) : [];
    for (let count = 1; count <= failedSteps.length; count++) add("failedSteps", failedSteps.slice(0, count));
    addExcerpt("failureReason", job.failureReason, 256);
  }
  return summary;
}

export function formatOpenCodeCiRunText(data: unknown): string {
  const fullText = JSON.stringify(data) ?? "null";
  if (Buffer.byteLength(fullText) <= CI_RUN_TEXT_MAX_BYTES) return fullText;

  const payload = record(data);
  const ownerInstanceId = excerpt(payload.ownerInstanceId, 256);
  const page = ownerInstanceId ? record(payload.result) : payload;
  const { jobs, failedJobs } = page;
  if (!Array.isArray(jobs) || jobs.length > 100 || !Array.isArray(failedJobs) || failedJobs.length > jobs.length) {
    throw new ForgeReadError("invalid_response", "The forge returned an invalid CI jobs page.");
  }
  const run = record(page.run);
  const repository = record(page.repository);
  const summary = {
    repository: {
      provider: excerpt(repository.provider, 16), host: excerpt(repository.host, 256),
      owner: excerpt(repository.owner, 2_048), repo: excerpt(repository.repo, 256),
    },
    run: {
      id: safeInteger(run.id), name: excerpt(run.name, 256), status: excerpt(run.status, 32),
      conclusion: excerpt(run.conclusion, 32), branch: excerpt(run.branch, 256), headSha: excerpt(run.headSha, 128),
      event: excerpt(run.event, 64), attempt: safeInteger(run.attempt), createdAt: excerpt(run.createdAt, 64),
      updatedAt: excerpt(run.updatedAt, 64), url: urlWithin(run.url, 4_096),
    },
    source: excerpt(page.source, 64),
    requestedAt: safeInteger(page.requestedAt),
    fetchedAt: safeInteger(page.fetchedAt),
    providerRequests: safeInteger(page.providerRequests),
    page: safeInteger(page.page),
    perPage: safeInteger(page.perPage),
    nextPage: page.nextPage === null ? null : safeInteger(page.nextPage),
    failureSummaryScope: excerpt(page.failureSummaryScope, 128),
    prAutomationGuidance: excerpt(page.prAutomationGuidance, 256),
    detail: "Details are abbreviated. Use get_ci_job or read_ci_job_log with a job ID. Follow nextPage with the same perPage.",
    jobs: [] as ReturnType<typeof summarizeJob>[],
    failedJobs: [] as ReturnType<typeof summarizeJob>[],
  };
  const envelope = ownerInstanceId ? { ownerInstanceId, result: summary } : summary;
  // Reserve space for every job and failed job before adding details. A byte per
  // entry covers the array separators. The existing page cursor stays valid.
  const jobBudget = Math.floor((CI_RUN_TEXT_MAX_BYTES - jsonBytes(envelope)) / Math.max(1, jobs.length + failedJobs.length)) - 1;
  summary.jobs = jobs.map((job: unknown) => summarizeJob(job, jobBudget, false));
  summary.failedJobs = failedJobs.map((job: unknown) => summarizeJob(job, jobBudget, true));
  return JSON.stringify(envelope);
}
