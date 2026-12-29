import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import type { Dispatch } from "@pwragent/shared/contracts/pwf3-registry";
import { THREAD_EXECUTION_MODES_BY_ACCESS as modes } from "@pwragent/shared/thread-execution-mode";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { allowsRequestedAccess, ownerAccess, wireAccess } from "../federation/pwf3-full-access";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
import { legacyClient, network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const agent = { kind: "agent", sourceThread: { backend: "codex", threadId: "parent" } } as const;
const input = [{ type: "text" as const, text: "go" }];
type Graph = Awaited<ReturnType<typeof network>>;

// A reply runs at the thread's own access, so its command names none.
const replies = new Set(["send", "steer", "schedule", "environment"]);

// Every way the operator's window names an access level for a remote thread.
// Each owner stub records the level that reached the owner.
function operations({ backend, client, owner, viewer, gateway, submitTurn }: Graph) {
  for (const node of [owner, viewer, gateway]) {
    node?.caps.push("scheduled_actions", "launchpad_metadata", "environment_actions", "thread_handoff");
  }
  const seen = vi.fn<(name: string, mode: unknown) => void>();
  const action = {
    ...thread, id: "id", kind: "turn", origin: "desktop", status: "scheduled", displayText: "go", turn: { input },
    scheduledFor: 400, createdAt: 1, updatedAt: 1,
  };
  submitTurn.mockImplementation(async (request: object) => {
    seen("send", (request as { executionMode?: string }).executionMode);
    return { status: "started", turnId: "next", entry: { ...thread, id: "entry" } };
  });
  Object.assign(owner.desktop, {
    scheduledAction: async () => action,
    handoff: () => ({ send: async (request: { continuation: { executionMode: string } }) => {
      seen("handoff", request.continuation.executionMode);
      return { handoffId: "61d449db-b067-4e51-a408-a5a9763767db", sourceThreadId: "t", instanceId: "viewer", backend: "codex",
        threadId: "copy", directoryPath: "/new", sourceArchived: false, warnings: [] };
    } }),
  });
  Object.assign(owner.desktop.registry, {
    startThread: async (request: { executionMode: string }) => {
      seen("create", request.executionMode);
      return { backend: "codex", threadId: "created", executionMode: request.executionMode };
    },
    forkThread: async (request: { executionMode: string }) => {
      seen("fork", request.executionMode);
      return { backend: "codex", threadId: "fork", sourceThreadId: "t", executionMode: request.executionMode, workMode: "local" };
    },
  });
  Object.assign(owner.desktop.backend, {
    setThreadExecutionMode: async (request: { executionMode: string }) => {
      seen("set", request.executionMode);
      return { ...thread, executionMode: request.executionMode };
    },
    queueThreadExecutionMode: async (request: { executionMode: string }) => {
      seen("queue", request.executionMode);
      return { ...thread, queuedExecutionMode: request.executionMode, queuedAt: 22 };
    },
    steerTurn: async (request: { fallback: { turn: { executionMode: string } } }) => {
      seen("steer", request.fallback.turn.executionMode);
      return { ...thread, turnId: "active", disposition: "steered" };
    },
    createScheduledThreadAction: async (request: { turn: { executionMode: string } }) => {
      seen("schedule", request.turn.executionMode);
      return { action };
    },
    listScheduledThreadActions: async () => ({ actions: [action], observedAt: 1, projectionProtocol: 2, complete: true, revision: "1" }),
    materializeDirectoryLaunchpad: async (request: { launchpad: object }) => {
      expect(request.launchpad).not.toHaveProperty("fullAccess");
      const { executionMode } = request.launchpad as { executionMode: string };
      seen("launch", executionMode);
      return { backend: "codex", threadId: "launched", executionMode, workMode: "local" };
    },
    continueThreadEnvironmentStartup: async (request: { fallbackTurn: { executionMode: string } }) => {
      seen("environment", request.fallbackTurn.executionMode);
      return { ...thread, turnId: "continued" };
    },
  });
  const run: Record<string, (executionMode: ThreadExecutionMode) => Promise<unknown>> = {
    set: executionMode => backend.setThreadExecutionMode({ ...thread, executionMode }),
    queue: executionMode => backend.queueThreadExecutionMode({ ...thread, executionMode }),
    send: executionMode => backend.startTurn({ ...thread, input, executionMode }),
    steer: executionMode => backend.steerTurn({
      ...thread, input, expectedTurnId: "active", requestId: "steer-" + executionMode,
      fallback: { displayText: "go", turn: { input, executionMode } },
    }),
    schedule: executionMode => backend.createScheduledThreadAction({
      ...thread, kind: "turn", scheduledFor: 400, displayText: "go", turn: { input, executionMode },
    }),
    environment: executionMode => backend.continueThreadEnvironmentStartup({ ...thread, fallbackTurn: { input, executionMode } }),
    create: executionMode => backend.startThread({ backend: "codex", executionMode }),
    fork: executionMode => backend.forkThread({ backend: "codex", sourceThreadId: "t", lastTurnId: "old", executionMode }),
    launch: executionMode => backend.materializeDirectoryLaunchpad({
      directoryKey: "dir", operationId: "launch-" + executionMode, launchpad: {
        backend: "codex", directoryKey: "dir", directoryKind: "directory", directoryLabel: "repo", prompt: "",
        createdAt: 1, updatedAt: 1, workMode: "local", executionMode,
      },
    }),
    handoff: executionMode => client.sendHandoff({
      sourceThreadId: "t", targetInstanceId: "viewer", operation: "copy", continuation: { executionMode },
    }),
  };
  return { run, seen };
}

it.each(modes.flatMap(mode => [[mode, false], [mode, true]] as const))(
  "runs a remote thread at the access the operator chose: %s (gateway %s)", async (mode, routed) => {
    const graph = await network(routed);
    const { run, seen } = operations(graph);
    for (const [name, send] of Object.entries(run)) {
      await send(mode);
      expect(seen).toHaveBeenLastCalledWith(name, replies.has(name) ? undefined : mode);
    }
    expect(seen).toHaveBeenCalledTimes(Object.keys(run).length);
    expect(graph.legacy).not.toHaveBeenCalled();
  });

it.each([false, true])("matches PWF2 for a Full Access agent launching a remote worktree (gateway %s)", async routed => {
  const graph = await network(routed);
  const { backend, owner } = graph;
  const { seen } = operations(graph);
  const launch = vi.spyOn(owner.desktop.backend, "materializeDirectoryLaunchpad");
  const previous = legacyClient(graph);
  previous.capabilities.push("environment_actions");
  const request = {
    directoryKey: "dir", operationId: "agent-launch", input,
    launchpad: { backend: "codex", directoryKey: "dir", directoryKind: "directory", directoryLabel: "repo", prompt: "go",
      createdAt: 1, updatedAt: 1, workMode: "worktree", executionMode: "full-access" } as const,
  };
  for (const client of [previous.engine, backend]) {
    launch.mockClear();
    await client.materializeDirectoryLaunchpad(request, { messageOrigin: agent });
    expect(launch).toHaveBeenCalledOnce();
    expect(seen).toHaveBeenLastCalledWith("launch", "full-access");
    expect(launch.mock.lastCall?.[1]).toMatchObject({
      messageOrigin: { kind: "agent", sourceThread: { ...agent.sourceThread, instanceId: "viewer" } },
    });
  }
  owner.hostPolicy.executionModes = ["default", "auto"];
  await expect(backend.materializeDirectoryLaunchpad({ ...request, operationId: "restricted" }, { messageOrigin: agent }))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(seen).toHaveBeenCalledTimes(2);

  // The same owner must admit an explicitly lower request without a Full Access marker.
  await backend.materializeDirectoryLaunchpad({
    ...request, operationId: "default-worktree",
    launchpad: { ...request.launchpad, model: "gpt-6.3-astra", reasoningEffort: "high", executionMode: "default" },
  }, { messageOrigin: agent });
  expect(launch.mock.lastCall?.[0].launchpad).toMatchObject({
    executionMode: "default", workMode: "worktree", model: "gpt-6.3-astra", reasoningEffort: "high",
  });
  expect(seen).toHaveBeenCalledTimes(3);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("preserves operator-approved Full Access card starts with and without a source (gateway %s)", async routed => {
  const graph = await network(routed);
  operations(graph);
  const launch = vi.spyOn(graph.owner.desktop.backend, "materializeDirectoryLaunchpad");
  const previous = legacyClient(graph);
  previous.capabilities.push("environment_actions");
  const threadTodo = { id: "card", title: "Start the echo helper" };
  for (const hasSource of [true, false]) {
    const messageOrigin = { kind: "agent" as const, threadTodo, operatorApproved: true as const,
      ...(hasSource && { sourceThread: agent.sourceThread }) };
    const request = agentLaunch("", false, 1);
    for (const client of [previous.engine, graph.backend]) {
      await client.materializeDirectoryLaunchpad({ ...request, operationId: "card-" + hasSource }, { messageOrigin });
      expect(launch.mock.lastCall?.[0].launchpad?.executionMode).toBe("full-access");
      expect(launch.mock.lastCall?.[1]?.messageOrigin?.operatorApproved).toBe(true);
    }
    // PWF3 also preserves the card itself when the viewer is not its owner.
    expect(launch.mock.lastCall?.[1]?.messageOrigin).toEqual({
      ...messageOrigin, ...(hasSource && { sourceThread: { ...agent.sourceThread, instanceId: "viewer" } }),
    });
  }
  expect(launch).toHaveBeenCalledTimes(4);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("checks the owner's checkout before admission but never invalidates an existing start (gateway %s)", async routed => {
  const graph = await network(routed);
  operations(graph);
  const exists = vi.fn(async (_path: string) => false);
  Object.assign(graph.owner.desktop.backend, { applicationWorkspaceExists: exists });
  const launch = vi.spyOn(graph.owner.desktop.backend, "materializeDirectoryLaunchpad");
  const base = agentLaunch("", false, 1);
  const request = { ...base, operationId: "check-folder", launchpad: { ...base.launchpad, directoryPath: "/old/repo" } };
  await expect(graph.backend.materializeDirectoryLaunchpad(request)).rejects.toMatchObject({
    code: E.ERR_RESOURCE_NOT_FOUND, message: expect.stringContaining("/old/repo"),
  });
  expect(exists).toHaveBeenCalledWith("/old/repo");
  expect(launch).not.toHaveBeenCalled();
  exists.mockResolvedValueOnce(true);
  const started = await graph.backend.materializeDirectoryLaunchpad(request);
  await expect(graph.backend.materializeDirectoryLaunchpad(request)).resolves.toEqual(started);
  expect(launch).toHaveBeenCalledOnce();
  exists.mockClear();
  await graph.backend.materializeDirectoryLaunchpad({ ...request, operationId: "scratch",
    launchpad: { ...request.launchpad, directoryKind: "workspace", workMode: "local" } });
  expect(exists).not.toHaveBeenCalled();
  expect(launch).toHaveBeenCalledTimes(2);
});

it("does not turn an unapproved agent launch into an operator start from a card reference alone", async () => {
  const graph = await network(false);
  operations(graph);
  const launch = vi.spyOn(graph.owner.desktop.backend, "materializeDirectoryLaunchpad");
  const request = agentLaunch("", false, 1);
  await expect(graph.backend.materializeDirectoryLaunchpad(request, {
    messageOrigin: { kind: "agent", threadTodo: { id: "card" } },
  })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(launch).not.toHaveBeenCalled();
});

function agentLaunch(root: string, file: boolean, now: number) {
  const attachment = { type: "localFile", path: join(root, "example.txt"), name: "example.txt", mimeType: "text/plain" } as const;
  return {
    directoryKey: "dir", operationId: "create-instance-thread:retry", input: file ? [...input, attachment] : input,
    launchpad: { backend: "codex", directoryKey: "dir", directoryKind: "directory", directoryLabel: "repo", prompt: "go",
      createdAt: now, updatedAt: now, workMode: "worktree", executionMode: "full-access" } as const,
  };
}

it("revalidates after a suspended file upload and releases the committed resource on denial", async () => {
  const graph = await network(false);
  const { seen } = operations(graph);
  const { client, root, backend } = graph;
  writeFileSync(join(root, "example.txt"), "original");
  const commit = vi.spyOn(client.resources, "commit");
  const upload = client.resources.upload.bind(client.resources);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(client.resources, "upload").mockImplementationOnce(async (...args) => {
    started.resolve();
    await resume.promise;
    return upload(...args);
  });
  let active = true;
  const result = backend.materializeDirectoryLaunchpad(agentLaunch(root, true, 1), {
    messageOrigin: agent,
    beforeDispatch: async () => {
      if (!active) throw new Error("Turn ended");
    },
  });
  await started.promise;
  active = false;
  resume.resolve();
  await expect(result).rejects.toThrow("Turn ended");
  expect(commit).toHaveBeenCalledOnce();
  expect(await client.resources.status(commit.mock.calls[0][0])).toMatchObject({ state: "aborted" });
  expect(seen).not.toHaveBeenCalled();
});

it.each([false, true])("recovers a redelivered launch across backend recreation (file %s)", async file => {
  const graph = await network(false);
  const { seen } = operations(graph);
  const { client, root, backend } = graph;
  writeFileSync(join(root, "example.txt"), "original");
  const commit = vi.spyOn(client.resources, "commit");
  const options = { messageOrigin: agent };
  const first = await backend.materializeDirectoryLaunchpad(agentLaunch(root, file, 1), options);
  const retry = graph.openBackend();
  const request = agentLaunch(root, file, 900);
  await expect(retry.materializeDirectoryLaunchpad(request, options)).resolves.toEqual(first);
  if (file) writeFileSync(join(root, "example.txt"), "replacement");
  else request.input = [{ type: "text", text: "changed" }];
  await expect(retry.materializeDirectoryLaunchpad(request, options)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(commit).toHaveBeenCalledTimes(file ? 1 : 0);
  expect(seen).toHaveBeenCalledOnce();
});

it.each([false, true])("preserves Star Map intake attribution and project access like PWF2 (gateway %s)", async routed => {
  const graph = await network(routed);
  operations(graph);
  const launch = vi.spyOn(graph.owner.desktop.backend, "materializeDirectoryLaunchpad");
  const previous = legacyClient(graph);
  previous.capabilities.push("environment_actions");
  for (const executionMode of modes) {
    const request = {
      directoryKey: "dir", operationId: "intake-" + executionMode, input,
      launchpad: { backend: "codex", directoryKey: "dir", directoryKind: "directory", directoryLabel: "repo", prompt: "go",
        createdAt: 1, updatedAt: 1, workMode: "local", executionMode } as const,
    };
    for (const client of [previous.engine, graph.backend]) {
      launch.mockClear();
      await client.materializeDirectoryLaunchpad(request, { messageOrigin: { kind: "pwragent" } });
      expect(launch).toHaveBeenCalledOnce();
      expect(launch.mock.lastCall?.[0].launchpad?.executionMode).toBe(executionMode);
      expect(launch.mock.lastCall?.[1]?.messageOrigin).toEqual({ kind: "pwragent" });
    }
  }
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("refuses intake before staging on a route that would lose its origin (gateway %s)", async routed => {
  const graph = await network(routed, false, undefined, undefined, 14);
  const { seen } = operations(graph);
  await expect(graph.backend.materializeDirectoryLaunchpad({ directoryKey: "dir", input }, {
    messageOrigin: { kind: "pwragent" },
  })).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED, message: expect.stringContaining("Update PwrAgent") });
  expect(graph.methods).not.toContain("command.dispatch");
  expect(seen).not.toHaveBeenCalled();
});

it("never converts a system message with additional attribution into a plain intake", async () => {
  const graph = await network(false);
  const { seen } = operations(graph);
  await expect(graph.backend.materializeDirectoryLaunchpad({ directoryKey: "dir", input }, {
    messageOrigin: { kind: "pwragent", causalMessagingAmbiguous: true },
  })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(graph.methods).not.toContain("command.dispatch");
  expect(seen).not.toHaveBeenCalled();
});

it.each([false, true])("preserves an agent's explicit access on sends and scheduled turns (gateway %s)", async routed => {
  const graph = await network(routed);
  const { seen } = operations(graph);
  const store = new ScheduledThreadActionStore(graph.db);
  const scheduler = new ScheduledThreadActionService({
    registry: { publishLocalEvent: vi.fn() } as unknown as DesktopBackendRegistry,
    store, now: () => 100, ownerId: "owner",
  });
  const create = vi.fn((request: Parameters<typeof scheduler.create>[0]) => scheduler.create(request, { id: "id" }));
  Object.assign(graph.owner.desktop.backend, { createScheduledThreadAction: create });
  const turn = { input, executionMode: "full-access", messageOrigin: agent } as const;
  await graph.backend.startTurn({ ...thread, ...turn });
  await graph.backend.createScheduledThreadAction({
    ...thread, kind: "turn", origin: "desktop", scheduledFor: 400, displayText: "go", turn,
  });
  expect(seen.mock.calls).toEqual([["send", "full-access"]]);
  expect(store.get("id")).toMatchObject({
    origin: "desktop", turn: { executionMode: "full-access", messageOrigin: { kind: "agent" } },
  });
  await expect(graph.backend.createScheduledThreadAction({
    ...thread, kind: "turn", origin: "agent", scheduledFor: 400, displayText: "go", turn,
  })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(create).toHaveBeenCalledOnce();
});

it.each([false, true])("forwards agent turn permissions unchanged like PWF2 (gateway %s)", async routed => {
  const graph = await network(routed);
  operations(graph);
  const previous = legacyClient(graph);
  const start = vi.fn(async (_request: object) => ({ ...thread, turnId: "next" }));
  Object.assign(graph.owner.desktop.backend, { startTurn: start });
  for (const permissions of [
    { sandbox: "read-only" },
    { approvalPolicy: "untrusted", sandbox: "workspace-write" },
    { approvalPolicy: "on-request", executionMode: "default" },
    { approvalPolicy: "never", sandbox: "danger-full-access", executionMode: "full-access" },
  ] as const) {
    const request = { ...thread, input, messageOrigin: agent, ...permissions };
    await previous.engine.startTurn(request);
    await graph.backend.startTurn(request);
    const expected = { ...permissions, messageOrigin: { kind: "agent", sourceThread: { ...agent.sourceThread, instanceId: "viewer" } } };
    expect(start.mock.lastCall?.[0]).toMatchObject(expected);
    expect(graph.submitTurn.mock.lastCall?.[0]).toMatchObject(expected);
  }
});

it("refuses unsupported or higher privilege raw settings before admission", async () => {
  const graph = await network(false);
  for (const permissions of [
    { sandbox: "danger-full-access" }, { approvalPolicy: "never", executionMode: "auto" },
    { approvalPolicy: "unknown" }, { sandbox: "unknown", executionMode: "full-access" },
    { sandbox: "read-only", messageOrigin: undefined },
  ] as const) {
    await expect(graph.backend.startTurn({ ...thread, input, messageOrigin: agent, ...permissions }))
      .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  }
  expect(graph.submitTurn).not.toHaveBeenCalled();
});

it("checks raw permissions at the owner even when the sender did not check them", async () => {
  const graph = await network(false);
  const send = (requestId: string, permissions: Partial<Extract<Dispatch, { tag: "turn.start" }>["typedInput"]>) =>
    graph.client.command({
      owner: "owner", tag: "turn.start", target: thread, requestId, createdAtMs: BigInt(Date.now()),
      payloadHash: new Uint8Array(32), typedInput: { input: "go", queuePolicy: "queue", messageOrigin: agent, ...permissions },
    });
  const denied = { code: E.ERR_SCOPE_DENIED };
  await expect(send("implicit", { approvalPolicy: "never" })).rejects.toMatchObject(denied);
  await expect(send("mismatch", { sandbox: "danger-full-access", executionMode: "auto" })).rejects.toMatchObject(denied);
  await expect(send("anonymous", { messageOrigin: { kind: "agent" }, sandbox: "read-only" })).rejects.toMatchObject(denied);
  graph.owner.hostPolicy.executionModes = ["default"];
  await expect(send("restricted", { executionMode: "full-access", approvalPolicy: "never" })).rejects.toMatchObject(denied);
  expect(graph.submitTurn).not.toHaveBeenCalled();
});

it("asks for an update when the owner predates Full Access, without sending anything", async () => {
  const { run, seen } = operations(await network(false, false, undefined, undefined, 5));
  for (const [name, send] of Object.entries(run)) {
    if (!replies.has(name)) await expect(send("full-access")).rejects.toThrow("Update PwrAgent");
  }
  expect(seen).not.toHaveBeenCalled();
  await run.set("auto");
  expect(seen).toHaveBeenCalledExactlyOnceWith("set", "auto");
});

it("keeps a peer without full thread access from changing a thread it did not create", async () => {
  const graph = await network(false);
  const { seen } = operations(graph);
  const { backend, last } = graph;
  last.pin.scopes = last.server.receiveScopes & ~Pwf3GrantScope.SCOPE_THREAD_OPERATE;
  last.server.refresh();
  const other = { backend: "codex", threadId: "other" } as const;
  const fenced = { code: E.ERR_LINK_ORIGIN_FENCED };
  for (const executionMode of modes) {
    await expect(backend.setThreadExecutionMode({ ...other, executionMode })).rejects.toMatchObject(fenced);
    await expect(backend.createScheduledThreadAction({
      ...other, kind: "turn", scheduledFor: 400, displayText: "go", turn: { input, executionMode },
    })).rejects.toMatchObject(fenced);
  }
  await expect(backend.cancelThreadExecutionModeQueue(other)).rejects.toMatchObject(fenced);
  await expect(backend.setAcpSessionRuntimeOption({ ...other, source: "mode", optionId: "mode", value: "yolo" })).rejects.toMatchObject(fenced);
  expect(seen).not.toHaveBeenCalled();
  // The same peer still controls the thread it created.
  await backend.setThreadExecutionMode({ ...thread, executionMode: "auto" });
  expect(seen).toHaveBeenCalledExactlyOnceWith("set", "auto");
});

it("refuses an unknown access level before admitting the command", async () => {
  const { client, owner } = await network(false);
  const set = vi.fn();
  Object.assign(owner.desktop.backend, { setThreadExecutionMode: set });
  // Refusing inside the admitted command returned an "uncertain" receipt.
  await expect(client.command({
    owner: "owner", tag: "execution.set", target: thread, requestId: "unknown", createdAtMs: BigInt(Date.now()),
    payloadHash: new Uint8Array(32), typedInput: { mode: "root" },
  })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(set).not.toHaveBeenCalled();
});

it.each([false, true])("refuses a level the owner's configuration does not allow, before admitting it (gateway %s)", async routed => {
  const graph = await network(routed);
  const { run, seen } = operations(graph);
  // An Outpost can limit its execution modes.
  graph.owner.hostPolicy.executionModes = ["default"];
  for (const [name, send] of Object.entries(run)) {
    if (replies.has(name)) continue;
    const refused = await send("full-access").catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: E.ERR_SCOPE_DENIED, message: "The other instance refused this Full Access request." });
    expect(refused).not.toHaveProperty("uncertain");
    await expect(send("auto")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  }
  expect(seen).not.toHaveBeenCalled();
  await run.set("default");
  expect(seen).toHaveBeenCalledExactlyOnceWith("set", "default");
});

it.each([
  { approvalPolicy: "never" }, { sandbox: "workspace-write" }, { sandbox: "danger-full-access" },
])("refuses a raw override on a scheduled turn before admitting it: %o", async override => {
  const graph = await network(false);
  const { seen } = operations(graph);
  await expect(graph.backend.createScheduledThreadAction({
    ...thread, kind: "turn", scheduledFor: 400, displayText: "go", turn: { input, ...override },
  })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(seen).not.toHaveBeenCalled();
});

it("refuses a Full Access launch on an older owner before uploading its images", async () => {
  const graph = await network(false, false, undefined, undefined, 5);
  operations(graph);
  const prepare = vi.spyOn(Object.getPrototypeOf(graph.client.resources) as { prepare: () => unknown }, "prepare");
  await expect(graph.backend.materializeDirectoryLaunchpad({
    directoryKey: "dir", operationId: "launch", input: [{ type: "image", url: "data:image/png;base64,iVBORw0KGgo=" }],
    launchpad: { backend: "codex", directoryKey: "dir", directoryKind: "directory", directoryLabel: "repo", prompt: "",
      createdAt: 1, updatedAt: 1, workMode: "local", executionMode: "full-access" },
  })).rejects.toThrow("Update PwrAgent");
  expect(prepare).not.toHaveBeenCalled();
});

it.each(modes)("never gives a delegated caller Full Access: %s", mode => {
  const identity = { owner: "owner", requestId: "r", createdAtMs: 1n, payloadHash: new Uint8Array(32) };
  const commands = [
    { ...identity, tag: "execution.set", target: thread, typedInput: { mode } },
    { ...identity, tag: "handoff.send", target: thread, typedInput: { targetInstanceId: "viewer", operation: "copy",
      continuation: wireAccess(mode) } },
  ] satisfies Dispatch[];
  for (const command of commands) {
    expect(allowsRequestedAccess(command, undefined)).toBe(true);
    expect(allowsRequestedAccess(command, "phone:p")).toBe(mode !== "full-access");
  }
});

type TurnOrigin = NonNullable<Extract<Dispatch, { tag: "turn.start" }>["typedInput"]["messageOrigin"]>;

// Only thread agents go through the sending thread's access ceiling. An
// operator-started card carries its own authorization.
const canUseCallerMode = {
  agent: true,
  "sub-agent": false,
  automation: false,
} satisfies Record<TurnOrigin["kind"], boolean>;

it.each(modes)("preserves the mode checked by the sending thread or operator across attributed commands: %s", mode => {
  const identity = { owner: "owner", requestId: "r", createdAtMs: 1n, payloadHash: new Uint8Array(32) };
  const threadTodo = { id: "card" };
  for (const kind of Object.keys(canUseCallerMode) as TurnOrigin["kind"][]) {
    for (const [messageOrigin, fullAccess] of [
      [{ kind }, false],
      [{ kind, threadTodo }, true],
      [{ kind, sourceThread: thread }, canUseCallerMode[kind]],
      [{ kind, sourceThread: thread, threadTodo }, true],
    ] as const) {
      const commands = [
        { ...identity, tag: "turn.start", target: thread, typedInput: { input: "go", queuePolicy: "queue", executionMode: mode, messageOrigin } },
        { ...identity, tag: "launchpad.materialize", target: { dirId: "dir" }, typedInput: { messageOrigin, launchpad: {
          backend: "codex", workMode: "local", directoryKind: "directory", directoryLabel: "repo", createdAt: 1, updatedAt: 1, ...wireAccess(mode),
        } } },
        { ...identity, tag: "schedule.upsert", target: thread, typedInput: { scheduledAt: 1n, target: { kind: "thread", input: "" },
          scheduleWrite: { operation: "create", kind: "turn", displayText: "go", turn: { input, executionMode: mode, messageOrigin } } } },
      ] satisfies Dispatch[];
      for (const command of commands) {
        expect(allowsRequestedAccess(command, undefined), command.tag).toBe(mode !== "full-access" || fullAccess);
        expect(allowsRequestedAccess(command, "phone:p"), command.tag).toBe(mode !== "full-access");
        expect(allowsRequestedAccess(command, undefined, ["default"]), command.tag).toBe(mode === "default");
      }
    }
  }
});

it("treats a schedule's own origin as its attribution", () => {
  for (const origin of [undefined, "desktop", "agent", "messaging"] as const) {
    const command = { owner: "owner", requestId: "r", createdAtMs: 1n, payloadHash: new Uint8Array(32), tag: "schedule.upsert", target: thread,
      typedInput: { scheduledAt: 1n, target: { kind: "thread", input: "" }, scheduleWrite: {
        operation: "create", kind: "turn", displayText: "go", origin, turn: { input, executionMode: "full-access" },
      } } } satisfies Dispatch;
    expect(allowsRequestedAccess(command, undefined)).toBe(origin === undefined || origin === "desktop");
  }
});

it.each([undefined, ...modes])("carries %s through the published rows unchanged", mode => {
  expect(ownerAccess(wireAccess(mode)).executionMode).toBe(mode);
});
