import type { FactoryLocalItem, FactoryPlannedStep } from "@pwragent/shared/factory-workflow";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";

export function failedVerifyFixture(remote = true) {
  const backend = "codex";
  const threadId = "worker";
  const peer = remote ? { instanceId: "peer", instanceLabel: "Studio Mac", status: "connected" } : undefined;
  const repositoryKey = "github.com/acme/app";
  const ownerProjectKey = "directory:/owner/app";
  const headOid = "a".repeat(40);
  const baseOid = "b".repeat(40);
  const policyKey = "f".repeat(64);
  const at = 1_790_000_000_000;
  const worktreePath = "/owner/checkout";
  const step: FactoryPlannedStep = { status: "blocked", phase: "pre_pr",
    step: { id: "verify", kind: "verify", gate: "auto", label: "Verify" } };
  const failed = { stepId: step.step.id, headOid, baseOid, policyKey, reason: "Verify failed · private evidence", at };
  const item: FactoryLocalItem = {
    backend, threadId, peer, ownerProjectKey, worktreePath, repositoryKey, key: remote ? "thread:peer:codex:worker" : "thread:codex:worker",
    projectKey: remote ? "directory:/Users/dev/acme" : ownerProjectKey, projectLabel: "Acme",
    threadRef: buildThreadUrl({ backend, threadId, instanceId: peer?.instanceId }),
    title: "Restore keyboard navigation", branch: "fix/keyboard-navigation", baseBranch: "main",
    workflowId: "pr-late", workflowName: "PR Late", prMode: "late", headOid, policyKey,
    agentRunning: false, detached: false, lastActivityAt: at,
    git: { baseTipCommit: baseOid, baseAheadCommitCount: 1, dirtyFiles: 0, untrackedFiles: 0, unpushedCommits: 1,
      dirtyAdditions: 0, dirtyDeletions: 0 },
    review: { status: "clean", open: 0, rounds: 1 }, badges: [],
    plan: [step, { step: { id: "open_pr", kind: "open_pr", gate: "auto_ready", label: "Open PR" },
      phase: "pre_pr", status: "pending" }],
    disposition: { lane: "needs_you", reasonRank: 1, pill: "Blocked", pillKind: "blocked",
      auto: false, reasonLine: "Verify failed", nextStep: step },
    run: { backend, threadId, workflowId: "pr-late", resumedGates: [], done: [], updatedAt: at, failed },
  };
  const thread: NavigationThreadSummary = {
    id: threadId, title: item.title, titleSource: "explicit", source: backend, updatedAt: at, inbox: { inInbox: true },
    linkedDirectories: [{ id: "dir", kind: "worktree", path: "/owner/app", worktreePath, repositoryKey, label: "Acme" }],
    federation: peer ? { instanceLabel: peer.instanceLabel,
      ref: { backend, threadId, target: { scope: "remote", instanceId: peer.instanceId } } } : undefined,
    prs: [{ provider: "github.com", org: "acme", repo: "app", number: 8, url: "https://github.com/acme/app/pull/8",
      headRefName: "previous", state: "passing", lifecycleState: "merged", headSha: "d".repeat(40) }],
  };
  return { item, thread, retry: { stepId: step.step.id, verifyRetry: { headOid, baseOid, policyKey, failedAt: at } } };
}
