import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { desktopSetupProposals } from "../factory/setup-proposal-owner";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { projectSetupSnapshot, factorySetupModelCatalog, type factoryModelChoices, type FactorySetupEnvironment } from "../factory/factory-project-setup";
import { factoryProjectDispatchHolds } from "../factory/factory-dispatch-readiness";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { StateDb } from "../state/state-db";
import { emitCompletedTurn, MockBackendClient, nonRepositoryCwd } from "./helpers/backend-registry-fixture";
import { setupProvider, setupWorkerReads } from "./helpers/setup-worker-host";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { createFactoryAutomaticScheduler } from "../factory-automatic-scheduler";
import { factoryLaunchAuthority } from "../factory/factory-launch-authority";
import { createOwnerFactoryLaunchReview } from "../factory/factory-launch-review-runtime";
import { factoryRuleOperation } from "../factory-routing";
import { TurnRoutingService } from "../turn-routing";
import { TurnRoutingStore } from "../storage/turn-routing-storage";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { checkout } from "./helpers/factory-launch-checkout";
import { FACTORY_PR_LATE_SKILLS } from "@pwragent/shared/factory-workflow";
import { factoryDecisionBinding } from "../settings/factory-project-automation";
import { handleFactoryProjectSetup, type FactoryProjectSetupPorts } from "../factory/factory-agent-tools-service";
import { factoryWorkerGrants } from "../factory/factory-worker-grants";

async function conversation(fresh = false) {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("setup-conversation-");
  const db = StateDb.open(dbPath);
  const overlay = new SqliteOverlayStore(db);
  const roles = new AssignedAgentStore(db, () => true);
  const repo = fresh ? checkout(tempDir) : undefined;
  const cwd = repo?.cwd ?? nonRepositoryCwd;
  const projectKey = "directory:" + canonicalizeNavigationPath(cwd);
  const branch = automaticFixture("auto_ready", projectKey);
  const models = ["code", "inspect", "backup"].map(id => ({
    id, label: id, current: id === "code", supportsReasoning: true, reasoningEfforts: ["high", "low"], contextWindow: 200000,
  }));
  const codexClient = new MockBackendClient({
    threads: fresh ? [{ id: branch.identity.threadId, source: "codex", title: "Implement", titleSource: "explicit",
      linkedDirectories: [{ id: cwd, kind: "local", label: "Repo", path: cwd }] }] : [],
    models,
    startTurnResults: [
      ...fresh ? [] : [{ threadId: "worker", turnId: "configure" }],
      { threadId: "origin", turnId: "ask" },
      { threadId: "origin", turnId: "report" },
      { threadId: branch.identity.threadId, turnId: "audit" },
    ],
  });
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore: overlay, threadTitleGenerationService: null,
  });
  registry.assignedAgents = new DesktopAssignedAgents(registry, roles);
  const provider = setupProvider("restricted", branch.identity.threadId);
  provider.cwd = cwd;
  Object.assign(codexClient, setupWorkerReads(provider));
  const start = vi.spyOn(codexClient, "startThread");
  if (!fresh) start.mockResolvedValueOnce({ threadId: "worker" });
  start.mockResolvedValueOnce({ threadId: "origin" })
    .mockResolvedValue({ threadId: "restricted" });
  const client = new Client({ name: "ordinary-thread", version: "1" });
  const header = `[models.decision]
jev_api_key_id = "ak_testaccount"
jev_model = "jev-latest"

[[api_keys.keys]]
id = "ak_testaccount"
provider = "typesafe"
name = "Fixture"
fingerprint = "fixture"
value_sha256_prefix = "abcdef12"
allowed_features = ["decision_jev"]
created_at = "2026-01-01"
updated_at = "2026-01-01"

${fresh ? "" : `[[factory.projects]]
project_key = ${JSON.stringify(projectKey)}
tracked = true
workflow = "pr-late"
open_pr_authority = "auto_ready"
automation_mode = "observe"
automation_paused = false
excluded_thread_refs = ["excluded"]
repair_authority = "auto_push"
merge_authority = "observe"
automation_spend_usd = 0
decision_model = "jev-latest"
`}
`;
  const configPath = path.join(tempDir, "config.toml");
  await writeFile(configPath, header);
  const settings = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
  const save = vi.spyOn(settings, "write");
  const binding = () => factoryDecisionBinding(false, settings.read("models"), settings.read("apiKeys").keys);
  const account = { type: "chatgpt" as const, accountId: "private-coding-owner", planType: "pro", requiresOpenaiAuth: true };
  const catalog = [{
    kind: "codex" as const, available: true, account, launchpadOptions: { models },
    rateLimits: [{ name: "Weekly", usedPercent: 50 }],
  }];
  // Claude is installed, but its last turn completed and closed the session that verified its account.
  const closedClaude = { kind: "claude" as const, available: true, launchpadOptions: { models: [{ id: "opus" }] } };
  const threadRef = fresh ? branch.item().threadRef : "pwragent://thread/implementer?backend=claude";
  const ownership = { complete: true, warnings: [] as string[] };
  const environment = async (): Promise<FactorySetupEnvironment> => ({
    owner: { instanceId: "fixture", label: "Fixture" }, ownership,
    localOnly: false, localThreadRefs: [threadRef], repositoryKey: "github.com/example/fixture",
    githubEnabled: true, recoveryEnabled: true, config: settings.read("factory"),
    jevModel: binding()?.model, decisionRevision: () => binding()?.accountRevision,
    ...factorySetupModelCatalog([...catalog, closedClaude], [binding()]),
    dispatchHolds: setup => factoryProjectDispatchHolds(setup, registry, [...catalog, closedClaude].map(entry => ({
      ...entry, capabilities: { startTurn: true, reviewRunner: entry.kind === "codex" },
    })) as never, 1),
  });
  const readRegisteredPolicy = async () => ({
    directory: cwd, origin: { host: "github.com", owner: "example", repo: "fixture" },
    ...parseFactoryPolicy(undefined, { ref: "origin/main", commitOid: "a".repeat(40), found: false },
      settings.read("factory").projectPolicies?.[projectKey]),
  });
  const configure = "configure_factory_project_workflow";
  const ports: FactoryProjectSetupPorts = {
    readRegisteredPolicy, environment, listSkills: async () => [], readLoopConfig: () => undefined,
    linearDiscovery: () => "missing", enroll: async () => { throw new Error("Unexpected enrollment"); },
    readLibrary: () => settings.read("factory").workflowLibrary ?? { workflows: [], snippets: [], assignments: {} },
    authorizedAgent: async caller => !!caller && caller.backend === "codex"
      && (await factoryWorkerGrants(registry, { backend: caller.backend, threadId: caller.threadId }, caller.turnId)).includes(configure),
    saveAssignment: async (key, assignment, expectedFactoryRevision, _tracking, expectedDecisionRevision) =>
      (await settings.write({ factory: { projectWorkflow: { projectKey: key, assignment } } }, ["factory"],
        { expectedFactoryRevision, expectedDecisionRevision })).values.factory.workflowLibrary!,
  };
  registry.setPwrAgentFactoryHandler(async request => {
    if (request.operation !== configure && request.operation !== "read_factory_project_setup") throw new Error("Unexpected operation");
    return handleFactoryProjectSetup(ports, request);
  });
  const engine = createFactorySetupReconciler({
    readRegisteredPolicy, environment, head: async () => "b".repeat(40), skills: async () => [...FACTORY_PR_LATE_SKILLS],
    async save({ assignment, revision, grants, decisionRevision, preserveTracking, fleetScope }) {
      await settings.write({ factory: { projectWorkflow: { projectKey, assignment } } }, ["factory"], {
        expectedFactoryRevision: revision, fleetScope, operatorGrants: grants, expectedDecisionRevision: decisionRevision,
        operatorTracking: preserveTracking,
      });
    },
  });
  const service = desktopSetupProposals(registry, new SetupProposalStore(db), overlay, engine,
    () => ({ instanceId: "fixture", machineId: "local" }));
  registry.setupProposalOperator = service.operator;
  registry.setSetupProposals(service.requester);
  const worker = new Client({ name: "factory-worker", version: "1" });
  const backend = "codex" as const;
  async function connect(connection: Client, agent: boolean) {
    const { threadId } = await registry.startThread({
      backend, cwd, executionMode: fresh ? "default" : "full-access",
      ...(agent ? { agent: { name: "Configurator", instructions: "Configure this project." } } : {}),
    });
    const identity = { backend, threadId } as const;
    const { turnId } = await registry.startTurn({ ...identity, input: [{ type: "text", text: "Set up Factory" }] });
    await registry.publishLocalEvent({
      backend, notification: { method: "turn/started", params: { threadId, turnId, turn: { id: turnId } } },
    });
    const { server } = await registry["agentToolMcpServer"]!.registerClient(identity);
    await connection.connect(new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) },
    }));
    const call = (name: string, args = {}) => connection.callTool({ name, arguments: args, _meta: { threadId } });
    return { call, threadId, turnId };
  }
  onTestFinished(async () => {
    registry.setupProposalOperator = undefined;
    await client.close();
    await worker.close();
    await registry.close();
    settings.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  });
  const readSetup = async () => projectSetupSnapshot(projectKey, await environment(), await readRegisteredPolicy());
  return { connect, client, worker, service, registry, db, projectKey, backend, configure, save, ownership,
    codexClient, branch, repo, readSetup, catalog, tempDir };
}


it("configures a 1.6.37 PR Late project over MCP and rechecks the grouped operator approval", async () => {
  const { connect, client, worker, service, registry, projectKey, backend, configure, save, ownership } = await conversation();
  const { call } = await connect(worker, true);
  const plain = await connect(client, false);
  const tools = (await worker.listTools()).tools;
  expect(tools.find(tool => tool.name === configure)?.inputSchema.properties).toHaveProperty("modelOptions");
  const read = () => call("read_factory_project_setup", { projectKey });
  const before = (await read()).structuredContent as {
    modelChoices: ReturnType<typeof factoryModelChoices>; revision: string;
  };
  expect(before).toMatchObject({ setupRoute: { canConfigure: true }, automation: {
    models: { decision: "jev-latest" }, spendUsd: 0, mode: "observe", repairAuthority: "auto_push",
  } });
  expect(JSON.stringify(before)).not.toMatch(/private-coding-owner|ak_testaccount/);
  const options = { accountRef: before.modelChoices.coding[0]!.accountRef, reasoningEffort: "high", contextWindow: 200000 };
  const args = {
    projectKey, action: "set_models", expectedRevision: before.revision, preview: true,
    models: { investigation: "inspect", review: "code", repair: "code", fallback: "backup", decision: "jev-latest" },
    modelOptions: { investigation: options, repair: options, fallback: { ...options, reasoningEffort: "low" },
      review: options, decision: { accountRef: before.modelChoices.decision[0]!.accountRef } },
  };
  expect((await plain.call(configure, args)).isError).toBe(true);
  for (const invalid of [{ reasoningEffort: "tiny" }, { contextWindow: 42 }, { accountRef: "0".repeat(64) }]) {
    expect((await call(configure, { ...args, modelOptions: { review: invalid } })).isError).toBe(true);
  }
  expect((await call(configure, { ...args, models: { review: "invented" }, modelOptions: {} })).isError).toBe(true);
  const dryRun = await measureSqliteWrites(() => call(configure, args));
  expectSqliteWriteBudget({ scenario: "factory-set-models-preview", writes: dryRun.writes,
    note: "Preview Factory models via MCP without persisting settings" });
  const preview = dryRun.result.structuredContent as { plan: { digest: string } };
  expect(before.modelChoices.awaitingSession).toEqual(["opus"]);
  expect(preview).toMatchObject({ dispatchHolds: expect.arrayContaining([expect.objectContaining({
    model: "inspect", roles: ["investigation"], threadBackend: "claude", threads: 1, alternatives: [],
    reason: "Implementing session is pinned to its provider.",
  })]) });
  expect((await call(configure, { ...args, models: { investigation: "opus" }, modelOptions: {} })).isError).toBe(true);
  expect(preview).toMatchObject({ automation: { models: args.models, modelOptions: args.modelOptions } });
  expect(save).not.toHaveBeenCalled();
  const update = { ...args, preview: false, expectedPlanDigest: preview.plan.digest };
  const commit = await measureSqliteWrites(() => call(configure, update));
  expectSqliteWriteBudget({ scenario: "factory-set-models-save", writes: commit.writes,
    note: "Save explicit Factory models via MCP and read back the effective owner plan" });
  expect(commit.result.structuredContent).toMatchObject({
    verified: true, automation: { models: args.models, modelOptions: args.modelOptions, spendUsd: 0, mergeAuthority: "observe" },
  });
  expect((await call(configure, update)).isError).toBe(true);
  const preferences = { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.4, semiAuto: true, autoMergeLow: true };
  const request = { projectKey, preferences };
  const denied = "Factory ownership inventory from laptop was denied (ERR_SCOPE_DENIED).";
  Object.assign(ownership, { complete: false, warnings: [denied] });
  expect((await plain.call("setup_discover", request)).structuredContent).toMatchObject({
    plan: { prerequisites: expect.arrayContaining([expect.objectContaining({ grant: "semi_auto", reason: denied })]) },
  });
  Object.assign(ownership, { complete: true, warnings: [] });
  expect((await plain.call("setup_discover", request)).structuredContent).toMatchObject({ plan: { preferences, prerequisites: [] } });
  const proposed = await plain.call("setup_request", request);
  const [pending] = await service.operator.list();
  expect(proposed.structuredContent).toMatchObject({ id: pending!.id, approvedGrants: [], plan: { preferences } });
  expect(save).toHaveBeenCalledOnce();
  await emitCompletedTurn(registry, backend, plain.threadId, plain.turnId);
  const result = await service.operator.decide({
    id: pending!.id, version: pending!.version, action: "approve",
    grants: [...pending!.plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
    spending: { dailyUsd: 5, decisionMaxUsd: 0.03, turnMaxUsd: 0.4 },
  });
  expect(result.outcome?.remaining).toEqual([]);
  expect(result.status).toBe("applied");
  expect((await read()).structuredContent).toMatchObject({
    effectiveMode: "semi_auto", openPrAuthority: "auto_ready", plan: { holds: [] }, decisionCalls: { maxUsd: 0.03 },
    automation: { mode: "live", spendUsd: 5, turnMaxUsd: 0.4, jevMaxUsd: 0.03, mergeAuthority: "observe",
      excludedThreadRefs: ["excluded"], models: args.models, modelOptions: args.modelOptions },
  });
  expect(save).toHaveBeenCalledTimes(2);
  for (const [dailyUsd, nextStep] of [[5, "none"], [6, "request"], [4, "request"]] as const) {
    const discovery = await call("setup_discover", { projectKey, preferences: { dailyUsd } });
    expect(discovery.structuredContent).toMatchObject({ preview: { nextStep } });
  }
  const saved = (await read()).structuredContent as { revision: string };
  const replacement = await call(configure, {
    projectKey, action: "assign_workflow", expectedRevision: saved.revision, preview: true, workflowId: "pr-late",
    automation: {
      mode: "observe", paused: false, excludedThreadRefs: ["excluded"], repairAuthority: "ask", mergeAuthority: "observe",
      spendUsd: 0, models: { review: "code" }, modelOptions: { review: options },
    },
  });
  expect(replacement.structuredContent).toMatchObject({ automation: { models: { review: "code" } } });
  expect(replacement.structuredContent).not.toHaveProperty("automation.models.fallback");
  expect(replacement.structuredContent).not.toHaveProperty("automation.modelOptions.fallback");
  // The tool schema emits accountRef last, while the TOML reader returns it first.
  const unchanged = await call(configure, {
    projectKey, action: "assign_workflow", expectedRevision: saved.revision, workflowId: "pr-late",
    automation: {
      mode: "live", paused: false, excludedThreadRefs: ["excluded"], repairAuthority: "auto_push", mergeAuthority: "observe",
      spendUsd: 5, models: args.models, modelOptions: args.modelOptions,
    },
  });
  expect(unchanged.structuredContent).toMatchObject({
    plan: { digest: preview.plan.digest, holds: [] },
    automation: { modelOptions: args.modelOptions, turnMaxUsd: 0.4, jevMaxUsd: 0.03 },
  });
});

it("takes an ordinary signed-in thread from one grouped subscription approval to a single PR Late dispatch", async () => {
  const { connect, client, registry, service, backend, projectKey, save, codexClient, branch, readSetup, catalog,
    repo, db, tempDir } = await conversation(true);
  const { call, threadId, turnId } = await connect(client, false);
  const initial = (await call("read_factory_project_setup", { projectKey })).structuredContent as {
    modelChoices: ReturnType<typeof factoryModelChoices>;
  };
  expect(initial).toMatchObject({
    setupRoute: { canConfigure: false }, tracked: false, codingBudget: { effectiveUnlimited: false },
  });
  expect(JSON.stringify(initial)).not.toMatch(/private-coding-owner|ak_testaccount/);
  const accountRef = initial.modelChoices.coding.find(choice => choice.model === "inspect")!.accountRef;
  const spending = { dailyUsd: 5, decisionMaxUsd: 0.03, codingBudgetMode: "unlimited" as const };
  const preferences = {
    ...spending, semiAuto: true,
    models: { investigation: "inspect", review: "code", repair: "code", decision: "jev-latest" },
    modelOptions: {
      investigation: { accountRef }, review: { accountRef }, repair: { accountRef },
      decision: { accountRef: initial.modelChoices.decision[0]!.accountRef },
    },
  };
  const request = { projectKey, preferences };
  expect((await call("setup_discover", request)).structuredContent).toMatchObject({
    plan: { preferences, prerequisites: [], spending: { codingTurns: { unlimitedEligible: true } } },
    preview: { nextStep: "request" },
  });
  expect((await call("setup_request", { ...request, grants: ["coding_turns"] })).isError).toBe(true);
  const proposed = await call("setup_request", request);
  const retry = await call("setup_request", request);
  const pending = await service.operator.list();
  expect(pending).toHaveLength(1);
  const { id, version, plan } = pending[0]!;
  for (const result of [proposed, retry]) expect(result.structuredContent).toMatchObject({ id, version, approvedGrants: [] });
  await emitCompletedTurn(registry, backend, threadId, turnId);
  const approve = { id, version, action: "approve" as const, spending };
  await expect(service.operator.decide({ ...approve, grants: plan.requiredGrants })).rejects.toThrow();
  expect(save).not.toHaveBeenCalled();
  const decide = () => service.operator.decide({
    ...approve, grants: [...plan.requiredGrants, "daily_spend", "decision_calls", "coding_turns"],
  });
  expect(await decide()).toMatchObject({ status: "applied", outcome: { remaining: [] } });
  // A lost acknowledgement must not reapply settings or issue a second report.
  await decide();
  expect(save).toHaveBeenCalledOnce();
  expect(codexClient.startTurnCallCount).toBe(2);
  await registry.publishLocalEvent({
    backend, notification: { method: "turn/started", params: { threadId, turnId: "report", turn: { id: "report" } } },
  });
  const status = await call("setup_status", { proposalId: id, version });
  expect(status.structuredContent).toMatchObject({
    status: "applied", outcome: { readback: expect.arrayContaining([
      { setting: "codingDollarLimitDisabled", value: true }, { setting: "unlimitedSpending", value: false },
    ]) },
  });
  const approved = await readSetup();
  expect(approved).toMatchObject({
    tracked: true, openPrAuthority: "auto_ready", workflow: { workflowId: "pr-late", prMode: "late" },
    effectiveMode: "semi_auto", automation: { mode: "live", spendUsd: 5, mergeAuthority: "observe", repairAuthority: "auto_push" },
    codingBudget: { effectiveUnlimited: true }, decisionCalls: { maxUsd: 0.03 }, plan: { holds: [] },
  });
  expect(approved.automation.turnMaxUsd).toBeUndefined();

  const { cwd, headOid, baseOid } = repo!;
  Object.assign(branch.checkout, { worktreePath: cwd, headOid });
  branch.git.baseTipCommit = baseOid;
  const providers = await registry.listBackends({ includeUnavailable: true });
  const codex = providers.backends.find(entry => entry.kind === "codex")!;
  vi.spyOn(registry, "listBackends").mockImplementation(async () => ({
    ...providers, backends: [{ ...codex, ...catalog[0]!, discoveryPending: false,
      capabilities: { ...codex.capabilities, startTurn: true, reviewRunner: true } }],
  }));
  vi.spyOn(registry, "listSkills").mockResolvedValue({ data: [{ cwd, skills: FACTORY_PR_LATE_SKILLS.map(name => ({ name })) }] });
  const routing = new TurnRoutingService(new TurnRoutingStore(db), undefined, async () => undefined, () => false);
  routing.factory = { registry, readSetup };
  const preview = () => factoryRuleOperation(routing, "routing_rule_test", {
    projectKey, threadRef: branch.item().threadRef, context: { backend, role: "investigation", stepKind: "prompt" },
  }, async () => true);
  expect(await preview()).toMatchObject({ effective: { model: "inspect", accountRef } });
  const store = new SqliteFactoryLaunchSpendStore(db);
  const authority = factoryLaunchAuthority({
    readSetup, store, leaseHeld: () => true, primaryRepository: async () => "github.com/example/fixture",
  });
  const reserveSpend = vi.fn(authority.reserveSpend);
  const owner = createOwnerFactoryLaunchReview(registry, tempDir, { reserveSpend, maxTurnUsd: () => undefined });
  const advance = vi.fn(owner.advance);
  const scheduler = createFactoryAutomaticScheduler({ ...branch.ports, owner: { ...owner, advance, readSetup } });
  onTestFinished(() => scheduler.dispose());
  const wake = async () => {
    scheduler.request();
    scheduler.request();
    await scheduler.drain();
    expect(branch.errors).toEqual([]);
  };
  const before = codexClient.startTurnCallCount;
  // A new overage reading holds the approved plan even though its digest has not changed.
  catalog[0]!.rateLimits.push({ name: "Extra usage", usedPercent: 5 });
  expect(await preview()).toMatchObject({ source: "held", diagnostics: [expect.stringMatching(/paid extra usage/i)] });
  await wake();
  catalog[0]!.rateLimits.pop();
  // An account switch between approval and the owner wake invalidates the cost binding.
  const account = catalog[0]!.account;
  const saved = account.accountId;
  account.accountId = "different";
  await wake();
  expect(codexClient.startTurnCallCount).toBe(before);
  expect(reserveSpend).not.toHaveBeenCalled();
  account.accountId = saved;
  await wake();
  expect(await advance.mock.results[0]?.value).toMatchObject({ status: "running", turnId: "audit" });
  await wake();
  expect(reserveSpend).toHaveBeenCalledOnce();
  expect(reserveSpend).toHaveBeenCalledWith(expect.objectContaining({ kind: "investigation", unlimitedCoding: true, maxUsd: 0 }));
  expect(codexClient.startTurnCallCount).toBe(before + 1);
  expect(codexClient.lastStartTurnParams).toMatchObject({ model: "inspect", cwd, threadId: branch.identity.threadId });
});
