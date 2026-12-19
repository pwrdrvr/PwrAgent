import { mkdir } from "node:fs/promises";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { AcpAgentClient, AcpSessionTransferBusyError } from "../acp/acp-client";
import { ANTIGRAVITY_ACP_STRATEGY } from "../acp/acp-local-strategies";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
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
type Environment = "none" | "node" | "python" | `toolchain-${number}`;
type Workspace = "orchard" | "garden";
type Group = `${Access}/${Environment}` | `${Access}/${Environment}/${Workspace}`;
type ThreadModel = {
  access: Access;
  cwd: string;
  additional?: boolean;
  selectedAdditional?: boolean;
  selected: Environment;
  applied: Environment;
};
type Model = { threads: ThreadModel[] };
type Front = { group: Group; closed: boolean; disconnected?: boolean; loaded: Set<string> };
type Action =
  | { type: "start"; access: Access; workspace?: Workspace }
  | { type: "environment"; thread: number; environment: Environment }
  | { type: "turn"; thread: number }
  | { type: "additional"; thread: number; attached: boolean }
  | { type: "access"; thread: number; access: Access }
  | { type: "settle"; thread: number }
  | { type: "delete"; thread: number }
  | { type: "move-refused"; thread: number }
  | { type: "clear-refused"; thread: number }
  | { type: "join-during-reap"; thread: number; environment: Environment; failFirst: boolean }
  | { type: "sweep-budget"; settledThread?: number }
  | { type: "runtime-option"; thread: number; sweepFirst: boolean; move?: boolean; overlap?: boolean }
  | { type: "expect-front"; group: Group; live: boolean }
  | { type: "stop-worker"; thread: number }
  | { type: "probe"; advertised: boolean; refuseClose?: boolean }
  | { type: "idle-scan-budget"; busyCount: number }
  | { type: "disconnect"; thread: number }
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

function countMapVisits<K, V>(map: Map<K, V>, visit: () => void) {
  const entries = map[Symbol.iterator].bind(map);
  const values = map.values.bind(map);
  const count = <T>(value: T): T => { visit(); return value; };
  const entriesSpy = vi.spyOn(map, Symbol.iterator).mockImplementation(() => entries().map(count));
  const valuesSpy = vi.spyOn(map, "values").mockImplementation(() => values().map(count));
  return { [Symbol.dispose]() { entriesSpy.mockRestore(); valuesSpy.mockRestore(); } };
}

function countSetVisits<T>(set: Set<T> | undefined, visit: () => void) {
  if (!set) return undefined;
  const values = set[Symbol.iterator].bind(set);
  return vi.spyOn(set, Symbol.iterator).mockImplementation(() => values().map((value) => {
    visit();
    return value;
  }));
}

async function exercise(actions: Action[], maxThreads = MAX_THREADS, plain = false): Promise<void> {
  const workspaces = { orchard: path.join(nonRepositoryCwd, "orchard"), garden: path.join(nonRepositoryCwd, "garden") };
  await Promise.all(Object.values(workspaces).map((cwd) => mkdir(cwd, { recursive: true })));
  const records: Parameters<typeof createAcpSessionStoreMock>[0] = [];
  const sessions = {
    ...createAcpSessionStoreMock(records),
    deleteSession: (backendId: string, sessionId: string) => {
      const index = records.findIndex((record) => record.backendId === backendId && record.sessionId === sessionId);
      if (index >= 0) records.splice(index, 1);
    },
  };
  const agents = createAcpAgentStoreMock([]);
  const base = createKimiAgentRecord(backend);
  agents.upsertInstalledAgent({
    ...base, registryId: "antigravity", name: "Antigravity", version: plain ? "1.6.0" : "1.5.16",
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
  let heldTurn: { entered: PromiseWithResolvers<void>; settled: PromiseWithResolvers<void>; cancelled: boolean } | undefined;
  let advertiseProbeCommands: (() => void) | undefined;
  let refuseSessionClose = false;
  let holdProcessClose: (() => Promise<void>) | undefined;
  let onFrontStarted: (() => void) | undefined;
  let nextSession = 0;
  const liveFronts = () => fronts.filter((front) => !front.closed);
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }),
    overlayStore,
    acpAgentStore: agents,
    acpSessionStore: sessions,
    acpRolloutStore: {
      appendUpdate: () => {},
      readReplay: () => new AcpSessionReplayNormalizer().replay(),
      readUpdates: () => [],
      deleteSession: () => {},
    },
    resolvePassSetupVariablesToAgents: () => true,
    ...(plain ? { mcpConnectionService: { registerBridge: vi.fn(), requestGatewayToolOperation: vi.fn() } } : {}),
    createAcpTransport: (agent) => {
      const access: Access = agent.launchDescriptor?.args.includes("--dangerously-skip-permissions")
        ? "full-access" : "default";
      const environment = (agent.launchDescriptor?.env[ENV_VAR] ?? "none") as Environment;
      expect(agent.launchDescriptor?.args, `worker fallback for ${access} front with environment ${environment}`)
        .toContain("--process-per-session");
      const scopedFront = Boolean(agent.launchDescriptor?.antigravityWorkspaceScoped);
      let workspace: Workspace | undefined;
      const front: Front = { group: `${access}/${environment}`, closed: false, loaded: new Set() };
      fronts.push(front);
      onFrontStarted?.();
      return new class extends FakeAcpAgentTransport {
        readonly antigravityPlain = scopedFront;
        get disconnected(): boolean { return Boolean(front.disconnected); }

        override async notify(method: string, params?: Record<string, unknown>): Promise<void> {
          if (method === "session/cancel" && heldTurn) {
            expect(front.loaded.has(String(params?.sessionId))).toBe(true);
            heldTurn.cancelled = true;
            heldTurn.settled.resolve();
          }
          await super.notify(method, params);
        }

        override async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
          if (front.closed) throw new Error("ACP transport is closed");
          const sessionId = String(params?.sessionId ?? "");
          if (scopedFront && (method === "session/new" || method === "session/load")) {
            const cwd = path.basename(String(params?.cwd)) as Workspace;
            expect(cwd === "orchard" || cwd === "garden").toBe(true);
            expect(params?.additionalDirectories ?? []).toEqual([]);
            workspace ??= cwd;
            expect(cwd).toBe(workspace);
            front.group = `${access}/${environment}/${workspace}`;
          }
          switch (method) {
            case "initialize":
              return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {}, delete: {} } } };
            case "session/new": {
              const created = `session-${++nextSession}`;
              front.loaded.add(created);
              if (Array.isArray(params?.mcpServers) && params.mcpServers.length === 0) {
                advertiseProbeCommands = () => this.emitSessionUpdate(created, {
                  sessionUpdate: "available_commands_update",
                  availableCommands: [{ name: "compact", description: "Compact the conversation" }],
                });
              }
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
              if (refuseSessionClose) {
                refuseSessionClose = false;
                throw new Error("Fixture refused session close");
              }
              expect(front.loaded.delete(sessionId)).toBe(true);
              return {};
            case "session/delete":
              front.loaded.delete(sessionId);
              return {};
            case "session/set_config_option":
              expect(front.loaded.has(sessionId)).toBe(true);
              return { configOptions: runtimeOptions };
            case "session/prompt":
              expect(front.loaded.has(sessionId)).toBe(true);
              if (heldTurn) {
                heldTurn.entered.resolve();
                await heldTurn.settled.promise;
                return { stopReason: "cancelled" };
              }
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
          if (environment !== "none") await holdProcessClose?.();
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
          if (model.threads.length >= maxThreads) continue;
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
          thread.additional = thread.selectedAdditional;
          // The turn ran on the one process for its access and variables.
          const owners = liveFronts().filter((front) => front.loaded.has(threadId));
          expect(owners.map((front) => front.group)).toEqual([groupOf(thread)]);
          break;
        }
        case "additional": {
          const thread = model.threads[action.thread];
          if (!thread) continue;
          await acpBackend.syncSessionAdditionalDirectories(backend, threadIds[action.thread]!,
            action.attached ? [thread.cwd === workspaces.orchard ? workspaces.garden : workspaces.orchard] : []);
          // A directory change selects the next route. The current process
          // keeps ownership until a turn or access change transfers it.
          thread.selectedAdditional = action.attached;
          break;
        }
        case "access": {
          const thread = model.threads[action.thread];
          if (!thread || thread.access === action.access) continue;
          await registry.setThreadExecutionMode({ backend, threadId: threadIds[action.thread]!, executionMode: action.access });
          thread.access = action.access;
          thread.additional = thread.selectedAdditional;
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
        case "delete": {
          const threadId = threadIds[action.thread];
          if (!threadId) continue;
          await acpBackend.deleteSession(backend, threadId);
          threadIds.splice(action.thread, 1);
          model.threads.splice(action.thread, 1);
          break;
        }
        case "move-refused": {
          const threadId = threadIds[action.thread]!;
          const before = liveFronts();
          const owner = before.find((front) => front.loaded.has(threadId));
          refuseSessionClose = true;
          await expect(acpBackend.moveAntigravitySession(threadId, "full-access"))
            .rejects.toThrow("Fixture refused session close");
          expect(liveFronts()).toEqual(before);
          expect(owner?.loaded.has(threadId)).toBe(true);
          break;
        }
        case "clear-refused": {
          const threadId = threadIds[action.thread]!;
          const front = liveFronts().find((candidate) => candidate.loaded.has(threadId));
          expect(front?.group).toBe(groupOf(model.threads[action.thread]!));
          refuseSessionClose = true;
          await expect(acpBackend.prepareSessionEnvironment(backend, threadId)).rejects.toThrow("Fixture refused session close");
          await registry.setAcpSessionRuntimeOption({
            backend, threadId, source: "configOption", optionId: "speed", value: "fast",
          });
          expect(liveFronts().find((candidate) => candidate.loaded.has(threadId))).toBe(front);
          break;
        }
        case "join-during-reap": {
          const threadId = threadIds[action.thread]!;
          const closing = Promise.withResolvers<void>();
          const finishClose = Promise.withResolvers<void>();
          holdProcessClose = () => {
            closing.resolve();
            if (action.failFirst) {
              holdProcessClose = undefined;
              return Promise.reject(new Error("Fixture reap timed out"));
            }
            return finishClose.promise;
          };
          const sweep = acpBackend.closeIdleSessions({ idleMs: 0, isSessionBusy: () => false });
          let join: Promise<void> | undefined;
          try {
            if (action.failFirst) await sweep;
            else await Promise.race([closing.promise, sweep]);
            const next = Promise.withResolvers<"new process" | "wait for reaping">();
            onFrontStarted = () => next.resolve("new process");
            const dispose = acpBackend["disposeAcpClient"].bind(acpBackend);
            const cleanup = acpBackend as unknown as { disposeAcpClient: typeof dispose };
            using _dispose = vi.spyOn(cleanup, "disposeAcpClient").mockImplementation((entry) => {
              next.resolve("wait for reaping");
              return dispose(entry);
            });
            join = acpBackend.prepareSessionEnvironment(backend, threadId, { [ENV_VAR]: action.environment });
            expect(await Promise.race([next.promise, join])).toBe("wait for reaping");
          } finally {
            holdProcessClose = undefined;
            onFrontStarted = undefined;
            finishClose.resolve();
            await Promise.all([join, sweep]);
          }
          model.threads[action.thread]!.applied = action.environment;
          break;
        }
        case "sweep-budget": {
          let visits = 0;
          const visit = () => { visits++; };
          using _routes = countMapVisits(acpBackend["environmentClients"], visit);
          using _owners = countMapVisits(acpBackend["multiSlotSessionOwners"], visit);
          using _fronts = countMapVisits(acpBackend["environmentFronts"], visit);
          using _subAgents = countMapVisits(acpBackend["subAgentSessions"], visit);
          using _clients = countMapVisits(acpBackend["ownedAcpClients"], visit);
          if (action.settledThread !== undefined) {
            const threadId = threadIds[action.settledThread]!;
            const entry = acpBackend["findSessionOwner"](backend, threadId);
            using _environment = countSetVisits(entry?.environmentSessions, visit);
            using _claimed = countSetVisits(entry?.claimedSessions, visit);
            await acpBackend.closeSettledSession(backend, threadId, () => false, async () => true);
            expect(liveFronts().some((front) => front.group === "default/node")).toBe(true);
            expect(visits).toBeLessThanOrEqual(2);
            break;
          }
          await acpBackend.closeIdleSessions({ idleMs: 0, isSessionBusy: () => false });
          const environmentFronts = liveFronts().filter((front) => !front.group.endsWith("/none"));
          expect(environmentFronts).toEqual([]);
          expect(visits).toBeLessThanOrEqual(threadIds.length * 2);
          break;
        }
        case "runtime-option": {
          const threadId = threadIds[action.thread]!;
          const front = liveFronts().find((candidate) => candidate.group === groupOf(model.threads[action.thread]!));
          expect(front?.loaded.size).toBe(0);
          const scheduler = fc.schedulerFor(action.sweepFirst ? [2, 1] : [1, 2]);
          const clientSelected = Promise.withResolvers<void>();
          let update: ReturnType<typeof registry.setAcpSessionRuntimeOption>;
          {
            using _earlier = action.overlap ? await acpBackend.acquireClientForSession(backend, threadId) : undefined;
            // Delay delivery to the caller after the real per-session lock releases.
            const lock = acpBackend["environmentClientLocks"];
            const run = lock.run.bind(lock);
            using _handout = vi.spyOn(lock, "run").mockImplementationOnce(async (key, task) => {
              const selected = await run(key, task);
              const delivery = scheduler.schedule(Promise.resolve(selected), "client delivery");
              clientSelected.resolve();
              return await delivery;
            });
            update = registry.setAcpSessionRuntimeOption({
              backend, threadId, source: "configOption", optionId: "speed", value: "fast",
            });
            void update.catch(() => undefined);
            await Promise.race([clientSelected.promise, update]);
          }
          if (action.move) {
            const move = () => registry.setThreadExecutionMode({ backend, threadId, executionMode: "full-access" });
            const attempt = await move().catch((error: unknown) => error);
            await scheduler.waitAll();
            expect((await update).runtimeState?.configValues?.speed).toBe("fast");
            if (!(attempt instanceof AcpSessionTransferBusyError)) throw new Error("Expected the session transfer to defer");
            await attempt.ready;
            await move();
            model.threads[action.thread]!.access = "full-access";
            break;
          }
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
        case "stop-worker": {
          const threadId = threadIds[action.thread]!;
          await acpBackend.syncSessionAdditionalDirectories(backend, threadId, [workspaces.garden]);
          const turn = { entered: Promise.withResolvers<void>(), settled: Promise.withResolvers<void>(), cancelled: false };
          heldTurn = turn;
          try {
            const { turnId } = await registry.startTurn({ backend, threadId, input: [{ type: "text", text: "Hold" }] });
            await turn.entered.promise;
            // Scope becomes eligible while the worker still owns the active turn.
            await acpBackend.syncSessionAdditionalDirectories(backend, threadId, []);
            await registry.interruptTurn({ backend, threadId, turnId });
            expect(turn.cancelled).toBe(true);
          } finally {
            turn.settled.resolve();
            heldTurn = undefined;
          }
          break;
        }
        case "probe": {
          const existingSessions = liveFronts().flatMap((front) => [...front.loaded]);
          refuseSessionClose = action.refuseClose === true;
          const probe = registry["runAcpAvailableCommandProbe"]({
            backend, repositoryPath: workspaces.orchard,
            deadlineAt: Date.now() + (action.advertised ? 1000 : 0),
          });
          if (action.advertised) {
            await vi.waitFor(() => expect(registry["acpAvailableCommandWaiters"].size).toBe(1));
            advertiseProbeCommands?.();
          }
          const commands = await probe;
          expect(commands.map(({ name }) => name)).toEqual(action.advertised ? ["compact"] : []);
          const sessionId = `session-${nextSession}`;
          if (action.refuseClose) {
            const front = liveFronts().find((candidate) => candidate.loaded.has(sessionId))!;
            expect(front).toBeDefined();
            await acpBackend.closeIdleSessions({ idleMs: 600_000, isSessionBusy: () => false });
            expect(front.closed).toBe(existingSessions.length === 0);
          }
          expect(acpBackend["findSessionOwner"](backend, sessionId)).toBeUndefined();
          expect(liveFronts().flatMap((front) => [...front.loaded])).toEqual(existingSessions);
          break;
        }
        case "idle-scan-budget": {
          const front = liveFronts()[0]!;
          const client = acpBackend["findSessionOwner"](backend, threadIds[0]!)?.client;
          if (!(client instanceof AcpAgentClient)) throw new Error("Expected the real ACP client");
          const loaded = client["loadedSessionCwds"];
          const keys = loaded.keys.bind(loaded);
          let visits = 0;
          using _keys = vi.spyOn(loaded, "keys").mockImplementation(() => keys().map((id) => {
            visits++;
            return id;
          }));
          const startCount = front.loaded.size;
          const busy = new Set(threadIds.slice(0, action.busyCount));
          while (front.loaded.size > busy.size) {
            const before = front.loaded.size;
            await acpBackend.closeIdleSessions({ idleMs: 0, isSessionBusy: (_backend, id) => busy.has(id) });
            expect(before - front.loaded.size).toBe(Math.min(before - busy.size, 16));
          }
          expect(visits).toBe(startCount);
          expect(front.loaded).toEqual(busy);
          if (busy.size > 0) {
            for (let pass = 0; pass <= Math.ceil(busy.size / 16) && !front.closed; pass++) {
              await acpBackend.closeIdleSessions({ idleMs: 0, isSessionBusy: () => false });
            }
          }
          expect(front.closed).toBe(true);
          break;
        }
        case "disconnect": {
          const threadId = threadIds[action.thread];
          if (!threadId) continue;
          const front = liveFronts().find((entry) => entry.loaded.has(threadId));
          if (!front || front.group.split("/").length !== 3) continue;
          front.disconnected = true;
          await acpBackend.closeIdleSessions({ idleMs: 0, isSessionBusy: () => true });
          expect(front.closed).toBe(true);
          expect(acpBackend["findSessionOwner"](backend, threadId)).toBeUndefined();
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
  fc.record({ type: fc.constant("delete" as const), thread: threadIndex }),
  fc.constant({ type: "idle" as const }),
);
const scopedActionArbitrary: fc.Arbitrary<Action> = fc.oneof(
  actionArbitrary,
  fc.record({ type: fc.constant("disconnect" as const), thread: threadIndex }),
);

const idleSharedFront: Action[] = [
  { type: "start", access: "default" },
  { type: "start", access: "default" },
  { type: "environment", thread: 0, environment: "node" },
  { type: "environment", thread: 1, environment: "node" },
  { type: "turn", thread: 0 },
  { type: "turn", thread: 1 },
  // Targeted closes keep the front because each can only judge one route.
  { type: "settle", thread: 0 },
  { type: "settle", thread: 1 },
];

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

  it("retires a settled front after its other route is deleted", () => exercise([
    { type: "start", access: "default" },
    { type: "start", access: "default" },
    { type: "environment", thread: 0, environment: "node" },
    { type: "environment", thread: 1, environment: "node" },
    { type: "turn", thread: 0 },
    { type: "turn", thread: 1 },
    { type: "delete", thread: 0 },
    { type: "settle", thread: 0 },
  ]));

  it("keeps the applied environment when clearing it fails to close the worker", () => exercise([
    { type: "start", access: "default" },
    { type: "environment", thread: 0, environment: "node" },
    { type: "turn", thread: 0 },
    { type: "clear-refused", thread: 0 },
  ]));

  it.each([
    { state: "in progress", failFirst: false },
    { state: "retrying after failure", failFirst: true },
  ])("fences a replacement while the prior reap is $state", ({ failFirst }) => exercise([
    { type: "start", access: "default" },
    { type: "start", access: "default" },
    { type: "environment", thread: 0, environment: "node" },
    { type: "turn", thread: 0 },
    { type: "join-during-reap", thread: 1, environment: "node", failFirst },
    { type: "idle" },
  ]));

  it("bounds global routing visits during an idle sweep", async () => {
    const actions: Action[] = [];
    for (let thread = 0; thread < 6; thread++) {
      actions.push(
        { type: "start", access: "default" },
        { type: "environment", thread, environment: `toolchain-${thread % 3}` },
        { type: "turn", thread },
      );
    }
    await exercise([...actions, { type: "sweep-budget" }], 6);
  });

  it("lets an assigned runtime write finish before moving that session", () => exercise([
    ...idleSharedFront,
    { type: "runtime-option", thread: 0, sweepFirst: false, move: true },
    { type: "idle" },
  ]));

  it("stops a settled close check at the first other route on a cold front", () => exercise([
    ...idleSharedFront,
    { type: "sweep-budget", settledThread: 0 },
    { type: "idle" },
  ]));

  it("keeps the second hand-out alive after the first lease on the same session ends", () => exercise([
    ...idleSharedFront,
    { type: "runtime-option", thread: 0, sweepFirst: true, overlap: true },
    { type: "idle" },
  ]));

  it.each([false, true])("releases only an unused workspace front on refused transfer (peer: %s)", (peer) => exercise([
    { type: "start", access: "default" },
    ...(peer ? [{ type: "start", access: "full-access" } as const] : []),
    { type: "move-refused", thread: 0 },
    { type: "turn", thread: 0 },
  ], MAX_THREADS, true));

  it("stops the active worker after its session becomes eligible for a workspace front", () => exercise([
    { type: "start", access: "default" },
    { type: "stop-worker", thread: 0 },
  ], MAX_THREADS, true));

  it.each([true, false])("closes a command probe when advertisement is %s", (advertised) => exercise([
    { type: "probe", advertised },
  ], MAX_THREADS, true));

  it.each([false, true])("reaps a command probe after a refused close with a live peer %s", (hasPeer) => exercise([
    ...(hasPeer ? [{ type: "start", access: "default" } as const] : []),
    { type: "probe", advertised: false, refuseClose: true },
  ], MAX_THREADS, true));

  it.each([false, true])("visits each session once across capped sweeps with busy peers %s", async (hasBusyPeers) => {
    const busyCount = hasBusyPeers ? 3 : 0;
    const count = 17 + busyCount;
    const starts = Array.from({ length: count }, (): Action => ({ type: "start", access: "default" }));
    await exercise([...starts, { type: "idle-scan-budget", busyCount }], count, true);
  });

  it("reaps a disconnected workspace front during a sweep", () => exercise([
    { type: "start", access: "default" },
    { type: "disconnect", thread: 0 },
  ], MAX_THREADS, true));

  it("reuses a plain front only for the same workspace, access and environment", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(scopedActionArbitrary, { minLength: 4, maxLength: 16, size: "max" }),
      async (actions) => await exercise([
        { type: "start", access: "default", workspace: "orchard" },
        { type: "start", access: "default", workspace: "garden" },
        { type: "start", access: "default", workspace: "orchard" },
        ...actions,
      ], MAX_THREADS, true),
    ), { numRuns: Number(process.env.MBT_RUNS ?? 8) });
  });

  it("keeps the original workspace while a peer settles before the extra root takes effect", () => exercise([
    { type: "start", access: "default" },
    { type: "start", access: "default" },
    { type: "additional", thread: 0, attached: true },
    { type: "settle", thread: 1 },
    { type: "expect-front", group: "default/none/orchard", live: true },
    { type: "turn", thread: 0 },
    { type: "idle" },
  ], MAX_THREADS, true));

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
    ], MAX_THREADS, true);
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
      ...idleSharedFront,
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
