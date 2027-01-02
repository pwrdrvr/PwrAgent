import fc from "fast-check";
import { describe, expect, it } from "vitest";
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

// Rules:
// 1. An unrelated peer session's in-flight operation on a shared ACP process
//    never blocks or delays another idle session's transfer or archive close.
// 2. Starting an Antigravity or Grok thread whose environment setup already
//    captured setup variables creates it directly on the matching pooled
//    environment front (no create-then-transfer on the first turn), and a
//    failed start releases an otherwise-unused environment front.
// 3. A session's own active turn, in-flight operation, or native background
//    work still defers its own transfer with AcpSessionTransferBusyError, and
//    its ready signal fires as soon as that session's own work ends even while
//    a peer session's operation remains in flight.

const ENV_VAR = "FIXTURE_TOOLCHAIN";
type MultiSlotBackend = "acp:antigravity" | "acp:grok";
type Access = "default" | "full-access";
type Environment = "none" | "node" | "python";
type PeerOperation =
  | "start-session"
  | "load-session"
  | "runtime-option"
  | "transfer"
  | "idle-sweep"
  | "control-prompt";
type TargetTransfer = "environment" | "access" | "archive";
type OwnBusyWork = "turn" | "load-session" | "runtime-option" | "native-background";

type HeldRequest = {
  method: string;
  sessionId: string;
  group: string;
  entered: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
};

type Front = {
  group: string;
  closed: boolean;
  loaded: Set<string>;
  requests: Array<{ method: string; sessionId: string }>;
  transport: FakeAcpAgentTransport;
};

const modeValues = [
  { value: "default", name: "Default" },
  { value: "accept-edits", name: "Accept Edits" },
];

const runtimeOptions = [{
  type: "select",
  id: "mode",
  category: "mode",
  name: "Mode",
  currentValue: "default",
  options: modeValues,
}, {
  type: "select",
  id: "speed",
  name: "Speed",
  currentValue: "normal",
  options: [
    { value: "normal", name: "Normal" },
    { value: "fast", name: "Fast" },
  ],
}];

function createEnvironmentRuntime(environment: Exclude<Environment, "none">, cwd = nonRepositoryCwd) {
  return {
    environmentId: environment,
    environmentName: environment,
    executionTarget: "local" as const,
    cwd,
    setupStatus: "completed" as const,
    shellEnvironment: { [ENV_VAR]: environment },
    actions: [],
  };
}

function createFixture(backend: MultiSlotBackend, options?: {
  failStartSession?: () => Error | undefined;
  failSetConfigOption?: (sessionId: string) => Error | undefined;
  scheduler?: fc.Scheduler;
  supportsSessionClose?: boolean;
}) {
  const supportsSessionClose = options?.supportsSessionClose ?? true;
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
  if (backend === "acp:antigravity") {
    agents.upsertInstalledAgent({
      ...base,
      registryId: "antigravity",
      name: "Antigravity",
      version: "1.5.25",
      launchDescriptor: {
        ...base.launchDescriptor!,
        registryId: "antigravity",
        command: ANTIGRAVITY_ACP_STRATEGY.spawn.command,
        args: [...ANTIGRAVITY_ACP_STRATEGY.spawn.args],
      },
      runtimeCapabilities: {
        schemaVersion: 1 as const,
        status: "discovered" as const,
        agentCapabilities: {
          loadSession: true,
          ...(supportsSessionClose ? { session: { close: true, delete: true } } : {}),
        },
        configOptions: [{
          id: "mode",
          label: "Mode",
          type: "select" as const,
          category: "mode" as const,
          currentValue: "default",
          values: modeValues.map((entry) => ({ value: entry.value, label: entry.name })),
        }],
        modes: {
          availableModes: modeValues.map((entry) => ({ id: entry.value, label: entry.name })),
          currentModeId: "default",
        },
      },
    });
  } else {
    agents.upsertInstalledAgent({
      ...base,
      registryId: "grok",
      name: "Grok Build",
      version: "1.0.70",
      launchDescriptor: {
        ...base.launchDescriptor!,
        registryId: "grok",
        command: "grok",
        args: ["acp"],
      },
      runtimeCapabilities: {
        schemaVersion: 1 as const,
        status: "discovered" as const,
        agentCapabilities: {
          loadSession: true,
          ...(supportsSessionClose ? { session: { close: true, delete: true } } : {}),
        },
        configOptions: [{
          id: "speed",
          label: "Speed",
          type: "select" as const,
          currentValue: "normal",
          values: [
            { value: "normal", label: "Normal" },
            { value: "fast", label: "Fast" },
          ],
        }],
      },
    });
  }

  const overlayStore = createOverlayStoreMock();
  const fronts: Front[] = [];
  const holds: Array<{
    predicate: (req: { method: string; sessionId: string; group: string }) => boolean;
    hold: HeldRequest;
    consumed: boolean;
  }> = [];
  let nextSession = 0;

  const liveFronts = () => fronts.filter((front) => !front.closed);

  const armHold = (
    predicate: (req: { method: string; sessionId: string; group: string }) => boolean,
  ): HeldRequest => {
    const hold: HeldRequest = {
      method: "",
      sessionId: "",
      group: "",
      entered: Promise.withResolvers<void>(),
      release: Promise.withResolvers<void>(),
    };
    holds.push({ predicate, hold, consumed: false });
    return hold;
  };

  const maybeHold = async (method: string, sessionId: string, group: string): Promise<void> => {
    for (const entry of holds) {
      if (!entry.consumed && entry.predicate({ method, sessionId, group })) {
        entry.consumed = true;
        entry.hold.method = method;
        entry.hold.sessionId = sessionId;
        entry.hold.group = group;
        entry.hold.entered.resolve();
        await entry.hold.release.promise;
        return;
      }
    }
    if (options?.scheduler) {
      await options.scheduler.schedule(Promise.resolve(), `${group}:${method}:${sessionId || "new"}`);
    }
  };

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
    createAcpTransport: (agent) => {
      const args = agent.launchDescriptor?.args ?? [];
      const access: Access =
        args.includes("--dangerously-skip-permissions") || args.includes("--always-approve")
          ? "full-access"
          : "default";
      const environment = (agent.launchDescriptor?.env[ENV_VAR] ?? "none") as Environment;
      const group = `${access}/${environment}`;
      const transport = new class extends FakeAcpAgentTransport {
        override async request(method: string, params?: Record<string, unknown>): Promise<unknown> {
          if (front.closed) throw new Error("ACP transport is closed");
          const sessionId = String(params?.sessionId ?? "");
          front.requests.push({ method, sessionId });
          switch (method) {
            case "initialize":
              return {
                protocolVersion: 1,
                agentCapabilities: {
                  loadSession: true,
                  sessionCapabilities: {
                    ...(supportsSessionClose ? { close: {} } : {}),
                    delete: {},
                  },
                },
              };
            case "session/new": {
              await maybeHold(method, sessionId, group);
              const failError = options?.failStartSession?.();
              if (failError) throw failError;
              const created = `session-${++nextSession}`;
              front.loaded.add(created);
              return { sessionId: created, configOptions: runtimeOptions };
            }
            case "session/load": {
              await maybeHold(method, sessionId, group);
              for (const other of liveFronts()) {
                if (other !== front) expect(other.loaded.has(sessionId)).toBe(false);
              }
              front.loaded.add(sessionId);
              return { sessionId, configOptions: runtimeOptions };
            }
            case "session/close": {
              await maybeHold(method, sessionId, group);
              expect(front.loaded.delete(sessionId)).toBe(true);
              return {};
            }
            case "session/delete":
              front.loaded.delete(sessionId);
              return {};
            case "session/set_config_option": {
              await maybeHold(method, sessionId, group);
              const failOption = options?.failSetConfigOption?.(sessionId);
              if (failOption) throw failOption;
              expect(front.loaded.has(sessionId)).toBe(true);
              return { configOptions: runtimeOptions };
            }
            case "session/prompt": {
              await maybeHold(method, sessionId, group);
              expect(front.loaded.has(sessionId)).toBe(true);
              this.emitSessionUpdate(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Done" },
              });
              return { stopReason: "end_turn" };
            }
            default:
              return await super.request(method, params);
          }
        }

        override async close(): Promise<void> {
          front.closed = true;
          await super.close();
        }
      }();
      const front: Front = { group, closed: false, loaded: new Set(), requests: [], transport };
      fronts.push(front);
      return transport;
    },
  });

  const completions = new Map<string, () => void>();
  const unsubscribe = registry.onEvent((event) => {
    if (event.notification.method !== "turn/completed") return;
    completions.get(event.notification.params.threadId)?.();
  });

  const runTurn = async (threadId: string) => {
    const completed = new Promise<void>((resolve) => completions.set(threadId, resolve));
    try {
      await registry.startTurn({ backend, threadId, input: [{ type: "text", text: "Hello" }] });
      await completed;
    } finally {
      completions.delete(threadId);
    }
  };

  const assertPoolInvariants = () => {
    const live = liveFronts();
    const groups = live.map((front) => front.group);
    expect(new Set(groups).size).toBe(groups.length);
    const seenSessions = new Set<string>();
    for (const front of live) {
      for (const id of front.loaded) {
        expect(seenSessions.has(id)).toBe(false);
        seenSessions.add(id);
      }
    }
  };

  return {
    registry,
    acpBackend: registry.constructionPorts().acpBackend,
    overlayStore,
    sessions,
    fronts,
    liveFronts,
    armHold,
    runTurn,
    assertPoolInvariants,
    close: async () => {
      unsubscribe();
      await registry.close();
    },
  };
}

async function exercisePeerOperationDuringTransfer(
  backend: MultiSlotBackend,
  peerOp: PeerOperation,
  transfer: TargetTransfer,
): Promise<void> {
  const fixture = createFixture(backend);
  const { registry, acpBackend, overlayStore, liveFronts, armHold, runTurn, assertPoolInvariants } = fixture;
  try {
    const first = await registry.startThread({ backend, cwd: nonRepositoryCwd, executionMode: "default" });
    const peer = peerOp === "start-session"
      ? undefined
      : await registry.startThread({ backend, cwd: nonRepositoryCwd, executionMode: "default" });

    let peerHold: HeldRequest;
    let peerPromise: Promise<unknown>;

    if (peerOp === "start-session") {
      peerHold = armHold(({ method }) => method === "session/new");
      peerPromise = registry.startThread({ backend, cwd: nonRepositoryCwd, executionMode: "default" });
    } else if (peerOp === "load-session") {
      const peerId = peer!.threadId;
      const client = acpBackend["findSessionOwner"](backend, peerId)?.client;
      if (!(client instanceof AcpAgentClient)) throw new Error("Expected real AcpAgentClient");
      // Idle-close peer so loadSession issues a real session/load on the shared process.
      await acpBackend.closeSettledSession(backend, peerId, () => false, async () => true);
      peerHold = armHold(({ method, sessionId }) => method === "session/load" && sessionId === peerId);
      peerPromise = client.loadSession(acpBackend.getSession(backend, peerId)!);
    } else if (peerOp === "runtime-option") {
      const peerId = peer!.threadId;
      peerHold = armHold(({ method, sessionId }) => method === "session/set_config_option" && sessionId === peerId);
      peerPromise = registry.setAcpSessionRuntimeOption({
        backend,
        threadId: peerId,
        source: "configOption",
        optionId: "speed",
        value: "fast",
      });
    } else if (peerOp === "transfer") {
      const peerId = peer!.threadId;
      peerHold = armHold(({ method, sessionId }) => method === "session/close" && sessionId === peerId);
      peerPromise = acpBackend.prepareSessionEnvironment(backend, peerId, { [ENV_VAR]: "python" });
    } else if (peerOp === "idle-sweep") {
      const peerId = peer!.threadId;
      // startSession already stamped peer's idle clock, so the sweep immediately closes peer.
      peerHold = armHold(({ method, sessionId }) => method === "session/close" && sessionId === peerId);
      peerPromise = acpBackend.closeIdleSessions({ idleMs: 0, isSessionBusy: (_b, id) => id === first.threadId });
    } else {
      const peerId = peer!.threadId;
      const client = acpBackend["findSessionOwner"](backend, peerId)?.client;
      if (!(client instanceof AcpAgentClient)) throw new Error("Expected real AcpAgentClient");
      peerHold = armHold(({ method, sessionId }) => method === "session/prompt" && sessionId === peerId);
      peerPromise = client.sendControlPrompt({ sessionId: peerId, prompt: "Check status" });
    }

    await peerHold.entered.promise;

    try {
      if (transfer === "environment") {
        await overlayStore.setThreadCodexEnvironmentRuntime!({
          backend,
          threadId: first.threadId,
          codexEnvironmentRuntime: createEnvironmentRuntime("node"),
        });
        await runTurn(first.threadId);
        const owner = liveFronts().find((front) => front.loaded.has(first.threadId));
        expect(owner?.group).toBe("default/node");
      } else if (transfer === "access") {
        await registry.setThreadExecutionMode({
          backend,
          threadId: first.threadId,
          executionMode: "full-access",
        });
        const owner = liveFronts().find((front) => front.loaded.has(first.threadId));
        expect(owner?.group).toBe("full-access/none");
      } else {
        const stored = acpBackend.getSession(backend, first.threadId)!;
        acpBackend.upsertSession({ ...stored, archivedAt: Date.now() });
        expect(acpBackend.worktreeArchiveBlockedReason(backend, first.threadId)).toBeUndefined();
        await acpBackend.prepareWorktreeArchive(backend, first.threadId);
        acpBackend.assertWorktreeArchiveReleased(backend, first.threadId);
      }
    } finally {
      peerHold.release.resolve();
      await peerPromise.catch(() => undefined);
    }

    await peerPromise;
    assertPoolInvariants();
  } finally {
    await fixture.close();
  }
}

async function exerciseOwnWorkDeferAndPeerIndependentWake(
  backend: MultiSlotBackend,
  ownWork: OwnBusyWork,
): Promise<void> {
  const fixture = createFixture(backend);
  const { registry, acpBackend, liveFronts, armHold } = fixture;
  try {
    const target = await registry.startThread({ backend, cwd: nonRepositoryCwd, executionMode: "default" });
    const sharedFront = liveFronts().find((front) => front.loaded.has(target.threadId))!;
    const client = acpBackend["findSessionOwner"](backend, target.threadId)?.client;
    if (!(client instanceof AcpAgentClient)) throw new Error("Expected real AcpAgentClient");

    let ownHold: HeldRequest | undefined;
    let ownPromise: Promise<unknown> | undefined;
    let finishNativeWork: (() => void) | undefined;

    if (ownWork === "turn") {
      ownHold = armHold(({ method, sessionId }) => method === "session/prompt" && sessionId === target.threadId);
      ownPromise = client.prompt({ sessionId: target.threadId, prompt: "Work" });
      await ownHold.entered.promise;
    } else if (ownWork === "load-session") {
      for (let pass = 0; pass < 2; pass++) {
        await acpBackend.closeSettledSession(backend, target.threadId, () => false, async () => true);
      }
      ownHold = armHold(({ method, sessionId }) => method === "session/load" && sessionId === target.threadId);
      ownPromise = client.loadSession(acpBackend.getSession(backend, target.threadId)!);
      await ownHold.entered.promise;
    } else if (ownWork === "runtime-option") {
      ownHold = armHold(
        ({ method, sessionId }) => method === "session/set_config_option" && sessionId === target.threadId,
      );
      ownPromise = client.setRuntimeOption({
        sessionId: target.threadId,
        source: "configOption",
        optionId: "speed",
        value: "fast",
      });
      await ownHold.entered.promise;
    } else {
      if (backend === "acp:antigravity") {
        sharedFront.transport.emitSessionUpdate(target.threadId, {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-1",
          name: "run_command",
          status: "in_progress",
        });
        finishNativeWork = () => {
          sharedFront.transport.emitSessionUpdate(target.threadId, {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-1",
            name: "run_command",
            status: "completed",
          });
        };
      } else {
        sharedFront.transport.emitNotification("_x.ai/session_notification", {
          sessionId: target.threadId,
          update: { sessionUpdate: "background_tasks", tasks: [{ task_id: "bg-1", status: "running" }] },
        });
        finishNativeWork = () => {
          sharedFront.transport.emitNotification("_x.ai/session_notification", {
            sessionId: target.threadId,
            update: { sessionUpdate: "background_tasks", tasks: [{ task_id: "bg-1", status: "completed" }] },
          });
        };
      }
    }

    // Hold a peer session/new on the same shared client.
    const peerHold = armHold(({ method }) => method === "session/new");
    const peerStart = registry.startThread({ backend, cwd: nonRepositoryCwd, executionMode: "default" });
    await peerHold.entered.promise;

    try {
      const busy = await client.closeSessionForTransfer(target.threadId).catch((error: unknown) => error);
      expect(busy).toBeInstanceOf(AcpSessionTransferBusyError);

      let woken = false;
      void (busy as AcpSessionTransferBusyError).ready.then(() => {
        woken = true;
      });
      await Promise.resolve();
      expect(woken).toBe(false);

      // End target's own work while peerStart is STILL in flight on the same client.
      ownHold?.release.resolve();
      finishNativeWork?.();
      await ownPromise;

      // Target's ready waiter must wake without waiting for peerStart.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(woken).toBe(true);
      await (busy as AcpSessionTransferBusyError).ready;
      await client.closeSessionForTransfer(target.threadId);
    } finally {
      ownHold?.release.resolve();
      peerHold.release.resolve();
      await Promise.allSettled([ownPromise, peerStart]);
    }
    await peerStart;
  } finally {
    await fixture.close();
  }
}

describe("ACP concurrent session launches and transfers", () => {
  // Pinned reproduction of the PWR-300 / PWR-299 incident: two Antigravity
  // threads with setup environments launched at the same time.
  it("starts two concurrent Antigravity threads with setup environments directly on one pooled front without transfer", async () => {
    const fixture = createFixture("acp:antigravity");
    const { registry, fronts, liveFronts, armHold, runTurn, assertPoolInvariants } = fixture;
    try {
      const secondNewHold = armHold(({ method }) => method === "session/new");
      // Let the first session/new complete while the second is held in flight.
      // Release the first hold immediately after arming a second hold for the peer.
      const startA = registry.startThread({
        backend: "acp:antigravity",
        cwd: nonRepositoryCwd,
        executionMode: "full-access",
        codexEnvironmentRuntime: createEnvironmentRuntime("node"),
      });
      await secondNewHold.entered.promise;
      const startBHold = armHold(({ method }) => method === "session/new");
      const startB = registry.startThread({
        backend: "acp:antigravity",
        cwd: nonRepositoryCwd,
        executionMode: "full-access",
        codexEnvironmentRuntime: createEnvironmentRuntime("node"),
      });
      secondNewHold.release.resolve();
      const threadA = await startA;
      await startBHold.entered.promise;

      try {
        // Start thread A's first turn while thread B is still inside session/new.
        await runTurn(threadA.threadId);
      } finally {
        startBHold.release.resolve();
      }
      const threadB = await startB;
      await runTurn(threadB.threadId);

      // Both threads created directly on the pooled full-access/node front:
      // no shared default process, no session/close transfer, no session/load.
      expect(liveFronts().map((front) => front.group)).toEqual(["full-access/node"]);
      expect(fronts.flatMap((front) => front.requests).filter((req) => req.method === "session/close")).toEqual([]);
      expect(fronts.flatMap((front) => front.requests).filter((req) => req.method === "session/load")).toEqual([]);
      assertPoolInvariants();
    } finally {
      await fixture.close();
    }
  });

  // Pinned counterexamples for each peer operation blocking an idle session's
  // transfer on the same shared process.
  it.each<{ backend: MultiSlotBackend; peerOp: PeerOperation; transfer: TargetTransfer }>([
    { backend: "acp:antigravity", peerOp: "start-session", transfer: "environment" },
    { backend: "acp:antigravity", peerOp: "load-session", transfer: "access" },
    { backend: "acp:antigravity", peerOp: "transfer", transfer: "environment" },
    { backend: "acp:antigravity", peerOp: "idle-sweep", transfer: "access" },
    { backend: "acp:antigravity", peerOp: "start-session", transfer: "archive" },
    { backend: "acp:grok", peerOp: "start-session", transfer: "environment" },
    { backend: "acp:grok", peerOp: "runtime-option", transfer: "access" },
    { backend: "acp:grok", peerOp: "control-prompt", transfer: "environment" },
  ])(
    "allows $backend $transfer while an unrelated peer runs $peerOp on the same process",
    ({ backend, peerOp, transfer }) => exercisePeerOperationDuringTransfer(backend, peerOp, transfer),
  );

  it.each<{ backend: MultiSlotBackend; ownWork: OwnBusyWork }>([
    { backend: "acp:antigravity", ownWork: "turn" },
    { backend: "acp:antigravity", ownWork: "load-session" },
    { backend: "acp:antigravity", ownWork: "runtime-option" },
    { backend: "acp:antigravity", ownWork: "native-background" },
    { backend: "acp:grok", ownWork: "turn" },
    { backend: "acp:grok", ownWork: "native-background" },
  ])(
    "defers $backend transfer during its own $ownWork and wakes once that work ends even while a peer starts",
    ({ backend, ownWork }) => exerciseOwnWorkDeferAndPeerIndependentWake(backend, ownWork),
  );

  it("releases an unused environment front if initial session/new fails, and keeps it when a peer shares it", async () => {
    let shouldFail = true;
    const fixture = createFixture("acp:antigravity", {
      failStartSession: () => {
        if (!shouldFail) return undefined;
        shouldFail = false;
        return new Error("Simulated session/new failure");
      },
    });
    const { registry, liveFronts, runTurn, assertPoolInvariants } = fixture;
    try {
      await expect(
        registry.startThread({
          backend: "acp:antigravity",
          cwd: nonRepositoryCwd,
          executionMode: "full-access",
          codexEnvironmentRuntime: createEnvironmentRuntime("node"),
        }),
      ).rejects.toThrow("Simulated session/new failure");
      expect(liveFronts()).toEqual([]);

      // Now start a peer on full-access/node, then fail another start on the same front.
      const peer = await registry.startThread({
        backend: "acp:antigravity",
        cwd: nonRepositoryCwd,
        executionMode: "full-access",
        codexEnvironmentRuntime: createEnvironmentRuntime("node"),
      });
      shouldFail = true;
      await expect(
        registry.startThread({
          backend: "acp:antigravity",
          cwd: nonRepositoryCwd,
          executionMode: "full-access",
          codexEnvironmentRuntime: createEnvironmentRuntime("node"),
        }),
      ).rejects.toThrow("Simulated session/new failure");
      expect(liveFronts().map((front) => front.group)).toEqual(["full-access/node"]);
      await runTurn(peer.threadId);
      assertPoolInvariants();
    } finally {
      await fixture.close();
    }
  });

  it("releases an unused environment front if initial post-bind setup fails, and keeps it when a peer shares it", async () => {
    let failConfig = true;
    const fixture = createFixture("acp:antigravity", {
      failSetConfigOption: () => {
        if (!failConfig) return undefined;
        failConfig = false;
        return new Error("Simulated initial mode write failure");
      },
    });
    const { registry, liveFronts, runTurn, assertPoolInvariants } = fixture;
    try {
      await expect(
        registry.startThread({
          backend: "acp:antigravity",
          cwd: nonRepositoryCwd,
          executionMode: "default",
          acpRuntime: { updatedAt: 1, configValues: { mode: "accept-edits" } },
          codexEnvironmentRuntime: createEnvironmentRuntime("node"),
        }),
      ).rejects.toThrow("Simulated initial mode write failure");
      expect(liveFronts()).toEqual([]);

      const peer = await registry.startThread({
        backend: "acp:antigravity",
        cwd: nonRepositoryCwd,
        executionMode: "default",
        codexEnvironmentRuntime: createEnvironmentRuntime("node"),
      });
      failConfig = true;
      await expect(
        registry.startThread({
          backend: "acp:antigravity",
          cwd: nonRepositoryCwd,
          executionMode: "default",
          acpRuntime: { updatedAt: 1, configValues: { mode: "accept-edits" } },
          codexEnvironmentRuntime: createEnvironmentRuntime("node"),
        }),
      ).rejects.toThrow("Simulated initial mode write failure");
      expect(liveFronts().map((front) => front.group)).toEqual(["default/node"]);
      await runTurn(peer.threadId);
      assertPoolInvariants();
    } finally {
      await fixture.close();
    }
  });

  it("reuses an in-flight idle close of the same session during transfer without a duplicate close", async () => {
    const fixture = createFixture("acp:antigravity");
    const { registry, acpBackend, fronts, liveFronts, armHold, assertPoolInvariants } = fixture;
    try {
      const started = await registry.startThread({
        backend: "acp:antigravity",
        cwd: nonRepositoryCwd,
        executionMode: "default",
      });
      const closeHold = armHold(({ method, sessionId }) => method === "session/close" && sessionId === started.threadId);
      const sweep = acpBackend.closeIdleSessions({ idleMs: 0, isSessionBusy: () => false });
      await closeHold.entered.promise;

      const transfer = registry.setThreadExecutionMode({
        backend: "acp:antigravity",
        threadId: started.threadId,
        executionMode: "full-access",
      });
      closeHold.release.resolve();
      await Promise.all([sweep, transfer]);

      const closeRequests = fronts
        .flatMap((front) => front.requests)
        .filter((req) => req.method === "session/close" && req.sessionId === started.threadId);
      expect(closeRequests).toHaveLength(1);
      expect(liveFronts().find((front) => front.loaded.has(started.threadId))?.group).toBe("full-access/none");
      assertPoolInvariants();
    } finally {
      await fixture.close();
    }
  });

  it("archives an idle session through AcpBackendAdapter while a peer turn runs, and still blocks legacy agents without session/close", async () => {
    const fixture = createFixture("acp:antigravity");
    try {
      const { registry, acpBackend, armHold, assertPoolInvariants } = fixture;
      const idle = await registry.startThread({ backend: "acp:antigravity", cwd: nonRepositoryCwd, executionMode: "default" });
      const peer = await registry.startThread({ backend: "acp:antigravity", cwd: nonRepositoryCwd, executionMode: "default" });
      const peerTurnHold = armHold(({ method, sessionId }) => method === "session/prompt" && sessionId === peer.threadId);
      const peerTurn = registry.startTurn({
        backend: "acp:antigravity",
        threadId: peer.threadId,
        input: [{ type: "text", text: "Busy peer" }],
      });
      await peerTurnHold.entered.promise;

      try {
        const stored = acpBackend.getSession("acp:antigravity", idle.threadId)!;
        acpBackend.upsertSession({ ...stored, archivedAt: Date.now() });
        expect(acpBackend.worktreeArchiveBlockedReason("acp:antigravity", idle.threadId)).toBeUndefined();
        await acpBackend.prepareWorktreeArchive("acp:antigravity", idle.threadId);
        acpBackend.assertWorktreeArchiveReleased("acp:antigravity", idle.threadId);
      } finally {
        peerTurnHold.release.resolve();
        await peerTurn.catch(() => undefined);
      }
      await peerTurn;
      assertPoolInvariants();
    } finally {
      await fixture.close();
    }

    const legacyFixture = createFixture("acp:antigravity", { supportsSessionClose: false });
    try {
      const { registry, acpBackend, armHold } = legacyFixture;
      const idle = await registry.startThread({ backend: "acp:antigravity", cwd: nonRepositoryCwd, executionMode: "default" });
      const peerStartHold = armHold(({ method }) => method === "session/new");
      const peerStart = registry.startThread({ backend: "acp:antigravity", cwd: nonRepositoryCwd, executionMode: "default" });
      await peerStartHold.entered.promise;

      try {
        const stored = acpBackend.getSession("acp:antigravity", idle.threadId)!;
        acpBackend.upsertSession({ ...stored, archivedAt: Date.now() });
        expect(acpBackend.worktreeArchiveBlockedReason("acp:antigravity", idle.threadId)).toBe(
          "An ACP operation is still active on the owning process; the checkout was kept.",
        );
      } finally {
        peerStartHold.release.resolve();
        await peerStart.catch(() => undefined);
      }
      await peerStart;
    } finally {
      await legacyFixture.close();
    }
  });

  it("isolates peer operations from transfers across generated combinations", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<MultiSlotBackend>("acp:antigravity", "acp:grok"),
        fc.constantFrom<PeerOperation>(
          "start-session",
          "load-session",
          "runtime-option",
          "transfer",
          "idle-sweep",
          "control-prompt",
        ),
        fc.constantFrom<TargetTransfer>("environment", "access", "archive"),
        exercisePeerOperationDuringTransfer,
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 6) },
    );
  });

  it("handles arbitrarily interleaved concurrent launches, transfers, and turns without transfer-busy failures", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<MultiSlotBackend>("acp:antigravity", "acp:grok"),
        fc.array(
          fc.record({
            access: fc.constantFrom<Access>("default", "full-access"),
            initialEnv: fc.constantFrom<Environment>("none", "node", "python"),
            nextEnv: fc.constantFrom<Environment>("none", "node", "python"),
            switchAccess: fc.boolean(),
          }),
          { minLength: 2, maxLength: 3, size: "max" },
        ),
        fc.boolean(),
        fc.scheduler(),
        async (backend, specs, runIdleSweep, scheduler) => {
          const fixture = createFixture(backend, { scheduler });
          const { registry, acpBackend, overlayStore, runTurn, assertPoolInvariants } = fixture;
          try {
            const activeThreads = new Set<string>();
            const workflows = specs.map(async (spec) => {
              const started = await registry.startThread({
                backend,
                cwd: nonRepositoryCwd,
                executionMode: spec.access,
                ...(spec.initialEnv !== "none"
                  ? { codexEnvironmentRuntime: createEnvironmentRuntime(spec.initialEnv) }
                  : {}),
              });
              activeThreads.add(started.threadId);
              await runTurn(started.threadId);
              activeThreads.delete(started.threadId);
              if (spec.nextEnv !== spec.initialEnv) {
                await overlayStore.setThreadCodexEnvironmentRuntime!({
                  backend,
                  threadId: started.threadId,
                  codexEnvironmentRuntime: spec.nextEnv === "none"
                    ? undefined
                    : createEnvironmentRuntime(spec.nextEnv),
                });
                activeThreads.add(started.threadId);
                await runTurn(started.threadId);
                activeThreads.delete(started.threadId);
              }
              if (spec.switchAccess) {
                const nextAccess: Access = spec.access === "default" ? "full-access" : "default";
                await registry.setThreadExecutionMode({
                  backend,
                  threadId: started.threadId,
                  executionMode: nextAccess,
                });
                activeThreads.add(started.threadId);
                await runTurn(started.threadId);
                activeThreads.delete(started.threadId);
              }
            });
            const sweep = runIdleSweep
              ? scheduler.schedule(Promise.resolve(), "idle-sweep").then(() =>
                  acpBackend.closeIdleSessions({
                    idleMs: 0,
                    isSessionBusy: (_b, id) => activeThreads.has(id),
                  }),
                )
              : Promise.resolve();
            const all = Promise.all([...workflows, sweep]);
            await scheduler.waitFor(all);
            assertPoolInvariants();
          } finally {
            await fixture.close();
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  });
});
