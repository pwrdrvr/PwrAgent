import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { grokExecutionModeFromArgs } from "../app-server/acp-backend-adapter";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { AcpRolloutStore } from "../acp/acp-rollout-store";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
  createOverlayStoreMock,
  MockBackendClient,
  nonRepositoryCwd,
  waitForCondition,
} from "./helpers/backend-registry-fixture";

const backend = "acp:grok" as const;
type GrokAccess = ThreadExecutionMode;
const GROK_MODES: readonly GrokAccess[] = ["default", "auto", "full-access"];

function modeRank(mode: GrokAccess): number {
  if (mode === "full-access") return 2;
  if (mode === "auto") return 1;
  return 0;
}

type Model = {
  applied: GrokAccess;
  active: boolean;
  pending?: GrokAccess;
  acceptedSteers: number;
};

type Action =
  | { type: "select"; access: GrokAccess }
  | { type: "cancel-queue" }
  | { type: "start" }
  | { type: "steer"; withImage: boolean; imageOnly?: boolean; reject: boolean }
  | { type: "finish" }
  | { type: "failed-load"; target: GrokAccess }
  | { type: "overlay-failure"; target: GrokAccess }
  | { type: "lower-access-prompt"; requested: GrokAccess }
  | { type: "finish-with-blocked-close" }
  | { type: "unblock-close" }
  | { type: "retry-downgrade" }
  | { type: "inherit"; child: "review" | "monitor" };

type Real = { dispatch: (model: Model, action: Action) => Promise<void> };

async function exercise(
  initial: GrokAccess,
  commands: Iterable<fc.AsyncCommand<Model, Real>>,
  options?: {
    shellEnvironment?: Record<string, string>;
  },
) {
  const sessionId = "grok-mbt-session";
  const sessions = createAcpSessionStoreMock([]);
  const base = createKimiAgentRecord(backend);
  const record = {
    ...base,
    registryId: "grok",
    name: "Grok Build",
    version: "1.0.92",
    launchDescriptor: {
      ...base.launchDescriptor!,
      registryId: "grok",
      command: "grok",
      args: ["agent", "stdio"],
    },
    runtimeCapabilities: {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      agentCapabilities: {
        loadSession: true,
      },
    },
  };
  const agents = createAcpAgentStoreMock([]);
  agents.upsertInstalledAgent(record);
  const rolloutUpdates: Array<{ sessionId: string; update: Record<string, unknown> }> = [];
  const rolloutStore = {
    appendUpdate: vi.fn((entry: { sessionId: string; update: Record<string, unknown> }) => {
      rolloutUpdates.push({ sessionId: entry.sessionId, update: entry.update });
    }),
    readUpdates: vi.fn(() => []),
    readReplay: vi.fn(() => ({ entries: [], messages: [] })),
    deleteSession: vi.fn(),
  } as unknown as AcpRolloutStore;

  const workers = new Set<GrokAccess>();
  const prompts: GrokAccess[] = [];
  const interjections: Array<{ access: GrokAccess; text: string; hasImages: boolean; accepted: boolean }> = [];
  let failNextLoad = false;
  let closeBlocked = false;
  let closeAttempts = 0;
  let rejectNextInterject = false;
  let active: { reply: () => void; done: Promise<void>; turnId: string } | undefined;
  let expectTerminal: (() => void) | undefined;
  let currentTurnId: string | undefined;
  let steerSeq = 0;

  const overlayStore = createOverlayStoreMock();
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({ threads: [] }),
    overlayStore,
    acpAgentStore: agents,
    acpSessionStore: sessions,
    acpRolloutStore: rolloutStore,
    createAcpTransport: (agent) => {
      const access = grokExecutionModeFromArgs(agent.launchDescriptor?.args ?? []);
      return new class extends FakeAcpAgentTransport {
        override async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
          switch (method) {
            case "initialize":
              expect(params?._meta).toEqual({ clientType: "extension" });
              return {
                protocolVersion: 1,
                agentCapabilities: {
                  loadSession: true,
                  promptCapabilities: { image: true },
                  sessionCapabilities: { close: {} },
                },
              };
            case "session/new":
            case "session/load":
              expect(workers.size).toBe(0);
              workers.add(access);
              if (method === "session/load" && failNextLoad) {
                failNextLoad = false;
                throw new Error("Lost the Grok load reply after opening the worker");
              }
              return { sessionId };
            case "session/close":
              expect(active).toBeUndefined();
              closeAttempts += 1;
              if (closeBlocked) throw new Error("A Grok background task is still running");
              expect(workers.delete(access)).toBe(true);
              return {};
            case "_x.ai/interject": {
              expect([...workers]).toEqual([access]);
              expect(access).toBe(sessions.getSession(backend, sessionId)?.executionMode);
              const hasImages = Array.isArray(params?.content) && params.content.length > 0;
              const accepted = !rejectNextInterject;
              rejectNextInterject = false;
              interjections.push({
                access,
                text: String(params?.text ?? ""),
                hasImages,
                accepted,
              });
              return accepted ? { result: { status: "queued" } } : { result: { status: "rejected" } };
            }
            case "session/prompt": {
              expect([...workers]).toEqual([access]);
              expect(access).toBe(sessions.getSession(backend, sessionId)?.executionMode);
              prompts.push(access);
              const reply = Promise.withResolvers<void>();
              const done = Promise.withResolvers<void>();
              expectTerminal = done.resolve;
              active = {
                done: done.promise,
                turnId: currentTurnId ?? "pending",
                reply: () => {
                  this.emitSessionUpdate(String(params?.sessionId), {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Grok reply" },
                  });
                  reply.resolve();
                },
              };
              await reply.promise;
              return { stopReason: "end_turn" };
            }
            default:
              return await super.request(method, params);
          }
        }
      }();
    },
  });

  const start = (executionMode?: GrokAccess) =>
    registry.startTurn({
      backend,
      threadId: sessionId,
      input: [{ type: "text", text: "Test prompt" }],
      executionMode,
    });

  const accessUpdates: unknown[] = [];
  const queuedNotifications: unknown[] = [];
  const queueClearedSnapshotSizes: number[] = [];
  const unsubscribe = registry.onEvent((event) => {
    if (event.notification.method === "turn/started") {
      currentTurnId = event.notification.params.turnId ?? undefined;
      if (active && currentTurnId) active.turnId = currentTurnId;
    }
    if (event.notification.method === "turn/completed") expectTerminal?.();
    if (event.notification.method === "thread/executionMode/updated") {
      accessUpdates.push(event.notification.params.executionMode);
    }
    if (event.notification.method === "thread/executionMode/queued") {
      queuedNotifications.push(event.notification.params);
    }
    if (event.notification.method === "thread/executionMode/queueCleared") {
      // Listeners reading the snapshot synchronously on queueCleared must never see a stale queue entry.
      queueClearedSnapshotSizes.push(Object.keys(registry.getQueuedExecutionModesSnapshot()).length);
    }
  });

  try {
    const catalog = (await registry.listBackends({ includeUnavailable: true })).backends.find(
      (entry) => entry.kind === backend,
    );
    expect(catalog?.executionModes.map((entry) => entry.mode)).toEqual(["default", "auto", "full-access"]);
    expect(catalog?.capabilities.steerTurn).toBe(true);

    await registry.startThread({ backend, cwd: nonRepositoryCwd, executionMode: initial });
    if (options?.shellEnvironment) {
      await registry.constructionPorts().acpBackend.prepareSessionEnvironment(
        backend,
        sessionId,
        options.shellEnvironment,
      );
    }

    const real: Real = {
      dispatch: async (model, action) => {
        switch (action.type) {
          case "select": {
            const beforeLogLen = (await overlayStore.getThreadOverlayState({ backend, threadId: sessionId }))
              ?.permissionTransitionLog?.length ?? 0;
            const wasSameQueued = model.active && model.pending === action.access;
            await registry.setThreadExecutionMode({
              backend,
              threadId: sessionId,
              executionMode: action.access,
            });
            if (action.access === model.applied) {
              model.pending = undefined;
            } else if (model.active) {
              if (wasSameQueued) {
                const afterLogLen = (await overlayStore.getThreadOverlayState({ backend, threadId: sessionId }))
                  ?.permissionTransitionLog?.length ?? 0;
                expect(afterLogLen).toBe(beforeLogLen);
              }
              model.pending = action.access;
            } else {
              model.applied = action.access;
              model.pending = undefined;
            }
            break;
          }
          case "cancel-queue": {
            await registry.cancelThreadExecutionModeQueue({ backend, threadId: sessionId });
            model.pending = undefined;
            break;
          }
          case "failed-load": {
            failNextLoad = true;
            await expect(
              registry.setThreadExecutionMode({ backend, threadId: sessionId, executionMode: action.target }),
            ).rejects.toThrow("Lost the Grok load reply");
            expect(sessions.getSession(backend, sessionId)?.executionMode).toBe(model.applied);
            // Reading after a failed transfer must cleanly release the possibly-open
            // target worker and restore the session onto the applied access slot.
            await registry.readThread({ backend, threadId: sessionId });
            break;
          }
          case "overlay-failure": {
            await overlayStore.setThreadExecutionMode({
              backend,
              threadId: sessionId,
              executionMode: model.applied,
            });
            const project = vi.spyOn(overlayStore, "setThreadExecutionMode")
              .mockRejectedValueOnce(new Error("Cannot write permission overlay"));
            try {
              await registry.setThreadExecutionMode({
                backend,
                threadId: sessionId,
                executionMode: action.target,
              });
              expect(accessUpdates.at(-1)).toBe(action.target);
              model.applied = action.target;
            } finally {
              project.mockRestore();
            }
            break;
          }
          case "inherit": {
            const staleMode: GrokAccess = model.applied === "default" ? "full-access" : "default";
            await overlayStore.setThreadExecutionMode({
              backend,
              threadId: sessionId,
              executionMode: staleMode,
            });
            const overlay = await overlayStore.getThreadOverlayState({ backend, threadId: sessionId });
            expect(overlay?.executionMode).toBe(staleMode);
            const modules = registryModules(registry);
            const stop = new Error("Child access observed");
            const startChild = vi.spyOn(registry as unknown as {
              startAcpSession: typeof registry["startAcpSession"];
            }, "startAcpSession").mockRejectedValueOnce(stop);
            try {
              const child = action.child === "review"
                ? modules.managedReviewService["startManagedReviewChild"]({
                    backend,
                    parentBackend: backend,
                    parentThreadId: sessionId,
                    overlay,
                    modelSettings: {},
                    target: { type: "baseBranch", branch: "main" },
                    terminals: { backend, threadId: sessionId },
                    tokenMiserEnabled: false,
                  })
                : modules.subAgentMonitorService["startManagedTaskMonitor"]({
                    context: { backend, threadId: sessionId, turnId: "parent-turn" },
                    cwd: nonRepositoryCwd,
                    monitorBackend: backend,
                    monitorId: "grok-monitor",
                    preferredModel: "default",
                    preferredReasoningEffort: "provider-default",
                    prompt: "Monitor the job",
                  });
              await expect(child).rejects.toBe(stop);
              expect(startChild).toHaveBeenCalledWith(expect.objectContaining({
                backend,
                executionMode: model.applied,
              }));
            } finally {
              startChild.mockRestore();
            }
            break;
          }
          case "start": {
            const started = await start();
            currentTurnId = started.turnId;
            if (active) active.turnId = started.turnId;
            expect(prompts.at(-1)).toBe(model.applied);
            model.active = true;
            break;
          }
          case "steer": {
            steerSeq += 1;
            const requestId = `steer-${steerSeq}`;
            rejectNextInterject = action.reject;
            const beforeRolloutSteers = rolloutUpdates.filter(
              (entry) => entry.update.kind === "pwragent_steered_user_prompt",
            ).length;
            const input = action.imageOnly
              ? [{ type: "image" as const, name: "only.png", url: "data:image/png;base64,AQID" }]
              : action.withImage
                ? [
                    { type: "text" as const, text: `Steer ${steerSeq}` },
                    { type: "image" as const, name: "shot.png", url: "data:image/png;base64,AQID" },
                  ]
                : [{ type: "text" as const, text: `Steer ${steerSeq}` }];
            const call = registry.steerTurn({
              backend,
              threadId: sessionId,
              expectedTurnId: active!.turnId,
              input,
              requestId,
            });
            if (action.reject) {
              await expect(call).rejects.toThrow("Grok did not queue the interjection");
              const afterRolloutSteers = rolloutUpdates.filter(
                (entry) => entry.update.kind === "pwragent_steered_user_prompt",
              ).length;
              expect(afterRolloutSteers).toBe(beforeRolloutSteers);
            } else {
              await expect(call).resolves.toMatchObject({
                backend,
                threadId: sessionId,
                disposition: "steered",
              });
              model.acceptedSteers += 1;
              expect(interjections.at(-1)).toEqual({
                access: model.applied,
                text: action.imageOnly ? "[Local image: only.png]" : `Steer ${steerSeq}`,
                hasImages: action.imageOnly === true || action.withImage,
                accepted: true,
              });
              const afterRolloutSteers = rolloutUpdates.filter(
                (entry) => entry.update.kind === "pwragent_steered_user_prompt",
              ).length;
              expect(afterRolloutSteers).toBe(beforeRolloutSteers + 1);
            }
            break;
          }
          case "lower-access-prompt": {
            const previousPrompts = prompts.length;
            if (modeRank(action.requested) < modeRank(model.applied)) {
              await expect(start(action.requested)).rejects.toThrow("lower access mode");
              expect(prompts).toHaveLength(previousPrompts);
            } else {
              const started = await start(action.requested);
              currentTurnId = started.turnId;
              if (active) active.turnId = started.turnId;
              expect(prompts.slice(previousPrompts)).toEqual([model.applied]);
              model.active = true;
            }
            break;
          }
          case "finish-with-blocked-close": {
            closeBlocked = true;
            const attempts = closeAttempts;
            const previous = active!;
            active = undefined;
            previous.reply();
            await previous.done;
            await waitForCondition(() =>
              closeAttempts > attempts
              && registry.getQueuedExecutionModeForThread({ backend, threadId: sessionId }) !== undefined,
            );
            model.active = false;
            break;
          }
          case "unblock-close": {
            closeBlocked = false;
            break;
          }
          case "retry-downgrade": {
            const previousPrompts = prompts.length;
            const target = model.pending!;
            for (let attempt = 0; attempt < 4; attempt++) {
              await expect(start()).rejects.toThrow("switching to a lower access mode");
              expect(prompts).toHaveLength(previousPrompts);
            }
            const attempts = closeAttempts;
            closeBlocked = false;
            const started = await start();
            currentTurnId = started.turnId;
            if (active) active.turnId = started.turnId;
            expect(closeAttempts).toBe(attempts + 1);
            expect(prompts.slice(previousPrompts)).toEqual([target]);
            model.applied = target;
            model.pending = undefined;
            model.active = true;
            break;
          }
          case "finish": {
            const previous = active!;
            active = undefined;
            const moves = model.pending !== undefined;
            const applied = moves ? Promise.withResolvers<void>() : undefined;
            const stopWatching = registry.onEvent((event) => {
              if (event.notification.method === "thread/executionMode/queueCleared") {
                applied?.resolve();
              }
            });
            try {
              previous.reply();
              await previous.done;
              await applied?.promise;
            } finally {
              stopWatching();
            }
            model.active = false;
            model.applied = model.pending ?? model.applied;
            model.pending = undefined;
            break;
          }
        }

        // Cross-layer oracle invariants after every step:
        expect([...workers]).toEqual([model.applied]);
        expect(sessions.getSession(backend, sessionId)?.executionMode).toBe(model.applied);
        const listed = (await registry.listThreads({ backend })).find((row) => row.id === sessionId);
        expect(listed?.executionMode).toBe(model.applied);
        expect(Object.keys(registry.getQueuedExecutionModesSnapshot()).length).toBe(model.pending ? 1 : 0);
        if (model.pending) {
          const queue = registry.getQueuedExecutionModeForThread({ backend, threadId: sessionId });
          expect(queue?.mode).toBe(model.pending);
        }
      },
    };

    expect([...workers]).toEqual([initial]);
    const model: Model = { applied: initial, active: false, acceptedSteers: 0 };
    await fc.asyncModelRun(() => ({ model, real }), commands);
    expect(queueClearedSnapshotSizes.every((size) => size === 0)).toBe(true);
  } finally {
    unsubscribe();
    active?.reply();
    await registry.close();
  }
}

function cmd(action: Action): fc.AsyncCommand<Model, Real> {
  return {
    check: (model) => {
      switch (action.type) {
        case "select":
          return true;
        case "cancel-queue":
          return model.pending !== undefined;
        case "start":
          return !model.active && model.pending === undefined;
        case "steer":
          return model.active;
        case "finish":
          return model.active;
        case "failed-load":
          return !model.active && model.pending === undefined && action.target !== model.applied;
        case "overlay-failure":
          return !model.active && model.pending === undefined && action.target !== model.applied;
        case "lower-access-prompt":
          return !model.active && model.pending === undefined;
        case "finish-with-blocked-close":
          return model.active && model.pending !== undefined && modeRank(model.pending) < modeRank(model.applied);
        case "unblock-close":
          return !model.active;
        case "retry-downgrade":
          return !model.active && model.pending !== undefined && modeRank(model.pending) < modeRank(model.applied);
        case "inherit":
          return !model.active && model.pending === undefined;
      }
    },
    run: async (model, real) => await real.dispatch(model, action),
    toString: () => JSON.stringify(action),
  };
}

describe("Grok multi-slot access and steering model", () => {
  it("preserves single-slot ownership, access boundaries, and steer routing across random command sequences", async () => {
    const modeArb = fc.constantFrom<GrokAccess>(...GROK_MODES);
    const commandArb = fc.commands(
      [
        modeArb.map((access) => cmd({ type: "select", access })),
        fc.constant(cmd({ type: "cancel-queue" })),
        fc.constant(cmd({ type: "start" })),
        fc.record({ withImage: fc.boolean(), reject: fc.boolean() }).map((opts) =>
          cmd({ type: "steer", ...opts }),
        ),
        fc.constant(cmd({ type: "finish" })),
        modeArb.map((target) => cmd({ type: "failed-load", target })),
        modeArb.map((requested) => cmd({ type: "lower-access-prompt", requested })),
      ],
      { maxCommands: 24, size: "max" },
    );
    await fc.assert(
      fc.asyncProperty(modeArb, commandArb, async (initial, commands) => {
        await exercise(initial, commands);
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 20) },
    );
  }, 30_000);

  // Shrunk counterexample caught by MBT: selecting the already-queued mode
  // during an active Grok turn must be a no-op without duplicating audit rows.
  it("treats re-selecting an already-queued Grok access mode as a no-op", async () => {
    await exercise("default", [
      cmd({ type: "lower-access-prompt", requested: "default" }),
      cmd({ type: "select", access: "auto" }),
      cmd({ type: "select", access: "auto" }),
      cmd({ type: "finish" }),
    ]);
  });

  it("handles idle mode changes cleanly after a failed downgrade left a queued transition", async () => {
    // Case 1: superseding a failed queued downgrade to `default` directly with
    // `auto` while idle applies `auto` and cancels the stale `default` queue.
    await exercise("full-access", [
      cmd({ type: "start" }),
      cmd({ type: "select", access: "default" }),
      cmd({ type: "finish-with-blocked-close" }),
      cmd({ type: "unblock-close" }),
      cmd({ type: "select", access: "auto" }),
      cmd({ type: "start" }),
      cmd({ type: "finish" }),
    ]);
    // Case 2: explicitly re-selecting the queued downgrade `default` while idle
    // applies it and clears the queue.
    await exercise("full-access", [
      cmd({ type: "start" }),
      cmd({ type: "select", access: "default" }),
      cmd({ type: "finish-with-blocked-close" }),
      cmd({ type: "unblock-close" }),
      cmd({ type: "select", access: "default" }),
      cmd({ type: "start" }),
      cmd({ type: "finish" }),
    ]);
  });

  it("refuses creating a Grok session on a process whose launch flags hold a different access mode", async () => {
    const { AcpAgentClient } = await import("../acp/acp-client");
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      },
    });
    const client = new AcpAgentClient({
      backendId: backend,
      processExecutionMode: "full-access",
      store: createAcpSessionStoreMock([]),
      transport,
    });
    try {
      await client.initialize();
      await expect(
        client.startSession({ cwd: nonRepositoryCwd, executionMode: "default", mcpServers: "none" }),
      ).rejects.toThrow("The Grok process does not match the new thread's access.");
    } finally {
      await client.dispose();
    }
  });

  it("preserves stored Grok executionMode in ensureSession when given stale metadata", async () => {
    const { AcpAgentClient } = await import("../acp/acp-client");
    const sessionId = "grok-stale-meta";
    const store = createAcpSessionStoreMock([
      {
        backendId: backend,
        sessionId,
        cwd: nonRepositoryCwd,
        title: "Stale meta",
        executionMode: "auto",
        status: "idle",
        createdAt: 1,
        updatedAt: 2,
      },
    ]);
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      },
      "session/load": { sessionId },
    });
    const client = new AcpAgentClient({
      backendId: backend,
      processExecutionMode: "auto",
      store,
      transport,
    });
    try {
      await client.initialize();
      await client.ensureSession({
        backendId: backend,
        sessionId,
        cwd: nonRepositoryCwd,
        title: "Stale meta",
        executionMode: "default",
        status: "idle",
        createdAt: 1,
        updatedAt: 1,
      });
      expect(store.getSession(backend, sessionId)?.executionMode).toBe("auto");
    } finally {
      await client.dispose();
    }
  });

  it("restores archived auto and full-access Grok worktree sessions with matching process access", async () => {
    for (const archivedMode of ["auto", "full-access"] as const) {
      const sessionId = `grok-archived-${archivedMode}`;
      const sessions = createAcpSessionStoreMock([
        {
          backendId: backend,
          sessionId,
          cwd: nonRepositoryCwd,
          title: `Archived ${archivedMode}`,
          executionMode: archivedMode,
          status: "idle",
          archivedAt: 100,
          hasConversationHistory: true,
          createdAt: 1,
          updatedAt: 100,
        },
      ]);
      const base = createKimiAgentRecord(backend);
      const agents = createAcpAgentStoreMock([]);
      agents.upsertInstalledAgent({
        ...base,
        registryId: "grok",
        name: "Grok Build",
        version: "1.0.92",
        launchDescriptor: { ...base.launchDescriptor!, registryId: "grok", command: "grok", args: ["agent", "stdio"] },
        runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        agentCapabilities: { loadSession: true },
        configOptions: [
          {
            id: "permission_mode",
            label: "Permissions",
            category: "mode",
            type: "select",
            currentValue: "default",
            values: [
              { value: "default", label: "Default" },
              { value: "auto", label: "Auto" },
              { value: "yolo", label: "Full Access" },
            ],
          },
        ],
      },
      });
      const spawnedSlots: GrokAccess[] = [];
      const registry = createDesktopBackendRegistry({
        codexClient: new MockBackendClient({ threads: [] }),
        overlayStore: createOverlayStoreMock(),
        acpAgentStore: agents,
        acpSessionStore: sessions,
        createAcpTransport: (agent) => {
          spawnedSlots.push(grokExecutionModeFromArgs(agent.launchDescriptor?.args ?? []));
          return new FakeAcpAgentTransport({
            initialize: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
            },
            "session/load": { sessionId },
            "session/prompt": { stopReason: "end_turn" },
          });
        },
      });
      try {
        const adapter = registry.constructionPorts().acpBackend;
        await adapter.restoreWorktreeSession(backend, sessionId);
        expect(spawnedSlots).toEqual([archivedMode]);
        sessions.upsertSession({
          ...sessions.getSession(backend, sessionId)!,
          archivedAt: undefined,
        });
        await expect(
          registry.startTurn({
            backend,
            threadId: sessionId,
            input: [{ type: "text", text: "Resume after archive" }],
          }),
        ).resolves.toMatchObject({ backend, threadId: sessionId });
      } finally {
        await registry.close();
      }
    }
  });

  it("evicts non-default multi-slot Grok clients from acpClients during archive fallback disposal", async () => {
    const sessionId = "grok-archive-fallback-auto";
    const sessions = createAcpSessionStoreMock([]);
    const base = createKimiAgentRecord(backend);
    const agents = createAcpAgentStoreMock([]);
    agents.upsertInstalledAgent({
      ...base,
      registryId: "grok",
      name: "Grok Build",
      version: "1.0.92",
      launchDescriptor: { ...base.launchDescriptor!, registryId: "grok", command: "grok", args: ["agent", "stdio"] },
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        agentCapabilities: { loadSession: true },
        configOptions: [
          {
            id: "permission_mode",
            label: "Permissions",
            category: "mode",
            type: "select",
            currentValue: "default",
            values: [
              { value: "default", label: "Default" },
              { value: "auto", label: "Auto" },
              { value: "yolo", label: "Full Access" },
            ],
          },
        ],
      },
    });
    let transportsCreated = 0;
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: agents,
      acpSessionStore: sessions,
      createAcpTransport: () => {
        transportsCreated += 1;
        return new FakeAcpAgentTransport({
          // Deliberately omit sessionCapabilities.close so prepareWorktreeArchive takes the disposal fallback.
          initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
          "session/new": { sessionId },
        });
      },
    });
    try {
      await registry.startThread({ backend, cwd: nonRepositoryCwd, executionMode: "auto" });
      const adapter = registry.constructionPorts().acpBackend;
      const firstClient = await adapter.getClient(backend, "auto");
      sessions.upsertSession({
        ...sessions.getSession(backend, sessionId)!,
        archivedAt: Date.now(),
      });
      await adapter.prepareWorktreeArchive(backend, sessionId);
      const nextClient = await adapter.getClient(backend, "auto");
      expect(nextClient).not.toBe(firstClient);
      expect(transportsCreated).toBe(2);
    } finally {
      await registry.close();
    }
  });

  it("steers active Grok turns with image-only input on every access slot", async () => {
    for (const mode of GROK_MODES) {
      await exercise(mode, [
        cmd({ type: "start" }),
        cmd({ type: "steer", withImage: true, imageOnly: true, reject: false }),
        cmd({ type: "finish" }),
      ]);
    }
  });

  it("loads cold-restarted Grok sessions directly onto their persisted access slot without spawning default", async () => {
    for (const persistedMode of ["auto", "full-access"] as const) {
      const sessionId = `grok-cold-${persistedMode}`;
      const sessions = createAcpSessionStoreMock([
        {
          backendId: backend,
          sessionId,
          cwd: nonRepositoryCwd,
          title: `Cold ${persistedMode}`,
          executionMode: persistedMode,
          status: "idle",
          hasConversationHistory: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ]);
      const base = createKimiAgentRecord(backend);
      const agents = createAcpAgentStoreMock([]);
      agents.upsertInstalledAgent({
        ...base,
        registryId: "grok",
        name: "Grok Build",
        version: "1.0.92",
        launchDescriptor: { ...base.launchDescriptor!, registryId: "grok", command: "grok", args: ["agent", "stdio"] },
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          agentCapabilities: { loadSession: true },
        },
      });
      const spawnedSlots: GrokAccess[] = [];
      const promptSlots: GrokAccess[] = [];
      const registry = createDesktopBackendRegistry({
        codexClient: new MockBackendClient({ threads: [] }),
        overlayStore: createOverlayStoreMock(),
        acpAgentStore: agents,
        acpSessionStore: sessions,
        createAcpTransport: (agent) => {
          const access = grokExecutionModeFromArgs(agent.launchDescriptor?.args ?? []);
          spawnedSlots.push(access);
          return new class extends FakeAcpAgentTransport {
            override async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
              if (method === "initialize") {
                return {
                  protocolVersion: 1,
                  agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
                };
              }
              if (method === "session/load") return { sessionId };
              if (method === "session/prompt") {
                promptSlots.push(access);
                return { stopReason: "end_turn" };
              }
              return await super.request(method, params);
            }
          }();
        },
      });
      try {
        await registry.readThread({ backend, threadId: sessionId });
        const listed = (await registry.listThreads({ backend })).find((row) => row.id === sessionId);
        expect(listed?.executionMode).toBe(persistedMode);
        await registry.startTurn({
          backend,
          threadId: sessionId,
          input: [{ type: "text", text: "Continue" }],
        });
        expect(spawnedSlots).toEqual([persistedMode]);
        expect(promptSlots).toEqual([persistedMode]);
      } finally {
        await registry.close();
      }
    }
  });

  it("blocks privileged turns across retries after a failed downgrade close and finishes when close unblocks", async () => {
    for (const [from, to] of [
      ["full-access", "default"],
      ["full-access", "auto"],
      ["auto", "default"],
    ] as const) {
      await exercise(from, [
        cmd({ type: "start" }),
        cmd({ type: "select", access: to }),
        cmd({ type: "finish-with-blocked-close" }),
        cmd({ type: "retry-downgrade" }),
        cmd({ type: "finish" }),
      ]);
    }
  });

  it("keeps Grok access transitions intact when the overlay write fails", async () => {
    await exercise("default", [
      cmd({ type: "overlay-failure", target: "auto" }),
      cmd({ type: "start" }),
      cmd({ type: "finish" }),
      cmd({ type: "overlay-failure", target: "full-access" }),
      cmd({ type: "start" }),
      cmd({ type: "finish" }),
    ]);
  });

  it("inherits applied Grok session access (not stale overlay) for managed reviews and task monitors", async () => {
    await exercise("auto", [
      cmd({ type: "inherit", child: "review" }),
      cmd({ type: "inherit", child: "monitor" }),
      cmd({ type: "select", access: "full-access" }),
      cmd({ type: "inherit", child: "review" }),
      cmd({ type: "inherit", child: "monitor" }),
    ]);
  });

  it("moves Grok sessions with custom shell environments across all three access slots", async () => {
    await exercise(
      "default",
      [
        cmd({ type: "select", access: "auto" }),
        cmd({ type: "start" }),
        cmd({ type: "steer", withImage: true, reject: false }),
        cmd({ type: "finish" }),
        cmd({ type: "select", access: "full-access" }),
        cmd({ type: "start" }),
        cmd({ type: "finish" }),
        cmd({ type: "select", access: "default" }),
        cmd({ type: "start" }),
        cmd({ type: "finish" }),
      ],
      { shellEnvironment: { FOO: "bar" } },
    );
  });
});
