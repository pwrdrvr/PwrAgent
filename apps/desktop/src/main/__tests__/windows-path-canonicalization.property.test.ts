import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { canonicalizeNavigationPath } from "@pwragent/shared/directory-navigation";
import { AssignedAgentStore } from "@pwragent/sqlite-storage/assigned-agent-store";
import { SetupProposalStore } from "@pwragent/sqlite-storage/setup-proposal-store";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { setupTools } from "../agent-tools/pwragent-setup-tools";
import { DesktopAssignedAgents } from "../assigned-agents/desktop-assigned-agents";
import { createFactorySetupReconciler } from "../factory/factory-setup-reconciliation";
import { desktopSetupProposals } from "../factory/setup-proposal-owner";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const segmentArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,12}$/);
const segmentsArb = fc.array(segmentArb, { minLength: 2, maxLength: 5 });

function joinWithSeparators(segments: readonly string[], separators: readonly string[], leading: "/" | "\\" = "/"): string {
  let out = leading + segments[0]!;
  for (let i = 1; i < segments.length; i++) {
    out += separators[(i - 1) % separators.length]! + segments[i]!;
  }
  return out;
}

it("accepts equivalent separator spellings in Factory setup reconciliation and rejects changed directories", async () => {
  await fc.assert(
    fc.asyncProperty(
      segmentsArb,
      fc.array(fc.constantFrom("/", "\\"), { minLength: 1, maxLength: 4 }),
      fc.constantFrom("", "/", "\\"),
      segmentArb,
      async (segments, seps, trailing, extra) => {
        const canonical = "/" + segments.join("/");
        const key = "directory:" + canonical;
        const equivalentDir = joinWithSeparators(segments, seps, "/") + trailing;
        const differentDir = canonical + "/" + extra;

        const basePorts = {
          environment: async () => ({
            owner: { instanceId: "fixture", label: "Fixture" },
            ownership: { complete: true, warnings: [] },
            localOnly: false,
            localThreadRefs: [],
            repositoryKey: "github.com/example/fixture",
            config: {},
            modelPlan: () => ({ digest: "test", summaries: [], holds: [] }),
          }),
          head: async () => "a".repeat(40),
          skills: async () => [],
          save: async () => {},
        };

        const matchingReconciler = createFactorySetupReconciler({
          ...basePorts,
          readRegisteredPolicy: async () => ({
            directory: equivalentDir,
            origin: { host: "github.com", owner: "example", repo: "fixture" },
            ...parseFactoryPolicy(undefined, { ref: "origin/main", commitOid: "a".repeat(40), found: false }),
          }),
        });
        const plan = await matchingReconciler.plan(key);
        expect(plan.projectKey).toBe(key);

        const changedReconciler = createFactorySetupReconciler({
          ...basePorts,
          readRegisteredPolicy: async () => ({
            directory: differentDir,
            origin: { host: "github.com", owner: "example", repo: "fixture" },
            ...parseFactoryPolicy(undefined, { ref: "origin/main", commitOid: "a".repeat(40), found: false }),
          }),
        });
        await expect(changedReconciler.plan(key)).rejects.toThrow("The registered project changed.");
      },
    ),
    { numRuns: 5 },
  );
});

it("canonicalizes Windows-style linked directory paths in setupTools and desktopSetupProposals", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom("C", "D"),
      segmentsArb,
      fc.constantFrom("", "\\", "/"),
      async (drive, segments, trailing) => {
        const winPath = `${drive}:\\${segments.join("\\")}${trailing}`;
        const canonicalKey = `directory:${canonicalizeNavigationPath(winPath)}`;
        const discovered = vi.fn(async (_caller: unknown, key: string) => ({
          agent: null,
          plan: {
            projectKey: key,
            instanceId: "fixture",
            revision: "1",
            head: "abc",
            changes: [],
            requiredGrants: [],
            prerequisites: [],
          },
        }));
        const tools = setupTools({
          requester: {
            discover: discovered,
            request: vi.fn(),
            status: vi.fn(),
          },
          readThread: () => ({
            linkedDirectories: [{ id: canonicalKey, label: "repo", kind: "local", path: winPath }],
          }),
        });
        const discoverTool = tools.find((tool) => tool.name === "setup_discover")!;
        const result = await discoverTool.dispatch(
          { projectKey: canonicalKey },
          { backend: "codex", threadId: "t1", turnId: "turn-1", transport: "mcp" },
        );
        expect(result.ok).toBe(true);
        expect(discovered).toHaveBeenCalledWith({ backend: "codex", threadId: "t1", turnId: "turn-1" }, canonicalKey);
      },
    ),
    { numRuns: 5 },
  );
});

it("admits project-scoped assigned agent workers across separator spellings and rejects out-of-scope workers", async () => {
  const { dbPath, tempDir } = createTempStateDb("assigned-agent-path-parity-");
  const db = StateDb.open(dbPath);
  const store = new AssignedAgentStore(db, () => true);
  const overlay = new SqliteOverlayStore(db);
  const canonicalPath = "/work/project-alpha";
  const projectKey = `directory:${canonicalPath}`;
  const slashVariant = "/work\\project-alpha\\";
  const outsidePath = "/work/project-beta";

  const client = new MockBackendClient({
    threads: [
      {
        id: "origin-1",
        title: "Origin",
        titleSource: "explicit",
        summary: "Origin",
        source: "codex",
        projectKey,
        executionMode: "default",
        linkedDirectories: [{ id: projectKey, label: "alpha", path: canonicalPath, kind: "local" }],
        updatedAt: 1760000000000,
      },
    ],
    startThreadResult: { threadId: "worker-1" },
    startTurnResults: [
      { threadId: "worker-1", turnId: "worker-turn-1" },
      { threadId: "worker-2", turnId: "worker-turn-2" },
      { threadId: "worker-3", turnId: "worker-turn-3" },
    ],
  });
  let nextWorker = 0;
  vi.spyOn(client, "startThread").mockImplementation(async () => ({ threadId: `worker-${++nextWorker}` }));
  const registry = createDesktopBackendRegistry({
    codexClient: client,
    overlayStore: overlay,
    threadTitleGenerationService: null,
  });
  const assigned = new DesktopAssignedAgents(registry, store, tempDir);
  registry.assignedAgents = assigned;
  try {
    await registry.listThreads();
    const role = store.upsert({
      slug: "builder",
      name: "Builder",
      description: "Build helper",
      scope: "project",
      projectKey,
      mode: "isolated",
      defaultBackend: "codex",
      defaultModel: "gpt-5.4",
      defaultReasoningEffort: "medium",
      toolAllowlist: [],
    });

    // Simulate Windows-style separator mismatch from resolveThreadWorkspaceCwd
    const cwdSpy = vi.spyOn(registry, "resolveThreadWorkspaceCwd").mockResolvedValue(slashVariant);
    const rawStartTurn = client.startTurn.bind(client);
    vi.spyOn(client, "startTurn").mockImplementation(async (params) => {
      const started = await rawStartTurn(params);
      setTimeout(() => {
        void registry.publishLocalEvent({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: { threadId: started.threadId, turnId: started.turnId, turn: { id: started.turnId, status: "completed", output: [] } },
          },
        });
      }, 5);
      return started;
    });
    vi.spyOn(registry, "deliverOwnerWakeup").mockResolvedValue(undefined);
    await assigned.dispatchOperator(
      {
        requestId: "req-equivalent",
        roleId: role.id,
        updatedAt: role.updatedAt,
        projectKey,
        origin: { backend: "codex", threadId: "origin-1" },
        task: "Run check",
        title: "Run check",
      },
      { registeredProjects: [projectKey], pwragentRoot: tempDir },
    );
    const completed = await assigned.waitForDispatch("req-equivalent");
    expect(completed?.status).toBe("completed");

    // Non-canonical request.projectKey spelling must match canonical role.projectKey and registeredProjects
    cwdSpy.mockResolvedValue(slashVariant);
    await assigned.dispatchOperator(
      {
        requestId: "req-request-key-variant",
        roleId: role.id,
        updatedAt: role.updatedAt,
        projectKey: "directory:/work\\project-alpha\\",
        origin: { backend: "codex", threadId: "origin-1" },
        task: "Run variant check",
        title: "Run variant check",
      },
      { registeredProjects: [projectKey], pwragentRoot: tempDir },
    );
    const variantCompleted = await assigned.waitForDispatch("req-request-key-variant");
    expect(variantCompleted?.status).toBe("completed");
    expect(store.getDispatch("req-request-key-variant")?.projectKey).toBe(projectKey);

    // Profile-scoped role single-project inference deduplicates mixed separator spellings and retains the canonical registered key
    const profileRole = store.upsert({
      slug: "profile-helper",
      name: "Profile Helper",
      description: "Profile helper",
      scope: "profile",
      mode: "isolated",
      defaultBackend: "codex",
      defaultModel: "gpt-5.4",
      defaultReasoningEffort: "medium",
      toolAllowlist: [],
    });
    await assigned.dispatchOperator(
      {
        requestId: "req-profile-dedup",
        roleId: profileRole.id,
        updatedAt: profileRole.updatedAt,
        origin: { backend: "codex", threadId: "origin-1" },
        task: "Run profile check",
        title: "Run profile check",
      },
      { registeredProjects: [projectKey], pwragentRoot: tempDir },
    );
    const profileCompleted = await assigned.waitForDispatch("req-profile-dedup");
    expect(profileCompleted?.status).toBe("completed");
    expect(store.getDispatch("req-profile-dedup")?.projectKey).toBe(projectKey);

    // Genuine out-of-scope worker must still be rejected
    cwdSpy.mockResolvedValue(outsidePath);
    await expect(
      assigned.dispatchOperator(
        {
          requestId: "req-outside",
          roleId: role.id,
          updatedAt: role.updatedAt,
          projectKey,
          origin: { backend: "codex", threadId: "origin-1" },
          task: "Run outside",
          title: "Run outside",
        },
        { registeredProjects: [projectKey], pwragentRoot: tempDir },
      ),
    ).rejects.toThrow(/outside the role’s project scope/i);
  } finally {
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("matches setup proposal origin threads when linked directory paths use Windows separators", async () => {
  const { dbPath, tempDir } = createTempStateDb("setup-origin-path-parity-");
  const db = StateDb.open(dbPath);
  const overlay = new SqliteOverlayStore(db);
  const store = new SetupProposalStore(db);
  const roles = new AssignedAgentStore(db, () => true);
  const codexClient = new MockBackendClient({ threads: [] });
  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore: overlay,
    threadTitleGenerationService: null,
  });
  registry.assignedAgents = new DesktopAssignedAgents(registry, roles);
  const winPath = "/a\\_temp\\repo\\";
  const canonicalKey = `directory:${canonicalizeNavigationPath(winPath)}`;
  vi.spyOn(registry, "getCachedNavigationThread").mockReturnValue({
    source: "codex",
    id: "origin-win",
    title: "Windows origin",
    titleSource: "explicit",
    linkedDirectories: [{ id: canonicalKey, label: "repo", kind: "local", path: winPath }],
  } as ReturnType<typeof registry.getCachedNavigationThread>);
  try {
    const { requester } = desktopSetupProposals(
      registry,
      store,
      overlay,
      {
        plan: async (project) => ({
          projectKey: project,
          instanceId: "local",
          revision: "1",
          head: "abc",
          prerequisites: [],
          requiredGrants: [],
          changes: [],
        }),
        apply: async () => ({ status: "applied", readback: [], remaining: [] }),
      },
      () => ({ machineId: "m", instanceId: "local" }),
    );
    const proposal = await requester.request({ backend: "codex", threadId: "origin-win" }, canonicalKey);
    expect(proposal.plan.projectKey).toBe(canonicalKey);
  } finally {
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});
