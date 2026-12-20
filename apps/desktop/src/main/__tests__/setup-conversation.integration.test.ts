import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { createSetupProposalService, type SetupPorts } from "@pwragent/owner-core/setup-proposal-service";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import type { SetupProposal } from "@pwragent/shared/setup-proposal";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import { factoryProjectWorkflowEdits, readFactoryWorkflowLibrary } from "../settings/factory-workflow-config";
import { applyTomlEdits, parseTomlTables } from "../settings/toml-editor";
import { StateDb } from "../state/state-db";
import { createOverlayStoreMock, MockBackendClient, nonRepositoryCwd } from "./helpers/backend-registry-fixture";
import { setupOwner } from "./helpers/factory-setup";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("takes an ordinary MCP request through a durable one-use approval and reports the actual TOML after restart", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-conversation-");
  let db = StateDb.open(dbPath);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }), overlayStore: createOverlayStoreMock(),
    threadTitleGenerationService: null,
  });
  const client = new Client({ name: "ordinary-thread", version: "1" });
  const projectKey = "directory:" + nonRepositoryCwd;
  let config = '# Keep my settings\n[factory]\nrequire_exact_head_review = false\n\n[[factory.projects]]\n'
    + "project_key = " + JSON.stringify(projectKey) + '\ntracked = true\nworkflow = "pr-early"\n';
  const table = () => parseTomlTables(config, "config.toml").factory;
  const env = setupOwner(() => readFactoryWorkflowLibrary(table()));
  const save = vi.fn(async ({ assignment, grants }) => {
    config = applyTomlEdits(config, factoryProjectWorkflowEdits(table(), projectKey, assignment, undefined, grants));
  });
  const engine = createFactorySetupReconciler({
    readRegisteredPolicy: async () => ({
      directory: nonRepositoryCwd, origin: { host: "github.com", owner: "example", repo: "fixture" },
      ...parseFactoryPolicy(undefined, { ref: "origin/main", commitOid: "a".repeat(40), found: false }),
    }),
    environment: async () => ({ ...await env.environment(projectKey), repositoryKey: "github.com/example/fixture" }),
    head: async () => "b".repeat(40), skills: async () => [], save,
  });
  const agent = { backend: "codex", threadId: "restricted", name: "Setup Agent", stamp: "empty-tools" } as const;
  const create = vi.fn(async () => agent);
  const resume = vi.fn(async (_proposal: SetupProposal) => {});
  function connectOwner() {
    const ports: SetupPorts = {
      store: new SetupProposalStore(db), now: Date.now, alive: () => true,
      owner: () => ({ instanceId: "fixture", machineId: "local" }),
      origin: (ref, project) => project === projectKey ? registry.getCachedNavigationThread(ref) : undefined,
      candidate: async () => create.mock.calls.length ? agent : null,
      create, inspect: async ref => ref.threadId === agent.threadId ? agent : null, resume,
      plan: key => engine.plan(key), apply: (...args) => engine.apply(...args),
    };
    const service = createSetupProposalService(ports);
    registry.setupProposalOperator = service.operator;
    registry.setSetupProposals(service.requester);
    return service.operator;
  }
  try {
    const operator = connectOwner();
    const backend = "codex";
    const { threadId } = await registry.startThread({ backend, cwd: nonRepositoryCwd });
    const identity = { backend, threadId } as const;
    const { turnId } = await registry.startTurn({ ...identity, input: [
      { type: "text", text: "Configure PwrAgnt on this machine once. Use PR Late. Observe merge only." },
    ] });
    await registry.publishLocalEvent({
      backend, notification: { method: "turn/started", params: { threadId, turnId, turn: { id: turnId } } },
    });
    const { server } = await registry["agentToolMcpServer"]!.registerClient(identity);
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) },
    }));
    const call = (name: string, args = {}) => client.callTool({ name, arguments: args, _meta: { threadId } });
    expect(await registry.getThreadAgentMetadata(identity)).toBeUndefined();
    expect((await call("setup_discover")).structuredContent).toMatchObject({ agent: null, plan: { projectKey } });
    const request = await call("setup_request", { projectKey });
    const [pending] = await operator.list();
    expect(request.structuredContent).toEqual(pending);
    expect(pending!.plan.requiredGrants).toContain("pr_late");
    expect(registry.getNavigationPendingRequestThreadKeysByKind().approvalRequestThreadKeys.has("codex:" + threadId)).toBe(true);
    expect((await call("setup_request", { projectKey, action: "approve" })).isError).toBe(true);
    expect(create).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    const decision = { id: pending!.id, version: pending!.version, action: "approve", grants: ["pr_late"] } as const;
    const result = await operator.decide({ ...decision, grants: [...decision.grants] });
    expect(result.status).toBe("partial");
    expect(readFactoryWorkflowLibrary(table()).assignments[projectKey]?.workflowId).toBe("pr-late");
    expect(config).toContain("# Keep my settings");
    expect(config).toContain("require_exact_head_review = false");
    expect(result.outcome?.readback).toContainEqual({ setting: "workflowId", value: "pr-late" });
    expect(registry.getNavigationPendingRequestThreadKeysByKind().approvalRequestThreadKeys.has("codex:" + threadId)).toBe(false);
    db.close();
    db = StateDb.open(dbPath);
    const restarted = connectOwner();
    expect(await restarted.decide({ ...decision, grants: [...decision.grants] })).toEqual(result);
    expect((await call("setup_status", { proposalId: result.id })).structuredContent).toEqual(result);
    expect(create).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledOnce();
    expect(resume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ origin: identity, id: result.id }));
    expect(await registry.getThreadAgentMetadata(identity)).toBeUndefined();
  } finally {
    registry.setupProposalOperator = undefined;
    await client.close();
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
