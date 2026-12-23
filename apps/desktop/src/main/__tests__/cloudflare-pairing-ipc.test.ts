import { EventEmitter } from "node:events";
import { rmSync } from "node:fs";
import { RuntimeLeaseManager } from "@pwragent/owner-core/runtime-lease-manager";
import { AppRuntimeInstanceStore } from "@pwragent/sqlite-storage/app-runtime-instance-store";
import { measureSqliteWrites } from "@pwragent/sqlite-storage/sqlite-write-metrics";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import { createTempStateDb } from "./sqlite-test-utils";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { expect, it, vi } from "vitest";
import { FEDERATION_CLOUDFLARE_SETUP_CHANNEL } from "../../shared/ipc";
import { CloudflareSetupService } from "../federation/cloudflare-setup-service";
import { registerCloudflareSetupIpc } from "../shell/ipc/federation-cloudflare";

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  run: vi.fn(),
  mint: vi.fn(),
  health: vi.fn(),
  accessCancel: vi.fn(),
  browser: vi.fn(),
  save: vi.fn(),
  load: vi.fn(),
  importInvite: vi.fn(),
  manager: vi.fn(),
  claim: vi.fn(),
  enrollment: vi.fn(),
  phoneStatus: vi.fn(() => ({ linked: true, state: "online" })),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => ipc.handlers.set(name, handler),
    removeHandler: (name: string) => ipc.handlers.delete(name),
  },
}));
vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({
    health: ipc.health,
    importInvite: ipc.importInvite,
    clientEnrollment: ipc.enrollment,
    cloudflareGateway: { status: async () => ({ state: "connected" }) },
  }),
}));
vi.mock("../shell/ipc/federation-pairing", () => ({ startConnectComputerPairing: ipc.mint }));
vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ readFederationConfig: () => ({}) }),
}));
vi.mock("../federation/cloudflare-setup-storage", () => ({
  requireSecureStorage: () => {},
  loadCloudflareAccessSession: ipc.load,
  saveCloudflareAccessSession: ipc.save,
  loadCloudflareSetup: vi.fn(),
  saveCloudflareSetup: vi.fn(),
  clearCloudflareSetup: vi.fn(),
}));
vi.mock("../runtime-lease-manager", () => ({ getRuntimeLeaseManager: ipc.manager }));
vi.mock("../federation/federation-enrollment", () => ({ decodeFederationInvite: () => ({ gatewayInstanceId: "new" }) }));
vi.mock("@pwragent/federation/federation-pairing", async importOriginal => {
  const actual = await importOriginal<typeof import("@pwragent/federation/federation-pairing")>();
  return { ...actual, runFederationPairingHandshake: (...args: Parameters<typeof actual.runFederationPairingHandshake>) =>
    ipc.claim(...args) ?? actual.runFederationPairingHandshake(...args) };
});
vi.mock("../federation/cloudflare-access-sign-in", () => ({
  getCloudflareAccessSignIn: () => ({
    cancel: ipc.accessCancel,
    signIn: async (endpoint: string, { stage }: { stage: (session: unknown) => void }) => {
      await ipc.browser();
      stage({ version: 1, endpoint, accessToken: "synthetic", accessExpiresAt: Date.now() + 3_600_000 });
    },
  }),
}));
vi.mock("../federation/connect-service", () => ({
  getManagedConnect: () => ({ run: ipc.run, recheck: () => {}, get status() { return ipc.phoneStatus(); } }),
}));

it("dismisses the phone invite during validation without releasing the latch for approvals", async () => {
  const check = Promise.withResolvers<void>();
  const validate = vi.spyOn(CloudflareSetupService.prototype, "validate").mockReturnValue(check.promise);
  registerCloudflareSetupIpc();
  const invoke = (action: string) => ipc.handlers.get(FEDERATION_CLOUDFLARE_SETUP_CHANNEL)!({}, { action });
  const running = invoke("validate");
  try {
    expect(validate).toHaveBeenCalledOnce();
    await expect(invoke("connect-dismiss")).resolves.toMatchObject({ connect: { linked: true } });
    expect(ipc.run).toHaveBeenCalledWith({ action: "connect-dismiss" });
    await expect(invoke("connect-approve")).rejects.toThrow(/already running/);
  } finally {
    check.reject(new Error("Synthetic check stopped"));
    await expect(running).rejects.toThrow("Synthetic check stopped");
    validate.mockRestore();
  }
});

it("rejects a foreign sender, stale hostname, unpublished or credential gateway before minting a computer code", async () => {
  registerCloudflareSetupIpc();
  const invoke = (sender?: { id: number }) => ipc.handlers.get(FEDERATION_CLOUDFLARE_SETUP_CHANNEL)!({ sender },
    { action: "start-computer", hostname: "studio.example.test" });
  const ready = {
    connected: false, connectorRunning: true, connectorInstalled: true, clients: [],
    phase: "Published", gate: "oauth" as const, hostname: "studio.example.test",
  };
  const status = vi.spyOn(CloudflareSetupService.prototype, "status");
  try {
    await expect(invoke()).rejects.toThrow(/local window/);
    for (const change of [{ hostname: "other.example.test" }, { phase: "Creating" },
      { gate: "mtls" as const }, { gate: "service-token" as const }, { dnsCheckAfter: Date.now() + 1000 }, { dnsValidationDue: 1 }]) {
      status.mockResolvedValueOnce({ ...ready, ...change });
      await expect(invoke({ id: 1 })).rejects.toThrow(/finish setup/);
    }
    expect(ipc.mint).not.toHaveBeenCalled();
  } finally { status.mockRestore(); }
});

const windows = [1, 2].map(id => Object.assign(new EventEmitter(), { id }));
function computer(action: string, owner = 1, attempt = "desktop") {
  return ipc.handlers.get(FEDERATION_CLOUDFLARE_SETUP_CHANNEL)!({ sender: windows[owner - 1] }, {
    action, attempt, address: "studio.example.test", code: "ABCD-2345",
  });
}

it("checks the local enrollment without projecting peer health or returning phone invitations", async () => {
  registerCloudflareSetupIpc();
  const saved = { gatewayInstanceId: "existing" };
  ipc.enrollment.mockReturnValueOnce(saved);
  ipc.health.mockResolvedValueOnce({ clientEnrollment: saved }).mockResolvedValue({});
  ipc.phoneStatus.mockClear();
  await expect(computer("authorize-computer")).rejects.toThrow(/already paired/);
  await computer("authorize-computer");
  await computer("cancel-computer");
  expect(ipc.health).not.toHaveBeenCalled();
  expect(ipc.phoneStatus).not.toHaveBeenCalled();
});

it("expires staged sign-in on wake before the cleanup timer runs", async () => {
  registerCloudflareSetupIpc();
  ipc.health.mockReset().mockResolvedValue({});
  vi.useFakeTimers();
  const send = vi.fn(async () => new Response(null, { status: 410 }));
  vi.stubGlobal("fetch", send);
  try {
    await computer("authorize-computer");
    vi.setSystemTime(Date.now() + 300_000);
    await expect(computer("join-computer")).rejects.toThrow(/expired/);
    expect(send).not.toHaveBeenCalled();
    await computer("authorize-computer", 2);
  } finally {
    await computer("cancel-computer");
    await computer("cancel-computer", 2);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each(["destroyed", "render-process-gone"])("releases the staged grant and owner on %s", async event => {
  registerCloudflareSetupIpc();
  const sender = windows[0]!;
  try {
    await computer("authorize-computer");
    sender.emit(event);
    await computer("authorize-computer", 2);
    expect(sender.listenerCount("destroyed") + sender.listenerCount("render-process-gone")).toBe(0);
  } finally {
    await computer("cancel-computer");
    await computer("cancel-computer", 2);
  }
});

it("cancels browser authorization if the window disappears while it holds the latch", async () => {
  registerCloudflareSetupIpc();
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  ipc.browser.mockImplementationOnce(() => { started.resolve(); return done.promise; });
  ipc.accessCancel.mockImplementationOnce(() => done.resolve());
  const auth = computer("authorize-computer").catch(() => "cancelled");
  try {
    await started.promise;
    windows[0]!.emit("destroyed");
    expect(ipc.accessCancel).toHaveBeenCalledOnce();
    expect(await auth).toBe("cancelled");
    await computer("authorize-computer", 2);
  } finally {
    done.resolve();
    await auth;
    await computer("cancel-computer");
    await computer("cancel-computer", 2);
  }
});

it("keeps the winning profile grant when another instance finishes pairing during the commit", async () => {
  registerCloudflareSetupIpc();
  vi.stubEnv("PWRAGENT_DEV_SQLITE_WRITE_METRICS", "1");
  const { dbPath, tempDir } = createTempStateDb("connect-commit-");
  const db = StateDb.open(dbPath, { profileName: "fixture" });
  const store = new AppRuntimeInstanceStore(db);
  const manager = (id: number) => new RuntimeLeaseManager({
    instanceId: String(id), processId: id, startedAt: 1_000, now: () => 2_000,
    profileName: "fixture", systemBootedAt: 0, cwd: "/fixture", store, runtimeIdentityIsAlive: () => true,
  });
  const winner = manager(100);
  const challenger = manager(200);
  challenger.ensureInstanceRecorded();
  ipc.manager.mockReturnValue(challenger);
  const endpoint = "wss://studio.example.test";
  ipc.claim.mockResolvedValue({ ok: true, invite: { gatewayUrl: endpoint, expiresAt: Date.now() + 300_000 }, encodedInvite: "invite" });
  let grant: unknown;
  const finishWinner = () => {
    grant = "winner";
    ipc.enrollment.mockReturnValue({ gatewayInstanceId: "winner" });
  };
  ipc.load.mockImplementation(async () => {
    const previous = grant;
    // Without the lease the winner can commit between the stale read and the save.
    finishWinner();
    return previous;
  });
  ipc.save.mockImplementation(async value => { grant = value; });
  ipc.importInvite.mockRejectedValue(new Error("The gateway changed"));
  try {
    await computer("authorize-computer");
    expect(winner.acquire("federation").acquired).toBe(true);
    await expect(computer("join-computer")).rejects.toThrow();
    if (!ipc.load.mock.calls.length) finishWinner();
    expect(grant).toBe("winner");
    expect(ipc.save).not.toHaveBeenCalled();
    expect(ipc.load).not.toHaveBeenCalled();
    winner.release("federation");
    // Even after release, a previously reviewed code cannot replace installed pins.
    ipc.enrollment.mockReturnValueOnce(undefined).mockReturnValueOnce(undefined);
    await computer("authorize-computer");
    await expect(computer("join-computer")).rejects.toThrow(/already paired/);
    expect(ipc.save).not.toHaveBeenCalled();
    ipc.enrollment.mockReset();
    ipc.load.mockResolvedValue("previous");
    ipc.save.mockImplementation(async value => {
      expect(challenger.snapshot("federation").leaseHeld).toBe(true);
      grant = value;
    });
    await computer("authorize-computer");
    const { writes } = await measureSqliteWrites(async () => {
      await expect(computer("join-computer")).rejects.toThrow(/gateway changed/);
    });
    expect(grant).toBe("previous");
    expect(winner.acquire("federation").acquired).toBe(true);
    expectSqliteWriteBudget({
      budgetFile: "connect-enrollment-write-budgets.json", scenario: "connect-commit-lease",
      note: "Acquire and release the profile claim for a Connect commit that rolls back", writes,
    });
  } finally {
    await computer("cancel-computer");
    ipc.claim.mockReset();
    ipc.enrollment.mockReset();
    db.close();
    rmSync(tempDir, { force: true, recursive: true });
    vi.unstubAllEnvs();
  }
});
