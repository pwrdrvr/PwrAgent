import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { promptVersion } from "../saved-prompts/prompt-history";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import {
  describeTasks,
  FORBIDDEN_ROLE_WORKER_TOOLS,
  resolveConfigurableRoleTools,
  resolveRoleInstructions,
  roleChange,
} from "../assigned-agents/persona-directory";
import { PromptTemplateService } from "../saved-prompts/prompt-template-service";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const CHIEF_INSTRUCTION =
  "Triage unfinished work, delegate an independent review, then return the top three decisions with links.";
const CHIEF_INSTRUCTION_V2 =
  "Triage unfinished work, delegate an independent review, check blockers after restart, then return the top three decisions with links.";
const REVIEWER_INSTRUCTION =
  "Review the candidate change independently and return concrete findings with file links.";

const PROJECT_A = "directory:/work/project-alpha";
const PROJECT_B = "directory:/work/project-beta";

type RecordedTurnCall = {
  backend: string;
  threadId: string;
  input: Array<{ type: string; text?: string }>;
  routing?: Record<string, unknown>;
  messageOrigin?: Record<string, unknown>;
  executionMode?: string;
};

type RecordedWakeup = {
  backend: string;
  threadId: string;
  text: string;
  queueEntryId: string;
  title: string;
  reference: string;
};

function createHarness(db: StateDb, tempDir: string, options?: { turnPrefix?: string; threadPrefix?: string }) {
  const listeners = new Set<(event: AgentEvent) => void>();
  const threadSummaries = new Map<string, { projectKey?: string; title: string }>([
    ["codex:origin-alpha", { projectKey: PROJECT_A, title: "Alpha planning" }],
    ["codex:origin-beta", { projectKey: PROJECT_B, title: "Beta planning" }],
  ]);
  const threadExecutionModes = new Map<string, string>([
    ["codex:origin-alpha", "default"],
    ["codex:origin-beta", "default"],
  ]);
  const startedThreads: Array<{ threadId: string; cwd?: string; workMode?: string; executionMode?: string }> = [];
  const turnCalls: RecordedTurnCall[] = [];
  const wakeups: RecordedWakeup[] = [];
  let threadCounter = 0;
  let turnCounter = 0;

  let turnBehavior: (
    call: RecordedTurnCall,
    turnId: string,
    emit: (event: AgentEvent) => void,
  ) => Promise<void> = async (call, turnId, emit) => {
    emit({
      backend: call.backend,
      notification: {
        method: "item/completed",
        params: {
          threadId: call.threadId,
          turnId,
          item: { type: "agentMessage", id: `msg-${turnId}`, text: `Result for ${turnId}` },
        },
      },
    } as AgentEvent);
    emit({
      backend: call.backend,
      notification: {
        method: "turn/completed",
        params: { threadId: call.threadId, turnId, turn: { id: turnId, status: "completed" } },
      },
    } as AgentEvent);
  };

  const emit = (event: AgentEvent) => {
    for (const listener of listeners) listener(event);
  };

  const store = new AssignedAgentStore(db, () => true);
  const promptService = new PromptTemplateService(tempDir);

  const host = {
    buildAgentMessageOrigin: async (actor: { backend: string; threadId: string; turnId?: string }) => ({
      kind: "agent" as const,
      sourceThread: {
        backend: actor.backend,
        threadId: actor.threadId,
        turnId: actor.turnId,
        title: threadSummaries.get(`${actor.backend}:${actor.threadId}`)?.title ?? "Conversation",
      },
    }),
    getCachedThreadSummary: (ref: { backend: string; threadId: string }) =>
      threadSummaries.get(`${ref.backend}:${ref.threadId}`),
    resolveAgentCallerExecutionMode: async (ref: { backend: string; threadId: string }) =>
      threadExecutionModes.get(`${ref.backend}:${ref.threadId}`) ?? "default",
    getThreadAgentMetadata: async () => ({}),
    promptTemplateOwner: async (_actor: unknown, opts?: { projectPath?: string }) => ({
      service: opts?.projectPath ? new PromptTemplateService(tempDir, { projectPath: opts.projectPath }) : promptService,
    }),
    turnRouting: {},
    resolveThreadWorkspaceCwd: async (backend: string, threadId: string) =>
      threadSummaries.get(`${backend}:${threadId}`)?.projectKey?.replace(/^directory:/, "") ?? tempDir,
    getActiveTurnForThread: () => undefined,
    getThreadInfo: () => undefined,
    isThreadActiveForService: vi.fn(async () => true),
    interruptTurn: vi.fn(async () => undefined),
    startThread: vi.fn(async (params: { backend: string; cwd?: string; workMode?: string; executionMode?: string }) => {
      const threadId = `${options?.threadPrefix ?? "worker-"}${++threadCounter}`;
      startedThreads.push({ threadId, cwd: params.cwd, workMode: params.workMode, executionMode: params.executionMode });
      threadSummaries.set(`${params.backend}:${threadId}`, {
        projectKey: params.cwd ? `directory:${params.cwd}` : undefined,
        title: `Worker ${threadCounter}`,
      });
      threadExecutionModes.set(`${params.backend}:${threadId}`, params.executionMode ?? "default");
      return { backend: params.backend, threadId };
    }),
    startAssignedTurn: vi.fn(async (params: RecordedTurnCall) => {
      const turnId = `${options?.turnPrefix ?? "turn-"}${++turnCounter}`;
      turnCalls.push(params);
      void Promise.resolve().then(() => turnBehavior(params, turnId, emit));
      return { backend: params.backend, threadId: params.threadId, turnId };
    }),
    deliverOwnerWakeup: vi.fn(async (
      params: { backend: string; threadId: string; text: string },
      queueEntryId: string,
      title: string,
      reference: string,
    ) => {
      wakeups.push({ ...params, queueEntryId, title, reference });
    }),
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as DesktopBackendRegistry;

  const service = new DesktopAssignedAgents(host, store, tempDir);
  host.assignedAgents = service;

  return {
    store,
    service,
    promptService,
    host,
    startedThreads,
    turnCalls,
    wakeups,
    threadSummaries,
    threadExecutionModes,
    setTurnBehavior: (fn: typeof turnBehavior) => {
      turnBehavior = fn;
    },
  };
}

it("records the selected repository role version at operator admission", async () => {
  const { dbPath, tempDir } = createTempStateDb("role-receipt-");
  const db = StateDb.open(dbPath);
  const harness = createHarness(db, tempDir);
  try {
    const projectKey = "directory:" + canonicalizeNavigationPath(tempDir);
    const folder = path.join(tempDir, ".agents", "prompts");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "triage.md"), CHIEF_INSTRUCTION);
    const definition = { name: "Lead", slug: "lead", description: "Triage", mode: "singleton",
      scope: "project", projectKey, defaultBackend: "codex", defaultModel: "test-model",
      defaultReasoningEffort: "medium", instructionsTemplateId: "triage" } as const;
    const role = harness.store.upsert({ ...definition, toolAllowlist: [] });
    await harness.service.dispatchOperator({
      requestId: "receipt", roleId: role.id, updatedAt: role.updatedAt, task: "Check the release", projectKey,
    }, { registeredProjects: [projectKey], pwragentRoot: tempDir });
    await harness.service.waitForDispatch("receipt");
    harness.store.upsert({ ...definition, toolAllowlist: [], instructionsTemplateId: "replacement" });
    expect(harness.store.reflectionOutcomes(projectKey, Date.now())).toMatchObject([
      { template: "triage", templateVersion: promptVersion(CHIEF_INSTRUCTION) },
    ]);
    expect(JSON.stringify(db.raw.prepare("SELECT metadata FROM task_edges").all())).not.toContain(CHIEF_INSTRUCTION);
  } finally {
    harness.service.stop();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("executes the full BB-6 Chief of Staff journey with instructions, Reviewer delegation, exactly-once delivery, restart follow-up, and write budgets", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("chief-of-staff-");
  const db = StateDb.open(dbPath);
  try {
    const harness = createHarness(db, tempDir);
    const allowedGrantTools = new Set(resolveConfigurableRoleTools().map((tool) => tool.name));

    // 1. Save real BB-3 prompt templates for Chief of Staff and Reviewer.
    const chiefPrompt = await harness.promptService.upsert({
      name: "chief-of-staff-instructions",
      body: CHIEF_INSTRUCTION,
      description: "Chief of Staff instructions",
    });
    const reviewerPrompt = await harness.promptService.upsert({
      name: "independent-reviewer-instructions",
      body: REVIEWER_INSTRUCTION,
      description: "Independent reviewer instructions",
    });
    const promptNames = new Set([chiefPrompt.name, reviewerPrompt.name]);

    // Creating a role with non-empty toolAllowlist or forbidden tools must be rejected.
    expect(() =>
      roleChange(
        {
          action: "create",
          definition: {
            name: "Chief of Staff",
            slug: "chief-of-staff",
            description: "Standing triage and delegation",
            mode: "singleton",
            scope: "project",
            projectKey: PROJECT_A,
            defaultBackend: "codex",
            defaultModel: "test-model",
            defaultReasoningEffort: "medium",
            instructionsTemplateId: chiefPrompt.name,
            toolAllowlist: ["assigned_agent_dispatch"],
          },
        },
        [],
        [PROJECT_A, PROJECT_B],
        { availablePromptNames: promptNames, allowedGrantTools },
      ),
    ).toThrow(/Invalid role or scope/i);

    // Create Chief of Staff (standing, project-scoped, explicit empty allowlist) & Reviewer (per-task).
    const createChief = roleChange(
      {
        action: "create",
        definition: {
          name: "Chief of Staff",
          slug: "chief-of-staff",
          description: "Standing triage and delegation",
          mode: "singleton",
          scope: "project",
          projectKey: PROJECT_A,
          defaultBackend: "codex",
          defaultModel: "test-model",
          defaultReasoningEffort: "medium",
          instructionsTemplateId: chiefPrompt.name,
          toolAllowlist: [],
        },
      },
      [],
      [PROJECT_A, PROJECT_B],
      { availablePromptNames: promptNames, allowedGrantTools },
    );
    harness.store.changeRole(createChief.definition);
    const createReviewer = roleChange(
      {
        action: "create",
        definition: {
          name: "Independent Reviewer",
          slug: "independent-reviewer",
          description: "Per-task code and plan review",
          mode: "isolated",
          scope: "project",
          projectKey: PROJECT_A,
          defaultBackend: "codex",
          defaultModel: "test-model",
          defaultReasoningEffort: "medium",
          instructionsTemplateId: reviewerPrompt.name,
          toolAllowlist: [],
        },
      },
      harness.store.directory().roles,
      [PROJECT_A, PROJECT_B],
      { availablePromptNames: promptNames, allowedGrantTools },
    );
    harness.store.changeRole(createReviewer.definition);

    let chief = harness.store.directory().roles.find((r) => r.slug === "chief-of-staff")!;
    let reviewer = harness.store.directory().roles.find((r) => r.slug === "independent-reviewer")!;
    expect(chief.toolAllowlist).toEqual([]);
    expect(reviewer.toolAllowlist).toEqual([]);

    // Forbidden role-admin tools can never be granted to a role.
    for (const forbidden of FORBIDDEN_ROLE_WORKER_TOOLS) {
      expect(() =>
        roleChange(
          { action: "grant", id: chief.id, updatedAt: chief.updatedAt, tools: [forbidden] },
          harness.store.directory().roles,
          [PROJECT_A, PROJECT_B],
          { availablePromptNames: promptNames, allowedGrantTools },
        ),
      ).toThrow();
    }

    // Operator explicitly grants exact scoped tools to Chief & Reviewer (measure SQLite writes).
    const measure = async (scenario: string, note: string, work: () => Promise<void>) => {
      const { writes } = await measureSqliteWrites(work);
      expectSqliteWriteBudget({ scenario, note, writes });
    };
    await measure("persona-grant", "Explicitly grant scoped owner tools to a role", async () => {
      const grantChief = roleChange(
        {
          action: "grant",
          id: chief.id,
          updatedAt: chief.updatedAt,
          tools: ["assigned_agent_dispatch", "assigned_agent_list", "search_threads", "read_thread", "agent_memory"],
        },
        harness.store.directory().roles,
        [PROJECT_A, PROJECT_B],
        { availablePromptNames: promptNames, allowedGrantTools },
      );
      harness.store.changeRole(grantChief.definition, grantChief.previous);
    });
    const grantReviewer = roleChange(
      {
        action: "grant",
        id: reviewer.id,
        updatedAt: reviewer.updatedAt,
        tools: ["read_thread"],
      },
      harness.store.directory().roles,
      [PROJECT_A, PROJECT_B],
      { availablePromptNames: promptNames, allowedGrantTools },
    );
    harness.store.changeRole(grantReviewer.definition, grantReviewer.previous);
    chief = harness.store.getById(chief.id)!;
    reviewer = harness.store.getById(reviewer.id)!;

    // 2. Chief delegates to Independent Reviewer during its turn, then returns top 3 decisions.
    const chiefDecisionSummary =
      "Top 3 decisions: (1) Ship BB-6 usability gate; (2) Keep allowlists explicit; (3) Preserve standing identity across restarts.";
    const reviewerFindings = "Independent review verified: allowlist narrowing preserves standing worker identity.";

    harness.setTurnBehavior(async (call, turnId, emit) => {
      if (call.routing?.role === "chief-of-staff") {
        // Live Chief worker (in default mode — NOT full-access!) delegates to Reviewer via MCP tool handler.
        const delegated = await harness.service.handle(
          "assigned_agent_dispatch",
          { slug: "independent-reviewer", task: "Review the unfinished PRs and report blockers." },
          { backend: "codex", threadId: call.threadId, turnId, transport: "mcp" },
        ) as { text?: string };
        expect(delegated.text).toBe(reviewerFindings);
        emit({
          backend: call.backend,
          notification: {
            method: "item/completed",
            params: {
              threadId: call.threadId,
              turnId,
              item: { type: "agentMessage", id: `msg-${turnId}`, text: chiefDecisionSummary },
            },
          },
        } as AgentEvent);
      } else {
        emit({
          backend: call.backend,
          notification: {
            method: "item/completed",
            params: {
              threadId: call.threadId,
              turnId,
              item: { type: "agentMessage", id: `msg-${turnId}`, text: reviewerFindings },
            },
          },
        } as AgentEvent);
      }
      emit({
        backend: call.backend,
        notification: {
          method: "turn/completed",
          params: { threadId: call.threadId, turnId, turn: { id: turnId, status: "completed" } },
        },
      } as AgentEvent);
    });

    const firstTaskPrompt = "Triage unfinished work for release v1.6.34 and return top 3 decisions.";
    let firstDispatchResult: Awaited<ReturnType<typeof harness.service.dispatchOperator>> | undefined;
    await measure("persona-dispatch-first", "Admit, run, delegate Reviewer sub-task, and deliver Chief of Staff task", async () => {
      firstDispatchResult = await harness.service.dispatchOperator(
        {
          requestId: "req-chief-1",
          roleId: chief.id,
          updatedAt: chief.updatedAt,
          task: firstTaskPrompt,
          title: "Triage unfinished work for release v1.6.34",
          projectKey: PROJECT_A,
          origin: { backend: "codex", threadId: "origin-alpha" },
        },
        { registeredProjects: [PROJECT_A, PROJECT_B], pwragentRoot: tempDir },
      );
      await harness.service.waitForDispatch("req-chief-1");
    });

    // Verify actual dispatched inputs to Chief and Reviewer:
    // - Instructions delivered ONCE each (never duplicated).
    // - Execution mode stays "default" (never auto-escalated to full-access).
    // - Standing Chief got worker-1, per-task Reviewer got fresh isolated worker-2.
    expect(harness.startedThreads).toHaveLength(2);
    expect(harness.startedThreads[0]).toMatchObject({ threadId: "worker-1", executionMode: "default" });
    expect(harness.startedThreads[1]).toMatchObject({ threadId: "worker-2", executionMode: "default" });
    expect(harness.turnCalls).toHaveLength(2);
    const chiefInput = harness.turnCalls[0]!.input[0]!.text ?? "";
    expect(chiefInput).toContain(CHIEF_INSTRUCTION);
    expect(chiefInput.indexOf(CHIEF_INSTRUCTION)).toBe(chiefInput.lastIndexOf(CHIEF_INSTRUCTION));
    expect(chiefInput).toContain(firstTaskPrompt);
    const reviewerInput = harness.turnCalls[1]!.input[0]!.text ?? "";
    expect(reviewerInput).toContain(REVIEWER_INSTRUCTION);
    expect(reviewerInput.indexOf(REVIEWER_INSTRUCTION)).toBe(reviewerInput.lastIndexOf(REVIEWER_INSTRUCTION));
    expect(reviewerInput).toContain("Review the unfinished PRs");

    // Verify exactly-once result delivery back to originating conversation with links.
    expect(harness.wakeups).toHaveLength(1);
    expect(harness.wakeups[0]).toMatchObject({
      backend: "codex",
      threadId: "origin-alpha",
      queueEntryId: "role-dispatch:req-chief-1",
    });
    expect(harness.wakeups[0]!.text).toContain("Chief of Staff finished");
    expect(harness.wakeups[0]!.text).toContain("worker-1");
    expect(harness.wakeups[0]!.text).toContain("Independent Reviewer");
    expect(harness.wakeups[0]!.text).toContain("worker-2");
    expect(harness.wakeups[0]!.text).toContain(chiefDecisionSummary);

    // Verify task projection has Chief task with Reviewer sub-task.
    const dirSnapshot = harness.store.directory();
    const tasks = describeTasks({
      roles: dirSnapshot.roles,
      dispatches: dirSnapshot.dispatches,
      recent: dirSnapshot.recent,
      excerptForRequest: (id) => harness.service.getLiveResultExcerpt(id),
      excerptForTurn: (child) => harness.service.getLiveResultExcerptForTurn(child),
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      requestId: "req-chief-1",
      roleId: chief.id,
      status: "completed",
      resultDelivered: true,
      resultExcerpt: chiefDecisionSummary,
    });
    expect(tasks[0]!.children).toHaveLength(1);
    expect(tasks[0]!.children![0]).toMatchObject({
      roleId: reviewer.id,
      agentMode: "isolated",
      status: "completed",
      resultExcerpt: reviewerFindings,
    });

    // Both the operator dispatch and the nested MCP turn keep their
    // admission project even after the worker's current project changes.
    expect(db.raw.prepare("SELECT json_extract(metadata, '$.projectKey') FROM task_edges").pluck().all())
      .toEqual([PROJECT_A, PROJECT_A]);
    const workerSummary = harness.threadSummaries.get("codex:worker-1")!;
    harness.threadSummaries.set("codex:worker-1", { ...workerSummary, projectKey: PROJECT_B });
    // Global templates cannot authorize reading same-named repository files.
    expect(harness.store.reflectionOutcomes(PROJECT_A, Date.now()).map(row => row.template)).toEqual([null, null]);
    expect(harness.store.reflectionOutcomes(PROJECT_B, Date.now())).toEqual([]);
    harness.threadSummaries.set("codex:worker-1", workerSummary);

    // Verify SQLite persists ZERO prompt text or assistant output.
    const serializedDb = JSON.stringify({
      roles: db.raw.prepare("SELECT * FROM assigned_agents").all(),
      dispatches: db.raw.prepare("SELECT * FROM assigned_dispatches").all(),
      edges: db.raw.prepare("SELECT * FROM task_edges").all(),
    });
    expect(serializedDb).not.toContain(firstTaskPrompt);
    expect(serializedDb).not.toContain(chiefDecisionSummary);
    expect(serializedDb).not.toContain(reviewerFindings);
    expect(serializedDb).not.toContain(CHIEF_INSTRUCTION);

    // 3. Idempotent retry with same requestId does ZERO SQLite writes and ZERO duplicate runs/wakeups.
    await measure("persona-dispatch-duplicate", "Idempotent retry of an existing requestId performs zero writes", async () => {
      const dup = await harness.service.dispatchOperator(
        {
          requestId: "req-chief-1",
          roleId: chief.id,
          updatedAt: chief.updatedAt,
          task: firstTaskPrompt,
          projectKey: PROJECT_A,
          origin: { backend: "codex", threadId: "origin-alpha" },
        },
        { registeredProjects: [PROJECT_A, PROJECT_B], pwragentRoot: tempDir },
      );
      expect(dup.duplicate).toBe(true);
      expect(dup.status).toBe("completed");
    });
    expect(harness.turnCalls).toHaveLength(2);
    expect(harness.wakeups).toHaveLength(1);

    // 4. Idle reconciliation after restart writes ZERO SQLite commits.
    await measure("persona-dispatch-reconcile-idle", "Reconciling with no active dispatches performs zero writes", async () => {
      expect(harness.store.reconcileDispatches()).toBe(0);
    });

    // 5. Simulate full app restart (new store + new service over the SAME SQLite DB).
    const restarted = createHarness(db, tempDir, { turnPrefix: "restart-turn-" });
    // Existing worker-1 exists in provider history after restart ("Not loaded" until resumed).
    restarted.threadSummaries.set("codex:worker-1", { projectKey: PROJECT_A, title: "Worker 1" });
    restarted.threadExecutionModes.set("codex:worker-1", "default");

    // Replaying req-chief-1 after restart is still strictly idempotent.
    const replayAfterRestart = await restarted.service.dispatchOperator(
      {
        requestId: "req-chief-1",
        roleId: chief.id,
        updatedAt: chief.updatedAt,
        task: firstTaskPrompt,
        projectKey: PROJECT_A,
        origin: { backend: "codex", threadId: "origin-alpha" },
      },
      { registeredProjects: [PROJECT_A, PROJECT_B], pwragentRoot: tempDir },
    );
    expect(replayAfterRestart.duplicate).toBe(true);
    expect(restarted.turnCalls).toHaveLength(0);

    // Edit Chief's instructions after restart (v2) and send a follow-up task.
    await restarted.promptService.upsert({
      name: chiefPrompt.name,
      body: CHIEF_INSTRUCTION_V2,
      description: "Chief of Staff instructions v2",
    });
    const followUpPrompt = "Follow up after restart on decision #2.";
    await restarted.service.dispatchOperator(
      {
        requestId: "req-chief-2-after-restart",
        roleId: chief.id,
        updatedAt: chief.updatedAt,
        task: followUpPrompt,
        title: "Follow up after restart on decision #2",
        projectKey: PROJECT_A,
        origin: { backend: "codex", threadId: "origin-alpha" },
      },
      { registeredProjects: [PROJECT_A, PROJECT_B], pwragentRoot: tempDir },
    );
    await restarted.service.waitForDispatch("req-chief-2-after-restart");

    // Standing Chief of Staff MUST reuse worker-1 (no new thread created) and receive v2 instructions once!
    expect(restarted.startedThreads).toHaveLength(0);
    expect(restarted.turnCalls).toHaveLength(1);
    expect(restarted.turnCalls[0]!.threadId).toBe("worker-1");
    const followUpInput = restarted.turnCalls[0]!.input[0]!.text ?? "";
    expect(followUpInput).toContain(CHIEF_INSTRUCTION_V2);
    expect(followUpInput.indexOf(CHIEF_INSTRUCTION_V2)).toBe(followUpInput.lastIndexOf(CHIEF_INSTRUCTION_V2));
    expect(followUpInput).toContain(followUpPrompt);
    expect(restarted.wakeups).toHaveLength(1);
    expect(firstDispatchResult?.worker?.threadId).toBe("worker-1");
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("enforces denial, pause, revocation (preserving standing identity), cross-project isolation, and PWR-842 fresh lifecycle rechecks", async () => {
  const { dbPath, tempDir } = createTempStateDb("chief-safety-");
  const db = StateDb.open(dbPath);
  try {
    const harness = createHarness(db, tempDir);
    const allowedGrantTools = new Set(resolveConfigurableRoleTools().map((tool) => tool.name));

    // Create Chief of Staff in Project A and Reviewer in Project B.
    harness.store.changeRole(
      roleChange(
        {
          action: "create",
          definition: {
            name: "Chief of Staff Admin",
            slug: "chief-alpha",
            description: "Role name does not grant authority",
            mode: "singleton",
            scope: "project",
            projectKey: PROJECT_A,
            defaultBackend: "codex",
            defaultModel: "test-model",
            defaultReasoningEffort: "medium",
            toolAllowlist: [],
          },
        },
        [],
        [PROJECT_A, PROJECT_B],
        { allowedGrantTools },
      ).definition,
    );
    harness.store.changeRole(
      roleChange(
        {
          action: "create",
          definition: {
            name: "Beta Reviewer",
            slug: "reviewer-beta",
            description: "Project B reviewer",
            mode: "isolated",
            scope: "project",
            projectKey: PROJECT_B,
            defaultBackend: "codex",
            defaultModel: "test-model",
            defaultReasoningEffort: "medium",
            toolAllowlist: [],
          },
        },
        harness.store.directory().roles,
        [PROJECT_A, PROJECT_B],
        { allowedGrantTools },
      ).definition,
    );

    let chief = harness.store.directory().roles.find((r) => r.slug === "chief-alpha")!;

    // 1. Cross-project dispatch from Project B conversation to Project A Chief MUST be refused.
    await expect(
      harness.service.dispatchOperator(
        {
          requestId: "req-cross-project",
          roleId: chief.id,
          updatedAt: chief.updatedAt,
          task: "Try to invoke Project A Chief from Project B",
          projectKey: PROJECT_A,
          origin: { backend: "codex", threadId: "origin-beta" },
        },
        { registeredProjects: [PROJECT_A, PROJECT_B], pwragentRoot: tempDir },
      ),
    ).rejects.toThrow(/outside the role’s project scope/i);

    // 2. Run one task to bind Chief's standing worker-1.
    await harness.service.dispatchOperator(
      {
        requestId: "req-bind-chief",
        roleId: chief.id,
        updatedAt: chief.updatedAt,
        task: "Initial binding turn",
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A, PROJECT_B], pwragentRoot: tempDir },
    );
    await harness.service.waitForDispatch("req-bind-chief");
    const chiefWorker = { backend: "codex" as const, threadId: "worker-1", turnId: "turn-1", transport: "mcp" as const };

    // 3. Denial: with toolAllowlist [], even named "Chief of Staff Admin", agent_memory & dispatch are denied.
    expect(harness.store.tools(chiefWorker, { liveAssignment: true })).toEqual([]);

    // 4. Explicitly grant agent_memory + assigned_agent_dispatch; re-bind worker-1 so it holds the widened allowlist.
    const granted = roleChange(
      {
        action: "grant",
        id: chief.id,
        updatedAt: chief.updatedAt,
        tools: ["agent_memory", "assigned_agent_dispatch"],
      },
      harness.store.directory().roles,
      [PROJECT_A, PROJECT_B],
      { allowedGrantTools },
    );
    harness.store.changeRole(granted.definition, granted.previous);
    chief = harness.store.getById(chief.id)!;
    // Widening unbinds the older worker cleanly; next dispatch binds a fresh standing worker-2.
    await harness.service.dispatchOperator(
      {
        requestId: "req-post-grant",
        roleId: chief.id,
        updatedAt: chief.updatedAt,
        task: "Bind worker with explicit grants",
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A, PROJECT_B], pwragentRoot: tempDir },
    );
    await harness.service.waitForDispatch("req-post-grant");
    const liveWorker = { backend: "codex" as const, threadId: "worker-2", turnId: "turn-2", transport: "mcp" as const };
    const grantedLiveTools = harness.store.tools(liveWorker, { liveAssignment: true }) ?? [];
    expect(grantedLiveTools).toContain("agent_memory");
    expect(grantedLiveTools).toContain("assigned_agent_dispatch");
    // Un-granted tool still denied.
    expect(grantedLiveTools).not.toContain("handoff_task");

    // Cross-project worker delegation: Project A Chief CANNOT dispatch Project B's Reviewer.
    await expect(
      harness.service.handle(
        "assigned_agent_dispatch",
        { slug: "reviewer-beta", task: "Cross-project escape" },
        liveWorker,
      ),
    ).rejects.toThrow(/Unknown assigned agent/i);

    // 5. Revocation: revoking agent_memory immediately denies live calls AND preserves standing worker-2 identity!
    const revoked = roleChange(
      { action: "revoke", id: chief.id, updatedAt: chief.updatedAt, grant: "agent_memory" },
      harness.store.directory().roles,
      [PROJECT_A, PROJECT_B],
      { allowedGrantTools },
    );
    harness.store.changeRole(revoked.definition, revoked.previous);
    chief = harness.store.getById(chief.id)!;
    expect(chief.activeSingletonThreadRef).toEqual({ backend: "codex", threadId: "worker-2" });
    const postRevokeTools = harness.store.tools(liveWorker, { liveAssignment: true }) ?? [];
    expect(postRevokeTools).not.toContain("agent_memory");
    expect(postRevokeTools).toContain("assigned_agent_dispatch");

    // 6. Pause: pausing Chief immediately blocks operator dispatch AND denies live worker tool calls
    //    (fresh lifecycle recheck for PWR-842 async bindings).
    const paused = roleChange(
      { action: "pause", id: chief.id, updatedAt: chief.updatedAt },
      harness.store.directory().roles,
      [PROJECT_A, PROJECT_B],
      { allowedGrantTools },
    );
    harness.store.changeRole(paused.definition, paused.previous);
    chief = harness.store.getById(chief.id)!;
    expect(harness.store.tools(liveWorker, { liveAssignment: true })).toEqual([]);
    await expect(
      harness.service.dispatchOperator(
        {
          requestId: "req-while-paused",
          roleId: chief.id,
          updatedAt: chief.updatedAt,
          task: "Should be blocked while paused",
          projectKey: PROJECT_A,
        },
        { registeredProjects: [PROJECT_A, PROJECT_B], pwragentRoot: tempDir },
      ),
    ).rejects.toThrow(/Paused/i);

    // 7. Restart reconciliation: dead `submitting` becomes `uncertain`; dead `running` becomes `interrupted`.
    harness.store.beginDispatch({
      requestId: "req-dead-submitting",
      roleId: chief.id,
      roleSlug: chief.slug,
      roleName: chief.name,
      projectKey: PROJECT_A,
      title: "Submitting before crash",
      status: "submitting",
    });
    harness.store.beginDispatch({
      requestId: "req-dead-running",
      roleId: chief.id,
      roleSlug: chief.slug,
      roleName: chief.name,
      projectKey: PROJECT_A,
      title: "Running before crash",
      status: "running",
    });
    // Reopen with a dead-PID checker to simulate restart after crash.
    const crashedStore = new AssignedAgentStore(db, () => false);
    expect(crashedStore.reconcileDispatches()).toBe(2);
    expect(crashedStore.getDispatch("req-dead-submitting")?.status).toBe("uncertain");
    expect(crashedStore.getDispatch("req-dead-running")?.status).toBe("interrupted");
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("guarantees idempotent dispatch admission, exactly-once delivery fencing, and safe restart reconciliation in SQLite", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.record({
          requestId: fc.constantFrom("req-a", "req-b", "req-c", "req-d"),
          initialStatus: fc.constantFrom("submitting" as const, "queued" as const, "running" as const),
          deliverAttempts: fc.integer({ min: 1, max: 4 }),
          completeBeforeCrash: fc.boolean(),
        }),
        { minLength: 1, maxLength: 8 },
      ),
      (steps) => {
        const { dbPath, tempDir } = createTempStateDb("cos-mbt-");
        const db = StateDb.open(dbPath);
        try {
          const store = new AssignedAgentStore(db, () => true);
          const seen = new Map<string, string>();
          for (const step of steps) {
            const admission = store.beginDispatch({
              requestId: step.requestId,
              roleId: "role-1",
              roleSlug: "chief",
              roleName: "Chief of Staff",
              projectKey: PROJECT_A,
              title: `Task ${step.requestId}`,
              status: step.initialStatus,
            });
            if (seen.has(step.requestId)) {
              expect(admission.duplicate).toBe(true);
              continue;
            }
            expect(admission.duplicate).toBe(false);
            seen.set(step.requestId, step.initialStatus);

            if (step.completeBeforeCrash) {
              store.updateDispatch(step.requestId, { status: "completed" });
              seen.set(step.requestId, "completed");
              let deliveredCount = 0;
              for (let i = 0; i < step.deliverAttempts; i++) {
                if (store.markDispatchResultDelivered(step.requestId)) deliveredCount++;
              }
              expect(deliveredCount).toBe(1);
            }
          }

          const restarted = new AssignedAgentStore(db, () => false);
          restarted.reconcileDispatches();
          for (const [requestId, expectedBeforeCrash] of seen) {
            const record = restarted.getDispatch(requestId);
            expect(record).toBeDefined();
            if (expectedBeforeCrash === "completed") {
              expect(record?.status).toBe("completed");
              expect(record?.resultDelivered).toBe(true);
              expect(restarted.markDispatchResultDelivered(requestId)).toBe(false);
            } else if (expectedBeforeCrash === "submitting") {
              expect(record?.status).toBe("uncertain");
            } else {
              expect(record?.status).toBe("interrupted");
            }
          }
          expect(restarted.reconcileDispatches()).toBe(0);
        } finally {
          db.close();
          removeTempStateDbDir(tempDir);
        }
      },
    ),
    { numRuns: 5 },
  );
});

it("keeps standing queueDepth and task statuses consistent across Running -> Queued -> Running -> Done", async () => {
  const { dbPath, tempDir } = createTempStateDb("chief-queue-");
  const db = StateDb.open(dbPath);
  try {
    const harness = createHarness(db, tempDir);
    const chief = harness.store.upsert({
      name: "Chief of Staff",
      slug: "chief-of-staff",
      description: "Standing triage",
      mode: "singleton",
      scope: "project",
      projectKey: PROJECT_A,
      defaultBackend: "codex",
      defaultModel: "test-model",
      defaultReasoningEffort: "medium",
      toolAllowlist: [],
    });

    const releaseTurn = new Map<string, () => void>();
    const startedTurns = new Map<string, Promise<void>>();
    const startedResolvers = new Map<string, () => void>();
    const waitForTurnStart = (turnId: string) => {
      let existing = startedTurns.get(turnId);
      if (!existing) {
        existing = new Promise<void>((resolve) => startedResolvers.set(turnId, resolve));
        startedTurns.set(turnId, existing);
      }
      return existing;
    };

    harness.setTurnBehavior(async (call, turnId, emit) => {
      startedResolvers.get(turnId)?.();
      await new Promise<void>((resolve) => {
        releaseTurn.set(turnId, resolve);
      });
      emit({
        backend: call.backend,
        notification: {
          method: "item/completed",
          params: {
            threadId: call.threadId,
            turnId,
            item: { type: "agentMessage", id: `msg-${turnId}`, text: `Done ${turnId}` },
          },
        },
      } as AgentEvent);
      emit({
        backend: call.backend,
        notification: {
          method: "turn/completed",
          params: { threadId: call.threadId, turnId, turn: { id: turnId, status: "completed" } },
        },
      } as AgentEvent);
    });

    // 1. First task starts running: 1 active task, 0 queued (queueDepth must NOT report 1!).
    const turn1Started = waitForTurnStart("turn-1");
    const first = await harness.service.dispatchOperator(
      {
        requestId: "req-q-1",
        roleId: chief.id,
        updatedAt: chief.updatedAt,
        task: "First standing task",
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    await turn1Started;
    expect(first.status).toBe("running");
    expect(harness.store.directory().queueDepth[chief.id]).toBeUndefined();
    expect(harness.store.getDispatch("req-q-1")?.status).toBe("running");

    // 2. Second task sent while busy: resolves immediately as "queued" with queueDepth === 1!
    const turn2Started = waitForTurnStart("turn-2");
    const second = await harness.service.dispatchOperator(
      {
        requestId: "req-q-2",
        roleId: chief.id,
        updatedAt: chief.updatedAt,
        task: "Second standing task",
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    expect(second.status).toBe("queued");
    expect(harness.store.directory().queueDepth[chief.id]).toBe(1);
    expect(harness.store.getDispatch("req-q-1")?.status).toBe("running");
    expect(harness.store.getDispatch("req-q-2")?.status).toBe("queued");

    // 3. Finish task 1 -> task 2 promotes from Queued -> Running, queueDepth drops to 0.
    releaseTurn.get("turn-1")!();
    await harness.service.waitForDispatch("req-q-1");
    await turn2Started;
    await expect.poll(() => harness.store.getDispatch("req-q-2")?.status).toBe("running");
    expect(harness.store.directory().queueDepth[chief.id]).toBeUndefined();

    // 4. Finish task 2 -> both completed cleanly.
    releaseTurn.get("turn-2")!();
    await harness.service.waitForDispatch("req-q-2");
    expect(harness.store.getDispatch("req-q-2")?.status).toBe("completed");
    expect(harness.store.directory().queueDepth[chief.id]).toBeUndefined();
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("compares two distinct roles given identical tasks with empty allowlists before and after true store reopen and verifies source vs rendered preview", async () => {
  const { dbPath, tempDir } = createTempStateDb("chief-identical-task-");
  let db = StateDb.open(dbPath);
  const IDENTICAL_TASK = "Inspect open release work and return the next actions.";
  const ROLE_A_DESC = "ROLE_A_DESCRIPTION_METADATA_NEVER_SENT";
  const ROLE_B_DESC = "ROLE_B_DESCRIPTION_METADATA_NEVER_SENT";
  const ROLE_A_TEMPLATE = "Role A policy for {{repo.name}}: triage unfinished work and return top three decisions.";
  const ROLE_B_TEMPLATE = "Role B policy for {{repo.name}}: audit security boundaries and return findings.";
  const EXPECTED_ROLE_A_RENDERED = "Role A policy for project-alpha: triage unfinished work and return top three decisions.";
  const EXPECTED_ROLE_B_RENDERED = "Role B policy for project-alpha: audit security boundaries and return findings.";
  const EXPECTED_ROLE_A_PROMPT = EXPECTED_ROLE_A_RENDERED + "\n\n" + IDENTICAL_TASK;
  const EXPECTED_ROLE_B_PROMPT = EXPECTED_ROLE_B_RENDERED + "\n\n" + IDENTICAL_TASK;

  try {
    const promptService = new PromptTemplateService(tempDir);
    await promptService.upsert({
      name: "role-a-instructions",
      body: ROLE_A_TEMPLATE,
      description: "Role A instructions",
    });
    await promptService.upsert({
      name: "role-b-instructions",
      body: ROLE_B_TEMPLATE,
      description: "Role B instructions",
    });
    await promptService.upsert({
      name: "profile-project-token-instructions",
      body: "Coordinate across {{repo.name}} without mutating files.",
      description: "Profile instructions with repo token",
    });
    await promptService.upsert({
      name: "broken-var-instructions",
      body: "Always follow {{required_policy}}.",
      variables: [{ name: "required_policy", required: true }],
      description: "Missing required variable",
    });
    await promptService.upsert({
      name: "skipped-role-instructions",
      body: "Suppressed template body.",
      mode: "skip",
      description: "Turned off instructions",
    });

    const harness1 = createHarness(db, tempDir, { turnPrefix: "before-" });
    const roleA = harness1.store.upsert({
      name: "Chief of Staff",
      slug: "chief-of-staff",
      description: ROLE_A_DESC,
      mode: "singleton",
      scope: "project",
      projectKey: PROJECT_A,
      defaultBackend: "codex",
      defaultModel: "test-model",
      defaultReasoningEffort: "medium",
      instructionsTemplateId: "role-a-instructions",
      toolAllowlist: [],
    });
    const roleB = harness1.store.upsert({
      name: "Security Auditor",
      slug: "security-auditor",
      description: ROLE_B_DESC,
      mode: "isolated",
      scope: "project",
      projectKey: PROJECT_A,
      defaultBackend: "codex",
      defaultModel: "test-model",
      defaultReasoningEffort: "medium",
      instructionsTemplateId: "role-b-instructions",
      toolAllowlist: [],
    });
    const profileRole = harness1.store.upsert({
      name: "Global Coordinator",
      slug: "global-coordinator",
      description: "Profile-scoped role",
      mode: "isolated",
      scope: "profile",
      defaultBackend: "codex",
      defaultModel: "test-model",
      defaultReasoningEffort: "medium",
      instructionsTemplateId: "profile-project-token-instructions",
      toolAllowlist: [],
    });
    const brokenRole = harness1.store.upsert({
      name: "Broken Role",
      slug: "broken-role",
      description: "Has unfillable instruction variable",
      mode: "isolated",
      scope: "project",
      projectKey: PROJECT_A,
      defaultBackend: "codex",
      defaultModel: "test-model",
      defaultReasoningEffort: "medium",
      instructionsTemplateId: "broken-var-instructions",
      toolAllowlist: [],
    });
    const skippedRole = harness1.store.upsert({
      name: "Off Role",
      slug: "off-role",
      description: "Instructions turned off",
      mode: "isolated",
      scope: "project",
      projectKey: PROJECT_A,
      defaultBackend: "codex",
      defaultModel: "test-model",
      defaultReasoningEffort: "medium",
      instructionsTemplateId: "skipped-role-instructions",
      toolAllowlist: [],
    });

    // Verify operator preview BEFORE dispatch distinguishes source vs rendered, profile dependsOnProject, renderError, and skipped!
    const catalog = await promptService.catalog();
    const promptMap = new Map(catalog.prompts.map((item) => [item.name, {
      name: item.name,
      ...(item.description ? { description: item.description } : {}),
      scope: item.scope,
      version: item.version ?? "",
      body: item.body,
    }]));
    const previews = await resolveRoleInstructions(
      tempDir,
      [roleA, roleB, profileRole, brokenRole, skippedRole],
      promptMap,
    );
    expect(previews[roleA.id]).toMatchObject({
      templateId: "role-a-instructions",
      body: ROLE_A_TEMPLATE,
      rendered: EXPECTED_ROLE_A_RENDERED,
      renderedDiffers: true,
    });
    expect(previews[roleB.id]).toMatchObject({
      templateId: "role-b-instructions",
      body: ROLE_B_TEMPLATE,
      rendered: EXPECTED_ROLE_B_RENDERED,
      renderedDiffers: true,
    });
    expect(previews[profileRole.id]?.dependsOnProject).toBe(true);
    expect(previews[profileRole.id]?.rendered).toBeUndefined();
    expect(previews[profileRole.id]?.renderError).toBeUndefined();
    expect(previews[brokenRole.id]?.renderError).toMatch(/required_policy/i);
    expect(previews[skippedRole.id]?.skipped).toBe(true);

    // Pre-reopen controlled dispatch: BOTH roles receive the EXACT SAME IDENTICAL TASK with EMPTY allowlists!
    await harness1.service.dispatchOperator(
      {
        requestId: "req-identical-a-1",
        roleId: roleA.id,
        updatedAt: roleA.updatedAt,
        task: IDENTICAL_TASK,
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    await harness1.service.waitForDispatch("req-identical-a-1");

    await harness1.service.dispatchOperator(
      {
        requestId: "req-identical-b-1",
        roleId: roleB.id,
        updatedAt: roleB.updatedAt,
        task: IDENTICAL_TASK,
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    await harness1.service.waitForDispatch("req-identical-b-1");

    // Skipped-instructions role sends ONLY the task text (no suppressed body!).
    await harness1.service.dispatchOperator(
      {
        requestId: "req-identical-off-1",
        roleId: skippedRole.id,
        updatedAt: skippedRole.updatedAt,
        task: IDENTICAL_TASK,
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    await harness1.service.waitForDispatch("req-identical-off-1");

    expect(harness1.turnCalls).toHaveLength(3);
    const workerAPromptBefore = harness1.turnCalls[0]!.input[0]!.text;
    const workerBPromptBefore = harness1.turnCalls[1]!.input[0]!.text;
    const workerOffPrompt = harness1.turnCalls[2]!.input[0]!.text;

    expect(workerAPromptBefore).toBe(EXPECTED_ROLE_A_PROMPT);
    expect(workerBPromptBefore).toBe(EXPECTED_ROLE_B_PROMPT);
    expect(workerOffPrompt).toBe(IDENTICAL_TASK);
    expect(workerAPromptBefore).not.toBe(workerBPromptBefore);
    expect(workerAPromptBefore).not.toContain(ROLE_A_DESC);
    expect(workerAPromptBefore).not.toContain(ROLE_B_DESC);
    expect(workerAPromptBefore).not.toContain("Role B policy");
    expect(workerBPromptBefore).not.toContain(ROLE_A_DESC);
    expect(workerBPromptBefore).not.toContain(ROLE_B_DESC);
    expect(workerBPromptBefore).not.toContain("Role A policy");

    // Zero grants, zero Full Access promotion, zero duplicate dispatch on replay!
    expect(harness1.startedThreads.every((t) => t.executionMode === "default")).toBe(true);
    expect(harness1.turnCalls.every((c) => c.executionMode === "default")).toBe(true);
    expect(harness1.store.tools({ backend: "codex", threadId: "worker-1" }, { liveAssignment: true })).toEqual([]);
    expect(harness1.store.tools({ backend: "codex", threadId: "worker-2" }, { liveAssignment: true })).toEqual([]);
    const dupBefore = await harness1.service.dispatchOperator(
      {
        requestId: "req-identical-a-1",
        roleId: roleA.id,
        updatedAt: roleA.updatedAt,
        task: IDENTICAL_TASK,
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    expect(dupBefore.duplicate).toBe(true);
    expect(harness1.turnCalls).toHaveLength(3);

    // TRUE STORE REOPEN: close SQLite handle completely and reopen from disk!
    db.close();
    db = StateDb.open(dbPath);
    const harness2 = createHarness(db, tempDir, { turnPrefix: "after-", threadPrefix: "reopened-worker-" });
    harness2.threadSummaries.set("codex:worker-1", { projectKey: PROJECT_A, title: "Standing Chief Worker" });
    harness2.threadExecutionModes.set("codex:worker-1", "default");

    const roleAAfter = harness2.store.getById(roleA.id)!;
    const roleBAfter = harness2.store.getById(roleB.id)!;
    expect(roleAAfter.toolAllowlist).toEqual([]);
    expect(roleBAfter.toolAllowlist).toEqual([]);

    // Replaying pre-restart request IDs after true store reopen MUST NOT duplicate dispatch!
    const dupAfterA = await harness2.service.dispatchOperator(
      {
        requestId: "req-identical-a-1",
        roleId: roleAAfter.id,
        updatedAt: roleAAfter.updatedAt,
        task: IDENTICAL_TASK,
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    const dupAfterB = await harness2.service.dispatchOperator(
      {
        requestId: "req-identical-b-1",
        roleId: roleBAfter.id,
        updatedAt: roleBAfter.updatedAt,
        task: IDENTICAL_TASK,
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    expect(dupAfterA.duplicate).toBe(true);
    expect(dupAfterB.duplicate).toBe(true);
    expect(harness2.turnCalls).toHaveLength(0);

    // Dispatch the EXACT SAME IDENTICAL TASK to both roles after true store reopen!
    await harness2.service.dispatchOperator(
      {
        requestId: "req-identical-a-2",
        roleId: roleAAfter.id,
        updatedAt: roleAAfter.updatedAt,
        task: IDENTICAL_TASK,
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    await harness2.service.waitForDispatch("req-identical-a-2");

    await harness2.service.dispatchOperator(
      {
        requestId: "req-identical-b-2",
        roleId: roleBAfter.id,
        updatedAt: roleBAfter.updatedAt,
        task: IDENTICAL_TASK,
        projectKey: PROJECT_A,
      },
      { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
    );
    await harness2.service.waitForDispatch("req-identical-b-2");

    // Standing Role A reuses worker-1 (0 new threads for Role A); isolated Role B creates a fresh thread!
    expect(harness2.startedThreads).toHaveLength(1);
    expect(harness2.turnCalls).toHaveLength(2);
    expect(harness2.turnCalls[0]!.threadId).toBe("worker-1");
    expect(harness2.turnCalls[1]!.threadId).not.toBe("worker-2");

    // Exact worker prompts after true store reopen: identical to pre-restart, zero leakage, zero grants, default mode!
    const workerAPromptAfter = harness2.turnCalls[0]!.input[0]!.text;
    const workerBPromptAfter = harness2.turnCalls[1]!.input[0]!.text;
    expect(workerAPromptAfter).toBe(EXPECTED_ROLE_A_PROMPT);
    expect(workerBPromptAfter).toBe(EXPECTED_ROLE_B_PROMPT);
    expect(workerAPromptAfter).not.toContain(ROLE_A_DESC);
    expect(workerAPromptAfter).not.toContain(ROLE_B_DESC);
    expect(workerAPromptAfter).not.toContain("Role B policy");
    expect(workerBPromptAfter).not.toContain(ROLE_A_DESC);
    expect(workerBPromptAfter).not.toContain(ROLE_B_DESC);
    expect(workerBPromptAfter).not.toContain("Role A policy");
    expect(harness2.startedThreads.every((t) => t.executionMode === "default")).toBe(true);
    expect(harness2.turnCalls.every((c) => c.executionMode === "default")).toBe(true);
    expect(harness2.store.tools({ backend: "codex", threadId: "worker-1" }, { liveAssignment: true })).toEqual([]);
    expect(harness2.store.tools({ backend: "codex", threadId: harness2.turnCalls[1]!.threadId }, { liveAssignment: true })).toEqual([]);
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("refuses default-mode delegation to an existing full-access singleton worker and passes repo context for restricted callers", async () => {
  const { dbPath, tempDir } = createTempStateDb("cos-security-and-repo-context-");
  const db = StateDb.open(dbPath);
  try {
    const harness = createHarness(db, tempDir);
    await harness.promptService.upsert({
      name: "reviewer-repo-template",
      body: "Inspect repo {{repo.name}} at {{repo.path}}.",
      description: "Reviewer instructions using repo context tokens",
    });

    const chief = harness.store.upsert({
      name: "Chief of Staff",
      slug: "chief-of-staff",
      description: "Default-mode coordinator",
      mode: "singleton",
      scope: "project",
      projectKey: PROJECT_A,
      defaultBackend: "codex",
      defaultModel: "gpt-5.5",
      defaultReasoningEffort: "medium",
      toolAllowlist: ["assigned_agent_dispatch"],
    });
    const fullAccessSingleton = harness.store.upsert({
      name: "Privileged Ops",
      slug: "privileged-ops",
      description: "Pre-bound full-access singleton",
      mode: "singleton",
      scope: "project",
      projectKey: PROJECT_A,
      defaultBackend: "codex",
      defaultModel: "gpt-5.5",
      defaultReasoningEffort: "medium",
      toolAllowlist: [],
    });
    const reviewer = harness.store.upsert({
      name: "Repo Reviewer",
      slug: "repo-reviewer",
      description: "Isolated reviewer using {{repo.name}}",
      mode: "isolated",
      scope: "project",
      projectKey: PROJECT_A,
      defaultBackend: "codex",
      defaultModel: "gpt-5.5",
      defaultReasoningEffort: "medium",
      instructionsTemplateId: "reviewer-repo-template",
      toolAllowlist: [],
    });

    const chiefWorker = { backend: "codex" as const, threadId: "worker-chief-default" };
    const privWorker = { backend: "codex" as const, threadId: "worker-priv-full" };
    harness.store.bind(chief, chiefWorker);
    harness.store.restrict(chiefWorker, ["assigned_agent_dispatch"]);
    harness.store.start({
      parent: { backend: "codex", threadId: "origin-alpha", turnId: "t0" },
      child: { ...chiefWorker, turnId: "t-chief-0" },
      roleId: chief.id,
      roleSlug: chief.slug,
      roleName: chief.name,
      agentMode: "singleton",
      model: "gpt-5.5",
      title: "Chief boot",
      startedAt: Date.now(),
      status: "completed",
    });
    harness.store.bind(fullAccessSingleton, privWorker);
    harness.threadExecutionModes.set("codex:worker-chief-default", "default");
    harness.threadExecutionModes.set("codex:worker-priv-full", "full-access");
    harness.threadSummaries.set("codex:worker-chief-default", {
      projectKey: PROJECT_A,
      title: "Chief worker",
    });
    harness.threadSummaries.set("codex:worker-priv-full", {
      projectKey: PROJECT_A,
      title: "Privileged worker",
    });

    // 1. Default-mode Chief MUST NOT escalate into an existing full-access singleton worker.
    await expect(
      harness.service.handle(
        "assigned_agent_dispatch",
        { slug: "privileged-ops", task: "Run privileged command" },
        {
          backend: "codex",
          threadId: chiefWorker.threadId,
          turnId: "t-chief-1",
          signal: new AbortController().signal,
        } as never,
      ),
    ).rejects.toThrow(/full-access|exceeds|elevated|access/i);
    expect(harness.turnCalls.filter((c) => c.threadId === privWorker.threadId)).toHaveLength(0);

    // 2. Default-mode operator dispatch MUST also refuse escalating into a full-access singleton worker.
    await expect(
      harness.service.dispatchOperator(
        {
          requestId: "req-op-escalate",
          roleId: fullAccessSingleton.id,
          updatedAt: fullAccessSingleton.updatedAt,
          projectKey: PROJECT_A,
          task: "Attempt default-mode dispatch to full-access worker",
        },
        { registeredProjects: [PROJECT_A], pwragentRoot: tempDir },
      ),
    ).rejects.toThrow(/full-access|exceeds|elevated|access/i);
    expect(harness.turnCalls.filter((c) => c.threadId === privWorker.threadId)).toHaveLength(0);

    // 3. Restricted Chief (no prompt_template_render) delegating to Repo Reviewer renders {{repo.name}} and {{repo.path}}!
    const delegated = await harness.service.handle(
      "assigned_agent_dispatch",
      { slug: reviewer.slug, task: "Check release diff" },
      {
        backend: "codex",
        threadId: chiefWorker.threadId,
        turnId: "t-chief-2",
        signal: new AbortController().signal,
      } as never,
    );
    expect(delegated).toBeDefined();
    const reviewerTurn = harness.turnCalls.find((c) => c.input[0]?.text?.includes("Check release diff"));
    expect(reviewerTurn?.input[0]?.text).toBe("Inspect repo project-alpha at /work/project-alpha.\n\nCheck release diff");
  } finally {
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
