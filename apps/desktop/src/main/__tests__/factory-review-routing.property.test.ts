import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FederationConnectionState } from "@pwragent/shared/contracts/federation";
import type {
  FactoryLinkedThreadSummary,
  FactoryProjectOption,
  FactoryProjectProjection,
} from "@pwragent/shared/factory-projection";
import { VOICE_MANAGER_EAGER_TOOLS } from "../agent-tools/pwragent-tool-search";
import { createFactoryAgentToolsHandler, type FactoryOwningThreadReviewResult } from "../factory/factory-agent-tools-service";
import type { FactoryReviewTarget } from "../factory/factory-review-target";
import { VOICE_MANAGER_AGENT_INSTRUCTIONS } from "../native-voice/voice-manager-thread";

/**
 * The promise: "review this" in Factory reviews the PR in the thread that owns
 * it, so the managed review records the coverage Factory gates on. It never
 * starts a thread to review somewhere else. The Director once answered "can
 * you do a review of this" for a PR with no linked thread by starting a new
 * worktree thread through prepare_factory_pr, which recorded no review.
 */

const HEAD = "a".repeat(40);
const OTHER_HEAD = "b".repeat(40);
const REPO = "northwind-labs/Aster";
const PROJECT_KEY = "directory:/example/aster";
const PR_NUMBER = 42;

const PROJECT: FactoryProjectOption = {
  key: PROJECT_KEY,
  label: "Aster",
  path: "/example/aster",
  origin: { owner: "northwind-labs", repository: "Aster" },
  repositoryKey: "github.com/northwind-labs/aster",
};

type LinkedSpec = {
  id: number;
  validRef: boolean;
  peer?: { status?: FederationConnectionState };
  settled: boolean;
};

type Scenario = {
  linked: LinkedSpec[];
  managedReview: "running" | "settled" | "absent";
  liveReviewTracked: boolean;
  explicitPr: boolean;
};

function linkedThread(spec: LinkedSpec): FactoryLinkedThreadSummary {
  const instance = spec.peer ? `&instanceId=peer-${spec.id}` : "";
  return {
    threadRef: spec.validRef ? `pwragent://thread/thread-${spec.id}?backend=codex${instance}` : `not-a-thread-link-${spec.id}`,
    running: false,
    snoozed: false,
    settled: spec.settled,
    ...(spec.peer ? { instanceId: `peer-${spec.id}`, instanceLabel: `Peer ${spec.id}` } : {}),
    ...(spec.peer?.status ? { peerStatus: spec.peer.status } : {}),
  };
}

function projectionFor(scenario: Scenario): FactoryProjectProjection {
  const pullRequest = {
    number: PR_NUMBER,
    title: "Route Linux openPath through portal",
    url: `https://github.com/${REPO}/pull/${PR_NUMBER}`,
    lifecycle: "open" as const,
    draft: false,
    firstParty: true,
    revision: { headOid: HEAD, baseOid: "1".repeat(40) },
    activity: { checks: "passed" as const },
    localState: {
      threads: scenario.linked.map(linkedThread),
      agentRunning: false,
      snoozed: false,
      settled: false,
      managedReview: scenario.managedReview,
      openReviewFindings: 0,
      mergeable: "mergeable" as const,
    },
  };
  return {
    projectKey: PROJECT_KEY,
    repository: { host: "github.com", id: "repo-1", owner: "northwind-labs", name: "Aster" },
    authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
    inventory: "observed",
    pullRequests: [pullRequest],
    truncated: false,
  } as FactoryProjectProjection;
}

function makeHarness(scenario: Scenario) {
  const projection = projectionFor(scenario);
  const dispatchFollowUp = vi.fn(async () => ({
    mode: "new_worktree" as const,
    threadRef: "pwragent://thread/stray?backend=codex",
    backend: "codex" as const,
    threadId: "stray",
  }));
  const startOwningThreadReview = vi.fn(async (_params: {
    target: FactoryReviewTarget;
    repository: string;
    prNumber: number;
    prUrl: string;
  }): Promise<FactoryOwningThreadReviewResult> => ({ status: "started", reviewThreadId: "review-1", turnId: "turn-1" }));
  const readProject = vi.fn(async () => projection);
  const handler = createFactoryAgentToolsHandler({
    listProjects: async () => [PROJECT],
    readProject,
    readFocus: () => ({
      focus: { view: "factory", factory: { mode: "board", repository: REPO, focusedPr: { number: PR_NUMBER, headSha: HEAD } } },
      receivedAt: Date.now(),
    }),
    sendUiCommand: async () => undefined,
    readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: HEAD, found: true }),
    readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
    resolveDecisionAuthority: async () => undefined,
    invokeFactoryAssessment: async () => ({}),
    dispatchFollowUp,
    mergePullRequest: async () => ({ merged: true, summary: "merged" }),
    hasLiveReviewForPr: () => scenario.liveReviewTracked,
    startOwningThreadReview,
  });
  const review = (args: Record<string, unknown> = {}) => handler({
    operation: "review_factory_pr",
    context: { caller: { backend: "codex", threadId: "voice-manager" } },
    args: scenario.explicitPr ? { repository: REPO, prNumber: PR_NUMBER, ...args } : args,
  });
  return { review, dispatchFollowUp, startOwningThreadReview, readProject };
}

/** Reference model of where a review runs, written from the promise. */
function expectedOutcome(scenario: Scenario):
  | { kind: "alreadyRunning" }
  | { kind: "started"; threadId: string; instanceId?: string }
  | { kind: "refused"; code: "not_found" | "provider_unavailable" } {
  if (scenario.managedReview === "running" || scenario.liveReviewTracked) return { kind: "alreadyRunning" };
  const owners = scenario.linked.filter((spec) => spec.validRef);
  const reachable = owners.filter((spec) => !spec.peer || !spec.peer.status || spec.peer.status === "connected");
  const chosen = reachable.find((spec) => !spec.settled) ?? reachable[0];
  if (chosen) {
    return {
      kind: "started",
      threadId: `thread-${chosen.id}`,
      ...(chosen.peer ? { instanceId: `peer-${chosen.id}` } : {}),
    };
  }
  return { kind: "refused", code: owners.length > 0 ? "provider_unavailable" : "not_found" };
}

async function replay(scenario: Scenario) {
  const harness = makeHarness(scenario);
  const response = await harness.review();
  const expected = expectedOutcome(scenario);

  // A review request never starts a thread, whatever the PR's ownership.
  expect(harness.dispatchFollowUp).not.toHaveBeenCalled();

  if (expected.kind === "alreadyRunning") {
    expect(response).toMatchObject({ ok: true, data: { reviewStarted: false, alreadyRunning: true } });
    expect(harness.startOwningThreadReview).not.toHaveBeenCalled();
  } else if (expected.kind === "refused") {
    expect(response).toMatchObject({ ok: false, error: { code: expected.code } });
    expect(harness.startOwningThreadReview).not.toHaveBeenCalled();
  } else {
    expect(harness.startOwningThreadReview).toHaveBeenCalledTimes(1);
    const { target } = harness.startOwningThreadReview.mock.calls[0]![0];
    expect({ threadId: target.threadId, instanceId: target.instanceId }).toEqual({
      threadId: expected.threadId,
      instanceId: expected.instanceId,
    });
    expect(response).toMatchObject({
      ok: true,
      data: { reviewStarted: true, status: "started", threadId: expected.threadId, prNumber: PR_NUMBER, headSha: HEAD },
    });
  }
}

const linkedSpec = (id: number): fc.Arbitrary<LinkedSpec> => fc.record({
  id: fc.constant(id),
  validRef: fc.boolean(),
  peer: fc.option(
    fc.record({ status: fc.option(fc.constantFrom<FederationConnectionState>("connected", "connecting", "degraded", "rejected"), { nil: undefined }) }),
    { nil: undefined },
  ),
  settled: fc.boolean(),
});

const scenario: fc.Arbitrary<Scenario> = fc.record({
  linked: fc.integer({ min: 0, max: 6 }).chain((count) => fc.tuple(...Array.from({ length: count }, (_, i) => linkedSpec(i)))),
  managedReview: fc.constantFrom("running", "settled", "absent"),
  liveReviewTracked: fc.boolean(),
  explicitPr: fc.boolean(),
});

describe("review_factory_pr routes a review to the PR's owning thread", () => {
  // The demo incident: PR #5323 was focused in Factory with no linked thread.
  // The Director started a new worktree thread to "review" it; the review must
  // instead be refused so the operator can attach the PR to its owner.
  it("refuses a focused PR with no owning thread instead of starting one", async () => {
    await replay({ linked: [], managedReview: "absent", liveReviewTracked: false, explicitPr: false });
    const harness = makeHarness({ linked: [], managedReview: "absent", liveReviewTracked: false, explicitPr: false });
    const response = await harness.review();
    expect(response).toMatchObject({ ok: false, error: { code: "not_found" } });
    if (!response.ok) expect(response.error.message).toContain("attach_thread_pull_request");
  });

  it("starts a federated review when a connected peer owns the PR", async () => {
    await replay({
      linked: [{ id: 0, validRef: true, peer: { status: "connected" }, settled: false }],
      managedReview: "absent",
      liveReviewTracked: false,
      explicitPr: true,
    });
  });

  it("refuses when the only owner is on a disconnected peer", async () => {
    await replay({
      linked: [{ id: 0, validRef: true, peer: { status: "degraded" }, settled: false }],
      managedReview: "absent",
      liveReviewTracked: false,
      explicitPr: false,
    });
  });

  it("prefers an unsettled owner over a settled one listed first", async () => {
    await replay({
      linked: [
        { id: 0, validRef: true, settled: true },
        { id: 1, validRef: true, peer: { status: "connected" }, settled: false },
      ],
      managedReview: "settled",
      liveReviewTracked: false,
      explicitPr: true,
    });
  });

  it("reports a running review instead of starting a second", async () => {
    await replay({
      linked: [{ id: 0, validRef: true, settled: false }],
      managedReview: "absent",
      liveReviewTracked: true,
      explicitPr: true,
    });
  });

  it("refuses a review against a head the operator did not see", async () => {
    const harness = makeHarness({
      linked: [{ id: 0, validRef: true, settled: false }],
      managedReview: "absent",
      liveReviewTracked: false,
      explicitPr: true,
    });
    expect(await harness.review({ expectedHeadSha: OTHER_HEAD })).toMatchObject({ ok: false, error: { code: "stale_head" } });
    expect(harness.startOwningThreadReview).not.toHaveBeenCalled();
  });

  it("agrees with the reference model for generated ownership", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: Number(process.env.MBT_RUNS ?? 5) });
  });

  // The Director chose prepare_factory_pr because its instructions offered no
  // review route. The voice contract must name review_factory_pr for reviews.
  it("routes spoken review requests to review_factory_pr in the Director's instructions", () => {
    const reviewLine = VOICE_MANAGER_AGENT_INSTRUCTIONS.split("\n").find((line) => line.includes("\"review this\""));
    expect(reviewLine).toContain("review_factory_pr");
    expect(reviewLine).toContain("Never send a review request through prepare_factory_pr");
    expect(VOICE_MANAGER_EAGER_TOOLS).toContain("review_factory_pr");
  });
});

describe("review_factory_pr scaling", () => {
  // Choosing the owner is one pass over linked threads, and one review reads
  // the project projection a fixed number of times regardless of their count.
  it("reads the projection a fixed number of times across n, 2n, 4n linked threads", async () => {
    const reads: number[] = [];
    for (const n of [25, 50, 100]) {
      const linked = Array.from({ length: n }, (_, id): LinkedSpec => ({
        id,
        validRef: true,
        peer: { status: id === n - 1 ? "connected" : "degraded" },
        settled: false,
      }));
      const harness = makeHarness({ linked, managedReview: "absent", liveReviewTracked: false, explicitPr: true });
      expect(await harness.review()).toMatchObject({ ok: true, data: { threadId: `thread-${n - 1}` } });
      reads.push(harness.readProject.mock.calls.length);
      expect(harness.startOwningThreadReview).toHaveBeenCalledTimes(1);
    }
    expect(new Set(reads).size).toBe(1);
  });
});
