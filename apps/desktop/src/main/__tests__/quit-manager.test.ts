import { PassThrough } from "node:stream";
import type { QuitBlockerItem } from "../../shared/quit-blockers";
import { createQuitManager, type QuitManagerDependencies } from "../shell/quit-manager";
import { beforeEach, describe, expect, it, vi } from "vitest";

const backendRegistryMock = vi.hoisted(() => ({
  getArchiveCleanupCountForQuit: vi.fn(() => 0),
  getThreadInfo: vi.fn(),
  getInProgressThreadSnapshotForQuit: vi.fn(() => ({
    count: 0,
    threadIds: [] as string[],
  })),
  listThreads: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock("electron", () => ({
  app: {
    quit: vi.fn(),
  },
}));

vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: vi.fn(() => backendRegistryMock),
}));

vi.mock("../shell/ipc/integrated-terminal", () => ({
  getIntegratedTerminalQuitSnapshot: vi.fn(() => ({
    count: 0,
    sessionIds: [],
    threads: [],
  })),
  revealIntegratedTerminal: vi.fn(() => ({ revealed: false })),
}));

vi.mock("../shell/window-show-thread", () => ({ requestShowThread: vi.fn() }));

vi.mock("../settings/appearance-bootstrap", () => ({
  readBootstrapAppearance: () => ({ theme: "dark" }),
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: vi.fn(() => ({
    resolveConfirmQuitWithInProgressThreads: () => true,
  })),
}));

vi.mock("../log", () => ({
  getMainLogger: vi.fn(() => ({
    info: vi.fn(),
    warn: vi.fn(),
  })),
}));

beforeEach(() => {
  backendRegistryMock.getThreadInfo.mockReset();
  backendRegistryMock.getInProgressThreadSnapshotForQuit.mockReset();
  backendRegistryMock.getInProgressThreadSnapshotForQuit.mockReturnValue({
    count: 0,
    threadIds: [],
  });
  backendRegistryMock.listThreads.mockReset();
  backendRegistryMock.listThreads.mockResolvedValue([]);
});

describe("createQuitManager", () => {
  it("captures provenance once per quit prompt, without polling it on refresh", async () => {
    const diagnostics = { sourceCounts: { "background-terminals": 1 }, contributors: [] };
    const getBlockerDiagnostics = vi.fn(() => diagnostics);
    const info = vi.fn();
    let resolve!: (result: "manual-cancel") => void;
    let refresh!: () => Promise<unknown>;
    const confirm = vi.fn((options: Parameters<NonNullable<QuitManagerDependencies["confirm"]>>[0]) => {
      refresh = options.refresh!;
      return new Promise<"manual-cancel">((done) => { resolve = done; });
    });
    const manager = createQuitManager({
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({ count: 1, threadIds: ["codex:thread-1"], terminalSessionCount: 0,
        terminalThreadKeys: [], actionRunCount: 0, items: [] }),
      getBlockerDiagnostics, confirm, performQuit: vi.fn(), log: { info },
    });
    const quit = manager.requestQuit({ source: "menu" });
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    await refresh();
    const repeated = manager.requestQuit({ source: "menu" });
    expect(getBlockerDiagnostics).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith("quit blocker provenance", { diagnostics: JSON.stringify(diagnostics) });
    resolve("manual-cancel");
    await Promise.all([quit, repeated]);
  });

  it("prompts for cleanup-only work and refreshes its pending count", async () => {
    const { buildQuitBlockerSnapshot } = await import("../shell/quit-manager");
    let count = 130;
    const confirm = vi.fn(async (options: Parameters<NonNullable<QuitManagerDependencies["confirm"]>>[0]) => {
      expect(options.archiveCleanupCount).toBe(130);
      count = 30;
      expect(await options.refresh!()).toMatchObject({ archiveCleanupCount: 30 });
      return "manual-cancel" as const;
    });
    const performQuit = vi.fn();
    const manager = createQuitManager({ getConfirmationEnabled: () => true,
      getQuitBlockers: () => buildQuitBlockerSnapshot({ inProgressThreads: { count: 0, threadIds: [] },
        terminalSessions: { count: 0, threads: [] }, archiveCleanupCount: count }),
      confirm, performQuit, log: {},
    });
    expect(await manager.requestQuit({ source: "menu" })).toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
    expect(performQuit).not.toHaveBeenCalled();
  });

  it("prompts when a background move to another machine is in progress", async () => {
    const { buildQuitBlockerSnapshot } = await import("../shell/quit-manager");
    let moving = true;
    const confirm = vi.fn(async (options: Parameters<NonNullable<QuitManagerDependencies["confirm"]>>[0]) => {
      expect(options.evacuationRunning).toBe(true);
      moving = false;
      expect(await options.refresh!()).not.toHaveProperty("evacuationRunning");
      return "manual-cancel" as const;
    });
    const performQuit = vi.fn();
    const manager = createQuitManager({
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => buildQuitBlockerSnapshot({
        inProgressThreads: { count: 0, threadIds: [] },
        terminalSessions: { count: 0, threads: [] },
        evacuationRunning: moving,
      }),
      confirm, performQuit, log: {},
    });
    expect(await manager.requestQuit({ source: "menu" })).toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
    expect(performQuit).not.toHaveBeenCalled();
  });
  it.each(["no-work", "confirmation-disabled", "confirmed"] as const)("does not commit quit state when authorization fails (%s)", async (scenario) => {
    const resumeDispatch = vi.fn();
    const commitShutdown = vi.fn();
    const cancelShutdown = vi.fn();
    const performQuit = vi.fn();
    const beforeQuit = vi.fn(() => false);
    const confirm = vi.fn(async () => "manual-confirm" as const);
    const manager = createQuitManager({
      getConfirmationEnabled: () => scenario !== "confirmation-disabled",
      getQuitBlockers: () => ({ count: scenario === "no-work" ? 0 : 1, terminalSessionCount: 0, terminalThreadKeys: [], threadIds: ["active"], actionRunCount: 0, items: [] }),
      quiesceAutomationDispatch: () => resumeDispatch,
      commitShutdown, cancelShutdown, performQuit, confirm, log: {},
    });
    expect(await manager.requestQuit({ source: "update-install", beforeQuit })).toBe(false);
    await Promise.resolve();
    expect(beforeQuit).toHaveBeenCalledOnce();
    expect(manager.isQuitAllowed()).toBe(false);
    expect(commitShutdown).not.toHaveBeenCalled();
    expect(performQuit).not.toHaveBeenCalled();
    if (scenario === "confirmed") {
      expect(resumeDispatch).toHaveBeenCalledOnce();
      expect(cancelShutdown).toHaveBeenCalledOnce();
    }
    beforeQuit.mockReturnValue(true);
    expect(await manager.requestQuit({ source: "update-install", beforeQuit })).toBe(true);
    expect(manager.isQuitAllowed()).toBe(true);
    expect(performQuit).toHaveBeenCalledOnce();
    if (scenario === "confirmed") {
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(commitShutdown).toHaveBeenCalledOnce();
      expect(beforeQuit.mock.invocationCallOrder[1]).toBeLessThan(commitShutdown.mock.invocationCallOrder[0]);
    }
  });

  it("keeps production quit state usable when the native DEB updater denies authorization", async () => {
    const { EventEmitter } = await import("node:events");
    const { ManagedDebUpdater, setLinuxPackageSpawnForTests } = await import("../shell/linux-package-updater");
    const relaunch = vi.fn();
    const nativeQuit = vi.fn();
    const updater = new ManagedDebUpdater(null, {
      version: "1.0.0", name: "PwrAgent", isPackaged: true,
      appUpdateConfigPath: "/fixture/app-update.yml", userDataPath: "/fixture/user", baseCachePath: "/fixture/cache",
      whenReady: async () => undefined, onQuit: () => undefined,
      relaunch, quit: nativeQuit,
    });
    updater.logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const errors: string[] = [];
    updater.on("error", (error: Error) => errors.push(error.message));
    let authorized = false;
    Object.assign(updater, {
      downloadedUpdateHelper: { file: "/fixture/PwrAgent.deb", downloadedFileInfo: {} },
    });
    const spawned: string[][] = [];
    setLinuxPackageSpawnForTests((file, args) => {
      spawned.push([file, ...args]);
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      // pkexec exits 126 when the password dialog is dismissed.
      setImmediate(() => child.emit("close", authorized ? 0 : 126, null));
      return child as never;
    });
    const resumeDispatch = vi.fn();
    const cancelShutdown = vi.fn();
    const commitShutdown = vi.fn();
    const performQuit = vi.fn();
    const confirm = vi.fn(async () => "manual-confirm" as const);
    const manager = createQuitManager({
      getConfirmationEnabled: () => true,
      getFederationPeerCount: () => 1,
      getQuitBlockers: () => ({ count: 1, terminalSessionCount: 0, terminalThreadKeys: [], threadIds: ["active"], actionRunCount: 0, automationRunCount: 1, items: [] }),
      quiesceAutomationDispatch: () => resumeDispatch,
      confirm, cancelShutdown, commitShutdown, performQuit, log: {},
    });
    const request = {
      source: "update-install" as const,
      beforeQuit: async () => (await updater.installPackage({ downgrade: false, onPhase: () => undefined })).ok,
    };
    expect(await manager.requestQuit(request)).toBe(false);
    expect(manager.isQuitAllowed()).toBe(false);
    expect(resumeDispatch).toHaveBeenCalledOnce();
    expect(cancelShutdown).toHaveBeenCalledOnce();
    expect(commitShutdown).not.toHaveBeenCalled();
    expect(performQuit).not.toHaveBeenCalled();
    authorized = true;
    expect(await manager.requestQuit(request), errors.join("; ")).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(commitShutdown).toHaveBeenCalledOnce();
    expect(performQuit).toHaveBeenCalledOnce();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(relaunch).not.toHaveBeenCalled();
    expect(nativeQuit).not.toHaveBeenCalled();
    setLinuxPackageSpawnForTests(undefined);
    // One elevated command per attempt: no second prompt for a fallback.
    expect(spawned).toHaveLength(2);
    expect(spawned[0]).toEqual(["/usr/bin/pkexec", "--disable-internal-agent", "/usr/bin/apt-get", "install", "-y", "--allow-downgrades",
      "-o", "DPkg::Lock::Timeout=300", "/fixture/PwrAgent.deb"]);
  });

  it("holds an idle quit open while an async update install runs, then commits once", async () => {
    const performQuit = vi.fn();
    const manager = createQuitManager({
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({ count: 0, terminalSessionCount: 0, terminalThreadKeys: [], threadIds: [], actionRunCount: 0, items: [] }),
      performQuit,
      log: {},
    });
    let finishInstall!: (ok: boolean) => void;
    const beforeQuit = vi.fn(() => new Promise<boolean>((resolve) => { finishInstall = resolve; }));
    const updateQuit = manager.requestQuit({ source: "update-install", beforeQuit });
    // The main process is free while the install runs; a second quit is
    // refused rather than slipping past the pending decision.
    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(false);
    expect(manager.isQuitAllowed()).toBe(false);
    expect(performQuit).not.toHaveBeenCalled();
    finishInstall(true);
    await expect(updateQuit).resolves.toBe(true);
    expect(beforeQuit).toHaveBeenCalledOnce();
    expect(performQuit).toHaveBeenCalledOnce();
    expect(manager.isQuitAllowed()).toBe(true);
  });

  // Rule: an idle quit that waited on an install never ends work that
  // started during the install without the confirmation that work gets.
  // Exhaustive over work starting, the confirmation setting and the answer.
  it.each([true, false].flatMap((workStarts) => [true, false].flatMap((confirmationEnabled) =>
    (["manual-confirm", "manual-cancel"] as const).map((answer) => ({ workStarts, confirmationEnabled, answer })))))(
    "rechecks work after an async update install: %o",
    async ({ workStarts, confirmationEnabled, answer }) => {
      let running = 0;
      const confirm = vi.fn(async () => answer);
      const performQuit = vi.fn();
      const manager = createQuitManager({
        getConfirmationEnabled: () => confirmationEnabled,
        getQuitBlockers: () => ({ count: running, terminalSessionCount: 0, terminalThreadKeys: [],
          threadIds: running ? ["started-during-install"] : [], actionRunCount: 0, items: [] }),
        confirm, performQuit, log: {},
      });
      let finishInstall!: (ok: boolean) => void;
      const beforeQuit = vi.fn(() => new Promise<boolean>((resolve) => { finishInstall = resolve; }));
      const updateQuit = manager.requestQuit({ source: "update-install", beforeQuit });
      if (workStarts) running = 1;
      finishInstall(true);
      const asked = workStarts && confirmationEnabled;
      const committed = !asked || answer === "manual-confirm";
      await expect(updateQuit).resolves.toBe(committed);
      expect(confirm).toHaveBeenCalledTimes(asked ? 1 : 0);
      expect(performQuit).toHaveBeenCalledTimes(committed ? 1 : 0);
      // The package installed once; the recheck never repeats it.
      expect(beforeQuit).toHaveBeenCalledOnce();
      expect(manager.isQuitAllowed()).toBe(committed);
    },
  );

  // Rule: a restart that waited on an install ends only work the operator
  // was shown and confirmed, unless confirmation is off. The oracle replays
  // that rule over every set of threads running before and after the
  // install, the setting, and both answers; the install never repeats.
  it("ends only confirmed work after an async update install", async () => {
    const subsets = <T,>(items: T[]): T[][] =>
      items.reduce<T[][]>((all, item) => all.flatMap((set) => [set, [...set, item]]), [[]]);
    const answers = ["manual-confirm", "manual-cancel"] as const;
    for (const before of subsets(["a", "b"])) {
      for (const after of subsets(["a", "b", "c"])) {
        for (const confirmationEnabled of [true, false]) {
          for (const first of answers) {
            for (const second of answers) {
              let running = before;
              const replies = [first, second];
              const shown: string[][] = [];
              const confirm = vi.fn(async ({ items }: { items?: QuitBlockerItem[] }) => {
                shown.push((items ?? []).map((item) => item.threadId ?? ""));
                return replies[shown.length - 1] ?? "manual-cancel";
              });
              const performQuit = vi.fn();
              const manager = createQuitManager({
                getConfirmationEnabled: () => confirmationEnabled,
                getQuitBlockers: () => ({ count: running.length, terminalSessionCount: 0, terminalThreadKeys: [],
                  threadIds: running, actionRunCount: 0,
                  items: running.map((threadId) => ({ kind: "turn" as const, backend: "codex", threadId, threadKey: threadId })) }),
                confirm, performQuit, log: {},
              });
              const beforeQuit = vi.fn(async () => {
                running = after;
                return true;
              });
              const committed = await manager.requestQuit({ source: "update-install", beforeQuit });

              // Oracle.
              const expectedShown: string[][] = [];
              let expected = true;
              let installs = 0;
              if (confirmationEnabled && before.length > 0) {
                expectedShown.push(before);
                expected = first === "manual-confirm";
              }
              if (expected) {
                installs = 1;
                const confirmed = expectedShown.at(-1) ?? [];
                if (confirmationEnabled && after.some((threadId) => !confirmed.includes(threadId))) {
                  expectedShown.push(after);
                  expected = replies[expectedShown.length - 1] === "manual-confirm";
                }
              }
              expect({ before, after, confirmationEnabled, first, second, committed,
                shown, installs: beforeQuit.mock.calls.length, quits: performQuit.mock.calls.length })
                .toEqual({ before, after, confirmationEnabled, first, second, committed: expected,
                  shown: expectedShown, installs, quits: expected ? 1 : 0 });
            }
          }
        }
      }
    }
  });

  it("releases an idle quit when an async update install fails", async () => {
    const performQuit = vi.fn();
    const manager = createQuitManager({
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({ count: 0, terminalSessionCount: 0, terminalThreadKeys: [], threadIds: [], actionRunCount: 0, items: [] }),
      performQuit,
      log: {},
    });
    await expect(manager.requestQuit({ source: "update-install", beforeQuit: async () => false })).resolves.toBe(false);
    expect(performQuit).not.toHaveBeenCalled();
    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(true);
    expect(performQuit).toHaveBeenCalledOnce();
  });

  it("commits a confirmed quit only after an async update install succeeds", async () => {
    const commitShutdown = vi.fn();
    const cancelShutdown = vi.fn();
    const performQuit = vi.fn();
    const manager = createQuitManager({
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({ count: 1, terminalSessionCount: 0, terminalThreadKeys: [], threadIds: ["active"], actionRunCount: 0, items: [] }),
      confirm: async () => "manual-confirm",
      commitShutdown, cancelShutdown, performQuit, log: {},
    });
    let finishInstall!: (ok: boolean) => void;
    const updateQuit = manager.requestQuit({
      source: "update-install",
      beforeQuit: () => new Promise<boolean>((resolve) => { finishInstall = resolve; }),
    });
    await vi.waitFor(() => expect(finishInstall).toBeDefined());
    expect(commitShutdown).not.toHaveBeenCalled();
    finishInstall(false);
    await expect(updateQuit).resolves.toBe(false);
    expect(commitShutdown).not.toHaveBeenCalled();
    expect(cancelShutdown).toHaveBeenCalledOnce();
    expect(performQuit).not.toHaveBeenCalled();
  });

  it("resumes dispatch and cancels federation shutdown when authorization throws", async () => {
    const resumeDispatch = vi.fn();
    const cancelShutdown = vi.fn();
    const commitShutdown = vi.fn();
    const manager = createQuitManager({
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({ count: 1, terminalSessionCount: 0, terminalThreadKeys: [], threadIds: ["active"], actionRunCount: 0, items: [] }),
      quiesceAutomationDispatch: () => resumeDispatch,
      cancelShutdown, commitShutdown, performQuit: vi.fn(), log: {},
      confirm: async () => "manual-confirm",
    });
    await expect(manager.requestQuit({ source: "update-install", beforeQuit: () => { throw new Error("authorization failed"); } })).rejects.toThrow("authorization failed");
    expect(manager.isQuitAllowed()).toBe(false);
    expect(cancelShutdown).toHaveBeenCalledOnce();
    expect(resumeDispatch).toHaveBeenCalledOnce();
    expect(commitShutdown).not.toHaveBeenCalled();
  });

  it.each(["manual-confirm", "countdown-expired", "manual-cancel"] as const)("coordinates peer-only quit with %s even when active-work confirmation is disabled", async (resolution) => {
    const announceShutdown = vi.fn();
    const cancelShutdown = vi.fn();
    const commitShutdown = vi.fn();
    const performQuit = vi.fn();
    const manager = createQuitManager({
      getFederationPeerCount: () => 2,
      announceShutdown, cancelShutdown, commitShutdown, performQuit,
      getConfirmationEnabled: () => false,
      getQuitBlockers: () => ({ count: 0, terminalSessionCount: 0, terminalThreadKeys: [], threadIds: [], actionRunCount: 0, items: [] }),
      log: {},
      confirm: async (options) => {
        expect(options.federationPeerCount).toBe(2);
        options.onCountdownChanged?.(10_000);
        options.onCountdownChanged?.(null);
        return resolution;
      },
    });
    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(resolution !== "manual-cancel");
    expect(announceShutdown.mock.calls).toEqual([[10_000], [null]]);
    expect(cancelShutdown).toHaveBeenCalledTimes(resolution === "manual-cancel" ? 1 : 0);
    expect(commitShutdown).toHaveBeenCalledTimes(resolution === "manual-cancel" ? 0 : 1);
    expect(performQuit).toHaveBeenCalledTimes(resolution === "manual-cancel" ? 0 : 1);
  });

  it("quits immediately when no threads are in progress", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    const performQuit = vi.fn();
    const confirm = vi.fn();
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({
        count: 0,
        terminalSessionCount: 0,
        terminalThreadKeys: [],
        threadIds: [],
        actionRunCount: 0,
        items: [],
      }),
      log: {},
      performQuit,
    });

    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(true);

    expect(confirm).not.toHaveBeenCalled();
    expect(performQuit).toHaveBeenCalledTimes(1);
  });

  it("shows confirmation when threads are in progress", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    const performQuit = vi.fn();
    const warn = vi.fn();
    const confirm = vi.fn(async () => "manual-confirm" as const);
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({
        count: 2,
        terminalSessionCount: 0,
        terminalThreadKeys: [],
        threadIds: ["acp:grok:thread-2", "codex:thread-1"],
        actionRunCount: 0,
        items: [],
      }),
      log: { warn },
      performQuit,
    });

    await expect(manager.requestQuit({ source: "before-quit" })).resolves.toBe(
      true,
    );

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        countdownSeconds: 10,
        inProgressThreadCount: 2,
        terminalSessionCount: 0,
      }),
    );
    expect(performQuit).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "quit requested with active work",
      expect.objectContaining({ count: 2 }),
    );
  });

  it("shows confirmation when integrated terminals are running", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    const performQuit = vi.fn();
    const warn = vi.fn();
    const confirm = vi.fn(async () => "manual-confirm" as const);
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({
        count: 1,
        terminalSessionCount: 1,
        terminalThreadKeys: ["codex:thread-terminal"],
        threadIds: [],
        actionRunCount: 0,
        items: [],
      }),
      log: { warn },
      performQuit,
    });

    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(true);

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        countdownSeconds: 10,
        inProgressThreadCount: 0,
        terminalSessionCount: 1,
      }),
    );
    expect(performQuit).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "quit requested with active work",
      expect.objectContaining({
        count: 1,
        terminalSessionCount: 1,
        terminalThreadKeys: ["codex:thread-terminal"],
        threadIds: [],
        actionRunCount: 0,
      }),
    );
  });

  it("cancels quit when the operator stays open", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    const performQuit = vi.fn();
    const confirm = vi.fn(async () => "manual-cancel" as const);
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({
        count: 1,
        terminalSessionCount: 0,
        terminalThreadKeys: [],
        threadIds: ["codex:thread-1"],
        actionRunCount: 0,
        items: [],
      }),
      log: {},
      performQuit,
    });

    await expect(manager.requestQuit({ source: "ipc" })).resolves.toBe(false);

    expect(performQuit).not.toHaveBeenCalled();
  });

  it("keeps the original quit action when a different install races an open prompt", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    let resolveConfirm!: (value: "manual-confirm") => void;
    const performQuit = vi.fn();
    const installUpdateAndQuit = vi.fn();
    const confirm = vi.fn(
      async () =>
        await new Promise<"manual-confirm">((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({
        count: 1,
        terminalSessionCount: 0,
        terminalThreadKeys: [],
        threadIds: ["codex:thread-1"],
        actionRunCount: 0,
        items: [],
      }),
      log: {},
      performQuit,
    });

    const normalQuit = manager.requestQuit({ source: "menu" });
    const updateQuit = manager.requestQuit({
      performQuit: installUpdateAndQuit,
      source: "update-install",
    });
    resolveConfirm("manual-confirm");

    await expect(normalQuit).resolves.toBe(true);
    await expect(updateQuit).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(performQuit).toHaveBeenCalledTimes(1);
    expect(installUpdateAndQuit).not.toHaveBeenCalled();
  });

  // A repeat quit request while the prompt is open collapses onto the same
  // pending promise, which is fine only if it still reaches the user: any
  // deliberate interaction cancels the prompt's countdown for good, so from
  // then on nothing but the dialog settles the quit — and a dialog sitting
  // behind the main window reads as an app that refuses to quit.
  it("raises the open confirmation when a quit is requested again", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    const performQuit = vi.fn();
    const info = vi.fn();
    const focusPendingConfirmation = vi.fn(() => true);
    let resolveConfirm!: (value: "manual-confirm") => void;
    const confirm = vi.fn(
      async () =>
        await new Promise<"manual-confirm">((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const manager = createQuitManager({
      confirm,
      focusPendingConfirmation,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({
        count: 1,
        terminalSessionCount: 1,
        terminalThreadKeys: ["codex:thread-terminal"],
        threadIds: [],
        actionRunCount: 0,
        items: [],
      }),
      log: { info },
      performQuit,
    });

    const first = manager.requestQuit({ source: "before-quit" });
    const second = manager.requestQuit({ source: "before-quit" });

    expect(focusPendingConfirmation).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledWith(
      "quit requested while confirmation is open",
      expect.objectContaining({ raisedConfirmation: true }),
    );

    resolveConfirm("manual-confirm");
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(true);
    expect(performQuit).toHaveBeenCalledTimes(1);
  });

  it("records a repeat request with nothing to raise", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    const info = vi.fn();
    let resolveConfirm!: (value: "manual-cancel") => void;
    const confirm = vi.fn(
      async () =>
        await new Promise<"manual-cancel">((resolve) => {
          resolveConfirm = resolve;
        }),
    );
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({
        count: 1,
        terminalSessionCount: 1,
        terminalThreadKeys: ["codex:thread-terminal"],
        threadIds: [],
        actionRunCount: 0,
        items: [],
      }),
      log: { info },
      performQuit: vi.fn(),
    });

    const first = manager.requestQuit({ source: "menu" });
    const second = manager.requestQuit({ source: "menu" });

    expect(info).toHaveBeenCalledWith(
      "quit requested while confirmation is open",
      expect.objectContaining({ raisedConfirmation: false }),
    );

    resolveConfirm("manual-cancel");
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
  });

  it("quits without prompting when confirmation is disabled", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    const performQuit = vi.fn();
    const confirm = vi.fn();
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => false,
      getQuitBlockers: () => ({
        count: 1,
        terminalSessionCount: 0,
        terminalThreadKeys: [],
        threadIds: ["codex:thread-1"],
        actionRunCount: 0,
        items: [],
      }),
      log: {},
      performQuit,
    });

    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(true);

    expect(confirm).not.toHaveBeenCalled();
    expect(performQuit).toHaveBeenCalledTimes(1);
  });

  it("resolves thread titles for the dialog's links", async () => {
    const { buildQuitBlockerSnapshot, createQuitManager } = await import(
      "../shell/quit-manager"
    );
    const confirm = vi.fn(async () => "manual-cancel" as const);
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () =>
        buildQuitBlockerSnapshot({
          inProgressThreads: { count: 0, threadIds: [] },
          terminalSessions: {
            count: 1,
            threads: [{ sessionId: "term-1", threadKey: "codex:thread-1" }],
          },
        }),
      resolveThreadTitles: async () =>
        new Map([["codex:thread-1", "Migrate Next Chunk"]]),
      log: {},
      performQuit: vi.fn(),
    });

    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(false);

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          expect.objectContaining({
            kind: "terminal",
            title: "Migrate Next Chunk",
            threadKey: "codex:thread-1",
          }),
        ],
      }),
    );
  });

  it("titles a remote terminal row from its owning peer, not the local list", async () => {
    const { buildQuitBlockerSnapshot, createQuitManager, quitBlockerTitleKey } =
      await import("../shell/quit-manager");
    const confirm = vi.fn(async () => "manual-cancel" as const);
    const target = { scope: "remote" as const, instanceId: "peer-a" };
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () =>
        buildQuitBlockerSnapshot({
          inProgressThreads: { count: 0, threadIds: [] },
          terminalSessions: {
            count: 1,
            threads: [
              {
                sessionId: "term-remote",
                threadKey: "codex:0f9c2b7a-remote",
                target,
                instanceLabel: "Studio Mac",
              },
            ],
          },
        }),
      resolveThreadTitles: async (items) =>
        new Map(
          items.map((item) => [
            quitBlockerTitleKey(item),
            item.target ? "Reap Windows Worktrees" : "wrong thread",
          ]),
        ),
      log: {},
      performQuit: vi.fn(),
    });

    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(false);

    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          expect.objectContaining({
            kind: "terminal",
            title: "Reap Windows Worktrees",
            threadKey: "codex:0f9c2b7a-remote",
            target,
          }),
        ],
      }),
    );
  });

  it("still shows the dialog when thread-title resolution fails", async () => {
    const { buildQuitBlockerSnapshot, createQuitManager } = await import(
      "../shell/quit-manager"
    );
    const confirm = vi.fn(async () => "manual-cancel" as const);
    const warn = vi.fn();
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () =>
        buildQuitBlockerSnapshot({
          inProgressThreads: { count: 0, threadIds: [] },
          terminalSessions: {
            count: 1,
            threads: [{ sessionId: "term-1", threadKey: "codex:thread-1" }],
          },
        }),
      resolveThreadTitles: async () => {
        throw new Error("app-server unavailable");
      },
      log: { warn },
      performQuit: vi.fn(),
    });

    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(false);

    // Untitled rows still link correctly — they just read as thread ids.
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [
          {
            kind: "terminal",
            backend: "codex",
            threadId: "thread-1",
            threadKey: "codex:thread-1",
            sessionId: "term-1",
          },
        ],
      }),
    );
    expect(warn).toHaveBeenCalledWith(
      "quit blocker title resolution failed",
      expect.objectContaining({ error: "app-server unavailable" }),
    );
  });

  it("resumes automation dispatch when the operator stays open", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    const resumeDispatch = vi.fn(async () => undefined);
    const quiesceAutomationDispatch = vi.fn(() => resumeDispatch);
    const manager = createQuitManager({
      confirm: vi.fn(async () => "manual-cancel" as const),
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({
        count: 1,
        terminalSessionCount: 0,
        terminalThreadKeys: [],
        threadIds: [],
        automationRunCount: 1,
        actionRunCount: 0,
        items: [],
      }),
      quiesceAutomationDispatch,
      log: {},
      performQuit: vi.fn(),
    });

    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(false);

    expect(quiesceAutomationDispatch).toHaveBeenCalledTimes(1);
    expect(resumeDispatch).toHaveBeenCalledTimes(1);
  });

  it("allows a new quit prompt while queued automation dispatch is still resuming", async () => {
    const { createQuitManager } = await import("../shell/quit-manager");
    let finishResume!: () => void;
    const resumePending = new Promise<void>((resolve) => {
      finishResume = resolve;
    });
    const resumeDispatch = vi.fn(() => resumePending);
    const confirm = vi
      .fn()
      .mockResolvedValueOnce("manual-cancel" as const)
      .mockResolvedValueOnce("manual-confirm" as const);
    const performQuit = vi.fn();
    const manager = createQuitManager({
      confirm,
      getConfirmationEnabled: () => true,
      getQuitBlockers: () => ({
        count: 1,
        terminalSessionCount: 0,
        terminalThreadKeys: [],
        threadIds: [],
        automationRunCount: 1,
        actionRunCount: 0,
        items: [],
      }),
      quiesceAutomationDispatch: () => resumeDispatch,
      log: {},
      performQuit,
    });

    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(false);
    expect(resumeDispatch).toHaveBeenCalledTimes(1);

    await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(true);

    expect(confirm).toHaveBeenCalledTimes(2);
    expect(performQuit).toHaveBeenCalledTimes(1);
    finishResume();
    await resumePending;
  });

  describe("Quiet & Continue After Restart", () => {
    const blockers = () => ({ count: 1, terminalSessionCount: 0, terminalThreadKeys: [],
      threadIds: ["codex:thread-1"], actionRunCount: 0, items: [] });

    it("authorizes, quiets, then commits and quits once without asking authorization again", async () => {
      const order: string[] = [];
      const beforeQuit = vi.fn(() => {
        order.push("authorize");
        return true;
      });
      const quietForRestart = vi.fn(async () => {
        order.push("quiet");
      });
      const commitShutdown = vi.fn(() => order.push("commit"));
      const performQuit = vi.fn(() => order.push("quit"));
      const confirm = vi.fn(async (options: Parameters<NonNullable<QuitManagerDependencies["confirm"]>>[0]) => {
        expect(await options.quietRestart?.()).toBe(true);
        return "quiet-restart" as const;
      });
      const manager = createQuitManager({
        getConfirmationEnabled: () => true,
        getQuitBlockers: blockers,
        quietForRestart, commitShutdown, performQuit, confirm, log: {},
      });
      await expect(manager.requestQuit({ source: "update-install", beforeQuit })).resolves.toBe(true);
      expect(order).toEqual(["authorize", "quiet", "commit", "quit"]);
      expect(manager.isQuitAllowed()).toBe(true);
    });

    it("stops nothing when authorization refuses, and the prompt closes as a cancel", async () => {
      const quietForRestart = vi.fn(async () => undefined);
      const cancelShutdown = vi.fn();
      const performQuit = vi.fn();
      const confirm = vi.fn(async (options: Parameters<NonNullable<QuitManagerDependencies["confirm"]>>[0]) =>
        await options.quietRestart?.() ? "quiet-restart" as const : "manual-cancel" as const);
      const manager = createQuitManager({
        getConfirmationEnabled: () => true,
        getQuitBlockers: blockers,
        quietForRestart, cancelShutdown, performQuit, confirm, log: {},
      });
      await expect(manager.requestQuit({ source: "update-install", beforeQuit: () => false })).resolves.toBe(false);
      expect(quietForRestart).not.toHaveBeenCalled();
      expect(cancelShutdown).toHaveBeenCalledOnce();
      expect(performQuit).not.toHaveBeenCalled();
    });

    it("cancels quit when the initial quiet checkpoint fails", async () => {
      const warn = vi.fn();
      const performQuit = vi.fn();
      const confirm = vi.fn(async (options: Parameters<NonNullable<QuitManagerDependencies["confirm"]>>[0]) => {
        expect(await options.quietRestart?.()).toBe(false);
        return "manual-cancel" as const;
      });
      const manager = createQuitManager({
        getConfirmationEnabled: () => true,
        getQuitBlockers: blockers,
        quietForRestart: async () => {
          throw new Error("registry gone");
        },
        performQuit, confirm, log: { warn },
      });
      await expect(manager.requestQuit({ source: "menu" })).resolves.toBe(false);
      expect(performQuit).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith("quiet restart failed; cancelling quit", { error: "registry gone" });
    });

    it("offers no quiet restart without a handler", async () => {
      const confirm = vi.fn(async (_options: Parameters<NonNullable<QuitManagerDependencies["confirm"]>>[0]) =>
        "manual-cancel" as const);
      const manager = createQuitManager({
        getConfirmationEnabled: () => true,
        getQuitBlockers: blockers,
        performQuit: vi.fn(), confirm, log: {},
      });
      await manager.requestQuit({ source: "menu" });
      expect(confirm.mock.calls[0]![0]).not.toHaveProperty("quietRestart");
    });
  });
});

describe("buildQuitBlockerSnapshot", () => {
  it("collapses an ephemeral automation execution onto its named Agent run", async () => {
    const { buildQuitBlockerSnapshot } = await import("../shell/quit-manager");

    const snapshot = buildQuitBlockerSnapshot({
      inProgressThreads: {
        count: 1,
        threadIds: [],
        automationRuns: [
          {
            agentThreadId: "agent-thread-1",
            automationName: "Search Bots",
            automationRunId: "automation-run:1",
            backend: "codex",
            startedAt: new Date("2026-08-12T20:29:31-04:00").getTime(),
          },
        ],
      },
      terminalSessions: { count: 0, threads: [] },
    });

    expect(snapshot.count).toBe(1);
    expect(snapshot.threadIds).toEqual([]);
    expect(snapshot.automationRunCount).toBe(1);
    expect(snapshot.items).toEqual([
      expect.objectContaining({
        kind: "automation",
        backend: "codex",
        threadId: "agent-thread-1",
        threadKey: "codex:agent-thread-1",
        title: "Search Bots",
        detail: expect.stringMatching(/^Started /),
      }),
    ]);
  });

  it("turns every kind of running work into a linkable item", async () => {
    const { buildQuitBlockerSnapshot } = await import("../shell/quit-manager");

    const snapshot = buildQuitBlockerSnapshot({
      inProgressThreads: { count: 1, threadIds: ["codex:thread-turn"] },
      terminalSessions: {
        count: 1,
        threads: [{ sessionId: "term-1", threadKey: "acp:grok:thread-term" }],
      },
      actionRuns: [
        {
          runId: "run-1",
          backend: "codex",
          threadId: "thread-action",
          actionName: "Dev server",
          command: "pnpm dev",
          startedAt: 10,
          pid: 4242,
        },
      ],
    });

    expect(snapshot.count).toBe(3);
    expect(snapshot.actionRunCount).toBe(1);
    expect(snapshot.items).toEqual([
      {
        kind: "turn",
        backend: "codex",
        threadId: "thread-turn",
        threadKey: "codex:thread-turn",
      },
      {
        // The ACP backend kind survives the round trip through the key.
        kind: "terminal",
        backend: "acp:grok",
        threadId: "thread-term",
        threadKey: "acp:grok:thread-term",
        sessionId: "term-1",
      },
      {
        kind: "action",
        backend: "codex",
        threadId: "thread-action",
        threadKey: "codex:thread-action",
        // Named up front: an auto-started action can briefly outrun its own
        // thread's creation, and a row labelled with an empty thread id is
        // worse than useless.
        title: "Dev server",
        detail: "pnpm dev · pid 4242",
      },
    ]);
  });

  it("projects a sub-agent blocker onto its named owning thread", async () => {
    const { buildQuitBlockerSnapshot } = await import("../shell/quit-manager");

    const snapshot = buildQuitBlockerSnapshot({
      inProgressThreads: {
        count: 1,
        threadIds: ["codex:parent-thread"],
        subAgentThreadKeys: ["codex:parent-thread"],
        threadTitles: {
          "codex:parent-thread": "Deploy recoverable M2 Max runner",
        },
      },
      terminalSessions: { count: 0, threads: [] },
    });

    expect(snapshot.items).toEqual([
      {
        kind: "turn",
        backend: "codex",
        threadId: "parent-thread",
        threadKey: "codex:parent-thread",
        title: "Deploy recoverable M2 Max runner",
        isSubAgent: true,
      },
    ]);
  });

  it("carries a remote terminal's owning peer onto its row", async () => {
    const { buildQuitBlockerSnapshot } = await import("../shell/quit-manager");

    const snapshot = buildQuitBlockerSnapshot({
      inProgressThreads: { count: 0, threadIds: [] },
      terminalSessions: {
        count: 2,
        threads: [
          { sessionId: "term-local", threadKey: "codex:local-thread" },
          {
            sessionId: "term-remote",
            threadKey: "codex:remote-thread",
            target: { scope: "remote", instanceId: "peer-a" },
            instanceLabel: "Studio Mac",
          },
        ],
      },
    });

    // Without the target the title resolver has no way to know the thread
    // lives on another machine, and the row reads as a raw uuid.
    expect(snapshot.items).toEqual([
      {
        kind: "terminal",
        backend: "codex",
        threadId: "local-thread",
        threadKey: "codex:local-thread",
        sessionId: "term-local",
      },
      {
        kind: "terminal",
        backend: "codex",
        threadId: "remote-thread",
        threadKey: "codex:remote-thread",
        sessionId: "term-remote",
        target: { scope: "remote", instanceId: "peer-a" },
        // The peer's name is the only thing distinguishing this row from a
        // local shell on a thread with the same key.
        detail: "Studio Mac",
      },
    ]);
    expect(snapshot.terminalThreadKeys).toEqual([
      "codex:local-thread",
      "codex:remote-thread",
    ]);
  });
});

describe("resolveQuitBlockerThreadTitles", () => {
  const localItem = {
    kind: "terminal" as const,
    backend: "codex" as const,
    threadId: "local-thread",
    threadKey: "codex:local-thread",
  };
  const remoteItem = {
    kind: "terminal" as const,
    backend: "codex" as const,
    threadId: "0f9c2b7a-remote",
    threadKey: "codex:0f9c2b7a-remote",
    target: { scope: "remote" as const, instanceId: "peer-a" },
  };

  it("names a remote thread from the peer's cached navigation summary", async () => {
    const { resolveQuitBlockerThreadTitles, quitBlockerTitleKey } = await import(
      "../shell/quit-manager"
    );
    const cachedLocalThreadName = vi.fn(() => ({
      title: "Local Work",
      titleSource: "explicit" as const,
    }));
    const cachedRemoteThreadName = vi.fn(() => ({
      title: "Reap Windows Worktrees",
      titleSource: "derived" as const,
    }));
    const listRemoteThreadPins = vi.fn(async () => []);

    const titles = await resolveQuitBlockerThreadTitles([localItem, remoteItem], {
      cachedLocalThreadName,
      cachedRemoteThreadName,
      listRemoteThreadPins,
    });

    expect(titles.get(quitBlockerTitleKey(remoteItem))).toBe(
      "Reap Windows Worktrees",
    );
    expect(titles.get(quitBlockerTitleKey(localItem))).toBe("Local Work");
    expect(cachedRemoteThreadName).toHaveBeenCalledWith({
      target: { scope: "remote", instanceId: "peer-a" },
      backend: "codex",
      threadId: "0f9c2b7a-remote",
    });
    expect(cachedLocalThreadName).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      threadId: "local-thread",
    });
    // The memory cache answered, so the store is never read.
    expect(listRemoteThreadPins).not.toHaveBeenCalled();
  });

  it("falls back to the pinned row's cached title when nothing is cached in memory", async () => {
    const { resolveQuitBlockerThreadTitles, quitBlockerTitleKey } = await import(
      "../shell/quit-manager"
    );

    const titles = await resolveQuitBlockerThreadTitles([remoteItem], {
      cachedLocalThreadName: () => undefined,
      cachedRemoteThreadName: () => undefined,
      listRemoteThreadPins: async () => [
        {
          ref: {
            backend: "codex" as const,
            threadId: "0f9c2b7a-remote",
            target: { scope: "remote" as const, instanceId: "peer-a" },
          },
          addedAt: 1,
          instanceLabel: "Studio Mac",
          summary: {
            source: "codex" as const,
            id: "0f9c2b7a-remote",
            title: "Reap Windows Worktrees",
            titleSource: "derived" as const,
            linkedDirectories: [],
            inbox: { inInbox: false },
          },
        },
      ],
    });

    expect(titles.get(quitBlockerTitleKey(remoteItem))).toBe(
      "Reap Windows Worktrees",
    );
  });

  // A thread can only be a quit blocker because it is mounted in a window on
  // this machine, so its name is already cached. Reaching for the peer here
  // could only re-answer a question we can answer, while making shutdown wait
  // on a machine that may be asleep.
  it("never waits on a peer", async () => {
    const { resolveQuitBlockerThreadTitles, quitBlockerTitleKey } = await import(
      "../shell/quit-manager"
    );
    let settled = false;

    const pending = resolveQuitBlockerThreadTitles([remoteItem], {
      cachedLocalThreadName: () => undefined,
      cachedRemoteThreadName: () => ({
        title: "Reap Windows Worktrees",
        titleSource: "derived" as const,
      }),
      // A peer round trip would park here forever. Nothing may await it.
      listRemoteThreadPins: () => new Promise(() => undefined),
    }).then((titles) => {
      settled = true;
      return titles;
    });

    const titles = await pending;
    expect(settled).toBe(true);
    expect(titles.get(quitBlockerTitleKey(remoteItem))).toBe(
      "Reap Windows Worktrees",
    );
  });

  it("ignores a fallback title, which is just the thread id again", async () => {
    const { resolveQuitBlockerThreadTitles } = await import("../shell/quit-manager");

    const titles = await resolveQuitBlockerThreadTitles([remoteItem], {
      cachedLocalThreadName: () => undefined,
      cachedRemoteThreadName: () => ({
        title: "0f9c2b7a-remote",
        titleSource: "fallback" as const,
      }),
      listRemoteThreadPins: async () => [],
    });

    expect(titles.size).toBe(0);
  });

  it("keeps a remote thread's title off a local thread that shares its key", async () => {
    const { resolveQuitBlockerThreadTitles, quitBlockerTitleKey } = await import(
      "../shell/quit-manager"
    );
    const collidingLocal = {
      kind: "turn" as const,
      backend: "codex" as const,
      threadId: "0f9c2b7a-remote",
      threadKey: "codex:0f9c2b7a-remote",
    };

    const titles = await resolveQuitBlockerThreadTitles(
      [collidingLocal, remoteItem],
      {
        cachedLocalThreadName: () => undefined,
        cachedRemoteThreadName: () => ({
          title: "Reap Windows Worktrees",
          titleSource: "derived" as const,
        }),
        listRemoteThreadPins: async () => [],
      },
    );

    expect(titles.get(quitBlockerTitleKey(remoteItem))).toBe(
      "Reap Windows Worktrees",
    );
    expect(titles.get(quitBlockerTitleKey(collidingLocal))).toBeUndefined();
  });

  it("keeps same-keyed remote titles qualified by owning instance", async () => {
    const { resolveQuitBlockerThreadTitles, quitBlockerTitleKey } = await import(
      "../shell/quit-manager"
    );
    const peerBItem = {
      ...remoteItem,
      target: { scope: "remote" as const, instanceId: "peer-b" },
    };
    const cachedLocalThreadName = vi.fn(() => ({
      title: "Wrong local title",
      titleSource: "explicit" as const,
    }));

    const titles = await resolveQuitBlockerThreadTitles(
      [remoteItem, peerBItem],
      {
        cachedLocalThreadName,
        cachedRemoteThreadName: ({ target }) => ({
          title: target.instanceId === "peer-a" ? "Peer A work" : "Peer B work",
          titleSource: "explicit" as const,
        }),
        listRemoteThreadPins: async () => [],
      },
    );

    expect(titles.get(quitBlockerTitleKey(remoteItem))).toBe("Peer A work");
    expect(titles.get(quitBlockerTitleKey(peerBItem))).toBe("Peer B work");
    expect(cachedLocalThreadName).not.toHaveBeenCalled();
  });

  it("still names local rows when the remote lookups throw", async () => {
    const { resolveQuitBlockerThreadTitles, quitBlockerTitleKey } = await import(
      "../shell/quit-manager"
    );

    const titles = await resolveQuitBlockerThreadTitles([localItem, remoteItem], {
      cachedLocalThreadName: () => ({
        title: "Local Work",
        titleSource: "explicit" as const,
      }),
      cachedRemoteThreadName: () => {
        throw new Error("federation runtime unavailable");
      },
      listRemoteThreadPins: async () => {
        throw new Error("overlay store unavailable");
      },
    });

    expect(titles.get(quitBlockerTitleKey(localItem))).toBe("Local Work");
    expect(titles.get(quitBlockerTitleKey(remoteItem))).toBeUndefined();
  });
});

describe("readQuitBlockerQueueSnapshot", () => {
  it("repeated polls perform zero full thread-list or directory-enrichment reads", async () => {
    backendRegistryMock.getInProgressThreadSnapshotForQuit.mockReturnValue({
      count: 1,
      threadIds: ["codex:thread-live"],
    });
    backendRegistryMock.getThreadInfo.mockReturnValue({
      title: "Keep the quit queue stable",
      titleSource: "explicit",
    });
    backendRegistryMock.listThreads.mockResolvedValue([
      {
        source: "codex",
        id: "thread-live",
        title: "Keep the quit queue stable",
        titleSource: "explicit",
      },
    ]);
    const { readQuitBlockerQueueSnapshot } = await import("../shell/quit-manager");

    const snapshots = [];
    for (let poll = 0; poll < 4; poll += 1) {
      snapshots.push(await readQuitBlockerQueueSnapshot());
    }

    expect(snapshots).toHaveLength(4);
    for (const snapshot of snapshots) {
      expect(snapshot.items).toEqual([
        expect.objectContaining({
          kind: "turn",
          threadKey: "codex:thread-live",
          title: "Keep the quit queue stable",
        }),
      ]);
    }
    // A registry thread-list read is the only entrance to provider listing and
    // its default quit-confirmation policy enables directory enrichment. Zero
    // registry reads therefore enforces both steady-state budgets.
    expect(backendRegistryMock.listThreads).not.toHaveBeenCalled();
    expect(
      backendRegistryMock.getThreadInfo,
    ).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["hangs", () => new Promise<never[]>(() => undefined)],
    ["rejects", async () => {
      throw new Error("provider list rejected");
    }],
    ["is unavailable", () => {
      throw new Error("provider list unavailable");
    }],
  ] as const)(
    "builds the first named snapshot when provider listing %s",
    async (_scenario, providerList) => {
      backendRegistryMock.getInProgressThreadSnapshotForQuit.mockReturnValue({
        count: 1,
        threadIds: ["codex:thread-first-snapshot"],
      });
      backendRegistryMock.getThreadInfo.mockReturnValue({
        title: "First snapshot stays named",
        titleSource: "explicit",
      });
      backendRegistryMock.listThreads.mockImplementation(providerList);
      const { readQuitBlockerQueueSnapshot } = await import("../shell/quit-manager");

      await expect(readQuitBlockerQueueSnapshot()).resolves.toMatchObject({
        items: [
          expect.objectContaining({
            threadKey: "codex:thread-first-snapshot",
            title: "First snapshot stays named",
          }),
        ],
      });
      expect(backendRegistryMock.listThreads).not.toHaveBeenCalled();
    },
  );
});

describe("resolveQuitCountdownSeconds", () => {
  it("leaves the countdown alone when there is nothing to read", async () => {
    const { resolveQuitCountdownSeconds } = await import(
      "../shell/quit-confirmation-dialog"
    );

    expect(resolveQuitCountdownSeconds(10, 0)).toBe(10);
  });

  it("buys time to read the list instead of quitting out from under you", async () => {
    const { resolveQuitCountdownSeconds } = await import(
      "../shell/quit-confirmation-dialog"
    );

    // Ten terminals is not a ten-second read.
    expect(resolveQuitCountdownSeconds(10, 10)).toBe(40);
    // ...but an unattended machine still finishes shutting down.
    expect(resolveQuitCountdownSeconds(10, 100)).toBe(60);
  });
});

describe("Move Work to Another Machine from the quit dialog", () => {
  const blockers = (threadIds: string[]) => () => ({
    count: threadIds.length, threadIds, terminalSessionCount: 0,
    terminalThreadKeys: [], actionRunCount: 0, items: [],
  });

  it("offers it only when a peer can take thread work, and choosing it keeps the app open", async () => {
    const open = vi.fn();
    const performQuit = vi.fn();
    const cancelShutdown = vi.fn();
    const beforeQuit = vi.fn(() => true);
    let offered: (() => void) | undefined;
    const confirm = vi.fn(async (options: Parameters<NonNullable<QuitManagerDependencies["confirm"]>>[0]) => {
      offered = options.moveWork;
      options.moveWork?.();
      return "move-work" as const;
    });
    const manager = createQuitManager({
      getConfirmationEnabled: () => true,
      getQuitBlockers: blockers(["codex:thread-1"]),
      moveWorkOpener: () => open,
      confirm, performQuit, cancelShutdown, log: {},
    });
    await expect(manager.requestQuit({ source: "menu", beforeQuit })).resolves.toBe(false);
    expect(offered).toBe(open);
    expect(open).toHaveBeenCalledTimes(1);
    expect(performQuit).not.toHaveBeenCalled();
    expect(cancelShutdown).toHaveBeenCalled();
    // Moving work is not a confirmation: an update's authorization never runs.
    expect(beforeQuit).not.toHaveBeenCalled();
  });

  it("is not offered when nothing is running or no peer can take it", async () => {
    const offers: Array<(() => void) | undefined> = [];
    const confirm = vi.fn(async (options: Parameters<NonNullable<QuitManagerDependencies["confirm"]>>[0]) => {
      offers.push(options.moveWork);
      return "manual-cancel" as const;
    });
    for (const [threadIds, opener] of [[[], () => vi.fn()], [["codex:t"], () => undefined]] as const) {
      const manager = createQuitManager({
        getConfirmationEnabled: () => true,
        getQuitBlockers: () => ({ ...blockers([...threadIds])(), count: 1, terminalSessionCount: threadIds.length ? 0 : 1 }),
        moveWorkOpener: opener,
        confirm, performQuit: vi.fn(), log: {},
      });
      await manager.requestQuit({ source: "menu" });
    }
    expect(offers).toEqual([undefined, undefined]);
  });
});
