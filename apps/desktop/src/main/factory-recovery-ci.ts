import { CiReadCache } from "./scripts/ci-read-cache";
import { repositoryFromPr } from "./pr-status/forge-read-service";
import type { ForgeCiClient } from "./pr-status/forge-ci-client";
import type { ForgeReadArgs } from "./pr-status/forge-tool-contract";
import type { FactoryRecoveryEvent } from "./factory-launch-recovery";

type Run = {
  id: number; headSha: string; branch: string; status: string; attempt: number;
  conclusion?: string; name: string; event: string;
  workflowId: number;
  pullRequests?: { number: number; headSha: string; headRef: string; baseSha: string; baseRef: string }[];
};
type Job = {
  id: number; name: string; runId: number; conclusion: string; url: string;
  failedSteps: { name: string }[];
};
type Detail = { run: Run; jobs: Job[]; failedJobs: Job[]; nextPage: number | null };

export type RecoveryCiEvidence = {
  outcome: "transient" | "regression" | "shared" | "unknown" | "repeat";
  runId: number;
  attempt: number;
  baseRunId?: number;
  jobs: { id: number; name: string; step?: string; excerpt: string }[];
};

function requireEvidence(condition: unknown): asserts condition {
  if (!condition) throw new Error("Incomplete CI evidence");
}

function requirePullRequest(run: Run, { pr }: FactoryRecoveryEvent) {
  const link = run.pullRequests?.[0];
  requireEvidence(run.event === "pull_request" && Number.isSafeInteger(run.workflowId) && run.workflowId > 0
    && run.pullRequests?.length === 1 && link?.number === pr.number && link.headSha === pr.headSha
    && link.headRef === pr.headRefName?.replace(/^refs\/heads\//, "") && run.branch === link.headRef
    && link.baseSha === pr.baseSha && link.baseRef === pr.baseRefName?.replace(/^refs\/heads\//, ""));
}

function signalFor(message: string) {
  const infra = /the hosted runner (?:was lost|lost communication)|the runner has received a shutdown signal|the runner lost communication with the server|the hosted runner encountered an unexpected error/i.test(message);
  const code = /\berror TS\d{4}:|\bAssertionError:|\bSyntaxError:|\bTypeError:|\bReferenceError:/i.test(message);
  if (infra === code) return "unknown";
  return infra ? "transient" : "regression";
}

// Reuse the Forge reader's immutable-log and recent-base cache. Never cache
// current jobs, run attempts, remote refs or the result of an authorization.
export function createRecoveryCi(client: Pick<ForgeCiClient, "execute" | "requestGithub">, cache = new CiReadCache()) {
  function scoped({ pr, projectKey }: FactoryRecoveryEvent) {
    const repository = repositoryFromPr(pr.url);
    requireEvidence(repository?.provider === "github");
    const path = "repos/" + encodeURIComponent(repository.owner) + "/" + encodeURIComponent(repository.repo);
    const read = async <T>(operation: "list_ci_runs" | "get_ci_run" | "read_ci_job_log" | "get_commit_checks", args: ForgeReadArgs) => {
      const load = () => client.execute(operation, repository, args, AbortSignal.timeout(60_000));
      const cached = cache.reader(operation, { repository, ...args }, projectKey);
      return await (cached ? cached(load) : load()) as T;
    };
    const detail = async (runId: number, head: string) => {
      requireEvidence(Number.isSafeInteger(runId) && runId > 0);
      const result = await read<Detail>("get_ci_run", { runId, perPage: 100 });
      requireEvidence(result.run.id === runId && result.run.headSha === head
        && Number.isSafeInteger(result.run.attempt) && result.run.attempt > 0);
      return result;
    };
    return { repository, path, read, detail };
  }

  return {
    async inspect(event: FactoryRecoveryEvent): Promise<RecoveryCiEvidence> {
      const { pr } = event;
      const { read, detail } = scoped(event);
      const headSha = pr.headSha;
      const branch = pr.baseRefName?.replace(/^refs\/heads\//, "");
      requireEvidence(headSha && branch && pr.baseSha);
      const current = await read<{ runs: Run[]; nextPage: number | null }>("list_ci_runs", { headSha, perPage: 30 });
      const failed = current.runs.filter(r => r.conclusion === "failure");
      requireEvidence(!current.nextPage && failed.length === 1 && current.runs.every(r =>
        r.headSha === headSha && r.status === "completed" && ["failure", "success", "skipped", "neutral"].includes(r.conclusion ?? "")));
      const run = failed[0]!;
      requirePullRequest(run, event);
      const { run: live, jobs, failedJobs, nextPage } = await detail(run.id, headSha);
      requirePullRequest(live, event);
      requireEvidence(live.workflowId === run.workflowId && jobs.length === new Set(jobs.map(j => j.name)).size);
      requireEvidence(live.conclusion === "failure" && live.status === "completed"
        && live.attempt === run.attempt && !nextPage && failedJobs.length > 0 && failedJobs.length <= 6);
      const checks = await read<{ failedChecks: { id: number; kind: string }[]; nextPage: number | null }>(
        "get_commit_checks", { headSha, perPage: 100 },
      );
      const ids = new Set(checks.failedChecks.filter(c => c.kind === "check_run").map(c => c.id));
      requireEvidence(!checks.nextPage && ids.size === checks.failedChecks.length && ids.size === failedJobs.length
        && failedJobs.every(j => j.runId === run.id && ids.has(j.id) && Number.isSafeInteger(j.id) && j.id > 0 && j.name));
      const evidence: RecoveryCiEvidence = {
        runId: run.id, attempt: live.attempt, outcome: live.attempt > 1 ? "repeat" : "unknown", jobs: [],
      };
      for (const job of failedJobs) {
        const { log } = await read<{ log: { text: string } }>("read_ci_job_log", { jobId: job.id, maxChars: 4000 });
        evidence.jobs.push({ id: job.id, name: job.name.slice(0, 100), step: job.failedSteps[0]?.name?.slice(0, 100),
          excerpt: log.text.slice(-4000) });
      }
      if (live.attempt > 1) return evidence;
      const history = await read<{ runs: Run[] }>("list_ci_runs", { branch, perPage: 30 });
      const matches = history.runs.filter(r => r.headSha === pr.baseSha && r.branch === branch
        && r.workflowId === run.workflowId && r.event === "push");
      const base = matches.length === 1 ? matches[0] : undefined;
      if (!base || base.status !== "completed") return evidence;
      const previous = await detail(base.id, pr.baseSha);
      evidence.baseRunId = base.id;
      if (previous.nextPage || previous.run.status !== "completed" || previous.run.event !== "push"
        || previous.run.branch !== branch || previous.run.workflowId !== run.workflowId
        || previous.jobs.some(j => j.runId !== base.id || !j.name)) return evidence;
      const baseline = new Map(previous.jobs.map(j => [j.name, j.conclusion]));
      if (baseline.size !== previous.jobs.length) return evidence;
      if (failedJobs.some(j => baseline.get(j.name) === "failure")) evidence.outcome = "shared";
      else if (previous.run.conclusion === "success" && failedJobs.every(j => baseline.get(j.name) === "success")) {
        const signals = new Set(evidence.jobs.map(j => signalFor(j.excerpt)));
        if (signals.size === 1) evidence.outcome = signalFor(evidence.jobs[0]!.excerpt);
      }
      return evidence;
    },
    async retry(event: FactoryRecoveryEvent, runId: number, authorize: () => Promise<void>, beforeDispatch: () => void) {
      const { repository, path, detail } = scoped(event);
      const { run } = await detail(runId, event.pr.headSha!);
      requirePullRequest(run, event);
      requireEvidence(run.attempt === 1 && run.status === "completed" && run.conclusion === "failure");
      await client.requestGithub(repository, {
        path: path + "/actions/runs/" + runId + "/rerun-failed-jobs", method: "POST", prepareDispatch: authorize, beforeDispatch,
      }, AbortSignal.timeout(60_000));
    },
    async observe(event: FactoryRecoveryEvent, runId: number) {
      const { run } = await scoped(event).detail(runId, event.pr.headSha!);
      requirePullRequest(run, event);
      if (run.attempt === 1 || run.status !== "completed") return "waiting";
      return run.attempt === 2 && run.conclusion === "success" ? "green" : "failed";
    },
  };
}
