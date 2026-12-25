import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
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
import { factorySetupModelCatalog, type factoryModelChoices, type FactorySetupEnvironment } from "../factory/factory-project-setup";
import { factoryProjectDispatchHolds } from "../factory/factory-dispatch-readiness";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { StateDb } from "../state/state-db";
import { emitCompletedTurn, MockBackendClient, nonRepositoryCwd } from "./helpers/backend-registry-fixture";
import { setupProvider, setupWorkerReads } from "./helpers/setup-worker-host";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

import { FACTORY_PR_LATE_SKILLS } from "@pwragent/shared/factory-workflow";
import { factoryDecisionBinding } from "../settings/factory-project-automation";
import { handleFactoryProjectSetup, type FactoryProjectSetupPorts } from "../factory/factory-agent-tools-service";
import { factoryWorkerGrants } from "../factory/factory-worker-grants";

it("configures a 1.6.37 PR Late project over MCP and rechecks the grouped operator approval", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("setup-conversation-");
  const db = StateDb.open(dbPath);
  const overlay = new SqliteOverlayStore(db);
  const roles = new AssignedAgentStore(db, () => true);
  const codexClient = new MockBackendClient({ threads: [], startTurnResults: [
    { threadId: "worker", turnId: "configure" },
    { threadId: "origin", turnId: "ask" },
    { threadId: "origin", turnId: "report" },
  ] });
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore: overlay, threadTitleGenerationService: null,
  });
  registry.assignedAgents = new DesktopAssignedAgents(registry, roles);
  Object.assign(codexClient, setupWorkerReads(setupProvider("restricted")));
  vi.spyOn(codexClient, "startThread").mockResolvedValueOnce({ threadId: "worker" }).mockResolvedValueOnce({ threadId: "origin" })
    .mockResolvedValue({ threadId: "restricted" });
  const client = new Client({ name: "ordinary-thread", version: "1" });
  const projectKey = "directory:" + canonicalizeNavigationPath(nonRepositoryCwd);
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

[[factory.projects]]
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
`;
  const configPath = path.join(tempDir, "config.toml");
  await writeFile(configPath, header);
  const settings = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
  const save = vi.spyOn(settings, "write");
  const binding = () => factoryDecisionBinding(false, settings.read("models"), settings.read("apiKeys").keys);
  const catalog = [{
    kind: "codex" as const, available: true, account: { accountId: "private-coding-owner", planType: "pro" },
    launchpadOptions: { models: ["code", "inspect", "backup"].map(id => ({
      id, supportsReasoning: true, reasoningEfforts: ["high", "low"], contextWindow: 200000,
    })) },
  }];
  // Claude is installed, but its last turn completed and closed the session that verified its account.
  const closedClaude = { kind: "claude" as const, available: true, launchpadOptions: { models: [{ id: "opus" }] } };
  const threadRef = "pwragent://thread/implementer?backend=claude";
  let ownership: FactorySetupEnvironment["ownership"] = { complete: true, warnings: [] };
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
    directory: nonRepositoryCwd, origin: { host: "github.com", owner: "example", repo: "fixture" },
    ...parseFactoryPolicy(undefined, { ref: "origin/main", commitOid: "a".repeat(40), found: false },
      settings.read("factory").projectPolicies?.[projectKey]),
  });
  const configure = "configure_factory_project_workflow";
  const ports: FactoryProjectSetupPorts = {
    readRegisteredPolicy, environment, listSkills: async () => [], readLoopConfig: () => undefined,
    linearDiscovery: () => "missing", enroll: async () => { throw new Error("Unexpected enrollment"); },
    readLibrary: () => settings.read("factory").workflowLibrary!,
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
  const backend = "codex";
  async function connect(connection: Client, agent: boolean) {
    const { threadId } = await registry.startThread({
      backend, cwd: nonRepositoryCwd, executionMode: "full-access",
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
  try {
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
    ownership = { complete: false, warnings: [denied] };
    expect((await plain.call("setup_discover", request)).structuredContent).toMatchObject({
      plan: { prerequisites: expect.arrayContaining([expect.objectContaining({ grant: "semi_auto", reason: denied })]) },
    });
    ownership = { complete: true, warnings: [] };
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
  } finally {
    registry.setupProposalOperator = undefined;
    await client.close();
    await worker.close();
    await registry.close();
    settings.dispose();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});
