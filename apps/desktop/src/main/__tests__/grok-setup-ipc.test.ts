import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { GrokSetupRequest, GrokSetupResult } from "../../shared/grok-setup";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import type { GrokCliUserUpdateResult } from "../acp/grok-cli-user-update";
import { registerGrokSetupIpc } from "../shell/ipc/grok-setup";

type Sender = { sender: EventEmitter & { id: number }; senderFrame: { parent: null } };
type Handler = (event: Sender, request: GrokSetupRequest) => Promise<GrokSetupResult>;

const mock = vi.hoisted(() => ({
  handle: vi.fn<(channel: string, handler: Handler) => void>(),
  federation: vi.fn<(sender: unknown) => boolean>(() => false),
}));
vi.mock("electron", () => ({
  ipcMain: { handle: mock.handle, removeHandler: vi.fn() },
  shell: { openExternal: vi.fn() },
}));
vi.mock("../shell/window", () => ({
  isFederationWindowWebContents: mock.federation,
}));
vi.mock("../acp/grok-managed-runtime", () => ({
  checkLatestGrokRelease: vi.fn(),
  installManagedGrokRuntime: vi.fn(),
  readManagedGrokStatus: vi.fn(),
  isManagedGrokCommand: () => false,
}));

afterEach(() => {
  vi.clearAllMocks();
  mock.federation.mockReturnValue(false);
});

const owner = (): Sender => ({
  sender: Object.assign(new EventEmitter(), { id: 1 }),
  senderFrame: { parent: null },
});
const target = {
  command: "/home/op/.grok/bin/grok",
  record: { backendId: "acp:grok", registryId: "grok", version: "1.0.89" } as Partial<AcpInstalledAgentRecord> as AcpInstalledAgentRecord,
};
const runnable = {
  canRunUpdate: true,
  upgradeCommand: "grok update",
  invocation: { file: target.command, args: ["update"], env: {} },
};
const succeeded: GrokCliUserUpdateResult = {
  ok: true,
  version: "1.0.96",
  update: { status: "up-to-date", checkedAt: 1, currentVersion: "1.0.96", latestVersion: "1.0.96" },
};

it("runs grok update once, refreshes discovery, then stores the confirmed status last", async () => {
  const order: string[] = [];
  const finish = Promise.withResolvers<GrokCliUserUpdateResult>();
  const run = vi.fn(async () => {
    order.push("run");
    return await finish.promise;
  });
  const refresh = vi.fn(async () => {
    order.push("refresh");
  });
  const record = vi.fn(() => {
    order.push("record");
  });
  const dispose = registerGrokSetupIpc({
    refresh,
    externalUpdate: {
      readTarget: () => target,
      resolveEnv: async () => ({}),
      record,
      plan: async () => runnable,
      run,
    },
  });
  try {
    const call = mock.handle.mock.calls[0]![1];
    await expect(call(owner(), { action: "read-external-update" })).resolves.toEqual({
      ok: true,
      externalUpdate: { canRunUpdate: true, upgradeCommand: "grok update" },
    });
    const first = call(owner(), { action: "update-external" });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    // A second press while the first runs, or a managed install, must wait.
    await expect(call(owner(), { action: "update-external" })).resolves.toMatchObject({ ok: false });
    await expect(call(owner(), { action: "install" })).resolves.toMatchObject({ ok: false });
    finish.resolve(succeeded);
    await expect(first).resolves.toEqual({
      ok: true,
      runtime: { status: "installed", runtime: { command: target.command, version: "1.0.96" } },
    });
    expect(order).toEqual(["run", "refresh", "record"]);
    expect(refresh).toHaveBeenCalledWith(true);
    expect(record).toHaveBeenCalledWith(target, succeeded);
  } finally {
    dispose();
  }
});

it("stores nothing and refreshes nothing when the update fails", async () => {
  const refresh = vi.fn(async () => undefined);
  const record = vi.fn();
  const dispose = registerGrokSetupIpc({
    refresh,
    externalUpdate: {
      readTarget: () => target,
      resolveEnv: async () => ({}),
      record,
      plan: async () => runnable,
      run: async () => ({ ok: false, message: "grok update exited with code 1." }),
    },
  });
  try {
    const call = mock.handle.mock.calls[0]![1];
    await expect(call(owner(), { action: "update-external" })).resolves.toEqual({
      ok: false,
      message: "grok update exited with code 1.",
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

it("refuses a Federation viewer and reports nothing without an xAI Grok", async () => {
  const run = vi.fn();
  const dispose = registerGrokSetupIpc({
    refresh: vi.fn(async () => undefined),
    externalUpdate: {
      readTarget: () => undefined,
      resolveEnv: async () => ({}),
      record: vi.fn(),
      plan: async () => runnable,
      run,
    },
  });
  try {
    const call = mock.handle.mock.calls[0]![1];
    await expect(call(owner(), { action: "read-external-update" })).resolves.toEqual({ ok: true });
    await expect(call(owner(), { action: "update-external" })).resolves.toMatchObject({ ok: false });
    mock.federation.mockReturnValue(true);
    await expect(call(owner(), { action: "update-external" })).resolves.toEqual({
      ok: false,
      message: "A remote window cannot update this machine's Grok.",
    });
    expect(run).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});
