import type { ElectronApplication } from "@playwright/test";
import type { FactoryProjectProjection, FactoryProjectReadRequest } from "@pwragent/shared/factory-projection";
import { FACTORY_PROJECT_READ_CHANNEL } from "../../src/shared/ipc";
import { factoryRepositoryName, factoryRepositoryOwner } from "./factory-board";
import { retryTransientRpcCall } from "./transient-rpc-poll";

type PullRequest = FactoryProjectProjection["pullRequests"][number];

const now = 1_790_000_000_000;
const revision = { headOid: "a".repeat(40), baseOid: "b".repeat(40) };
const repository = { host: "github.com", owner: factoryRepositoryOwner, name: factoryRepositoryName, id: "R_kanban_focus" } as const;

function pr(number: number, title: string, author: string, minutesAgo: number, rest: Partial<PullRequest>): PullRequest {
  return {
    number,
    title,
    url: `https://github.com/${repository.owner}/${repository.name}/pull/${number}`,
    lifecycle: "open", draft: false, firstParty: true, revision,
    ...rest,
    activity: {
      author, updatedAt: now - minutesAgo * 60_000,
      size: { additions: 20 + number % 90, deletions: number % 40, files: 1 + number % 7 },
      ...rest.activity,
    },
  };
}

function thread(number: number, running = false) {
  return { threadRef: `pwragent://thread/kanban-${number}?backend=codex`, running, snoozed: false, settled: false };
}

/**
 * A board with every Kanban column filled, and Checks & Review and Ready to
 * land deep enough that a wrapped second row starts far below the window.
 */
export const factoryKanbanFocusPullRequests: PullRequest[] = [
  pr(501, "Fix queue retry backoff under rate limits", "mira", 12, {
    activity: { checks: "failed", review: "review_required" },
    localState: { threads: [thread(501)], agentRunning: false, snoozed: false, settled: false },
  }),
  pr(502, "Resolve schema merge conflict in profile store", "devon", 35, {
    activity: { checks: "passed" },
    localState: { threads: [], agentRunning: false, snoozed: false, settled: false, mergeable: "conflicting" },
  }),
  pr(503, "Stream sub-agent terminal output to inspector", "alex", 4, {
    activity: { checks: "pending" },
    localState: { threads: [thread(503, true)], agentRunning: true, snoozed: false, settled: false },
  }),
  pr(504, "Draft: keyboard shortcuts for split panes", "sasha", 120, { draft: true }),
  pr(505, "Cache repository remotes across worktrees", "jordan", 8, { activity: { checks: "pending", review: "review_required" } }),
  pr(506, "Normalize diff hunk line endings on Windows", "riley", 42, { activity: { checks: "passed", review: "review_required" } }),
  pr(507, "Debounce file watcher bursts after branch switches", "kai", 18, { activity: { checks: "pending" } }),
  pr(508, "Retry transient GraphQL timeouts in the PR poller", "noor", 27, { activity: { checks: "pending", review: "review_required" } }),
  pr(509, "Show the review round in the managed review header", "lee", 55, { activity: { checks: "passed", review: "review_required" } }),
  pr(510, "Add live Kanban column view to Factory window", "casey", 15, {
    activity: { checks: "passed", review: "approved" },
    localState: {
      threads: [thread(510)], agentRunning: false, snoozed: false, settled: false, managedReview: "settled", mergeable: "mergeable",
    },
  }),
  pr(511, "Tighten sidebar badge contrast in light themes", "quinn", 22, {
    activity: { checks: "passed" },
    localState: { threads: [], agentRunning: false, snoozed: false, settled: false, mergeQueueState: "queued" },
  }),
  pr(512, "Persist the last opened Settings section per profile", "ash", 31, {
    activity: { checks: "passed", review: "approved" },
    localState: { threads: [], agentRunning: false, snoozed: false, settled: false, mergeable: "mergeable" },
  }),
  pr(513, "Defer legacy telemetry schema migration", "morgan", 1_440, {
    activity: { checks: "passed" },
    localState: {
      threads: [{ ...thread(513), snoozed: true, snoozedUntil: now + 86_400_000 }],
      agentRunning: false, snoozed: true, snoozedUntil: now + 86_400_000, settled: false,
    },
  }),
];

/** Serves the board above, with observed evidence for whichever PR the drawer reads. */
export async function serveFactoryKanbanFocusBoard(electronApp: ElectronApplication) {
  await retryTransientRpcCall(() => electronApp.evaluate(({ ipcMain }, input) => {
    ipcMain.removeHandler(input.channel);
    ipcMain.handle(input.channel, (_event, request: FactoryProjectReadRequest): FactoryProjectProjection => {
      const observed: FactoryProjectProjection = {
        projectKey: request.projectKey,
        repository: input.repository,
        inventory: "observed",
        truncated: false,
        authority: { source: "local_owner_github", observedAt: input.now },
        pullRequests: input.pullRequests,
      };
      const match = input.pullRequests.find((candidate) => candidate.number === request.selection?.number);
      if (match) {
        const checks = match.activity?.checks;
        observed.selected = {
          kind: "observed",
          evidence: {
            pullRequest: { ...match, activity: undefined, localState: undefined },
            revision: input.revision,
            revisionState: "current",
            ci: checks === "failed" ? "failed" : checks === "pending" ? "pending" : "passed",
            review: "inconclusive",
            reviewCoverage: "complete",
            candidate: { kind: "none" },
            digest: `kanban-focus-${match.number}`,
            receipts: [{
              kind: "test", name: "ci / test", headOid: input.revision.headOid, source: "github",
              status: checks === "failed" ? "failed" : "current",
            }],
          },
        };
      }
      return observed;
    });
  }, { channel: FACTORY_PROJECT_READ_CHANNEL, repository, revision, pullRequests: factoryKanbanFocusPullRequests, now }));
}
