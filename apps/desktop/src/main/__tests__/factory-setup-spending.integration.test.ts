import { rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { deriveFactoryEvidence } from "@pwragent/owner-core/factory-evidence";
import { defaultFactoryPolicy, parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { OPENAI_DECISIONS_MODEL } from "@pwragent/shared/openai-decisions";
import type { FactorySetupGrant, FactorySpendingApproval, SetupProposal } from "@pwragent/shared/setup-proposal";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import type { GithubPrLiveSnapshot } from "../factory/factory-autopilot-live-pr";
import { factoryDecisionAuthority } from "../factory/factory-decision-authority";
import { factoryLaunchAuthority } from "../factory/factory-launch-authority";
import { factorySpentTodayUsd } from "../factory/factory-launch-spend";
import { factoryModelPlan, projectSetupSnapshot, type FactorySetupEnvironment } from "../factory/factory-project-setup";
import { createFactoryRiskAssessor, type FactoryRiskInput } from "../factory/factory-risk-assessment";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import { createOpenAIDecisionsAgentToolsHandler } from "../openai-decisions/openai-decisions-runtime";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { factoryDecisionBinding } from "../settings/factory-project-automation";
import { StateDb } from "../state/state-db";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { caller, fixture, project as key } from "./helpers/setup-proposal-fixture";
import { createTempStateDb } from "./sqlite-test-utils";

const head = "a".repeat(40);
const base = "b".repeat(40);
const threadRef = buildThreadUrl({ backend: "codex", threadId: "worker" });
const directory = key.slice("directory:".length);

const account = (id: string, provider: "typesafe" | "openai") => `
[[api_keys.keys]]
id = "${id}"
provider = "${provider}"
name = "${id}"
fingerprint = "fixture"
value_sha256_prefix = "abcdef12"
allowed_features = ["${provider === "openai" ? "openai_decisions" : "decision_jev"}"]
created_at = "2026-01-01"
updated_at = "2026-01-01"
`;
const jevModels = (id = "ak_jevfirst") => `[models.decision]\njev_api_key_id = "${id}"\njev_model = "jev-latest"\n`;
const openaiModels = `[models.openai_decisions]\nenabled = true\napi_key_id = "ak_openaione"\n`;
const accounts = account("ak_jevfirst", "typesafe") + account("ak_jevsecond", "typesafe") + account("ak_openaione", "openai");
/** What the operator saw: Jev selected, tracked, no spending authorized. */
const project = (extra = "", decision = "jev-latest") => `
[[factory.projects]]
project_key = ${JSON.stringify(key)}
tracked = true
workflow = "pr-early"
automation_mode = "observe"
automation_paused = false
excluded_thread_refs = []
repair_authority = "ask"
merge_authority = "observe"
automation_spend_usd = 0
decision_model = "${decision}"
${extra}`;

const answers = {
  jev: {
    impact: { choice: "limited", probabilities: { limited: 1 } },
    evidence_coverage: { probabilities: { comprehensive: 1 } },
    regression_risk: { choice: "low", probabilities: { low: 1 } },
  },
  openai: [
    { type: "choice", name: "impact", choice: "limited", confidence: 1 },
    { type: "score", name: "evidence_coverage", score: 3, confidence: 1 },
    { type: "choice", name: "regression_risk", choice: "low", confidence: 1 },
  ],
};

function pullRequest(prNumber: number) {
  const url = `https://github.com/owner/repo/pull/${prNumber}`;
  const file = "docs/guide.md";
  const live: GithubPrLiveSnapshot = {
    headOid: head, baseOid: base, lifecycle: "open", draft: false, checksPassedAtHead: true, title: "Document installation",
    additions: 1, deletions: 0, fileCount: 1, changedFiles: [file], humanApprovals: [], reviewComments: [], mergeableState: "clean",
    patchFiles: [{ path: file, status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+Install" }],
  };
  const input: FactoryRiskInput = {
    projectKey: key, repository: "owner/repo", prNumber, prUrl: url, threadRef,
    caller: { backend: "codex", threadId: "worker" }, live, ready: true, settledReviews: [], reviewedHeadOid: head,
    policy: defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: base, found: true }),
    evidence: deriveFactoryEvidence({
      repositoryId: "repo", revision: { headOid: head, baseOid: base }, requiredChecks: [],
      pullRequest: { number: prNumber, url, title: "Document installation", firstParty: true, lifecycle: "open", draft: false },
      checks: [{ kind: "test", name: "Build", headOid: head, status: "current", source: "github" }],
      checkContextsComplete: true, checksTruncated: false, checkRollup: "SUCCESS", reviews: [], reviewCoverage: "complete",
    }),
  };
  return { live, input };
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  for (const close of cleanup.splice(0)) await close();
});

/** Real proposal service, reconciler, settings file, ledger and decisions client. Only the wire is fake. */
async function harness(toml = jevModels() + accounts + project()) {
  const { tempDir, dbPath } = createTempStateDb("setup-spending-");
  const configPath = path.join(tempDir, "config.toml");
  await writeFile(configPath, toml);
  let db = StateDb.open(dbPath);
  let store!: DesktopConfigStore;
  const wire = vi.fn<typeof fetch>(async (url) => String(url).includes("openai")
    ? Response.json({ model: OPENAI_DECISIONS_MODEL, answers: answers.openai,
      usage: { input_tokens: 10_000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2 } })
    : Response.json({ model: "jev-latest", answers: answers.jev }));
  vi.stubGlobal("fetch", wire);
  const machine = { policy: undefined as string | undefined };
  const binding = (openai: boolean) => factoryDecisionBinding(openai, store.read("models"), store.read("apiKeys").keys);
  const decision = (model?: string) => {
    const bound = binding(model === OPENAI_DECISIONS_MODEL);
    return bound?.model === model ? bound : undefined;
  };
  const source = () => ({ ref: "origin/main", commitOid: base, found: machine.policy !== undefined,
    ...machine.policy !== undefined ? { rawMarkdown: machine.policy } : {} });
  const readRegisteredPolicy = async () => ({
    directory, origin: { host: "github.com", owner: "owner", repo: "repo" },
    ...parseFactoryPolicy(machine.policy, source(), store.read("factory").projectPolicies?.[key]),
  });
  const environment = async (): Promise<FactorySetupEnvironment> => ({
    owner: { instanceId: "local", label: "owner" }, ownership: { complete: true, warnings: [] },
    localOnly: false, localThreadRefs: [threadRef], config: store.read("factory"),
    githubEnabled: true, recoveryEnabled: true, repositoryKey: "github.com/owner/repo",
    // No coding provider is verified, so nothing here can satisfy the full cost confirmation.
    modelPlan: (choices) => factoryModelPlan(choices, [], decision(choices.decision)),
    jevModel: binding(false)?.model, decisionRevision: (model) => decision(model)?.accountRevision,
    spentTodayUsd: spent(),
  });
  const spent = () => factorySpentTodayUsd(new SqliteFactoryLaunchSpendStore(db), key, Date.now());
  const engine = createFactorySetupReconciler({
    readRegisteredPolicy, environment, head: async () => head, skills: async () => [],
    async save({ assignment, revision, grants, decisionRevision, preserveTracking }) {
      await store.write({ factory: { projectWorkflow: { projectKey: key, assignment } } }, ["factory"], {
        expectedFactoryRevision: revision, operatorGrants: grants, expectedDecisionRevision: decisionRevision,
        operatorTracking: preserveTracking,
      });
    },
  });
  const snapshot = async () => projectSetupSnapshot(key, await environment(), await readRegisteredPolicy());

  let proposals!: ReturnType<typeof createSetupProposalService>;
  let authority!: ReturnType<typeof factoryLaunchAuthority>;
  let assess!: ReturnType<typeof createFactoryRiskAssessor>;
  function connect() {
    store = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
    const { ports } = fixture(new SetupProposalStore(db));
    proposals = createSetupProposalService({ ...ports, plan: engine.plan, apply: engine.apply });
    authority = factoryLaunchAuthority({
      readSetup: snapshot, leaseHeld: () => true, primaryRepository: async () => "owner/repo",
      store: new SqliteFactoryLaunchSpendStore(db),
    });
    const credential = (id?: string) => async () => ({ value: "fake-key", source: "vault" as const, apiKeyId: id });
    const settings = {
      resolveDecisionModelSettings: () => store.read("models").decisionModels ?? {},
      resolveOpenAIDecisionsSettings: () => store.read("models").openaiDecisions ?? { enabled: false },
      resolveOpenAIDecisionsApiKey: async () => "fake-key",
      resolveDecisionApiKey: async () => "fake-key",
      resolveOpenAIDecisionsApiKeyWithSource: () => credential(store.read("models").openaiDecisions?.apiKeyId)(),
      resolveDecisionApiKeyWithSource: () => credential(store.read("models").decisionModels?.jev?.apiKeyId)(),
      hasOpenAIDecisionsApiKey: async () => !!store.read("models").openaiDecisions?.apiKeyId,
      hasDecisionApiKey: async () => !!store.read("models").decisionModels?.jev?.apiKeyId,
    };
    const handler = createOpenAIDecisionsAgentToolsHandler({ settings, recordUsageLines: async () => {} });
    assess = createFactoryRiskAssessor({
      readLivePrSnapshot: async ({ prNumber }) => pullRequest(prNumber).live,
      resolveDecisionAuthority: factoryDecisionAuthority(settings, authority),
      invokeFactoryAssessment: (source, granted, packet) => handler.invokeFactoryAssessment(
        { backend: "codex", threadId: source.threadId }, granted, packet,
      ),
    });
  }
  connect();
  let turn = 0;
  const h = {
    wire, machine, environment, snapshot, spent,
    status: (id: string) => proposals.requester.status(caller, id),
    authority: () => authority,
    propose: () => proposals.requester.request({ ...caller, turnId: `turn-${++turn}` }, key),
    approve: (p: SetupProposal, grants: FactorySetupGrant[], spending?: FactorySpendingApproval) =>
      proposals.operator.decide({ action: "approve", id: p.id, version: p.version, grants, spending }),
    decide: async (prNumber: number) => (await assess(pullRequest(prNumber).input)).assessment,
    /** A new process: no in-memory answer cache, settings and ledger read from disk. */
    restart() {
      store.dispose();
      db.close();
      db = StateDb.open(dbPath);
      connect();
    },
    async edit(next: string) {
      store.dispose();
      await writeFile(configPath, next);
      connect();
    },
    toml: async () => (await import("node:fs/promises")).readFile(configPath, "utf8"),
  };
  cleanup.push(async () => {
    store.dispose();
    db.close();
    await rm(tempDir, { recursive: true, force: true });
  });
  return h;
}
type Harness = Awaited<ReturnType<typeof harness>>;

const spendGrants: FactorySetupGrant[] = ["daily_spend", "decision_calls"];
const value = (p: SetupProposal, setting: string) => p.outcome?.readback.find((entry) => entry.setting === setting)?.value;
async function approveFive(h: Harness, decisionMaxUsd: number | null = 2) {
  const p = await h.propose();
  const result = await h.approve(p, spendGrants, { dailyUsd: 5, ...decisionMaxUsd === null ? {} : { decisionMaxUsd } });
  expect(result.reason).toBeUndefined();
  expect(value(result, "decisionCallsApproved")).toBe(true);
  return result;
}

it("runs approved Jev decisions against a metered provider and holds the next over-budget call", async () => {
  const h = await harness();
  expect(await h.decide(1)).toMatchObject({ status: "hold" });
  expect(h.wire).not.toHaveBeenCalled();

  const p = await h.propose();
  expect(p.plan.spending).toMatchObject({
    period: "utc_day", scope: "project", currentDailyUsd: 0, offeredDailyUsd: 5, holds: [],
    decision: { provider: "jev", model: "jev-latest", bound: "operator", enabled: false, requiresRoute: false },
    codingTurns: { confirmed: false },
  });
  expect(p.plan.requiredGrants).not.toEqual(expect.arrayContaining(spendGrants));
  expect(JSON.stringify(p)).not.toContain("ak_jevfirst");
  // The offer alone authorizes nothing.
  expect(await h.decide(1)).toMatchObject({ status: "hold" });

  const result = await approveFive(h);
  expect(result.approvedSpending).toEqual({ dailyUsd: 5, decisionMaxUsd: 2 });
  expect(value(result, "effectiveSpendUsd")).toBe(5);
  expect(value(result, "spendPeriod")).toBe("UTC day");
  expect(value(result, "spendScope")).toBe("project");
  expect(value(result, "unlimitedSpending")).toBe(false);
  // The originating thread reads the same receipt.
  expect((await h.status(result.id)).outcome).toEqual(result.outcome);

  expect(await h.decide(1)).toMatchObject({ status: "assessed", provider: "jev", reservedUsd: 2 });
  expect(await h.decide(2)).toMatchObject({ status: "assessed" });
  expect(h.wire).toHaveBeenCalledTimes(2);
  expect(String(h.wire.mock.calls[0]?.[0])).toBe("https://api.typesafe.ai/v1/systemone");
  expect(h.spent()).toBe(4);
  // $1 remains, but the call could cost $2.
  expect(await h.decide(3)).toMatchObject({ status: "hold", reason: "Insufficient decision budget." });
  expect(h.wire).toHaveBeenCalledTimes(2);
  expect(h.spent()).toBe(4);
});

it("settles OpenAI calls to reported cost and never adds it as a fallback for Jev", async () => {
  const openai = await harness(openaiModels + accounts + project("", OPENAI_DECISIONS_MODEL));
  const p = await openai.propose();
  expect(p.plan.spending?.decision).toMatchObject({ provider: "openai", bound: "computed", maxUsd: 0.08 });
  await approveFive(openai, null);
  const first = await openai.decide(1);
  expect(first).toMatchObject({ status: "assessed", provider: "openai", spendStatus: "estimated" });
  expect(first.spendUsd).toBeGreaterThan(0);
  expect(openai.spent()).toBeCloseTo(first.spendUsd!, 6);
  expect(openai.spent()).toBeLessThan(0.08);

  const h = await harness(jevModels() + openaiModels + accounts + project());
  // OpenAI is a usable account here, so only the approval keeps it out.
  expect((await h.environment()).decisionRevision?.(OPENAI_DECISIONS_MODEL)).toBeDefined();
  await approveFive(h);
  h.wire.mockImplementation(async () => new Response("unavailable", { status: 503 }));
  expect(await h.decide(1)).toMatchObject({ status: "hold" });
  expect(h.wire.mock.calls.map(([url]) => String(url))).toEqual(["https://api.typesafe.ai/v1/systemone"]);
});

it.each([
  ...[0, -1, Number.NaN, undefined].map((daily) => [daily, 1, "Enter a daily limit above $0."] as const),
  ...[0, undefined].map((max) => [5, max, "Enter the most one decision call can cost."] as const),
  [5, 6, "The per-call maximum is above the daily limit."] as const,
])(
  "refuses $%s a day with $%s a call and leaves the proposal open", async (dailyUsd, decisionMaxUsd, message) => {
    const h = await harness();
    const before = await h.toml();
    const p = await h.propose();
    await expect(h.approve(p, spendGrants, { dailyUsd, decisionMaxUsd })).rejects.toThrow(message);
    expect((await h.status(p.id)).status).toBe(p.status);
    expect(await h.toml()).toBe(before);
    expect(await h.decide(1)).toMatchObject({ status: "hold" });
    expect(h.wire).not.toHaveBeenCalled();
  });

it("admits concurrent decisions only up to the shared limit", async () => {
  const h = await harness();
  await approveFive(h);
  const results = await Promise.all([1, 2, 3, 4, 5].map(h.decide));
  expect(results.filter((entry) => entry.status === "assessed")).toHaveLength(2);
  expect(h.wire).toHaveBeenCalledTimes(2);
  expect(h.spent()).toBe(4);
});

it("keeps a failed or interrupted call reserved and refuses to repeat it after restart", async () => {
  const h = await harness();
  await approveFive(h);
  h.wire.mockImplementationOnce(async () => { throw new Error("connection reset"); });
  expect(await h.decide(1)).toMatchObject({ status: "hold", reservedUsd: 2 });
  expect(h.wire).toHaveBeenCalledTimes(1);
  expect(h.spent()).toBe(2);
  h.restart();
  expect(await h.decide(1)).toMatchObject({ status: "hold", reason: expect.stringContaining("already claimed") });
  expect(h.wire).toHaveBeenCalledTimes(1);
  expect(h.spent()).toBe(2);
  // The approval and the balance both survived.
  expect(await h.decide(2)).toMatchObject({ status: "assessed" });
  expect(await h.decide(3)).toMatchObject({ status: "hold", reason: "Insufficient decision budget." });
  expect(h.wire).toHaveBeenCalledTimes(2);
});

it("restores the limit at 00:00 UTC without reviving yesterday's claim", async () => {
  const h = await harness();
  vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 2, 23, 50) });
  await approveFive(h);
  await h.decide(1);
  await h.decide(2);
  expect(await h.decide(3)).toMatchObject({ status: "hold" });
  vi.setSystemTime(Date.UTC(2026, 0, 3, 0, 1));
  h.restart();
  expect(h.spent()).toBe(0);
  expect(await h.decide(3)).toMatchObject({ status: "assessed" });
  expect(await h.decide(1)).toMatchObject({ status: "hold", reason: expect.stringContaining("already claimed") });
  expect(h.wire).toHaveBeenCalledTimes(3);
});

it("withdraws decision calls when the account changes and keeps the day's charges", async () => {
  const h = await harness();
  await approveFive(h);
  await h.decide(1);
  await h.edit((await h.toml()).replace('jev_api_key_id = "ak_jevfirst"', 'jev_api_key_id = "ak_jevsecond"'));
  expect((await h.snapshot()).decisionCalls).toBeUndefined();
  expect(await h.decide(2)).toMatchObject({ status: "hold" });
  expect(h.wire).toHaveBeenCalledTimes(1);
  const p = await h.propose();
  expect(p.plan.spending).toMatchObject({ currentDailyUsd: 5, decision: { enabled: false } });
  // A new account shares the project's limit instead of starting another one.
  await h.approve(p, ["decision_calls"], { decisionMaxUsd: 2 });
  expect(await h.decide(2)).toMatchObject({ status: "assessed" });
  expect(await h.decide(3)).toMatchObject({ status: "hold", reason: "Insufficient decision budget." });
});

it("refuses an approval made stale by an account, limit or policy change", async () => {
  for (const change of [
    (h: Harness) => h.toml().then((toml) => h.edit(toml.replace('jev_api_key_id = "ak_jevfirst"', 'jev_api_key_id = "ak_jevsecond"'))),
    (h: Harness) => h.toml().then((toml) => h.edit(toml + "daily_spend_usd = 1\n")),
    async (h: Harness) => { h.machine.policy = "---\nautopilot:\n  daily_spend_usd: 1\n---\n"; },
  ]) {
    const h = await harness();
    const p = await h.propose();
    await change(h);
    const before = await h.toml();
    expect((await h.approve(p, spendGrants, { dailyUsd: 5, decisionMaxUsd: 1 })).status).toBe("stale");
    expect(await h.toml()).toBe(before);
    expect(await h.decide(1)).toMatchObject({ status: "hold" });
    expect(h.wire).not.toHaveBeenCalled();
  }
});

it("enforces a narrower machine limit and shows it before approval", async () => {
  const h = await harness(jevModels() + accounts + project("daily_spend_usd = 3\n"));
  const p = await h.propose();
  expect(p.plan.spending?.limits).toEqual([{ source: "machine", usd: 3 }]);
  await expect(h.approve(p, spendGrants, { dailyUsd: 5, decisionMaxUsd: 4 })).rejects.toThrow("above the daily limit");
  const result = await approveFive(h);
  expect(value(result, "effectiveSpendUsd")).toBe(3);
  expect(await h.decide(1)).toMatchObject({ status: "assessed" });
  expect(await h.decide(2)).toMatchObject({ status: "hold" });
  expect(h.wire).toHaveBeenCalledTimes(1);
});

it("gives decision calls no coding, publication or merge authority", async () => {
  const h = await harness();
  const result = await approveFive(h);
  expect(value(result, "costsConfirmed")).toBe(false);
  const calls = (await h.snapshot()).decisionCalls!;
  expect(await h.authority().readAutomation(key, threadRef)).toBeUndefined();
  for (const kind of ["investigation", "review", "repair", "fallback"] as const) {
    await expect(h.authority().reserveSpend({
      projectKey: key, threadRef, planDigest: calls.planDigest, claimId: kind, maxUsd: 0.01, kind,
    })).rejects.toThrow("paused");
  }
  expect(await h.authority().readPublicationAuthority({
    publication: {}, threadBackend: "codex", threadId: "worker", threadRef, projectKey: key, repository: "owner/repo",
  } as never)).toBe("blocked");
  expect(h.spent()).toBe(0);
});
