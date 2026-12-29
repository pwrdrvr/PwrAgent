import type { SetupProposal, SetupProposalOperator } from "@pwragent/shared/setup-proposal";
import { ResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { desktopSetupProposals } from "../factory/setup-proposal-owner";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { projectSetupSnapshot } from "../factory/factory-project-setup";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import { StateDb } from "../state/state-db";
import { emitCompletedTurn, MockBackendClient, nonRepositoryCwd } from "./helpers/backend-registry-fixture";
import { setupProvider, setupWorkerReads } from "./helpers/setup-worker-host";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("takes an ordinary MCP request through a durable one-use approval and reports the actual TOML after restart", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-conversation-");
  const db = StateDb.open(dbPath);
  const overlay = new SqliteOverlayStore(db);
  const roles = new AssignedAgentStore(db, () => true);
  const codexClient = new MockBackendClient({ threads: [], startTurnResults: [
    { threadId: "origin", turnId: "configure" },
    { threadId: "origin", turnId: "report" },
  ] });
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore: overlay, threadTitleGenerationService: null,
  });
  registry.assignedAgents = new DesktopAssignedAgents(registry, roles);
  Object.assign(codexClient, setupWorkerReads(setupProvider("restricted")));
  const start = vi.spyOn(codexClient, "startThread").mockResolvedValueOnce({ threadId: "origin" })
    .mockResolvedValue({ threadId: "restricted" });
  const wake = vi.spyOn(registry, "deliverOwnerWakeup");
  const client = new Client({ name: "ordinary-thread", version: "1" });
  const projectKey = "directory:" + canonicalizeNavigationPath(nonRepositoryCwd);
  const initial = '# Keep my settings\n[factory]\nrequire_exact_head_review = false\n\n[[factory.projects]]\n'
    + "project_key = " + JSON.stringify(projectKey) + '\ntracked = true\nworkflow = "pr-early"\n';
  const configPath = path.join(tempDir, "config.toml");
  await writeFile(configPath, initial);
  const settings = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
  const save = vi.spyOn(settings, "write");
  const registered = {
    directory: nonRepositoryCwd, origin: { host: "github.com", owner: "example", repo: "fixture" },
    ...parseFactoryPolicy(undefined, { ref: "origin/main", commitOid: "a".repeat(40), found: false }),
  };
  const environment = () => ({
    owner: { instanceId: "fixture", label: "Fixture" }, ownership: { complete: true, warnings: [] },
    localOnly: false, localThreadRefs: [], repositoryKey: "github.com/example/fixture",
    config: settings.read("factory"), modelPlan: () => ({ digest: "test", summaries: [], holds: [] }),
  });
  let installedSkills: string[] = [];
  const engine = createFactorySetupReconciler({
    readRegisteredPolicy: async () => registered,
    environment: async () => environment(),
    head: async () => "b".repeat(40), skills: async () => installedSkills,
    async save({ assignment, revision, grants, decisionRevision, preserveTracking, fleetScope }) {
      await settings.write({ factory: { projectWorkflow: { projectKey, assignment } } }, ["factory"], {
        expectedFactoryRevision: revision, fleetScope, operatorGrants: grants, expectedDecisionRevision: decisionRevision,
        operatorTracking: preserveTracking,
      });
    },
  });
  let receipts = StateDb.open(dbPath);
  function connectOwner() {
    const service = desktopSetupProposals(registry, new SetupProposalStore(receipts), overlay, engine,
      () => ({ instanceId: "fixture", machineId: "local" }));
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
      { type: "text", text: "Configure PwrAgnt on this machine once. On finished local branches with signed commits, "
        + "run model-based-bug-hunt, ge-deterministic-simulation-testing and ge-scaling-audit, fix, independently "
        + "review with auto-fix, rebase if needed, verify before opening a single ready PR. Handle CI flakes/regressions "
        + "and conflicts, route cheap classifications to Jev, keep merge observation-only unless explicitly approved." },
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
    const tools = (await client.listTools()).tools.map(tool => tool.name).filter(name => name.startsWith("setup_"));
    expect(tools).toEqual(["setup_discover", "setup_request", "setup_status"]);
    const uri = "skill://setup/SKILL.md";
    const manifests = await client.request({ method: "skills/list" }, ResultSchema);
    expect(manifests.skills).toContainEqual(expect.objectContaining({ uri }));
    expect((await client.listResources()).resources).toContainEqual(expect.objectContaining({ uri }));
    const skill = (await client.readResource({ uri })).contents[0];
    for (const name of tools) expect(skill).toMatchObject({ text: expect.stringContaining(name) });
    expect((await call("setup_discover")).structuredContent).toMatchObject({ agent: null, plan: { projectKey } });
    const request = await call("setup_request", { projectKey });
    const proposals = await operator.list();
    expect(proposals).toHaveLength(1);
    const [pending] = proposals;
    expect((await call("setup_request", { projectKey })).structuredContent).toEqual({ ...pending, preview: expect.any(Object) });
    expect(await operator.list()).toEqual(proposals);
    expect(request.structuredContent).toEqual({ ...pending, preview: expect.any(Object) });
    expect(pending!.plan.requiredGrants).toContain("pr_late");
    expect(registry.getNavigationPendingRequestThreadKeysByKind().approvalRequestThreadKeys.has("codex:" + threadId)).toBe(true);
    expect((await call("setup_request", { projectKey, action: "approve" })).isError).toBe(true);
    expect((await call("setup_approve", { proposalId: pending!.id })).isError).toBe(true);
    expect((await operator.list())[0]).toMatchObject({
      id: pending!.id, status: pending!.status, selfApprovalRefused: true, approvedGrants: [],
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(save).not.toHaveBeenCalled();
    await emitCompletedTurn(registry, backend, threadId, turnId);
    const decision = { id: pending!.id, version: pending!.version, action: "approve", grants: ["pr_late"] } as const;
    const result = await operator.decide({ ...decision, grants: [...decision.grants] });
    expect(result.status).toBe("partial");
    expect(settings.read("factory").workflowLibrary?.assignments[projectKey]?.workflowId).toBe("pr-late");
    const config = await readFile(configPath, "utf8");
    expect(config).toContain('workflow = "pr-late"');
    // Re-open the saved assignment and resolve the effective workflow against repository policy.
    // The available-skill inventory above is deliberately empty. It cannot prove step content.
    const fresh = new DesktopConfigStore({ configPath, storage: new DurableConfigSnapshotStore(db) });
    try {
      const saved = projectSetupSnapshot(projectKey, { ...environment(), config: fresh.read("factory") }, registered);
      expect(saved.workflow.workflowId).toBe("pr-late");
      expect(saved.workflow.steps.map(step => [step.id, step.kind, step.enabled, step.gate])).toEqual([
        ["commit", "commit", true, "auto"], ["investigate", "prompt", true, "auto"],
        ["review", "review", true, "auto"], ["rebase", "rebase", true, "auto"],
        ["verify", "verify", true, "auto"], ["open_pr", "open_pr", true, "ask"],
      ]);
      const [commit, investigate, review, , , publish] = saved.workflow.steps;
      expect(commit).toMatchObject({ autoCommitIdleMin: null });
      expect(investigate).toMatchObject({ when: "always" });
      // A newly discovered repository can supply a more specific skill set
      // by dispatch time. The saved instruction must not hard-code fallback names.
      expect(investigate?.kind === "prompt" && investigate.text).toContain("three selected project audits");
      expect(pending!.plan.info).toContainEqual({
        setting: "Project audit catalog",
        value: expect.stringContaining("missing model-based-bug-hunt, ge-deterministic-simulation-testing, ge-scaling-audit"),
      });
      expect(investigate?.kind === "prompt" && investigate.text).toContain("commit signed fixes locally");
      expect(review).toMatchObject({ resolveFindings: true, fixRounds: 2 });
      expect(publish).toMatchObject({ draft: false });
      expect(saved.openPrAuthority).toBe("ask");
    } finally {
      fresh.dispose();
    }
    expect(config).toContain("# Keep my settings");
    expect(config).toContain("require_exact_head_review = false");
    expect(result.outcome?.readback).toContainEqual({ setting: "workflowId", value: "pr-late" });
    expect(registry.getNavigationPendingRequestThreadKeysByKind().approvalRequestThreadKeys.has("codex:" + threadId)).toBe(false);
    expect(result.agent?.threadId).toBe("restricted");
    expect(roles.tools(result.agent!)).toEqual([]);
    expect(result.deliveryFailed).toBeUndefined();
    expect(codexClient.startTurnCalls).toHaveLength(2);
    expect(codexClient.lastStartTurnParams).toMatchObject({
      threadId, input: [{ type: "text", text: expect.stringContaining("setup_status") }],
    });
    await registry.publishLocalEvent({
      backend, notification: { method: "turn/started", params: { threadId, turnId: "report", turn: { id: "report" } } },
    });
    receipts.close();
    receipts = StateDb.open(dbPath);
    const restarted = connectOwner();
    expect(await restarted.decide({ ...decision, grants: [...decision.grants] })).toEqual(result);
    expect((await call("setup_status", { proposalId: result.id })).structuredContent).toEqual({ ...result, preview: expect.any(Object) });
    expect((await call("setup_discover")).structuredContent).toMatchObject({ agent: result.agent });
    expect(start).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledOnce();
    expect(codexClient.startTurnCalls).toHaveLength(2);
    expect(wake.mock.calls[0]![0]).toMatchObject({ ...identity, text: expect.stringContaining(result.id) });
    // The remainder still offers a spending choice. Once it is open, checking again keeps the same request.
    const reopened = await restarted.decide({ action: "refresh", id: result.id, version: result.version });
    expect(reopened).toMatchObject({ version: 2, status: "blocked", approvedGrants: [], applied: { version: 1 } });
    expect(await restarted.decide({ action: "refresh", id: result.id, version: 2 })).toEqual(reopened);
    // A queued report can run after the operator has requested a new plan.
    installedSkills = ["model-based-bug-hunt"];
    const refreshed = await restarted.decide({ action: "refresh", id: result.id, version: 2 });
    expect(refreshed.version).toBe(3);
    receipts.close();
    receipts = StateDb.open(dbPath);
    connectOwner();
    const statusAt = (version: number) => call("setup_status", { proposalId: result.id, version });
    expect((await statusAt(1)).structuredContent).toEqual({ ...result, preview: expect.any(Object) });
    expect((await statusAt(3)).structuredContent).toEqual({ ...refreshed, preview: expect.any(Object) });
    expect((await statusAt(4)).isError).toBe(true);
    expect((await call("setup_status", { proposalId: result.id })).structuredContent).toEqual({ ...refreshed, preview: expect.any(Object) });
    expect(wake.mock.calls[0]![0].text).toContain("setup_status with proposalId " + result.id + " and version 1");
    expect(await registry.getThreadAgentMetadata(identity)).toBeUndefined();
  } finally {
    registry.setupProposalOperator = undefined;
    await client.close();
    await registry.close();
    settings.dispose();
    receipts.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("marks a thread for approval only while its request holds a change the operator can approve", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-approval-key-");
  const db = StateDb.open(dbPath);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }), overlayStore: new SqliteOverlayStore(db), threadTitleGenerationService: null,
  });
  const listeners = new Set<() => void>();
  let rows: SetupProposal[] = [];
  const show = (blocked: SetupProposal["plan"]["requiredGrants"]) => {
    rows = [{
      id: "setup", version: 7, origin: { backend: "codex", threadId: "origin" }, agent: null, createdAt: 1,
      expiresAt: Date.now() + 60_000, status: "blocked", approvedGrants: [],
      plan: {
        projectKey: "directory:/fixture", instanceId: "fixture", revision: "1", head: "a", changes: [],
        requiredGrants: ["semi_auto", "open_ready_pr"], prerequisites: blocked.map((grant) => ({ grant, reason: "Missing" })),
      },
    }];
    listeners.forEach((listener) => listener());
  };
  const waiting = () => registry.getNavigationPendingRequestThreadKeysByKind().approvalRequestThreadKeys.has("codex:origin");
  const list = vi.fn(async () => rows);
  registry.setupProposalOperator = {
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    list, decide: async () => { throw new Error("Nothing decides in this test."); },
  } satisfies SetupProposalOperator;
  try {
    show(["semi_auto"]);
    await vi.waitFor(() => expect(waiting()).toBe(true));
    show(["semi_auto", "open_ready_pr"]);
    await vi.waitFor(() => expect(waiting()).toBe(false));
    // Resolving one input makes the request actionable again.
    show(["open_ready_pr"]);
    await vi.waitFor(() => expect(waiting()).toBe(true));
  } finally {
    registry.setupProposalOperator = undefined;
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it.each([
  ["pending", []], ["blocked", ["semi_auto"]], ["blocked", ["semi_auto", "open_ready_pr"]],
] as const)("reads an unattended %s request again when it expires, with %j held", async (status, held) => {
  const { dbPath, tempDir } = createTempStateDb("setup-expiry-timer-");
  const db = StateDb.open(dbPath);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }), overlayStore: new SqliteOverlayStore(db), threadTitleGenerationService: null,
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  try {
    const expiresAt = Date.now() + 60_000;
    // The owner settles an overdue request, and tells its thread, only when it is read.
    let settled = false;
    const row: SetupProposal = {
      id: "setup", version: 1, origin: { backend: "codex", threadId: "origin" }, agent: null, createdAt: 1, expiresAt, status,
      approvedGrants: [],
      plan: {
        projectKey: "directory:/fixture", instanceId: "fixture", revision: "1", head: "a", changes: [],
        requiredGrants: ["semi_auto", "open_ready_pr"], prerequisites: held.map((grant) => ({ grant, reason: "Missing" })),
      },
    };
    registry.setupProposalOperator = {
      subscribe: () => () => {},
      list: async () => {
        settled ||= Date.now() >= expiresAt;
        return [settled ? { ...row, status: "expired" } : row];
      },
      decide: async () => { throw new Error("Nothing decides in this test."); },
    } satisfies SetupProposalOperator;
    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(settled).toBe(true);
  } finally {
    vi.useRealTimers();
    registry.setupProposalOperator = undefined;
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
