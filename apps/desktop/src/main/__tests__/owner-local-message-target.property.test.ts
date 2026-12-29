import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stageThreadFiles, threadFileManifest, threadInboxRoot, THREAD_FILE_MIME } from "../app-server/thread-file-delivery";
import { FederationTurnInputAttachmentReceiver, prepareOutgoingFederationTurnInput } from "../federation/federation-turn-input-attachments";
import type { AppServerThreadSummary, AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  PwrAgentThreadOrchestrationRequest,
  PwrAgentThreadOrchestrationResponse,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import type { ThreadTodoMessageTarget } from "@pwragent/shared/contracts/thread-todos";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import * as appState from "../state/app-state";
import type { PwrAgentThreadTodoHandler } from "../agent-tools/pwragent-thread-todo-agent-tools";
import { PwrAgentFederatedThreadMessageError, type PwrAgentFederatedThreadMessageHandler } from "../agent-tools/pwragent-thread-orchestration-agent-tools";
import { getThreadTodoService, installThreadTodoRuntime, resetThreadTodoServiceForTests } from "../thread-todos/thread-todo-runtime";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// The reported case: viewer M5 opens a card owned by M2 and sends it to an
// M2 thread. The target reaches M2 naming M2's own instance id. M2 must
// deliver it locally; routing it to a "peer" with its own id failed with
// "Federation instance pwr_… is not enrolled".

type Internals = {
  deliverMessageToThread(
    request: PwrAgentThreadOrchestrationRequest<"send_message_to_thread">,
  ): Promise<PwrAgentThreadOrchestrationResponse>;
  threadTodoHandler: PwrAgentThreadTodoHandler;
  performThreadTurnControlWithFallback(
    request: PwrAgentThreadOrchestrationRequest<"steer_thread">,
  ): Promise<PwrAgentThreadOrchestrationResponse>;
};

type Fixture = {
  registry: DesktopBackendRegistry;
  db: ReturnType<typeof openInMemoryStateDb>;
  /** Every federated send, by the instance it was routed to, or "discover". */
  remoteSends: string[];
  /** Every federated read, search or mutation, the same way. */
  remoteReads: string[];
  submit: ReturnType<typeof vi.spyOn>;
};

/**
 * The owner's federation as a model: the peers it has enrolled. Its own id is
 * never one of them, which is exactly what the federation runtime reports.
 */
async function withOwner(
  owner: { localInstanceId: string; peers: readonly string[] },
  run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const db = openInMemoryStateDb();
  const target: AppServerThreadSummary = {
    id: "target", source: "codex", title: "M2 destination", titleSource: "explicit",
    linkedDirectories: [], threadStatus: "notLoaded",
  };
  const registry = createDesktopBackendRegistry({
    codexClient: {
      close: async () => {}, getInitializeResult: async () => ({ methods: [] }),
      onNotification: () => () => {}, onPendingRequest: () => () => {},
      listThreads: async (params: { archived?: boolean }) => params.archived === true ? [] : [target],
      readConfiguredMcpServerNames: async () => [],
    } as never,
    overlayStore: new SqliteOverlayStore(db), threadTitleGenerationService: null,
  });
  const remoteSends: string[] = [];
  const remoteReads: string[] = [];
  /** A peer reports "elsewhere" when asked to discover it. */
  const enrolled = (instanceId: string | undefined, threadId: string, log: string[]): string | undefined => {
    log.push(instanceId ?? "discover");
    if (!instanceId) return threadId === "elsewhere" ? owner.peers[0] : undefined;
    if (!owner.peers.includes(instanceId)) {
      throw new Error(`Federation instance ${instanceId}, the known owner of thread ${threadId}, is not enrolled.`);
    }
    return instanceId;
  };
  const remote: PwrAgentFederatedThreadMessageHandler = async (request) => {
    if (!request.instanceId && request.resolutionMode !== "discover_only") return undefined;
    const peer = enrolled(request.instanceId, request.threadId, remoteSends);
    if (!peer) return undefined;
    return {
      backend: request.backend, threadId: request.threadId, turnId: "remote-turn",
      instanceId: peer, instanceLabel: peer, title: "Peer thread",
    };
  };
  registry.setFederatedThreadMessageHandler(remote);
  registry.setFederatedThreadInspectionHandler(async (request) => {
    const peer = enrolled(request.instanceId, request.threadId, remoteReads);
    if (!peer) return undefined;
    return {
      instanceId: peer, instanceLabel: peer,
      thread: { id: request.threadId, title: "Peer thread", titleSource: "explicit", source: "codex", linkedDirectories: [] },
      read: { backend: "codex", fetchedAt: 1, threadId: request.threadId, replay: {
        entries: [], messages: [], threadStatus: "notLoaded",
        pagination: { supportsPagination: false, hasPreviousPage: false },
      } },
    };
  });
  registry.setFederatedThreadMutationHandler(async (request) => {
    enrolled(request.instanceId, request.threadId, remoteReads);
    return undefined;
  });
  registry.setPwrAgentFederationHandler(async (request) => {
    if (request.operation !== "search_federation_threads") throw new Error(`Unexpected ${request.operation}`);
    const args = request.args as { instanceId?: string };
    enrolled(args.instanceId, "search", remoteReads);
    return { ok: true, data: { results: [], unavailableInstances: [] } } as never;
  });
  registry.setFederatedThreadControlHandler(async (request) => {
    if (!request.instanceId) return undefined;
    remoteSends.push(request.instanceId);
    throw new Error(`Federation instance ${request.instanceId} is not enrolled.`);
  });
  registry.setLocalFederationInstanceId(() => owner.localInstanceId);
  const submit = vi.spyOn(registry, "submitTurn").mockImplementation(async (turn) => ({
    status: "queued", entry: { ...turn, id: "queued", createdAt: 1 }, position: 1,
  }) as Awaited<ReturnType<DesktopBackendRegistry["submitTurn"]>>);
  try {
    await run({ registry, db, remoteSends, remoteReads, submit });
  } finally {
    resetThreadTodoServiceForTests();
    await registry.close();
    vi.restoreAllMocks();
    db.close();
  }
}

function installTodos(fixture: Fixture): PwrAgentThreadTodoHandler {
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(fixture.db);
  installThreadTodoRuntime({
    registry: fixture.registry, broadcast: () => {}, listProjects: async () => [], readDefaultMergeMethod: () => "squash",
    feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
  });
  return (fixture.registry as unknown as Internals).threadTodoHandler;
}

const localInstanceId = "pwr_490f7727-674e-43d9-b9ee-be8387f39819";
const peers = [
  "pwr_7703791e-24d5-4d2d-bcb4-0580916c124d",
  "pwr_c555dacf-7385-4bf2-b9f1-8f4f233e9cf1",
];
const scenarios = [
  { caseName: "no owner named", named: undefined },
  { caseName: "the viewer explicitly names the local owner", named: localInstanceId },
  { caseName: "the local owner with whitespace", named: ` ${localInstanceId} ` },
  { caseName: "the first enrolled peer", named: peers[0]! },
  { caseName: "the second enrolled peer", named: peers[1]! },
];

/** The oracle: where a send must go, decided only by identity. */
function expectedRoute(local: string, named: string | undefined): "local" | string {
  const trimmed = named?.trim();
  return !trimmed || trimmed === local ? "local" : trimmed;
}

function messageTarget(named: string | undefined): ThreadTodoMessageTarget {
  return {
    backend: "codex", threadId: "target", title: "M2 destination",
    ...(named ? { instanceId: named, instanceLabel: "M2" } : {}),
  };
}

async function withAttachment(run: (sourcePath: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "steer-files-"));
  vi.stubEnv("PWRAGENT_HOME", root);
  try {
    const sourcePath = join(root, "big.py");
    await writeFile(sourcePath, "first");
    await run(sourcePath);
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
}

it("replays an accepted steer after retransmission but rejects changed files or prompt", async () => {
  await withAttachment(async (sourcePath) => withOwner({ localInstanceId, peers }, async ({ registry }) => {
    const receiver = new FederationTurnInputAttachmentReceiver();
    const control = { backend: "codex", threadId: "target", operation: "steer", requestId: "retry" } as const;
    const submit = vi.spyOn(registry as unknown as { submitActiveTurnControl: DesktopBackendRegistry["controlActiveTurn"] },
      "submitActiveTurnControl").mockResolvedValue({ ...control, ok: true, turnId: "active", disposition: "steered" });
    const retransmit = async (name = "big.py", text = "Review") => {
      const wire = await prepareOutgoingFederationTurnInput({
        input: [{ type: "text", text }, { type: "localFile", path: sourcePath, name, mimeType: THREAD_FILE_MIME }],
        localInstanceId: "sender", targetInstanceId: "owner",
        sendEnvelope: async (chunk) => {
          if (chunk.kind === "blob_chunk") await receiver.receive(chunk, "sender");
        },
      });
      return registry.controlActiveTurn({ ...control, input: await receiver.resolveInput(wire, "sender") });
    };
    expect(await retransmit()).toMatchObject({ ok: true });
    expect(await retransmit()).toMatchObject({ ok: true, idempotentReplay: true });
    const conflict = { ok: false, error: { code: "invalid_arguments" } };
    expect(await retransmit("other.py")).toMatchObject(conflict);
    expect(await retransmit("big.py", "Changed")).toMatchObject(conflict);
    await writeFile(sourcePath, "other");
    expect(await retransmit()).toMatchObject(conflict);
    expect(submit).toHaveBeenCalledTimes(1);
  }));
});

it("local steering compares verified file contents across fresh inbox paths", async () => {
  await withAttachment(async (sourcePath) => withOwner({ localInstanceId, peers }, async ({ registry }) => {
    await registry.publishLocalEvent({ backend: "codex", notification: { method: "turn/started", params: {
      threadId: "sender", turnId: "turn", turn: { id: "turn" },
    } } });
    vi.spyOn(registry, "stageAgentFiles").mockImplementation(async (_source, files) =>
      stageThreadFiles(files, { allowedRoots: [join(sourcePath, "..")], privateStorageRoots: [] }));
    vi.spyOn(registry, "listBackends").mockResolvedValue({
      backends: [{ kind: "codex", available: true, capabilities: { steerTurn: true } }],
    } as Awaited<ReturnType<DesktopBackendRegistry["listBackends"]>>);
    const submit = vi.spyOn(registry as unknown as { submitActiveTurnControl: DesktopBackendRegistry["controlActiveTurn"] },
      "submitActiveTurnControl").mockResolvedValue({
      backend: "codex", threadId: "target", requestId: "retry", ok: true, turnId: "active", disposition: "steered",
    });
    const steer = () => (registry as unknown as Internals).performThreadTurnControlWithFallback({
      operation: "steer_thread", context: { backend: "codex", threadId: "sender", turnId: "turn" },
      args: { backend: "codex", threadId: "target", instanceId: localInstanceId,
        prompt: "Review", requestId: "retry", attachments: [{ sourcePath }] },
    });
    expect(await steer()).toMatchObject({ ok: true });
    const delivered = await readdir(threadInboxRoot());
    expect(delivered).toHaveLength(1);
    expect(await steer()).toMatchObject({ ok: true, data: { idempotentReplay: true } });
    await writeFile(sourcePath, "other");
    expect(await steer()).toMatchObject({ ok: false, error: { code: "invalid_arguments" } });
    expect(await readdir(threadInboxRoot())).toEqual(delivered);
    expect(submit).toHaveBeenCalledTimes(1);
  }));
});

function stagedAgentFiles() {
  const files = [{ path: "/inbox/big.py", bytes: 42, sha256: "a".repeat(64) }];
  return { files, manifest: threadFileManifest(files), discard: async () => {} };
}

it.each(["local", "remote"])("reuses %s steer files on idle fallback even if the source disappears", async (route) => {
  await withAttachment(async (sourcePath) => withOwner({ localInstanceId, peers }, async ({ registry, submit }) => {
    await registry.publishLocalEvent({ backend: "codex", notification: { method: "turn/started", params: {
      threadId: "sender", turnId: "turn", turn: { id: "turn" },
    } } });
    const staged = stagedAgentFiles();
    const stage = vi.spyOn(registry, "stageAgentFiles").mockResolvedValueOnce(staged).mockRejectedValue(new Error("gone"));
    const prepare = vi.spyOn(registry, "prepareRemoteAgentFiles").mockResolvedValue([
      { type: "localFile", path: sourcePath, name: "big.py", mimeType: THREAD_FILE_MIME },
    ]);
    vi.spyOn(registry, "listBackends").mockResolvedValue({
      backends: [{ kind: "codex", available: true, capabilities: { steerTurn: true } }],
    } as Awaited<ReturnType<DesktopBackendRegistry["listBackends"]>>);
    vi.spyOn(registry, "controlActiveTurn").mockImplementation(async request => ({
      ...request, ok: false, error: { code: "no_active_turn", message: "idle" },
    }));
    const chunks: string[] = [];
    const transfer = (input: AppServerTurnInputItem[]) => prepareOutgoingFederationTurnInput({
      input, localInstanceId, targetInstanceId: peers[0]!,
      sendEnvelope: (chunk) => { if (chunk.kind === "blob_chunk") chunks.push(chunk.transferId); },
    });
    registry.setFederatedThreadControlHandler(async request => {
      await transfer(request.input!);
      await rm(sourcePath);
      throw new PwrAgentFederatedThreadMessageError("no_active_turn", "idle");
    });
    registry.setFederatedThreadMessageHandler(async request => {
      const wire = await transfer(request.input);
      expect(wire[1]).toEqual({ type: "federationBlob", transferId: chunks[0] });
      return { backend: request.backend, threadId: request.threadId, turnId: "new", instanceId: peers[0]!, instanceLabel: "Peer" };
    });
    const result = await (registry as unknown as Internals).performThreadTurnControlWithFallback({
      operation: "steer_thread", context: { backend: "codex", threadId: "sender", turnId: "turn" },
      args: { backend: "codex", threadId: "target", instanceId: route === "local" ? localInstanceId : peers[0],
        prompt: "Review", requestId: "idle", attachments: [{ sourcePath }] },
    });
    expect(result).toMatchObject({ ok: true });
    expect(stage).toHaveBeenCalledTimes(route === "local" ? 1 : 0);
    expect(prepare).toHaveBeenCalledTimes(route === "local" ? 0 : 1);
    expect(chunks).toHaveLength(route === "local" ? 0 : 1);
    if (route === "local") expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      input: [{ type: "text", text: "Review" + staged.manifest }],
    }));
  }));
});

it("resolves the owner before choosing local staging or remote attachment preparation", async () => {
  await withOwner({ localInstanceId, peers }, async ({ registry, remoteSends, submit }) => {
    await registry.publishLocalEvent({ backend: "codex", notification: { method: "turn/started", params: {
      threadId: "sender", turnId: "turn", turn: { id: "turn" },
    } } });
    const sender = registry as unknown as Internals;
    const staged = stagedAgentFiles();
    const stage = vi.spyOn(registry, "stageAgentFiles").mockResolvedValue(staged);
    const context = { backend: "codex" as const, threadId: "sender", turnId: "turn" };
    const args = {
      backend: "codex" as const, threadId: "target", prompt: "Review",
      attachments: [{ sourcePath: "/workspace/big.py" }],
    };
    const prepare = vi.spyOn(registry, "prepareRemoteAgentFiles").mockRejectedValue(new Error("Inaccessible file"));
    const remote = { ...args, instanceId: peers[0] };
    expect(await sender.deliverMessageToThread({
      operation: "send_message_to_thread", context, args: remote,
    })).toMatchObject({ ok: false, error: { message: expect.stringContaining("Inaccessible file") } });
    expect(await sender.performThreadTurnControlWithFallback({
      operation: "steer_thread", context, args: { ...remote, requestId: "steer" },
    })).toMatchObject({ ok: false, error: { message: expect.stringContaining("Inaccessible file") } });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(remoteSends).toEqual([]);
    expect(stage).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(await sender.deliverMessageToThread({
      operation: "send_message_to_thread", context, args: { ...args, instanceId: localInstanceId },
    })).toMatchObject({ ok: true });
    expect(stage).toHaveBeenCalledWith(context, args.attachments);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      input: [{ type: "text", text: "Review" + staged.manifest }],
    }));
  });
});

describe("owner-local to-do message targets", () => {
  // Rule: a target naming the owner's own instance is the owner's local
  // thread. Only a different, enrolled instance is a federated send.
  it.each(scenarios)("routes a card's send by the destination's owner, never to this instance as a peer ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      await fixture.registry.sendThreadTodoMessage({
        sourceBackend: "codex", sourceThreadId: "sender", target: messageTarget(named),
        prompt: "Pick up the shutdown evidence", todo: { id: "todo", title: "Send evidence" },
      });
      const route = expectedRoute(localInstanceId, named);
      expect(fixture.remoteSends).toEqual(route === "local" ? [] : [route]);
      expect(fixture.submit).toHaveBeenCalledTimes(route === "local" ? 1 : 0);
      expect(fixture.remoteSends).not.toContain(localInstanceId);
    });
  });

  // The reported path end to end: the viewer's runAction carries the M2
  // thread as an M2-named messageTarget, and the owner runs the card.
  it.each(scenarios)("completes a viewer's Send request to a thread the card's owner owns ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      const handler = installTodos(fixture);
      const { todo } = await handler.add({ backend: "codex", threadId: "sender" }, {
        title: "Hand off the evidence",
        action: { type: "start_thread", prompt: "Pick up the shutdown evidence" },
      });
      const ran = await getThreadTodoService().runAction(todo.id, { messageTarget: messageTarget(named) });
      expect(ran).toMatchObject({ id: todo.id, status: "done" });
      expect(ran.error).toBeUndefined();
      const route = expectedRoute(localInstanceId, named);
      expect(fixture.remoteSends).toEqual(route === "local" ? [] : [route]);
      expect(fixture.submit).toHaveBeenCalledTimes(route === "local" ? 1 : 0);
    });
  });

  it.each(scenarios)("raises a card naming this owner's thread as this owner's own ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      const located = await fixture.registry.locateThreadTodoMessageTarget(
        { backend: "codex", threadId: "sender" }, messageTarget(named),
      );
      const route = expectedRoute(localInstanceId, named);
      if (route === "local") {
        expect(located).not.toHaveProperty("instanceId");
        expect(located).not.toHaveProperty("instanceLabel");
      } else {
        expect(located.instanceId).toBe(route);
      }
      expect(located).toMatchObject({ backend: "codex", threadId: "target" });
    });
  });

  // Rule: a card raised for a thread named by this instance is not
  // re-addressed to a peer that happens to report the same thread id.
  it.each(scenarios)("never re-addresses a card that names this instance to a peer ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      const located = await fixture.registry.locateThreadTodoMessageTarget(
        { backend: "codex", threadId: "sender" }, { ...messageTarget(named), threadId: "elsewhere" },
      );
      const route = expectedRoute(localInstanceId, named);
      if (route === "local" && named) {
        expect(located).not.toHaveProperty("instanceId");
        expect(fixture.remoteReads).toEqual([]);
      } else if (route === "local") {
        expect(fixture.remoteReads).toEqual(["discover"]);
      } else {
        expect(located.instanceId).toBe(route);
      }
    });
  });

  it.each(scenarios)("points a card naming its own thread by this owner's id at Do it here ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      const sent = fixture.registry.sendThreadTodoMessage({
        sourceBackend: "codex", sourceThreadId: "sender",
        target: { ...messageTarget(named), threadId: "sender" },
        prompt: "Pick up the shutdown evidence", todo: { id: "todo", title: "Send evidence" },
      });
      if (expectedRoute(localInstanceId, named) === "local") {
        // Without an instance the card's own guard says Do it here first;
        // this layer keeps its own refusal for that case.
        await expect(sent).rejects.toThrow(named ? /Do it here/ : /another thread/);
        expect(fixture.remoteSends).toEqual([]);
      } else {
        await sent;
      }
      expect(fixture.submit).not.toHaveBeenCalled();
    });
  });

  // Rule: naming this instance means this instance only. A thread it does
  // not own is missing here, not discovered on some peer instead.
  it.each(scenarios)("never widens a send that names this instance to a peer ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      const route = expectedRoute(localInstanceId, named);
      const sent = fixture.registry.sendThreadTodoMessage({
        sourceBackend: "codex", sourceThreadId: "sender",
        target: { ...messageTarget(named), threadId: "elsewhere" },
        prompt: "Pick up the shutdown evidence", todo: { id: "todo", title: "Send evidence" },
      });
      if (route === "local" && named) {
        await expect(sent).rejects.toThrow(/not found/i);
        expect(fixture.remoteSends).toEqual([]);
      } else {
        await sent;
        expect(fixture.remoteSends).toEqual([route === "local" ? "discover" : route]);
      }
      expect(fixture.submit).not.toHaveBeenCalled();
    });
  });

  it("steers this owner's own thread on the local route when the agent names this owner", async () => {
    const localInstanceId = "pwr_490f7727-674e-43d9-b9ee-be8387f39819";
    await withOwner({ localInstanceId, peers: ["pwr_peer"] }, async (fixture) => {
      await fixture.registry.publishLocalEvent({ backend: "codex", notification: { method: "turn/started", params: {
        threadId: "sender", turnId: "sender-turn", turn: { id: "sender-turn" },
      } } });
      const response = await (fixture.registry as unknown as Internals).performThreadTurnControlWithFallback({
        operation: "steer_thread",
        context: { backend: "codex", threadId: "sender", turnId: "sender-turn" },
        args: {
          backend: "codex", threadId: "target", instanceId: localInstanceId, includeRemote: true,
          prompt: "New shutdown evidence", requestId: "steer-request",
        },
      });
      // The fixture's Codex client cannot steer, so the local route answers
      // for itself. What matters is that it was the local route.
      expect(fixture.remoteSends).toEqual([]);
      expect(response).not.toMatchObject({ error: { message: expect.stringMatching(/enrolled/) } });
      expect(response).toMatchObject({ ok: false, error: { data: { backend: "codex", threadId: "target" } } });
    });
  });
});

describe("owner-local thread inspection targets", () => {
  const inspect = (registry: DesktopBackendRegistry, request: Parameters<
    ReturnType<typeof registryModules>["threadInspectionTools"]["handleThreadInspectionRequest"]
  >[0]) => registryModules(registry).threadInspectionTools.handleThreadInspectionRequest(request);
  const context = { backend: "codex" as const, threadId: "sender" };

  // Rule: get_thread_status reads this owner's own thread locally when the
  // agent names this owner, and asks only the named peer otherwise.
  it.each(scenarios)("reads a thread's status from the instance the agent names ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      const response = await inspect(fixture.registry, {
        operation: "get_thread_status", context,
        args: { backend: "codex", threadId: "target", ...(named ? { instanceId: named } : {}) },
      });
      const route = expectedRoute(localInstanceId, named);
      expect(response).toMatchObject({ ok: true, data: { thread: {
        title: route === "local" ? "M2 destination" : "Peer thread",
      } } });
      expect(fixture.remoteReads).toEqual(route === "local" ? [] : [route]);
    });
  });

  it.each(scenarios)("reports a thread missing here when the agent names this instance ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      const response = await inspect(fixture.registry, {
        operation: "get_thread_status", context,
        args: { backend: "codex", threadId: "elsewhere", ...(named ? { instanceId: named } : {}) },
      });
      const route = expectedRoute(localInstanceId, named);
      if (route === "local" && named) {
        expect(response.ok).toBe(false);
        expect(fixture.remoteReads).toEqual([]);
      } else {
        expect(response).toMatchObject({ ok: true, data: { thread: { title: "Peer thread" } } });
        expect(fixture.remoteReads).toEqual([route === "local" ? "discover" : route]);
      }
    });
  });

  // Rule: mutate_thread changes this owner's own thread here. A dry run
  // never reaches federation for a thread this owner holds.
  it.each(scenarios)("mutates this owner's own thread locally when the agent names this owner ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      await inspect(fixture.registry, {
        operation: "mutate_thread", context,
        args: { backend: "codex", threadId: "target", title: "Renamed", dryRun: true,
          ...(named ? { instanceId: named } : {}) },
      });
      const route = expectedRoute(localInstanceId, named);
      expect(fixture.remoteReads).toEqual(route === "local" ? [] : [route]);
    });
  });

  // Rule: a search scoped to this instance searches this instance only.
  it.each(scenarios)("scopes a search to the instance the agent names ($caseName)", async ({ named }) => {
    await withOwner({ localInstanceId, peers }, async (fixture) => {
      const response = await inspect(fixture.registry, {
        operation: "search_threads", context,
        args: { query: "M2 destination", ...(named ? { instanceId: named } : {}) },
      });
      expect(response.ok).toBe(true);
      const route = expectedRoute(localInstanceId, named);
      expect(fixture.remoteReads).toEqual(!named ? ["discover"] : route === "local" ? [] : [route]);
    });
  });
});
