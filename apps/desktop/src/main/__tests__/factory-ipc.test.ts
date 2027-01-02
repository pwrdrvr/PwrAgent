import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  FACTORY_MERGE_PR_CHANNEL, FACTORY_READY_PR_CHANNEL, FACTORY_PROJECTS_BATCH_CHANNEL, FACTORY_LAUNCH_UX_ACTION_CHANNEL,
  FACTORY_AUTOPILOT_CHANNEL, FACTORY_DELIVERY_LOOP_CHANNEL, FACTORY_LANDING_CHANNEL, FACTORY_OPEN_THREAD_CHANNEL, FACTORY_OPEN_WINDOW_CHANNEL, FACTORY_PROJECT_READ_CHANNEL, FACTORY_PROJECTS_CHANNEL, FACTORY_UI_COMMAND_RESULT_CHANNEL,
  FACTORY_FLEET_CHANNEL, FACTORY_READ_FEDERATION_POLICIES_CHANNEL, FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL, FACTORY_SET_REFINERY_HOST_CHANNEL,
  FACTORY_OPEN_SETTINGS_CHANNEL, FACTORY_READ_SETTINGS_RETURN_CHANNEL, FACTORY_PUBLICATION_HANDBACK_CHANNEL,
  FACTORY_SELECT_DREAMING_CHANNEL, FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL, FACTORY_SETTINGS_RESTORE_READY_CHANNEL,
} from "../../shared/ipc";
import { disposeFactoryIpcHandlers, registerFactoryIpcHandlers } from "../shell/ipc/factory-ipc";
import { resetFactoryCommandBus, sendFactoryUiCommand } from "../shell/factory-command-bus";
import { registerWindowChannels, WINDOW_KIND_FACTORY, WINDOW_KIND_MAIN, WINDOW_KIND_USAGE_ACTIVITY } from "../shell/window-channels";

type Invoke = { sender: { mainFrame: object }; senderFrame: object | undefined };

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: Invoke, request?: unknown) => unknown>(),
  primary: vi.fn(),
  route: vi.fn(),
  showFactory: vi.fn(),
  factoryContents: vi.fn<() => { send: (channel: string) => void } | undefined>(() => undefined),
  openSettings: vi.fn(),
  localInstanceId: vi.fn<() => string | undefined>(() => undefined),
}));
vi.mock("electron", () => ({
  BrowserWindow: { fromWebContents: () => null },
  ipcMain: {
    handle: (name: string, handler: (event: Invoke, request?: unknown) => unknown) => mocks.handlers.set(name, handler),
    removeHandler: (name: string) => mocks.handlers.delete(name),
  },
}));
vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({ localFederationInstanceId: mocks.localInstanceId }),
}));
vi.mock("../shell/factory-window", () => ({
  showFactoryWindow: mocks.showFactory,
  factoryWindowWebContents: mocks.factoryContents,
}));
vi.mock("../shell/primary-main-window", () => ({ primaryMainWindowWebContents: mocks.primary }));
vi.mock("../shell/window-show-thread", () => ({ requestShowThread: mocks.route }));
vi.mock("../shell/window-open-settings", () => ({ requestOpenSettings: mocks.openSettings }));

const windows: EventEmitter[] = [];
function windowFrame(kind: typeof WINDOW_KIND_MAIN | typeof WINDOW_KIND_FACTORY | typeof WINDOW_KIND_USAGE_ACTIVITY, remote = false) {
  const window = Object.assign(new EventEmitter(), { webContents: { mainFrame: {} } });
  windows.push(window);
  registerWindowChannels(window as unknown as BrowserWindow, kind, [], remote
    ? { scope: "remote", instanceId: "pwr_00000000-0000-4000-a000-000000000042" }
    : undefined);
  return { sender: window.webContents, senderFrame: window.webContents.mainFrame };
}

function invoke(channel: string, event: Invoke, data?: unknown) {
  return mocks.handlers.get(channel)!(event, data);
}

const historyRead = vi.fn();
const handbackAction = vi.fn();
const read = vi.fn();
const list = vi.fn();
const reference = "pwragent://thread/fixture-review?backend=codex&messageId=review-proof";

beforeEach(() => {
  registerFactoryIpcHandlers({
    readFactoryProject: read,
    listFactoryProjects: list,
    readFactoryStageHistory: historyRead,
    factoryPublicationHandback: handbackAction,
  });
});

afterEach(() => {
  for (const window of windows.splice(0)) window.emit("closed");
  disposeFactoryIpcHandlers();
  vi.resetAllMocks();
});

it("routes only the local operator's explicit Dreaming link into Factory", () => {
  const send = vi.fn();
  mocks.factoryContents.mockReturnValue({ send, isLoadingMainFrame: () => false } as ReturnType<typeof mocks.factoryContents>);
  invoke(FACTORY_OPEN_WINDOW_CHANNEL, windowFrame(WINDOW_KIND_MAIN));
  expect(send).not.toHaveBeenCalled();
  expect(() => invoke(FACTORY_OPEN_WINDOW_CHANNEL, windowFrame(WINDOW_KIND_MAIN, true), "dreaming")).toThrow("local sidebar");
  invoke(FACTORY_OPEN_WINDOW_CHANNEL, windowFrame(WINDOW_KIND_MAIN), "dreaming");
  expect(send).toHaveBeenCalledExactlyOnceWith(FACTORY_SELECT_DREAMING_CHANNEL);
  const usage = windowFrame(WINDOW_KIND_USAGE_ACTIVITY);
  expect(() => invoke(FACTORY_OPEN_WINDOW_CHANNEL, usage)).toThrow("local sidebar");
  expect(() => invoke(FACTORY_OPEN_WINDOW_CHANNEL, { ...usage, senderFrame: {} }, "dreaming")).toThrow("local sidebar");
  expect(() => invoke(FACTORY_OPEN_WINDOW_CHANNEL, windowFrame(WINDOW_KIND_USAGE_ACTIVITY, true), "dreaming")).toThrow("local sidebar");
  invoke(FACTORY_OPEN_WINDOW_CHANNEL, usage, "dreaming");
  expect(send).toHaveBeenCalledTimes(2);
});

it("limits reads, enumeration and window creation to their authorized top-level senders", () => {
  const local = windowFrame(WINDOW_KIND_MAIN);
  const remote = windowFrame(WINDOW_KIND_MAIN, true);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const subframe = { ...factory, senderFrame: {} };
  const mainSubframe = { ...local, senderFrame: {} };

  invoke(FACTORY_PROJECT_READ_CHANNEL, local, { repository: "Aster" });
  invoke(FACTORY_PROJECT_READ_CHANNEL, factory, { repository: "Aster" });
  expect(read).toHaveBeenCalledTimes(2);
  for (const denied of [remote, subframe, mainSubframe, { ...factory, senderFrame: undefined }]) {
    expect(() => invoke(FACTORY_PROJECT_READ_CHANNEL, denied)).toThrow("local operator");
  }
  expect(read).toHaveBeenCalledTimes(2);

  invoke(FACTORY_OPEN_WINDOW_CHANNEL, local);
  for (const denied of [remote, factory, subframe, mainSubframe]) {
    expect(() => invoke(FACTORY_OPEN_WINDOW_CHANNEL, denied)).toThrow("local sidebar");
  }
  expect(mocks.showFactory).toHaveBeenCalledOnce();

  invoke(FACTORY_PROJECTS_CHANNEL, factory);
  for (const denied of [local, remote, subframe]) {
    expect(() => invoke(FACTORY_PROJECTS_CHANNEL, denied)).toThrow("Factory window");
  }
  expect(list).toHaveBeenCalledOnce();
});

it("reads retained stage evidence only for an exact local Factory thread", async () => {
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const channel = "factory:readStageHistory";
  const receipt = { workflowId: "pr-late", updatedAt: 123 };
  historyRead.mockResolvedValue(receipt);
  for (const invalid of ["bad", reference + "&profile=other", reference + "&instanceId=pwr_00000000-0000-4000-a000-000000000042"]) {
    expect(() => invoke(channel, factory, invalid)).toThrow("local thread");
  }
  for (const denied of [windowFrame(WINDOW_KIND_FACTORY, true), { ...factory, senderFrame: {} }]) {
    expect(() => invoke(channel, denied, reference)).toThrow("Factory window");
  }
  expect(historyRead).not.toHaveBeenCalled();
  await expect(invoke(channel, factory, reference)).resolves.toEqual(receipt);
  const self = "pwr_00000000-0000-4000-a000-000000000042";
  mocks.localInstanceId.mockReturnValue(self);
  await expect(invoke(channel, factory, reference + "&instanceId=" + self)).resolves.toEqual(receipt);
  expect(historyRead.mock.calls).toEqual([["codex", "fixture-review"], ["codex", "fixture-review"]]);
});

it("routes local and federated anchored thread links from the Factory top frame, without a fallback window", () => {
  const main = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  mocks.primary.mockReturnValue(main.sender);
  mocks.route.mockReturnValue(main.sender);
  invoke(FACTORY_OPEN_THREAD_CHANNEL, factory, reference);
  expect(mocks.route).toHaveBeenLastCalledWith(
    { backend: "codex", threadId: "fixture-review", messageId: "review-proof" },
    { preferWebContents: main.sender, requirePreferred: true },
  );

  // Valid remote instanceId thread links route to the owning Federation peer in the main window.
  const remoteInstanceId = "pwr_00000000-0000-4000-a000-000000000042";
  invoke(FACTORY_OPEN_THREAD_CHANNEL, factory, `${reference}&instanceId=${remoteInstanceId}`);
  expect(mocks.route).toHaveBeenLastCalledWith(
    {
      backend: "codex",
      threadId: "fixture-review",
      messageId: "review-proof",
      federationTarget: { scope: "remote", instanceId: remoteInstanceId },
    },
    { preferWebContents: main.sender, requirePreferred: true },
  );

  // Links pointing at this machine's own local Federation instanceId normalize to local routing.
  mocks.localInstanceId.mockReturnValue(remoteInstanceId);
  invoke(FACTORY_OPEN_THREAD_CHANNEL, factory, `${reference}&instanceId=${remoteInstanceId}`);
  expect(mocks.route).toHaveBeenLastCalledWith(
    { backend: "codex", threadId: "fixture-review", messageId: "review-proof" },
    { preferWebContents: main.sender, requirePreferred: true },
  );

  for (const invalid of [null, "https://github.com/", "pwragent://thread/thread", `${reference}&profile=other`]) {
    expect(() => invoke(FACTORY_OPEN_THREAD_CHANNEL, factory, invalid)).toThrow("valid PwrAgent thread link");
  }
  expect(() => invoke(FACTORY_OPEN_THREAD_CHANNEL, { ...factory, senderFrame: {} }, reference)).toThrow("Factory window");
  expect(() => invoke(FACTORY_OPEN_THREAD_CHANNEL, main, reference)).toThrow("Factory window");
  expect(mocks.route).toHaveBeenCalledTimes(3);

  mocks.route.mockReturnValue(undefined);
  expect(() => invoke(FACTORY_OPEN_THREAD_CHANNEL, factory, reference)).toThrow("Open the main PwrAgent window");
});

it("passes a landing confirmation only from the local operator's top-level windows", async () => {
  const local = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const remote = windowFrame(WINDOW_KIND_MAIN, true);
  const remoteFactory = windowFrame(WINDOW_KIND_FACTORY, true);
  const request = { action: "enqueue", approvalId: "fixture", confirm: "preview digest" };
  expect(() => invoke(FACTORY_LANDING_CHANNEL, local, request)).toThrow("active owner");
  const landing = vi.fn(async () => ({ status: "queued" }));
  registerFactoryIpcHandlers({ readFactoryProject: read, listFactoryProjects: list }, undefined, landing);
  for (const denied of [remote, remoteFactory, { ...factory, senderFrame: {} }]) {
    expect(() => invoke(FACTORY_LANDING_CHANNEL, denied, request)).toThrow("local operator");
  }
  expect(landing).not.toHaveBeenCalled();
  await expect(invoke(FACTORY_LANDING_CHANNEL, factory, request)).resolves.toEqual({ status: "queued" });
  await expect(invoke(FACTORY_LANDING_CHANNEL, local, request)).resolves.toEqual({ status: "queued" });
  expect(landing.mock.calls).toEqual([[request], [request]]);
});

it("passes Autopilot commands only from the local operator's top-level windows", async () => {
  const local = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const remote = windowFrame(WINDOW_KIND_MAIN, true);
  const remoteFactory = windowFrame(WINDOW_KIND_FACTORY, true);
  const request = { action: "snapshot", projectKey: "directory:/example/aster" };
  expect(() => invoke(FACTORY_AUTOPILOT_CHANNEL, local, request)).toThrow("active owner");
  const autopilot = vi.fn(async () => ({ runs: [] }));
  registerFactoryIpcHandlers({ readFactoryProject: read, listFactoryProjects: list }, undefined, undefined, autopilot);
  for (const denied of [remote, remoteFactory, { ...factory, senderFrame: {} }]) {
    expect(() => invoke(FACTORY_AUTOPILOT_CHANNEL, denied, request)).toThrow("local operator");
  }
  expect(autopilot).not.toHaveBeenCalled();
  await expect(invoke(FACTORY_AUTOPILOT_CHANNEL, factory, request)).resolves.toEqual({ runs: [] });
  await expect(invoke(FACTORY_AUTOPILOT_CHANNEL, local, request)).resolves.toEqual({ runs: [] });
  expect(autopilot.mock.calls).toEqual([[request], [request]]);
});

it("passes delivery loop commands only from the local operator's top-level windows", async () => {
  const local = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const remote = windowFrame(WINDOW_KIND_MAIN, true);
  const remoteFactory = windowFrame(WINDOW_KIND_FACTORY, true);
  const request = { action: "snapshot", projectKey: "directory:/example/aster" };
  expect(() => invoke(FACTORY_DELIVERY_LOOP_CHANNEL, local, request)).toThrow("active owner");
  const deliveryLoop = vi.fn(async () => ({ projectKey: request.projectKey, linearConnected: true }));
  registerFactoryIpcHandlers(
    { readFactoryProject: read, listFactoryProjects: list },
    undefined,
    undefined,
    undefined,
    deliveryLoop,
  );
  for (const denied of [remote, remoteFactory, { ...factory, senderFrame: {} }]) {
    expect(() => invoke(FACTORY_DELIVERY_LOOP_CHANNEL, denied, request)).toThrow("local operator");
  }
  expect(deliveryLoop).not.toHaveBeenCalled();
  await expect(invoke(FACTORY_DELIVERY_LOOP_CHANNEL, factory, request)).resolves.toEqual({
    projectKey: request.projectKey,
    linearConnected: true,
  });
  await expect(invoke(FACTORY_DELIVERY_LOOP_CHANNEL, local, request)).resolves.toEqual({
    projectKey: request.projectKey,
    linearConnected: true,
  });
  expect(deliveryLoop.mock.calls).toEqual([[request], [request]]);
});

it("accepts Factory UI command results only from the top-level Factory window with valid payloads", async () => {
  resetFactoryCommandBus();
  const main = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const factoryWc = Object.assign(factory.sender, {
    id: 501,
    isDestroyed: () => false,
    send: vi.fn(),
    once: vi.fn(),
    removeListener: vi.fn(),
  });
  Object.assign(main.sender, { id: 502 });

  const pending = sendFactoryUiCommand(
    { kind: "focus_item", args: { prNumber: 42 } },
    { webContents: () => factoryWc as never, timeoutMs: 2_000, newRequestId: () => "req-42" },
  );
  await Promise.resolve();
  expect(factoryWc.send).toHaveBeenCalledTimes(1);

  const validResult = {
    requestId: "req-42",
    kind: "focus_item" as const,
    response: {
      ok: true as const,
      data: {
        actionSummary: "Opened PR #42",
        focus: { view: "factory" as const, factory: { mode: "board" as const, focusedPr: { number: 42 } } },
      },
    },
  };
  // Main window, subframe, and malformed payloads are ignored.
  invoke(FACTORY_UI_COMMAND_RESULT_CHANNEL, main, validResult);
  invoke(FACTORY_UI_COMMAND_RESULT_CHANNEL, { ...factory, senderFrame: {} }, validResult);
  invoke(FACTORY_UI_COMMAND_RESULT_CHANNEL, factory, { requestId: "req-42", kind: "focus_item", response: "bad" });

  // Valid result from top-level Factory window resolves the command.
  invoke(FACTORY_UI_COMMAND_RESULT_CHANNEL, factory, validResult);
  await expect(pending).resolves.toEqual(validResult.response);
  resetFactoryCommandBus();
});

it("requires a local operator top frame for each fleet and PR action", () => {
  const merge = vi.fn();
  const ready = vi.fn();
  const batch = vi.fn();
  registerFactoryIpcHandlers({
    readFactoryProject: read, listFactoryProjects: list,
    mergeFactoryPullRequest: merge, markFactoryPullRequestReady: ready, readFactoryProjectsBatch: batch,
  });
  const local = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const remote = windowFrame(WINDOW_KIND_MAIN, true);
  for (const [channel, action] of [
    [FACTORY_MERGE_PR_CHANNEL, merge], [FACTORY_READY_PR_CHANNEL, ready], [FACTORY_PROJECTS_BATCH_CHANNEL, batch],
  ] as const) {
    for (const denied of [remote, { ...local, senderFrame: {} }]) {
      expect(() => invoke(channel, denied, {})).toThrow("local operator");
    }
    invoke(channel, local, { from: "local" });
    invoke(channel, factory, { from: "factory" });
    expect(action.mock.calls).toEqual([[{ from: "local" }], [{ from: "factory" }]]);
  }
});

it("limits Factory Federation v2 policy and Refinery controls to local operator top frames", () => {
  const readPolicies = vi.fn();
  const setPeerMode = vi.fn();
  const setRefinery = vi.fn();
  registerFactoryIpcHandlers({
    readFactoryProject: read,
    listFactoryProjects: list,
    readFactoryFederationPolicies: readPolicies,
    setFactoryPeerAutopilotMode: setPeerMode,
    setFactoryRefineryHost: setRefinery,
  });
  const local = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const remote = windowFrame(WINDOW_KIND_MAIN, true);
  const subframe = { ...factory, senderFrame: {} };

  for (const [channel, handler] of [
    [FACTORY_READ_FEDERATION_POLICIES_CHANNEL, readPolicies],
    [FACTORY_SET_PEER_AUTOPILOT_MODE_CHANNEL, setPeerMode],
    [FACTORY_SET_REFINERY_HOST_CHANNEL, setRefinery],
  ] as const) {
    for (const denied of [remote, subframe, { ...local, senderFrame: {} }]) {
      expect(() => invoke(channel, denied, {})).toThrow("local operator");
    }
    invoke(channel, factory, { repositoryKey: "github.com/pwrdrvr/pwragent" });
    invoke(channel, local, { repositoryKey: "github.com/pwrdrvr/pwragent" });
    expect(handler).toHaveBeenCalledTimes(2);
  }
});

it("takes commands for the machines of a project only from a local operator window", () => {
  const fleet = vi.fn(async () => ({ ok: true }));
  registerFactoryIpcHandlers(
    { readFactoryProject: read, listFactoryProjects: list },
    undefined, undefined, undefined, undefined, undefined, undefined, fleet,
  );
  const local = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  for (const denied of [windowFrame(WINDOW_KIND_MAIN, true), windowFrame(WINDOW_KIND_FACTORY, true), { ...factory, senderFrame: {} }]) {
    expect(() => invoke(FACTORY_FLEET_CHANNEL, denied, { action: "end_enrollment" })).toThrow("local operator");
  }
  expect(fleet).not.toHaveBeenCalled();
  invoke(FACTORY_FLEET_CHANNEL, local, { action: "read", repositoryKeys: [] });
  invoke(FACTORY_FLEET_CHANNEL, factory, { action: "end_enrollment" });
  expect(fleet.mock.calls).toEqual([[{ action: "read", repositoryKeys: [] }], [{ action: "end_enrollment" }]]);
});

it("I5: Back to Factory tells an already-open Factory window its place is ready, after raising it", () => {
  const main = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const returnState = { projectKey: "directory:/repo/aster", view: "backlog" };
  const calls: string[] = [];
  const send = vi.fn((channel: string) => { calls.push(`send:${channel}`); });
  mocks.showFactory.mockImplementation(() => { calls.push("show"); });

  // Open window: raise it, then say the place is ready (no focus event fires).
  mocks.factoryContents.mockReturnValue({ send });
  invoke(FACTORY_OPEN_SETTINGS_CHANNEL, factory, { tracker: "linear", returnState });
  invoke(FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, main, true);
  expect(calls).toEqual(["show", `send:${FACTORY_SETTINGS_RESTORE_READY_CHANNEL}`]);

  // Stay in Settings: nothing is raised or announced.
  invoke(FACTORY_OPEN_SETTINGS_CHANNEL, factory, { tracker: "linear", returnState });
  invoke(FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, main, false);
  expect(send).toHaveBeenCalledOnce();

  // Closed window: reopening takes the place on mount; there is no window to tell.
  mocks.factoryContents.mockReturnValue(undefined);
  invoke(FACTORY_OPEN_SETTINGS_CHANNEL, factory, { tracker: "linear", returnState });
  invoke(FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, main, true);
  expect(mocks.showFactory).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledOnce();
});

it("I5: Connect opens the tracker's Settings section and Back to Factory restores project, view and step once", () => {
  const main = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const returnState = { projectKey: "directory:/repo/aster", view: "queue", step: "track", projectLabel: "Aster" };

  invoke(FACTORY_OPEN_SETTINGS_CHANNEL, factory, { tracker: "atlassian", returnState });
  expect(mocks.openSettings).toHaveBeenCalledWith("plugins", undefined);
  // The main window's Settings overlay sees where Back to Factory goes.
  expect(invoke(FACTORY_READ_SETTINGS_RETURN_CHANNEL, main)).toEqual({ ...returnState, tracker: "atlassian" });
  // Nothing to restore until the operator chooses to go back.
  expect(invoke(FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL, factory)).toBeNull();

  invoke(FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, main, true);
  // The native cross-window return: raise (or reopen) the Factory window.
  expect(mocks.showFactory).toHaveBeenCalledOnce();
  expect(invoke(FACTORY_READ_SETTINGS_RETURN_CHANNEL, main)).toBeNull();
  expect(invoke(FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL, factory)).toEqual({ ...returnState, tracker: "atlassian" });
  expect(invoke(FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL, factory)).toBeNull();

  // Dismissing forgets the way back without opening Factory.
  invoke(FACTORY_OPEN_SETTINGS_CHANNEL, factory, { tracker: "linear", returnState: { projectKey: "k", view: "backlog" } });
  expect(mocks.openSettings).toHaveBeenLastCalledWith("plugins", undefined);
  invoke(FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, main, false);
  expect(invoke(FACTORY_READ_SETTINGS_RETURN_CHANNEL, main)).toBeNull();
  invoke(FACTORY_COMPLETE_SETTINGS_RETURN_CHANNEL, main, true);
  expect(mocks.showFactory).toHaveBeenCalledOnce();
  expect(invoke(FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL, factory)).toBeNull();

  // A malformed request opens nothing.
  expect(() => invoke(FACTORY_OPEN_SETTINGS_CHANNEL, factory, { tracker: "slack", returnState })).toThrow();
  expect(mocks.openSettings).toHaveBeenCalledTimes(2);
});

it("Director voice's Voice settings opens AI Providers → Codex from Factory and drops a held tracker detour", () => {
  const main = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const returnState = { projectKey: "directory:/repo/aster", view: "backlog" };

  // An older Connect left a way back; the voice page is not about that tracker.
  invoke(FACTORY_OPEN_SETTINGS_CHANNEL, factory, { tracker: "linear", returnState });
  expect(invoke(FACTORY_READ_SETTINGS_RETURN_CHANNEL, main)).toEqual({ ...returnState, tracker: "linear" });

  invoke(FACTORY_OPEN_SETTINGS_CHANNEL, factory, { destination: "director-voice" });
  expect(mocks.openSettings).toHaveBeenLastCalledWith("models", "codex");
  expect(invoke(FACTORY_READ_SETTINGS_RETURN_CHANNEL, main)).toBeNull();
  expect(invoke(FACTORY_TAKE_SETTINGS_RESTORE_CHANNEL, factory)).toBeNull();

  // Only the Factory window may ask, and only for a destination it knows.
  expect(() => invoke(FACTORY_OPEN_SETTINGS_CHANNEL, main, { destination: "director-voice" })).toThrow();
  expect(() => invoke(FACTORY_OPEN_SETTINGS_CHANNEL, factory, { destination: "billing" })).toThrow();
  expect(mocks.openSettings).toHaveBeenCalledTimes(2);
});

it("limits Factory UX evidence actions to local operator top frames and rejects remote instanceId", () => {
  const runUx = vi.fn(async () => ({ ok: true as const, action: "ux_design_started" as const, headOid: "a".repeat(40) }));
  registerFactoryIpcHandlers({
    readFactoryProject: read,
    listFactoryProjects: list,
    runFactoryLaunchUxAction: runUx,
  });
  const local = windowFrame(WINDOW_KIND_MAIN);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const remoteMain = windowFrame(WINDOW_KIND_MAIN, true);
  const remoteFactory = windowFrame(WINDOW_KIND_FACTORY, true);
  const request = {
    action: "start_design" as const,
    projectKey: "directory:/repo",
    backend: "codex" as const,
    threadId: "t1",
    approval: { headOid: "a".repeat(40), baseOid: "b".repeat(40), policyKey: "p1" },
  };
  for (const denied of [remoteMain, remoteFactory, { ...local, senderFrame: {} }, { ...factory, senderFrame: {} }]) {
    expect(() => invoke(FACTORY_LAUNCH_UX_ACTION_CHANNEL, denied, request)).toThrow("local operator");
  }
  expect(() => invoke(FACTORY_LAUNCH_UX_ACTION_CHANNEL, factory, { ...request, instanceId: "peer-1" })).toThrow("owning machine");
  expect(runUx).not.toHaveBeenCalled();

  invoke(FACTORY_LAUNCH_UX_ACTION_CHANNEL, local, request);
  invoke(FACTORY_LAUNCH_UX_ACTION_CHANNEL, factory, request);
  expect(runUx).toHaveBeenCalledTimes(2);
});

it("limits publication handback strictly to the local top-level Factory window and rejects peer instanceId", () => {
  const main = windowFrame(WINDOW_KIND_MAIN);
  const remoteFactory = windowFrame(WINDOW_KIND_FACTORY, true);
  const factory = windowFrame(WINDOW_KIND_FACTORY);
  const subframe = { ...factory, senderFrame: {} };
  const request = { action: "preview", projectKey: "directory:/repo/aster", backend: "acp:antigravity", threadId: "t1" };

  for (const denied of [main, remoteFactory, subframe, { ...factory, senderFrame: undefined }]) {
    expect(() => invoke(FACTORY_PUBLICATION_HANDBACK_CHANNEL, denied, request)).toThrow("Factory window");
  }
  expect(() => invoke(FACTORY_PUBLICATION_HANDBACK_CHANNEL, factory, { ...request, instanceId: "peer-1" }))
    .toThrow("owning machine");
  expect(() => invoke(FACTORY_PUBLICATION_HANDBACK_CHANNEL, factory, null)).toThrow("Invalid publication handback");
  expect(handbackAction).not.toHaveBeenCalled();

  invoke(FACTORY_PUBLICATION_HANDBACK_CHANNEL, factory, request);
  expect(handbackAction).toHaveBeenCalledExactlyOnceWith(request);
});
