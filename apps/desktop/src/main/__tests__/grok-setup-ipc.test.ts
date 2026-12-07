import fc from "fast-check";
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
      plan: async () => ({ ...runnable, installedVersion: "1.0.95" }),
      run,
    },
  });
  try {
    const call = mock.handle.mock.calls[0]![1];
    await expect(call(owner(), { action: "read-external-update" })).resolves.toEqual({
      ok: true,
      externalUpdate: { canRunUpdate: true, installedVersion: "1.0.95", upgradeCommand: "grok update" },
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

// Caught: only the window that pressed Update re-read Grok's status, so every
// other window kept offering the update that had just been installed.
it("tells every window once the confirmed status is stored", async () => {
  const order: string[] = [];
  const dispose = registerGrokSetupIpc({
    refresh: async () => {
      order.push("refresh");
    },
    externalUpdate: {
      readTarget: () => target,
      resolveEnv: async () => ({}),
      record: () => {
        order.push("record");
      },
      notifyUpdated: () => {
        order.push("notify");
      },
      plan: async () => runnable,
      run: async () => succeeded,
    },
  });
  try {
    const call = mock.handle.mock.calls.at(-1)![1];
    await expect(call(owner(), { action: "update-external" })).resolves.toMatchObject({ ok: true });
    expect(order).toEqual(["refresh", "record", "notify"]);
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

it("refuses a Federation viewer on every Grok setup action and reports nothing without an xAI Grok", async () => {
  const managed = await import("../acp/grok-managed-runtime");
  const run = vi.fn();
  const refresh = vi.fn(async () => undefined);
  const dispose = registerGrokSetupIpc({
    refresh,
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
    for (const request of [
      { action: "read" as const },
      { action: "check-update" as const },
      { action: "install" as const },
      { action: "read-external-update" as const },
      { action: "update-external" as const },
      { action: "install-guide" as const },
    ]) {
      await expect(call(owner(), request)).resolves.toEqual({
        ok: false,
        message: "A remote window cannot update this machine's Grok.",
      });
    }
    expect(run).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(managed.readManagedGrokStatus).not.toHaveBeenCalled();
    expect(managed.checkLatestGrokRelease).not.toHaveBeenCalled();
    expect(managed.installManagedGrokRuntime).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

/*
 * Model: presses of Update, Install and reads arrive in any order from any
 * window while installers and refreshes settle in any order. Promises:
 * at most one installer (vendor or managed) runs at a time; a stored status
 * follows its own run's refresh; a failed run stores nothing; a press is
 * reported successful only when its own run succeeded.
 */
type Press = { kind: "update" | "install" | "read"; runOk: boolean };
const press: fc.Arbitrary<Press> = fc.record({
  kind: fc.constantFrom("update" as const, "install" as const, "read" as const),
  runOk: fc.boolean(),
});

async function replayPresses(scheduler: fc.Scheduler, presses: Press[]) {
  const managed = await import("../acp/grok-managed-runtime");
  let active = 0;
  let maxActive = 0;
  const events: string[] = [];
  const enter = async <T>(label: string, settle: () => Promise<T>): Promise<T> => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    events.push(`start:${label}`);
    try {
      return await scheduler.schedule(settle(), label);
    } finally {
      active -= 1;
      events.push(`end:${label}`);
    }
  };
  vi.mocked(managed.installManagedGrokRuntime).mockImplementation(async () =>
    await enter("install", async () => ({ command: "/managed/grok", version: "1.0.96" })));
  vi.mocked(managed.readManagedGrokStatus).mockResolvedValue({ status: "not-installed" });
  let runIndex = 0;
  const dispose = registerGrokSetupIpc({
    refresh: async () => {
      events.push("refresh");
      await scheduler.schedule(Promise.resolve(), "refresh");
    },
    externalUpdate: {
      readTarget: () => target,
      resolveEnv: async () => await scheduler.schedule(Promise.resolve({}), "env"),
      record: (_target, result) => {
        events.push(`record:${result.version}`);
      },
      plan: async () => runnable,
      run: async () => {
        const index = runIndex++;
        return await enter(`update${index}`, async () => presses.filter((p) => p.kind === "update")[index]?.runOk
          ? succeeded
          : { ok: false as const, message: "grok update exited with code 1." });
      },
    },
  });
  try {
    const call = mock.handle.mock.calls.at(-1)![1];
    const results = presses.map((entry) => scheduler.schedule(Promise.resolve(), `press:${entry.kind}`)
      .then(async () => await call(owner(), {
        action: entry.kind === "update" ? "update-external" : entry.kind === "install" ? "install" : "read-external-update",
      })));
    await scheduler.waitFor(Promise.allSettled(results));
    const settled = await Promise.all(results);
    expect({ maxActive, events }).toEqual({ maxActive: maxActive > 0 ? 1 : 0, events });
    // Every record follows a refresh that came after its own run ended.
    events.forEach((event, at) => {
      if (!event.startsWith("record:")) return;
      expect(events.slice(0, at).lastIndexOf("refresh"))
        .toBeGreaterThan(events.slice(0, at).findLastIndex((e) => e.startsWith("end:update")));
    });
    const okUpdates = settled.filter((result, index) => presses[index]!.kind === "update" && result.ok).length;
    expect(events.filter((event) => event.startsWith("record:"))).toHaveLength(okUpdates);
  } finally {
    dispose();
  }
}

it("never overlaps installers and stores only confirmed runs", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.array(press, { minLength: 1, maxLength: 6 }),
    replayPresses,
  ), { numRuns: Number(process.env.MBT_RUNS ?? 25) });
});
