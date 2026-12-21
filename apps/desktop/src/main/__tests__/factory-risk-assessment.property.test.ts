import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { createManualPrRun } from "@pwragent/owner-core/factory-autopilot-engine";
import { deriveFactoryEvidence, type FactoryEvidenceInput } from "@pwragent/owner-core/factory-evidence";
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

function checkEvidence(override: Partial<FactoryEvidenceInput> = {}) {
  return deriveFactoryEvidence({
    repositoryId: "repo", pullRequest: {
      number: 1, url: "https://github.com/owner/repo/pull/1", title: "Document installation",
      firstParty: true, lifecycle: "open", draft: false,
    },
    revision: { headOid: head, baseOid: base }, requiredChecks: [],
    checks: [{ kind: "test", name: "Build", headOid: head, status: "current", source: "github" }],
    checkContextsComplete: true, checksTruncated: false, checkRollup: "SUCCESS", reviews: [], reviewCoverage: "complete",
    ...override,
  });
}

function input(snapshot = live()): FactoryRiskInput {
  return {
    projectKey: "project", repository: "owner/repo", prNumber: 1, prUrl: "https://github.com/owner/repo/pull/1",
    caller: { backend: "codex", threadId: "test" }, threadRef: "pwragent://thread/test?backend=codex",
    policy: defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: snapshot.baseOid!, found: true }),
    evidence: checkEvidence({
      revision: { headOid: snapshot.headOid!, baseOid: snapshot.baseOid! },
      checks: [{ kind: "test", name: "Build", headOid: snapshot.headOid, status: "current", source: "github" }],
    }),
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

it("reuses a paid answer with an exhausted balance but refuses a different packet", async () => {
  let remainingUsd = 0.02;
  const invokeFactoryAssessment = vi.fn(async () => {
    remainingUsd = 0;
    return answer;
  });
  const assess = createFactoryRiskAssessor({
    ...ports(), invokeFactoryAssessment,
    resolveDecisionAuthority: async () => ({
      provider: "jev", model, maxUsd: 0.02, remainingUsd, prepareDispatch: async () => () => {},
    }),
  });
  expect((await assess(input())).assessment.status).toBe("assessed");
  expect((await assess(input())).assessment.status).toBe("assessed");
  const changed = { ...input(), outcome: "Document a second change" };
  expect((await assess(changed)).assessment).toMatchObject({ status: "hold", reason: "Insufficient decision budget." });
  expect(invokeFactoryAssessment).toHaveBeenCalledOnce();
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

it("selects the live target tip for open PRs even when the recorded base lags", async () => {
  const tip = "c".repeat(40);
  const read = (target?: string) => fetchGithubPrLiveSnapshot({
    repository: "owner/repo", prNumber: 1,
    requestGithub: async (_, request) => {
      const query = (request.body as { query: string }).query;
      return { data: { repository: { pullRequest: {
        state: "OPEN", isDraft: false, headRefOid: head, baseRefOid: base,
        ...(/baseRef\s*\{\s*target\s*\{\s*oid/.test(query) ? { baseRef: { target: { oid: target } } } : {}),
      } } } };
    },
  });
  expect((await read(tip))?.baseOid).toBe(tip);
  expect((await read())?.baseOid).toBeUndefined();
});

it("holds a failed verifier even with green CI and omits unverified screenshots", async () => {
  const request = input();
  const run = createManualPrRun({
    ...request, title: "Update", url: request.prUrl, repositoryId: "repo", headOid: head, baseOid: base, now: 1,
  });
  const invoke = vi.fn(async () => answer);
  const assess = createFactoryRiskAssessor({ ...ports(), invokeFactoryAssessment: invoke });
  run.verification = {
    headOid: head, checksState: "passed", verifierPassed: false, verifiedAt: 1,
    artifacts: [{ kind: "screenshot", label: "failed screenshot" }],
  };
  const result = await assess({ ...request, run });
  expect(result.assessment.status).toBe("hold");
  expect(result.assessment.tests).not.toContain("screenshot — failed screenshot");
  expect(invoke).not.toHaveBeenCalled();
  delete run.verification.verifierPassed;
  expect((await assess({ ...request, run })).decision?.change.visualProof).not.toBe(true);
  run.verification.verifierPassed = true;
  expect((await assess({ ...request, run })).decision?.change.visualProof).toBe(true);
});

it("distinguishes no selected required checks from pending or truncated check evidence", async () => {
  const invoke = vi.fn(async () => answer);
  const assess = createFactoryRiskAssessor({ ...ports(), invokeFactoryAssessment: invoke });
  for (const evidence of [undefined, checkEvidence({ checksTruncated: true }), checkEvidence({ workflowsPending: true })]) {
    expect((await assess({ ...input(), evidence })).assessment.status).toBe("hold");
  }
  expect(invoke).not.toHaveBeenCalled();
  expect((await assess(input())).assessment.status).toBe("assessed");
});

it("never upgrades head-only tests or reviews to integration proof", async () => {
  const invoke = vi.fn<FactoryRiskPorts["invokeFactoryAssessment"]>(async () => answer);
  await createFactoryRiskAssessor({ ...ports(), invokeFactoryAssessment: invoke })(input());
  const packet = invoke.mock.calls[0]![2];
  const items = packet.evidence as { kind: string; headSha: string; baseSha?: string; observation: string }[];
  expect(items.filter((item) => item.kind === "integration")).toEqual([
    expect.objectContaining({ headSha: head, baseSha: base, observation: expect.stringContaining("absent") }),
  ]);
  expect(items.filter((item) => item.kind !== "integration")).toHaveLength(3);
  for (const item of items.filter((row) => row.kind !== "integration")) {
    expect(item.headSha).toBe(head);
    expect(item.baseSha).toBeUndefined();
  }
});

it("does not reuse another account's answer for the same packet and plan", async () => {
  let account = "first";
  const invoke = vi.fn(async () => answer);
  const assess = createFactoryRiskAssessor({
    ...ports(), invokeFactoryAssessment: invoke,
    resolveDecisionAuthority: async () => ({
      provider: "jev", model, planDigest: "plan", expectedApiKeyId: account, prepareDispatch: async () => () => {},
    }),
  });
  expect((await assess(input())).assessment.status).toBe("assessed");
  account = "second";
  invoke.mockRejectedValueOnce(new Error("offline"));
  expect((await assess(input())).assessment.status).toBe("hold");
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("settles a provider overrun exactly once before holding the decision", async () => {
  const settle = vi.fn(async (_actualUsd: number) => {});
  const assess = createFactoryRiskAssessor({
    ...ports(),
    resolveDecisionAuthority: async () => ({
      provider: "jev", model, maxUsd: 0.02, prepareDispatch: async () => () => {}, settle,
    }),
    invokeFactoryAssessment: async () => ({
      ...answer, usage: { priceStatus: "estimated", estimatedCostUsd: 0.03 },
    }),
  });
  for (const result of await Promise.all([assess(input()), assess(input())])) {
    expect(result.assessment).toMatchObject({ status: "hold", spendUsd: 0.03, reason: expect.stringContaining("exceeded") });
  }
  expect(settle).toHaveBeenCalledExactlyOnceWith(0.03);
});

it("holds after restart without redispatching a previously claimed assessment", async () => {
  const claims = new Set<string>();
  const wire = vi.fn(async () => answer);
  const restart = () => createFactoryRiskAssessor({
    ...ports(),
    resolveDecisionAuthority: async (_project, _thread, claimId) => {
      let duplicate = false;
      return {
        provider: "jev", model, planDigest: "plan",
        previouslyClaimed: () => duplicate,
        prepareDispatch: async () => {
          duplicate = claims.has(claimId);
          if (duplicate) throw new Error("Factory charge already claimed");
          claims.add(claimId);
          return () => {};
        },
      };
    },
    invokeFactoryAssessment: async (_caller, authority) => {
      try {
        (await authority.prepareDispatch())();
      } catch {
        throw new Error("Decision dispatch failed");
      }
      return await wire();
    },
  });
  expect((await restart()(input())).assessment.status).toBe("assessed");
  expect((await restart()(input())).assessment).toMatchObject({
    status: "hold", reason: expect.stringMatching(/prior decision.*human review/i),
  });
  expect(wire).toHaveBeenCalledTimes(1);
});

it("counts attached live PR media as visual proof for UI changes", async () => {
  const snapshot = live();
  snapshot.body = "https://github.com/user-attachments/assets/fixture";
  snapshot.changedFiles = ["src/Panel.tsx"];
  snapshot.patchFiles![0]!.path = "src/Panel.tsx";
  const result = await createFactoryRiskAssessor({ ...ports(), readLivePrSnapshot: async () => snapshot })(input(snapshot));
  expect(result.decision?.change.visualProof).toBe(true);
  expect(result.decision?.risk.findings.find((f) => f.category === "verification")?.points).toBe(1);
});

it("explains migration rollback risk for a rename without inflating the diff", async () => {
  const result = await createFactoryRiskAssessor(ports())(input(live(head, base, "migrations/old.sql")));
  expect(result.decision?.risk.sensitive).toEqual([{ path: "migrations/old.sql", kind: "migration" }]);
  expect(result.decision?.risk.findings.find((f) => f.category === "rollback")?.points).toBe(3);
  expect(result.decision?.change).toMatchObject({ changedFiles: 1, additions: 1, deletions: 0 });
});

it("holds a base advance while the provider is returning its answer", async () => {
  let current = live();
  const assess = createFactoryRiskAssessor({
    ...ports(), readLivePrSnapshot: async () => current,
    invokeFactoryAssessment: async () => {
      current = live(head, "d".repeat(40));
      return answer;
    },
  });
  expect((await assess(input())).assessment.status).toBe("hold");
});

it("fences both asynchronous deliveries against head and base movement", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, moveBase) => {
    let current = live();
    let calls = 0;
    let delivered = false;
    const acceptedReads: boolean[] = [];
    const assess = createFactoryRiskAssessor({
      resolveDecisionAuthority: () => scheduler.schedule(ports().resolveDecisionAuthority("p", "t", "c"), "authority"),
      readLivePrSnapshot: async () => {
        const postflight = delivered;
        await scheduler.schedule(Promise.resolve(), postflight ? "delivery" : "preflight");
        if (postflight) acceptedReads.push(current.headOid === head && current.baseOid === base);
        return current;
      },
      invokeFactoryAssessment: async () => {
        calls++;
        const response = await scheduler.schedule(Promise.resolve(answer), "decision");
        delivered = true;
        return response;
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
    // A successful result needs its own delivery read that observed the original pair.
    expect([one, two].filter((result) => result.assessment.status === "assessed")).toHaveLength(acceptedReads.filter(Boolean).length);
    for (const result of [one, two]) {
      if (result.assessment.status === "hold") expect(result.assessment.band).toBeUndefined();
      else expect(result.assessment).toMatchObject({ headOid: head, baseOid: base });
    }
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
        state: "OPEN", isDraft: false, headRefOid: head, baseRefOid: base, baseRef: { target: { oid: base } },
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

it.each(["head", "base", "provider"] as const)("holds if %s changes during the final authority check", async (change) => {
  let current = live();
  const delivered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let reads = 0;
  const assess = createFactoryRiskAssessor({
    ...ports(),
    readLivePrSnapshot: async () => current,
    resolveDecisionAuthority: async (...args) => {
      if (++reads === 2) {
        delivered.resolve();
        await resume.promise;
        if (change === "provider") return undefined;
      }
      return ports().resolveDecisionAuthority(...args);
    },
  });
  const pending = assess(input());
  await delivered.promise;
  if (change === "head") current = live("c".repeat(40));
  if (change === "base") current = live(head, "d".repeat(40));
  resume.resolve();
  const result = await pending;
  expect(result.assessment.status).toBe("hold");
  expect(result.decision).toBeUndefined();
});

it.each([
  { additions: 81 }, { deletions: 2 }, { changedFiles: ["docs/guide.md", "policy.md"] },
  { patchFiles: [{ ...live().patchFiles![0]!, status: "renamed" }] },
])("refuses inconsistent live totals or paths before dispatch ($additions, $deletions, $changedFiles, $patchFiles)", async (delta) => {
  const current = { ...live(), ...delta };
  const invoke = vi.fn(async () => answer);
  const result = await createFactoryRiskAssessor({
    ...ports(), readLivePrSnapshot: async () => current, invokeFactoryAssessment: invoke,
  })(input(current));
  expect(result.assessment.status).toBe("hold");
  expect(invoke).not.toHaveBeenCalled();
});
