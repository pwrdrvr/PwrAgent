import type { ForgeCiClient } from "../pr-status/forge-ci-client";
import { githubRunPath, parseCiRunUrl, type CiRunGet, type CiRunRef } from "./thread-dependency-ci-runs";

type Deployment = { id: number; name: string; canApprove: boolean };

export type TranscriptWorkflow = {
  url: string;
  repository: string;
  runId: number;
  attempt: number;
  headSha: string;
  name: string;
  status: string;
  conclusion?: string;
  deployments: Deployment[];
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid GitHub workflow response.");
  return value as Record<string, unknown>;
}

function safeLabel(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 255 && value === value.trim()
    && !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value);
}

// Unlike a dependency observation, this short-lived view is account-specific.
// Never persist the viewer's permission or use it to authorize a write.
function deployments(value: unknown): Deployment[] {
  if (!Array.isArray(value)) throw new Error("Invalid GitHub pending deployments.");
  const ids = new Set<number>();
  const names = new Set<string>();
  const result: Deployment[] = [];
  for (const raw of value) {
    const entry = object(raw);
    const { id, name } = object(entry.environment);
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || !safeLabel(name)
      || ids.has(id) || names.has(name.toLowerCase())) return [];
    ids.add(id);
    names.add(name.toLowerCase());
    // Wait timers and custom protection rules alone do not require review.
    if (!Array.isArray(entry.reviewers) || !entry.reviewers.some((item) => {
      const reviewer = object(item);
      if (reviewer.type !== "Team" && reviewer.type !== "User") return false;
      const identity = object(reviewer.reviewer);
      return safeLabel(reviewer.type === "Team" ? identity.slug : identity.login);
    })) continue;
    result.push({ id, name, canApprove: entry.current_user_can_approve === true });
    if (result.length > 8) return [];
  }
  return result;
}

async function observe(get: CiRunGet, ref: CiRunRef): Promise<TranscriptWorkflow> {
  const base = githubRunPath(ref);
  const run = object(await get(ref.repository, base));
  const repository = `${ref.repository.owner}/${ref.repository.repo}`;
  const fullName = object(run.repository).full_name;
  const attempt = run.run_attempt;
  if (run.id !== ref.runId || typeof fullName !== "string" || fullName.toLowerCase() !== repository.toLowerCase()
    || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1
    || typeof run.head_sha !== "string" || !/^[a-f0-9]{40}$/i.test(run.head_sha) || !safeLabel(run.status)) {
    throw new Error("GitHub did not confirm the workflow run and revision.");
  }
  return {
    url: ref.url, repository, runId: ref.runId, attempt, headSha: run.head_sha,
    name: safeLabel(run.name) ? run.name : "Workflow", status: run.status,
    ...(safeLabel(run.conclusion) ? { conclusion: run.conclusion } : {}),
    deployments: run.status === "waiting" ? deployments(await get(ref.repository, `${base}/pending_deployments`)) : [],
  };
}

/** One instance per owner. The forge client owns the sign-in keyed ETag cache,
 * admission and cooldown. Only concurrent requests share an observation. */
export class TranscriptWorkflowReads {
  private readonly active = new Map<string, Promise<TranscriptWorkflow>>();

  constructor(private readonly client: Pick<ForgeCiClient, "withCiDeploymentCredential">) {}

  async read(url: string): Promise<TranscriptWorkflow> {
    const ref = parseCiRunUrl(url);
    if (!ref || ref.repository.provider !== "github") throw new Error("Open this workflow on its forge.");
    const expected = new URL(url).pathname.match(/\/attempts\/(\d+)\/?$/)?.[1];
    const key = ref.url.toLowerCase();
    let current = this.active.get(key);
    if (!current) {
      if (this.active.size >= 8) throw new Error("Too many workflow lookups. Try again shortly.");
      current = this.client.withCiDeploymentCredential((request) => observe(
        (repository, path) => request(repository, { path, conditional: true }), ref,
      )).finally(() => this.active.delete(key));
      this.active.set(key, current);
    }
    const result = await current;
    if (expected && Number(expected) !== result.attempt) throw new Error("This link points to a different workflow attempt.");
    return result;
  }
}
