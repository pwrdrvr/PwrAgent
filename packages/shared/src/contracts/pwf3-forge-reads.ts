import { backend, pullRequest } from "./pwf3-navigation-fields";
import { array, bool, enumeration as one, literal as lit, optional as opt, struct as row, text, u32, u53, union } from "./pwf3-schema";

const id = text(2048, 1);
const label = text(8192);
const body = text(96_000);
const str = opt(label);
const num = opt(u53);
const repo = { provider: one("github", "gitlab"), host: id, owner: id, repo: id };
const repository = row(repo);
export const forgeRead = row({
  backend, threadId: text(512, 1),
  operation: one("get_forge_status", "list_ci_runs", "get_ci_run", "get_ci_job", "read_ci_job_log",
    "get_commit_checks", "list_ci_artifacts", "download_ci_artifact"),
  args: row({
    repository: opt(repository), url: str, branch: str, headSha: str, refresh: opt(bool), page: num, perPage: num,
    runId: num, artifactId: num, jobId: num, maxChars: num, beforeChar: num, startLine: num, endLine: num, logSnapshot: str,
  }),
});

const error = row({ code: id, message: body });
const provenance = {
  repository, source: lit("provider"), requestedAt: u53, providerRequests: u32, prAutomationGuidance: label, fetchedAt: u53,
};
const page = { page: u32, perPage: u32, nextPage: num };
const run = row({
  id: u53, workflowId: num, pullRequests: opt(array(row({ number: u32, headSha: str, headRef: str, baseSha: str, baseRef: str }), 1)),
  name: str, status: id, conclusion: str, branch: str, headSha: str, event: str, attempt: num, createdAt: str, updatedAt: str, url: label,
});
const steps = array(row({ name: str, number: num, status: str, conclusion: str }), 100);
const metadata = {
  id: u53, runId: num, name: str, status: id, conclusion: str, failureReason: str, stage: str, allowFailure: opt(bool),
  startedAt: str, completedAt: str, url: label, failedSteps: steps, stepsTruncated: bool,
};
const job = row({ ...metadata, steps });
const log = row({
  trust: lit("untrusted"), warning: label, text: body, truncated: bool, retainedChars: u53, totalChars: u53,
  startChar: u53, endChar: u53, totalLines: u53, startLine: u53, endLine: u53, logSnapshot: id,
  next: opt(row({ beforeChar: u53, logSnapshot: id })), nextLines: opt(row({ startLine: u53, logSnapshot: id })),
  pagination: label, failureExcerpts: array(label, 100), failureLineRange: opt(row({ firstLine: u53, lastLine: u53 })),
  summaryKind: label, sourceUrl: label,
});
const check = row({
  id: u53, kind: one("check_run", "status_context"), name: str, status: id, conclusion: str, description: str, title: str,
  summary: str, annotationsCount: num, allowFailure: bool, startedAt: str, completedAt: str, url: label,
});
const artifact = row({
  id: num, jobId: num, name: str, sizeBytes: num, expired: opt(bool), expiresAt: str, createdAt: str, fileType: str, url: label,
});

export const forgeReply = union(
  row({ error }),
  row({ operation: lit("get_forge_status"), result: row({
    repositories: array(row({ ...repo, enabled: bool }), 100), source: one("cache", "provider"), providerAvailability: id,
    lastRefreshError: id, requestedAt: u53, refreshRequested: bool, refreshCost: label,
    observations: array(row({ pr: pullRequest, source: id, fetchedAt: num, ageMs: num, freshness: id, checks: label }), 100),
    truncated: bool, error: opt(error), freshnessPolicy: label,
  }) }),
  row({ operation: lit("list_ci_runs"), result: row({ ...provenance, ...page, runs: array(run, 100), pagination: label }) }),
  row({ operation: lit("get_ci_run"), result: row({
    ...provenance, ...page, run, jobs: array(job, 100), failedJobs: array(job, 100), failureSummaryScope: label,
  }) }),
  row({ operation: lit("get_ci_job"), result: row({ ...provenance, job }) }),
  row({ operation: lit("read_ci_job_log"), result: row({ ...provenance, job: row({ ...metadata, stepCount: u32 }), log }) }),
  row({ operation: lit("get_commit_checks"), result: row({
    ...provenance, ...page, headSha: id, checks: array(check, 100), statuses: array(check, 100), failedChecks: array(check, 200),
    checksNextPage: num, statusesNextPage: num, trust: lit("untrusted"), coverage: label,
  }) }),
  row({ operation: lit("list_ci_artifacts"), result: row({
    ...provenance, ...page, runId: u53, artifacts: array(artifact, 100), artifactsTruncated: bool, paginationUnit: id, scope: label,
  }) }),
  row({ operation: lit("download_ci_artifact"), result: row({
    ...provenance, runId: u53, artifactId: u53, name: str, archivePath: label, sizeBytes: u53, sha256: id,
    format: lit("zip"), extracted: lit(false), pathOwner: lit("thread_owner"), url: label, trust: lit("untrusted"), warning: label,
  }) }),
);
