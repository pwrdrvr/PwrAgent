import { mkdir } from "node:fs/promises";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { ANTIGRAVITY_ACP_STRATEGY } from "../acp/acp-local-strategies";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
  createOverlayStoreMock,
  MockBackendClient,
  nonRepositoryCwd,
} from "./helpers/backend-registry-fixture";

// Rule: one ACP front process serves every Antigravity session with the same
// access mode and setup variables; each session still gets its own worker
// (`--process-per-session`), which keeps workspace rules and skills apart. A
// front with setup variables stops once no thread uses those variables in
// that mode, and an idle close of its last sessions stops it. Before pooling,
// every thread with setup variables started its own front and nothing stopped
// it after an idle close.

const backend = "acp:antigravity";
const ENV_VAR = "FIXTURE_TOOLCHAIN";
type Access = "default" | "full-access";
type Environment = "none" | "node" | "python";
type Workspace = "orchard" | "garden";
type Group = `${Access}/${Environment}` | `${Access}/${Environment}/${Workspace}`;
type ThreadModel = { access: Access; cwd: string; additional?: boolean; selected: Environment; applied: Environment };
type Model = { threads: ThreadModel[] };
type Front = { group: Group; closed: boolean; loaded: Set<string> };
type Action =
  | { type: "start"; access: Access; workspace?: Workspace }
  | { type: "environment"; thread: number; environment: Environment }
  | { type: "turn"; thread: number }
  | { type: "additional"; thread: number; attached: boolean }
  | { type: "access"; thread: number; access: Access }
  | { type: "settle"; thread: number }
  | { type: "runtime-option"; thread: number; sweepFirst: boolean }
  | { type: "expect-front"; group: Group; live: boolean }
  | { type: "idle" };

const MAX_THREADS = 3;
const modeValues = [
  { value: "default", name: "Default" },
  { value: "accept-edits", name: "Accept Edits" },
];
const runtimeOptions = [{
  type: "select", id: "mode", category: "mode", name: "Mode", currentValue: "default", options: modeValues,
}, {
  type: "select", id: "speed", name: "Speed", currentValue: "normal",
  options: [{ value: "normal", name: "Normal" }, { value: "fast", name: "Fast" }],
}];

async function exercise(actions: Action[], plain = false): Promise<void> {
  const workspaces = { orchard: path.join(nonRepositoryCwd, "orchard"), garden: path.join(nonRepositoryCwd, "garden") };
  await Promise.all(Object.values(workspaces).map((cwd) => mkdir(cwd, { recursive: true })));
  const sessions = createAcpSessionStoreMock([]);
  const agents = createAcpAgentStoreMock([]);
  const base = createKimiAgentRecord(backend);
  agents.upsertInstalledAgent({
    ...base, registryId: "antigravity", name: "Antigravity", version: plain ? "1.5.20" : "1.5.16",
    launchDescriptor: {
      ...base.launchDescriptor!, registryId: "antigravity",
      command: ANTIGRAVITY_ACP_STRATEGY.spawn.command, args: [...ANTIGRAVITY_ACP_STRATEGY.spawn.args],
    },
    runtimeCapabilities: {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      configOptions: [{
        id: "mode", label: "Mode", type: "select" as const, category: "mode" as const, currentValue: "default",
        values: modeValues.map((entry) => ({ value: entry.value, label: entry.name })),
      }],
      modes: {
        availableModes: modeValues.map((entry) => ({ id: entry.value, label: entry.name })),
        currentModeId: "default",
      },
    },
  });
  const overlayStore = createOverlayStoreMock();
  const fronts: Front[] = [];
  let nextSession = 0;
  const liveFronts = () => fronts.filter((front) => !front.closed);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }),
    overlayStore,
    acpAgentStore: agents,
    acpSessionStore: sessions,
    resolvePassSetupVariablesToAgents: () => true,
    ...(plain ? { mcpConnectionService: { registerBridge: vi.fn(), requestGatewayToolOperation: vi.fn() } } : {}),
    createAcpTransport: (agent) => {
      const access: Access = agent.launchDescriptor?.args.includes("--dangerously-skip-permissions")
        ? "full-access" : "default";
      const environment = (agent.launchDescriptor?.env[ENV_VAR] ?? "none") as Environment;
      const front: Front = { group: `${access}/${environment}`, closed: false, loaded: new Set() };
      const sharedWorkspace = !agent.launchDescriptor?.args.includes("--process-per-session");
      let workspace: Workspace | undefined;
      fronts.push(front);
      return new class extends FakeAcpAgentTransport {
        override async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
          if (front.closed) throw new Error("ACP transport is closed");
          const sessionId = String(params?.sessionId ?? "");
          if (sharedWorkspace && (method === "session/new" || method === "session/load")) {
            const cwd = path.basename(String(params?.cwd)) as Workspace;
            expect(cwd === "orchard" || cwd === "garden").toBe(true);
            expect(params?.additionalDirectories ?? []).toEqual([]);
            workspace ??= cwd;
            expect(cwd).toBe(workspace);
            front.group = `${access}/${environment}/${workspace}`;
          }
          switch (method) {
            case "initialize":
              return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } };
            case "session/new": {
              const created = `session-${++nextSession}`;
              front.loaded.add(created);
              return { sessionId: created, configOptions: runtimeOptions };
            }
            case "session/load":
              // A transfer closes the session on its previous process first.
              for (const other of liveFronts()) {
                if (other !== front) expect(other.loaded.has(sessionId)).toBe(false);
              }
              front.loaded.add(sessionId);
              return { sessionId, configOptions: runtimeOptions };
            case "session/close":
              expect(front.loaded.delete(sessionId)).toBe(true);
              return {};
            case "session/set_config_option":
              expect(front.loaded.has(sessionId)).toBe(true);
              return { configOptions: runtimeOptions };
            case "session/prompt":
              expect(front.loaded.has(sessionId)).toBe(true);
              this.emitSessionUpdate(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Done" },
              });
              return { stopReason: "end_turn" };
            default:
              return await super.request(method, params);
          }
        }

        override async close(): Promise<void> {
          front.closed = true;
          await super.close();
        }
      }();
    },
  });
  const completions = new Map<string, () => void>();
  const unsubscribe = registry.onEvent((event) => {
    if (event.notification.method !== "turn/completed") return;
    completions.get(event.notification.params.threadId)?.();
  });
  const threadIds: string[] = [];
  const model: Model = { threads: [] };
  const acpBackend = registry.constructionPorts().acpBackend;
  const groupOf = (thread: ThreadModel, environment = thread.applied): Group => plain && !thread.additional
    ? `${thread.access}/${environment}/${path.basename(thread.cwd) as Workspace}`
    : `${thread.access}/${environment}`;
  try {
    for (const action of actions) {
      switch (action.type) {
        case "start": {
          if (model.threads.length >= MAX_THREADS) continue;
          const cwd = workspaces[action.workspace ?? "orchard"];
          const { threadId } = await registry.startThread({ backend, cwd, executionMode: action.access });
          threadIds.push(threadId);
          model.threads.push({ access: action.access, cwd, selected: "none", applied: "none" });
          break;
        }
        case "environment": {
          const thread = model.threads[action.thread];
          if (!thread) continue;
          await overlayStore.setThreadCodexEnvironmentRuntime!({
            backend,
            threadId: threadIds[action.thread]!,
            codexEnvironmentRuntime: action.environment === "none" ? undefined : {
              environmentId: action.environment,
              environmentName: action.environment,
              executionTarget: "local",
              cwd: thread.cwd,
              setupStatus: "completed",
              shellEnvironment: { [ENV_VAR]: action.environment },
              actions: [],
            } as never,
          });
          thread.selected = action.environment;
          break;
        }
        case "turn": {
          const thread = model.threads[action.thread];
          if (!thread) continue;
          const threadId = threadIds[action.thread]!;
          const completed = new Promise<void>((resolve) => completions.set(threadId, resolve));
          await registry.startTurn({ backend, threadId, input: [{ type: "text", text: "Test prompt" }] });
          await completed;
          completions.delete(threadId);
          thread.applied = thread.selected;
          // The turn ran on the one process for its access and variables.
          const owners = liveFronts().filter((front) => front.loaded.has(threadId));
          expect(owners.map((front) => front.group)).toEqual([groupOf(thread)]);
          break;
        }
        case "additional": {
          const thread = model.threads[action.thread];
          if (!thread) continue;
          await acpBackend.syncSessionAdditionalDirectories(backend, threadIds[action.thread]!,
            action.attached ? [workspaces.garden] : []);
          thread.additional = action.attached;
          break;
        }
        case "access": {
          const thread = model.threads[action.thread];
          if (!thread || thread.access === action.access) continue;
          await registry.setThreadExecutionMode({ backend, threadId: threadIds[action.thread]!, executionMode: action.access });
          thread.access = action.access;
          break;
        }
        case "settle": {
          const thread = model.threads[action.thread];
          if (!thread) continue;
          const threadId = threadIds[action.thread]!;
          // The first close starts the clock for a session it has not seen.
          for (let pass = 0; pass < 2; pass++) {
            await acpBackend.closeSettledSession(backend, threadId, () => false, async () => true);
          }
          const group = groupOf(thread);
          const shared = model.threads.some((other) => other !== thread && groupOf(other) === group);
          // Settling the last thread with these variables stops their process.
          if (!group.endsWith("/none") && !shared) {
            expect(liveFronts().map((front) => front.group)).not.toContain(group);
          }
          break;
        }
        case "expect-front":
          expect(liveFronts().some((front) => front.group === action.group)).toBe(action.live);
          break;
        case "runtime-option": {
          const threadId = threadIds[action.thread]!;
          const front = liveFronts().find((candidate) => candidate.group === groupOf(model.threads[action.thread]!));
          expect(front?.loaded.size).toBe(0);
          const scheduler = fc.schedulerFor(action.sweepFirst ? [2, 1] : [1, 2]);
          const clientSelected = Promise.withResolvers<void>();
          // Delay delivery to the caller after the real per-session lock releases.
          const lock = acpBackend["environmentClientLocks"];
          const run = lock.run.bind(lock);
          using _handout = vi.spyOn(lock, "run").mockImplementationOnce(async (key, task) => {
            const selected = await run(key, task);
            const delivery = scheduler.schedule(Promise.resolve(selected), "client delivery");
            clientSelected.resolve();
            return await delivery;
          });
          const update = registry.setAcpSessionRuntimeOption({
            backend, threadId, source: "configOption", optionId: "speed", value: "fast",
          });
          void update.catch(() => undefined);
          await Promise.race([clientSelected.promise, update]);
          const swept = scheduler.schedule(Promise.resolve(), "idle sweep").then(() => acpBackend.closeIdleSessions({
            idleMs: 0, isSessionBusy: () => false,
          }));
          await scheduler.waitOne();
          if (action.sweepFirst) await swept;
          else await update;
          await scheduler.waitAll();
          await swept;
          expect((await update).runtimeState?.configValues?.speed).toBe("fast");
          if (action.sweepFirst) expect(liveFronts()).toContain(front);
          break;
        }
        case "idle": {
          // The first sweep starts the clock for sessions it has not seen.
          for (let pass = 0; pass < 2; pass++) {
            await acpBackend.closeIdleSessions({ idleMs: 0, isSessionBusy: () => false });
          }
          // Only the two shared access-mode processes may outlive an idle close.
          expect(liveFronts().filter((front) => !front.group.endsWith("/none"))).toEqual([]);
          break;
        }
      }
      const live = liveFronts();
      // At most one process per access mode and set of setup variables.
      const groups = live.map((front) => front.group);
      expect(new Set(groups).size).toBe(groups.length);
      // A process with setup variables runs only while a thread uses them.
      const used = new Set(model.threads.map((thread) => groupOf(thread)));
      for (const group of groups) {
        if (!plain && !group.endsWith("/none")) expect(used).toContain(group);
      }
      // No session is open in two processes.
      for (const threadId of threadIds) {
        expect(live.filter((front) => front.loaded.has(threadId)).length).toBeLessThanOrEqual(1);
      }
    }
  } finally {
    unsubscribe();
    await registry.close();
  }
}

const threadIndex = fc.integer({ min: 0, max: MAX_THREADS - 1 });
const actionArbitrary: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    type: fc.constant("start" as const),
    access: fc.constantFrom<Access>("default", "full-access"),
    workspace: fc.constantFrom<Workspace>("orchard", "garden"),
  }),
  fc.record({
    type: fc.constant("environment" as const),
    thread: threadIndex,
    environment: fc.constantFrom<Environment>("none", "node", "python"),
  }),
  fc.record({ type: fc.constant("turn" as const), thread: threadIndex }),
  fc.record({ type: fc.constant("access" as const), thread: threadIndex, access: fc.constantFrom<Access>("default", "full-access") }),
  fc.record({ type: fc.constant("settle" as const), thread: threadIndex }),
  fc.constant({ type: "idle" as const }),
);

describe("Antigravity process pool", () => {
  it("shares one process per access mode and setup variables and stops it after its last thread leaves", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(actionArbitrary, { minLength: 4, maxLength: 16, size: "max" }),
      async (actions) => await exercise([
        { type: "start", access: "default", workspace: "orchard" },
        { type: "start", access: "default", workspace: "garden" },
        ...actions,
      ]),
    ), { numRuns: Number(process.env.MBT_RUNS ?? 8) });
  });

  it("reuses a plain front only for the same workspace, access and environment", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(actionArbitrary, { minLength: 4, maxLength: 16, size: "max" }),
      async (actions) => await exercise([
        { type: "start", access: "default", workspace: "orchard" },
        { type: "start", access: "default", workspace: "garden" },
        { type: "start", access: "default", workspace: "orchard" },
        ...actions,
      ], true),
    ), { numRuns: Number(process.env.MBT_RUNS ?? 8) });
  });

  it("transfers a multi-root session to a worker and leaves its workspace peer in plain mode", async () => {
    await exercise([
      { type: "start", access: "default", workspace: "orchard" },
      { type: "start", access: "default", workspace: "orchard" },
      { type: "additional", thread: 0, attached: true },
      { type: "turn", thread: 0 },
      { type: "turn", thread: 1 },
      { type: "additional", thread: 0, attached: false },
      { type: "turn", thread: 0 },
      { type: "idle" },
    ], true);
  });

  it("shares one worker-mode front across workspaces with identical setup variables", async () => {
    await exercise([
      { type: "start", access: "default", workspace: "orchard" },
      { type: "start", access: "default", workspace: "garden" },
      { type: "environment", thread: 0, environment: "node" },
      { type: "environment", thread: 1, environment: "node" },
      { type: "turn", thread: 0 },
      { type: "turn", thread: 1 },
    ]);
  });

  it("stops a process with setup variables after its sessions close for idleness", async () => {
    await exercise([
      { type: "start", access: "default" },
      { type: "environment", thread: 0, environment: "node" },
      { type: "turn", thread: 0 },
      { type: "idle" },
      { type: "turn", thread: 0 },
    ]);
  });

  it("keeps a shared process while another thread with the same variables still routes there", async () => {
    await exercise([
      { type: "start", access: "default" },
      { type: "start", access: "default" },
      { type: "environment", thread: 0, environment: "node" },
      { type: "environment", thread: 1, environment: "node" },
      { type: "turn", thread: 0 },
      { type: "turn", thread: 1 },
      // Thread 1 is closed but still routed there, so settling thread 0
      // cannot judge it and keeps the process.
      { type: "settle", thread: 1 },
      { type: "settle", thread: 0 },
      { type: "expect-front", group: "default/node", live: true },
      { type: "idle" },
      { type: "expect-front", group: "default/node", live: false },
      { type: "turn", thread: 0 },
    ]);
  });

  it.each([
    { order: "before", sweepFirst: true },
    { order: "after", sweepFirst: false },
  ])("applies a runtime option when the sweep runs $order the write", async ({ sweepFirst }) => {
    await exercise([
      { type: "start", access: "default" },
      { type: "start", access: "default" },
      { type: "environment", thread: 0, environment: "node" },
      { type: "environment", thread: 1, environment: "node" },
      { type: "turn", thread: 0 },
      { type: "turn", thread: 1 },
      // Targeted closes keep the front because each can only judge one route.
      { type: "settle", thread: 0 },
      { type: "settle", thread: 1 },
      { type: "runtime-option", thread: 0, sweepFirst },
      { type: "idle" },
    ]);
  });

  it("moves a thread back to the shared process when its setup variables are cleared", async () => {
    await exercise([
      { type: "start", access: "default" },
      { type: "environment", thread: 0, environment: "python" },
      { type: "turn", thread: 0 },
      { type: "environment", thread: 0, environment: "none" },
      { type: "turn", thread: 0 },
      { type: "access", thread: 0, access: "full-access" },
      { type: "turn", thread: 0 },
    ]);
  });
});
