import type { FactoryLaunchInput } from "../../factory-automatic-scheduler";
import type { FactoryLaunchPublication, FactoryLaunchPublicationPorts } from "../../factory-launch-publish";

export const origin = { host: "github.com", owner: "test", repo: "demo", remoteName: "delivery" };
export const url = "https://github.com/test/demo/pull/7";

export function checkpoint(worktreePath = "/project", headOid = "a".repeat(40), baseOid = "b".repeat(40)): FactoryLaunchInput {
  const projectKey = "directory:/project";
  const identity = { backend: "codex" as const, threadId: "coding" };
  const branch = "topic";
  const policyKey = "d".repeat(64);
  const revision = { headOid, baseOid, policyKey };
  const commands = [{ command: "pnpm test", exitCode: 0, outputDigest: "f".repeat(64) }];
  const workflowId = "pr-late";
  const at = 100;
  const done = [
    { ...revision, at, stepId: "investigate" },
    { ...revision, at, stepId: "review", reviewedHeadOid: headOid, reviewId: "review" },
    { ...revision, at, stepId: "rebase" },
    { ...revision, at, stepId: "verify", verification: { claimId: "checks", commands, signature: "owner" } },
  ];
  const common = { ...identity, projectKey, worktreePath, branch, baseBranch: "main", ...revision };
  return {
    ...common, ownerProjectKey: projectKey, claimId: "claim", planDigest: "plan", resume: false,
    step: { id: "open_pr", kind: "open_pr", label: "Open PR", gate: "auto" },
    openPrAuthority: "auto_ready", authorize: async () => {},
    automation: { mode: "live", paused: false, excludedThreadRefs: [], repairAuthority: "ask", mergeAuthority: "observe", spendUsd: 5, models: {} },
    item: {
      ...common, workflowId, key: "thread:codex:coding", projectLabel: "Project", title: "Test",
      workflowName: "PR Late", lastActivityAt: at, badges: [], prMode: "late", plan: [],
      disposition: { lane: "pre_pr", reasonRank: 2, pill: "", pillKind: "running", reasonLine: "", auto: true },
      threadRef: "pwragent://thread/coding?backend=codex", detached: false, agentRunning: false,
      git: { baseTipCommit: baseOid, baseAheadCommitCount: 1, dirtyFiles: 0, untrackedFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, unpushedCommits: 1 },
      review: { status: "clean", open: 0, rounds: 1 }, run: { ...identity, workflowId, done, resumedGates: [], updatedAt: at },
    },
  } as FactoryLaunchInput;
}

export function recordingForge(input: FactoryLaunchInput, evidenceDir: string) {
  const repo = { full_name: "test/demo" };
  const pull = {
    number: 7, state: "open", draft: false, html_url: url,
    head: { ref: input.branch, sha: input.headOid, repo }, base: { ref: input.baseBranch, sha: input.baseOid, repo },
  };
  const state = {
    pull, rows: [] as unknown[], posts: [] as unknown[], attachments: [] as string[],
    publications: [] as FactoryLaunchPublication[], reads: 0,
    beforePost: async () => {}, afterPost: async () => {},
  };
  const requestGithub: FactoryLaunchPublicationPorts["requestGithub"] = async (_, request) => {
    if (request.method !== "POST") {
      state.reads++;
      if (request.path !== "repos/test/demo/pulls?state=all&head=test%3Atopic&per_page=100") throw new Error(request.path);
      return [...state.rows];
    }
    await state.beforePost();
    await request.prepareDispatch!();
    state.posts.push(request.body);
    state.rows.push(pull);
    await state.afterPost();
    return pull;
  };
  const ports = {
    evidenceDir, requestGithub,
    resolveOrigin: async () => origin,
    attach: async (_input: FactoryLaunchInput, prUrl: string) => { state.attachments.push(prUrl); },
    observePublication: async (publication: FactoryLaunchPublication) => { state.publications.push(publication); },
    validateReview: async () => {}, validate: async () => {},
  };
  return { state, ports };
}
