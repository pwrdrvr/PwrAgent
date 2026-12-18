import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { selectFactoryDecisionRoute } from "@pwragent/shared/factory-landing-risk";
import { fetchGithubPrLiveSnapshot, type GithubPrLiveSnapshot } from "../factory/factory-autopilot-live-pr";
import { createFactoryRiskAssessor, type FactoryRiskInput, type FactoryRiskPorts } from "../factory/factory-risk-assessment";
import { createOpenAIDecisionsAgentToolsHandler } from "../openai-decisions/openai-decisions-runtime";
import { measureSqliteWrites } from "../state/sqlite-write-metrics";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const head = "a".repeat(40);
const base = "b".repeat(40);
const model = "jev-1.14";
const answer = {
  provider: "jev", model, name: "factory_pr_review_v1", version: 1,
  answers: [
    { type: "choice", name: "impact", choice: "limited", confidence: 1 },
    { type: "choice", name: "regression_risk", choice: "low", confidence: 1 },
    { type: "score", name: "evidence_coverage", score: 3, confidence: 1 },
  ],
};

function live(headOid = head, baseOid = base, previousPath?: string): GithubPrLiveSnapshot {
  const path = "docs/guide.md";
  return {
    headOid, baseOid, lifecycle: "open", draft: false, checksPassedAtHead: true, title: "Document installation",
    additions: 1, deletions: 0, fileCount: 1, changedFiles: [path], humanApprovals: [], reviewComments: [], mergeableState: "clean",
    patchFiles: [{ path, previousPath, status: previousPath ? "renamed" : "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+Install" }],
  };
}

function input(snapshot = live()): FactoryRiskInput {
  return {
    projectKey: "project", repository: "owner/repo", prNumber: 1, prUrl: "https://github.com/owner/repo/pull/1",
    caller: { backend: "codex", threadId: "test" }, threadRef: "pwragent://thread/test?backend=codex",
    policy: defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: snapshot.baseOid!, found: true }),
    live: snapshot, ready: true, settledReviews: [], reviewedHeadOid: snapshot.headOid,
  };
}

function ports(): FactoryRiskPorts {
  return {
    readLivePrSnapshot: async () => live(),
    resolveDecisionAuthority: async () => ({ provider: "jev", model, maxUsd: 0.02, prepareDispatch: async () => () => {} }),
    invokeFactoryAssessment: async () => answer,
  };
}

afterEach(() => { vi.unstubAllGlobals(); });

it.each(["jev", "openai"] as const)("enforces the attested %s account before dispatch through the actual provider service", async (provider) => {
  const configured = provider === "jev" ? model : "gpt-6-luna";
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({
    model: configured, answers: provider === "openai" ? answer.answers : {
      impact: { choice: "limited", probabilities: { limited: 1 } },
      evidence_coverage: { probabilities: { comprehensive: 1 } },
      regression_risk: { choice: "low", probabilities: { low: 1 } },
    },
  }));
  vi.stubGlobal("fetch", fetcher);
  const credential = async () => ({ value: "fixture", source: "vault" as const, apiKeyId: "fixture-id" });
  const handler = createOpenAIDecisionsAgentToolsHandler({
    settings: {
      resolveDecisionModelSettings: () => ({ jev: { model } }),
      resolveOpenAIDecisionsSettings: () => ({ enabled: true }),
      resolveOpenAIDecisionsApiKey: async () => undefined,
      resolveOpenAIDecisionsApiKeyWithSource: credential,
      resolveDecisionApiKey: async () => undefined,
      resolveDecisionApiKeyWithSource: credential,
      hasOpenAIDecisionsApiKey: async () => true, hasDecisionApiKey: async () => true,
    },
    recordUsageLines: async () => {},
  });
  const prepareDispatch = vi.fn(async () => () => {});
  const assessor = (expectedApiKeyId: string) => createFactoryRiskAssessor({
    ...ports(),
    resolveDecisionAuthority: async () => ({ provider, model: configured, expectedApiKeyId, prepareDispatch, maxUsd: 0.08 }),
    invokeFactoryAssessment: async (caller, authority, packet) => handler.invokeFactoryAssessment(
      { backend: "codex", threadId: caller.threadId }, authority, packet,
    ),
  });
  expect((await assessor("other-account")(input())).assessment.status).toBe("hold");
  expect(prepareDispatch).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
  const assess = assessor("fixture-id");
  const { writes, result } = await measureSqliteWrites(() => Promise.all([assess(input()), assess(input())]));
  expect(writes.commits).toBe(0);
  expect(writes.walBytes).toBe(0);
  expect(result[0]?.assessment).toMatchObject({ status: "assessed", provider, model: configured, band: "low", spendStatus: "unavailable" });
  expect(result[0]?.assessment.spendUsd).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(prepareDispatch).toHaveBeenCalledTimes(1);
  expect(String(fetcher.mock.calls[0]?.[1]?.body)).toContain("+Install");
});

it("does not silently reroute missing, expensive, unbounded or disabled decisions", () => {
  const route = { jevModel: model, models: { decision: model }, spendUsd: 2, openaiReady: true, jevMaxUsd: 0 };
  expect(selectFactoryDecisionRoute(route)).toMatchObject({ provider: "jev", maxUsd: 0 });
  for (const override of [
    { spendUsd: 0 }, { jevMaxUsd: undefined }, { jevModel: undefined }, { models: {} },
    { models: { decision: "opus" } }, { models: { decision: "gpt-6-luna" }, spendUsd: 0.01 },
  ]) expect(selectFactoryDecisionRoute({ ...route, ...override })).toHaveProperty("hold");
});

it("includes the origin of a rename even when a model calls the destination safe", async () => {
  for (const origin of ["src/auth.ts", "migrations/add.sql", ".github/workflows/build.yml", "package.json", "policy.ts", "release.md"]) {
    const result = await createFactoryRiskAssessor(ports())(input(live(head, base, origin)));
    expect(result.assessment).toMatchObject({ band: "high", protectedPaths: [origin] });
    expect(result.changedFiles).toEqual([origin, "docs/guide.md"]);
  }
  expect((await createFactoryRiskAssessor(ports())(input(live(head, base, "src/runtime.ts")))).assessment.band).toBe("medium");
});

it("regenerates after either SHA changes, even after a provider failure", async () => {
  let current = live();
  const invoke = vi.fn(async () => answer).mockRejectedValueOnce(new Error("offline"));
  const assess = createFactoryRiskAssessor({ ...ports(), invokeFactoryAssessment: invoke, readLivePrSnapshot: async () => current });
  for (const [next, status] of [
    [live(), "hold"], [live(), "hold"], [live(head, "c".repeat(40)), "assessed"],
    [live("d".repeat(40), "c".repeat(40)), "assessed"],
  ] as const) {
    current = next;
    const result = await assess(input(next));
    expect(result.assessment.status).toBe(status);
    if (status === "hold") expect(result.assessment.band).toBeUndefined();
  }
  expect(invoke).toHaveBeenCalledTimes(3);
});

it("rejects stale or incomplete proof before a model can see it", async () => {
  const invoke = vi.fn(async () => answer);
  const assess = createFactoryRiskAssessor({ ...ports(), invokeFactoryAssessment: invoke });
  for (const override of [
    { reviewedHeadOid: undefined }, { reviewedHeadOid: base }, { ready: false },
    ...[{ patchFiles: undefined }, { changedFilesTruncated: true }, { checksPassedAtHead: false },
      { fileCount: 2 }, { title: "" }, { baseOid: undefined }].map((partial) => ({ live: { ...live(), ...partial } })),
  ]) expect((await assess({ ...input(), ...override })).assessment.status).toBe("hold");
  expect(invoke).not.toHaveBeenCalled();
});

it("never accepts partial, unknown, low-confidence or mismatched model answers", async () => {
  for (const response of [
    {}, { ...answer, model: "other" }, { ...answer, answers: answer.answers.slice(0, 2) },
    { ...answer, answers: answer.answers.map((row) => ({ ...row, confidence: 0.1 })) },
    { ...answer, answers: answer.answers.map((row) => ({ ...row, choice: "unknown" })) },
  ]) {
    const result = await createFactoryRiskAssessor({ ...ports(), invokeFactoryAssessment: async () => response })(input());
    expect(result.assessment.status).toBe("hold");
    expect(result.decision).toBeUndefined();
  }
});

it("fences both asynchronous deliveries against head and base movement", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, moveBase) => {
    let current = live();
    let calls = 0;
    const assess = createFactoryRiskAssessor({
      resolveDecisionAuthority: () => scheduler.schedule(ports().resolveDecisionAuthority("p", "t", "c"), "authority"),
      readLivePrSnapshot: async () => {
        await scheduler.schedule(Promise.resolve(), "forge");
        return current;
      },
      invokeFactoryAssessment: async () => {
        calls++;
        return await scheduler.schedule(Promise.resolve(answer), "decision");
      },
    });
    const first = assess(input());
    const replay = assess(input());
    const change = scheduler.schedule(Promise.resolve(), "move").then(() => {
      current = moveBase ? live(head, "d".repeat(40)) : live("c".repeat(40), base);
    });
    let done = false;
    const results = Promise.all([first, replay, change]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const [one, two] = await results;
    expect(calls).toBeLessThanOrEqual(1);
    for (const result of [one, two]) {
      if (result.assessment.status === "hold") expect(result.assessment.band).toBeUndefined();
      else expect(result.assessment).toMatchObject({ headOid: head, baseOid: base });
    }
    expect((await createFactoryRiskAssessor({ ...ports(), readLivePrSnapshot: async () => current })(input())).assessment.status).toBe("hold");
  }), { numRuns: dstRunCount(10) });
});

it("reads all GitHub file pages and rejects mismatched patches or counts", async () => {
  const fixture = Array.from({ length: 101 }, (_, i) => ({
    filename: `docs/${i}.md`, additions: 1, deletions: 0, changes: 1, status: "added", patch: "@@ -0,0 +1 @@\n+Line",
  }));
  let requests = 0;
  const read = () => fetchGithubPrLiveSnapshot({
    repository: "owner/repo", prNumber: 1, includePatch: true,
    requestGithub: async (_, request) => {
      requests++;
      if (!request.graphql) return request.path.endsWith("page=1") ? fixture.slice(0, 100) : fixture.slice(100);
      return { data: { repository: { pullRequest: {
        state: "OPEN", isDraft: false, headRefOid: head, baseRefOid: base,
        files: { nodes: fixture.slice(0, 100).map((file) => ({ path: file.filename })), pageInfo: { hasNextPage: true } },
        changedFiles: 101, additions: 101, deletions: 0,
      } } } };
    },
  });
  expect((await read())?.patchFiles?.at(-1)?.path).toBe("docs/100.md");
  expect(requests).toBe(3);
  fixture[100]!.patch = "@@ -0,0 +1,2 @@\n+Line";
  expect((await read())?.changedFilesTruncated).toBe(true);
  fixture.pop();
  expect((await read())?.changedFilesTruncated).toBe(true);
});
